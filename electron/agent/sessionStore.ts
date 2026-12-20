import fs from "node:fs";
import fsp from "node:fs/promises";
import path from "node:path";
import type {
  AgentSessionRecord,
  CallbackEnvelope,
  MiddleMessage,
  PendingInterjection,
  PinnedCoreOverrides,
  PlanStep,
} from "./types";

export interface SessionSummaryItem {
  id: string;
  title: string;
  role: "primary" | "subagent";
  parentSessionId?: string;
  status: string;
  workspacePath: string;
  originalUserRequest: string;
  planProgress: string;
  currentPlan?: PlanStep[];
  messageCount: number;
  compactionCount: number;
  providerId?: string;
  model?: string;
  updatedAt: number;
}

export interface ResumableSessionInfo {
  id: string;
  title: string;
  workspacePath: string;
  status: "paused" | "interrupted";
  stopReason: "user_paused" | "process_shutdown";
  canAutoResume: boolean;
  planProgress: string;
  updatedAt: number;
}

const MAX_PRIMARY_SESSIONS = 120;
const MAX_SUBAGENT_SESSIONS = 150;
const PERSIST_DEBOUNCE_MS = 250;

export class SessionStore {
  private filePath: string;
  private sessions = new Map<string, AgentSessionRecord>();
  private persistTimer: ReturnType<typeof setTimeout> | null = null;
  private writeInFlight: Promise<void> | null = null;
  private dirty = false;
  private writeVersion = 0;

  constructor(storageDir: string) {
    fs.mkdirSync(storageDir, { recursive: true });
    this.filePath = path.join(storageDir, "sessions.json");
    this.load();
  }

  private load() {
    try {
      if (!fs.existsSync(this.filePath)) return;
      const list = JSON.parse(fs.readFileSync(this.filePath, "utf8")) as Array<
        Partial<AgentSessionRecord> & { id?: string }
      >;
      if (Array.isArray(list)) {
        for (const item of list) {
          if (item?.id) {
            this.sessions.set(item.id, {
              id: item.id,
              title: item.title || "Session",
              role: item.role || "primary",
              parentSessionId: item.parentSessionId,
              depth: item.depth ?? 0,
              workspacePath: item.workspacePath || "",
              originalUserRequest: item.originalUserRequest || "",
              latestUserPrompt: item.latestUserPrompt,
              currentPlan: Array.isArray(item.currentPlan) ? item.currentPlan : [],
              pinnedOverrides: item.pinnedOverrides,
              compactedSummary: item.compactedSummary || "",
              compactionCount: item.compactionCount ?? 0,
              middleMessages: Array.isArray(item.middleMessages) ? item.middleMessages : [],
              pendingCallbacks: Array.isArray(item.pendingCallbacks) ? item.pendingCallbacks : [],
              pendingInterjections: Array.isArray(item.pendingInterjections)
                ? item.pendingInterjections
                : [],
              skillAuthoringActive: Boolean(item.skillAuthoringActive),
              lastOutput: item.lastOutput,
              status: item.status || "idle",
              stopReason: item.stopReason,
              lastRunConfig: item.lastRunConfig,
              createdAt: item.createdAt ?? Date.now(),
              updatedAt: item.updatedAt ?? Date.now(),
            });
          }
        }
      }
    } catch {
      // Preserve corrupt file for user recovery rather than silently overwriting it
      try {
        if (fs.existsSync(this.filePath)) {
          fs.renameSync(this.filePath, `${this.filePath}.corrupt.${Date.now()}`);
        }
      } catch {
        // ignore backup failure
      }
    }
  }

