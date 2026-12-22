import { DEFAULT_HARD_CONSTRAINTS, upgradePlanRule } from "../../shared/planning";
import type {
  AgentConfig,
  AgentEvent,
  BillingSettings,
  ConfiguredModel,
  ContextBreakdown,
  CoreToolInfo,
  FetchModelsResult,
  FileContent,
  FileEntry,
  FilePreviewPayload,
  LlmProvider,
  McpServerStatus,
  McpTransport,
  ModelPricingRule,
  ProviderConfig,
  ResumableSessionInfo,
  SessionSummaryRecord,
  SkillsSnapshot,
  SubagentSessionRecord,
  TrackedTaskSnapshot,
  UsageSnapshot,
  UsageTimeRange,
  WorkspaceInfo,
} from "../types/agent";
import type {
  BrowserBounds,
  BrowserEngineSnapshot,
  BrowserStateChange,
  BrowserSessionInfo,
  BrowserTabMode,
  BrowserToolDefinition,
  BrowserToolResult,
} from "../types/browser";

export function isDesktopRuntime(): boolean {
  return typeof window !== "undefined" && Boolean(window.zeroDesktop);
}

export function isMacDesktop(): boolean {
  return isDesktopRuntime() && window.zeroDesktop?.platform === "darwin";
}

const FALLBACK_WORKSPACE: WorkspaceInfo = {
  path: "~/zero-workspace",
  name: "zero-workspace",
};

const WEB_CONFIG_STORAGE_KEY = "zero.web.agentConfig.v1";

const DEFAULT_AGENT_CONFIG: AgentConfig = {
  providers: [],
  activeProviderId: null,
  activeModelId: null,
  contextWindowTokens: 200_000,
  compactionThreshold: 0.78,
  maxOutputTokens: 4096,
  temperature: 0.2,
  maxIterations: 80,
  thinkingEnabled: true,
  thinkingEffort: "medium",
  autoApprove: true,
  fullAccess: true,
  hardConstraints: [...DEFAULT_HARD_CONSTRAINTS],
};

function readWebConfig(): AgentConfig {
  if (typeof window === "undefined") return DEFAULT_AGENT_CONFIG;
  try {
    const raw = window.localStorage.getItem(WEB_CONFIG_STORAGE_KEY);
    if (!raw) return DEFAULT_AGENT_CONFIG;
    const config = { ...DEFAULT_AGENT_CONFIG, ...(JSON.parse(raw) as Partial<AgentConfig>) };
    return { ...config, hardConstraints: config.hardConstraints.map(upgradePlanRule) };
  } catch {
    return DEFAULT_AGENT_CONFIG;
  }
}

function writeWebConfig(cfg: AgentConfig): AgentConfig {
  if (typeof window !== "undefined") {
    try {
      window.localStorage.setItem(WEB_CONFIG_STORAGE_KEY, JSON.stringify(cfg));
    } catch {
      // ignore storage quota errors in web preview
    }
  }
  return cfg;
}

export const FALLBACK_CORE_TOOLS: CoreToolInfo[] = [
  { name: "browser", description: "共享 Session 浏览器全操控（WebView + Headless）", parameters: {} },
  { name: "artifact", description: "创建或更新当前会话的计划、报告、说明文档与代码产物", parameters: {} },
  { name: "fs", description: "工作区文件读写、编辑、检索与目录管理", parameters: {} },
  { name: "computer", description: "本机系统信息、剪贴板、应用、通知与桌面截图", parameters: {} },
  { name: "skill", description: "三层渐进式 Skill 列举、按需读取与提示词触发创建", parameters: {} },
  { name: "exec", description: "工作区命令执行（阻塞等待或后台异步回调）", parameters: {} },
  { name: "session", description: "跨 Session 列表、读取与检索（含父子链路）", parameters: {} },
  { name: "plan", description: "动态维护并调整当前执行计划（set/update/add/remove）", parameters: {} },
  { name: "subagent", description: "派发配置 5 大核心模块的子 Agent（阻塞或回调）", parameters: {} },
  { name: "wait", description: "阻塞挂载等待运行中命令 / MCP / 子 Agent（支持 20 分钟巡检与重挂）", parameters: {} },
  { name: "mcp", description: "连接并调用 MCP 服务（Streamable HTTP / SSE / Stdio 与 JSON 导入）", parameters: {} },
];

