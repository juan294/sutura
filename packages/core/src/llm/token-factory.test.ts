import { describe, expect, it, vi } from 'vitest';

import { DEFAULT_MODELS, RETIRED_VERIFIED_MODELS, TOKEN_FACTORY_BASE_URL } from '../config.js';
import { createTokenFactoryClient } from './token-factory.js';
import type { HttpResponse } from './nebius.js';

function response(): HttpResponse {
  return {
    ok: true,
    status: 200,
    headers: { get: () => null },
    async json() {
      return {
        choices: [{ finish_reason: 'stop', message: { content: 'healthy' } }],
        usage: { prompt_tokens: 1, completion_tokens: 1 },
      };
    },
    async text() {
      return '';
    },
  };
}

describe('createTokenFactoryClient', () => {
  it('owns the production endpoint, model defaults, prices, and credential normalization', async () => {
    const fetch = vi.fn().mockResolvedValue(response());
    const client = createTokenFactoryClient({ apiKey: '  test-key  ' }, { fetch });

    expect(client.modelId('nano')).toBe(DEFAULT_MODELS.nano);
    expect(client.modelId('super')).toBe(DEFAULT_MODELS.super);
    expect(client.modelId('ultra')).toBe(DEFAULT_MODELS.ultra);

    await client.chat('super', [{ role: 'user', content: 'health check' }], {
      maxTokens: 2_000,
    });

    expect(fetch).toHaveBeenCalledOnce();
    expect(fetch.mock.calls[0]?.[0]).toBe(`${TOKEN_FACTORY_BASE_URL}chat/completions`);
    expect(fetch.mock.calls[0]?.[1]).toMatchObject({
      headers: { Authorization: 'Bearer test-key' },
    });
    expect(client.ledger.totalUsd()).toBeGreaterThan(0);
  });

  it('accepts configured Nano and Ultra ids while preserving the verified Super contract', () => {
    const client = createTokenFactoryClient({
      apiKey: 'test-key',
      models: {
        nano: 'example/nano',
        super: DEFAULT_MODELS.super,
        ultra: 'example/ultra',
      },
    }, { fetch: vi.fn() });

    expect(client.modelId('nano')).toBe('example/nano');
    expect(client.modelId('super')).toBe(DEFAULT_MODELS.super);
    expect(client.modelId('ultra')).toBe('example/ultra');
  });

  it('rejects an empty key or an unverified Super model before any request', () => {
    expect(() => createTokenFactoryClient({ apiKey: '  ' }, { fetch: vi.fn() }))
      .toThrow(/apiKey is required/u);
    expect(() => createTokenFactoryClient({
      apiKey: 'test-key',
      models: { ...DEFAULT_MODELS, super: 'example/unverified-super' },
    }, { fetch: vi.fn() })).toThrow(/verified Super model/u);
  });

  it('uses the Nebius-named replacements for the models removed on 2026-11-09', () => {
    expect(DEFAULT_MODELS.nano).toBe('nvidia/Nemotron-3_5-Lightning');
    expect(DEFAULT_MODELS.super).toBe('nvidia/Nemotron-3.5-Super-VL');
    expect(RETIRED_VERIFIED_MODELS.nano).toContain('nvidia/NVIDIA-Nemotron-3-Nano-30B-A3B');
    expect(RETIRED_VERIFIED_MODELS.super).toContain('nvidia/nemotron-3-super-120b-a12b');
  });

  it('does not use the Ultra model that Nebius removed on 2026-12-21', () => {
    expect(DEFAULT_MODELS.ultra).toBe('deepseek-ai/DeepSeek-V4-Pro-0813');
    expect(RETIRED_VERIFIED_MODELS.ultra).toEqual(['nvidia/Nemotron-3-Ultra-550b-a55b']);
  });

  it('replays a recorded Ultra run at the price that the run paid', () => {
    const models = { ...DEFAULT_MODELS, ultra: RETIRED_VERIFIED_MODELS.ultra[0] };
    const recorded = (ultra: string) => createTokenFactoryClient({
      apiKey: 'replay-only', models: { ...models, ultra }, recordedReplay: true, recordedAudit: true,
    }, { fetch: vi.fn() }).modelQuote('ultra', []);
    // Up to v0.5.3 the role had one price, also for a model that the user chose.
    for (const ultra of [models.ultra, 'example/custom-audit-model']) expect(recorded(ultra)).toMatchObject({ modelId: ultra, price: { input: 1, output: 3 } });
    expect(createTokenFactoryClient({ apiKey: 'live', recordedAudit: true }, { fetch: vi.fn() }).recordedAudit).toBe(false);
    const current = createTokenFactoryClient({ apiKey: 'replay-only', recordedReplay: true }, { fetch: vi.fn() });
    expect(current.modelQuote('ultra', []).price).toEqual({ input: 1.32, output: 3.96 });
    expect(current.modelQuote('ultra', [], { approver: 'second' })).toMatchObject({ modelId: 'zai-org/GLM-5.4', price: { input: 1.4, output: 4.4 } });
    expect(current.modelQuote('super', []).price).toEqual({ input: 0.3, output: 0.9 });
  });

  it('rejects a retired Super model for a live client before any request', () => {
    const fetch = vi.fn();
    expect(() => createTokenFactoryClient({
      apiKey: 'test-key',
      models: { ...DEFAULT_MODELS, super: RETIRED_VERIFIED_MODELS.super[0] },
    }, { fetch })).toThrow(/verified Super model/u);
    expect(fetch).not.toHaveBeenCalled();
  });

  it('accepts retired verified models only for recorded replay', () => {
    const retired = {
      nano: RETIRED_VERIFIED_MODELS.nano[0],
      super: RETIRED_VERIFIED_MODELS.super[0],
      ultra: RETIRED_VERIFIED_MODELS.ultra[0],
    };
    const client = createTokenFactoryClient({
      apiKey: 'replay-only', models: retired, recordedReplay: true, routingProfileId: 'development-adaptive-v1',
    }, { fetch: vi.fn() });
    expect(client.modelId('super')).toBe(retired.super);
    expect(() => createTokenFactoryClient({
      apiKey: 'test-key', models: retired, routingProfileId: 'development-adaptive-v1',
    }, { fetch: vi.fn() })).toThrow(/verified Super model/u);
    expect(() => createTokenFactoryClient({
      apiKey: 'replay-only', models: { ...DEFAULT_MODELS, super: 'example/unverified-super' }, recordedReplay: true,
    }, { fetch: vi.fn() })).toThrow(/verified Super model/u);
    expect(() => createTokenFactoryClient({
      apiKey: 'replay-only', models: { ...DEFAULT_MODELS, nano: 'example/unverified' }, recordedReplay: true,
      routingProfileId: 'development-adaptive-v1',
    }, { fetch: vi.fn() })).toThrow(/verified model/u);
  });

  it('rejects an unverified routing profile before any request', () => {
    expect(() => createTokenFactoryClient({
      apiKey: 'test-key',
      routingProfileId: 'unverified-profile',
    }, { fetch: vi.fn() })).toThrow(/verified routing profile/u);
  });
});


