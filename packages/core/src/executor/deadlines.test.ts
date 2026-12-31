import { readFileSync } from 'node:fs';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { ContreeExecutor } from './contree.js';
import type { Executor } from './types.js';
import { preparationDeadlineExecutor } from './deadlines.js';
it('clamps preparation and initial probes to actual remaining ordinary case wall time', async () => {
  let now = 500_000; const run = vi.fn<Executor['run']>(async () => ({ imageId: 'child', exitCode: 0, stdout: '', stderr: '', truncated: false, metrics: {} }));
  const cancel = vi.fn<Executor['cancel']>(async operationId => ({ operationId, requested: true, terminal: 'cancelled' }));
  const executor = { run, cancel, importImage: vi.fn(async () => 'image'), snapshot: vi.fn(async () => 'snapshot'), operationCapacity: () => ({ limit: 1, active: 0, available: 1 }), runMany: vi.fn() } as Executor;
  const ports = preparationDeadlineExecutor(executor, 0, () => now);
  await ports.run('base', 'probe', { timeoutSec: 240 });
  expect(run.mock.calls[0]?.[2]?.timeoutSec).toBe(100);
  now = 600_000;
  await expect(ports.run('base', 'late')).rejects.toThrow(/elapsed/);
  await expect(ports.importImage('late')).rejects.toThrow(/elapsed/);
  expect(run).toHaveBeenCalledTimes(1);
});

// Structural capture: ConTree reports a killed command 0.6 s after its limit, never at the limit.
const captured = JSON.parse(readFileSync(new URL('./__fixtures__/operation-process-timeout-duration.json', import.meta.url), 'utf8'));
describe('a preparation command that reaches its own limit', () => {
  afterEach(() => { vi.useRealTimers(); });
  function provider(terminalAfterSec: number) {
    const requests: string[] = [];
    let startedAt = 0;
    const fetch = vi.fn<typeof globalThis.fetch>(async (url, init) => {
      requests.push(`${init?.method} ${new URL(String(url)).pathname.split('/').at(-1)}`);
      if (init?.method === 'POST') { startedAt = Date.now(); return new Response('{}', { status: 201, headers: { Location: '/sandboxes/v1/operations/install' } }); }
      if (init?.method === 'DELETE') return new Response(null, { status: 204 });
      return Response.json(Date.now() - startedAt >= terminalAfterSec * 1000 ? captured : { status: 'EXECUTING', duration: -1 });
    });
    return { requests, executor: new ContreeExecutor({ token: 'synthetic-token', project: 'synthetic-project', fetch }) };
  }
  // The fleet runs of 2026-11-08 to 2026-12-30 reached this point 75 to 400 s into a 600 s case.
  const startedAt = () => Date.now() - 130_000;

  it('returns the timed-out result instead of reporting an exhausted case budget', async () => {
    vi.useFakeTimers();
    const { executor, requests } = provider(120.6);
    const settled = preparationDeadlineExecutor(executor, startedAt()).run('base', 'install').catch((error: unknown) => error);
    await vi.advanceTimersByTimeAsync(135_000);
    expect(await settled).toMatchObject({ exitCode: -1, processState: { timedOut: true, signal: 9 }, metrics: { cost: 0.0125 }, operation: { operationId: 'prepare-1', terminal: 'succeeded' } });
    expect(requests).not.toContain('DELETE install');
  });

  it('names the command limit and cancels when the provider never reports the stop', async () => {
    vi.useFakeTimers();
    const { executor, requests } = provider(Infinity);
    const settled = preparationDeadlineExecutor(executor, startedAt()).run('base', 'install').catch((error: unknown) => error);
    await vi.advanceTimersByTimeAsync(135_000);
    expect(await settled).toMatchObject({ message: 'Sandbox operation prepare-1 exceeded its per-operation deadline of 120 seconds', operationId: 'prepare-1', timeoutSec: 120 });
    expect(requests).toContain('DELETE install');
  });

  it('keeps the case budget as the hard stop when less than the command limit remains', async () => {
    vi.useFakeTimers();
    const { executor } = provider(Infinity);
    const begun = Date.now();
    const settled = preparationDeadlineExecutor(executor, begun - 500_000).run('base', 'install').catch((error: unknown) => error);
    await vi.advanceTimersByTimeAsync(100_000);
    expect(await settled).toMatchObject({ message: 'Repair elapsedTimeSec budget is exhausted' });
    expect(Date.now() - begun).toBe(100_000);
  });
});
