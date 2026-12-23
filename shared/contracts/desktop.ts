import type {
  AgentConfig,
  AgentEvent,
  AgentRunRequest,
  BillingSettings,
  ConfiguredModel,
  ContextBreakdown,
  CoreToolInfo,
  FetchModelsResult,
  ForkSessionSnapshot,
  FileContent,
  FileEntry,
  FilePreviewPayload,
  FileCheck,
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
} from "./agent";
import type {
  BrowserBounds,
  BrowserEngineSnapshot,
  BrowserStateChange,
  BrowserSessionInfo,
  BrowserTabMode,
  BrowserToolDefinition,
  BrowserToolResult,
} from "./browser";

export interface ZeroDesktopAPI {
  platform: string;
  setLocale?: (locale: "zh-CN" | "en-US") => void;
  workspace: {
    /** Profile-scoped UI history. No caller-supplied paths. */
    readSnapshot?: () => { data: string | null; error?: string };
    commitSnapshot?: (data: string) => string | null;
    saveSnapshot?: (data: string) => Promise<string | null>;
    writeHistoryPage?: (data: string) => Promise<string>;
    readHistoryPage?: (key: string) => Promise<string>;
    pruneHistoryPages?: (retained: string[]) => Promise<void>;
    recoverToolOutput?: (conversationId: string, blockId: string, toolName: string, truncated: string) => Promise<string | null>;
    getDroppedFilePath?: (file: File) => string;
    getDefault: () => Promise<WorkspaceInfo>;
    resolveFolder: (folder: string) => Promise<WorkspaceInfo>;
    confirmRemoval: (message: string, detail: string, zh: boolean) => Promise<boolean>;
    pickFolder: (defaultPath?: string, title?: string) => Promise<WorkspaceInfo | null>;
    pickFiles: (defaultPath?: string, title?: string) => Promise<string[]>;
    listDir: (root: string, relPath?: string | null) => Promise<FileEntry[]>;
    readFile: (root: string, relPath: string) => Promise<FileContent>;
    checkFiles: (root: string, paths: string[]) => Promise<FileCheck[]>;
    findByName: (root: string, name: string) => Promise<string[]>;
    findHistoryFiles: (root: string, names: string[]) => Promise<string[]>;
    previewFile?: (
      root: string,
      targetPath: string,
      options?: { line?: number; endLine?: number }
    ) => Promise<FilePreviewPayload>;
    savePastedImage?: (payload: {
      dataBase64: string;
      mimeType?: string;
      suggestedName?: string;
    }) => Promise<{
      path: string;
      name: string;
      mimeType: string;
      size: number;
      dimensions?: { width: number; height: number };
    }>;
    searchFiles: (root: string, query: string, limit?: number) => Promise<FileEntry[]>;
  };
  agent: {
    getRuntimeInfo: () => Promise<Record<string, unknown> | null>;
    getConfig: () => Promise<AgentConfig | null>;
    updateConfig: (patch: Partial<AgentConfig>) => Promise<AgentConfig | null>;
    upsertProvider: (provider: ProviderConfig) => Promise<AgentConfig | null>;
    deleteProvider: (providerId: string) => Promise<AgentConfig | null>;
    setActiveModel: (providerId: string, modelId: string) => Promise<AgentConfig | null>;
    setSessionModel: (
      conversationId: string,
      providerId: string,
      modelId: string
    ) => Promise<boolean>;
    fetchProviderModels: (params: {
      providerId?: string;
      protocol: LlmProvider;
      baseUrl: string;
      apiKey: string;
      existingModels?: ConfiguredModel[];
    }) => Promise<FetchModelsResult | null>;
    listCoreTools: () => Promise<CoreToolInfo[]>;
    getSkills: () => Promise<SkillsSnapshot | null>;
    deleteSkill: (id: string) => Promise<boolean>;
    getContextSnapshot: (conversationId: string) => Promise<ContextBreakdown | null>;
    compactSession: (
      conversationId: string
    ) => Promise<{
      compacted: boolean;
      beforeTokens: number;
      afterTokens: number;
      summarizedCount: number;
    } | null>;
    listSessions: (limit?: number) => Promise<SessionSummaryRecord[]>;
    listSubagentSessions: (parentConversationId?: string) => Promise<SubagentSessionRecord[]>;
    forkSession: (sourceId: string, targetId: string, title: string) => Promise<ForkSessionSnapshot | null>;
    renameSession: (id: string, title: string) => Promise<void>;
    deleteSession: (conversationId: string) => Promise<{ deletedIds: string[] }>;
    attachRenderer: () => Promise<{
      activeRuns: Array<{ conversationId: string; runId: string }>;
      events: AgentEvent[];
    }>;
    listActiveRuns: () => Promise<Array<{ conversationId: string; runId: string }>>;
    listMcpServers: () => Promise<McpServerStatus[]>;
    upsertMcpServer: (server: {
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
    }) => Promise<McpServerStatus[]>;
    importMcpJson: (rawJson: string) => Promise<{
      servers: McpServerStatus[];
      imported: string[];
      errors: Array<{ id: string; error: string }>;
    }>;
    connectMcpServer: (idOrName: string) => Promise<McpServerStatus>;
    disconnectMcpServer: (idOrName: string) => Promise<McpServerStatus[]>;
    removeMcpServer: (idOrName: string) => Promise<McpServerStatus[]>;
    startRun: (request: AgentRunRequest) => Promise<void>;
    cancelRun: (runId: string, conversationId?: string) => Promise<void>;
    cancelSession: (
      conversationId: string,
      runId?: string
    ) => Promise<{ abortedRuns: number; cancelledTaskIds: string[] } | void>;
    interjectSession: (
      conversationId: string,
      payload: {
        id: string;
        prompt: string;
        mode?: "planning" | "auto" | "fast";
        attachments?: Array<{ id?: string; name: string; path: string; kind: string; mimeType?: string }>;
      }
    ) => Promise<{ ok: boolean; mode: "interjected" | "run_now" }>;
    cancelInterjection: (
      conversationId: string,
      interjectionId: string
    ) => Promise<{ ok: boolean; removed: boolean }>;
    listTasks: (conversationId?: string) => Promise<TrackedTaskSnapshot[]>;
    retryModelNow: (id: string) => Promise<boolean>;
    networkRestored: () => Promise<void>;
    cancelTask: (taskId: string) => Promise<boolean>;
    listResumableSessions: () => Promise<ResumableSessionInfo[]>;
    getUsageSnapshot?: (range?: UsageTimeRange) => Promise<UsageSnapshot | null>;
    updateBillingSettings?: (patch: Partial<BillingSettings>) => Promise<UsageSnapshot | null>;
    upsertModelPricing?: (rule: ModelPricingRule) => Promise<UsageSnapshot | null>;
    deleteModelPricing?: (modelPattern: string) => Promise<UsageSnapshot | null>;
    clearUsage?: (conversationId?: string) => Promise<UsageSnapshot | null>;
    exportUsage?: (format: "json" | "csv", range?: UsageTimeRange) => Promise<string>;
    triggerAutoResume: () => Promise<{
      autoResumedIds: string[];
      resumable: ResumableSessionInfo[];
    }>;
    resumeSession: (
      conversationId: string,
      overrides?: {
        mode?: string;
        providerId?: string;
        model?: string;
        locale?: "zh-CN" | "en-US";
      }
    ) => Promise<{ started: boolean; runId?: string }>;
    resolveApproval: (payload: {
      runId: string;
      conversationId: string;
      approvalId: string;
      decision: "approved" | "rejected";
    }) => Promise<void>;
    onEvent: (listener: (event: AgentEvent) => void) => () => void;
    onSkillsChanged: (listener: (snapshot: SkillsSnapshot) => void) => () => void;
    onMcpChanged: (listener: (servers: McpServerStatus[]) => void) => () => void;
    onTasksChanged: (listener: (tasks: TrackedTaskSnapshot[]) => void) => () => void;
    onResumableChanged: (listener: (sessions: ResumableSessionInfo[]) => void) => () => void;
    onUsageChanged?: (listener: (snapshot: UsageSnapshot) => void) => () => void;
  };
  browser: {
    setActiveConversation: (id: string) => Promise<void>;
    getState: () => Promise<BrowserEngineSnapshot | null>;
    getSessionInfo: () => Promise<BrowserSessionInfo | null>;
    listTools: () => Promise<BrowserToolDefinition[]>;
    attachView: (bounds: BrowserBounds) => Promise<void>;
    setBounds: (bounds: BrowserBounds) => Promise<void>;
    detachView: () => Promise<void>;
    createTab: (
      mode: BrowserTabMode,
      url?: string
    ) => Promise<{ id: string; mode: BrowserTabMode; url: string; title: string } | null>;
    closeTab: (tabId: string) => Promise<boolean>;
    switchTab: (tabId: string) => Promise<boolean>;
    navigate: (
      url: string,
      tabId?: string,
      mode?: BrowserTabMode
    ) => Promise<{ tabId: string; mode: BrowserTabMode; url: string; title: string } | null>;
    goBack: (tabId?: string) => Promise<BrowserToolResult>;
    goForward: (tabId?: string) => Promise<BrowserToolResult>;
    reload: (tabId?: string) => Promise<BrowserToolResult>;
    toggleDevTools: (tabId?: string) => Promise<void>;
    executeTool: (name: string, args?: Record<string, unknown>) => Promise<BrowserToolResult>;
    clearSession: (options: {
      cookies?: boolean;
      cache?: boolean;
    }) => Promise<BrowserSessionInfo | null>;
    onStateChange: (listener: (state: BrowserStateChange) => void) => () => void;
  };
  shell: {
    openExternal: (url: string) => Promise<void>;
    notifyTaskCompletion?: (conversationId: string, zh: boolean) => Promise<boolean>;
    onTaskCompletionClick?: (listener: (conversationId: string) => void) => () => void;
    openPath?: (
      root: string,
      targetPath: string
    ) => Promise<{ ok: boolean; error?: string }>;
    showItemInFolder?: (root: string, targetPath: string) => Promise<{ ok: boolean }>;
  };
}
