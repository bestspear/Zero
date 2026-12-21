import {
  computeCompactionTriggerTokens,
  MAX_COMPACTION_THRESHOLD,
  MAX_CONTEXT_WINDOW_TOKENS,
  MIN_COMPACTION_THRESHOLD,
} from "../../shared/compaction";
import type { AgentConfig } from "../types/agent";

export type NumericField = "window" | "trigger" | "ratio" | "output";
export type ContextPatch = Partial<
  Pick<
    AgentConfig,
    | "contextWindowTokens"
    | "compactionThreshold"
    | "maxOutputTokens"
    | "autoApprove"
    | "fullAccess"
    | "hardConstraints"
  >
>;

export function triggerBounds(window: number) {
  return {
    min: computeCompactionTriggerTokens(window, MIN_COMPACTION_THRESHOLD),
    max: computeCompactionTriggerTokens(window, MAX_COMPACTION_THRESHOLD),
  };
}

// Only commit the edited field. Never round-trip an exact token count through
// the browser's coarser range input, or a model override through the default.
export function contextInputPatch(field: NumericField, raw: string, effectiveWindow: number): ContextPatch {
  const value = Number(raw);
  if (!Number.isFinite(value) || value <= 0) return {};
  const bounded = (min: number, max: number) => Math.min(max, Math.max(min, Math.round(value)));
  switch (field) {
    case "window":
      return { contextWindowTokens: bounded(4096, MAX_CONTEXT_WINDOW_TOKENS) };
    case "output":
      return { maxOutputTokens: bounded(256, 65_536) };
    case "ratio":
      return {
        compactionThreshold: Math.min(MAX_COMPACTION_THRESHOLD, Math.max(MIN_COMPACTION_THRESHOLD, value)),
      };
    case "trigger": {
      const { min, max } = triggerBounds(effectiveWindow);
      const ratio = bounded(min, max) / effectiveWindow;
      return {
        compactionThreshold: Math.min(MAX_COMPACTION_THRESHOLD, Math.max(MIN_COMPACTION_THRESHOLD, ratio)),
      };
    }
  }
}
