import type { CoreTool } from "./contracts";
import { truncateText } from "./values";

export const skillTool: CoreTool = {
  schema: {
    name: "skill",
    description:
      "Progressive 3-layer Skill tool. Actions: list(domain?), read(id), begin_create(loads authoring protocol into this session), save(id,domain,summary,content), delete(id).",
    parameters: {
      type: "object",
      properties: {
        action: {
          type: "string",
          enum: ["list", "read", "begin_create", "save", "delete"],
        },
        id: { type: "string" },
        domain: { type: "string" },
        summary: { type: "string" },
        content: { type: "string" },
      },
      required: ["action"],
    },
  },

  async execute(args, ctx) {
    const action = String(args.action || "");
    if (action === "list") {
      const domain = typeof args.domain === "string" ? args.domain : undefined;
      const items = ctx.skillStore.listSummaries(domain);
      return {
        ok: true,
        category: "mcp",
        summary: domain ? `列举领域 ${domain} 的 Skill` : "列举 Skill 摘要",
        output: truncateText(
          JSON.stringify(
            {
              total: ctx.skillStore.count(),
              domains: ctx.skillStore.listDomains(),
              skills: items,
            },
            null,
            2
          ),
          12000
        ),
      };
    }

    if (action === "read") {
      const id = String(args.id || "");
      const skill = ctx.skillStore.getSkill(id);
      if (!skill) {
        return { ok: false, category: "mcp", summary: `读取 Skill ${id}`, output: `Skill "${id}" not found` };
      }
      return {
        ok: true,
        category: "mcp",
        summary: `加载 Skill 第三层正文：${skill.id}`,
        output: truncateText(JSON.stringify(skill, null, 2), 16000),
      };
    }

    if (action === "begin_create") {
      ctx.session.skillAuthoringActive = true;
      ctx.sessionStore.update(ctx.session);
      return {
        ok: true,
        category: "mcp",
        summary: "触发 Skill 创建流程（已加载三层总结规范）",
        output:
          "Skill authoring protocol is now active in this session context. Summarize into Layer 1 (domain), Layer 2 (ultra-short summary), and Layer 3 (full content), then call `skill(action=\"save\", ...)`.",
      };
    }

    if (action === "save") {
      const saved = ctx.skillStore.saveSkill({
        id: typeof args.id === "string" ? args.id : undefined,
        domain: String(args.domain || "general"),
        summary: String(args.summary || ""),
        content: String(args.content || ""),
      });
      ctx.session.skillAuthoringActive = false;
      ctx.sessionStore.update(ctx.session);
      ctx.onSkillsChanged();
      return {
        ok: true,
        category: "mcp",
        summary: `保存 Skill：${saved.id} [${saved.domain}]`,
        output: JSON.stringify(
          {
            saved: {
              id: saved.id,
              domain: saved.domain,
              summary: saved.summary,
              contentLength: saved.content.length,
            },
            totalSkills: ctx.skillStore.count(),
          },
          null,
          2
        ),
      };
    }

    if (action === "delete") {
      const id = String(args.id || "");
      const deleted = ctx.skillStore.deleteSkill(id);
      if (deleted) ctx.onSkillsChanged();
      return {
        ok: deleted,
        category: "mcp",
        summary: `删除 Skill：${id}`,
        output: deleted ? `Deleted skill "${id}"` : `Skill "${id}" not found`,
      };
    }

    return { ok: false, category: "mcp", summary: `skill.${action}`, output: `Unsupported skill action: ${action}` };
  },
};
