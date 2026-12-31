import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import { readFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, expect, it, vi } from 'vitest';

import { adjudicate, secondOpinion } from './audit/adjudicate.js';
import { auditOnly } from './audit-only.js';
import { prepareRuntimeChallenges } from './challenges/runtime.js';
import { DEFAULT_MODELS, RETIRED_VERIFIED_MODELS, SECOND_APPROVER_MODEL } from './config.js';
import { InMemoryExecutor, type InMemoryRunResult } from './executor/memory.js';
import type { Executor } from './executor/types.js';
import { healCase, type HealLlm } from './heal.js';
import { DEFAULT_MODEL_PRICES } from './llm/cost.js';
import { NebiusApiError, type HttpResponse } from './llm/nebius.js';
import { watchRemovedModel } from './llm/removed-model.js';
import { runSuperRepairProviderContractCanary, verifyServedModels } from './llm/provider-contract-canary.js';
import { DEFAULT_ROUTING_PROFILE_ID } from './llm/router.js';
import { createTokenFactoryClient } from './llm/token-factory.js';
import type { TierLlm } from './llm/types.js';
import { createDefaultRepositoryPolicy } from './policy/load.js';
import { describeTerminalRecovery } from './report/terminal-recovery.js';
import { evaluateRuntimeCandidate } from './verification/runtime.js';

// Real Token Factory answers captured on 2026-12-31, ten days after Nebius removed the Ultra model.
const captured = <T>(name: string): T => JSON.parse(readFileSync(
  new URL(`./llm/__fixtures__/token-factory-models-2026-12-31/${name}.json`, import.meta.url), 'utf8')) as T;
const REMOVED = captured<{ status: number; body: string }>('ultra-removed');
const MODEL_LIST = captured<{ body: { data: Array<{ id: string }> } }>('model-list');

const http = (status: number, body: string): HttpResponse => ({
  ok: status === 200, status, headers: { get: () => null },
  async json() { return JSON.parse(body) as unknown; }, async text() { return body; },
});
const removedModel = (): NebiusApiError => NebiusApiError.fromResponse(REMOVED.status, REMOVED.body);

const DIAGNOSIS = { class: 'test-assertion' as const, confidence: 0.95, signals: ['assertion'], failingCmd: 'pnpm test', errorExcerpt: 'expected 3 to be 2' };
const DIFF = 'diff --git a/page-count.js b/page-count.js\n--- a/page-count.js\n+++ b/page-count.js\n@@ -1 +1 @@\n-export function pageCount(items, size) { return Math.floor(items / size) + 1; }\n+export function pageCount(items, size) { return Math.ceil(items / size); }\n';
const CONTEXT = { diagnosis: DIAGNOSIS, diff: DIFF, beforeLog: 'AssertionError', afterLog: 'Tests passed' };

