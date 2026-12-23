import React, { useEffect, useRef } from "react";
import { AddProjectModal } from "./components/AddProjectModal";
import { ChatStage } from "./components/ChatStage";
import { CommandPalette } from "./components/CommandPalette";
import { CompletionNotifications } from "./components/CompletionNotifications";
import { Sidebar } from "./components/Sidebar";
import { TopBar } from "./components/TopBar";
import { useAppStore } from "./store/useAppStore";
import { CurrentSessionFiles, useSessionFiles } from "./store/useSessionFiles";
import { agentDesktopBridge } from "./services/desktopBridge";
import { PanelBoundary } from "./components/PanelBoundary";

const SettingsModal = React.lazy(() => import("./components/SettingsModal").then(m => ({ default: m.SettingsModal })));
const FilePreviewModal = React.lazy(() => import("./components/FilePreviewModal").then(m => ({ default: m.FilePreviewModal })));
const BrowserPane = React.lazy(() => import("./components/BrowserPane").then(m => ({ default: m.BrowserPane })));
const SidePane = React.lazy(() => import("./components/SidePane").then(m => ({ default: m.SidePane })));

function SessionFilesProvider({ children }: React.PropsWithChildren) {
  const files = useSessionFiles();
  return <CurrentSessionFiles.Provider value={files}>{children}</CurrentSessionFiles.Provider>;
}

function LocalSaveWarning() {
  const failed = useAppStore((s) => s.workspaceSaveFailed);
  const historyFailed = useAppStore(s => s.historySaveFailed);
  const retry = useAppStore((s) => s.retryWorkspaceSave);
  const zh = useAppStore((s) => s.locale === "zh-CN");
  if (!failed && !historyFailed) return null;
  return (
    <div
      role="alert"
      className="flex items-center gap-3 bg-amber-500/10 px-4 py-2 text-[12px] text-amber-800 dark:text-amber-300"
    >
      <span className="flex-1">
        {historyFailed && !failed ? (zh
          ? "旧消息归档失败，原记录仍在内存中。请检查可用空间和写入权限。"
          : "History could not be archived. Original messages are still in memory. Check free space and write permissions.") : zh
          ? "本地保存失败，最近的会话和产物更改可能会丢失。请先复制重要内容，再检查可用空间。"
          : "Local save failed. Recent chats and artifacts may be lost. Copy important content and check available space."}
      </span>
      <button type="button" onClick={retry} className="shrink-0 rounded-md border border-current px-2 py-1">
        {zh ? "重试保存" : "Retry save"}
      </button>
    </div>
  );
}

export const App: React.FC = () => {
  const loadFailed = useAppStore(s => s.workspaceLoadFailed);
  const zh = useAppStore(s => s.locale === "zh-CN");
  if (!loadFailed) return <Workspace />;
  return (
    <main className="flex h-screen flex-col items-center justify-center gap-4 bg-[var(--bg-app)] px-8 text-[var(--text-primary)]">
      <p role="alert" className="max-w-lg text-sm">
        {zh ? "无法读取工作区记录。为保护已有会话，已暂停写入。请检查 Zero 应用数据目录和读取权限后重试。"
          : "Could not read the workspace. Saving is paused to protect your conversations. Check Zero’s data folder and read permissions, then retry."}
      </p>
      <button className="rounded-lg border border-[var(--border-strong)] px-3 py-2 text-sm" onClick={() => window.location.reload()}>
        {zh ? "重新加载" : "Reload"}
      </button>
    </main>
  );
};

