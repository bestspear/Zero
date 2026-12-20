import { create } from "zustand";
import { TRANSLATIONS, type Locale, type Messages } from "../i18n/translations";
import { ElectronAgentRuntime } from "../runtime/ElectronAgentRuntime";
import {
  agentDesktopBridge,
  browserBridge,
  FALLBACK_CORE_TOOLS,
  getDefaultWorkspace,
  listWorkspaceDir,
  pickWorkspaceFolder,
  readWorkspaceFile,
} from "../services/desktopBridge";
import type {
  AgentConfig,
  AgentEvent,
  AgentMode,
  ArtifactDocument,
  AssistantBlock,
  AssistantMessage,
  AttachmentRef,
  ConfiguredModel,
  ContextBreakdown,
  Conversation,
  CoreToolInfo,
  DiffPayload,
  FetchModelsResult,
  FileContent,
  FileEntry,
  LlmProvider,
  McpServerStatus,
  McpTransport,
  Project,
  ProviderConfig,
  QueuedPromptItem,
  ResumableSessionInfo,
  SidePaneTab,
  SidePaneTabItem,
  SkillsSnapshot,
  StepItem,
  SubagentSessionRecord,
  SubagentViewState,
  ThemeMode,
  ToolCategory,
  TrackedTaskSnapshot,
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

const LOCALE_STORAGE_KEY = "zero.locale";
const WORKSPACE_STATE_KEY = "zero.workspaceState.v2";
const DEFAULT_PROJ_ID = "proj-default";

const electronRuntime = new ElectronAgentRuntime();

// Module-level singleton cleanup handles ensure IPC listeners (`agent://event`, `browser://state`)
// can NEVER be double-subscribed even under React.StrictMode double-mounts or HMR reloads.
let activeAgentUnsub: (() => void) | null = null;
let activeBrowserUnsub: (() => void) | null = null;
let lastPromptDispatch: { conversationId: string; text: string; at: number } | null = null;
let openFileRequestSeq = 0;

// Bounded set of cancelled runIds so late in-flight IPC events from a stopped run can NEVER
// auto-dequeue queued prompts, resurrect dead approval cards, hijack a newer run, or stick TopBar.
const cancelledRunIds = new Set<string>();
function markRunCancelled(runId?: string) {
  if (!runId || runId === "__manual_stop__") return;
  cancelledRunIds.add(runId);
  if (cancelledRunIds.size > 200) {
    const first = cancelledRunIds.values().next().value;
    if (first) cancelledRunIds.delete(first);
  }
}

function resolveRootConversationId(
  id: string,
  subagentsById: Record<string, SubagentViewState>
): string {
  let cur = id;
  const visited = new Set<string>();
  while (cur && subagentsById[cur] && !visited.has(cur)) {
    visited.add(cur);
    const parent = subagentsById[cur].parentConversationId;
    if (!parent) break;
    cur = parent;
  }
  return cur;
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
        status: "error" as const,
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

function sanitizePersistedMessages(messages: Conversation["messages"]): Conversation["messages"] {
  if (!Array.isArray(messages)) return [];
  return messages.map((m) => {
    if (m.role !== "assistant") return m;
    const hadRunning =
      m.status === "streaming" ||
      m.status === "waiting_approval" ||
      m.blocks.some(
        (b) =>
          (b.kind === "thinking" && b.streaming) ||
          (b.kind === "tool_call" && b.status === "running") ||
          (b.kind === "approval" && b.status === "pending")
      );
    if (!hadRunning) return m;
    const hasText = m.blocks.some((b) => b.kind === "text" && b.content.trim().length > 0);
    const hasPendingToolOrApproval = m.blocks.some(
      (b) =>
        (b.kind === "tool_call" && b.status === "running") ||
        (b.kind === "approval" && b.status === "pending")
    );
    const nextStatus: AssistantMessage["status"] =
      m.status === "streaming" || m.status === "waiting_approval"
        ? hasText && !hasPendingToolOrApproval
          ? "done"
          : "cancelled"
        : m.status;
    return {
      ...m,
      status: nextStatus,
      blocks: sanitizeFinishedBlocks(m.blocks),
    };
  });
}

function pruneConversationsForStorage(
  conversations: Conversation[],
  maxToolOutputChars: number
): Conversation[] {
  return conversations.map((c) => ({
    ...c,
    messages: c.messages.map((m) => {
      if (m.role !== "assistant") return m;
      return {
        ...m,
        blocks: m.blocks.map((b) => {
          if (b.kind === "tool_call") {
            let nextB = b;
            if (b.output && b.output.length > maxToolOutputChars) {
              nextB = {
                ...nextB,
                output: `${b.output.slice(0, maxToolOutputChars)}\n... [trimmed in local cache]`,
              };
            }
            if (b.diff && b.diff.patch && b.diff.patch.length > 4000) {
              nextB = {
                ...nextB,
                diff: { ...b.diff, patch: b.diff.patch.slice(0, 4000) },
              };
            }
            return nextB;
          }
          return b;
        }),
      };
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
}

function makeId(prefix: string): string {
  return `${prefix}-${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 7)}`;
}

function upsertSidePaneTab(
  tabs: SidePaneTabItem[],
  activeTabId: string | null,
  sidePaneWidth: number,
  kind: SidePaneTab,
  opts?: {
    title?: string;
    subagentId?: string;
    commandTaskId?: string;
    filePath?: string;
    artifactId?: string;
  }
): {
  sidePaneOpen: true;
  sidePaneTabs: SidePaneTabItem[];
  activeSidePaneTabId: string;
  sidePaneTab: SidePaneTab;
  browserFullView: false;
  sidePaneWidth: number;
} {
  const nextWidth = kind === "browser" && sidePaneWidth < 520 ? 540 : sidePaneWidth;

  // Deduplicate smartly: specific subagents get their own closable tab; modules reuse their tab
  const existingIdx = tabs.findIndex((t) => {
    if (t.kind !== kind) return false;
    if (kind === "subagents" && opts?.subagentId) {
      return t.subagentId === opts.subagentId;
    }
    return true;
  });

  if (existingIdx !== -1) {
    const existing = tabs[existingIdx];
    const updated: SidePaneTabItem = {
      ...existing,
      ...(opts?.title ? { title: opts.title } : {}),
      ...(opts?.subagentId ? { subagentId: opts.subagentId } : {}),
      ...(opts?.commandTaskId !== undefined ? { commandTaskId: opts.commandTaskId } : {}),
      ...(opts?.filePath !== undefined ? { filePath: opts.filePath } : {}),
      ...(opts?.artifactId !== undefined ? { artifactId: opts.artifactId } : {}),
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
    title: opts?.title,
    subagentId: opts?.subagentId,
    commandTaskId: opts?.commandTaskId,
    filePath: opts?.filePath,
    artifactId: opts?.artifactId,
  };

  // Replace currently active launcher tab in-place (Antigravity / Chrome new-tab behavior)
  const activeIdx = tabs.findIndex((t) => t.id === activeTabId);
  let nextTabs: SidePaneTabItem[];
  if (activeIdx !== -1 && tabs[activeIdx].kind === "launcher") {
    nextTabs = tabs.map((t, i) => (i === activeIdx ? created : t));
  } else {
    nextTabs = [...tabs, created];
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
): { providerId: string; providerName: string; modelId: string } | null {
  if (!config) return null;

  if (conv?.providerId && conv?.modelId) {
    const prov = config.providers.find((p) => p.id === conv.providerId && p.enabled);
    const mod = prov?.models.find((m) => m.id === conv.modelId && m.enabled);
    if (prov && mod) {
      return { providerId: prov.id, providerName: prov.name, modelId: mod.id };
    }
  } else if (conv?.modelId) {
    const prov = config.providers.find(
      (p) => p.enabled && p.models.some((m) => m.id === conv.modelId && m.enabled)
    );
    const mod = prov?.models.find((m) => m.id === conv.modelId && m.enabled);
    if (prov && mod) {
      return { providerId: prov.id, providerName: prov.name, modelId: mod.id };
    }
  }

  if (config.activeProviderId && config.activeModelId) {
    const prov = config.providers.find((p) => p.id === config.activeProviderId && p.enabled);
    const mod = prov?.models.find((m) => m.id === config.activeModelId && m.enabled);
    if (prov && mod) {
      return { providerId: prov.id, providerName: prov.name, modelId: mod.id };
    }
  }

  for (const p of config.providers) {
    if (!p.enabled) continue;
    const first = p.models.find((m) => m.enabled);
    if (first) {
      return { providerId: p.id, providerName: p.name, modelId: first.id };
    }
  }
  return null;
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
  if (rec.currentPlan && rec.currentPlan.length > 0) {
    blocks.push({
      kind: "steps",
      id: `sub-plan-${rec.id}`,
      steps: rec.currentPlan,
    });
  }

  const toolResultsById = new Map<string, { content: string }>();
  for (const m of rec.middleMessages || []) {
    if (m.role === "tool") {
      toolResultsById.set(m.toolCallId, { content: m.content });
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
          status: res ? "success" : rec.status === "running" ? "running" : "error",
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
    errorMessage: normalizedStatus === "failed" ? rec.lastOutput : undefined,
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
  theme?: ThemeMode;
  density?: "comfortable" | "compact";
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
    messages: [],
    status: "idle",
  };
  return {
    theme: "dark",
    density: "comfortable",
    projects: [defaultProject],
    activeProjectId: DEFAULT_PROJ_ID,
    conversations: [firstConv],
    activeConversationId: firstConvId,
    artifacts: {},
    diffsByConversation: {},
  };
}

function loadPersistedWorkspace(defaultPath: string, locale: Locale): PersistedWorkspaceData {
  if (typeof window === "undefined") return createFreshState(defaultPath, locale);
  try {
    const raw = window.localStorage.getItem(WORKSPACE_STATE_KEY);
    if (!raw) return createFreshState(defaultPath, locale);
    const parsed = JSON.parse(raw) as Partial<PersistedWorkspaceData>;
    if (!Array.isArray(parsed.projects) || parsed.projects.length === 0) {
      return createFreshState(defaultPath, locale);
    }
    const projects = parsed.projects;
    const conversations =
      Array.isArray(parsed.conversations) && parsed.conversations.length > 0
        ? parsed.conversations.map((c) => ({
            ...c,
            status: "idle" as const,
            liveFocus: undefined,
            activeRunId: undefined,
            messages: sanitizePersistedMessages(c.messages),
          }))
        : createFreshState(defaultPath, locale).conversations;

    const activeConversationId = conversations.some(
      (c) => c.id === parsed.activeConversationId
    )
      ? parsed.activeConversationId!
      : conversations[0].id;
    const activeConv = conversations.find((c) => c.id === activeConversationId)!;
    const activeProjectId = projects.some((p) => p.id === activeConv.projectId)
      ? activeConv.projectId
      : projects[0].id;

    return {
      theme: parsed.theme === "light" ? "light" : "dark",
      density: parsed.density === "compact" ? "compact" : "comfortable",
      projects,
      activeProjectId,
      conversations,
      activeConversationId,
      artifacts: parsed.artifacts ?? {},
      diffsByConversation: parsed.diffsByConversation ?? {},
    };
  } catch {
    return createFreshState(defaultPath, locale);
  }
}

let persistTimer: ReturnType<typeof setTimeout> | null = null;

function flushPersistNow(state: AppState) {
  if (typeof window === "undefined") return;
  if (persistTimer) {
    clearTimeout(persistTimer);
    persistTimer = null;
  }
  const writeWithLimits = (maxToolOut: number, keepDiffs: boolean) => {
    const payload: PersistedWorkspaceData = {
      theme: state.theme,
      density: state.density,
      projects: state.projects,
      activeProjectId: state.activeProjectId,
      conversations: pruneConversationsForStorage(state.conversations, maxToolOut),
      activeConversationId: state.activeConversationId,
      artifacts: state.artifacts,
      diffsByConversation: keepDiffs ? state.diffsByConversation : {},
    };
    window.localStorage.setItem(WORKSPACE_STATE_KEY, JSON.stringify(payload));
  };

  try {
    writeWithLimits(8000, true);
  } catch {
    // QuotaExceededError fallback: progressively trim cached tool output blobs so conversations & projects always save
    try {
      writeWithLimits(1200, false);
    } catch {
      try {
        writeWithLimits(200, false);
      } catch {
        // Storage completely unavailable
      }
    }
  }
}

function schedulePersist(state: AppState) {
  if (typeof window === "undefined") return;
  const anyStreaming = state.conversations.some((c) => c.status === "running");
  const delayMs = anyStreaming ? 1200 : 250;
  if (persistTimer) {
    // While streaming, keep existing throttle window rather than resetting on every token
    if (anyStreaming) return;
    clearTimeout(persistTimer);
  }
  persistTimer = setTimeout(() => {
    persistTimer = null;
    flushPersistNow(useAppStore.getState());
  }, delayMs);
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
  isResizingLayout: boolean;
  density: "comfortable" | "compact";

  // Multi-Project & Workspace State
  defaultWorkspacePath: string;
  projects: Project[];
  activeProjectId: string;
  workspace: WorkspaceInfo;
  dirCache: Record<string, FileEntry[]>;
  expandedDirs: Record<string, boolean>;
  selectedFilePath: string | null;
  selectedFileContent: FileContent | null;
  loadingFile: boolean;

  // Conversations & Agent State
  conversations: Conversation[];
  activeConversationId: string;
  artifacts: Record<string, ArtifactDocument>;
  activeArtifactId: string | null;
  diffsByConversation: Record<string, DiffPayload[]>;
  eventTrace: AgentEvent[];

  // Composer State & Per-Conversation Input Queue / Mid-Run Interjections
  composerDraft: string;
  composerAttachments: AttachmentRef[];
  agentMode: AgentMode;
  queuedMessagesByConversation: Record<string, QueuedPromptItem[]>;
  pendingInterjectionsByConversation: Record<string, QueuedPromptItem[]>;

  // Built-in Shared-Session Browser State
  browserState: BrowserEngineSnapshot;
  browserSessionInfo: BrowserSessionInfo | null;
  browserTools: BrowserToolDefinition[];
  browserToolLogs: BrowserToolExecutionLog[];

  // Real Agent Loop Config (Multi-Provider), Progressive Skills & Context
  agentConfig: AgentConfig | null;
  skillsSnapshot: SkillsSnapshot;
  coreTools: CoreToolInfo[];
  mcpServers: McpServerStatus[];
  runningTasks: TrackedTaskSnapshot[];
  resumableSessions: Record<string, ResumableSessionInfo>;
  subagentsById: Record<string, SubagentViewState>;
  activeSubagentId: string | null;
  contextByConversation: Record<string, ContextBreakdown>;

  // Actions
  initWorkspace: () => Promise<void>;
  initBrowser: () => Promise<() => void>;
  initAgent: () => Promise<() => void>;

  // Provider & Model Config Actions
  updateAgentConfig: (patch: Partial<AgentConfig>) => Promise<void>;
  upsertProvider: (provider: ProviderConfig) => Promise<void>;
  deleteProvider: (providerId: string) => Promise<void>;
  setActiveModel: (providerId: string, modelId: string) => Promise<void>;
  setConversationModel: (
    conversationId: string,
    providerId: string,
    modelId: string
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
      artifactId?: string;
    }
  ) => void;
  setBrowserFullView: (full: boolean) => void;
  openCommandInSidePane: (taskId?: string | null) => void;
  openChangeInSidePane: (filePath?: string | null) => void;
  refreshRunningTasks: () => Promise<void>;
  setCommandPaletteOpen: (open: boolean) => void;
  setSettingsOpen: (open: boolean) => void;
  setAddProjectModalOpen: (open: boolean) => void;
  setIsResizingLayout: (resizing: boolean) => void;

  // Project & Workspace Actions
  addProject: (options: { name?: string; path?: string; useDefault?: boolean }) => Promise<string>;
  pickFolderForNewProject: () => Promise<WorkspaceInfo | null>;
  selectProject: (projectId: string) => Promise<void>;
  toggleProjectCollapse: (projectId: string) => void;
  removeProject: (projectId: string) => void;
  loadDir: (relPath?: string) => Promise<void>;
  toggleDir: (relPath: string) => Promise<void>;
  openFileInPane: (relPath: string) => Promise<void>;
  refreshWorkspace: () => Promise<void>;

  // Conversation Actions
  createConversation: (projectId?: string) => string;
  selectConversation: (id: string) => void;
  renameConversation: (id: string, title: string) => void;
  togglePinConversation: (id: string) => void;
  deleteConversation: (id: string) => void;

  // Composer Actions
  setComposerDraft: (draft: string) => void;
  addAttachment: (att: AttachmentRef) => void;
  removeAttachment: (id: string) => void;
  setAgentMode: (mode: AgentMode) => void;

  // Artifact Actions
  openArtifact: (artifactId: string) => void;
  approveArtifactFeedback: (artifactId: string) => void;

  // Real Agent Loop Dispatch, Input Queueing & Mid-Run Interjection
  sendPrompt: (
    promptOverride?: string,
    options?: {
      conversationId?: string;
      attachments?: AttachmentRef[];
      keepComposer?: boolean;
    }
  ) => Promise<void>;
  enqueuePrompt: (promptOverride?: string, attachmentsOverride?: AttachmentRef[]) => void;
  interjectPrompt: (
    promptOverride?: string,
    attachmentsOverride?: AttachmentRef[],
    options?: { conversationId?: string; keepComposer?: boolean }
  ) => Promise<void>;
  promoteQueuedToInterject: (conversationId: string, queuedId: string) => Promise<void>;
  removeQueuedPrompt: (conversationId: string, queuedId: string) => void;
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
  applyAgentEvent: (event: AgentEvent) => void;
  clearEventTrace: () => void;
}

const initialLocale = getInitialLocale();
syncDocumentLocale(initialLocale);

const initialDefaultPath = "~/zero-workspace";
const persisted = loadPersistedWorkspace(initialDefaultPath, initialLocale);
const initialActiveProject =
  persisted.projects.find((p) => p.id === persisted.activeProjectId) || persisted.projects[0];

if (typeof document !== "undefined") {
  document.documentElement.classList.toggle("dark", persisted.theme !== "light");
}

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
  addProjectModalOpen: false,
  isResizingLayout: false,
  density: persisted.density ?? "comfortable",

  defaultWorkspacePath: initialDefaultPath,
  projects: persisted.projects,
  activeProjectId: initialActiveProject.id,
  workspace: {
    name: initialActiveProject.name,
    path: initialActiveProject.path,
  },
  dirCache: {},
  expandedDirs: {},
  selectedFilePath: null,
  selectedFileContent: null,
  loadingFile: false,

  conversations: persisted.conversations,
  activeConversationId: persisted.activeConversationId,
  artifacts: persisted.artifacts,
  activeArtifactId: Object.keys(persisted.artifacts)[0] ?? null,
  diffsByConversation: persisted.diffsByConversation,
  eventTrace: [],

  composerDraft: "",
  composerAttachments: [],
  agentMode: "planning",
  queuedMessagesByConversation: {},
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
  skillsSnapshot: {
    skills: [],
    domains: [],
    total: 0,
    threshold: 30,
    activeDisclosureLayer: 2,
  },
  coreTools: FALLBACK_CORE_TOOLS,
  mcpServers: [],
  runningTasks: [],
  resumableSessions: {},
  subagentsById: {},
  activeSubagentId: null,
  contextByConversation: {},

  initWorkspace: async () => {
    const ws = await getDefaultWorkspace();
    set((state) => {
      const updatedProjects = state.projects.map((p) =>
        p.id === DEFAULT_PROJ_ID ? { ...p, path: ws.path } : p
      );
      const updatedConversations = state.conversations.map((c) =>
        c.projectId === DEFAULT_PROJ_ID &&
        (!c.workspacePath || c.workspacePath === "~/zero-workspace")
          ? { ...c, workspacePath: ws.path }
          : c
      );
      const activeProj =
        updatedProjects.find((p) => p.id === state.activeProjectId) || updatedProjects[0];
      return {
        defaultWorkspacePath: ws.path,
        projects: updatedProjects,
        conversations: updatedConversations,
        workspace: { name: activeProj.name, path: activeProj.path },
      };
    });
    await get().loadDir("");
  },

  initBrowser: async () => {
    activeBrowserUnsub?.();
    activeBrowserUnsub = null;
    let disposed = false;
    let sessionInfoTimer: ReturnType<typeof setTimeout> | null = null;
    let unsubListener: (() => void) | null = null;

    // Register dispose handle synchronously BEFORE awaiting IPC so concurrent HMR calls cannot leak listeners
    const dispose = () => {
      disposed = true;
      if (sessionInfoTimer) {
        clearTimeout(sessionInfoTimer);
        sessionInfoTimer = null;
      }
      unsubListener?.();
      unsubListener = null;
      if (activeBrowserUnsub === dispose) {
        activeBrowserUnsub = null;
      }
    };
    activeBrowserUnsub = dispose;

    const [state, info, tools] = await Promise.all([
      browserBridge.getState(),
      browserBridge.getSessionInfo(),
      browserBridge.listTools(),
    ]);
    if (disposed) return dispose;
    set((s) => ({
      browserState: state ?? s.browserState,
      browserSessionInfo: info ?? s.browserSessionInfo,
      browserTools: tools,
    }));
    unsubListener = browserBridge.onStateChange((next) => {
      if (disposed) return;
      set({ browserState: next });
      if (sessionInfoTimer) clearTimeout(sessionInfoTimer);
      sessionInfoTimer = setTimeout(() => {
        sessionInfoTimer = null;
        if (disposed) return;
        void browserBridge.getSessionInfo().then((sessionInfo) => {
          if (!disposed && sessionInfo) set({ browserSessionInfo: sessionInfo });
        });
      }, 400);
    });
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
    const unsubEvent = agentDesktopBridge.onEvent((event) => {
      get().applyAgentEvent(event);
    });
    const unsubSkills = agentDesktopBridge.onSkillsChanged((snapshot) => {
      set({ skillsSnapshot: snapshot });
    });
    const unsubMcp = agentDesktopBridge.onMcpChanged((servers) => {
      set({ mcpServers: servers });
    });
    const unsubTasks = agentDesktopBridge.onTasksChanged((tasks) => {
      set({ runningTasks: tasks });
    });
    const unsubResumable = agentDesktopBridge.onResumableChanged((sessions) => {
      set({ resumableSessions: toResumableMap(sessions) });
    });

    const dispose = () => {
      disposed = true;
      unsubEvent();
      unsubSkills();
      unsubMcp();
      unsubTasks();
      unsubResumable();
      if (activeAgentUnsub === dispose) {
        activeAgentUnsub = null;
      }
    };
    activeAgentUnsub = dispose;

    // Step 1: Hydrate config, skills, sessions & active runs BEFORE triggering auto-resume
    // so live auto-resumed runs are never overwritten by stale pre-resume snapshots.
    const [config, skills, coreTools, mcpServers, runningTasks, subRecords, backendSessions, activeRuns] =
      await Promise.all([
        agentDesktopBridge.getConfig(),
        agentDesktopBridge.getSkills(),
        agentDesktopBridge.listCoreTools(),
        agentDesktopBridge.listMcpServers(),
        agentDesktopBridge.listTasks(),
        agentDesktopBridge.listSubagentSessions(),
        agentDesktopBridge.listSessions(200),
        agentDesktopBridge.listActiveRuns(),
      ]);
    if (disposed) return dispose;

    const hydratedSubs: Record<string, SubagentViewState> = {};
    for (const r of subRecords) {
      hydratedSubs[r.id] = hydrateSubagentFromRecord(r);
    }
    const backendModelByConv = new Map<string, { providerId?: string; model?: string }>();
    const backendPlanByConv = new Map<string, StepItem[]>();
    for (const bs of backendSessions) {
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

    const defaultModel = resolveConversationModel(null, config);
    set((prev) => ({
      agentConfig: config,
      skillsSnapshot: skills,
      coreTools,
      mcpServers,
      runningTasks,
      subagentsById: { ...hydratedSubs, ...prev.subagentsById },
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
                  ? { ...m, status: "streaming" as const, errorMessage: undefined }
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
            messages: restoredMsgs,
          };
        }
        // Only hydrate plan from disk if conversation isn't already actively receiving live updates
        if (next.status !== "running" && backendPlanByConv.has(c.id)) {
          next = { ...next, currentPlan: backendPlanByConv.get(c.id)! };
        }
        if (next.providerId && next.modelId) return next;
        const fromBackend = backendModelByConv.get(c.id);
        if (fromBackend?.model) {
          const matched = resolveConversationModel(
            { providerId: fromBackend.providerId, modelId: fromBackend.model },
            config
          );
          if (matched) {
            return { ...next, providerId: matched.providerId, modelId: matched.modelId };
          }
        }
        if (next.messages.length > 0 && defaultModel) {
          return { ...next, providerId: defaultModel.providerId, modelId: defaultModel.modelId };
        }
        return next;
      }),
    }));

    // Step 2: Now trigger startup auto-resume cleanly after initial state is hydrated
    const autoRes = await agentDesktopBridge.triggerAutoResume();
    if (!disposed) {
      set({ resumableSessions: toResumableMap(autoRes.resumable) });
    }

    return dispose;
  },

  updateAgentConfig: async (patch) => {
    const updated = await agentDesktopBridge.updateConfig(patch);
    set({ agentConfig: updated });
  },

  upsertProvider: async (provider) => {
    const updated = await agentDesktopBridge.upsertProvider(provider);
    set({ agentConfig: updated });
  },

  deleteProvider: async (providerId) => {
    const updated = await agentDesktopBridge.deleteProvider(providerId);
    set({ agentConfig: updated });
  },

  setActiveModel: async (providerId, modelId) => {
    const updated = await agentDesktopBridge.setActiveModel(providerId, modelId);
    set({ agentConfig: updated });
  },

  setConversationModel: async (conversationId, providerId, modelId) => {
    set((s) => ({
      conversations: s.conversations.map((c) =>
        c.id === conversationId ? { ...c, providerId, modelId } : c
      ),
    }));
    await agentDesktopBridge.setSessionModel(conversationId, providerId, modelId);
  },

  fetchProviderModels: async (params) => {
    const res = await agentDesktopBridge.fetchProviderModels(params);
    if (res.config) {
      set({ agentConfig: res.config });
    }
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

  compactActiveSession: async () => {
    const state = get();
    const conv = state.conversations.find((c) => c.id === state.activeConversationId);
    if (!conv || conv.status !== "idle") return;
    await get().sendPrompt("/compact", { keepComposer: true, attachments: [] });
  },

  refreshBrowserSession: async () => {
    const [state, info] = await Promise.all([
      browserBridge.getState(),
      browserBridge.getSessionInfo(),
    ]);
    set((s) => ({
      browserState: state ?? s.browserState,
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
      const nextDefaultName = TRANSLATIONS[locale].store.defaultProjectName;
      return {
        locale,
        projects: state.projects.map((p) =>
          p.id === DEFAULT_PROJ_ID ? { ...p, name: nextDefaultName } : p
        ),
        workspace:
          state.activeProjectId === DEFAULT_PROJ_ID
            ? { ...state.workspace, name: nextDefaultName }
            : state.workspace,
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
        ...(target.artifactId ? { activeArtifactId: target.artifactId } : {}),
        ...(target.kind === "browser" && s.sidePaneWidth < 520 ? { sidePaneWidth: 540 } : {}),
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
      const next = remaining[Math.min(idx, remaining.length - 1)];
      return {
        sidePaneTabs: remaining,
        activeSidePaneTabId: next.id,
        sidePaneTab: next.kind === "launcher" ? null : next.kind,
        ...(next.subagentId ? { activeSubagentId: next.subagentId } : {}),
        ...(next.commandTaskId ? { activeCommandTaskId: next.commandTaskId } : {}),
        ...(next.artifactId ? { activeArtifactId: next.artifactId } : {}),
      };
    }),
  openSidePaneModule: (kind, opts) =>
    set((s) =>
      upsertSidePaneTab(s.sidePaneTabs, s.activeSidePaneTabId, s.sidePaneWidth, kind, opts)
    ),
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
    const tasks = await agentDesktopBridge.listTasks();
    set({ runningTasks: tasks });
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
  setAddProjectModalOpen: (open) =>
    set(
      open
        ? { addProjectModalOpen: true, commandPaletteOpen: false, settingsOpen: false }
        : { addProjectModalOpen: false }
    ),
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
      expandedDirs: {},
      selectedFilePath: null,
      selectedFileContent: null,
    }));

    get().createConversation(id);
    await get().loadDir("");
    return id;
  },

  selectProject: async (projectId) => {
    const state = get();
    const proj = state.projects.find((p) => p.id === projectId);
    if (!proj) return;
    const pathChanged = proj.path !== state.workspace.path;
    const currentConv = state.conversations.find((c) => c.id === state.activeConversationId);
    const projectConv =
      currentConv?.projectId === proj.id
        ? currentConv
        : state.conversations
            .filter((c) => c.projectId === proj.id)
            .sort((a, b) => b.updatedAt - a.updatedAt)[0];

    set({
      activeProjectId: proj.id,
      ...(projectConv ? { activeConversationId: projectConv.id } : {}),
      workspace: { name: proj.name, path: proj.path },
      browserFullView: false,
      ...(pathChanged
        ? {
            dirCache: {},
            expandedDirs: {},
            selectedFilePath: null,
            selectedFileContent: null,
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

  toggleProjectCollapse: (projectId) => {
    set((s) => ({
      projects: s.projects.map((p) =>
        p.id === projectId ? { ...p, collapsed: !p.collapsed } : p
      ),
    }));
  },

  removeProject: (projectId) => {
    const state = get();
    const target = state.projects.find((p) => p.id === projectId);
    if (!target || target.isDefault) return;

    const deletedConvIds = state.conversations
      .filter((c) => c.projectId === projectId)
      .map((c) => c.id);
    const deletedSet = new Set(deletedConvIds);
    for (const cid of deletedConvIds) {
      void agentDesktopBridge.deleteSession(cid);
    }

    const remainingProjects = state.projects.filter((p) => p.id !== projectId);
    const fallbackProject =
      remainingProjects.find((p) => p.isDefault) || remainingProjects[0];

    const remainingConvs = state.conversations.filter((c) => c.projectId !== projectId);
    let nextActiveConvId = state.activeConversationId;
    const nextConvs = [...remainingConvs];

    if (!nextConvs.some((c) => c.id === nextActiveConvId)) {
      if (nextConvs.length > 0) {
        nextActiveConvId = nextConvs[0].id;
      } else {
        const freshId = makeId("conv");
        const now = Date.now();
        const defModel = resolveConversationModel(null, state.agentConfig);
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
    const nextProj =
      remainingProjects.find((p) => p.id === nextActiveConv?.projectId) || fallbackProject;

    const nextDiffs = { ...state.diffsByConversation };
    const nextCtx = { ...state.contextByConversation };
    const nextResumable = { ...state.resumableSessions };
    const nextQueues = { ...state.queuedMessagesByConversation };
    const nextPending = { ...state.pendingInterjectionsByConversation };
    for (const cid of deletedConvIds) {
      delete nextDiffs[cid];
      delete nextCtx[cid];
      delete nextResumable[cid];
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
      if (deletedSet.has(sub.parentConversationId)) {
        deletedSubIds.add(sid);
      } else {
        nextSubs[sid] = sub;
      }
    }
    const nextTabs = state.sidePaneTabs.filter(
      (t) =>
        (!t.subagentId || !deletedSubIds.has(t.subagentId)) &&
        (!t.artifactId || Boolean(nextArtifacts[t.artifactId]))
    );
    const activeTabStillValid = nextTabs.some((t) => t.id === state.activeSidePaneTabId);

    set({
      projects: remainingProjects,
      conversations: nextConvs,
      activeConversationId: nextActiveConvId,
      activeProjectId: nextProj.id,
      workspace: { name: nextProj.name, path: nextProj.path },
      diffsByConversation: nextDiffs,
      contextByConversation: nextCtx,
      resumableSessions: nextResumable,
      queuedMessagesByConversation: nextQueues,
      pendingInterjectionsByConversation: nextPending,
      artifacts: nextArtifacts,
      activeArtifactId:
        state.activeArtifactId && nextArtifacts[state.activeArtifactId]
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
      dirCache: {},
      expandedDirs: {},
      selectedFilePath: null,
      selectedFileContent: null,
    });
    void get().loadDir("");
  },

  loadDir: async (relPath = "") => {
    const targetPath = get().workspace.path;
    try {
      const entries = await listWorkspaceDir(targetPath, relPath || undefined);
      // Drop stale response if user switched projects while listing was in flight
      if (get().workspace.path !== targetPath) return;
      set((s) => ({
        dirCache: { ...s.dirCache, [relPath]: entries },
      }));
    } catch {
      // Directory unavailable
    }
  },

  toggleDir: async (relPath) => {
    const isExpanded = !!get().expandedDirs[relPath];
    set((s) => ({
      expandedDirs: { ...s.expandedDirs, [relPath]: !isExpanded },
    }));
    if (!isExpanded && !get().dirCache[relPath]) {
      await get().loadDir(relPath);
    }
  },

  openFileInPane: async (relPath) => {
    const reqSeq = ++openFileRequestSeq;
    const targetRoot = get().workspace.path;
    set((s) => ({
      ...upsertSidePaneTab(s.sidePaneTabs, s.activeSidePaneTabId, s.sidePaneWidth, "files", {
        filePath: relPath,
      }),
      selectedFilePath: relPath,
      loadingFile: true,
    }));
    try {
      const content = await readWorkspaceFile(targetRoot, relPath);
      if (reqSeq !== openFileRequestSeq || get().workspace.path !== targetRoot) return;
      // Sync `selectedFilePath` to the canonical normalized `content.path` (fixes infinite spinner on `./relative` links)
      set((s) => ({
        selectedFilePath: content.path,
        selectedFileContent: content,
        loadingFile: false,
        sidePaneTabs: s.sidePaneTabs.map((tb) =>
          tb.kind === "files" && tb.filePath === relPath
            ? { ...tb, filePath: content.path }
            : tb
        ),
      }));
    } catch (err) {
      if (reqSeq !== openFileRequestSeq || get().workspace.path !== targetRoot) return;
      set({
        selectedFileContent: {
          path: relPath,
          content:
            get().locale === "zh-CN"
              ? `无法读取文件：${String(err)}`
              : `Unable to read file: ${String(err)}`,
          truncated: false,
          isBinary: false,
          size: 0,
          lineCount: 1,
        },
        loadingFile: false,
      });
    }
  },

  refreshWorkspace: async () => {
    const expanded = Object.keys(get().expandedDirs).filter(
      (k) => get().expandedDirs[k]
    );
    set({ dirCache: {} });
    await get().loadDir("");
    await Promise.all(expanded.map((dir) => get().loadDir(dir)));
  },

  createConversation: (projectId) => {
    const state = get();
    const targetProject =
      state.projects.find((p) => p.id === (projectId || state.activeProjectId)) ||
      state.projects.find((p) => p.isDefault) ||
      state.projects[0];

    const id = makeId("conv");
    const now = Date.now();
    const title = TRANSLATIONS[state.locale].store.newConversationTitle;
    const defModel = resolveConversationModel(null, state.agentConfig);
    const conv: Conversation = {
      id,
      projectId: targetProject.id,
      title,
      workspacePath: targetProject.path,
      pinned: false,
      createdAt: now,
      updatedAt: now,
      messages: [],
      status: "idle",
      providerId: defModel?.providerId,
      modelId: defModel?.modelId,
    };

    const pathChanged = targetProject.path !== state.workspace.path;
    set((s) => ({
      conversations: [conv, ...s.conversations],
      activeConversationId: id,
      activeProjectId: targetProject.id,
      browserFullView: false,
      projects: s.projects.map((p) =>
        p.id === targetProject.id ? { ...p, collapsed: false } : p
      ),
      workspace: { name: targetProject.name, path: targetProject.path },
      ...(pathChanged
        ? {
            dirCache: {},
            expandedDirs: {},
            selectedFilePath: null,
            selectedFileContent: null,
          }
        : {}),
    }));

    if (pathChanged) {
      void get().loadDir("");
    }
    return id;
  },

  selectConversation: (id) => {
    const state = get();
    const conv = state.conversations.find((c) => c.id === id);
    if (!conv) return;
    const proj =
      state.projects.find((p) => p.id === conv.projectId) || state.projects[0];
    const pathChanged = proj.path !== state.workspace.path;

    const convArtifacts = Object.values(state.artifacts)
      .filter((a) => a.conversationId === id)
      .sort((a, b) => b.updatedAt - a.updatedAt);

    set({
      activeConversationId: id,
      activeProjectId: proj.id,
      browserFullView: false,
      workspace: { name: proj.name, path: proj.path },
      activeArtifactId: convArtifacts[0]?.id ?? state.activeArtifactId,
      ...(pathChanged
        ? {
            dirCache: {},
            expandedDirs: {},
            selectedFilePath: null,
            selectedFileContent: null,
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
        c.id === id ? { ...c, title: clean } : c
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
    void agentDesktopBridge.deleteSession(id);
    const prevPath = get().workspace.path;
    let shouldReloadDir = false;
    set((s) => {
      const remaining = s.conversations.filter((c) => c.id !== id);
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
        if (sub.parentConversationId === id) {
          deletedSubIds.add(sid);
        } else {
          nextSubs[sid] = sub;
        }
      }
      const nextTabs = s.sidePaneTabs.filter(
        (t) =>
          (!t.subagentId || !deletedSubIds.has(t.subagentId)) &&
          (!t.artifactId || Boolean(nextArtifacts[t.artifactId]))
      );
      const activeTabStillValid = nextTabs.some((t) => t.id === s.activeSidePaneTabId);

      const commonPurge = {
        queuedMessagesByConversation: nextQueues,
        pendingInterjectionsByConversation: nextPending,
        diffsByConversation: nextDiffs,
        contextByConversation: nextCtx,
        resumableSessions: nextResumable,
        artifacts: nextArtifacts,
        activeArtifactId:
          s.activeArtifactId && nextArtifacts[s.activeArtifactId]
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
        const defaultProj = s.projects.find((p) => p.isDefault) || s.projects[0];
        const freshId = makeId("conv");
        const now = Date.now();
        const defModel = resolveConversationModel(null, s.agentConfig);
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
                expandedDirs: {},
                selectedFilePath: null,
                selectedFileContent: null,
              }
            : {}),
        };
      }
      const nextActive =
        s.activeConversationId === id ? remaining[0].id : s.activeConversationId;
      const nextConv = remaining.find((c) => c.id === nextActive)!;
      const nextProj =
        s.projects.find((p) => p.id === nextConv.projectId) || s.projects[0];
      const pathChanged = nextProj.path !== prevPath;
      if (pathChanged) shouldReloadDir = true;
      return {
        ...commonPurge,
        conversations: remaining,
        activeConversationId: nextActive,
        activeProjectId: nextProj.id,
        workspace: { name: nextProj.name, path: nextProj.path },
        ...(pathChanged
          ? {
              dirCache: {},
              expandedDirs: {},
              selectedFilePath: null,
              selectedFileContent: null,
            }
          : {}),
      };
    });
    if (shouldReloadDir) {
      void get().loadDir("");
    }
  },

  setComposerDraft: (draft) => set({ composerDraft: draft }),

  addAttachment: (att) =>
    set((s) => {
      if (s.composerAttachments.some((a) => a.path === att.path)) return s;
      return { composerAttachments: [...s.composerAttachments, att] };
    }),

  removeAttachment: (id) =>
    set((s) => ({
      composerAttachments: s.composerAttachments.filter((a) => a.id !== id),
    })),

  setAgentMode: (mode) => set({ agentMode: mode }),

  openArtifact: (artifactId) => {
    set((s) => ({
      ...upsertSidePaneTab(s.sidePaneTabs, s.activeSidePaneTabId, s.sidePaneWidth, "artifacts", {
        artifactId,
      }),
      activeArtifactId: artifactId,
    }));
  },

  approveArtifactFeedback: (artifactId) => {
    const artifact = get().artifacts[artifactId];
    if (!artifact) return;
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
    const state = get();
    const text = (promptOverride ?? state.composerDraft).trim();
    if (!text) return;

    if (text === "/clear") {
      if (!options?.keepComposer) {
        set({ composerDraft: "", composerAttachments: [] });
      }
      get().createConversation();
      return;
    }

    const targetConvId = options?.conversationId ?? state.activeConversationId;
    const conv = state.conversations.find((c) => c.id === targetConvId);
    if (!conv) return;

    // Guard against accidental double-Enter / IME duplicate submit within 300ms
    const nowTs = Date.now();
    if (
      !options?.keepComposer &&
      lastPromptDispatch &&
      lastPromptDispatch.conversationId === conv.id &&
      lastPromptDispatch.text === text &&
      nowTs - lastPromptDispatch.at < 300
    ) {
      return;
    }
    if (!options?.keepComposer) {
      lastPromptDispatch = { conversationId: conv.id, text, at: nowTs };
    }

    const keepComposer = Boolean(options?.keepComposer);
    const attachments = options?.attachments
      ? [...options.attachments]
      : keepComposer
        ? []
        : [...state.composerAttachments];

    // When this session is already running or waiting for approval, enqueue FIFO instead of dropping!
    if (conv.status === "running" || conv.status === "waiting_approval") {
      const queuedItem: QueuedPromptItem = {
        id: makeId("qmsg"),
        prompt: text,
        attachments,
        createdAt: Date.now(),
      };
      set((s) => ({
        composerDraft: keepComposer || promptOverride ? s.composerDraft : "",
        composerAttachments: keepComposer || options?.attachments ? s.composerAttachments : [],
        queuedMessagesByConversation: {
          ...s.queuedMessagesByConversation,
          [conv.id]: [...(s.queuedMessagesByConversation[conv.id] ?? []), queuedItem],
        },
      }));
      return;
    }

    const runId = makeId("run");
    const now = Date.now();
    const autoTitle =
      conv.messages.length === 0
        ? text.replace(/^\/\S+\s*/, "").slice(0, 42) || text.slice(0, 42)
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
      composerDraft: keepComposer || promptOverride ? s.composerDraft : "",
      composerAttachments: keepComposer || options?.attachments ? s.composerAttachments : [],
      conversations: s.conversations.map((c) =>
        c.id === conv.id
          ? {
              ...c,
              title: autoTitle,
              updatedAt: now,
              status: "running",
              activeRunId: runId,
              liveFocus: TRANSLATIONS[s.locale].store.initializingLoop,
              providerId: resolvedModel?.providerId ?? c.providerId,
              modelId: resolvedModel?.modelId ?? c.modelId,
              // Preserve `currentPlan` across follow-up / queued turns so the Agent decides
              // whether to continue, update, replace (`plan.set`), or clear (`plan.clear`).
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

    await electronRuntime.startRun(
      {
        runId,
        conversationId: conv.id,
        workspacePath: resolvedWorkspacePath,
        prompt: text,
        mode: get().agentMode,
        providerId: resolvedModel?.providerId,
        model: resolvedModel?.modelId ?? "",
        attachments,
        locale: get().locale,
      },
      (ev) => get().applyAgentEvent(ev)
    );
  },

  enqueuePrompt: (promptOverride, attachmentsOverride) => {
    const state = get();
    const text = (promptOverride ?? state.composerDraft).trim();
    if (!text) return;
    if (text === "/clear") {
      if (!promptOverride) set({ composerDraft: "", composerAttachments: [] });
      get().createConversation();
      return;
    }
    const conv = state.conversations.find((c) => c.id === state.activeConversationId);
    if (!conv) return;

    if (conv.status === "idle") {
      void get().sendPrompt(promptOverride, { attachments: attachmentsOverride });
      return;
    }

    const nowTs = Date.now();
    if (
      lastPromptDispatch &&
      lastPromptDispatch.conversationId === conv.id &&
      lastPromptDispatch.text === text &&
      nowTs - lastPromptDispatch.at < 300
    ) {
      return;
    }
    lastPromptDispatch = { conversationId: conv.id, text, at: nowTs };

    const attachments = attachmentsOverride
      ? [...attachmentsOverride]
      : [...state.composerAttachments];
    const item: QueuedPromptItem = {
      id: makeId("qmsg"),
      prompt: text,
      attachments,
      createdAt: Date.now(),
    };
    set((s) => ({
      composerDraft: promptOverride ? s.composerDraft : "",
      composerAttachments: attachmentsOverride ? s.composerAttachments : [],
      queuedMessagesByConversation: {
        ...s.queuedMessagesByConversation,
        [conv.id]: [...(s.queuedMessagesByConversation[conv.id] ?? []), item],
      },
    }));
  },

  interjectPrompt: async (promptOverride, attachmentsOverride, options) => {
    const state = get();
    const text = (promptOverride ?? state.composerDraft).trim();
    if (!text) return;
    if (text === "/clear") {
      if (!options?.keepComposer && !promptOverride) {
        set({ composerDraft: "", composerAttachments: [] });
      }
      get().createConversation();
      return;
    }

    const targetConvId = options?.conversationId ?? state.activeConversationId;
    const conv = state.conversations.find((c) => c.id === targetConvId);
    if (!conv) return;

    const keepComposer = Boolean(options?.keepComposer);
    const attachments = attachmentsOverride
      ? [...attachmentsOverride]
      : keepComposer
        ? []
        : [...state.composerAttachments];

    // If session is idle, dispatch immediately as a normal turn
    if (conv.status === "idle") {
      await get().sendPrompt(promptOverride, {
        conversationId: conv.id,
        attachments: attachmentsOverride ? attachments : undefined,
        keepComposer,
      });
      return;
    }
    // Never send `/compact` as a raw LLM steering prompt while busy
    if (text === "/compact") {
      return;
    }

    // Guard against accidental double-Enter / IME duplicate submit within 300ms
    const nowTs = Date.now();
    if (
      !keepComposer &&
      lastPromptDispatch &&
      lastPromptDispatch.conversationId === conv.id &&
      lastPromptDispatch.text === text &&
      nowTs - lastPromptDispatch.at < 300
    ) {
      return;
    }
    if (!keepComposer) {
      lastPromptDispatch = { conversationId: conv.id, text, at: nowTs };
    }

    const item: QueuedPromptItem = {
      id: makeId("intj"),
      prompt: text,
      attachments,
      createdAt: Date.now(),
    };

    set((s) => ({
      composerDraft: keepComposer || promptOverride ? s.composerDraft : "",
      composerAttachments: keepComposer || attachmentsOverride ? s.composerAttachments : [],
      pendingInterjectionsByConversation: {
        ...s.pendingInterjectionsByConversation,
        [conv.id]: [...(s.pendingInterjectionsByConversation[conv.id] ?? []), item],
      },
    }));

    let res: { ok: boolean; mode: "interjected" | "run_now" };
    try {
      res = await agentDesktopBridge.interjectSession(conv.id, {
        id: item.id,
        prompt: item.prompt,
        attachments: item.attachments,
      });
    } catch {
      res = { ok: false, mode: "run_now" };
    }

    // Race-safe fallback: if the backend run finished right before IPC arrived, run immediately!
    if (res.mode === "run_now") {
      if (!get().conversations.some((c) => c.id === conv.id)) return;
      set((s) => {
        if (!s.conversations.some((c) => c.id === conv.id)) return {};
        const cur = s.pendingInterjectionsByConversation[conv.id] ?? [];
        return {
          pendingInterjectionsByConversation: {
            ...s.pendingInterjectionsByConversation,
            [conv.id]: cur.filter((p) => p.id !== item.id),
          },
        };
      });
      await get().sendPrompt(item.prompt, {
        conversationId: conv.id,
        attachments: item.attachments,
        keepComposer: true,
      });
    }
  },

  promoteQueuedToInterject: async (conversationId, queuedId) => {
    const list = get().queuedMessagesByConversation[conversationId] ?? [];
    const target = list.find((item) => item.id === queuedId);
    if (!target) return;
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
      const mergedAtts = [...s.composerAttachments];
      for (const att of target.attachments) {
        if (!mergedAtts.some((a) => a.path === att.path)) {
          mergedAtts.push(att);
        }
      }
      return {
        composerDraft: s.composerDraft.trim()
          ? `${s.composerDraft.trim()}\n${target.prompt}`
          : target.prompt,
        composerAttachments: mergedAtts,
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
    const state = get();
    const conv = state.conversations.find((c) => c.id === conversationId);
    if (!conv || conv.status !== "idle") return;
    const queue = state.queuedMessagesByConversation[conversationId] ?? [];
    if (queue.length === 0) return;

    const [nextItem, ...rest] = queue;
    set((s) => ({
      queuedMessagesByConversation: {
        ...s.queuedMessagesByConversation,
        [conversationId]: rest,
      },
    }));

    await get().sendPrompt(nextItem.prompt, {
      conversationId,
      attachments: nextItem.attachments,
      keepComposer: true,
    });
  },

  cancelActiveRun: async () => {
    const state = get();
    const conv = state.conversations.find((c) => c.id === state.activeConversationId);
    if (!conv) return;
    const runId = conv.activeRunId;

    // Clear unabsorbed pending interjections (backend drains them on stop), while preserving queued prompts!
    if ((state.pendingInterjectionsByConversation[conv.id]?.length ?? 0) > 0) {
      set((s) => ({
        pendingInterjectionsByConversation: {
          ...s.pendingInterjectionsByConversation,
          [conv.id]: [],
        },
      }));
    }

    // Record runId as cancelled BEFORE optimistic UI reset so any late IPC events from this run are dropped
    markRunCancelled(runId);

    // Immediate optimistic UI cancellation so the user gets instant response
    get().applyAgentEvent({
      type: "run_cancelled",
      runId: runId || "__manual_stop__",
      conversationId: conv.id,
      timestamp: Date.now(),
    });

    // Stop active LLM run, pending approvals, queued callbacks, and all running commands/MCP/subagents for this session
    await agentDesktopBridge.cancelSession(conv.id, runId);
    const [remaining, resumable] = await Promise.all([
      agentDesktopBridge.listTasks(),
      agentDesktopBridge.listResumableSessions(),
    ]);
    const resMap: Record<string, ResumableSessionInfo> = {};
    for (const s of resumable) resMap[s.id] = s;
    set({ runningTasks: remaining, resumableSessions: resMap });
  },

  resumeActiveSession: async () => {
    const state = get();
    const conv = state.conversations.find((c) => c.id === state.activeConversationId);
    if (!conv || conv.status === "running") return;
    const resolvedModel = resolveConversationModel(conv, state.agentConfig);
    if (resolvedModel && (!conv.providerId || !conv.modelId)) {
      set((s) => ({
        conversations: s.conversations.map((c) =>
          c.id === conv.id
            ? { ...c, providerId: resolvedModel.providerId, modelId: resolvedModel.modelId }
            : c
        ),
      }));
    }
    // Resume silently from persisted snapshot — NEVER creates or sends a user chat message!
    await agentDesktopBridge.resumeSession(conv.id, {
      mode: state.agentMode,
      providerId: resolvedModel?.providerId,
      model: resolvedModel?.modelId,
      locale: state.locale,
    });
  },

  cancelTask: async (taskId) => {
    await agentDesktopBridge.cancelTask(taskId);
    const remaining = await agentDesktopBridge.listTasks();
    set({ runningTasks: remaining });
  },

  loadSubagentsForConversation: async (parentConversationId) => {
    const records = await agentDesktopBridge.listSubagentSessions(parentConversationId);
    if (!records || records.length === 0) return;
    set((state) => {
      if (!state.conversations.some((c) => c.id === parentConversationId)) return {};
      const next = { ...state.subagentsById };
      for (const r of records) {
        const existing = next[r.id];
        // Never overwrite rich live-in-memory subagent state (running, completed, failed, diffs, errors)
        // with a lossy disk hydration unless the in-memory copy is empty and disk is strictly newer.
        if (existing) {
          const existingHasContent = (existing.messages[0]?.blocks.length ?? 0) > 0;
          if (existingHasContent || existing.status !== "running" || r.updatedAt <= existing.updatedAt) {
            continue;
          }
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
    const sub = get().subagentsById[subagentId];
    if (sub?.taskId) {
      await agentDesktopBridge.cancelTask(sub.taskId);
    }
    await agentDesktopBridge.cancelSession(subagentId);
    const remaining = await agentDesktopBridge.listTasks();
    set((state) => {
      const cur = state.subagentsById[subagentId];
      const cancelNote = TRANSLATIONS[state.locale].store.cancelledByUser;
      return {
        runningTasks: remaining,
        subagentsById: cur
          ? {
              ...state.subagentsById,
              [subagentId]: {
                ...cur,
                status: "cancelled",
                liveFocus: undefined,
                updatedAt: Date.now(),
                messages: cur.messages.map((m) => ({
                  ...m,
                  status: m.status === "streaming" || m.status === "waiting_approval" ? "cancelled" : m.status,
                  blocks: sanitizeFinishedBlocks(m.blocks, cancelNote),
                })),
              },
            }
          : state.subagentsById,
      };
    });
  },

  resolveApproval: async (conversationId, runId, approvalId, decision) => {
    const sub = get().subagentsById[conversationId];
    get().applyAgentEvent({
      type: "approval_resolved",
      runId,
      conversationId,
      timestamp: Date.now(),
      approvalId,
      decision,
      ...(sub
        ? {
            isSubagentEvent: true,
            parentConversationId: sub.parentConversationId,
            subagentSessionId: sub.id,
          }
        : {}),
    });
    await electronRuntime.resolveApproval(runId, conversationId, approvalId, decision);
  },

  applyAgentEvent: (event) => {
    let shouldAutoDequeueConvId: string | null = null;
    set((state) => {
      const nextTrace = [event, ...state.eventTrace].slice(0, 250);
      let nextArtifacts = state.artifacts;
      let nextActiveArtifactId = state.activeArtifactId;
      let nextSidePaneOpen = state.sidePaneOpen;
      let nextSidePaneTab = state.sidePaneTab;
      let nextSidePaneTabs = state.sidePaneTabs;
      let nextActiveSidePaneTabId = state.activeSidePaneTabId;
      let nextSidePaneWidth = state.sidePaneWidth;
      let nextDiffsByConv = state.diffsByConversation;
      let nextContextByConv = state.contextByConversation;
      let nextQueuedMessages = state.queuedMessagesByConversation;
      let nextPendingInterjections = state.pendingInterjectionsByConversation;

      if (event.type === "context_updated") {
        const isKnownConv = state.conversations.some((c) => c.id === event.conversationId);
        if (isKnownConv) {
          nextContextByConv = {
            ...nextContextByConv,
            [event.conversationId]: event.breakdown,
          };
        }
      }

      // Route ALL subagent events exclusively into `subagentsById` (live chat-like view in Right Side Pane!)
      if (event.type === "subagent_spawned" || event.isSubagentEvent) {
        const subId = event.subagentSessionId || event.conversationId;
        const existing = state.subagentsById[subId];
        const parentId = event.parentConversationId || existing?.parentConversationId || "";
        const rootConvId = resolveRootConversationId(parentId, state.subagentsById);
        // Drop late events for deleted parent conversations so zombie subagents/diffs never resurrect
        if (rootConvId && !state.conversations.some((c) => c.id === rootConvId)) {
          return { eventTrace: nextTrace };
        }
        // Ignore late streaming/tool/approval deltas for subagents that already terminated
        const isSubTerminal =
          existing &&
          (existing.status === "cancelled" ||
            existing.status === "completed" ||
            existing.status === "failed");
        if (isSubTerminal && event.type !== "subagent_spawned") {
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

        const upsertSubBlock = (
          blocks: AssistantBlock[],
          matchId: string,
          updateFn: (b: AssistantBlock) => AssistantBlock,
          createFn: () => AssistantBlock
        ): AssistantBlock[] => {
          const i = blocks.findIndex((b) => b.id === matchId);
          if (i === -1) return [...blocks, createFn()];
          const copy = [...blocks];
          copy[i] = updateFn(copy[i]);
          return copy;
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
                  blocks:
                    event.initialPlan && event.initialPlan.length > 0
                      ? [{ kind: "steps", id: `${event.runId}-plan`, steps: event.initialPlan }]
                      : [],
                  status: "streaming",
                  createdAt: event.timestamp,
                },
              ],
              startedAt: event.timestamp,
              updatedAt: event.timestamp,
            };
            break;

          case "run_started":
            nextSub = { ...nextSub, status: "running", messages: [{ ...msg, status: "streaming" }] };
            break;

          case "focus_updated":
            nextSub = { ...nextSub, liveFocus: event.focus };
            break;

          case "thinking_delta":
            nextSub = {
              ...nextSub,
              messages: [
                {
                  ...msg,
                  blocks: upsertSubBlock(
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

          case "steps_updated": {
            const idx = msg.blocks.findIndex((b) => b.kind === "steps");
            const nextBlocks: AssistantBlock[] =
              event.steps.length === 0
                ? msg.blocks.filter((b) => b.kind !== "steps")
                : idx !== -1
                  ? msg.blocks.map((b, i) =>
                      i === idx ? { kind: "steps", id: b.id, steps: event.steps } : b
                    )
                  : [...msg.blocks, { kind: "steps", id: event.blockId, steps: event.steps }];
            nextSub = {
              ...nextSub,
              plan: event.steps,
              messages: [{ ...msg, blocks: nextBlocks }],
            };
            break;
          }

          case "tool_started":
            nextSub = {
              ...nextSub,
              messages: [
                {
                  ...msg,
                  blocks: upsertSubBlock(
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
                  blocks: msg.blocks.map((b) =>
                    b.kind === "tool_call" && b.id === event.toolCallId
                      ? { ...b, output: event.output }
                      : b
                  ),
                },
              ],
            };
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
            const cbBlock: AssistantBlock = {
              kind: "tool_call",
              id: `cb-block-${event.callback.id}`,
              name:
                event.callback.kind === "subagent"
                  ? "subagent_callback"
                  : event.callback.kind === "mcp"
                    ? "mcp_callback"
                    : "exec_callback",
              category: event.callback.kind === "command" ? "terminal" : "mcp",
              summary: event.callback.summary,
              input: {
                taskId: event.callback.taskId,
                targetSessionId: event.callback.targetSessionId,
                sourceSessionId: event.callback.sourceSessionId,
                status: event.callback.status,
              },
              output: JSON.stringify(event.callback.payload, null, 2),
              status:
                event.callback.status === "completed" ||
                event.callback.status === "checkpoint"
                  ? "success"
                  : "error",
            };
            nextSub = {
              ...nextSub,
              messages: [{ ...msg, blocks: [...msg.blocks, cbBlock] }],
            };
            break;
          }

          case "approval_requested":
            nextSub = {
              ...nextSub,
              messages: [
                {
                  ...msg,
                  status: "waiting_approval",
                  blocks: upsertSubBlock(
                    msg.blocks,
                    event.approvalId,
                    (b) => b,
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
                  blocks: upsertSubBlock(
                    msg.blocks,
                    event.blockId,
                    (b) => (b.kind === "text" ? { ...b, content: b.content + event.delta } : b),
                    () => ({ kind: "text", id: event.blockId, content: event.delta })
                  ),
                },
              ],
            };
            break;

          case "run_completed":
            nextSub = {
              ...nextSub,
              status: "completed",
              liveFocus: undefined,
              messages: [
                {
                  ...msg,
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
              liveFocus: undefined,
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
              liveFocus: undefined,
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
      const nextConversations = state.conversations.map((conv) => {
        if (conv.id !== event.conversationId) return conv;

        const isManualStop = event.runId === "__manual_stop__";
        // Strict active-run match: once Stop clears `conv.activeRunId`, late in-flight IPC events
        // from the dying run CANNOT bypass this guard!
        const isStaleRunEvent =
          !isManualStop && (!conv.activeRunId || conv.activeRunId !== event.runId);

        if (event.type === "run_started") {
          // Never let a stale run_started clobber a different active run on this conversation
          if (conv.activeRunId && conv.activeRunId !== event.runId) {
            return conv;
          }
        }

        const hasAssistantForRun = conv.messages.some(
          (m) => m.role === "assistant" && m.runId === event.runId
        );
        let baseMessages = conv.messages;
        if (event.type === "run_started" && !hasAssistantForRun) {
          const lastMsg = conv.messages[conv.messages.length - 1];
          // On snapshot resume, continue streaming seamlessly on the existing assistant block
          // with ZERO fake user message and ZERO extra bubble!
          if (event.isResume && lastMsg && lastMsg.role === "assistant") {
            baseMessages = conv.messages.map((m, idx) =>
              idx === conv.messages.length - 1 && m.role === "assistant"
                ? {
                    ...m,
                    runId: event.runId,
                    status: "streaming" as const,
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

        const upsertBlock = (
          blocks: AssistantBlock[],
          matchId: string,
          updateFn: (existing: AssistantBlock) => AssistantBlock,
          createFn: () => AssistantBlock
        ): AssistantBlock[] => {
          const idx = blocks.findIndex((b) => b.id === matchId);
          if (idx === -1) return [...blocks, createFn()];
          const copy = [...blocks];
          copy[idx] = updateFn(copy[idx]);
          return copy;
        };

        switch (event.type) {
          case "run_started":
            return {
              ...conv,
              status: "running" as const,
              activeRunId: event.runId,
              messages: baseMessages,
              updatedAt: event.timestamp,
            };

          case "context_updated":
            return conv;

          case "callback_received": {
            const cbBlock: AssistantBlock = {
              kind: "tool_call",
              id: `cb-block-${event.callback.id}`,
              name:
                event.callback.kind === "subagent"
                  ? "subagent_callback"
                  : event.callback.kind === "mcp"
                    ? "mcp_callback"
                    : "exec_callback",
              category: event.callback.kind === "command" ? "terminal" : "mcp",
              summary: event.callback.summary,
              input: {
                taskId: event.callback.taskId,
                targetSessionId: event.callback.targetSessionId,
                sourceSessionId: event.callback.sourceSessionId,
                status: event.callback.status,
              },
              output: JSON.stringify(event.callback.payload, null, 2),
              status:
                event.callback.status === "completed" ||
                event.callback.status === "checkpoint"
                  ? "success"
                  : "error",
            };
            // If an assistant turn is currently streaming/waiting_approval, append chronologically INSIDE it
            const streamingIdx = baseMessages.findIndex(isActiveMsg);
            if (streamingIdx !== -1) {
              return {
                ...conv,
                updatedAt: event.timestamp,
                messages: baseMessages.map((m, i) =>
                  i === streamingIdx && m.role === "assistant"
                    ? { ...m, blocks: [...m.blocks, cbBlock] }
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
            return { ...conv, liveFocus: event.focus, updatedAt: event.timestamp };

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
            return {
              ...conv,
              currentPlan: event.steps,
              messages:
                event.steps.length === 0
                  ? updateAssistant((msg) => ({
                      ...msg,
                      blocks: msg.blocks.filter((b) => b.kind !== "steps"),
                    }))
                  : updateAssistant((msg) => {
                      const existingIdx = msg.blocks.findIndex((b) => b.kind === "steps");
                      if (existingIdx !== -1) {
                        const copy = [...msg.blocks];
                        copy[existingIdx] = {
                          kind: "steps",
                          id: copy[existingIdx].id,
                          steps: event.steps,
                        };
                        return { ...msg, blocks: copy };
                      }
                      return {
                        ...msg,
                        blocks: [
                          ...msg.blocks,
                          { kind: "steps", id: event.blockId, steps: event.steps },
                        ],
                      };
                    }),
            };

          case "tool_started":
            if (isStaleRunEvent) return conv;
            return {
              ...conv,
              messages: updateAssistant(
                (msg) => ({
                  ...msg,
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
                  blocks: msg.blocks.map((b) =>
                    b.kind === "tool_call" && b.id === event.toolCallId
                      ? { ...b, output: event.output }
                      : b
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
                  (b) => b,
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
            const doc: ArtifactDocument = {
              id: event.id,
              conversationId: conv.id,
              title: event.title,
              kind: event.kind,
              summary: event.summary,
              content: event.content,
              requestFeedback: event.requestFeedback,
              feedbackStatus: event.requestFeedback ? "pending" : undefined,
              updatedAt: event.timestamp,
            };
            nextArtifacts = { ...nextArtifacts, [doc.id]: doc };
            if (conv.id === state.activeConversationId) {
              nextActiveArtifactId = doc.id;
              const tabRes = upsertSidePaneTab(
                nextSidePaneTabs,
                nextActiveSidePaneTabId,
                nextSidePaneWidth,
                "artifacts",
                { artifactId: doc.id }
              );
              nextSidePaneOpen = tabRes.sidePaneOpen;
              nextSidePaneTab = tabRes.sidePaneTab;
              nextSidePaneTabs = tabRes.sidePaneTabs;
              nextActiveSidePaneTabId = tabRes.activeSidePaneTabId;
              nextSidePaneWidth = tabRes.sidePaneWidth;
              nextBrowserFullView = false;
            }

            const refBlockId = `art-ref-${doc.id}`;
            return {
              ...conv,
              messages: updateAssistant((msg) => ({
                ...msg,
                blocks: upsertBlock(
                  msg.blocks,
                  refBlockId,
                  () => ({
                    kind: "artifact_ref",
                    id: refBlockId,
                    artifactId: doc.id,
                    title: doc.title,
                    artifactKind: doc.kind,
                    summary: doc.summary,
                  }),
                  () => ({
                    kind: "artifact_ref",
                    id: refBlockId,
                    artifactId: doc.id,
                    title: doc.title,
                    artifactKind: doc.kind,
                    summary: doc.summary,
                  })
                ),
              })),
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

          case "interjection_absorbed": {
            if (isStaleRunEvent) return conv;
            const curPending = nextPendingInterjections[conv.id];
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
              attachments: (event.attachments || []).map((a) => ({
                id: a.id || makeId("att"),
                name: a.name,
                path: a.path,
                kind: a.kind === "folder" || a.kind === "image" ? a.kind : "file",
              })),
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
              updatedAt: event.timestamp,
              messages: [...frozenMessages, interjectedUserMsg, continuationAssistantMsg],
            };
          }

          case "run_completed": {
            if (isStaleRunEvent) return conv;
            // If user sent a mid-run interjection right as the backend finished (unabsorbed),
            // preserve it at the front of the queue and auto-dispatch it so nothing is ever lost!
            const curPending = nextPendingInterjections[conv.id];
            if (curPending && curPending.length > 0) {
              nextPendingInterjections = {
                ...nextPendingInterjections,
                [conv.id]: [],
              };
              nextQueuedMessages = {
                ...nextQueuedMessages,
                [conv.id]: [...curPending, ...(nextQueuedMessages[conv.id] ?? [])],
              };
            }
            if ((nextQueuedMessages[conv.id]?.length ?? 0) > 0) {
              shouldAutoDequeueConvId = conv.id;
            }
            const hasMatchingMsg = baseMessages.some(
              (m) => m.role === "assistant" && m.runId === event.runId
            );
            const finalizeMsg = (msg: AssistantMessage): AssistantMessage => ({
              ...msg,
              status: "done",
              blocks: sanitizeFinishedBlocks(msg.blocks),
            });
            return {
              ...conv,
              status: "idle" as const,
              liveFocus: undefined,
              activeRunId: undefined,
              updatedAt: event.timestamp,
              messages: hasMatchingMsg
                ? updateAssistant(finalizeMsg)
                : baseMessages.map((m) => (isActiveMsg(m) ? finalizeMsg(m) : m)),
            };
          }

          case "run_cancelled": {
            if (isStaleRunEvent) return conv;
            markRunCancelled(event.runId);
            const curPending = nextPendingInterjections[conv.id];
            if (curPending && curPending.length > 0) {
              nextPendingInterjections = {
                ...nextPendingInterjections,
                [conv.id]: [],
              };
            }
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
              liveFocus: undefined,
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
            const curPending = nextPendingInterjections[conv.id];
            if (curPending && curPending.length > 0) {
              nextPendingInterjections = {
                ...nextPendingInterjections,
                [conv.id]: [],
              };
            }
            const hasMatchingMsg = Boolean(matchingMsg);
            const hasAnyActiveMsg = baseMessages.some(isActiveMsg);
            const failMsg = (msg: AssistantMessage): AssistantMessage => ({
              ...msg,
              status: "error",
              errorMessage: event.message,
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
                      createdAt: event.timestamp,
                    },
                  ];
            return {
              ...conv,
              status: "idle" as const,
              liveFocus: undefined,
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
        artifacts: nextArtifacts,
        activeArtifactId: nextActiveArtifactId,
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
        eventTrace: nextTrace,
      };
    });

    if (shouldAutoDequeueConvId) {
      const convIdToDequeue = shouldAutoDequeueConvId;
      queueMicrotask(() => {
        void get().dispatchNextQueuedPrompt(convIdToDequeue);
      });
    }
  },

  clearEventTrace: () => set({ eventTrace: [] }),
}));

// Scoped auto-persist: ONLY triggers when one of the 8 persisted slices actually changes
// (ignores keystrokes, splitter widths, 1.5s task polls, browser ticks, and event trace!)
useAppStore.subscribe((state, prev) => {
  if (
    state.theme === prev.theme &&
    state.density === prev.density &&
    state.projects === prev.projects &&
    state.activeProjectId === prev.activeProjectId &&
    state.conversations === prev.conversations &&
    state.activeConversationId === prev.activeConversationId &&
    state.artifacts === prev.artifacts &&
    state.diffsByConversation === prev.diffsByConversation
  ) {
    return;
  }
  schedulePersist(state);
});

if (typeof window !== "undefined") {
  window.addEventListener("beforeunload", () => {
    flushPersistNow(useAppStore.getState());
  });
}

export function useI18n(): Messages {
  const locale = useAppStore((s) => s.locale);
  return TRANSLATIONS[locale];
}
