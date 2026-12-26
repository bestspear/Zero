import { selectModel } from "../../shared/modelSelection";
import { hasUnresolvedPlan, parsePlanStepStatus } from "../../shared/planning";
import { CONVERSATION_TITLE_COLORS, PROJECT_SESSION_LIMITS } from "../../shared/contracts/agent";
import { computeCompactionTriggerTokens, MAX_CONTEXT_WINDOW_TOKENS } from "../../shared/compaction";
import { create } from "zustand";
import {
  archiveBoundary, archiveDetails, archiveMessages, callbackKeys, publishHistory,
  restoreHistoryPages, retainedHistoryKeys, validDetail,
} from "./chatHistory";
import { branchTitle, forkTimeline, replyArtifactId } from "./conversationFork";
import { resolveRootConversationId } from "./conversationActivity";
import { callbackBlock, hasCallback, normalizeCallbackTiming } from "./subagentOutcomes";
import { changeComposer, composerFor, restoreInputs, restorePrompt, setQueueHold, type ComposerInput } from "./conversationInput";
import { TRANSLATIONS, type Locale, type Messages } from "../i18n/translations";
import { ElectronAgentRuntime } from "../runtime/ElectronAgentRuntime";
import {
  agentDesktopBridge,
  browserBridge,
  FALLBACK_CORE_TOOLS,
  getDefaultWorkspace,
  listWorkspaceDir,
  pickWorkspaceFolder,
} from "../services/desktopBridge";
import type {
  AgentConfig,
  AgentEvent,
  AgentMode,
  ArtifactDocument,
  AssistantBlock,
  AssistantMessage,
  AttachmentRef,
  BillingSettings,
  ConfiguredModel,
  ContextBreakdown,
  Conversation,
  ConversationTitleColor,
  CoreToolInfo,
  DiffPayload,
  FetchModelsResult,
  FileEntry,
  FilePreviewTarget,
  LlmProvider,
  McpServerStatus,
  McpTransport,
  ModelPricingRule,
  Project,
  ProviderConfig,
  QueuedPromptItem,
  ResumableSessionInfo,
  SettingsTab,
  SidePaneTab,
  SidePaneTabItem,
  SkillsSnapshot,
  StepItem,
  SubagentSessionRecord,
  SubagentViewState,
  ThemeMode,
  ToolCategory,
  TrackedTaskSnapshot,
  UsageSnapshot,
  UsageTimeRange,
  UserMessage,
  WorkspaceInfo,
} from "../types/agent";
import type {
  BrowserEngineSnapshot,
  BrowserSessionInfo,
  BrowserToolDefinition,
  BrowserToolExecutionLog,
  BrowserToolResult,
} from "../types/browser";

const LIVE_SUBAGENTS_KEY = "zero.liveSubagents";
const LOCALE_STORAGE_KEY = "zero.locale";
const WORKSPACE_STATE_KEY = "zero.workspaceState.v2";
const LEGACY_WORKSPACE_STATE_KEYS = ["zero.workspaceState.v1", "zero.workspaceState"];
export const WORKSPACE_SCHEMA_VERSION = 6;
const DEFAULT_PROJ_ID = "proj-default";

const electronRuntime = new ElectronAgentRuntime();

// Module-level singleton cleanup handles ensure IPC listeners (`agent://event`, `browser://state`)
// can NEVER be double-subscribed even under React.StrictMode double-mounts or HMR reloads.
let activeAgentUnsub: (() => void) | null = null;
let flushLiveDeltas: (() => void) | undefined;
let activeBrowserUnsub: (() => void) | null = null;
const pendingDirectoryReads = new Map<string, symbol>();

// Bounded set of cancelled runIds so late in-flight IPC events from a stopped run can NEVER
// auto-dequeue queued prompts, resurrect dead approval cards, hijack a newer run, or stick TopBar.
const cancelledRunIds = new Set<string>();
const cancellingConversationIds = new Set<string>();
const resumingConversationIds = new Set<string>();
const cancelledInterjectionIds = new Set<string>();
const pendingModelUpdates = new Map<string, Promise<boolean>>();
let taskRefreshSeq = 0;
let modelWindowWrite = Promise.resolve();
function markInterjectionCancelled(interjectionId: string) {
  if (!interjectionId) return;
  cancelledInterjectionIds.add(interjectionId);
  if (cancelledInterjectionIds.size > 200) {
    const first = cancelledInterjectionIds.values().next().value;
    if (first) cancelledInterjectionIds.delete(first);
  }
}
function markRunCancelled(runId?: string) {
  if (!runId || runId === "__manual_stop__") return;
  cancelledRunIds.add(runId);
  if (cancelledRunIds.size > 200) {
    const first = cancelledRunIds.values().next().value;
    if (first) cancelledRunIds.delete(first);
  }
}

function resolveNewSessionModel(
  lastSelectedModel: { providerId: string; modelId: string } | null | undefined,
  config: AgentConfig | null
): { providerId: string; modelId: string } | null {
  if (config) {
    if (lastSelectedModel?.providerId && lastSelectedModel?.modelId) {
      const matched = resolveConversationModel(lastSelectedModel, config);
      if (matched) {
        return { providerId: matched.providerId, modelId: matched.modelId };
      }
    }
    const fromConfig = resolveConversationModel(null, config);
    if (fromConfig) {
      return { providerId: fromConfig.providerId, modelId: fromConfig.modelId };
    }
    return null;
  }
  if (lastSelectedModel?.providerId && lastSelectedModel?.modelId) {
    return {
      providerId: lastSelectedModel.providerId,
      modelId: lastSelectedModel.modelId,
    };
  }
  return null;
}

function sanitizeFinishedBlocks(
  blocks: AssistantBlock[],
  cancelNote?: string
): AssistantBlock[] {
  let changed = false;
  const next = blocks.map((b) => {
    if (b.kind === "thinking" && b.streaming) {
      changed = true;
      return { ...b, streaming: false };
    }
    if (b.kind === "tool_call" && b.status === "running") {
      changed = true;
      return {
        ...b,
        status: cancelNote ? "cancelled" as const : "error" as const,
        output: b.output || cancelNote || "Interrupted",
      };
    }
    if (b.kind === "approval" && b.status === "pending") {
      changed = true;
      return { ...b, status: "rejected" as const };
    }
    return b;
  });
  return changed ? next : blocks;
}

// Several workers may finish in one turn of the event loop. The wakeup
// names the first callback. Only coalesce the contiguous notes from that
// callback onward, never an intervening user or assistant turn.
function joinCallbackNotes(messages: Conversation["messages"], runId: string) {
  if (!runId.startsWith("run-cb-")) return null;
  const notes: AssistantMessage[] = [];
  for (let i = messages.length - 1; i >= 0; --i) {
    const note = messages[i];
    if (note.role !== "assistant" || !note.runId.startsWith("cb-ev-") || note.status !== "done") break;
    notes.push(note);
    if (!runId.endsWith("-" + note.runId.slice("cb-ev-".length))) continue;
    return [
      ...messages.slice(0, i),
      { ...note, runId, status: "streaming" as const, blocks: notes.reverse().flatMap(m => m.blocks) },
    ];
  }
  return null;
}

function isBrokenFrontendWorkspacePath(p: string | undefined): boolean {
  if (typeof p !== "string" || !p.trim()) return true;
  const trimmed = p.trim();
  if (trimmed === "~/zero-workspace" || trimmed === "/" || trimmed === "\\") return true;
  if (trimmed.includes(".app/Contents")) return true;
  return false;
}

// An empty project ID is a standalone conversation. It uses the default
// folder without adding a project to the sidebar or the command palette.
function projectForChat(projects: Project[], id: string | undefined, defaultPath: string): WorkspaceInfo & { id: string } {
  if (id !== "") {
    const project = projects.find(p => p.id === id) ?? projects.find(p => p.isDefault) ?? projects[0];
    if (project) return project;
  }
  const name = defaultPath.split(/[\\/]/).filter(Boolean).pop() || "Zero";
  return { id: "", path: defaultPath, name };
}

// Launching Zero from another directory may change the default for new chats.
// A previous chat's file tree and @ search must follow its actual Agent workspace.
function workspaceFor(project: WorkspaceInfo, conv?: Conversation): WorkspaceInfo {
  const path = conv?.workspacePath;
  return { name: project.name, path: path && !isBrokenFrontendWorkspacePath(path) ? path : project.path };
}

function sanitizePersistedPlan(raw: unknown): StepItem[] | undefined {
  if (raw === undefined) return undefined;
  if (!Array.isArray(raw)) return [];
  const out: StepItem[] = [];
  for (let i = 0; i < raw.length; i++) {
    const item = raw[i];
    if (!item || typeof item !== "object") continue;
    const obj = item as Record<string, unknown>;
    const title = typeof obj.title === "string" ? obj.title.trim() : "";
    if (!title) continue;
    const id = typeof obj.id === "string" && obj.id.trim() ? obj.id.trim() : `step-${out.length + 1}`;
    const status = parsePlanStepStatus(obj.status) ?? "pending";
    const anchor = typeof obj.anchor === "string" ? obj.anchor.trim() : "";
    out.push({ id, title, status, ...(anchor ? { anchor } : {}) });
  }
  return out;
}

function stripAttachmentPreviewUrls(attachments: AttachmentRef[]): AttachmentRef[] {
  let changed = false;
  const out = attachments.map((att) => {
    if (!att.previewDataUrl) return att;
    changed = true;
    const { previewDataUrl: _drop, ...rest } = att;
    return rest;
  });
  return changed ? out : attachments;
}

function sanitizePersistedAttachments(raw: unknown): AttachmentRef[] {
  if (!Array.isArray(raw)) return [];
  const out: AttachmentRef[] = [];
  for (let i = 0; i < raw.length; i++) {
    const item = raw[i];
    if (!item || typeof item !== "object") continue;
    const obj = item as Record<string, unknown>;
    const pathStr = typeof obj.path === "string" ? obj.path.trim() : "";
    if (!pathStr) continue;
    const name =
      typeof obj.name === "string" && obj.name.trim()
        ? obj.name.trim()
        : pathStr.split("/").pop() || pathStr;
    const id = typeof obj.id === "string" && obj.id.trim() ? obj.id.trim() : `att-${pathStr}-${i}`;
    const kind: AttachmentRef["kind"] =
      obj.kind === "folder" || obj.kind === "image" ? obj.kind : "file";
    const mimeType =
      typeof obj.mimeType === "string" && obj.mimeType.trim() ? obj.mimeType.trim() : undefined;
    out.push({ id, name, path: pathStr, kind, ...(mimeType ? { mimeType } : {}) });
  }
  return out;
}

function sanitizePersistedBlocks(raw: unknown, msgId: string): AssistantBlock[] {
  if (!Array.isArray(raw)) return [];
  const out: AssistantBlock[] = [];
  for (let i = 0; i < raw.length; i++) {
    const b = raw[i];
    if (!b || typeof b !== "object") continue;
    const obj = b as Record<string, unknown>;
    const id = typeof obj.id === "string" && obj.id.trim() ? obj.id : `${msgId}-blk-${i}`;
    // Dropping an invalid pointer here would make its page look unreferenced
    // to startup cleanup, leaving no way to repair the original snapshot.
    if ((obj.kind === "tool_call" || obj.kind === "thinking") &&
        obj.archivedDetail != null && !validDetail(obj.archivedDetail)) {
      throw new Error("Invalid archived detail reference");
    }
    switch (obj.kind) {
      case "thinking":
        out.push({
          kind: "thinking",
          id,
          content: typeof obj.content === "string" ? obj.content : "",
          streaming: false,
          ...(validDetail(obj.archivedDetail) ? { archivedDetail: obj.archivedDetail } : {}),
          ...(typeof obj.durationMs === "number" ? { durationMs: obj.durationMs } : {}),
        });
        break;
      case "text":
        out.push({
          kind: "text",
          id,
          content: typeof obj.content === "string" ? obj.content : "",
        });
        break;
      case "steps": {
        const steps = sanitizePersistedPlan(obj.steps) ?? [];
        out.push({ kind: "steps", id, steps });
        break;
      }
      case "tool_call": {
        const status =
          obj.status === "success" || obj.status === "error" || obj.status === "cancelled" || obj.status === "snapshot"
            ? obj.status
            : "error";
        out.push(normalizeCallbackTiming({
          kind: "tool_call",
          id,
          name: typeof obj.name === "string" && obj.name ? obj.name : "tool",
          category:
            obj.category === "file" ||
            obj.category === "edit" ||
            obj.category === "terminal" ||
            obj.category === "search" ||
            obj.category === "web" ||
            obj.category === "mcp"
              ? obj.category
              : "mcp",
          summary: typeof obj.summary === "string" ? obj.summary : String(obj.name || "tool"),
          input:
            obj.input && typeof obj.input === "object" && !Array.isArray(obj.input)
              ? (obj.input as Record<string, unknown>)
              : {},
          output:
            typeof obj.output === "string"
              ? obj.output
              : obj.status === "running"
                ? "Interrupted"
                : undefined,
          status,
          ...(validDetail(obj.archivedDetail) ? { archivedDetail: obj.archivedDetail } : {}),
          ...(obj.inherited === true ? { inherited: true } : {}),
          ...(typeof obj.startedAt === "number" ? { startedAt: obj.startedAt } : {}),
          ...(typeof obj.durationMs === "number" ? { durationMs: obj.durationMs } : {}),
          ...(obj.diff && typeof obj.diff === "object" ? { diff: obj.diff as DiffPayload } : {}),
        }));
        break;
      }
      case "approval":
        out.push({
          kind: "approval",
          id,
          runId: typeof obj.runId === "string" ? obj.runId : "",
          title: typeof obj.title === "string" ? obj.title : "Approval",
          description: typeof obj.description === "string" ? obj.description : "",
          ...(typeof obj.command === "string" ? { command: obj.command } : {}),
          risk:
            obj.risk === "low" || obj.risk === "high" ? obj.risk : "medium",
          status:
            obj.status === "approved" || obj.status === "rejected"
              ? obj.status
              : "rejected",
        });
        break;
      case "artifact_ref":
        if (typeof obj.artifactId === "string" && obj.artifactId) {
          out.push({
            kind: "artifact_ref",
            id,
            artifactId: obj.artifactId,
            title: typeof obj.title === "string" ? obj.title : obj.artifactId,
            artifactKind:
              obj.artifactKind === "plan" ||
              obj.artifactKind === "walkthrough" ||
              obj.artifactKind === "report" ||
              obj.artifactKind === "code"
                ? obj.artifactKind
                : "report",
            summary: typeof obj.summary === "string" ? obj.summary : "",
          });
        }
        break;
      default:
        break;
    }
  }
  return out;
}

// Reattach in-progress blocks only after the main process confirms ownership.
const liveBlockIdsByRun = new Map<string, Set<string>>();

function retractBlock(message: AssistantMessage, blockId: string): AssistantMessage {
  const block = message.blocks.find(b => b.id === blockId);
  return {
    ...message,
    ...(block?.kind === "text" && block.content.trim() ? { interruptedText: block.content } : {}),
    blocks: message.blocks.filter(b => b.id !== blockId),
  };
}

function restoreLiveMessage(message: AssistantMessage): AssistantMessage {
  const ids = liveBlockIdsByRun.get(message.runId);
  return {
    ...message,
    status: "streaming",
    errorMessage: undefined,
    blocks: message.blocks.map(block => {
      if (!ids?.has(block.id)) return block;
      if (block.kind === "thinking") return { ...block, streaming: true };
      if (block.kind === "tool_call") return {
        ...block, status: "running", output: block.output === "Interrupted" ? undefined : block.output,
      };
      return block;
    }),
  };
}

function sanitizePersistedMessages(messages: Conversation["messages"]): Conversation["messages"] {
  if (!Array.isArray(messages)) return [];
  const out: Conversation["messages"] = [];
  for (let i = 0; i < messages.length; i++) {
    const raw = messages[i];
    if (!raw || typeof raw !== "object") continue;
    const m = raw as unknown as Record<string, unknown>;
    const id = typeof m.id === "string" && m.id.trim() ? m.id : `msg-mig-${i}`;
    const createdAt =
      typeof m.createdAt === "number" && Number.isFinite(m.createdAt) ? m.createdAt : Date.now();
    if (m.role === "user") {
      out.push({
        id,
        role: "user",
        content: typeof m.content === "string" ? m.content : m.content == null ? "" : String(m.content),
        attachments: sanitizePersistedAttachments(m.attachments),
        createdAt,
        ...(m.interjected === true ? { interjected: true } : {}),
      });
    } else if (m.role === "assistant") {
      const blocks = sanitizePersistedBlocks(m.blocks, id);
      const rawBlocks = Array.isArray(m.blocks) ? (m.blocks as Array<Record<string, unknown>>) : [];
      const hadPendingToolOrApproval = rawBlocks.some(
        (b) =>
          b &&
          typeof b === "object" &&
          ((b.kind === "tool_call" && b.status === "running") ||
            (b.kind === "approval" && b.status === "pending"))
      );
      const hasText = blocks.some((b) => b.kind === "text" && b.content.trim().length > 0);
      const rawStatus = m.status as AssistantMessage["status"];
      if (typeof m.runId === "string" && (rawStatus === "streaming" || rawStatus === "waiting_approval")) {
        liveBlockIdsByRun.set(m.runId, new Set(rawBlocks
          .filter(b => b && ((b.kind === "tool_call" && b.status === "running") ||
                             (b.kind === "thinking" && b.streaming)))
          .map(b => String(b.id))));
      }
      const nextStatus: AssistantMessage["status"] =
        rawStatus === "streaming" || rawStatus === "waiting_approval"
          ? hasText && !hadPendingToolOrApproval
            ? "done"
            : "cancelled"
          : rawStatus === "done" || rawStatus === "error" || rawStatus === "cancelled"
            ? rawStatus
            : "done";
      out.push({
        id,
        role: "assistant",
        runId: typeof m.runId === "string" ? m.runId : `run-mig-${i}`,
        blocks,
        status: nextStatus,
        ...(m.modelFailure === true && rawStatus === "error" ? { modelFailure: true } : {}),
        ...(typeof m.interruptedText === "string" && m.interruptedText && rawStatus !== "done"
          ? { interruptedText: m.interruptedText }
          : {}),
        ...(typeof m.errorMessage === "string" && m.errorMessage
          ? { errorMessage: m.errorMessage }
          : {}),
        createdAt,
      });
    }
  }
  return out;
}

// The hot transcript is the only UI copy until a history page is committed.
// Never shorten tool results or diffs here. Older details move to immutable
// pages, and temporary attachment previews can be recreated from their paths.
function conversationsForStorage(conversations: Conversation[]): Conversation[] {
  return conversations.map((c) => ({
    ...c,
    liveRetry: undefined,
    // Only a still-running primary task can restore its round on renderer reload.
    loopRound: undefined,
    messages: c.messages.map((m) => {
      if (m.role !== "user" || !m.attachments.length) return m;
      const cleanAtts = stripAttachmentPreviewUrls(m.attachments);
      return cleanAtts === m.attachments ? m : { ...m, attachments: cleanAtts };
    }),
  }));
}

function getInitialLocale(): Locale {
  if (typeof window !== "undefined") {
    const saved = window.localStorage.getItem(LOCALE_STORAGE_KEY);
    if (saved === "zh-CN" || saved === "en-US") return saved;
  }
  return "zh-CN";
}

function syncDocumentLocale(locale: Locale) {
  if (typeof document !== "undefined") {
    document.documentElement.lang = locale;
    document.title = TRANSLATIONS[locale].appTitle;
  }
  if (typeof window !== "undefined") {
    window.zeroDesktop?.setLocale?.(locale);
  }
}

function makeId(prefix: string): string {
  return `${prefix}-${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 7)}`;
}

function extractPreviewTabTitle(filePath: string): string {
  const clean = filePath.trim().replace(/\\/g, "/").replace(/\/+$/, "");
  return clean.split("/").filter(Boolean).pop() || clean || "Preview";
}

// A relative file name is meaningful only in the project it came from.
// Keep the original target for IPC, including literal # and % characters.
function previewKey(target?: FilePreviewTarget) {
  if (!target?.path) return "";
  let file = target.path.replace(/\\/g, "/");
  if (/^file:\//i.test(file)) {
    try {
      const url = new URL(file);
      if (!url.hostname && !/%2f|%5c/i.test(url.pathname)) {
        file = decodeURIComponent(url.pathname).replace(/^\/(?=[a-z]:\/)/i, "");
      }
    } catch {
      // Leave malformed URLs to the reader, which can report a path error.
    }
  }
  const root = (target.workspacePath || "").replace(/\\/g, "/").replace(/\/+$/, "");
  const absolute = /^(?:\/|~\/|[a-z]:\/|file:\/\/)/i.test(file)
    ? file
    : root + "/" + file;
  return JSON.stringify([root, absolute.replace(/\/(?:\.\/)+/g, "/")]);
}

function scopedTarget(s: AppState, target: FilePreviewTarget) {
  const conversation = s.conversations.find(c => c.id === s.activeConversationId);
  return { ...target, workspacePath: target.workspacePath || conversation?.workspacePath || s.workspace.path };
}

export { replyArtifactId };

export function responseText(message: AssistantMessage) {
  return message.blocks.filter((b) => b.kind === "text").map((b) => b.content).join("\n\n");
}

