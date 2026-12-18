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
function schedulePersist(state: AppState) {
  if (typeof window === "undefined") return;
  if (persistTimer) clearTimeout(persistTimer);
  persistTimer = setTimeout(() => {
    const payload: PersistedWorkspaceData = {
      theme: state.theme,
      density: state.density,
      projects: state.projects,
      activeProjectId: state.activeProjectId,
      conversations: state.conversations,
      activeConversationId: state.activeConversationId,
      artifacts: state.artifacts,
      diffsByConversation: state.diffsByConversation,
    };
    try {
      window.localStorage.setItem(WORKSPACE_STATE_KEY, JSON.stringify(payload));
    } catch {
      // Ignore quota exceeded
    }
  }, 200);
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

  // Composer State
  composerDraft: string;
  composerAttachments: AttachmentRef[];
  agentMode: AgentMode;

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

  // Real Agent Loop Dispatch
  sendPrompt: (promptOverride?: string) => Promise<void>;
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
      const activeProj =
        updatedProjects.find((p) => p.id === state.activeProjectId) || updatedProjects[0];
      return {
        defaultWorkspacePath: ws.path,
        projects: updatedProjects,
        workspace: { name: activeProj.name, path: activeProj.path },
      };
    });
    await get().loadDir("");
  },

  initBrowser: async () => {
    const [state, info, tools] = await Promise.all([
      browserBridge.getState(),
      browserBridge.getSessionInfo(),
      browserBridge.listTools(),
    ]);
    set((s) => ({
      browserState: state ?? s.browserState,
      browserSessionInfo: info ?? s.browserSessionInfo,
      browserTools: tools,
    }));
    const unsub = browserBridge.onStateChange((next) => {
      set({ browserState: next });
      void browserBridge.getSessionInfo().then((sessionInfo) => {
        if (sessionInfo) set({ browserSessionInfo: sessionInfo });
      });
    });
    return unsub;
  },

  initAgent: async () => {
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

    const [config, skills, coreTools, mcpServers, runningTasks, autoRes, subRecords, backendSessions] =
      await Promise.all([
        agentDesktopBridge.getConfig(),
        agentDesktopBridge.getSkills(),
        agentDesktopBridge.listCoreTools(),
        agentDesktopBridge.listMcpServers(),
        agentDesktopBridge.listTasks(),
        agentDesktopBridge.triggerAutoResume(),
        agentDesktopBridge.listSubagentSessions(),
        agentDesktopBridge.listSessions(150),
      ]);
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
    const defaultModel = resolveConversationModel(null, config);
    set((prev) => ({
      agentConfig: config,
      skillsSnapshot: skills,
      coreTools,
      mcpServers,
      runningTasks,
      resumableSessions: toResumableMap(autoRes.resumable),
      subagentsById: { ...hydratedSubs, ...prev.subagentsById },
      conversations: prev.conversations.map((c) => {
        let next = c;
        if (backendPlanByConv.has(c.id)) {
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

    return () => {
      unsubEvent();
      unsubSkills();
      unsubMcp();
      unsubTasks();
      unsubResumable();
    };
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
    const convId = get().activeConversationId;
    if (!convId) return;
    await get().sendPrompt("/compact");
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
      window.localStorage.setItem(LOCALE_STORAGE_KEY, locale);
    }
    syncDocumentLocale(locale);
    set((state) => ({
      locale,
      projects: state.projects.map((p) =>
        p.id === DEFAULT_PROJ_ID
          ? { ...p, name: TRANSLATIONS[locale].store.defaultProjectName }
          : p
      ),
    }));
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
  setCommandPaletteOpen: (open) => set({ commandPaletteOpen: open }),
  setSettingsOpen: (open) => set({ settingsOpen: open }),
  setAddProjectModalOpen: (open) => set({ addProjectModalOpen: open }),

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
    const proj = get().projects.find((p) => p.id === projectId);
    if (!proj) return;
    const pathChanged = proj.path !== get().workspace.path;
    set({
      activeProjectId: proj.id,
      workspace: { name: proj.name, path: proj.path },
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
      await get().loadDir("");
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

    set({
      projects: remainingProjects,
      conversations: nextConvs,
      activeConversationId: nextActiveConvId,
      activeProjectId: nextProj.id,
      workspace: { name: nextProj.name, path: nextProj.path },
      dirCache: {},
      expandedDirs: {},
      selectedFilePath: null,
      selectedFileContent: null,
    });
    void get().loadDir("");
  },

  loadDir: async (relPath = "") => {
    const ws = get().workspace;
    try {
      const entries = await listWorkspaceDir(ws.path, relPath || undefined);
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
    set((s) => ({
      ...upsertSidePaneTab(s.sidePaneTabs, s.activeSidePaneTabId, s.sidePaneWidth, "files", {
        filePath: relPath,
      }),
      selectedFilePath: relPath,
      loadingFile: true,
    }));
    try {
      const content = await readWorkspaceFile(get().workspace.path, relPath);
      set({ selectedFileContent: content, loadingFile: false });
    } catch (err) {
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
    set((s) => {
      const remaining = s.conversations.filter((c) => c.id !== id);
      if (remaining.length === 0) {
        const defaultProj = s.projects.find((p) => p.isDefault) || s.projects[0];
        const freshId = makeId("conv");
        const now = Date.now();
        const defModel = resolveConversationModel(null, s.agentConfig);
        return {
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
        };
      }
      const nextActive =
        s.activeConversationId === id ? remaining[0].id : s.activeConversationId;
      const nextConv = remaining.find((c) => c.id === nextActive)!;
      const nextProj =
        s.projects.find((p) => p.id === nextConv.projectId) || s.projects[0];
      return {
        conversations: remaining,
        activeConversationId: nextActive,
        activeProjectId: nextProj.id,
        workspace: { name: nextProj.name, path: nextProj.path },
      };
    });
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

  sendPrompt: async (promptOverride) => {
    const state = get();
    const text = (promptOverride ?? state.composerDraft).trim();
    if (!text) return;

    if (text === "/clear") {
      set({ composerDraft: "", composerAttachments: [] });
      get().createConversation();
      return;
    }

    const conv = state.conversations.find((c) => c.id === state.activeConversationId);
    if (!conv || conv.status === "running" || conv.status === "waiting_approval") {
      return;
    }

    const runId = makeId("run");
    const now = Date.now();
    const attachments = [...state.composerAttachments];
    const autoTitle =
      conv.messages.length === 0
        ? text.replace(/^\/\S+\s*/, "").slice(0, 42) || text.slice(0, 42)
        : conv.title;

    const userMsg = {
      id: makeId("msg-u"),
      role: "user" as const,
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
      composerDraft: promptOverride ? s.composerDraft : "",
      composerAttachments: [],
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
              // Clear previous turn's active plan immediately; the model will set a fresh plan
              // for this turn (or explicitly adopt prior unfinished steps) via `plan.set`.
              currentPlan: [],
              messages: [...c.messages, userMsg, assistantMsg],
            }
          : c
      ),
    }));

    await electronRuntime.startRun(
      {
        runId,
        conversationId: conv.id,
        workspacePath: conv.workspacePath || get().workspace.path,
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

  cancelActiveRun: async () => {
    const state = get();
    const conv = state.conversations.find((c) => c.id === state.activeConversationId);
    if (!conv) return;
    const runId = conv.activeRunId;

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
      const next = { ...state.subagentsById };
      for (const r of records) {
        // Prefer live-streaming state if already actively receiving events in memory
        const existing = next[r.id];
        if (existing && existing.status === "running" && existing.messages[0]?.blocks.length > 0) {
          continue;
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
    set({ activeSubagentId: subagentId });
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
              },
            }
          : state.subagentsById,
      };
    });
  },

  resolveApproval: async (conversationId, runId, approvalId, decision) => {
    get().applyAgentEvent({
      type: "approval_resolved",
      runId,
      conversationId,
      timestamp: Date.now(),
      approvalId,
      decision,
    });
    await electronRuntime.resolveApproval(runId, conversationId, approvalId, decision);
  },

  applyAgentEvent: (event) => {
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

      if (event.type === "context_updated") {
        nextContextByConv = {
          ...nextContextByConv,
          [event.conversationId]: event.breakdown,
        };
      }

      // Route ALL subagent events exclusively into `subagentsById` (live chat-like view in Right Side Pane!)
      if (event.type === "subagent_spawned" || event.isSubagentEvent) {
        const subId = event.subagentSessionId || event.conversationId;
        const existing = state.subagentsById[subId];
        const parentId = event.parentConversationId || existing?.parentConversationId || "";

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
              idx !== -1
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
                  blocks: msg.blocks.map((b) =>
                    b.kind === "thinking" && b.streaming ? { ...b, streaming: false } : b
                  ),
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
                  blocks: msg.blocks.map((b) => {
                    if (b.kind === "thinking" && b.streaming) return { ...b, streaming: false };
                    if (b.kind === "tool_call" && b.status === "running") {
                      return {
                        ...b,
                        status: "error",
                        output: TRANSLATIONS[state.locale].store.cancelledByUser,
                      };
                    }
                    return b;
                  }),
                },
              ],
            };
            break;

          case "run_error":
            nextSub = {
              ...nextSub,
              status: "failed",
              liveFocus: undefined,
              messages: [{ ...msg, status: "error", errorMessage: event.message }],
            };
            break;

          default:
            break;
        }

        const nextActiveSubId =
          event.type === "subagent_spawned" &&
          parentId === state.activeConversationId &&
          !state.activeSubagentId
            ? subId
            : state.activeSubagentId;

        return {
          subagentsById: { ...state.subagentsById, [subId]: nextSub },
          activeSubagentId: nextActiveSubId,
          contextByConversation: nextContextByConv,
          eventTrace: nextTrace,
        };
      }

      const nextConversations = state.conversations.map((conv) => {
        if (conv.id !== event.conversationId) return conv;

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
                ? { ...m, runId: event.runId, status: "streaming" as const }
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
          updater: (msg: AssistantMessage) => AssistantMessage
        ) =>
          baseMessages.map((m) =>
            m.role === "assistant" && m.runId === event.runId ? updater(m) : m
          );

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
            // If an assistant turn is currently streaming, append chronologically INSIDE it
            // instead of floating a detached bubble after the streaming turn!
            const streamingIdx = baseMessages.findIndex(
              (m) => m.role === "assistant" && m.status === "streaming"
            );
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
            return { ...conv, liveFocus: event.focus, updatedAt: event.timestamp };

          case "thinking_delta":
            return {
              ...conv,
              updatedAt: event.timestamp,
              messages: updateAssistant((msg) => ({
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
              })),
            };

          case "thinking_done":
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
            return {
              ...conv,
              currentPlan: event.steps,
              messages:
                event.steps.length === 0
                  ? baseMessages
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
            return {
              ...conv,
              messages: updateAssistant((msg) => ({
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
              })),
            };

          case "tool_output_delta":
            return {
              ...conv,
              updatedAt: event.timestamp,
              messages: updateAssistant((msg) => ({
                ...msg,
                blocks: msg.blocks.map((b) =>
                  b.kind === "tool_call" && b.id === event.toolCallId
                    ? { ...b, output: event.output }
                    : b
                ),
              })),
            };

          case "tool_completed":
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

          case "approval_resolved":
            return {
              ...conv,
              status: "running" as const,
              messages: updateAssistant((msg) => ({
                ...msg,
                status: "streaming",
                blocks: msg.blocks.map((b) =>
                  b.kind === "approval" && b.id === event.approvalId
                    ? { ...b, status: event.decision }
                    : b
                ),
              })),
            };

          case "artifact_upserted": {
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
            return {
              ...conv,
              updatedAt: event.timestamp,
              messages: updateAssistant((msg) => ({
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
              })),
            };

          case "run_completed":
            return {
              ...conv,
              status: "idle" as const,
              liveFocus: undefined,
              activeRunId: undefined,
              updatedAt: event.timestamp,
              messages: updateAssistant((msg) => ({
                ...msg,
                status: "done",
                blocks: msg.blocks.map((b) =>
                  b.kind === "thinking" && b.streaming ? { ...b, streaming: false } : b
                ),
              })),
            };

          case "run_cancelled": {
            const hasMatchingMsg = baseMessages.some(
              (m) => m.role === "assistant" && m.runId === event.runId
            );
            const cleanBlocks = (msg: AssistantMessage): AssistantMessage => ({
              ...msg,
              status: msg.status === "streaming" ? "cancelled" : msg.status,
              blocks: msg.blocks.map((b) => {
                if (b.kind === "thinking" && b.streaming) {
                  return { ...b, streaming: false };
                }
                if (b.kind === "tool_call" && b.status === "running") {
                  return {
                    ...b,
                    status: "error",
                    output: TRANSLATIONS[state.locale].store.cancelledByUser,
                  };
                }
                if (b.kind === "approval" && b.status === "pending") {
                  return { ...b, status: "rejected" };
                }
                if (b.kind === "steps") {
                  return {
                    ...b,
                    steps: b.steps.map((s) =>
                      s.status === "in_progress" ? { ...s, status: "skipped" } : s
                    ),
                  };
                }
                return b;
              }),
            });
            return {
              ...conv,
              status: "idle" as const,
              liveFocus: undefined,
              activeRunId: undefined,
              updatedAt: event.timestamp,
              messages: hasMatchingMsg
                ? updateAssistant(cleanBlocks)
                : baseMessages.map((m) =>
                    m.role === "assistant" && m.status === "streaming" ? cleanBlocks(m) : m
                  ),
            };
          }

          case "run_error":
            return {
              ...conv,
              status: "idle" as const,
              liveFocus: undefined,
              activeRunId: undefined,
              updatedAt: event.timestamp,
              messages: updateAssistant((msg) => ({
                ...msg,
                status: "error",
                errorMessage: event.message,
              })),
            };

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
        diffsByConversation: nextDiffsByConv,
        contextByConversation: nextContextByConv,
        eventTrace: nextTrace,
      };
    });
  },

  clearEventTrace: () => set({ eventTrace: [] }),
}));

// Auto-persist real projects, conversations, artifacts, theme & density
useAppStore.subscribe((state) => {
  schedulePersist(state);
});

export function useI18n(): Messages {
  const locale = useAppStore((s) => s.locale);
  return TRANSLATIONS[locale];
}
