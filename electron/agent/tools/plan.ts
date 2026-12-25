import { parsePlanStepStatus, PLAN_STEP_STATUSES } from "../../../shared/planning";
import type { PlanStep } from "../types";
import type { CoreTool } from "./contracts";

type Fields = Record<string, unknown>;
const actions = ["set", "update", "add", "remove", "move", "clear"];
// A worker's initial plan always contains complete steps, never patches.
export const planStepSchema = {
  type: "object",
  additionalProperties: false,
  properties: {
    id: { type: "string" },
    title: { type: "string" },
    status: { type: "string", enum: PLAN_STEP_STATUSES },
    anchor: { type: "string", description: "Evidence or lead. Empty clears it." },
  },
  required: ["title"],
};
const stepKeys = Object.keys(planStepSchema.properties);
const editKeys = [...stepKeys, "before", "after"];

function fields(item: unknown, path: string, allowed: string[]): Fields {
  if (!item || typeof item !== "object" || Array.isArray(item)) throw new Error(path + " must be an object.");
  const extra = Object.keys(item).find(key => !allowed.includes(key));
  if (extra !== undefined) throw new Error(`${path}.${extra} is unsupported. Use only ${allowed.join(", ")}.`);
  return item as Fields;
}

function stepId(value: unknown, path: string): string {
  if (typeof value !== "string" || !value.trim()) throw new Error(path + " must be a non-empty ID string.");
  return value.trim();
}

function stepFrom(item: Fields, id: string, path: string, old?: PlanStep): PlanStep {
  const title = item.title === undefined ? old?.title : item.title;
  if (typeof title !== "string" || !title.trim()) throw new Error(path + ".title must be a non-empty string.");
  const status = item.status === undefined ? old?.status ?? "pending" : parsePlanStepStatus(item.status);
  if (!status) throw new Error(path + ".status must be one of " + PLAN_STEP_STATUSES.join(", ") + ".");
  const anchor = item.anchor === undefined ? old?.anchor : item.anchor;
  if (anchor !== undefined && typeof anchor !== "string") throw new Error(path + ".anchor must be text.");
  return { id, title: title.trim(), status, ...(anchor?.trim() ? { anchor: anchor.trim() } : {}) };
}

// Reserve explicit IDs before generating any, including when the model mixes
// named steps and steps without IDs in a single replacement.
export function normalizeSteps(raw: unknown, previous: PlanStep[] = [], path = "initialPlan"): PlanStep[] {
  if (raw == null) return []; // Optional initial plan for a new worker.
  if (!Array.isArray(raw)) throw new Error(path + " must be an array.");
  const used = new Set<string>();
  const items = raw.map((value, index) => {
    const at = `${path}[${index}]`;
    const item = fields(value, at, stepKeys);
    const id = item.id === undefined ? undefined : stepId(item.id, at + ".id");
    if (id && used.has(id)) throw new Error(at + ".id duplicates " + id + ". Use unique IDs.");
    if (id) used.add(id);
    return { item, at, id };
  });
  const prior = new Map(previous.map(s => [s.id, s]));
  let next = 1;
  return items.map(({ item, at, id: given }) => {
    while (used.has("s-" + next)) next++;
    const id = given ?? "s-" + next++;
    const old = given ? prior.get(id) : undefined;
    // A route replacement may restate an unchanged step without its metadata.
    // Reusing an ID for a different check must never transfer its "done" state.
    const unchanged = old && typeof item.title === "string" && old.title === item.title.trim();
    return stepFrom(item, id, at, unchanged ? old : undefined);
  });
}

function findStep(steps: PlanStep[], value: unknown, path: string, legacy = false): number {
  const id = stepId(legacy && typeof value === "number" ? String(value) : value, path);
  const index = steps.findIndex(s => s.id === id);
  if (index >= 0) return index;
  // Only older calls used shorthand IDs or a title in place of an ID.
  if (legacy) {
    const numbered = /^\d+$/.test(id) ? steps.findIndex(s => s.id === "s-" + id) : -1;
    if (numbered >= 0) return numbered;
    const matching = steps.filter(s => s.title.toLowerCase() === id.toLowerCase());
    if (matching.length === 1) return steps.indexOf(matching[0]);
  }
  const hint = path.startsWith("update.") && path.endsWith(".id")
    ? 'Retry existing IDs with "update". Submit new steps separately with action "add" and title.'
    : "Choose an existing ID from currentStepIds.";
  throw new Error(`${path} "${id}" is not a current ID. ${hint}`);
}

type Edit = { item: Fields; path: string; legacy: boolean };

function position(steps: PlanStep[], step: PlanStep, { item, path, legacy }: Edit, tails: Map<string, string>) {
  const side = "before" in item ? "before" : "after" in item ? "after" : undefined;
  if (!side) {
    steps.push(step);
    return;
  }
  if ("before" in item && "after" in item) throw new Error(path + " must use only one of before or after.");
  const target = steps[findStep(steps, item[side], path + "." + side, legacy)];
  if (target.id === step.id) throw new Error(path + "." + side + " must reference a different step.");
  const from = steps.indexOf(step);
  if (from >= 0) steps.splice(from, 1);
  // Multiple insertions after the same target retain the input order.
  const after = side === "after";
  const reference = after ? tails.get(target.id) ?? target.id : target.id;
  const index = steps.findIndex(s => s.id === reference);
  steps.splice(after ? index + 1 : index, 0, step);
  if (after) tails.set(target.id, step.id);
}

