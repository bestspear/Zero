import type { BrowserEngine } from "../browserEngine";
import type { ConfigStore } from "./configStore";
import { ContextManager } from "./contextManager";
import {
  CORE_TOOL_SCHEMAS,
  executeCoreTool,
  type SpawnSubagentParams,
  type SpawnSubagentResult,
} from "./coreTools";
import { callLlm, callLlmTextOnly } from "./llmClient";
import type { McpManager } from "./mcpManager";
import { sanitizeMiddleMessages } from "./messageSanitizer";
import type { SessionStore } from "./sessionStore";
import type { SkillStore } from "./skillStore";
import type { TaskManager } from "./taskManager";
import type {
  AgentSessionRecord,
  CallbackEnvelope,
  ContextBreakdown,
  PlanStep,
  ResolvedLlmConfig,
} from "./types";

const MAX_SUBAGENT_DEPTH = 3;

export interface AgentLoopRunInput {
  runId: string;
  conversationId: string;
  workspacePath: string;
  prompt: string;
  mode: string;
  providerId?: string;
  model?: string;
  attachments?: Array<{ id: string; name: string; path: string; kind: string }>;
  locale?: "zh-CN" | "en-US";
  isCallbackWakeup?: boolean;
}

export interface AgentLoopHooks {
  emit: (event: Record<string, unknown>) => void;
  requestApproval: (info: {
    runId: string;
    conversationId: string;
    title: string;
    description: string;
    command?: string;
    risk: "low" | "medium" | "high";
    signal?: AbortSignal;
    isSubagentEvent?: boolean;
    parentConversationId?: string;
    subagentSessionId?: string;
    subagentTitle?: string;
  }) => Promise<"approved" | "rejected">;
  onSkillsChanged: () => void;
  onSessionStateChanged?: () => void;
}

export interface ResumeSessionInput {
  runId: string;
  conversationId: string;
  reason: "user_resume" | "auto_restart";
  mode?: string;
  providerId?: string;
  model?: string;
  locale?: "zh-CN" | "en-US";
}

export function detectSkillCreationIntent(prompt: string): boolean {
  const p = prompt.trim();
  if (/^\/skill\b/i.test(p)) return true;
  return (
    /(添加|新增|创建|生成|新建|编写|总结成|保存为|做成)\s*(一个|新的|新)?\s*skill/i.test(p) ||
    /\b(create|add|new|generate|save)\s+(a\s+)?(new\s+)?skill\b/i.test(p)
  );
}

/**
 * Extracts balanced JSON objects containing `"mcpServers"` pasted directly in a user prompt
 * so Zero can automatically import & connect native MCP servers on Turn 1.
 */
function extractMcpJsonCandidate(prompt: string): string | null {
  const keyIdx = prompt.indexOf('"mcpServers"');
  if (keyIdx === -1) return null;
  const start = prompt.lastIndexOf("{", keyIdx);
  if (start === -1) return null;
  let depth = 0;
  let inString = false;
  let escaped = false;
  for (let i = start; i < prompt.length; i++) {
    const ch = prompt[i];
    if (inString) {
      if (escaped) {
        escaped = false;
      } else if (ch === "\\") {
        escaped = true;
      } else if (ch === '"') {
        inString = false;
      }
      continue;
    }
    if (ch === '"') {
      inString = true;
    } else if (ch === "{") {
      depth++;
    } else if (ch === "}") {
      depth--;
      if (depth === 0) {
        return prompt.slice(start, i + 1);
      }
    }
  }
  return null;
}

function formatCallbacksForContext(callbacks: CallbackEnvelope[]): string {
  return callbacks
    .map(
      (cb) =>
        `[Callback Received | taskId=${cb.taskId} | kind=${cb.kind} | status=${cb.status}]\nSummary: ${cb.summary}\nPayload: ${JSON.stringify(
          cb.payload
        ).slice(0, 4000)}`
    )
    .join("\n\n");
}

function isSyntheticUserMessage(content: string, synthetic?: boolean): boolean {
  if (synthetic) return true;
  return (
    content.startsWith("[Callback Received") ||
    content.startsWith("[Plan Gate]") ||
    content.startsWith("[Session Context Continued]") ||
    content.startsWith("[Continue]") ||
    content.startsWith("[异步回调到达") ||
    content.startsWith("[20分钟执行巡检回调")
  );
}

/**
 * Returns true if a newer real user turn arrived after the last `plan` tool call
 * (meaning the stored plan belonged to an earlier turn and is stale for the current turn).
 */
function hasUserTurnAfterLastPlan(session: AgentSessionRecord): boolean {
  let lastPlanIdx = -1;
  let lastUserIdx = -1;
  for (let i = 0; i < session.middleMessages.length; i++) {
    const m = session.middleMessages[i];
    if (m.role === "user" && !isSyntheticUserMessage(m.content, m.synthetic)) {
      lastUserIdx = i;
    } else if (m.role === "assistant" && m.toolCalls?.some((tc) => tc.name === "plan")) {
      lastPlanIdx = i;
    }
  }
  return lastUserIdx > lastPlanIdx;
}

export class AgentLoopEngine {
  private configStore: ConfigStore;
  private skillStore: SkillStore;
  private sessionStore: SessionStore;
  private contextManager: ContextManager;
  private browserEngine: BrowserEngine;
  private taskManager: TaskManager;
  private mcpManager?: McpManager;
  private activeControllers = new Map<string, AbortController>();
  private sessionControllers = new Map<string, Set<AbortController>>();
  private runningRunIdsBySession = new Map<string, Set<string>>();
  private latestRunIdBySession = new Map<string, string>();
  private runAliasesByCtrl = new WeakMap<AbortController, Set<string>>();
  private runSeqCounter = 0;
  private latestRunSeqBySession = new Map<string, number>();
  private runSeqByCtrl = new WeakMap<AbortController, number>();
  private shuttingDown = false;

  constructor(deps: {
    configStore: ConfigStore;
    skillStore: SkillStore;
    sessionStore: SessionStore;
    browserEngine: BrowserEngine;
    taskManager: TaskManager;
    mcpManager?: McpManager;
  }) {
    this.configStore = deps.configStore;
    this.skillStore = deps.skillStore;
    this.sessionStore = deps.sessionStore;
    this.browserEngine = deps.browserEngine;
    this.taskManager = deps.taskManager;
    this.mcpManager = deps.mcpManager;
    this.contextManager = new ContextManager(deps.skillStore, deps.mcpManager);
  }

  isSessionRunning(sessionId: string): boolean {
    return (this.runningRunIdsBySession.get(sessionId)?.size ?? 0) > 0;
  }

  listActiveRuns(): Array<{ conversationId: string; runId: string }> {
    const out: Array<{ conversationId: string; runId: string }> = [];
    for (const [conversationId, runIds] of this.runningRunIdsBySession.entries()) {
      if (runIds.size === 0) continue;
      const latest =
        this.latestRunIdBySession.get(conversationId) ||
        Array.from(runIds)[runIds.size - 1];
      if (latest) {
        out.push({ conversationId, runId: latest });
      }
    }
    return out;
  }

  private registerSessionRun(sessionId: string, runId: string, ctrl: AbortController): void {
    this.activeControllers.set(runId, ctrl);
    let aliases = this.runAliasesByCtrl.get(ctrl);
    if (!aliases) {
      aliases = new Set();
      this.runAliasesByCtrl.set(ctrl, aliases);
    }
    aliases.add(runId);
    let sessCtrls = this.sessionControllers.get(sessionId);
    if (!sessCtrls) {
      sessCtrls = new Set();
      this.sessionControllers.set(sessionId, sessCtrls);
    }
    sessCtrls.add(ctrl);
    let runIds = this.runningRunIdsBySession.get(sessionId);
    if (!runIds) {
      runIds = new Set();
      this.runningRunIdsBySession.set(sessionId, runIds);
    }
    runIds.add(runId);
    this.latestRunIdBySession.set(sessionId, runId);
    const seq = ++this.runSeqCounter;
    this.runSeqByCtrl.set(ctrl, seq);
    this.latestRunSeqBySession.set(sessionId, seq);
  }

  private aliasSessionRunId(sessionId: string, nextRunId: string, ctrl: AbortController): void {
    this.activeControllers.set(nextRunId, ctrl);
    let aliases = this.runAliasesByCtrl.get(ctrl);
    if (!aliases) {
      aliases = new Set();
      this.runAliasesByCtrl.set(ctrl, aliases);
    }
    aliases.add(nextRunId);
    let runIds = this.runningRunIdsBySession.get(sessionId);
    if (!runIds) {
      runIds = new Set();
      this.runningRunIdsBySession.set(sessionId, runIds);
    }
    runIds.add(nextRunId);
    this.latestRunIdBySession.set(sessionId, nextRunId);
  }

