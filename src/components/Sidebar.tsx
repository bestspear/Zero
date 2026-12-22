import React, { useCallback, useMemo, useState } from "react";
import {
  ChevronDown,
  ChevronRight,
  Folder,
  FolderOpen,
  Languages,
  Loader2,
  Moon,
  PanelLeftClose,
  Pencil,
  Pin,
  PinOff,
  Plus,
  Search,
  Settings,
  Sun,
  X,
} from "lucide-react";
import { ConversationMenu, titleColorClasses } from "./ConversationMenu";
import { SidebarMenu, type SidebarMenuAnchor } from "./SidebarMenu";
import type { Messages } from "../i18n/translations";
import { isMacDesktop } from "../services/desktopBridge";
import { backgroundActivity } from "../store/conversationActivity";
import {
  compareConversationsByUserInput,
  getConversationUserOrderTime,
  useAppStore,
  useI18n,
} from "../store/useAppStore";
import type { Conversation, Project } from "../types/agent";

export const ZeroLogo: React.FC<{ className?: string }> = ({ className = "h-5 w-5" }) => (
  <svg viewBox="0 0 28 28" fill="none" className={className} aria-hidden="true">
    <rect
      x="1.5"
      y="1.5"
      width="25"
      height="25"
      rx="6.5"
      fill="#76787D"
      stroke="rgba(255,255,255,0.16)"
      strokeWidth="0.9"
    />
    <circle
      cx="14"
      cy="14"
      r="7.9"
      stroke="#FFFFFF"
      strokeOpacity="0.95"
      strokeWidth="1.05"
    />
    <circle cx="19.87" cy="8.71" r="2.05" fill="#0B0B0D" />
  </svg>
);

function formatRelative(ts: number, t: Messages): string {
  const diff = Math.max(0, Date.now() - ts);
  const mins = Math.floor(diff / 60000);
  if (mins < 1) return t.common.now;
  if (mins < 60) return t.common.minutesAgo(mins);
  const hrs = Math.floor(mins / 60);
  if (hrs < 24) return t.common.hoursAgo(hrs);
  return t.common.daysAgo(Math.floor(hrs / 24));
}

type RowKind = "conversation" | "project";

