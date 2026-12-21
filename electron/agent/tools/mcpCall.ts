import { DEFAULT_CHECKPOINT_INTERVAL_MS } from "../taskManager";
import type { ToolExecutionContext, ToolExecutionOutput } from "./contracts";
import { truncateText } from "./values";

export async function executeTrackedMcpToolCall(
  params: {
    server: string;
    tool: string;
    callArgs: Record<string, unknown>;
    background?: boolean;
    waitBudgetMs?: number;
    checkpointIntervalMs?: number;
  },
  ctx: ToolExecutionContext
): Promise<ToolExecutionOutput> {
  const mcpMgr = ctx.mcpManager;
  if (!mcpMgr) {
    return {
      ok: false,
      category: "mcp",
      summary: `MCP ${params.server}/${params.tool}`,
      output: "McpManager is not available in this runtime.",
    };
  }

  if (ctx.signal.aborted) {
    return {
      ok: false,
      category: "mcp",
      summary: `已取消 MCP ${params.server}/${params.tool}`,
      output: "Cancelled before MCP call started.",
    };
  }
  const waitBudgetMs = params.waitBudgetMs ?? DEFAULT_CHECKPOINT_INTERVAL_MS;
  const checkpointIntervalMs = params.checkpointIntervalMs ?? DEFAULT_CHECKPOINT_INTERVAL_MS;
  const taskId = `mcp-${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 6)}`;
  const callCtrl = new AbortController();
  const startedAt = Date.now();

  const handle = ctx.taskManager.registerTask({
    id: taskId,
    kind: "mcp",
    label: `${params.server}/${params.tool}`,
    callbackSessionId: ctx.session.id,
    autoCallback: true,
    checkpointIntervalMs,
    getLiveState: () => ({
      server: params.server,
      tool: params.tool,
      elapsedMs: Date.now() - startedAt,
    }),
    cancelFn: () => {
      callCtrl.abort();
      handle.complete("cancelled", { server: params.server, tool: params.tool }, "Cancelled by user or agent");
    },
  });

  void (async () => {
    try {
      const rpcResult = await mcpMgr.callTool({
        server: params.server,
        tool: params.tool,
        arguments: params.callArgs,
        timeoutMs: Math.max(waitBudgetMs, 60 * 60 * 1000),
        signal: callCtrl.signal,
      });
      handle.complete("completed", { server: params.server, tool: params.tool, result: rpcResult });
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err);
      handle.complete("failed", { server: params.server, tool: params.tool }, msg);
    }
  })();

  if (params.background) {
    return {
      ok: true,
      category: "mcp",
      summary: `后台调用 MCP ${params.server}/${params.tool}`,
      output: JSON.stringify(
        {
          taskId,
          status: "running",
          server: params.server,
          tool: params.tool,
          checkpointIntervalMs,
          hint: "Call `wait({ taskIds: [taskId] })` to attach/wait, or let 20-min checkpoint & completion callbacks wake this session.",
        },
        null,
        2
      ),
    };
  }

  const waitRes = await ctx.taskManager.waitForTasks({
    taskIds: [taskId],
    callbackSessionId: ctx.session.id,
    mode: "all",
    timeoutMs: waitBudgetMs,
    signal: ctx.signal,
  });

  if (waitRes.aborted) {
    ctx.taskManager.cancelTask(taskId);
    return {
      ok: false,
      category: "mcp",
      summary: `已中止 MCP ${params.server}/${params.tool}`,
      output: "Aborted by user stop signal.",
    };
  }

  const doneSnap = waitRes.completed[0];
  if (doneSnap) {
    if (doneSnap.status === "completed") {
      const rawRes = doneSnap.result?.result;
      const formatted =
        typeof rawRes === "string" ? rawRes : JSON.stringify(rawRes, null, 2);
      return {
        ok: true,
        category: "mcp",
        summary: `MCP ${params.server}/${params.tool}`,
        output: truncateText(formatted || "(empty result)", 16000),
      };
    }
    return {
      ok: false,
      category: "mcp",
      summary: `MCP ${params.server}/${params.tool} 失败`,
      output: doneSnap.error || "MCP call failed",
    };
  }

  const liveSnap = waitRes.stillRunning[0] || handle.snapshot();
  return {
    ok: true,
    category: "mcp",
    summary: waitRes.interjected || waitRes.interruptedByFailure ? "MCP 调用已转入后台" : `MCP ${params.server}/${params.tool} 仍在运行（巡检 ${taskId}）`,
    output: JSON.stringify(
      {
        status: waitRes.interjected || waitRes.interruptedByFailure ? "running" : "running_checkpoint",
        interjected: waitRes.interjected,
        interruptedByFailure: waitRes.interruptedByFailure,
        taskId,
        server: params.server,
        tool: params.tool,
        elapsedMs: liveSnap.durationMs,
        liveState: liveSnap.liveState,
        nextActions: [
          `Re-attach and keep waiting: call wait({ taskIds: ["${taskId}"] })`,
          `Cancel if hung: call mcp({ action: "cancel", taskId: "${taskId}" })`,
        ],
      },
      null,
      2
    ),
  };
}
