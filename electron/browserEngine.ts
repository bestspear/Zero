import {
  app,
  BrowserWindow,
  nativeImage,
  session,
  WebContentsView,
  type Cookie,
  type CookiesSetDetails,
  type Session,
  type WebContents,
} from "electron";
import path from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import { attachContextMenu } from "./contextMenu";
import type { BrowserReveal, BrowserStateChange } from "../shared/contracts/browser";

/**
 * Single persistent Chromium partition shared by BOTH:
 * - Visible right-pane embedded WebView tabs (`WebContentsView`)
 * - Built-in background Headless tabs (`BrowserWindow({ show: false, offscreen: true })`)
 *
 * Because both attach to the exact same Electron `Session`, cookies, HTTP disk cache,
 * LocalStorage, IndexedDB, and ServiceWorkers are 100% shared in real time with zero sync.
 */
export const SHARED_BROWSER_PARTITION = "persist:zero-browser";

export type BrowserTabMode = "webview" | "headless";

export interface BrowserBounds {
  x: number;
  y: number;
  width: number;
  height: number;
}

export interface BrowserConsoleEntry {
  level: string;
  text: string;
  timestamp: number;
}

export interface BrowserNetworkEntry {
  requestId: string;
  url: string;
  method: string;
  status?: number;
  resourceType?: string;
  failed?: boolean;
  errorText?: string;
  timestamp: number;
}

export interface BrowserTabPublicState {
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
  tabs: BrowserTabPublicState[];
}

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

interface InternalTab {
  id: string;
  mode: BrowserTabMode;
  view?: WebContentsView;
  headlessWindow?: BrowserWindow;
  webContents: WebContents;
  url: string;
  title: string;
  favicon?: string;
  loading: boolean;
  canGoBack: boolean;
  canGoForward: boolean;
  debuggerAttached: boolean;
  navigation?: AbortController;
  pageRevision: number;
  consoleLogs: BrowserConsoleEntry[];
  networkLogs: BrowserNetworkEntry[];
  lastScreenshot?: string;
  navigationError?: string;
  createdAt: number;
}

export const BROWSER_TOOL_DEFINITIONS: BrowserToolDefinition[] = [
  {
    name: "browser_navigate",
    description:
      "Navigate a browser tab (visible right-pane webview or built-in headless browser sharing the exact same cookies & cache) to a URL.",
    parameters: {
      type: "object",
      properties: {
        url: { type: "string", description: "Target URL to navigate to." },
        tabId: { type: "string", description: "Optional target tab ID." },
        mode: {
          type: "string",
          enum: ["webview", "headless"],
          description: "Target browser mode when tabId is omitted.",
        },
        timeoutMs: { type: "number", description: "Navigation timeout in ms (default 20000)." },
      },
      required: ["url"],
    },
  },
  {
    name: "browser_new_tab",
    description: "Open a new visible WebView tab or built-in Headless tab on the shared browser session.",
    parameters: {
      type: "object",
      properties: {
        url: { type: "string", description: "Optional initial URL." },
        mode: { type: "string", enum: ["webview", "headless"], default: "webview" },
      },
    },
  },
  {
    name: "browser_close_tab",
    description: "Close an open WebView or Headless browser tab by tabId.",
    parameters: {
      type: "object",
      properties: { tabId: { type: "string" } },
      required: ["tabId"],
    },
  },
  {
    name: "browser_list_tabs",
    description: "List all open WebView and Headless browser tabs with their URLs, titles, and modes.",
    parameters: {
      type: "object",
      properties: {
        mode: { type: "string", enum: ["webview", "headless"] },
      },
    },
  },
  {
    name: "browser_switch_tab",
    description: "Switch the active browser tab.",
    parameters: {
      type: "object",
      properties: { tabId: { type: "string" } },
      required: ["tabId"],
    },
  },
  {
    name: "browser_back",
    description: "Navigate back in browser history.",
    parameters: { type: "object", properties: { tabId: { type: "string" } } },
  },
  {
    name: "browser_forward",
    description: "Navigate forward in browser history.",
    parameters: { type: "object", properties: { tabId: { type: "string" } } },
  },
  {
    name: "browser_reload",
    description: "Reload the current page.",
    parameters: { type: "object", properties: { tabId: { type: "string" } } },
  },
  {
    name: "browser_snapshot",
    description:
      "Capture a structured DOM & interactive elements snapshot (with numbered refs like e1, e2) plus readable text for LLM perception.",
    parameters: {
      type: "object",
      properties: {
        tabId: { type: "string" },
        mode: { type: "string", enum: ["webview", "headless"] },
        maxElements: { type: "number", default: 120 },
        maxTextLength: { type: "number", default: 5000 },
      },
    },
  },
  {
    name: "browser_click",
    description:
      "Click an interactive element by snapshot ref (e.g. 'e1'), CSS selector, or viewport coordinates using trusted CDP input events.",
    parameters: {
      type: "object",
      properties: {
        ref: { type: "string", description: "Snapshot ref ID from browser_snapshot (e.g. e3)." },
        selector: { type: "string", description: "CSS selector." },
        x: { type: "number" },
        y: { type: "number" },
        button: { type: "string", enum: ["left", "right", "middle"], default: "left" },
        clickCount: { type: "number", default: 1 },
        tabId: { type: "string" },
        mode: { type: "string", enum: ["webview", "headless"] },
      },
    },
  },
  {
    name: "browser_type",
    description:
      "Focus an input element by ref or CSS selector and type text via native CDP input events (supports Unicode / Chinese & controlled frameworks).",
    parameters: {
      type: "object",
      properties: {
        ref: { type: "string" },
        selector: { type: "string" },
        text: { type: "string" },
        clear: { type: "boolean", default: false },
        pressEnter: { type: "boolean", default: false },
        tabId: { type: "string" },
        mode: { type: "string", enum: ["webview", "headless"] },
      },
      required: ["text"],
    },
  },
  {
    name: "browser_press_key",
    description: "Dispatch a keyboard key press (Enter, Escape, Tab, ArrowDown, Backspace, etc.) via CDP.",
    parameters: {
      type: "object",
      properties: {
        key: { type: "string" },
        tabId: { type: "string" },
        mode: { type: "string", enum: ["webview", "headless"] },
      },
      required: ["key"],
    },
  },
  {
    name: "browser_scroll",
    description: "Scroll the page or a matching container element.",
    parameters: {
      type: "object",
      properties: {
        direction: { type: "string", enum: ["down", "up", "left", "right"], default: "down" },
        amount: { type: "number", default: 500 },
        selector: { type: "string" },
        tabId: { type: "string" },
        mode: { type: "string", enum: ["webview", "headless"] },
      },
    },
  },
  {
    name: "browser_wait",
    description: "Wait for a CSS selector, text substring, or fixed millisecond delay.",
    parameters: {
      type: "object",
      properties: {
        selector: { type: "string" },
        text: { type: "string" },
        ms: { type: "number" },
        timeoutMs: { type: "number", default: 10000 },
        tabId: { type: "string" },
        mode: { type: "string", enum: ["webview", "headless"] },
      },
    },
  },
  {
    name: "browser_evaluate",
    description: "Evaluate a JavaScript expression inside the target browser page via CDP Runtime.evaluate.",
    parameters: {
      type: "object",
      properties: {
        expression: { type: "string" },
        awaitPromise: { type: "boolean", default: true },
        tabId: { type: "string" },
        mode: { type: "string", enum: ["webview", "headless"] },
      },
      required: ["expression"],
    },
  },
  {
    name: "browser_screenshot",
    description: "Capture a PNG/JPEG screenshot of a visible WebView or built-in Headless tab via CDP.",
    parameters: {
      type: "object",
      properties: {
        fullPage: { type: "boolean", default: false },
        format: { type: "string", enum: ["png", "jpeg"], default: "png" },
        quality: { type: "number", default: 85 },
        tabId: { type: "string" },
        mode: { type: "string", enum: ["webview", "headless"] },
      },
    },
  },
  {
    name: "browser_get_cookies",
    description: "Read cookies from the shared browser session used by both right-pane WebView and Headless browser.",
    parameters: {
      type: "object",
      properties: {
        url: { type: "string" },
        domain: { type: "string" },
        name: { type: "string" },
      },
    },
  },
  {
    name: "browser_set_cookie",
    description: "Set a cookie in the shared browser session (immediately visible to both WebView and Headless tabs).",
    parameters: {
      type: "object",
      properties: {
        url: { type: "string" },
        name: { type: "string" },
        value: { type: "string" },
        domain: { type: "string" },
        path: { type: "string" },
        secure: { type: "boolean" },
        httpOnly: { type: "boolean" },
        sameSite: { type: "string", enum: ["unspecified", "no_restriction", "lax", "strict"] },
        expirationDate: { type: "number" },
      },
      required: ["url", "name", "value"],
    },
  },
  {
    name: "browser_clear_cookies",
    description: "Clear cookies (optionally scoped to a URL) or cache in the shared browser session.",
    parameters: {
      type: "object",
      properties: {
        url: { type: "string" },
        clearCache: { type: "boolean", default: false },
      },
    },
  },
  {
    name: "browser_get_console_logs",
    description: "Return recent browser console logs for a tab.",
    parameters: {
      type: "object",
      properties: {
        tabId: { type: "string" },
        mode: { type: "string", enum: ["webview", "headless"] },
        limit: { type: "number", default: 50 },
      },
    },
  },
  {
    name: "browser_get_network_logs",
    description: "Return recent HTTP/network requests captured via CDP for a tab.",
    parameters: {
      type: "object",
      properties: {
        tabId: { type: "string" },
        mode: { type: "string", enum: ["webview", "headless"] },
        limit: { type: "number", default: 50 },
      },
    },
  },
  {
    name: "browser_get_session_info",
    description: "Inspect shared browser session stats (partition, storage path, cookie count, cache size, active tabs).",
    parameters: { type: "object", properties: {} },
  },
];

