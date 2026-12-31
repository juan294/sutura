import { readFileSync } from 'node:fs';
import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { recordingExecutor } from '../replay/record-executor.js';
import { ReplayRecorder } from '../replay/bundle.js';
import { ContreeExecutor } from './contree.js';
import { preparationDeadlineExecutor } from './deadlines.js';

// Structural captures from failed monitor runs, 2026-11-18 to 2026-12-14; identifiers are removed.
const captured = (name: string) => JSON.parse(readFileSync(new URL(`./__fixtures__/${name}`, import.meta.url), 'utf8')) as Record<string, unknown>;
const GATEWAY = captured('gateway-unavailable.json') as { status: number; body: string };
const IMPORTED = captured('image-import-success.json');
const EXECUTED = captured('operation-success.json');
const DATABASE_FAULTS = ['image-import-database-timeout.json', 'image-import-database-crash.json'];

type Answer = Record<string, unknown> | number;
/** Each POST and GET takes the next answer; a number is an HTTP status with the captured gateway body. */
function provider(answers: { post?: Answer[]; get?: Answer[] }) {
  const requests: string[] = [], retries: string[] = [];
  const fetch = vi.fn<typeof globalThis.fetch>(async (url, init) => {
    const method = init?.method ?? 'GET';
    requests.push(`${method} ${new URL(String(url)).pathname.split('/v1/')[1]}`);
    if (method === 'DELETE') return new Response(null, { status: 204 });
    const answer = (method === 'POST' ? answers.post : answers.get)?.shift();
    if (typeof answer === 'number') return new Response(GATEWAY.body, { status: answer, headers: { 'content-type': 'text/html' } });
    if (method === 'POST') return new Response(JSON.stringify(answer ?? {}), { status: 201, headers: { Location: '/sandboxes/v1/operations/op' } });
    return Response.json(answer ?? { status: 'EXECUTING' });
  });
  const executor = new ContreeExecutor({ token: 'synthetic-token', project: 'synthetic-project', fetch, onRetry: message => retries.push(message) });
  const count = (method: string) => requests.filter(request => request.startsWith(method)).length;
  return { executor, requests, retries, count };
}
async function settle<T>(work: Promise<T>, seconds = 120): Promise<T | Error> {
  const settled = work.catch((error: unknown) => error as Error);
  await vi.advanceTimersByTimeAsync(seconds * 1000);
  return settled;
}

