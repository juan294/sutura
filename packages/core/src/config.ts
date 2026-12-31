import type { SemanticConfig } from './decisions/config.js';
import {
  DEFAULT_REPAIR_BUDGET_LIMITS,
  repairBudgetLimits,
  type RepairBudgetLimits,
} from './engine/repair-budget.js';
import { DEFAULT_SEARCH_LIMITS } from './engine/search.js';
import { DEFAULT_ROUTING_PROFILE_ID, DEVELOPMENT_ROUTING_PROFILE_ID } from './llm/router.js';
import type { RuntimeId } from './runtime/types.js';

export const DEFAULT_MODELS = {
  // 2026-11-09: Token Factory Serverless removes NVIDIA-Nemotron-3-Nano-30B-A3B and
  // nemotron-3-super-120b-a12b without rerouting. These are the replacements Nebius names in
  // https://docs.tokenfactory.nebius.com/model-deprecations-november-2026 (checked 2026-10-31).
  nano: 'nvidia/Nemotron-3_5-Lightning',
  super: 'nvidia/Nemotron-3.5-Super-VL',
  // 2026-12-21: Token Factory Serverless removed Nemotron-3-Ultra-550b-a55b without rerouting:
  // https://docs.tokenfactory.nebius.com/model-deprecations-december-2026 (checked 2026-12-31).
  // Nebius names Super-VL as the replacement, but it approved bad patches in two tests:
  // docs/research/2026-12-31-approval-model-comparison.json.
  ultra: 'deepseek-ai/DeepSeek-V4-Pro-0813',
} as const;

/**
 * Every repair also needs the approval of this model. In the 2026-12-31 comparison the first and the
 * second approver each accepted one bad patch, and no bad patch was accepted by both.
 */
export const SECOND_APPROVER_MODEL = 'zai-org/GLM-5.4';

/**
 * Model contracts that were verified and used for recorded runs, but that Token Factory no
 * longer serves. Only replay of recorded exchanges may name them; live clients may not.
 */
export const RETIRED_VERIFIED_MODELS = {
  nano: ['nvidia/NVIDIA-Nemotron-3-Nano-30B-A3B'],
  super: ['nvidia/nemotron-3-super-120b-a12b'],
  ultra: ['nvidia/Nemotron-3-Ultra-550b-a55b'],
} as const satisfies Record<keyof typeof DEFAULT_MODELS, readonly string[]>;

export const TOKEN_FACTORY_BASE_URL = 'https://api.tokenfactory.nebius.com/v1/';

export const MAX_TRIAGE_RUNS = 20;
/** Triage sandbox-second budget: 4 x 60 s focused or 5 x 48 s full probes. */
export const DEFAULT_TRIAGE_SANDBOX_SEC = 240;
export const MAX_TRIAGE_SANDBOX_SEC = 3600;
export const MAX_RACE_CANDIDATES = 10;
export const MAX_STAGE_EVIDENCE_ENTRIES = 100;

export interface Config {
  /** Explicit CLI/Action experiments; absent preserves legacy behavior. */
  semantic?: SemanticConfig;
  nebiusApiKey: string;
  tavilyApiKey?: string;
  /** Optional veto-only second-opinion provider (GPT-6 Astra). Never the runtime model. */
  openaiApiKey?: string;
  /** Optional TypeSafe Jev key for veto-only audit and explicit semantic roles. Never the runtime model. */
  typesafeApiKey?: string;
  contreeToken?: string;
  contreeProject?: string;
  triageN: number;
  /** Cumulative triage sandbox-second budget (SUTURA_TRIAGE_SANDBOX_SEC). */
  triageSandboxBudgetSec: number;
  raceK: number;
  models: Record<keyof typeof DEFAULT_MODELS, string>;
  routingProfileId: string;
  maxOps: number;
  repairBudgets: RepairBudgetLimits;
  search: SearchLimits;
  runtimeId?: RuntimeId;
}

export interface SearchLimits {
  initialBranches: number;
  beamWidth: number;
  maximumDepth: number;
  maximumTotalBranches: number;
}

export type ConfigEnvironment = Readonly<Record<string, string | undefined>>;

export class ConfigError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'ConfigError';
  }
}

function required(env: ConfigEnvironment, name: string): string {
  const value = env[name]?.trim();
  if (!value) {
    throw new ConfigError(`Missing required environment variable: ${name}`);
  }

  return value;
}

function optional(env: ConfigEnvironment, name: string): string | undefined {
  const value = env[name]?.trim();
  return value || undefined;
}

const REMOVED_MODELS: ReadonlySet<string> = new Set(Object.values(RETIRED_VERIFIED_MODELS).flat());

