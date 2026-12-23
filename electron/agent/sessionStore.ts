import fs from "node:fs";
import fsp from "node:fs/promises";
import path from "node:path";
import { getDefaultWorkspace } from "../workspaceService";
import { interruptedWorkerCallback } from "./subagentFailure";
import { sanitizeMiddleMessages } from "./messageSanitizer";
import type {
  AgentSessionRecord,
  CallbackEnvelope,
  MiddleMessage,
  PendingInterjection,
  PinnedCoreOverrides,
  PlanStep,
  ToolCallItem,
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
  stopReason: "user_paused" | "process_shutdown" | "error";
  canAutoResume: boolean;
  planProgress: string;
  updatedAt: number;
}

const MAX_PRIMARY_SESSIONS = 120;
const MAX_SUBAGENT_SESSIONS = 150;
const PERSIST_DEBOUNCE_MS = 250;
const WRITE_CHUNK_CHARS = 256 * 1024;
export const CURRENT_SESSION_SCHEMA_VERSION = 2;

// A checkpoint must describe one instant even when messages, plans or callback
// queues change between writes. Copy JSON containers but share immutable strings
// (structuredClone also copies the large tool outputs on the main thread).
function snapshotSessionData<T>(value: T): T {
  if (Array.isArray(value)) return value.map(snapshotSessionData) as T;
  if (!value || typeof value !== "object") return value;
  const prototype = Object.getPrototypeOf(value);
  if (prototype !== Object.prototype && prototype !== null) return value;
  const copy = { ...value };
  for (const key of Object.keys(copy) as (keyof T)[]) {
    if (typeof copy[key] === "object") copy[key] = snapshotSessionData(copy[key]);
  }
  return copy;
}

// writeFile consumes the iterable one chunk at a time. Split at message
// boundaries so even a single long conversation gives the event loop time
// between JSON serialization and UTF-8 conversions.
function* encodeSessions(sessions: AgentSessionRecord[]): Generator<string> {
  let chunk = "[";
  for (const [index, { middleMessages, ...metadata }] of sessions.entries()) {
    if (index) chunk += ",";
    chunk += JSON.stringify(metadata).slice(0, -1) + ',"middleMessages":[';
    for (const [i, message] of middleMessages.entries()) {
      if (i) chunk += ",";
      chunk += JSON.stringify(message);
      if (chunk.length >= WRITE_CHUNK_CHARS) {
        yield chunk;
        chunk = "";
      }
    }
    chunk += "]}";
    if (chunk.length >= WRITE_CHUNK_CHARS) {
      yield chunk;
      chunk = "";
    }
  }
  yield chunk + "]";
}

const VALID_PLAN_STATUSES = new Set<PlanStep["status"]>([
  "pending",
  "in_progress",
  "done",
  "skipped",
  "failed",
]);
const VALID_SESSION_STATUSES = new Set<NonNullable<AgentSessionRecord["status"]>>([
  "idle",
  "running",
  "paused",
  "interrupted",
  "completed",
  "failed",
  "cancelled",
]);

function isBrokenWorkspacePath(p: string | undefined): boolean {
  if (typeof p !== "string" || !p.trim()) return true;
  const trimmed = p.trim();
  if (trimmed === "~/zero-workspace" || trimmed === "/" || trimmed === "\\") return true;
  if (trimmed.includes(".app/Contents")) return true;
  return false;
}

