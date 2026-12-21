import { app, type BrowserWindow } from "electron";
import path from "node:path";
import {
  AgentLoopEngine,
  formatCallbacksForContext,
  type AgentLoopRunInput,
} from "./agent/agentLoop";
import { ConfigStore } from "./agent/configStore";
import { CORE_TOOL_SCHEMAS } from "./agent/coreTools";
import { McpManager, type McpServerRecord, type McpServerStatus } from "./agent/mcpManager";
import { fetchProviderModels } from "./agent/providerFetcher";
import { SessionStore } from "./agent/sessionStore";
import { SKILL_LAYER1_THRESHOLD, SkillStore } from "./agent/skillStore";
import { TaskManager } from "./agent/taskManager";
import { UsageStore } from "./agent/usageStore";
import type {
  AgentConfig,
  BillingSettings,
  CallbackEnvelope,
  ConfiguredModel,
  FetchModelsResult,
  LlmProvider,
  ModelPricingRule,
  ProviderConfig,
  SkillRecord,
  UsageSnapshot,
  UsageTimeRange,
} from "./agent/types";
import type { BrowserEngine } from "./browserEngine";

export const AGENT_EVENT_CHANNEL = "agent://event";
export const SKILLS_CHANGED_CHANNEL = "agent://skills-changed";
export const MCP_CHANGED_CHANNEL = "agent://mcp-changed";
export const TASKS_CHANGED_CHANNEL = "agent://tasks-changed";
export const RESUMABLE_CHANGED_CHANNEL = "agent://resumable-changed";
export const USAGE_CHANGED_CHANNEL = "agent://usage-changed";

export type AgentRunRequest = AgentLoopRunInput;

/**
 * Electron Main Process Agent Bridge hosting:
 * - Real AgentLoopEngine (with 5 pinned core modules & LLM compaction)
 * - Progressive-disclosure 3-layer SkillStore
 * - Cross-session SessionStore (primary + subagent hierarchy)
 * - TaskManager with session-scoped async callbacks & blocking `wait`
 */
export class AgentBridge {
  private mainWindow: BrowserWindow;
  private configStore: ConfigStore;
  private skillStore: SkillStore;
  private sessionStore: SessionStore;
  private taskManager: TaskManager;
  private mcpManager: McpManager;
  private usageStore: UsageStore;
  private loopEngine: AgentLoopEngine;
  private activeUsageRange: UsageTimeRange = "30d";
  private autoResumeTriggered = false;
  private disposed = false;
  private shuttingDown = false;
  private reconnect: {
    activeRuns: ReturnType<AgentLoopEngine["listActiveRuns"]>;
    events: Record<string, unknown>[];
  } | null = null;
  private pendingApprovals = new Map<
    string,
    {
      runId: string;
      conversationId: string;
      parentConversationId?: string;
      event: Record<string, unknown>;
      resolve: (decision: "approved" | "rejected") => void;
    }
  >();

  constructor(mainWindow: BrowserWindow, browserEngine: BrowserEngine, selectedFiles?: ReadonlySet<string>) {
    this.mainWindow = mainWindow;
    const storageDir = path.join(app.getPath("userData"), "zero-agent-data");
    this.configStore = new ConfigStore(storageDir);
    this.skillStore = new SkillStore(storageDir);
    this.sessionStore = new SessionStore(storageDir);
    // Any session still marked `running` on cold boot came from an unexpected crash/kill -> mark `interrupted`
    // (strictly leaving `paused` / `user_paused` sessions untouched!)
    this.sessionStore.markRunningAsInterrupted();
    this.taskManager = new TaskManager((envelope) => this.handleAsyncCallback(envelope));
    this.taskManager.onChange(() => this.notifyTasksChanged());
    this.mcpManager = new McpManager(storageDir);
    this.mcpManager.onChange(() => this.notifyMcpChanged());
    this.usageStore = new UsageStore(storageDir);
    this.usageStore.onChange(() => this.notifyUsageChanged());
    // Best-effort auto-connect enabled MCP servers in background so native tools are ready immediately
    void this.mcpManager.connectAllEnabled();
    this.loopEngine = new AgentLoopEngine({
      configStore: this.configStore,
      skillStore: this.skillStore,
      sessionStore: this.sessionStore,
      browserEngine,
      taskManager: this.taskManager,
      mcpManager: this.mcpManager,
      usageStore: this.usageStore,
      pastedImagesDir: path.join(storageDir, "pasted-images"),
      selectedFiles,
    });

    // Reload replaces the renderer without stopping its agent. Keep events
    // from the navigation boundary until the new UI has subscribed.
    this.mainWindow.webContents.on("did-start-navigation", (details) => {
      if (details.isMainFrame && !details.isSameDocument) {
        this.reconnect ??= { activeRuns: this.listActiveRuns(), events: [] };
      }
    });
    this.mainWindow.webContents.on("render-process-gone", () => {
      this.rejectAllPendingApprovals();
    });
  }

