import React, { useEffect, useMemo, useState } from "react";
import {
  ChevronDown,
  ChevronRight,
  File,
  FileArchive,
  FileCode2,
  FileJson,
  FileSpreadsheet,
  FileText,
  Film,
  GitBranch,
  GitCompareArrows,
  Image as ImageIcon,
  Loader2,
  Music,
  Package,
  PanelRightOpen,
  Presentation,
  Square,
  Terminal,
} from "lucide-react";
import {
  conversationCommands,
  conversationSubagents,
  isSubagentWaitingApproval,
} from "../store/conversationActivity";
import { collectSessionArtifacts, type SessionArtifactItem } from "../store/sessionArtifacts";
import { useAppStore } from "../store/useAppStore";
import type { DetectedFileCategory } from "../utils/filePathDetector";

function formatElapsedCompact(startMs: number, endMs: number): string {
  const sec = Math.max(0, Math.floor((endMs - startMs) / 1000));
  const m = Math.floor(sec / 60);
  const s = sec % 60;
  return m > 0 ? `${m}:${String(s).padStart(2, "0")}` : `${sec}s`;
}

function baseName(filePath: string): string {
  const parts = filePath.split("/").filter(Boolean);
  return parts[parts.length - 1] || filePath;
}

function artifactCategoryIcon(category: DetectedFileCategory) {
  switch (category) {
    case "image":
      return ImageIcon;
    case "spreadsheet":
      return FileSpreadsheet;
    case "data":
      return FileJson;
    case "archive":
      return FileArchive;
    case "audio":
      return Music;
    case "video":
      return Film;
    case "presentation":
      return Presentation;
    case "pdf":
    case "document":
    case "markdown":
      return FileText;
    case "code":
      return FileCode2;
    default:
      return File;
  }
}

function artifactSourceBadge(item: SessionArtifactItem, isZh: boolean): string {
  switch (item.source) {
    case "document":
      return isZh ? "文档" : "Doc";
    case "created":
      return isZh ? "新建" : "New";
    case "screenshot":
      return isZh ? "截图" : "Shot";
    case "edited":
      return isZh ? "修改" : "Edit";
    default:
      return isZh ? "产物" : "Out";
  }
}

/**
 * Claude Code GUI-inspired floating top-right activity card showing:
 * 1. Active running commands & MCP calls (supports multi-command concurrent runs)
 * 2. Active & recent subagents (supports multi-subagent concurrent runs)
 * 3. Session artifacts / deliverables (images, reports, tables, docs, generated files — click to preview)
 * 4. Current file changes (diffs)
 *
 * Clicking any section header or individual item opens the preview modal
 * or the Right Side Pane directly to that specific module & focused item.
 */
