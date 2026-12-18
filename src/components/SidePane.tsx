import React, { useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState } from "react";
import {
  Activity,
  AtSign,
  Check,
  CheckCircle2,
  ChevronDown,
  ChevronRight,
  Code2,
  Copy,
  Eye,
  FileCode2,
  FileText,
  Folder,
  FolderOpen,
  GitBranch,
  GitCompareArrows,
  Globe,
  Loader2,
  RefreshCw,
  SlidersHorizontal,
  Square,
  Trash2,
  X,
} from "lucide-react";
import { useAppStore, useI18n } from "../store/useAppStore";
import type { FileEntry, SidePaneTab, SubagentViewState } from "../types/agent";
import { BrowserPane } from "./BrowserPane";
import { MarkdownRenderer } from "./MarkdownRenderer";
import { PinnedGoalDock } from "./PinnedGoalDock";
import { AssistantBlockRenderer } from "./TimelineBlocks";

const TAB_ICONS: Record<SidePaneTab, React.FC<{ className?: string }>> = {
  browser: Globe,
  subagents: GitBranch,
  artifacts: FileText,
  files: Folder,
  changes: GitCompareArrows,
  trace: Activity,
};

const TAB_ORDER: SidePaneTab[] = [
  "subagents",
  "browser",
  "artifacts",
  "files",
  "changes",
  "trace",
];

function formatSubElapsed(startMs: number, endMs: number): string {
  const sec = Math.max(0, Math.floor((endMs - startMs) / 1000));
  const m = Math.floor(sec / 60);
  const s = sec % 60;
  return m > 0 ? `${m}:${String(s).padStart(2, "0")}` : `${sec}s`;
}

/**
 * Converts vertical mouse wheel scrolling into smooth horizontal scrolling
 * on horizontal tab strips (while preserving native horizontal trackpad swipes).
 */
function useHorizontalWheelScroll() {
  const cleanupRef = useRef<(() => void) | null>(null);
  return useCallback((el: HTMLDivElement | null) => {
    if (cleanupRef.current) {
      cleanupRef.current();
      cleanupRef.current = null;
    }
    if (!el) return;
    const onWheel = (e: WheelEvent) => {
      if (el.scrollWidth <= el.clientWidth) return;
      if (Math.abs(e.deltaY) > Math.abs(e.deltaX)) {
        e.preventDefault();
        el.scrollLeft += e.deltaY;
      }
    };
    el.addEventListener("wheel", onWheel, { passive: false });
    cleanupRef.current = () => el.removeEventListener("wheel", onWheel);
  }, []);
}

