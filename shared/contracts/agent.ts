export type ThemeMode = "dark" | "light";

export type AgentMode = "planning" | "fast" | "auto";

export type RuntimeAdapterId = "electron-ipc-bridge";

export type SidePaneTab =
  | "preview"
  | "commands"
  | "subagents"
  | "changes"
  | "browser"
  | "files"
  | "artifacts"
  | "trace";

export type SidePaneTabKind = SidePaneTab | "launcher";

export interface SidePaneTabItem {
  id: string;
  kind: SidePaneTabKind;
  /** Optional custom tab label (e.g. specific subagent title or preview filename); falls back to module name */
  title?: string;
  subagentId?: string;
  commandTaskId?: string;
  filePath?: string;
  previewTarget?: FilePreviewTarget;
  /** Restore the originating page when closing a file preview. */
  returnTabId?: string;
}

export interface WorkspaceInfo {
  path: string;
  name: string;
}

export const PROJECT_SESSION_LIMITS = [5, 10, 20, 50] as const;

export interface Project {
  id: string;
  name: string;
  nameIsCustom?: boolean;
  path: string;
  isDefault?: boolean;
  collapsed?: boolean;
  sessionLimit?: (typeof PROJECT_SESSION_LIMITS)[number];
  compactSessions?: boolean;
  createdAt: number;
}

export interface FileEntry {
  name: string;
  path: string;
  isDir: boolean;
  size: number;
  extension?: string | null;
}

export interface FileContent {
  path: string;
  content: string;
  truncated: boolean;
  isBinary: boolean;
  size: number;
  lineCount: number;
}

export type FilePreviewKind =
  | "image"
  | "svg"
  | "pdf"
  | "audio"
  | "video"
  | "csv"
  | "json"
  | "jsonl"
  | "markdown"
  | "html"
  | "docx"
  | "xlsx"
  | "pptx"
  | "archive"
  | "code"
  | "text"
  | "binary";

export interface FilePreviewTable {
  headers: string[];
  rows: string[][];
  totalRows: number;
  delimiter: string;
}

export interface FilePreviewDocBlock {
  type: "heading" | "paragraph" | "table";
  level?: number;
  text?: string;
  rows?: string[][];
}

export interface FilePreviewSheet {
  name: string;
  rows: string[][];
  totalRows: number;
  truncated?: boolean;
}

export interface FilePreviewSlide {
  index: number;
  texts: string[];
}

export interface FilePreviewArchiveEntry {
  name: string;
  compressedSize: number;
  uncompressedSize: number;
  isDir: boolean;
}

export interface FilePreviewPayload {
  path: string;
  absolutePath: string;
  name: string;
  extension: string;
  mimeType: string;
  kind: FilePreviewKind;
  size: number;
  modifiedAt: number;
  truncated?: boolean;
  line?: number;
  endLine?: number;
  language?: string;
  lineCount?: number;
  text?: string;
  base64?: string;
  dimensions?: { width: number; height: number };
  table?: FilePreviewTable;
  parsedJson?: unknown;
  jsonlRows?: unknown[];
  parseError?: string;
  docBlocks?: FilePreviewDocBlock[];
  sheets?: FilePreviewSheet[];
  slides?: FilePreviewSlide[];
  archiveEntries?: FilePreviewArchiveEntry[];
  hexPreview?: string;
  oversizedReason?: string;
}

export interface FileCheck {
  path: string;
  status: "ready" | "missing" | "directory" | "denied" | "outside" | "broken" | "workspace" | "invalid" | "error";
  absolutePath?: string;
}

export interface FilePreviewTarget {
  path: string;
  /** Verified project-relative alternatives for a short chat reference. */
  matchingPaths?: string[];
  line?: number;
  endLine?: number;
  workspacePath?: string;
}

export interface AttachmentRef {
  id: string;
  name: string;
  path: string;
  kind: "file" | "folder" | "image";
  mimeType?: string;
  /** Ephemeral in-memory data URL for instant thumbnail rendering (stripped before localStorage persist) */
  previewDataUrl?: string;
}