describe('a model that the provider removed', () => {
  it('is typed from the captured answer and is requested only once', async () => {
    const fetch = vi.fn().mockResolvedValue(http(REMOVED.status, REMOVED.body));
    const client = createTokenFactoryClient({ apiKey: 'test-key' }, { fetch, sleep: async () => {} });
    await expect(client.chat('ultra', [{ role: 'user', content: 'x' }])).rejects.toMatchObject({
      status: 404, code: 'model-unavailable', stage: 'provider-operation',
    });
    expect(fetch).toHaveBeenCalledTimes(1);
  });

  it('is not assumed from any other HTTP 404', () => {
    expect(NebiusApiError.fromResponse(404, '{"detail":"Not Found"}').code).toBeUndefined();
    expect(NebiusApiError.fromResponse(404, 'gateway page').code).toBeUndefined();
    expect(NebiusApiError.fromResponse(400, REMOVED.body).code).toBeUndefined();
  });

  it('names the recovery and does not claim that another run can help', () => {
    const recovery = describeTerminalRecovery(removedModel());
    expect(recovery).toMatchObject({ code: 'model-unavailable', stage: 'provider-operation' });
    expect(recovery?.nextAction).toMatch(/Update Sutura/u);
    expect(recovery?.nextAction).toMatch(/cannot succeed/u);
  });

  it('receives no request after its removal is known, and neither does any other model', async () => {
    const chat = vi.fn(async (tier: string) => { if (tier === 'super') throw removedModel(); return { text: tier }; });
    const watch = watchRemovedModel({ chat });
    await expect(watch.llm.chat('nano', [])).resolves.toEqual({ text: 'nano' });
    expect(watch.removed()).toBeUndefined();
    await expect(watch.llm.chat('super', [])).rejects.toMatchObject({ code: 'model-unavailable' });
    await expect(watch.llm.chat('ultra', [])).rejects.toMatchObject({ code: 'model-unavailable' });
    expect(watch.removed()).toMatchObject({ code: 'model-unavailable' });
    expect(chat.mock.calls.map(([tier]) => tier)).toEqual(['nano', 'super']);
  });

  it('stops the audit when either approver is missing, and on the retry of a recorded run', async () => {
    await expect(adjudicate({ chat: async () => { throw removedModel(); } }, CONTEXT)).rejects.toMatchObject({ code: 'model-unavailable' });
    await expect(adjudicate({
      chat: async (_tier, _messages, options) => { if (options?.approver === 'second') throw removedModel(); return { text: '{"approved":true,"reasoning":"Repairs the cause."}' }; },
    }, CONTEXT)).rejects.toMatchObject({ code: 'model-unavailable' });
    let calls = 0;
    await expect(adjudicate({
      modelId: () => RETIRED_VERIFIED_MODELS.ultra[0],
      chat: async () => { if (calls++ === 0) return { text: 'not json' }; throw removedModel(); },
    }, CONTEXT)).rejects.toMatchObject({ code: 'model-unavailable' });
    expect(calls).toBe(2);
  });

  it('keeps every other audit failure a refusal, and the optional second opinion a skip', async () => {
    await expect(adjudicate({ chat: async () => { throw new NebiusApiError('failed', 503, 'unavailable'); } }, CONTEXT))
      .resolves.toMatchObject({ approved: false, reasoning: expect.stringContaining('REFUSED') });
    await expect(adjudicate({ chat: async () => ({ text: '{"approved":false,"reasoning":"Weakens a test."}' }) }, CONTEXT))
      .resolves.toEqual({ approved: false, reasoning: `REFUSED by the first approver (${DEFAULT_MODELS.ultra}): Weakens a test.` });
    await expect(secondOpinion({ chat: async () => { throw removedModel(); } }, CONTEXT)).resolves.toMatchObject({ status: 'skipped' });
  });

  it('is an infrastructure stop in the gate stack, while a real refusal still fails the gate', async () => {
    const executor = { run: vi.fn(async () => ({ imageId: 'result', exitCode: 0, stdout: 'passed', stderr: '', metrics: {} })) } as unknown as Executor;
    const policy = createDefaultRepositoryPolicy();
    const evaluate = async (chat: () => Promise<{ text: string }>) => {
      const llm = { chat } as unknown as HealLlm;
      const prepared = await prepareRuntimeChallenges({ executor, llm, policy, baselineImage: 'baseline', policyBaseSha: '', policyHash: '', baselineSnapshotHash: '', failureExcerpt: 'failed', baselineSources: [] });
      return evaluateRuntimeCandidate({ executor, llm, policy, prepared, baselineImage: 'baseline', winner: { candidate: { id: 'candidate', diff: DIFF, rationale: 'repair' }, imageId: 'candidate', nodeId: 'node', held: true, exitCode: 0 }, diagnosis: DIAGNOSIS, beforeLog: 'failed', suiteCommand: 'pnpm test' });
    };
    const stopped = await evaluate(async () => { throw removedModel(); });
    expect(stopped.verification).toMatchObject({ status: 'infra-stop', blockingGate: 'adjudication' });
    expect(stopped.verdict.approved).toBe(false);
    expect(stopped.verdict.reasoning).not.toContain('REFUSED');
    const refused = await evaluate(async () => ({ text: '{"approved":false,"reasoning":"Weakens a test."}' }));
    expect(refused.verification).toMatchObject({ status: 'failed', blockingGate: 'adjudication' });
    expect(refused.verdict).toMatchObject({ approved: false, reasoning: `REFUSED by the first approver (${DEFAULT_MODELS.ultra}): Weakens a test.` });
  });

  it.each(['nano', 'ultra'])('stops an audit-only request without the %s model', async (missing) => {
    const log = (code: number) => `Run pnpm test\nProcess completed with exit code ${code}.\n`;
    await expect(auditOnly({
      llm: { chat: async (tier) => { if (tier === missing) throw removedModel(); return { text: JSON.stringify(DIAGNOSIS) }; } },
      cost: { entries: [], totalUsd: () => 0 }, beforeLog: log(1), afterLog: log(0), candidateDiff: DIFF,
      policy: createDefaultRepositoryPolicy(), policyEvidence: { baseRef: 'local', baseSha: 'local', policySha: 'local' },
    })).rejects.toMatchObject({ code: 'model-unavailable' });
  });

  it.each<[string, { removed?: string[]; unavailable?: string[]; approve?: boolean; outcome?: string; timeEnds?: boolean }]>([
    ['a removed audit model stops the run', { removed: ['ultra'] }],
    ['a removed repair model stops the run', { removed: ['super'] }],
    ['a removed model stops the run when its time also ends', { removed: ['super'], timeEnds: true }],
    ['a removed diagnosis model stops the run', { removed: ['nano'] }],
    ['another provider failure still ends as gave-up', { unavailable: ['super'], outcome: 'gave-up' }],
    ['a real refusal still ends as refused', { approve: false, outcome: 'refused' }],
    ['an approval still ends as fixed', { outcome: 'fixed' }],
  ])('in a whole repair: %s', async (_name, scenario) => {
    const directory = await mkdtemp(join(tmpdir(), 'sutura-missing-model-'));
    const before = 'export function pageCount(items, size) { return Math.floor(items / size) + 1; }\n';
    const after = 'export function pageCount(items, size) { return Math.ceil(items / size); }\n';
    const failureLog = ' FAIL case.test.js > page count\nAssertionError: expected 3 to be 2\n';
    const result = (exitCode = 0): InMemoryRunResult => ({ exitCode, stdout: exitCode ? failureLog : 'Tests passed', stderr: '', truncated: false, metrics: {} });
    let baselineReached = false;
    const executor = new InMemoryExecutor((command) => {
      if (command.includes('git apply - && git diff')) return { ...result(), stdout: DIFF };
      if (command.includes('SUTURA_TRIAGE_ATTEMPT')) return result(1);
      if (command.includes('pnpm test') && !baselineReached) { baselineReached = true; return result(1); }
      return result();
    });
    const requests: string[] = [];
    let elapsedMs = 0;
    const llm: TierLlm<'nano' | 'super' | 'ultra'> = {
      modelQuote: tier => ({ role: tier, modelId: DEFAULT_MODELS[tier], price: DEFAULT_MODEL_PRICES[tier], profileId: DEFAULT_ROUTING_PROFILE_ID }),
      chat: async (tier) => {
        requests.push(tier);
        if (scenario.removed?.includes(tier)) {
          if (scenario.timeEnds) elapsedMs = 86_400_000;
          throw removedModel();
        }
        if (scenario.unavailable?.includes(tier)) throw new NebiusApiError('failed', 503, 'unavailable');
        if (tier === 'nano') return { usd: 0, text: JSON.stringify({ ...DIAGNOSIS, errorExcerpt: failureLog }) };
        if (tier === 'super') return { usd: 0, text: JSON.stringify({ replacement: after }) };
        return { usd: 0, text: JSON.stringify({ approved: scenario.approve !== false, reasoning: 'Scripted audit' }) };
      },
    };
    try {
      await writeFile(join(directory, 'page-count.js'), before);
      await writeFile(join(directory, 'package.json'), JSON.stringify({ name: 'local-case', version: '1.0.0', type: 'module', scripts: { test: 'vitest run' } }));
      const run = healCase({
        runId: 'missing-model', repo: 'fixture/missing-model', caseDir: directory,
        failureCommand: 'pnpm test', executor, llm, cost: { entries: [], totalUsd: () => 0 }, triageN: 5, raceK: 1,
        search: { initialBranches: 1, beamWidth: 1, maximumDepth: 1, maximumTotalBranches: 1 },
        clockNow: () => Date.now() + elapsedMs,
        readSourceContext: async () => ({ sources: [{ path: 'page-count.js', startLine: 1, content: before, truncated: false }] }),
        policy: createDefaultRepositoryPolicy(),
      });
      if (scenario.outcome) await expect(run).resolves.toMatchObject({ outcome: scenario.outcome });
      else {
        await expect(run).rejects.toMatchObject({ code: 'model-unavailable' });
        expect(requests.at(-1), 'no model request follows the removed one').toBe(scenario.removed?.[0]);
      }
    } finally { await rm(directory, { recursive: true, force: true }); }
  }, 30_000);
});