  private collectPrunedList(): AgentSessionRecord[] {
    const primary: AgentSessionRecord[] = [];
    const subagents: AgentSessionRecord[] = [];
    for (const s of this.sessions.values()) {
      if (s.role === "subagent") subagents.push(s);
      else primary.push(s);
    }
    primary.sort((a, b) => b.updatedAt - a.updatedAt);
    subagents.sort((a, b) => b.updatedAt - a.updatedAt);

    const keptPrimary = primary.slice(0, MAX_PRIMARY_SESSIONS);
    const keptSubagents = subagents.slice(0, MAX_SUBAGENT_SESSIONS);
    const keptIds = new Set<string>([
      ...keptPrimary.map((s) => s.id),
      ...keptSubagents.map((s) => s.id),
    ]);

    // Evict dropped sessions from memory too so RAM matches disk cap
    if (keptIds.size < this.sessions.size) {
      for (const id of Array.from(this.sessions.keys())) {
        if (!keptIds.has(id)) {
          this.sessions.delete(id);
        }
      }
    }

    return [...keptPrimary, ...keptSubagents].sort((a, b) => b.updatedAt - a.updatedAt);
  }

  private persist() {
    this.writeVersion += 1;
    this.dirty = true;
    if (this.persistTimer) return;
    this.persistTimer = setTimeout(() => {
      this.persistTimer = null;
      void this.flushAsync();
    }, PERSIST_DEBOUNCE_MS);
    this.persistTimer.unref?.();
  }

  private async flushAsync(): Promise<void> {
    if (this.writeInFlight) {
      await this.writeInFlight;
      if (!this.dirty) return;
    }
    if (!this.dirty) return;
    this.dirty = false;
    const version = this.writeVersion;
    const payload = JSON.stringify(this.collectPrunedList());
    const tmpPath = `${this.filePath}.tmp.${process.pid}.${Date.now()}`;
    const run = (async () => {
      try {
        await fsp.writeFile(tmpPath, payload, "utf8");
        // Abort rename if a newer mutation or flushSync() occurred while writeFile was awaiting
        if (this.writeVersion !== version) {
          try {
            await fsp.unlink(tmpPath);
          } catch {
            // ignore
          }
          return;
        }
        await fsp.rename(tmpPath, this.filePath);
      } catch {
        // Retry on next persist cycle; clean up orphan tmp
        if (this.writeVersion === version) {
          this.dirty = true;
        }
        try {
          await fsp.unlink(tmpPath);
        } catch {
          // ignore
        }
      } finally {
        this.writeInFlight = null;
        if (this.dirty && !this.persistTimer) {
          this.persistTimer = setTimeout(() => {
            this.persistTimer = null;
            void this.flushAsync();
          }, PERSIST_DEBOUNCE_MS);
          this.persistTimer.unref?.();
        }
      }
    })();
    this.writeInFlight = run;
    await run;
  }

  /**
   * Synchronously flushes all pending session updates atomically to disk.
   * Used on shutdown, interruption marking, deletion, and deterministic checkpoints.
   */
  flushSync() {
    if (this.persistTimer) {
      clearTimeout(this.persistTimer);
      this.persistTimer = null;
    }
    this.writeVersion += 1;
    this.dirty = false;
    const payload = JSON.stringify(this.collectPrunedList());
    const tmpPath = `${this.filePath}.tmp.sync.${process.pid}`;
    try {
      fs.writeFileSync(tmpPath, payload, "utf8");
      fs.renameSync(tmpPath, this.filePath);
    } catch {
      try {
        if (fs.existsSync(tmpPath)) fs.unlinkSync(tmpPath);
      } catch {
        // ignore
      }
    }
  }

  /**
   * Marks any session still in `status === "running"` as `interrupted`
   * (`stopReason = "process_shutdown"`). Strictly leaves `paused` (`user_paused`)
   * sessions untouched so user-paused tasks NEVER auto-resume on app restart.
   */
  markRunningAsInterrupted(): string[] {
    const interruptedIds: string[] = [];
    let changed = false;
    for (const s of this.sessions.values()) {
      if (s.role === "primary" && s.status === "running") {
        s.status = "interrupted";
        s.stopReason = "process_shutdown";
        s.updatedAt = Date.now();
        interruptedIds.push(s.id);
        changed = true;
      } else if (s.role === "subagent" && s.status === "running") {
        s.status = "interrupted";
        s.stopReason = "process_shutdown";
        s.updatedAt = Date.now();
        changed = true;
      }
    }
    if (changed) {
      this.flushSync();
    }
    return interruptedIds;
  }

