import React, { useEffect, useRef } from "react";
import { AddProjectModal } from "./components/AddProjectModal";
import { BrowserPane } from "./components/BrowserPane";
import { ChatStage } from "./components/ChatStage";
import { CommandPalette } from "./components/CommandPalette";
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
  const setSidebarWidth = useAppStore((s) => s.setSidebarWidth);
  const setSidePaneWidth = useAppStore((s) => s.setSidePaneWidth);
  const createConversation = useAppStore((s) => s.createConversation);
  const toggleSidebar = useAppStore((s) => s.toggleSidebar);
  const toggleSidePane = useAppStore((s) => s.toggleSidePane);
  const setCommandPaletteOpen = useAppStore((s) => s.setCommandPaletteOpen);
  const setSettingsOpen = useAppStore((s) => s.setSettingsOpen);

  const dragMode = useRef<"left" | "right" | null>(null);

  useEffect(() => {
    void initWorkspace();
    let cleanupBrowser: (() => void) | undefined;
    let cleanupAgent: (() => void) | undefined;
    void initBrowser().then((unsub) => {
      cleanupBrowser = unsub;
    });
    void initAgent().then((unsub) => {
      cleanupAgent = unsub;
    });
    return () => {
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

  // Smooth drag resizing for left & right splitters
  useEffect(() => {
    const onMouseMove = (e: MouseEvent) => {
      if (dragMode.current === "left") {
        setSidebarWidth(e.clientX);
      } else if (dragMode.current === "right") {
        setSidePaneWidth(window.innerWidth - e.clientX);
      }
    };
    const onMouseUp = () => {
      if (dragMode.current) {
        dragMode.current = null;
        document.body.style.cursor = "";
        document.body.style.userSelect = "";
      }
    };
    window.addEventListener("mousemove", onMouseMove);
    window.addEventListener("mouseup", onMouseUp);
    return () => {
      window.removeEventListener("mousemove", onMouseMove);
      window.removeEventListener("mouseup", onMouseUp);
    };
  }, [setSidePaneWidth, setSidebarWidth]);

  const startResize = (side: "left" | "right") => {
    dragMode.current = side;
    document.body.style.cursor = "col-resize";
    document.body.style.userSelect = "none";
  };

  return (
    <div className="flex h-screen w-screen overflow-hidden bg-[var(--bg-app)] text-[var(--text-primary)]">
      {/* Left Navigation Sidebar */}
      <Sidebar />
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
      <SidePane />

      {/* Overlays */}
      <AddProjectModal />
      <CommandPalette />
      <SettingsModal />
    </div>
  );
};

export default App;