const SubagentsTab: React.FC = () => {
  const locale = useAppStore((s) => s.locale);
  const isZh = locale === "zh-CN";
  const activeConversationId = useAppStore((s) => s.activeConversationId);
  const subagentsById = useAppStore((s) => s.subagentsById);
  const activeSubagentId = useAppStore((s) => s.activeSubagentId);
  const selectSubagent = useAppStore((s) => s.selectSubagent);
  const stopSubagent = useAppStore((s) => s.stopSubagent);
  const loadSubagentsForConversation = useAppStore((s) => s.loadSubagentsForConversation);

  const [showConfig, setShowConfig] = useState(false);
  const [nowTick, setNowTick] = useState(() => Date.now());
  const subTabsRef = useHorizontalWheelScroll();
  const scrollRef = useRef<HTMLDivElement>(null);
  const bottomRef = useRef<HTMLDivElement>(null);

  const subagents: SubagentViewState[] = useMemo(
    () =>
      Object.values(subagentsById)
        .filter((s) => !activeConversationId || s.parentConversationId === activeConversationId)
        .sort((a, b) => {
          if (a.status === "running" && b.status !== "running") return -1;
          if (b.status === "running" && a.status !== "running") return 1;
          return b.updatedAt - a.updatedAt;
        }),
    [subagentsById, activeConversationId]
  );

  const activeSub =
    subagents.find((s) => s.id === activeSubagentId) ?? subagents[0] ?? null;

  const hasRunning = subagents.some((s) => s.status === "running");

  useEffect(() => {
    if (!hasRunning) return;
    setNowTick(Date.now());
    const id = setInterval(() => setNowTick(Date.now()), 1000);
    return () => clearInterval(id);
  }, [hasRunning]);

  useEffect(() => {
    if (activeConversationId) {
      void loadSubagentsForConversation(activeConversationId);
    }
  }, [activeConversationId, loadSubagentsForConversation]);

  // Smooth auto-scroll while active subagent streams new blocks
  const activeMsg = activeSub?.messages[0];
  const blockCount = activeMsg?.blocks.length ?? 0;
  const lastBlock = activeMsg?.blocks[blockCount - 1];
  const streamSignature =
    lastBlock?.kind === "text" || lastBlock?.kind === "thinking"
      ? lastBlock.content.length
      : lastBlock?.kind === "tool_call"
        ? (lastBlock.output?.length ?? 0)
        : blockCount;

  // Always jump straight to the very bottom whenever opening or switching a subagent session
  useLayoutEffect(() => {
    const el = scrollRef.current;
    if (!el || !activeSub?.id) return;
    el.scrollTop = el.scrollHeight;
    const raf = requestAnimationFrame(() => {
      if (scrollRef.current) {
        scrollRef.current.scrollTop = scrollRef.current.scrollHeight;
      }
    });
    const timer = setTimeout(() => {
      if (scrollRef.current) {
        scrollRef.current.scrollTop = scrollRef.current.scrollHeight;
      }
    }, 60);
    return () => {
      cancelAnimationFrame(raf);
      clearTimeout(timer);
    };
  }, [activeSub?.id, activeConversationId]);

  // Stick to bottom while active subagent streams new blocks (unless user scrolled up)
  useEffect(() => {
    const el = scrollRef.current;
    if (!el || activeSub?.status !== "running") return;
    const dist = el.scrollHeight - el.scrollTop - el.clientHeight;
    if (dist < 160) {
      el.scrollTop = el.scrollHeight;
    }
  }, [activeSub?.id, activeSub?.status, blockCount, streamSignature]);

  if (subagents.length === 0) {
    return (
      <div className="flex h-full flex-col items-center justify-center px-6 text-center text-[var(--text-muted)]">
        <GitBranch className="mb-2.5 h-7 w-7 opacity-40" />
        <p className="text-[13px] font-medium text-[var(--text-secondary)]">
          {isZh ? "当前会话尚无子 Agent" : "No subagents in this conversation"}
        </p>
        <p className="mt-1 max-w-[260px] text-[12px] leading-relaxed">
          {isZh
            ? "当主 Agent 派发子 Agent 并行调研或审计时，这里会以对话流形式实时展示每个子 Agent 的思考、工具调用与汇报。"
            : "When the primary agent spawns subagents, their live thinking, tool calls, and output appear here."}
        </p>
      </div>
    );
  }

  const statusMeta = (status: SubagentViewState["status"]) => {
    if (status === "running") {
      return {
        dot: "bg-emerald-400 animate-pulse",
        label: isZh ? "运行中" : "Running",
        badge: "bg-emerald-500/15 text-emerald-400",
      };
    }
    if (status === "completed") {
      return {
        dot: "bg-emerald-400",
        label: isZh ? "已完成" : "Completed",
        badge: "bg-[var(--bg-subtle)] text-[var(--text-secondary)]",
      };
    }
    if (status === "failed") {
      return {
        dot: "bg-rose-400",
        label: isZh ? "失败" : "Failed",
        badge: "bg-rose-500/15 text-rose-400",
      };
    }
    return {
      dot: "bg-amber-400",
      label: isZh ? "已停止" : "Stopped",
      badge: "bg-amber-500/15 text-amber-400",
    };
  };

  return (
    <div className="flex h-full flex-col">
      {/* Subagent Switcher Strip (vertical mouse wheel scrolls horizontally) */}
      <div
        ref={subTabsRef}
        className="flex items-center gap-1 overflow-x-auto border-b border-[var(--border-subtle)] bg-[var(--bg-surface)]/80 px-2.5 py-2 [scrollbar-width:none] [&::-webkit-scrollbar]:hidden"
      >
        {subagents.map((sub) => {
          const selected = sub.id === activeSub?.id;
          const sm = statusMeta(sub.status);
          const endTime = sub.status === "running" ? nowTick : sub.updatedAt;
          return (
            <button
              key={sub.id}
              type="button"
              onClick={() => selectSubagent(sub.id)}
              className={`inline-flex max-w-[180px] shrink-0 items-center gap-1.5 rounded-lg border px-2 py-1 text-[11.5px] transition ${
                selected
                  ? "border-[var(--border-focus)] bg-[var(--bg-active)] font-medium text-[var(--text-primary)]"
                  : "border-[var(--border-subtle)] bg-[var(--bg-elevated)] text-[var(--text-secondary)] hover:bg-[var(--bg-hover)]"
              }`}
            >
              <span className={`h-1.5 w-1.5 shrink-0 rounded-full ${sm.dot}`} />
              <span className="truncate">{sub.title}</span>
              <span className="shrink-0 font-mono text-[10px] text-[var(--text-muted)]">
                {formatSubElapsed(sub.startedAt, endTime)}
              </span>
            </button>
          );
        })}
      </div>

      {/* Selected Subagent Header & 5-Module Config */}
      {activeSub && (
        <>
          <div className="border-b border-[var(--border-subtle)] bg-[var(--bg-surface)]/50 px-3.5 py-2.5">
            <div className="flex items-center justify-between gap-2">
              <div className="flex min-w-0 items-center gap-2">
                <span className="truncate text-[13px] font-semibold text-[var(--text-primary)]">
                  {activeSub.title}
                </span>
                <span
                  className={`shrink-0 rounded-full px-2 py-0.5 text-[10.5px] font-medium ${
                    statusMeta(activeSub.status).badge
                  }`}
                >
                  {statusMeta(activeSub.status).label}
                </span>
              </div>

              <div className="flex shrink-0 items-center gap-1.5">
                <button
                  type="button"
                  onClick={() => setShowConfig((v) => !v)}
                  title={isZh ? "查看父 Agent 配置的 5 大核心模块" : "Inspect 5 core modules"}
                  className={`inline-flex items-center gap-1 rounded-md border px-2 py-0.5 text-[11px] transition ${
                    showConfig
                      ? "border-[var(--border-focus)] bg-[var(--bg-active)] text-[var(--text-primary)]"
                      : "border-[var(--border-subtle)] text-[var(--text-muted)] hover:bg-[var(--bg-hover)] hover:text-[var(--text-primary)]"
                  }`}
                >
                  <SlidersHorizontal className="h-3 w-3" />
                  <span>{isZh ? "配置" : "Config"}</span>
                </button>
                {activeSub.status === "running" && (
                  <button
                    type="button"
                    onClick={() => void stopSubagent(activeSub.id)}
                    className="inline-flex items-center gap-1 rounded-md bg-[var(--text-primary)] px-2 py-0.5 text-[11px] font-medium text-[var(--accent-fg)] transition hover:opacity-85"
                  >
                    <Square className="h-2.5 w-2.5 fill-current" />
                    <span>{isZh ? "停止" : "Stop"}</span>
                  </button>
                )}
              </div>
            </div>

            {activeSub.liveFocus && activeSub.status === "running" && (
              <div className="mt-1.5 flex items-center gap-1.5 text-[11.5px] text-[var(--text-secondary)]">
                <Loader2 className="h-3 w-3 shrink-0 animate-spin text-[var(--text-muted)]" />
                <span className="truncate">{activeSub.liveFocus}</span>
              </div>
            )}

            {showConfig && (
              <div className="mt-2 space-y-1.5 rounded-lg border border-[var(--border-subtle)] bg-[var(--bg-app)] p-2.5 text-[11px] text-[var(--text-secondary)]">
                <div className="font-mono text-[10.5px] text-[var(--text-muted)]">
                  Session: {activeSub.id}
                </div>
                {activeSub.allowedTools && activeSub.allowedTools.length > 0 && (
                  <div>
                    <span className="text-[var(--text-muted)]">
                      {isZh ? "允许工具：" : "Tools: "}
                    </span>
                    <span className="font-mono">{activeSub.allowedTools.join(", ")}</span>
                  </div>
                )}
                {activeSub.skillDomains && activeSub.skillDomains.length > 0 && (
                  <div>
                    <span className="text-[var(--text-muted)]">
                      {isZh ? "Skill 领域：" : "Skills: "}
                    </span>
                    <span className="font-mono">{activeSub.skillDomains.join(", ")}</span>
                  </div>
                )}
                {activeSub.hardConstraints && activeSub.hardConstraints.length > 0 && (
                  <div>
                    <div className="text-[var(--text-muted)]">
                      {isZh ? "硬性约束：" : "Constraints:"}
                    </div>
                    <ul className="mt-0.5 list-disc space-y-0.5 pl-4">
                      {activeSub.hardConstraints.map((c, i) => (
                        <li key={i}>{c}</li>
                      ))}
                    </ul>
                  </div>
                )}
              </div>
            )}
          </div>

          {/* Chat-Like Live Conversation Feed (Identical visual grammar to Main Agent!) */}
          <div
            ref={scrollRef}
            className="min-w-0 flex-1 space-y-4 overflow-x-hidden overflow-y-auto px-3.5 py-4"
          >
            {/* Assigned Task Bubble (Parent -> Subagent prompt) */}
            {activeSub.task && (
              <div className="flex min-w-0 justify-end">
                <div className="max-w-[92%] min-w-0 break-words [overflow-wrap:anywhere] rounded-2xl rounded-tr-sm border border-[var(--border-subtle)] bg-[var(--bg-elevated)] px-3.5 py-2.5 text-[12.5px] leading-relaxed text-[var(--text-primary)]">
                  <div className="mb-1 text-[10px] font-medium uppercase tracking-wider text-[var(--text-muted)]">
                    {isZh ? "分配任务" : "Assigned Task"}
                  </div>
                  <div className="whitespace-pre-wrap break-words [overflow-wrap:anywhere]">{activeSub.task}</div>
                </div>
              </div>
            )}

            {/* Subagent Live Assistant Timeline */}
            <div className="flex items-start gap-2.5">
              <div className="mt-0.5 flex h-6 w-6 shrink-0 items-center justify-center rounded-md border border-[var(--border-subtle)] bg-[var(--bg-surface)] text-[var(--text-secondary)]">
                <GitBranch className="h-3.5 w-3.5" />
              </div>
              <div className="min-w-0 flex-1">
                {activeMsg && activeMsg.blocks.length > 0 ? (
                  activeMsg.blocks.map((block) => (
                    <AssistantBlockRenderer
                      key={block.id}
                      block={block}
                      conversationId={activeSub.id}
                    />
                  ))
                ) : activeSub.status === "running" ? (
                  <div className="flex items-center gap-2 py-2 text-[12px] text-[var(--text-muted)]">
                    <Loader2 className="h-3.5 w-3.5 animate-spin" />
                    <span>{isZh ? "子 Agent 正在启动推理..." : "Subagent starting..."}</span>
                  </div>
                ) : (
                  <div className="py-2 text-[12px] text-[var(--text-muted)]">
                    {isZh ? "暂无输出内容。" : "No output recorded."}
                  </div>
                )}

                {activeMsg?.errorMessage && (
                  <div className="mt-2 rounded-lg border border-rose-500/30 bg-rose-500/10 px-3 py-2 text-[12px] text-rose-400">
                    {activeMsg.errorMessage}
                  </div>
                )}
              </div>
            </div>

            <div ref={bottomRef} />
          </div>

          {activeSub.plan.length > 0 && (
            <div className="shrink-0 border-t border-[var(--border-subtle)] bg-[var(--bg-surface)]/70 p-2.5">
              <PinnedGoalDock steps={activeSub.plan} isZh={isZh} compact />
            </div>
          )}
        </>
      )}
    </div>
  );
};

