import React, { useCallback, useEffect, useRef, useState } from "react";
import {
  ArrowLeft,
  ArrowRight,
  Camera,
  Code2,
  Database,
  ExternalLink,
  EyeOff,
  Globe,
  Loader2,
  Maximize2,
  MessageSquare,
  Minimize2,
  PanelLeftOpen,
  Play,
  Plus,
  RotateCw,
  Trash2,
  Wrench,
  X,
} from "lucide-react";
import { browserBridge, isDesktopRuntime, isMacDesktop } from "../services/desktopBridge";
import { useAppStore, useI18n } from "../store/useAppStore";

function formatBytes(bytes: number): string {
  if (bytes < 1024) return `${bytes} B`;
  if (bytes < 1024 * 1024) return `${(bytes / 1024).toFixed(1)} KB`;
  return `${(bytes / (1024 * 1024)).toFixed(2)} MB`;
}

const DEFAULT_TOOL_ARGS: Record<string, string> = {
  browser_navigate: JSON.stringify({ url: "https://example.com" }, null, 2),
  browser_new_tab: JSON.stringify({ url: "https://example.com", mode: "headless" }, null, 2),
  browser_snapshot: JSON.stringify({ maxElements: 50, maxTextLength: 2000 }, null, 2),
  browser_click: JSON.stringify({ ref: "e1" }, null, 2),
  browser_type: JSON.stringify({ ref: "e1", text: "Zero Agent", pressEnter: false }, null, 2),
  browser_press_key: JSON.stringify({ key: "Enter" }, null, 2),
  browser_scroll: JSON.stringify({ direction: "down", amount: 500 }, null, 2),
  browser_evaluate: JSON.stringify({ expression: "document.title" }, null, 2),
  browser_screenshot: JSON.stringify({ format: "png" }, null, 2),
  browser_get_cookies: JSON.stringify({}, null, 2),
  browser_set_cookie: JSON.stringify(
    { url: "https://example.com", name: "zero_shared_session", value: "active" },
    null,
    2
  ),
  browser_clear_cookies: JSON.stringify({ clearCache: false }, null, 2),
  browser_get_console_logs: JSON.stringify({ limit: 30 }, null, 2),
  browser_get_network_logs: JSON.stringify({ limit: 30 }, null, 2),
  browser_get_session_info: JSON.stringify({}, null, 2),
};

