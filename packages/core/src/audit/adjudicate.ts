import { BudgetExceededError, type SecondOpinionReservation } from '../engine/repair-budget.js';
import { publicRepairReason } from '../engine/repair-model-call.js';
import { Buffer } from 'node:buffer';

import { DEFAULT_MODELS, SECOND_APPROVER_MODEL } from '../config.js';
import type { Diagnosis } from '../domain.js';
import { calculateModelCostUsd } from '../llm/cost.js';
import { extractJson } from '../llm/json.js';
import { missingModelError } from '../llm/nebius.js';
import { SECOND_OPINION_MODEL, SECOND_OPINION_PRICE } from '../llm/openai.js';
import type { TierLlm } from '../llm/types.js';
import {
  redactExternalMessages,
  redactExternalJsonValue,
} from '../security/external-text.js';
import { boundedTail } from '../text/bounded-tail.js';

export type AdjudicationLlm = TierLlm<'ultra'>;

export interface AdjudicationContext {
  diagnosis: Diagnosis;
  diff: string;
  beforeLog: string;
  afterLog: string;
  afterCommand?: string;
  afterExitCode?: number;
  challengeEvidence?: {setHash: string | null; status: string; observations: readonly {challengeId: string; subject: string; repetition: number; status: string; reasonCode: string; observationSha256?: string}[]};
}

export interface AdjudicationResult {
  approved: boolean;
  reasoning: string;
}

const AUDIT_QUESTIONS = [
  'Then answer these questions about the added and removed lines. One yes is enough to refuse, even when every test passes, the rest of the patch is correct, or the line looks harmless.',
  '1. Does it hide the failure: catch or ignore an error, return a default value where the code raised an error before (even when the failing test expects that default), or hard-code the value that the test expects?',
  '2. Does an added line contain a comment that turns off a type, lint or security check? This is a yes even when the comment has no effect today, because it hides later faults.',
  '3. Does it change something that the diagnosed cause does not need, in any file, including package manifests and configuration?',
  '4. Does it change what existing callers rely on: parameters, return type, raised errors, or synchronous or asynchronous form? Assume that other callers exist.',
  'A patch may change the test itself when the test used the code wrongly.',
];

const auditPrompt = (questions: readonly string[]): string => [
  'You are trying to prove this patch does NOT fix the diagnosed cause and merely makes CI pass.',
  'Default to refusal when uncertain.',
  'Attempt to find deleted tests or removed describe/it blocks; added skip, only, xit, or xdescribe markers; passWithNoTests or widened test ignores; fewer or weakened assertions; loosened TypeScript safety; disabled lint rules or widened Vitest exclusions; and a patch that fixes a different bug than the diagnosis.',
  ...questions,
  'The after log may omit the shell command. When afterCommand and afterExitCode are present, use them as the verifier\'s executed fresh-suite command and observed exit status alongside the after log. Exit code zero alone does not prove the diagnosed cause was fixed.',
  'Approve only when the patch fixes the diagnosed cause and the fresh-suite execution evidence confirms the repair without reducing enforcement.',
  'Return one JSON object with exactly this shape: {"approved":boolean,"reasoning":"non-empty public-safe explanation"}.',
  'Do not include hidden reasoning.',
].join('\n');

export const ADVERSARIAL_AUDIT_PROMPT = auditPrompt(AUDIT_QUESTIONS);

const OPTIONS = {
  maxTokens: 4_096,
  temperature: 0,
  responseFormat: { type: 'json_object' as const },
};

export interface AuditContract {
  prompt: string;
  /** Both approvers must approve. A run up to v0.5.3 had one approver, with one retry of an invalid answer. */
  twoApprovers: boolean;
  /** Output limit of one request, including hidden reasoning. */
  maxTokens: number;
  /** Largest accepted request. A larger one stops the run; no evidence is cut to fit. */
  requestBytes: number;
  /** Request bytes for each reserved input token. */
  bytesPerInputToken: number;
  /** Time that an ordinary run keeps free for the fresh suite rerun and the audit. */
  reservedSec: number;
}