const Workspace: React.FC = () => {
  useEffect(() => {
    // A hint only. Local relays can work even when the OS reports offline.
    const online = () => { void agentDesktopBridge.networkRestored().catch(() => {}); };
    window.addEventListener("online", online);
    return () => window.removeEventListener("online", online);
  }, []);

  const initWorkspace = useAppStore((s) => s.initWorkspace);
  const initBrowser = useAppStore((s) => s.initBrowser);
  const initAgent = useAppStore((s) => s.initAgent);
  const sidebarOpen = useAppStore((s) => s.sidebarOpen);
  const sidePaneOpen = useAppStore((s) => s.sidePaneOpen);
  const browserFullView = useAppStore((s) => s.browserFullView);
  const commandPaletteOpen = useAppStore((s) => s.commandPaletteOpen);
  const settingsOpen = useAppStore((s) => s.settingsOpen);
  const addProjectModalOpen = useAppStore((s) => s.addProjectModalOpen);
  const filePreviewOpen = useAppStore((s) => Boolean(s.filePreviewTarget));
  const setSidebarWidth = useAppStore((s) => s.setSidebarWidth);
  const setSidePaneWidth = useAppStore((s) => s.setSidePaneWidth);
  const setIsResizingLayout = useAppStore((s) => s.setIsResizingLayout);
  const createConversation = useAppStore((s) => s.createConversation);
  const toggleSidebar = useAppStore((s) => s.toggleSidebar);
  const toggleSidePane = useAppStore((s) => s.toggleSidePane);
  const setCommandPaletteOpen = useAppStore((s) => s.setCommandPaletteOpen);
  const setSettingsOpen = useAppStore((s) => s.setSettingsOpen);

  const dragMode = useRef<"left" | "right" | null>(null);

  useEffect(() => {
    let disposed = false;
    void initWorkspace();
    let cleanupBrowser: (() => void) | undefined;
    let cleanupAgent: (() => void) | undefined;
    void initBrowser().then((unsub) => {
      if (disposed) {
        unsub();
      } else {
        cleanupBrowser = unsub;
      }
    });
    void initAgent().then((unsub) => {
      if (disposed) {
        unsub();
      } else {
        cleanupAgent = unsub;
      }
    });
    return () => {
      disposed = true;
      cleanupBrowser?.();
      cleanupAgent?.();
    };
  }, [initAgent, initBrowser, initWorkspace]);

  // Global desktop keyboard shortcuts
  useEffect(() => {
    const onKeyDown = (e: KeyboardEvent) => {
      const mod = e.metaKey || e.ctrlKey;
      if (!mod) return;

      const key = e.key.toLowerCase();
      if (key === "k") {
        e.preventDefault();
        setCommandPaletteOpen(!useAppStore.getState().commandPaletteOpen);
      } else if (key === "n") {
        e.preventDefault();
        createConversation();
      } else if (key === "b") {
        e.preventDefault();
        toggleSidebar();
      } else if (key === "\\") {
        e.preventDefault();
        toggleSidePane();
      } else if (key === ",") {
        e.preventDefault();
        setSettingsOpen(!useAppStore.getState().settingsOpen);
      }
    };
    window.addEventListener("keydown", onKeyDown);
    return () => window.removeEventListener("keydown", onKeyDown);
  }, [createConversation, setCommandPaletteOpen, setSettingsOpen, toggleSidePane, toggleSidebar]);

  // Smooth drag resizing for left & right splitters (also handles release over native WebContentsView / window blur)
  useEffect(() => {
    const endResize = () => {
      if (dragMode.current) {
        dragMode.current = null;
        document.body.style.cursor = "";
        document.body.style.userSelect = "";
        setIsResizingLayout(false);
      }
    };
    const onMouseMove = (e: MouseEvent) => {
      if (!dragMode.current) return;
      if (e.buttons === 0) {
        endResize();
        return;
      }
      if (dragMode.current === "left") {
        setSidebarWidth(e.clientX);
      } else if (dragMode.current === "right") {
        setSidePaneWidth(window.innerWidth - e.clientX);
      }
    };
    window.addEventListener("mousemove", onMouseMove);
    window.addEventListener("mouseup", endResize);
    window.addEventListener("blur", endResize);
    return () => {
      window.removeEventListener("mousemove", onMouseMove);
      window.removeEventListener("mouseup", endResize);
      window.removeEventListener("blur", endResize);
    };
  }, [setIsResizingLayout, setSidePaneWidth, setSidebarWidth]);

  const startResize = (side: "left" | "right") => {
    dragMode.current = side;
    document.body.style.cursor = "col-resize";
    document.body.style.userSelect = "none";
    setIsResizingLayout(true);
  };

  return (
    <div className="flex h-screen w-screen overflow-hidden bg-[var(--bg-app)] text-[var(--text-primary)]">
      {/* Left Navigation Sidebar */}
      {sidebarOpen && <Sidebar />}
      {sidebarOpen && (
        <div
          onMouseDown={() => startResize("left")}
          className="w-[3px] shrink-0 cursor-col-resize bg-transparent transition hover:bg-[var(--accent)]/40"
        />
      )}

      <SessionFilesProvider>
        {/* Center Main Stage: Full-View Browser OR Conversation Stage */}
        <main className="flex min-w-[var(--chat-min-width)] flex-1 flex-col overflow-hidden">
          {!browserFullView && (
            <>
              <TopBar />
              <LocalSaveWarning />
            </>
          )}
          <div className="relative flex min-h-0 flex-1 flex-col">
            <CompletionNotifications />
            {browserFullView ? (
              <PanelBoundary close={() => useAppStore.getState().setBrowserFullView(false)}>
                <BrowserPane fullView />
              </PanelBoundary>
            ) : <ChatStage />}
          </div>
        </main>

        {/* Right Inspector / Artifact Side Pane */}
        {sidePaneOpen && !browserFullView && (
          <div
            onMouseDown={() => startResize("right")}
            className="w-[3px] shrink-0 cursor-col-resize bg-transparent transition hover:bg-[var(--accent)]/40"
          />
        )}
        {sidePaneOpen && !browserFullView && (
          <PanelBoundary close={toggleSidePane}>
            <SidePane />
          </PanelBoundary>
        )}
      </SessionFilesProvider>

      {/* Overlays — mount only when open so hidden modals never re-render on streaming deltas */}
      {addProjectModalOpen && <AddProjectModal />}
      {commandPaletteOpen && (
        <PanelBoundary close={() => setCommandPaletteOpen(false)}>
          <CommandPalette />
        </PanelBoundary>
      )}
      {settingsOpen && (
        <PanelBoundary dialog close={() => setSettingsOpen(false)}>
          <SettingsModal />
        </PanelBoundary>
      )}
      {filePreviewOpen && (
        <PanelBoundary dialog close={useAppStore.getState().closeFilePreview}>
          <FilePreviewModal />
        </PanelBoundary>
      )}
    </div>
  );
};

export default App;