const ArtifactsTab: React.FC = () => {
  const t = useI18n();
  const artifacts = useAppStore((s) => s.artifacts);
  const activeArtifactId = useAppStore((s) => s.activeArtifactId);
  const openArtifact = useAppStore((s) => s.openArtifact);
  const approveArtifactFeedback = useAppStore((s) => s.approveArtifactFeedback);
  const activeConversationId = useAppStore((s) => s.activeConversationId);

  const [rawView, setRawView] = useState(false);
  const [copied, setCopied] = useState(false);

  const list = useMemo(() => {
    const all = Object.values(artifacts).sort((a, b) => b.updatedAt - a.updatedAt);
    const forConv = all.filter((a) => a.conversationId === activeConversationId);
    return forConv.length > 0 ? forConv : all;
  }, [artifacts, activeConversationId]);

  const active = (activeArtifactId && artifacts[activeArtifactId]) || list[0] || null;

  if (!active) {
    return (
      <div className="flex h-full flex-col items-center justify-center px-6 text-center text-[var(--text-muted)]">
        <FileText className="mb-2.5 h-8 w-8 opacity-40" />
        <p className="text-[13px] font-medium text-[var(--text-secondary)]">
          {t.sidePane.artifacts.emptyTitle}
        </p>
        <p className="mt-1 text-[12px]">{t.sidePane.artifacts.emptyDesc}</p>
      </div>
    );
  }

  const handleCopy = async () => {
    await navigator.clipboard.writeText(active.content).catch(() => {});
    setCopied(true);
    setTimeout(() => setCopied(false), 1400);
  };

  return (
    <div className="flex h-full flex-col">
      <div className="flex items-center justify-between gap-2 border-b border-[var(--border-subtle)] bg-[var(--bg-surface)]/70 px-3 py-2">
        <div className="flex min-w-0 items-center gap-1.5 overflow-x-auto">
          {list.map((doc) => (
            <button
              key={doc.id}
              type="button"
              onClick={() => openArtifact(doc.id)}
              className={`shrink-0 rounded-lg px-2 py-1 font-mono text-[11.5px] transition ${
                doc.id === active.id
                  ? "bg-[var(--bg-active)] font-medium text-[var(--accent-text)]"
                  : "text-[var(--text-secondary)] hover:bg-[var(--bg-hover)]"
              }`}
            >
              {doc.title}
            </button>
          ))}
        </div>

        <div className="flex shrink-0 items-center gap-1">
          <button
            type="button"
            onClick={() => setRawView((v) => !v)}
            title={rawView ? t.sidePane.artifacts.renderedPreview : t.sidePane.artifacts.rawMarkdown}
            className="flex h-6 w-6 items-center justify-center rounded-md text-[var(--text-secondary)] transition hover:bg-[var(--bg-hover)] hover:text-[var(--text-primary)]"
          >
            {rawView ? <Eye className="h-3.5 w-3.5" /> : <Code2 className="h-3.5 w-3.5" />}
          </button>
          <button
            type="button"
            onClick={handleCopy}
            title={t.sidePane.artifacts.copyMarkdown}
            className="flex h-6 w-6 items-center justify-center rounded-md text-[var(--text-secondary)] transition hover:bg-[var(--bg-hover)] hover:text-[var(--text-primary)]"
          >
            {copied ? <Check className="h-3.5 w-3.5 text-emerald-400" /> : <Copy className="h-3.5 w-3.5" />}
          </button>
        </div>
      </div>

      {active.requestFeedback && (
        <div className="flex items-center justify-between gap-2 border-b border-[var(--border-subtle)] bg-[var(--accent-soft)]/60 px-3.5 py-2 text-[12px]">
          <span className="text-[var(--text-secondary)]">
            {active.feedbackStatus === "approved"
              ? t.sidePane.artifacts.planApproved
              : t.sidePane.artifacts.reviewBeforeExec}
          </span>
          {active.feedbackStatus === "approved" ? (
            <span className="inline-flex shrink-0 items-center gap-1 font-medium text-emerald-400">
              <CheckCircle2 className="h-3.5 w-3.5" />
              {t.sidePane.artifacts.approved}
            </span>
          ) : (
            <button
              type="button"
              onClick={() => approveArtifactFeedback(active.id)}
              className="shrink-0 rounded-lg bg-[var(--accent)] px-2.5 py-1 text-[11.5px] font-medium text-[var(--accent-fg)] transition hover:opacity-90"
            >
              {t.sidePane.artifacts.proceed}
            </button>
          )}
        </div>
      )}

      <div className="flex-1 overflow-y-auto px-5 py-4">
        {rawView ? (
          <pre className="font-mono text-[12px] leading-relaxed text-[var(--text-secondary)] whitespace-pre-wrap">
            {active.content}
          </pre>
        ) : (
          <MarkdownRenderer content={active.content} />
        )}
      </div>
    </div>
  );
};