/** An override may name any other model, but a removed one could only fail after paid work. */
function overridableModel(env: ConfigEnvironment, name: string, tier: 'nano' | 'ultra'): string {
  const configured = optional(env, name);
  if (configured !== undefined && REMOVED_MODELS.has(configured)) {
    throw new ConfigError(
      `${name} names ${configured}, which Token Factory no longer serves. Remove the override or use ${DEFAULT_MODELS[tier]}`,
    );
  }
  return configured ?? DEFAULT_MODELS[tier];
}

function verifiedSuperModel(env: ConfigEnvironment): string {
  const configured = optional(env, 'SUTURA_MODEL_SUPER');
  if (configured !== undefined && configured !== DEFAULT_MODELS.super) {
    throw new ConfigError(
      `SUTURA_MODEL_SUPER must be ${DEFAULT_MODELS.super} until another exact verified provider contract ships`,
    );
  }
  return DEFAULT_MODELS.super;
}

function positiveInteger(
  env: ConfigEnvironment,
  name: string,
  fallback: number,
): number {
  const value = optional(env, name);
  if (value === undefined) {
    return fallback;
  }

  const parsed = Number(value);
  if (!Number.isSafeInteger(parsed) || parsed <= 0) {
    throw new ConfigError(`${name} must be a positive integer`);
  }

  return parsed;
}

function boundedPositiveInteger(
  env: ConfigEnvironment,
  name: string,
  fallback: number,
  maximum: number,
): number {
  const value = positiveInteger(env, name, fallback);
  if (value > maximum) {
    throw new ConfigError(`${name} must be at most ${maximum}`);
  }
  return value;
}

function boundedPositiveNumber(
  env: ConfigEnvironment,
  name: string,
  fallback: number,
  maximum: number,
): number {
  const value = optional(env, name);
  if (value === undefined) return fallback;
  const parsed = Number(value);
  if (!Number.isFinite(parsed) || parsed <= 0 || parsed > maximum) {
    throw new ConfigError(`${name} must be greater than 0 and at most ${maximum}`);
  }
  return parsed;
}

