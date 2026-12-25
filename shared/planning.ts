import type { StepItem, StepStatus } from "./contracts/agent";

export const PLAN_STEP_STATUSES = ["pending", "in_progress", "done", "skipped", "failed"] as const;

/** Some models use the task-level spelling for a completed plan step. */
export function parsePlanStepStatus(value: unknown): StepStatus | undefined {
  return value === "completed" ? "done" : PLAN_STEP_STATUSES.find(status => status === value);
}

/** A blocked route still has evidence the next turn may need to find an alternative. */
export function hasUnresolvedPlan(steps?: readonly StepItem[]): boolean {
  return Boolean(steps?.some(step => step.status !== "done" && step.status !== "skipped"));
}

/** Shared by desktop and web settings. Only migrate exact shipped defaults. */
export const PLAN_RULE =
  "以用户当前目标和约束为准，根据新证据主动调整执行路径。用可用的计划工具同步关键线索、有效进展和变更，交付前核对目标是否达成，如实说明阻碍。";

export const DEFAULT_HARD_CONSTRAINTS = [
  "始终围绕用户原始问题推进，不偏离目标，不编造未执行过的工具结果或文件内容。",
  "优先复用已有上下文与最小必要的工具调用，保持输出简洁、结构清晰。",
  PLAN_RULE,
];

export function upgradePlanRule(rule: string): string {
  return rule === "严格按当前执行计划逐步推进，步骤完成或范围变化时必须通过 plan 工具同步更新，禁止跳过未完成步骤直接结束。" ||
    rule === "遇到步骤变化时及时通过 plan 工具同步当前执行计划。"
    ? PLAN_RULE : rule;
}