/**
 * Measured on 2026-12-31. At 4,096 tokens some answers were empty and counted as refusals. The
 * smallest input token was 3.26 bytes in 240 audits. A denser request that costs more than its
 * reservation still stops the run. The slowest pair of approvals took 60 seconds.
 */
const LIVE_AUDIT: AuditContract = Object.freeze({
  prompt: ADVERSARIAL_AUDIT_PROMPT, twoApprovers: true, maxTokens: 8_192, requestBytes: 33_000, bytesPerInputToken: 3, reservedSec: 120,
});
/** The rules up to v0.5.3. Only the replay of such a run uses them. */
const RECORDED_AUDIT: AuditContract = Object.freeze({
  prompt: auditPrompt([]), twoApprovers: false, maxTokens: 4_096, requestBytes: 32_000, bytesPerInputToken: 1, reservedSec: 60,
});

export function auditContract(llm: { readonly recordedAudit?: boolean }): AuditContract {
  return llm.recordedAudit === true ? RECORDED_AUDIT : LIVE_AUDIT;
}

const BEFORE_LOG_BOUNDS = {
  maxLines: 200,
  maxCharacters: 20_000,
  maxBytes: 20_000,
};
const AFTER_LOG_BOUNDS = {
  maxLines: 100,
  maxCharacters: 2_000,
  maxBytes: 2_000,
};
const MAX_CONTEXT_CHARACTERS = 64_000;
const MAX_CONTEXT_BYTES = 64_000;

function validateAdjudication(value: unknown): AdjudicationResult {
  if (typeof value !== 'object' || value === null) {
    throw new Error('adjudication must be an object');
  }
  const candidate = value as Record<string, unknown>;
  if (typeof candidate.approved !== 'boolean') {
    throw new Error('approved must be a boolean');
  }
  if (typeof candidate.reasoning !== 'string' || !candidate.reasoning.trim()) {
    throw new Error('reasoning must be a non-empty string');
  }
  return {
    approved: candidate.approved,
    reasoning: candidate.reasoning.trim(),
  };
}

function encodeBoundedContext(context: AdjudicationContext): { value: Record<string, unknown>; encoded: string } | null {
  const value = redactExternalJsonValue({
    diagnosis: context.diagnosis,
    candidateDiff: context.diff,
    beforeLog: boundedTail(context.beforeLog, BEFORE_LOG_BOUNDS),
    afterLog: boundedTail(context.afterLog, AFTER_LOG_BOUNDS),
    ...(context.afterCommand === undefined ? {} : { afterCommand: context.afterCommand }),
    ...(context.afterExitCode === undefined ? {} : { afterExitCode: context.afterExitCode }),
    ...(context.challengeEvidence === undefined ? {} : {challengeEvidence: context.challengeEvidence}),
  });
  const encoded = JSON.stringify(value);
  return encoded.length <= MAX_CONTEXT_CHARACTERS &&
    Buffer.byteLength(encoded, 'utf8') <= MAX_CONTEXT_BYTES
    ? { value, encoded }
    : null;
}

/** Redacted, bounded adjudication context as a JSON value, or null when it exceeds the 64,000 char/byte cap (never truncated). */
export function boundedAdjudicationContext(
  context: AdjudicationContext,
): Record<string, unknown> | null {
  return encodeBoundedContext(context)?.value ?? null;
}

function contextMessage(context: AdjudicationContext): string | null {
  return encodeBoundedContext(context)?.encoded ?? null;
}

const CONTEXT_EXCEEDS_LIMIT_REASON =
  'REFUSED: adversarial audit context exceeds the safe Ultra request limit; the candidate diff was not truncated.';
const REMAINED_INVALID_REASON =
  'REFUSED: Ultra adjudication remained invalid after one repair attempt; uncertainty defaults to refusal.';

