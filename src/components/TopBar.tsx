import React, { useEffect, useState } from "react";
import {
  Folder,
  Loader2,
  PanelLeftOpen,
  PanelRightClose,
  PanelRightOpen,
  PauseCircle,
  Plus,
  Square,
} from "lucide-react";
import { isMacDesktop } from "../services/desktopBridge";
import { useAppStore, useI18n } from "../store/useAppStore";

export const TopBar: React.FC = () => {
  const t = useI18n();
  const sidebarOpen = useAppStore((s) => s.sidebarOpen);
  const toggleSidebar = useAppStore((s) => s.toggleSidebar);
  const sidePaneOpen = useAppStore((s) => s.sidePaneOpen);
  const toggleSidePane = useAppStore((s) => s.toggleSidePane);
  const setSidePaneTab = useAppStore((s) => s.setSidePaneTab);
  const createConversation = useAppStore((s) => s.createConversation);
  const renameConversation = useAppStore((s) => s.renameConversation);
  const cancelActiveRun = useAppStore((s) => s.cancelActiveRun);
  const locale = useAppStore((s) => s.locale);
  const workspace = useAppStore((s) => s.workspace);
  const conversations = useAppStore((s) => s.conversations);
  const activeConversationId = useAppStore((s) => s.activeConversationId);

  const activeConv = conversations.find((c) => c.id === activeConversationId);
  const [editingTitle, setEditingTitle] = useState(false);
  const [draft, setDraft] = useState("");

  useEffect(() => {
    setEditingTitle(false);
  }, [activeConversationId]);

  const beginEdit = () => {
    if (!activeConv) return;
    setDraft(activeConv.title);
    setEditingTitle(true);
  };

  const commitEdit = () => {
    if (activeConv && draft.trim()) {
      renameConversation(activeConv.id, draft);
    }
    setEditingTitle(false);
  };

  return (
    <header
      data-tauri-drag-region
      className={`flex h-11 shrink-0 items-center justify-between gap-2 border-b border-[var(--border-subtle)] bg-[var(--bg-surface)] pr-3 ${
        sidebarOpen ? "pl-3.5" : isMacDesktop() ? "pl-[76px]" : "pl-3"
      }`}
    >
      {/* Left: Collapsed sidebar controls + Editable Title + Workspace chip */}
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

        {editingTitle ? (
          <input
            autoFocus
            value={draft}
            onChange={(e) => setDraft(e.target.value)}
            onBlur={commitEdit}
            onKeyDown={(e) => {
              if (e.nativeEvent.isComposing || e.keyCode === 229) return;
              if (e.key === "Enter") commitEdit();
              if (e.key === "Escape") setEditingTitle(false);
            }}
            className="w-56 max-w-full rounded-md bg-[var(--bg-subtle)] px-2 py-0.5 text-[13px] font-medium text-[var(--text-primary)] outline-none ring-1 ring-[var(--border-focus)]"
          />
        ) : (
          <button
            type="button"
            onClick={beginEdit}
            title={t.topBar.renameHint}
            className="min-w-0 truncate rounded-md px-1.5 py-0.5 text-left text-[13px] font-medium text-[var(--text-primary)] transition hover:bg-[var(--bg-hover)]"
          >
            {activeConv?.title ?? "Zero"}
          </button>
        )}

        <button
          type="button"
          onClick={() => setSidePaneTab("files")}
          className="hidden shrink-0 items-center gap-1 rounded-md px-1.5 py-0.5 text-[12px] text-[var(--text-muted)] transition hover:bg-[var(--bg-hover)] hover:text-[var(--text-primary)] lg:inline-flex"
        >
          <Folder className="h-3 w-3" />
          <span className="max-w-[120px] truncate">{workspace.name}</span>
        </button>
      </div>

      {/* Center: Live Focus Status Pill + Quick Stop (only when actually running or waiting_approval) */}
      {(activeConv?.status === "running" ||
        activeConv?.status === "waiting_approval") && (
        <div className="no-drag hidden max-w-[340px] shrink-0 items-center gap-2 rounded-full border border-[var(--border-subtle)] bg-[var(--bg-subtle)] py-0.5 pr-1 pl-2.5 text-[11.5px] text-[var(--text-secondary)] sm:flex">
          {activeConv?.status === "waiting_approval" ? (
            <PauseCircle className="h-3 w-3 shrink-0 text-amber-500 dark:text-amber-400" />
          ) : (
            <Loader2 className="h-3 w-3 shrink-0 animate-spin text-[var(--text-muted)]" />
          )}
          <span className="truncate">
            {activeConv?.liveFocus ||
              (activeConv?.status === "waiting_approval"
                ? locale === "zh-CN"
                  ? "等待审批..."
                  : "Waiting for approval..."
                : locale === "zh-CN"
                  ? "任务执行中..."
                  : "Running...")}
          </span>
          <button
            type="button"
            onClick={() => void cancelActiveRun()}
            title={t.composer.stopRun}
            className="inline-flex shrink-0 items-center gap-1 rounded-full bg-[var(--bg-elevated)] px-2 py-0.5 text-[11px] font-medium text-[var(--text-primary)] transition hover:bg-rose-500/20 hover:text-rose-400"
          >
            <Square className="h-2.5 w-2.5 fill-current" />
            <span>{locale === "zh-CN" ? "停止" : "Stop"}</span>
          </button>
        </div>
      )}

      {/* Right: Side Pane Toggle */}
      <div className="flex shrink-0 items-center gap-1">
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