// Older conversations used flat arguments or an updates array. Translate once,
// without mixing legacy fields into the schema sent to the model.
function parseEdits(action: string, args: Fields): Edit[] {
  const key = "steps" in args ? "steps" : action === "update" && "updates" in args ? "updates" : undefined;
  if (key) fields(args, action, [key]);
  const raw = key ? args[key] : [args];
  if (!Array.isArray(raw) || !raw.length || (!key && (action === "move" || !Object.keys(args).length))) {
    throw new Error(action + ".steps must be a non-empty array.");
  }
  const legacy = key !== "steps";
  const allowed = action === "remove" ? ["id"] : action === "move" ? ["id", "before", "after"] : editKeys;
  return raw.map((value, i) => {
    const path = key ? `${action}.${key}[${i}]` : action;
    if (!legacy) return { item: fields(value, path, allowed), path, legacy };
    const aliases = { stepId: "id", beforeStepId: "before", afterStepId: "after" };
    const item = { ...fields(value, path, [...allowed, ...Object.keys(aliases)]) };
    for (const [old, name] of Object.entries(aliases)) {
      if (!(old in item)) continue;
      if (name in item) throw new Error(`${path} contains both ${old} and ${name}. Use only ${name}.`);
      item[name] = item[old];
      delete item[old];
    }
    return { item: fields(item, path, allowed), path, legacy };
  });
}

/** Work on a private draft. An invalid late edit cannot commit earlier changes. */
function revise(current: PlanStep[], { action, reason, ...args }: Fields): PlanStep[] {
  if (typeof action !== "string" || !actions.includes(action)) {
    throw new Error("action must be one of " + actions.join(", ") + ".");
  }
  if (reason !== undefined && typeof reason !== "string") throw new Error("reason must be text or omitted.");
  if (action === "clear") {
    if (Object.keys(args).length) throw new Error('clear takes no steps. Send {"action":"clear"}.');
    return [];
  }
  if (action === "set") {
    fields(args, action, ["steps"]);
    const steps = normalizeSteps(args.steps, current, "set.steps");
    if (!steps.length) throw new Error("set.steps needs the full non-empty plan. Use clear to retire it.");
    return steps;
  }

  const edits = parseEdits(action, args);
  const steps = [...current];
  const seen = new Set<string>();
  const tails = new Map<string, string>();
  // Reserve user-provided IDs before assigning any missing ones in a batch.
  const reserved = new Set(edits.map(({ item }) => typeof item.id === "string" ? item.id.trim() : undefined));
  let next = steps.length + 1;
  for (const edit of edits) {
    const { item, path, legacy } = edit;
    const moving = "before" in item || "after" in item;
    if (action === "add") {
      while (reserved.has("s-" + next) || steps.some(s => s.id === "s-" + next)) next++;
      const id = item.id === undefined ? "s-" + next++ : stepId(item.id, path + ".id");
      if (steps.some(s => s.id === id)) throw new Error(path + ".id " + id + " exists. Use update or choose a new ID.");
      position(steps, stepFrom(item, id, path), edit, tails);
      continue;
    }

    const index = findStep(steps, item.id, path + ".id", legacy);
    const old = steps[index];
    if (seen.has(old.id)) throw new Error(path + ".id duplicates " + old.id + ". Merge changes for this step.");
    seen.add(old.id);
    if (action === "remove") {
      steps.splice(index, 1);
      continue;
    }
    if (action === "move" && !moving) throw new Error(path + " requires before or after with a target ID.");
    if (!moving && item.title === undefined && item.status === undefined && item.anchor === undefined) {
      throw new Error(path + " needs a change to status, title, anchor or position.");
    }
    steps[index] = stepFrom(item, old.id, path, old);
    if (moving) position(steps, steps[index], edit, tails);
  }
  return steps;
}

export const planTool: CoreTool = {
  schema: {
    name: "plan",
    description:
      "Use steps for set (full plan with titles), add (title), update (id + changes), remove (id) or move (id + position). " +
      "Position with before or after by ID. Update the same id on retry (in_progress), verified success (done) or failure (failed). clear takes no steps.",
    parameters: {
      type: "object",
      additionalProperties: false,
      properties: {
        action: { type: "string", enum: actions },
        steps: {
          type: "array", minItems: 1,
          items: {
            type: "object", additionalProperties: false,
            properties: { ...planStepSchema.properties, before: { type: "string" }, after: { type: "string" } },
          },
        },
        reason: { type: "string", description: "Why the plan changed." },
      },
      required: ["action"],
    },
  },

  async execute(args, ctx) {
    let steps: PlanStep[];
    try {
      steps = revise(ctx.session.currentPlan, args);
    } catch (error) {
      const ids = ctx.session.currentPlan.map(s => s.id);
      return {
        ok: false,
        category: "mcp",
        summary: "计划未修改",
        output: JSON.stringify({
          error: error instanceof Error ? error.message : String(error),
          currentStepIds: ids,
          guidance: "No changes applied. Correct the indicated field and retry the batch.",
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
    const remainingCount = pendingCount + inProgressCount + failedCount;
    const reason = typeof args.reason === "string" ? args.reason.trim() : "";
    const summary = steps.length ? "调整执行计划（" + completedCount + "/" + steps.length + "）" : "已清空执行计划";
    return {
      ok: true,
      category: "mcp",
      summary: reason ? summary + " · " + reason : summary,
      output: JSON.stringify({
        action: args.action, ...(reason ? { reason } : {}),
        completedCount, skippedCount, failedCount, inProgressCount, pendingCount, remainingCount,
        allResolved: remainingCount === 0, steps,
      }, null, 2),
    };
  },
};
