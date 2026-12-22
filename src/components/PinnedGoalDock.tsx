import React, { useState } from "react";
import { ChevronDown, ChevronUp, ListChecks, Loader2, PauseCircle, XCircle } from "lucide-react";
import { activePlanStep, PlanCounts, PlanSteps, planProgress } from "./PlanSteps";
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
  const activeStep = activePlanStep(steps);
  if (!activeStep) return null;

  const progress = planProgress(steps);
  const isPausedMidPlan = !isRunning && (waitingApproval || activeStep.status !== "failed");
  return (
    <div
      data-plan-dock
      className={`flex min-h-0 min-w-0 flex-col overflow-hidden rounded-xl border border-[var(--border-subtle)] bg-[var(--bg-surface)] ${className}`}
    >
      <button
        type="button"
        aria-expanded={!collapsed}
        onClick={() => setCollapsed((v) => !v)}
        className={`flex w-full min-w-0 shrink-0 items-center justify-between gap-2 text-left transition hover:bg-[var(--bg-hover)] ${
          compact ? "px-2.5 py-1.5" : "px-3 py-1.5"
        }`}
      >
        <div className="flex min-w-0 flex-1 flex-wrap items-center gap-x-2 gap-y-1">
          {activeStep.status === "in_progress" && isRunning ? (
            <Loader2 className="h-3.5 w-3.5 shrink-0 animate-spin motion-reduce:animate-none text-[var(--text-primary)]" />
          ) : activeStep.status === "failed" ? (
            <XCircle className="h-3.5 w-3.5 shrink-0 text-rose-600 dark:text-rose-400" />
          ) : isPausedMidPlan ? (
            <PauseCircle className="h-3.5 w-3.5 shrink-0 text-amber-600 dark:text-amber-400" />
          ) : (
            <ListChecks className="h-3.5 w-3.5 shrink-0 text-[var(--text-muted)]" />
          )}

          <span className="shrink-0 text-[11.5px] font-semibold text-[var(--text-primary)]">
            {isZh ? "当前目标" : "Current Goal"}
          </span>

          <PlanCounts progress={progress} isZh={isZh} />

          {isPausedMidPlan && (
            <span className="shrink-0 rounded-full bg-amber-500/12 px-1.5 py-0.5 text-[10px] text-amber-700 dark:text-amber-400">
              {waitingApproval
                ? isZh ? "等待审批" : "Awaiting approval"
                : isZh ? "已暂停" : "Paused"}
            </span>
          )}

          {collapsed && (
            <span className="min-w-0 truncate text-[11.5px] text-[var(--text-secondary)]">
              · {activeStep.title}
            </span>
          )}
        </div>

        <div className="flex shrink-0 items-center gap-2">
          <div className="h-1 w-14 overflow-hidden rounded-full bg-[var(--bg-subtle)]">
            <div
              className="h-full bg-[var(--text-secondary)] transition-all duration-300"
              style={{ width: `${progress.pct}%` }}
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
        <PlanSteps steps={steps} isRunning={isRunning} isZh={isZh} compact={compact} />
      )}
    </div>
  );
};
