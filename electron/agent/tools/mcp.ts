import { DEFAULT_CHECKPOINT_INTERVAL_MS } from "../taskManager";
import type { CoreTool } from "./contracts";
import { executeTrackedMcpToolCall } from "./mcpCall";
import { parseObjectOrJsonString, truncateText } from "./values";

export const mcpTool: CoreTool = {
  schema: {
    name: "mcp",
    description:
      "Manage MCP servers (Streamable HTTP, SSE, Stdio). Connected servers auto-mount native `mcp__<server>__<tool>` tools; use this tool to import `{mcpServers:{...}}` JSON, connect, list, or call/cancel. Actions: servers, import_json(configJson), add(name,description?,transport?,url?,headers?,command?,args?), connect(server), list_tools(server?), call(server,tool,arguments?,background?,timeoutMs?), cancel(taskId), remove(server).",
    parameters: {
      type: "object",
      properties: {
        action: {
          type: "string",
          enum: ["servers", "import_json", "add", "connect", "list_tools", "call", "cancel", "remove"],
        },
        server: { type: "string" },
        name: { type: "string" },
        description: { type: "string" },
        transport: { type: "string", enum: ["http", "sse", "stdio"] },
        url: { type: "string" },
        headers: { type: "object" },
        command: { type: "string" },
        args: { type: "array", items: { type: "string" } },
        env: { type: "object" },
        configJson: { type: "string" },
        tool: { type: "string" },
        arguments: { type: "object" },
        background: { type: "boolean" },
        timeoutMs: { type: "number" },
        checkpointMs: { type: "number" },
        taskId: { type: "string" },
      },
      required: ["action"],
    },
  },

  async execute(args, ctx, ensureCurrent) {
    if (!ctx.mcpManager) {
      return {
        ok: false,
        category: "mcp",
        summary: "MCP 管理器未初始化",
        output: "McpManager is not available in this runtime.",
      };
    }
    const action = String(args.action || "servers");

    if (action === "servers") {
      const list = ctx.mcpManager.listServers().map((s) => ({
        id: s.id,
        name: s.name,
        transport: s.transport,
        url: s.url,
        command: s.command,
        status: s.status,
        toolsCount: s.toolsCount,
        tools: s.tools.map((t) => t.name),
        error: s.error,
      }));
      return {
        ok: true,
        category: "mcp",
        summary: `查看 MCP 服务（${list.length} 个）`,
        output: truncateText(JSON.stringify(list, null, 2), 12000),
      };
    }

    if (action === "import_json") {
      const rawJson =
        typeof args.configJson === "string"
          ? args.configJson
          : args.configJson && typeof args.configJson === "object"
            ? JSON.stringify(args.configJson)
            : args.mcpServers
              ? JSON.stringify({ mcpServers: args.mcpServers })
              : "";
      if (!rawJson.trim()) {
        throw new Error("configJson is required for mcp.import_json");
      }
      const added = ctx.mcpManager.importConfigJson(rawJson);
      // Stage the entire batch before awaiting any one approval. A Stop
      // must not leave the rest eligible for startup on the next launch.
      if (!ctx.autoApprove) {
        for (const srv of added) {
          if (srv.enabled && srv.transport === "stdio") {
            ctx.mcpManager.upsertServer({ ...srv, enabled: false });
          }
        }
      }
      const connectedResults: Array<Record<string, unknown>> = [];
      for (const srv of added) {
        ensureCurrent();
        if (!srv.enabled) continue;
        if (srv.transport === "stdio" && !ctx.autoApprove) {
          const decision = await ctx.requestApproval({
            title: `启动本地 Stdio MCP 服务：${srv.name}`,
            description: `允许启动本地命令进程作为 MCP 服务？`,
            command: [srv.command, ...(srv.args || [])].filter(Boolean).join(" "),
            risk: "high",
          });
          if (decision !== "approved") {
            connectedResults.push({
              id: srv.id,
              name: srv.name,
              transport: srv.transport,
              status: "rejected",
              error: "Rejected by user",
            });
            continue;
          }
          ensureCurrent();
          ctx.mcpManager.upsertServer(srv);
        }
        try {
          ensureCurrent();
          const st = await ctx.mcpManager.connectServer(srv.id, ctx.signal);
          connectedResults.push({
            id: st.id,
            name: st.name,
            transport: st.transport,
            status: st.status,
            toolsCount: st.toolsCount,
            tools: st.tools,
          });
        } catch (err) {
          connectedResults.push({
            id: srv.id,
            name: srv.name,
            transport: srv.transport,
            status: "error",
            error: err instanceof Error ? err.message : String(err),
          });
        }
      }
      const anyOk = connectedResults.some((r) => r.status === "connected");
      return {
        ok: anyOk,
        category: "mcp",
        summary: `导入并连接 ${added.length} 个 MCP 服务`,
        output: truncateText(JSON.stringify(connectedResults, null, 2), 14000),
      };
    }

    if (action === "add") {
      const name = String(args.name || args.server || "").trim();
      if (!name) throw new Error("name is required for mcp.add");
      const parsedHeaders = parseObjectOrJsonString(args.headers);
      const parsedEnv = parseObjectOrJsonString(args.env);
      const srv = ctx.mcpManager.upsertServer({
        name,
        description: typeof args.description === "string" ? args.description : undefined,
        transport:
          args.transport === "http" || args.transport === "sse" || args.transport === "stdio"
            ? args.transport
            : undefined,
        url: typeof args.url === "string" ? args.url : undefined,
        headers: parsedHeaders
          ? Object.fromEntries(Object.entries(parsedHeaders).map(([k, v]) => [k, String(v)]))
          : undefined,
        command: typeof args.command === "string" ? args.command : undefined,
        args: Array.isArray(args.args) ? args.args.map(String) : undefined,
        env: parsedEnv
          ? Object.fromEntries(Object.entries(parsedEnv).map(([k, v]) => [k, String(v)]))
          : undefined,
        enabled: true,
      });
      if (srv.transport === "stdio" && !ctx.autoApprove) {
        ctx.mcpManager.upsertServer({ ...srv, enabled: false });
        const decision = await ctx.requestApproval({
          title: `启动本地 Stdio MCP 服务：${srv.name}`,
          description: `允许启动本地命令进程作为 MCP 服务？`,
          command: [srv.command, ...(srv.args || [])].filter(Boolean).join(" "),
          risk: "high",
        });
        if (decision !== "approved") {
          return {
            ok: false,
            category: "mcp",
            summary: `拒绝启动 MCP：${srv.name}`,
            output: "Rejected by user",
          };
        }
        ensureCurrent();
        ctx.mcpManager.upsertServer(srv);
      }
      ensureCurrent();
      const status = await ctx.mcpManager.connectServer(srv.id, ctx.signal);
      return {
        ok: status.status === "connected",
        category: "mcp",
        summary: `添加并连接 MCP：${status.name}（${status.toolsCount} 工具）`,
        output: truncateText(JSON.stringify(status, null, 2), 14000),
      };
    }

    if (action === "connect") {
      const target = String(args.server || args.name || "").trim();
      if (!target) throw new Error("server is required for mcp.connect");
      const existingSrv = ctx.mcpManager
        .listServers()
        .find((s) => s.id === target || s.name.toLowerCase() === target.toLowerCase());
      if (existingSrv?.transport === "stdio" && !ctx.autoApprove) {
        const decision = await ctx.requestApproval({
          title: `启动本地 Stdio MCP 服务：${existingSrv.name}`,
          description: `允许启动本地命令进程作为 MCP 服务？`,
          command: [existingSrv.command, ...(existingSrv.args || [])].filter(Boolean).join(" "),
          risk: "high",
        });
        if (decision !== "approved") {
          return {
            ok: false,
            category: "mcp",
            summary: `拒绝连接 MCP：${existingSrv.name}`,
            output: "Rejected by user",
          };
        }
      }
      ensureCurrent();
      const status = await ctx.mcpManager.connectServer(target, ctx.signal);
      return {
        ok: status.status === "connected",
        category: "mcp",
        summary: `连接 MCP：${status.name}（${status.toolsCount} 工具）`,
        output: truncateText(JSON.stringify(status, null, 2), 14000),
      };
    }

    if (action === "list_tools") {
      const target = typeof args.server === "string" ? args.server.trim() : undefined;
      const listed = await ctx.mcpManager.listTools(target || undefined, ctx.signal);
      return {
        ok: true,
        category: "mcp",
        summary: target ? `列出 MCP 工具：${target}` : "列出全部 MCP 工具",
        output: truncateText(JSON.stringify(listed, null, 2), 16000),
      };
    }

    if (action === "cancel") {
      const tid = String(args.taskId || "").trim();
      const snap = tid ? ctx.taskManager.getTask(tid) : null;
      if (!snap || snap.callbackSessionId !== ctx.session.id || snap.kind !== "mcp") {
        return {
          ok: false,
          category: "mcp",
          summary: `取消 MCP 任务 ${tid}`,
          output: `MCP task "${tid}" not found in this session`,
        };
      }
      const ok = ctx.taskManager.cancelTask(tid);
      return {
        ok,
        category: "mcp",
        summary: `取消 MCP 任务 ${tid}`,
        output: ok ? `Cancelled MCP task ${tid}` : `MCP task ${tid} not running`,
      };
    }

    if (action === "remove") {
      const target = String(args.server || args.name || "").trim();
      const ok = ctx.mcpManager.removeServer(target);
      return {
        ok,
        category: "mcp",
        summary: `移除 MCP：${target}`,
        output: ok ? `Removed MCP server "${target}"` : `MCP server "${target}" not found`,
      };
    }

    if (action === "call") {
      const server = String(args.server || args.name || "").trim();
      const tool = String(args.tool || "").trim();
      if (!server || !tool) {
        throw new Error("server and tool are required for mcp.call");
      }
      const callArgs = parseObjectOrJsonString(args.arguments) ?? {};
      const background = Boolean(args.background);
      const waitBudgetMs =
        typeof args.timeoutMs === "number" && Number.isFinite(args.timeoutMs)
          ? Math.min(60 * 60 * 1000, Math.max(500, args.timeoutMs))
          : DEFAULT_CHECKPOINT_INTERVAL_MS;
      const checkpointIntervalMs =
        typeof args.checkpointMs === "number" && Number.isFinite(args.checkpointMs)
          ? Math.max(0, Math.min(60 * 60 * 1000, args.checkpointMs))
          : DEFAULT_CHECKPOINT_INTERVAL_MS;

      return await executeTrackedMcpToolCall(
        {
          server,
          tool,
          callArgs,
          background,
          waitBudgetMs,
          checkpointIntervalMs,
        },
        ctx
      );
    }

    return {
      ok: false,
      category: "mcp",
      summary: `mcp.${action}`,
      output: `Unsupported mcp action: ${action}`,
    };
  },
};