  /**
   * Deletes a session and all of its descendant subagent sessions from memory and disk.
   * Returns the list of deleted session IDs.
   */
  deleteSession(sessionId: string): string[] {
    const toDelete = new Set<string>();
    const queue = [sessionId];
    while (queue.length > 0) {
      const id = queue.shift()!;
      if (toDelete.has(id)) continue;
      if (this.sessions.has(id)) {
        toDelete.add(id);
      }
      for (const s of this.sessions.values()) {
        if (s.parentSessionId === id && !toDelete.has(s.id)) {
          queue.push(s.id);
        }
      }
    }
    if (toDelete.size === 0) return [];
    for (const id of toDelete) {
      this.sessions.delete(id);
    }
    this.flushSync();
    return Array.from(toDelete);
  }

  listResumableSessions(): ResumableSessionInfo[] {
    const out: ResumableSessionInfo[] = [];
    for (const s of this.sessions.values()) {
      if (s.role !== "primary") continue;
      // Never list a live running session as resumable
      if (s.status === "running") continue;
      const isShutdown =
        s.status === "interrupted" || s.stopReason === "process_shutdown";
      const isUserPaused =
        !isShutdown &&
        (s.status === "paused" ||
          s.status === "cancelled" ||
          s.stopReason === "user_paused");

      if (!isShutdown && !isUserPaused) continue;
      if (!s.originalUserRequest && s.middleMessages.length === 0) continue;

      const done = s.currentPlan.filter((p) => p.status === "done").length;
      out.push({
        id: s.id,
        title: s.title,
        workspacePath: s.workspacePath,
        status: isShutdown ? "interrupted" : "paused",
        stopReason: isShutdown ? "process_shutdown" : "user_paused",
        canAutoResume: isShutdown,
        planProgress: s.currentPlan.length > 0 ? `${done}/${s.currentPlan.length}` : "none",
        updatedAt: s.updatedAt,
      });
    }
    return out.sort((a, b) => b.updatedAt - a.updatedAt);
  }

  getOrCreate(params: {
    id: string;
    workspacePath: string;
    firstUserPrompt: string;
  }): AgentSessionRecord {
    const existing = this.sessions.get(params.id);
    if (existing) {
      if (!existing.originalUserRequest && params.firstUserPrompt) {
        existing.originalUserRequest = params.firstUserPrompt;
      }
      existing.workspacePath = params.workspacePath || existing.workspacePath;
      existing.updatedAt = Date.now();
      this.persist();
      return existing;
    }

    const now = Date.now();
    const record: AgentSessionRecord = {
      id: params.id,
      title: params.firstUserPrompt.slice(0, 48) || "Session",
      role: "primary",
      depth: 0,
      workspacePath: params.workspacePath,
      originalUserRequest: params.firstUserPrompt,
      currentPlan: [],
      compactedSummary: "",
      compactionCount: 0,
      middleMessages: [],
      pendingCallbacks: [],
      pendingInterjections: [],
      skillAuthoringActive: false,
      status: "idle",
      createdAt: now,
      updatedAt: now,
    };
    this.sessions.set(record.id, record);
    this.persist();
    return record;
  }

  createSubagentSession(params: {
    id: string;
    parentSessionId: string;
    depth: number;
    title: string;
    workspacePath: string;
    originalUserRequest: string;
    initialPlan: PlanStep[];
    pinnedOverrides: PinnedCoreOverrides;
  }): AgentSessionRecord {
    const now = Date.now();
    const record: AgentSessionRecord = {
      id: params.id,
      title: params.title || params.originalUserRequest.slice(0, 48),
      role: "subagent",
      parentSessionId: params.parentSessionId,
      depth: params.depth,
      workspacePath: params.workspacePath,
      originalUserRequest: params.originalUserRequest,
      currentPlan: params.initialPlan,
      pinnedOverrides: params.pinnedOverrides,
      compactedSummary: "",
      compactionCount: 0,
      middleMessages: [],
      pendingCallbacks: [],
      pendingInterjections: [],
      skillAuthoringActive: false,
      status: "running",
      createdAt: now,
      updatedAt: now,
    };
    this.sessions.set(record.id, record);
    this.persist();
    return record;
  }