  private unregisterSessionRun(sessionId: string, runId: string, ctrl: AbortController): void {
    const aliases = this.runAliasesByCtrl.get(ctrl);
    const allIds = new Set<string>([runId, ...(aliases ? Array.from(aliases) : [])]);
    for (const id of allIds) {
      if (this.activeControllers.get(id) === ctrl) {
        this.activeControllers.delete(id);
      }
    }
    const setForSession = this.sessionControllers.get(sessionId);
    if (setForSession) {
      setForSession.delete(ctrl);
      if (setForSession.size === 0) {
        this.sessionControllers.delete(sessionId);
      }
    }
    const runIds = this.runningRunIdsBySession.get(sessionId);
    if (runIds) {
      for (const id of allIds) {
        runIds.delete(id);
      }
      if (runIds.size === 0) {
        this.runningRunIdsBySession.delete(sessionId);
      }
    }
    const latest = this.latestRunIdBySession.get(sessionId);
    if (latest && allIds.has(latest)) {
      this.latestRunIdBySession.delete(sessionId);
    }
  }

  private isLatestRunForSession(sessionId: string, runId: string, ctrl?: AbortController): boolean {
    if (ctrl) {
      const seq = this.runSeqByCtrl.get(ctrl);
      const latestSeq = this.latestRunSeqBySession.get(sessionId);
      if (seq !== undefined && latestSeq !== undefined) {
        return seq === latestSeq;
      }
    }
    const latest = this.latestRunIdBySession.get(sessionId);
    if (!latest || latest === runId) return true;
    if (ctrl) {
      const aliases = this.runAliasesByCtrl.get(ctrl);
      if (aliases?.has(latest)) return true;
    }
    return false;
  }

  /**
   * Sanitizes a session's persisted `middleMessages` in-place so stopped/aborted/errored
   * tool calls, orphan tools, tool->user boundaries, and consecutive user turns can NEVER
   * poison subsequent LLM API calls with HTTP 400.
   */
  private sanitizeSessionHistory(
    session: AgentSessionRecord,
    interruptedToolNote?: string
  ): boolean {
    const res = sanitizeMiddleMessages(session.middleMessages, { interruptedToolNote });
    if (res.repaired) {
      session.middleMessages = res.messages;
    }
    return res.repaired;
  }

  getContextSnapshot(conversationId: string): ContextBreakdown | null {
    const session = this.sessionStore.get(conversationId);
    if (!session) return null;
    const resolved =
      this.configStore.resolveLlmConfig({
        providerId: session.lastRunConfig?.providerId,
        modelId: session.lastRunConfig?.model,
      }) ?? this.configStore.getConfig();
    const inFlightTasks = this.taskManager.listRunningTasks(session.id).map((tk) => ({
      id: tk.id,
      kind: tk.kind,
      label: tk.label,
      durationMs: tk.durationMs,
      subagentSessionId: tk.subagentSessionId,
    }));
    return this.contextManager.compile(session, resolved, CORE_TOOL_SCHEMAS, {
      inFlightTasks,
    }).breakdown;
  }

  cancel(runId: string) {
    const ctrl = this.activeControllers.get(runId);
    if (ctrl) {
      ctrl.abort();
      this.activeControllers.delete(runId);
    }
  }

  /**
   * Stops everything currently executing for a conversation session:
   * - Active run AbortController(s) (both explicit runId and all controllers bound to conversationId)
   * - All running commands, MCP calls, and child subagents in TaskManager
   * - Any queued pending callbacks so stopped work does not re-trigger the loop
   */
  cancelSession(conversationId: string, runId?: string): {
    abortedRuns: number;
    cancelledTaskIds: string[];
  } {
    let abortedRuns = 0;
    if (runId) {
      const ctrl = this.activeControllers.get(runId);
      if (ctrl) {
        ctrl.abort();
        this.activeControllers.delete(runId);
        abortedRuns += 1;
      }
    }
    const ctrls = this.sessionControllers.get(conversationId);
    if (ctrls) {
      for (const c of ctrls) {
        if (!c.signal.aborted) {
          c.abort();
          abortedRuns += 1;
        }
      }
    }
    // Drain queued callbacks & pending interjections so a cancelled session won't wake back up immediately
    this.sessionStore.drainCallbacks(conversationId);
    this.sessionStore.drainInterjections(conversationId);
    const cancelledTaskIds = this.taskManager.cancelSessionTasks(conversationId);
    const sess = this.sessionStore.get(conversationId);
    const wasActive =
      abortedRuns > 0 || cancelledTaskIds.length > 0 || sess?.status === "running";
    if (sess && !this.shuttingDown && wasActive) {
      // Immediately repair any mid-tool / mid-thinking snapshot on Stop so the very next
      // user message or Resume NEVER inherits an unanswered tool_call!
      this.sanitizeSessionHistory(
        sess,
        "[Stopped by user before tool completed; inspect current state and continue or re-run as needed.]"
      );
      sess.status = "paused";
      sess.stopReason = "user_paused";
      this.sessionStore.update(sess);
    }
    return { abortedRuns, cancelledTaskIds };
  }

  /**
   * Called right before Electron process exits so any active running sessions
   * are durably marked `interrupted` (`process_shutdown`) rather than `user_paused`.
   */
  prepareShutdown(): string[] {
    this.shuttingDown = true;
    const interruptedIds = this.sessionStore.markRunningAsInterrupted();
    for (const id of interruptedIds) {
      const s = this.sessionStore.get(id);
      if (s) {
        this.sanitizeSessionHistory(
          s,
          "[Interrupted by process shutdown before tool completed; inspect current state and re-run if still needed.]"
        );
        this.sessionStore.update(s);
      }
    }
    for (const ctrl of this.activeControllers.values()) {
      try {
        ctrl.abort();
      } catch {
        // ignore
      }
    }
    this.activeControllers.clear();
    this.sessionControllers.clear();
    this.runningRunIdsBySession.clear();
    this.latestRunIdBySession.clear();
    // Flush synchronously to disk before process exits so interrupted state is never lost
    this.sessionStore.flushSync();
    return interruptedIds;
  }

  /**
   * Repairs the ENTIRE persisted session history before resuming (without injecting any user message),
   * ensuring zero unanswered tool_calls, zero orphan tools, and valid role alternation.
   */
  private repairSnapshotForResume(
    session: AgentSessionRecord,
    reason: "user_resume" | "auto_restart"
  ): void {
    const reasonNote =
      reason === "auto_restart"
        ? "[Interrupted by process restart before tool completed; inspect current state and re-run if still needed.]"
        : "[Paused by user before tool completed; inspect current state and continue or re-run as needed.]";
    this.sanitizeSessionHistory(session, reasonNote);
  }

  async manualCompact(conversationId: string): Promise<{
    compacted: boolean;
    beforeTokens: number;
    afterTokens: number;
    summarizedCount: number;
  }> {
    if (this.shuttingDown || this.isSessionRunning(conversationId)) {
      return { compacted: false, beforeTokens: 0, afterTokens: 0, summarizedCount: 0 };
    }
    const session = this.sessionStore.get(conversationId);
    const resolved = this.configStore.resolveLlmConfig({
      providerId: session?.lastRunConfig?.providerId,
      modelId: session?.lastRunConfig?.model,
    });
    if (!session || !resolved) {
      return { compacted: false, beforeTokens: 0, afterTokens: 0, summarizedCount: 0 };
    }
    const compactRunId = `compact-${Date.now().toString(36)}`;
    const ctrl = new AbortController();
    this.registerSessionRun(conversationId, compactRunId, ctrl);
    try {
      const res = await this.contextManager.compactMiddleHistory(
        session,
        resolved,
        CORE_TOOL_SCHEMAS,
        (sys, usr) => callLlmTextOnly(resolved, sys, usr, ctrl.signal),
        {
          keepTailMessages: 0,
          shouldCommit: () =>
            !ctrl.signal.aborted &&
            this.isLatestRunForSession(conversationId, compactRunId, ctrl) &&
            Boolean(this.sessionStore.get(conversationId)),
        }
      );
      if (
        !ctrl.signal.aborted &&
        this.isLatestRunForSession(conversationId, compactRunId, ctrl) &&
        this.sessionStore.get(conversationId)
      ) {
        this.sessionStore.update(session);
      }
      return {
        compacted: res.compacted,
        beforeTokens: res.beforeTokens,
        afterTokens: res.afterTokens,
        summarizedCount: res.summarizedCount,
      };
    } finally {
      this.unregisterSessionRun(conversationId, compactRunId, ctrl);
    }
  }