export type StepStatus = "pending" | "in_progress" | "done" | "skipped" | "failed";

export interface StepItem {
  id: string;
  title: string;
  anchor?: string;
  status: StepStatus;
}

export type ToolCategory = "file" | "search" | "terminal" | "edit" | "mcp" | "web";

export type ToolStatus = "running" | "success" | "error" | "cancelled" | "snapshot";

export interface DiffPayload {
  filePath: string;
  additions: number;
  deletions: number;
  patch: string;
}

export interface ThinkingBlock {
  kind: "thinking";
  id: string;
  content: string;
  archivedDetail?: HistoryDetail;
  streaming: boolean;
  durationMs?: number;
}

export interface StepsBlock {
  kind: "steps";
  id: string;
  steps: StepItem[];
}

export interface ToolCallBlock {
  kind: "tool_call";
  id: string;
  name: string;
  category: ToolCategory;
  summary: string;
  input: Record<string, unknown>;
  output?: string;
  archivedDetail?: HistoryDetail;
  status: ToolStatus;
  /** History copied from a fork cannot open or control the original workers. */
  inherited?: boolean;
  startedAt?: number;
  durationMs?: number;
  diff?: DiffPayload;
}

export interface ApprovalBlock {
  kind: "approval";
  id: string;
  runId: string;
  title: string;
  description: string;
  command?: string;
  risk: "low" | "medium" | "high";
  status: "pending" | "approved" | "rejected";
}

export interface ArtifactRefBlock {
  kind: "artifact_ref";
  id: string;
  artifactId: string;
  title: string;
  artifactKind: "plan" | "report" | "walkthrough" | "code";
  summary: string;
}

export interface TextBlock {
  kind: "text";
  id: string;
  content: string;
}

export type AssistantBlock =
  | ThinkingBlock
  | StepsBlock
  | ToolCallBlock
  | ApprovalBlock
  | ArtifactRefBlock
  | TextBlock;

export interface QueuedPromptItem {
  mode?: AgentMode;
  /** Pause survives unrelated turns, maintenance commands and process restarts. */
  held?: boolean;
  id: string;
  prompt: string;
  attachments: AttachmentRef[];
  createdAt: number;
}

export interface UserMessage {
  id: string;
  role: "user";
  content: string;
  attachments: AttachmentRef[];
  createdAt: number;
  /** True when this message was injected mid-run via Interject (插队引导) */
  interjected?: boolean;
}

export interface AssistantMessage {
  id: string;
  role: "assistant";
  runId: string;
  blocks: AssistantBlock[];
  status: "streaming" | "waiting_approval" | "done" | "cancelled" | "error";
  /** Display only. A retracted attempt is never a completed answer or model history. */
  interruptedText?: string;
  modelFailure?: boolean;
  errorMessage?: string;
  createdAt: number;
}

export type TimelineMessage = UserMessage | AssistantMessage;

/** Renderer-only history. These references never enter the model context. */
export interface HistoryDetail {
  key: string;
  index: number;
}

export interface HistoryFileEvent {
  rawPath: string;
  inferredNameOnly?: boolean;
  source: "created" | "edited" | "screenshot" | "output" | "deleted" | "failed";
  sourceLabel?: string;
  additions?: number;
  deletions?: number;
  updatedAt: number;
}

export interface HistoryPageRef {
  key: string;
  count: number;
  firstId: string;
  lastId: string;
  ownerId: string;
  files: HistoryFileEvent[];
  attachments: (AttachmentRef & { createdAt?: number })[];
  commands: ToolCallBlock[];
  artifactIds?: Record<string, string>;
  callbackIds?: string[];
  detailKeys?: string[];
  /** Derived from UI rows only. Older archives can rebuild both fields on demand. */
  navigation?: { id: string; prompt: string; createdAt: number; responsePreview?: string }[];
  estimatedHeight?: number;
}

export interface ArtifactDocument {
  sourceLabel?: string;
  id: string;
  conversationId: string;
  title: string;
  kind: "plan" | "report" | "walkthrough" | "code";
  summary: string;
  content: string;
  requestFeedback?: boolean;
  feedbackStatus?: "pending" | "approved";
  updatedAt: number;
}