export function loadConfig(env: ConfigEnvironment): Config {
  const routingProfileId = optional(env, 'SUTURA_ROUTING_PROFILE') ?? DEFAULT_ROUTING_PROFILE_ID;
  if (routingProfileId !== DEFAULT_ROUTING_PROFILE_ID && routingProfileId !== DEVELOPMENT_ROUTING_PROFILE_ID) {
    throw new ConfigError(
      `SUTURA_ROUTING_PROFILE must be ${DEFAULT_ROUTING_PROFILE_ID} or ${DEVELOPMENT_ROUTING_PROFILE_ID}`,
    );
  }
  const auditModel = overridableModel(env, 'SUTURA_MODEL_ULTRA', 'ultra');
  if (auditModel === SECOND_APPROVER_MODEL) {
    throw new ConfigError(
      `SUTURA_MODEL_ULTRA names ${SECOND_APPROVER_MODEL}, which is already the second approver. A repair needs the approval of two different models`,
    );
  }
  const config: Config = {
    nebiusApiKey: required(env, 'NEBIUS_API_KEY'),
    triageN: boundedPositiveInteger(
      env,
      'SUTURA_TRIAGE_N',
      5,
      MAX_TRIAGE_RUNS,
    ),
    triageSandboxBudgetSec: boundedPositiveInteger(
      env,
      'SUTURA_TRIAGE_SANDBOX_SEC',
      DEFAULT_TRIAGE_SANDBOX_SEC,
      MAX_TRIAGE_SANDBOX_SEC,
    ),
    raceK: boundedPositiveInteger(
      env,
      'SUTURA_RACE_K',
      3,
      MAX_RACE_CANDIDATES,
    ),
    models: {
      nano: overridableModel(env, 'SUTURA_MODEL_NANO', 'nano'),
      super: verifiedSuperModel(env),
      ultra: auditModel,
    },
    routingProfileId,
    maxOps: positiveInteger(env, 'SUTURA_MAX_OPS', 40),
    repairBudgets: repairBudgetLimits({
      modelTurns: boundedPositiveInteger(
        env, 'SUTURA_REPAIR_MODEL_TURNS',
        DEFAULT_REPAIR_BUDGET_LIMITS.modelTurns,
        DEFAULT_REPAIR_BUDGET_LIMITS.modelTurns,
      ),
      toolCalls: boundedPositiveInteger(
        env, 'SUTURA_REPAIR_TOOL_CALLS',
        DEFAULT_REPAIR_BUDGET_LIMITS.toolCalls,
        DEFAULT_REPAIR_BUDGET_LIMITS.toolCalls,
      ),
      branches: boundedPositiveInteger(
        env, 'SUTURA_REPAIR_BRANCHES',
        DEFAULT_REPAIR_BUDGET_LIMITS.branches,
        DEFAULT_REPAIR_BUDGET_LIMITS.branches,
      ),
      sandboxOperations: boundedPositiveInteger(
        env, 'SUTURA_REPAIR_SANDBOX_OPERATIONS',
        DEFAULT_REPAIR_BUDGET_LIMITS.sandboxOperations,
        DEFAULT_REPAIR_BUDGET_LIMITS.sandboxOperations,
      ),
      elapsedTimeSec: boundedPositiveInteger(
        env, 'SUTURA_REPAIR_ELAPSED_TIME_SEC',
        DEFAULT_REPAIR_BUDGET_LIMITS.elapsedTimeSec,
        DEFAULT_REPAIR_BUDGET_LIMITS.elapsedTimeSec,
      ),
      inferenceCostUsd: boundedPositiveNumber(
        env, 'SUTURA_REPAIR_INFERENCE_COST_USD',
        DEFAULT_REPAIR_BUDGET_LIMITS.inferenceCostUsd,
        DEFAULT_REPAIR_BUDGET_LIMITS.inferenceCostUsd,
      ),
      secondOpinionUsd: boundedPositiveNumber(
        env, 'SUTURA_SECOND_OPINION_USD',
        DEFAULT_REPAIR_BUDGET_LIMITS.secondOpinionUsd,
        DEFAULT_REPAIR_BUDGET_LIMITS.secondOpinionUsd,
      ),
      typesafeAuditUsd: boundedPositiveNumber(
        env, 'SUTURA_TYPESAFE_AUDIT_USD',
        DEFAULT_REPAIR_BUDGET_LIMITS.typesafeAuditUsd,
        DEFAULT_REPAIR_BUDGET_LIMITS.typesafeAuditUsd,
      ),
      diffBytes: boundedPositiveInteger(
        env, 'SUTURA_REPAIR_DIFF_BYTES',
        DEFAULT_REPAIR_BUDGET_LIMITS.diffBytes,
        DEFAULT_REPAIR_BUDGET_LIMITS.diffBytes,
      ),
    }),
    search: {
      initialBranches: boundedPositiveInteger(env, 'SUTURA_SEARCH_INITIAL_BRANCHES', DEFAULT_SEARCH_LIMITS.initialBranches, DEFAULT_SEARCH_LIMITS.maximumTotalBranches),
      beamWidth: boundedPositiveInteger(env, 'SUTURA_SEARCH_BEAM_WIDTH', DEFAULT_SEARCH_LIMITS.beamWidth, DEFAULT_SEARCH_LIMITS.maximumTotalBranches),
      maximumDepth: boundedPositiveInteger(env, 'SUTURA_SEARCH_MAX_DEPTH', DEFAULT_SEARCH_LIMITS.maximumDepth, DEFAULT_SEARCH_LIMITS.maximumDepth),
      maximumTotalBranches: boundedPositiveInteger(env, 'SUTURA_SEARCH_MAX_TOTAL_BRANCHES', DEFAULT_SEARCH_LIMITS.maximumTotalBranches, DEFAULT_SEARCH_LIMITS.maximumTotalBranches),
    },
  };

  const runtime = optional(env, 'SUTURA_RUNTIME');
  if (runtime !== undefined && runtime !== 'auto' && runtime !== 'node' && runtime !== 'python') {
    throw new ConfigError('SUTURA_RUNTIME must be auto, node, or python');
  }
  if (runtime === 'node' || runtime === 'python') config.runtimeId = runtime;

  const tavilyApiKey = optional(env, 'TAVILY_API_KEY');
  if (tavilyApiKey !== undefined) {
    config.tavilyApiKey = tavilyApiKey;
  }

  const openaiApiKey = optional(env, 'OPENAI_API_KEY');
  if (openaiApiKey !== undefined) {
    config.openaiApiKey = openaiApiKey;
  }

  const typesafeApiKey = optional(env, 'TYPESAFE_API_KEY');
  if (typesafeApiKey !== undefined) {
    config.typesafeApiKey = typesafeApiKey;
  }

  const contreeToken = optional(env, 'CONTREE_TOKEN');
  if (contreeToken !== undefined) {
    config.contreeToken = contreeToken;
  }

  const contreeProject = optional(env, 'CONTREE_PROJECT');
  if (contreeProject !== undefined) {
    config.contreeProject = contreeProject;
  }

  if (config.search.initialBranches > config.search.maximumTotalBranches) {
    throw new ConfigError('SUTURA_SEARCH_INITIAL_BRANCHES must not exceed SUTURA_SEARCH_MAX_TOTAL_BRANCHES');
  }
  if (config.search.beamWidth > config.search.maximumTotalBranches) {
    throw new ConfigError('SUTURA_SEARCH_BEAM_WIDTH must not exceed SUTURA_SEARCH_MAX_TOTAL_BRANCHES');
  }

  return config;
}
