import { DEFAULT_CHECKPOINT_INTERVAL_MS } from "../taskManager";
import type { ToolExecutionContext, ToolExecutionOutput } from "./contracts";
import { truncateText } from "./values";

/**
 * Unwraps a standard MCP `tools/call` response into clean, non-duplicated text:
 * - Prefers unwrapped `content` blocks (`text`, `resource`, summarized `image`/`audio`)
 *   and drops duplicate `structuredContent` (which carries the exact same payload in MCP 2025+).
 * - Falls back to compact `JSON.stringify(structuredContent)` when `content` has no text.
 * - Eliminates double-escaped JSON strings and 2-space pretty-print bloat (60-70% token savings).
 */
export function formatMcpToolResult(rawRes: unknown): { text: string; isError: boolean } {
  if (rawRes == null) {
    return { text: "(empty result)", isError: false };
  }
  if (typeof rawRes === "string") {
    return { text: rawRes.trim() ? rawRes : "(empty result)", isError: false };
  }
  if (typeof rawRes !== "object") {
    return { text: String(rawRes), isError: false };
  }

  const obj = rawRes as Record<string, unknown>;
  const isError = obj.isError === true;
  const hasContentArray = Array.isArray(obj.content);
  const hasStructured = "structuredContent" in obj && obj.structuredContent !== undefined;

  if (hasContentArray || hasStructured) {
    const parts: string[] = [];
    if (hasContentArray) {
      for (const block of obj.content as unknown[]) {
        if (typeof block === "string") {
          if (block) parts.push(block);
          continue;
        }
        if (!block || typeof block !== "object") continue;
        const b = block as Record<string, unknown>;
        const bType = typeof b.type === "string" ? b.type : "";
        if (typeof b.text === "string" && (bType === "" || bType === "text")) {
          if (b.text) parts.push(b.text);
        } else if (bType === "image") {
          const mime = typeof b.mimeType === "string" ? b.mimeType : "image/png";
          const approxKb =
            typeof b.data === "string" ? Math.max(1, Math.round((b.data.length * 0.75) / 1024)) : 0;
          parts.push(`[MCP image: ${mime}${approxKb ? `, ~${approxKb} KB` : ""}]`);
        } else if (bType === "audio") {
          const mime = typeof b.mimeType === "string" ? b.mimeType : "audio";
          const approxKb =
            typeof b.data === "string" ? Math.max(1, Math.round((b.data.length * 0.75) / 1024)) : 0;
          parts.push(`[MCP audio: ${mime}${approxKb ? `, ~${approxKb} KB` : ""}]`);
        } else if (bType === "resource" && b.resource && typeof b.resource === "object") {
          const r = b.resource as Record<string, unknown>;
          const uri = typeof r.uri === "string" ? r.uri : "";
          if (typeof r.text === "string" && r.text) {
            parts.push(uri ? `[resource: ${uri}]\n${r.text}` : r.text);
          } else {
            const mime = typeof r.mimeType === "string" ? r.mimeType : "binary";
            parts.push(`[resource: ${uri || mime}]`);
          }
        } else if (bType === "resource_link") {
          const uri = typeof b.uri === "string" ? b.uri : "";
          const name = typeof b.name === "string" ? b.name : "";
          parts.push(`[resource_link: ${name || uri}${name && uri ? ` (${uri})` : ""}]`);
        } else {
          parts.push(JSON.stringify(b));
        }
      }
    }

    if (parts.length > 0) {
      // Unwrapped content already carries the full payload — never duplicate `structuredContent`!
      return { text: parts.join("\n"), isError };
    }
    if (hasStructured) {
      const compact =
        typeof obj.structuredContent === "string"
          ? obj.structuredContent
          : JSON.stringify(obj.structuredContent);
      return { text: compact || "(empty result)", isError };
    }
    return { text: "(empty result)", isError };
  }

  return { text: JSON.stringify(rawRes) || "(empty result)", isError };
}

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
      const unpacked = formatMcpToolResult(doneSnap.result?.result);
      return {
        ok: !unpacked.isError,
        category: "mcp",
        summary: unpacked.isError
          ? `MCP ${params.server}/${params.tool} 返回错误`
          : `MCP ${params.server}/${params.tool}`,
        output: truncateText(unpacked.text, 16000),
      };
    }
    const errMsg = doneSnap.error || "MCP call failed";
    // If arguments were rejected by the MCP server, attach the compact Layer-3 parameter schema
    // so the agent can self-correct on the next turn without an extra describe_tool roundtrip.
    let schemaHint = "";
    if (/(invalid.?param|missing|required|validation|schema|unexpected|unknown field|-32602)/i.test(errMsg)) {
      const described = mcpMgr.describeConnectedTools(params.server, [params.tool]);
      const match = described.tools[0];
      if (match) {
        schemaHint = `\n\n[Layer-3 Schema Hint for ${params.server}/${match.name}]\n${JSON.stringify({
          description: match.description,
          parameters: match.parameters,
        })}`;
      }
    }
    return {
      ok: false,
      category: "mcp",
      summary: `MCP ${params.server}/${params.tool} 失败`,
      output: truncateText(`${errMsg}${schemaHint}`, 12000),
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