export const BrowserPane: React.FC<{ fullView?: boolean }> = ({ fullView = false }) => {
  const t = useI18n();
  const locale = useAppStore((s) => s.locale);
  const isZh = locale === "zh-CN";
  const inDesktop = isDesktopRuntime();

  const sidePaneOpen = useAppStore((s) => s.sidePaneOpen);
  const sidePaneTab = useAppStore((s) => s.sidePaneTab);
  const browserFullView = useAppStore((s) => s.browserFullView);
  const setBrowserFullView = useAppStore((s) => s.setBrowserFullView);
  const setSidePaneTab = useAppStore((s) => s.setSidePaneTab);
  const sidebarOpen = useAppStore((s) => s.sidebarOpen);
  const sidebarWidth = useAppStore((s) => s.sidebarWidth);
  const sidePaneWidth = useAppStore((s) => s.sidePaneWidth);
  const toggleSidebar = useAppStore((s) => s.toggleSidebar);
  const settingsOpen = useAppStore((s) => s.settingsOpen);
  const commandPaletteOpen = useAppStore((s) => s.commandPaletteOpen);
  const addProjectModalOpen = useAppStore((s) => s.addProjectModalOpen);
  const filePreviewOpen = useAppStore((s) => Boolean(s.filePreviewTarget));
  const isResizingLayout = useAppStore((s) => s.isResizingLayout);
  const conversations = useAppStore((s) => s.conversations);
  const activeConversationId = useAppStore((s) => s.activeConversationId);
  const activeConv = conversations.find((c) => c.id === activeConversationId);

  const browserState = useAppStore((s) => s.browserState);
  const browserSessionInfo = useAppStore((s) => s.browserSessionInfo);
  const browserTools = useAppStore((s) => s.browserTools);
  const browserToolLogs = useAppStore((s) => s.browserToolLogs);
  const refreshBrowserSession = useAppStore((s) => s.refreshBrowserSession);
  const runBrowserTool = useAppStore((s) => s.runBrowserTool);

  const activeTab =
    browserState.tabs.find((tab) => tab.id === browserState.activeTabId) || null;

  const [addressDraft, setAddressDraft] = useState("https://example.com");
  const [addressFocused, setAddressFocused] = useState(false);
  const [invalidAddress, setInvalidAddress] = useState(false);
  const navigationAttempt = useRef(0);
  const selectedTab = useRef<HTMLDivElement>(null);
  const [sessionPanelOpen, setSessionPanelOpen] = useState(false);
  const [toolsPanelOpen, setToolsPanelOpen] = useState(false);
  const [selectedTool, setSelectedTool] = useState("browser_snapshot");
  const [toolTargetMode, setToolTargetMode] = useState<"active" | "headless" | "webview">("active");
  const [toolArgsDraft, setToolArgsDraft] = useState(DEFAULT_TOOL_ARGS.browser_snapshot);
  const [toolJsonError, setToolJsonError] = useState<string | null>(null);
  const [runningTool, setRunningTool] = useState(false);
  const [capturingHeadless, setCapturingHeadless] = useState(false);

  const viewportRef = useRef<HTMLDivElement>(null);
  const boundsRafRef = useRef<number | null>(null);
  const didAutoInitTabRef = useRef(false);

  useEffect(() => {
    navigationAttempt.current++;
    setInvalidAddress(false);
    setAddressFocused(false);
    selectedTab.current?.scrollIntoView({ block: "nearest", inline: "nearest" });
  }, [activeTab?.id]);

  // Sync address bar when active tab navigates or when last tab closes (unless user is typing)
  useEffect(() => {
    if (addressFocused || invalidAddress) return;
    if (!activeTab) {
      setAddressDraft("");
      return;
    }
    setAddressDraft(activeTab.url === "about:blank" ? "" : activeTab.url);
  }, [activeTab?.id, activeTab?.url, addressFocused, invalidAddress]);

  // Any modal overlay, layout resize drag, or non-webview tab must cleanly detach the native Chromium WebContentsView
  const hasOverlay =
    settingsOpen ||
    commandPaletteOpen ||
    addProjectModalOpen ||
    filePreviewOpen ||
    isResizingLayout;
  const isBrowserVisible = fullView
    ? browserFullView
    : sidePaneOpen && sidePaneTab === "browser" && !browserFullView;
  const shouldMountWebview =
    inDesktop &&
    isBrowserVisible &&
    !hasOverlay &&
    Boolean(activeTab && activeTab.mode === "webview");

  const syncBounds = useCallback(() => {
    if (!shouldMountWebview || !viewportRef.current) return;
    if (boundsRafRef.current !== null) return;
    boundsRafRef.current = requestAnimationFrame(() => {
      boundsRafRef.current = null;
      const el = viewportRef.current;
      if (!el) return;
      const rect = el.getBoundingClientRect();
      void browserBridge.setBounds({
        x: rect.left,
        y: rect.top,
        width: rect.width,
        height: rect.height,
      });
    });
  }, [shouldMountWebview]);

  // Attach / detach native WebContentsView cleanly (ResizeObserver tracks all layout/panel size changes)
  useEffect(() => {
    if (!inDesktop) return;

    if (!shouldMountWebview) {
      void browserBridge.detachView();
      return;
    }

    const el = viewportRef.current;
    if (!el) return;

    const attachNow = () => {
      const rect = el.getBoundingClientRect();
      void browserBridge.attachView({
        x: rect.left,
        y: rect.top,
        width: rect.width,
        height: rect.height,
      });
    };

    attachNow();

    const observer = new ResizeObserver(() => {
      syncBounds();
    });
    observer.observe(el);
    window.addEventListener("resize", syncBounds);

    return () => {
      if (boundsRafRef.current !== null) {
        cancelAnimationFrame(boundsRafRef.current);
        boundsRafRef.current = null;
      }
      observer.disconnect();
      window.removeEventListener("resize", syncBounds);
    };
  }, [inDesktop, shouldMountWebview, syncBounds, fullView, browserFullView]);

  // Re-sync native WebContentsView bounds on horizontal layout shifts (e.g. toggling sidebar ⌘B
  // where viewport `rect.left` moves even if `rect.width` and `rect.height` stay constant!)
  useEffect(() => {
    if (!shouldMountWebview) return;
    syncBounds();
  }, [shouldMountWebview, sidebarOpen, sidebarWidth, sidePaneWidth, syncBounds]);

  // Detach on unmount
  useEffect(() => {
    return () => {
      if (inDesktop) {
        void browserBridge.detachView();
      }
    };
  }, [inDesktop]);

  // One-shot auto-open WebView tab on first Browser visit when 0 tabs exist (respects user closing last tab)
  useEffect(() => {
    if (!isBrowserVisible) return;
    if (browserState.tabs.length > 0) {
      didAutoInitTabRef.current = true;
      return;
    }
    if (inDesktop && !didAutoInitTabRef.current) {
      didAutoInitTabRef.current = true;
      void browserBridge.createTab("webview", "https://example.com").then(() => {
        void refreshBrowserSession();
      });
    }
  }, [inDesktop, isBrowserVisible, browserState.tabs.length, refreshBrowserSession]);

  const handleNavigateSubmit = async (e: React.FormEvent) => {
    e.preventDefault();
    const target = addressDraft.trim();
    if (!target) return;
    const attempt = ++navigationAttempt.current;
    setInvalidAddress(false);
    try {
      await browserBridge.navigate(target, activeTab?.id, activeTab?.mode ?? "webview");
      if (attempt === navigationAttempt.current) setAddressFocused(false);
    } catch (error) {
      // Keep an invalid address editable. Load errors are tracked per tab by Chromium.
      if (attempt !== navigationAttempt.current) return;
      const state = useAppStore.getState().browserState;
      if (!String(error).includes("Invalid browser URL") &&
          state.tabs.find((tab) => tab.id === activeTab?.id)?.navigationError) {
        setAddressFocused(false);
      } else {
        setAddressDraft(target);
        setInvalidAddress(true);
      }
    }
  };

  const createHeadlessTab = async () => {
    // Only a user-created background tab should take focus. An agent-created one stays in the background.
    const created = await browserBridge.createTab("headless", "about:blank");
    if (created) await browserBridge.switchTab(created.id);
  };

  const handleCaptureHeadless = async () => {
    if (!activeTab || activeTab.mode !== "headless") return;
    setCapturingHeadless(true);
    try {
      await runBrowserTool("browser_screenshot", { tabId: activeTab.id, format: "png" });
    } finally {
      setCapturingHeadless(false);
    }
  };

  const handleOpenHeadlessInWebview = async () => {
    if (!activeTab) return;
    await browserBridge.createTab("webview", activeTab.url || "https://example.com");
    await refreshBrowserSession();
  };

  const handleToolSelect = (name: string) => {
    setSelectedTool(name);
    setToolArgsDraft(DEFAULT_TOOL_ARGS[name] ?? "{}");
    setToolJsonError(null);
  };

  const handleExecuteTool = async () => {
    let parsed: Record<string, unknown> = {};
    if (toolArgsDraft.trim()) {
      try {
        const raw = JSON.parse(toolArgsDraft);
        if (!raw || typeof raw !== "object" || Array.isArray(raw)) {
          setToolJsonError(isZh ? "工具参数必须是 JSON 对象（{ ... }）" : "Tool args must be a JSON object");
          return;
        }
        parsed = raw as Record<string, unknown>;
      } catch (err) {
        setToolJsonError(
          `${isZh ? "JSON 语法错误：" : "Invalid JSON: "}${err instanceof Error ? err.message : String(err)}`
        );
        return;
      }
    }
    setToolJsonError(null);
    setRunningTool(true);
    try {
      if (toolTargetMode === "headless" && !parsed.tabId) {
        parsed.mode = "headless";
      } else if (toolTargetMode === "webview" && !parsed.tabId) {
        parsed.mode = "webview";
      } else if (toolTargetMode === "active" && activeTab && !parsed.tabId) {
        parsed.tabId = activeTab.id;
      }
      await runBrowserTool(selectedTool, parsed);
    } finally {
      setRunningTool(false);
    }
  };

  const latestLog = browserToolLogs[0] ?? null;

  return (
    <div className="flex h-full flex-col bg-[var(--bg-app)]">
      {/* Full-View Stage Header: One-Click Switch Back to Session or Dock to Side Pane */}
      {fullView && (
        <div
          data-tauri-drag-region
          className={`flex h-11 shrink-0 items-center justify-between gap-2 border-b border-[var(--border-subtle)] bg-[var(--bg-surface)] pr-3 ${
            sidebarOpen ? "pl-3" : isMacDesktop() ? "pl-[76px]" : "pl-3"
          }`}
        >
          <div className="no-drag flex min-w-0 items-center gap-2">
            {!sidebarOpen && (
              <button
                type="button"
                onClick={toggleSidebar}
                title={t.topBar.expandSidebar}
                className="flex h-7 w-7 shrink-0 items-center justify-center rounded-lg text-[var(--text-secondary)] transition hover:bg-[var(--bg-hover)] hover:text-[var(--text-primary)]"
              >
                <PanelLeftOpen className="h-4 w-4" />
              </button>
            )}
            <button
              type="button"
              onClick={() => setBrowserFullView(false)}
              className="inline-flex max-w-[340px] items-center gap-1.5 rounded-lg border border-[var(--border-strong)] bg-[var(--bg-elevated)] px-2.5 py-1 text-[12px] font-medium text-[var(--text-primary)] transition hover:bg-[var(--bg-hover)]"
            >
              <ArrowLeft className="h-3.5 w-3.5 shrink-0" />
              <MessageSquare className="h-3.5 w-3.5 shrink-0 text-[var(--text-secondary)]" />
              <span className="shrink-0">{isZh ? "切回 Session" : "Back to Session"}</span>
              {activeConv && (
                <>
                  <span className="opacity-40">·</span>
                  {activeConv.status === "running" && (
                    <Loader2 className="h-3 w-3 shrink-0 animate-spin text-emerald-400" />
                  )}
                  <span className="truncate font-normal text-[var(--text-secondary)]">
                    {activeConv.title}
                  </span>
                </>
              )}
            </button>
          </div>

          <div className="no-drag flex shrink-0 items-center gap-1.5">
            <span className="hidden items-center gap-1.5 text-[11.5px] text-[var(--text-muted)] sm:inline-flex">
              <Globe className="h-3.5 w-3.5" />
              <span>{isZh ? "浏览器全图视角" : "Browser Full View"}</span>
            </span>
            <button
              type="button"
              onClick={() => setSidePaneTab("browser")}
              title={isZh ? "缩回到右侧边栏" : "Dock back to right side pane"}
              className="inline-flex h-7 items-center gap-1 rounded-lg border border-[var(--border-subtle)] bg-[var(--bg-app)] px-2 text-[11.5px] text-[var(--text-secondary)] transition hover:border-[var(--border-strong)] hover:text-[var(--text-primary)]"
            >
              <Minimize2 className="h-3 w-3" />
              <span>{isZh ? "侧栏模式" : "Side Pane"}</span>
            </button>
          </div>
        </div>
      )}

      {/* Tab Strip (WebView + Headless Tabs) */}
      <div className="flex items-center gap-1 border-b border-[var(--border-subtle)] bg-[var(--bg-sidebar)] px-2 py-1.5">
        <div role="tablist" aria-label={isZh ? "浏览器标签" : "Browser tabs"} className="flex min-w-0 flex-1 items-center gap-1 overflow-x-auto">
          {browserState.tabs.map((tab) => {
            const isActive = tab.id === browserState.activeTabId;
            return (
              <div
                key={tab.id}
                ref={isActive ? selectedTab : undefined}
                role="tab"
                aria-label={tab.title || tab.url}
                aria-selected={isActive}
                tabIndex={0}
                onKeyDown={(event) => {
                  if (event.target !== event.currentTarget || ![" ", "Enter"].includes(event.key)) return;
                  event.preventDefault();
                  void browserBridge.switchTab(tab.id);
                }}
                onClick={() => void browserBridge.switchTab(tab.id)}
                className={`group flex max-w-[165px] shrink-0 cursor-pointer items-center gap-1.5 rounded-md px-2 py-1 text-[11.5px] transition ${
                  isActive
                    ? "bg-[var(--bg-elevated)] text-[var(--text-primary)]"
                    : "text-[var(--text-secondary)] hover:bg-[var(--bg-hover)] hover:text-[var(--text-primary)]"
                }`}
              >
                {tab.loading ? (
                  <Loader2 className="h-3 w-3 shrink-0 animate-spin text-[var(--text-muted)]" />
                ) : tab.mode === "headless" ? (
                  <EyeOff className="h-3 w-3 shrink-0 text-[var(--text-muted)]" />
                ) : (
                  <Globe className="h-3 w-3 shrink-0 text-[var(--text-muted)]" />
                )}
                <span className="min-w-0 flex-1 truncate">{tab.title || tab.url}</span>
                {tab.mode === "headless" && (
                  <span className="shrink-0 rounded bg-[var(--bg-subtle)] px-1 text-[9.5px] text-[var(--text-muted)]">
                    HL
                  </span>
                )}
                <button
                  type="button"
                  onClick={(e) => {
                    e.stopPropagation();
                    void browserBridge.closeTab(tab.id);
                  }}
                  aria-label={isZh ? "关闭浏览器标签" : "Close browser tab"}
                  className="rounded p-0.5 text-[var(--text-muted)] opacity-0 focus:opacity-100 transition group-hover:opacity-100 hover:bg-[var(--bg-subtle)] hover:text-[var(--text-primary)]"
                >
                  <X className="h-2.5 w-2.5" />
                </button>
              </div>
            );
          })}
        </div>

        <div className="flex shrink-0 items-center gap-0.5 border-l border-[var(--border-subtle)] pl-1">
          <button
            type="button"
            disabled={!inDesktop}
            onClick={() => void browserBridge.createTab("webview", "https://example.com")}
            title={t.sidePane.browser.newWebviewTab}
            className="flex h-6 w-6 items-center justify-center rounded-md text-[var(--text-secondary)] transition hover:bg-[var(--bg-hover)] hover:text-[var(--text-primary)] disabled:opacity-35"
          >
            <Plus className="h-3.5 w-3.5" />
          </button>
          <button
            type="button"
            disabled={!inDesktop}
            onClick={() => void createHeadlessTab()}
            title={t.sidePane.browser.newHeadlessTab}
            className="flex h-6 items-center gap-1 rounded-md px-1.5 text-[10.5px] text-[var(--text-secondary)] transition hover:bg-[var(--bg-hover)] hover:text-[var(--text-primary)] disabled:opacity-35"
          >
            <EyeOff className="h-3 w-3" />
            <span>+HL</span>
          </button>
        </div>
      </div>

      {/* Navigation & Address Bar */}
      <div className="flex items-center gap-1 border-b border-[var(--border-subtle)] bg-[var(--bg-surface)] px-2 py-1.5">
        <button
          type="button"
          disabled={!activeTab?.canGoBack}
          onClick={() => void browserBridge.goBack(activeTab?.id)}
          title={t.sidePane.browser.back}
          className="flex h-7 w-7 shrink-0 items-center justify-center rounded-md text-[var(--text-secondary)] transition hover:bg-[var(--bg-hover)] hover:text-[var(--text-primary)] disabled:opacity-30"
        >
          <ArrowLeft className="h-3.5 w-3.5" />
        </button>
        <button
          type="button"
          disabled={!activeTab?.canGoForward}
          onClick={() => void browserBridge.goForward(activeTab?.id)}
          title={t.sidePane.browser.forward}
          className="flex h-7 w-7 shrink-0 items-center justify-center rounded-md text-[var(--text-secondary)] transition hover:bg-[var(--bg-hover)] hover:text-[var(--text-primary)] disabled:opacity-30"
        >
          <ArrowRight className="h-3.5 w-3.5" />
        </button>
        <button
          type="button"
          disabled={!activeTab}
          onClick={() => void browserBridge.reload(activeTab?.id)}
          title={t.sidePane.browser.reload}
          className="flex h-7 w-7 shrink-0 items-center justify-center rounded-md text-[var(--text-secondary)] transition hover:bg-[var(--bg-hover)] hover:text-[var(--text-primary)] disabled:opacity-30"
        >
          <RotateCw className={`h-3.5 w-3.5 ${activeTab?.loading ? "animate-spin" : ""}`} />
        </button>

        <form onSubmit={(e) => void handleNavigateSubmit(e)} className="min-w-0 flex-1">
          <input
            value={addressDraft}
            aria-invalid={invalidAddress}
            onChange={(e) => {
              navigationAttempt.current++;
              setAddressFocused(true);
              setInvalidAddress(false);
              setAddressDraft(e.target.value);
            }}
            onFocus={(e) => {
              setAddressFocused(true);
              e.currentTarget.select();
            }}
            onBlur={() => setAddressFocused(false)}
            placeholder={t.sidePane.browser.addressPlaceholder}
            className="w-full rounded-lg border border-[var(--border-subtle)] bg-[var(--bg-app)] px-2.5 py-1 font-mono text-[12px] text-[var(--text-primary)] placeholder:text-[var(--text-muted)] focus:border-[var(--border-focus)] focus:outline-none"
          />
        </form>

        <button
          type="button"
          onClick={() => {
            setSessionPanelOpen((v) => !v);
            void refreshBrowserSession();
          }}
          title={t.sidePane.browser.sessionBtn}
          className={`flex h-7 w-7 shrink-0 items-center justify-center rounded-md transition ${
            sessionPanelOpen
              ? "bg-[var(--bg-active)] text-[var(--text-primary)]"
              : "text-[var(--text-secondary)] hover:bg-[var(--bg-hover)] hover:text-[var(--text-primary)]"
          }`}
        >
          <Database className="h-3.5 w-3.5" />
        </button>

        <button
          type="button"
          onClick={() => setToolsPanelOpen((v) => !v)}
          title={t.sidePane.browser.toolsBtn}
          className={`flex h-7 w-7 shrink-0 items-center justify-center rounded-md transition ${
            toolsPanelOpen
              ? "bg-[var(--bg-active)] text-[var(--text-primary)]"
              : "text-[var(--text-secondary)] hover:bg-[var(--bg-hover)] hover:text-[var(--text-primary)]"
          }`}
        >
          <Wrench className="h-3.5 w-3.5" />
        </button>

        <button
          type="button"
          disabled={!inDesktop || !activeTab}
          onClick={() => void browserBridge.toggleDevTools(activeTab?.id)}
          title={t.sidePane.browser.devTools}
          className="flex h-7 w-7 shrink-0 items-center justify-center rounded-md text-[var(--text-secondary)] transition hover:bg-[var(--bg-hover)] hover:text-[var(--text-primary)] disabled:opacity-30"
        >
          <Code2 className="h-3.5 w-3.5" />
        </button>

        {!fullView && (
          <button
            type="button"
            onClick={() => setBrowserFullView(true)}
            title={isZh ? "浏览器全图视角" : "Browser Full View"}
            className="flex h-7 w-7 shrink-0 items-center justify-center rounded-md text-[var(--text-secondary)] transition hover:bg-[var(--bg-hover)] hover:text-[var(--text-primary)]"
          >
            <Maximize2 className="h-3.5 w-3.5" />
          </button>
        )}
      </div>

      {(invalidAddress || activeTab?.navigationError) && (
        <p role="alert" className="shrink-0 break-words border-b border-[var(--border-subtle)] px-3 py-1.5 text-xs text-rose-600 dark:text-rose-400">
          {invalidAddress
            ? isZh ? "无法打开这个地址。请检查网址和端口，仅支持 HTTP、HTTPS 和 about:blank。"
              : "Check the address and port. Only HTTP, HTTPS and about:blank are supported."
            : (isZh ? "网页加载失败，请重试。" : "Page failed to load. Try again. ") + activeTab?.navigationError}
        </p>
      )}

      {/* Collapsible Shared Session (Cache + Cookie) Panel */}
      {sessionPanelOpen && (
        <div className="border-b border-[var(--border-subtle)] bg-[var(--bg-elevated)] px-3.5 py-2.5 text-[12px]">
          <div className="mb-2 flex items-center justify-between">
            <span className="font-medium text-[var(--text-primary)]">
              {t.sidePane.browser.sharedSessionTitle}
            </span>
            <span className="rounded bg-[var(--bg-subtle)] px-1.5 py-0.5 font-mono text-[10.5px] text-[var(--text-secondary)]">
              {browserSessionInfo?.partition ?? browserState.partition}
            </span>
          </div>
          <div className="grid grid-cols-2 gap-2 text-[11.5px] text-[var(--text-secondary)]">
            <div className="rounded-lg border border-[var(--border-subtle)] bg-[var(--bg-app)] px-2.5 py-1.5">
              <div className="text-[10.5px] text-[var(--text-muted)]">
                {t.sidePane.browser.cookiesLabel}
              </div>
              <div className="mt-0.5 font-mono font-medium text-[var(--text-primary)]">
                {browserSessionInfo?.cookieCount ?? 0}
              </div>
            </div>
            <div className="rounded-lg border border-[var(--border-subtle)] bg-[var(--bg-app)] px-2.5 py-1.5">
              <div className="text-[10.5px] text-[var(--text-muted)]">
                {t.sidePane.browser.cacheLabel}
              </div>
              <div className="mt-0.5 font-mono font-medium text-[var(--text-primary)]">
                {formatBytes(browserSessionInfo?.cacheSizeBytes ?? 0)}
              </div>
            </div>
          </div>
          {inDesktop && (
            <div className="mt-2.5 flex items-center justify-end gap-2">
              <button
                type="button"
                onClick={async () => {
                  await browserBridge.clearSession({ cache: true });
                  await refreshBrowserSession();
                }}
                className="inline-flex items-center gap-1 rounded-md border border-[var(--border-subtle)] px-2 py-1 text-[11px] text-[var(--text-secondary)] transition hover:bg-[var(--bg-hover)] hover:text-[var(--text-primary)]"
              >
                <Trash2 className="h-3 w-3" />
                {t.sidePane.browser.clearCache}
              </button>
              <button
                type="button"
                onClick={async () => {
                  await browserBridge.clearSession({ cookies: true });
                  await refreshBrowserSession();
                }}
                className="inline-flex items-center gap-1 rounded-md border border-rose-500/30 px-2 py-1 text-[11px] text-rose-400 transition hover:bg-rose-500/10"
              >
                <Trash2 className="h-3 w-3" />
                {t.sidePane.browser.clearCookies}
              </button>
            </div>
          )}
        </div>
      )}

      {/* Main Viewport: Native WebContentsView slot OR Headless Inspector OR Standalone Fallback */}
      <div className="relative flex min-h-0 flex-1 flex-col overflow-hidden">
        {!inDesktop ? (
          <div className="flex flex-1 flex-col items-center justify-center px-6 text-center">
            <Globe className="mb-3 h-8 w-8 text-[var(--text-muted)] opacity-60" />
            <p className="text-[13.5px] font-medium text-[var(--text-primary)]">
              {t.sidePane.browser.webPreviewNotice}
            </p>
            <p className="mt-1.5 max-w-[360px] text-[12px] leading-relaxed text-[var(--text-secondary)]">
              {t.sidePane.browser.webPreviewHint}
            </p>
            <div className="mt-4 w-full max-w-[360px] rounded-xl border border-[var(--border-subtle)] bg-[var(--bg-surface)] p-3 text-left text-[11.5px] text-[var(--text-secondary)]">
              <div className="font-mono text-[11px] text-[var(--text-primary)]">
                partition: persist:zero-browser
              </div>
              <div className="mt-1 text-[var(--text-muted)]">
                {t.sidePane.browser.toolsDrawerTitle(browserTools.length || 22)}
              </div>
            </div>
          </div>
        ) : !activeTab ? (
          <div className="flex flex-1 flex-col items-center justify-center px-6 text-center">
            <Globe className="mb-2.5 h-8 w-8 text-[var(--text-muted)] opacity-50" />
            <p className="text-[13px] font-medium text-[var(--text-primary)]">
              {t.sidePane.browser.noTabsTitle}
            </p>
            <p className="mt-1 max-w-[320px] text-[12px] text-[var(--text-muted)]">
              {t.sidePane.browser.noTabsDesc}
            </p>
            <div className="mt-4 flex items-center gap-2">
              <button
                type="button"
                onClick={() => void browserBridge.createTab("webview", "https://example.com")}
                className="rounded-lg bg-[var(--accent)] px-3 py-1.5 text-[12px] font-medium text-[var(--accent-fg)] transition hover:opacity-90"
              >
                {t.sidePane.browser.openWebviewBtn}
              </button>
              <button
                type="button"
                onClick={() => void createHeadlessTab()}
                className="rounded-lg border border-[var(--border-strong)] px-3 py-1.5 text-[12px] text-[var(--text-secondary)] transition hover:bg-[var(--bg-hover)] hover:text-[var(--text-primary)]"
              >
                {t.sidePane.browser.openHeadlessBtn}
              </button>
            </div>
          </div>
        ) : activeTab.mode === "headless" ? (
          <div className="flex flex-1 flex-col overflow-y-auto p-4">
            <div className="mb-3 flex items-center justify-between gap-2 rounded-xl border border-[var(--border-subtle)] bg-[var(--bg-elevated)] px-3.5 py-2.5">
              <div className="min-w-0">
                <div className="flex items-center gap-2 text-[12.5px] font-medium text-[var(--text-primary)]">
                  <EyeOff className="h-3.5 w-3.5 text-[var(--text-muted)]" />
                  <span>{t.sidePane.browser.headlessBadge}</span>
                  <span className="rounded bg-[var(--bg-subtle)] px-1.5 py-0.5 font-mono text-[10px] text-[var(--text-muted)]">
                    {browserState.partition}
                  </span>
                </div>
                <p className="mt-0.5 text-[11.5px] text-[var(--text-muted)]">
                  {t.sidePane.browser.headlessHint}
                </p>
              </div>
            </div>

            <div className="mb-3 flex items-center gap-2">
              <button
                type="button"
                disabled={capturingHeadless || activeTab.loading}
                onClick={() => void handleCaptureHeadless()}
                className="inline-flex items-center gap-1.5 rounded-lg bg-[var(--accent)] px-3 py-1.5 text-[12px] font-medium text-[var(--accent-fg)] transition hover:opacity-90 disabled:opacity-50"
              >
                {capturingHeadless ? (
                  <Loader2 className="h-3.5 w-3.5 animate-spin" />
                ) : (
                  <Camera className="h-3.5 w-3.5" />
                )}
                <span>{t.sidePane.browser.capturePreview}</span>
              </button>

              <button
                type="button"
                onClick={() => void handleOpenHeadlessInWebview()}
                className="inline-flex items-center gap-1.5 rounded-lg border border-[var(--border-strong)] px-3 py-1.5 text-[12px] text-[var(--text-secondary)] transition hover:bg-[var(--bg-hover)] hover:text-[var(--text-primary)]"
              >
                <ExternalLink className="h-3.5 w-3.5" />
                <span>{t.sidePane.browser.openInWebview}</span>
              </button>
            </div>

            {activeTab.lastScreenshot ? (
              <div className="overflow-hidden rounded-xl border border-[var(--border-subtle)] bg-black/20">
                <img
                  src={activeTab.lastScreenshot}
                  alt={activeTab.title}
                  className="block h-auto w-full object-contain"
                />
              </div>
            ) : (
              <div className="flex flex-1 items-center justify-center rounded-xl border border-dashed border-[var(--border-strong)] p-6 text-center text-[12px] text-[var(--text-muted)]">
                {activeTab.url}
              </div>
            )}
          </div>
        ) : (
          /* Exact DOM bounding container for native Electron WebContentsView */
          <div
            ref={viewportRef}
            className="relative min-h-0 flex-1 bg-white dark:bg-[#111113]"
          />
        )}
      </div>

      {/* Collapsible CDP Model Browser Tools Console */}
      {toolsPanelOpen && (
        <div className="flex h-[240px] shrink-0 flex-col border-t border-[var(--border-strong)] bg-[var(--bg-surface)]">
          <div className="flex flex-wrap items-center justify-between gap-2 border-b border-[var(--border-subtle)] px-3 py-1.5">
            <span className="text-[11.5px] font-medium text-[var(--text-primary)]">
              {t.sidePane.browser.toolsDrawerTitle(browserTools.length)}
            </span>
            <div className="flex min-w-0 flex-1 basis-[325px] items-center justify-end gap-1.5">
              <select
                value={toolTargetMode}
                onChange={(e) =>
                  setToolTargetMode(e.target.value as "active" | "headless" | "webview")
                }
                className="min-w-0 rounded-md border border-[var(--border-subtle)] bg-[var(--bg-app)] px-2 py-0.5 text-[11px] text-[var(--text-secondary)] focus:outline-none"
              >
                <option value="active">{t.sidePane.browser.toolTargetActive}</option>
                <option value="headless">{t.sidePane.browser.toolTargetHeadless}</option>
                <option value="webview">{t.sidePane.browser.toolTargetWebview}</option>
              </select>

              <select
                value={selectedTool}
                onChange={(e) => handleToolSelect(e.target.value)}
                className="min-w-0 max-w-[170px] rounded-md border border-[var(--border-subtle)] bg-[var(--bg-app)] px-2 py-0.5 font-mono text-[11px] text-[var(--text-primary)] focus:outline-none"
              >
                {browserTools.map((tool) => (
                  <option key={tool.name} value={tool.name}>
                    {tool.name}
                  </option>
                ))}
              </select>

              <button
                type="button"
                disabled={runningTool}
                onClick={() => void handleExecuteTool()}
                className="inline-flex shrink-0 items-center gap-1 rounded-md bg-[var(--accent)] px-2.5 py-0.5 text-[11px] font-medium text-[var(--accent-fg)] transition hover:opacity-90 disabled:opacity-50"
              >
                {runningTool ? (
                  <Loader2 className="h-3 w-3 animate-spin" />
                ) : (
                  <Play className="h-2.5 w-2.5 fill-current" />
                )}
                <span>{t.sidePane.browser.runTool}</span>
              </button>
            </div>
          </div>

          <div className="grid min-h-0 flex-1 grid-cols-2 divide-x divide-[var(--border-subtle)]">
            <textarea
              value={toolArgsDraft}
              onChange={(e) => setToolArgsDraft(e.target.value)}
              spellCheck={false}
              className="h-full w-full resize-none bg-[var(--bg-app)] p-2.5 font-mono text-[11px] leading-relaxed text-[var(--text-primary)] focus:outline-none"
            />
            <div className="overflow-auto bg-[var(--bg-app)]/70 p-2.5 font-mono text-[11px] leading-relaxed text-[var(--text-secondary)]">
              {toolJsonError ? (
                <div className="rounded-lg border border-rose-500/30 bg-rose-500/10 p-2 text-rose-600 dark:text-rose-400">
                  {toolJsonError}
                </div>
              ) : latestLog ? (
                <>
                  <div className="mb-1 flex items-center justify-between text-[10.5px]">
                    <span className={latestLog.result.ok ? "text-emerald-400" : "text-rose-400"}>
                      {latestLog.tool} · {latestLog.result.ok ? "OK" : "ERR"}
                    </span>
                    <span className="text-[var(--text-muted)]">
                      {latestLog.result.durationMs}ms
                    </span>
                  </div>
                  <pre className="whitespace-pre-wrap break-all">
                    {JSON.stringify(
                      latestLog.result.ok ? latestLog.result.data : latestLog.result.error,
                      (key, value) =>
                        key === "dataUrl" && typeof value === "string"
                          ? `${value.slice(0, 64)}... (${value.length} chars)`
                          : value,
                      2
                    )}
                  </pre>
                </>
              ) : (
                <div className="text-[var(--text-muted)]">
                  {t.sidePane.browser.toolOutputEmpty}
                </div>
              )}
            </div>
          </div>
        </div>
      )}
    </div>
  );
};
