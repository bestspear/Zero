import React, { useEffect, useRef } from "react";
import { AddProjectModal } from "./components/AddProjectModal";
import { BrowserPane } from "./components/BrowserPane";
import { ChatStage } from "./components/ChatStage";
import { CommandPalette } from "./components/CommandPalette";
import { FilePreviewModal } from "./components/FilePreviewModal";
import { SettingsModal } from "./components/SettingsModal";
import { Sidebar } from "./components/Sidebar";
import { SidePane } from "./components/SidePane";
import { TopBar } from "./components/TopBar";
import { useAppStore } from "./store/useAppStore";

export const App: React.FC = () => {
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
  }, [
    createConversation,
    setCommandPaletteOpen,
    setSettingsOpen,
    toggleSidePane,
    toggleSidebar,
  ]);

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

      {/* Center Main Stage: Full-View Browser OR Conversation Stage */}
      <main className="flex min-w-0 flex-1 flex-col overflow-hidden">
        {browserFullView ? (
          <BrowserPane fullView />
        ) : (
          <>
            <TopBar />
            <ChatStage />
          </>
        )}
      </main>

      {/* Right Inspector / Artifact Side Pane */}
      {sidePaneOpen && !browserFullView && (
        <div
          onMouseDown={() => startResize("right")}
          className="w-[3px] shrink-0 cursor-col-resize bg-transparent transition hover:bg-[var(--accent)]/40"
        />
      )}
      {sidePaneOpen && !browserFullView && <SidePane />}

      {/* Overlays — mount only when open so hidden modals never re-render on streaming deltas */}
      {addProjectModalOpen && <AddProjectModal />}
      {commandPaletteOpen && <CommandPalette />}
      {settingsOpen && <SettingsModal />}
      {filePreviewOpen && <FilePreviewModal />}
    </div>
  );
};

export default App;