const FileTreeNode: React.FC<{ entry: FileEntry; depth: number }> = ({ entry, depth }) => {
  const t = useI18n();
  const expandedDirs = useAppStore((s) => s.expandedDirs);
  const dirCache = useAppStore((s) => s.dirCache);
  const toggleDir = useAppStore((s) => s.toggleDir);
  const openFileInPane = useAppStore((s) => s.openFileInPane);
  const selectedFilePath = useAppStore((s) => s.selectedFilePath);
  const addAttachment = useAppStore((s) => s.addAttachment);

  const isExpanded = !!expandedDirs[entry.path];
  const children = dirCache[entry.path] ?? [];
  const isSelected = selectedFilePath === entry.path;

  return (
    <div>
      <div
        style={{ paddingLeft: `${depth * 14 + 8}px` }}
        onClick={() => {
          if (entry.isDir) {
            void toggleDir(entry.path);
          } else {
            void openFileInPane(entry.path);
          }
        }}
        className={`group flex cursor-pointer items-center justify-between rounded-md py-1 pr-2 text-[12.5px] transition ${
          isSelected
            ? "bg-[var(--bg-active)] font-medium text-[var(--text-primary)]"
            : "text-[var(--text-secondary)] hover:bg-[var(--bg-hover)] hover:text-[var(--text-primary)]"
        }`}
      >
        <div className="flex min-w-0 items-center gap-1.5">
          {entry.isDir ? (
            <>
              {isExpanded ? (
                <ChevronDown className="h-3.5 w-3.5 shrink-0 opacity-60" />
              ) : (
                <ChevronRight className="h-3.5 w-3.5 shrink-0 opacity-60" />
              )}
              {isExpanded ? (
                <FolderOpen className="h-3.5 w-3.5 shrink-0 text-[var(--text-secondary)]" />
              ) : (
                <Folder className="h-3.5 w-3.5 shrink-0 text-[var(--text-muted)]" />
              )}
            </>
          ) : (
            <>
              <span className="w-3.5 shrink-0" />
              <FileCode2 className="h-3.5 w-3.5 shrink-0 opacity-65" />
            </>
          )}
          <span className="truncate">{entry.name}</span>
        </div>

        {!entry.isDir && (
          <button
            type="button"
            title={t.sidePane.files.attachToComposer}
            onClick={(e) => {
              e.stopPropagation();
              addAttachment({
                id: `att-${entry.path}`,
                name: entry.name,
                path: entry.path,
                kind: "file",
              });
            }}
            className="rounded p-0.5 text-[var(--text-muted)] opacity-0 transition group-hover:opacity-100 hover:bg-[var(--bg-subtle)] hover:text-[var(--accent-text)]"
          >
            <AtSign className="h-3 w-3" />
          </button>
        )}
      </div>

      {entry.isDir && isExpanded && (
        <div>
          {children.map((child) => (
            <FileTreeNode key={child.path} entry={child} depth={depth + 1} />
          ))}
        </div>
      )}
    </div>
  );
};