describe('transient ConTree failures', () => {
  beforeEach(() => { vi.useFakeTimers(); });
  afterEach(() => { vi.useRealTimers(); });

  it.each([502, 503, 504])('keeps checking an operation after HTTP %s without submitting it again', async (status) => {
    const { executor, retries, count } = provider({ get: [{ status: 'EXECUTING' }, status, status, EXECUTED] });
    expect(await settle(executor.run('parent', 'true'))).toMatchObject({ exitCode: 0 });
    expect([count('POST'), count('GET')]).toEqual([1, 4]);
    expect(retries).toHaveLength(2);
    expect(retries[0]).toBe(`ConTree status check answered HTTP ${status}; checking again.`);
  });

  it('reports the provider error after eight failed checks in a row are repeated', async () => {
    const { executor, count } = provider({ get: Array<Answer>(20).fill(502) });
    expect(await settle(executor.run('parent', 'true'))).toMatchObject({ name: 'ContreeError', status: 502 });
    expect([count('POST'), count('GET')]).toEqual([1, 9]);
  });

  it('counts only failures in a row', async () => {
    const burst = Array<Answer>(8).fill(502);
    const { executor } = provider({ get: [...burst, { status: 'EXECUTING' }, ...burst, EXECUTED] });
    expect(await settle(executor.run('parent', 'true'))).toMatchObject({ exitCode: 0 });
  });

  it('never checks past the operation deadline', async () => {
    const { executor, requests } = provider({ get: Array<Answer>(50).fill(502) });
    expect(await settle(executor.run('parent', 'true', { timeoutSec: 1 }))).toMatchObject({ message: 'ConTree operation timed out after 16000ms' });
    expect(requests.at(-1)).toBe('DELETE operations/op');
  });

  it.each([400, 401, 404, 429, 500])('does not repeat a status check answered with HTTP %s', async (status) => {
    const { executor, count } = provider({ get: [status, EXECUTED] });
    expect(await settle(executor.run('parent', 'true'))).toMatchObject({ status });
    expect(count('GET')).toBe(1);
  });

  it('keeps the gateway error when the repeated check is rate limited', async () => {
    const { executor, count } = provider({ get: [502, 429, EXECUTED] });
    expect(await settle(executor.run('parent', 'true'))).toMatchObject({ status: 502 });
    expect(count('GET')).toBe(2);
  });

  it('never submits a snapshot or an upload twice', async () => {
    const dir = await mkdtemp(join(tmpdir(), 'sutura-retry-'));
    try {
      await writeFile(join(dir, 'package.json'), '{}');
      const upload = { uuid: 'uploaded-file' };
      const cases = [
        { post: [502], posts: 1 }, // upload
        { post: [upload, upload, 502], posts: 3 }, // extraction request
        { post: [upload, upload], get: [captured(DATABASE_FAULTS[0]!)], posts: 3 }, // extraction result
      ];
      vi.useRealTimers();
      for (const { posts, ...answers } of cases) {
        const { executor, count } = provider(answers);
        await expect(executor.snapshot(dir, 'base', { profile: 'repository', mode: 'overlay' })).rejects.toMatchObject({ name: 'ContreeError' });
        expect(count('POST')).toBe(posts);
      }
    } finally { await rm(dir, { recursive: true, force: true }); }
  });

  it('never submits a command twice', async () => {
    const refused = provider({ post: [502], get: [EXECUTED] });
    expect(await settle(refused.executor.run('parent', 'true'))).toMatchObject({ status: 502 });
    expect(refused.requests).toEqual(['POST instances']);
    for (const name of DATABASE_FAULTS) {
      const failed = provider({ get: [captured(name), EXECUTED] });
      expect(await settle(failed.executor.run('parent', 'true'))).toMatchObject({ providerTerminal: 'failed' });
      expect(failed.count('POST')).toBe(1);
    }
  });

  it.each([502, 503])('repeats an image import request answered with HTTP %s', async (status) => {
    const { executor, requests, retries } = provider({ post: [status], get: [IMPORTED] });
    expect(await settle(executor.importImage('node:24'))).toBe('image-imported');
    expect(requests).toEqual(['POST images/import', 'POST images/import', 'GET operations/op']);
    expect(retries).toEqual([`ConTree image import answered HTTP ${status}; attempt 2 of 3 follows.`]);
  });

  it.each(DATABASE_FAULTS)('repeats an image import that ended with the captured fault in %s', async (name) => {
    const { executor, retries, count } = provider({ get: [captured(name), captured(name), IMPORTED] });
    expect(await settle(executor.importImage('node:24'))).toBe('image-imported');
    expect(count('POST')).toBe(3);
    expect(retries).toEqual([2, 3].map(attempt => `ConTree image import ended with a provider database fault; attempt ${attempt} of 3 follows.`));
  });

  it.each([[{ post: [502, 429] }, { status: 502 }], [{ get: [captured(DATABASE_FAULTS[0]!), 429] }, { providerTerminal: 'failed' }]])(
    'keeps the first provider error when a repeated import is rate limited', async (answers, expected) => {
      const { executor, count } = provider(answers);
      expect(await settle(executor.importImage('node:24'))).toMatchObject(expected);
      expect(count('POST')).toBe(2);
    });

  it('starts no import after the case budget ends', async () => {
    // The first import fails 1 s before the 600 s case budget ends, so its repeat would start after it.
    const { executor, count, retries } = provider({ get: [captured(DATABASE_FAULTS[0]!), IMPORTED] });
    const recorded = recordingExecutor(executor, new ReplayRecorder('1', 'owner/repository', 'a'.repeat(40), {
      triageN: 5, raceK: 3, models: { nano: 'nano', super: 'super', ultra: 'ultra' }, routingProfileId: 'production-baseline-v1', maxOps: 40,
    }));
    const outcome = await settle(preparationDeadlineExecutor(recorded, Date.now() - 599_000).importImage('node:24'));
    expect(outcome).toMatchObject({ message: 'Repair elapsedTimeSec budget is exhausted' });
    expect(count('POST')).toBe(1);
    expect(retries).toEqual([]);
  });

  it('stops after three image imports and keeps the provider error', async () => {
    const fault = captured(DATABASE_FAULTS[0]!);
    const { executor, count } = provider({ get: [fault, fault, fault, IMPORTED] });
    expect(await settle(executor.importImage('node:24'))).toMatchObject({ message: `ConTree operation ended with FAILED: ${String(fault.error)}` });
    expect(count('POST')).toBe(3);
  });

  it('does not start another import when its status checks stay unavailable', async () => {
    const { executor, count } = provider({ get: Array<Answer>(20).fill(502) });
    expect(await settle(executor.importImage('node:24'))).toMatchObject({ status: 502 });
    expect(count('POST')).toBe(1);
  });

  it.each([
    ['disk exhaustion', captured('operation-provider-disk-exhausted.json')],
    ['an unknown fault', { status: 'FAILED', error: 'layer export failed' }],
    ['a lookalike fault', { status: 'FAILED', error: "log mentions ProtocolViolation('server conn crashed?')" }],
    ['cancellation', { status: 'CANCELLED', error: "ProtocolViolation('server conn crashed?')" }],
  ])('does not repeat an image import that ended with %s', async (_label, operation) => {
    const { executor, count } = provider({ get: [operation, IMPORTED] });
    expect(await settle(executor.importImage('node:24'))).toMatchObject({ name: 'ContreeError' });
    expect(count('POST')).toBe(1);
  });

  it.each([400, 401, 429, 500, 504])('does not repeat an image import request answered with HTTP %s', async (status) => {
    const { executor, count } = provider({ post: [status], get: [IMPORTED] });
    expect(await settle(executor.importImage('node:24'))).toMatchObject({ status });
    expect(count('POST')).toBe(1);
  });

  it('keeps every image import attempt inside one operation allowance', async () => {
    const { executor, count } = provider({ get: [...Array<Answer>(118).fill({ status: 'EXECUTING' }), captured(DATABASE_FAULTS[0]!)] });
    const begun = Date.now();
    let endedAfter = 0;
    const settled = executor.importImage('node:24').catch((error: unknown) => error).finally(() => { endedAfter = Date.now() - begun; });
    await vi.advanceTimersByTimeAsync(1_300_000);
    expect(await settled).toBeInstanceOf(Error);
    expect(count('POST')).toBe(2);
    expect(endedAfter).toBeLessThanOrEqual(600_000);
  });
});