  async run(input: AgentLoopRunInput, hooks: AgentLoopHooks): Promise<void> {
    if (this.shuttingDown) return;
    const isZh = (input.locale ?? "zh-CN") === "zh-CN";
    let latestRunId = input.runId;
    const baseFor = (rid = latestRunId) => ({ runId: rid, conversationId: input.conversationId });
    const base = baseFor(input.runId);
    // Abort any lingering prior run controller on this session (e.g. rapid Stop -> Send)
    const priorCtrls = this.sessionControllers.get(input.conversationId);
    if (priorCtrls) {
      for (const oldCtrl of priorCtrls) {
        if (!oldCtrl.signal.aborted) oldCtrl.abort();
      }
    }
    const ctrl = new AbortController();
    this.registerSessionRun(input.conversationId, input.runId, ctrl);

    try {
      hooks.emit({ ...base, type: "run_started" });

      const attachHeader =
        input.attachments && input.attachments.length > 0
          ? `[Attached files: ${input.attachments.map((a) => a.path).join(", ")}]\n`
          : "";
      const userContent = `${attachHeader}${input.prompt.trim()}`;
      const isManualCompact = /^\/compact\b/i.test(input.prompt.trim());

      const session: AgentSessionRecord = this.sessionStore.getOrCreate({
        id: input.conversationId,
        workspacePath: input.workspacePath,
        firstUserPrompt: isManualCompact ? "(compact)" : userContent,
      });

      const resolvedProviderId = input.providerId || session.lastRunConfig?.providerId;
      const resolvedModelId = input.model || session.lastRunConfig?.model;
      const effectiveConfig = this.configStore.resolveLlmConfig({
        providerId: resolvedProviderId,
        modelId: resolvedModelId,
      });

      session.status = "running";
      session.stopReason = undefined;
      session.lastRunConfig = {
        mode: input.mode,
        providerId: effectiveConfig?.providerId ?? resolvedProviderId,
        model: effectiveConfig?.model ?? resolvedModelId,
        locale: input.locale,
      };
      this.sessionStore.update(session);
      hooks.onSessionStateChanged?.();

      if (!effectiveConfig) {
        hooks.emit({
          ...base,
          type: "text_delta",
          blockId: `${input.runId}-cfg-notice`,
          delta: isZh
            ? "尚未添加可用的模型供应商或模型。\n\n请按 **`⌘,`** 打开 **设置 → 模型供应商**，添加你的供应商（如 OpenAI、DeepSeek、Anthropic、Gemini、Ollama 本地或自定义兼容网关），点击「拉取模型」或手动添加模型并启用即可开始对话。"
            : "No active model provider or enabled model is configured.\n\nPress **`⌘,`** to open **Settings → Model Providers**, add a provider, fetch or add models, and enable one to start.",
        });
        session.status = "idle";
        this.sessionStore.update(session);
        hooks.emit({ ...base, type: "run_completed" });
        return;
      }

      if (effectiveConfig.provider !== "ollama" && !effectiveConfig.apiKey.trim()) {
        hooks.emit({
          ...base,
          type: "text_delta",
          blockId: `${input.runId}-cfg-notice`,
          delta: isZh
            ? `供应商 **${effectiveConfig.providerName}** 尚未填写 API Key。\n\n请按 **\`⌘,\`** 打开 **设置 → 模型供应商** 补全 API Key（本地 Ollama 无需 Key）。`
            : `Provider **${effectiveConfig.providerName}** is missing an API Key. Open **Settings → Model Providers** (\`⌘,\`) to add it.`,
        });
        session.status = "idle";
        this.sessionStore.update(session);
        hooks.emit({ ...base, type: "run_completed" });
        return;
      }

      if (isManualCompact) {
        hooks.emit({
          ...base,
          type: "focus_updated",
          focus: isZh ? "正在压缩中间上下文（保留 5 大核心模块）" : "Compacting middle context...",
        });
        const compactRes = await this.contextManager.compactMiddleHistory(
          session,
          effectiveConfig,
          CORE_TOOL_SCHEMAS,
          (sys, usr) => callLlmTextOnly(effectiveConfig, sys, usr, ctrl.signal),
          {
            keepTailMessages: 0,
            shouldCommit: () =>
              !ctrl.signal.aborted &&
              this.isLatestRunForSession(input.conversationId, input.runId, ctrl) &&
              Boolean(this.sessionStore.get(session.id)),
          }
        );
        if (
          ctrl.signal.aborted ||
          !this.isLatestRunForSession(input.conversationId, input.runId, ctrl) ||
          !this.sessionStore.get(session.id)
        ) {
          if (
            ctrl.signal.aborted &&
            !this.shuttingDown &&
            this.isLatestRunForSession(input.conversationId, input.runId, ctrl) &&
            this.sessionStore.get(session.id)
          ) {
            hooks.emit({ ...base, type: "run_cancelled" });
          }
          return;
        }
        // Drain any unabsorbed interjections so they never leak to an unrelated future turn
        // (frontend `run_completed` will auto-dispatch any unabsorbed UI steering items cleanly)
        this.sessionStore.drainInterjections(session.id);
        session.status = "idle";
        this.sessionStore.update(session);
        const compiled = this.contextManager.compile(session, effectiveConfig, CORE_TOOL_SCHEMAS);
        hooks.emit({ ...base, type: "context_updated", breakdown: compiled.breakdown });
        hooks.emit({
          ...base,
          type: "text_delta",
          blockId: `${input.runId}-compact-msg`,
          delta: compactRes.compacted
            ? isZh
              ? `已完成中间上下文压缩（摘要 **${compactRes.summarizedCount}** 条历史消息）：\`${compactRes.beforeTokens}\` → \`${compactRes.afterTokens}\` tokens。\n\n以下 5 大核心模块已完整保留，未参与压缩：\n- 用户原始问题\n- 明确硬性约束\n- 当前执行 Plan\n- 核心 Tools\n- Skill 渐进式披露模块`
              : `Compacted **${compactRes.summarizedCount}** middle messages: \`${compactRes.beforeTokens}\` → \`${compactRes.afterTokens}\` tokens. All 5 core modules remain untouched.`
            : isZh
              ? "当前中间历史为空或无需压缩。"
              : "No middle history to compact.",
        });
        hooks.emit({ ...base, type: "run_completed" });
        return;
      }

      if (detectSkillCreationIntent(input.prompt)) {
        session.skillAuthoringActive = true;
      }

      // Auto-import & connect `{ "mcpServers": { ... } }` if pasted directly in the user prompt.
      // When manual approval (`!autoApprove`) is enabled, never auto-spawn arbitrary local `stdio` commands from chat text.
      if (this.mcpManager) {
        const mcpCandidate = extractMcpJsonCandidate(input.prompt);
        if (mcpCandidate) {
          try {
            const added = this.mcpManager.importConfigJson(mcpCandidate);
            const autoConnectList = effectiveConfig.autoApprove
              ? added
              : added.filter((srv) => srv.transport !== "stdio");
            await Promise.allSettled(
              autoConnectList.map((srv) =>
                Promise.race([
                  this.mcpManager!.connectServer(srv.id),
                  new Promise((_, reject) =>
                    setTimeout(() => reject(new Error("MCP connect timeout")), 10_000)
                  ),
                ])
              )
            );
          } catch {
            // Invalid JSON or unreachable server: let model inspect/handle normally
          }
          if (
            ctrl.signal.aborted ||
            !this.isLatestRunForSession(input.conversationId, input.runId, ctrl) ||
            !this.sessionStore.get(session.id)
          ) {
            if (
              ctrl.signal.aborted &&
              !this.shuttingDown &&
              this.isLatestRunForSession(input.conversationId, input.runId, ctrl) &&
              this.sessionStore.get(session.id)
            ) {
              hooks.emit({ ...base, type: "run_cancelled" });
            }
            return;
          }
        }
      }

      // Preserve existing `session.currentPlan` across follow-up / queued turns so the Agent
      // itself decides whether to continue/update, replace (`plan.set`), or clear (`plan.clear`)
      // the plan based on the new user directive while maintaining full context continuity.
      if (!input.isCallbackWakeup && !isManualCompact) {
        session.latestUserPrompt = userContent;
      }
      const hasExistingPlanOnNewTurn = !input.isCallbackWakeup && session.currentPlan.length > 0;

      // Repair any previously interrupted / stopped / errored history BEFORE appending the new user turn
      // so a stopped session (even one previously corrupted on disk) self-heals immediately!
      this.sanitizeSessionHistory(
        session,
        "[Previous tool execution was stopped before completing; inspect current state and continue or re-run if needed.]"
      );

      // Append user input (or callback wakeup prompt) to middle history, then re-sanitize
      // to guarantee clean `tool -> assistant -> user` bridging and no consecutive user turns
      session.middleMessages.push({
        role: "user",
        content: userContent,
        timestamp: Date.now(),
      });
      this.sanitizeSessionHistory(session);
      this.sessionStore.update(session);

      hooks.emit({
        ...baseFor(),
        type: "steps_updated",
        blockId: `${latestRunId}-plan`,
        steps: session.currentPlan,
      });

      const loopOutcome = await this.executeLoopForSession({
        session,
        config: effectiveConfig,
        runId: input.runId,
        mode: input.mode,
        isZh,
        ctrl,
        emitToUi: true,
        hooks,
        initialPlanContinuityMode: hasExistingPlanOnNewTurn ? "new_turn" : undefined,
        onRunIdChanged: (nextRunId) => {
          latestRunId = nextRunId;
          this.aliasSessionRunId(session.id, nextRunId, ctrl);
        },
      });
      latestRunId = loopOutcome.activeRunId;

      // Guard against a slow-unwinding cancelled run clobbering a newer run or deleted session
      const isCurrentRun =
        this.isLatestRunForSession(input.conversationId, input.runId, ctrl) &&
        Boolean(this.sessionStore.get(session.id));
      if (isCurrentRun) {
        if (ctrl.signal.aborted && !this.shuttingDown) {
          this.sanitizeSessionHistory(
            session,
            "[Stopped by user before tool completed; inspect current state and continue or re-run as needed.]"
          );
        }
        // Clear any unabsorbed late-arriving interjections before emitting `run_completed` so they
        // never leak into an unrelated future turn (frontend auto-dispatches unabsorbed UI items).
        if (!this.shuttingDown) {
          this.sessionStore.drainInterjections(session.id);
        }
        session.lastOutput = loopOutcome.finalText;
        if (this.shuttingDown) {
          session.status = "interrupted";
          session.stopReason = "process_shutdown";
        } else if (ctrl.signal.aborted) {
          session.status = "paused";
          session.stopReason = "user_paused";
        } else {
          session.status = "idle";
          session.stopReason = "completed";
        }
        this.sessionStore.update(session);
        hooks.onSessionStateChanged?.();

        const finalBase = baseFor(latestRunId);
        // Always emit authoritative plan snapshot right before terminal status so bottom dock stays 100% synced
        if (!this.shuttingDown) {
          hooks.emit({
            ...finalBase,
            type: "steps_updated",
            blockId: `${latestRunId}-plan`,
            steps: session.currentPlan,
          });
        }

        if (ctrl.signal.aborted) {
          if (!this.shuttingDown) {
            hooks.emit({ ...finalBase, type: "run_cancelled" });
          }
        } else {
          const finalConfig =
            this.configStore.resolveLlmConfig({
              providerId: session.lastRunConfig?.providerId,
              modelId: session.lastRunConfig?.model,
            }) ?? effectiveConfig;
          const finalCompiled = this.contextManager.compile(
            session,
            finalConfig,
            CORE_TOOL_SCHEMAS
          );
          hooks.emit({ ...finalBase, type: "context_updated", breakdown: finalCompiled.breakdown });
          hooks.emit({ ...finalBase, type: "run_completed" });
        }
      }
    } catch (err) {
      const s = this.sessionStore.get(input.conversationId);
      const isCurrentRun =
        this.isLatestRunForSession(input.conversationId, input.runId, ctrl) && Boolean(s);
      if (s && isCurrentRun) {
        if (!this.shuttingDown) {
          this.sessionStore.drainInterjections(s.id);
        }
        this.sanitizeSessionHistory(
          s,
          this.shuttingDown
            ? "[Interrupted by process shutdown before tool completed.]"
            : ctrl.signal.aborted
              ? "[Stopped by user before tool completed.]"
              : "[Previous tool execution ended with an error.]"
        );
        if (this.shuttingDown) {
          s.status = "interrupted";
          s.stopReason = "process_shutdown";
        } else if (ctrl.signal.aborted) {
          s.status = "paused";
          s.stopReason = "user_paused";
        } else {
          s.status = "failed";
          s.stopReason = "error";
        }
        this.sessionStore.update(s);
        hooks.onSessionStateChanged?.();
      }
      if (isCurrentRun) {
        const errBase = baseFor(latestRunId);
        if (this.shuttingDown) {
          // Process exiting: leave persisted interrupted snapshot intact
        } else if (ctrl.signal.aborted || (err instanceof Error && err.name === "AbortError")) {
          hooks.emit({ ...errBase, type: "run_cancelled" });
        } else {
          hooks.emit({
            ...errBase,
            type: "run_error",
            message: err instanceof Error ? err.message : String(err),
          });
        }
      }
    } finally {
      this.unregisterSessionRun(input.conversationId, input.runId, ctrl);
    }
  }