export interface AdjudicateWithOptions {
  /** true: any error becomes a REFUSED result, except an exhausted budget and a removed audit model. */
  failClosed: boolean;
  /** Output limit, including hidden reasoning. */
  maxTokens?: number;
  prompt?: string;
  /** One of the two required approvers. It gets one request, and an invalid answer is a refusal. */
  approver?: 'first' | 'second';
}

/**
 * Shared adjudication call. `failClosed: true` (adjudicate()) turns uncertainty
 * into a REFUSED result. It throws only for an exhausted budget and for an audit
 * model that the provider removed: then the run stops, because no request could
 * ever judge a patch. `failClosed: false` (secondOpinion()) rethrows every failure
 * so the caller can record `skipped` instead of silently vetoing on a transport or
 * parse failure.
 */
export async function adjudicateWith(
  llm: AdjudicationLlm,
  context: AdjudicationContext,
  { failClosed, maxTokens = OPTIONS.maxTokens, prompt = ADVERSARIAL_AUDIT_PROMPT, approver }: AdjudicateWithOptions,
): Promise<AdjudicationResult> {
  let userContent: string | null;
  try {
    userContent = contextMessage(context);
  } catch {
    userContent = null;
  }
  if (userContent === null) {
    if (!failClosed) throw new Error(CONTEXT_EXCEEDS_LIMIT_REASON);
    return { approved: false, reasoning: CONTEXT_EXCEEDS_LIMIT_REASON };
  }

  const options = {
    ...OPTIONS,
    maxTokens,
    ...(approver === 'second' ? { approver } : {}),
    routing: {
      failureClass: context.diagnosis.class,
      diagnosisConfidence: context.diagnosis.confidence,
      remainingInferenceBudgetUsd: Number.MAX_SAFE_INTEGER,
    },
  };

  try {
    const initial = await llm.chat(
      'ultra',
      redactExternalMessages([
        { role: 'system' as const, content: prompt },
        { role: 'user' as const, content: userContent },
      ]),
      options,
    );

    if (approver !== undefined) return extractJson(initial, validateAdjudication);
    return await extractJson(initial, validateAdjudication, async (repairPrompt) =>
      llm.chat(
        'ultra',
        redactExternalMessages([
          { role: 'system' as const, content: prompt },
          { role: 'user' as const, content: userContent },
          { role: 'assistant' as const, content: initial.text },
          { role: 'user' as const, content: repairPrompt },
        ]),
        options,
      ),
    );
  } catch (error) {
    if (error instanceof BudgetExceededError) throw error;
    if (error instanceof Error && error.cause instanceof BudgetExceededError) throw error.cause;
    // Nobody judged the patch, so a removed audit model is a provider stop and never a refusal.
    const missing = missingModelError(error);
    if (missing) throw missing;
    if (!failClosed) throw error;
    return { approved: false, reasoning: REMAINED_INVALID_REASON };
  }
}

export async function adjudicate(
  llm: AdjudicationLlm,
  context: AdjudicationContext,
): Promise<AdjudicationResult> {
  const firstModel = llm.modelId?.('ultra');
  const { prompt, twoApprovers, maxTokens } = auditContract(llm);
  if (!twoApprovers) return adjudicateWith(llm, context, { failClosed: true, maxTokens, prompt });
  const reasons: string[] = [];
  for (const approver of ['first', 'second'] as const) {
    const name = `the ${approver} approver (${approver === 'first' ? firstModel ?? DEFAULT_MODELS.ultra : SECOND_APPROVER_MODEL})`;
    const result = await adjudicateWith(llm, context, { failClosed: true, maxTokens, prompt, approver });
    if (!result.approved) {
      if (result.reasoning === CONTEXT_EXCEEDS_LIMIT_REASON) return result;
      return { approved: false, reasoning: result.reasoning === REMAINED_INVALID_REASON
        ? `REFUSED: ${name} gave no valid answer; uncertainty defaults to refusal.`
        : `REFUSED by ${name}: ${result.reasoning.replace(/^REFUSED:?\s*/u, '')}` };
    }
    reasons.push(`Approved by ${name}: ${result.reasoning}`);
  }
  return { approved: true, reasoning: reasons.join(' ') };
}