  private rejectAllPendingApprovals() {
    for (const [id, item] of this.pendingApprovals.entries()) {
      this.pendingApprovals.delete(id);
      item.resolve("rejected");
    }
  }

  prepareShutdown() {
    this.shuttingDown = true;
    this.rejectAllPendingApprovals();
    this.loopEngine.prepareShutdown();
    this.usageStore.flushSync();
  }

  dispose() {
    if (this.disposed) return;
    this.disposed = true;
    this.rejectAllPendingApprovals();
    this.loopEngine.prepareShutdown();
    this.usageStore.flushSync();
    this.taskManager.disposeAll();
    this.mcpManager.disposeAll();
  }

  private emit(payload: Record<string, unknown>) {
    if (this.disposed || this.mainWindow.isDestroyed()) return;
    const event: Record<string, unknown> = { timestamp: Date.now(), ...payload };
    if (this.reconnect) {
      // Pending approvals are replayed from the authoritative map on attach.
      if (event.type === "approval_requested") return;
      const events = this.reconnect.events;
      const last = events.at(-1);
      if (last && event.type === last.type && event.runId === last.runId &&
          event.conversationId === last.conversationId) {
        if ((event.type === "text_delta" || event.type === "thinking_delta") &&
            event.blockId === last.blockId) {
          last.delta = String(last.delta) + String(event.delta);
          return;
        }
        if (event.type === "tool_output_delta" && event.toolCallId === last.toolCallId) {
          events.pop(); // Tool output is a complete snapshot.
        }
      }
      events.push(event);
      if (events.length > 4096) events.shift();
      return;
    }
    this.mainWindow.webContents.send(AGENT_EVENT_CHANNEL, event);
  }

  attachRenderer() {
    const snapshot = this.reconnect ?? { activeRuns: this.listActiveRuns(), events: [] };
    this.reconnect = null;
    return {
      activeRuns: snapshot.activeRuns,
      events: [...snapshot.events, ...Array.from(this.pendingApprovals.values(), item => item.event)],
    };
  }

  private notifySkillsChanged() {
    if (this.disposed || this.mainWindow.isDestroyed()) return;
    this.mainWindow.webContents.send(SKILLS_CHANGED_CHANNEL, this.getSkillsSnapshot());
  }

  private notifyMcpChanged() {
    if (this.disposed || this.mainWindow.isDestroyed()) return;
    this.mainWindow.webContents.send(MCP_CHANGED_CHANNEL, this.mcpManager.listServers());
  }

  private notifyTasksChanged() {
    if (this.disposed || this.mainWindow.isDestroyed()) return;
    this.mainWindow.webContents.send(TASKS_CHANGED_CHANNEL, this.taskManager.listRunningTasks());
  }

  private notifyResumableChanged() {
    if (this.disposed || this.mainWindow.isDestroyed()) return;
    this.mainWindow.webContents.send(
      RESUMABLE_CHANGED_CHANNEL,
      this.listResumableSessions()
    );
  }

  private notifyUsageChanged() {
    if (this.disposed || this.mainWindow.isDestroyed()) return;
    this.mainWindow.webContents.send(
      USAGE_CHANGED_CHANNEL,
      this.usageStore.getSnapshot(this.activeUsageRange)
    );
  }

  // --- Billing, Traffic & Usage Statistics ---
  getUsageSnapshot(range?: UsageTimeRange): UsageSnapshot {
    if (range) this.activeUsageRange = range;
    return this.usageStore.getSnapshot(this.activeUsageRange);
  }

  updateBillingSettings(patch: Partial<BillingSettings>): UsageSnapshot {
    this.usageStore.updateBillingSettings(patch);
    return this.usageStore.getSnapshot(this.activeUsageRange);
  }

