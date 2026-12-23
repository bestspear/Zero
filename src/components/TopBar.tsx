import { useShallow } from "zustand/react/shallow";
import React from "react";
import {
  Folder,
  Loader2,
  PanelLeftOpen,
  PanelRightClose,
  PanelRightOpen,
  PauseCircle,
  Plus,
} from "lucide-react";
import { isMacDesktop } from "../services/desktopBridge";
import { activeSessionInfo, selectBackgroundActivity } from "../store/sessionSelectors";
import { useAppStore, useI18n } from "../store/useAppStore";
import { SessionDashboard } from "./SessionDashboard";

export const TopBar: React.FC = () => {
  const t = useI18n();
  const sidebarOpen = useAppStore((s) => s.sidebarOpen);
  const toggleSidebar = useAppStore((s) => s.toggleSidebar);
  const sidePaneOpen = useAppStore((s) => s.sidePaneOpen);
  const toggleSidePane = useAppStore((s) => s.toggleSidePane);
  const setSidePaneTab = useAppStore((s) => s.setSidePaneTab);
  const createConversation = useAppStore((s) => s.createConversation);
  const locale = useAppStore((s) => s.locale);
  const workspace = useAppStore((s) => s.workspace);
  const activeConv = useAppStore(useShallow(activeSessionInfo));
  const activeConversationId = useAppStore((s) => s.activeConversationId);
  const openSubagentInSidePane = useAppStore((s) => s.openSubagentInSidePane);

  const activity = useAppStore(selectBackgroundActivity);
  const waitingSubagentId = activity.waitingApproval.get(activeConversationId);
  const primaryWaiting = activeConv?.status === "waiting_approval";
  const hasActivity = activeConv && (activeConv.status !== "idle" || activity.running.has(activeConv.id));
  const isZh = locale === "zh-CN";
  const showApproval = () => {
    const sessionId = primaryWaiting ? activeConversationId : waitingSubagentId;
    if (!sessionId) return;
    if (!primaryWaiting) openSubagentInSidePane(sessionId);
    else if (document.querySelector('[data-history-live="false"]')) {
      // The window may contain only older pages. Mount the live approval first.
      document.querySelector<HTMLButtonElement>("[data-history-latest]")?.click();
    }
    requestAnimationFrame(() => {
      document.querySelector(`[data-pending-approval="${CSS.escape(sessionId)}"]`)
        ?.scrollIntoView({ block: "center" });
    });
  };

  return (
    <header
      data-tauri-drag-region
      className={`@container flex h-11 shrink-0 items-center justify-between gap-2 border-b border-[var(--border-subtle)] bg-[var(--bg-surface)] pr-3 ${
        sidebarOpen ? "pl-3.5" : isMacDesktop() ? "pl-[76px]" : "pl-3"
      }`}
    >
      {/* Sidebar controls, session title and workspace */}
      <div className="flex min-w-0 flex-1 items-center gap-2 overflow-hidden">
        {!sidebarOpen && (
          <div className="flex shrink-0 items-center gap-1">
            <button
              type="button"
              onClick={toggleSidebar}
              title={t.topBar.expandSidebar}
              className="flex h-7 w-7 items-center justify-center rounded-lg text-[var(--text-secondary)] transition hover:bg-[var(--bg-hover)] hover:text-[var(--text-primary)]"
            >
              <PanelLeftOpen className="h-4 w-4" />
            </button>
            <button
              type="button"
              onClick={() => createConversation()}
              title={t.topBar.newConversation}
              className="flex h-7 w-7 items-center justify-center rounded-lg text-[var(--text-secondary)] transition hover:bg-[var(--bg-hover)] hover:text-[var(--text-primary)]"
            >
              <Plus className="h-4 w-4" />
            </button>
            <div className="mx-1 h-4 w-[1px] bg-[var(--border-subtle)]" />
          </div>
        )}

        <span
          data-session-title
          title={activeConv?.title}
          className="no-drag min-w-0 cursor-default truncate px-1.5 py-0.5 text-[13px] font-medium text-[var(--text-primary)]"
        >
          {activeConv?.title ?? "Zero"}
        </span>

        <button
          type="button"
          onClick={() => setSidePaneTab("files")}
          className="hidden shrink-0 items-center gap-1 rounded-md px-1.5 py-0.5 text-[12px] text-[var(--text-muted)] transition hover:bg-[var(--bg-hover)] hover:text-[var(--text-primary)] @[680px]:inline-flex"
        >
          <Folder className="h-3 w-3" />
          <span className="max-w-[120px] truncate">{workspace.name}</span>
        </button>
      </div>

      {hasActivity && (
        <div className="no-drag flex max-w-[min(340px,64%)] shrink-0 items-center gap-1.5 rounded-full border border-[var(--border-subtle)] bg-[var(--bg-subtle)] px-2.5 py-1 text-[11.5px] text-[var(--text-secondary)]">
          {primaryWaiting || waitingSubagentId ? (
            <button
              type="button"
              onClick={showApproval}
              className="inline-flex min-w-0 items-center gap-1.5 text-amber-700 hover:underline dark:text-amber-400"
            >
              <PauseCircle className="h-3 w-3 shrink-0" />
              <span className="truncate">
                {primaryWaiting
                  ? isZh ? "查看待审批操作" : "Review approval"
                  : isZh ? "子 Agent 待审批" : "Review subagent approval"}
              </span>
            </button>
          ) : (
            <>
              <Loader2 className="h-3 w-3 shrink-0 animate-spin text-[var(--text-muted)]" />
              <span className="truncate" title={activeConv.liveFocus}>
                {activeConv.status === "idle"
                  ? isZh ? "后台任务运行中" : "Background tasks running"
                  : activeConv.liveFocus || (isZh ? "任务执行中..." : "Running...")}
              </span>
            </>
          )}
        </div>
      )}

      <div className="flex shrink-0 items-center gap-1">
        {activeConv && (
          <SessionDashboard
            key={activeConv.id}
            conversation={activeConv}
            background={waitingSubagentId ? "waiting_approval" : activity.running.has(activeConv.id) ? "running" : "idle"}
          />
        )}

        <button
          type="button"
          onClick={toggleSidePane}
          title={t.topBar.toggleSidePane}
          className={`flex h-7 w-7 items-center justify-center rounded-lg transition ${
            sidePaneOpen
              ? "bg-[var(--bg-active)] text-[var(--text-primary)]"
              : "text-[var(--text-muted)] hover:bg-[var(--bg-hover)] hover:text-[var(--text-primary)]"
          }`}
        >
          {sidePaneOpen ? (
            <PanelRightClose className="h-4 w-4" />
          ) : (
            <PanelRightOpen className="h-4 w-4" />
          )}
        </button>
      </div>
    </header>
  );
};