const FilesTab: React.FC = () => {
  const t = useI18n();
  const workspace = useAppStore((s) => s.workspace);
  const dirCache = useAppStore((s) => s.dirCache);
  const refreshWorkspace = useAppStore((s) => s.refreshWorkspace);
  const selectedFilePath = useAppStore((s) => s.selectedFilePath);
  const selectedFileContent = useAppStore((s) => s.selectedFileContent);
  const loadingFile = useAppStore((s) => s.loadingFile);
  const addAttachment = useAppStore((s) => s.addAttachment);

  const rootEntries = dirCache[""] ?? [];

  return (
    <div className="flex h-full flex-col">
      <div className="flex items-center justify-between border-b border-[var(--border-subtle)] bg-[var(--bg-surface)]/70 px-3 py-2">
        <span className="truncate font-mono text-[11.5px] text-[var(--text-secondary)]">
          {workspace.name}/
        </span>
        <button
          type="button"
          onClick={() => void refreshWorkspace()}
          title={t.sidePane.files.refreshTree}
          className="flex h-6 w-6 items-center justify-center rounded-md text-[var(--text-secondary)] transition hover:bg-[var(--bg-hover)] hover:text-[var(--text-primary)]"
        >
          <RefreshCw className="h-3.5 w-3.5" />
        </button>
      </div>

      <div
        className={`overflow-y-auto px-1.5 py-2 ${
          selectedFilePath ? "h-[40%] border-b border-[var(--border-subtle)]" : "flex-1"
        }`}
      >
        {rootEntries.length > 0 ? (
          rootEntries.map((entry) => (
            <FileTreeNode key={entry.path} entry={entry} depth={0} />
          ))
        ) : (
          <div className="px-3 py-4 text-[12px] text-[var(--text-muted)]">
            {t.sidePane.files.emptyDir}
          </div>
        )}
      </div>

      {selectedFilePath && (
        <div className="flex min-h-0 flex-1 flex-col bg-[var(--bg-surface)]/40">
          <div className="flex items-center justify-between border-b border-[var(--border-subtle)] px-3 py-1.5">
            <span className="truncate font-mono text-[11.5px] font-medium text-[var(--text-primary)]">
              {selectedFilePath}
            </span>
            <button
              type="button"
              onClick={() =>
                addAttachment({
                  id: `att-${selectedFilePath}`,
                  name: selectedFilePath.split("/").pop() || selectedFilePath,
                  path: selectedFilePath,
                  kind: "file",
                })
              }
              className="inline-flex shrink-0 items-center gap-1 rounded-md bg-[var(--bg-subtle)] px-2 py-0.5 text-[11px] font-medium text-[var(--accent-text)] transition hover:bg-[var(--bg-active)]"
            >
              <AtSign className="h-3 w-3" />
              {t.sidePane.files.mention}
            </button>
          </div>

          <div className="flex-1 overflow-auto p-3 font-mono text-[11.5px] leading-relaxed">
            {loadingFile ? (
              <div className="flex items-center gap-2 text-[var(--text-muted)]">
                <Loader2 className="h-3.5 w-3.5 animate-spin" />
                {t.sidePane.files.readingFile}
              </div>
            ) : selectedFileContent?.isBinary ? (
              <div className="text-[var(--text-muted)]">
                {t.sidePane.files.binaryNotice(selectedFileContent.size)}
              </div>
            ) : (
              <table className="w-full border-collapse">
                <tbody>
                  {(selectedFileContent?.content ?? "").split("\n").map((line, idx) => (
                    <tr key={idx} className="hover:bg-[var(--bg-hover)]">
                      <td className="w-9 pr-3 text-right align-top text-[var(--text-muted)] select-none opacity-60">
                        {idx + 1}
                      </td>
                      <td className="whitespace-pre text-[var(--text-primary)]">{line}</td>
                    </tr>
                  ))}
                </tbody>
              </table>
            )}
          </div>
        </div>
      )}
    </div>
  );
};