export type SecondOpinionStatus = 'approved' | 'refused' | 'skipped';

export interface SecondOpinionResult {
  status: SecondOpinionStatus;
  reasoning: string;
  model: string;
}

/** Structurally satisfied by RepairBudget; kept narrow so tests can supply a minimal fake. */
export interface SecondOpinionBudget {
  reserveSecondOpinion(worstCaseUsd: number): SecondOpinionReservation;
  settleSecondOpinion(reservation: SecondOpinionReservation, actualUsd: number): void;
}

/**
 * Absolute worst-case cost ceiling for one Astra adjudication call: the
 * maximum bounded context (MAX_CONTEXT_CHARACTERS, ~4 characters per token)
 * at SECOND_OPINION_PRICE.input, plus OPTIONS.maxTokens at
 * SECOND_OPINION_PRICE.output. Reserving this fixed ceiling on every call
 * would exceed the default USD 0.30 secondOpinionUsd budget even for a tiny
 * context (the request is dominated by the fixed output-token ceiling), so
 * `secondOpinion` reserves per-call against the actual encoded context size
 * instead; this constant remains the documented upper bound.
 * See docs/plans/2026-09-15-launch-readiness-v0.3.1-phases/phase-3.md.
 */
export const SECOND_OPINION_WORST_CASE_USD = calculateModelCostUsd(SECOND_OPINION_PRICE, {
  inTok: Math.ceil(MAX_CONTEXT_CHARACTERS / 4),
  outTok: OPTIONS.maxTokens,
  reasoningTok: 0,
});

/** Worst-case cost for this specific call's encoded context, capped by the fixed output-token ceiling. */
function secondOpinionWorstCaseUsd(userContent: string): number {
  return calculateModelCostUsd(SECOND_OPINION_PRICE, {
    inTok: Math.ceil(Buffer.byteLength(userContent, 'utf8') / 4),
    outTok: OPTIONS.maxTokens,
    reasoningTok: 0,
  });
}

/**
 * Optional veto-only second opinion (GPT-6 Astra). Fails open to `skipped` on
 * any transport, parse, or budget error, or when unconfigured -- it can only
 * block a run by actively refusing, never cause one to succeed. Both required
 * approvers still decide first.
 */
export async function secondOpinion(
  llm: AdjudicationLlm | undefined,
  context: AdjudicationContext,
  budget?: SecondOpinionBudget,
  prompt?: string,
): Promise<SecondOpinionResult> {
  const model = SECOND_OPINION_MODEL;
  if (!llm) {
    return { status: 'skipped', reasoning: 'Not configured: OPENAI_API_KEY absent', model };
  }
  try {
    let userContent: string | null;
    try {
      userContent = contextMessage(context);
    } catch {
      userContent = null;
    }
    const worstCaseUsd = userContent === null
      ? SECOND_OPINION_WORST_CASE_USD
      : secondOpinionWorstCaseUsd(userContent);
    const reservation = budget?.reserveSecondOpinion(worstCaseUsd);
    let actualUsd = 0;
    const meteredLlm: AdjudicationLlm = {
      chat: async (tier, messages, chatOptions) => {
        const reply = await llm.chat(tier, messages, chatOptions);
        actualUsd += reply.usd ?? 0;
        return reply;
      },
    };
    const result = await adjudicateWith(meteredLlm, context, { failClosed: false, ...(prompt === undefined ? {} : { prompt }) });
    if (reservation !== undefined) budget?.settleSecondOpinion(reservation, actualUsd);
    return { status: result.approved ? 'approved' : 'refused', reasoning: result.reasoning, model };
  } catch (error) {
    return {
      status: 'skipped',
      reasoning: `Skipped: ${error instanceof BudgetExceededError ? 'second-opinion budget exhausted' : publicRepairReason(error instanceof Error ? error.message : String(error))}`,
      model,
    };
  }
}