function normalizeRawMiddleMessages(raw: unknown): {
  messages: MiddleMessage[];
  changed: boolean;
} {
  if (!Array.isArray(raw)) {
    return { messages: [], changed: raw !== undefined };
  }
  let changed = false;
  const cleaned: MiddleMessage[] = [];
  for (const entry of raw) {
    if (!entry || typeof entry !== "object") {
      changed = true;
      continue;
    }
    const m = entry as Record<string, unknown>;
    const ts = typeof m.timestamp === "number" && Number.isFinite(m.timestamp) ? m.timestamp : Date.now();
    if (m.role === "user") {
      const content = typeof m.content === "string" ? m.content : m.content == null ? "" : String(m.content);
      if (content !== m.content) changed = true;
      let images: Array<{ path: string; name: string; mimeType: string }> | undefined;
      if (Array.isArray(m.images)) {
        const cleanImgs: Array<{ path: string; name: string; mimeType: string }> = [];
        for (const rawImg of m.images) {
          if (!rawImg || typeof rawImg !== "object") continue;
          const imgObj = rawImg as Record<string, unknown>;
          if (typeof imgObj.path === "string" && imgObj.path.trim()) {
            cleanImgs.push({
              path: imgObj.path.trim(),
              name:
                typeof imgObj.name === "string" && imgObj.name.trim()
                  ? imgObj.name.trim()
                  : path.basename(imgObj.path.trim()),
              mimeType:
                typeof imgObj.mimeType === "string" && imgObj.mimeType.trim()
                  ? imgObj.mimeType.trim()
                  : "image/png",
            });
          }
        }
        if (cleanImgs.length > 0) images = cleanImgs;
      }
      cleaned.push({
        role: "user",
        content,
        ...(images ? { images } : {}),
        timestamp: ts,
        ...(m.synthetic === true ? { synthetic: true } : {}),
      });
    } else if (m.role === "assistant") {
      const content = typeof m.content === "string" ? m.content : m.content == null ? "" : String(m.content);
      if (content !== m.content) changed = true;
      let toolCalls: ToolCallItem[] | undefined;
      if (Array.isArray(m.toolCalls)) {
        const validCalls: ToolCallItem[] = [];
        for (const rawTc of m.toolCalls) {
          if (!rawTc || typeof rawTc !== "object") {
            changed = true;
            continue;
          }
          const tc = rawTc as Record<string, unknown>;
          if (typeof tc.id !== "string" || !tc.id.trim() || typeof tc.name !== "string" || !tc.name.trim()) {
            changed = true;
            continue;
          }
          let argsObj: Record<string, unknown> = {};
          if (tc.args && typeof tc.args === "object" && !Array.isArray(tc.args)) {
            argsObj = tc.args as Record<string, unknown>;
          } else if (typeof tc.args === "string") {
            changed = true;
            try {
              const parsed = JSON.parse(tc.args);
              if (parsed && typeof parsed === "object" && !Array.isArray(parsed)) {
                argsObj = parsed as Record<string, unknown>;
              }
            } catch {
              argsObj = {};
            }
          } else if (tc.args !== undefined) {
            changed = true;
          }
          validCalls.push({
            id: tc.id,
            name: tc.name,
            args: argsObj,
            ...(typeof tc.parseError === "string" ? { parseError: tc.parseError } : {}),
            ...(typeof tc.thoughtSignature === "string" ? { thoughtSignature: tc.thoughtSignature } : {}),
          });
        }
        if (validCalls.length > 0) toolCalls = validCalls;
        else if (m.toolCalls.length > 0) changed = true;
      }
      cleaned.push({
        role: "assistant",
        content,
        ...(typeof m.thinking === "string" && m.thinking ? { thinking: m.thinking } : {}),
        ...(Array.isArray(m.anthropicThinkingBlocks)
          ? { anthropicThinkingBlocks: m.anthropicThinkingBlocks as Array<Record<string, unknown>> }
          : {}),
        ...(typeof m.geminiThoughtSignature === "string" && m.geminiThoughtSignature
          ? { geminiThoughtSignature: m.geminiThoughtSignature }
          : {}),
        ...(toolCalls ? { toolCalls } : {}),
        timestamp: ts,
      });
    } else if (m.role === "tool") {
      if (typeof m.toolCallId !== "string" || !m.toolCallId.trim()) {
        changed = true;
        continue;
      }
      const toolName = typeof m.toolName === "string" && m.toolName.trim() ? m.toolName : "tool";
      const content = typeof m.content === "string" ? m.content : m.content == null ? "" : String(m.content);
      if (content !== m.content || toolName !== m.toolName) changed = true;
      cleaned.push({
        role: "tool",
        toolCallId: m.toolCallId,
        toolName,
        ...(m.status === "success" || m.status === "error" ? { status: m.status } : {}),
        content,
        timestamp: ts,
      });
    } else {
      changed = true;
    }
  }
  const sanitized = sanitizeMiddleMessages(cleaned, {
    interruptedToolNote:
      "[Migrated from earlier session version: previous tool execution did not finish; inspect current state and continue as needed.]",
  });
  return {
    messages: sanitized.messages,
    changed: changed || sanitized.repaired,
  };
}

