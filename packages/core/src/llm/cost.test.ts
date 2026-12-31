import { describe, expect, it } from 'vitest';

import { calculateModelCostUsd, DEFAULT_MODEL_PRICES, Ledger, SECOND_APPROVER_PRICE } from './cost.js';

describe('Ledger', () => {
  it('ships the verified per-million-token prices for each model tier', () => {
    expect(DEFAULT_MODEL_PRICES).toEqual({
      nano: { input: 0.06, output: 0.24 },
      super: { input: 0.3, output: 0.9 },
      ultra: { input: 1.32, output: 3.96 },
    });
    expect(SECOND_APPROVER_PRICE).toEqual({ input: 1.4, output: 4.4 });
  });

  it('prices normal and reasoning output tokens to exactly six decimals', () => {
    const ledger = new Ledger(DEFAULT_MODEL_PRICES);

    const entry = ledger.add('nano', 'nvidia/nano', {
      inTok: 1_000,
      outTok: 2_000,
      reasoningTok: 3_000,
    });

    expect(entry.usd).toBe(0.00126);
    expect(ledger.entries).toEqual([
      {
        role: 'nano',
        model: 'nvidia/nano',
        inTok: 1_000,
        outTok: 2_000,
        reasoningTok: 3_000,
        usd: 0.00126,
      },
    ]);
    expect(ledger.totalUsd()).toBe(0.00126);
  });

  it('keeps an exact six-decimal running total across tiers', () => {
    const ledger = new Ledger(DEFAULT_MODEL_PRICES);

    ledger.add('super', 'nvidia/super', { inTok: 2_000, outTok: 1_000, reasoningTok: 0 });
    ledger.add('ultra', 'nvidia/ultra', { inTok: 1_000, outTok: 2_000, reasoningTok: 1_000 });

    expect(ledger.totalUsd()).toBe(0.0147);
  });

  it('rejects usage for a model without configured prices', () => {
    const ledger = new Ledger(DEFAULT_MODEL_PRICES);

    expect(() =>
      ledger.add('unknown' as 'nano', 'unknown', { inTok: 1, outTok: 1, reasoningTok: 0 }),
    ).toThrow(/No token prices configured for role: unknown/);
  });

  it.each([
    ['inTok', { inTok: -1, outTok: 0, reasoningTok: 0 }],
    ['outTok', { inTok: 0, outTok: 1.5, reasoningTok: 0 }],
    ['reasoningTok', { inTok: 0, outTok: 0, reasoningTok: Number.MAX_SAFE_INTEGER + 1 }],
  ])('rejects invalid %s usage', (field, usage) => {
    expect(() => calculateModelCostUsd(DEFAULT_MODEL_PRICES.nano, usage))
      .toThrow(`${field} must be a non-negative safe integer`);
  });

  it.each([
    { input: -1, output: 1 },
    { input: Number.NaN, output: 1 },
    { input: 1, output: -1 },
    { input: 1, output: Infinity },
  ])('rejects invalid model prices: %j', (price) => {
    expect(() => calculateModelCostUsd(price, { inTok: 1, outTok: 1, reasoningTok: 0 }))
      .toThrow(/non-negative and finite/u);
  });
});
