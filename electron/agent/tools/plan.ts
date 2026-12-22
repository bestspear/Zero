import type { PlanStep } from "../types";
import type { CoreTool } from "./contracts";

type Fields = Record<string, unknown>;
const statuses: PlanStep["status"][] = ["pending", "in_progress", "done", "skipped", "failed"];
const stepFields = {
  title: { type: "string" },
  status: { type: "string", enum: statuses },
  anchor: {
    type: "string",
    description: "Short evidence, source or lead to verify for this step. Label uncertainties. Empty string clears it.",
  },
};
const editFields = {
  stepId: { type: "string" },
  ...stepFields,
  beforeStepId: { type: "string" },
  afterStepId: { type: "string" },
};

export const planStepSchema = {
  type: "object",
  properties: { id: { type: "string" }, ...stepFields },
  required: ["title"],
};

function fields(item: unknown): Fields {
  if (!item || typeof item !== "object" || Array.isArray(item)) throw new Error("Expected a step object.");
  return item as Fields;
}

function stepId(value: unknown): string {
  if ((typeof value !== "string" && typeof value !== "number") || !String(value).trim()) {
    throw new Error("Expected a non-empty step ID.");
  }
  return String(value).trim();
}

function stepFrom(item: Fields, id: string, old?: PlanStep): PlanStep {
  const title = item.title === undefined ? old?.title : item.title;
  if (typeof title !== "string" || !title.trim()) throw new Error("A step needs a non-empty title.");
  const status = item.status === undefined ? old?.status ?? "pending" : item.status as PlanStep["status"];
  if (!statuses.includes(status)) throw new Error("Unknown status. Choose " + statuses.join(", ") + ".");
  const anchor = item.anchor === undefined ? old?.anchor : item.anchor;
  if (anchor !== undefined && typeof anchor !== "string") throw new Error("anchor must be text.");
  return { id, title: title.trim(), status, ...(anchor?.trim() ? { anchor: anchor.trim() } : {}) };
}

// Reserve explicit IDs before generating any, including when the model mixes
// named steps and steps without IDs in a single replacement.
export function normalizeSteps(raw: unknown, previous: PlanStep[] = []): PlanStep[] {
  if (raw == null) return []; // Optional initial plan for a new worker.
  if (!Array.isArray(raw)) throw new Error("steps must be an array.");
  const items = raw.map(fields);
  const used = new Set<string>();
  for (const item of items) {
    if (item.id === undefined) continue;
    const id = stepId(item.id);
    if (used.has(id)) throw new Error("Duplicate step ID " + id);
    used.add(id);
  }
  const prior = new Map(previous.map(s => [s.id, s]));
  let next = 1;
  return items.map(item => {
    while (used.has("s-" + next)) next++;
    const id = item.id === undefined ? "s-" + next++ : stepId(item.id);
    const old = item.id === undefined ? undefined : prior.get(id);
    // A route replacement may restate an unchanged step without its metadata.
    // Reusing an ID for a different check must never transfer its "done" state.
    const unchanged = old && typeof item.title === "string" && old.title === item.title.trim();
    return stepFrom(item, id, unchanged ? old : undefined);
  });
}

function findStep(steps: PlanStep[], value: unknown): number {
  const id = stepId(value);
  let index = steps.findIndex(s => s.id === id);
  if (index < 0 && /^\d+$/.test(id)) index = steps.findIndex(s => s.id === "s-" + id);
  if (index >= 0) return index;
  const matching = steps.filter(s => s.title.toLowerCase() === id.toLowerCase());
  if (matching.length === 1) return steps.indexOf(matching[0]);
  throw new Error("Unknown or ambiguous step ID " + id);
}

function position(steps: PlanStep[], step: PlanStep, item: Fields) {
  const before = item.beforeStepId !== undefined;
  const after = item.afterStepId !== undefined;
  if (before && after) throw new Error("Choose only one of beforeStepId and afterStepId.");
  const index = before ? findStep(steps, item.beforeStepId)
    : after ? findStep(steps, item.afterStepId) + 1 : steps.length;
  steps.splice(index, 0, step);
}