function normalizePlanSteps(raw: unknown): { steps: PlanStep[]; changed: boolean } {
  if (!Array.isArray(raw)) return { steps: [], changed: raw !== undefined };
  let changed = false;
  const steps: PlanStep[] = [];
  for (let i = 0; i < raw.length; i++) {
    const item = raw[i];
    if (!item || typeof item !== "object") {
      changed = true;
      continue;
    }
    const obj = item as Record<string, unknown>;
    const title = typeof obj.title === "string" ? obj.title.trim() : "";
    if (!title) {
      changed = true;
      continue;
    }
    const id = typeof obj.id === "string" && obj.id.trim() ? obj.id.trim() : `step-${steps.length + 1}`;
    const rawStatus = obj.status as PlanStep["status"];
    const status: PlanStep["status"] = VALID_PLAN_STATUSES.has(rawStatus) ? rawStatus : "pending";
    if (id !== obj.id || status !== obj.status || title !== obj.title) changed = true;
    const anchor = typeof obj.anchor === "string" ? obj.anchor.trim() : "";
    steps.push({ id, title, status, ...(anchor ? { anchor } : {}) });
  }
  return { steps, changed };
}

function normalizePendingInterjections(raw: unknown): {
  items: PendingInterjection[];
  changed: boolean;
} {
  if (!Array.isArray(raw)) return { items: [], changed: raw !== undefined };
  let changed = false;
  const items: PendingInterjection[] = [];
  for (const entry of raw) {
    if (!entry || typeof entry !== "object") {
      changed = true;
      continue;
    }
    const obj = entry as Record<string, unknown>;
    const prompt = typeof obj.prompt === "string" ? obj.prompt.trim() : "";
    const attachments = Array.isArray(obj.attachments)
      ? obj.attachments
          .filter((a): a is Record<string, unknown> => Boolean(a && typeof a === "object"))
          .map((a) => ({
            id: typeof a.id === "string" ? a.id : undefined,
            name: typeof a.name === "string" ? a.name : String(a.path || "file"),
            path: typeof a.path === "string" ? a.path : "",
            kind: typeof a.kind === "string" ? a.kind : "file",
            ...(typeof a.mimeType === "string" && a.mimeType.trim()
              ? { mimeType: a.mimeType.trim() }
              : {}),
          }))
          .filter((a) => Boolean(a.path))
      : undefined;
    if (!prompt && (!attachments || attachments.length === 0)) {
      changed = true;
      continue;
    }
    const id =
      typeof obj.id === "string" && obj.id.trim()
        ? obj.id.trim()
        : `intj-mig-${Date.now().toString(36)}-${items.length}`;
    const createdAt =
      typeof obj.createdAt === "number" && Number.isFinite(obj.createdAt) ? obj.createdAt : Date.now();
    items.push({
      id, prompt, ...(attachments && attachments.length > 0 ? { attachments } : {}), createdAt,
      ...(obj.mode === "planning" || obj.mode === "fast" || obj.mode === "auto" ? { mode: obj.mode } : {}),
      ...(typeof obj.submittedRunId === "string" ? { submittedRunId: obj.submittedRunId } : {}),
    });
  }
  return { items, changed };
}

export class SessionStore {
  private filePath: string;
  private sessions = new Map<string, AgentSessionRecord>();
  private persistTimer: ReturnType<typeof setTimeout> | null = null;
  private writeInFlight: Promise<void> | null = null;
  private dirty = false;
  private syncVersion = 0;

