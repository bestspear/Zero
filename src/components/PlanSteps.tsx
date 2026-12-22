import { useLayoutEffect, useRef } from "react";
import { AlertCircle, CheckCircle2, Circle, Loader2, PauseCircle, XCircle } from "lucide-react";
import type { StepItem } from "../types/agent";

export function activePlanStep(steps: StepItem[]) {
  return steps.find(s => s.status === "in_progress")
    ?? steps.find(s => s.status === "failed")
    ?? steps.find(s => s.status === "pending");
}

export function planProgress(steps: StepItem[]) {
  const done = steps.filter(s => s.status === "done").length;
  const skipped = steps.filter(s => s.status === "skipped").length;
  const failed = steps.filter(s => s.status === "failed").length;
  const total = steps.length;
  return { done, skipped, failed, total, pct: total ? Math.round(done / total * 100) : 0 };
}

export function PlanCounts({ progress, isZh }: { progress: ReturnType<typeof planProgress>; isZh: boolean }) {
  const { done, skipped, failed, total } = progress;
  return (
    <>
      <span className="shrink-0 rounded-full bg-[var(--bg-subtle)] px-1.5 py-0.5 font-mono text-[10.5px] text-[var(--text-secondary)]">
        <span className={skipped || failed ? "mr-1" : "sr-only"}>{isZh ? "完成" : "Done"}</span>
        <span>{done}/{total}</span>
      </span>
      {skipped > 0 && (
        <span className="shrink-0 text-[11px] text-amber-700 dark:text-amber-400">
          {isZh ? `${skipped} 跳过` : `${skipped} skipped`}
        </span>
      )}
      {failed > 0 && (
        <span className="shrink-0 text-[11px] text-rose-700 dark:text-rose-400">
          {isZh ? `${failed} 失败` : `${failed} failed`}
        </span>
      )}
    </>
  );
}

const indicators = {
  done: [CheckCircle2, "已完成", "Completed", "text-emerald-600 dark:text-emerald-400"],
  skipped: [AlertCircle, "已跳过", "Skipped", "text-amber-600 dark:text-amber-400"],
  failed: [XCircle, "失败", "Failed", "text-rose-600 dark:text-rose-400"],
  in_progress: [Loader2, "进行中", "In progress", "animate-spin motion-reduce:animate-none text-[var(--text-primary)]"],
  paused: [PauseCircle, "已暂停", "Paused", "text-amber-600 dark:text-amber-400"],
  pending: [Circle, "待处理", "Pending", "text-[var(--text-muted)] opacity-60"],
} as const;

interface PlanStepsProps {
  steps: StepItem[];
  isRunning: boolean;
  isZh: boolean;
  compact?: boolean;
}

export function PlanSteps({ steps, isRunning, isZh, compact }: PlanStepsProps) {
  const active = activePlanStep(steps);
  const activeRef = useRef<HTMLLIElement>(null);
  const listRef = useRef<HTMLOListElement>(null);
  useLayoutEffect(() => {
    const list = listRef.current;
    const current = activeRef.current;
    if (!list || !current) return;
    // Queue changes and window resizing can shrink the list even when the
    // steps haven't changed. Scroll only the dock, never the conversation.
    const revealCurrent = () => {
      const bounds = list.getBoundingClientRect();
      const row = current.getBoundingClientRect();
      if (row.top < bounds.top || row.height > bounds.height) list.scrollTop += row.top - bounds.top;
      else if (row.bottom > bounds.bottom) list.scrollTop += row.bottom - bounds.bottom;
    };
    revealCurrent();
    const resize = new ResizeObserver(revealCurrent);
    resize.observe(list);
    return () => resize.disconnect();
  }, [steps]);

  return (
    <ol
      ref={listRef}
      className={`min-h-0 space-y-0.5 overflow-y-auto border-t border-[var(--border-subtle)] text-[12px] ${
        compact ? "max-h-32 px-2.5 py-1.5" : "max-h-36 px-3 py-2"
      }`}
    >
      {steps.map(step => {
        const inProgress = step.status === "in_progress";
        const [Icon, zh, en, color] = indicators[inProgress && !isRunning ? "paused" : step.status];
        return (
          <li
            key={step.id}
            ref={active === step ? activeRef : undefined}
            data-plan-step={step.id}
            data-step-status={step.status}
            className="flex min-w-0 items-start gap-2 py-0.5 leading-snug"
          >
            <Icon aria-hidden className={`mt-0.5 size-3.5 shrink-0 ${color}`} />
            <span className="sr-only">{isZh ? zh : en}</span>
            <div className="min-w-0 [overflow-wrap:anywhere]">
              <span className={step.status === "skipped" ? "text-[var(--text-muted)] line-through"
                : step.status === "failed" ? "text-rose-600 dark:text-rose-400"
                : inProgress && isRunning ? "font-medium text-[var(--text-primary)]"
                : step.status === "pending" ? "text-[var(--text-muted)]" : "text-[var(--text-secondary)]"}>
                {step.title}
              </span>
              {step.anchor && (
                <span data-plan-anchor className="mt-0.5 block text-[11.5px] font-normal text-[var(--text-secondary)]">
                  {step.anchor}
                </span>
              )}
            </div>
          </li>
        );
      })}
    </ol>
  );
}
