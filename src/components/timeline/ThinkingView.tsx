import { ArchivedDetail } from "./ArchivedDetail";
import { useId, useState } from "react";
import { TRANSLATIONS, type Locale } from "../../i18n/translations";
import type { ThinkingBlock } from "../../types/agent";

export function ThinkingView({ block, isRunning, locale }: { block: ThinkingBlock; isRunning: boolean; locale: Locale }) {
  const t = TRANSLATIONS[locale];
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
        className="block cursor-pointer rounded-sm py-1 pr-1.5 text-left text-[12.5px] font-medium text-[var(--text-secondary)] underline-offset-4 transition-colors hover:text-[var(--text-primary)] hover:underline focus-visible:outline-1 focus-visible:outline-offset-2"
      >
        <span className={active ? "thinking-shimmer" : undefined}>{label}</span>
      </button>
      {expanded && (
        <div id={detailsId} className="mt-1 min-w-0 whitespace-pre-wrap text-[12.5px] leading-relaxed text-[var(--text-secondary)] [overflow-wrap:anywhere]">
          {block.archivedDetail ? <ArchivedDetail detail={block.archivedDetail} zh={locale === "zh-CN"} /> : block.content}
        </div>
      )}
    </div>
  );
}