const ChangesTab: React.FC = () => {
  const t = useI18n();
  const activeConversationId = useAppStore((s) => s.activeConversationId);
  const diffsByConversation = useAppStore((s) => s.diffsByConversation);
  const diffs = diffsByConversation[activeConversationId] ?? [];

  if (diffs.length === 0) {
    return (
      <div className="flex h-full flex-col items-center justify-center px-6 text-center text-[var(--text-muted)]">
        <GitCompareArrows className="mb-2.5 h-8 w-8 opacity-40" />
        <p className="text-[13px] font-medium text-[var(--text-secondary)]">
          {t.sidePane.changes.emptyTitle}
        </p>
        <p className="mt-1 text-[12px]">{t.sidePane.changes.emptyDesc}</p>
      </div>
    );
  }

  return (
    <div className="h-full space-y-3 overflow-y-auto p-3">
      {diffs.map((diff) => (
        <div
          key={diff.filePath}
          className="overflow-hidden rounded-xl border border-[var(--border-subtle)] bg-[var(--bg-surface)]"
        >
          <div className="flex items-center justify-between border-b border-[var(--border-subtle)] bg-[var(--bg-elevated)] px-3 py-2">
            <span className="truncate font-mono text-[11.5px] font-medium text-[var(--text-primary)]">
              {diff.filePath}
            </span>
            <span className="shrink-0 font-mono text-[11px]">
              <span className="text-emerald-400">+{diff.additions}</span>{" "}
              <span className="text-rose-400">-{diff.deletions}</span>
            </span>
          </div>
          <div className="overflow-x-auto py-1.5 font-mono text-[11.5px] leading-relaxed">
            <div className="w-max min-w-full">
              {diff.patch.split("\n").map((line, i) => {
                const isAdd = line.startsWith("+") && !line.startsWith("+++");
                const isDel = line.startsWith("-") && !line.startsWith("---");
                const isHunk = line.startsWith("@@");
                return (
                  <div
                    key={i}
                    className={`px-3 whitespace-pre ${
                      isAdd
                        ? "bg-emerald-500/12 text-emerald-300"
                        : isDel
                          ? "bg-rose-500/12 text-rose-300"
                          : isHunk
                            ? "bg-[var(--bg-subtle)]/70 text-[var(--accent-text)]"
                            : "text-[var(--text-secondary)]"
                    }`}
                  >
                    {line || " "}
                  </div>
                );
              })}
            </div>
          </div>
        </div>
      ))}
    </div>
  );
};

