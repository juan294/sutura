import type { HealLlm } from '../heal.js';
import type { ModelTier } from './cost.js';
import { missingModelError, type NebiusApiError } from './nebius.js';
import type { ChatMessage, ChatOptions, TierLlm } from './types.js';

/**
 * Most callers read a failed model call as one lost branch, so a run without one of its models could
 * end as an accepted `gave-up` or `refused`. This keeps the typed error for the owner of the run and
 * rejects every later call, so the run requests nothing more from the provider.
 */
export function watchRemovedModel(
  delegate: TierLlm<ModelTier>,
): { llm: HealLlm; removed(): NebiusApiError | undefined } {
  let removed: NebiusApiError | undefined;
  return {
    removed: () => removed,
    llm: {
      ...(delegate.capacitySnapshot === undefined ? {} : { capacitySnapshot: () => delegate.capacitySnapshot!() }),
      ...(delegate.modelId === undefined ? {} : { modelId: (tier: ModelTier) => delegate.modelId!(tier) }),
      ...(delegate.recordedAudit === undefined ? {} : { recordedAudit: delegate.recordedAudit }),
      ...(delegate.modelQuote === undefined ? {} : { modelQuote: (tier: ModelTier, messages: readonly ChatMessage[], options?: ChatOptions) => delegate.modelQuote!(tier, messages, options) }),
      async chat(tier: ModelTier, messages: readonly ChatMessage[], options?: ChatOptions) {
        if (removed) throw removed;
        try {
          return await delegate.chat(tier, messages, options);
        } catch (error) {
          removed ??= missingModelError(error);
          throw error;
        }
      },
    },
  };
}
