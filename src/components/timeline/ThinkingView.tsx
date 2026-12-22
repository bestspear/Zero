import { useId, useState } from "react";
import { ChevronRight, Sparkles } from "lucide-react";
import { useI18n } from "../../store/useAppStore";
import type { ThinkingBlock } from "../../types/agent";

export function ThinkingView({ block, isRunning }: { block: ThinkingBlock; isRunning: boolean }) {
  const t = useI18n();
  const detailsId = useId();
  const active = isRunning && block.streaming;
  // Follow the live stream until the user explicitly chooses a state.
  const [chosenExpansion, setChosenExpansion] = useState<boolean>();
  const expanded = chosenExpansion ?? active;
  const label = active
    ? t.timeline.thinking
    : typeof block.durationMs === "number" && block.durationMs >= 0
      ? t.timeline.thoughtFor(block.durationMs < 100 ? "<0.1" : (block.durationMs / 1000).toFixed(1))
      : t.timeline.thought;

  return (
    <div className="my-1.5 min-w-0 first:mt-0">
      <button
        type="button"
        aria-expanded={expanded}
        aria-controls={expanded ? detailsId : undefined}
        onClick={() => setChosenExpansion(!expanded)}
        className="inline-flex items-center gap-2 rounded-md py-1 pr-1.5 text-[12.5px] font-medium text-[var(--text-secondary)] transition-colors hover:text-[var(--text-primary)] focus-visible:outline-1 focus-visible:outline-offset-2 focus-visible:outline-violet-500"
      >
        <Sparkles
          aria-hidden="true"
          strokeWidth={1.8}
          className={`size-4 shrink-0 text-violet-600 dark:text-violet-300 ${active ? "motion-safe:animate-pulse" : ""}`}
        />
        <span className={active ? "thinking-shimmer" : undefined}>{label}</span>
        <ChevronRight
          aria-hidden="true"
          className={`size-3.5 opacity-70 motion-safe:transition-transform ${expanded ? "rotate-90" : ""}`}
        />
      </button>
      {expanded && (
        <div id={detailsId} className="ml-[7px] mt-1 min-w-0 whitespace-pre-wrap border-l border-violet-500/25 pl-4 text-[12.5px] leading-relaxed text-[var(--text-secondary)] [overflow-wrap:anywhere]">
          {block.content}
        </div>
      )}
    </div>
  );
}
