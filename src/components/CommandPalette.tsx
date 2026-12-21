import React, { useEffect, useMemo, useRef, useState } from "react";
import {
  Activity,
  Eye,
  FileText,
  Folder,
  FolderPlus,
  GitCompareArrows,
  Globe,
  Languages,
  MessageSquare,
  Moon,
  Plus,
  Search,
  Settings,
  Sun,
} from "lucide-react";
import { useAppStore, useI18n } from "../store/useAppStore";

interface PaletteItem {
  id: string;
  group: string;
  label: string;
  hint?: string;
  icon: React.FC<{ className?: string }>;
  action: () => void;
}

export const CommandPalette: React.FC = () => {
  const t = useI18n();
  const open = useAppStore((s) => s.commandPaletteOpen);
  const setOpen = useAppStore((s) => s.setCommandPaletteOpen);
  const projects = useAppStore((s) => s.projects);
  const selectProject = useAppStore((s) => s.selectProject);
  const setAddProjectModalOpen = useAppStore((s) => s.setAddProjectModalOpen);
  const conversations = useAppStore((s) => s.conversations);
  const selectConversation = useAppStore((s) => s.selectConversation);
  const createConversation = useAppStore((s) => s.createConversation);
  const toggleTheme = useAppStore((s) => s.toggleTheme);
  const toggleLocale = useAppStore((s) => s.toggleLocale);
  const theme = useAppStore((s) => s.theme);
  const setSidePaneTab = useAppStore((s) => s.setSidePaneTab);
  const setSettingsOpen = useAppStore((s) => s.setSettingsOpen);

  const [query, setQuery] = useState("");
  const [activeIdx, setActiveIdx] = useState(0);
  const itemRefs = useRef<Array<HTMLButtonElement | null>>([]);

  const items = useMemo<PaletteItem[]>(() => {
    const actions: PaletteItem[] = [
      {
        id: "new-conv",
        group: t.palette.groups.actions,
        label: t.palette.actions.newConv,
        hint: "⌘N",
        icon: Plus,
        action: () => createConversation(),
      },
      {
        id: "add-project",
        group: t.palette.groups.actions,
        label: t.palette.actions.addProject,
        icon: FolderPlus,
        action: () => setAddProjectModalOpen(true),
      },
      {
        id: "toggle-theme",
        group: t.palette.groups.actions,
        label: theme === "dark" ? t.palette.actions.switchToLight : t.palette.actions.switchToDark,
        icon: theme === "dark" ? Sun : Moon,
        action: () => toggleTheme(),
      },
      {
        id: "toggle-locale",
        group: t.palette.groups.actions,
        label: t.palette.actions.switchLanguage,
        icon: Languages,
        action: () => toggleLocale(),
      },
      {
        id: "open-settings",
        group: t.palette.groups.actions,
        label: t.palette.actions.openSettings,
        hint: "⌘,",
        icon: Settings,
        action: () => setSettingsOpen(true),
      },
    ];

    const projectItems: PaletteItem[] = projects.map((p) => ({
      id: `proj-${p.id}`,
      group: t.palette.groups.projects,
      label: p.name,
      hint: p.isDefault ? t.sidebar.defaultProjectBadge : undefined,
      icon: Folder,
      action: () => void selectProject(p.id),
    }));

    const paneItems: PaletteItem[] = [
      {
        id: "tab-preview",
        group: t.palette.groups.sidePane,
        label: t.palette.actions.showPreview,
        icon: Eye,
        action: () => setSidePaneTab("preview"),
      },
      {
        id: "tab-browser",
        group: t.palette.groups.sidePane,
        label: t.palette.actions.showBrowser,
        icon: Globe,
        action: () => setSidePaneTab("browser"),
      },
      {
        id: "tab-artifacts",
        group: t.palette.groups.sidePane,
        label: t.palette.actions.showArtifacts,
        icon: FileText,
        action: () => setSidePaneTab("artifacts"),
      },
      {
        id: "tab-files",
        group: t.palette.groups.sidePane,
        label: t.palette.actions.showFiles,
        icon: Folder,
        action: () => setSidePaneTab("files"),
      },
      {
        id: "tab-changes",
        group: t.palette.groups.sidePane,
        label: t.palette.actions.showChanges,
        icon: GitCompareArrows,
        action: () => setSidePaneTab("changes"),
      },
      {
        id: "tab-trace",
        group: t.palette.groups.sidePane,
        label: t.palette.actions.showTrace,
        icon: Activity,
        action: () => setSidePaneTab("trace"),
      },
    ];

    const convItems: PaletteItem[] = conversations.map((c) => ({
      id: `conv-${c.id}`,
      group: t.palette.groups.conversations,
      label: c.title,
      hint: c.pinned ? t.palette.actions.pinnedHint : undefined,
      icon: MessageSquare,
      action: () => selectConversation(c.id),
    }));

    const all = [...actions, ...projectItems, ...paneItems, ...convItems];
    const q = query.trim().toLowerCase();
    if (!q) return all;
    return all.filter(
      (item) =>
        item.label.toLowerCase().includes(q) || item.group.toLowerCase().includes(q)
    );
  }, [
    conversations,
    createConversation,
    projects,
    query,
    selectConversation,
    selectProject,
    setAddProjectModalOpen,
    setSettingsOpen,
    setSidePaneTab,
    t,
    theme,
    toggleLocale,
    toggleTheme,
  ]);

  useEffect(() => {
    if (open) {
      setQuery("");
      setActiveIdx(0);
    }
  }, [open]);

  useEffect(() => {
    if (!open) return;
    const onKeyDown = (e: KeyboardEvent) => {
      if (e.key === "Escape") {
        e.preventDefault();
        setOpen(false);
      }
    };
    window.addEventListener("keydown", onKeyDown);
    return () => window.removeEventListener("keydown", onKeyDown);
  }, [open, setOpen]);

  useEffect(() => {
    if (!open) return;
    itemRefs.current[activeIdx]?.scrollIntoView({ block: "nearest" });
  }, [open, activeIdx]);

  if (!open) return null;

  const runItem = (item: PaletteItem) => {
    setOpen(false);
    item.action();
  };

  return (
    <div
      onClick={() => setOpen(false)}
      className="fixed inset-0 z-50 flex items-start justify-center bg-black/50 pt-[14vh] backdrop-blur-[2px]"
    >
      <div
        role="dialog"
        aria-modal="true"
        aria-label={t.sidebar.commandPalette}
        onClick={(e) => e.stopPropagation()}
        style={{ boxShadow: "var(--shadow-popover)" }}
        className="w-full max-w-[540px] overflow-hidden rounded-2xl border border-[var(--border-strong)] bg-[var(--bg-elevated)]"
      >
        <div className="flex items-center gap-2.5 border-b border-[var(--border-subtle)] px-4 py-3">
          <Search className="h-4 w-4 text-[var(--text-muted)]" />
          <input
            autoFocus
            value={query}
            onChange={(e) => {
              // Reset in the same render as the filtered list. An immediate
              // Enter must never use the hovered row from the previous list.
              setActiveIdx(0);
              setQuery(e.target.value);
            }}
            onKeyDown={(e) => {
              if (e.nativeEvent.isComposing || e.keyCode === 229) return;
              if (e.key === "Escape") {
                e.preventDefault();
                setOpen(false);
              }
              if (e.key === "ArrowDown") {
                e.preventDefault();
                setActiveIdx((i) => (items.length ? (i + 1) % items.length : 0));
              }
              if (e.key === "ArrowUp") {
                e.preventDefault();
                setActiveIdx((i) =>
                  items.length ? (i - 1 + items.length) % items.length : 0
                );
              }
              if (e.key === "Enter" && items.length) {
                e.preventDefault();
                runItem(items[activeIdx] ?? items[0]);
              }
            }}
            placeholder={t.palette.placeholder}
            className="w-full bg-transparent text-[13.5px] text-[var(--text-primary)] placeholder:text-[var(--text-muted)] focus:outline-none"
          />
          <kbd className="rounded border border-[var(--border-subtle)] bg-[var(--bg-subtle)] px-1.5 py-0.5 font-mono text-[10px] text-[var(--text-muted)]">
            ESC
          </kbd>
        </div>

        <div className="max-h-[360px] overflow-y-auto p-1.5">
          {items.length === 0 ? (
            <div className="px-4 py-8 text-center text-[12.5px] text-[var(--text-muted)]">
              {t.palette.empty}
            </div>
          ) : (
            items.map((item, idx) => {
              const Icon = item.icon;
              const prevGroup = idx > 0 ? items[idx - 1].group : null;
              return (
                <React.Fragment key={item.id}>
                  {item.group !== prevGroup && (
                    <div className="px-2.5 pt-2 pb-1 text-[11px] font-medium text-[var(--text-muted)]">
                      {item.group}
                    </div>
                  )}
                  <button
                    ref={(el) => {
                      itemRefs.current[idx] = el;
                    }}
                    type="button"
                    onMouseMove={() => setActiveIdx(idx)}
                    onClick={() => runItem(item)}
                    className={`flex w-full items-center justify-between rounded-lg px-2.5 py-2 text-left text-[13px] transition ${
                      idx === activeIdx
                        ? "bg-[var(--bg-active)] text-[var(--text-primary)]"
                        : "text-[var(--text-secondary)] hover:bg-[var(--bg-hover)]"
                    }`}
                  >
                    <span className="flex min-w-0 items-center gap-2.5">
                      <Icon className="h-3.5 w-3.5 shrink-0 text-[var(--text-muted)]" />
                      <span className="truncate">{item.label}</span>
                    </span>
                    {item.hint && (
                      <kbd className="ml-3 shrink-0 font-mono text-[11px] text-[var(--text-muted)]">
                        {item.hint}
                      </kbd>
                    )}
                  </button>
                </React.Fragment>
              );
            })
          )}
        </div>
      </div>
    </div>
  );
};
