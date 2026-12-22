import type { PinnedCoreOverrides } from "../types";
import type { CoreTool } from "./contracts";
import { normalizeSteps, planStepSchema } from "./plan";
import { summarizeTaskSnapshotForTool, taskResultJson } from "./taskResults";
import { truncateText } from "./values";

export const subagentTool: CoreTool = {
  schema: {
    name: "subagent",
    description:
      'Delegate independent targets/modules or heavy exploratory analysis to child agents with isolated context windows. Minimal spawn only needs action="spawn", title, and task (pass blocking=false to fan out multiple workers in parallel in ONE turn); all scope overrides (hardConstraints, initialPlan, allowedTools, skillDomains, mcpServers) are optional and inherit parent access when omitted. Actions: spawn, status(taskId|subagentSessionId), list, cancel(taskId|subagentSessionId).',
    parameters: {
      type: "object",
      properties: {
        action: { type: "string", enum: ["spawn", "status", "list", "cancel"] },
        title: { type: "string", description: "Short descriptive label for this worker (recommended)." },
        task: { type: "string", description: "Self-contained goal, scope, and expected deliverable for the worker." },
        hardConstraints: {
          type: "array",
          items: { type: "string" },
          description: "Optional extra/override hard constraints (inherits parent if omitted).",
        },
        initialPlan: {
          type: "array",
          items: planStepSchema,
          description: "Optional starter plan steps for the worker.",
        },
        allowedTools: {
          type: "array",
          items: { type: "string" },
          description: "Optional subset of core tool names (inherits parent if omitted; mcp is auto-included if mcpServers is set).",
        },
        skillDomains: {
          type: "array",
          items: { type: "string" },
          description: "Optional Layer-1 skill domain filter (inherits parent if omitted).",
        },
        mcpServers: {
          type: "array",
          items: { type: "string" },
          description: "Optional MCP server ID/name filter (inherits parent if omitted).",
        },
        blocking: {
          type: "boolean",
          description: "false = async background with automatic callback (recommended when spawning >=2 parallel workers in one turn); true (default) = wait until done.",
        },
        autoCallback: { type: "boolean", description: "Send success and checkpoint callbacks when not waited on. Worker failures always reach the parent." },
        taskId: { type: "string" },
        subagentSessionId: { type: "string" },
      },
      required: ["action"],
    },
  },

  async execute(args, ctx) {
    const action = String(args.action || "spawn");
    const findOwnedSubagentTask = () => {
      const tid = String(args.taskId || "").trim();
      const subSid = String(args.subagentSessionId || "").trim();
      if (tid) {
        const snap = ctx.taskManager.getTask(tid);
        if (snap && snap.callbackSessionId === ctx.session.id && snap.kind === "subagent") {
          return snap;
        }
      }
      if (subSid) {
        return (
          ctx.taskManager
            .listTasks(ctx.session.id, "subagent")
            .find((t) => t.subagentSessionId === subSid) ?? null
        );
      }
      return null;
    };

    if (action === "list") {
      const snaps = ctx.taskManager
        .listTasks(ctx.session.id, "subagent")
        .slice(0, 20)
        .map((s) => summarizeTaskSnapshotForTool(s as unknown as Record<string, unknown>));
      return {
        ok: true,
        category: "mcp",
        summary: `查看子 Agent 任务列表（${snaps.length} 项）`,
        output: truncateText(JSON.stringify(snaps, null, 2), 12000),
      };
    }
    if (action === "status") {
      const snap = findOwnedSubagentTask();
      if (!snap) {
        const ref = String(args.taskId || args.subagentSessionId || "").trim();
        return {
          ok: false,
          category: "mcp",
          summary: `查询子 Agent 状态 ${ref}`,
          output: `Subagent "${ref}" not found in this session`,
        };
      }
      const subSess = snap.subagentSessionId
        ? ctx.sessionStore.get(snap.subagentSessionId)
        : null;
      const detail = {
        ...summarizeTaskSnapshotForTool(snap as unknown as Record<string, unknown>, 6000),
        ...(subSess
          ? {
              sessionStatus: subSess.status,
              currentPlan: subSess.currentPlan,
              messageCount: subSess.middleMessages.length,
              lastOutput: subSess.lastOutput ? truncateText(subSess.lastOutput, 4000) : undefined,
            }
          : {}),
      };
      return {
        ok: true,
        category: "mcp",
        summary: `子 Agent「${snap.label}」状态：${snap.status}`,
        output: truncateText(JSON.stringify(detail, null, 2), 12000),
      };
    }
    if (action === "cancel") {
      const snap = findOwnedSubagentTask();
      const ref = String(args.taskId || args.subagentSessionId || "").trim();
      if (!snap) {
        return {
          ok: false,
          category: "mcp",
          summary: `取消子 Agent ${ref}`,
          output: `Subagent task "${ref}" not found in this session`,
        };
      }
      const ok = ctx.taskManager.cancelTask(snap.id);
      return {
        ok,
        category: "mcp",
        summary: `取消子 Agent ${snap.id}`,
        output: ok
          ? `Cancelled subagent task ${snap.id} (${snap.label})`
          : `Subagent task ${snap.id} is already ${snap.status}`,
      };
    }
    if (action === "spawn") {
      const task = String(args.task || "").trim();
      if (!task) throw new Error("subagent.spawn requires `task` (Module 1: original request)");

      const title = String(args.title || task.slice(0, 36)).trim();
      const initialPlan = normalizeSteps(args.initialPlan);
      const pinnedOverrides: PinnedCoreOverrides = {
        hardConstraints: Array.isArray(args.hardConstraints)
          ? args.hardConstraints.map((x) => String(x).trim()).filter(Boolean)
          : undefined,
        allowedTools: Array.isArray(args.allowedTools)
          ? args.allowedTools.map((x) => String(x).trim()).filter(Boolean)
          : undefined,
        skillDomains: Array.isArray(args.skillDomains)
          ? args.skillDomains.map((x) => String(x).trim()).filter(Boolean)
          : undefined,
        mcpServers: Array.isArray(args.mcpServers)
          ? args.mcpServers.map((x) => String(x).trim()).filter(Boolean)
          : undefined,
      };
      const blocking = args.blocking !== false; // default blocking=true for direct parent wait
      const autoCallback = args.autoCallback !== false;

      const res = await ctx.spawnSubagent({
        title,
        task,
        initialPlan,
        pinnedOverrides,
        blocking,
        autoCallback,
      });

      const outputPayload: Record<string, unknown> = { ...res };
      if (res.status === "running") {
        if (res.detachedByFailure) {
          outputPayload.hint = "A sibling failed. This worker continues in the background. Do not duplicate it. Await its callback or wait on this task ID.";
        } else if (res.detachedByInterjection) {
          outputPayload.hint = "User steering detached this worker into the background. Its result will arrive automatically. Use wait or subagent.status as needed.";
        } else {
          outputPayload.hint = autoCallback
            ? "Worker is running in the background. Continue parallel work, await its callback or call wait to synchronize."
            : "Worker is running. Failure will be reported automatically. Use wait or subagent.status to collect a successful result.";
        }
      } else if (res.status === "failed") {
        outputPayload.failed = true;
        outputPayload.recoveryHint =
          "Subagent FAILED mid-run. Inspect error, lastAction, partialOutput and finalPlan. Read its log via session.read using subagentSessionId. Verify partial work, then retry with a fix, take over the remaining work or report the failure clearly.";
      }

      return {
        ok: res.status === "completed" || res.status === "running",
        subagentFailed: res.status === "failed",
        category: "mcp",
        summary:
          res.status === "running"
            ? res.detachedByInterjection || res.detachedByFailure
              ? `子 Agent「${title}」已转入后台继续运行`
              : `已后台派发子 Agent「${title}」`
            : res.status === "completed"
              ? `子 Agent「${title}」完成`
              : res.status === "failed"
                ? `子 Agent「${title}」中途失败`
                : `子 Agent「${title}」已取消`,
        output: taskResultJson(outputPayload),
      };
    }
    return { ok: false, category: "mcp", summary: `subagent.${action}`, output: `Unsupported subagent action: ${action}` };
  },
};