export async function getDefaultWorkspace(): Promise<WorkspaceInfo> {
  if (!window.zeroDesktop) return FALLBACK_WORKSPACE;
  try {
    return await window.zeroDesktop.workspace.getDefault();
  } catch {
    return FALLBACK_WORKSPACE;
  }
}

export async function pickWorkspaceFolder(
  defaultPath?: string,
  title = "选择工作区目录"
): Promise<WorkspaceInfo | null> {
  if (!window.zeroDesktop) return null;
  return window.zeroDesktop.workspace.pickFolder(defaultPath, title);
}

// Electron no longer exposes File.path. Only a real OS-backed file has a path.
export function getDroppedFilePath(file: File): string {
  return window.zeroDesktop?.workspace?.getDroppedFilePath?.(file) || "";
}

export async function pickAttachmentFiles(
  defaultPath?: string,
  title = "选择上下文文件"
): Promise<string[]> {
  if (!window.zeroDesktop) return [];
  return window.zeroDesktop.workspace.pickFiles(defaultPath, title);
}

export async function listWorkspaceDir(
  root: string,
  relPath?: string
): Promise<FileEntry[]> {
  if (!window.zeroDesktop) return [];
  return window.zeroDesktop.workspace.listDir(root, relPath || null);
}

export async function readWorkspaceFile(
  root: string,
  relPath: string
): Promise<FileContent> {
  if (!window.zeroDesktop) {
    throw new Error("请在 Electron 桌面端中访问本地文件（npm run electron:dev）");
  }
  return window.zeroDesktop.workspace.readFile(root, relPath);
}

export async function previewWorkspaceFile(
  root: string,
  targetPath: string,
  options?: { line?: number; endLine?: number }
): Promise<FilePreviewPayload> {
  if (!window.zeroDesktop?.workspace?.previewFile) {
    throw new Error("请在 Electron 桌面端中预览本地文件（npm run electron:dev）");
  }
  return window.zeroDesktop.workspace.previewFile(root, targetPath, options);
}

export async function savePastedImage(payload: {
  dataBase64: string;
  mimeType?: string;
  suggestedName?: string;
}): Promise<{
  path: string;
  name: string;
  mimeType: string;
  size: number;
  dimensions?: { width: number; height: number };
} | null> {
  if (!window.zeroDesktop?.workspace?.savePastedImage) {
    return null;
  }
  return window.zeroDesktop.workspace.savePastedImage(payload);
}

export async function openPathWithSystem(
  root: string,
  targetPath: string
): Promise<{ ok: boolean; error?: string }> {
  if (!window.zeroDesktop?.shell?.openPath) {
    return { ok: false, error: "仅桌面端支持系统默认应用打开" };
  }
  return window.zeroDesktop.shell.openPath(root, targetPath);
}

export async function revealPathInFolder(
  root: string,
  targetPath: string
): Promise<{ ok: boolean }> {
  if (!window.zeroDesktop?.shell?.showItemInFolder) {
    return { ok: false };
  }
  return window.zeroDesktop.shell.showItemInFolder(root, targetPath);
}

export async function searchWorkspaceFiles(
  root: string,
  query: string,
  limit = 20
): Promise<FileEntry[]> {
  if (!window.zeroDesktop) return [];
  return window.zeroDesktop.workspace.searchFiles(root, query, limit);
}

export async function openExternalUrl(url: string): Promise<void> {
  if (window.zeroDesktop) {
    await window.zeroDesktop.shell.openExternal(url);
  } else {
    window.open(url, "_blank", "noopener,noreferrer");
  }
}