export const CONVERSATION_TITLE_COLORS = ["red", "orange", "green", "teal", "blue", "violet", "pink"] as const;
export type ConversationTitleColor = (typeof CONVERSATION_TITLE_COLORS)[number];

export interface Conversation {
  id: string;
  projectId: string;
  title: string;
  titleIsCustom?: boolean;
  /** Local sidebar preference. Omitted to follow the current theme's default text color. */
  titleColor?: ConversationTitleColor;
  /** A final reply arrived while this conversation wasn't being viewed. */
  unreadCompletion?: boolean;
  workspacePath: string;
  pinned: boolean;
  createdAt: number;
  updatedAt: number;
  /** Timestamp of the user's latest prompt/input (drives stable sidebar ordering, never jumps on model replies) */
  lastUserInputAt?: number;
  messages: TimelineMessage[];
  /** Immutable pages, oldest first. messages holds the live tail only. */
  historyPages?: HistoryPageRef[];
  status: "idle" | "running" | "waiting_approval";
  liveFocus?: string;
  liveRetry?: ModelRetryState;
  /** Runtime-only, one-based step of the current or most recent primary run. */
  loopRound?: number;
  activeRunId?: string;
  /** Per-session selected provider ID (isolated from other sessions & global default) */
  providerId?: string;
  /** Per-session selected model ID (isolated from other sessions & global default) */
  modelId?: string;
  /** Latest execution plan / goals pinned at the bottom of this session */
  currentPlan?: StepItem[];
}

export interface ForkSessionSnapshot {
  createdAt: number;
  workspacePath: string;
  /** Rendered turns still waiting to enter the source history. */
  pendingRunIds: string[];
}

export interface SessionSummaryRecord {
  pendingInterjections?: Array<QueuedPromptItem & { submittedRunId?: string }>;
  id: string;
  title: string;
  role: "primary" | "subagent";
  parentSessionId?: string;
  status: string;
  workspacePath: string;
  originalUserRequest: string;
  planProgress: string;
  currentPlan?: StepItem[];
  messageCount: number;
  compactionCount: number;
  providerId?: string;
  model?: string;
  updatedAt: number;
}

export interface AgentRunRequest {
  sessionTitle?: string;
  runId: string;
  conversationId: string;
  workspacePath: string;
  prompt: string;
  mode: AgentMode;
  providerId?: string;
  model: string;
  attachments: AttachmentRef[];
  locale?: "zh-CN" | "en-US";
}

export interface SubagentSessionRecord {
  id: string;
  title: string;
  role: "subagent";
  parentSessionId?: string;
  depth: number;
  workspacePath: string;
  originalUserRequest: string;
  currentPlan: StepItem[];
  pinnedOverrides?: {
    hardConstraints?: string[];
    allowedTools?: string[];
    skillDomains?: string[];
    mcpServers?: string[];
  };
  middleMessages: Array<
    | { role: "user"; content: string; timestamp: number }
    | {
        role: "assistant";
        content: string;
        thinking?: string;
        toolCalls?: Array<{ id: string; name: string; args: Record<string, unknown> }>;
        timestamp: number;
      }
    | {
        role: "tool";
        toolCallId: string;
        toolName: string;
        content: string;
        status?: "success" | "error";
        timestamp: number;
      }
  >;
  lastOutput?: string;
  errorMessage?: string;
  status?: "idle" | "running" | "paused" | "interrupted" | "completed" | "failed" | "cancelled";
  taskId?: string;
  createdAt: number;
  updatedAt: number;
}

export interface SubagentViewState {
  id: string;
  parentConversationId: string;
  taskId?: string;
  title: string;
  task: string;
  hardConstraints?: string[];
  allowedTools?: string[];
  skillDomains?: string[];
  status: "running" | "completed" | "failed" | "cancelled" | "interrupted";
  liveFocus?: string;
  liveRetry?: ModelRetryState;
  plan: StepItem[];
  messages: AssistantMessage[];
  startedAt: number;
  updatedAt: number;
}