  /**
   * Silently resumes a paused or shutdown-interrupted session directly from its
   * persisted snapshot WITHOUT injecting or displaying any user message.
   */
  async resumeFromSnapshot(
    input: ResumeSessionInput,
    hooks: AgentLoopHooks
  ): Promise<void> {
    if (this.shuttingDown) return;
    if (this.isSessionRunning(input.conversationId)) return;
    const session = this.sessionStore.get(input.conversationId);
    if (!session) return;

    const locale = input.locale ?? session.lastRunConfig?.locale ?? "zh-CN";
    const isZh = locale === "zh-CN";
    const mode = input.mode ?? session.lastRunConfig?.mode ?? "auto";
    const providerId = input.providerId ?? session.lastRunConfig?.providerId;
    const model = input.model ?? session.lastRunConfig?.model;
    let latestRunId = input.runId;
    const baseFor = (rid = latestRunId) => ({ runId: rid, conversationId: session.id });
    const base = baseFor(input.runId);

    const ctrl = new AbortController();
    this.registerSessionRun(session.id, input.runId, ctrl);

    try {
      const effectiveConfig = this.configStore.resolveLlmConfig({
        providerId,
        modelId: model,
      });
      if (!effectiveConfig) {
        hooks.emit({
          ...base,
          type: "run_error",
          message: isZh
            ? "无法从快照恢复：尚未配置可用模型供应商。"
            : "Cannot resume from snapshot: no active model provider configured.",
        });
        return;
      }
      if (effectiveConfig.provider !== "ollama" && !effectiveConfig.apiKey.trim()) {
        hooks.emit({
          ...base,
          type: "run_error",
          message: isZh
            ? `无法从快照恢复：供应商 ${effectiveConfig.providerName} 尚未填写 API Key。`
            : `Cannot resume from snapshot: provider ${effectiveConfig.providerName} is missing an API Key.`,
        });
        return;
      }

      // If resuming an older session whose original prompt contained `mcpServers` JSON, ensure it's mounted natively
      if (this.mcpManager && this.mcpManager.listServers().length === 0) {
        const mcpCandidate = extractMcpJsonCandidate(session.originalUserRequest || "");
        if (mcpCandidate) {
          try {
            const added = this.mcpManager.importConfigJson(mcpCandidate);
            const autoConnectList = effectiveConfig.autoApprove
              ? added
              : added.filter((srv) => srv.transport !== "stdio");
            await Promise.allSettled(
              autoConnectList.map((srv) =>
                Promise.race([
                  this.mcpManager!.connectServer(srv.id),
                  new Promise((_, reject) =>
                    setTimeout(() => reject(new Error("MCP connect timeout")), 10_000)
                  ),
                ])
              )
            );
          } catch {
            // ignore
          }
          if (
            ctrl.signal.aborted ||
            !this.isLatestRunForSession(session.id, input.runId, ctrl) ||
            !this.sessionStore.get(session.id)
          ) {
            return;
          }
        }
      }

      // Repair any interrupted mid-tool snapshot cleanly without adding any user message
      this.repairSnapshotForResume(session, input.reason);
      // Preserve `session.currentPlan` and let the Agent decide whether to continue, update,
      // replace, or clear it if a newer user turn arrived after the last `plan` call.
      const hasNewTurnAfterPlan =
        session.currentPlan.length > 0 && hasUserTurnAfterLastPlan(session);
      session.status = "running";
      session.stopReason = undefined;
      session.lastRunConfig = {
        mode,
        providerId: effectiveConfig.providerId,
        model: effectiveConfig.model,
        locale,
      };
      this.sessionStore.update(session);
      hooks.onSessionStateChanged?.();

      hooks.emit({
        ...base,
        type: "run_started",
        isResume: true,
        resumeReason: input.reason,
      });

      hooks.emit({
        ...base,
        type: "focus_updated",
        focus:
          input.reason === "auto_restart"
            ? isZh
              ? "应用重启，正在从执行快照自动续跑..."
              : "App restarted — resuming from saved snapshot..."
            : isZh
              ? "正在从执行快照继续..."
              : "Resuming from saved snapshot...",
      });

      hooks.emit({
        ...base,
        type: "steps_updated",
        blockId: `${input.runId}-plan`,
        steps: session.currentPlan,
      });

      const resumeNote =
        input.reason === "auto_restart"
          ? "## Snapshot Resume\nThe desktop process restarted while this task was running. Resume directly from the Current Plan and existing tool/working history without repeating completed steps."
          : "## Snapshot Resume\nThe user resumed this paused task from its saved snapshot. Continue directly from the Current Plan and existing tool/working history without repeating completed steps.";

      const loopOutcome = await this.executeLoopForSession({
        session,
        config: effectiveConfig,
        runId: input.runId,
        mode,
        isZh,
        ctrl,
        emitToUi: true,
        hooks,
        resumeNote,
        initialPlanContinuityMode: hasNewTurnAfterPlan ? "new_turn" : undefined,
        onRunIdChanged: (nextRunId) => {
          latestRunId = nextRunId;
          this.aliasSessionRunId(session.id, nextRunId, ctrl);
        },
      });
      latestRunId = loopOutcome.activeRunId;

      const isCurrentRun =
        this.isLatestRunForSession(session.id, input.runId, ctrl) &&
        Boolean(this.sessionStore.get(session.id));
      if (isCurrentRun) {
        if (ctrl.signal.aborted && !this.shuttingDown) {
          this.sanitizeSessionHistory(
            session,
            "[Stopped by user before tool completed; inspect current state and continue or re-run as needed.]"
          );
        }
        if (!this.shuttingDown) {
          this.sessionStore.drainInterjections(session.id);
        }
        session.lastOutput = loopOutcome.finalText;
        if (this.shuttingDown) {
          session.status = "interrupted";
          session.stopReason = "process_shutdown";
        } else if (ctrl.signal.aborted) {
          session.status = "paused";
          session.stopReason = "user_paused";
        } else {
          session.status = "idle";
          session.stopReason = "completed";
        }
        this.sessionStore.update(session);
        hooks.onSessionStateChanged?.();

        const finalBase = baseFor(latestRunId);
        if (!this.shuttingDown) {
          hooks.emit({
            ...finalBase,
            type: "steps_updated",
            blockId: `${latestRunId}-plan`,
            steps: session.currentPlan,
          });
        }

        if (ctrl.signal.aborted) {
          if (!this.shuttingDown) {
            hooks.emit({ ...finalBase, type: "run_cancelled" });
          }
        } else {
          const finalConfig =
            this.configStore.resolveLlmConfig({
              providerId: session.lastRunConfig?.providerId,
              modelId: session.lastRunConfig?.model,
            }) ?? effectiveConfig;
          const finalCompiled = this.contextManager.compile(
            session,
            finalConfig,
            CORE_TOOL_SCHEMAS
          );
          hooks.emit({ ...finalBase, type: "context_updated", breakdown: finalCompiled.breakdown });
          hooks.emit({ ...finalBase, type: "run_completed" });
        }
      }
    } catch (err) {
      const s = this.sessionStore.get(session.id);
      const isCurrentRun =
        this.isLatestRunForSession(session.id, input.runId, ctrl) && Boolean(s);
      if (s && isCurrentRun) {
        if (!this.shuttingDown) {
          this.sessionStore.drainInterjections(s.id);
        }
        this.sanitizeSessionHistory(
          s,
          this.shuttingDown
            ? "[Interrupted by process shutdown before tool completed.]"
            : ctrl.signal.aborted
              ? "[Stopped by user before tool completed.]"
              : "[Previous tool execution ended with an error.]"
        );
        if (this.shuttingDown) {
          s.status = "interrupted";
          s.stopReason = "process_shutdown";
        } else if (ctrl.signal.aborted) {
          s.status = "paused";
          s.stopReason = "user_paused";
        } else {
          s.status = "failed";
          s.stopReason = "error";
        }
        this.sessionStore.update(s);
        hooks.onSessionStateChanged?.();
      }
      if (isCurrentRun) {
        const errBase = baseFor(latestRunId);
        if (this.shuttingDown) {
          // leave interrupted snapshot intact
        } else if (ctrl.signal.aborted || (err instanceof Error && err.name === "AbortError")) {
          hooks.emit({ ...errBase, type: "run_cancelled" });
        } else {
          hooks.emit({
            ...errBase,
            type: "run_error",
            message: err instanceof Error ? err.message : String(err),
          });
        }
      }
    } finally {
      this.unregisterSessionRun(session.id, input.runId, ctrl);
    }
  }