export const browserBridge = {
  setActiveConversation: async (id: string) => {
    if (window.zeroDesktop) await window.zeroDesktop.browser.setActiveConversation(id);
  },
  getState: async (): Promise<BrowserEngineSnapshot | null> =>
    window.zeroDesktop ? window.zeroDesktop.browser.getState() : null,
  getSessionInfo: async (): Promise<BrowserSessionInfo | null> =>
    window.zeroDesktop ? window.zeroDesktop.browser.getSessionInfo() : null,
  listTools: async (): Promise<BrowserToolDefinition[]> =>
    window.zeroDesktop ? window.zeroDesktop.browser.listTools() : [],
  attachView: async (bounds: BrowserBounds) => {
    if (window.zeroDesktop) await window.zeroDesktop.browser.attachView(bounds);
  },
  setBounds: async (bounds: BrowserBounds) => {
    if (window.zeroDesktop) await window.zeroDesktop.browser.setBounds(bounds);
  },
  detachView: async () => {
    if (window.zeroDesktop) await window.zeroDesktop.browser.detachView();
  },
  createTab: async (mode: BrowserTabMode, url?: string) =>
    window.zeroDesktop ? window.zeroDesktop.browser.createTab(mode, url) : null,
  closeTab: async (tabId: string) =>
    window.zeroDesktop ? window.zeroDesktop.browser.closeTab(tabId) : false,
  switchTab: async (tabId: string) =>
    window.zeroDesktop ? window.zeroDesktop.browser.switchTab(tabId) : false,
  navigate: async (url: string, tabId?: string, mode?: BrowserTabMode) =>
    window.zeroDesktop ? window.zeroDesktop.browser.navigate(url, tabId, mode) : null,
  goBack: async (tabId?: string) =>
    window.zeroDesktop ? window.zeroDesktop.browser.goBack(tabId) : null,
  goForward: async (tabId?: string) =>
    window.zeroDesktop ? window.zeroDesktop.browser.goForward(tabId) : null,
  reload: async (tabId?: string) =>
    window.zeroDesktop ? window.zeroDesktop.browser.reload(tabId) : null,
  toggleDevTools: async (tabId?: string) => {
    if (window.zeroDesktop) await window.zeroDesktop.browser.toggleDevTools(tabId);
  },
  executeTool: async (
    name: string,
    args?: Record<string, unknown>
  ): Promise<BrowserToolResult> => {
    if (!window.zeroDesktop) {
      return {
        ok: false,
        tool: name,
        error: "请在 Electron 桌面端中运行内置浏览器引擎（npm run electron:dev）。",
        durationMs: 0,
      };
    }
    return window.zeroDesktop.browser.executeTool(name, args);
  },
  clearSession: async (options: { cookies?: boolean; cache?: boolean }) =>
    window.zeroDesktop ? window.zeroDesktop.browser.clearSession(options) : null,
  onStateChange: (listener: (state: BrowserStateChange) => void) =>
    window.zeroDesktop ? window.zeroDesktop.browser.onStateChange(listener) : () => {},
};