export const Sidebar: React.FC = () => {
  const t = useI18n();
  const locale = useAppStore((s) => s.locale);
  const toggleLocale = useAppStore((s) => s.toggleLocale);
  const sidebarOpen = useAppStore((s) => s.sidebarOpen);
  const sidebarWidth = useAppStore((s) => s.sidebarWidth);
  const toggleSidebar = useAppStore((s) => s.toggleSidebar);
  const theme = useAppStore((s) => s.theme);
  const toggleTheme = useAppStore((s) => s.toggleTheme);

  const projects = useAppStore((s) => s.projects);
  const activeProjectId = useAppStore((s) => s.activeProjectId);
  const selectProject = useAppStore((s) => s.selectProject);
  const toggleProjectCollapse = useAppStore((s) => s.toggleProjectCollapse);
  const removeProject = useAppStore((s) => s.removeProject);
  const setAddProjectModalOpen = useAppStore((s) => s.setAddProjectModalOpen);

  const conversations = useAppStore((s) => s.conversations);
  const runningTasks = useAppStore((s) => s.runningTasks);
  const subagentsById = useAppStore((s) => s.subagentsById);
  const activeConversationId = useAppStore((s) => s.activeConversationId);
  const createConversation = useAppStore((s) => s.createConversation);
  const forkConversation = useAppStore((s) => s.forkConversation);
  const selectConversation = useAppStore((s) => s.selectConversation);
  const renameConversation = useAppStore((s) => s.renameConversation);
  const setConversationTitleColor = useAppStore((s) => s.setConversationTitleColor);
  const togglePinConversation = useAppStore((s) => s.togglePinConversation);
  const deleteConversation = useAppStore((s) => s.deleteConversation);
  const setCommandPaletteOpen = useAppStore((s) => s.setCommandPaletteOpen);
  const setSettingsOpen = useAppStore((s) => s.setSettingsOpen);

  const [editingId, setEditingId] = useState<string | null>(null);
  const [editDraft, setEditDraft] = useState("");
  const [menu, setMenu] = useState<(SidebarMenuAnchor & { kind: RowKind }) | null>(null);
  const dismissMenu = useCallback(() => setMenu(null), []);
  const menuTarget = menu?.kind === "conversation" && conversations.find(c => c.id === menu.id);
  const projectTarget = menu?.kind === "project" && projects.find(p => p.id === menu.id);
  const [forking, setForking] = useState(false);
  const [forkError, setForkError] = useState("");
  const activity = useMemo(
    () => backgroundActivity(runningTasks, subagentsById),
    [runningTasks, subagentsById]
  );

  const pinnedConversations = useMemo(
    () =>
      [...conversations]
        .filter((c) => c.pinned)
        .sort(compareConversationsByUserInput),
    [conversations]
  );

  const standalone = useMemo(() =>
    conversations.filter(c => !c.projectId && !c.pinned).sort(compareConversationsByUserInput),
    [conversations]
  );

  const convsByProject = useMemo(() => {
    const map = new Map<string, { unpinned: Conversation[]; pinnedCount: number; firstPinnedId?: string }>();
    for (const p of projects) {
      map.set(p.id, { unpinned: [], pinnedCount: 0 });
    }
    const sorted = [...conversations].sort(compareConversationsByUserInput);
    for (const c of sorted) {
      const bucket = map.get(c.projectId);
      if (!bucket) continue;
      if (c.pinned) {
        bucket.pinnedCount += 1;
        if (!bucket.firstPinnedId) bucket.firstPinnedId = c.id;
      } else {
        bucket.unpinned.push(c);
      }
    }
    return map;
  }, [conversations, projects]);

  if (!sidebarOpen) return null;

  const startRename = (c: Conversation) => {
    setEditingId(c.id);
    setEditDraft(c.title);
  };

  const commitRename = () => {
    if (editingId && editDraft.trim()) {
      renameConversation(editingId, editDraft);
    }
    setEditingId(null);
  };

  const createBranch = async (id: string) => {
    if (forking) return;
    setForking(true);
    setForkError("");
    try {
      await forkConversation(id);
    } catch (error) {
      const detail = error instanceof Error ? error.message.trim() : "";
      const fallback = locale === "zh-CN"
        ? "创建分支失败，请稍后重试。"
        : "Could not fork this conversation. Try again in a moment.";
      setForkError(detail && !detail.startsWith("Error invoking remote method") ? detail : fallback);
    } finally {
      setForking(false);
    }
  };

  const confirmRemoval = async (target: Project | Conversation) => {
    const zh = locale === "zh-CN";
    const isProject = "path" in target;
    const count = isProject ? conversations.filter((c) => c.projectId === target.id).length : 1;
    const message = isProject
      ? zh ? `删除“${target.name}”及其中的 ${count} 条对话？` : `Delete “${target.name}” and its ${count} ${count === 1 ? "conversation" : "conversations"}?`
      : zh ? `删除对话“${target.title}”？` : `Delete “${target.title}”?`;
    const warning = zh
      ? "正在运行的相关任务会停止，草稿、队列和会话内保存的产物将一并删除，无法撤销。磁盘上的项目文件会保留。"
      : "Related tasks will stop. Drafts, queued messages and saved artifacts will be permanently deleted. Project files on disk will be kept.";
    const detail = isProject ? [target.path, warning].join("\n\n") : warning;
    const confirmed = window.zeroDesktop
      ? await window.zeroDesktop.workspace.confirmRemoval(message, detail, zh)
      : window.confirm(message + "\n\n" + detail);
    if (!confirmed) return;
    if (isProject) removeProject(target.id);
    else deleteConversation(target.id);
  };

  const rowActions = (kind: RowKind, id: string, activate: () => void, editing = false): React.HTMLAttributes<HTMLDivElement> => ({
    role: "group",
    tabIndex: editing ? -1 : 0,
    "aria-haspopup": "menu",
    "aria-expanded": menu?.kind === kind && menu.id === id,
    onClick: editing ? undefined : activate,
    onContextMenu: event => {
      if (editing) return; // Keep the native edit menu while renaming.
      event.preventDefault();
      setMenu({ kind, id, x: event.clientX, y: event.clientY, row: event.currentTarget });
    },
    onKeyDown: event => {
      if (editing || event.target !== event.currentTarget) return;
      if (event.key === "ContextMenu" || (event.shiftKey && event.key === "F10")) {
        event.preventDefault();
        const row = event.currentTarget;
        const rect = row.getBoundingClientRect();
        setMenu({ kind, id, x: rect.left + 16, y: rect.bottom, row });
      } else if (event.key === "Enter" || event.key === " ") {
        event.preventDefault();
        activate();
      }
    },
  });

  const renderConversationRow = (conv: Conversation, indented: boolean) => {
    const isActive = conv.id === activeConversationId;
    const isEditing = editingId === conv.id;
    const menuOpen = menu?.kind === "conversation" && menu.id === conv.id;
    const waitingApproval = conv.status === "waiting_approval" || activity.waitingApproval.has(conv.id);
    const isSessionRunning = conv.status === "running" || activity.running.has(conv.id);

    return (
      <div
        key={conv.id}
        data-conversation-id={conv.id}
        aria-label={conv.title}
        {...rowActions("conversation", conv.id, () => selectConversation(conv.id), isEditing)}
        onDoubleClick={event => {
          if (!isEditing && !(event.target as Element).closest("button")) startRename(conv);
        }}
        className={`group relative flex cursor-pointer items-center gap-2 rounded-lg py-1.5 pr-2 text-[13px] transition-colors focus-visible:outline-1 focus-visible:outline-[var(--border-focus)] ${
          indented ? "pl-7" : "pl-2.5"
        } ${menuOpen ? "ring-1 ring-inset ring-[var(--border-focus)]" : ""} ${
          isActive
            ? "bg-[var(--bg-active)] text-[var(--text-primary)] font-medium"
            : "text-[var(--text-secondary)] hover:bg-[var(--bg-hover)] hover:text-[var(--text-primary)]"
        }`}
      >
        {(isSessionRunning || waitingApproval) && (
          <span className="flex h-3.5 w-3.5 shrink-0 items-center justify-center">
            {!waitingApproval ? (
              <Loader2 className="h-3.5 w-3.5 animate-spin text-[var(--text-secondary)]" />
            ) : (
              <span title={locale === "zh-CN" ? "等待审批" : "Awaiting approval"} className="h-2 w-2 rounded-full bg-amber-400" />
            )}
          </span>
        )}

        {isEditing ? (
          <input
            autoFocus
            value={editDraft}
            onChange={(e) => setEditDraft(e.target.value)}
            onBlur={commitRename}
            onKeyDown={(e) => {
              if (e.nativeEvent.isComposing || e.keyCode === 229) return;
              if (e.key === "Enter") commitRename();
              if (e.key === "Escape") setEditingId(null);
            }}
            onClick={(e) => e.stopPropagation()}
            className="w-full rounded bg-[var(--bg-surface)] px-1.5 py-0.5 text-[12.5px] text-[var(--text-primary)] outline-none ring-1 ring-[var(--border-focus)]"
          />
        ) : (
          <>
            <span className={`min-w-0 flex-1 truncate ${conv.titleColor ? titleColorClasses[conv.titleColor] : ""}`}>
              {conv.title}
            </span>
            <span className="shrink-0 text-[11px] text-[var(--text-muted)] group-hover:hidden">
              {formatRelative(getConversationUserOrderTime(conv), t)}
            </span>
            <div className="hidden shrink-0 items-center gap-0.5 group-hover:flex">
              <button
                type="button"
                title={conv.pinned ? t.sidebar.unpin : t.sidebar.pin}
                onClick={(e) => {
                  e.stopPropagation();
                  togglePinConversation(conv.id);
                }}
                className="rounded p-1 text-[var(--text-muted)] hover:bg-[var(--bg-subtle)] hover:text-[var(--text-primary)]"
              >
                {conv.pinned ? <PinOff className="h-3 w-3" /> : <Pin className="h-3 w-3" />}
              </button>
              <button
                type="button"
                title={t.sidebar.rename}
                onClick={(e) => {
                  e.stopPropagation();
                  startRename(conv);
                }}
                className="rounded p-1 text-[var(--text-muted)] hover:bg-[var(--bg-subtle)] hover:text-[var(--text-primary)]"
              >
                <Pencil className="h-3 w-3" />
              </button>
            </div>
          </>
        )}
      </div>
    );
  };

  const renderProjectGroup = (project: Project) => {
    const bucket = convsByProject.get(project.id) ?? { unpinned: [], pinnedCount: 0 };
    const isActiveProj = project.id === activeProjectId;
    const isOpen = !project.collapsed;
    const menuOpen = menu?.kind === "project" && menu.id === project.id;
    const activate = () => {
      void selectProject(project.id);
      if (project.collapsed) toggleProjectCollapse(project.id);
    };

    return (
      <div key={project.id} className="mb-2.5">
        {/* Project Header Row */}
        <div
          data-project-id={project.id}
          aria-label={project.name}
          {...rowActions("project", project.id, activate)}
          title={project.path}
          className={`group flex cursor-pointer items-center justify-between gap-1.5 rounded-lg px-1.5 py-1.5 text-[13px] transition-colors focus-visible:outline-1 focus-visible:outline-[var(--border-focus)] ${
            menuOpen ? "ring-1 ring-inset ring-[var(--border-focus)]" : ""
          } ${
            isActiveProj
              ? "text-[var(--text-primary)]"
              : "text-[var(--text-secondary)] hover:bg-[var(--bg-hover)] hover:text-[var(--text-primary)]"
          }`}
        >
          <div className="flex min-w-0 items-center gap-1.5">
            <button
              type="button"
              onClick={(e) => {
                e.stopPropagation();
                toggleProjectCollapse(project.id);
              }}
              aria-label={isOpen ? "Collapse project" : "Expand project"}
              className="flex h-4 w-4 shrink-0 items-center justify-center rounded text-[var(--text-muted)] hover:bg-[var(--bg-subtle)] hover:text-[var(--text-primary)]"
            >
              {isOpen ? (
                <ChevronDown className="h-3 w-3" />
              ) : (
                <ChevronRight className="h-3 w-3" />
              )}
            </button>
            {isOpen ? (
              <FolderOpen className="h-3.5 w-3.5 shrink-0 text-[var(--text-muted)]" />
            ) : (
              <Folder className="h-3.5 w-3.5 shrink-0 text-[var(--text-muted)]" />
            )}
            <span className="truncate font-medium">{project.name}</span>
          </div>

          <div className="flex shrink-0 items-center gap-0.5 opacity-0 transition group-hover:opacity-100 group-focus-within:opacity-100">
            <button
              type="button"
              title={t.sidebar.newConversationInProject}
              onClick={(e) => {
                e.stopPropagation();
                createConversation(project.id);
              }}
              className="rounded p-1 text-[var(--text-muted)] hover:bg-[var(--bg-subtle)] hover:text-[var(--text-primary)]"
            >
              <Plus className="h-3.5 w-3.5" />
            </button>
          </div>
        </div>

        {/* Conversations inside Project */}
        {isOpen && (
          <div className="mt-0.5 space-y-0.5">
            {bucket.unpinned.map((conv) => renderConversationRow(conv, true))}

            {bucket.pinnedCount > 0 && bucket.unpinned.length === 0 && (
              <button
                type="button"
                onClick={() =>
                  bucket.firstPinnedId && selectConversation(bucket.firstPinnedId)
                }
                className="block w-full truncate rounded-lg py-1 pr-2 pl-7 text-left text-[12px] text-[var(--text-muted)] transition hover:text-[var(--text-secondary)]"
              >
                {t.sidebar.pinnedCountInProject(bucket.pinnedCount)}
              </button>
            )}

            {bucket.pinnedCount === 0 && bucket.unpinned.length === 0 && (
              <button
                type="button"
                onClick={() => createConversation(project.id)}
                className="block w-full truncate rounded-lg py-1 pr-2 pl-7 text-left text-[12px] text-[var(--text-muted)] transition hover:text-[var(--text-secondary)]"
              >
                {t.sidebar.emptyProjectHint}
              </button>
            )}
          </div>
        )}
      </div>
    );
  };

  return (
    <aside
      style={{ width: sidebarWidth }}
      className="flex h-full min-w-[210px] flex-col border-r border-[var(--border-subtle)] bg-[var(--bg-sidebar)] select-none"
    >
      {/* Top macOS traffic-light-safe drag header */}
      <div
        data-tauri-drag-region
        className={`flex h-11 shrink-0 items-center justify-between pr-2.5 ${
          isMacDesktop() ? "pl-[74px]" : "pl-3"
        }`}
      >
        <div className="flex items-center gap-2">
          <ZeroLogo className="h-[20px] w-[20px]" />
          <span className="text-[13.5px] font-semibold tracking-tight text-[var(--text-primary)]">
            Zero
          </span>
        </div>
        <button
          type="button"
          onClick={toggleSidebar}
          title={t.sidebar.collapse}
          className="flex h-7 w-7 items-center justify-center rounded-lg text-[var(--text-muted)] transition hover:bg-[var(--bg-hover)] hover:text-[var(--text-primary)]"
        >
          <PanelLeftClose className="h-4 w-4" />
        </button>
      </div>

      {/* Primary Action Row */}
      <div className="flex items-center gap-1.5 px-2.5 pt-1 pb-3">
        <button
          type="button"
          onClick={() => createConversation()}
          className="flex flex-1 items-center justify-between rounded-lg bg-[var(--bg-hover)] px-2.5 py-1.5 text-[12.5px] font-medium text-[var(--text-primary)] transition hover:bg-[var(--bg-active)]"
        >
          <span className="flex items-center gap-1.5">
            <Plus className="h-3.5 w-3.5 text-[var(--text-secondary)]" />
            {t.sidebar.newConversation}
          </span>
          <kbd className="font-mono text-[10px] text-[var(--text-muted)]">⌘N</kbd>
        </button>
        <button
          type="button"
          onClick={() => setCommandPaletteOpen(true)}
          title={t.sidebar.commandPalette}
          className="flex h-[32px] w-[32px] shrink-0 items-center justify-center rounded-lg text-[var(--text-secondary)] transition hover:bg-[var(--bg-hover)] hover:text-[var(--text-primary)]"
        >
          <Search className="h-3.5 w-3.5" />
        </button>
      </div>

      {/* Scrollable Pinned + Projects Hierarchy */}
      <div className="flex-1 overflow-y-auto px-2 pb-3" onScroll={menu ? dismissMenu : undefined}>
        {pinnedConversations.length > 0 && (
          <div className="mb-4">
            <div className="px-2 py-1 text-[11px] font-medium text-[var(--text-muted)]">
              {t.sidebar.pinned}
            </div>
            <div className="space-y-0.5">
              {pinnedConversations.map((conv) => renderConversationRow(conv, false))}
            </div>
          </div>
        )}

        {standalone.length > 0 && (
          <div className="mb-4">
            <div className="px-2 py-1 text-[11px] font-medium text-[var(--text-muted)]">
              {t.palette.groups.conversations}
            </div>
            <div className="space-y-0.5">{standalone.map(conv => renderConversationRow(conv, false))}</div>
          </div>
        )}

        <div>
          <div className="mb-1 flex items-center justify-between px-2 py-1">
            <span className="text-[11px] font-medium text-[var(--text-muted)]">
              {t.sidebar.projects}
            </span>
            <button
              type="button"
              onClick={() => setAddProjectModalOpen(true)}
              title={t.sidebar.addProject}
              aria-label={t.sidebar.addProject}
              className="flex h-5 w-5 items-center justify-center rounded text-[var(--text-muted)] transition hover:bg-[var(--bg-hover)] hover:text-[var(--text-primary)]"
            >
              <Plus className="h-3.5 w-3.5" />
            </button>
          </div>
          <div>{projects.map(renderProjectGroup)}</div>
        </div>
      </div>

      {menu && projectTarget && (
        <SidebarMenu
          anchor={menu}
          label={locale === "zh-CN" ? "项目操作" : "Project actions"}
          actions={[{ label: t.sidebar.newConversationInProject, icon: Plus, run: () => createConversation(projectTarget.id) }]}
          deleteLabel={projectTarget.isDefault ? t.sidebar.removeDefault : t.sidebar.removeProject}
          onDelete={() => void confirmRemoval(projectTarget)}
          dismiss={dismissMenu}
        />
      )}
      {menu && menuTarget && (
        <ConversationMenu
          anchor={menu}
          pinned={menuTarget.pinned}
          titleColor={menuTarget.titleColor}
          onTitleColor={color => setConversationTitleColor(menuTarget.id, color)}
          forking={forking}
          dismiss={dismissMenu}
          onFork={() => void createBranch(menuTarget.id)}
          onPin={() => togglePinConversation(menuTarget.id)}
          onRename={() => startRename(menuTarget)}
          onDelete={() => void confirmRemoval(menuTarget)}
        />
      )}
      {forkError && (
        <div role="alert" className="mx-2 mb-2 flex items-start gap-1 rounded-lg bg-rose-500/10 p-2 text-[12px] text-rose-700 dark:text-rose-300">
          <span className="max-h-24 min-w-0 flex-1 overflow-y-auto [overflow-wrap:anywhere]">{forkError}</span>
          <button type="button" aria-label={t.common.close} onClick={() => setForkError("")} className="rounded p-0.5 hover:bg-rose-500/10">
            <X className="h-3.5 w-3.5" />
          </button>
        </div>
      )}

      {/* Minimal Bottom Footer */}
      <div className="shrink-0 border-t border-[var(--border-subtle)] px-2 py-2">
        <div className="flex items-center justify-between">
          <button
            type="button"
            onClick={() => setSettingsOpen(true)}
            className="flex items-center gap-1.5 rounded-lg px-2 py-1.5 text-[12.5px] text-[var(--text-secondary)] transition hover:bg-[var(--bg-hover)] hover:text-[var(--text-primary)]"
          >
            <Settings className="h-3.5 w-3.5" />
            <span>{t.sidebar.settings}</span>
          </button>
          <div className="flex items-center gap-0.5">
            <button
              type="button"
              onClick={toggleLocale}
              title={locale === "zh-CN" ? "Switch to English" : "切换为简体中文"}
              className="inline-flex h-7 items-center gap-1 rounded-lg px-1.5 text-[11px] font-medium text-[var(--text-muted)] transition hover:bg-[var(--bg-hover)] hover:text-[var(--text-primary)]"
            >
              <Languages className="h-3.5 w-3.5" />
              <span>{locale === "zh-CN" ? "中" : "EN"}</span>
            </button>
            <button
              type="button"
              onClick={toggleTheme}
              title={theme === "dark" ? t.sidebar.switchToLight : t.sidebar.switchToDark}
              className="flex h-7 w-7 items-center justify-center rounded-lg text-[var(--text-muted)] transition hover:bg-[var(--bg-hover)] hover:text-[var(--text-primary)]"
            >
              {theme === "dark" ? <Sun className="h-3.5 w-3.5" /> : <Moon className="h-3.5 w-3.5" />}
            </button>
          </div>
        </div>
      </div>
    </aside>
  );
};