const KEY_CODE_MAP: Record<string, { code: string; keyCode: number; text?: string }> = {
  Enter: { code: "Enter", keyCode: 13, text: "\r" },
  Tab: { code: "Tab", keyCode: 9 },
  Escape: { code: "Escape", keyCode: 27 },
  Backspace: { code: "Backspace", keyCode: 8 },
  Delete: { code: "Delete", keyCode: 46 },
  ArrowUp: { code: "ArrowUp", keyCode: 38 },
  ArrowDown: { code: "ArrowDown", keyCode: 40 },
  ArrowLeft: { code: "ArrowLeft", keyCode: 37 },
  ArrowRight: { code: "ArrowRight", keyCode: 39 },
  Space: { code: "Space", keyCode: 32, text: " " },
};

function isAllowedBrowserUrl(url: string): boolean {
  if (!url) return false;
  if (/^about:blank$/i.test(url)) return true;
  try {
    const parsed = new URL(url);
    return parsed.protocol === "http:" || parsed.protocol === "https:";
  } catch {
    return false;
  }
}

function normalizeUrl(raw: string): string {
  const trimmed = raw.trim();
  if (!trimmed || /^about:blank$/i.test(trimmed)) return "about:blank";
  // A host with a port is not a URL scheme (localhost:5173 is common in previews).
  let url = trimmed;
  if (/^(localhost|127\.0\.0\.1|\[::1\])(:\d+)?([/?#]|$)/i.test(trimmed)) {
    url = `http://${trimmed}`;
  } else if (/^[\w-]+(\.[\w-]+)+(:\d+)?([/?#].*)?$/.test(trimmed)) {
    url = `https://${trimmed}`;
  } else if (!/^[a-z][\w+.-]*:/i.test(trimmed)) {
    return `https://www.google.com/search?q=${encodeURIComponent(trimmed)}`;
  }
  if (!/^https?:\/\//i.test(url) || !isAllowedBrowserUrl(url)) {
    throw new Error("Invalid browser URL. Only HTTP, HTTPS and about:blank are supported.");
  }
  return url;
}

function makeTabId(mode: BrowserTabMode): string {
  return `${mode === "headless" ? "hl" : "wv"}-${Date.now().toString(36)}-${Math.random()
    .toString(36)
    .slice(2, 6)}`;
}

// Stop waiting on a shared debugger operation without detaching the debugger
// or terminating page scripts owned by other tabs or conversations.
function abortable<T>(operation: Promise<T>, signal?: AbortSignal): Promise<T> {
  if (!signal) return operation;
  return new Promise<T>((resolve, reject) => {
    const onAbort = () => reject(signal.reason);
    signal.addEventListener("abort", onAbort, { once: true });
    operation.then(resolve, reject).finally(() => signal.removeEventListener("abort", onAbort));
    if (signal.aborted) onAbort();
  });
}

export class BrowserEngine {
  private mainWindow: BrowserWindow;
  private sharedSession: Session;
  private tabs = new Map<string, InternalTab>();
  private activeTabId: string | null = null;
  private activeHeadlessTabId: string | null = null;
  private activeConversationId = "";
  private readonly agentTabs = new Map<string, { tabId: string; runId: string }>();
  private mountedView: WebContentsView | null = null;
  private viewVisible = false;
  private lastBounds: BrowserBounds = { x: 0, y: 0, width: 0, height: 0 };
  private stateListeners = new Set<(state: BrowserStateChange) => void>();
  private debuggerPromises = new Map<string, Promise<void>>();
  private disposed = false;

  constructor(mainWindow: BrowserWindow) {
    this.mainWindow = mainWindow;
    this.sharedSession = session.fromPartition(SHARED_BROWSER_PARTITION, {
      cache: true,
    });

    // Clean standard Chromium User-Agent so sites do not reject Electron UA strings
    const rawUA = this.sharedSession.getUserAgent();
    const cleanUA = rawUA
      .replace(/\s+Electron\/[\d.]+/g, "")
      .replace(/\s+(?:zero-agent|Zero)\/[\d.]+/gi, "");
    this.sharedSession.setUserAgent(cleanUA);

    // Detach any native WebContentsView if renderer reloads or crashes so it never floats orphaned over UI
    this.mainWindow.webContents.on("did-start-navigation", (_e, _url, isInPlace, isMainFrame) => {
      if (isMainFrame && !isInPlace) {
        this.detachView();
      }
    });
    this.mainWindow.webContents.on("render-process-gone", () => {
      this.detachView();
    });
  }

  setActiveConversation(id: string) {
    this.activeConversationId = id;
  }

  onStateChange(listener: (state: BrowserStateChange) => void): () => void {
    this.stateListeners.add(listener);
    return () => this.stateListeners.delete(listener);
  }

  private emitState(reveal?: BrowserReveal) {
    if (this.disposed) return;
    const snapshot: BrowserStateChange = this.getSnapshot();
    if (reveal) snapshot.reveal = reveal;
    for (const listener of this.stateListeners) {
      try {
        listener(snapshot);
      } catch {
        // ignore listener errors
      }
    }
  }

  getToolDefinitions(): BrowserToolDefinition[] {
    return BROWSER_TOOL_DEFINITIONS;
  }

  getSnapshot(): BrowserEngineSnapshot {
    const tabs: BrowserTabPublicState[] = Array.from(this.tabs.values()).map((t) => ({
      id: t.id,
      mode: t.mode,
      url: t.url,
      title: t.title,
      favicon: t.favicon,
      loading: t.loading,
      canGoBack: t.canGoBack,
      canGoForward: t.canGoForward,
      lastScreenshot: t.lastScreenshot,
      navigationError: t.navigationError,
      createdAt: t.createdAt,
    }));

    return {
      partition: SHARED_BROWSER_PARTITION,
      activeTabId: this.activeTabId,
      activeHeadlessTabId: this.activeHeadlessTabId,
      viewAttached: this.viewVisible && this.mountedView !== null,
      tabs,
    };
  }

  async getSessionInfo(): Promise<BrowserSessionInfo> {
    const cookies = await this.sharedSession.cookies.get({});
    const cacheSizeBytes = await this.sharedSession.getCacheSize();
    const storagePath =
      this.sharedSession.getStoragePath() ||
      path.join(app.getPath("userData"), "Partitions", "zero-browser");

    let webviewTabCount = 0;
    let headlessTabCount = 0;
    for (const tab of this.tabs.values()) {
      if (tab.mode === "webview") webviewTabCount += 1;
      else headlessTabCount += 1;
    }

    return {
      partition: SHARED_BROWSER_PARTITION,
      storagePath,
      cookieCount: cookies.length,
      cacheSizeBytes,
      webviewTabCount,
      headlessTabCount,
    };
  }

  createTab(mode: BrowserTabMode = "webview", initialUrl?: string, activate = true): InternalTab {
    if (this.disposed) {
      throw new Error("BrowserEngine has been disposed");
    }
    const url = normalizeUrl(initialUrl ?? "");
    const id = makeTabId(mode);
    let view: WebContentsView | undefined;
    let headlessWindow: BrowserWindow | undefined;
    let wc: WebContents;

    if (mode === "webview") {
      view = new WebContentsView({
        webPreferences: {
          partition: SHARED_BROWSER_PARTITION,
          sandbox: true,
          contextIsolation: true,
          nodeIntegration: false,
          spellcheck: true,
        },
      });
      wc = view.webContents;
      attachContextMenu(wc, () => (this.mainWindow && !this.mainWindow.isDestroyed() ? this.mainWindow : null), {
        isBrowserView: true,
        onOpenInNewTab: (linkUrl) => {
          if (!this.disposed && this.tabs.size < 12) {
            const opened = this.createTab("webview", linkUrl);
            this.switchTab(opened.id);
          }
        },
      });
    } else {
      headlessWindow = new BrowserWindow({
        show: false,
        width: 1280,
        height: 800,
        webPreferences: {
          partition: SHARED_BROWSER_PARTITION,
          offscreen: true,
          sandbox: true,
          contextIsolation: true,
          nodeIntegration: false,
          backgroundThrottling: false,
        },
      });
      wc = headlessWindow.webContents;
    }

    const tab: InternalTab = {
      id,
      mode,
      view,
      headlessWindow,
      webContents: wc,
      url,
      pageRevision: 0,
      title: mode === "headless" ? "Headless Tab" : "New Tab",
      loading: false,
      canGoBack: false,
      canGoForward: false,
      debuggerAttached: false,
      consoleLogs: [],
      networkLogs: [],
      createdAt: Date.now(),
    };

    // Block unsafe scheme navigations (file://, javascript:, data:, chrome:, about:crash)
    wc.on("will-navigate", (event, navUrl) => {
      if (!isAllowedBrowserUrl(navUrl)) {
        event.preventDefault();
      } else {
        // A page-initiated navigation no longer belongs to an older tool.
        tab.navigation?.abort();
      }
    });

    // Route safe http(s) window.open / target="_blank" into a new tab (capped to prevent popup storms)
    wc.setWindowOpenHandler(({ url }) => {
      if (url && /^https?:\/\//i.test(url) && !this.disposed && this.tabs.size < 12) {
        const opened = this.createTab(mode, url);
        if (mode === "webview") {
          this.switchTab(opened.id);
        }
      }
      return { action: "deny" };
    });

    // Reclaim dead tabs automatically if a page calls window.close() or renderer crashes
    const handleTabGone = () => {
      if (this.tabs.has(id)) {
        this.closeTab(id);
      }
    };
    wc.once("destroyed", handleTabGone);
    wc.on("render-process-gone", handleTabGone);

    const syncMeta = () => {
      if (wc.isDestroyed()) return;
      tab.url = wc.getURL() || tab.url;
      tab.title = wc.getTitle() || tab.url || (mode === "headless" ? "Headless Tab" : "New Tab");
      tab.canGoBack = wc.navigationHistory.canGoBack();
      tab.canGoForward = wc.navigationHistory.canGoForward();
      this.emitState();
    };

    wc.on("did-start-navigation", ({ isMainFrame }) => {
      if (!isMainFrame) return;
      tab.pageRevision++;
      tab.lastScreenshot = undefined;
      tab.navigationError = undefined;
      this.emitState();
    });
    wc.on("did-fail-load", (_event, code, desc, _url, main) => {
      // Superseded navigations can finish after the next request has started.
      if (!main || code === -3) return;
      tab.navigationError = desc || String(code);
      this.emitState();
    });

    wc.on("did-start-loading", () => {
      tab.loading = true;
      this.emitState();
    });

    wc.on("did-stop-loading", () => {
      tab.loading = false;
      syncMeta();
    });

    wc.on("did-navigate", syncMeta);
    wc.on("did-navigate-in-page", syncMeta);
    wc.on("page-title-updated", (_e, title) => {
      tab.title = title;
      this.emitState();
    });
    wc.on("page-favicon-updated", (_e, favicons) => {
      tab.favicon = favicons[0];
      this.emitState();
    });
    wc.on("console-message", (event) => {
      tab.consoleLogs.push({
        level: String(event.level),
        text: event.message,
        timestamp: Date.now(),
      });
      if (tab.consoleLogs.length > 200) {
        tab.consoleLogs.splice(0, tab.consoleLogs.length - 200);
      }
    });

    this.tabs.set(id, tab);

    if (mode === "webview") {
      if (activate || !this.activeTabId) {
        this.activeTabId = id;
        this.syncMountedView();
      }
    } else {
      this.activeHeadlessTabId = id;
      if (!this.activeTabId) {
        this.activeTabId = id;
      }
    }

    if (url !== "about:blank") {
      void wc.loadURL(url).catch(() => {});
    }

    this.emitState();
    return tab;
  }

  closeTab(tabId: string): boolean {
    const tab = this.tabs.get(tabId);
    if (!tab) return false;

    if (tab.view && this.mountedView === tab.view) {
      this.unmountCurrentView();
    }

    try {
      if (!tab.webContents.isDestroyed()) {
        if (tab.debuggerAttached) {
          tab.webContents.debugger.detach();
        }
        if (tab.headlessWindow && !tab.headlessWindow.isDestroyed()) {
          tab.headlessWindow.destroy();
        } else {
          tab.webContents.close();
        }
      }
    } catch {
      // Ignore already-destroyed webContents
    }

    this.tabs.delete(tabId);
    for (const [session, selection] of this.agentTabs) {
      if (selection.tabId === tabId) this.agentTabs.delete(session);
    }
    this.debuggerPromises.delete(tabId);

    if (this.activeTabId === tabId) {
      const nextWebview = Array.from(this.tabs.values()).find((t) => t.mode === "webview");
      const nextAny = Array.from(this.tabs.values())[0];
      this.activeTabId = nextWebview?.id ?? nextAny?.id ?? null;
    }

    if (this.activeHeadlessTabId === tabId) {
      const nextHeadless = Array.from(this.tabs.values()).find((t) => t.mode === "headless");
      this.activeHeadlessTabId = nextHeadless?.id ?? null;
    }

    this.syncMountedView();
    this.emitState();
    return true;
  }

  switchTab(tabId: string, owner?: BrowserReveal): boolean {
    const tab = this.tabs.get(tabId);
    if (!tab) return false;
    // Background work can keep using its own tab without taking the user's view.
    if (owner) {
      this.agentTabs.set(owner.sessionId, { tabId, runId: owner.runId });
      if (owner.conversationId !== this.activeConversationId || tab.mode === "headless") return true;
    }
    this.activeTabId = tab.id;
    if (tab.mode === "headless") {
      this.activeHeadlessTabId = tab.id;
    }
    this.syncMountedView();
    this.emitState(owner);
    return true;
  }

  private scaleBoundsForZoom(bounds: BrowserBounds): BrowserBounds {
    const zoom =
      !this.mainWindow.isDestroyed() ? this.mainWindow.webContents.getZoomFactor() || 1 : 1;
    return {
      x: Math.round(bounds.x * zoom),
      y: Math.round(bounds.y * zoom),
      width: Math.max(0, Math.round(bounds.width * zoom)),
      height: Math.max(0, Math.round(bounds.height * zoom)),
    };
  }

  attachView(bounds: BrowserBounds) {
    if (this.disposed || this.mainWindow.isDestroyed()) return;
    this.viewVisible = true;
    this.lastBounds = this.scaleBoundsForZoom(bounds);

    // Ensure at least one visible webview tab exists when user opens the browser pane
    if (!this.activeTabId) {
      this.createTab("webview", "https://example.com");
    }

    this.syncMountedView();
    this.emitState();
  }

  setBounds(bounds: BrowserBounds) {
    if (this.disposed || this.mainWindow.isDestroyed()) return;
    this.lastBounds = this.scaleBoundsForZoom(bounds);
    if (this.viewVisible && this.mountedView) {
      if (this.lastBounds.width < 24 || this.lastBounds.height < 24) {
        this.unmountCurrentView();
      } else {
        this.mountedView.setBounds(this.lastBounds);
      }
    } else if (this.viewVisible && this.lastBounds.width >= 24 && this.lastBounds.height >= 24) {
      this.syncMountedView();
    }
  }

  detachView() {
    this.viewVisible = false;
    this.unmountCurrentView();
    this.emitState();
  }

  private unmountCurrentView() {
    if (this.mountedView && !this.mainWindow.isDestroyed()) {
      try {
        this.mainWindow.contentView.removeChildView(this.mountedView);
      } catch {
        // Ignore if not currently attached
      }
    }
    this.mountedView = null;
  }

  private syncMountedView() {
    if (this.mainWindow.isDestroyed()) return;
    if (!this.viewVisible || this.lastBounds.width < 24 || this.lastBounds.height < 24) {
      this.unmountCurrentView();
      return;
    }

    const active = this.activeTabId ? this.tabs.get(this.activeTabId) : null;
    if (!active || active.mode !== "webview" || !active.view) {
      this.unmountCurrentView();
      return;
    }

    if (this.mountedView !== active.view) {
      this.unmountCurrentView();
      this.mainWindow.contentView.addChildView(active.view);
      this.mountedView = active.view;
    }
    this.mountedView.setBounds(this.lastBounds);
  }

  toggleDevTools(tabId?: string) {
    if (this.disposed) return;
    const targetId = tabId ?? this.activeTabId;
    if (!targetId) return;
    const tab = this.tabs.get(targetId);
    if (!tab || tab.webContents.isDestroyed()) return;
    if (tab.webContents.isDevToolsOpened()) {
      tab.webContents.closeDevTools();
    } else {
      tab.webContents.openDevTools({ mode: "detach" });
    }
  }

  private resolveTab(tabId?: string, preferredMode?: BrowserTabMode): InternalTab {
    if (tabId) {
      const exact = this.tabs.get(tabId);
      if (exact) return exact;
      throw new Error(`Browser tab not found: ${tabId}`);
    }

    if (preferredMode === "headless") {
      if (this.activeHeadlessTabId && this.tabs.has(this.activeHeadlessTabId)) {
        return this.tabs.get(this.activeHeadlessTabId)!;
      }
      const existing = Array.from(this.tabs.values()).find((t) => t.mode === "headless");
      if (existing) return existing;
      return this.createTab("headless");
    }

    if (preferredMode === "webview") {
      const active = this.activeTabId ? this.tabs.get(this.activeTabId) : null;
      if (active && active.mode === "webview") return active;
      const existing = Array.from(this.tabs.values()).find((t) => t.mode === "webview");
      if (existing) return existing;
      return this.createTab("webview");
    }

    if (this.activeTabId && this.tabs.has(this.activeTabId)) {
      return this.tabs.get(this.activeTabId)!;
    }
    return this.createTab("headless");
  }

  private async ensureDebugger(tab: InternalTab): Promise<void> {
    if (this.disposed || tab.webContents.isDestroyed()) {
      throw new Error("Target browser tab has been closed");
    }
    if (tab.debuggerAttached && tab.webContents.debugger.isAttached()) {
      return;
    }

    const inFlight = this.debuggerPromises.get(tab.id);
    if (inFlight) return inFlight;

    const promise = (async () => {
      if (tab.webContents.isDestroyed()) {
        throw new Error("Target browser tab has been closed");
      }
      const dbg = tab.webContents.debugger;
      if (!dbg.isAttached()) {
        dbg.attach("1.3");
      }
      tab.debuggerAttached = true;

      dbg.removeAllListeners("detach");
      dbg.removeAllListeners("message");

      dbg.on("detach", () => {
        tab.debuggerAttached = false;
      });

      dbg.on("message", (_event, method, params) => {
        if (method === "Network.requestWillBeSent") {
          tab.networkLogs.push({
            requestId: String(params.requestId || ""),
            url: String(params.request?.url || ""),
            method: String(params.request?.method || "GET"),
            resourceType: params.type ? String(params.type) : undefined,
            timestamp: Date.now(),
          });
          if (tab.networkLogs.length > 200) {
            tab.networkLogs.splice(0, tab.networkLogs.length - 200);
          }
        } else if (method === "Network.responseReceived") {
          const reqId = String(params.requestId || "");
          const item = [...tab.networkLogs].reverse().find((n) => n.requestId === reqId);
          if (item) {
            item.status = Number(params.response?.status ?? 0);
          }
        } else if (method === "Network.loadingFailed") {
          const reqId = String(params.requestId || "");
          const item = [...tab.networkLogs].reverse().find((n) => n.requestId === reqId);
          if (item) {
            item.failed = true;
            item.errorText = String(params.errorText || "failed");
          }
        }
      });

      const withTimeout = <T,>(p: Promise<T>, ms: number): Promise<T | null> =>
        Promise.race([
          p.catch(() => null),
          new Promise<null>((resolve) => {
            const t = setTimeout(() => resolve(null), ms);
            t.unref?.();
          }),
        ]);

      // A fresh offscreen tab may not acknowledge commands until its first
      // load. Send all three now, with Network first for initial requests.
      await Promise.all(["Network.enable", "Page.enable", "Runtime.enable"].map(
        (method) => withTimeout(dbg.sendCommand(method), 500)
      ));
    })().finally(() => {
      if (this.debuggerPromises.get(tab.id) === promise) {
        this.debuggerPromises.delete(tab.id);
      }
    });

    this.debuggerPromises.set(tab.id, promise);
    return promise;
  }

  private async sendCDP<T = Record<string, unknown>>(
    tab: InternalTab,
    method: string,
    params?: Record<string, unknown>,
    timeoutMs = 30_000,
    signal?: AbortSignal
  ): Promise<T> {
    signal?.throwIfAborted();
    await abortable(this.ensureDebugger(tab), signal);
    signal?.throwIfAborted();
    if (tab.webContents.isDestroyed()) {
      throw new Error("Target browser tab has been closed");
    }
    let timer: ReturnType<typeof setTimeout> | undefined;
    try {
      return (await abortable(Promise.race([
        tab.webContents.debugger.sendCommand(method, params || {}),
        new Promise<never>((_, reject) => {
          timer = setTimeout(
            () => reject(new Error(`CDP ${method} timed out after ${timeoutMs}ms`)),
            timeoutMs
          );
          timer.unref?.();
        }),
      ]), signal)) as T;
    } finally {
      if (timer) clearTimeout(timer);
    }
  }

  private async evalInPage<T = unknown>(
    tab: InternalTab,
    expression: string,
    awaitPromise = true,
    signal?: AbortSignal
  ): Promise<T> {
    const res = await this.sendCDP<{
      result?: { value?: T; description?: string; type?: string };
      exceptionDetails?: { text?: string; exception?: { description?: string } };
    }>(tab, "Runtime.evaluate", {
      expression,
      returnByValue: true,
      awaitPromise,
      userGesture: true,
    }, undefined, signal);

    if (res.exceptionDetails) {
      const msg =
        res.exceptionDetails.exception?.description ||
        res.exceptionDetails.text ||
        "Evaluation error";
      throw new Error(msg);
    }
    return res.result?.value as T;
  }

  async navigateTab(
    url: string,
    tabId?: string,
    mode?: BrowserTabMode,
    timeoutMs = 20000,
    signal?: AbortSignal,
    owner?: BrowserReveal
  ): Promise<{ tabId: string; mode: BrowserTabMode; url: string; title: string }> {
    signal?.throwIfAborted();
    const normalized = normalizeUrl(url);
    const background = owner && owner.conversationId !== this.activeConversationId;
    const tab = background && !tabId && mode === "webview"
      ? this.createTab(mode, undefined, false)
      : this.resolveTab(tabId, mode);
    if (tab.webContents.isDestroyed()) {
      throw new Error("Target browser tab has been closed");
    }
    // Select a validated target before awaiting the network. Never re-open
    // the pane on completion if the user closed it while the page loaded.
    if (owner) this.switchTab(tab.id, owner);
    const clampedTimeout = Number.isFinite(timeoutMs) ? Math.min(60_000, Math.max(1_000, timeoutMs)) : 20_000;

    await this.waitForTabNavigation(
      tab, () => tab.webContents.loadURL(normalized), signal, clampedTimeout, true
    );

    if (tab.webContents.isDestroyed()) {
      throw new Error("Target browser tab was closed during navigation");
    }

    // Attach CDP debugger once the renderer process is live so network/DOM tools are ready
    await abortable(this.ensureDebugger(tab).catch(() => {}), signal);
    signal?.throwIfAborted();

    if (!tab.webContents.isDestroyed()) {
      tab.url = tab.webContents.getURL() || normalized;
      tab.title = tab.webContents.getTitle() || tab.url;
    }
    this.emitState();

    return {
      tabId: tab.id,
      mode: tab.mode,
      url: tab.url,
      title: tab.title,
    };
  }

  private async waitForTabNavigation(
    tab: InternalTab,
    trigger: () => void | Promise<void>,
    signal?: AbortSignal,
    timeoutMs = 15_000,
    loadUrl = false
  ): Promise<void> {
    signal?.throwIfAborted();
    const wc = tab.webContents;
    if (wc.isDestroyed()) throw new Error("Target browser tab has been closed");
    const previous = tab.navigation;
    const owner = new AbortController();
    tab.navigation = owner;
    previous?.abort();
    // Invalidate the old page as soon as a navigation is accepted. Debugger
    // setup can yield before Chromium fires did-start-navigation.
    tab.pageRevision++;
    tab.lastScreenshot = undefined;
    tab.navigationError = undefined;
    this.emitState();
    const request = signal ? AbortSignal.any([signal, owner.signal]) : owner.signal;

    try {
      if (loadUrl) await abortable(this.ensureDebugger(tab).catch(() => {}), request);
      request.throwIfAborted();
      await new Promise<void>((resolve, reject) => {
        let settled = false;
        let redirectTimer: ReturnType<typeof setTimeout> | undefined;
        const finish = (error?: unknown) => {
          if (settled) return;
          settled = true;
          clearTimeout(timer);
          clearTimeout(redirectTimer);
          request.removeEventListener("abort", onAbort);
          wc.removeListener("did-finish-load", done);
          wc.removeListener("did-navigate-in-page", onInPage);
          wc.removeListener("did-fail-load", onFail);
          wc.removeListener("destroyed", onDestroyed);
          if (error) reject(error);
          else resolve();
        };
        const done = () => finish();
        const onDestroyed = () => finish(new Error("Target browser tab was closed during navigation"));
        const onInPage = (_e: unknown, _url: string, main: boolean) => {
          if (main) done();
        };
        const onFail = (_e: unknown, code: number, desc: string, _url: string, main: boolean) => {
          if (!main || code === -3) return;
          finish(new Error(`Navigation failed (${code}): ${desc}`));
        };
        const onAbort = () => {
          finish(request.reason);
          // A newer tool or a user navigation on the same tab may already
          // have taken over. Only stop the load started by this operation.
          if (signal?.aborted && tab.navigation === owner && !wc.isDestroyed()) wc.stop();
        };
        const timer = setTimeout(() => {
          // A stalled page must never return the old document as a successful navigation.
          finish(new Error(`Navigation timed out after ${timeoutMs}ms`));
          if (tab.navigation !== owner || wc.isDestroyed()) return;
          tab.navigationError = "ERR_TIMED_OUT";
          wc.stop();
          this.emitState();
        }, timeoutMs);
        timer.unref?.();
        request.addEventListener("abort", onAbort, { once: true });
        wc.once("did-finish-load", done);
        wc.on("did-navigate-in-page", onInPage);
        wc.on("did-fail-load", onFail);
        wc.once("destroyed", onDestroyed);
        try {
          trigger()?.then(done, (err) => {
            if (settled) return;
            if (!String(err).includes("ERR_ABORTED")) return finish(err);
            // Allow a client-side redirect to settle before reporting success.
            redirectTimer = setTimeout(() => {
              if (!wc.isDestroyed() && !wc.isLoading()) done();
            }, 300);
            redirectTimer.unref?.();
          });
        } catch (err) {
          finish(err);
        }
      });
    } catch (error) {
      if (tab.navigation === owner && !request.aborted && !wc.isDestroyed() && !tab.navigationError) {
        tab.navigationError = String(error).match(/ERR_[A-Z_]+/)?.[0] ?? "ERR_FAILED";
        this.emitState();
      }
      throw error;
    } finally {
      if (tab.navigation === owner) tab.navigation = undefined;
    }
  }

  async captureScreenshot(
    tab: InternalTab,
    options?: { fullPage?: boolean; format?: "png" | "jpeg"; quality?: number }
  ): Promise<{ dataUrl: string; format: string; byteLength: number }> {
    if (tab.webContents.isDestroyed()) {
      throw new Error("Target browser tab has been closed");
    }
    const revision = tab.pageRevision;
    const format = options?.format === "jpeg" ? "jpeg" : "png";
    const quality = options?.quality ?? 85;

    let buf: Buffer | null = null;
    let capturedImage: Electron.NativeImage | null = null;

    if (options?.fullPage) {
      try {
        const params: Record<string, unknown> = { format, captureBeyondViewport: true };
        if (format === "jpeg") params.quality = quality;
        const res = await this.sendCDP<{ data: string }>(tab, "Page.captureScreenshot", params, 4000);
        if (res?.data) {
          buf = Buffer.from(res.data, "base64");
        }
      } catch {
        // Fallback below
      }
    }

    if (!buf) {
      // Bound native capturePage with a timeout so unmounted 0x0 WebContentsViews never hang
      try {
        const img = await new Promise<Electron.NativeImage | null>((resolve) => {
          let settled = false;
          const t = setTimeout(() => {
            if (!settled) {
              settled = true;
              resolve(null);
            }
          }, 3000);
          t.unref?.();
          tab.webContents
            .capturePage()
            .then((resImg) => {
              if (!settled) {
                settled = true;
                clearTimeout(t);
                resolve(resImg);
              }
            })
            .catch(() => {
              if (!settled) {
                settled = true;
                clearTimeout(t);
                resolve(null);
              }
            });
        });
        if (img && !img.isEmpty()) {
          capturedImage = img;
          buf = format === "jpeg" ? img.toJPEG(quality) : img.toPNG();
        }
      } catch {
        // Fall through to CDP fallback
      }
    }

    if (!buf) {
      // Fallback to CDP Page.captureScreenshot (works even when WebContentsView is unmounted/hidden)
      const params: Record<string, unknown> = { format };
      if (format === "jpeg") params.quality = quality;
      const res = await this.sendCDP<{ data: string }>(tab, "Page.captureScreenshot", params, 6000);
      if (!res?.data) {
        throw new Error("Failed to capture browser screenshot");
      }
      buf = Buffer.from(res.data, "base64");
    }

    const dataUrl = `data:image/${format};base64,${buf.toString("base64")}`;
    // Only cache small JPEG thumbnail previews for headless tabs without double-capturing
    if (tab.mode === "headless" && tab.pageRevision === revision && !tab.loading && !tab.navigation) {
      try {
        const previewImg = capturedImage ?? nativeImage.createFromBuffer(buf);
        if (!previewImg.isEmpty()) {
          tab.lastScreenshot = `data:image/jpeg;base64,${previewImg.toJPEG(70).toString("base64")}`;
        } else if (dataUrl.length <= 400_000) {
          tab.lastScreenshot = dataUrl;
        }
      } catch {
        if (dataUrl.length <= 400_000) tab.lastScreenshot = dataUrl;
      }
      this.emitState();
    }
    return {
      dataUrl,
      format,
      byteLength: buf.byteLength,
    };
  }

  private async resolveElementCenter(
    tab: InternalTab,
    target: { ref?: string; selector?: string; x?: number; y?: number },
    signal?: AbortSignal
  ): Promise<{ x: number; y: number; tag?: string; text?: string }> {
    if (typeof target.x === "number" && typeof target.y === "number") {
      return { x: target.x, y: target.y };
    }

    const selector = target.ref
      ? `[data-zero-ref="${target.ref.replace(/"/g, '\\"')}"]`
      : target.selector;
    if (!selector) {
      throw new Error("Provide ref, selector, or (x, y) coordinates");
    }

    const info = await this.evalInPage<{
      found: boolean;
      x: number;
      y: number;
      tag?: string;
      text?: string;
    }>(
      tab,
      `(() => {
        const el = document.querySelector(${JSON.stringify(selector)});
        if (!el) return { found: false, x: 0, y: 0 };
        el.scrollIntoView({ block: 'center', inline: 'center', behavior: 'instant' });
        const rect = el.getBoundingClientRect();
        return {
          found: true,
          x: Math.round(rect.left + rect.width / 2),
          y: Math.round(rect.top + rect.height / 2),
          tag: el.tagName.toLowerCase(),
          text: (el.innerText || el.getAttribute('aria-label') || '').trim().slice(0, 80)
        };
      })()`,
      false,
      signal
    );

    if (!info?.found) {
      throw new Error(`Element not found for ${target.ref ? `ref "${target.ref}"` : `selector "${selector}"`}`);
    }
    return { x: info.x, y: info.y, tag: info.tag, text: info.text };
  }

  async executeTool(
    name: string,
    args: Record<string, unknown> = {},
    signal?: AbortSignal,
    owner?: BrowserReveal
  ): Promise<BrowserToolResult> {
    const start = Date.now();
    const mode =
      args.mode === "webview" || args.mode === "headless" ? args.mode : undefined;
    const background = owner && owner.conversationId !== this.activeConversationId;
    // Follow a run's selected tab across chat switches. A new foreground
    // request starts from the user's current selection.
    const selection = owner && this.agentTabs.get(owner.sessionId);
    const previous = selection && this.tabs.get(selection.tabId);
    const ownTab = previous && (background || selection.runId === owner?.runId) &&
      (!mode || previous.mode === mode) ? previous.id : undefined;
    const tabId = typeof args.tabId === "string" && args.tabId ? args.tabId : ownTab;

    const sendInput = (tab: InternalTab, method: string, params: Record<string, unknown>) =>
      this.sendCDP(tab, method, params, undefined, signal);
    try {
      signal?.throwIfAborted();
      switch (name) {
        case "browser_navigate": {
          const url = String(args.url || "");
          if (!url) throw new Error("url is required");
          // After a chat switch its last tab may still be on screen. An
          // implicit background navigation must not overwrite that page.
          const avoidVisible = background && !args.tabId && mode === "webview" && tabId === this.activeTabId;
          const res = await this.navigateTab(
            url,
            avoidVisible ? undefined : tabId,
            mode,
            typeof args.timeoutMs === "number" ? args.timeoutMs : 20000,
            signal,
            owner
          );
          return { ok: true, tool: name, tabId: res.tabId, mode: res.mode, data: res, durationMs: Date.now() - start };
        }

        case "browser_new_tab": {
          const targetMode = mode ?? "webview";
          const initialUrl = typeof args.url === "string" && args.url ? normalizeUrl(args.url) : undefined;
          const tab = this.createTab(targetMode, undefined, !background);
          if (owner) this.switchTab(tab.id, owner);
          if (initialUrl) {
            await this.navigateTab(initialUrl, tab.id, targetMode, undefined, signal);
          }
          return {
            ok: true,
            tool: name,
            tabId: tab.id,
            mode: tab.mode,
            data: { tabId: tab.id, mode: tab.mode, url: tab.url, title: tab.title },
            durationMs: Date.now() - start,
          };
        }

        case "browser_close_tab": {
          const target = String(args.tabId || "");
          const closed = this.closeTab(target);
          return { ok: closed, tool: name, tabId: target, data: { closed }, durationMs: Date.now() - start };
        }

        case "browser_list_tabs": {
          const snap = this.getSnapshot();
          const tabs = mode ? snap.tabs.filter((t) => t.mode === mode) : snap.tabs;
          return {
            ok: true,
            tool: name,
            data: {
              partition: snap.partition,
              activeTabId: ownTab ?? snap.activeTabId,
              activeHeadlessTabId: snap.activeHeadlessTabId,
              tabs: tabs.map(({ lastScreenshot: _omit, ...rest }) => rest),
            },
            durationMs: Date.now() - start,
          };
        }

        case "browser_switch_tab": {
          const target = String(args.tabId || "");
          const ok = this.switchTab(target, owner);
          if (!ok) throw new Error(`Browser tab not found: ${target}`);
          return { ok, tool: name, tabId: target, data: { activeTabId: target }, durationMs: Date.now() - start };
        }

        case "browser_back": {
          const tab = this.resolveTab(tabId, mode);
          const canGo = tab.webContents.navigationHistory.canGoBack();
          if (canGo) {
            await this.waitForTabNavigation(tab, () => tab.webContents.navigationHistory.goBack(), signal);
          }
          const curUrl = !tab.webContents.isDestroyed() ? tab.webContents.getURL() : tab.url;
          return {
            ok: true,
            tool: name,
            tabId: tab.id,
            mode: tab.mode,
            data: { navigated: canGo, url: curUrl },
            durationMs: Date.now() - start,
          };
        }

        case "browser_forward": {
          const tab = this.resolveTab(tabId, mode);
          const canGo = tab.webContents.navigationHistory.canGoForward();
          if (canGo) {
            await this.waitForTabNavigation(tab, () => tab.webContents.navigationHistory.goForward(), signal);
          }
          const curUrl = !tab.webContents.isDestroyed() ? tab.webContents.getURL() : tab.url;
          return {
            ok: true,
            tool: name,
            tabId: tab.id,
            mode: tab.mode,
            data: { navigated: canGo, url: curUrl },
            durationMs: Date.now() - start,
          };
        }

        case "browser_reload": {
          const tab = this.resolveTab(tabId, mode);
          await this.waitForTabNavigation(tab, () => tab.webContents.reload(), signal);
          const curUrl = !tab.webContents.isDestroyed() ? tab.webContents.getURL() : tab.url;
          return {
            ok: true,
            tool: name,
            tabId: tab.id,
            mode: tab.mode,
            data: { url: curUrl },
            durationMs: Date.now() - start,
          };
        }

        case "browser_snapshot": {
          const tab = this.resolveTab(tabId, mode);
          const maxElements = typeof args.maxElements === "number" ? args.maxElements : 120;
          const maxTextLength = typeof args.maxTextLength === "number" ? args.maxTextLength : 5000;

          const data = await this.evalInPage(
            tab,
            `(() => {
              const interactiveSelector = 'a[href], button, input, textarea, select, [role="button"], [role="link"], [role="textbox"], [role="tab"], [role="menuitem"], [contenteditable="true"]';
              document.querySelectorAll('[data-zero-ref]').forEach(el => el.removeAttribute('data-zero-ref'));
              const nodes = Array.from(document.querySelectorAll(interactiveSelector));
              const elements = [];
              let idx = 1;
              for (const el of nodes) {
                if (elements.length >= ${maxElements}) break;
                const style = window.getComputedStyle(el);
                if (style.display === 'none' || style.visibility === 'hidden' || style.opacity === '0') continue;
                const rect = el.getBoundingClientRect();
                if (rect.width < 2 || rect.height < 2) continue;
                const ref = 'e' + (idx++);
                el.setAttribute('data-zero-ref', ref);
                const tag = el.tagName.toLowerCase();
                const type = el.getAttribute('type') || undefined;
                const role = el.getAttribute('role') || undefined;
                const label = (
                  el.getAttribute('aria-label') ||
                  el.getAttribute('placeholder') ||
                  el.innerText ||
                  el.getAttribute('title') ||
                  ''
                ).replace(/\\s+/g, ' ').trim().slice(0, 100);
                const href = tag === 'a' ? (el.getAttribute('href') || '').slice(0, 180) : undefined;
                const value = ('value' in el && typeof el.value === 'string' && type !== 'password')
                  ? el.value.slice(0, 80)
                  : undefined;
                elements.push({
                  ref,
                  tag,
                  type,
                  role,
                  label,
                  href,
                  value,
                  bounds: {
                    x: Math.round(rect.left),
                    y: Math.round(rect.top),
                    w: Math.round(rect.width),
                    h: Math.round(rect.height),
                  }
                });
              }
              const text = (document.body?.innerText || '')
                .replace(/\\n{3,}/g, '\\n\\n')
                .trim()
                .slice(0, ${maxTextLength});
              return {
                url: location.href,
                title: document.title,
                viewport: { width: window.innerWidth, height: window.innerHeight },
                elementCount: elements.length,
                elements,
                text,
              };
            })()`,
            false,
            signal
          );

          return { ok: true, tool: name, tabId: tab.id, mode: tab.mode, data, durationMs: Date.now() - start };
        }

        case "browser_click": {
          const tab = this.resolveTab(tabId, mode);
          const pos = await this.resolveElementCenter(tab, {
            ref: typeof args.ref === "string" ? args.ref : undefined,
            selector: typeof args.selector === "string" ? args.selector : undefined,
            x: typeof args.x === "number" ? args.x : undefined,
            y: typeof args.y === "number" ? args.y : undefined,
          }, signal);
          const button =
            args.button === "right" || args.button === "middle" ? args.button : "left";
          const clickCount = typeof args.clickCount === "number" ? args.clickCount : 1;

          await sendInput(tab, "Input.dispatchMouseEvent", {
            type: "mouseMoved",
            x: pos.x,
            y: pos.y,
          });
          await sendInput(tab, "Input.dispatchMouseEvent", {
            type: "mousePressed",
            x: pos.x,
            y: pos.y,
            button,
            clickCount,
          });
          await sendInput(tab, "Input.dispatchMouseEvent", {
            type: "mouseReleased",
            x: pos.x,
            y: pos.y,
            button,
            clickCount,
          });

          return { ok: true, tool: name, tabId: tab.id, mode: tab.mode, data: pos, durationMs: Date.now() - start };
        }

        case "browser_type": {
          const tab = this.resolveTab(tabId, mode);
          const text = String(args.text ?? "");
          if (args.ref || args.selector) {
            const targetSelector = args.ref
              ? `[data-zero-ref="${String(args.ref).replace(/"/g, '\\"')}"]`
              : String(args.selector);
            const pos = await this.resolveElementCenter(tab, {
              ref: typeof args.ref === "string" ? args.ref : undefined,
              selector: typeof args.selector === "string" ? args.selector : undefined,
            }, signal);
            await sendInput(tab, "Input.dispatchMouseEvent", {
              type: "mousePressed",
              x: pos.x,
              y: pos.y,
              button: "left",
              clickCount: 1,
            });
            await sendInput(tab, "Input.dispatchMouseEvent", {
              type: "mouseReleased",
              x: pos.x,
              y: pos.y,
              button: "left",
              clickCount: 1,
            });
            // Explicitly focus the target element so typing works reliably even on unmounted/occluded views
            await this.evalInPage(
              tab,
              `(() => {
                const el = document.querySelector(${JSON.stringify(targetSelector)});
                if (el && typeof el.focus === 'function') {
                  el.focus({ preventScroll: true });
                }
              })()`,
              false,
              signal
            );
          }

          if (args.clear) {
            // Works on native inputs, React/Vue controlled inputs, AND contenteditable editors
            await this.evalInPage(
              tab,
              `(() => {
                const el = document.activeElement;
                if (!el) return;
                if (el instanceof HTMLInputElement || el instanceof HTMLTextAreaElement) {
                  el.select();
                  const proto = el instanceof HTMLTextAreaElement
                    ? HTMLTextAreaElement.prototype
                    : HTMLInputElement.prototype;
                  const setter = Object.getOwnPropertyDescriptor(proto, 'value')?.set;
                  if (setter) setter.call(el, '');
                  else el.value = '';
                  el.dispatchEvent(new Event('input', { bubbles: true }));
                  el.dispatchEvent(new Event('change', { bubbles: true }));
                } else if (el.isContentEditable) {
                  const sel = window.getSelection();
                  const range = document.createRange();
                  range.selectNodeContents(el);
                  sel?.removeAllRanges();
                  sel?.addRange(range);
                  document.execCommand('delete', false);
                }
              })()`,
              false,
              signal
            );
          }

          if (text.length > 0) {
            await sendInput(tab, "Input.insertText", { text });
          }

          if (args.pressEnter) {
            await sendInput(tab, "Input.dispatchKeyEvent", {
              type: "keyDown",
              key: "Enter",
              code: "Enter",
              windowsVirtualKeyCode: 13,
              text: "\r",
            });
            await sendInput(tab, "Input.dispatchKeyEvent", {
              type: "keyUp",
              key: "Enter",
              code: "Enter",
              windowsVirtualKeyCode: 13,
            });
          }

          return {
            ok: true,
            tool: name,
            tabId: tab.id,
            mode: tab.mode,
            data: { typedLength: text.length, pressEnter: Boolean(args.pressEnter) },
            durationMs: Date.now() - start,
          };
        }

        case "browser_press_key": {
          const tab = this.resolveTab(tabId, mode);
          const key = String(args.key || "Enter");
          const mapped = KEY_CODE_MAP[key];
          await sendInput(tab, "Input.dispatchKeyEvent", {
            type: "keyDown",
            key,
            code: mapped?.code || key,
            windowsVirtualKeyCode: mapped?.keyCode || 0,
            text: mapped?.text || (key.length === 1 ? key : undefined),
          });
          await sendInput(tab, "Input.dispatchKeyEvent", {
            type: "keyUp",
            key,
            code: mapped?.code || key,
            windowsVirtualKeyCode: mapped?.keyCode || 0,
          });
          return { ok: true, tool: name, tabId: tab.id, mode: tab.mode, data: { key }, durationMs: Date.now() - start };
        }

        case "browser_scroll": {
          const tab = this.resolveTab(tabId, mode);
          const direction = String(args.direction || "down");
          const amount = typeof args.amount === "number" ? args.amount : 500;
          const dx = direction === "right" ? amount : direction === "left" ? -amount : 0;
          const dy = direction === "down" ? amount : direction === "up" ? -amount : 0;
          const selector = typeof args.selector === "string" ? args.selector : null;

          const scrollState = await this.evalInPage(
            tab,
            `(() => {
              const target = ${selector ? `document.querySelector(${JSON.stringify(selector)})` : "null"};
              if (target) {
                target.scrollBy(${dx}, ${dy});
                return { scrollLeft: target.scrollLeft, scrollTop: target.scrollTop };
              }
              window.scrollBy(${dx}, ${dy});
              return { scrollX: window.scrollX, scrollY: window.scrollY };
            })()`,
            false,
            signal
          );
          return { ok: true, tool: name, tabId: tab.id, mode: tab.mode, data: scrollState, durationMs: Date.now() - start };
        }

        case "browser_wait": {
          const tab = this.resolveTab(tabId, mode);
          if (typeof args.ms === "number" && !args.selector && !args.text) {
            const capped = Math.min(30000, Math.max(0, args.ms));
            await delay(capped, undefined, { signal });
            return { ok: true, tool: name, tabId: tab.id, mode: tab.mode, data: { waitedMs: capped }, durationMs: Date.now() - start };
          }
          const selector = typeof args.selector === "string" && args.selector.trim() ? args.selector : null;
          const text = typeof args.text === "string" && args.text.length > 0 ? args.text : null;
          if (!selector && !text) {
            throw new Error("browser_wait requires at least one of `ms`, `selector`, or `text`");
          }
          const timeoutMs =
            typeof args.timeoutMs === "number" && Number.isFinite(args.timeoutMs)
              ? Math.min(60_000, Math.max(200, args.timeoutMs))
              : 10000;
          const deadline = Date.now() + timeoutMs;

          while (Date.now() < deadline) {
            if (this.disposed || tab.webContents.isDestroyed()) {
              throw new Error("Target browser tab was closed while waiting");
            }
            try {
              const matched = await this.evalInPage<boolean>(
                tab,
                `(() => {
                  if (${selector ? "true" : "false"} && !document.querySelector(${JSON.stringify(selector)})) return false;
                  if (${text ? "true" : "false"} && !(document.body?.innerText || '').includes(${JSON.stringify(text)})) return false;
                  return true;
                })()`,
                false,
                signal
              );
              if (matched) {
                return { ok: true, tool: name, tabId: tab.id, mode: tab.mode, data: { matched: true }, durationMs: Date.now() - start };
              }
            } catch (evalErr) {
              const msg = evalErr instanceof Error ? evalErr.message : String(evalErr);
              // Retry transient context destruction during cross-page navigation
              if (!/context was destroyed|Cannot find context/i.test(msg)) {
                throw evalErr;
              }
            }
            await delay(150, undefined, { signal });
          }
          throw new Error(`Timed out after ${timeoutMs}ms waiting for condition`);
        }

        case "browser_evaluate": {
          const tab = this.resolveTab(tabId, mode);
          const expression = String(args.expression || "");
          const result = await this.evalInPage(tab, expression, args.awaitPromise !== false, signal);
          return { ok: true, tool: name, tabId: tab.id, mode: tab.mode, data: { result }, durationMs: Date.now() - start };
        }

        case "browser_screenshot": {
          const tab = this.resolveTab(tabId, mode);
          const shot = await this.captureScreenshot(tab, {
            fullPage: Boolean(args.fullPage),
            format: args.format === "jpeg" ? "jpeg" : "png",
            quality: typeof args.quality === "number" ? args.quality : 85,
          });
          return { ok: true, tool: name, tabId: tab.id, mode: tab.mode, data: shot, durationMs: Date.now() - start };
        }

        case "browser_get_cookies": {
          const filter: Electron.CookiesGetFilter = {};
          if (typeof args.url === "string" && args.url) filter.url = args.url;
          if (typeof args.domain === "string" && args.domain) filter.domain = args.domain;
          if (typeof args.name === "string" && args.name) filter.name = args.name;
          const cookies: Cookie[] = await this.sharedSession.cookies.get(filter);
          return {
            ok: true,
            tool: name,
            data: { partition: SHARED_BROWSER_PARTITION, count: cookies.length, cookies },
            durationMs: Date.now() - start,
          };
        }

        case "browser_set_cookie": {
          const details: CookiesSetDetails = {
            url: String(args.url || ""),
            name: String(args.name || ""),
            value: String(args.value ?? ""),
            domain: typeof args.domain === "string" ? args.domain : undefined,
            path: typeof args.path === "string" ? args.path : "/",
            secure: typeof args.secure === "boolean" ? args.secure : undefined,
            httpOnly: typeof args.httpOnly === "boolean" ? args.httpOnly : undefined,
            sameSite:
              args.sameSite === "unspecified" ||
              args.sameSite === "no_restriction" ||
              args.sameSite === "lax" ||
              args.sameSite === "strict"
                ? args.sameSite
                : undefined,
            expirationDate:
              typeof args.expirationDate === "number" ? args.expirationDate : undefined,
          };
          await this.sharedSession.cookies.set(details);
          return {
            ok: true,
            tool: name,
            data: { partition: SHARED_BROWSER_PARTITION, set: details.name, url: details.url },
            durationMs: Date.now() - start,
          };
        }

        case "browser_clear_cookies": {
          if (typeof args.url === "string" && args.url) {
            const cookies = await this.sharedSession.cookies.get({ url: args.url });
            for (const c of cookies) {
              signal?.throwIfAborted();
              const host = (c.domain || "").replace(/^\./, "");
              const removeUrl = host
                ? `${c.secure ? "https" : "http"}://${host}${c.path || "/"}`
                : args.url;
              await this.sharedSession.cookies.remove(removeUrl, c.name).catch(() => {
                signal?.throwIfAborted();
                return this.sharedSession.cookies.remove(args.url as string, c.name);
              });
            }
          } else {
            await this.sharedSession.clearStorageData({ storages: ["cookies"] });
          }
          if (args.clearCache) {
            signal?.throwIfAborted();
            await this.sharedSession.clearCache();
          }
          return {
            ok: true,
            tool: name,
            data: { partition: SHARED_BROWSER_PARTITION, cleared: true, clearCache: Boolean(args.clearCache) },
            durationMs: Date.now() - start,
          };
        }

        case "browser_get_console_logs": {
          const tab = this.resolveTab(tabId, mode);
          const limit = typeof args.limit === "number" ? args.limit : 50;
          return {
            ok: true,
            tool: name,
            tabId: tab.id,
            mode: tab.mode,
            data: { logs: tab.consoleLogs.slice(-limit) },
            durationMs: Date.now() - start,
          };
        }

        case "browser_get_network_logs": {
          const tab = this.resolveTab(tabId, mode);
          await this.ensureDebugger(tab).catch(() => {});
          const limit = typeof args.limit === "number" ? args.limit : 50;
          return {
            ok: true,
            tool: name,
            tabId: tab.id,
            mode: tab.mode,
            data: { requests: tab.networkLogs.slice(-limit) },
            durationMs: Date.now() - start,
          };
        }

        case "browser_get_session_info": {
          const info = await this.getSessionInfo();
          return { ok: true, tool: name, data: info, durationMs: Date.now() - start };
        }

        default:
          return {
            ok: false,
            tool: name,
            error: `Unknown browser tool: ${name}`,
            durationMs: Date.now() - start,
          };
      }
    } catch (error) {
      return {
        ok: false,
        tool: name,
        tabId,
        mode,
        error: error instanceof Error ? error.message : String(error),
        durationMs: Date.now() - start,
      };
    }
  }

  async clearSharedSessionData(options: { cookies?: boolean; cache?: boolean }): Promise<BrowserSessionInfo> {
    if (options.cookies) {
      await this.sharedSession.clearStorageData({
        storages: ["cookies", "localstorage", "indexdb", "serviceworkers", "cachestorage"],
      });
    }
    if (options.cache) {
      await this.sharedSession.clearCache();
    }
    return this.getSessionInfo();
  }

  dispose() {
    this.disposed = true;
    this.stateListeners.clear();
    this.debuggerPromises.clear();
    this.unmountCurrentView();
    for (const id of Array.from(this.tabs.keys())) {
      this.closeTab(id);
    }
  }
}