export function upsertSidePaneTab(
  tabs: SidePaneTabItem[],
  activeTabId: string | null,
  sidePaneWidth: number,
  kind: SidePaneTab,
  opts?: {
    title?: string;
    subagentId?: string;
    commandTaskId?: string;
    filePath?: string;
    previewTarget?: FilePreviewTarget;
  }
): {
  sidePaneOpen: true;
  sidePaneTabs: SidePaneTabItem[];
  activeSidePaneTabId: string;
  sidePaneTab: SidePaneTab;
  browserFullView: false;
  sidePaneWidth: number;
} {
  const nextWidth =
    kind === "browser" && sidePaneWidth < 520
      ? 540
      : kind === "preview" && sidePaneWidth < 480
        ? 520
        : sidePaneWidth;

  // The preview index, file tree and each document have independent lifetimes.
  const previewPathKey = previewKey(opts?.previewTarget);
  const opener = previewPathKey && activeTabId && tabs.find(t => t.id === activeTabId && t.kind !== "launcher");
  const existingIdx = tabs.findIndex((t) => {
    if (t.kind !== kind) return false;
    if (kind === "subagents" && opts?.subagentId) return t.subagentId === opts.subagentId;
    if (kind === "preview") return previewKey(t.previewTarget) === previewPathKey;
    return true;
  });

  const resolvedTitle =
    opts?.title || (kind === "preview" && previewPathKey ? extractPreviewTabTitle(opts!.previewTarget!.path) : undefined);

  if (existingIdx !== -1) {
    const existing = tabs[existingIdx];
    const updated: SidePaneTabItem = {
      ...existing,
      ...(resolvedTitle ? { title: resolvedTitle } : {}),
      ...(opts?.subagentId ? { subagentId: opts.subagentId } : {}),
      ...(opts?.commandTaskId !== undefined ? { commandTaskId: opts.commandTaskId } : {}),
      ...(opts?.filePath !== undefined ? { filePath: opts.filePath } : {}),
      ...(opts?.previewTarget ? { previewTarget: opts.previewTarget, filePath: opts.previewTarget.path } : {}),
      ...(opener && opener.id !== existing.id ? { returnTabId: opener.id } : {}),
    };
    const nextTabs = tabs.map((t, i) => (i === existingIdx ? updated : t));
    return {
      sidePaneOpen: true,
      sidePaneTabs: nextTabs,
      activeSidePaneTabId: updated.id,
      sidePaneTab: kind,
      browserFullView: false,
      sidePaneWidth: nextWidth,
    };
  }

  const created: SidePaneTabItem = {
    id: makeId("sptab"),
    kind,
    title: resolvedTitle,
    subagentId: opts?.subagentId,
    commandTaskId: opts?.commandTaskId,
    filePath: opts?.filePath ?? opts?.previewTarget?.path,
    previewTarget: opts?.previewTarget,
    ...(opener ? { returnTabId: opener.id } : {}),
  };

  // Replace currently active launcher tab in-place (Antigravity / Chrome new-tab behavior)
  const activeIdx = tabs.findIndex((t) => t.id === activeTabId);
  let nextTabs: SidePaneTabItem[];
  if (activeIdx !== -1 && tabs[activeIdx].kind === "launcher") {
    nextTabs = tabs.map((t, i) => (i === activeIdx ? created : t));
  } else {
    nextTabs = [...tabs, created];
  }

  // Keep preview tab count bounded (max 10 independent preview tabs; evict oldest inactive preview tab)
  const MAX_PREVIEW_TABS = 10;
  const previewTabs = nextTabs.filter((t) => t.kind === "preview" && t.previewTarget);
  if (previewTabs.length > MAX_PREVIEW_TABS) {
    const dropCandidate = previewTabs.find((t) => t.id !== created.id);
    if (dropCandidate) {
      nextTabs = nextTabs.filter((t) => t.id !== dropCandidate.id);
    }
  }

  return {
    sidePaneOpen: true,
    sidePaneTabs: nextTabs,
    activeSidePaneTabId: created.id,
    sidePaneTab: kind,
    browserFullView: false,
    sidePaneWidth: nextWidth,
  };
}

/**
 * Resolves the concrete provider & model for a specific conversation session.
 * Strictly prioritizes that session's own `providerId`/`modelId` before falling
 * back to the global default configured in Settings, ensuring model switches
 * inside one session never leak into other sessions.
 */
export function resolveConversationModel(
  conv: Pick<Conversation, "providerId" | "modelId"> | undefined | null,
  config: AgentConfig | null
): {
  providerId: string;
  providerName: string;
  modelId: string;
  contextWindowTokens?: number;
  effectiveContextWindowTokens: number;
} | null {
  if (!config) return null;
  const defaultCtx = config.contextWindowTokens || 200_000;
  const selected = selectModel(config, conv);
  if (!selected) return null;
  const { provider, model } = selected;
  return {
    providerId: provider.id,
    providerName: provider.name,
    modelId: model.id,
    contextWindowTokens: model.contextWindowTokens,
    effectiveContextWindowTokens: model.contextWindowTokens || defaultCtx,
  };
}

/**
 * Returns the timestamp of the user's most recent input in a conversation
 * (falling back to the last user message's `createdAt`, then `createdAt`).
 * Model replies, streaming tokens, tool callbacks, and run completions NEVER
 * alter this value so the sidebar list stays rock-steady while agents work.
 */
type ConversationOrder = Pick<Conversation, "lastUserInputAt" | "createdAt"> & Partial<Pick<Conversation, "messages">>;

export function getConversationUserOrderTime(conv: ConversationOrder): number {
  if (typeof conv.lastUserInputAt === "number" && Number.isFinite(conv.lastUserInputAt)) {
    return conv.lastUserInputAt;
  }
  if (Array.isArray(conv.messages)) {
    for (let i = conv.messages.length - 1; i >= 0; i--) {
      const m = conv.messages[i];
      if (m && m.role === "user" && typeof m.createdAt === "number" && Number.isFinite(m.createdAt)) {
        return m.createdAt;
      }
    }
  }
  return typeof conv.createdAt === "number" && Number.isFinite(conv.createdAt) ? conv.createdAt : 0;
}

export function compareConversationsByUserInput(a: ConversationOrder & { id: string }, b: ConversationOrder & { id: string }): number {
  const diff = getConversationUserOrderTime(b) - getConversationUserOrderTime(a);
  if (diff !== 0) return diff;
  const createdDiff = (b.createdAt || 0) - (a.createdAt || 0);
  if (createdDiff !== 0) return createdDiff;
  return a.id.localeCompare(b.id);
}

function syncContextWindowOnBreakdowns(
  conversations: Conversation[],
  config: AgentConfig | null,
  current: Record<string, ContextBreakdown>
): Record<string, ContextBreakdown> {
  if (!config) return current;
  let changed = false;
  const next: Record<string, ContextBreakdown> = { ...current };
  const threshold = Math.max(0.1, Math.min(0.98, config.compactionThreshold || 0.78));
  for (const conv of conversations) {
    const existing = next[conv.id];
    if (!existing) continue;
    const resolved = resolveConversationModel(conv, config);
    const targetWindow = resolved?.effectiveContextWindowTokens ?? (config.contextWindowTokens || 200_000);
    const targetTrigger = computeCompactionTriggerTokens(targetWindow, threshold);
    if (
      existing.contextWindowTokens !== targetWindow ||
      existing.compactionThreshold !== threshold ||
      existing.compactionTriggerTokens !== targetTrigger
    ) {
      changed = true;
      next[conv.id] = {
        ...existing,
        contextWindowTokens: targetWindow,
        compactionThreshold: threshold,
        compactionTriggerTokens: targetTrigger,
        usageRatio: Number((existing.totalTokens / Math.max(1, targetWindow)).toFixed(3)),
      };
    }
  }
  return changed ? next : current;
}

// Settings writes return complete snapshots. A slower IPC response must
// never restore an earlier budget or override a more recent model selection.
function applyConfigSnapshot(state: AppState, config: AgentConfig) {
  if ((state.agentConfig?.revision ?? 0) > (config.revision ?? 0)) return {};
  // Re-pin removed models even if a new catalog arrived during a send.
  // A temporary disable/enable without a send still preserves the old pin.
  let changed = false;
  const conversations = state.conversations.map(c => {
    if (!c.providerId || !c.modelId) return c;
    const provider = config.providers.find(p => p.id === c.providerId);
    if (!provider || provider.models.some(m => m.id === c.modelId)) return c;
    const replacement = selectModel(config, c, false);
    if (!replacement) return c;
    changed = true;
    return { ...c, modelId: replacement.model.id };
  });
  return {
    agentConfig: config,
    ...(changed ? { conversations } : {}),
    // Disabling the default can select a fallback. Re-enabling that old
    // option later must not silently switch new chats back to it.
    lastSelectedModel: config.activeProviderId && config.activeModelId
      ? { providerId: config.activeProviderId, modelId: config.activeModelId }
      : null,
    contextByConversation: syncContextWindowOnBreakdowns(
      conversations, config, state.contextByConversation
    ),
  };
}

function hasUsableModel(conv: Conversation, config: AgentConfig | null) {
  const model = resolveConversationModel(conv, config);
  const provider = config?.providers.find(p => p.id === model?.providerId);
  return Boolean(provider && (provider.protocol === "ollama" || provider.apiKey.trim()));
}

function inferToolCategory(name: string): ToolCategory {
  if (name === "browser") return "web";
  if (name === "fs") return "file";
  if (name === "exec" || name === "computer") return "terminal";
  if (name === "session") return "search";
  return "mcp";
}

/**
 * Reconstructs a chat-like AssistantMessage timeline from a persisted
 * SubagentSessionRecord (`middleMessages` + `currentPlan`), so completed
 * and reloaded subagents render identically to live-streaming subagents.
 */
function hydrateSubagentFromRecord(rec: SubagentSessionRecord): SubagentViewState {
  const blocks: AssistantBlock[] = [];
  type ToolResult = Extract<SubagentSessionRecord["middleMessages"][number], { role: "tool" }>;
  const toolResultsById = new Map<string, ToolResult>();
  for (const m of rec.middleMessages || []) {
    if (m.role === "tool") {
      toolResultsById.set(m.toolCallId, m);
    }
  }

  let idx = 0;
  for (const m of rec.middleMessages || []) {
    if (m.role !== "assistant") continue;
    idx++;
    if (m.thinking && m.thinking.trim()) {
      blocks.push({
        kind: "thinking",
        id: `sub-th-${rec.id}-${idx}`,
        content: m.thinking,
        streaming: false,
      });
    }
    if (m.toolCalls && m.toolCalls.length > 0) {
      for (const tc of m.toolCalls) {
        if (tc.name === "plan") continue;
        const res = toolResultsById.get(tc.id);
        const actionStr = tc.args?.action ? `.${String(tc.args.action)}` : "";
        blocks.push({
          kind: "tool_call",
          id: `sub-tc-${rec.id}-${tc.id}`,
          name: tc.name,
          category: inferToolCategory(tc.name),
          summary: `${tc.name}${actionStr}`,
          input: tc.args || {},
          output: res?.content,
          status: res?.status ?? (res ? "success" : rec.status === "running" ? "running" : "error"),
          startedAt: m.timestamp,
        });
      }
    }
    if (m.content && m.content.trim()) {
      blocks.push({
        kind: "text",
        id: `sub-tx-${rec.id}-${idx}`,
        content: m.content,
      });
    }
  }

  const normalizedStatus: SubagentViewState["status"] =
    rec.status === "running"
      ? "running"
      : rec.status === "failed"
        ? "failed"
        : rec.status === "cancelled" || rec.status === "paused"
          ? "cancelled"
          : rec.status === "interrupted"
            ? "interrupted"
            : "completed";

  let errorMessage: string | undefined;
  if (normalizedStatus === "failed") {
    // Older sessions stored "partial output\n\n[Failed: reason]" as lastOutput.
    // Keep the text in the timeline and only the cause in the error banner.
    const last = rec.lastOutput?.trim() || "";
    const legacy = rec.errorMessage ? null : last.match(/^([\s\S]*)\n\n\[Failed: ([\s\S]+)\]$/);
    errorMessage = rec.errorMessage?.trim() || legacy?.[2] || last;
    const partial = legacy?.[1]?.trim() || (last !== errorMessage ? last : "");
    if (partial && !blocks.some(b => b.kind === "text" && b.content.trim() === partial)) {
      blocks.push({ kind: "text", id: `sub-partial-${rec.id}`, content: partial });
    }
  }

  const msg: AssistantMessage = {
    id: `sub-msg-${rec.id}`,
    role: "assistant",
    runId: `${rec.id}-run`,
    blocks,
    status:
      normalizedStatus === "running"
        ? "streaming"
        : normalizedStatus === "failed"
          ? "error"
          : normalizedStatus === "cancelled"
            ? "cancelled"
            : "done",
    errorMessage,
    createdAt: rec.createdAt,
  };

  return {
    id: rec.id,
    parentConversationId: rec.parentSessionId || "",
    taskId: rec.taskId,
    title: rec.title || rec.originalUserRequest.slice(0, 36) || rec.id,
    task: rec.originalUserRequest || "",
    hardConstraints: rec.pinnedOverrides?.hardConstraints,
    allowedTools: rec.pinnedOverrides?.allowedTools,
    skillDomains: rec.pinnedOverrides?.skillDomains,
    status: normalizedStatus,
    plan: rec.currentPlan || [],
    messages: [msg],
    startedAt: rec.createdAt,
    updatedAt: rec.updatedAt,
  };
}

interface PersistedWorkspaceData {
  draftsByConversation?: Record<string, ComposerInput>;
  queuedMessagesByConversation?: Record<string, QueuedPromptItem[]>;
  schemaVersion?: number;
  theme?: ThemeMode;
  density?: "comfortable" | "compact";
  lastSelectedModel?: { providerId: string; modelId: string } | null;
  projects: Project[];
  activeProjectId: string;
  conversations: Conversation[];
  activeConversationId: string;
  artifacts: Record<string, ArtifactDocument>;
  diffsByConversation: Record<string, DiffPayload[]>;
}

function createFreshState(defaultPath: string, locale: Locale): PersistedWorkspaceData {
  const now = Date.now();
  const defaultProject: Project = {
    id: DEFAULT_PROJ_ID,
    name: TRANSLATIONS[locale].store.defaultProjectName,
    path: defaultPath,
    isDefault: true,
    collapsed: false,
    createdAt: now,
  };
  const firstConvId = makeId("conv");
  const firstConv: Conversation = {
    id: firstConvId,
    projectId: DEFAULT_PROJ_ID,
    title: TRANSLATIONS[locale].store.newConversationTitle,
    workspacePath: defaultPath,
    pinned: false,
    createdAt: now,
    updatedAt: now,
    lastUserInputAt: now,
    messages: [],
    status: "idle",
  };
  return {
    schemaVersion: WORKSPACE_SCHEMA_VERSION,
    theme: "dark",
    density: "comfortable",
    lastSelectedModel: null,
    projects: [defaultProject],
    activeProjectId: DEFAULT_PROJ_ID,
    conversations: [firstConv],
    activeConversationId: firstConvId,
    artifacts: {},
    diffsByConversation: {},
  };
}

// The file itself is the migration marker. A full localStorage cannot hide
// a saved branch at startup, even if clearing the old key failed.
let workspaceOnDisk = false;
let workspaceLoadFailed = false;

function loadPersistedWorkspace(defaultPath: string, locale: Locale): PersistedWorkspaceData {
  if (typeof window === "undefined") return createFreshState(defaultPath, locale);
  try {
    const readSnapshot = window.zeroDesktop?.workspace?.readSnapshot;
    let raw: string | null = null;
    if (readSnapshot) {
      workspaceOnDisk = true;
      const result = readSnapshot();
      if (result.error) throw new Error(result.error);
      raw = result.data;
      workspaceOnDisk = raw !== null;
    }
    if (!workspaceOnDisk) raw = window.localStorage.getItem(WORKSPACE_STATE_KEY);
    let migratedFromLegacyKey = false;
    if (!raw && !workspaceOnDisk) {
      for (const legacyKey of LEGACY_WORKSPACE_STATE_KEYS) {
        const legacyRaw = window.localStorage.getItem(legacyKey);
        if (legacyRaw) {
          raw = legacyRaw;
          migratedFromLegacyKey = true;
          break;
        }
      }
    }
    if (!raw && !workspaceOnDisk) return createFreshState(defaultPath, locale);
    if (!raw) throw new Error("Empty workspace snapshot");
    const parsed = JSON.parse(raw) as Partial<PersistedWorkspaceData>;
    const currentSnapshot = workspaceOnDisk || parsed.schemaVersion === WORKSPACE_SCHEMA_VERSION;
    if (currentSnapshot && (!Array.isArray(parsed.projects) || !Array.isArray(parsed.conversations))) {
      throw new Error("Invalid workspace snapshot");
    }
    const rawVersion = typeof parsed.schemaVersion === "number" ? parsed.schemaVersion : 0;

    // Older caches always had a default project. From v6 its absence is intentional.
    const seenProjIds = new Set<string>();
    const projects: Project[] = [];
    if (Array.isArray(parsed.projects)) {
      for (const rawProj of parsed.projects) {
        if (!rawProj || typeof rawProj !== "object") continue;
        const p = rawProj as Partial<Project>;
        const id = typeof p.id === "string" && p.id.trim() ? p.id.trim() : "";
        if (!id || seenProjIds.has(id)) continue;
        seenProjIds.add(id);
        const isDefault = id === DEFAULT_PROJ_ID || Boolean(p.isDefault);
        const pathStr = isBrokenFrontendWorkspacePath(p.path) ? defaultPath : p.path!.trim();
        projects.push({
          id,
          name:
            typeof p.name === "string" && p.name.trim()
              ? p.name.trim()
              : isDefault
                ? TRANSLATIONS[locale].store.defaultProjectName
                : pathStr.split("/").filter(Boolean).pop() || id,
          path: pathStr,
          nameIsCustom: p.nameIsCustom === true,
          isDefault,
          collapsed: Boolean(p.collapsed),
          sessionLimit: PROJECT_SESSION_LIMITS.find(limit => limit === p.sessionLimit),
          compactSessions: p.compactSessions === true,
          createdAt:
            typeof p.createdAt === "number" && Number.isFinite(p.createdAt)
              ? p.createdAt
              : Date.now(),
        });
      }
    }
    if (rawVersion < 6 && !projects.some((p) => p.id === DEFAULT_PROJ_ID)) {
      projects.unshift({
        id: DEFAULT_PROJ_ID,
        name: TRANSLATIONS[locale].store.defaultProjectName,
        path: defaultPath,
        isDefault: true,
        collapsed: false,
        createdAt: Date.now(),
      });
    }
    const projectById = new Map(projects.map((p) => [p.id, p]));
    const defaultProj = projectForChat(projects, DEFAULT_PROJ_ID, defaultPath);
    const standalone = projectForChat(projects, "", defaultPath);

    // 2. Repair & migrate conversations (re-attach orphan projects, sanitize corrupt blocks/plans/paths)
    const seenConvIds = new Set<string>();
    const conversations: Conversation[] = [];
    if (Array.isArray(parsed.conversations)) {
      for (const rawConv of parsed.conversations) {
        if (!rawConv || typeof rawConv !== "object") continue;
        const c = rawConv as Partial<Conversation>;
        const id = typeof c.id === "string" && c.id.trim() ? c.id.trim() : "";
        if (!id || seenConvIds.has(id)) continue;
        seenConvIds.add(id);
        const ownerProj = c.projectId === "" && rawVersion >= 6
          ? standalone
          : (typeof c.projectId === "string" ? projectById.get(c.projectId) : undefined) || defaultProj;
        const workspacePath = isBrokenFrontendWorkspacePath(c.workspacePath)
          ? ownerProj.path
          : c.workspacePath!.trim();
        const sanitizedPlan = sanitizePersistedPlan(c.currentPlan);
        const providerId =
          typeof c.providerId === "string" && c.providerId.trim() ? c.providerId.trim() : undefined;
        const modelId =
          typeof c.modelId === "string" && c.modelId.trim() ? c.modelId.trim() : undefined;
        const cleanMessages = sanitizePersistedMessages(c.messages ?? []);
        const safeCreatedAt =
          typeof c.createdAt === "number" && Number.isFinite(c.createdAt)
            ? c.createdAt
            : Date.now();
        const safeUpdatedAt =
          typeof c.updatedAt === "number" && Number.isFinite(c.updatedAt)
            ? c.updatedAt
            : safeCreatedAt;
        const derivedUserInputAt =
          typeof c.lastUserInputAt === "number" && Number.isFinite(c.lastUserInputAt)
            ? c.lastUserInputAt
            : getConversationUserOrderTime({
                createdAt: safeCreatedAt,
                messages: cleanMessages,
              });
        conversations.push({
          id,
          projectId: ownerProj.id,
          title:
            typeof c.title === "string" && c.title.trim()
              ? c.title
              : TRANSLATIONS[locale].store.newConversationTitle,
          titleIsCustom: c.titleIsCustom === true || (cleanMessages.length === 0 && Boolean(c.title) &&
            !Object.values(TRANSLATIONS).some(t => t.store.newConversationTitle === c.title)),
          titleColor: CONVERSATION_TITLE_COLORS.find(color => color === c.titleColor),
          ...(c.unreadCompletion === true ? { unreadCompletion: true } : {}),
          workspacePath,
          pinned: Boolean(c.pinned),
          createdAt: safeCreatedAt,
          updatedAt: safeUpdatedAt,
          lastUserInputAt: derivedUserInputAt,
          messages: cleanMessages,
          historyPages: restoreHistoryPages(c.historyPages),
          status: "idle" as const,
          liveFocus: undefined, liveRetry: undefined,
          activeRunId: undefined,
          ...(sanitizedPlan !== undefined ? { currentPlan: sanitizedPlan } : {}),
          ...(providerId ? { providerId } : {}),
          ...(modelId ? { modelId } : {}),
        });
      }
    }
    if (currentSnapshot && seenConvIds.size !== parsed.conversations?.length) {
      // Never save or sweep an incomplete list of sessions after a bad read.
      throw new Error("Incomplete workspace conversation index");
    }
    if (conversations.length === 0) {
      const [blank] = createFreshState(defaultProj.path, locale).conversations;
      conversations.push({ ...blank, projectId: defaultProj.id });
    }

    const convIdSet = new Set(conversations.map((c) => c.id));
    const activeConversationId =
      typeof parsed.activeConversationId === "string" && convIdSet.has(parsed.activeConversationId)
        ? parsed.activeConversationId
        : conversations[0].id;
    const activeConv = conversations.find((c) => c.id === activeConversationId)!;
    const activeProjectId = activeConv.projectId;

    // 3. Prune orphaned artifacts & malformed diffs from older cache versions
    const artifacts: Record<string, ArtifactDocument> = {};
    if (parsed.artifacts && typeof parsed.artifacts === "object") {
      for (const [aid, doc] of Object.entries(parsed.artifacts)) {
        if (
          doc &&
          typeof doc === "object" &&
          typeof doc.conversationId === "string" &&
          convIdSet.has(doc.conversationId) &&
          typeof doc.content === "string" && doc.content.trim()
        ) {
          artifacts[aid] = {
            ...doc,
            id: aid,
            sourceLabel: typeof doc.sourceLabel === "string" ? doc.sourceLabel : undefined,
            title: typeof doc.title === "string" && doc.title.trim() ? doc.title : aid,
            summary: typeof doc.summary === "string" ? doc.summary : "",
            kind: ["plan", "report", "walkthrough", "code"].includes(doc.kind) ? doc.kind : "report",
          };
        }
      }
    }

    const diffsByConversation: Record<string, DiffPayload[]> = {};
    if (parsed.diffsByConversation && typeof parsed.diffsByConversation === "object") {
      for (const [cid, list] of Object.entries(parsed.diffsByConversation)) {
        if (!convIdSet.has(cid) || !Array.isArray(list)) continue;
        const cleanDiffs = list.filter(
          (d): d is DiffPayload =>
            Boolean(d && typeof d === "object" && typeof d.filePath === "string" && typeof d.patch === "string")
        );
        if (cleanDiffs.length > 0) {
          diffsByConversation[cid] = cleanDiffs;
        }
      }
    }

    // 4. Preserve or seed `lastSelectedModel` from legacy cache when upgrading from < v4
    let lastSelectedModel =
      parsed.lastSelectedModel &&
      typeof parsed.lastSelectedModel.providerId === "string" &&
      typeof parsed.lastSelectedModel.modelId === "string" &&
      parsed.lastSelectedModel.providerId.trim() &&
      parsed.lastSelectedModel.modelId.trim()
        ? {
            providerId: parsed.lastSelectedModel.providerId.trim(),
            modelId: parsed.lastSelectedModel.modelId.trim(),
          }
        : null;
    if (!lastSelectedModel) {
      const recentWithModel =
        (activeConv.providerId && activeConv.modelId ? activeConv : null) ??
        [...conversations]
          .sort((a, b) => b.updatedAt - a.updatedAt)
          .find((c) => Boolean(c.providerId && c.modelId));
      if (recentWithModel?.providerId && recentWithModel?.modelId) {
        lastSelectedModel = {
          providerId: recentWithModel.providerId,
          modelId: recentWithModel.modelId,
        };
      }
    }

    const migrated: PersistedWorkspaceData = {
      schemaVersion: WORKSPACE_SCHEMA_VERSION,
      theme: parsed.theme === "light" ? "light" : "dark",
      density: parsed.density === "compact" ? "compact" : "comfortable",
      lastSelectedModel,
      ...restoreInputs(convIdSet, parsed.draftsByConversation, parsed.queuedMessagesByConversation, sanitizePersistedAttachments),
      projects,
      activeProjectId,
      conversations,
      activeConversationId,
      artifacts,
      diffsByConversation,
    };

    // Persist upgraded cache schema immediately so future startups load the current schema
    if (!workspaceOnDisk && (migratedFromLegacyKey || rawVersion < WORKSPACE_SCHEMA_VERSION)) {
      try {
        window.localStorage.setItem(WORKSPACE_STATE_KEY, JSON.stringify(migrated));
      } catch {
        // ignore quota error on early migration write
      }
    }

    return migrated;
  } catch {
    // A legacy localStorage snapshot may still be the only copy as well.
    // Do not replace an unreadable workspace with an empty one on shutdown.
    workspaceLoadFailed = true;
    return createFreshState(defaultPath, locale);
  }
}

