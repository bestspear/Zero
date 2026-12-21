import type { CoreTool } from "./contracts";
import { truncateText } from "./values";

export const sessionTool: CoreTool = {
  schema: {
    name: "session",
    description:
      "Inspect other primary/subagent sessions. Actions: list, read(sessionId), search(query).",
    parameters: {
      type: "object",
      properties: {
        action: { type: "string", enum: ["list", "read", "search"] },
        sessionId: { type: "string" },
        query: { type: "string" },
        limit: { type: "number" },
      },
      required: ["action"],
    },
  },

  async execute(args, ctx) {
    const action = String(args.action || "");
    if (action === "list") {
      const limit = Number(args.limit) || 20;
      return {
        ok: true,
        category: "search",
        summary: "查看会话列表",
        output: truncateText(JSON.stringify(ctx.sessionStore.listSessions(limit), null, 2), 12000),
      };
    }
    if (action === "read") {
      const targetId = String(args.sessionId || "");
      const data = ctx.sessionStore.readSession(targetId, Number(args.limit) || 12);
      if (!data) {
        return {
          ok: false,
          category: "search",
          summary: `查看会话 ${targetId}`,
          output: `Session "${targetId}" not found`,
        };
      }
      return {
        ok: true,
        category: "search",
        summary: `读取会话：${data.title}`,
        output: truncateText(JSON.stringify(data, null, 2), 10000),
      };
    }
    if (action === "search") {
      const q = String(args.query || "");
      const hits = ctx.sessionStore.searchSessions(q, Number(args.limit) || 15);
      return {
        ok: true,
        category: "search",
        summary: `跨会话检索 "${q}"`,
        output: truncateText(JSON.stringify(hits, null, 2), 12000),
      };
    }
    return { ok: false, category: "search", summary: `session.${action}`, output: `Unsupported session action: ${action}` };
  },
};