  upsertModelPricing(rule: ModelPricingRule): UsageSnapshot {
    this.usageStore.upsertModelPricing(rule);
    return this.usageStore.getSnapshot(this.activeUsageRange);
  }

  deleteModelPricing(modelPattern: string): UsageSnapshot {
    this.usageStore.deleteModelPricing(modelPattern);
    return this.usageStore.getSnapshot(this.activeUsageRange);
  }

  clearUsage(conversationId?: string): UsageSnapshot {
    this.usageStore.clear(conversationId);
    return this.usageStore.getSnapshot(this.activeUsageRange);
  }

  exportUsage(format: "json" | "csv", range?: UsageTimeRange): string {
    return this.usageStore.exportReport(format, range ?? this.activeUsageRange);
  }

  listResumableSessions() {
    return this.sessionStore
      .listResumableSessions()
      .filter((s) => !this.loopEngine.isSessionRunning(s.id));
  }

  listActiveRuns() {
    return this.loopEngine.listActiveRuns();
  }

  deleteSession(conversationId: string): { deletedIds: string[] } {
    this.cancelSession(conversationId);
    const deletedIds = this.sessionStore.deleteSession(conversationId);
    this.notifyTasksChanged();
    this.notifyResumableChanged();
    return { deletedIds };
  }

