import { commandLimitError, withinRecoveryDeadline } from '../diagnose/hypotheses-budget.js';
import { TIMEOUT_REPORT_GRACE_SEC, type Executor, type ImageId, type RunOptions, type RunResult } from './types.js';

/**
 * Run one preparation command under its own limit and the remaining case time.
 * The controller waits past the command limit so that the provider's timed-out
 * result, with its output and cost, arrives; only the case time stops it earlier.
 */
export function runWithinCommandLimit(executor: Executor, parent: ImageId, command: string, options: RunOptions & { operationId: string }, remainingSec: number): Promise<RunResult> {
  const { operationId } = options, timeoutSec = Math.min(options.timeoutSec ?? 120, remainingSec);
  return withinRecoveryDeadline(Math.min(timeoutSec + TIMEOUT_REPORT_GRACE_SEC, remainingSec), undefined,
    () => executor.run(parent, command, { ...options, timeoutSec }), () => executor.cancel(operationId),
    timeoutSec < remainingSec ? commandLimitError(operationId, timeoutSec) : undefined);
}

/** Preparation has no access to a final-verification clock or permit. */
export function preparationDeadlineExecutor(executor: Executor, startedAt: number, now: () => number = Date.now, operationPrefix = 'prepare'): Executor {
  const remaining = () => Math.max(0, 600 - (now() - startedAt) / 1000);
  const prefix = operationPrefix; let sequence = 0;
  const bounded: Executor = {
    importImage: ref => withinRecoveryDeadline(remaining(), undefined, signal => executor.importImage(ref, signal)),
    snapshot: (dir, base, options) => withinRecoveryDeadline(remaining(), undefined, () => executor.snapshot(dir, base, options)),
    operationCapacity: () => executor.operationCapacity(), cancel: id => executor.cancel(id),
    run: async (parent, command, options) => {
      const remainingSec = remaining();
      const operationId = options?.operationId ?? `${prefix}-${++sequence}`;
      const ordinary = { ...options };
      delete ordinary.verificationPermit;
      return runWithinCommandLimit(executor, parent, command, { ...ordinary, operationId }, remainingSec);
    },
    runMany: async (parent, commands, options) => { const results = []; for (const command of commands) results.push(await bounded.run(parent, command, options)); return results; },
  };
  return bounded;
}
