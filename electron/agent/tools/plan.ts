import type { PlanStep } from "../types";
import type { CoreTool } from "./contracts";

export function normalizeSteps(raw: unknown): PlanStep[] {
  if (!Array.isArray(raw)) return [];
  const usedIds = new Set<string>();
  return raw
    .filter((s): s is Record<string, unknown> => Boolean(s && typeof s === "object"))
    .map((s, idx) => {
      let id = String(s.id || `s-${idx + 1}`).trim() || `s-${idx + 1}`;
      if (usedIds.has(id)) {
        let suffix = 2;
        while (usedIds.has(`${id}-${suffix}`)) suffix += 1;
        id = `${id}-${suffix}`;
      }
      usedIds.add(id);
      return {
        id,
        title: String(s.title || `Step ${idx + 1}`),
        status: (
          ["pending", "in_progress", "done", "skipped", "failed"].includes(String(s.status))
            ? String(s.status)
            : "pending"
        ) as PlanStep["status"],
      };
    });
}

export const planTool: CoreTool = {
  schema: {
    name: "plan",
    description:
      "Dynamically manage the pinned current execution plan. Actions: set(steps), update(stepId,status?,title? OR updates:[{stepId,status?,title?}]), add(title,afterStepId?,status?), remove(stepId), clear.",
    parameters: {
      type: "object",
      properties: {
        action: {
          type: "string",
          enum: ["set", "update", "add", "remove", "clear"],
        },
        steps: {
          type: "array",
          items: {
            type: "object",
            properties: {
              id: { type: "string" },
              title: { type: "string" },
              status: {
                type: "string",
                enum: ["pending", "in_progress", "done", "skipped", "failed"],
              },
            },
            required: ["id", "title", "status"],
          },
        },
        updates: {
          type: "array",
          description: "Batch update multiple steps in one call.",
          items: {
            type: "object",
            properties: {
              stepId: { type: "string" },
              title: { type: "string" },
              status: {
                type: "string",
                enum: ["pending", "in_progress", "done", "skipped", "failed"],
              },
            },
            required: ["stepId"],
          },
        },
        stepId: { type: "string" },
        title: { type: "string" },
        status: {
          type: "string",
          enum: ["pending", "in_progress", "done", "skipped", "failed"],
        },
        afterStepId: { type: "string" },
      },
    },
  },

  async execute(args, ctx) {
    // Supports full replacement (`set`) AND surgical runtime adjustment (`update` / `add` / `remove` / `clear`)
    const action = String(args.action || (Array.isArray(args.steps) ? "set" : "update"));
    let steps = [...ctx.session.currentPlan];

    const nextUniqueStepId = (existing: PlanStep[]): string => {
      const used = new Set(existing.map((s) => s.id));
      let maxNum = 0;
      for (const s of existing) {
        const m = s.id.match(/^s-(\d+)$/);
        if (m) maxNum = Math.max(maxNum, Number(m[1]));
      }
      let n = Math.max(maxNum + 1, existing.length + 1);
      while (used.has(`s-${n}`)) n += 1;
      return `s-${n}`;
    };

    const findStepIndex = (rawId: string): number => {
      const exact = steps.findIndex((s) => s.id === rawId);
      if (exact !== -1) return exact;
      if (/^\d+$/.test(rawId)) {
        const prefixed = steps.findIndex((s) => s.id === `s-${rawId}`);
        if (prefixed !== -1) return prefixed;
      }
      return steps.findIndex((s) => s.title.toLowerCase() === rawId.toLowerCase());
    };

    let missingBatchIds: string[] = [];
    if (action === "set") {
      steps = normalizeSteps(args.steps);
    } else if (action === "clear") {
      steps = [];
    } else if (action === "update") {
      const validStatuses = new Set(["pending", "in_progress", "done", "skipped", "failed"]);
      const applyOne = (item: { stepId?: unknown; id?: unknown; status?: unknown; title?: unknown }) => {
        const sid = String(item.stepId ?? item.id ?? "").trim();
        if (!sid) return { ok: false, sid };
        const idx = findStepIndex(sid);
        if (idx === -1) return { ok: false, sid };
        const validStatus =
          item.status && validStatuses.has(String(item.status))
            ? (String(item.status) as PlanStep["status"])
            : steps[idx].status;
        steps[idx] = {
          ...steps[idx],
          title:
            typeof item.title === "string" && item.title.trim()
              ? item.title.trim()
              : steps[idx].title,
          status: validStatus,
        };
        return { ok: true, sid: steps[idx].id };
      };

      if (Array.isArray(args.updates) && args.updates.length > 0) {
        const missing: string[] = [];
        for (const rawItem of args.updates) {
          if (!rawItem || typeof rawItem !== "object") continue;
          const r = applyOne(rawItem as Record<string, unknown>);
          if (!r.ok && r.sid) missing.push(r.sid);
        }
        missingBatchIds = missing;
        if (missing.length > 0 && missing.length === args.updates.length) {
          return {
            ok: false,
            category: "mcp",
            summary: `批量更新步骤失败`,
            output: `Step IDs not found in current plan: ${missing.join(", ")}`,
          };
        }
      } else {
        const r = applyOne(args);
        if (!r.ok) {
          return {
            ok: false,
            category: "mcp",
            summary: `更新步骤 ${r.sid}`,
            output: `Step "${r.sid}" not found in current plan`,
          };
        }
      }
    } else if (action === "add") {
      const title = String(args.title || "").trim();
      if (!title) throw new Error("title is required for plan.add");
      const requestedId =
        typeof args.stepId === "string" && args.stepId.trim() ? args.stepId.trim() : "";
      const stepId =
        requestedId && !steps.some((s) => s.id === requestedId)
          ? requestedId
          : nextUniqueStepId(steps);
      const newStep: PlanStep = {
        id: stepId,
        title,
        status: (
          args.status && ["pending", "in_progress", "done", "skipped", "failed"].includes(String(args.status))
            ? String(args.status)
            : "pending"
        ) as PlanStep["status"],
      };
      const afterId = typeof args.afterStepId === "string" ? args.afterStepId : "";
      const afterIdx = afterId ? findStepIndex(afterId) : -1;
      if (afterIdx >= 0) {
        steps.splice(afterIdx + 1, 0, newStep);
      } else {
        steps.push(newStep);
      }
    } else if (action === "remove") {
      const sid = String(args.stepId || "").trim();
      const idx = findStepIndex(sid);
      if (idx === -1) {
        return {
          ok: false,
          category: "mcp",
          summary: `移除步骤 ${sid}`,
          output: `Step "${sid}" not found in current plan`,
        };
      }
      steps.splice(idx, 1);
    } else {
      return { ok: false, category: "mcp", summary: `plan.${action}`, output: `Unsupported plan action: ${action}` };
    }

    ctx.session.currentPlan = steps;
    ctx.sessionStore.setPlan(ctx.session.id, steps);
    ctx.onPlanUpdated(steps);
    const completedCount = steps.filter((s) => s.status === "done").length;
    const skippedCount = steps.filter((s) => s.status === "skipped").length;
    const failedCount = steps.filter((s) => s.status === "failed").length;
    const inProgressCount = steps.filter((s) => s.status === "in_progress").length;
    const pendingCount = steps.filter((s) => s.status === "pending").length;
    const remainingCount = pendingCount + inProgressCount;
    return {
      ok: true,
      category: "mcp",
      summary:
        steps.length === 0
          ? "已清空执行计划"
          : `调整执行计划（${completedCount}/${steps.length}）`,
      output: JSON.stringify(
        {
          action,
          completedCount,
          skippedCount,
          failedCount,
          inProgressCount,
          pendingCount,
          remainingCount,
          allResolved: remainingCount === 0,
          ...(missingBatchIds.length > 0 ? { missingStepIds: missingBatchIds } : {}),
          steps,
        },
        null,
        2
      ),
    };
  },
};