  private createHooks() {
    return {
      emit: (ev: Record<string, unknown>) => this.emit(ev),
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
      }) => {
        if (this.disposed || this.mainWindow.isDestroyed() || info.signal?.aborted) {
          return Promise.resolve<"rejected">("rejected");
        }
        if (this.configStore.getConfig().autoApprove) {
          return Promise.resolve<"approved">("approved");
        }
        return new Promise<"approved" | "rejected">((resolve) => {
          const approvalId = `appr-${Date.now().toString(36)}-${Math.random()
            .toString(36)
            .slice(2, 6)}`;
          let settled = false;
          const finish = (decision: "approved" | "rejected") => {
            if (settled) return;
            settled = true;
            info.signal?.removeEventListener("abort", onAbort);
            this.pendingApprovals.delete(approvalId);
            resolve(decision);
          };
          const onAbort = () => finish("rejected");
          info.signal?.addEventListener("abort", onAbort, { once: true });

          const event = {
            timestamp: Date.now(),
            runId: info.runId,
            conversationId: info.conversationId,
            type: "approval_requested",
            approvalId,
            title: info.title,
            description: info.description,
            command: info.command,
            risk: info.risk,
            ...(info.isSubagentEvent
              ? {
                  isSubagentEvent: true,
                  parentConversationId: info.parentConversationId,
                  subagentSessionId: info.subagentSessionId,
                  subagentTitle: info.subagentTitle,
                }
              : {}),
          };
          this.pendingApprovals.set(approvalId, {
            runId: info.runId,
            conversationId: info.conversationId,
            parentConversationId: info.parentConversationId,
            resolve: finish,
            event,
          });
          this.emit(event);
        });
      },
      onSkillsChanged: () => this.notifySkillsChanged(),
      onSessionStateChanged: () => this.notifyResumableChanged(),
      onRunFinalized: (sessionId: string) => this.flushPendingCallbacksIfIdle(sessionId),
    };
  }

  resumeSession(
    conversationId: string,
    reason: "user_resume" | "auto_restart" = "user_resume",
    overrides?: {
      mode?: string;
      providerId?: string;
      model?: string;
      locale?: "zh-CN" | "en-US";
    }
  ): { started: boolean; runId?: string } {
    if (this.disposed || this.loopEngine.isSessionRunning(conversationId)) {
      return { started: false };
    }
    const sess = this.sessionStore.get(conversationId);
    if (!sess || !this.sessionStore.listResumableSessions().some(item => item.id === conversationId)) {
      return { started: false };
    }
    const runId = `run-res-${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 5)}`;
    void this.loopEngine
      .resumeFromSnapshot(
        {
          runId,
          conversationId,
          reason,
          mode: overrides?.mode,
          providerId: overrides?.providerId,
          model: overrides?.model,
          locale: overrides?.locale,
        },
        this.createHooks()
      )
      .catch((err) => {
        console.error("[Zero AgentBridge] resumeFromSnapshot failed:", err);
      });
    return { started: true, runId };
  }

  /**
   * Called once by the renderer right after event listeners are attached.
   * Automatically resumes ONLY sessions interrupted by process shutdown (`canAutoResume === true`).
   * User-paused sessions (`stopReason === "user_paused"`) are NEVER auto-resumed.
   */
  triggerAutoResume(): {
    autoResumedIds: string[];
    resumable: ReturnType<SessionStore["listResumableSessions"]>;
  } {
    if (this.disposed) {
      return { autoResumedIds: [], resumable: [] };
    }
    const resumable = this.listResumableSessions();
    if (this.autoResumeTriggered) {
      return { autoResumedIds: [], resumable };
    }
    this.autoResumeTriggered = true;

    const autoResumedIds: string[] = [];
    for (const s of resumable) {
      if (!s.canAutoResume) continue; // Strict rule: NEVER auto-resume user_paused sessions!
      const r = this.resumeSession(s.id, "auto_restart");
      if (r.started) autoResumedIds.push(s.id);
    }
    return {
      autoResumedIds,
      resumable: this.listResumableSessions(),
    };
  }

  listRunningTasks(conversationId?: string) {
    return this.taskManager.listRunningTasks(conversationId);
  }

  cancelTask(taskId: string): boolean {
    const task = this.taskManager.getTask(taskId);
    if (task?.subagentSessionId) {
      for (const [id, item] of this.pendingApprovals.entries()) {
        if (
          item.conversationId === task.subagentSessionId ||
          item.parentConversationId === task.subagentSessionId
        ) {
          this.pendingApprovals.delete(id);
          item.resolve("rejected");
        }
      }
    }
    const cancelled = this.taskManager.cancelTask(taskId);
    // A crash before the next debounced save must not revive a worker
    // that the user explicitly stopped from the activity card.
    if (cancelled && task?.kind === "subagent") this.sessionStore.flushSync();
    return cancelled;
  }

  cancelSession(conversationId: string, runId?: string) {
    // Reject approvals belonging to this conversation OR any of its child subagents
    for (const [id, item] of this.pendingApprovals.entries()) {
      if (
        item.conversationId === conversationId ||
        item.parentConversationId === conversationId
      ) {
        this.pendingApprovals.delete(id);
        item.resolve("rejected");
      }
    }
    const res = this.loopEngine.cancelSession(conversationId, runId);
    this.notifyTasksChanged();
    this.notifyResumableChanged();
    return res;
  }

  /**
   * Injects a mid-run user interjection directly into a live running session
   * (maintaining 100% context continuity & letting the agent decide Plan direction).
   * If the session just finished right before the IPC arrived, returns `mode: "run_now"`
   * so the renderer dispatches it immediately as a fresh turn without dropping it.
   */
  interjectSession(
    conversationId: string,
    payload: {
      id: string;
      prompt: string;
      attachments?: Array<{ id?: string; name: string; path: string; kind: string; mimeType?: string }>;
    }
  ): { ok: boolean; mode: "interjected" | "run_now" } {
    if (this.loopEngine.isSessionRunning(conversationId)) {
      this.sessionStore.enqueueInterjection(conversationId, {
        id: payload.id,
        prompt: payload.prompt,
        attachments: payload.attachments,
        createdAt: Date.now(),
      });
      this.loopEngine.notifySessionInterjection(conversationId);
      return { ok: true, mode: "interjected" };
    }
    return { ok: true, mode: "run_now" };
  }

  cancelInterjection(
    conversationId: string,
    interjectionId: string
  ): { ok: boolean; removed: boolean } {
    const removed = this.sessionStore.removeInterjection(conversationId, interjectionId);
    return { ok: true, removed };
  }

  /**
   * Defense-in-depth drain invoked right after a session unregisters its active run:
   * if any async subagent/task callback slipped into `pendingCallbacks` (e.g. during
   * `/compact` or a run teardown tick), deliver it cleanly instead of stranding it.
   */
  private flushPendingCallbacksIfIdle(sessionId: string) {
    if (this.disposed || this.shuttingDown) return;
    if (this.loopEngine.isSessionRunning(sessionId)) return;
    const target = this.sessionStore.get(sessionId);
    if (
      !target ||
      target.role !== "primary" ||
      target.status === "paused" ||
      target.status === "cancelled" ||
      target.status === "interrupted" ||
      target.stopReason === "user_paused"
    ) {
      return;
    }
    const pending = this.sessionStore.drainCallbacks(sessionId);
    if (pending.length === 0) return;

    const first = pending[0];
    const runId = `run-cb-${Date.now().toString(36)}-${first.id}`;
    const hasFailed = pending.some((c) => c.status === "failed");
    const wakeupPrompt = hasFailed
      ? `${formatCallbacksForContext(
          pending
        )}\n\n⚠️ 注意：以上后台子 Agent / 任务中存在中途失败项。请务必明确感知失败原因、失败前的阶段性进度与计划状态，不要将其视为成功，并决定：重新调整参数/范围重试、由主 Agent 直接接管补齐，或更新当前计划并向用户如实汇报影响与下一步建议。`
      : `${formatCallbacksForContext(
          pending
        )}\n\n以上后台任务/子 Agent 在上一阶段结束时返回，请整合这些结果与当前会话进展，更新当前计划并继续处理或给出清晰汇总。`;
    this.startRun({
      runId,
      conversationId: sessionId,
      workspacePath: target.workspacePath,
      prompt: wakeupPrompt,
      mode: target.lastRunConfig?.mode || "auto",
      providerId: target.lastRunConfig?.providerId,
      model: target.lastRunConfig?.model,
      locale: target.lastRunConfig?.locale,
      isCallbackWakeup: true,
    });
  }

  // A worker can finish while a nested background worker is still running.
  // Report its failure to the nearest live owner, or to the primary session.
  // Never revive a finished worker or cross a pause/deletion boundary.
  private handleAsyncCallback(envelope: CallbackEnvelope) {
    if (this.disposed || this.shuttingDown || envelope.status === "cancelled") return;
    const isChildFailure = envelope.kind === "subagent" && envelope.status === "failed";
    let target = this.sessionStore.get(envelope.targetSessionId);
    const visited = new Set<string>();
    while (target) {
      if (visited.has(target.id) || target.status === "paused" || target.status === "cancelled" ||
          target.status === "interrupted" || target.stopReason === "user_paused") return;
      if (target.role === "primary" || this.loopEngine.isSessionRunning(target.id)) break;
      if (!isChildFailure || !target.parentSessionId) return;
      visited.add(target.id);
      target = this.sessionStore.get(target.parentSessionId);
    }
    if (!target) return;
    if (target.id !== envelope.targetSessionId) {
      envelope = {
        ...envelope,
        targetSessionId: target.id,
        payload: { ...envelope.payload, originalParentSessionId: envelope.targetSessionId },
      };
      this.taskManager.notifySubagentFailure(target.id, envelope.taskId);
    }

    if (this.loopEngine.isSessionRunning(target.id)) {
      this.emit({
        runId: `cb-ev-${envelope.id}`,
        conversationId: envelope.targetSessionId,
        type: "callback_received",
        callback: envelope,
        ...(target.role === "subagent"
          ? {
              isSubagentEvent: true,
              parentConversationId: target.parentSessionId,
              subagentSessionId: target.id,
              subagentTitle: target.title,
            }
          : {}),
      });
      this.sessionStore.enqueueCallback(envelope.targetSessionId, envelope);
      return;
    }

    // Emit callback notification event onto the target primary conversation timeline
    this.emit({
      runId: `cb-ev-${envelope.id}`,
      conversationId: envelope.targetSessionId,
      type: "callback_received",
      callback: envelope,
    });

    // Target session is idle -> wake it up cleanly with the callback payload
    const runId = `run-cb-${Date.now().toString(36)}-${envelope.id}`;
    const kindLabel =
      envelope.kind === "subagent" ? "子Agent" : envelope.kind === "mcp" ? "MCP任务" : "后台命令";
    const cancelHint =
      envelope.kind === "subagent"
        ? `subagent({ action: "cancel", taskId: "${envelope.taskId}" })`
        : envelope.kind === "mcp"
          ? `mcp({ action: "cancel", taskId: "${envelope.taskId}" })`
          : `exec({ action: "kill", taskId: "${envelope.taskId}" })`;
    const wakeupPrompt =
      envelope.status === "checkpoint"
        ? `[20分钟执行巡检回调 | taskId=${envelope.taskId} | 类型=${kindLabel} | 状态=仍在运行]\n摘要：${envelope.summary}\n实时快照（含已运行耗时、状态/输出尾部）：\n${JSON.stringify(
            envelope.payload,
            null,
            2
          ).slice(0, 4500)}\n\n请检查该任务是否在正常推进还是已经卡死：\n1. 若仍在正常推进：可调用 \`wait({ taskIds: ["${envelope.taskId}"] })\` 继续挂载等待下一个 20 分钟周期，或回复继续后台等待最终完成回调；\n2. 若确认已卡死/死锁：请调用 \`${cancelHint}\` 终止并调整方案。`
        : envelope.status === "failed"
          ? `${formatCallbacksForContext([envelope])}\n\n⚠️ 注意：后台${kindLabel}「${envelope.label}」中途执行失败！请立即感知失败原因、失败前的最后操作与阶段性产物（如有），切勿忽略或当作成功；请根据实际情况决定重新派发重试、由主 Agent 直接接管完成，或更新计划并向用户清晰说明失败原因与应对方案。`
          : `${formatCallbacksForContext([envelope])}\n\n请基于以上异步返回结果整合当前会话上下文，更新当前计划并继续处理任务或给出清晰汇总。`;

    this.startRun({
      runId,
      conversationId: envelope.targetSessionId,
      workspacePath: target.workspacePath,
      prompt: wakeupPrompt,
      mode: target.lastRunConfig?.mode || "auto",
      providerId: target.lastRunConfig?.providerId,
      model: target.lastRunConfig?.model,
      locale: target.lastRunConfig?.locale,
      isCallbackWakeup: true,
    });
  }

  getRuntimeInfo() {
    const resolved = this.configStore.resolveLlmConfig();
    const cfg = this.configStore.getConfig();
    return {
      id: "electron-ipc-bridge",
      name: "Zero Agent Loop",
      connected: true,
      protocolVersion: "1.0.0",
      provider: resolved?.provider ?? null,
      providerName: resolved?.providerName ?? null,
      model: resolved?.model ?? null,
      contextWindowTokens: resolved?.contextWindowTokens ?? cfg.contextWindowTokens,
      coreToolCount: CORE_TOOL_SCHEMAS.length,
      skillCount: this.skillStore.count(),
    };
  }

  getConfig(): AgentConfig {
    return this.configStore.getConfig();
  }

  updateConfig(patch: Partial<AgentConfig>): AgentConfig {
    return this.configStore.updateConfig(patch);
  }

  upsertProvider(provider: ProviderConfig): AgentConfig {
    return this.configStore.upsertProvider(provider);
  }

  deleteProvider(providerId: string): AgentConfig {
    return this.configStore.deleteProvider(providerId);
  }

  setActiveModel(providerId: string, modelId: string): AgentConfig {
    return this.configStore.setActiveModel(providerId, modelId);
  }

  setSessionModel(conversationId: string, providerId: string, modelId: string): boolean {
    return this.sessionStore.setSessionModel(conversationId, providerId, modelId);
  }

  async fetchModelsForProvider(params: {
    providerId?: string;
    protocol: LlmProvider;
    baseUrl: string;
    apiKey: string;
    existingModels?: ConfiguredModel[];
  }): Promise<FetchModelsResult & { config?: AgentConfig }> {
    if (!params.providerId) return fetchProviderModels(params);
    const findProvider = () => this.configStore.getConfig().providers.find((p) => p.id === params.providerId);
    const original = findProvider();
    const result = await fetchProviderModels({ ...params, existingModels: original?.models ?? params.existingModels });
    if (!result.ok) return result;

    // Discovery may outlive the editor. Never restore a deleted provider, old
    // credentials, or a model selection changed while the request was in flight.
    const current = findProvider();
    if (!current || current.protocol !== params.protocol || current.baseUrl !== params.baseUrl.trim() ||
        current.apiKey !== params.apiKey.trim() || current.lastFetchedAt !== original?.lastFetchedAt ||
        JSON.stringify(current.models) !== JSON.stringify(original?.models)) {
      return {
        ok: false,
        error: "Provider changed while fetching models. Refresh the list again.",
        models: current?.models ?? [],
        latencyMs: result.latencyMs,
      };
    }
    const config = this.configStore.upsertProvider({
      ...current, models: result.models, lastFetchedAt: Date.now(),
    });
    return { ...result, config };
  }

  listCoreTools() {
    return CORE_TOOL_SCHEMAS;
  }

  getSkillsSnapshot(): {
    skills: SkillRecord[];
    domains: Array<{ domain: string; count: number }>;
    total: number;
    threshold: number;
    activeDisclosureLayer: 1 | 2;
  } {
    const skills = this.skillStore.getAll();
    const total = skills.length;
    return {
      skills,
      domains: this.skillStore.listDomains(),
      total,
      threshold: SKILL_LAYER1_THRESHOLD,
      activeDisclosureLayer: total > SKILL_LAYER1_THRESHOLD ? 1 : 2,
    };
  }

  deleteSkill(id: string): boolean {
    const ok = this.skillStore.deleteSkill(id);
    if (ok) this.notifySkillsChanged();
    return ok;
  }

  getContextSnapshot(conversationId: string) {
    return this.loopEngine.getContextSnapshot(conversationId);
  }

  compactSession(conversationId: string) {
    return this.loopEngine.manualCompact(conversationId)
      .finally(() => this.flushPendingCallbacksIfIdle(conversationId));
  }

  listSessions(limit = 30) {
    // Only the renderer needs the pending input tray, not the model-facing session tool.
    return this.sessionStore.listSessions(limit).map(s => ({
      ...s,
      pendingInterjections: this.sessionStore.get(s.id)?.pendingInterjections,
    }));
  }

  listSubagentSessions(parentConversationId?: string) {
    const running = new Map(this.taskManager.listRunningTasks()
      .filter(task => task.subagentSessionId)
      .map(task => [task.subagentSessionId, task.id]));
    return this.sessionStore.listSubagentSessions(parentConversationId).map(s => ({
      ...s,
      taskId: running.get(s.id) ?? s.taskId,
    }));
  }

  // --- MCP Management ---
  listMcpServers(): McpServerStatus[] {
    return this.mcpManager.listServers();
  }

  upsertMcpServer(server: Partial<McpServerRecord> & { name: string }): McpServerStatus[] {
    this.mcpManager.upsertServer(server);
    return this.mcpManager.listServers();
  }

  async importMcpJson(rawJson: string): Promise<{
    servers: McpServerStatus[];
    imported: string[];
    errors: Array<{ id: string; error: string }>;
  }> {
    const added = this.mcpManager.importConfigJson(rawJson);
    const errors: Array<{ id: string; error: string }> = [];
    for (const s of added) {
      if (!s.enabled) continue;
      try {
        await this.mcpManager.connectServer(s.id);
      } catch (err) {
        errors.push({ id: s.id, error: err instanceof Error ? err.message : String(err) });
      }
    }
    return {
      servers: this.mcpManager.listServers(),
      imported: added.map((s) => s.name),
      errors,
    };
  }

  async connectMcpServer(idOrName: string): Promise<McpServerStatus> {
    return this.mcpManager.connectServer(idOrName);
  }

  disconnectMcpServer(idOrName: string): McpServerStatus[] {
    this.mcpManager.disconnectServer(idOrName);
    return this.mcpManager.listServers();
  }

  removeMcpServer(idOrName: string): McpServerStatus[] {
    this.mcpManager.removeServer(idOrName);
    return this.mcpManager.listServers();
  }

  startRun(request: AgentRunRequest): void {
    if (this.disposed) return;
    void this.loopEngine.run(request, this.createHooks()).catch((err) => {
      console.error("[Zero AgentBridge] run failed:", err);
    });
  }

  cancelRun(runId: string, conversationId?: string) {
    if (conversationId) {
      this.cancelSession(conversationId, runId);
      return;
    }
    this.loopEngine.cancel(runId);
    // Reject ONLY pending approvals matching this specific runId (never other conversations!)
    for (const [id, item] of this.pendingApprovals.entries()) {
      if (item.runId === runId) {
        this.pendingApprovals.delete(id);
        item.resolve("rejected");
      }
    }
  }

  resolveApproval(
    runId: string,
    conversationId: string,
    approvalId: string,
    decision: "approved" | "rejected"
  ) {
    const item = this.pendingApprovals.get(approvalId);
    if (!item || item.conversationId !== conversationId || item.runId !== runId) return;
    const parentConversationId = item.parentConversationId;
    item.resolve(decision);
    const sess = this.sessionStore.get(conversationId);
    const isSub = Boolean(parentConversationId || sess?.role === "subagent");
    this.emit({
      runId,
      conversationId,
      type: "approval_resolved",
      approvalId,
      decision,
      ...(isSub
        ? {
            isSubagentEvent: true,
            parentConversationId: parentConversationId ?? sess?.parentSessionId,
            subagentSessionId: conversationId,
          }
        : {}),
    });
  }
}