  get(id: string): AgentSessionRecord | null {
    return this.sessions.get(id) ?? null;
  }

  update(record: AgentSessionRecord) {
    // Never resurrect a session that was already deleted by deleteSession()
    if (!this.sessions.has(record.id)) return;
    record.updatedAt = Date.now();
    this.sessions.set(record.id, record);
    this.persist();
  }

  setPlan(sessionId: string, steps: PlanStep[]) {
    const rec = this.sessions.get(sessionId);
    if (!rec) return;
    rec.currentPlan = steps;
    rec.updatedAt = Date.now();
    this.persist();
  }

  /**
   * Updates ONLY this specific session's selected provider & model without
   * touching global config or any other session.
   */
  setSessionModel(sessionId: string, providerId: string, modelId: string): boolean {
    const rec = this.sessions.get(sessionId);
    if (!rec) return false;
    rec.lastRunConfig = {
      mode: rec.lastRunConfig?.mode || "auto",
      ...rec.lastRunConfig,
      providerId,
      model: modelId,
    };
    rec.updatedAt = Date.now();
    this.persist();
    return true;
  }

  enqueueCallback(sessionId: string, callback: CallbackEnvelope) {
    const rec = this.sessions.get(sessionId);
    if (!rec) return;
    rec.pendingCallbacks.push(callback);
    rec.updatedAt = Date.now();
    this.persist();
  }

  drainCallbacks(sessionId: string): CallbackEnvelope[] {
    const rec = this.sessions.get(sessionId);
    if (!rec || rec.pendingCallbacks.length === 0) return [];
    const drained = [...rec.pendingCallbacks];
    rec.pendingCallbacks = [];
    rec.updatedAt = Date.now();
    this.persist();
    return drained;
  }

  enqueueInterjection(sessionId: string, item: PendingInterjection) {
    const rec = this.sessions.get(sessionId);
    if (!rec) return;
    if (!Array.isArray(rec.pendingInterjections)) {
      rec.pendingInterjections = [];
    }
    rec.pendingInterjections.push(item);
    rec.updatedAt = Date.now();
    this.persist();
  }

  drainInterjections(sessionId: string): PendingInterjection[] {
    const rec = this.sessions.get(sessionId);
    if (!rec || !rec.pendingInterjections || rec.pendingInterjections.length === 0) {
      return [];
    }
    const drained = [...rec.pendingInterjections];
    rec.pendingInterjections = [];
    rec.updatedAt = Date.now();
    this.persist();
    return drained;
  }

  appendMessage(sessionId: string, msg: MiddleMessage) {
    const rec = this.sessions.get(sessionId);
    if (!rec) return;
    rec.middleMessages.push(msg);
    rec.updatedAt = Date.now();
    this.persist();
  }

  listSubagentSessions(parentSessionId?: string): AgentSessionRecord[] {
    return Array.from(this.sessions.values())
      .filter(
        (s) =>
          s.role === "subagent" &&
          (!parentSessionId || s.parentSessionId === parentSessionId)
      )
      .sort((a, b) => b.createdAt - a.createdAt)
      .slice(0, 40);
  }

