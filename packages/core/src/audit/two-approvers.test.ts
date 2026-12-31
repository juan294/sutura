import { describe, expect, it, vi } from 'vitest';

import { DEFAULT_MODELS, loadConfig, RETIRED_VERIFIED_MODELS, SECOND_APPROVER_MODEL } from '../config.js';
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
function client(answer: (model: string) => object | string, models = { ...DEFAULT_MODELS } as Record<keyof typeof DEFAULT_MODELS, string>) {
  const requests: { model: string; max_tokens: number; messages: unknown[] }[] = [];
  const llm = createTokenFactoryClient({ apiKey: 'test-key', models, recordedReplay: true }, {
    sleep: async () => {},
    fetch: async (_url, init) => {
      const request = JSON.parse(String(init?.body)) as (typeof requests)[number];
      requests.push(request);
      const value = answer(request.model);
      return new Response(JSON.stringify({
        id: 'reply', model: request.model,
        choices: [{ finish_reason: 'stop', message: { role: 'assistant', content: typeof value === 'string' ? value : JSON.stringify(value) } }],
        usage: { prompt_tokens: 1_000, completion_tokens: 100 },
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

  it('replays a recorded run with the one approver and the retry that it used', async () => {
    const { llm, models } = client(() => no, { ...DEFAULT_MODELS, ultra: RETIRED_VERIFIED_MODELS.ultra[0] });
    expect(await adjudicate(llm, CONTEXT)).toEqual(no);
    expect(models()).toEqual([RETIRED_VERIFIED_MODELS.ultra[0]]);
    const unclear = client(() => 'unclear', { ...DEFAULT_MODELS, ultra: RETIRED_VERIFIED_MODELS.ultra[0] });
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
    const input = Math.ceil(32_000 / 3);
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

  it('keeps the reservation of a recorded run', () => {
    const budget = new RepairBudget();
    reserve(client(() => yes, { ...DEFAULT_MODELS, ultra: RETIRED_VERIFIED_MODELS.ultra[0] }).llm, budget);
    expect(budget.snapshot().inferenceCostUsd).toBeCloseTo(2 * (32_000 + 4_096 * 3) / 1e6, 6);
  });
});