export type AgentEvent = (
  | {
      type: "subagent_spawned";
      runId: string;
      conversationId: string;
      timestamp: number;
      taskId: string;
      title: string;
      task: string;
      hardConstraints?: string[];
      allowedTools?: string[];
      skillDomains?: string[];
      initialPlan?: StepItem[];
    }
  | {
      type: "run_started";
      runId: string;
      conversationId: string;
      timestamp: number;
      isResume?: boolean;
      /** The renderer had already submitted this turn as a background callback woke its owner. */
      adoptedFromRunId?: string;
      resumeReason?: "user_resume" | "auto_restart";
    }
  | { type: "focus_updated"; runId: string; conversationId: string; timestamp: number; focus: string; retry?: ModelRetryState }
  | { type: "thinking_delta"; runId: string; conversationId: string; timestamp: number; blockId: string; delta: string }
  | { type: "thinking_done"; runId: string; conversationId: string; timestamp: number; blockId: string; durationMs: number }
  | { type: "steps_updated"; runId: string; conversationId: string; timestamp: number; blockId: string; steps: StepItem[] }
  | {
      type: "tool_started";
      runId: string;
      conversationId: string;
      timestamp: number;
      toolCallId: string;
      name: string;
      category: ToolCategory;
      summary: string;
      input: Record<string, unknown>;
    }
  | {
      type: "tool_output_delta";
      runId: string;
      conversationId: string;
      timestamp: number;
      toolCallId: string;
      output: string;
    }
  | {
      type: "tool_completed";
      runId: string;
      conversationId: string;
      timestamp: number;
      toolCallId: string;
      status: "success" | "error";
      summary?: string;
      output: string;
      durationMs: number;
      diff?: DiffPayload;
    }
  | {
      type: "approval_requested";
      runId: string;
      conversationId: string;
      timestamp: number;
      approvalId: string;
      title: string;
      description: string;
      command?: string;
      risk: "low" | "medium" | "high";
    }
  | {
      type: "approval_resolved";
      runId: string;
      conversationId: string;
      timestamp: number;
      approvalId: string;
      decision: "approved" | "rejected";
    }
  | {
      type: "artifact_upserted";
      runId: string;
      conversationId: string;
      timestamp: number;
      id: string;
      title: string;
      kind: "plan" | "report" | "walkthrough" | "code";
      summary: string;
      content: string;
      requestFeedback: boolean;
    }
  | { type: "text_delta"; runId: string; conversationId: string; timestamp: number; blockId: string; delta: string }
  | { type: "block_reset"; runId: string; conversationId: string; timestamp: number; blockId: string }
  | { type: "context_updated"; runId: string; conversationId: string; timestamp: number; breakdown: ContextBreakdown; loopRound?: number }
  | { type: "callback_received"; runId: string; conversationId: string; timestamp: number; callback: CallbackEnvelope }
  | {
      type: "interjection_absorbed";
      runId: string;
      conversationId: string;
      timestamp: number;
      interjectionId: string;
      prompt: string;
      attachments: AttachmentRef[];
      continuationRunId: string;
    }
  | {
      type: "run_completed";
      runId: string;
      conversationId: string;
      timestamp: number;
      /** Only a finished primary reply, excluding setup notices and manual compaction. */
      completedResponse?: boolean;
    }
  | { type: "run_cancelled"; runId: string; conversationId: string; timestamp: number }
  | { type: "run_error"; runId: string; conversationId: string; timestamp: number; message: string; modelFailure?: boolean }
) & {
  isSubagentEvent?: boolean;
  subagentParentId?: string;
  parentConversationId?: string;
  subagentSessionId?: string;
  subagentTitle?: string;
};

export type LlmProvider = "openai" | "anthropic" | "gemini" | "ollama";
export type ThinkingEffort = "low" | "medium" | "high" | "max";

export interface ConfiguredModel {
  id: string;
  name: string;
  /** Older catalogs predate source tracking. Manual aliases may be unlisted. */
  source?: "manual" | "catalog";
  contextWindowTokens?: number;
  enabled: boolean;
}