  listSessions(limit = 25, role?: "primary" | "subagent"): SessionSummaryItem[] {
    const safeLimit = Math.min(250, Math.max(1, Math.floor(Number.isFinite(limit) ? limit : 25)));
    const all = Array.from(this.sessions.values()).filter((s) => !role || s.role === role);
    let ordered: AgentSessionRecord[];
    if (!role && safeLimit >= 50) {
      // Prioritize primary sessions first on bulk hydration so subagents never push them out
      const primary = all
        .filter((s) => s.role === "primary")
        .sort((a, b) => b.updatedAt - a.updatedAt);
      const subagents = all
        .filter((s) => s.role === "subagent")
        .sort((a, b) => b.updatedAt - a.updatedAt);
      ordered = [...primary, ...subagents].slice(0, safeLimit);
    } else {
      ordered = all.sort((a, b) => b.updatedAt - a.updatedAt).slice(0, safeLimit);
    }
    return ordered.map((s) => {
      const done = s.currentPlan.filter((p) => p.status === "done").length;
      return {
        id: s.id,
        title: s.title,
        role: s.role,
        parentSessionId: s.parentSessionId,
        status: s.status || "idle",
        workspacePath: s.workspacePath,
        originalUserRequest: s.originalUserRequest.slice(0, 160),
        planProgress: s.currentPlan.length > 0 ? `${done}/${s.currentPlan.length}` : "none",
        currentPlan: s.currentPlan,
        messageCount: s.middleMessages.length,
        compactionCount: s.compactionCount,
        providerId: s.lastRunConfig?.providerId,
        model: s.lastRunConfig?.model,
        updatedAt: s.updatedAt,
      };
    });
  }

  readSession(
    sessionId: string,
    tailMessages = 12
  ): {
    id: string;
    title: string;
    role: "primary" | "subagent";
    parentSessionId?: string;
    status: string;
    workspacePath: string;
    originalUserRequest: string;
    currentPlan: PlanStep[];
    compactedSummary: string;
    lastOutput?: string;
    childSessionIds: string[];
    recentMessages: Array<{ role: string; toolName?: string; content: string }>;
  } | null {
    const s = this.sessions.get(sessionId);
    if (!s) return null;
    const childSessionIds = Array.from(this.sessions.values())
      .filter((c) => c.parentSessionId === s.id)
      .map((c) => c.id);

    return {
      id: s.id,
      title: s.title,
      role: s.role,
      parentSessionId: s.parentSessionId,
      status: s.status || "idle",
      workspacePath: s.workspacePath,
      originalUserRequest: s.originalUserRequest,
      currentPlan: s.currentPlan,
      compactedSummary: s.compactedSummary,
      lastOutput: s.lastOutput,
      childSessionIds,
      recentMessages: s.middleMessages.slice(-tailMessages).map((m) => ({
        role: m.role,
        toolName: m.role === "tool" ? m.toolName : undefined,
        content: m.content.slice(0, 1200),
      })),
    };
  }

  searchSessions(query: string, limit = 15): Array<{
    sessionId: string;
    role: string;
    title: string;
    snippet: string;
    updatedAt: number;
  }> {
    const q = query.trim().toLowerCase();
    if (!q) return [];
    const safeLimit = Math.min(50, Math.max(1, Math.floor(Number.isFinite(limit) ? limit : 15)));
    const hits: Array<{
      sessionId: string;
      role: string;
      title: string;
      snippet: string;
      updatedAt: number;
    }> = [];

    const sorted = Array.from(this.sessions.values()).sort(
      (a, b) => b.updatedAt - a.updatedAt
    );

    for (const s of sorted) {
      if (hits.length >= safeLimit) break;
      const corpus = [
        s.originalUserRequest,
        s.compactedSummary,
        s.lastOutput || "",
        ...s.middleMessages.map((m) => m.content),
      ].join("\n");
      const idx = corpus.toLowerCase().indexOf(q);
      if (idx !== -1) {
        const start = Math.max(0, idx - 60);
        const end = Math.min(corpus.length, idx + 140);
        hits.push({
          sessionId: s.id,
          role: s.role,
          title: s.title,
          snippet: corpus.slice(start, end).replace(/\s+/g, " "),
          updatedAt: s.updatedAt,
        });
      }
    }
    return hits;
  }
}
