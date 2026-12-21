import { DEFAULT_CHECKPOINT_INTERVAL_MS } from "../taskManager";
import type { CoreTool } from "./contracts";
import { summarizeTaskSnapshotForTool, taskResultJson } from "./taskResults";

export const waitTool: CoreTool = {
  schema: {
    name: "wait",
    description:
      "Blockingly attach/wait for one or more running commands, MCP tasks, or subagents (default 20-min window). A subagent failure returns early even in all mode. Reattach to stillRunning IDs as needed. If still running at checkpoint, keeps tasks alive and returns live output/idleMs so you can re-attach or kill.",
    parameters: {
      type: "object",
      properties: {
        taskIds: { type: "array", items: { type: "string" } },
        mode: { type: "string", enum: ["all", "any"] },
        timeoutMs: { type: "number" },
      },
    },
  },

  async execute(args, ctx) {
    const taskIds = Array.isArray(args.taskIds)
      ? args.taskIds.map((x) => String(x).trim()).filter(Boolean)
      : [];
    const mode = args.mode === "any" ? "any" : "all";
    const timeoutMs =
      typeof args.timeoutMs === "number" && Number.isFinite(args.timeoutMs)
        ? args.timeoutMs
        : DEFAULT_CHECKPOINT_INTERVAL_MS;

    const waitRes = await ctx.taskManager.waitForTasks({
      taskIds,
      callbackSessionId: ctx.session.id,
      mode,
      timeoutMs,
      signal: ctx.signal,
    });

    const totalItems = waitRes.completed.length + waitRes.stillRunning.length;
    const perItemBudget = Math.max(400, Math.floor(8500 / Math.max(1, totalItems)));
    // Reattaching to a mixed set of IDs must not report the same child
    // failure as a new incident or suppress subsequent tool batches again.
    const failedSnaps = waitRes.completed.filter(s => s.status === "failed" &&
      (s.kind !== "subagent" || ctx.taskManager.isPendingFailure(s.id)));
    const succeededCount = waitRes.completed.filter((s) => s.status === "completed").length;
    const summarizedWait = {
      timedOut: waitRes.timedOut,
      aborted: waitRes.aborted,
      interjected: waitRes.interjected,
      interruptedByFailure: waitRes.interruptedByFailure,
      failedCount: failedSnaps.length,
      failed: failedSnaps.map(s =>
        summarizeTaskSnapshotForTool(s as unknown as Record<string, unknown>, perItemBudget)
      ),
      completed: waitRes.completed.map((s) =>
        summarizeTaskSnapshotForTool(s as unknown as Record<string, unknown>, perItemBudget)
      ),
      stillRunning: waitRes.stillRunning.map((s) =>
        summarizeTaskSnapshotForTool(s as unknown as Record<string, unknown>, perItemBudget)
      ),
      missing: waitRes.missing,
    };

    const isCheckpoint = waitRes.timedOut && waitRes.stillRunning.length > 0;
    const hints: string[] = [];
    let summary = "阻塞等待任务";
    if (waitRes.interruptedByFailure) {
      summary = "子 Agent 失败，提前结束等待";
      hints.push(`Subagent ${waitRes.interruptedByFailure} failed outside this wait. Inspect its failure report.`);
    } else if (waitRes.interjected) {
      summary = "响应用户插队暂停等待";
      hints.push("Handle the user's new guidance before reattaching to tasks.");
    } else if (isCheckpoint) {
      summary = "巡检回调";
      hints.push("Inspect stillRunning[*].liveState for progress. Cancel only stalled or obsolete tasks.");
    }
    if (failedSnaps.length) {
      hints.push(`WARNING: ${failedSnaps.length} waited task(s) FAILED mid-run. Inspect failed[*].error and result (lastAction, partialOutput, finalPlan). Retry with a fix, take over directly or report the failure to the user.`);
    }
    if (waitRes.stillRunning.length) {
      hints.push("The remaining tasks are still running. Do not duplicate them. Call wait on their IDs to reattach.");
    }
    return {
      ok: !waitRes.aborted && failedSnaps.length === 0,
      subagentFailed: failedSnaps.some(snap => snap.kind === "subagent"),
      category: "mcp",
      summary: `${summary}（成功 ${succeededCount} 项，失败 ${failedSnaps.length} 项，仍在运行 ${waitRes.stillRunning.length} 项）`,
      output: taskResultJson({
        ...summarizedWait,
        ...(isCheckpoint ? { checkpoint: true } : {}),
        ...(hints.length ? { hint: hints.join(" ") } : {}),
      }),
    };
  },
};
