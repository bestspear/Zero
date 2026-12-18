import React, { useEffect, useRef, useState } from "react";
import {
  AlertCircle,
  CheckCircle2,
  ChevronDown,
  ChevronUp,
  Circle,
  ListChecks,
  Loader2,
  XCircle,
} from "lucide-react";
import type { StepItem } from "../types/agent";

interface PinnedGoalDockProps {
  steps: StepItem[];
  isZh: boolean;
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
  const total = steps.length;
  const pct = total > 0 ? Math.round((doneCount / total) * 100) : 0;
  const nextPendingStep = steps.find((s) => s.status === "pending");
  const allDone = doneCount === total && total > 0;
  const activeHeadline =
    inProgressStep?.title ||
    nextPendingStep?.title ||
    (allDone
      ? isZh
        ? "全部目标已完成"
        : "All goals completed"
      : steps[steps.length - 1]?.title || "");

  return (
    <div
      className={`min-w-0 overflow-hidden rounded-xl border border-[var(--border-subtle)] bg-[var(--bg-surface)] ${className}`}
    >
      <button
        type="button"
        onClick={() => setCollapsed((v) => !v)}
        className={`flex w-full min-w-0 items-center justify-between gap-2 text-left transition hover:bg-[var(--bg-hover)] ${
          compact ? "px-2.5 py-1.5" : "px-3 py-1.5"
        }`}
      >
        <div className="flex min-w-0 flex-1 items-center gap-2">
          {inProgressStep ? (
            <Loader2 className="h-3.5 w-3.5 shrink-0 animate-spin text-[var(--text-primary)]" />
          ) : allDone ? (
            <CheckCircle2 className="h-3.5 w-3.5 shrink-0 text-emerald-400" />
          ) : (
            <ListChecks className="h-3.5 w-3.5 shrink-0 text-[var(--text-muted)]" />
          )}

          <span className="shrink-0 text-[11.5px] font-semibold text-[var(--text-primary)]">
            {isZh ? "当前目标" : "Current Goal"}
          </span>

          <span className="shrink-0 rounded-full bg-[var(--bg-subtle)] px-1.5 py-0.5 font-mono text-[10px] text-[var(--text-secondary)]">
            {doneCount}/{total}
          </span>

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
                allDone ? "bg-emerald-400/80" : "bg-[var(--text-secondary)]"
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
                <CheckCircle2 className="mt-0.5 h-3.5 w-3.5 shrink-0 text-emerald-400" />
              )}
              {step.status === "in_progress" && (
                <Loader2 className="mt-0.5 h-3.5 w-3.5 shrink-0 animate-spin text-[var(--text-primary)]" />
              )}
              {step.status === "pending" && (
                <Circle className="mt-0.5 h-3.5 w-3.5 shrink-0 text-[var(--text-muted)] opacity-60" />
              )}
              {step.status === "failed" && (
                <XCircle className="mt-0.5 h-3.5 w-3.5 shrink-0 text-rose-400" />
              )}
              {step.status === "skipped" && (
                <AlertCircle className="mt-0.5 h-3.5 w-3.5 shrink-0 text-amber-400" />
              )}
              <span
                className={`min-w-0 break-words [overflow-wrap:anywhere] ${
                  step.status === "done"
                    ? "text-[var(--text-secondary)]"
                    : step.status === "in_progress"
                      ? "font-medium text-[var(--text-primary)]"
                      : step.status === "failed"
                        ? "text-rose-400"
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
