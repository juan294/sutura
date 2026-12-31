import { createHash } from 'node:crypto';

import { describe, expect, it, vi } from 'vitest';

import { DEFAULT_MODELS, loadConfig, SECOND_APPROVER_MODEL } from '../config.js';
import { reserveRecoveryAudit } from '../diagnose/hypotheses-budget.js';
import { BudgetExceededError, RepairBudget } from '../engine/repair-budget.js';
import type { Executor } from '../executor/types.js';
import type { HealLlm } from '../heal.js';
import { DEFAULT_MODEL_PRICES, SECOND_APPROVER_PRICE } from '../llm/cost.js';
import { createTokenFactoryClient } from '../llm/token-factory.js';
import { createDefaultRepositoryPolicy } from '../policy/load.js';
import { adjudicate, type AdjudicationContext } from './adjudicate.js';

const CONTEXT: AdjudicationContext = {
  diagnosis: { class: 'build', confidence: 0.9, signals: ['mechanical:build'], failingCmd: 'pnpm test', errorExcerpt: 'failed' },
  diff: '+a', beforeLog: 'failed', afterLog: 'passed',
};
const yes = { approved: true, reasoning: 'Repairs the cause.' };
const no = { approved: false, reasoning: 'Hides the failure.' };

/** The production client against a recorded-shape provider; `answer` decides for each model. */
function client(answer: (model: string) => object | string, recordedAudit = false, promptTokens = 1_000) {
  const requests: { model: string; max_tokens: number; messages: { content: string }[] }[] = [];
  const llm = createTokenFactoryClient({ apiKey: 'test-key', recordedReplay: true, recordedAudit }, {
    sleep: async () => {},
    fetch: async (_url, init) => {
      const request = JSON.parse(String(init?.body)) as (typeof requests)[number];
      requests.push(request);
      const value = answer(request.model);
      return new Response(JSON.stringify({
        id: 'reply', model: request.model,
        choices: [{ finish_reason: 'stop', message: { role: 'assistant', content: typeof value === 'string' ? value : JSON.stringify(value) } }],
        usage: { prompt_tokens: promptTokens, completion_tokens: 100 },
      }), { status: 200 });
    },
  });
  return { llm, requests, models: () => requests.map(({ model }) => model) };
}

describe('two required approvers', () => {
  it('approves only when both models approve, and bills each at its own price', async () => {
    const { llm, requests, models } = client(() => yes);
    const result = await adjudicate(llm, CONTEXT);
    expect(result.approved).toBe(true);
    expect(result.reasoning).toContain(DEFAULT_MODELS.ultra);
    expect(result.reasoning).toContain(SECOND_APPROVER_MODEL);
    expect(models()).toEqual([DEFAULT_MODELS.ultra, SECOND_APPROVER_MODEL]);
    expect(requests.map(({ max_tokens }) => max_tokens)).toEqual([8_192, 8_192]);
    expect(requests[1]!.messages).toEqual(requests[0]!.messages);
    expect(llm.ledger.entries.map(({ model, usd }) => [model, usd])).toEqual([
      [DEFAULT_MODELS.ultra, (1_000 * DEFAULT_MODEL_PRICES.ultra.input + 100 * DEFAULT_MODEL_PRICES.ultra.output) / 1e6],
      [SECOND_APPROVER_MODEL, (1_000 * SECOND_APPROVER_PRICE.input + 100 * SECOND_APPROVER_PRICE.output) / 1e6],
    ]);
  });

  it('keeps the writer and both approvers different', () => {
    expect(new Set([DEFAULT_MODELS.super, DEFAULT_MODELS.ultra, SECOND_APPROVER_MODEL]).size).toBe(3);
    expect(() => loadConfig({ NEBIUS_API_KEY: 'key', SUTURA_MODEL_ULTRA: SECOND_APPROVER_MODEL })).toThrow(/two different models/u);
  });

  it('refuses when only the second approver refuses, and names it', async () => {
    const { llm } = client((model) => model === SECOND_APPROVER_MODEL ? no : yes);
    const result = await adjudicate(llm, CONTEXT);
    expect(result).toEqual({ approved: false, reasoning: `REFUSED by the second approver (${SECOND_APPROVER_MODEL}): ${no.reasoning}` });
  });

  it('does not pay for the second approver after a refusal', async () => {
    const { llm, models } = client(() => no);
    const result = await adjudicate(llm, CONTEXT);
    expect(result).toEqual({ approved: false, reasoning: `REFUSED by the first approver (${DEFAULT_MODELS.ultra}): ${no.reasoning}` });
    expect(models()).toEqual([DEFAULT_MODELS.ultra]);
  });

  it.each([['first', DEFAULT_MODELS.ultra, 1], ['second', SECOND_APPROVER_MODEL, 2]] as const)('refuses an unreadable answer of the %s approver without another request', async (name, model, calls) => {
    const { llm, requests } = client((asked) => asked === model ? 'I think it is fine.' : yes);
    const result = await adjudicate(llm, CONTEXT);
    expect(result.approved).toBe(false);
    expect(result.reasoning).toContain(`the ${name} approver (${model}) gave no valid answer`);
    expect(requests).toHaveLength(calls);
  });

  it('replays a run up to v0.5.3 with its one approver, instructions and retry', async () => {
    const { llm, models, requests } = client(() => no, true);
    expect(await adjudicate(llm, CONTEXT)).toEqual(no);
    expect(models()).toEqual([DEFAULT_MODELS.ultra]);
    expect(createHash('sha256').update(requests[0]!.messages[0]!.content).digest('hex')).toBe('c9c4f7e5dfa0a487252c0d7036917aa58053244dfeb715c0503bd7bc2c27b53a');
    const unclear = client(() => 'unclear', true);
    expect((await adjudicate(unclear.llm, CONTEXT)).approved).toBe(false);
    expect(unclear.requests).toHaveLength(2);
  });
});