export const agentDesktopBridge = {
  getConfig: async (): Promise<AgentConfig> => {
    if (!window.zeroDesktop) return readWebConfig();
    return (await window.zeroDesktop.agent.getConfig()) ?? DEFAULT_AGENT_CONFIG;
  },
  updateConfig: async (patch: Partial<AgentConfig>): Promise<AgentConfig> => {
    if (!window.zeroDesktop) {
      return writeWebConfig({ ...readWebConfig(), ...patch });
    }
    const config = await window.zeroDesktop.agent.updateConfig(patch);
    if (!config) throw new Error("Agent configuration unavailable");
    return config;
  },
  upsertProvider: async (provider: ProviderConfig): Promise<AgentConfig> => {
    if (!window.zeroDesktop) {
      const cur = readWebConfig();
      const exists = cur.providers.some((p) => p.id === provider.id);
      const providers = exists
        ? cur.providers.map((p) => (p.id === provider.id ? provider : p))
        : [...cur.providers, provider];
      const firstEnabled = provider.enabled ? provider.models.find((m) => m.enabled) : undefined;
      return writeWebConfig({
        ...cur,
        providers,
        activeProviderId: cur.activeProviderId ?? (firstEnabled ? provider.id : null),
        activeModelId: cur.activeModelId ?? (firstEnabled ? firstEnabled.id : null),
      });
    }
    const config = await window.zeroDesktop.agent.upsertProvider(provider);
    if (!config) throw new Error("Agent configuration unavailable");
    return config;
  },
  deleteProvider: async (providerId: string): Promise<AgentConfig> => {
    if (!window.zeroDesktop) {
      const cur = readWebConfig();
      const providers = cur.providers.filter((p) => p.id !== providerId);
      return writeWebConfig({
        ...cur,
        providers,
        activeProviderId: cur.activeProviderId === providerId ? null : cur.activeProviderId,
        activeModelId: cur.activeProviderId === providerId ? null : cur.activeModelId,
      });
    }
    return (await window.zeroDesktop.agent.deleteProvider(providerId)) ?? DEFAULT_AGENT_CONFIG;
  },
  setActiveModel: async (providerId: string, modelId: string): Promise<AgentConfig> => {
    if (!window.zeroDesktop) {
      return writeWebConfig({
        ...readWebConfig(),
        activeProviderId: providerId,
        activeModelId: modelId,
      });
    }
    return (
      (await window.zeroDesktop.agent.setActiveModel(providerId, modelId)) ??
      DEFAULT_AGENT_CONFIG
    );
  },
  setSessionModel: async (
    conversationId: string,
    providerId: string,
    modelId: string
  ): Promise<boolean> => {
    if (!window.zeroDesktop) return true;
    return window.zeroDesktop.agent.setSessionModel(conversationId, providerId, modelId);
  },
  listSessions: async (limit = 150): Promise<SessionSummaryRecord[]> => {
    if (!window.zeroDesktop) return [];
    return window.zeroDesktop.agent.listSessions(limit);
  },
  fetchProviderModels: async (params: {
    providerId?: string;
    protocol: LlmProvider;
    baseUrl: string;
    apiKey: string;
    existingModels?: ConfiguredModel[];
  }): Promise<FetchModelsResult> => {
    if (!window.zeroDesktop) {
      return {
        ok: false,
        models: params.existingModels || [],
        latencyMs: 0,
        error: "拉取远程模型列表需要 Electron 主进程（绕过浏览器 CORS 限制），请运行 `npm run electron:dev` 启动桌面端。",
      };
    }
    return (
      (await window.zeroDesktop.agent.fetchProviderModels(params)) ?? {
        ok: false,
        models: params.existingModels || [],
        latencyMs: 0,
        error: "IPC unavailable",
      }
    );
  },
  listCoreTools: async (): Promise<CoreToolInfo[]> => {
    if (!window.zeroDesktop) return FALLBACK_CORE_TOOLS;
    const tools = await window.zeroDesktop.agent.listCoreTools();
    return tools.length > 0 ? tools : FALLBACK_CORE_TOOLS;
  },
  getSkills: async (): Promise<SkillsSnapshot> => {
    if (!window.zeroDesktop) {
      return { skills: [], domains: [], total: 0, threshold: 30, activeDisclosureLayer: 2 };
    }
    return (
      (await window.zeroDesktop.agent.getSkills()) ?? {
        skills: [],
        domains: [],
        total: 0,
        threshold: 30,
        activeDisclosureLayer: 2,
      }
    );
  },
  deleteSkill: async (id: string): Promise<boolean> => {
    if (!window.zeroDesktop) return false;
    return window.zeroDesktop.agent.deleteSkill(id);
  },
  getContextSnapshot: async (conversationId: string): Promise<ContextBreakdown | null> => {
    if (!window.zeroDesktop) return null;
    return window.zeroDesktop.agent.getContextSnapshot(conversationId);
  },
  compactSession: async (conversationId: string) => {
    if (!window.zeroDesktop) return null;
    return window.zeroDesktop.agent.compactSession(conversationId);
  },
  listMcpServers: async (): Promise<McpServerStatus[]> => {
    if (!window.zeroDesktop) return [];
    return window.zeroDesktop.agent.listMcpServers();
  },
  upsertMcpServer: async (server: {
    id?: string;
    name: string;
    domain?: string;
    description?: string;
    transport?: McpTransport;
    url?: string;
    headers?: Record<string, string>;
    command?: string;
    args?: string[];
    env?: Record<string, string>;
    enabled?: boolean;
  }): Promise<McpServerStatus[]> => {
    if (!window.zeroDesktop) return [];
    return window.zeroDesktop.agent.upsertMcpServer(server);
  },
  importMcpJson: async (rawJson: string) => {
    if (!window.zeroDesktop) {
      throw new Error("导入并连接 MCP 服务需要 Electron 桌面端运行时。");
    }
    return window.zeroDesktop.agent.importMcpJson(rawJson);
  },
  connectMcpServer: async (idOrName: string): Promise<McpServerStatus | null> => {
    if (!window.zeroDesktop) return null;
    return window.zeroDesktop.agent.connectMcpServer(idOrName);
  },
  disconnectMcpServer: async (idOrName: string): Promise<McpServerStatus[]> => {
    if (!window.zeroDesktop) return [];
    return window.zeroDesktop.agent.disconnectMcpServer(idOrName);
  },
  removeMcpServer: async (idOrName: string): Promise<McpServerStatus[]> => {
    if (!window.zeroDesktop) return [];
    return window.zeroDesktop.agent.removeMcpServer(idOrName);
  },
  listTasks: async (conversationId?: string): Promise<TrackedTaskSnapshot[]> => {
    if (!window.zeroDesktop) return [];
    return window.zeroDesktop.agent.listTasks(conversationId);
  },
  listSubagentSessions: async (
    parentConversationId?: string
  ): Promise<SubagentSessionRecord[]> => {
    if (!window.zeroDesktop) return [];
    return window.zeroDesktop.agent.listSubagentSessions(parentConversationId);
  },
  forkSession: async (sourceId: string, targetId: string, title: string) =>
    window.zeroDesktop?.agent.forkSession(sourceId, targetId, title) ?? null,
  deleteSession: async (conversationId: string): Promise<{ deletedIds: string[] }> => {
    if (!window.zeroDesktop) return { deletedIds: [] };
    return window.zeroDesktop.agent.deleteSession(conversationId);
  },
  attachRenderer: async () =>
    window.zeroDesktop ? window.zeroDesktop.agent.attachRenderer() : { activeRuns: [], events: [] },
  listActiveRuns: async (): Promise<Array<{ conversationId: string; runId: string }>> => {
    if (!window.zeroDesktop) return [];
    return window.zeroDesktop.agent.listActiveRuns();
  },
  retryModelNow: async (id: string): Promise<boolean> =>
    window.zeroDesktop?.agent.retryModelNow(id) ?? false,
  networkRestored: async (): Promise<void> => window.zeroDesktop?.agent.networkRestored(),
  cancelTask: async (taskId: string): Promise<boolean> => {
    if (!window.zeroDesktop) return false;
    return window.zeroDesktop.agent.cancelTask(taskId);
  },
  cancelSession: async (conversationId: string, runId?: string) => {
    if (!window.zeroDesktop) return;
    await window.zeroDesktop.agent.cancelSession(conversationId, runId);
  },
  interjectSession: async (
    conversationId: string,
    payload: {
      id: string;
      prompt: string;
      mode?: "planning" | "auto" | "fast";
      attachments?: Array<{ id?: string; name: string; path: string; kind: string; mimeType?: string }>;
    }
  ): Promise<{ ok: boolean; mode: "interjected" | "run_now" }> => {
    if (!window.zeroDesktop) return { ok: false, mode: "run_now" };
    return window.zeroDesktop.agent.interjectSession(conversationId, payload);
  },
  cancelInterjection: async (
    conversationId: string,
    interjectionId: string
  ): Promise<{ ok: boolean; removed: boolean }> => {
    if (!window.zeroDesktop) return { ok: false, removed: false };
    return window.zeroDesktop.agent.cancelInterjection(conversationId, interjectionId);
  },
  listResumableSessions: async (): Promise<ResumableSessionInfo[]> => {
    if (!window.zeroDesktop) return [];
    return window.zeroDesktop.agent.listResumableSessions();
  },
  triggerAutoResume: async (): Promise<{
    autoResumedIds: string[];
    resumable: ResumableSessionInfo[];
  }> => {
    if (!window.zeroDesktop) return { autoResumedIds: [], resumable: [] };
    return window.zeroDesktop.agent.triggerAutoResume();
  },
  resumeSession: async (
    conversationId: string,
    overrides?: {
      mode?: string;
      providerId?: string;
      model?: string;
      locale?: "zh-CN" | "en-US";
    }
  ): Promise<{ started: boolean; runId?: string }> => {
    if (!window.zeroDesktop) return { started: false };
    return window.zeroDesktop.agent.resumeSession(conversationId, overrides);
  },
  onEvent: (listener: (event: AgentEvent) => void) =>
    window.zeroDesktop ? window.zeroDesktop.agent.onEvent(listener) : () => {},
  onSkillsChanged: (listener: (snapshot: SkillsSnapshot) => void) =>
    window.zeroDesktop ? window.zeroDesktop.agent.onSkillsChanged(listener) : () => {},
  onMcpChanged: (listener: (servers: McpServerStatus[]) => void) =>
    window.zeroDesktop ? window.zeroDesktop.agent.onMcpChanged(listener) : () => {},
  onTasksChanged: (listener: (tasks: TrackedTaskSnapshot[]) => void) =>
    window.zeroDesktop ? window.zeroDesktop.agent.onTasksChanged(listener) : () => {},
  onResumableChanged: (listener: (sessions: ResumableSessionInfo[]) => void) =>
    window.zeroDesktop ? window.zeroDesktop.agent.onResumableChanged(listener) : () => {},
  getUsageSnapshot: async (range?: UsageTimeRange): Promise<UsageSnapshot | null> => {
    if (!window.zeroDesktop?.agent?.getUsageSnapshot) return null;
    return window.zeroDesktop.agent.getUsageSnapshot(range);
  },
  updateBillingSettings: async (patch: Partial<BillingSettings>): Promise<UsageSnapshot | null> => {
    if (!window.zeroDesktop?.agent?.updateBillingSettings) return null;
    return window.zeroDesktop.agent.updateBillingSettings(patch);
  },
  upsertModelPricing: async (rule: ModelPricingRule): Promise<UsageSnapshot | null> => {
    if (!window.zeroDesktop?.agent?.upsertModelPricing) return null;
    return window.zeroDesktop.agent.upsertModelPricing(rule);
  },
  deleteModelPricing: async (modelPattern: string): Promise<UsageSnapshot | null> => {
    if (!window.zeroDesktop?.agent?.deleteModelPricing) return null;
    return window.zeroDesktop.agent.deleteModelPricing(modelPattern);
  },
  clearUsage: async (conversationId?: string): Promise<UsageSnapshot | null> => {
    if (!window.zeroDesktop?.agent?.clearUsage) return null;
    return window.zeroDesktop.agent.clearUsage(conversationId);
  },
  exportUsage: async (format: "json" | "csv", range?: UsageTimeRange): Promise<string> => {
    if (!window.zeroDesktop?.agent?.exportUsage) return "";
    return window.zeroDesktop.agent.exportUsage(format, range);
  },
  onUsageChanged: (listener: (snapshot: UsageSnapshot) => void) =>
    window.zeroDesktop?.agent?.onUsageChanged
      ? window.zeroDesktop.agent.onUsageChanged(listener)
      : () => {},
};