/** Work on a private draft. An invalid late edit cannot commit earlier changes. */
function revise(current: PlanStep[], action: string, args: Fields): PlanStep[] {
  if (action === "clear") return [];
  if (action === "set") {
    const steps = normalizeSteps(args.steps, current);
    if (!steps.length) throw new Error("set needs a non-empty steps array. Use clear to retire a plan.");
    return steps;
  }

  const steps = [...current];
  if (action === "add") {
    let n = steps.length + 1;
    const used = new Set(steps.map(s => s.id));
    while (used.has("s-" + n)) n++;
    const id = args.stepId === undefined ? "s-" + n : stepId(args.stepId);
    if (used.has(id)) throw new Error("Step " + id + " exists. Use update or choose a new ID.");
    position(steps, stepFrom(args, id), args);
  } else if (action === "remove") {
    steps.splice(findStep(steps, args.stepId), 1);
  } else if (action === "update") {
    const edits = args.updates === undefined ? [args] : args.updates;
    if (!Array.isArray(edits) || !edits.length) throw new Error("Expected a non-empty updates array.");
    for (const edit of edits) {
      const item = fields(edit);
      const index = findStep(steps, item.stepId ?? item.id);
      const old = steps[index];
      const changed = stepFrom(item, old.id, old);
      if (item.beforeStepId !== undefined || item.afterStepId !== undefined) {
        steps.splice(index, 1);
        position(steps, changed, item);
      } else {
        if (item.title === undefined && item.status === undefined && item.anchor === undefined) {
          throw new Error("Specify a title, status, anchor or position to update.");
        }
        steps[index] = changed;
      }
    }
  } else {
    throw new Error("Unsupported plan action " + action);
  }
  return steps;
}

export const planTool: CoreTool = {
  schema: {
    name: "plan",
    description:
      "Keep the plan aligned with the user's goal as evidence changes. set(steps) replaces the full ordered plan. " +
      "Keep verified progress and stable IDs. add(title,stepId?) inserts a lead. update(stepId,...) edits or moves steps, " +
      "also as an atomic updates array. For add/update use either beforeStepId or afterStepId. " +
      "Skip obsolete work, remove(stepId) or clear a superseded plan. A failed check is not done.",
    parameters: {
      type: "object",
      properties: {
        action: { type: "string", enum: ["set", "update", "add", "remove", "clear"] },
        reason: { type: "string", description: "Brief user-facing fact explaining a change of route." },
        steps: { type: "array", items: planStepSchema },
        updates: {
          type: "array",
          items: { type: "object", properties: editFields, required: ["stepId"] },
        },
        ...editFields,
      },
      required: ["action"],
    },
  },

  async execute(args, ctx) {
    const action = String(args.action ?? (Array.isArray(args.steps) ? "set" : "update"));
    let steps: PlanStep[];
    try {
      steps = revise(ctx.session.currentPlan, action, args);
    } catch (error) {
      const ids = ctx.session.currentPlan.map(s => s.id);
      return {
        ok: false,
        category: "mcp",
        summary: "计划未修改",
        output: JSON.stringify({
          error: error instanceof Error ? error.message : String(error),
          currentStepIds: ids,
          guidance: "No changes applied. Correct the edit using the current IDs or set the complete revised plan.",
        }),
      };
    }
    ctx.sessionStore.setPlan(ctx.session.id, steps);
    ctx.session.currentPlan = steps;
    ctx.onPlanUpdated(steps);

    const count = (status: PlanStep["status"]) => steps.filter(s => s.status === status).length;
    const completedCount = count("done");
    const skippedCount = count("skipped");
    const failedCount = count("failed");
    const inProgressCount = count("in_progress");
    const pendingCount = count("pending");
    const remainingCount = pendingCount + inProgressCount;
    const reason = typeof args.reason === "string" ? args.reason.trim() : "";
    const summary = steps.length ? "调整执行计划（" + completedCount + "/" + steps.length + "）" : "已清空执行计划";
    return {
      ok: true,
      category: "mcp",
      summary: reason ? summary + " · " + reason : summary,
      output: JSON.stringify({
        action, ...(reason ? { reason } : {}),
        completedCount, skippedCount, failedCount, inProgressCount, pendingCount, remainingCount,
        allResolved: remainingCount === 0 && failedCount === 0, steps,
      }, null, 2),
    };
  },
};