  constructor(storageDir: string) {
    fs.mkdirSync(storageDir, { recursive: true });
    this.filePath = path.join(storageDir, "sessions.json");
    this.load();
  }

  private load() {
    let needsMigrationFlush = false;
    try {
      if (!fs.existsSync(this.filePath)) return;
      const parsed = JSON.parse(fs.readFileSync(this.filePath, "utf8")) as
        | Array<Partial<AgentSessionRecord> & { id?: string }>
        | { sessions?: Array<Partial<AgentSessionRecord> & { id?: string }> };
      const list = Array.isArray(parsed)
        ? parsed
        : parsed && typeof parsed === "object" && Array.isArray(parsed.sessions)
          ? parsed.sessions
          : null;
      if (!Array.isArray(parsed) && list) {
        needsMigrationFlush = true;
      }
      if (list) {
        const defaultWsPath = getDefaultWorkspace().path;
        for (const item of list) {
          if (!item || typeof item !== "object" || typeof item.id !== "string" || !item.id.trim()) {
            needsMigrationFlush = true;
            continue;
          }
          const rawVersion = typeof item.schemaVersion === "number" ? item.schemaVersion : 0;
          const { messages, changed: msgsChanged } = normalizeRawMiddleMessages(item.middleMessages);
          const { steps, changed: planChanged } = normalizePlanSteps(item.currentPlan);
          const rawStatus = item.status as AgentSessionRecord["status"] | undefined;
          const status: NonNullable<AgentSessionRecord["status"]> =
            rawStatus && VALID_SESSION_STATUSES.has(rawStatus) ? rawStatus : "idle";
          const { items: normalizedInterjections, changed: intjChanged } =
            normalizePendingInterjections(item.pendingInterjections);
          // Drop stale unabsorbed interjections left on terminal/idle legacy sessions
          const isTerminalOrIdle =
            status === "idle" ||
            status === "completed" ||
            status === "failed" ||
            status === "cancelled";
          const pendingInterjections = isTerminalOrIdle ? [] : normalizedInterjections;
          const droppedStaleInterjections = isTerminalOrIdle && normalizedInterjections.length > 0;

          const workspacePath = isBrokenWorkspacePath(item.workspacePath)
            ? defaultWsPath
            : item.workspacePath!;

          const firstRealUserMsg = messages.find((m) => m.role === "user" && !m.synthetic);
          const lastRealUserMsg = [...messages]
            .reverse()
            .find((m) => m.role === "user" && !m.synthetic);
          const originalUserRequest =
            (typeof item.originalUserRequest === "string" && item.originalUserRequest.trim()) ||
            (firstRealUserMsg?.role === "user" ? firstRealUserMsg.content : "");
          const latestUserPrompt =
            (typeof item.latestUserPrompt === "string" && item.latestUserPrompt.trim()) ||
            (lastRealUserMsg?.role === "user" ? lastRealUserMsg.content : undefined);

          const rawLrc = item.lastRunConfig;
          const lastRunConfig =
            rawLrc && typeof rawLrc === "object"
              ? {
                  mode: typeof rawLrc.mode === "string" && rawLrc.mode.trim() ? rawLrc.mode : "auto",
                  providerId:
                    typeof rawLrc.providerId === "string" && rawLrc.providerId.trim()
                      ? rawLrc.providerId.trim()
                      : undefined,
                  model:
                    typeof rawLrc.model === "string" && rawLrc.model.trim()
                      ? rawLrc.model.trim()
                      : undefined,
                  locale:
                    rawLrc.locale === "zh-CN" || rawLrc.locale === "en-US"
                      ? rawLrc.locale
                      : undefined,
                }
              : undefined;

          const recordMigrated =
            rawVersion < CURRENT_SESSION_SCHEMA_VERSION ||
            msgsChanged ||
            planChanged ||
            intjChanged ||
            droppedStaleInterjections ||
            workspacePath !== item.workspacePath ||
            status !== item.status ||
            originalUserRequest !== (item.originalUserRequest || "");

          if (recordMigrated) {
            needsMigrationFlush = true;
          }

          this.sessions.set(item.id, {
            schemaVersion: CURRENT_SESSION_SCHEMA_VERSION,
            id: item.id,
            title: typeof item.title === "string" && item.title.trim() ? item.title : "Session",
            role: item.role === "subagent" ? "subagent" : "primary",
            ...(Array.isArray(item.forkSources)
              ? { forkSources: item.forkSources.filter(id => typeof id === "string" && id) } : {}),
            taskId: typeof item.taskId === "string" ? item.taskId : undefined,
            parentSessionId:
              typeof item.parentSessionId === "string" && item.parentSessionId.trim()
                ? item.parentSessionId
                : undefined,
            depth: typeof item.depth === "number" && Number.isFinite(item.depth) ? Math.max(0, item.depth) : 0,
            workspacePath,
            originalUserRequest,
            latestUserPrompt,
            currentPlan: steps,
            pinnedOverrides: item.pinnedOverrides,
            compactedSummary: typeof item.compactedSummary === "string" ? item.compactedSummary : "",
            compactionCount:
              typeof item.compactionCount === "number" && Number.isFinite(item.compactionCount)
                ? Math.max(0, item.compactionCount)
                : 0,
            ...(typeof item.lastMeasuredPromptTokens === "number" &&
            Number.isFinite(item.lastMeasuredPromptTokens) &&
            item.lastMeasuredPromptTokens > 0
              ? { lastMeasuredPromptTokens: Math.round(item.lastMeasuredPromptTokens) }
              : {}),
            ...(typeof item.lastMeasuredEstimatedTokens === "number" &&
            Number.isFinite(item.lastMeasuredEstimatedTokens) &&
            item.lastMeasuredEstimatedTokens > 0
              ? { lastMeasuredEstimatedTokens: Math.round(item.lastMeasuredEstimatedTokens) }
              : {}),
            ...(typeof item.lastMeasuredModel === "string" && item.lastMeasuredModel.trim()
              ? { lastMeasuredModel: item.lastMeasuredModel.trim() }
              : {}),
            ...(typeof item.lastMeasuredProviderId === "string" && item.lastMeasuredProviderId
              ? { lastMeasuredProviderId: item.lastMeasuredProviderId }
              : {}),
            middleMessages: messages,
            pendingCallbacks: Array.isArray(item.pendingCallbacks) ? item.pendingCallbacks : [],
            pendingInterjections,
            skillAuthoringActive: Boolean(item.skillAuthoringActive),
            mcpAuthoringActive: Boolean(item.mcpAuthoringActive),
            errorMessage: typeof item.errorMessage === "string" ? item.errorMessage : undefined,
            lastOutput: typeof item.lastOutput === "string" ? item.lastOutput : undefined,
            status,
            stopReason: item.stopReason,
            lastRunConfig,
            createdAt:
              typeof item.createdAt === "number" && Number.isFinite(item.createdAt)
                ? item.createdAt
                : Date.now(),
            updatedAt:
              typeof item.updatedAt === "number" && Number.isFinite(item.updatedAt)
                ? item.updatedAt
                : Date.now(),
          });
        }
      }
      if (needsMigrationFlush) {
        this.flushSync();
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

  private collectPrunedList(preserveHistory = false): AgentSessionRecord[] {
    const primary: AgentSessionRecord[] = [];
    const subagents: AgentSessionRecord[] = [];
    for (const s of this.sessions.values()) {
      if (s.role === "subagent") subagents.push(s);
      else primary.push(s);
    }
    primary.sort((a, b) => b.updatedAt - a.updatedAt);
    subagents.sort((a, b) => b.updatedAt - a.updatedAt);

    // Retention limits apply to history. A quiet long-running task or paused
    // snapshot can be older than every recent chat and must stay resumable.
    const protectedIds = new Set<string>();
    for (const session of this.sessions.values()) {
      if (session.status !== "running" && !(session.role === "primary" &&
          (session.status === "paused" || session.status === "interrupted" ||
           session.stopReason === "user_paused" || session.stopReason === "process_shutdown"))) continue;
      let owner: AgentSessionRecord | undefined = session;
      while (owner && !protectedIds.has(owner.id)) {
        protectedIds.add(owner.id);
        owner = owner.parentSessionId ? this.sessions.get(owner.parentSessionId) : undefined;
      }
    }
    // Forking the oldest record at the retention limit must not evict its
    // source. Only recent forks protect a direct source, never a whole chain.
    for (const fork of primary.slice(0, MAX_PRIMARY_SESSIONS)) {
      if (fork.forkSources?.[0]) protectedIds.add(fork.forkSources[0]);
    }
    const keptPrimary = preserveHistory ? primary : primary.filter((s, index) => index < MAX_PRIMARY_SESSIONS || protectedIds.has(s.id));
    const keptSubagents = preserveHistory ? subagents : subagents.filter((s, index) => index < MAX_SUBAGENT_SESSIONS || protectedIds.has(s.id));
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

    return [...keptPrimary, ...keptSubagents]
      .sort((a, b) => b.updatedAt - a.updatedAt)
      .map((s) => {
        // Guarantee raw image base64 is NEVER serialized to sessions.json
        const hasBase64 = s.middleMessages.some(
          (m) => m.role === "user" && m.images?.some((img) => Boolean(img.base64))
        );
        if (!hasBase64) return s;
        return {
          ...s,
          middleMessages: s.middleMessages.map((m) =>
            m.role === "user" && m.images
              ? {
                  ...m,
                  images: m.images.map(({ path: p, name, mimeType }) => ({
                    path: p,
                    name,
                    mimeType,
                  })),
                }
              : m
          ),
        };
      });
  }

  private persist() {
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
    const version = this.syncVersion;
    const tmpPath = `${this.filePath}.tmp.${process.pid}.${Date.now()}`;
    const run = (async () => {
      try {
        const snapshot = snapshotSessionData(this.collectPrunedList());
        await fsp.writeFile(tmpPath, encodeSessions(snapshot), "utf8");
        // Normal edits queue the next checkpoint instead of starving this one.
        // A synchronous checkpoint (delete, fork, shutdown) supersedes it.
        if (this.syncVersion !== version) {
          await fsp.unlink(tmpPath);
          return;
        }
        // Do not allow a flushSync() between the version check and replacement.
        fs.renameSync(tmpPath, this.filePath);
      } catch {
        // Retry on next persist cycle; clean up orphan tmp
        if (this.syncVersion === version) {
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
  flushSync(options?: { preserveHistory?: boolean }) {
    if (this.persistTimer) {
      clearTimeout(this.persistTimer);
      this.persistTimer = null;
    }
    this.syncVersion += 1;
    this.dirty = false;
    const tmpPath = `${this.filePath}.tmp.sync.${process.pid}`;
    try {
      const payload = JSON.stringify(this.collectPrunedList(options?.preserveHistory));
      fs.writeFileSync(tmpPath, payload, "utf8");
      fs.renameSync(tmpPath, this.filePath);
      return true;
    } catch {
      try {
        if (fs.existsSync(tmpPath)) fs.unlinkSync(tmpPath);
      } catch {
        // ignore
      }
      return false;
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
    const markInterrupted = (session: AgentSessionRecord) => {
      session.status = "interrupted";
      session.stopReason = "process_shutdown";
      session.updatedAt = Date.now();
      if (session.role === "primary") interruptedIds.push(session.id);
      changed = true;
    };
    for (const session of this.sessions.values()) {
      // An idle session may have received a return immediately before exit,
      // while the coalesced wakeup was still pending.
      const awaitingWakeup = session.role === "primary" && session.status === "idle" &&
        session.pendingCallbacks.length > 0;
      if ((!awaitingWakeup && session.status !== "running") || session.stopReason === "user_paused") continue;
      markInterrupted(session);
      if (session.role !== "subagent") continue;

      // A completed main turn may still own live work via a finished
      // intermediate worker. Only the main conversation can resume.
      const seen = new Set([session.id]);
      let root = session;
      while (root.role === "subagent" && root.parentSessionId && !seen.has(root.parentSessionId)) {
        const parent = this.sessions.get(root.parentSessionId);
        if (!parent || parent.stopReason === "user_paused" ||
            parent.status === "paused" || parent.status === "cancelled") break;
        seen.add(parent.id);
        root = parent;
      }
      if (root.role !== "primary") continue;
      if (root.status === "idle" || root.status === "completed" || root.status === "running") {
        markInterrupted(root);
      }
      if (root.status !== "interrupted") continue;
      const callback = interruptedWorkerCallback(session, root);
      if (!root.pendingCallbacks.some(cb => cb.id === callback.id)) root.pendingCallbacks.push(callback);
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
      const isErrored =
        !isShutdown &&
        !isUserPaused &&
        (s.status === "failed" || s.stopReason === "error");

      if (!isShutdown && !isUserPaused && !isErrored) continue;
      if (!s.originalUserRequest && s.middleMessages.length === 0) continue;

      const done = s.currentPlan.filter((p) => p.status === "done").length;
      out.push({
        id: s.id,
        title: s.title,
        workspacePath: s.workspacePath,
        status: isShutdown ? "interrupted" : "paused",
        stopReason: isShutdown ? "process_shutdown" : isErrored ? "error" : "user_paused",
        canAutoResume: isShutdown,
        planProgress: s.currentPlan.length > 0 ? `${done}/${s.currentPlan.length}` : "none",
        updatedAt: s.updatedAt,
      });
    }
    return out.sort((a, b) => b.updatedAt - a.updatedAt);
  }

  renameSession(id: string, title: string) {
    const session = this.sessions.get(id);
    if (session?.role !== "primary" || !title.trim()) return false;
    session.title = title.trim();
    this.persist();
    return true;
  }

  getOrCreate(params: {
    title?: string;
    id: string;
    workspacePath: string;
    firstUserPrompt: string;
  }): AgentSessionRecord {
    const existing = this.sessions.get(params.id);
    if (existing) {
      if (!existing.originalUserRequest && params.firstUserPrompt) {
        existing.originalUserRequest = params.firstUserPrompt;
      }
      if (params.title?.trim()) existing.title = params.title.trim();
      existing.workspacePath = params.workspacePath || existing.workspacePath;
      existing.updatedAt = Date.now();
      this.persist();
      return existing;
    }

    const now = Date.now();
    const record: AgentSessionRecord = {
      schemaVersion: CURRENT_SESSION_SCHEMA_VERSION,
      id: params.id,
      title: params.title?.trim() || params.firstUserPrompt.slice(0, 48) || "Session",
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
      mcpAuthoringActive: false,
      status: "idle",
      createdAt: now,
      updatedAt: now,
    };
    this.sessions.set(record.id, record);
    this.persist();
    return record;
  }

  /** Copy model history at one point in the run. No task, approval or inbox changes owner. */
  forkSession(
    sourceId: string,
    targetId: string,
    title: string,
    live?: { partialText?: string; toolResults?: MiddleMessage[]; callbackText?: string }
  ): AgentSessionRecord | null {
    const source = this.sessions.get(sourceId);
    if (!source || source.role !== "primary" || !targetId?.trim() || !title?.trim() ||
        this.sessions.has(targetId)) return null;

    const now = Date.now();
    const branch: AgentSessionRecord = structuredClone({
      ...source,
      id: targetId,
      forkSources: [sourceId, ...(source.forkSources ?? [])],
      title: title.trim(),
      depth: 0,
      status: "idle",
      pendingCallbacks: [],
      pendingInterjections: [],
      createdAt: now,
      updatedAt: now,
    });
    delete branch.parentSessionId;
    delete branch.taskId;
    delete branch.stopReason;
    delete branch.errorMessage;

    // Only the final tool batch can be unfinished. Keep prior history (including
    // signed provider blocks and compacted turns) byte-for-byte as stored.
    const history = branch.middleMessages;
    let i = history.length - 1;
    while (i >= 0 && history[i].role === "tool") i--;
    const tail = history[i];
    if (tail?.role === "assistant" && tail.toolCalls?.length) {
      const results = [...history.slice(i + 1), ...structuredClone(live?.toolResults ?? [])];
      const byId = new Map(results.flatMap(m => m.role === "tool" ? [[m.toolCallId, m] as const] : []));
      history.length = i + 1;
      for (const call of tail.toolCalls) {
        history.push(byId.get(call.id) ?? {
          role: "tool", toolCallId: call.id, toolName: call.name, status: "error",
          content: "[No result at fork. This action belongs to the original session. Check its outcome before repeating.]",
          timestamp: now,
        });
      }
    }
    if (live?.partialText?.trim()) {
      history.push({ role: "assistant", content: live.partialText, timestamp: now });
      branch.lastOutput = live.partialText;
    }

    if (live?.callbackText) {
      history.push({ role: "user", synthetic: true, content: live.callbackText, timestamp: now });
    }

    // The renderer may still roll back if its workspace is full. Defer
    // retention until the next ordinary save so no unrelated record is lost.
    this.sessions.set(targetId, branch);
    if (!this.flushSync({ preserveHistory: true })) {
      this.sessions.delete(targetId);
      this.persist();
      throw new Error("Could not save forked session");
    }
    return branch;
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
      schemaVersion: CURRENT_SESSION_SCHEMA_VERSION,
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
      mcpAuthoringActive: false,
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

  enqueueCallback(sessionId: string, callback: CallbackEnvelope): boolean {
    const rec = this.sessions.get(sessionId);
    if (!rec || callback.targetSessionId !== sessionId) return false;
    if (rec.pendingCallbacks.some(item => item.id === callback.id ||
        (item.taskId === callback.taskId && item.status !== "checkpoint"))) return false;
    // A final result supersedes its live snapshots. Never advise the model
    // to reattach to a task that finished while the current tool was running.
    rec.pendingCallbacks = rec.pendingCallbacks.filter(item => item.taskId !== callback.taskId);
    rec.pendingCallbacks.push(callback);
    rec.updatedAt = Date.now();
    this.persist();
    return true;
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

  removeInterjection(sessionId: string, interjectionId: string): boolean {
    const rec = this.sessions.get(sessionId);
    if (!rec || !Array.isArray(rec.pendingInterjections) || rec.pendingInterjections.length === 0) {
      return false;
    }
    const before = rec.pendingInterjections.length;
    rec.pendingInterjections = rec.pendingInterjections.filter((item) => item.id !== interjectionId);
    if (rec.pendingInterjections.length === before) return false;
    rec.updatedAt = Date.now();
    this.persist();
    return true;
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
    const workers = Array.from(this.sessions.values())
      .filter(s => s.role === "subagent")
      .sort((a, b) => b.updatedAt - a.updatedAt);
    // Hydrate the full retained tree for a selected conversation. The global
    // startup list remains bounded but includes ancestors of visible workers.
    const visible = new Set<string>();
    for (const [index, worker] of workers.entries()) {
      if (!parentSessionId && index >= 40 && worker.status !== "running") continue;
      const path = new Set<string>();
      let current: AgentSessionRecord | undefined = worker;
      while (current?.role === "subagent" && !path.has(current.id)) {
        path.add(current.id);
        if (!parentSessionId || current.parentSessionId === parentSessionId) {
          for (const id of path) visible.add(id);
          if (parentSessionId) break;
        }
        current = current.parentSessionId ? this.sessions.get(current.parentSessionId) : undefined;
      }
    }
    return workers.filter(s => visible.has(s.id));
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
    errorMessage?: string;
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
      errorMessage: s.errorMessage,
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