export interface ProviderConfig {
  id: string;
  name: string;
  protocol: LlmProvider;
  baseUrl: string;
  apiKey: string;
  enabled: boolean;
  models: ConfiguredModel[];
  lastFetchedAt?: number;
  /** Connection changed since the last successful discovery, possibly before a restart. */
  catalogStale?: boolean;
}

export interface FetchModelsResult {
  ok: boolean;
  models: ConfiguredModel[];
  latencyMs: number;
  error?: string;
  config?: AgentConfig;
}

export interface AgentConfig {
  /** Monotonic IPC snapshot order within this process, never persisted. */
  revision?: number;
  providers: ProviderConfig[];
  activeProviderId: string | null;
  activeModelId: string | null;
  contextWindowTokens: number;
  compactionThreshold: number;
  maxOutputTokens: number;
  temperature: number;
  maxIterations: number;
  thinkingEnabled: boolean;
  thinkingEffort: ThinkingEffort;
  autoApprove: boolean;
  fullAccess: boolean;
  hardConstraints: string[];
}

export interface SkillRecord {
  id: string;
  domain: string;
  summary: string;
  content: string;
  createdAt: number;
  updatedAt: number;
}

export interface SkillsSnapshot {
  skills: SkillRecord[];
  domains: Array<{ domain: string; count: number }>;
  total: number;
  threshold: number;
  activeDisclosureLayer: 1 | 2;
}

export interface ContextBreakdown {
  originalRequestTokens: number;
  hardConstraintsTokens: number;
  currentPlanTokens: number;
  coreToolsTokens: number;
  orchestrationTokens?: number;
  skillsTokens: number;
  mcpTokens?: number;
  skillAuthoringTokens: number;
  mcpAuthoringTokens?: number;
  compactedSummaryTokens: number;
  middleHistoryTokens: number;
  estimatedTotalTokens?: number;
  totalTokens: number;
  tokenSource?: "api" | "estimated";
  /** The API measurement used to project a different outgoing prompt. */
  calibratedFromTokens?: number;
  contextWindowTokens: number;
  compactionThreshold?: number;
  compactionTriggerTokens?: number;
  usageRatio: number;
  skillCount: number;
  skillDisclosureLayer: 1 | 2;
  skillAuthoringActive: boolean;
  mcpCount?: number;
  mcpDisclosureLayer?: 1 | 2;
  mcpAuthoringActive?: boolean;
  compactionCount: number;
}