const TraceTab: React.FC = () => {
  const t = useI18n();
  const locale = useAppStore((s) => s.locale);
  const activeConversationId = useAppStore((s) => s.activeConversationId);
  const contextBreakdown = useAppStore(
    (s) => s.contextByConversation[activeConversationId] ?? null
  );
  const compactActiveSession = useAppStore((s) => s.compactActiveSession);
  const eventTrace = useAppStore((s) => s.eventTrace);
  const clearEventTrace = useAppStore((s) => s.clearEventTrace);
  const [expandedIdx, setExpandedIdx] = useState<number | null>(0);
  const isZh = locale === "zh-CN";

  return (
    <div className="flex h-full flex-col">
      {/* Live Pinned-Modules Context Monitor */}
      {contextBreakdown && (
        <div className="border-b border-[var(--border-subtle)] bg-[var(--bg-surface)] px-3 py-2.5 text-[11.5px]">
          <div className="flex items-center justify-between gap-2">
            <span className="font-medium text-[var(--text-primary)]">
              {isZh ? "上下文占用" : "Context Budget"}
            </span>
            <div className="flex items-center gap-2">
              <span className="font-mono text-[11px] text-[var(--text-secondary)]">
                {contextBreakdown.totalTokens.toLocaleString()} /{" "}
                {contextBreakdown.contextWindowTokens.toLocaleString()} (
                {Math.round(contextBreakdown.usageRatio * 100)}%)
              </span>
              <button
                type="button"
                onClick={() => void compactActiveSession()}
                className="rounded border border-[var(--border-strong)] px-1.5 py-0.5 text-[10.5px] text-[var(--text-secondary)] transition hover:bg-[var(--bg-hover)] hover:text-[var(--text-primary)]"
              >
                {isZh ? "压缩" : "Compact"}
              </button>
            </div>
          </div>
          <div className="mt-1.5 h-1 w-full overflow-hidden rounded-full bg-[var(--bg-subtle)]">
            <div
              className="h-full rounded-full bg-[var(--text-secondary)] transition-all"
              style={{ width: `${Math.min(100, Math.round(contextBreakdown.usageRatio * 100))}%` }}
            />
          </div>
          <div className="mt-2 grid grid-cols-2 gap-x-3 gap-y-1 font-mono text-[10.5px] text-[var(--text-muted)]">
            <span>
              {isZh ? "原始问题" : "OrigReq"}: {contextBreakdown.originalRequestTokens}
            </span>
            <span>
              {isZh ? "硬性约束" : "Rules"}: {contextBreakdown.hardConstraintsTokens}
            </span>
            <span>
              {isZh ? "当前 Plan" : "Plan"}: {contextBreakdown.currentPlanTokens}
            </span>
            <span>
              {isZh ? "核心 Tools" : "Tools"}: {contextBreakdown.coreToolsTokens}
            </span>
            <span>
              Skills (L{contextBreakdown.skillDisclosureLayer}·{contextBreakdown.skillCount}):{" "}
              {contextBreakdown.skillsTokens}
            </span>
            <span>
              MCP ({contextBreakdown.mcpCount ?? 0}): {contextBreakdown.mcpTokens ?? 0}
            </span>
            <span>
              {isZh ? "中间历史" : "Middle"}: {contextBreakdown.middleHistoryTokens}
              {contextBreakdown.compactedSummaryTokens > 0
                ? ` (+${contextBreakdown.compactedSummaryTokens})`
                : ""}
            </span>
          </div>
        </div>
      )}

      <div className="flex items-center justify-between border-b border-[var(--border-subtle)] bg-[var(--bg-surface)]/70 px-3 py-2">
        <span className="text-[11.5px] text-[var(--text-secondary)]">
          {t.sidePane.trace.title(eventTrace.length)}
        </span>
        <button
          type="button"
          onClick={clearEventTrace}
          className="inline-flex items-center gap-1 rounded px-1.5 py-0.5 text-[11px] text-[var(--text-muted)] transition hover:bg-[var(--bg-hover)] hover:text-[var(--text-primary)]"
        >
          <Trash2 className="h-3 w-3" />
          {t.common.clear}
        </button>
      </div>

      <div className="flex-1 space-y-1.5 overflow-y-auto p-2.5">
        {eventTrace.length === 0 ? (
          <div className="flex h-full flex-col items-center justify-center px-6 text-center text-[var(--text-muted)]">
            <Activity className="mb-2.5 h-7 w-7 opacity-40" />
            <p className="text-[12.5px] font-medium text-[var(--text-secondary)]">
              {t.sidePane.trace.emptyTitle}
            </p>
            <p className="mt-1 text-[11.5px]">{t.sidePane.trace.emptyDesc}</p>
          </div>
        ) : (
          eventTrace.map((ev, idx) => {
            const open = expandedIdx === idx;
            const time = new Date(ev.timestamp).toLocaleTimeString([], {
              hour12: false,
              hour: "2-digit",
              minute: "2-digit",
              second: "2-digit",
            });
            return (
              <div
                key={`${ev.timestamp}-${idx}`}
                className="overflow-hidden rounded-lg border border-[var(--border-subtle)] bg-[var(--bg-surface)]"
              >
                <button
                  type="button"
                  onClick={() => setExpandedIdx(open ? null : idx)}
                  className="flex w-full items-center justify-between px-2.5 py-1.5 text-left text-[11.5px] hover:bg-[var(--bg-hover)]"
                >
                  <span className="font-mono font-medium text-[var(--accent-text)]">
                    {ev.type}
                  </span>
                  <span className="font-mono text-[10.5px] text-[var(--text-muted)]">
                    {time}
                  </span>
                </button>
                {open && (
                  <pre className="overflow-x-auto border-t border-[var(--border-subtle)] bg-[var(--bg-app)] p-2 font-mono text-[10.5px] whitespace-pre-wrap break-all text-[var(--text-secondary)]">
                    {JSON.stringify(ev, null, 2)}
                  </pre>
                )}
              </div>
            );
          })
        )}
      </div>
    </div>
  );
};