  /**
   * Spawns a scoped child subagent whose 5 never-compressed core modules
   * are configured explicitly by the parent session.
   */
  private async spawnSubagentForParent(
    parentSession: AgentSessionRecord,
    parentConfig: ResolvedLlmConfig,
    parentMode: string,
    isZh: boolean,
    parentSignal: AbortSignal,
    hooks: AgentLoopHooks,
    params: SpawnSubagentParams
  ): Promise<SpawnSubagentResult> {
    if (parentSession.depth >= MAX_SUBAGENT_DEPTH) {
      return {
        taskId: "",
        subagentSessionId: "",
        status: "failed",
        error: `Max subagent nesting depth (${MAX_SUBAGENT_DEPTH}) exceeded`,
      };
    }

    const subId = `sub-${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 6)}`;
    const taskId = `subtask-${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 5)}`;

    // Enforce privilege monotonicity (child tools cannot exceed parent's allowedTools)
    // and unconditionally strip `subagent` at MAX_SUBAGENT_DEPTH even if parent specified allowedTools.
    const effectiveOverrides: typeof params.pinnedOverrides = { ...params.pinnedOverrides };
    const parentAllowed = parentSession.pinnedOverrides?.allowedTools;
    if (parentAllowed && parentAllowed.length > 0) {
      const parentSet = new Set(parentAllowed);
      effectiveOverrides.allowedTools = effectiveOverrides.allowedTools
        ? effectiveOverrides.allowedTools.filter((t) => parentSet.has(t))
        : [...parentAllowed];
    }
    if (parentSession.depth + 1 >= MAX_SUBAGENT_DEPTH) {
      const baseAllowed = effectiveOverrides.allowedTools ?? CORE_TOOL_SCHEMAS.map((t) => t.name);
      effectiveOverrides.allowedTools = baseAllowed.filter((n) => n !== "subagent");
    }

    const subSession = this.sessionStore.createSubagentSession({
      id: subId,
      parentSessionId: parentSession.id,
      depth: parentSession.depth + 1,
      title: params.title,
      workspacePath: parentSession.workspacePath,
      originalUserRequest: params.task,
      initialPlan: params.initialPlan,
      pinnedOverrides: effectiveOverrides,
    });

    // Seed initial task message in subagent middle history
    subSession.middleMessages.push({
      role: "user",
      content: params.task,
      timestamp: Date.now(),
    });
    this.sessionStore.update(subSession);

    const subCtrl = new AbortController();
    const startTime = Date.now();
    const subRunId = `${subId}-run`;

    const subHooks: AgentLoopHooks = {
      ...hooks,
      emit: (ev) =>
        hooks.emit({
          ...ev,
          isSubagentEvent: true,
          parentConversationId: parentSession.id,
          // Preserve inner subagent identity when nested depth-2/3 subagents bubble up
          subagentSessionId: (ev.subagentSessionId as string | undefined) ?? subSession.id,
          subagentTitle: (ev.subagentTitle as string | undefined) ?? params.title,
        }),
      requestApproval: (info) =>
        hooks.requestApproval({
          ...info,
          isSubagentEvent: true,
          parentConversationId: parentSession.id,
          subagentSessionId: info.subagentSessionId ?? subSession.id,
          subagentTitle: info.subagentTitle ?? params.title,
        }),
    };

    const taskHandle = this.taskManager.registerTask({
      id: taskId,
      kind: "subagent",
      label: params.title,
      callbackSessionId: parentSession.id,
      subagentSessionId: subSession.id,
      autoCallback: !params.blocking && params.autoCallback,
      cancelFn: () => {
        subCtrl.abort();
        this.taskManager.cancelSessionTasks(subSession.id);
        this.sessionStore.drainCallbacks(subSession.id);
      },
    });

    // Notify UI immediately so the Right Side Pane shows the subagent live chat view right away
    subHooks.emit({
      runId: subRunId,
      conversationId: subSession.id,
      type: "subagent_spawned",
      taskId,
      title: params.title,
      task: params.task,
      hardConstraints: params.pinnedOverrides.hardConstraints,
      allowedTools: params.pinnedOverrides.allowedTools,
      skillDomains: params.pinnedOverrides.skillDomains,
      initialPlan: params.initialPlan,
    });
    subHooks.emit({
      runId: subRunId,
      conversationId: subSession.id,
      type: "run_started",
    });
    if (params.initialPlan.length > 0) {
      subHooks.emit({
        runId: subRunId,
        conversationId: subSession.id,
        type: "steps_updated",
        blockId: `${subRunId}-plan`,
        steps: params.initialPlan,
      });
    }

    this.registerSessionRun(subSession.id, subRunId, subCtrl);

    const runPromise = (async (): Promise<SpawnSubagentResult> => {
      try {
        const subOutcome = await this.executeLoopForSession({
          session: subSession,
          config: parentConfig,
          runId: subRunId,
          mode: parentMode,
          isZh,
          ctrl: subCtrl,
          emitToUi: true, // Stream full live chat timeline directly to the Right Side Pane subagent viewer!
          hooks: subHooks,
        });
        const finalText = subOutcome.finalText;

        const status = subCtrl.signal.aborted ? "cancelled" : "completed";
        if (subCtrl.signal.aborted) {
          this.sanitizeSessionHistory(subSession, "[Subagent stopped before tool completed.]");
        }
        subSession.status = status;
        subSession.lastOutput = finalText;
        const stillExists = Boolean(this.sessionStore.get(subSession.id));
        if (stillExists) {
          this.sessionStore.update(subSession);

          subHooks.emit({
            runId: subOutcome.activeRunId,
            conversationId: subSession.id,
            type: "steps_updated",
            blockId: `${subOutcome.activeRunId}-plan`,
            steps: subSession.currentPlan,
          });
          subHooks.emit({
            runId: subOutcome.activeRunId,
            conversationId: subSession.id,
            type: status === "cancelled" ? "run_cancelled" : "run_completed",
          });
        }

        const resultObj: SpawnSubagentResult = {
          taskId,
          subagentSessionId: subSession.id,
          status,
          finalOutput: finalText,
          finalPlan: subSession.currentPlan,
          durationMs: Date.now() - startTime,
        };
        taskHandle.complete(status, resultObj as unknown as Record<string, unknown>);
        return resultObj;
      } catch (err) {
        const msg = err instanceof Error ? err.message : String(err);
        this.sanitizeSessionHistory(subSession, "[Subagent ended before tool completed.]");
        subSession.status = subCtrl.signal.aborted ? "cancelled" : "failed";
        subSession.lastOutput = msg;
        if (this.sessionStore.get(subSession.id)) {
          this.sessionStore.update(subSession);

          subHooks.emit({
            runId: subRunId,
            conversationId: subSession.id,
            type: subSession.status === "cancelled" ? "run_cancelled" : "run_error",
            message: msg,
          });
        }

        const failObj: SpawnSubagentResult = {
          taskId,
          subagentSessionId: subSession.id,
          status: subSession.status,
          error: msg,
          durationMs: Date.now() - startTime,
        };
        taskHandle.complete(subSession.status, failObj as unknown as Record<string, unknown>, msg);
        return failObj;
      } finally {
        this.unregisterSessionRun(subSession.id, subRunId, subCtrl);
      }
    })();

    if (!params.blocking) {
      return {
        taskId,
        subagentSessionId: subSession.id,
        status: "running",
      };
    }

    // Blocking wait: propagate parent cancellation to subagent cleanly (including pre-aborted signal)
    const onParentAbort = () => {
      subCtrl.abort();
      this.taskManager.cancelSessionTasks(subSession.id);
    };
    if (parentSignal.aborted) {
      onParentAbort();
    } else {
      parentSignal.addEventListener("abort", onParentAbort, { once: true });
    }
    try {
      return await runPromise;
    } finally {
      parentSignal.removeEventListener("abort", onParentAbort);
    }
  }