export interface CoreToolInfo {
  name: string;
  description: string;
  parameters: Record<string, unknown>;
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

export interface TrackedTaskSnapshot {
  id: string;
  kind: "subagent" | "command" | "mcp";
  label: string;
  callbackSessionId: string;
  subagentSessionId?: string;
  status: "running" | "completed" | "failed" | "cancelled";
  startedAt: number;
  finishedAt?: number;
  durationMs: number;
  checkpointCount: number;
  liveState?: Record<string, unknown>;
}

export interface CallbackEnvelope {
  id: string;
  taskId: string;
  kind: "subagent" | "command" | "mcp";
  targetSessionId: string;
  sourceSessionId?: string;
  label: string;
  status: "completed" | "failed" | "cancelled" | "checkpoint";
  summary: string;
  payload: Record<string, unknown>;
  createdAt: number;
}

export interface ModelOption {
  id: string;
  label: string;
  provider: string;
  tag?: string;
}

export type McpTransport = "http" | "sse" | "stdio";

export interface McpToolSpec {
  name: string;
  description: string;
  inputSchema: Record<string, unknown>;
}

export interface McpServerStatus {
  id: string;
  name: string;
  domain?: string;
  description?: string;
  transport: McpTransport;
  url?: string;
  command?: string;
  args?: string[];
  headers?: Record<string, string>;
  env?: Record<string, string>;
  enabled: boolean;
  status: "connected" | "connecting" | "disconnected" | "error";
  error?: string;
  tools: McpToolSpec[];
  toolsCount: number;
  lastConnectedAt?: number;
}

export interface McpServerConfig {
  id: string;
  name: string;
  transport: "stdio" | "sse" | "http";
  endpoint: string;
  enabled: boolean;
  toolsCount: number;
  status: "ready" | "standby" | "disconnected";
}

export type SettingsTab = "providers" | "mcp" | "context" | "skills" | "usage" | "general";

export type UsageTimeRange = "today" | "7d" | "30d" | "all";
export type UsageRole = "primary" | "subagent" | "compaction";
export type PricingSource = "custom" | "builtin" | "local_free" | "unknown";

export interface ModelPricingRule {
  modelPattern: string;
  inputPerMillionUsd: number;
  cachedInputPerMillionUsd?: number;
  outputPerMillionUsd: number;
  label?: string;
}

export interface BillingSettings {
  currency: "USD" | "CNY";
  usdToCnyRate: number;
  monthlyBudgetUsd: number | null;
  dailyBudgetUsd: number | null;
  customPricing: ModelPricingRule[];
}

export interface UsageRecord {
  id: string;
  timestamp: number;
  conversationId: string;
  sessionId: string;
  sessionTitle?: string;
  role: UsageRole;
  providerId: string;
  providerName: string;
  provider: LlmProvider;
  model: string;
  promptTokens: number;
  cachedPromptTokens: number;
  cacheWriteTokens: number;
  completionTokens: number;
  totalTokens: number;
  estimated: boolean;
  requestBytes: number;
  responseBytes: number;
  totalBytes: number;
  latencyMs: number;
  retryCount: number;
  costUsd: number;
  pricingSource: PricingSource;
  status: "ok" | "error" | "aborted";
  errorMessage?: string;
}

export interface UsageAggregateBucket {
  requests: number;
  unpricedRequests: number;
  successRequests: number;
  errorRequests: number;
  abortedRequests: number;
  retries: number;
  promptTokens: number;
  cachedPromptTokens: number;
  cacheWriteTokens: number;
  completionTokens: number;
  totalTokens: number;
  requestBytes: number;
  responseBytes: number;
  totalBytes: number;
  totalLatencyMs: number;
  avgLatencyMs: number;
  costUsd: number;
  cacheHitRatio: number;
}

export interface ModelUsageRow extends UsageAggregateBucket {
  key: string;
  providerId: string;
  providerName: string;
  provider: LlmProvider;
  model: string;
  pricing: {
    inputPerMillionUsd: number;
    cachedInputPerMillionUsd: number;
    outputPerMillionUsd: number;
    source: PricingSource;
  };
}

export interface ConversationUsageRow extends UsageAggregateBucket {
  conversationId: string;
  title: string;
  primaryRequests: number;
  subagentRequests: number;
  compactionRequests: number;
  lastUsedAt: number;
}

export interface DailyUsagePoint {
  date: string;
  requests: number;
  unpricedRequests: number;
  promptTokens: number;
  completionTokens: number;
  totalTokens: number;
  totalBytes: number;
  costUsd: number;
}

export interface SessionUsageTotal {
  requests: number;
  unpricedRequests: number;
  totalTokens: number;
  totalBytes: number;
  costUsd: number;
}

export interface UsageSnapshot {
  range: UsageTimeRange;
  generatedAt: number;
  billing: BillingSettings;
  summary: UsageAggregateBucket;
  todaySummary: UsageAggregateBucket;
  monthSummary: UsageAggregateBucket;
  byModel: ModelUsageRow[];
  byConversation: ConversationUsageRow[];
  byRole: {
    primary: UsageAggregateBucket;
    subagent: UsageAggregateBucket;
    compaction: UsageAggregateBucket;
  };
  dailySeries: DailyUsagePoint[];
  recentRecords: UsageRecord[];
  sessionTotals: Record<string, SessionUsageTotal>;
  builtinPricingCount: number;
}

// Ephemeral. The engine owns the timer and invalidates its ID on Stop or steering.
export interface ModelRetryState {
  id: string;
  attempt: number;
  maxRetries: number;
  kind: "network" | "timeout" | "interrupted" | "busy" | "rate_limit";
  canRetryNow: boolean;
  /** Absolute deadline for the countdown. Zero while the new request is in flight. */
  retryAt: number;
}
