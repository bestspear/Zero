import type { McpManager } from "./mcpManager";
import { SKILL_AUTHORING_GUIDE, type SkillStore } from "./skillStore";
import type {
  AgentConfig,
  AgentSessionRecord,
  ContextBreakdown,
  CoreToolSchema,
  MiddleMessage,
} from "./types";

export interface CompiledContext {
  systemPrompt: string;
  messages: MiddleMessage[];
  tools: CoreToolSchema[];
  breakdown: ContextBreakdown;
}

export interface CompactionResult {
  compacted: boolean;
  beforeTokens: number;
  afterTokens: number;
  summarizedCount: number;
  summary: string;
}

export type SummarizeFn = (
  systemPrompt: string,
  userContent: string
) => Promise<string>;

/**
 * Fast CJK + Latin aware token estimator.
 * - CJK characters average ~1.4-1.6 chars/token
 * - ASCII / code averages ~3.8-4.0 chars/token
 */
export function estimateTokens(text: string): number {
  if (!text) return 0;
  let cjk = 0;
  let other = 0;
  for (let i = 0; i < text.length; i++) {
    const code = text.charCodeAt(i);
    if (
      (code >= 0x4e00 && code <= 0x9fff) ||
      (code >= 0x3400 && code <= 0x4dbf) ||
      (code >= 0x3000 && code <= 0x303f) ||
      (code >= 0xff00 && code <= 0xffef)
    ) {
      cjk += 1;
    } else {
      other += 1;
    }
  }
  return Math.ceil(cjk / 1.5 + other / 4);
}

function isPlanAllCompleted(plan: AgentSessionRecord["currentPlan"]): boolean {
  return (
    plan.length > 0 &&
    plan.every((s) => s.status === "done" || s.status === "skipped")
  );
}

function formatPlan(session: AgentSessionRecord, mode?: string): string {
  if (session.currentPlan.length === 0) {
    if (mode === "planning") {
      return "(No active plan yet. Planning mode is ON: for any multi-step/research/audit/coding task, call `plan({ action: \"set\", steps: [...] })` BEFORE other tools and keep step statuses updated. For trivial 1-turn Q&A with no multi-step goal, leave empty.)";
    }
    return "(No active plan yet. For any multi-step task, call `plan({ action: \"set\", steps: [...] })` to track goals and keep statuses updated; leave empty for simple single-turn answers.)";
  }
  const icons: Record<string, string> = {
    done: "[x]",
    in_progress: "[>]",
    pending: "[ ]",
    skipped: "[-]",
    failed: "[!]",
  };
  const lines = session.currentPlan.map(
    (s) => `${icons[s.status] || "[ ]"} ${s.id}: ${s.title}`
  );
  if (isPlanAllCompleted(session.currentPlan)) {
    lines.push(
      "(Note: All steps above are already completed. If working on a new multi-step goal, call `plan.set` to replace with the new steps; if no plan is needed, call `plan.clear`.)"
    );
  } else {
    lines.push(
      "(Sync with `plan`: update statuses as steps finish, `plan.set` if the user shifted to a new goal, or `plan.clear` if no longer applicable.)"
    );
  }
  return lines.join("\n");
}

function serializeMiddleMessage(m: MiddleMessage): string {
  if (m.role === "user") return `USER: ${m.content}`;
  if (m.role === "tool") return `TOOL(${m.toolName}): ${m.content}`;
  const tc =
    m.toolCalls && m.toolCalls.length > 0
      ? `\nTOOL_CALLS: ${m.toolCalls.map((c) => `${c.name}(${JSON.stringify(c.args)})`).join("; ")}`
      : "";
  return `ASSISTANT: ${m.content}${tc}`;
}

export type ContextConfig = Pick<
  AgentConfig,
  "contextWindowTokens" | "compactionThreshold" | "hardConstraints"
> & {
  autoApprove?: boolean;
  fullAccess?: boolean;
};

export class ContextManager {
  private skillStore: SkillStore;
  private mcpManager?: McpManager;

  constructor(skillStore: SkillStore, mcpManager?: McpManager) {
    this.skillStore = skillStore;
    this.mcpManager = mcpManager;
  }