export const SidePane: React.FC = () => {
  const t = useI18n();
  const sidePaneOpen = useAppStore((s) => s.sidePaneOpen);
  const sidePaneWidth = useAppStore((s) => s.sidePaneWidth);
  const sidePaneTab = useAppStore((s) => s.sidePaneTab);
  const setSidePaneTab = useAppStore((s) => s.setSidePaneTab);
  const setSidePaneOpen = useAppStore((s) => s.setSidePaneOpen);
  const activeConversationId = useAppStore((s) => s.activeConversationId);
  const subagentsById = useAppStore((s) => s.subagentsById);
  const paneTabsRef = useHorizontalWheelScroll();

  const runningSubCount = Object.values(subagentsById).filter(
    (s) => s.parentConversationId === activeConversationId && s.status === "running"
  ).length;

  if (!sidePaneOpen) return null;

  return (
    <aside
      style={{ width: sidePaneWidth }}
      className="flex h-full shrink-0 flex-col border-l border-[var(--border-subtle)] bg-[var(--bg-app)]"
    >
      <div
        data-tauri-drag-region
        className="flex h-11 shrink-0 items-center justify-between border-b border-[var(--border-subtle)] bg-[var(--bg-surface)] px-2"
      >
        <div
          ref={paneTabsRef}
          className="no-drag flex items-center gap-0.5 overflow-x-auto rounded-lg bg-[var(--bg-app)] p-0.5 [scrollbar-width:none] [&::-webkit-scrollbar]:hidden"
        >
          {TAB_ORDER.map((id) => {
            const Icon = TAB_ICONS[id];
            const active = sidePaneTab === id;
            return (
              <button
                key={id}
                type="button"
                onClick={() => setSidePaneTab(id)}
                className={`inline-flex shrink-0 items-center gap-1.5 rounded-md px-2 py-1 text-[11.5px] font-medium transition ${
                  active
                    ? "bg-[var(--bg-elevated)] text-[var(--text-primary)] shadow-xs"
                    : "text-[var(--text-muted)] hover:text-[var(--text-primary)]"
                }`}
              >
                {id === "subagents" && runningSubCount > 0 ? (
                  <span className="h-1.5 w-1.5 animate-pulse rounded-full bg-emerald-400" />
                ) : (
                  <Icon className="h-3.5 w-3.5" />
                )}
                <span>{t.sidePane.tabs[id]}</span>
              </button>
            );
          })}
        </div>

        <button
          type="button"
          onClick={() => setSidePaneOpen(false)}
          title={t.sidePane.closePane}
          aria-label={t.sidePane.closePane}
          className="flex h-7 w-7 shrink-0 items-center justify-center rounded-lg text-[var(--text-muted)] transition hover:bg-[var(--bg-hover)] hover:text-[var(--text-primary)]"
        >
          <X className="h-3.5 w-3.5" />
        </button>
      </div>

      <div className="min-h-0 flex-1">
        {sidePaneTab === "subagents" && <SubagentsTab />}
        {sidePaneTab === "browser" && <BrowserPane />}
        {sidePaneTab === "artifacts" && <ArtifactsTab />}
        {sidePaneTab === "files" && <FilesTab />}
        {sidePaneTab === "changes" && <ChangesTab />}
        {sidePaneTab === "trace" && <TraceTab />}
      </div>
    </aside>
  );
};
