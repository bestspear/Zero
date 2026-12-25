import { app, type BrowserWindow } from "electron";
import path from "node:path";
import {
  AgentLoopEngine,
  type AgentLoopRunInput,
} from "./agent/agentLoop";
import { ConfigStore } from "./agent/configStore";
import { CORE_TOOL_SCHEMAS } from "./agent/coreTools";
import { McpManager, type McpServerRecord, type McpServerStatus } from "./agent/mcpManager";
import { fetchProviderModels } from "./agent/providerFetcher";
import { SessionStore } from "./agent/sessionStore";
import { SKILL_LAYER1_THRESHOLD, SkillStore } from "./agent/skillStore";
import { TaskManager } from "./agent/taskManager";
import { finishPendingProcessTerminations } from "./agent/processTree";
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

import {
  AGENT_EVENT_CHANNEL,
  SKILLS_CHANGED_CHANNEL,
  MCP_CHANGED_CHANNEL,
  TASKS_CHANGED_CHANNEL,
  RESUMABLE_CHANGED_CHANNEL,
  USAGE_CHANGED_CHANNEL,
} from "../shared/desktopEvents";

export {
  AGENT_EVENT_CHANNEL,
  SKILLS_CHANGED_CHANNEL,
  MCP_CHANGED_CHANNEL,
  TASKS_CHANGED_CHANNEL,
  RESUMABLE_CHANGED_CHANNEL,
  USAGE_CHANGED_CHANNEL,
};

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
  private callbackWakeups = new Map<string, ReturnType<typeof setTimeout>>();
  private disposed = false;
  private shuttingDown = false;
  private readonly retryEvents = new Map<string, Record<string, unknown>>();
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
        this.reconnect ??= {
          activeRuns: this.listActiveRuns(),
          events: this.activeRunEvents(),
        };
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
    for (const timer of this.callbackWakeups.values()) clearTimeout(timer);
    this.callbackWakeups.clear();
    this.rejectAllPendingApprovals();
    const detached = this.taskManager.listDetachedWork();
    this.loopEngine.prepareShutdown();
    for (const task of detached) {
      let owner = this.sessionStore.get(task.callbackSessionId);
      const seen = new Set<string>();
      while (owner?.role === "subagent" && owner.parentSessionId && !seen.has(owner.id)) {
        seen.add(owner.id);
        owner = this.sessionStore.get(owner.parentSessionId);
      }
      if (owner?.role !== "primary" || owner.status === "paused" || owner.status === "cancelled" ||
          owner.stopReason === "user_paused") continue;
      // A finished foreground turn must not auto-execute a potentially
      // non-idempotent command on restart. Offer a visible manual recovery.
      if (owner.status === "idle" || owner.status === "completed") {
        owner.status = "failed";
        owner.stopReason = "error";
      }
      const en = owner.lastRunConfig?.locale === "en-US";
      const label = task.kind === "mcp" ? "MCP" : en ? "Background command" : "后台命令";
      const summary = en ? label + " interrupted on exit. Check progress before retrying."
        : "应用退出时" + label + "中断，请先检查进度再决定是否重试。";
      this.sessionStore.enqueueCallback(owner.id, {
        id: "cb-interrupted-" + task.id, taskId: task.id, kind: task.kind,
        targetSessionId: owner.id, label: task.label, summary,
        status: "failed", createdAt: Date.now(),
        payload: {
          taskId: task.id, interruptedByShutdown: true, originalParentSessionId: task.callbackSessionId,
          error: "No final result. Inspect existing work before retrying. Do not automatically rerun.",
        },
      });
    }
    if (detached.length) this.sessionStore.flushSync();
    this.usageStore.flushSync();
  }

  dispose() {
    if (this.disposed) return;
    this.disposed = true;
    try {
      this.prepareShutdown();
      this.mcpManager.disposeAll();
    } finally {
      finishPendingProcessTerminations();
    }
  }

  private activeRunEvents() {
    return this.listActiveRuns().flatMap(({ conversationId, runId }) => {
      const context = this.loopEngine.getActiveContext(conversationId);
      const event = this.retryEvents.get(conversationId);
      const events: Record<string, unknown>[] = [];
      if (context) events.push({ type: "context_updated", conversationId, runId, timestamp: Date.now(), ...context });
      if (event?.runId === runId) events.push(event);
      return events;
    });
  }

  private emit(payload: Record<string, unknown>) {
    if (this.disposed || this.mainWindow.isDestroyed()) return;
    const event: Record<string, unknown> = { timestamp: Date.now(), ...payload };
    const { conversationId, runId, type } = event;
    if (typeof conversationId === "string") {
      if (type === "focus_updated" && event.retry) {
        this.retryEvents.set(conversationId, event);
      } else if (type === "run_started" || (this.retryEvents.get(conversationId)?.runId === runId &&
          (type === "focus_updated" || type === "run_completed" || type === "run_cancelled" ||
           type === "run_error" || type === "interjection_absorbed"))) {
        this.retryEvents.delete(conversationId);
      }
    }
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
    const snapshot = this.reconnect ?? { activeRuns: this.listActiveRuns(), events: this.activeRunEvents() };
    this.reconnect = null;
    // Auto-resumed sessions replay their own callbacks. Idle conversations
    // need their interruption notice before a user decides whether to resume.
    const notices = this.listResumableSessions().filter(s => !s.canAutoResume).flatMap(s =>
      (this.sessionStore.get(s.id)?.pendingCallbacks ?? [])
        .filter(cb => cb.payload?.interruptedByShutdown)
        .map(callback => ({
          type: "callback_received", runId: "cb-ev-" + callback.id, conversationId: s.id,
          timestamp: callback.createdAt, callback,
        }))
    );
    return {
      activeRuns: snapshot.activeRuns,
      events: [...snapshot.events, ...notices, ...Array.from(this.pendingApprovals.values(), item => item.event)],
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

  forkSession(sourceId: string, targetId: string, title: string) {
    if (this.disposed || this.shuttingDown) return null;
    const source = this.sessionStore.get(sourceId);
    if (!source) return null;
    const branch = this.loopEngine.forkSession(sourceId, targetId, title);
    if (!branch) return null;
    return {
      createdAt: branch.createdAt,
      workspacePath: branch.workspacePath,
      pendingRunIds: (source.pendingInterjections ?? []).flatMap(i => i.submittedRunId ? [i.submittedRunId] : []),
    };
  }

  renameSession(conversationId: string, title: string) {
    if (!this.sessionStore.renameSession(conversationId, title)) return;
    this.usageStore.renameSession(conversationId, title);
    this.notifyResumableChanged();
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

  retryModelNow(id: string): boolean {
    return !this.shuttingDown && this.loopEngine.retryGate.retryNow(id);
  }

  networkRestored(): void {
    if (!this.shuttingDown) this.loopEngine.retryGate.networkRestored();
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
    this.clearCallbackWakeup(conversationId);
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
      mode?: "planning" | "auto" | "fast";
      attachments?: Array<{ id?: string; name: string; path: string; kind: string; mimeType?: string }>;
    }
  ): { ok: boolean; mode: "interjected" | "run_now" } {
    if (this.loopEngine.isSessionRunning(conversationId)) {
      // Retrying a renderer IPC acknowledgement must not abort a newer
      // inference or append the same steering message a second time.
      if (this.loopEngine.hasAbsorbedInput(conversationId, payload.id) ||
          this.sessionStore.get(conversationId)?.pendingInterjections?.some(item => item.id === payload.id)) {
        return { ok: true, mode: "interjected" };
      }
      this.sessionStore.enqueueInterjection(conversationId, {
        id: payload.id,
        mode: payload.mode,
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

  private clearCallbackWakeup(sessionId: string) {
    const timer = this.callbackWakeups.get(sessionId);
    if (timer) clearTimeout(timer);
    this.callbackWakeups.delete(sessionId);
  }

  // Coalesce simultaneous completions and yield the session to a user/FIFO
  // turn already on its way over IPC. Only the loop consumes the inbox.
  private flushPendingCallbacksIfIdle(sessionId: string) {
    if (this.disposed || this.shuttingDown || this.callbackWakeups.has(sessionId) ||
        this.loopEngine.isSessionRunning(sessionId)) return;
    const current = this.sessionStore.get(sessionId);
    if (!current?.pendingCallbacks.length || current.role !== "primary" ||
        current.status !== "idle" && current.status !== "completed") return;

    const timer = setTimeout(() => {
      this.callbackWakeups.delete(sessionId);
      const target = this.sessionStore.get(sessionId);
      if (this.disposed || this.shuttingDown || target !== current ||
          this.loopEngine.isSessionRunning(sessionId) || !target.pendingCallbacks.length ||
          target.stopReason === "user_paused" ||
          (target.status !== "idle" && target.status !== "completed")) return;
      const cfg = target.lastRunConfig;
      const provider = this.configStore.resolveLlmConfig({
        providerId: cfg?.providerId, modelId: cfg?.model,
      });
      if (!provider || (provider.provider !== "ollama" && !provider.apiKey.trim())) return;
      this.startRun({
        runId: `run-cb-${Date.now().toString(36)}-${target.pendingCallbacks[0].id}`,
        conversationId: sessionId,
        workspacePath: target.workspacePath,
        prompt: "",
        mode: cfg?.mode || "auto",
        providerId: cfg?.providerId,
        model: cfg?.model,
        locale: cfg?.locale,
        isCallbackWakeup: true,
      });
    }, 20);
    timer.unref?.();
    this.callbackWakeups.set(sessionId, timer);
  }

  // The worker that launched a background child can finish first. Forward
  // its final result to the nearest live ancestor, never to an unrelated chat.
  private handleAsyncCallback(envelope: CallbackEnvelope) {
    if (this.disposed || this.shuttingDown || envelope.status === "cancelled") return;
    let target = this.sessionStore.get(envelope.targetSessionId);
    const visited = new Set<string>();
    while (target) {
      if (visited.has(target.id) || target.status === "paused" || target.status === "cancelled" ||
          target.status === "interrupted" || target.stopReason === "user_paused") return;
      if (target.role === "primary" || this.loopEngine.isSessionRunning(target.id)) break;
      if (envelope.status === "checkpoint" || !target.parentSessionId) return;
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
      if (envelope.kind === "subagent" && envelope.status === "failed") {
        this.taskManager.notifySubagentFailure(target.id, envelope.taskId);
      }
    }

    if (!this.sessionStore.enqueueCallback(target.id, envelope)) return;
    this.emit({
      runId: `cb-ev-${envelope.id}`,
      conversationId: target.id,
      type: "callback_received",
      callback: envelope,
      ...(target.role === "subagent" ? {
        isSubagentEvent: true,
        parentConversationId: target.parentSessionId,
        subagentSessionId: target.id,
        subagentTitle: target.title,
      } : {}),
    });
    this.flushPendingCallbacksIfIdle(target.id);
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
    const stillCurrent = (provider: ProviderConfig | undefined) =>
      !!provider && provider.protocol === params.protocol && provider.baseUrl === params.baseUrl.trim() &&
      provider.apiKey === params.apiKey.trim() && provider.lastFetchedAt === original?.lastFetchedAt &&
      provider.catalogStale === original?.catalogStale &&
      JSON.stringify(provider.models) === JSON.stringify(original?.models);
    const pending = fetchProviderModels(
      { ...params, existingModels: original?.models ?? params.existingModels, catalogStale: original?.catalogStale },
      () => stillCurrent(findProvider())
    );
    const refreshes = this.configStore.modelRefreshes;
    const id = params.providerId;
    refreshes.set(id, pending);
    let result: FetchModelsResult;
    try {
      result = await pending;
    } finally {
      if (refreshes.get(id) === pending) refreshes.delete(id);
    }
    if (!result.ok) return result;

    // Discovery may outlive the editor. Never restore a deleted provider, old
    // credentials, or a model selection changed while the request was in flight.
    const current = findProvider();
    if (!current || !stillCurrent(current)) {
      return {
        ok: false,
        error: "Provider changed while fetching models. Refresh the list again.",
        models: current?.models ?? [],
        latencyMs: result.latencyMs,
      };
    }
    const config = this.configStore.upsertProvider({
      ...current, models: result.models, lastFetchedAt: Date.now(), catalogStale: false,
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

  // Older renderer snapshots cut the tool result at one of three limits.
  // Inspect only the owning primary session, without changing its history.
  recoverToolOutput(conversationId: string, blockId: string, toolName: string, truncated: string): string | null {
    const marker = "\n... [trimmed in local cache]";
    const length = truncated.length - marker.length;
    if (!conversationId || !toolName || ![8000, 1200, 200].includes(length) || !truncated.endsWith(marker)) {
      return null;
    }
    // agentLoop uses <activeRunId>-tc-<stepId>-<toolCallId>. Provider IDs
    // can contain hyphens and even another "-tc-<number>-" sequence.
    const step = /-tc-(?:0|[1-9]\d*)-/.exec(blockId);
    if (!step || !step.index) return null;
    const callId = blockId.slice(step.index + step[0].length);
    if (!callId.trim()) return null;
    const session = this.sessionStore.get(conversationId);
    if (session?.role !== "primary" || session.id !== conversationId) return null;
    const prefix = truncated.slice(0, length);
    let found: string | null = null;
    for (const m of session.middleMessages) {
      if (m.role !== "tool" || m.toolName !== toolName || m.toolCallId !== callId ||
          m.content.length <= length || !m.content.startsWith(prefix) || m.content.endsWith(marker)) continue;
      // Providers may reuse call IDs between requests. An ambiguous result
      // cannot safely be associated with this particular timeline entry.
      if (found !== null) return null;
      found = m.content;
    }
    return found;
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
    if (this.disposed || this.shuttingDown) return;
    this.clearCallbackWakeup(request.conversationId);
    if (this.loopEngine.adoptUserTurnDuringWakeup(request)) return;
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