it('selects the frozen development adaptive profile without changing defaults', async () => {
  const fetch = vi.fn().mockResolvedValue(response());
  const client = createTokenFactoryClient({ apiKey: 'test-key', routingProfileId: 'development-adaptive-v1' }, { fetch });
  const messages = [{ role: 'user' as const, content: 'Fix one target' }];
  const options = { maxTokens: 2_000, purpose: 'repair' as const, routing: {
    failureClass: null, diagnosisConfidence: 0.95, remainingInferenceBudgetUsd: 1,
    targetCount: 1, runScope: {},
  } };
  const quote = client.modelQuote('super', messages, options);
  expect(quote.role).toBe('nano');
  expect(client.modelQuote('super', messages, options)).toEqual(quote);
  await client.chat('super', messages, { ...options, quotedRoute: quote });
  expect(JSON.parse(fetch.mock.calls[0]![1].body).model).toBe(quote.modelId);
  expect(client.ledger.entries[0]?.role).toBe('nano');
});

it('does not treat an unverified model override as an adaptive contract', () => {
  expect(() => createTokenFactoryClient({ apiKey: 'test-key', routingProfileId: 'development-adaptive-v1', models: {
    ...DEFAULT_MODELS, nano: 'example/unverified',
  } }, { fetch: vi.fn() })).toThrow(/verified model/u);
});