  /**
   * Compiles the concise context for each LLM call.
   *
   * ALWAYS pinned (and NEVER compressed):
   * 1. Hard Constraints
   * 2. Original User Request
   * 3. Current Execution Plan
   * 4. Core Tools (ultra-lean schemas + natively mounted connected MCP tools)
   * 5. Skills (progressive disclosure: <=30 Layer 2 summaries, >30 Layer 1 domains only)
   *    + MCP Servers (name + brief 1-line description ONLY)
   *
   * Conditionally loaded ONLY when `session.skillAuthoringActive === true`:
   * - Skill Authoring Protocol (how to summarize into Layer 1 + Layer 2 and save Layer 3)
   */
  compile(
    session: AgentSessionRecord,
    config: ContextConfig,
    coreTools: CoreToolSchema[],
    options?: { mode?: string }
  ): CompiledContext {
    // Respect parent-configured core module overrides (used by subagents)
    const effectiveConstraints =
      session.pinnedOverrides?.hardConstraints &&
      session.pinnedOverrides.hardConstraints.length > 0
        ? session.pinnedOverrides.hardConstraints
        : config.hardConstraints;

    const allowedSet =
      session.pinnedOverrides?.allowedTools &&
      session.pinnedOverrides.allowedTools.length > 0
        ? new Set(session.pinnedOverrides.allowedTools)
        : null;
    const baseTools = allowedSet
      ? coreTools.filter((t) => allowedSet.has(t.name))
      : coreTools;

    // Mount connected MCP tools natively as first-class function calls (`mcp__<server>__<tool>`)
    const allowMcpNative =
      !allowedSet ||
      allowedSet.has("mcp") ||
      Boolean(session.pinnedOverrides?.mcpServers?.length);
    const nativeMcpTools =
      allowMcpNative && this.mcpManager
        ? this.mcpManager.getNativeToolSchemas(session.pinnedOverrides?.mcpServers)
        : [];
    const effectiveTools =
      nativeMcpTools.length > 0 ? [...baseTools, ...nativeMcpTools] : baseTools;

    const permissionRule =
      config.fullAccess && config.autoApprove
        ? "当前已开启完整本机权限与全自动审批：可直接读写任意本地路径并执行命令，无需等待用户审批确认。"
        : config.autoApprove
          ? "当前已开启工作区自动审批：工作区内文件读写与命令执行自动放行，无需等待确认。"
          : "当前为手动审批安全模式：文件读写与命令执行限定在当前工作区内，敏感操作需等待用户确认。";

    const hardConstraintsSection = [
      "## Hard Constraints",
      ...effectiveConstraints.map((c, i) => `${i + 1}. ${c}`),
      `${effectiveConstraints.length + 1}. ${permissionRule}`,
    ].join("\n");

    const originalRequestSection = [
      session.role === "subagent" ? "## Assigned Subagent Task" : "## Original User Request",
      session.originalUserRequest || "(empty)",
    ].join("\n");

    const effectiveMode = options?.mode || session.lastRunConfig?.mode;
    const planSection = [
      "## Current Plan",
      `Workspace: ${session.workspacePath}${
        effectiveMode ? ` | Mode: ${effectiveMode}` : ""
      }${session.parentSessionId ? ` | ParentSession: ${session.parentSessionId}` : ""}`,
      formatPlan(session, effectiveMode),
    ].join("\n");

    const skillView = this.skillStore.buildContextSection(
      session.pinnedOverrides?.skillDomains
    );
    const skillsSection = ["## Skills", skillView.text].join("\n");

    const mcpView =
      allowMcpNative && this.mcpManager
        ? this.mcpManager.buildContextSection(session.pinnedOverrides?.mcpServers)
        : { count: 0, text: "None registered." };
    const mcpSection = ["## MCP Servers", mcpView.text].join("\n");

    const authoringSection = session.skillAuthoringActive ? SKILL_AUTHORING_GUIDE : "";

    const identityLine =
      session.role === "subagent"
        ? "You are a scoped Zero subagent. Complete your assigned task concisely and report verified facts back to the parent session."
        : "You are Zero, a concise autonomous desktop agent.";

    const systemParts = [
      identityLine,
      hardConstraintsSection,
      originalRequestSection,
      planSection,
      skillsSection,
      mcpSection,
    ];
    if (authoringSection) {
      systemParts.push(authoringSection);
    }

    const systemPrompt = systemParts.join("\n\n");

    // Build middle conversation messages (compacted summary + live turns)
    const messages: MiddleMessage[] = [];
    let compactedSummaryTokens = 0;
    if (session.compactedSummary.trim()) {
      const summaryMsg = `[Compacted Middle History #${session.compactionCount}]\n${session.compactedSummary.trim()}`;
      compactedSummaryTokens = estimateTokens(summaryMsg);
      messages.push({
        role: "user",
        content: summaryMsg,
        timestamp: session.updatedAt,
      });
    }

    let middleHistoryTokens = 0;
    for (const m of session.middleMessages) {
      messages.push(m);
      middleHistoryTokens += estimateTokens(serializeMiddleMessage(m)) + 8;
    }

    const coreToolsTokens = estimateTokens(JSON.stringify(effectiveTools));
    const originalRequestTokens = estimateTokens(originalRequestSection);
    const hardConstraintsTokens = estimateTokens(hardConstraintsSection);
    const currentPlanTokens = estimateTokens(planSection);
    const skillsTokens = estimateTokens(skillsSection);
    const mcpTokens = estimateTokens(mcpSection);
    const skillAuthoringTokens = authoringSection ? estimateTokens(authoringSection) : 0;

    const totalTokens =
      originalRequestTokens +
      hardConstraintsTokens +
      currentPlanTokens +
      coreToolsTokens +
      skillsTokens +
      mcpTokens +
      skillAuthoringTokens +
      compactedSummaryTokens +
      middleHistoryTokens +
      32;

    const breakdown: ContextBreakdown = {
      originalRequestTokens,
      hardConstraintsTokens,
      currentPlanTokens,
      coreToolsTokens,
      skillsTokens,
      mcpTokens,
      skillAuthoringTokens,
      compactedSummaryTokens,
      middleHistoryTokens,
      totalTokens,
      contextWindowTokens: config.contextWindowTokens,
      usageRatio: Number((totalTokens / Math.max(1, config.contextWindowTokens)).toFixed(3)),
      skillCount: skillView.count,
      skillDisclosureLayer: skillView.layer,
      skillAuthoringActive: session.skillAuthoringActive,
      mcpCount: mcpView.count,
      compactionCount: session.compactionCount,
    };

    return {
      systemPrompt,
      messages,
      tools: effectiveTools,
      breakdown,
    };
  }

