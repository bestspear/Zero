import { DEFAULT_CHECKPOINT_INTERVAL_MS } from "../taskManager";
import type { McpServerStatus } from "../mcpManager";
import type { CoreTool } from "./contracts";
import { executeTrackedMcpToolCall } from "./mcpCall";
import { parseObjectOrJsonString, truncateText } from "./values";

function isServerAllowedByScope(
  scopeFilter: string[] | undefined,
  serverIdOrName: string,
  allServers: McpServerStatus[]
): boolean {
  if (!scopeFilter || scopeFilter.length === 0) return true;
  const allowed = new Set(scopeFilter.map((x) => x.trim().toLowerCase()).filter(Boolean));
  const needle = serverIdOrName.trim().toLowerCase();
  if (allowed.has(needle)) return true;
  const matched = allServers.find(
    (s) => s.id.toLowerCase() === needle || s.name.toLowerCase() === needle
  );
  if (!matched) return false;
  return allowed.has(matched.id.toLowerCase()) || allowed.has(matched.name.toLowerCase());
}

function summarizeStatusForAgent(st: McpServerStatus) {
  const sampleTools = st.tools.slice(0, 12).map((t) => ({
    name: t.name,
    summary: (t.description || t.name).replace(/\s+/g, " ").trim().slice(0, 90),
  }));
  return {
    id: st.id,
    name: st.name,
    domain: st.domain || "general",
    description: st.description,
    transport: st.transport,
    status: st.status,
    toolsCount: st.toolsCount,
    ...(st.error ? { error: st.error } : {}),
    ...(sampleTools.length > 0 ? { sampleTools } : {}),
    ...(st.toolsCount > sampleTools.length
      ? { hint: `Use mcp(action="list_tools", server="${st.name}", query="<kw>") to search all ${st.toolsCount} tools.` }
      : {}),
  };
}