let persistTimer: ReturnType<typeof setTimeout> | null = null;
let hasArchive = false;
let persistRevision = 0;

function flushPersistNow(state: AppState, background = false) {
  if (typeof window === "undefined" || workspaceLoadFailed) return;
  if (persistTimer) {
    clearTimeout(persistTimer);
    persistTimer = null;
  }
  const revision = ++persistRevision;
  const report = (failed: boolean) => {
    if (revision === persistRevision && failed !== useAppStore.getState().workspaceSaveFailed) {
      useAppStore.setState({ workspaceSaveFailed: failed });
    }
  };
  const save = window.zeroDesktop?.workspace?.saveSnapshot;
  if (workspaceOnDisk && background && save) {
    try {
      void save(serializeWorkspace(state)).then(error => report(error !== null), () => report(true));
    } catch {
      report(true);
    }
    return;
  }
  report(writeWorkspace(state) !== null);
}

function serializeWorkspace(state: AppState) {
  const cleanDrafts: Record<string, ComposerInput> = {};
  for (const [cid, draft] of Object.entries(state.draftsByConversation)) {
    cleanDrafts[cid] = {
      ...draft,
      attachments: stripAttachmentPreviewUrls(draft.attachments),
    };
  }
  const cleanQueues: Record<string, QueuedPromptItem[]> = {};
  for (const [cid, items] of Object.entries(state.queuedMessagesByConversation)) {
    cleanQueues[cid] = items.map((item) => ({
      ...item,
      attachments: stripAttachmentPreviewUrls(item.attachments),
    }));
  }
  const payload: PersistedWorkspaceData = {
    schemaVersion: WORKSPACE_SCHEMA_VERSION,
    theme: state.theme,
    density: state.density,
    lastSelectedModel: state.lastSelectedModel,
    draftsByConversation: cleanDrafts,
    queuedMessagesByConversation: cleanQueues,
    projects: state.projects,
    activeProjectId: state.activeProjectId,
    conversations: conversationsForStorage(state.conversations),
    activeConversationId: state.activeConversationId,
    artifacts: state.artifacts,
    diffsByConversation: state.diffsByConversation,
  };
  return JSON.stringify(payload);
}

function writeWorkspace(state: AppState): string | null {
  if (workspaceLoadFailed) return "EREAD";
  let data: string;
  try {
    data = serializeWorkspace(state);
  } catch {
    return "ESERIALIZE";
  }
  const commit = window.zeroDesktop?.workspace?.commitSnapshot;
  if (!workspaceOnDisk && !(hasArchive && commit)) {
    try {
      window.localStorage.setItem(WORKSPACE_STATE_KEY, data);
      return null;
    } catch (error) {
      // With no disk bridge, report the error instead of overwriting the
      // last complete snapshot with a smaller, irreversible partial copy.
      if (!commit) {
        return error instanceof DOMException && error.name === "QuotaExceededError" ? "EQUOTA" : "ECACHE";
      }
    }
  }
  if (!commit) return "EIO";
  try {
    const error = commit(data);
    if (error !== null) return error || "EIO";
  } catch {
    return "EIO";
  }
  if (!workspaceOnDisk) {
    workspaceOnDisk = true;
    try {
      window.localStorage.removeItem(WORKSPACE_STATE_KEY);
    } catch { /* the file is authoritative even if cache cleanup fails */ }
  }
  return null;
}

function forkSaveError(code: string, zh: boolean) {
  switch (code) {
    case "ENOSPC":
    case "EDQUOT":
      return zh ? "无法保存分支，磁盘空间或磁盘配额不足。" : "Could not save the fork. The disk or disk quota is full.";
    case "EACCES":
    case "EPERM":
    case "EROFS":
      return zh ? "无法保存分支，请检查 Zero 应用数据目录的写入权限。" : "Could not save the fork. Check write access to Zero’s data folder.";
    case "EQUOTA":
      return zh ? "无法保存分支，应用缓存已达到容量上限。" : "Could not save the fork. The app cache is full.";
    case "ESERIALIZE":
      return zh ? "无法保存分支，会话记录无法转换为存储格式。" : "Could not save the fork. The conversation could not be serialized.";
    default:
      return zh ? "无法保存分支，写入工作区记录失败。原会话已保留，请重试。" : "Could not save the fork to the workspace. The original conversation is intact. Try again.";
  }
}

function schedulePersist(state: AppState, previous: AppState) {
  if (typeof window === "undefined") return;
  // A background stream may run for hours. Save submitted prompts,
  // interjections and final replies at the next turn of the event loop
  // instead of letting them wait for that stream's periodic checkpoint.
  const checkpoint = state.conversations !== previous.conversations && state.conversations.some((c, i) => {
    const prior = previous.conversations[i];
    return c.id === prior?.id && (c.activeRunId !== prior.activeRunId || c.status !== prior.status);
  });
  if (persistTimer) {
    // New tokens and a continuously edited draft must never delay a save.
    if (!checkpoint) return;
    clearTimeout(persistTimer);
  }
  const delayMs = checkpoint ? 0 : state.conversations.some(c => c.status === "running") ? 1200 : 250;
  persistTimer = setTimeout(() => {
    persistTimer = null;
    flushPersistNow(useAppStore.getState(), true);
  }, delayMs);
}

type LiveDelta = Extract<AgentEvent, { type: "text_delta" | "thinking_delta" | "tool_output_delta" }>;

// Most deltas extend the tail. Parallel tools can still update an earlier block.
function upsertBlock(
  blocks: AssistantBlock[],
  id: string,
  update: (block: AssistantBlock) => AssistantBlock,
  create?: () => AssistantBlock
): AssistantBlock[] {
  const last = blocks.length - 1;
  const index = blocks[last]?.id === id ? last : blocks.findIndex(b => b.id === id);
  if (index < 0) return create ? [...blocks, create()] : blocks;
  const changed = update(blocks[index]);
  if (changed === blocks[index]) return blocks;
  const copy = blocks.slice();
  copy[index] = changed;
  return copy;
}

interface AppState {
  // Appearance, Locale & Layout
  locale: Locale;
  theme: ThemeMode;
  sidebarOpen: boolean;
  sidebarWidth: number;
  sidePaneOpen: boolean;
  sidePaneWidth: number;
  sidePaneTabs: SidePaneTabItem[];
  activeSidePaneTabId: string | null;
  sidePaneTab: SidePaneTab | null;
  browserFullView: boolean;
  activeCommandTaskId: string | null;
  activeChangePath: string | null;
  commandPaletteOpen: boolean;
  settingsOpen: boolean;
  addProjectModalOpen: boolean;
  filePreviewTarget: FilePreviewTarget | null;
  isResizingLayout: boolean;
  density: "comfortable" | "compact";

  // Multi-Project & Workspace State
  workspaceLoadFailed: boolean;
  historySaveFailed: boolean;
  workspaceSaveFailed: boolean;
  retryWorkspaceSave: () => void;
  defaultWorkspacePath: string;
  projects: Project[];
  activeProjectId: string;
  workspace: WorkspaceInfo;
  dirCache: Record<string, FileEntry[]>;
  directoryErrors: Record<string, string>;
  expandedDirs: Record<string, boolean>;

  // Conversations & Agent State
  conversations: Conversation[];
  activeConversationId: string;
  artifacts: Record<string, ArtifactDocument>;
  activeArtifactId: string | null;
  diffsByConversation: Record<string, DiffPayload[]>;
  eventTrace: AgentEvent[];
  /** Transient signal for the desktop UI. Never persisted or inferred from saved messages. */
  lastTaskEnd?: { conversationId: string; runId: string; notify: boolean };

  // Composer State & Per-Conversation Input Queue / Mid-Run Interjections
  draftsByConversation: Record<string, ComposerInput>;
  queuedMessagesByConversation: Record<string, QueuedPromptItem[]>;
  pendingInterjectionsByConversation: Record<string, QueuedPromptItem[]>;

  // Built-in Shared-Session Browser State
  browserState: BrowserEngineSnapshot;
  browserSessionInfo: BrowserSessionInfo | null;
  browserTools: BrowserToolDefinition[];
  browserToolLogs: BrowserToolExecutionLog[];

  // Real Agent Loop Config (Multi-Provider), Progressive Skills & Context
  agentConfig: AgentConfig | null;
  lastSelectedModel: { providerId: string; modelId: string } | null;
  skillsSnapshot: SkillsSnapshot;
  coreTools: CoreToolInfo[];
  mcpServers: McpServerStatus[];
  runningTasks: TrackedTaskSnapshot[];
  resumableSessions: Record<string, ResumableSessionInfo>;
  subagentsById: Record<string, SubagentViewState>;
  activeSubagentId: string | null;
  contextByConversation: Record<string, ContextBreakdown>;
  usageSnapshot: UsageSnapshot | null;
  settingsTab: SettingsTab;

  // Actions
  initWorkspace: () => Promise<void>;
  initBrowser: () => Promise<() => void>;
  initAgent: () => Promise<() => void>;

  // Provider & Model Config Actions
  updateAgentConfig: (patch: Partial<AgentConfig>) => Promise<void>;
  upsertProvider: (provider: ProviderConfig) => Promise<void>;
  deleteProvider: (providerId: string) => Promise<void>;
  setActiveModel: (providerId: string, modelId: string, pinTo?: string) => Promise<void>;
  setConversationModel: (
    conversationId: string,
    providerId: string,
    modelId: string
  ) => Promise<void>;
  setModelContextWindow: (
    providerId: string,
    modelId: string,
    contextWindowTokens?: number
  ) => Promise<void>;
  fetchProviderModels: (params: {
    providerId?: string;
    protocol: LlmProvider;
    baseUrl: string;
    apiKey: string;
    existingModels?: ConfiguredModel[];
  }) => Promise<FetchModelsResult>;
  deleteSkill: (id: string) => Promise<void>;
  importMcpJson: (rawJson: string) => Promise<{
    servers: McpServerStatus[];
    imported: string[];
    errors: Array<{ id: string; error: string }>;
  }>;
  upsertMcpServer: (server: {
    id?: string;
    name: string;
    description?: string;
    transport?: McpTransport;
    url?: string;
    headers?: Record<string, string>;
    command?: string;
    args?: string[];
    env?: Record<string, string>;
    enabled?: boolean;
  }) => Promise<void>;
  connectMcpServer: (idOrName: string) => Promise<void>;
  disconnectMcpServer: (idOrName: string) => Promise<void>;
  removeMcpServer: (idOrName: string) => Promise<void>;
  restoreContextSnapshot: (conversationId: string) => Promise<void>;
  compactActiveSession: () => Promise<void>;
  refreshBrowserSession: () => Promise<void>;
  runBrowserTool: (
    name: string,
    args?: Record<string, unknown>
  ) => Promise<BrowserToolResult>;

  setLocale: (locale: Locale) => void;
  toggleLocale: () => void;
  setTheme: (theme: ThemeMode) => void;
  toggleTheme: () => void;
  setDensity: (density: "comfortable" | "compact") => void;
  setSidebarOpen: (open: boolean) => void;
  toggleSidebar: () => void;
  setSidebarWidth: (width: number) => void;
  setSidePaneOpen: (open: boolean) => void;
  toggleSidePane: () => void;
  setSidePaneWidth: (width: number) => void;
  setSidePaneTab: (tab: SidePaneTab | null) => void;
  addSidePaneLauncherTab: () => void;
  activateSidePaneTab: (tabId: string) => void;
  closeSidePaneTab: (tabId: string) => void;
  openSidePaneModule: (
    kind: SidePaneTab,
    opts?: {
      title?: string;
      subagentId?: string;
      commandTaskId?: string;
      filePath?: string;
      previewTarget?: FilePreviewTarget;
    }
  ) => void;
  setBrowserFullView: (full: boolean) => void;
  openCommandInSidePane: (taskId?: string | null) => void;
  openChangeInSidePane: (filePath?: string | null) => void;
  refreshRunningTasks: () => Promise<void>;
  setCommandPaletteOpen: (open: boolean) => void;
  setSettingsOpen: (open: boolean) => void;
  setSettingsTab: (tab: SettingsTab) => void;
  openSettingsTab: (tab: SettingsTab) => void;
  refreshUsageSnapshot: (range?: UsageTimeRange) => Promise<void>;
  updateBillingSettings: (patch: Partial<BillingSettings>) => Promise<void>;
  upsertModelPricing: (rule: ModelPricingRule) => Promise<void>;
  deleteModelPricing: (modelPattern: string) => Promise<void>;
  clearUsageHistory: (conversationId?: string) => Promise<void>;
  exportUsageReport: (format: "json" | "csv", range?: UsageTimeRange) => Promise<string>;
  setAddProjectModalOpen: (open: boolean) => void;
  openFilePreview: (target: FilePreviewTarget) => void;
  openFilePreviewModal: (target: FilePreviewTarget) => void;
  closeFilePreview: () => void;
  setIsResizingLayout: (resizing: boolean) => void;

  // Project & Workspace Actions
  addProject: (options: { name?: string; path?: string; useDefault?: boolean }) => Promise<string>;
  pickFolderForNewProject: () => Promise<WorkspaceInfo | null>;
  selectProject: (projectId: string) => Promise<void>;
  renameProject: (projectId: string, name: string) => void;
  toggleProjectCollapse: (projectId: string) => void;
  setProjectSessionView: (projectId: string, limit: Project["sessionLimit"], compact?: boolean) => void;
  removeProject: (projectId: string) => void;
  loadDir: (relPath?: string) => Promise<void>;
  toggleDir: (relPath: string) => Promise<void>;
  refreshWorkspace: () => Promise<void>;

  // Conversation Actions
  createConversation: (projectId?: string) => string;
  forkConversation: (id: string) => Promise<string>;
  selectConversation: (id: string) => void;
  renameConversation: (id: string, title: string) => void;
  setConversationTitleColor: (id: string, color: ConversationTitleColor | undefined) => void;
  togglePinConversation: (id: string) => void;
  deleteConversation: (id: string) => void;

  // Composer Actions
  setComposerDraft: (draft: string) => void;
  addAttachment: (att: AttachmentRef, conversationId?: string) => void;
  removeAttachment: (id: string) => void;
  setAgentMode: (mode: AgentMode) => void;

  // Artifact Actions
  openArtifact: (artifactId?: string | null) => void;
  saveResponseArtifact: (messageId: string, displayed?: AssistantMessage, ownerId?: string) => void;
  approveArtifactFeedback: (artifactId: string) => void;

  // Real Agent Loop Dispatch, Input Queueing & Mid-Run Interjection
  sendPrompt: (
    promptOverride?: string,
    options?: {
      conversationId?: string;
      attachments?: AttachmentRef[];
      keepComposer?: boolean;
      mode?: AgentMode;
      fromQueue?: boolean;
    }
  ) => Promise<void>;
  enqueuePrompt: (promptOverride?: string, attachmentsOverride?: AttachmentRef[]) => void;
  interjectPrompt: (
    promptOverride?: string,
    attachmentsOverride?: AttachmentRef[],
    options?: { conversationId?: string; keepComposer?: boolean; mode?: AgentMode }
  ) => Promise<void>;
  promoteQueuedToInterject: (conversationId: string, queuedId: string) => Promise<void>;
  cancelPendingInterjection: (conversationId: string, interjectionId: string) => Promise<void>;
  editPendingInterjection: (conversationId: string, interjectionId: string) => Promise<void>;
  removeQueuedPrompt: (conversationId: string, queuedId: string) => void;
  moveQueuedPrompt: (conversationId: string, queuedId: string, targetId: string) => void;
  editQueuedPrompt: (conversationId: string, queuedId: string) => void;
  dispatchNextQueuedPrompt: (conversationId: string) => Promise<void>;
  cancelActiveRun: () => Promise<void>;
  resumeActiveSession: () => Promise<void>;
  cancelTask: (taskId: string) => Promise<void>;
  loadSubagentsForConversation: (parentConversationId?: string) => Promise<void>;
  openSubagentInSidePane: (subagentId: string) => void;
  selectSubagent: (subagentId: string) => void;
  stopSubagent: (subagentId: string) => Promise<void>;
  resolveApproval: (
    conversationId: string,
    runId: string,
    approvalId: string,
    decision: "approved" | "rejected"
  ) => Promise<void>;
  applyAgentEvent: (event: AgentEvent | LiveDelta[], replaying?: boolean) => void;
  clearEventTrace: () => void;
}

const initialLocale = getInitialLocale();
syncDocumentLocale(initialLocale);

const initialDefaultPath = "~/zero-workspace";
// Zustand retains its initial state for the store's entire lifetime. Seed it
// with an empty workspace and hydrate separately so archived rows can be GC'd.
const persisted = createFreshState(initialDefaultPath, initialLocale);
const initialActiveProject = projectForChat(persisted.projects, persisted.activeProjectId, initialDefaultPath);