  needsCompaction(compiled: CompiledContext, config: ContextConfig): boolean {
    const budget = Math.floor(config.contextWindowTokens * config.compactionThreshold);
    return compiled.breakdown.totalTokens >= budget;
  }

  /**
   * Compacts ONLY the middle working history using the LLM.
   * Strictly preserves all 5 pinned core modules untouched:
   * - Original User Request
   * - Hard Constraints
   * - Current Plan
   * - Core Tools
   * - Skills Module
   */
  async compactMiddleHistory(
    session: AgentSessionRecord,
    config: ContextConfig,
    coreTools: CoreToolSchema[],
    summarizeWithLlm: SummarizeFn,
    options?: { keepTailMessages?: number }
  ): Promise<CompactionResult> {
    const before = this.compile(session, config, coreTools);
    const keepTail = Math.max(0, options?.keepTailMessages ?? 1);

    if (session.middleMessages.length <= keepTail) {
      return {
        compacted: false,
        beforeTokens: before.breakdown.totalTokens,
        afterTokens: before.breakdown.totalTokens,
        summarizedCount: 0,
        summary: session.compactedSummary,
      };
    }

    let cutIdx = session.middleMessages.length - keepTail;
    // Never start preserved tail on an orphaned `tool` message (keep assistant tool_call paired)
    while (cutIdx > 0 && session.middleMessages[cutIdx]?.role === "tool") {
      cutIdx -= 1;
    }
    if (cutIdx <= 0) {
      return {
        compacted: false,
        beforeTokens: before.breakdown.totalTokens,
        afterTokens: before.breakdown.totalTokens,
        summarizedCount: 0,
        summary: session.compactedSummary,
      };
    }

    const toCompact = session.middleMessages.slice(0, cutIdx);
    const preservedTail = session.middleMessages.slice(cutIdx);

    const transcriptParts: string[] = [];
    if (session.compactedSummary.trim()) {
      transcriptParts.push(`[Previous Summary]\n${session.compactedSummary.trim()}`);
    }
    transcriptParts.push(
      "[Middle Turns To Compact]\n" +
        toCompact
          .map((m, i) => `#${i + 1} ${serializeMiddleMessage(m).slice(0, 4000)}`)
          .join("\n\n")
    );

    const compactSystem = [
      "You are a precise working-memory compactor.",
      "Summarize ONLY the provided middle conversation & tool history into concise bullet points.",
      "Do NOT repeat the user's original prompt, hard constraints, execution plan, tool schemas, skill catalog, or MCP server list (those are pinned separately).",
      "Preserve: concrete facts learned, file paths read/modified, commands/URLs checked, key tool outputs, decisions, and unresolved blockers.",
      "Keep output terse and factual (<= 500 tokens).",
    ].join("\n");

    const summary = (await summarizeWithLlm(compactSystem, transcriptParts.join("\n\n"))).trim();

    session.compactedSummary = summary || session.compactedSummary;
    session.middleMessages = preservedTail;
    session.compactionCount += 1;

    const after = this.compile(session, config, coreTools);
    return {
      compacted: true,
      beforeTokens: before.breakdown.totalTokens,
      afterTokens: after.breakdown.totalTokens,
      summarizedCount: toCompact.length,
      summary: session.compactedSummary,
    };
  }
}