describe('verifyServedModels', () => {
  it('accepts the current defaults against the captured model list', async () => {
    const fetch = vi.fn().mockResolvedValue(http(200, JSON.stringify(MODEL_LIST.body)));
    await expect(verifyServedModels({ apiKey: 'test-key' }, { fetch })).resolves.toEqual(
      [...Object.values(DEFAULT_MODELS), SECOND_APPROVER_MODEL].sort());
    expect(fetch).toHaveBeenCalledTimes(1);
    expect(fetch.mock.calls[0]?.[0]).toBe('https://api.tokenfactory.nebius.com/v1/models');
    expect(fetch.mock.calls[0]?.[1]).toMatchObject({ method: 'GET' });
    expect(fetch.mock.calls[0]?.[1]).not.toHaveProperty('body');
  });

  it('names each role whose default model the captured list no longer holds', async () => {
    const without = { data: MODEL_LIST.body.data.filter(({ id }) => id !== DEFAULT_MODELS.ultra) };
    await expect(verifyServedModels({ apiKey: 'test-key' }, { fetch: vi.fn().mockResolvedValue(http(200, JSON.stringify(without))) }))
      .rejects.toThrow(new RegExp(`ultra: ${DEFAULT_MODELS.ultra.replace(/\./gu, '\\.')}`, 'u'));
    const withoutSecond = { data: MODEL_LIST.body.data.filter(({ id }) => id !== SECOND_APPROVER_MODEL) };
    await expect(verifyServedModels({ apiKey: 'test-key' }, { fetch: vi.fn().mockResolvedValue(http(200, JSON.stringify(withoutSecond))) }))
      .rejects.toThrow(`second approver: ${SECOND_APPROVER_MODEL}`);
    expect(MODEL_LIST.body.data.map(({ id }) => id)).not.toContain('nvidia/Nemotron-3-Ultra-550b-a55b');
  });

  it.each([
    ['an HTTP failure', http(500, 'failed')],
    ['an empty list', http(200, '{"object":"list","data":[]}')],
    ['a changed shape', http(200, '{"models":["nvidia/Nemotron-3.5-Super-VL"]}')],
  ])('fails on %s', async (_name, response) => {
    await expect(verifyServedModels({ apiKey: 'test-key' }, { fetch: vi.fn().mockResolvedValue(response) })).rejects.toThrow(/model list/u);
  });

  it('requires a key before any request', async () => {
    const fetch = vi.fn();
    await expect(verifyServedModels({ apiKey: ' ' }, { fetch })).rejects.toThrow(/NEBIUS_API_KEY/u);
    await expect(runSuperRepairProviderContractCanary({ apiKey: ' ' }, { fetch })).rejects.toThrow(/NEBIUS_API_KEY/u);
    expect(fetch).not.toHaveBeenCalled();
  });
});