  /**
   * Core iterative loop shared by BOTH primary sessions and subagent sessions.
   */
  private async executeLoopForSession(opts: {
    session: AgentSessionRecord;
    config: ResolvedLlmConfig;
    runId: string;
    mode: string;
    isZh: boolean;
    ctrl: AbortController;
    emitToUi: boolean;
    hooks: AgentLoopHooks;
    resumeNote?: string;
    previousUnfinishedPlan?: PlanStep[];
    initialPlanContinuityMode?: "new_turn" | "interjection";
    onRunIdChanged?: (nextRunId: string) => void;
  }): Promise<{ finalText: string; activeRunId: string }> {
    const {
      session,
      config,
      runId,
      mode,
      isZh,
      ctrl,
      emitToUi,
      hooks,
      resumeNote,
      previousUnfinishedPlan,
      initialPlanContinuityMode,
      onRunIdChanged,
    } = opts;
    let activeRunId = runId;
    let interjectionSeq = 0;
    const currentBase = () => ({ runId: activeRunId, conversationId: session.id });
    let lastAssistantText = "";
    let consecutivePlanNudges = 0;
    let emptyReplyRetries = 0;
    let lastCompactionIter = -10;
    let toolRoundsThisTurn = 0;
    let planReminderSent = false;
    let activePlanContinuityMode: "new_turn" | "interjection" | undefined =
      initialPlanContinuityMode;
    let activeInterjectionCue: string | null = null;

    /**
     * Absorbs any pending mid-run user interjections at a protocol-safe boundary
     * (never between `assistant(tool_calls)` and its `tool` responses), chaining
     * full context continuity into both `middleMessages` and tail-pinned `latestUserPrompt`,
     * and letting the Agent decide how to evolve/replace/clear `session.currentPlan`.
     */
    const absorbPendingInterjections = (): boolean => {
      if (session.role !== "primary") return false;
      const pending = this.sessionStore.drainInterjections(session.id);
      if (pending.length === 0) return false;

      for (const item of pending) {
        const attachHeader =
          item.attachments && item.attachments.length > 0
            ? `[Attached files: ${item.attachments.map((a) => a.path).join(", ")}]\n`
            : "";
        const fullContent = `${attachHeader}${item.prompt.trim()}`;
        if (detectSkillCreationIntent(item.prompt)) {
          session.skillAuthoringActive = true;
        }
        session.latestUserPrompt = fullContent;
        session.middleMessages.push({
          role: "user",
          content: `[User Interjection — Mid-Run Steering]\n${fullContent}`,
          timestamp: item.createdAt || Date.now(),
        });

        interjectionSeq += 1;
        const nextRunId = `${runId}-int-${interjectionSeq}`;
        activeRunId = nextRunId;
        onRunIdChanged?.(nextRunId);

        if (emitToUi) {
          hooks.emit({
            runId: nextRunId,
            conversationId: session.id,
            type: "interjection_absorbed",
            interjectionId: item.id,
            prompt: item.prompt,
            attachments: item.attachments ?? [],
            continuationRunId: nextRunId,
          });
        }
      }

      consecutivePlanNudges = 0;
      activePlanContinuityMode = "interjection";
      activeInterjectionCue =
        "[Mid-Run User Interjection Active] The user just interjected mid-run with new guidance above. " +
        "Chain seamlessly from all prior findings and completed work in this session, then YOU decide the Current Plan direction right now: " +
        "continue & update steps (`plan.update`/`add`/`remove`), replace the plan (`plan.set`), or clear it (`plan.clear`) if no longer needed.";
      this.sanitizeSessionHistory(session);
      this.sessionStore.update(session);

      if (emitToUi) {
        hooks.emit({
          ...currentBase(),
          type: "focus_updated",
          focus: isZh
            ? "已收到插队引导，正在串联上下文并调整计划..."
            : "Interjection received — chaining context & re-evaluating plan...",
        });
      }
      return true;
    };

    for (let iter = 0; !ctrl.signal.aborted; iter++) {
      // Re-resolve ONLY THIS session's own model if it was explicitly changed for this session;
      // changes in other sessions or global defaults NEVER mutate this running session.
      const iterConfig: ResolvedLlmConfig =
        session.role === "primary" &&
        session.lastRunConfig?.providerId &&
        session.lastRunConfig?.model
          ? this.configStore.resolveLlmConfig({
              providerId: session.lastRunConfig.providerId,
              modelId: session.lastRunConfig.model,
            }) ?? config
          : config;

      // Drain any async callbacks queued specifically for THIS session while it was running
      const queuedCallbacks = this.sessionStore.drainCallbacks(session.id);
      if (queuedCallbacks.length > 0) {
        session.middleMessages.push({
          role: "user",
          content: formatCallbacksForContext(queuedCallbacks),
          timestamp: Date.now(),
        });
        this.sanitizeSessionHistory(session);
        this.sessionStore.update(session);
      }

      // Absorb any mid-run user interjections right at this protocol-safe turn boundary
      absorbPendingInterjections();

      // Build the loop-injected prompt spliced immediately AFTER the tail-anchored fixed modules
      const loopPromptParts: string[] = [];
      if (iter === 0 && resumeNote) {
        loopPromptParts.push(resumeNote);
      }
      if (activeInterjectionCue) {
        loopPromptParts.push(activeInterjectionCue);
        activeInterjectionCue = null;
      }
      const planTriggerRounds = mode === "planning" ? 2 : mode === "auto" ? 4 : Infinity;
      if (
        session.role === "primary" &&
        !planReminderSent &&
        session.currentPlan.length === 0 &&
        toolRoundsThisTurn >= planTriggerRounds
      ) {
        planReminderSent = true;
        loopPromptParts.push(
          '[Plan Reminder] You are now in a multi-step investigation/execution on this turn without an active plan. ' +
            'If more work remains, call `plan({ action: "set", steps: [...] })` (3-6 concise steps, marking the active step `in_progress`) alongside your next tool call so goals stay pinned across compaction and restarts. ' +
            "Skip `plan` only if you are ready to give the final answer right now."
        );
      } else if (iter > 0 && loopPromptParts.length === 0) {
        loopPromptParts.push(
          `[Loop Step #${iter + 1}] Continue advancing the Original User Request & Current Plan above based on the latest tool result.`
        );
      }
      const loopPrompt = loopPromptParts.join("\n\n") || undefined;

      // 1. Compile context (static identity prefix + middle history + tail-pinned core modules + live in-flight tasks + loopPrompt)
      const inFlightTasks = this.taskManager.listRunningTasks(session.id).map((tk) => ({
        id: tk.id,
        kind: tk.kind,
        label: tk.label,
        durationMs: tk.durationMs,
        subagentSessionId: tk.subagentSessionId,
      }));
      let compiled = this.contextManager.compile(session, iterConfig, CORE_TOOL_SCHEMAS, {
        mode,
        iter,
        previousUnfinishedPlan,
        planContinuityMode: activePlanContinuityMode,
        loopPrompt,
        inFlightTasks,
      });
      if (emitToUi) {
        hooks.emit({ ...currentBase(), type: "context_updated", breakdown: compiled.breakdown });
      }

      // 2. Auto-compact middle history via LLM when crossing user-configured context budget
      //    (with a 2-iteration cooldown so pinned modules near the budget never trigger an infinite loop)
      if (iter - lastCompactionIter >= 2 && this.contextManager.needsCompaction(compiled, iterConfig)) {
        const compactToolId = `${activeRunId}-compact-${iter}`;
        if (emitToUi) {
          hooks.emit({
            ...currentBase(),
            type: "focus_updated",
            focus: isZh
              ? "上下文接近上限，正在压缩中间历史（保留 5 大核心模块）"
              : "Compacting middle history via LLM (5 core modules pinned)",
          });
          hooks.emit({
            ...currentBase(),
            type: "tool_started",
            toolCallId: compactToolId,
            name: "context_compact",
            category: "mcp",
            summary: isZh
              ? `压缩中间上下文（阈值 ${Math.round(iterConfig.compactionThreshold * 100)}%）`
              : "Compact middle history",
            input: {
              beforeTokens: compiled.breakdown.totalTokens,
              contextWindowTokens: iterConfig.contextWindowTokens,
            },
          });
        }

        const cStart = Date.now();
        lastCompactionIter = iter;
        try {
          const cRes = await this.contextManager.compactMiddleHistory(
            session,
            iterConfig,
            CORE_TOOL_SCHEMAS,
            (sys, usr) => callLlmTextOnly(iterConfig, sys, usr, ctrl.signal),
            {
              keepTailMessages: 2,
              shouldCommit: () =>
                !ctrl.signal.aborted &&
                this.isLatestRunForSession(session.id, runId, ctrl) &&
                Boolean(this.sessionStore.get(session.id)),
            }
          );
          if (this.isLatestRunForSession(session.id, runId, ctrl)) {
            this.sessionStore.update(session);
          }

          if (emitToUi) {
            hooks.emit({
              ...currentBase(),
              type: "tool_completed",
              toolCallId: compactToolId,
              status: "success",
              output: cRes.compacted
                ? `${cRes.beforeTokens} -> ${cRes.afterTokens} tokens (summarized ${cRes.summarizedCount} middle messages; 5 pinned core modules preserved)`
                : "Compaction skipped (no compressible middle turns or empty summary)",
              durationMs: Date.now() - cStart,
            });
          }
        } catch (compactErr) {
          if (emitToUi) {
            hooks.emit({
              ...currentBase(),
              type: "tool_completed",
              toolCallId: compactToolId,
              status: "error",
              output: compactErr instanceof Error ? compactErr.message : String(compactErr),
              durationMs: Date.now() - cStart,
            });
          }
          if (ctrl.signal.aborted || !this.isLatestRunForSession(session.id, runId, ctrl)) {
            break;
          }
        }

        if (ctrl.signal.aborted || !this.isLatestRunForSession(session.id, runId, ctrl)) {
          break;
        }

        compiled = this.contextManager.compile(session, iterConfig, CORE_TOOL_SCHEMAS, {
          mode,
          iter,
          previousUnfinishedPlan,
          planContinuityMode: activePlanContinuityMode,
          loopPrompt,
          inFlightTasks: this.taskManager.listRunningTasks(session.id).map((tk) => ({
            id: tk.id,
            kind: tk.kind,
            label: tk.label,
            durationMs: tk.durationMs,
            subagentSessionId: tk.subagentSessionId,
          })),
        });
        if (emitToUi) {
          hooks.emit({ ...currentBase(), type: "context_updated", breakdown: compiled.breakdown });
        }
      }

      // 3. Stream LLM response
      if (emitToUi) {
        hooks.emit({
          ...currentBase(),
          type: "focus_updated",
          focus:
            iter === 0
              ? isZh
                ? "正在思考与规划..."
                : "Reasoning..."
              : isZh
                ? `Agent Loop 第 ${iter + 1} 轮推理...`
                : `Agent Loop iteration ${iter + 1}...`,
        });
      }

      const thinkBlockId = `${activeRunId}-think-${iter}`;
      const textBlockId = `${activeRunId}-text-${iter}`;
      const thinkStart = Date.now();
      let sawThinking = false;

      const response = await callLlm(
        iterConfig,
        compiled.systemPrompt,
        compiled.messages,
        compiled.tools,
        ctrl.signal,
        emitToUi
          ? {
              onThinkingDelta: (delta) => {
                sawThinking = true;
                hooks.emit({
                  ...currentBase(),
                  type: "thinking_delta",
                  blockId: thinkBlockId,
                  delta,
                });
              },
              onTextDelta: (delta) => {
                if (sawThinking) {
                  sawThinking = false;
                  hooks.emit({
                    ...currentBase(),
                    type: "thinking_done",
                    blockId: thinkBlockId,
                    durationMs: Date.now() - thinkStart,
                  });
                }
                hooks.emit({
                  ...currentBase(),
                  type: "text_delta",
                  blockId: textBlockId,
                  delta,
                });
              },
            }
          : undefined
      );

      if (emitToUi && sawThinking) {
        hooks.emit({
          ...currentBase(),
          type: "thinking_done",
          blockId: thinkBlockId,
          durationMs: Date.now() - thinkStart,
        });
      }

      // If user clicked Stop (or a newer run superseded this one) while streaming finished,
      // exit cleanly without committing partial/unexecuted toolCalls into session history.
      if (ctrl.signal.aborted || !this.isLatestRunForSession(session.id, runId, ctrl)) {
        break;
      }

      if (response.text) {
        lastAssistantText = response.text;
      }

      session.middleMessages.push({
        role: "assistant",
        content: response.text,
        thinking: response.thinking || undefined,
        anthropicThinkingBlocks: response.anthropicThinkingBlocks,
        geminiThoughtSignature: response.geminiThoughtSignature,
        toolCalls: response.toolCalls.length > 0 ? response.toolCalls : undefined,
        timestamp: Date.now(),
      });
      this.sessionStore.update(session);

      // 4. If no tool calls, check for empty reply (e.g., thinking exhausted max_tokens),
      //    pending interjections, late callbacks, or unfinished plan steps
      if (response.toolCalls.length === 0) {
        if (absorbPendingInterjections()) {
          continue;
        }

        const lateCallbacks = this.sessionStore.drainCallbacks(session.id);
        if (lateCallbacks.length > 0) {
          consecutivePlanNudges = 0;
          session.middleMessages.push({
            role: "user",
            content: formatCallbacksForContext(lateCallbacks),
            timestamp: Date.now(),
            synthetic: true,
          });
          this.sessionStore.update(session);
          continue;
        }

        if (!response.text.trim()) {
          if (emptyReplyRetries < 1) {
            emptyReplyRetries += 1;
            session.middleMessages.push({
              role: "user",
              content:
                "[Continue] Your previous response contained no visible answer text or tool calls (for example, reasoning may have exhausted max output tokens). Output your concise response or invoke the next tool now.",
              timestamp: Date.now(),
              synthetic: true,
            });
            this.sessionStore.update(session);
            continue;
          }
          if (emitToUi) {
            const notice = isZh
              ? "模型本次未返回正文输出（可能思考长度已占满最大输出上限，可在设置中调大「最大输出」或调低思考强度后重试）。"
              : "Model returned an empty response (reasoning may have exhausted max output tokens; try increasing Max Output Tokens or lowering thinking effort).";
            lastAssistantText = notice;
            hooks.emit({
              ...currentBase(),
              type: "text_delta",
              blockId: `${activeRunId}-empty-notice-${iter}`,
              delta: notice,
            });
          }
          return { finalText: lastAssistantText, activeRunId };
        }
        emptyReplyRetries = 0;

        // Plan Completion Gate: do NOT let the model silently abandon pending/in_progress plan steps
        // unless:
        // - `plan` tool is unavailable to this session (e.g. a restricted subagent), OR
        // - background tasks are actively running (yielding for async callbacks), OR
        // - this is a fresh follow-up turn (`new_turn`) where the user sent a brief 1-turn message
        //   (e.g. "你好" or a quick question) and the agent answered directly without launching tools, OR
        // - it already confirmed it is blocked on user input after consecutive nudges.
        const hasPlanTool = compiled.tools.some((t) => t.name === "plan");
        const unfinishedSteps = session.currentPlan.filter(
          (s) => s.status === "pending" || s.status === "in_progress"
        );
        const hasRunningBgTasks = this.taskManager.listRunningTasks(session.id).length > 0;
        const isDirectFollowUpReply =
          activePlanContinuityMode === "new_turn" &&
          toolRoundsThisTurn === 0 &&
          !resumeNote &&
          response.text.trim().length > 0;
        if (
          hasPlanTool &&
          unfinishedSteps.length > 0 &&
          !hasRunningBgTasks &&
          !isDirectFollowUpReply &&
          consecutivePlanNudges < 2
        ) {
          consecutivePlanNudges += 1;
          const remainingLines = unfinishedSteps
            .map((s) => `- ${s.id} [${s.status}]: ${s.title}`)
            .join("\n");
          if (emitToUi) {
            hooks.emit({
              ...currentBase(),
              type: "focus_updated",
              focus: isZh
                ? `计划尚有 ${unfinishedSteps.length} 项未完成步骤，正在继续按计划推进...`
                : `${unfinishedSteps.length} plan step(s) still unfinished — continuing...`,
            });
          }
          session.middleMessages.push({
            role: "user",
            content: [
              `[Plan Gate] ${unfinishedSteps.length}/${session.currentPlan.length} step(s) in your Current Plan are still unfinished:`,
              remainingLines,
              "",
              "Do NOT stop prematurely while plan steps remain pending/in_progress. Choose one now:",
              "1. Continue executing the next unfinished step (mark it `in_progress` -> `done` via `plan`).",
              "2. If a step was already completed earlier, or scope genuinely changed, explicitly reconcile the plan via `plan` (`update` with batch `updates` -> `done`/`skipped`, `remove`, `set`, or `clear`) BEFORE writing your final response.",
              "Only reply without tool calls if you are genuinely blocked waiting for user input/decision.",
            ].join("\n"),
            timestamp: Date.now(),
            synthetic: true,
          });
          this.sessionStore.update(session);
          continue;
        }

        return { finalText: lastAssistantText, activeRunId };
      }

      consecutivePlanNudges = 0;
      emptyReplyRetries = 0;
      toolRoundsThisTurn += 1;

      // 5. Execute requested core tools (running parallel-safe exec / subagent / MCP / read batches concurrently!)
      const isParallelSafeTool = (tc: (typeof response.toolCalls)[number]): boolean => {
        if (this.mcpManager?.resolveNativeTool(tc.name)) return true;
        const act = String(tc.args?.action || "").toLowerCase();
        if (tc.name === "exec") return act !== "kill";
        if (tc.name === "subagent") return act !== "cancel";
        if (tc.name === "wait" || tc.name === "session") return true;
        if (tc.name === "mcp") return act === "servers" || act === "list_tools" || act === "call";
        if (tc.name === "skill") return act === "list" || act === "read";
        if (tc.name === "fs") return act === "list" || act === "read" || act === "search";
        return false;
      };

      const runOneTool = async (tc: (typeof response.toolCalls)[number]) => {
        const nativeMcpRef = this.mcpManager?.resolveNativeTool(tc.name) ?? null;
        const uiToolId = `${activeRunId}-tc-${iter}-${tc.id}`;
        const initialCategory = nativeMcpRef
          ? "mcp"
          : tc.name === "browser"
            ? "web"
            : tc.name === "fs"
              ? "file"
              : tc.name === "exec" || tc.name === "computer"
                ? "terminal"
                : tc.name === "session"
                  ? "search"
                  : "mcp";

        if (emitToUi) {
          hooks.emit({
            ...currentBase(),
            type: "tool_started",
            toolCallId: uiToolId,
            name: nativeMcpRef ? `${nativeMcpRef.serverName}/${nativeMcpRef.toolName}` : tc.name,
            category: initialCategory,
            summary: nativeMcpRef
              ? `MCP ${nativeMcpRef.serverName} / ${nativeMcpRef.toolName}`
              : `${tc.name}${tc.args.action ? `.${String(tc.args.action)}` : ""}`,
            input: tc.args,
          });
        }

        // Reject malformed tool-call JSON cleanly back to the model instead of invoking with `{}`
        if (tc.parseError) {
          const errOut = `Invalid JSON arguments for tool "${tc.name}": ${tc.parseError}. Please re-call with valid JSON object arguments.`;
          if (emitToUi) {
            hooks.emit({
              ...currentBase(),
              type: "tool_completed",
              toolCallId: uiToolId,
              status: "error",
              output: errOut,
              durationMs: 0,
            });
          }
          return {
            tc,
            execResult: {
              ok: false,
              category: initialCategory,
              summary: `${tc.name} (invalid JSON)`,
              output: errOut,
            },
          };
        }

        // Enforce `session.pinnedOverrides.allowedTools` (and max-depth subagent restrictions) at execution time
        if (!compiled.tools.some((t) => t.name === tc.name)) {
          const errOut = `Tool "${tc.name}" is not allowed in this session's permitted tool scope.`;
          if (emitToUi) {
            hooks.emit({
              ...currentBase(),
              type: "tool_completed",
              toolCallId: uiToolId,
              status: "error",
              output: errOut,
              durationMs: 0,
            });
          }
          return {
            tc,
            execResult: {
              ok: false,
              category: initialCategory,
              summary: `${tc.name} (disallowed)`,
              output: errOut,
            },
          };
        }

        const tStart = Date.now();
        const toolPromise = executeCoreTool(tc.name, tc.args, {
          session,
          workspacePath: session.workspacePath,
          mode,
          autoApprove: iterConfig.autoApprove,
          fullAccess: iterConfig.fullAccess,
          signal: ctrl.signal,
          browserEngine: this.browserEngine,
          skillStore: this.skillStore,
          sessionStore: this.sessionStore,
          taskManager: this.taskManager,
          mcpManager: this.mcpManager,
          spawnSubagent: (spawnParams) =>
            this.spawnSubagentForParent(
              session,
              iterConfig,
              mode,
              isZh,
              ctrl.signal,
              hooks,
              spawnParams
            ),
          requestApproval: (info) =>
            hooks.requestApproval({
              runId: activeRunId,
              conversationId: session.id,
              signal: ctrl.signal,
              ...info,
            }),
          onPlanUpdated: (steps: PlanStep[]) => {
            activePlanContinuityMode = undefined;
            if (emitToUi) {
              hooks.emit({
                ...currentBase(),
                type: "steps_updated",
                blockId: `${activeRunId}-plan`,
                steps,
              });
            }
          },
          onSkillsChanged: hooks.onSkillsChanged,
          onOutputDelta: emitToUi
            ? (liveOutput: string) => {
                hooks.emit({
                  ...currentBase(),
                  type: "tool_output_delta",
                  toolCallId: uiToolId,
                  output: liveOutput,
                });
              }
            : undefined,
        });

        // Race against abort signal so even non-abortable tools stop immediately on user Cancel
        const execResult = await new Promise<Awaited<typeof toolPromise>>((resolve) => {
          let done = false;
          const onAbort = () => {
            if (done) return;
            done = true;
            resolve({
              ok: false,
              category: initialCategory,
              summary: isZh ? `已手动停止 ${tc.name}` : `Cancelled ${tc.name}`,
              output: isZh ? "用户已手动停止当前任务。" : "Stopped by user.",
            });
          };
          if (ctrl.signal.aborted) {
            onAbort();
            return;
          }
          ctrl.signal.addEventListener("abort", onAbort, { once: true });
          void toolPromise.then((res) => {
            if (done) return;
            done = true;
            ctrl.signal.removeEventListener("abort", onAbort);
            resolve(res);
          });
        });

        if (emitToUi) {
          hooks.emit({
            ...currentBase(),
            type: "tool_completed",
            toolCallId: uiToolId,
            status: execResult.ok ? "success" : "error",
            output: execResult.output,
            durationMs: Date.now() - tStart,
            diff: execResult.diff,
          });
        }

        return { tc, execResult };
      };

      // Partition tool calls into sequential steps and concurrent parallel batches
      type ToolBatch = { parallel: boolean; items: typeof response.toolCalls };
      const batches: ToolBatch[] = [];
      for (const tc of response.toolCalls) {
        const canParallel = isParallelSafeTool(tc);
        const lastBatch = batches[batches.length - 1];
        if (canParallel && lastBatch && lastBatch.parallel) {
          lastBatch.items.push(tc);
        } else {
          batches.push({ parallel: canParallel, items: [tc] });
        }
      }

      try {
        for (const batch of batches) {
          if (ctrl.signal.aborted) break;

          if (emitToUi) {
            if (batch.items.length > 1) {
              hooks.emit({
                ...currentBase(),
                type: "focus_updated",
                focus: isZh
                  ? `正在并发执行 ${batch.items.length} 项任务...`
                  : `Running ${batch.items.length} tasks in parallel...`,
              });
            } else {
              const tc = batch.items[0];
              const nativeMcpRef = this.mcpManager?.resolveNativeTool(tc.name) ?? null;
              hooks.emit({
                ...currentBase(),
                type: "focus_updated",
                focus: nativeMcpRef
                  ? isZh
                    ? `正在原生调用 MCP ${nativeMcpRef.serverName}/${nativeMcpRef.toolName}...`
                    : `Calling MCP ${nativeMcpRef.serverName}/${nativeMcpRef.toolName}...`
                  : isZh
                    ? `正在调用 ${tc.name}...`
                    : `Running ${tc.name}...`,
              });
            }
          }

          const results = batch.parallel && batch.items.length > 1
            ? await Promise.all(batch.items.map((tc) => runOneTool(tc)))
            : [await runOneTool(batch.items[0])];

          if (ctrl.signal.aborted) break;
          if (!this.isLatestRunForSession(session.id, runId, ctrl)) break;

          for (const { tc, execResult } of results) {
            session.middleMessages.push({
              role: "tool",
              toolCallId: tc.id,
              toolName: tc.name,
              content: execResult.output || "(empty output)",
              timestamp: Date.now(),
            });
          }
          this.sessionStore.update(session);
        }
      } finally {
        // CRITICAL: Even if the user clicked Stop mid-batch, process is shutting down, or a tool
        // threw an exception, NEVER leave `response.toolCalls` with missing `role: "tool"` replies!
        if (this.isLatestRunForSession(session.id, runId, ctrl)) {
          const stopNote = this.shuttingDown
            ? "[Interrupted by process shutdown before tool completed.]"
            : ctrl.signal.aborted
              ? "[Stopped by user before tool completed.]"
              : "[Tool execution did not return a result.]";
          if (this.sanitizeSessionHistory(session, stopNote)) {
            this.sessionStore.update(session);
          }
        }
      }
    }

    return { finalText: lastAssistantText, activeRunId };
  }
}
