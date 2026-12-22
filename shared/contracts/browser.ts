export type BrowserTabMode = "webview" | "headless";

export interface BrowserBounds {
  x: number;
  y: number;
  width: number;
  height: number;
}

export interface BrowserTabState {
  id: string;
  mode: BrowserTabMode;
  url: string;
  title: string;
  favicon?: string;
  loading: boolean;
  canGoBack: boolean;
  canGoForward: boolean;
  lastScreenshot?: string;
  navigationError?: string;
  createdAt: number;
}

export interface BrowserEngineSnapshot {
  partition: string;
  activeTabId: string | null;
  activeHeadlessTabId: string | null;
  viewAttached: boolean;
  tabs: BrowserTabState[];
}

/** A live display request, never part of getState() or a restored snapshot. */
export interface BrowserReveal {
  conversationId: string;
  sessionId: string;
  runId: string;
}

export type BrowserStateChange = BrowserEngineSnapshot & { reveal?: BrowserReveal };

export interface BrowserSessionInfo {
  partition: string;
  storagePath: string;
  cookieCount: number;
  cacheSizeBytes: number;
  webviewTabCount: number;
  headlessTabCount: number;
}

export interface BrowserToolDefinition {
  name: string;
  description: string;
  parameters: Record<string, unknown>;
}

export interface BrowserToolResult {
  ok: boolean;
  tool: string;
  tabId?: string;
  mode?: BrowserTabMode;
  data?: unknown;
  error?: string;
  durationMs: number;
}

export interface BrowserToolExecutionLog {
  id: string;
  tool: string;
  args: Record<string, unknown>;
  result: BrowserToolResult;
  timestamp: number;
}