export const mcpTool: CoreTool = {
  schema: {
    name: "mcp",
    description:
      "Progressive 3-layer MCP tool (L1 domain -> L2 tool summaries -> L3 tool schemas -> call) & agent-driven MCP onboarding. Actions: servers(domain?), list_tools(server?,domain?,query?,limit?), describe_tool(server,tool?,tools?), call(server,tool,arguments?,background?,timeoutMs?), begin_add, add(name,domain?,description?,transport?,url?,headers?,command?,args?), import_json(configJson,domain?,description?), update_meta(server,domain?,description?), connect(server), cancel(taskId), remove(server).",
    parameters: {
      type: "object",
      properties: {
        action: {
          type: "string",
          enum: [
            "servers",
            "list_tools",
            "describe_tool",
            "call",
            "begin_add",
            "add",
            "import_json",
            "update_meta",
            "connect",
            "cancel",
            "remove",
          ],
        },
        server: { type: "string" },
        name: { type: "string" },
        domain: { type: "string" },
        description: { type: "string" },
        query: { type: "string" },
        limit: { type: "number" },
        tool: { type: "string" },
        tools: { type: "array", items: { type: "string" } },
        arguments: { type: "object" },
        transport: { type: "string", enum: ["http", "sse", "stdio"] },
        url: { type: "string" },
        headers: { type: "object" },
        command: { type: "string" },
        args: { type: "array", items: { type: "string" } },
        env: { type: "object" },
        configJson: { type: "string" },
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
    const scopeFilter = ctx.session.pinnedOverrides?.mcpServers;

    if (action === "servers") {
      const domainFilter = typeof args.domain === "string" ? args.domain.trim().toLowerCase() : "";
      const all = ctx.mcpManager.listServers();
      const filtered = all
        .filter((s) => isServerAllowedByScope(scopeFilter, s.id, all))
        .filter((s) => {
          if (!domainFilter) return true;
          const d = (s.domain || "general").toLowerCase();
          return d === domainFilter || d.includes(domainFilter);
        })
        .map((s) => ({
          id: s.id,
          name: s.name,
          domain: s.domain || "general",
          description: s.description,
          transport: s.transport,
          status: s.status,
          toolsCount: s.toolsCount,
          ...(s.error ? { error: s.error } : {}),
        }));
      return {
        ok: true,
        category: "mcp",
        summary: domainFilter
          ? `查看 ${domainFilter} 领域 MCP 服务（${filtered.length} 个）`
          : `查看 MCP 服务（${filtered.length} 个）`,
        output: truncateText(JSON.stringify(filtered), 12000),
      };
    }

    if (action === "begin_add") {
      ctx.session.mcpAuthoringActive = true;
      ctx.sessionStore.update(ctx.session);
      return {
        ok: true,
        category: "mcp",
        summary: "触发 MCP 三层接入流程",
        output:
          'MCP registration protocol is now active in this session context. Distill Layer 1 (domain) and Layer 2 (description), then call `mcp(action="add", ...)` or `mcp(action="import_json", ...)`.',
      };
    }

    if (action === "update_meta") {
      const target = String(args.server || args.name || "").trim();
      if (!target) throw new Error("server is required for mcp.update_meta");
      const updated = ctx.mcpManager.updateServerMeta(target, {
        domain: typeof args.domain === "string" ? args.domain : undefined,
        description: typeof args.description === "string" ? args.description : undefined,
      });
      if (!updated) {
        return {
          ok: false,
          category: "mcp",
          summary: `更新 MCP 元数据：${target}`,
          output: `MCP server "${target}" not found`,
        };
      }
      return {
        ok: true,
        category: "mcp",
        summary: `更新 MCP 元数据：${updated.name} [${updated.domain}]`,
        output: JSON.stringify({
          id: updated.id,
          name: updated.name,
          domain: updated.domain,
          description: updated.description,
        }),
      };
    }

    if (action === "import_json") {
      const candidate = args.configJson ?? args.json;
      const rawJson =
        typeof candidate === "string"
          ? candidate
          : candidate && typeof candidate === "object"
            ? JSON.stringify(candidate)
            : args.mcpServers
              ? JSON.stringify({ mcpServers: args.mcpServers })
              : "";
      if (!rawJson.trim()) {
        throw new Error("configJson is required for mcp.import_json");
      }
      const added = ctx.mcpManager.importConfigJson(rawJson, {
        defaultDomain: typeof args.domain === "string" ? args.domain : undefined,
        defaultDescription: typeof args.description === "string" ? args.description : undefined,
      });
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
        if (!srv.enabled) {
          connectedResults.push({
            id: srv.id,
            name: srv.name,
            domain: srv.domain || "general",
            description: srv.description,
            transport: srv.transport,
            status: "disconnected",
          });
          continue;
        }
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
              domain: srv.domain || "general",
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
          connectedResults.push(summarizeStatusForAgent(st));
        } catch (err) {
          connectedResults.push({
            id: srv.id,
            name: srv.name,
            domain: srv.domain || "general",
            transport: srv.transport,
            status: "error",
            error: err instanceof Error ? err.message : String(err),
          });
        }
      }
      const enabledCount = added.filter((s) => s.enabled).length;
      const anyOk =
        enabledCount === 0
          ? added.length > 0
          : connectedResults.some((r) => r.status === "connected");
      if (anyOk && ctx.session.mcpAuthoringActive) {
        ctx.session.mcpAuthoringActive = false;
        ctx.sessionStore.update(ctx.session);
      }
      return {
        ok: anyOk,
        category: "mcp",
        summary: `导入并连接 ${added.length} 个 MCP 服务`,
        output: truncateText(JSON.stringify(connectedResults), 12000),
      };
    }

    if (action === "add") {
      const name = String(args.name || args.server || "").trim();
      if (!name) throw new Error("name is required for mcp.add");
      const parsedHeaders = parseObjectOrJsonString(args.headers);
      const parsedEnv = parseObjectOrJsonString(args.env);
      const srv = ctx.mcpManager.upsertServer({
        name,
        domain: typeof args.domain === "string" ? args.domain : undefined,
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
      if (status.status === "connected" && ctx.session.mcpAuthoringActive) {
        ctx.session.mcpAuthoringActive = false;
        ctx.sessionStore.update(ctx.session);
      }
      return {
        ok: status.status === "connected",
        category: "mcp",
        summary: `添加并连接 MCP：${status.name}（${status.toolsCount} 工具）`,
        output: truncateText(JSON.stringify(summarizeStatusForAgent(status)), 12000),
      };
    }

    if (action === "connect") {
      const target = String(args.server || args.name || "").trim();
      if (!target) throw new Error("server is required for mcp.connect");
      const all = ctx.mcpManager.listServers();
      if (!isServerAllowedByScope(scopeFilter, target, all)) {
        return {
          ok: false,
          category: "mcp",
          summary: `连接 MCP：${target}`,
          output: `MCP server "${target}" is outside this session's allowed mcpServers scope`,
        };
      }
      const existingSrv = all.find(
        (s) => s.id === target || s.name.toLowerCase() === target.toLowerCase()
      );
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
        output: truncateText(JSON.stringify(summarizeStatusForAgent(status)), 12000),
      };
    }

    // Layer 2: Compact tool summary catalog (`{ name, summary }`, NO heavy inputSchema)
    if (action === "list_tools") {
      const target = typeof args.server === "string" ? args.server.trim() : undefined;
      const domain = typeof args.domain === "string" ? args.domain.trim() : undefined;
      const query = typeof args.query === "string" ? args.query.trim() : undefined;
      const limit =
        typeof args.limit === "number" && Number.isFinite(args.limit) ? args.limit : undefined;
      const listed = await ctx.mcpManager.listToolSummaries({
        server: target || undefined,
        domain: domain || undefined,
        query: query || undefined,
        limit,
        scopeFilter,
        signal: ctx.signal,
      });
      return {
        ok: true,
        category: "mcp",
        summary: target
          ? query
            ? `检索 MCP 工具：${target} (${query})`
            : `列举 MCP 二层工具摘要：${target}`
          : query
            ? `检索 MCP 工具 (${query})`
            : "列举 MCP 二层工具摘要",
        output: truncateText(JSON.stringify(listed), 12000),
      };
    }

    // Layer 3: On-demand full sanitized parameter schema for specifically requested tool(s)
    if (action === "describe_tool") {
      const server = String(args.server || args.name || "").trim();
      const toolList: string[] = [];
      if (typeof args.tool === "string" && args.tool.trim()) toolList.push(args.tool.trim());
      if (Array.isArray(args.tools)) {
        for (const item of args.tools) {
          if (typeof item === "string" && item.trim()) toolList.push(item.trim());
        }
      }
      if (!server || toolList.length === 0) {
        throw new Error("server and tool (or tools[]) are required for mcp.describe_tool");
      }
      const described = await ctx.mcpManager.describeTools({
        server,
        tools: toolList,
        scopeFilter,
        signal: ctx.signal,
      });
      return {
        ok: described.tools.length > 0,
        category: "mcp",
        summary: `加载 MCP 三层 Schema：${described.server} (${described.tools.length} 个工具)`,
        output: truncateText(JSON.stringify(described), 14000),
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
      const all = ctx.mcpManager.listServers();
      if (!isServerAllowedByScope(scopeFilter, server, all)) {
        return {
          ok: false,
          category: "mcp",
          summary: `MCP ${server}/${tool}`,
          output: `MCP server "${server}" is outside this session's allowed mcpServers scope`,
        };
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