describe('budget of two approvers', () => {
  const executor = { run: vi.fn(), cancel: vi.fn(), runMany: vi.fn(), importImage: vi.fn(), snapshot: vi.fn(), operationCapacity: () => ({ limit: 1, active: 0, available: 1 }) } as unknown as Executor;
  const reserve = (llm: HealLlm, budget: RepairBudget) => reserveRecoveryAudit({ llm, executor, budget, policy: createDefaultRepositoryPolicy() });

  it('holds one full answer of each approver and leaves room for three repair attempts', () => {
    const budget = new RepairBudget();
    reserve(client(() => yes).llm, budget);
    const held = budget.snapshot();
    const input = Math.ceil(33_000 / 3);
    expect(held.inferenceCostUsd).toBeCloseTo((input * (1.32 + 1.4) + 8_192 * (3.96 + 4.4)) / 1e6, 5);
    expect(held.modelTurns).toBe(2);
    expect(Math.floor((budget.limits.inferenceCostUsd - held.inferenceCostUsd) / 0.05)).toBe(3);
  });

  it('pays both approvers from the reservation for the largest accepted request', async () => {
    const { llm, models } = client(() => yes);
    const budget = new RepairBudget();
    const ports = reserve(llm, budget);
    // Spend everything that the reservation does not protect.
    budget.reserveModelTurn(budget.limits.inferenceCostUsd - budget.snapshot().inferenceCostUsd - 1e-9);
    const result = await adjudicate(ports.llm, { ...CONTEXT, diff: `+${'a'.repeat(26_000)}` });
    expect(result.approved).toBe(true);
    expect(models()).toEqual([DEFAULT_MODELS.ultra, SECOND_APPROVER_MODEL]);
    await expect(ports.llm.chat('ultra', [], { maxTokens: 8_192 })).rejects.toThrow(BudgetExceededError);
  });

  it('audits every patch that v0.5.3 could audit', async () => {
    const audits = async (recorded: boolean, size: number) => {
      const ports = reserve(client(() => yes, recorded).llm, new RepairBudget());
      return adjudicate(ports.llm, { ...CONTEXT, diff: `+${'a'.repeat(size)}` }).then(({ approved }) => approved, () => false);
    };
    let largest = 26_000;
    while (await audits(true, largest + 50)) largest += 50;
    expect(largest).toBeLessThan(32_000);
    expect(await audits(false, largest)).toBe(true);
    expect(await audits(false, largest + 500)).toBe(false);
  });

  it('stops the run, and refuses nothing, when an answer costs more than its reservation', async () => {
    const { llm, requests } = client(() => yes, false, 30_000);
    const ports = reserve(llm, new RepairBudget());
    await expect(adjudicate(ports.llm, CONTEXT)).rejects.toThrow(BudgetExceededError);
    expect(requests).toHaveLength(1);
  });

  it('keeps 120 seconds free for the rerun and both answers', () => {
    const budget = new RepairBudget({}, () => 0);
    reserve(client(() => yes).llm, budget);
    expect(budget.remainingElapsedTimeSec()).toBe(budget.limits.elapsedTimeSec - 120);
  });

  it('keeps the cost and time reservation of a run up to v0.5.3', () => {
    const budget = new RepairBudget({}, () => 0);
    reserve(client(() => yes, true).llm, budget);
    expect(budget.snapshot().inferenceCostUsd).toBeCloseTo(2 * (32_000 + 4_096 * 3) / 1e6, 6);
    expect(budget.remainingElapsedTimeSec()).toBe(budget.limits.elapsedTimeSec - 60);
  });
});
