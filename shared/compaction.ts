export const MAX_CONTEXT_WINDOW_TOKENS = 1_000_000;
export const MIN_COMPACTION_THRESHOLD = 0.1;
export const MAX_COMPACTION_THRESHOLD = 0.98;

/**
 * Single authoritative calculation for the auto-compaction token trigger across
 * ConfigStore, ContextManager, AgentLoop, and UI displays.
 */
export function computeCompactionTriggerTokens(
  contextWindowTokens: number,
  compactionThreshold: number
): number {
  const safeWindow = Math.max(
    4096,
    Math.min(
      MAX_CONTEXT_WINDOW_TOKENS,
      Math.round(Number.isFinite(contextWindowTokens) ? contextWindowTokens : 200_000)
    )
  );
  const safeRatio = Math.max(
    MIN_COMPACTION_THRESHOLD,
    Math.min(MAX_COMPACTION_THRESHOLD, Number.isFinite(compactionThreshold) ? compactionThreshold : 0.78)
  );
  return Math.max(1024, Math.round(safeWindow * safeRatio));
}

// Display rounding is never fed back into the saved ratio.
export function compactionPercent(ratio: number): number {
  return Number((ratio * 100).toFixed(4));
}