export const RightActivityCard: React.FC = () => {
  const locale = useAppStore((s) => s.locale);
  const isZh = locale === "zh-CN";
  const sidePaneOpen = useAppStore((s) => s.sidePaneOpen);
  const activeConversationId = useAppStore((s) => s.activeConversationId);
  const conversations = useAppStore((s) => s.conversations);
  const workspacePath = useAppStore((s) => s.workspace?.path ?? "");
  const diffsByConversation = useAppStore((s) => s.diffsByConversation);
  const subagentsById = useAppStore((s) => s.subagentsById);
  const artifacts = useAppStore((s) => s.artifacts);
  const runningTasks = useAppStore((s) => s.runningTasks);

  const openChangeInSidePane = useAppStore((s) => s.openChangeInSidePane);
  const openSubagentInSidePane = useAppStore((s) => s.openSubagentInSidePane);
  const openCommandInSidePane = useAppStore((s) => s.openCommandInSidePane);
  const openArtifact = useAppStore((s) => s.openArtifact);
  const openFilePreview = useAppStore((s) => s.openFilePreview);
  const setSidePaneTab = useAppStore((s) => s.setSidePaneTab);
  const cancelTask = useAppStore((s) => s.cancelTask);
  const stopSubagent = useAppStore((s) => s.stopSubagent);

  const [collapsed, setCollapsed] = useState(false);
  const [nowTick, setNowTick] = useState(() => Date.now());

  const activeConv = useMemo(
    () => conversations.find((c) => c.id === activeConversationId),
    [conversations, activeConversationId]
  );

  const effectiveWorkspacePath = activeConv?.workspacePath || workspacePath;

  const diffs = useMemo(
    () => diffsByConversation[activeConversationId] ?? [],
    [diffsByConversation, activeConversationId]
  );

  const subagents = useMemo(
    () => conversationSubagents(activeConversationId, subagentsById),
    [subagentsById, activeConversationId]
  );

  const activeCommands = useMemo(
    () => conversationCommands(activeConversationId, runningTasks, subagentsById),
    [activeConversationId, runningTasks, subagentsById]
  );

  const sessionArtifacts = useMemo(
    () =>
      collectSessionArtifacts({
        conversation: activeConv,
        diffs,
        subagentsById,
        artifacts,
        workspacePath: effectiveWorkspacePath,
      }),
    [activeConv, diffs, subagentsById, artifacts, effectiveWorkspacePath]
  );

  const runningSubCount = useMemo(
    () => subagents.filter((s) => s.status === "running").length,
    [subagents]
  );
  const approvalSubCount = useMemo(
    () => subagents.filter((s) => s.status === "running" && isSubagentWaitingApproval(s)).length,
    [subagents]
  );
  const failedSubCount = useMemo(
    () => subagents.filter((s) => s.status === "failed").length,
    [subagents]
  );

  const totalAdds = useMemo(() => diffs.reduce((acc, d) => acc + d.additions, 0), [diffs]);
  const totalDels = useMemo(() => diffs.reduce((acc, d) => acc + d.deletions, 0), [diffs]);

  const hasLiveActivity = runningSubCount > 0 || activeCommands.length > 0;

  useEffect(() => {
    if (!hasLiveActivity || sidePaneOpen || collapsed) return;
    setNowTick(Date.now());
    const id = setInterval(() => setNowTick(Date.now()), 1000);
    return () => clearInterval(id);
  }, [hasLiveActivity, sidePaneOpen, collapsed]);

  // Step aside cleanly when the Right Side Pane is already open
  if (sidePaneOpen) return null;

  const handleOpenArtifactItem = (item: SessionArtifactItem) => {
    if (item.filePath) {
      openFilePreview({
        path: item.filePath,
        workspacePath: effectiveWorkspacePath,
      });
    } else if (item.artifactId) {
      openArtifact(item.id);
    }
  };

  return (
    <div className="flex w-[236px] shrink-0 flex-col pt-3 pr-3 pl-2">
      <div className="flex w-full flex-col overflow-hidden rounded-xl border border-[var(--border-subtle)] bg-[var(--bg-elevated)] text-[11.5px]">
        {/* Persistent Fixed-Width Header (zero layout shift between expanded & collapsed) */}
        <button
          type="button"
          onClick={() => setCollapsed((v) => !v)}
          title={collapsed ? (isZh ? "展开卡片" : "Expand") : (isZh ? "收起卡片" : "Collapse")}
          className={`flex w-full items-center justify-between gap-2 px-2.5 py-2 text-left transition hover:bg-[var(--bg-hover)] ${
            collapsed ? "" : "border-b border-[var(--border-subtle)]"
          }`}
        >
          <div className="flex min-w-0 items-center gap-1.5 text-[11px] font-medium text-[var(--text-secondary)]">
            {hasLiveActivity && (
              <span className="h-1.5 w-1.5 shrink-0 animate-pulse rounded-full bg-emerald-400" />
            )}
            <span className="truncate">{isZh ? "运行与产物" : "Activity"}</span>
          </div>

          <div className="flex shrink-0 items-center gap-1 text-[10.5px] text-[var(--text-muted)]">
            {collapsed && (
              <span className="inline-flex items-center gap-1 font-mono">
                <span className="inline-flex items-center gap-0.5">
                  <Terminal className="h-2.5 w-2.5" />
                  {activeCommands.length}
                </span>
                <span className="opacity-35">·</span>
                <span className="inline-flex items-center gap-0.5">
                  <GitBranch className="h-2.5 w-2.5" />
                  {runningSubCount > 0 ? `${runningSubCount}/${subagents.length}` : subagents.length}
                </span>
                <span className="opacity-35">·</span>
                <span className="inline-flex items-center gap-0.5">
                  <Package className="h-2.5 w-2.5" />
                  {sessionArtifacts.length}
                </span>
              </span>
            )}
            <ChevronDown
              className={`h-3.5 w-3.5 shrink-0 transition-transform duration-150 ${
                collapsed ? "-rotate-90" : ""
              }`}
            />
          </div>
        </button>

        {!collapsed && (
          <>
            {/* Section 1: Running Commands & MCP (multi-command aware) */}
            <div className="border-b border-[var(--border-subtle)] px-2 py-1.5">
              <div className="flex items-center justify-between gap-1">
                <button
                  type="button"
                  onClick={() => openCommandInSidePane(activeCommands[0]?.id ?? null)}
                  className="flex min-w-0 flex-1 items-center justify-between rounded-md px-1 py-0.5 text-left transition hover:bg-[var(--bg-hover)]"
                >
                  <span className="inline-flex items-center gap-1.5 font-medium text-[var(--text-primary)]">
                    {activeCommands.length > 0 ? (
                      <Loader2 className="h-3 w-3 animate-spin text-emerald-400" />
                    ) : (
                      <Terminal className="h-3 w-3 text-[var(--text-muted)]" />
                    )}
                    <span>{isZh ? "进行中命令" : "Commands"}</span>
                  </span>
                  <span className="inline-flex items-center gap-1 font-mono text-[10.5px] text-[var(--text-muted)]">
                    <span>{activeCommands.length}</span>
                    <ChevronRight className="h-3 w-3 opacity-60" />
                  </span>
                </button>
                {activeCommands.length > 1 && (
                  <button
                    type="button"
                    onClick={(e) => {
                      e.stopPropagation();
                      for (const tk of activeCommands) void cancelTask(tk.id);
                    }}
                    title={isZh ? "全部停止" : "Stop all"}
                    aria-label={isZh ? "全部停止" : "Stop all"}
                    className="flex h-5 w-5 shrink-0 items-center justify-center rounded border border-[var(--border-subtle)] text-[var(--text-muted)] transition hover:border-rose-500/30 hover:bg-rose-500/15 hover:text-rose-400"
                  >
                    <Square className="h-2.5 w-2.5 fill-current" />
                  </button>
                )}
              </div>

              {activeCommands.length > 0 ? (
                <div className="mt-1 max-h-28 space-y-0.5 overflow-y-auto">
                  {activeCommands.map((task) => (
                    <div
                      key={task.id}
                      className="group flex items-center justify-between gap-1 rounded-md px-1.5 py-0.5 transition hover:bg-[var(--bg-hover)]"
                    >
                      <button
                        type="button"
                        onClick={() => openCommandInSidePane(task.id)}
                        title={task.label}
                        className="flex min-w-0 flex-1 items-center gap-1.5 text-left"
                      >
                        <span className="shrink-0 rounded bg-[var(--bg-subtle)] px-1 py-0.2 font-mono text-[9.5px] uppercase text-[var(--text-muted)]">
                          {task.kind === "mcp" ? "MCP" : "CMD"}
                        </span>
                        <span className="min-w-0 flex-1 truncate font-mono text-[11px] text-[var(--text-secondary)] group-hover:text-[var(--text-primary)]">
                          {task.label}
                        </span>
                        <span className="shrink-0 font-mono text-[10px] text-[var(--text-muted)]">
                          {formatElapsedCompact(task.startedAt, nowTick)}
                        </span>
                      </button>
                      <button
                        type="button"
                        onClick={(e) => {
                          e.stopPropagation();
                          void cancelTask(task.id);
                        }}
                        title={isZh ? "停止该命令" : "Stop command"}
                        aria-label={`${isZh ? "停止" : "Stop"} ${task.label}`}
                        className="flex h-6 w-6 shrink-0 items-center justify-center rounded text-[var(--text-secondary)] transition hover:bg-rose-500/15 hover:text-rose-400"
                      >
                        <Square className="h-2.5 w-2.5 fill-current" />
                      </button>
                    </div>
                  ))}
                </div>
              ) : (
                <div className="px-1.5 py-0.5 text-[10.5px] text-[var(--text-muted)]">
                  {isZh ? "暂无运行中命令" : "No running commands"}
                </div>
              )}
            </div>

            {/* Section 2: Subagents (multi-agent aware) */}
            <div className="border-b border-[var(--border-subtle)] px-2 py-1.5">
              <button
                type="button"
                onClick={() => setSidePaneTab("subagents")}
                className="flex w-full items-center justify-between rounded-md px-1 py-0.5 text-left transition hover:bg-[var(--bg-hover)]"
              >
                <span className="inline-flex items-center gap-1.5 font-medium text-[var(--text-primary)]">
                  {approvalSubCount > 0 ? (
                    <span className="h-2 w-2 animate-pulse rounded-full bg-amber-400" />
                  ) : runningSubCount > 0 ? (
                    <span className="h-2 w-2 animate-pulse rounded-full bg-emerald-400" />
                  ) : failedSubCount > 0 ? (
                    <span className="h-2 w-2 rounded-full bg-rose-400" />
                  ) : (
                    <GitBranch className="h-3 w-3 text-[var(--text-muted)]" />
                  )}
                  <span>{isZh ? "子 Agent" : "Subagents"}</span>
                </span>
                <span className="inline-flex items-center gap-1 font-mono text-[10.5px] text-[var(--text-muted)]">
                  <span
                    className={
                      approvalSubCount > 0
                        ? "text-amber-400"
                        : failedSubCount > 0 && runningSubCount === 0
                          ? "text-rose-400"
                          : undefined
                    }
                  >
                    {approvalSubCount > 0
                      ? isZh
                        ? `${approvalSubCount} 待审批`
                        : `${approvalSubCount} approval`
                      : runningSubCount > 0
                        ? failedSubCount > 0
                          ? isZh
                            ? `${runningSubCount} 运行 · ${failedSubCount} 失败`
                            : `${runningSubCount} live · ${failedSubCount} failed`
                          : isZh
                            ? `${runningSubCount} 运行中`
                            : `${runningSubCount} live`
                        : failedSubCount > 0
                          ? isZh
                            ? `${failedSubCount} 失败`
                            : `${failedSubCount} failed`
                          : subagents.length}
                  </span>
                  <ChevronRight className="h-3 w-3 opacity-60" />
                </span>
              </button>

              {subagents.length > 0 ? (
                <div className="mt-1 max-h-28 space-y-0.5 overflow-y-auto">
                  {subagents.slice(0, Math.max(6, runningSubCount)).map((sub) => {
                    const isRun = sub.status === "running";
                    const waitingApproval = isRun && isSubagentWaitingApproval(sub);
                    const dotClass = waitingApproval
                      ? "bg-amber-400 animate-pulse"
                      : isRun
                        ? "bg-emerald-400 animate-pulse"
                        : sub.status === "completed"
                          ? "bg-emerald-400/75"
                          : sub.status === "failed"
                            ? "bg-rose-400"
                            : "bg-amber-400";
                    return (
                      <div
                        key={sub.id}
                        className="group flex items-center justify-between gap-1 rounded-md px-1.5 py-0.5 transition hover:bg-[var(--bg-hover)]"
                      >
                        <button
                          type="button"
                          onClick={() => openSubagentInSidePane(sub.id)}
                          title={sub.title}
                          className="flex min-w-0 flex-1 items-center gap-1.5 text-left"
                        >
                          <span className={`h-1.5 w-1.5 shrink-0 rounded-full ${dotClass}`} />
                          <span className="min-w-0 flex-1 truncate text-[11px] text-[var(--text-secondary)] group-hover:text-[var(--text-primary)]">
                            {sub.title}
                          </span>
                          <span className="shrink-0 font-mono text-[10px] text-[var(--text-muted)]">
                            {formatElapsedCompact(sub.startedAt, isRun ? nowTick : sub.updatedAt)}
                          </span>
                        </button>
                        {isRun && (
                          <button
                            type="button"
                            onClick={(e) => {
                              e.stopPropagation();
                              void stopSubagent(sub.id);
                            }}
                            title={isZh ? "停止该子 Agent" : "Stop subagent"}
                            aria-label={`${isZh ? "停止" : "Stop"} ${sub.title}`}
                            className="flex h-6 w-6 shrink-0 items-center justify-center rounded text-[var(--text-secondary)] transition hover:bg-rose-500/15 hover:text-rose-400"
                          >
                            <Square className="h-2.5 w-2.5 fill-current" />
                          </button>
                        )}
                      </div>
                    );
                  })}
                </div>
              ) : (
                <div className="px-1.5 py-0.5 text-[10.5px] text-[var(--text-muted)]">
                  {isZh ? "暂无子 Agent" : "No subagents"}
                </div>
              )}
            </div>

            {/* Section 3: Session Artifacts (Deliverables, Images, Reports, Generated Files) */}
            <div className="border-b border-[var(--border-subtle)] px-2 py-1.5">
              <button
                type="button"
                onClick={() => openArtifact(sessionArtifacts[0]?.id ?? null)}
                className="flex w-full items-center justify-between rounded-md px-1 py-0.5 text-left transition hover:bg-[var(--bg-hover)]"
              >
                <span className="inline-flex items-center gap-1.5 font-medium text-[var(--text-primary)]">
                  <Package className="h-3 w-3 text-[var(--text-muted)]" />
                  <span>{isZh ? "会话产物" : "Artifacts"}</span>
                </span>
                <span className="inline-flex items-center gap-1 font-mono text-[10.5px] text-[var(--text-muted)]">
                  <span>{sessionArtifacts.length}</span>
                  <ChevronRight className="h-3 w-3 opacity-60" />
                </span>
              </button>

              {sessionArtifacts.length > 0 ? (
                <div className="mt-1 max-h-36 space-y-0.5 overflow-y-auto">
                  {sessionArtifacts.slice(0, 12).map((item) => {
                    const Icon = artifactCategoryIcon(item.category);
                    const badge = artifactSourceBadge(item, isZh);
                    return (
                      <div
                        key={item.id}
                        className="group flex items-center justify-between gap-1 rounded-md px-1.5 py-0.5 transition hover:bg-[var(--bg-hover)]"
                      >
                        <button
                          type="button"
                          onClick={() => handleOpenArtifactItem(item)}
                          title={
                            item.filePath
                              ? `${item.filePath}${item.sourceLabel ? ` (${item.sourceLabel})` : ""}`
                              : item.name
                          }
                          className="flex min-w-0 flex-1 items-center gap-1.5 py-0.5 text-left"
                        >
                          <Icon className="h-3 w-3 shrink-0 text-[var(--accent-text)] opacity-80" />
                          <span className="min-w-0 flex-1 truncate font-mono text-[11px] text-[var(--text-secondary)] group-hover:text-[var(--text-primary)]">
                            {item.name}
                          </span>
                          <span className="shrink-0 rounded bg-[var(--bg-subtle)] px-1 py-0.2 text-[9.5px] text-[var(--text-muted)]">
                            {badge}
                          </span>
                        </button>
                        <button
                          type="button"
                          onClick={(e) => {
                            e.stopPropagation();
                            openArtifact(item.id);
                          }}
                          title={isZh ? "在右侧产物栏查看" : "Open in Artifacts pane"}
                          aria-label={isZh ? `在侧栏查看 ${item.name}` : `Inspect ${item.name}`}
                          className="flex h-5 w-5 shrink-0 items-center justify-center rounded text-[var(--text-muted)] opacity-0 transition group-hover:opacity-100 hover:bg-[var(--bg-subtle)] hover:text-[var(--text-primary)]"
                        >
                          <PanelRightOpen className="h-3 w-3" />
                        </button>
                      </div>
                    );
                  })}
                  {sessionArtifacts.length > 12 && (
                    <button
                      type="button"
                      onClick={() => openArtifact(sessionArtifacts[0]?.id ?? null)}
                      className="w-full rounded-md px-1.5 py-0.5 text-left text-[10.5px] text-[var(--text-muted)] transition hover:bg-[var(--bg-hover)] hover:text-[var(--text-primary)]"
                    >
                      {isZh
                        ? `查看全部 ${sessionArtifacts.length} 个产物…`
                        : `View all ${sessionArtifacts.length} artifacts…`}
                    </button>
                  )}
                </div>
              ) : (
                <div className="px-1.5 py-0.5 text-[10.5px] text-[var(--text-muted)]">
                  {isZh ? "暂无会话产物" : "No session artifacts"}
                </div>
              )}
            </div>

            {/* Section 4: File Changes (Diffs) */}
            <div className="px-2 py-1.5">
              <button
                type="button"
                onClick={() => openChangeInSidePane(diffs[0]?.filePath ?? null)}
                className="flex w-full items-center justify-between rounded-md px-1 py-0.5 text-left transition hover:bg-[var(--bg-hover)]"
              >
                <span className="inline-flex items-center gap-1.5 font-medium text-[var(--text-primary)]">
                  <GitCompareArrows className="h-3 w-3 text-[var(--text-muted)]" />
                  <span>{isZh ? "代码变更" : "Changes"}</span>
                </span>
                <span className="inline-flex items-center gap-1 font-mono text-[10.5px] text-[var(--text-muted)]">
                  {diffs.length > 0 ? (
                    <>
                      <span className="text-emerald-600 dark:text-emerald-400">+{totalAdds}</span>
                      <span className="text-rose-600 dark:text-rose-400">-{totalDels}</span>
                    </>
                  ) : (
                    <span>0</span>
                  )}
                  <ChevronRight className="h-3 w-3 opacity-60" />
                </span>
              </button>

              {diffs.length > 0 ? (
                <div className="mt-1 max-h-28 space-y-0.5 overflow-y-auto">
                  {diffs.slice(0, 8).map((diff) => (
                    <button
                      key={diff.filePath}
                      type="button"
                      onClick={() => openChangeInSidePane(diff.filePath)}
                      title={diff.filePath}
                      className="group flex w-full items-center justify-between gap-1.5 rounded-md px-1.5 py-1 text-left transition hover:bg-[var(--bg-hover)]"
                    >
                      <span className="min-w-0 flex-1 truncate font-mono text-[11px] text-[var(--text-secondary)] group-hover:text-[var(--text-primary)]">
                        {baseName(diff.filePath)}
                      </span>
                      <span className="shrink-0 font-mono text-[10px]">
                        <span className="text-emerald-600 dark:text-emerald-400">+{diff.additions}</span>{" "}
                        <span className="text-rose-600 dark:text-rose-400">-{diff.deletions}</span>
                      </span>
                    </button>
                  ))}
                </div>
              ) : (
                <div className="px-1.5 py-0.5 text-[10.5px] text-[var(--text-muted)]">
                  {isZh ? "暂无文件变更" : "No file changes"}
                </div>
              )}
            </div>
          </>
        )}
      </div>
    </div>
  );
};