export const useAppStore = create<AppState>((set, get) => ({
  locale: initialLocale,
  theme: persisted.theme ?? "dark",
  sidebarOpen: true,
  sidebarWidth: 256,
  sidePaneOpen: false,
  sidePaneWidth: 440,
  sidePaneTabs: [],
  activeSidePaneTabId: null,
  sidePaneTab: null,
  browserFullView: false,
  activeCommandTaskId: null,
  activeChangePath: null,
  commandPaletteOpen: false,
  settingsOpen: false,
  settingsTab: "providers",
  addProjectModalOpen: false,
  filePreviewTarget: null,
  isResizingLayout: false,
  density: persisted.density ?? "comfortable",

  workspaceLoadFailed,
  historySaveFailed: false,
  workspaceSaveFailed: false,
  retryWorkspaceSave: () => {
    if (get().historySaveFailed) set({ historySaveFailed: false });
    flushPersistNow(get());
  },
  defaultWorkspacePath: initialDefaultPath,
  projects: persisted.projects,
  activeProjectId: initialActiveProject.id,
  workspace: workspaceFor(initialActiveProject, persisted.conversations.find(c => c.id === persisted.activeConversationId)),
  dirCache: {},
  directoryErrors: {},
  expandedDirs: {},

  conversations: persisted.conversations,
  activeConversationId: persisted.activeConversationId,
  artifacts: persisted.artifacts,
  activeArtifactId: null,
  diffsByConversation: persisted.diffsByConversation,
  eventTrace: [],

  draftsByConversation: persisted.draftsByConversation ?? {},
  queuedMessagesByConversation: persisted.queuedMessagesByConversation ?? {},
  pendingInterjectionsByConversation: {},

  browserState: {
    partition: "persist:zero-browser",
    activeTabId: null,
    activeHeadlessTabId: null,
    viewAttached: false,
    tabs: [],
  },
  browserSessionInfo: null,
  browserTools: [],
  browserToolLogs: [],

  agentConfig: null,
  lastSelectedModel: persisted.lastSelectedModel ?? null,
  skillsSnapshot: {
    skills: [],
    domains: [],
    total: 0,
    threshold: 30,
    activeDisclosureLayer: 2,
  },
  coreTools: FALLBACK_CORE_TOOLS,
  mcpServers: [],
  usageSnapshot: null,
  runningTasks: [],
  resumableSessions: {},
  subagentsById: {},
  activeSubagentId: null,
  contextByConversation: {},

  initWorkspace: async () => {
    const ws = await getDefaultWorkspace();
    set((state) => {
      const updatedProjects = state.projects.map((p) =>
        p.id === DEFAULT_PROJ_ID || isBrokenFrontendWorkspacePath(p.path)
          ? { ...p, path: ws.path }
          : p
      );
      const projPathById = new Map(updatedProjects.map((p) => [p.id, p.path]));
      const updatedConversations = state.conversations.map((c) =>
        isBrokenFrontendWorkspacePath(c.workspacePath)
          ? { ...c, workspacePath: projPathById.get(c.projectId) || ws.path }
          : c
      );
      const activeProj = projectForChat(updatedProjects, state.activeProjectId, ws.path);
      return {
        defaultWorkspacePath: ws.path,
        projects: updatedProjects,
        conversations: updatedConversations,
        workspace: workspaceFor(activeProj, updatedConversations.find(c => c.id === state.activeConversationId)),
      };
    });
    await get().loadDir("");
  },

  initBrowser: async () => {
    activeBrowserUnsub?.();
    activeBrowserUnsub = null;
    let disposed = false;
    let sessionInfoTimer: ReturnType<typeof setTimeout> | null = null;
    // Listen before taking the snapshot. A slow session-info lookup must
    // not miss a live navigation or overwrite a newer selected tab.
    const initialState = get().browserState;
    const unsubListener = browserBridge.onStateChange(({ reveal, ...browserState }) => {
      if (disposed) return;
      set((s) => {
        if (!reveal || reveal.conversationId !== s.activeConversationId || s.browserFullView ||
            (s.sidePaneOpen && s.sidePaneTab === "browser") || cancelledRunIds.has(reveal.runId)) {
          return { browserState };
        }
        const child = s.subagentsById[reveal.sessionId];
        const current = reveal.sessionId === reveal.conversationId
          ? s.conversations.some(c => c.id === reveal.conversationId && c.activeRunId === reveal.runId)
          : child?.status === "running" && child.messages[0]?.runId === reveal.runId &&
            resolveRootConversationId(child.id, s.subagentsById) === reveal.conversationId;
        if (!current) return { browserState };
        return {
          browserState,
          ...upsertSidePaneTab(s.sidePaneTabs, s.activeSidePaneTabId, s.sidePaneWidth, "browser"),
        };
      });
      if (sessionInfoTimer) clearTimeout(sessionInfoTimer);
      sessionInfoTimer = setTimeout(() => {
        sessionInfoTimer = null;
        if (disposed) return;
        void browserBridge.getSessionInfo().then((sessionInfo) => {
          if (!disposed && sessionInfo) set({ browserSessionInfo: sessionInfo });
        });
      }, 400);
    });
    void browserBridge.setActiveConversation(get().activeConversationId);
    const unsubConversation = useAppStore.subscribe((s, prev) => {
      if (s.activeConversationId !== prev.activeConversationId) {
        void browserBridge.setActiveConversation(s.activeConversationId);
      }
    });

    const dispose = () => {
      disposed = true;
      if (sessionInfoTimer) clearTimeout(sessionInfoTimer);
      unsubConversation();
      unsubListener();
      if (activeBrowserUnsub === dispose) activeBrowserUnsub = null;
    };
    activeBrowserUnsub = dispose;

    const [state, info, tools] = await Promise.all([
      browserBridge.getState(),
      browserBridge.getSessionInfo(),
      browserBridge.listTools(),
    ]);
    if (disposed) return dispose;
    set((s) => ({
      browserState: state && s.browserState === initialState ? state : s.browserState,
      browserSessionInfo: info ?? s.browserSessionInfo,
      browserTools: tools,
    }));
    return dispose;
  },

  initAgent: async () => {
    // Always dispose any prior IPC listeners first so streaming deltas can NEVER be duplicated!
    activeAgentUnsub?.();
    activeAgentUnsub = null;
    let disposed = false;

    const toResumableMap = (list: ResumableSessionInfo[]) => {
      const map: Record<string, ResumableSessionInfo> = {};
      for (const s of list) map[s.id] = s;
      return map;
    };

    // Subscribe to events BEFORE triggering startup auto-resume so no early stream event is missed
    let attaching = true;
    const incoming: AgentEvent[] = [];
    // Publish a burst from all sessions in one store update. Keep every delta
    // in IPC order, including tool snapshots, and never defer control events.
    let batchQueue: LiveDelta[] = [];
    let timer: ReturnType<typeof setTimeout> | undefined;
    const flush = () => {
      if (!batchQueue.length) return;
      clearTimeout(timer);
      timer = undefined;
      const batch = batchQueue;
      batchQueue = [];
      get().applyAgentEvent(batch);
    };
    flushLiveDeltas = flush;
    const unsubEvent = agentDesktopBridge.onEvent((event) => {
      if (attaching) {
        incoming.push(event);
      } else if (event.type === "text_delta" || event.type === "thinking_delta" || event.type === "tool_output_delta") {
        batchQueue.push(event);
        if (batchQueue.length >= 128) flush();
        else timer ??= setTimeout(flush, 24);
      } else {
        flush();
        get().applyAgentEvent(event);
      }
    });
    const unsubSkills = agentDesktopBridge.onSkillsChanged((snapshot) => {
      set({ skillsSnapshot: snapshot });
    });
    const unsubMcp = agentDesktopBridge.onMcpChanged((servers) => {
      set({ mcpServers: servers });
    });
    const tasksBeforeAttach = get().runningTasks;
    const unsubTasks = agentDesktopBridge.onTasksChanged((tasks) => {
      set({ runningTasks: tasks });
    });
    const unsubResumable = agentDesktopBridge.onResumableChanged((sessions) => {
      set((s) => {
        const activeIds = new Set(
          s.conversations.filter((c) => c.status !== "idle").map((c) => c.id)
        );
        const map: Record<string, ResumableSessionInfo> = {};
        for (const item of sessions) {
          if (!activeIds.has(item.id)) map[item.id] = item;
        }
        return { resumableSessions: map };
      });
    });
    const unsubUsage = agentDesktopBridge.onUsageChanged((snapshot) => {
      set({ usageSnapshot: snapshot });
    });

    let stopHistory: (() => void) | undefined;
    const dispose = () => {
      disposed = true;
      stopHistory?.();
      incoming.length = 0;
      unsubEvent();
      flush();
      if (flushLiveDeltas === flush) flushLiveDeltas = undefined;
      unsubSkills();
      unsubMcp();
      unsubTasks();
      unsubResumable();
      unsubUsage();
      if (activeAgentUnsub === dispose) {
        activeAgentUnsub = null;
      }
    };
    activeAgentUnsub = dispose;

    // Step 1: Hydrate config, skills, sessions & active runs BEFORE triggering auto-resume
    // so live auto-resumed runs are never overwritten by stale pre-resume snapshots.
    const [initialConfig, skills, coreTools, mcpServers, runningTasks, subRecords, backendSessions, usageSnap] =
      await Promise.all([
        agentDesktopBridge.getConfig(),
        agentDesktopBridge.getSkills(),
        agentDesktopBridge.listCoreTools(),
        agentDesktopBridge.listMcpServers(),
        agentDesktopBridge.listTasks(),
        agentDesktopBridge.listSubagentSessions(),
        agentDesktopBridge.listSessions(200),
        agentDesktopBridge.getUsageSnapshot("30d"),
      ]);
    if (disposed) return dispose;
    const { activeRuns, events } = await agentDesktopBridge.attachRenderer();
    if (disposed) return dispose;

    const hydratedSubs: Record<string, SubagentViewState> = {};
    for (const r of subRecords) {
      hydratedSubs[r.id] = hydrateSubagentFromRecord(r);
    }
    const replay = [...events, ...incoming];
    const replayedTerminals = new Set(replay
      .filter(e => e.isSubagentEvent &&
        (e.type === "run_completed" || e.type === "run_error" || e.type === "run_cancelled"))
      .map(e => e.subagentSessionId || e.conversationId));
    const restoreLiveSub = (sub: SubagentViewState) => {
      const record = hydratedSubs[sub.id];
      // The renderer can detach just as a worker finishes. A cached stream
      // may replace a terminal record only if replay will close it again.
      if (sub.status === "running" && record && record.status !== "running" && !replayedTerminals.has(sub.id)) return;
      // Keep uncommitted text from the renderer, but take the latest worker
      // plan from the session record. Later events are replayed below.
      hydratedSubs[sub.id] = record && sub.status === "running"
        ? { ...sub, plan: record.plan }
        : sub;
    };
    const backendModelByConv = new Map<string, { providerId?: string; model?: string }>();
    const pending: Record<string, QueuedPromptItem[]> = {};
    const backendPlanByConv = new Map<string, StepItem[]>();
    for (const bs of backendSessions) {
      if (bs.pendingInterjections?.length && bs.role === "primary") {
        // A user/FIFO turn adopted by a callback already owns a timeline
        // entry. It must never appear in the steering tray or rejoin FIFO.
        pending[bs.id] = bs.pendingInterjections.filter(item => !item.submittedRunId).map(item => ({
          ...item, attachments: sanitizePersistedAttachments(item.attachments),
        }));
      }
      if (bs.providerId || bs.model) {
        backendModelByConv.set(bs.id, { providerId: bs.providerId, model: bs.model });
      }
      if (Array.isArray(bs.currentPlan)) {
        backendPlanByConv.set(bs.id, bs.currentPlan);
      }
    }
    const activeRunByConv = new Map<string, string>();
    for (const ar of activeRuns) {
      activeRunByConv.set(ar.conversationId, ar.runId);
    }

    // Subagent partial text has not yet entered middleMessages. It belongs
    // only to this window and this specific in-flight run.
    try {
      const saved = window.sessionStorage.getItem(LIVE_SUBAGENTS_KEY);
      window.sessionStorage.removeItem(LIVE_SUBAGENTS_KEY);
      if (saved) {
        const cached = JSON.parse(saved) as SubagentViewState[];
        for (const sub of cached) {
          if (sub?.status === "running" && sub.messages?.[0]?.runId &&
              sub.messages[0].runId === activeRunByConv.get(sub.id) &&
              Array.isArray(sub.messages[0].blocks)) {
            restoreLiveSub(sub);
          }
        }
      }
    } catch {
      // If the cache is unavailable the persisted session remains usable.
    }
    for (const sub of Object.values(get().subagentsById)) restoreLiveSub(sub);

    const latestConfig = get().agentConfig;
    const config = latestConfig && (latestConfig.revision ?? 0) > (initialConfig.revision ?? 0)
      ? latestConfig : initialConfig;
    const backendDefault =
      config.activeProviderId && config.activeModelId
        ? resolveConversationModel(
            { providerId: config.activeProviderId, modelId: config.activeModelId },
            config
          )
        : null;
    const defaultModel =
      backendDefault ??
      resolveNewSessionModel(get().lastSelectedModel, config);
    set((prev) => ({
      agentConfig: config,
      lastSelectedModel: defaultModel
        ? { providerId: defaultModel.providerId, modelId: defaultModel.modelId }
        : prev.lastSelectedModel,
      skillsSnapshot: skills,
      coreTools,
      mcpServers,
      // While the other IPC snapshots were pending, a newer task list
      // could have arrived after a worker finished or another was launched.
      runningTasks: prev.runningTasks === tasksBeforeAttach ? runningTasks : prev.runningTasks,
      ...(usageSnap ? { usageSnapshot: usageSnap } : {}),
      pendingInterjectionsByConversation: { ...pending, ...prev.pendingInterjectionsByConversation },
      subagentsById: hydratedSubs,
      conversations: prev.conversations.map((c) => {
        let next = c;
        const liveRunId = activeRunByConv.get(c.id);
        if (liveRunId && next.status === "idle") {
          // Restore matching assistant message back to "streaming" (or append one) so live
          // deltas after a renderer reload (⌘R / HMR) are NOT dropped by `activeOnly` guards!
          const hasMatch = next.messages.some(
            (m) => m.role === "assistant" && m.runId === liveRunId
          );
          const restoredMsgs = hasMatch
            ? next.messages.map((m) =>
                m.role === "assistant" && m.runId === liveRunId
                  ? restoreLiveMessage(m)
                  : m
              )
            : [
                ...next.messages,
                {
                  id: makeId("msg-reattach"),
                  role: "assistant" as const,
                  runId: liveRunId,
                  blocks: [],
                  status: "streaming" as const,
                  createdAt: Date.now(),
                },
              ];
          next = {
            ...next,
            status: "running",
            activeRunId: liveRunId,
            loopRound: undefined,
            messages: restoredMsgs,
          };
        }
        // Plans belong to the session. Replay any newer events into the dock
        // without adding plan blocks to this or earlier replies.
        const plan = backendPlanByConv.get(c.id);
        if (plan) next = { ...next, currentPlan: plan };
        // Keep a valid local choice, then prefer the session's saved pair.
        // Never discard a known provider ID just to match a model by name.
        const saved = backendModelByConv.get(c.id);
        const backend = { providerId: saved?.providerId, modelId: saved?.model };
        const exact = (p: Pick<Conversation, "providerId" | "modelId">) => p.providerId && p.modelId &&
          config.providers.some(provider => provider.enabled && provider.id === p.providerId &&
            provider.models.some(m => m.enabled && m.id === p.modelId));
        if (exact(next)) return next;
        if (exact(backend)) return { ...next, ...backend };
        const pin = next.providerId || (!backend.providerId && next.modelId) ? next : backend;
        const matched = resolveConversationModel(pin, config);
        return matched ? { ...next, providerId: matched.providerId, modelId: matched.modelId } : next;
      }),
    }));

    // Restore the run at navigation time, then advance it once in IPC order.
    liveBlockIdsByRun.clear();
    attaching = false;
    incoming.length = 0;
    for (const event of replay) get().applyAgentEvent(event, true);
    stopHistory = maintainHistory();

    // Step 2: Now trigger startup auto-resume cleanly after initial state is hydrated
    const autoRes = await agentDesktopBridge.triggerAutoResume();
    if (!disposed) {
      set({ resumableSessions: toResumableMap(autoRes.resumable) });
    }

    return dispose;
  },

  updateAgentConfig: async (patch) => {
    const updated = await agentDesktopBridge.updateConfig(patch);
    set((s) => applyConfigSnapshot(s, updated));
  },

  upsertProvider: async (provider) => {
    const updated = await agentDesktopBridge.upsertProvider(provider);
    set((s) => applyConfigSnapshot(s, updated));
  },

  deleteProvider: async (providerId) => {
    const updated = await agentDesktopBridge.deleteProvider(providerId);
    set((s) => applyConfigSnapshot(s, updated));
  },

  setActiveModel: async (providerId, modelId, pinTo) => {
    const owner = pinTo ?? get().activeConversationId;
    // Wait for the durable selection before showing it or routing a request.
    // A failed write leaves both the old pin and the user's draft untouched.
    const write = agentDesktopBridge.setActiveModel(providerId, modelId).then(async (updated) => {
      if (pendingModelUpdates.get(owner) !== pending) return false;
      if (updated.activeProviderId !== providerId || updated.activeModelId !== modelId) {
        throw new Error("The selected model is no longer available");
      }
      if (pinTo) await agentDesktopBridge.setSessionModel(pinTo, providerId, modelId);
      if (pendingModelUpdates.get(owner) !== pending) return false;
      set((s) => {
        // Preserve other sessions. A first-run draft has no model yet and
        // should follow the default the user just chose in settings.
        const conversations = s.conversations.map((c) => {
          if (c.id === pinTo) return { ...c, providerId, modelId };
          if ((c.providerId && c.modelId) || c.messages.length === 0) return c;
          const frozen = resolveConversationModel(c, s.agentConfig);
          return frozen ? { ...c, providerId: frozen.providerId, modelId: frozen.modelId } : c;
        });
        return { conversations, ...applyConfigSnapshot({ ...s, conversations }, updated) };
      });
      return true;
    });
    const pending: Promise<boolean> = write.catch(() => false);
    pendingModelUpdates.set(owner, pending);
    try {
      await write;
    } finally {
      if (pendingModelUpdates.get(owner) === pending) pendingModelUpdates.delete(owner);
    }
  },

  setConversationModel: (conversationId, providerId, modelId) =>
    get().setActiveModel(providerId, modelId, conversationId),

  setModelContextWindow: async (providerId, modelId, contextWindowTokens) => {
    // A provider save replaces its entire model list. Serialize window edits
    // so a second quick change starts from the first committed snapshot.
    const write = modelWindowWrite.then(async () => {
      const provider = get().agentConfig?.providers.find((p) => p.id === providerId);
      if (!provider?.models.some((m) => m.id === modelId)) throw new Error("Model not found");
      const clamped =
        typeof contextWindowTokens === "number" && Number.isFinite(contextWindowTokens) && contextWindowTokens >= 4096
          ? Math.min(MAX_CONTEXT_WINDOW_TOKENS, Math.round(contextWindowTokens))
          : undefined;
      await get().upsertProvider({
        ...provider,
        models: provider.models.map((m) =>
          m.id === modelId ? { ...m, contextWindowTokens: clamped } : m
        ),
      });
    });
    modelWindowWrite = write.catch(() => {});
    await write;
  },

  fetchProviderModels: async (params) => {
    const res = await agentDesktopBridge.fetchProviderModels(params);
    const config = res.config;
    if (config) set((s) => applyConfigSnapshot(s, config));
    return res;
  },

  deleteSkill: async (id) => {
    const ok = await agentDesktopBridge.deleteSkill(id);
    if (ok) {
      const next = await agentDesktopBridge.getSkills();
      set({ skillsSnapshot: next });
    }
  },

  importMcpJson: async (rawJson) => {
    const res = await agentDesktopBridge.importMcpJson(rawJson);
    set({ mcpServers: res.servers });
    return res;
  },

  upsertMcpServer: async (server) => {
    const list = await agentDesktopBridge.upsertMcpServer(server);
    set({ mcpServers: list });
  },

  connectMcpServer: async (idOrName) => {
    try {
      await agentDesktopBridge.connectMcpServer(idOrName);
    } finally {
      const list = await agentDesktopBridge.listMcpServers();
      set({ mcpServers: list });
    }
  },

  disconnectMcpServer: async (idOrName) => {
    const list = await agentDesktopBridge.disconnectMcpServer(idOrName);
    set({ mcpServers: list });
  },

  removeMcpServer: async (idOrName) => {
    const list = await agentDesktopBridge.removeMcpServer(idOrName);
    set({ mcpServers: list });
  },

  restoreContextSnapshot: async (conversationId) => {
    const snapshot = await agentDesktopBridge.getContextSnapshot(conversationId).catch(() => null);
    if (!snapshot) return;
    set((s) => {
      // A replayed run or another request may have supplied a fresher measurement.
      if (s.contextByConversation[conversationId] ||
          !s.conversations.some((c) => c.id === conversationId && c.status === "idle")) return {};
      return {
        contextByConversation: syncContextWindowOnBreakdowns(s.conversations, s.agentConfig, {
          ...s.contextByConversation,
          [conversationId]: snapshot,
        }),
      };
    });
  },

  compactActiveSession: async () => {
    const state = get();
    const conv = state.conversations.find((c) => c.id === state.activeConversationId);
    if (!conv || conv.status !== "idle") return;
    await get().sendPrompt("/compact", { keepComposer: true, attachments: [] });
  },

  refreshBrowserSession: async () => {
    // Session metrics can be slower than tab changes pushed by Chromium.
    const previous = get().browserState;
    const [state, info] = await Promise.all([
      browserBridge.getState(),
      browserBridge.getSessionInfo(),
    ]);
    set((s) => ({
      browserState: state && s.browserState === previous ? state : s.browserState,
      browserSessionInfo: info ?? s.browserSessionInfo,
    }));
  },

  runBrowserTool: async (name, args = {}) => {
    const result = await browserBridge.executeTool(name, args);
    const entry: BrowserToolExecutionLog = {
      id: makeId("btool"),
      tool: name,
      args,
      result,
      timestamp: Date.now(),
    };
    set((s) => ({
      browserToolLogs: [entry, ...s.browserToolLogs].slice(0, 60),
    }));
    await get().refreshBrowserSession();
    return result;
  },

  setLocale: (locale) => {
    if (typeof window !== "undefined") {
      try {
        window.localStorage.setItem(LOCALE_STORAGE_KEY, locale);
      } catch {
        // ignore storage failure
      }
    }
    syncDocumentLocale(locale);
    set((state) => {
      const projects = state.projects.map((p) =>
        p.id === DEFAULT_PROJ_ID && !p.nameIsCustom
          ? { ...p, name: TRANSLATIONS[locale].store.defaultProjectName }
          : p
      );
      const activeProject = projects.find((p) => p.id === state.activeProjectId);
      return {
        locale,
        conversations: state.conversations.map((c) =>
          !c.titleIsCustom && !c.messages.length && c.title === TRANSLATIONS[state.locale].store.newConversationTitle
            ? { ...c, title: TRANSLATIONS[locale].store.newConversationTitle } : c
        ),
        projects,
        workspace: activeProject ? { ...state.workspace, name: activeProject.name } : state.workspace,
      };
    });
  },

  toggleLocale: () => {
    const next: Locale = get().locale === "zh-CN" ? "en-US" : "zh-CN";
    get().setLocale(next);
  },

  setTheme: (theme) => {
    if (typeof document !== "undefined") {
      document.documentElement.classList.toggle("dark", theme === "dark");
    }
    set({ theme });
  },

  toggleTheme: () => {
    const next = get().theme === "dark" ? "light" : "dark";
    get().setTheme(next);
  },

  setDensity: (density) => set({ density }),
  setSidebarOpen: (open) => set({ sidebarOpen: open }),
  toggleSidebar: () => set((s) => ({ sidebarOpen: !s.sidebarOpen })),
  setSidebarWidth: (width) => set({ sidebarWidth: Math.max(210, Math.min(340, width)) }),
  setSidePaneOpen: (open) =>
    set((s) => {
      if (!open) {
        return { sidePaneOpen: false };
      }
      if (s.sidePaneTabs.length === 0) {
        const launcher: SidePaneTabItem = { id: makeId("sptab"), kind: "launcher" };
        return {
          sidePaneOpen: true,
          sidePaneTabs: [launcher],
          activeSidePaneTabId: launcher.id,
          sidePaneTab: null,
          browserFullView: false,
        };
      }
      const active =
        s.sidePaneTabs.find((t) => t.id === s.activeSidePaneTabId) ?? s.sidePaneTabs[0];
      return {
        sidePaneOpen: true,
        activeSidePaneTabId: active.id,
        sidePaneTab: active.kind === "launcher" ? null : active.kind,
        browserFullView: false,
      };
    }),
  toggleSidePane: () =>
    set((s) => {
      if (s.sidePaneOpen) {
        return { sidePaneOpen: false };
      }
      if (s.sidePaneTabs.length === 0) {
        const launcher: SidePaneTabItem = { id: makeId("sptab"), kind: "launcher" };
        return {
          sidePaneOpen: true,
          sidePaneTabs: [launcher],
          activeSidePaneTabId: launcher.id,
          sidePaneTab: null,
          browserFullView: false,
        };
      }
      const active =
        s.sidePaneTabs.find((t) => t.id === s.activeSidePaneTabId) ?? s.sidePaneTabs[0];
      return {
        sidePaneOpen: true,
        activeSidePaneTabId: active.id,
        sidePaneTab: active.kind === "launcher" ? null : active.kind,
        browserFullView: false,
      };
    }),
  setSidePaneWidth: (width) => set({ sidePaneWidth: Math.max(360, Math.min(920, width)) }),
  addSidePaneLauncherTab: () =>
    set((s) => {
      const existingLauncher = s.sidePaneTabs.find((t) => t.kind === "launcher");
      if (existingLauncher) {
        return {
          sidePaneOpen: true,
          activeSidePaneTabId: existingLauncher.id,
          sidePaneTab: null,
          browserFullView: false,
        };
      }
      const launcher: SidePaneTabItem = { id: makeId("sptab"), kind: "launcher" };
      return {
        sidePaneOpen: true,
        sidePaneTabs: [...s.sidePaneTabs, launcher],
        activeSidePaneTabId: launcher.id,
        sidePaneTab: null,
        browserFullView: false,
      };
    }),
  activateSidePaneTab: (tabId) =>
    set((s) => {
      const target = s.sidePaneTabs.find((t) => t.id === tabId);
      if (!target) return {};
      return {
        sidePaneOpen: true,
        activeSidePaneTabId: target.id,
        sidePaneTab: target.kind === "launcher" ? null : target.kind,
        browserFullView: false,
        ...(target.subagentId ? { activeSubagentId: target.subagentId } : {}),
        ...(target.commandTaskId ? { activeCommandTaskId: target.commandTaskId } : {}),
        ...(target.kind === "browser" && s.sidePaneWidth < 520 ? { sidePaneWidth: 540 } : {}),
        ...(target.kind === "preview" && s.sidePaneWidth < 480 ? { sidePaneWidth: 520 } : {}),
      };
    }),
  closeSidePaneTab: (tabId) =>
    set((s) => {
      const idx = s.sidePaneTabs.findIndex((t) => t.id === tabId);
      if (idx === -1) return {};
      const remaining = s.sidePaneTabs.filter((t) => t.id !== tabId);
      if (remaining.length === 0) {
        return {
          sidePaneOpen: false,
          sidePaneTabs: [],
          activeSidePaneTabId: null,
          sidePaneTab: null,
        };
      }
      if (s.activeSidePaneTabId !== tabId) {
        return { sidePaneTabs: remaining };
      }
      const opener = s.sidePaneTabs[idx].returnTabId;
      const next = remaining.find(t => t.id === opener) ?? remaining[Math.min(idx, remaining.length - 1)];
      return {
        sidePaneTabs: remaining,
        activeSidePaneTabId: next.id,
        sidePaneTab: next.kind === "launcher" ? null : next.kind,
        ...(next.subagentId ? { activeSubagentId: next.subagentId } : {}),
        ...(next.commandTaskId ? { activeCommandTaskId: next.commandTaskId } : {}),
      };
    }),
  openSidePaneModule: (kind, opts) =>
    set((s) => ({
      ...upsertSidePaneTab(s.sidePaneTabs, s.activeSidePaneTabId, s.sidePaneWidth, kind, opts),
      ...(kind === "artifacts" ? { activeArtifactId: null } : {}),
    })),
  setSidePaneTab: (tab) => {
    if (tab === null) {
      get().addSidePaneLauncherTab();
      return;
    }
    get().openSidePaneModule(tab);
  },
  setBrowserFullView: (full) =>
    set((s) => ({
      browserFullView: full,
      // Keep only ONE BrowserPane mounted at a time so native WebContentsView never conflicts
      sidePaneOpen: full ? false : s.sidePaneOpen,
    })),
  openCommandInSidePane: (taskId = null) =>
    set((s) => ({
      ...upsertSidePaneTab(s.sidePaneTabs, s.activeSidePaneTabId, s.sidePaneWidth, "commands", {
        commandTaskId: taskId ?? undefined,
      }),
      activeCommandTaskId: taskId,
    })),
  openChangeInSidePane: (filePath = null) =>
    set((s) => ({
      ...upsertSidePaneTab(s.sidePaneTabs, s.activeSidePaneTabId, s.sidePaneWidth, "changes", {
        filePath: filePath ?? undefined,
      }),
      activeChangePath: filePath,
    })),
  refreshRunningTasks: async () => {
    const seq = ++taskRefreshSeq;
    const previous = get().runningTasks;
    const tasks = await agentDesktopBridge.listTasks();
    if (seq === taskRefreshSeq && get().runningTasks === previous) set({ runningTasks: tasks });
  },
  setCommandPaletteOpen: (open) =>
    set(
      open
        ? { commandPaletteOpen: true, settingsOpen: false, addProjectModalOpen: false }
        : { commandPaletteOpen: false }
    ),
  setSettingsOpen: (open) =>
    set(
      open
        ? { settingsOpen: true, commandPaletteOpen: false, addProjectModalOpen: false }
        : { settingsOpen: false }
    ),
  setSettingsTab: (tab) => set({ settingsTab: tab }),
  openSettingsTab: (tab) => {
    set({
      settingsTab: tab,
      settingsOpen: true,
      commandPaletteOpen: false,
      addProjectModalOpen: false,
    });
    if (tab === "usage") {
      void get().refreshUsageSnapshot();
    }
  },
  refreshUsageSnapshot: async (range) => {
    const snap = await agentDesktopBridge.getUsageSnapshot(range);
    if (snap) set({ usageSnapshot: snap });
  },
  updateBillingSettings: async (patch) => {
    const snap = await agentDesktopBridge.updateBillingSettings(patch);
    if (snap) set({ usageSnapshot: snap });
  },
  upsertModelPricing: async (rule) => {
    const snap = await agentDesktopBridge.upsertModelPricing(rule);
    if (snap) set({ usageSnapshot: snap });
  },
  deleteModelPricing: async (modelPattern) => {
    const snap = await agentDesktopBridge.deleteModelPricing(modelPattern);
    if (snap) set({ usageSnapshot: snap });
  },
  clearUsageHistory: async (conversationId) => {
    const snap = await agentDesktopBridge.clearUsage(conversationId);
    if (snap) set({ usageSnapshot: snap });
  },
  exportUsageReport: async (format, range) => {
    return agentDesktopBridge.exportUsage(format, range);
  },
  setAddProjectModalOpen: (open) =>
    set(
      open
        ? { addProjectModalOpen: true, commandPaletteOpen: false, settingsOpen: false }
        : { addProjectModalOpen: false }
    ),
  openFilePreview: (target) =>
    set((s) => ({
      ...upsertSidePaneTab(s.sidePaneTabs, s.activeSidePaneTabId, s.sidePaneWidth, "preview", {
        title: extractPreviewTabTitle(target.path),
        filePath: target.path,
        previewTarget: scopedTarget(s, target),
      }),
      filePreviewTarget: null,
      commandPaletteOpen: false,
    })),
  openFilePreviewModal: (target) =>
    set((s) => ({
      filePreviewTarget: scopedTarget(s, target),
      commandPaletteOpen: false,
    })),
  closeFilePreview: () => set({ filePreviewTarget: null }),
  setIsResizingLayout: (resizing) => set({ isResizingLayout: resizing }),

  pickFolderForNewProject: async () => {
    const isZh = get().locale === "zh-CN";
    return pickWorkspaceFolder(
      get().defaultWorkspacePath,
      isZh ? "选择项目文件夹" : "Choose Project Folder"
    );
  },

  addProject: async ({ name, path, useDefault }) => {
    const state = get();
    const resolvedPath =
      useDefault || !path?.trim() ? state.defaultWorkspacePath : path.trim();
    const folderBase =
      resolvedPath.replace(/\/+$/, "").split("/").filter(Boolean).pop() ||
      TRANSLATIONS[state.locale].store.defaultProjectName;
    const resolvedName = name?.trim() || folderBase;

    const id = makeId("proj");
    const project: Project = {
      id,
      name: resolvedName,
      path: resolvedPath,
      isDefault: false,
      collapsed: false,
      createdAt: Date.now(),
    };

    set((s) => ({
      projects: [...s.projects, project],
      activeProjectId: id,
      workspace: { name: project.name, path: project.path },
      dirCache: {},
      directoryErrors: {},
      expandedDirs: {},
    }));

    get().createConversation(id);
    await get().loadDir("");
    return id;
  },

  selectProject: async (projectId) => {
    const state = get();
    const proj = state.projects.find((p) => p.id === projectId);
    if (!proj) return;
    const currentConv = state.conversations.find((c) => c.id === state.activeConversationId);
    const projectConv =
      currentConv?.projectId === proj.id
        ? currentConv
        : state.conversations
            .filter((c) => c.projectId === proj.id)
            .sort(compareConversationsByUserInput)[0];

    const workspace = workspaceFor(proj, projectConv);
    const pathChanged = workspace.path !== state.workspace.path;
    set({
      activeProjectId: proj.id,
      ...(projectConv && projectConv.id !== state.activeConversationId
        ? { activeConversationId: projectConv.id, activeArtifactId: null }
        : {}),
      workspace,
      browserFullView: false,
      ...(pathChanged
        ? {
            dirCache: {},
            directoryErrors: {},
            expandedDirs: {},
          }
        : {}),
    });
    if (!projectConv) {
      // Prevent split-brain where workspace belongs to Project B while activeConversationId still points to Project A
      get().createConversation(proj.id);
    }
    if (pathChanged) {
      await get().loadDir("");
    }
    if (projectConv && projectConv.id !== state.activeConversationId) {
      void get().loadSubagentsForConversation(projectConv.id);
    }
  },

  renameProject: (projectId, name) => {
    const clean = name.trim();
    if (!clean) return;
    set((s) => ({
      projects: s.projects.map((p) =>
        p.id === projectId ? { ...p, name: clean, nameIsCustom: true } : p
      ),
      // Rename the sidebar entry only. A session can still be using an older workspace path.
      workspace: s.activeProjectId === projectId ? { ...s.workspace, name: clean } : s.workspace,
    }));
  },

  toggleProjectCollapse: (projectId) => {
    set((s) => ({
      projects: s.projects.map((p) =>
        p.id === projectId ? { ...p, collapsed: !p.collapsed } : p
      ),
    }));
  },

  setProjectSessionView: (projectId, sessionLimit, compactSessions = false) => {
    set((s) => ({
      projects: s.projects.map((p) =>
        p.id === projectId ? { ...p, collapsed: false, sessionLimit, compactSessions } : p
      ),
    }));
  },

  removeProject: (projectId) => {
    const state = get();
    const target = state.projects.find((p) => p.id === projectId);
    if (!target) return;

    const deletedSet = new Set<string>();
    for (const conv of state.conversations) {
      if (conv.projectId !== projectId) continue;
      deletedSet.add(conv.id);
      if (conv.activeRunId) markRunCancelled(conv.activeRunId);
      void agentDesktopBridge.deleteSession(conv.id);
    }

    const remainingProjects = state.projects.filter((p) => p.id !== projectId);
    const fallbackProject = projectForChat(remainingProjects, undefined, state.defaultWorkspacePath);

    const remainingConvs = state.conversations.filter((c) => c.projectId !== projectId);
    let nextActiveConvId = state.activeConversationId;
    const nextConvs = [...remainingConvs];

    if (!nextConvs.some((c) => c.id === nextActiveConvId)) {
      if (nextConvs.length > 0) {
        nextActiveConvId = nextConvs[0].id;
      } else {
        const freshId = makeId("conv");
        const now = Date.now();
        const defModel = resolveNewSessionModel(state.lastSelectedModel, state.agentConfig);
        nextConvs.push({
          id: freshId,
          projectId: fallbackProject.id,
          title: TRANSLATIONS[state.locale].store.newConversationTitle,
          workspacePath: fallbackProject.path,
          pinned: false,
          createdAt: now,
          updatedAt: now,
          messages: [],
          status: "idle",
          providerId: defModel?.providerId,
          modelId: defModel?.modelId,
        });
        nextActiveConvId = freshId;
      }
    }

    const nextActiveConv = nextConvs.find((c) => c.id === nextActiveConvId);
    const nextProj = projectForChat(remainingProjects, nextActiveConv?.projectId, state.defaultWorkspacePath);
    const workspace = workspaceFor(nextProj, nextActiveConv);
    const pathChanged = state.workspace.path !== workspace.path;

    const nextDiffs = { ...state.diffsByConversation };
    const nextCtx = { ...state.contextByConversation };
    const nextResumable = { ...state.resumableSessions };
    const nextDrafts = { ...state.draftsByConversation };
    const nextQueues = { ...state.queuedMessagesByConversation };
    const nextPending = { ...state.pendingInterjectionsByConversation };
    for (const cid of deletedSet) {
      delete nextDiffs[cid];
      delete nextCtx[cid];
      delete nextResumable[cid];
      delete nextDrafts[cid];
      delete nextQueues[cid];
      delete nextPending[cid];
    }
    const nextArtifacts: Record<string, ArtifactDocument> = {};
    for (const [aid, doc] of Object.entries(state.artifacts)) {
      if (!deletedSet.has(doc.conversationId)) nextArtifacts[aid] = doc;
    }
    const nextSubs: Record<string, SubagentViewState> = {};
    const deletedSubIds = new Set<string>();
    for (const [sid, sub] of Object.entries(state.subagentsById)) {
      if (deletedSet.has(resolveRootConversationId(sub.id, state.subagentsById))) {
        deletedSubIds.add(sid);
      } else {
        nextSubs[sid] = sub;
      }
    }
    const nextTabs = state.sidePaneTabs.filter(
      (t) =>
        !t.subagentId || !deletedSubIds.has(t.subagentId)
    );
    const activeTabStillValid = nextTabs.some((t) => t.id === state.activeSidePaneTabId);

    set({
      projects: remainingProjects,
      conversations: nextConvs,
      activeConversationId: nextActiveConvId,
      activeProjectId: nextProj.id,
      workspace,
      browserFullView: state.browserFullView && nextActiveConvId === state.activeConversationId,
      diffsByConversation: nextDiffs,
      contextByConversation: nextCtx,
      resumableSessions: nextResumable,
      draftsByConversation: nextDrafts,
      queuedMessagesByConversation: nextQueues,
      pendingInterjectionsByConversation: nextPending,
      artifacts: nextArtifacts,
      activeArtifactId:
        state.activeArtifactId && nextArtifacts[state.activeArtifactId]?.conversationId === nextActiveConvId
          ? state.activeArtifactId
          : null,
      subagentsById: nextSubs,
      activeSubagentId:
        state.activeSubagentId && nextSubs[state.activeSubagentId]
          ? state.activeSubagentId
          : null,
      sidePaneTabs: nextTabs,
      sidePaneOpen: nextTabs.length > 0 ? state.sidePaneOpen : false,
      activeSidePaneTabId: activeTabStillValid
        ? state.activeSidePaneTabId
        : (nextTabs[0]?.id ?? null),
      sidePaneTab: activeTabStillValid
        ? state.sidePaneTab
        : (nextTabs[0]?.kind === "launcher" ? null : (nextTabs[0]?.kind ?? null)),
      ...(pathChanged ? { dirCache: {}, directoryErrors: {}, expandedDirs: {} } : {}),
    });
    if (pathChanged) void get().loadDir("");
    if (nextActiveConvId !== state.activeConversationId) void get().loadSubagentsForConversation(nextActiveConvId);
  },

  loadDir: async (relPath = "") => {
    const targetPath = get().workspace.path;
    const token = Symbol();
    pendingDirectoryReads.set(relPath, token);
    const isCurrent = () => get().workspace.path === targetPath && pendingDirectoryReads.get(relPath) === token;
    try {
      const entries = await listWorkspaceDir(targetPath, relPath || undefined);
      if (!isCurrent()) return;
      set((s) => {
        const directoryErrors = { ...s.directoryErrors };
        delete directoryErrors[relPath];
        return { dirCache: { ...s.dirCache, [relPath]: entries }, directoryErrors };
      });
    } catch (err) {
      if (!isCurrent()) return;
      set((s) => {
        const dirCache = { ...s.dirCache };
        delete dirCache[relPath];
        return { dirCache, directoryErrors: { ...s.directoryErrors, [relPath]: String(err) } };
      });
    } finally {
      if (pendingDirectoryReads.get(relPath) === token) pendingDirectoryReads.delete(relPath);
    }
  },

  toggleDir: async (relPath) => {
    const isExpanded = get().expandedDirs[relPath] === true;
    set((s) => ({
      expandedDirs: { ...s.expandedDirs, [relPath]: !isExpanded },
    }));
    if (!isExpanded && !Object.hasOwn(get().dirCache, relPath)) {
      await get().loadDir(relPath);
    }
  },

  refreshWorkspace: async () => {
    const root = get().workspace.path;
    const expanded = Object.keys(get().expandedDirs).filter(
      (k) => get().expandedDirs[k]
    );
    set({ dirCache: {}, directoryErrors: {} });
    await get().loadDir("");
    if (get().workspace.path === root) await Promise.all(expanded.map((dir) => get().loadDir(dir)));
  },

  createConversation: (projectId) => {
    const state = get();
    const targetProject = projectForChat(state.projects, projectId ?? state.activeProjectId, state.defaultWorkspacePath);

    const id = makeId("conv");
    const now = Date.now();
    const title = TRANSLATIONS[state.locale].store.newConversationTitle;
    const defModel = resolveNewSessionModel(state.lastSelectedModel, state.agentConfig);
    const conv: Conversation = {
      id,
      projectId: targetProject.id,
      title,
      workspacePath: targetProject.path,
      pinned: false,
      createdAt: now,
      updatedAt: now,
      lastUserInputAt: now,
      messages: [],
      status: "idle",
      providerId: defModel?.providerId,
      modelId: defModel?.modelId,
    };

    const pathChanged = targetProject.path !== state.workspace.path;
    set((s) => ({
      conversations: [conv, ...s.conversations],
      activeConversationId: id,
      activeArtifactId: null,
      activeProjectId: targetProject.id,
      browserFullView: false,
      projects: s.projects.map((p) =>
        p.id === targetProject.id ? { ...p, collapsed: false } : p
      ),
      workspace: { name: targetProject.name, path: targetProject.path },
      ...(pathChanged
        ? {
            dirCache: {},
            directoryErrors: {},
            expandedDirs: {},
          }
        : {}),
    }));

    if (pathChanged) {
      void get().loadDir("");
    }
    return id;
  },

  forkConversation: async (sourceId) => {
    flushLiveDeltas?.();
    const initial = get();
    const zh = initial.locale === "zh-CN";
    const missing = zh
      ? "原会话的上下文已不可用，无法创建完整分支。"
      : "The original context is unavailable. A complete fork could not be created.";
    const original = initial.conversations.find(c => c.id === sourceId);
    if (!original) throw new Error(missing);
    const id = makeId("conv");
    const title = branchTitle(original, initial.conversations, zh);
    const snapshot = await agentDesktopBridge.forkSession(sourceId, id, title)
      .catch(() => {
        throw new Error(zh ? "无法保存分支的会话上下文。原会话已保留，请重试。"
          : "Could not copy the session context. The original conversation is intact. Try again.");
      });

    try {
      // Read after the IPC checkpoint so already emitted deltas are included.
      flushLiveDeltas?.();
      const state = get();
      const source = state.conversations.find(c => c.id === sourceId);
      if (!source || (!snapshot && (source.messages.length || source.status !== "idle"))) {
        throw new Error(missing);
      }
      // A brand new chat has no main-process record until the first send.
      const { branch, copies } = forkTimeline(source, state.artifacts, id, title, snapshot ?? {
        createdAt: Date.now(), workspacePath: source.workspacePath, pendingRunIds: [],
      });
      const diffs = state.diffsByConversation[sourceId];
      const changes = {
        ...changeComposer(state, { mode: composerFor(state, sourceId).mode }, id),
        conversations: [branch, ...state.conversations],
        projects: state.projects.map(p => p.id === source.projectId ? { ...p, collapsed: false } : p),
        artifacts: Object.keys(copies).length ? { ...state.artifacts, ...copies } : state.artifacts,
        diffsByConversation: diffs
          ? { ...state.diffsByConversation, [id]: structuredClone(diffs) }
          : state.diffsByConversation,
        workspaceSaveFailed: false,
      };
      // Never drop logs and diffs from other chats to make a new copy fit.
      const candidate = { ...state, ...changes, activeConversationId: id, activeProjectId: source.projectId };
      const error = writeWorkspace(candidate);
      if (error) throw new Error(forkSaveError(error, zh));
      persistRevision++;
      set(changes);
    } catch (error) {
      if (snapshot) await agentDesktopBridge.deleteSession(id).catch(() => {});
      throw error;
    }
    get().selectConversation(id);
    return id;
  },

  selectConversation: (id) => {
    const state = get();
    const conv = state.conversations.find((c) => c.id === id);
    if (!conv) return;
    const proj = projectForChat(state.projects, conv.projectId, state.defaultWorkspacePath);
    const workspace = workspaceFor(proj, conv);
    const pathChanged = workspace.path !== state.workspace.path;

    set({
      activeConversationId: id,
      activeProjectId: proj.id,
      browserFullView: false,
      workspace,
      activeArtifactId: id === state.activeConversationId ? state.activeArtifactId : null,
      ...(pathChanged
        ? {
            dirCache: {},
            directoryErrors: {},
            expandedDirs: {},
          }
        : {}),
    });
    if (pathChanged) {
      void get().loadDir("");
    }
    void get().loadSubagentsForConversation(id);
  },

  renameConversation: (id, title) => {
    const clean = title.trim();
    if (!clean) return;
    set((s) => ({
      conversations: s.conversations.map((c) =>
        c.id === id ? { ...c, title: clean, titleIsCustom: true } : c
      ),
    }));
    // An empty chat has no main-process session yet. Its title travels with the first request.
    if (typeof window !== "undefined" && get().conversations.find(c => c.id === id)?.messages.length) {
      void window.zeroDesktop?.agent.renameSession?.(id, clean);
    }
  },

  setConversationTitleColor: (id, titleColor) => {
    if (titleColor !== undefined && !CONVERSATION_TITLE_COLORS.includes(titleColor)) return;
    set((s) => ({
      conversations: s.conversations.map((c) =>
        c.id === id ? { ...c, titleColor } : c
      ),
    }));
  },

  togglePinConversation: (id) => {
    set((s) => ({
      conversations: s.conversations.map((c) =>
        c.id === id ? { ...c, pinned: !c.pinned } : c
      ),
    }));
  },

  deleteConversation: (id) => {
    const target = get().conversations.find((c) => c.id === id);
    if (target?.activeRunId) markRunCancelled(target.activeRunId);
    void agentDesktopBridge.deleteSession(id);
    const prevPath = get().workspace.path;
    let shouldReloadDir = false;
    set((s) => {
      const remaining = s.conversations.filter((c) => c.id !== id);
      const nextDrafts = { ...s.draftsByConversation };
      delete nextDrafts[id];
      const nextQueues = { ...s.queuedMessagesByConversation };
      delete nextQueues[id];
      const nextPending = { ...s.pendingInterjectionsByConversation };
      delete nextPending[id];
      const nextDiffs = { ...s.diffsByConversation };
      delete nextDiffs[id];
      const nextCtx = { ...s.contextByConversation };
      delete nextCtx[id];
      const nextResumable = { ...s.resumableSessions };
      delete nextResumable[id];
      const nextArtifacts: Record<string, ArtifactDocument> = {};
      for (const [aid, doc] of Object.entries(s.artifacts)) {
        if (doc.conversationId !== id) nextArtifacts[aid] = doc;
      }
      const nextSubs: Record<string, SubagentViewState> = {};
      const deletedSubIds = new Set<string>();
      for (const [sid, sub] of Object.entries(s.subagentsById)) {
        if (resolveRootConversationId(sub.id, s.subagentsById) === id) {
          deletedSubIds.add(sid);
        } else {
          nextSubs[sid] = sub;
        }
      }
      const nextTabs = s.sidePaneTabs.filter(
        (t) =>
          !t.subagentId || !deletedSubIds.has(t.subagentId)
      );
      const activeTabStillValid = nextTabs.some((t) => t.id === s.activeSidePaneTabId);

      const commonPurge = {
        draftsByConversation: nextDrafts,
        queuedMessagesByConversation: nextQueues,
        pendingInterjectionsByConversation: nextPending,
        diffsByConversation: nextDiffs,
        contextByConversation: nextCtx,
        resumableSessions: nextResumable,
        artifacts: nextArtifacts,
        activeArtifactId:
          s.activeConversationId !== id && s.activeArtifactId && nextArtifacts[s.activeArtifactId]
            ? s.activeArtifactId
            : null,
        subagentsById: nextSubs,
        activeSubagentId:
          s.activeSubagentId && nextSubs[s.activeSubagentId]
            ? s.activeSubagentId
            : null,
        sidePaneTabs: nextTabs,
        sidePaneOpen: nextTabs.length > 0 ? s.sidePaneOpen : false,
        activeSidePaneTabId: activeTabStillValid
          ? s.activeSidePaneTabId
          : (nextTabs[0]?.id ?? null),
        sidePaneTab: activeTabStillValid
          ? s.sidePaneTab
          : (nextTabs[0]?.kind === "launcher" ? null : (nextTabs[0]?.kind ?? null)),
      };

      if (remaining.length === 0) {
        const defaultProj = projectForChat(s.projects, target?.projectId, s.defaultWorkspacePath);
        const freshId = makeId("conv");
        const now = Date.now();
        const defModel = resolveNewSessionModel(s.lastSelectedModel, s.agentConfig);
        const pathChanged = defaultProj.path !== prevPath;
        if (pathChanged) shouldReloadDir = true;
        return {
          ...commonPurge,
          conversations: [
            {
              id: freshId,
              projectId: defaultProj.id,
              title: TRANSLATIONS[s.locale].store.newConversationTitle,
              workspacePath: defaultProj.path,
              pinned: false,
              createdAt: now,
              updatedAt: now,
              messages: [],
              status: "idle",
              providerId: defModel?.providerId,
              modelId: defModel?.modelId,
            },
          ],
          activeConversationId: freshId,
          activeProjectId: defaultProj.id,
          workspace: { name: defaultProj.name, path: defaultProj.path },
          ...(pathChanged
            ? {
                dirCache: {},
                directoryErrors: {},
                expandedDirs: {},
              }
            : {}),
        };
      }
      const nextActive = s.activeConversationId === id
        ? (remaining.filter((c) => c.projectId === target?.projectId).sort(compareConversationsByUserInput)[0] ?? remaining[0]).id
        : s.activeConversationId;
      const nextConv = remaining.find((c) => c.id === nextActive)!;
      const nextProj = projectForChat(s.projects, nextConv.projectId, s.defaultWorkspacePath);
      const workspace = workspaceFor(nextProj, nextConv);
      const pathChanged = workspace.path !== prevPath;
      if (pathChanged) shouldReloadDir = true;
      return {
        ...commonPurge,
        conversations: remaining,
        activeConversationId: nextActive,
        activeProjectId: nextProj.id,
        workspace,
        ...(pathChanged
          ? {
              dirCache: {},
              directoryErrors: {},
              expandedDirs: {},
            }
          : {}),
      };
    });
    if (shouldReloadDir) {
      void get().loadDir("");
    }
  },

  setComposerDraft: (text) => set((s) => changeComposer(s, { text })),

  addAttachment: (att, conversationId) =>
    set((s) => {
      const id = conversationId ?? s.activeConversationId;
      if (!s.conversations.some(c => c.id === id)) return s;
      const { attachments } = composerFor(s, id);
      if (attachments.some((a) => a.path === att.path)) return s;
      return changeComposer(s, { attachments: [...attachments, att] }, id);
    }),

  removeAttachment: (id) =>
    set((s) => changeComposer(s, {
      attachments: composerFor(s).attachments.filter((a) => a.id !== id),
    })),

  setAgentMode: (mode) => set((s) => changeComposer(s, { mode })),

  openArtifact: (artifactId) => {
    set((s) => ({
      ...upsertSidePaneTab(s.sidePaneTabs, s.activeSidePaneTabId, s.sidePaneWidth, "artifacts"),
      activeArtifactId: artifactId ?? null,
    }));
  },

  saveResponseArtifact: (messageId, displayed, ownerId) => {
    const state = get();
    const conv = state.conversations.find((c) => c.id === state.activeConversationId);
    const msg = conv?.messages.find((m) => m.id === messageId) ??
      (ownerId === conv?.id && displayed?.id === messageId ? displayed : undefined);
    if (!conv || msg?.role !== "assistant" || msg.status !== "done") return;
    const id = replyArtifactId(conv.id, messageId);
    if (!state.artifacts[id]) {
      const content = responseText(msg).trim();
      if (!content) return;
      const heading = content.match(/^#{1,6}\s+(.+)$/m)?.[1] ?? content.split("\n", 1)[0];
      const title = heading.replace(/^[>#\s]+|[*`]/g, "").trim().slice(0, 52) || conv.title;
      const doc: ArtifactDocument = {
        id,
        conversationId: conv.id,
        kind: "report",
        title,
        content,
        summary: "",
        updatedAt: Date.now(),
      };
      set({ artifacts: { ...state.artifacts, [id]: doc } });
    }
    get().openArtifact(id);
  },

  approveArtifactFeedback: (artifactId) => {
    const artifact = get().artifacts[artifactId];
    if (artifact?.conversationId !== get().activeConversationId) return;
    set((s) => ({
      artifacts: {
        ...s.artifacts,
        [artifactId]: {
          ...artifact,
          feedbackStatus: "approved",
          updatedAt: Date.now(),
        },
      },
    }));
  },

  sendPrompt: async (promptOverride, options) => {
    flushLiveDeltas?.();
    const owner = options?.conversationId ?? get().activeConversationId;
    const switching = pendingModelUpdates.get(owner);
    if (switching && get().conversations.find((c) => c.id === owner)?.status === "idle") {
      const before = composerFor(get(), owner);
      if (!(await switching) || pendingModelUpdates.has(owner)) return;
      // Editing the draft or navigating away cancels this deferred Enter.
      if (composerFor(get(), owner) !== before ||
          (!options?.conversationId && get().activeConversationId !== owner)) return;
    }
    const state = get();
    const draft = composerFor(state, options?.conversationId);
    const text = (promptOverride ?? draft.text).trim();
    const keepComposer = Boolean(options?.keepComposer);
    const attachments = options?.attachments
      ? [...options.attachments]
      : keepComposer
        ? []
        : [...draft.attachments];
    if (!text && attachments.length === 0) return;

    if (text === "/clear") {
      if (!options?.keepComposer) {
        set(changeComposer(state, { text: "", attachments: [] }));
      }
      get().createConversation();
      return;
    }

    const targetConvId = options?.conversationId ?? state.activeConversationId;
    const conv = state.conversations.find((c) => c.id === targetConvId);
    if (!conv) return;

    // When this session is already running or waiting for approval, enqueue FIFO instead of dropping!
    if (conv.status === "running" || conv.status === "waiting_approval") {
      const queuedAt = Date.now();
      const queuedItem: QueuedPromptItem = {
        id: makeId("qmsg"),
        mode: options?.mode ?? draft.mode,
        held: state.queuedMessagesByConversation[conv.id]?.some(item => item.held),
        prompt: text,
        attachments,
        createdAt: queuedAt,
      };
      set((s) => ({
        ...(!keepComposer && changeComposer(s, {
          text: promptOverride !== undefined ? draft.text : "",
          attachments: options?.attachments ? draft.attachments : [],
        }, conv.id)),
        conversations: s.conversations.map((c) =>
          c.id === conv.id ? { ...c, lastUserInputAt: queuedAt } : c
        ),
        queuedMessagesByConversation: {
          ...s.queuedMessagesByConversation,
          [conv.id]: [...(s.queuedMessagesByConversation[conv.id] ?? []), queuedItem],
        },
      }));
      return;
    }

    if (!hasUsableModel(conv, state.agentConfig)) {
      if (conv.id === state.activeConversationId) get().openSettingsTab("providers");
      return;
    }
    const runId = makeId("run");
    cancellingConversationIds.delete(conv.id);
    const now = Date.now();
    const imageTitlePrefix = state.locale === "zh-CN" ? "[图片] " : "[Image] ";
    const fallbackAttachmentTitle =
      attachments.length > 0
        ? (attachments[0].kind === "image" ? imageTitlePrefix : "") + attachments[0].name
        : conv.title;
    const autoTitle =
      conv.messages.length === 0 && !conv.titleIsCustom
        ? (text.replace(/^\/\S+\s*/, "").slice(0, 42) || text.slice(0, 42) || fallbackAttachmentTitle.slice(0, 42))
        : conv.title;

    const userMsg: UserMessage = {
      id: makeId("msg-u"),
      role: "user",
      content: text,
      attachments,
      createdAt: now,
    };

    const assistantMsg: AssistantMessage = {
      id: makeId("msg-a"),
      role: "assistant",
      runId,
      blocks: [],
      status: "streaming",
      createdAt: now,
    };

    const resolvedModel = resolveConversationModel(conv, state.agentConfig);

    set((s) => ({
      ...(!keepComposer && changeComposer(s, {
        text: promptOverride !== undefined ? draft.text : "",
        attachments: options?.attachments ? draft.attachments : [],
      }, conv.id)),
      conversations: s.conversations.map((c) =>
        c.id === conv.id
          ? {
              ...c,
              title: autoTitle,
              updatedAt: now,
              lastUserInputAt: options?.fromQueue ? getConversationUserOrderTime(c) : now,
              status: "running",
              activeRunId: runId,
              loopRound: undefined,
              liveFocus: TRANSLATIONS[s.locale].store.initializingLoop,
              liveRetry: undefined,
              providerId: resolvedModel?.providerId ?? c.providerId,
              modelId: resolvedModel?.modelId ?? c.modelId,
              // Clear any already-completed plan from the previous turn when starting a new turn;
              // preserve only unfinished plans so the Agent can continue/update/replace/clear them.
              currentPlan: hasUnresolvedPlan(c.currentPlan) ? c.currentPlan : [],
              messages: [...c.messages, userMsg, assistantMsg],
            }
          : c
      ),
    }));

    const owningProject = state.projects.find((p) => p.id === conv.projectId);
    const resolvedWorkspacePath =
      conv.workspacePath && conv.workspacePath !== "~/zero-workspace"
        ? conv.workspacePath
        : owningProject?.path || get().workspace.path || get().defaultWorkspacePath;

    const ipcAttachments = stripAttachmentPreviewUrls(attachments);
    await electronRuntime.startRun(
      {
        runId,
        conversationId: conv.id,
        workspacePath: resolvedWorkspacePath,
        sessionTitle: autoTitle,
        prompt: text,
        mode: options?.mode ?? draft.mode,
        providerId: resolvedModel?.providerId,
        model: resolvedModel?.modelId ?? "",
        attachments: ipcAttachments,
        locale: get().locale,
      },
      (ev) => get().applyAgentEvent(ev)
    );
  },

  enqueuePrompt: (promptOverride, attachmentsOverride) => {
    void get().sendPrompt(promptOverride, { attachments: attachmentsOverride });
  },

  interjectPrompt: async (promptOverride, attachmentsOverride, options) => {
    const state = get();
    const draft = composerFor(state, options?.conversationId);
    const text = (promptOverride ?? draft.text).trim();
    const keepComposer = Boolean(options?.keepComposer);
    const attachments = attachmentsOverride
      ? [...attachmentsOverride]
      : keepComposer
        ? []
        : [...draft.attachments];
    if (!text && attachments.length === 0) return;
    if (text === "/clear") {
      if (!options?.keepComposer && promptOverride === undefined) {
        set(changeComposer(state, { text: "", attachments: [] }));
      }
      get().createConversation();
      return;
    }

    const targetConvId = options?.conversationId ?? state.activeConversationId;
    const conv = state.conversations.find((c) => c.id === targetConvId);
    if (!conv) return;

    // If session is idle, dispatch immediately as a normal turn
    if (conv.status === "idle") {
      await get().sendPrompt(promptOverride, {
        conversationId: conv.id,
        attachments: attachmentsOverride ? attachments : undefined,
        keepComposer,
        mode: options?.mode,
      });
      return;
    }
    if (/^\/compact\b/i.test(text)) {
      await get().sendPrompt(promptOverride, { ...options, attachments: attachmentsOverride });
      return;
    }

    const interjectedAt = Date.now();
    const item: QueuedPromptItem = {
      id: makeId("intj"),
      mode: options?.mode ?? draft.mode,
      prompt: text,
      attachments,
      createdAt: interjectedAt,
    };

    set((s) => ({
      ...(!keepComposer && changeComposer(s, {
        text: promptOverride !== undefined ? draft.text : "",
        attachments: attachmentsOverride ? draft.attachments : [],
      }, conv.id)),
      conversations: s.conversations.map((c) =>
        c.id === conv.id ? { ...c, lastUserInputAt: interjectedAt } : c
      ),
      pendingInterjectionsByConversation: {
        ...s.pendingInterjectionsByConversation,
        [conv.id]: [...(s.pendingInterjectionsByConversation[conv.id] ?? []), item],
      },
    }));

    let res: { ok: boolean; mode: "interjected" | "run_now" };
    try {
      res = await agentDesktopBridge.interjectSession(conv.id, {
        id: item.id,
        mode: item.mode,
        prompt: item.prompt,
        attachments: stripAttachmentPreviewUrls(item.attachments),
      });
    } catch {
      res = { ok: false, mode: "run_now" };
    }

    // If user cancelled this interjection while IPC was in flight, ensure backend removes it
    // too and NEVER execute the `run_now` fallback!
    if (cancelledInterjectionIds.has(item.id)) {
      if (res.mode === "interjected") {
        void agentDesktopBridge.cancelInterjection(conv.id, item.id);
      }
      return;
    }

    // The terminal event may already have moved this item into the queue (or
    // dispatched it). Only its current owner can perform a fallback.
    if (res.mode === "run_now") {
      const current = get();
      const pending = current.pendingInterjectionsByConversation[conv.id] ?? [];
      if (!pending.some(p => p.id === item.id)) return;
      // If the terminal event is still in flight it will move all unconsumed
      // items at once, in submission order regardless of the IPC reply order.
      if (!current.conversations.some(c => c.id === conv.id && c.status === "idle")) return;
      set({
        pendingInterjectionsByConversation: {
          ...current.pendingInterjectionsByConversation,
          [conv.id]: pending.filter(p => p.id !== item.id),
        },
        queuedMessagesByConversation: {
          ...current.queuedMessagesByConversation,
          [conv.id]: [item, ...(current.queuedMessagesByConversation[conv.id] ?? [])],
        },
      });
      if (res.ok && !current.queuedMessagesByConversation[conv.id]?.some(i => i.held)) {
        await get().dispatchNextQueuedPrompt(conv.id);
      }
    }
  },

  cancelPendingInterjection: async (conversationId, interjectionId) => {
    markInterjectionCancelled(interjectionId);
    set((s) => ({
      pendingInterjectionsByConversation: {
        ...s.pendingInterjectionsByConversation,
        [conversationId]: (s.pendingInterjectionsByConversation[conversationId] ?? []).filter(
          (i) => i.id !== interjectionId
        ),
      },
    }));
    await agentDesktopBridge.cancelInterjection(conversationId, interjectionId);
  },

  editPendingInterjection: async (conversationId, interjectionId) => {
    const list = get().pendingInterjectionsByConversation[conversationId] ?? [];
    const target = list.find((i) => i.id === interjectionId);
    markInterjectionCancelled(interjectionId);
    set((s) => {
      const remaining = (s.pendingInterjectionsByConversation[conversationId] ?? []).filter(
        (i) => i.id !== interjectionId
      );
      if (!target) {
        return {
          pendingInterjectionsByConversation: {
            ...s.pendingInterjectionsByConversation,
            [conversationId]: remaining,
          },
        };
      }
      return {
        ...restorePrompt(s, conversationId, target),
        pendingInterjectionsByConversation: {
          ...s.pendingInterjectionsByConversation,
          [conversationId]: remaining,
        },
      };
    });
    await agentDesktopBridge.cancelInterjection(conversationId, interjectionId);
  },

  promoteQueuedToInterject: async (conversationId, queuedId) => {
    const list = get().queuedMessagesByConversation[conversationId] ?? [];
    const target = list.find((item) => item.id === queuedId);
    if (!target || /^\/compact\b/i.test(target.prompt)) return;
    set((s) => ({
      queuedMessagesByConversation: {
        ...s.queuedMessagesByConversation,
        [conversationId]: (s.queuedMessagesByConversation[conversationId] ?? []).filter(
          (i) => i.id !== queuedId
        ),
      },
    }));
    await get().interjectPrompt(target.prompt, target.attachments, {
      conversationId,
      keepComposer: true,
      mode: target.mode,
    });
  },

  moveQueuedPrompt: (conversationId, queuedId, targetId) => {
    set((state) => {
      const queue = state.queuedMessagesByConversation[conversationId];
      if (!queue || queuedId === targetId) return state;
      // A run may finish and consume an item while the pointer is down.
      const from = queue.findIndex(item => item.id === queuedId);
      const to = queue.findIndex(item => item.id === targetId);
      if (from < 0 || to < 0) return state;
      const reordered = queue.slice();
      reordered.splice(from, 1);
      reordered.splice(to, 0, queue[from]);
      return {
        queuedMessagesByConversation: { ...state.queuedMessagesByConversation, [conversationId]: reordered },
      };
    });
  },

  removeQueuedPrompt: (conversationId, queuedId) => {
    set((s) => ({
      queuedMessagesByConversation: {
        ...s.queuedMessagesByConversation,
        [conversationId]: (s.queuedMessagesByConversation[conversationId] ?? []).filter(
          (i) => i.id !== queuedId
        ),
      },
    }));
  },

  editQueuedPrompt: (conversationId, queuedId) => {
    const list = get().queuedMessagesByConversation[conversationId] ?? [];
    const target = list.find((item) => item.id === queuedId);
    if (!target) return;
    set((s) => {
      return {
        ...restorePrompt(s, conversationId, target),
        queuedMessagesByConversation: {
          ...s.queuedMessagesByConversation,
          [conversationId]: (s.queuedMessagesByConversation[conversationId] ?? []).filter(
            (i) => i.id !== queuedId
          ),
        },
      };
    });
  },

  dispatchNextQueuedPrompt: async (conversationId) => {
    const switching = pendingModelUpdates.get(conversationId);
    if (switching) {
      const before = get().queuedMessagesByConversation[conversationId];
      if (!(await switching) || pendingModelUpdates.has(conversationId)) return;
      const after = get().queuedMessagesByConversation[conversationId];
      // Reordering keeps the same entries. Editing, pausing or removing them
      // must still invalidate a deferred send.
      if (after !== before) {
        const entries = new Set(before);
        if (!after || after.length !== entries.size || !after.every(item => entries.has(item))) return;
      }
    }
    const state = get();
    const conv = state.conversations.find((c) => c.id === conversationId);
    if (!conv || conv.status !== "idle") return;
    const queue = state.queuedMessagesByConversation[conversationId] ?? [];
    if (queue.length === 0) return;

    if (!hasUsableModel(conv, state.agentConfig)) {
      if (conversationId === state.activeConversationId) get().openSettingsTab("providers");
      return;
    }
    const [nextItem, ...rest] = queue;
    set((s) => ({
      queuedMessagesByConversation: {
        ...s.queuedMessagesByConversation,
        [conversationId]: setQueueHold(rest, false),
      },
    }));

    await get().sendPrompt(nextItem.prompt, {
      conversationId,
      attachments: nextItem.attachments,
      mode: nextItem.mode,
      keepComposer: true,
      fromQueue: true,
    });
  },

  cancelActiveRun: async () => {
    flushLiveDeltas?.();
    const state = get();
    const conv = state.conversations.find((c) => c.id === state.activeConversationId);
    if (!conv) return;
    const runId = conv.activeRunId;
    const activeMsgRunIds = conv.messages
      .filter(
        (m): m is AssistantMessage =>
          m.role === "assistant" &&
          (m.status === "streaming" || m.status === "waiting_approval") &&
          Boolean(m.runId)
      )
      .map((m) => m.runId);

    for (const item of state.pendingInterjectionsByConversation[conv.id] ?? []) {
      markInterjectionCancelled(item.id);
    }
    // Immediate optimistic UI cancellation FIRST via "__manual_stop__" (MUST happen BEFORE
    // `markRunCancelled(runId)`, otherwise `applyAgentEvent` drops its own `run_cancelled` event!)
    get().applyAgentEvent({
      type: "run_cancelled",
      runId: "__manual_stop__",
      conversationId: conv.id,
      timestamp: Date.now(),
    });

    // Optimistically expose the Resume snapshot right away so the Stop logo morphs straight
    // into the Continue logo without flickering to a disabled Send button while IPC settles.
    if (conv.messages.length > 0) {
      const doneSteps = (conv.currentPlan ?? []).filter((p) => p.status === "done").length;
      const planTotal = conv.currentPlan?.length ?? 0;
      set((s) => {
        const cur = s.conversations.find((c) => c.id === conv.id);
        if (!cur || cur.status !== "idle") return {};
        return {
          resumableSessions: {
            ...s.resumableSessions,
            [conv.id]: {
              id: conv.id,
              title: conv.title,
              workspacePath: conv.workspacePath,
              status: "paused",
              stopReason: "user_paused",
              canAutoResume: false,
              planProgress: planTotal > 0 ? `${doneSteps}/${planTotal}` : "none",
              updatedAt: Date.now(),
            },
          },
        };
      });
    }

    // THEN record every cancelled runId so late in-flight IPC events from the dying run are dropped
    markRunCancelled(runId);
    for (const rid of activeMsgRunIds) {
      markRunCancelled(rid);
    }

    cancellingConversationIds.add(conv.id);
    try {
      // Stop active LLM run, pending approvals, queued callbacks, and all running commands/MCP/subagents for this session
      await agentDesktopBridge.cancelSession(conv.id, runId);
      const [, resumable] = await Promise.all([
        get().refreshRunningTasks(),
        agentDesktopBridge.listResumableSessions(),
      ]);
      set((s) => {
        const activeIds = new Set(
          s.conversations.filter((c) => c.status !== "idle").map((c) => c.id)
        );
        const resMap: Record<string, ResumableSessionInfo> = {};
        for (const item of resumable) {
          if (!activeIds.has(item.id)) resMap[item.id] = item;
        }
        return { resumableSessions: resMap };
      });
    } finally {
      cancellingConversationIds.delete(conv.id);
    }
  },

  resumeActiveSession: async () => {
    const owner = get().activeConversationId;
    const switching = pendingModelUpdates.get(owner);
    if (switching && (!(await switching) || pendingModelUpdates.has(owner) ||
        get().activeConversationId !== owner)) return;
    const state = get();
    const conv = state.conversations.find((c) => c.id === state.activeConversationId);
    if (!conv || conv.status !== "idle" || !state.resumableSessions[conv.id]) return;
    if (!hasUsableModel(conv, state.agentConfig)) {
      get().openSettingsTab("providers");
      return;
    }
    if (resumingConversationIds.has(conv.id)) return;
    resumingConversationIds.add(conv.id);
    cancellingConversationIds.delete(conv.id);
    try {
      const resolvedModel = resolveConversationModel(conv, state.agentConfig);
      if (resolvedModel && (conv.providerId !== resolvedModel.providerId || conv.modelId !== resolvedModel.modelId)) {
        set((s) => ({
          conversations: s.conversations.map((c) =>
            c.id === conv.id
              ? { ...c, providerId: resolvedModel.providerId, modelId: resolvedModel.modelId }
              : c
          ),
        }));
      }
      // Resume silently from persisted snapshot — NEVER creates or sends a user chat message!
      // Events are authoritative. An immediate error or completion may arrive
      // before the IPC acknowledgement, which must never resurrect a finished run.
      // Keep a one-off /plan turn in its saved mode without changing the next draft.
      const res = await agentDesktopBridge.resumeSession(conv.id, {
        providerId: resolvedModel?.providerId,
        model: resolvedModel?.modelId,
        locale: state.locale,
      });
      if (res && !res.started) {
        const resumable = await agentDesktopBridge.listResumableSessions();
        const activeIds = new Set(
          get().conversations.filter((c) => c.status !== "idle").map((c) => c.id)
        );
        const resMap: Record<string, ResumableSessionInfo> = {};
        for (const item of resumable) {
          if (!activeIds.has(item.id)) resMap[item.id] = item;
        }
        set({ resumableSessions: resMap });
      }
    } finally {
      resumingConversationIds.delete(conv.id);
    }
  },

  cancelTask: async (taskId) => {
    await agentDesktopBridge.cancelTask(taskId);
    await get().refreshRunningTasks();
  },

  loadSubagentsForConversation: async (parentConversationId) => {
    const records = await agentDesktopBridge.listSubagentSessions(parentConversationId);
    if (!records || records.length === 0) return;
    set((state) => {
      if (!state.conversations.some((c) => c.id === parentConversationId)) return {};
      const next = { ...state.subagentsById };
      for (const r of records) {
        const existing = next[r.id];
        // A newer terminal snapshot repairs a missed IPC event. Keep
        // live diffs and approvals, which the persisted transcript does not contain.
        if (existing) {
          const existingHasContent = (existing.messages[0]?.blocks.length ?? 0) > 0;
          if (existing.status !== "running" || r.updatedAt < existing.updatedAt) continue;
          if (existingHasContent && r.status && r.status !== "running" && r.status !== "idle") {
            const restored = hydrateSubagentFromRecord(r);
            const msg = restored.messages[0];
            const cancelNote = restored.status === "cancelled" ? TRANSLATIONS[state.locale].store.cancelledByUser : undefined;
            const results = new Map(r.middleMessages.filter(m => m.role === "tool").map(m => [m.toolCallId, m]));
            const livePrefix = existing.messages[0].runId + "-tc-";
            const blocks = sanitizeFinishedBlocks(existing.messages[0].blocks.map(b => {
              if (b.kind !== "tool_call" || b.status !== "running") return b;
              const callId = b.id.startsWith(livePrefix)
                ? b.id.slice(livePrefix.length).replace(/^\d+-/, "")
                : b.id;
              const result = results.get(callId);
              return result ? { ...b, output: result.content, status: result.status ?? ("success" as const) } : b;
            }), cancelNote);
            const finalText = [...msg.blocks].reverse().find(b => b.kind === "text");
            if (finalText && !blocks.some(b => b.kind === "text" && b.content.trim() === finalText.content.trim())) {
              let index = blocks.length - 1;
              while (index >= 0 && blocks[index].kind !== "text") index--;
              const last = blocks[index];
              if (last?.kind === "text" && finalText.content.startsWith(last.content)) {
                blocks[index] = { ...last, content: finalText.content };
              } else {
                blocks.push(finalText);
              }
            }
            next[r.id] = { ...restored, messages: [{ ...msg, blocks }] };
            continue;
          }
          if (existingHasContent || (r.status === "running" && r.updatedAt === existing.updatedAt)) continue;
        }
        next[r.id] = hydrateSubagentFromRecord(r);
      }
      return { subagentsById: next };
    });
  },

  openSubagentInSidePane: (subagentId) => {
    set((s) => {
      const sub = s.subagentsById[subagentId];
      return {
        ...upsertSidePaneTab(
          s.sidePaneTabs,
          s.activeSidePaneTabId,
          s.sidePaneWidth,
          "subagents",
          {
            subagentId,
            title: sub?.title,
          }
        ),
        activeSubagentId: subagentId,
      };
    });
    const convId = get().activeConversationId;
    if (!get().subagentsById[subagentId] && convId) {
      void get().loadSubagentsForConversation(convId);
    }
  },

  selectSubagent: (subagentId) => {
    set((s) => {
      const sub = s.subagentsById[subagentId];
      // Also update the active `subagents` tab's pinned subagentId/title so the switcher strip responds immediately
      const nextTabs = s.sidePaneTabs.map((tb) =>
        tb.id === s.activeSidePaneTabId && tb.kind === "subagents"
          ? { ...tb, subagentId, title: sub?.title || tb.title }
          : tb
      );
      return {
        activeSubagentId: subagentId,
        sidePaneTabs: nextTabs,
      };
    });
  },

  stopSubagent: async (subagentId) => {
    flushLiveDeltas?.();
    const sub = get().subagentsById[subagentId];
    if (!sub || sub.status !== "running") return;
    // Optimistically stop the subagent UI immediately so Stop responds without waiting on IPC
    set((state) => {
      const cur = state.subagentsById[subagentId];
      if (!cur) return {};
      const cancelNote = TRANSLATIONS[state.locale].store.cancelledByUser;
      return {
        subagentsById: {
          ...state.subagentsById,
          [subagentId]: {
            ...cur,
            status: "cancelled",
            liveFocus: undefined, liveRetry: undefined,
            updatedAt: Date.now(),
            messages: cur.messages.map((m) => ({
              ...m,
              status:
                m.status === "streaming" || m.status === "waiting_approval"
                  ? "cancelled"
                  : m.status,
              blocks: sanitizeFinishedBlocks(m.blocks, cancelNote),
            })),
          },
        },
      };
    });
    if (sub?.taskId) {
      await agentDesktopBridge.cancelTask(sub.taskId);
    }
    await agentDesktopBridge.cancelSession(subagentId);
    await get().refreshRunningTasks();
  },

  resolveApproval: async (conversationId, runId, approvalId, decision) => {
    // Wait for the main process to resolve the matching approval exactly once.
    await electronRuntime.resolveApproval(runId, conversationId, approvalId, decision);
  },

  applyAgentEvent: (input, replaying = false) => {
    let shouldAutoDequeueConvId: string | null = null;
    const reduceEvent = (state: AppState, event: AgentEvent): Partial<AppState> => {
      const nextTrace = [event, ...state.eventTrace].slice(0, 250);
      // The agent keeps the full protocol history. A plan edit updates the
      // dock through steps_updated and needs no second tool card in chat.
      if (event.type === "tool_started" && event.name === "plan") return { eventTrace: nextTrace };
      let nextArtifacts = state.artifacts;
      // Documents belong to the root session. Creating one never replaces the open preview.
      const recordArtifact = (
        e: Extract<AgentEvent, { type: "artifact_upserted" }>,
        conversationId: string,
        msg: AssistantMessage,
        sourceLabel?: string
      ): AssistantMessage => {
        const doc: ArtifactDocument = {
          id: e.id,
          conversationId,
          sourceLabel,
          title: e.title,
          kind: e.kind,
          summary: e.summary,
          content: e.content,
          updatedAt: e.timestamp,
          requestFeedback: e.requestFeedback,
          feedbackStatus: e.requestFeedback ? "pending" : undefined,
        };
        nextArtifacts = { ...nextArtifacts, [doc.id]: doc };
        const ref: AssistantBlock = {
          kind: "artifact_ref",
          id: `art-ref-${doc.id}`,
          artifactId: doc.id,
          title: doc.title,
          artifactKind: doc.kind,
          summary: doc.summary,
        };
        const blocks = msg.blocks.some((b) => b.id === ref.id)
          ? msg.blocks.map((b) => (b.id === ref.id ? ref : b))
          : [...msg.blocks, ref];
        return { ...msg, blocks };
      };
      let nextSidePaneOpen = state.sidePaneOpen;
      let nextSidePaneTab = state.sidePaneTab;
      let nextSidePaneTabs = state.sidePaneTabs;
      let nextActiveSidePaneTabId = state.activeSidePaneTabId;
      let nextSidePaneWidth = state.sidePaneWidth;
      let nextDiffsByConv = state.diffsByConversation;
      let nextContextByConv = state.contextByConversation;
      let nextQueuedMessages = state.queuedMessagesByConversation;
      let nextPendingInterjections = state.pendingInterjectionsByConversation;
      let nextResumableSessions = state.resumableSessions;

      if (event.type === "context_updated") {
        if (state.conversations.some(c => c.id === event.conversationId && c.activeRunId === event.runId)) {
          // A completion or replay can carry the budget from before a
          // settings change. Keep the measurement, show the live trigger.
          nextContextByConv = syncContextWindowOnBreakdowns(
            state.conversations,
            state.agentConfig,
            { ...nextContextByConv, [event.conversationId]: event.breakdown }
          );
        }
      }

      // Route ALL subagent events exclusively into `subagentsById` (live chat-like view in Right Side Pane!)
      if (event.type === "subagent_spawned" || event.isSubagentEvent) {
        const subId = event.subagentSessionId || event.conversationId;
        const existing = state.subagentsById[subId];
        const parentId = event.subagentParentId || existing?.parentConversationId || event.parentConversationId || "";
        const rootConvId = resolveRootConversationId(parentId, state.subagentsById);
        // Drop late events for deleted parent conversations so zombie subagents/diffs never resurrect
        if (rootConvId && !state.conversations.some((c) => c.id === rootConvId)) {
          return { eventTrace: nextTrace };
        }
        // Ignore late streaming/tool/approval deltas for subagents that already terminated
        const isSubTerminal = existing && existing.status !== "running";
        if (isSubTerminal || (existing && event.type === "subagent_spawned" && existing.taskId === event.taskId)) {
          return { eventTrace: nextTrace };
        }

        const ensureSub = (): SubagentViewState =>
          existing ?? {
            id: subId,
            parentConversationId: parentId,
            title: event.subagentTitle || subId,
            task: "",
            status: "running",
            plan: [],
            messages: [
              {
                id: `sub-msg-${subId}`,
                role: "assistant",
                runId: event.runId,
                blocks: [],
                status: "streaming",
                createdAt: event.timestamp,
              },
            ],
            startedAt: event.timestamp,
            updatedAt: event.timestamp,
          };

        const sub = ensureSub();
        const ensureMsg = (): AssistantMessage =>
          sub.messages[0] ?? {
            id: `sub-msg-${subId}`,
            role: "assistant",
            runId: event.runId,
            blocks: [],
            status: "streaming",
            createdAt: event.timestamp,
          };

        let nextSub: SubagentViewState = { ...sub, updatedAt: event.timestamp };
        const msg = ensureMsg();

        switch (event.type) {
          case "subagent_spawned":
            nextSub = {
              id: subId,
              parentConversationId: parentId,
              taskId: event.taskId,
              title: event.title,
              task: event.task,
              hardConstraints: event.hardConstraints,
              allowedTools: event.allowedTools,
              skillDomains: event.skillDomains,
              status: "running",
              plan: event.initialPlan || [],
              messages: [
                {
                  id: `sub-msg-${subId}`,
                  role: "assistant",
                  runId: event.runId,
                  blocks: [],
                  status: "streaming",
                  createdAt: event.timestamp,
                },
              ],
              startedAt: event.timestamp,
              updatedAt: event.timestamp,
            };
            break;

          case "run_started":
            if (msg.status === "waiting_approval") return { eventTrace: nextTrace };
            nextSub = { ...nextSub, status: "running", liveRetry: undefined, messages: [{ ...msg, status: "streaming" }] };
            break;

          case "focus_updated":
            nextSub = { ...nextSub, liveFocus: event.focus, liveRetry: event.retry };
            break;

          case "thinking_delta":
            nextSub = {
              ...nextSub,
              messages: [
                {
                  ...msg,
                  blocks: upsertBlock(
                    msg.blocks,
                    event.blockId,
                    (b) =>
                      b.kind === "thinking"
                        ? { ...b, content: b.content + event.delta, streaming: true }
                        : b,
                    () => ({
                      kind: "thinking",
                      id: event.blockId,
                      content: event.delta,
                      streaming: true,
                    })
                  ),
                },
              ],
            };
            break;

          case "thinking_done":
            nextSub = {
              ...nextSub,
              messages: [
                {
                  ...msg,
                  blocks: msg.blocks.map((b) =>
                    b.kind === "thinking" && b.id === event.blockId
                      ? { ...b, streaming: false, durationMs: event.durationMs }
                      : b
                  ),
                },
              ],
            };
            break;

          case "steps_updated":
            nextSub = { ...nextSub, plan: event.steps };
            break;

          case "tool_started":
            nextSub = {
              ...nextSub,
              messages: [
                {
                  ...msg,
                  interruptedText: undefined,
                  blocks: upsertBlock(
                    msg.blocks,
                    event.toolCallId,
                    (b) => b,
                    () => ({
                      kind: "tool_call",
                      id: event.toolCallId,
                      name: event.name,
                      category: event.category,
                      summary: event.summary,
                      input: event.input,
                      status: "running",
                      startedAt: event.timestamp,
                    })
                  ),
                },
              ],
            };
            break;

          case "tool_output_delta":
            nextSub = {
              ...nextSub,
              messages: [
                {
                  ...msg,
                  blocks: upsertBlock(msg.blocks, event.toolCallId, b =>
                    b.kind === "tool_call" ? { ...b, output: event.output } : b
                  ),
                },
              ],
            };
            break;

          case "artifact_upserted":
            if (rootConvId && !cancelledRunIds.has(event.runId)) {
              nextSub = { ...nextSub, messages: [recordArtifact(event, rootConvId, msg, sub.title)] };
            }
            break;

          case "tool_completed":
            if (event.diff && rootConvId) {
              const existingDiffs = nextDiffsByConv[rootConvId] ?? [];
              const filtered = existingDiffs.filter(
                (d) => d.filePath !== event.diff!.filePath
              );
              nextDiffsByConv = {
                ...nextDiffsByConv,
                [rootConvId]: [event.diff, ...filtered],
              };
            }
            nextSub = {
              ...nextSub,
              messages: [
                {
                  ...msg,
                  blocks: msg.blocks.map((b) =>
                    b.kind === "tool_call" && b.id === event.toolCallId
                      ? {
                          ...b,
                          status: event.status,
                          summary: event.summary || b.summary,
                          output: event.output,
                          durationMs: event.durationMs,
                          diff: event.diff,
                        }
                      : b
                  ),
                },
              ],
            };
            break;

          case "callback_received": {
            const cbBlock = callbackBlock(event.callback);
            if (hasCallback(msg.blocks, cbBlock)) return { eventTrace: nextTrace };
            nextSub = { ...nextSub, messages: [{ ...msg, blocks: [...msg.blocks, cbBlock] }] };
            break;
          }

          case "approval_requested":
            nextSub = {
              ...nextSub,
              messages: [
                {
                  ...msg,
                  status: "waiting_approval",
                  blocks: upsertBlock(
                    msg.blocks,
                    event.approvalId,
                    (b) => b.kind === "approval" ? { ...b, status: "pending" } : b,
                    () => ({
                      kind: "approval",
                      id: event.approvalId,
                      runId: event.runId,
                      title: event.title,
                      description: event.description,
                      command: event.command,
                      risk: event.risk,
                      status: "pending",
                    })
                  ),
                },
              ],
            };
            if (rootConvId === state.activeConversationId) {
              const tabRes = upsertSidePaneTab(
                nextSidePaneTabs,
                nextActiveSidePaneTabId,
                nextSidePaneWidth,
                "subagents",
                { subagentId: subId, title: nextSub.title }
              );
              nextSidePaneOpen = tabRes.sidePaneOpen;
              nextSidePaneTab = tabRes.sidePaneTab;
              nextSidePaneTabs = tabRes.sidePaneTabs;
              nextActiveSidePaneTabId = tabRes.activeSidePaneTabId;
              nextSidePaneWidth = tabRes.sidePaneWidth;
            }
            break;

          case "approval_resolved": {
            const nextSubBlocks = msg.blocks.map((b) =>
              b.kind === "approval" && b.id === event.approvalId
                ? { ...b, status: event.decision }
                : b
            );
            const stillWaitingSub = nextSubBlocks.some(
              (b) => b.kind === "approval" && b.status === "pending"
            );
            nextSub = {
              ...nextSub,
              messages: [
                {
                  ...msg,
                  status: stillWaitingSub
                    ? "waiting_approval"
                    : msg.status === "waiting_approval"
                      ? "streaming"
                      : msg.status,
                  blocks: nextSubBlocks,
                },
              ],
            };
            break;
          }

          case "text_delta":
            nextSub = {
              ...nextSub,
              messages: [
                {
                  ...msg,
                  interruptedText: undefined,
                  blocks: upsertBlock(
                    msg.blocks,
                    event.blockId,
                    (b) => (b.kind === "text" ? { ...b, content: b.content + event.delta } : b),
                    () => ({ kind: "text", id: event.blockId, content: event.delta })
                  ),
                },
              ],
            };
            break;

          case "block_reset":
            nextSub = {
              ...nextSub,
              messages: [retractBlock(msg, event.blockId)],
            };
            break;

          case "run_completed":
            nextSub = {
              ...nextSub,
              status: "completed",
              liveFocus: undefined, liveRetry: undefined,
              messages: [
                {
                  ...msg,
                  interruptedText: undefined,
                  status: "done",
                  blocks: sanitizeFinishedBlocks(msg.blocks),
                },
              ],
            };
            break;

          case "run_cancelled":
            nextSub = {
              ...nextSub,
              status: "cancelled",
              liveFocus: undefined, liveRetry: undefined,
              messages: [
                {
                  ...msg,
                  status: "cancelled",
                  blocks: sanitizeFinishedBlocks(
                    msg.blocks,
                    TRANSLATIONS[state.locale].store.cancelledByUser
                  ),
                },
              ],
            };
            break;

          case "run_error":
            nextSub = {
              ...nextSub,
              status: "failed",
              liveFocus: undefined, liveRetry: undefined,
              messages: [
                {
                  ...msg,
                  status: "error",
                  errorMessage: event.message,
                  blocks: sanitizeFinishedBlocks(msg.blocks),
                },
              ],
            };
            break;

          default:
            break;
        }

        const nextActiveSubId =
          event.type === "approval_requested" && rootConvId === state.activeConversationId
            ? subId
            : event.type === "subagent_spawned" &&
                rootConvId === state.activeConversationId &&
                !state.activeSubagentId
              ? subId
              : state.activeSubagentId;

        return {
          artifacts: nextArtifacts,
          subagentsById: { ...state.subagentsById, [subId]: nextSub },
          activeSubagentId: nextActiveSubId,
          sidePaneOpen: nextSidePaneOpen,
          sidePaneTab: nextSidePaneTab,
          sidePaneTabs: nextSidePaneTabs,
          activeSidePaneTabId: nextActiveSidePaneTabId,
          sidePaneWidth: nextSidePaneWidth,
          browserFullView:
            event.type === "approval_requested" && rootConvId === state.activeConversationId
              ? false
              : state.browserFullView,
          diffsByConversation: nextDiffsByConv,
          contextByConversation: nextContextByConv,
          eventTrace: nextTrace,
        };
      }

      // Drop late in-flight IPC events from any run already cancelled by the user
      if (event.runId !== "__manual_stop__" && cancelledRunIds.has(event.runId)) {
        return { eventTrace: nextTrace };
      }

      let nextBrowserFullView = state.browserFullView;
      let lastTaskEnd = state.lastTaskEnd;
      const nextConversations = state.conversations.map((conv) => {
        if (conv.id !== event.conversationId) return conv;

        const returnPendingToQueue = () => {
          const pending = nextPendingInterjections[conv.id];
          if (!pending?.length) return;
          nextPendingInterjections = { ...nextPendingInterjections, [conv.id]: [] };
          nextQueuedMessages = {
            ...nextQueuedMessages,
            [conv.id]: [...pending, ...(nextQueuedMessages[conv.id] ?? [])],
          };
        };
        const holdQueue = (held: boolean) => {
          const items = nextQueuedMessages[conv.id];
          if (!items?.length) return;
          nextQueuedMessages = { ...nextQueuedMessages, [conv.id]: setQueueHold(items, held) };
        };
        const isManualStop = event.runId === "__manual_stop__";
        // Strict active-run match: once Stop clears `conv.activeRunId`, late in-flight IPC events
        // from the dying run CANNOT bypass this guard!
        const isStaleRunEvent =
          !isManualStop && (!conv.activeRunId || conv.activeRunId !== event.runId);

        if (event.type === "run_started") {
          if (conv.activeRunId === event.runId && conv.status === "waiting_approval") return conv;
          if (cancellingConversationIds.has(conv.id)) {
            markRunCancelled(event.runId);
            return conv;
          }
          // A reload can see the old callback controller while its submitted
          // turn is already saved locally. Rebind it instead of starting a
          // second assistant bubble or dropping the adopted turn as stale.
          if (event.adoptedFromRunId && conv.activeRunId === event.adoptedFromRunId) {
            const previous = conv.messages.find((m): m is AssistantMessage =>
              m.role === "assistant" && m.runId === event.adoptedFromRunId);
            const submitted = conv.messages.find((m): m is AssistantMessage =>
              m.role === "assistant" && m.runId === event.runId);
            const messages = conv.messages
              .filter(m => !submitted || m !== previous)
              .map(m => m === (submitted ?? previous) && m.role === "assistant"
                ? {
                    ...m,
                    status: "streaming" as const,
                    errorMessage: undefined,
                    runId: event.runId,
                    blocks: submitted && previous ? [...submitted.blocks, ...previous.blocks] : m.blocks,
                  }
                : m);
            return {
              ...conv, messages, status: "running" as const, activeRunId: event.runId,
              updatedAt: event.timestamp, liveFocus: undefined, liveRetry: undefined,
            };
          }
          if (conv.messages.some(m => m.role === "assistant" && m.runId === event.runId &&
              m.status !== "streaming" && m.status !== "waiting_approval")) return conv;
          // Never let a stale run_started clobber a different active run on this conversation
          if (conv.activeRunId && conv.activeRunId !== event.runId) {
            return conv;
          }
        }

        const hasAssistantForRun = event.type === "run_started" && conv.messages.some(
          (m) => m.role === "assistant" && m.runId === event.runId
        );
        let baseMessages = conv.messages;
        if (event.type === "run_started" && !hasAssistantForRun) {
          const lastMsg = conv.messages[conv.messages.length - 1];
          // A maintenance result is a separate turn, never part of the resumed answer.
          const prior = conv.messages[conv.messages.length - 2];
          const afterCompact = prior?.role === "user" && /^\/compact\b/i.test(prior.content);
          const callbackTurn = joinCallbackNotes(conv.messages, event.runId);
          if (callbackTurn) {
            baseMessages = callbackTurn;
          } else if (event.isResume && lastMsg?.role === "assistant" && !afterCompact) {
            baseMessages = conv.messages.map((m, idx) =>
              idx === conv.messages.length - 1 && m.role === "assistant"
                ? {
                    ...m,
                    runId: event.runId,
                    status: "streaming" as const,
                    interruptedText: undefined,
                    modelFailure: undefined,
                    errorMessage: undefined,
                  }
                : m
            );
          } else {
            baseMessages = [
              ...conv.messages,
              {
                id: makeId("msg-cb-a"),
                role: "assistant" as const,
                runId: event.runId,
                blocks: [],
                status: "streaming" as const,
                createdAt: event.timestamp,
              },
            ];
          }
        }

        const updateAssistant = (
          updater: (msg: AssistantMessage) => AssistantMessage,
          activeOnly = false
        ) =>
          baseMessages.map((m) => {
            if (m.role !== "assistant" || m.runId !== event.runId) return m;
            if (activeOnly && m.status !== "streaming" && m.status !== "waiting_approval") {
              return m;
            }
            return updater(m);
          });

        const isActiveMsg = (m: Conversation["messages"][number]): m is AssistantMessage =>
          m.role === "assistant" && (m.status === "streaming" || m.status === "waiting_approval");

        switch (event.type) {
          case "run_started":
            if (event.resumeReason === "user_resume") holdQueue(false);
            if (nextResumableSessions[conv.id]) {
              const copy = { ...nextResumableSessions };
              delete copy[conv.id];
              nextResumableSessions = copy;
            }
            return {
              ...conv,
              status: "running" as const,
              activeRunId: event.runId,
              loopRound: conv.activeRunId === event.runId ? conv.loopRound : undefined,
              liveRetry: undefined,
              messages: baseMessages,
              updatedAt: event.timestamp,
            };

          case "context_updated":
            // Final measurements and manual compaction do not start a loop step.
            if (isStaleRunEvent || !event.loopRound || event.loopRound <= (conv.loopRound ?? 0)) return conv;
            return { ...conv, loopRound: event.loopRound };

          case "callback_received": {
            const cbBlock = callbackBlock(event.callback);
            const ids = callbackKeys(cbBlock);
            if (conv.historyPages?.some(page => page.callbackIds?.some(key => ids.includes(key))) ||
                baseMessages.some(m => m.role === "assistant" && hasCallback(m.blocks, cbBlock))) {
              return conv;
            }
            // If an assistant turn is currently streaming/waiting_approval, append chronologically INSIDE it
            const streamingIdx = baseMessages.findIndex(isActiveMsg);
            if (streamingIdx !== -1) {
              return {
                ...conv,
                updatedAt: event.timestamp,
                messages: baseMessages.map((m, i) =>
                  i === streamingIdx && m.role === "assistant"
                    ? {
                        ...m,
                        blocks: [...m.blocks, cbBlock],
                      }
                    : m
                ),
              };
            }
            const cbMsg: AssistantMessage = {
              id: makeId("msg-cb-note"),
              role: "assistant",
              runId: event.runId,
              status: "done",
              createdAt: event.timestamp,
              blocks: [cbBlock],
            };
            return {
              ...conv,
              messages: [...baseMessages, cbMsg],
              updatedAt: event.timestamp,
            };
          }

          case "focus_updated":
            if (isStaleRunEvent) return conv;
            return { ...conv, liveFocus: event.focus, liveRetry: event.retry, updatedAt: event.timestamp };

          case "thinking_delta":
            if (isStaleRunEvent) return conv;
            return {
              ...conv,
              updatedAt: event.timestamp,
              messages: updateAssistant(
                (msg) => ({
                  ...msg,
                  blocks: upsertBlock(
                    msg.blocks,
                    event.blockId,
                    (b) =>
                      b.kind === "thinking"
                        ? { ...b, content: b.content + event.delta, streaming: true }
                        : b,
                    () => ({
                      kind: "thinking",
                      id: event.blockId,
                      content: event.delta,
                      streaming: true,
                    })
                  ),
                }),
                true
              ),
            };

          case "thinking_done":
            if (isStaleRunEvent) return conv;
            return {
              ...conv,
              messages: updateAssistant((msg) => ({
                ...msg,
                blocks: msg.blocks.map((b) =>
                  b.kind === "thinking" && b.id === event.blockId
                    ? { ...b, streaming: false, durationMs: event.durationMs }
                    : b
                ),
              })),
            };

          case "steps_updated":
            if (isStaleRunEvent) return conv;
            return { ...conv, currentPlan: event.steps };

          case "tool_started":
            if (isStaleRunEvent) return conv;
            return {
              ...conv,
              messages: updateAssistant(
                (msg) => ({
                  ...msg,
                  interruptedText: undefined,
                  blocks: upsertBlock(
                    msg.blocks,
                    event.toolCallId,
                    (b) => b,
                    () => ({
                      kind: "tool_call",
                      id: event.toolCallId,
                      name: event.name,
                      category: event.category,
                      summary: event.summary,
                      input: event.input,
                      status: "running",
                      startedAt: event.timestamp,
                    })
                  ),
                }),
                true
              ),
            };

          case "tool_output_delta":
            if (isStaleRunEvent) return conv;
            return {
              ...conv,
              updatedAt: event.timestamp,
              messages: updateAssistant(
                (msg) => ({
                  ...msg,
                  blocks: upsertBlock(msg.blocks, event.toolCallId, b =>
                    b.kind === "tool_call" ? { ...b, output: event.output } : b
                  ),
                }),
                true
              ),
            };

          case "tool_completed":
            if (isStaleRunEvent) return conv;
            if (event.diff) {
              const existingDiffs = nextDiffsByConv[conv.id] ?? [];
              const filtered = existingDiffs.filter(
                (d) => d.filePath !== event.diff!.filePath
              );
              nextDiffsByConv = {
                ...nextDiffsByConv,
                [conv.id]: [event.diff, ...filtered],
              };
            }
            return {
              ...conv,
              messages: updateAssistant((msg) => ({
                ...msg,
                blocks: msg.blocks.map((b) =>
                  b.kind === "tool_call" && b.id === event.toolCallId
                    ? {
                        ...b,
                        status: event.status,
                        summary: event.summary || b.summary,
                        output: event.output,
                        durationMs: event.durationMs,
                        diff: event.diff,
                      }
                    : b
                ),
              })),
            };

          case "approval_requested":
            if (isStaleRunEvent) return conv;
            return {
              ...conv,
              status: "waiting_approval" as const,
              messages: updateAssistant((msg) => ({
                ...msg,
                status: "waiting_approval",
                blocks: upsertBlock(
                  msg.blocks,
                  event.approvalId,
                  (b) => b.kind === "approval" ? { ...b, status: "pending" } : b,
                  () => ({
                    kind: "approval",
                    id: event.approvalId,
                    runId: event.runId,
                    title: event.title,
                    description: event.description,
                    command: event.command,
                    risk: event.risk,
                    status: "pending",
                  })
                ),
              })),
            };

          case "approval_resolved": {
            if (isStaleRunEvent) return conv;
            let anyStillPending = false;
            const nextMsgs = updateAssistant((msg) => {
              const nextBlocks = msg.blocks.map((b) =>
                b.kind === "approval" && b.id === event.approvalId
                  ? { ...b, status: event.decision }
                  : b
              );
              const stillPending = nextBlocks.some(
                (b) => b.kind === "approval" && b.status === "pending"
              );
              if (stillPending) anyStillPending = true;
              return {
                ...msg,
                status: stillPending
                  ? "waiting_approval"
                  : msg.status === "waiting_approval"
                    ? "streaming"
                    : msg.status,
                blocks: nextBlocks,
              };
            });
            return {
              ...conv,
              status: anyStillPending
                ? ("waiting_approval" as const)
                : conv.status === "waiting_approval"
                  ? ("running" as const)
                  : conv.status,
              messages: nextMsgs,
            };
          }

          case "artifact_upserted": {
            if (isStaleRunEvent) return conv;
            return {
              ...conv,
              messages: updateAssistant((msg) => recordArtifact(event, conv.id, msg)),
            };
          }

          case "text_delta":
            if (isStaleRunEvent) return conv;
            return {
              ...conv,
              updatedAt: event.timestamp,
              messages: updateAssistant(
                (msg) => ({
                  ...msg,
                  interruptedText: undefined,
                  blocks: upsertBlock(
                    msg.blocks,
                    event.blockId,
                    (b) =>
                      b.kind === "text" ? { ...b, content: b.content + event.delta } : b,
                    () => ({
                      kind: "text",
                      id: event.blockId,
                      content: event.delta,
                    })
                  ),
                }),
                true
              ),
            };

          case "block_reset":
            if (isStaleRunEvent) return conv;
            return {
              ...conv,
              updatedAt: event.timestamp,
              messages: updateAssistant(msg => retractBlock(msg, event.blockId), true),
            };

          case "interjection_absorbed": {
            if (isStaleRunEvent) return conv;
            const curPending = nextPendingInterjections[conv.id];
            const absorbedPendingItem = curPending?.find(
              (item) => item.id === event.interjectionId
            );
            const previewUrlByPath = new Map<string, string>();
            for (const att of absorbedPendingItem?.attachments ?? []) {
              if (att.previewDataUrl) previewUrlByPath.set(att.path, att.previewDataUrl);
            }
            if (curPending && curPending.length > 0) {
              nextPendingInterjections = {
                ...nextPendingInterjections,
                [conv.id]: curPending.filter((item) => item.id !== event.interjectionId),
              };
            }
            const curQueued = nextQueuedMessages[conv.id];
            if (curQueued && curQueued.some((item) => item.id === event.interjectionId)) {
              nextQueuedMessages = {
                ...nextQueuedMessages,
                [conv.id]: curQueued.filter((item) => item.id !== event.interjectionId),
              };
            }

            // Freeze previous active assistant bubble chronologically; drop empty ghost bubbles on rapid consecutive interjections
            const frozenMessages = baseMessages
              .filter((m) => !(isActiveMsg(m) && m.blocks.length === 0))
              .map((m) =>
                isActiveMsg(m)
                  ? {
                      ...m,
                      status: "done" as const,
                      blocks: sanitizeFinishedBlocks(m.blocks),
                    }
                  : m
              );

            const interjectedUserMsg: UserMessage = {
              id: makeId("msg-u-int"),
              role: "user",
              content: event.prompt,
              attachments: (event.attachments || []).map((a) => {
                const cachedPreview = previewUrlByPath.get(a.path);
                return {
                  id: a.id || makeId("att"),
                  name: a.name,
                  path: a.path,
                  kind: a.kind === "folder" || a.kind === "image" ? a.kind : "file",
                  ...(a.mimeType ? { mimeType: a.mimeType } : {}),
                  ...(cachedPreview ? { previewDataUrl: cachedPreview } : {}),
                };
              }),
              createdAt: event.timestamp,
              interjected: true,
            };

            const continuationAssistantMsg: AssistantMessage = {
              id: makeId("msg-a-int"),
              role: "assistant",
              runId: event.continuationRunId,
              blocks: [],
              status: "streaming",
              createdAt: event.timestamp,
            };

            return {
              ...conv,
              status: "running" as const,
              activeRunId: event.continuationRunId,
              liveFocus: undefined, liveRetry: undefined,
              updatedAt: event.timestamp,
              messages: [...frozenMessages, interjectedUserMsg, continuationAssistantMsg],
            };
          }

          case "run_completed": {
            if (isStaleRunEvent) return conv;
            if (nextResumableSessions[conv.id]) {
              const copy = { ...nextResumableSessions };
              delete copy[conv.id];
              nextResumableSessions = copy;
            }
            returnPendingToQueue();
            if (nextQueuedMessages[conv.id]?.length && !nextQueuedMessages[conv.id].some(i => i.held)) {
              shouldAutoDequeueConvId = conv.id;
            }
            const hasMatchingMsg = baseMessages.some(
              (m) => m.role === "assistant" && m.runId === event.runId
            );
            const finalizeMsg = (msg: AssistantMessage): AssistantMessage => ({
              ...msg,
              interruptedText: undefined,
              status: "done",
              blocks: sanitizeFinishedBlocks(msg.blocks),
            });
            const keepUnfinishedPlan = hasUnresolvedPlan(conv.currentPlan);
            lastTaskEnd = {
              conversationId: conv.id,
              runId: event.runId,
              notify: !replaying && !!event.completedResponse && !keepUnfinishedPlan &&
                !nextQueuedMessages[conv.id]?.length,
            };
            return {
              ...conv,
              status: "idle" as const,
              liveFocus: undefined, liveRetry: undefined,
              activeRunId: undefined,
              currentPlan: keepUnfinishedPlan ? conv.currentPlan : [],
              updatedAt: event.timestamp,
              messages: hasMatchingMsg
                ? updateAssistant(finalizeMsg)
                : baseMessages.map((m) => (isActiveMsg(m) ? finalizeMsg(m) : m)),
            };
          }

          case "run_cancelled": {
            if (isStaleRunEvent) return conv;
            lastTaskEnd = { conversationId: conv.id, runId: event.runId, notify: false };
            markRunCancelled(event.runId);
            returnPendingToQueue();
            holdQueue(true);
            const hasMatchingMsg = baseMessages.some(
              (m) => m.role === "assistant" && m.runId === event.runId
            );
            const cancelNote = TRANSLATIONS[state.locale].store.cancelledByUser;
            const cleanBlocks = (msg: AssistantMessage): AssistantMessage => ({
              ...msg,
              status:
                msg.status === "streaming" || msg.status === "waiting_approval"
                  ? "cancelled"
                  : msg.status,
              blocks: sanitizeFinishedBlocks(msg.blocks, cancelNote),
            });
            return {
              ...conv,
              status: "idle" as const,
              liveFocus: undefined, liveRetry: undefined,
              activeRunId: undefined,
              updatedAt: event.timestamp,
              messages: hasMatchingMsg
                ? updateAssistant(cleanBlocks)
                : baseMessages.map((m) => (isActiveMsg(m) ? cleanBlocks(m) : m)),
            };
          }

          case "run_error": {
            // Allow `run_error` for a pre-start resume error (no `activeRunId` yet) only if the run
            // was NOT cancelled and doesn't target an already-cancelled/done message.
            const matchingMsg = baseMessages.find(
              (m): m is AssistantMessage => m.role === "assistant" && m.runId === event.runId
            );
            if (conv.activeRunId && conv.activeRunId !== event.runId) return conv;
            if (matchingMsg && matchingMsg.status !== "streaming" && matchingMsg.status !== "waiting_approval") {
              return conv;
            }
            lastTaskEnd = { conversationId: conv.id, runId: event.runId, notify: false };
            returnPendingToQueue();
            holdQueue(true);
            const hasMatchingMsg = Boolean(matchingMsg);
            const hasAnyActiveMsg = baseMessages.some(isActiveMsg);
            const failMsg = (msg: AssistantMessage): AssistantMessage => ({
              ...msg,
              status: "error",
              errorMessage: event.message,
              modelFailure: event.modelFailure,
              blocks: sanitizeFinishedBlocks(msg.blocks),
            });
            const nextMsgs = hasMatchingMsg
              ? updateAssistant(failMsg, true)
              : hasAnyActiveMsg
                ? baseMessages.map((m) => (isActiveMsg(m) ? failMsg(m) : m))
                : [
                    ...baseMessages,
                    {
                      id: makeId("msg-err"),
                      role: "assistant" as const,
                      runId: event.runId,
                      blocks: [],
                      status: "error" as const,
                      errorMessage: event.message,
                      modelFailure: event.modelFailure,
                      createdAt: event.timestamp,
                    },
                  ];
            return {
              ...conv,
              status: "idle" as const,
              liveFocus: undefined, liveRetry: undefined,
              activeRunId: undefined,
              updatedAt: event.timestamp,
              messages: nextMsgs,
            };
          }

          default:
            return conv;
        }
      });

      return {
        conversations: nextConversations,
        lastTaskEnd,
        artifacts: nextArtifacts,
        sidePaneOpen: nextSidePaneOpen,
        sidePaneTab: nextSidePaneTab,
        sidePaneTabs: nextSidePaneTabs,
        activeSidePaneTabId: nextActiveSidePaneTabId,
        sidePaneWidth: nextSidePaneWidth,
        browserFullView: nextBrowserFullView,
        diffsByConversation: nextDiffsByConv,
        contextByConversation: nextContextByConv,
        queuedMessagesByConversation: nextQueuedMessages,
        pendingInterjectionsByConversation: nextPendingInterjections,
        resumableSessions: nextResumableSessions,
        eventTrace: nextTrace,
      };
    };

    set(state => {
      if (!Array.isArray(input)) return reduceEvent(state, input);
      const next = { ...state };
      for (const delta of input) Object.assign(next, reduceEvent(next, delta));
      return next;
    });

    if (shouldAutoDequeueConvId) {
      const convIdToDequeue = shouldAutoDequeueConvId;
      queueMicrotask(() => {
        // A callback run may have already failed or been stopped during
        // replay, after the previous completion scheduled this microtask.
        if (get().queuedMessagesByConversation[convIdToDequeue]?.some(item => item.held)) return;
        void get().dispatchNextQueuedPrompt(convIdToDequeue);
      });
    }
  },

  clearEventTrace: () => set({ eventTrace: [] }),
}));

let startupHistoryKeys: string[] | undefined;

function hydrateWorkspace() {
  const saved = loadPersistedWorkspace(initialDefaultPath, initialLocale);
  if (workspaceOnDisk && !workspaceLoadFailed) startupHistoryKeys = retainedHistoryKeys(saved.conversations);
  const project = projectForChat(saved.projects, saved.activeProjectId, initialDefaultPath);
  useAppStore.setState({
    workspaceLoadFailed,
    theme: saved.theme ?? "dark",
    density: saved.density ?? "comfortable",
    projects: saved.projects,
    activeProjectId: project.id,
    workspace: workspaceFor(project, saved.conversations.find(c => c.id === saved.activeConversationId)),
    conversations: saved.conversations,
    activeConversationId: saved.activeConversationId,
    artifacts: saved.artifacts,
    diffsByConversation: saved.diffsByConversation,
    draftsByConversation: saved.draftsByConversation ?? {},
    queuedMessagesByConversation: saved.queuedMessagesByConversation ?? {},
    lastSelectedModel: saved.lastSelectedModel ?? null,
  });
  if (typeof document !== "undefined") document.documentElement.classList.toggle("dark", saved.theme !== "light");
}
if (typeof window !== "undefined") hydrateWorkspace();

function maintainHistory() {
  const workspace = window.zeroDesktop?.workspace;
  if (!workspace?.writeHistoryPage || !workspace.readHistoryPage || workspaceLoadFailed) return;
  const write = workspace.writeHistoryPage;
  // Only sweep from the last durable manifest. Include every fork and never
  // use a partial list from a failed load or an uncommitted deletion.
  if (startupHistoryKeys) {
    void workspace.pruneHistoryPages?.(startupHistoryKeys).catch(() => {});
    startupHistoryKeys = undefined;
  }
  let disposed = false;
  let running = false;
  let timer: ReturnType<typeof setTimeout> | undefined;
  const dirty = new Set(useAppStore.getState().conversations.map(c => c.id));
  const schedule = (delay = 1200) => {
    if (!disposed && !running && !timer && dirty.size) timer = setTimeout(drain, delay);
  };
  async function drain() {
    timer = undefined;
    running = true;
    const ids = [...dirty];
    dirty.clear();
    let failed = false;
    for (const id of ids) {
      if (disposed) break;
      const chat = useAppStore.getState().conversations.find(c => c.id === id);
      if (!chat) continue;
      try {
        const count = archiveBoundary(chat, id === useAppStore.getState().activeConversationId);
        const pages = await archiveMessages(chat, count, write);
        const details = await archiveDetails(chat.messages.slice(count), write);
        if (disposed || (!pages.length && !details.size)) continue;
        useAppStore.setState(state => {
          const index = state.conversations.findIndex(c => c.id === id);
          if (index < 0) return state;
          const current = state.conversations[index];
          const updated = publishHistory(chat, current, count, pages, details);
          if (updated === current) return state;
          const conversations = state.conversations.slice();
          conversations[index] = updated;
          hasArchive = true;
          return { conversations };
        });
      } catch {
        // The original messages are still available. Retry later, without
        // deleting any pages or spinning on a full disk.
        dirty.add(id);
        failed = true;
      }
    }
    running = false;
    if (!disposed && useAppStore.getState().historySaveFailed !== failed) {
      useAppStore.setState({ historySaveFailed: failed });
    }
    schedule(failed ? 30_000 : 1200);
  }
  const unsubscribe = useAppStore.subscribe((state, prev) => {
    if (state.activeConversationId !== prev.activeConversationId) {
      dirty.add(prev.activeConversationId);
      dirty.add(state.activeConversationId);
    }
    if (state.conversations !== prev.conversations) {
      state.conversations.forEach((c, i) => {
        if (c.messages !== prev.conversations[i]?.messages) dirty.add(c.id);
      });
    }
    if (state.historySaveFailed === false && prev.historySaveFailed) {
      clearTimeout(timer);
      timer = undefined;
      schedule(0);
    } else schedule();
  });
  schedule(450);
  return () => {
    disposed = true;
    clearTimeout(timer);
    unsubscribe();
  };
}

// Throttle persisted workspace changes. Ignore task polls, browser ticks and layout changes.
useAppStore.subscribe((state, prev) => {
  if (
    state.draftsByConversation === prev.draftsByConversation &&
    state.queuedMessagesByConversation === prev.queuedMessagesByConversation &&
    state.theme === prev.theme &&
    state.density === prev.density &&
    state.lastSelectedModel === prev.lastSelectedModel &&
    state.projects === prev.projects &&
    state.activeProjectId === prev.activeProjectId &&
    state.conversations === prev.conversations &&
    state.activeConversationId === prev.activeConversationId &&
    state.artifacts === prev.artifacts &&
    state.diffsByConversation === prev.diffsByConversation
  ) {
    return;
  }
  // Queues and new artifacts must survive an abrupt shutdown even while another
  // conversation is streaming and its ordinary history writes are throttled.
  if (state.queuedMessagesByConversation !== prev.queuedMessagesByConversation || state.artifacts !== prev.artifacts) {
    flushPersistNow(state);
  } else {
    schedulePersist(state, prev);
  }
});

// Electron may run window beforeunload listeners in registration order even
// for capture listeners. Flush pending UI changes before taking one snapshot.
const closeFlushers = new Set<() => void>();
export function onWorkspaceClosing(flush: () => void) {
  closeFlushers.add(flush);
  return () => closeFlushers.delete(flush);
}

export function saveWorkspaceOnClose() {
  if (workspaceLoadFailed) return;
  flushLiveDeltas?.();
  for (const flush of closeFlushers) flush();
  const state = useAppStore.getState();
  flushPersistNow(state);
  try {
    const running = Object.values(state.subagentsById).filter(s => s.status === "running");
    if (running.length) window.sessionStorage.setItem(LIVE_SUBAGENTS_KEY, JSON.stringify(running));
    else window.sessionStorage.removeItem(LIVE_SUBAGENTS_KEY);
  } catch {
    // Session storage is best-effort for transient, uncommitted deltas.
  }
}

if (typeof window !== "undefined") window.addEventListener("beforeunload", saveWorkspaceOnClose);

export function useI18n(): Messages {
  const locale = useAppStore((s) => s.locale);
  return TRANSLATIONS[locale];
}
