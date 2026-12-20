import React, { useEffect, useRef, useState } from "react";
import {
  AlertCircle,
  CheckCircle2,
  ChevronDown,
  ChevronUp,
  Circle,
  ListChecks,
  Loader2,
  PauseCircle,
  XCircle,
} from "lucide-react";
import type { StepItem } from "../types/agent";

interface PinnedGoalDockProps {
  steps: StepItem[];
  isZh: boolean;
  /** True only while the owning session/subagent is actively executing */
  isRunning?: boolean;
  waitingApproval?: boolean;
  defaultCollapsed?: boolean;
  compact?: boolean;
  className?: string;
}

/**
 * Sticky bottom Goal / Execution Plan dock that stays visible directly above
 * the composer whenever the active session has an active plan.
 */
export const PinnedGoalDock: React.FC<PinnedGoalDockProps> = ({
  steps,
  isZh,
  isRunning = true,
  waitingApproval = false,
  defaultCollapsed = false,
  compact = false,
  className = "",
}) => {
  const [collapsed, setCollapsed] = useState(defaultCollapsed);
  const activeStepRef = useRef<HTMLDivElement | null>(null);
  const inProgressStep = steps.find((s) => s.status === "in_progress");

  useEffect(() => {
    if (!collapsed && activeStepRef.current) {
      activeStepRef.current.scrollIntoView({ block: "nearest" });
    }
  }, [collapsed, inProgressStep?.id]);

  if (!steps || steps.length === 0) return null;

  const doneCount = steps.filter((s) => s.status === "done").length;
  const skippedCount = steps.filter((s) => s.status === "skipped").length;
  const failedCount = steps.filter((s) => s.status === "failed").length;
  const unfinishedCount = steps.filter(
    (s) => s.status === "pending" || s.status === "in_progress"
  ).length;
  // Once all goals are completed/resolved (no remaining pending or in_progress steps),
  // hide the sticky bottom dock cleanly; completed checklists remain in message history.
  if (unfinishedCount === 0) return null;

  const resolvedCount = doneCount + skippedCount;
  const total = steps.length;
  const pct = total > 0 ? Math.round((resolvedCount / total) * 100) : 0;
  const nextPendingStep = steps.find((s) => s.status === "pending");
  const allResolved = total > 0 && unfinishedCount === 0 && failedCount === 0;
  const isPausedMidPlan = !isRunning && unfinishedCount > 0;
  const activeHeadline =
    inProgressStep?.title ||
    nextPendingStep?.title ||
    (allResolved
      ? skippedCount
        ? isZh ? "计划已结束" : "Plan finished"
        : isZh ? "全部目标已完成" : "All goals completed"
      : steps[steps.length - 1]?.title || "");

  return (
    <div
      className={`min-w-0 overflow-hidden rounded-xl border border-[var(--border-subtle)] bg-[var(--bg-surface)] ${className}`}
    >
      <button
        type="button"
        aria-expanded={!collapsed}
        onClick={() => setCollapsed((v) => !v)}
        className={`flex w-full min-w-0 items-center justify-between gap-2 text-left transition hover:bg-[var(--bg-hover)] ${
          compact ? "px-2.5 py-1.5" : "px-3 py-1.5"
        }`}
      >
        <div className="flex min-w-0 flex-1 flex-wrap items-center gap-x-2 gap-y-1">
          {inProgressStep && isRunning ? (
            <Loader2 className="h-3.5 w-3.5 shrink-0 animate-spin text-[var(--text-primary)]" />
          ) : isPausedMidPlan ? (
            <PauseCircle className="h-3.5 w-3.5 shrink-0 text-amber-600 dark:text-amber-400" />
          ) : allResolved ? (
            <CheckCircle2 className="h-3.5 w-3.5 shrink-0 text-emerald-600 dark:text-emerald-400" />
          ) : failedCount > 0 && unfinishedCount === 0 ? (
            <XCircle className="h-3.5 w-3.5 shrink-0 text-rose-600 dark:text-rose-400" />
          ) : (
            <ListChecks className="h-3.5 w-3.5 shrink-0 text-[var(--text-muted)]" />
          )}

          <span className="shrink-0 text-[11.5px] font-semibold text-[var(--text-primary)]">
            {isZh ? "当前目标" : "Current Goal"}
          </span>

          <span className="shrink-0 rounded-full bg-[var(--bg-subtle)] px-1.5 py-0.5 font-mono text-[10px] text-[var(--text-secondary)]">
            {doneCount}/{total}
          </span>

          {skippedCount > 0 && (
            <span className="shrink-0 font-mono text-[10px] text-amber-600 dark:text-amber-400/90">
              {isZh ? `${skippedCount} 跳过` : `${skippedCount} skipped`}
            </span>
          )}

          {failedCount > 0 && (
            <span className="shrink-0 font-mono text-[10px] text-rose-600 dark:text-rose-400">
              {isZh ? `${failedCount} 失败` : `${failedCount} failed`}
            </span>
          )}

          {isPausedMidPlan && (
            <span className="shrink-0 rounded-full bg-amber-500/12 px-1.5 py-0.5 text-[10px] text-amber-700 dark:text-amber-400">
              {waitingApproval
                ? isZh ? "等待审批" : "Awaiting approval"
                : isZh ? "已暂停" : "Paused"}
            </span>
          )}

          {collapsed && activeHeadline && (
            <span className="min-w-0 truncate text-[11.5px] text-[var(--text-secondary)]">
              · {activeHeadline}
            </span>
          )}
        </div>

        <div className="flex shrink-0 items-center gap-2">
          <div className="h-1 w-14 overflow-hidden rounded-full bg-[var(--bg-subtle)]">
            <div
              className={`h-full rounded-full transition-all duration-300 ${
                allResolved
                  ? "bg-emerald-400/80"
                  : failedCount > 0 && !isRunning
                    ? "bg-rose-400/75"
                    : "bg-[var(--text-secondary)]"
              }`}
              style={{ width: `${pct}%` }}
            />
          </div>
          {collapsed ? (
            <ChevronUp className="h-3.5 w-3.5 text-[var(--text-muted)]" />
          ) : (
            <ChevronDown className="h-3.5 w-3.5 text-[var(--text-muted)]" />
          )}
        </div>
      </button>

      {!collapsed && (
        <div
          className={`space-y-0.5 overflow-y-auto border-t border-[var(--border-subtle)] ${
            compact ? "max-h-32 px-2.5 py-1.5" : "max-h-36 px-3 py-2"
          }`}
        >
          {steps.map((step) => (
            <div
              key={step.id}
              ref={step.status === "in_progress" ? activeStepRef : undefined}
              className="flex min-w-0 items-start gap-2 py-0.5 text-[12px] leading-snug"
            >
              {step.status === "done" && (
                <CheckCircle2 className="mt-0.5 h-3.5 w-3.5 shrink-0 text-emerald-600 dark:text-emerald-400" />
              )}
              {step.status === "in_progress" &&
                (isRunning ? (
                  <Loader2 className="mt-0.5 h-3.5 w-3.5 shrink-0 animate-spin text-[var(--text-primary)]" />
                ) : (
                  <PauseCircle className="mt-0.5 h-3.5 w-3.5 shrink-0 text-amber-600 dark:text-amber-400" />
                ))}
              {step.status === "pending" && (
                <Circle className="mt-0.5 h-3.5 w-3.5 shrink-0 text-[var(--text-muted)] opacity-60" />
              )}
              {step.status === "failed" && (
                <XCircle className="mt-0.5 h-3.5 w-3.5 shrink-0 text-rose-600 dark:text-rose-400" />
              )}
              {step.status === "skipped" && (
                <AlertCircle className="mt-0.5 h-3.5 w-3.5 shrink-0 text-amber-600 dark:text-amber-400/80" />
              )}
              <span
                className={`min-w-0 break-words [overflow-wrap:anywhere] ${
                  step.status === "done"
                    ? "text-[var(--text-secondary)]"
                    : step.status === "in_progress"
                      ? isRunning
                        ? "font-medium text-[var(--text-primary)]"
                        : "text-[var(--text-secondary)]"
                      : step.status === "failed"
                        ? "text-rose-600 dark:text-rose-400"
                        : step.status === "skipped"
                          ? "text-[var(--text-muted)] line-through opacity-75"
                          : "text-[var(--text-muted)]"
                }`}
              >
                {step.title}
              </span>
            </div>
          ))}
        </div>
      )}
    </div>
  );
};
