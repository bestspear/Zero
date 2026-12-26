import React, { useCallback, useMemo, useState } from "react";
import {
  ChevronDown,
  ChevronRight,
  ChevronsDownUp,
  ChevronsUpDown,
  Folder,
  FolderOpen,
  Languages,
  ListOrdered,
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
import { PROJECT_SESSION_LIMITS } from "../../shared/contracts/agent";
import { ConversationMenu, titleColorClasses } from "./ConversationMenu";
import { SidebarMenu, type SidebarMenuAnchor } from "./SidebarMenu";
import type { Messages } from "../i18n/translations";
import { isMacDesktop } from "../services/desktopBridge";
import {
  createSidebarSelector, selectBackgroundActivity, sidebarActivity, visibleProjectSessions, type SidebarSession,
} from "../store/sessionSelectors";
import {
  compareConversationsByUserInput,
  useAppStore,
  useI18n,
} from "../store/useAppStore";
import type { Project } from "../types/agent";

const zeroLogo = new URL("../../build/icons/128x128.png", import.meta.url).href;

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

const projectAction = "grid size-6 place-items-center rounded-md transition-colors hover:bg-[var(--bg-subtle)] hover:text-[var(--text-primary)] focus-visible:outline-1 focus-visible:outline-[var(--border-focus)]";
const selectedAction = "bg-[var(--bg-active)] text-[var(--text-primary)]";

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
  const renameProject = useAppStore((s) => s.renameProject);
  const toggleProjectCollapse = useAppStore((s) => s.toggleProjectCollapse);
  const setProjectSessionView = useAppStore((s) => s.setProjectSessionView);
  const removeProject = useAppStore((s) => s.removeProject);
  const setAddProjectModalOpen = useAppStore((s) => s.setAddProjectModalOpen);

  const selectRows = useMemo(createSidebarSelector, []);
  const conversations = useAppStore(selectRows);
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

  const [editing, setEditing] = useState<{ kind: RowKind; id: string } | null>(null);
  const [menu, setMenu] = useState<(SidebarMenuAnchor & { kind: RowKind | "limit" }) | null>(null);
  const dismissMenu = useCallback(() => setMenu(null), []);
  const menuTarget = menu?.kind === "conversation" && conversations.find(c => c.id === menu.id);
  const projectTarget = menu?.kind === "project" && projects.find(p => p.id === menu.id);
  const limitTarget = menu?.kind === "limit" && projects.find(p => p.id === menu.id);
  const [forking, setForking] = useState(false);
  const [forkError, setForkError] = useState("");
  const activity = useAppStore(selectBackgroundActivity);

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
    const map = new Map<string, { unpinned: SidebarSession[]; pinnedCount: number; firstPinnedId?: string }>();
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

  const renameInput = (name: string, save: (value: string) => void) => (
    <input
      autoFocus
      aria-label={t.sidebar.rename}
      defaultValue={name}
      onFocus={(e) => e.currentTarget.select()}
      onBlur={(e) => {
        const value = e.currentTarget.value.trim();
        if (value && value !== name) save(value);
        setEditing(null);
      }}
      onKeyDown={(e) => {
        if (e.nativeEvent.isComposing || e.keyCode === 229) return;
        if (e.key !== "Enter" && e.key !== "Escape") return;
        e.preventDefault();
        e.stopPropagation();
        if (e.key === "Escape") e.currentTarget.value = name;
        e.currentTarget.blur();
      }}
      className="min-w-0 flex-1 rounded bg-[var(--bg-surface)] px-1.5 py-0.5 text-[12.5px] text-[var(--text-primary)] outline-none ring-1 ring-[var(--border-focus)]"
    />
  );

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

  const confirmRemoval = async (target: Project | SidebarSession) => {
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

  const renderConversationRow = (conv: SidebarSession, indented: boolean) => {
    const isActive = conv.id === activeConversationId;
    const isEditing = editing?.kind === "conversation" && editing.id === conv.id;
    const menuOpen = menu?.kind === "conversation" && menu.id === conv.id;
    const status = sidebarActivity(conv, activity);
    const waitingApproval = status === "waiting_approval";
    const isSessionRunning = status === "running";
    const unread = conv.unreadCompletion && !isSessionRunning && !waitingApproval;

    return (
      <div
        key={conv.id}
        data-conversation-id={conv.id}
        aria-current={isActive ? "true" : undefined}
        aria-label={conv.title}
        aria-description={unread ? t.sidebar.unreadCompletion : undefined}
        {...rowActions("conversation", conv.id, () => selectConversation(conv.id), isEditing)}
        className={`group relative flex cursor-pointer items-center gap-2 rounded-lg py-1.5 pr-2 text-[13px] transition-colors focus-visible:outline-1 focus-visible:outline-[var(--border-focus)] ${
          indented ? "pl-7" : "pl-6"
        } ${menuOpen ? "ring-1 ring-inset ring-[var(--border-focus)]" : ""} ${
          isActive
            ? "bg-[var(--bg-active)] text-[var(--text-primary)] font-medium"
            : "text-[var(--text-secondary)] hover:bg-[var(--bg-hover)] hover:text-[var(--text-primary)]"
        }`}
      >
        {(isSessionRunning || waitingApproval || unread) && (
          <span className={`absolute flex size-3.5 items-center justify-center ${indented ? "left-2" : "left-1"}`}>
            {waitingApproval ? (
              <span title={locale === "zh-CN" ? "等待审批" : "Awaiting approval"} className="h-2 w-2 rounded-full bg-amber-400" />
            ) : isSessionRunning ? (
              <Loader2 className="h-3.5 w-3.5 animate-spin text-[var(--text-secondary)]" />
            ) : (
              <span data-unread-completion aria-hidden="true" title={t.sidebar.unreadCompletion}
                className="size-[7px] rounded-full bg-blue-500 dark:bg-blue-400" />
            )}
          </span>
        )}

        {isEditing ? (
          renameInput(conv.title, (name) => renameConversation(conv.id, name))
        ) : (
          <>
            <span className={`min-w-0 flex-1 truncate ${conv.titleColor ? titleColorClasses[conv.titleColor] : ""}`}>
              {conv.title}
            </span>
            <span className="shrink-0 text-[11px] text-[var(--text-muted)] group-hover:hidden">
              {formatRelative(conv.lastUserInputAt, t)}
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
            </div>
          </>
        )}
      </div>
    );
  };

  const renderProjectGroup = (project: Project) => {
    const bucket = convsByProject.get(project.id) ?? { unpinned: [], pinnedCount: 0 };
    const isActiveProj = project.id === activeProjectId;
    const isEditing = editing?.kind === "project" && editing.id === project.id;
    const isOpen = !project.collapsed;
    const menuOpen = menu?.kind === "project" && menu.id === project.id;
    const limitOpen = limitTarget && limitTarget.id === project.id;
    const compact = !!project.compactSessions;
    const compactLabel = compact ? t.sidebar.restoreSessions : t.sidebar.compactSessions;
    const folderLabel = isOpen ? t.sidebar.collapseProject : t.sidebar.expandProject;
    const visible = visibleProjectSessions(bucket.unpinned, project, activity);
    const hiddenUnread = visible.length < bucket.unpinned.length &&
      bucket.unpinned.some(c => c.unreadCompletion && !visible.includes(c));
    const activate = () => {
      if (project.collapsed) toggleProjectCollapse(project.id);
      void selectProject(project.id);
    };

    return (
      <div key={project.id} className="mb-2.5">
        {/* Project Header Row */}
        <div
          data-project-id={project.id}
          aria-label={project.name}
          {...rowActions("project", project.id, activate, isEditing)}
          title={project.path}
          className={`group flex cursor-pointer items-center justify-between gap-1.5 rounded-lg px-1.5 py-1.5 text-[13px] transition-colors focus-visible:outline-1 focus-visible:outline-[var(--border-focus)] ${
            menuOpen ? "ring-1 ring-inset ring-[var(--border-focus)]" : ""
          } ${
            isActiveProj
              ? "text-[var(--text-primary)]"
              : "text-[var(--text-secondary)] hover:bg-[var(--bg-hover)] hover:text-[var(--text-primary)]"
          }`}
        >
          <div className="flex min-w-0 flex-1 items-center gap-1.5">
            <button
              type="button"
              onClick={(e) => {
                e.stopPropagation();
                toggleProjectCollapse(project.id);
              }}
              aria-label={folderLabel}
              aria-expanded={isOpen}
              title={folderLabel}
              className="relative flex h-6 shrink-0 items-center gap-2 rounded px-0.5 text-[var(--text-muted)] hover:bg-[var(--bg-subtle)] hover:text-[var(--text-primary)]"
            >
              {isOpen ? <ChevronDown className="size-3" /> : <ChevronRight className="size-3" />}
              {isOpen ? <FolderOpen className="size-3.5" /> : <Folder className="size-3.5" />}
              {hiddenUnread && (
                <span title={t.sidebar.unreadCompletion} className="absolute right-0 top-1 size-1.5 rounded-full bg-blue-500 dark:bg-blue-400" />
              )}
            </button>
            {isEditing
              ? renameInput(project.name, (name) => renameProject(project.id, name))
              : <span className="truncate font-medium">{project.name}</span>}
          </div>

          {!isEditing && <div className="flex shrink-0 items-center gap-0.5 text-[var(--text-muted)] group-hover:text-[var(--text-secondary)] group-focus-within:text-[var(--text-secondary)]">
            <button
              type="button"
              aria-label={t.sidebar.sessionLimit}
              aria-haspopup="menu"
              aria-expanded={!!limitOpen}
              title={`${t.sidebar.sessionLimit} · ${project.sessionLimit ?? t.sidebar.allSessions}`}
              className={`${projectAction} ${limitOpen || (project.sessionLimit && !compact) ? selectedAction : ""}`}
              onClick={event => {
                event.stopPropagation();
                if (limitOpen) return dismissMenu();
                const row = event.currentTarget;
                const rect = row.getBoundingClientRect();
                setMenu({ kind: "limit", id: project.id, row, x: rect.left + rect.width / 2, y: rect.bottom + 4 });
              }}
            >
              <ListOrdered aria-hidden className="size-3.5" />
            </button>
            <button
              type="button"
              aria-label={compactLabel}
              aria-pressed={compact}
              title={compactLabel}
              className={`${projectAction} ${compact ? selectedAction : ""}`}
              onClick={event => {
                event.stopPropagation();
                setProjectSessionView(project.id, project.sessionLimit, !compact);
              }}
            >
              {compact ? <ChevronsUpDown aria-hidden className="size-3.5" /> : <ChevronsDownUp aria-hidden className="size-3.5" />}
            </button>
            <button
              type="button"
              title={t.sidebar.newConversationInProject}
              aria-label={t.sidebar.newConversationInProject}
              onClick={(e) => {
                e.stopPropagation();
                createConversation(project.id);
              }}
              className={projectAction}
            >
              <Plus className="h-3.5 w-3.5" />
            </button>
          </div>}
        </div>

        {/* Conversations inside Project */}
        {isOpen && (
          <div className="mt-0.5 space-y-0.5">
            {visible.map((conv) => renderConversationRow(conv, true))}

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
          <img src={zeroLogo} alt="" width={22} height={22} draggable={false} />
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

      {menu && limitTarget && (
        <SidebarMenu anchor={menu} label={t.sidebar.sessionLimit} dismiss={dismissMenu}>
          <div className="px-2 py-1 text-[11.5px] text-[var(--text-secondary)]">{t.sidebar.sessionLimit}</div>
          <div className="flex gap-0.5">
            {[...PROJECT_SESSION_LIMITS, undefined].map(limit => (
              <button
                key={limit ?? "all"}
                type="button"
                role="menuitemradio"
                aria-checked={limitTarget.sessionLimit === limit}
                tabIndex={-1}
                className="h-7 flex-1 rounded-md text-[var(--text-secondary)] tabular-nums outline-none hover:bg-[var(--bg-hover)] focus-visible:ring-1 focus-visible:ring-[var(--border-focus)] aria-checked:bg-[var(--bg-active)] aria-checked:font-medium aria-checked:text-[var(--text-primary)]"
                onClick={() => {
                  setProjectSessionView(limitTarget.id, limit);
                  dismissMenu();
                  menu.row.focus({ preventScroll: true });
                }}
              >
                {limit ?? t.sidebar.allSessions}
              </button>
            ))}
          </div>
        </SidebarMenu>
      )}
      {menu && projectTarget && (
        <SidebarMenu
          anchor={menu}
          label={locale === "zh-CN" ? "项目操作" : "Project actions"}
          actions={[
            { label: t.sidebar.newConversationInProject, icon: Plus, run: () => createConversation(projectTarget.id) },
            { label: t.sidebar.rename, icon: Pencil, run: () => setEditing({ kind: "project", id: projectTarget.id }) },
          ]}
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
          onRename={() => setEditing({ kind: "conversation", id: menuTarget.id })}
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
