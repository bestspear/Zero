import { compactionPercent, computeCompactionTriggerTokens, formatContextTokens } from "../../shared/compaction";
import { hasUnresolvedPlan } from "../../shared/planning";
import React, { useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState } from "react";
import {
  Activity,
  AlertTriangle,
  AtSign,
  CheckCircle2,
  ChevronDown,
  ChevronRight,
  Eye,
  FileCode2,
  Folder,
  FolderOpen,
  GitBranch,
  GitCompareArrows,
  Globe,
  Loader2,
  Maximize2,
  Package,
  PanelRightClose,
  Plug,
  Plus,
  RefreshCw,
  Search,
  SlidersHorizontal,
  Square,
  Terminal,
  Trash2,
  X,
} from "lucide-react";
import { parseFilePathRef } from "../utils/filePathDetector";
import { usePreviewSearch } from "../store/usePreviewSearch";
import { browserBridge } from "../services/desktopBridge";
import {
  commandHistory,
  conversationCommands,
  conversationSubagents,
  isSubagentWaitingApproval,
  resolveRootConversationId,
} from "../store/conversationActivity";
import { fileIssue, fileIssueLabel, HistoryFileChecks, useCurrentSessionFiles } from "../store/useSessionFiles";
import { InterruptedText, ModelRetryNotice } from "./timeline/ModelRetryNotice";
import { useAppStore, useI18n } from "../store/useAppStore";
import type {
  FileEntry,
  SidePaneTab,
  SidePaneTabItem,
  SubagentViewState,
} from "../types/agent";
import { BrowserPane } from "./BrowserPane";
import { ArtifactsTab } from "./SessionFiles";
import { isImageFilePath } from "./AttachmentThumbnail";
import { PinnedGoalDock } from "./PinnedGoalDock";
import { PreviewSidePane } from "./PreviewSidePane";
import { AssistantBlockRenderer, timelineMessage } from "./TimelineBlocks";

const TAB_ICONS: Record<SidePaneTab, React.FC<{ className?: string }>> = {
  preview: Eye,
  commands: Terminal,
  subagents: GitBranch,
  changes: GitCompareArrows,
  browser: Globe,
  files: Folder,
  artifacts: Package,
  trace: Activity,
};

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

const traceEventIds = new WeakMap<object, number>();
let nextTraceEventUid = 1;
function getTraceEventKey(ev: object): string {
  let id = traceEventIds.get(ev);
  if (!id) {
    id = nextTraceEventUid++;
    traceEventIds.set(ev, id);
  }
  return `trace-${id}`;
}

const SubagentsTab: React.FC<{ tabSubagentId?: string }> = ({ tabSubagentId }) => {
  const locale = useAppStore((s) => s.locale);
  const isZh = locale === "zh-CN";
  const activeConversationId = useAppStore((s) => s.activeConversationId);
  const subagentsById = useAppStore((s) => s.subagentsById);
  const activeSubagentId = useAppStore((s) => s.activeSubagentId);
  const openSubagentInSidePane = useAppStore((s) => s.openSubagentInSidePane);
  const stopSubagent = useAppStore((s) => s.stopSubagent);
  const loadSubagentsForConversation = useAppStore((s) => s.loadSubagentsForConversation);

  const [showConfig, setShowConfig] = useState(false);
  const [nowTick, setNowTick] = useState(() => Date.now());
  const subTabsRef = useHorizontalWheelScroll();
  const scrollRef = useRef<HTMLDivElement>(null);
  const bottomRef = useRef<HTMLDivElement>(null);
  const isPinnedRef = useRef(true);
  const prevScrollTopRef = useRef(0);

  const subagents = useMemo(
    () => conversationSubagents(activeConversationId, subagentsById),
    [subagentsById, activeConversationId]
  );

  const preferredSubagentId = tabSubagentId || activeSubagentId;
  const activeSub =
    subagents.find((s) => s.id === preferredSubagentId) ??
    subagents[0] ??
    null;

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
  const activeMsg = activeSub?.messages[0] && timelineMessage(activeSub.messages[0]);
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
    isPinnedRef.current = true;
    el.scrollTop = el.scrollHeight;
    prevScrollTopRef.current = el.scrollTop;
    const raf = requestAnimationFrame(() => {
      if (scrollRef.current && isPinnedRef.current) {
        scrollRef.current.scrollTop = scrollRef.current.scrollHeight;
        prevScrollTopRef.current = scrollRef.current.scrollTop;
      }
    });
    const timer = setTimeout(() => {
      if (scrollRef.current && isPinnedRef.current) {
        scrollRef.current.scrollTop = scrollRef.current.scrollHeight;
        prevScrollTopRef.current = scrollRef.current.scrollTop;
      }
    }, 60);
    return () => {
      cancelAnimationFrame(raf);
      clearTimeout(timer);
    };
  }, [activeSub?.id, activeConversationId]);

  // Keep the terminal error in view too, unless the user scrolled up.
  useEffect(() => {
    const el = scrollRef.current;
    if (!el || !isPinnedRef.current) return;
    el.scrollTop = el.scrollHeight;
    prevScrollTopRef.current = el.scrollTop;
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

  const statusMeta = (sub: SubagentViewState) => {
    if (sub.status === "running" && isSubagentWaitingApproval(sub)) {
      return {
        dot: "bg-amber-400 animate-pulse",
        label: isZh ? "待审批" : "Needs approval",
        badge: "bg-amber-500/15 text-amber-400",
      };
    }
    if (sub.status === "running") {
      return {
        dot: "bg-emerald-400 animate-pulse",
        label: isZh ? "运行中" : "Running",
        badge: "bg-emerald-500/15 text-emerald-400",
      };
    }
    if (sub.status === "completed") {
      return {
        dot: "bg-emerald-400",
        label: isZh ? "已完成" : "Completed",
        badge: "bg-[var(--bg-subtle)] text-[var(--text-secondary)]",
      };
    }
    if (sub.status === "failed") {
      return {
        dot: "bg-rose-400",
        label: isZh ? "失败" : "Failed",
        badge: "bg-rose-500/15 text-rose-400",
      };
    }
    return {
      dot: "bg-amber-400",
      label: sub.status === "interrupted"
        ? isZh ? "已中断" : "Interrupted"
        : isZh ? "已停止" : "Stopped",
      badge: "bg-amber-500/15 text-amber-400",
    };
  };

  return (
    <div className="flex h-full flex-col" data-subagent-detail={activeSub?.id} data-status={activeSub?.status}>
      {/* Subagent Switcher Strip (vertical mouse wheel scrolls horizontally) */}
      <div
        ref={subTabsRef}
        className="flex items-center gap-1 overflow-x-auto border-b border-[var(--border-subtle)] bg-[var(--bg-surface)]/80 px-2.5 py-2 [scrollbar-width:none] [&::-webkit-scrollbar]:hidden"
      >
        {subagents.map((sub) => {
          const selected = sub.id === activeSub?.id;
          const sm = statusMeta(sub);
          const endTime = sub.status === "running" ? nowTick : sub.updatedAt;
          return (
            <button
              key={sub.id}
              type="button"
              onClick={() => openSubagentInSidePane(sub.id)}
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
                    statusMeta(activeSub).badge
                  }`}
                >
                  {statusMeta(activeSub).label}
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
                    key={activeSub.id}
                    title={`${isZh ? "停止" : "Stop"} ${activeSub.title}`}
                    aria-label={`${isZh ? "停止" : "Stop"} ${activeSub.title}`}
                    onClick={() => void stopSubagent(activeSub.id)}
                    className="flex h-6 w-6 items-center justify-center rounded-md bg-[var(--text-primary)] text-[var(--accent-fg)] transition hover:opacity-85"
                  >
                    <Square className="h-2.5 w-2.5 fill-current" />
                  </button>
                )}
              </div>
            </div>

            {activeSub.liveRetry && activeSub.status === "running" && (
              <ModelRetryNotice retry={activeSub.liveRetry} />
            )}
            {activeSub.liveFocus && !activeSub.liveRetry && activeSub.status === "running" && !isSubagentWaitingApproval(activeSub) && (
              <div className="mt-1.5 flex items-center gap-1.5 text-[11.5px] text-[var(--text-secondary)]">
                <Loader2 className="h-3 w-3 shrink-0 animate-spin text-[var(--text-muted)]" />
                <span className="truncate">{activeSub.liveFocus}</span>
              </div>
            )}

            {showConfig && (
              <div className="mt-2 max-h-36 space-y-1.5 overflow-auto rounded-lg border border-[var(--border-subtle)] bg-[var(--bg-app)] p-2.5 text-[11px] [overflow-wrap:anywhere] text-[var(--text-secondary)]">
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
            onWheel={(e) => {
              if (e.deltaY < 0) isPinnedRef.current = false;
            }}
            onScroll={() => {
              const el = scrollRef.current;
              if (!el) return;
              const dist = el.scrollHeight - el.scrollTop - el.clientHeight;
              if (dist <= 2) {
                isPinnedRef.current = true;
              } else if (el.scrollTop < prevScrollTopRef.current - 4) {
                isPinnedRef.current = false;
              } else if (dist < 48) {
                isPinnedRef.current = true;
              }
              prevScrollTopRef.current = el.scrollTop;
            }}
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
                      isRunning={activeSub.status === "running" && activeMsg.status === "streaming"}
                    />
                  ))
                ) : activeSub.liveRetry || activeMsg?.interruptedText || activeSub.status === "failed" || activeSub.status === "interrupted" ? null : activeSub.status === "running" ? (
                  <div className="flex items-center gap-2 py-2 text-[12px] text-[var(--text-muted)]">
                    <Loader2 className="h-3.5 w-3.5 animate-spin" />
                    <span>{isZh ? "子 Agent 正在启动推理..." : "Subagent starting..."}</span>
                  </div>
                ) : (
                  <div className="py-2 text-[12px] text-[var(--text-muted)]">
                    {isZh ? "暂无输出内容。" : "No output recorded."}
                  </div>
                )}

                {activeMsg?.interruptedText && (activeSub.status === "failed" || activeSub.status === "cancelled") && (
                  <InterruptedText text={activeMsg.interruptedText} />
                )}
                {activeSub.status === "failed" && (
                  <div role="alert" className="mt-2 rounded-lg border border-rose-500/30 bg-rose-500/10 px-3 py-2 text-[12px] whitespace-pre-wrap text-rose-700 [overflow-wrap:anywhere] dark:text-rose-300">
                    {activeMsg?.errorMessage || (isZh ? "子 Agent 执行失败" : "Subagent failed")}
                  </div>
                )}
                {activeSub.status === "interrupted" && (
                  <div className="mt-2 rounded-lg bg-amber-500/10 px-3 py-2 text-[12px] text-amber-700 dark:text-amber-300">
                    {isZh ? "应用退出时子 Agent 的执行中断了。重试前请先核对已有进度。" : "The app closed while this subagent was running. Check its progress before retrying."}
                  </div>
                )}
              </div>
            </div>

            <div ref={bottomRef} />
          </div>

          {hasUnresolvedPlan(activeSub.plan) && (
            <div className="shrink-0 border-t border-[var(--border-subtle)] bg-[var(--bg-surface)]/70 p-2.5">
              <PinnedGoalDock
                key={activeSub.id}
                steps={activeSub.plan}
                isZh={isZh}
                isRunning={activeSub.status === "running" && !isSubagentWaitingApproval(activeSub)}
                waitingApproval={isSubagentWaitingApproval(activeSub)}
                compact
              />
            </div>
          )}
        </>
      )}
    </div>
  );
};

function DirectoryStatus({ path }: { path: string }) {
  const error = useAppStore((s) =>
    Object.hasOwn(s.directoryErrors, path) ? s.directoryErrors[path] : undefined
  );
  const entries = useAppStore((s) => Object.hasOwn(s.dirCache, path) ? s.dirCache[path] : undefined);
  const loadDir = useAppStore((s) => s.loadDir);
  const zh = useAppStore((s) => s.locale === "zh-CN");
  const t = useI18n();
  const reason = error && fileIssue(error);
  return (
    <div className="flex items-center gap-2 px-3 py-3 text-xs text-[var(--text-muted)]">
      {reason ? (
        <>
          <span role="alert">
            {reason === "missing"
              ? zh
                ? "目录不存在或已移走"
                : "Folder no longer exists"
              : reason === "denied" || reason === "outside"
                ? fileIssueLabel(reason, zh)
                : zh
                  ? "无法读取目录"
                  : "Unable to read folder"}
          </span>
          <button
            type="button"
            onClick={() => void loadDir(path)}
            className="shrink-0 rounded bg-[var(--bg-subtle)] px-2 py-1 hover:bg-[var(--bg-hover)]"
          >
            {zh ? "重试" : "Retry"}
          </button>
        </>
      ) : entries ? (
        t.sidePane.files.emptyDir
      ) : zh ? (
        "正在读取目录…"
      ) : (
        "Loading folder…"
      )}
    </div>
  );
}

const FileTreeNode: React.FC<{ entry: FileEntry; ancestors: string[] }> = ({ entry, ancestors }) => {
  const t = useI18n();
  const expandedDirs = useAppStore((s) => s.expandedDirs);
  const dirCache = useAppStore((s) => s.dirCache);
  const toggleDir = useAppStore((s) => s.toggleDir);
  const openFilePreview = useAppStore((s) => s.openFilePreview);
  const root = useAppStore((s) => s.workspace.path);
  const addAttachment = useAppStore((s) => s.addAttachment);

  const zh = useAppStore((s) => s.locale === "zh-CN");
  // A folder link can resolve to one of its parents. Stop only this branch,
  // leaving normal links and the same folder in other branches usable.
  const cycle = entry.isDir && ancestors.includes(entry.path);
  const isExpanded = !cycle && expandedDirs[entry.path] === true;
  const children = Object.hasOwn(dirCache, entry.path) ? dirCache[entry.path] : [];

  const attach = async () => {
    const { activeConversationId } = useAppStore.getState();
    const checked = await window.zeroDesktop?.workspace.checkFiles(root, [entry.path]).catch(() => []);
    if (useAppStore.getState().activeConversationId !== activeConversationId) return;
    if (checked?.[0]?.status !== "ready") {
      openFilePreview({ path: entry.path, workspacePath: root });
      return;
    }
    addAttachment(
      {
        id: "att-" + entry.path,
        name: entry.name,
        path: entry.path,
        kind: isImageFilePath(entry.path) ? "image" : "file",
      },
      activeConversationId
    );
  };

  return (
    <div>
      <div
        style={{ paddingLeft: `${ancestors.length * 14 + 8}px` }}
        className="group flex items-center justify-between rounded-md py-1 pr-2 text-[12.5px] text-[var(--text-secondary)] transition hover:bg-[var(--bg-hover)] hover:text-[var(--text-primary)]"
      >
        <button
          type="button"
          title={entry.path}
          disabled={cycle}
          aria-expanded={entry.isDir ? isExpanded : undefined}
          onClick={() =>
            entry.isDir
              ? void toggleDir(entry.path)
              : openFilePreview({ path: entry.path, workspacePath: root })
          }
          className="flex min-w-0 flex-1 items-center text-left"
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
            {cycle && <span className="shrink-0 text-[11px] text-[var(--text-muted)]">
              {zh ? "循环链接" : "Circular link"}
            </span>}
          </div>
        </button>

        {!entry.isDir && (
          <button
            type="button"
            title={t.sidePane.files.attachToComposer}
            onClick={attach}
            className="rounded p-0.5 text-[var(--text-muted)] opacity-0 transition group-hover:opacity-100 hover:bg-[var(--bg-subtle)] hover:text-[var(--accent-text)]"
          >
            <AtSign className="h-3 w-3" />
          </button>
        )}
      </div>

      {entry.isDir && isExpanded && (
        <div>
          {!children.length && <DirectoryStatus path={entry.path} />}
          {children.map((child) => (
            <FileTreeNode key={child.path} entry={child} ancestors={[...ancestors, entry.path]} />
          ))}
        </div>
      )}
    </div>
  );
};

const FilesTab: React.FC = () => {
  const t = useI18n();
  const workspace = useAppStore((s) => s.workspace);
  const entries = useAppStore((s) => s.dirCache[""]);
  const refresh = useAppStore((s) => s.refreshWorkspace);
  useEffect(() => {
    void refresh();
  }, [workspace.path, refresh]);

  return (
    <section aria-label={t.sidePane.tabs.files} className="flex h-full min-h-0 flex-col">
      <div className="flex items-center justify-between gap-2 border-b border-[var(--border-subtle)] bg-[var(--bg-surface)]/70 px-3 py-2">
        <span
          title={workspace.path}
          className="truncate font-mono text-[11.5px] text-[var(--text-secondary)]"
        >
          {workspace.name}/
        </span>
        <button
          type="button"
          onClick={() => void refresh()}
          title={t.sidePane.files.refreshTree}
          className="flex h-6 w-6 shrink-0 items-center justify-center rounded-md text-[var(--text-secondary)] transition hover:bg-[var(--bg-hover)] hover:text-[var(--text-primary)]"
        >
          <RefreshCw className="h-3.5 w-3.5" />
        </button>
      </div>
      <div className="min-h-0 flex-1 overflow-y-auto px-1.5 py-2">
        {entries?.length ? (
          entries.map((entry) => <FileTreeNode key={entry.path} entry={entry} ancestors={[]} />)
        ) : (
          <DirectoryStatus path="" />
        )}
      </div>
    </section>
  );
};

const ChangesTab: React.FC = () => {
  const t = useI18n();
  const locale = useAppStore((s) => s.locale);
  const isZh = locale === "zh-CN";
  const activeConversationId = useAppStore((s) => s.activeConversationId);
  const diffsByConversation = useAppStore((s) => s.diffsByConversation);
  const activeChangePath = useAppStore((s) => s.activeChangePath);
  const openFilePreview = useAppStore((s) => s.openFilePreview);
  const diffs = diffsByConversation[activeConversationId] ?? [];
  const cardRefs = useRef<Record<string, HTMLDivElement | null>>({});

  useEffect(() => {
    if (!activeChangePath) return;
    const node = cardRefs.current[activeChangePath];
    if (node) {
      node.scrollIntoView({ behavior: "smooth", block: "start" });
    }
  }, [activeChangePath, diffs.length]);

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
      {diffs.map((diff) => {
        const focused = activeChangePath === diff.filePath;
        return (
          <div
            key={diff.filePath}
            ref={(el) => {
              cardRefs.current[diff.filePath] = el;
            }}
            className={`overflow-hidden rounded-xl border bg-[var(--bg-surface)] ${
              focused ? "border-[var(--border-focus)]" : "border-[var(--border-subtle)]"
            }`}
          >
          <div className="flex items-center justify-between gap-2 border-b border-[var(--border-subtle)] bg-[var(--bg-elevated)] px-3 py-2">
            <button
              type="button"
              onClick={() => openFilePreview({ path: diff.filePath })}
              title={isZh ? "在右侧独立预览窗口打开完整文件" : "Open full file in independent preview tab"}
              className="min-w-0 truncate text-left font-mono text-[11.5px] font-medium text-[var(--text-primary)] hover:underline"
            >
              {diff.filePath}
            </button>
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
                        ? "bg-emerald-500/12 text-emerald-700 dark:text-emerald-300"
                        : isDel
                          ? "bg-rose-500/12 text-rose-700 dark:text-rose-300"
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
        );
      })}
    </div>
  );
};

const CommandsTab: React.FC = () => {
  const locale = useAppStore((s) => s.locale);
  const isZh = locale === "zh-CN";
  const activeConversationId = useAppStore((s) => s.activeConversationId);
  const conversations = useAppStore((s) => s.conversations);
  const runningTasks = useAppStore((s) => s.runningTasks);
  const subagentsById = useAppStore((s) => s.subagentsById);
  const activeCommandTaskId = useAppStore((s) => s.activeCommandTaskId);
  const openCommandInSidePane = useAppStore((s) => s.openCommandInSidePane);
  const cancelTask = useAppStore((s) => s.cancelTask);
  const refreshRunningTasks = useAppStore((s) => s.refreshRunningTasks);

  const [nowTick, setNowTick] = useState(() => Date.now());
  const [expandedRecentId, setExpandedRecentId] = useState<string | null>(null);
  const cmdTabsRef = useHorizontalWheelScroll();

  const activeCommands = useMemo(
    () => conversationCommands(activeConversationId, runningTasks, subagentsById),
    [activeConversationId, runningTasks, subagentsById]
  );

  const selectedTask =
    activeCommands.find((t) => t.id === activeCommandTaskId) ?? activeCommands[0] ?? null;

  // Poll live stdout/stderr tail & idleMs while at least one command is running
  useEffect(() => {
    if (activeCommands.length === 0) return;
    setNowTick(Date.now());
    void refreshRunningTasks();
    const tickId = setInterval(() => setNowTick(Date.now()), 1000);
    const pollId = setInterval(() => void refreshRunningTasks(), 1500);
    return () => {
      clearInterval(tickId);
      clearInterval(pollId);
    };
  }, [activeCommands.length, refreshRunningTasks]);

  const recentCommandBlocks = useMemo(() => {
    const conv = conversations.find((c) => c.id === activeConversationId);
    return commandHistory(conv, activeCommands).slice(0, 30);
  }, [conversations, activeConversationId, activeCommands]);

  const live = selectedTask?.liveState ?? {};
  const stdoutTail = typeof live.stdoutTail === "string" ? live.stdoutTail : "";
  const stderrTail = typeof live.stderrTail === "string" ? live.stderrTail : "";
  const cwdStr = typeof live.cwd === "string" ? live.cwd : "";
  const cmdStr = typeof live.command === "string" ? live.command : selectedTask?.label || "";
  const pidNum = typeof live.pid === "number" ? live.pid : null;
  const idleMs = typeof live.idleMs === "number" ? live.idleMs : null;

  return (
    <div className="flex h-full min-w-0 flex-col">
      {/* Multi-command horizontal switcher when commands are actively running */}
      {activeCommands.length > 0 && (
        <div className="flex items-center justify-between gap-1.5 border-b border-[var(--border-subtle)] bg-[var(--bg-surface)]/80 px-2.5 py-2">
          <div
            ref={cmdTabsRef}
            className="flex min-w-0 flex-1 items-center gap-1 overflow-x-auto [scrollbar-width:none] [&::-webkit-scrollbar]:hidden"
          >
            {activeCommands.map((task) => {
              const selected = task.id === selectedTask?.id;
              return (
                <button
                  key={task.id}
                  type="button"
                  onClick={() => openCommandInSidePane(task.id)}
                  className={`inline-flex max-w-[190px] shrink-0 items-center gap-1.5 rounded-lg border px-2 py-1 text-[11.5px] transition ${
                    selected
                      ? "border-[var(--border-focus)] bg-[var(--bg-active)] font-medium text-[var(--text-primary)]"
                      : "border-[var(--border-subtle)] bg-[var(--bg-elevated)] text-[var(--text-secondary)] hover:bg-[var(--bg-hover)]"
                  }`}
                >
                  <span className="h-1.5 w-1.5 shrink-0 animate-pulse rounded-full bg-emerald-400" />
                  <span className="shrink-0 font-mono text-[10px] text-[var(--text-muted)]">
                    {task.kind === "mcp" ? "MCP" : "CMD"}
                  </span>
                  <span className="truncate font-mono">{task.label}</span>
                  <span className="shrink-0 font-mono text-[10px] text-[var(--text-muted)]">
                    {formatSubElapsed(task.startedAt, nowTick)}
                  </span>
                </button>
              );
            })}
          </div>
          {activeCommands.length > 1 && (
            <button
              type="button"
              onClick={() => {
                for (const t of activeCommands) void cancelTask(t.id);
              }}
              title={isZh ? "全部停止" : "Stop all"}
              aria-label={isZh ? "全部停止" : "Stop all"}
              className="flex h-6 w-6 shrink-0 items-center justify-center rounded-md border border-[var(--border-subtle)] text-[var(--text-muted)] transition hover:border-rose-500/30 hover:bg-rose-500/15 hover:text-rose-400"
            >
              <Square className="h-2.5 w-2.5 fill-current" />
            </button>
          )}
        </div>
      )}

      <div className="min-w-0 flex-1 space-y-3 overflow-x-hidden overflow-y-auto p-3">
        {/* Selected Live Running Command Inspector */}
        {selectedTask ? (
          <div className="overflow-hidden rounded-xl border border-[var(--border-strong)] bg-[var(--bg-surface)]">
            <div className="flex items-center justify-between gap-2 border-b border-[var(--border-subtle)] bg-[var(--bg-elevated)] px-3 py-2">
              <div className="flex min-w-0 items-center gap-2">
                {selectedTask.kind === "mcp" ? (
                  <Plug className="h-3.5 w-3.5 shrink-0 text-emerald-400" />
                ) : (
                  <Terminal className="h-3.5 w-3.5 shrink-0 text-emerald-400" />
                )}
                <span className="truncate text-[12px] font-semibold text-[var(--text-primary)]">
                  {selectedTask.kind === "mcp"
                    ? isZh
                      ? "运行中 MCP 调用"
                      : "Running MCP Call"
                    : isZh
                      ? "运行中命令"
                      : "Running Command"}
                </span>
                <span className="shrink-0 rounded-full bg-emerald-500/15 px-2 py-0.5 font-mono text-[10px] text-emerald-400">
                  {formatSubElapsed(selectedTask.startedAt, nowTick)}
                </span>
              </div>
              <button
                type="button"
                key={selectedTask.id}
                title={`${isZh ? "停止" : "Stop"} ${selectedTask.label}`}
                aria-label={`${isZh ? "停止" : "Stop"} ${selectedTask.label}`}
                onClick={() => void cancelTask(selectedTask.id)}
                className="flex h-6 w-6 shrink-0 items-center justify-center rounded-md bg-[var(--text-primary)] text-[var(--accent-fg)] transition hover:opacity-85"
              >
                <Square className="h-2.5 w-2.5 fill-current" />
              </button>
            </div>

            <div className="space-y-2.5 p-3 text-[11.5px]">
              <pre className="max-h-28 overflow-auto rounded-lg border border-[var(--border-subtle)] bg-[var(--bg-app)] p-2.5 font-mono text-[11px] whitespace-pre-wrap break-all text-[var(--text-primary)]">
                {cmdStr}
              </pre>

              <div className="flex flex-wrap items-center gap-x-3 gap-y-1 font-mono text-[10.5px] text-[var(--text-muted)]">
                <span>ID: {selectedTask.id}</span>
                {pidNum !== null && <span>PID: {pidNum}</span>}
                {idleMs !== null && (
                  <span>
                    {isZh ? "静默" : "Idle"}: {Math.floor(idleMs / 1000)}s
                  </span>
                )}
                {cwdStr && <span className="truncate">CWD: {cwdStr}</span>}
              </div>

              {stdoutTail && (
                <div>
                  <div className="mb-1 text-[10px] font-semibold uppercase tracking-wider text-[var(--text-muted)]">
                    stdout
                  </div>
                  <pre className="max-h-52 overflow-auto rounded-lg border border-[var(--border-subtle)] bg-[var(--bg-app)] p-2.5 font-mono text-[11px] leading-relaxed whitespace-pre-wrap break-words text-[var(--text-primary)]">
                    {stdoutTail}
                  </pre>
                </div>
              )}

              {stderrTail && (
                <div>
                  <div className="mb-1 text-[10px] font-semibold uppercase tracking-wider text-rose-600 dark:text-rose-400">
                    stderr
                  </div>
                  <pre className="max-h-36 overflow-auto rounded-lg border border-rose-500/25 bg-rose-500/[0.06] p-2.5 font-mono text-[11px] leading-relaxed whitespace-pre-wrap break-words text-rose-700 dark:text-rose-300">
                    {stderrTail}
                  </pre>
                </div>
              )}

              {!stdoutTail && !stderrTail && (
                <div className="flex items-center gap-2 rounded-lg border border-[var(--border-subtle)] bg-[var(--bg-app)] px-2.5 py-2 text-[11px] text-[var(--text-muted)]">
                  <Loader2 className="h-3 w-3 animate-spin" />
                  <span>{isZh ? "等待命令输出..." : "Waiting for output..."}</span>
                </div>
              )}
            </div>
          </div>
        ) : (
          <div className="rounded-xl border border-[var(--border-subtle)] bg-[var(--bg-surface)] px-4 py-5 text-center text-[var(--text-muted)]">
            <Terminal className="mx-auto mb-2 h-6 w-6 opacity-40" />
            <p className="text-[12.5px] font-medium text-[var(--text-secondary)]">
              {isZh ? "当前无正在运行的命令" : "No commands running right now"}
            </p>
            <p className="mt-1 text-[11px]">
              {isZh
                ? "支持并发执行多个命令与 MCP 调用，运行时会在此实时展示输出与状态。"
                : "Concurrent commands and MCP calls stream their live output here."}
            </p>
          </div>
        )}

        {/* Recent Executed Commands History */}
        {recentCommandBlocks.length > 0 && (
          <div>
            <div className="mb-1.5 px-0.5 text-[11px] font-medium text-[var(--text-muted)]">
              {isZh
                ? `本会话最近记录（${recentCommandBlocks.length}）`
                : `Recent in this session (${recentCommandBlocks.length})`}
            </div>
            <div className="space-y-1.5">
              {recentCommandBlocks.map((blk) => {
                const open = expandedRecentId === blk.id;
                const label =
                  typeof blk.input?.command === "string"
                    ? blk.input.command
                    : blk.summary || blk.name;
                return (
                  <div
                    key={blk.id}
                    className="overflow-hidden rounded-lg border border-[var(--border-subtle)] bg-[var(--bg-surface)]"
                  >
                    <button
                      type="button"
                      onClick={() => setExpandedRecentId(open ? null : blk.id)}
                      className="flex w-full min-w-0 items-center justify-between gap-2 px-2.5 py-1.5 text-left transition hover:bg-[var(--bg-hover)]"
                    >
                      <div className="flex min-w-0 flex-1 items-center gap-1.5">
                        <span
                          className={`h-1.5 w-1.5 shrink-0 rounded-full ${
                            blk.status === "success" ? "bg-emerald-400/70" :
                              blk.status === "cancelled" ? "bg-amber-400" : "bg-rose-400"
                          }`}
                        />
                        <span className="min-w-0 truncate font-mono text-[11px] text-[var(--text-primary)]">
                          {label}
                        </span>
                      </div>
                      <div className="flex shrink-0 items-center gap-1.5 font-mono text-[10px] text-[var(--text-muted)]">
                        {typeof blk.durationMs === "number" && (
                          <span>
                            {blk.durationMs >= 1000
                              ? `${(blk.durationMs / 1000).toFixed(1)}s`
                              : `${blk.durationMs}ms`}
                          </span>
                        )}
                        {open ? (
                          <ChevronDown className="h-3 w-3" />
                        ) : (
                          <ChevronRight className="h-3 w-3" />
                        )}
                      </div>
                    </button>
                    {open && (
                      <div className="space-y-1.5 border-t border-[var(--border-subtle)] bg-[var(--bg-app)] p-2.5">
                        <pre className="max-h-44 overflow-auto font-mono text-[11px] whitespace-pre-wrap break-words text-[var(--text-secondary)]">
                          {blk.output || JSON.stringify(blk.input, null, 2)}
                        </pre>
                      </div>
                    )}
                  </div>
                );
              })}
            </div>
          </div>
        )}
      </div>
    </div>
  );
};

const TraceTab: React.FC = () => {
  const t = useI18n();
  const locale = useAppStore((s) => s.locale);
  const activeConversationId = useAppStore((s) => s.activeConversationId);
  const activeConvStatus = useAppStore(
    (s) => s.conversations.find((c) => c.id === s.activeConversationId)?.status ?? "idle"
  );
  const contextBreakdown = useAppStore(
    (s) => s.contextByConversation[activeConversationId] ?? null
  );
  const compactActiveSession = useAppStore((s) => s.compactActiveSession);
  const eventTrace = useAppStore((s) => s.eventTrace);
  const clearEventTrace = useAppStore((s) => s.clearEventTrace);
  const [expandedKey, setExpandedKey] = useState<string | null>(null);
  const isZh = locale === "zh-CN";
  const isBusy = activeConvStatus !== "idle";
  const threshold = contextBreakdown?.compactionThreshold;
  const pct = threshold === undefined ? 0 : compactionPercent(threshold);
  const trigger = contextBreakdown && threshold !== undefined
    ? contextBreakdown.compactionTriggerTokens ??
      computeCompactionTriggerTokens(contextBreakdown.contextWindowTokens, threshold)
    : 0;

  return (
    <div className="flex h-full flex-col">
      {/* Live Pinned-Modules Context Monitor */}
      {contextBreakdown && (
        <div className="border-b border-[var(--border-subtle)] bg-[var(--bg-surface)] px-3 py-2.5 text-[11.5px]">
          <div className="flex items-center justify-between gap-2">
            <div className="flex items-center gap-1.5">
              <span className="font-medium text-[var(--text-primary)]">
                {isZh ? "上下文占用" : "Context Budget"}
              </span>
              {contextBreakdown.tokenSource && (
                <span className="rounded bg-[var(--bg-subtle)] px-1 py-0.5 font-mono text-[9.5px] text-[var(--text-muted)]">
                  {contextBreakdown.tokenSource !== "api"
                    ? (isZh ? "本地估算" : "Est.")
                    : contextBreakdown.calibratedFromTokens
                      ? (isZh ? "API 校准估算" : "API-adjusted est.")
                      : (isZh ? "API 实测" : "API")}
                </span>
              )}
            </div>
            <div className="flex items-center gap-2">
              <span
                className="font-mono text-[11px] text-[var(--text-secondary)]"
                title={contextBreakdown.totalTokens.toLocaleString() + " / " + contextBreakdown.contextWindowTokens.toLocaleString() + " tokens"}
              >
                {formatContextTokens(contextBreakdown.totalTokens)} /{" "}
                {formatContextTokens(contextBreakdown.contextWindowTokens)} (
                {Math.round(contextBreakdown.usageRatio * 100)}%)
              </span>
              <button
                type="button"
                disabled={isBusy}
                title={
                  isBusy
                    ? isZh
                      ? "任务运行中暂不可手动压缩"
                      : "Cannot compact while agent is running"
                    : undefined
                }
                onClick={() => void compactActiveSession()}
                className="rounded border border-[var(--border-strong)] px-1.5 py-0.5 text-[10.5px] text-[var(--text-secondary)] transition hover:bg-[var(--bg-hover)] hover:text-[var(--text-primary)] disabled:cursor-not-allowed disabled:opacity-40"
              >
                {isZh ? "压缩" : "Compact"}
              </button>
            </div>
          </div>
          <div className="relative mt-1.5 h-1.5 w-full overflow-hidden rounded-full bg-[var(--bg-subtle)]">
            <div
              className="h-full rounded-full bg-[var(--text-secondary)] transition-all"
              style={{ width: `${Math.min(100, Math.round(contextBreakdown.usageRatio * 100))}%` }}
            />
            {typeof contextBreakdown.compactionThreshold === "number" && (
              <div
                title={`${isZh ? "自动压缩触发线" : "Auto-compaction threshold"} ${pct}% (${trigger.toLocaleString()} tokens)`}
                style={{ left: `${pct}%` }}
                className="absolute top-0 bottom-0 w-[1.5px] bg-amber-500/80"
              />
            )}
          </div>
          {typeof contextBreakdown.compactionThreshold === "number" && (
            <div className="mt-1 flex items-center justify-between font-mono text-[10px] text-[var(--text-muted)]">
              <span title={trigger.toLocaleString() + " tokens"}>
                {isZh ? "自动压缩触发" : "Auto-compact"} {pct}% · {formatContextTokens(trigger)}
              </span>
              {contextBreakdown.compactionCount > 0 && (
                <span>
                  {isZh ? `已压缩 ${contextBreakdown.compactionCount} 次` : `${contextBreakdown.compactionCount}x compacted`}
                </span>
              )}
            </div>
          )}
          <div className="mt-2 grid grid-cols-2 gap-x-3 gap-y-1 font-mono text-[10.5px] text-[var(--text-muted)]">
            <span>
              {isZh ? "原始问题" : "OrigReq"}: {formatContextTokens(contextBreakdown.originalRequestTokens)}
            </span>
            <span>
              {isZh ? "硬性约束" : "Rules"}: {formatContextTokens(contextBreakdown.hardConstraintsTokens)}
            </span>
            <span>
              {isZh ? "当前 Plan" : "Plan"}: {formatContextTokens(contextBreakdown.currentPlanTokens)}
            </span>
            <span>
              {isZh ? "核心 Tools" : "Tools"}: {formatContextTokens(contextBreakdown.coreToolsTokens)}
              {contextBreakdown.orchestrationTokens
                ? ` (+${formatContextTokens(contextBreakdown.orchestrationTokens)})`
                : ""}
            </span>
            <span>
              Skills (L{contextBreakdown.skillDisclosureLayer}·{contextBreakdown.skillCount}):{" "}
              {formatContextTokens(contextBreakdown.skillsTokens)}
            </span>
            <span>
              MCP (L{contextBreakdown.mcpDisclosureLayer ?? 2}·{contextBreakdown.mcpCount ?? 0}):{" "}
              {formatContextTokens(contextBreakdown.mcpTokens ?? 0)}
            </span>
            <span>
              {isZh ? "中间历史" : "Middle"}: {formatContextTokens(contextBreakdown.middleHistoryTokens)}
              {contextBreakdown.compactedSummaryTokens > 0
                ? ` (+${formatContextTokens(contextBreakdown.compactedSummaryTokens)})`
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
          eventTrace.map((ev) => {
            const evKey = getTraceEventKey(ev);
            const open = expandedKey === evKey;
            const time = new Date(ev.timestamp).toLocaleTimeString([], {
              hour12: false,
              hour: "2-digit",
              minute: "2-digit",
              second: "2-digit",
            });
            return (
              <div
                key={evKey}
                className="overflow-hidden rounded-lg border border-[var(--border-subtle)] bg-[var(--bg-surface)]"
              >
                <button
                  type="button"
                  onClick={() => setExpandedKey(open ? null : evKey)}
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

const NON_URL_FILE_EXTS = new Set([
  "ts", "tsx", "js", "jsx", "mjs", "cjs", "json", "md", "mdx", "css", "scss", "sass", "less",
  "html", "htm", "yml", "yaml", "toml", "xml", "svg", "png", "jpg", "jpeg", "gif", "webp", "ico",
  "py", "rs", "go", "java", "c", "cpp", "cc", "h", "hpp", "sh", "bash", "zsh", "sql", "txt",
  "lock", "env", "log", "map", "vue", "svelte", "php", "rb", "swift", "kt", "kts", "dart", "cs",
  "ini", "cfg", "conf", "csv", "tsv", "pdf", "zip", "tar", "gz", "dmg", "pkg", "exe", "dll",
  "so", "dylib", "wasm", "prisma", "graphql", "gql",
]);

function detectNavigableUrl(raw: string): string | null {
  const trimmed = raw.trim();
  if (!trimmed || /\s/.test(trimmed)) return null;
  if (/^https?:\/\/\S+$/i.test(trimmed)) return trimmed;
  if (/^(localhost|127\.0\.0\.1)(:\d+)?(\/\S*)?$/i.test(trimmed)) {
    return `http://${trimmed}`;
  }
  const hostMatch = /^([a-zA-Z0-9-]+(?:\.[a-zA-Z0-9-]+)+)(:\d+)?(\/\S*)?$/.exec(trimmed);
  if (hostMatch) {
    const host = hostMatch[1];
    const tld = host.slice(host.lastIndexOf(".") + 1).toLowerCase();
    // Avoid hijacking local code/config filenames like package.json or App.tsx as https:// URLs
    if (!hostMatch[3] && ((!hostMatch[2] && tld.length < 2) || NON_URL_FILE_EXTS.has(tld) || parseFilePathRef(trimmed))) {
      return null;
    }
    return `https://${trimmed}`;
  }
  return null;
}

const LauncherTabView: React.FC = () => {
  const locale = useAppStore((s) => s.locale);
  const isZh = locale === "zh-CN";
  const activeConversationId = useAppStore((s) => s.activeConversationId);
  const conversations = useAppStore((s) => s.conversations);
  const openSidePaneModule = useAppStore((s) => s.openSidePaneModule);
  const openSubagentInSidePane = useAppStore((s) => s.openSubagentInSidePane);
  const openCommandInSidePane = useAppStore((s) => s.openCommandInSidePane);
  const setBrowserFullView = useAppStore((s) => s.setBrowserFullView);
  const loadSubagentsForConversation = useAppStore((s) => s.loadSubagentsForConversation);
  const refreshRunningTasks = useAppStore((s) => s.refreshRunningTasks);
  const runningTasks = useAppStore((s) => s.runningTasks);
  const subagentsById = useAppStore((s) => s.subagentsById);
  const diffsByConversation = useAppStore((s) => s.diffsByConversation);
  const workspace = useAppStore((s) => s.workspace);
  const browserState = useAppStore((s) => s.browserState);
  const contextBreakdown = useAppStore(
    (s) => s.contextByConversation[activeConversationId] ?? null
  );

  const [query, setQuery] = useState("");
  const [failedUrl, setFailedUrl] = useState("");
  const [nowTick, setNowTick] = useState(() => Date.now());
  const inputRef = useRef<HTMLInputElement>(null);

  useEffect(() => {
    inputRef.current?.focus();
    if (activeConversationId) {
      void loadSubagentsForConversation(activeConversationId);
    }
    void refreshRunningTasks();
  }, [activeConversationId, loadSubagentsForConversation, refreshRunningTasks]);

  const activeCommands = useMemo(
    () => conversationCommands(activeConversationId, runningTasks, subagentsById),
    [activeConversationId, runningTasks, subagentsById]
  );

  const convSubagents = useMemo(
    () => conversationSubagents(activeConversationId, subagentsById),
    [subagentsById, activeConversationId]
  );

  const recentCommandBlocks = useMemo(() => {
    const conv = conversations.find((c) => c.id === activeConversationId);
    return commandHistory(conv, activeCommands);
  }, [conversations, activeConversationId, activeCommands]);

  const hasLive = activeCommands.length > 0 || convSubagents.some((s) => s.status === "running");

  useEffect(() => {
    if (!hasLive) return;
    setNowTick(Date.now());
    const id = setInterval(() => setNowTick(Date.now()), 1000);
    return () => clearInterval(id);
  }, [hasLive]);

  const diffs = diffsByConversation[activeConversationId] ?? [];
  const totalAdds = diffs.reduce((acc, d) => acc + d.additions, 0);
  const totalDels = diffs.reduce((acc, d) => acc + d.deletions, 0);
  const convArtifactCount = useCurrentSessionFiles().ready.length;

  const q = query.trim().toLowerCase();
  const detectedUrl = useMemo(() => detectNavigableUrl(query), [query]);

  const coreActions = useMemo(
    () =>
      [
        {
          id: "preview" as SidePaneTab,
          label: isZh ? "文件预览" : "Preview",
          keywords: "preview view image pdf doc markdown code 预览 图片 文档 文件",
          meta: null,
          onSelect: () => openSidePaneModule("preview"),
        },
        {
          id: "changes" as SidePaneTab,
          label: isZh ? "代码变更" : "Review",
          keywords: "review diff changes 代码 变更 修改",
          meta:
            diffs.length > 0 ? (
              <span className="font-mono text-[11px]">
                <span className="text-emerald-400">+{totalAdds}</span>{" "}
                <span className="text-rose-400">-{totalDels}</span>
              </span>
            ) : null,
          onSelect: () => openSidePaneModule("changes"),
        },
        {
          id: "files" as SidePaneTab,
          label: isZh ? "文件浏览器" : "Files",
          keywords: "open file explorer tree workspace 文件 目录",
          meta: (
            <span className="max-w-[120px] truncate font-mono text-[11px] text-[var(--text-muted)]">
              {workspace.name}
            </span>
          ),
          onSelect: () => openSidePaneModule("files"),
        },
        {
          id: "commands" as SidePaneTab,
          label: isZh ? "终端与命令" : "Terminal",
          keywords: "terminal command exec mcp shell 终端 命令 任务",
          meta:
            activeCommands.length > 0 ? (
              <span className="inline-flex items-center gap-1 rounded-full bg-emerald-500/15 px-1.5 py-0.5 font-mono text-[10px] text-emerald-400">
                <span className="h-1.5 w-1.5 animate-pulse rounded-full bg-emerald-400" />
                {activeCommands.length}
              </span>
            ) : null,
          onSelect: () => openCommandInSidePane(activeCommands[0]?.id ?? null),
        },
        {
          id: "browser" as SidePaneTab,
          label: isZh ? "浏览器" : "Browser",
          keywords: "browser webview headless url web 浏览器 网页",
          meta: null,
          extraAction: {
            label: isZh ? "全图视角" : "Full View",
            onClick: () => setBrowserFullView(true),
          },
          onSelect: () => openSidePaneModule("browser"),
        },
        {
          id: "artifacts" as SidePaneTab,
          label: isZh ? "会话产物" : "Artifacts",
          keywords: "artifacts docs report plan markdown 产物 文档 报告",
          meta:
            convArtifactCount > 0 ? (
              <span className="font-mono text-[11px] text-[var(--text-muted)]">
                {convArtifactCount}
              </span>
            ) : null,
          onSelect: () => openSidePaneModule("artifacts"),
        },
        {
          id: "trace" as SidePaneTab,
          label: isZh ? "上下文与日志" : "Context & Logs",
          keywords: "context trace logs token compact 上下文 日志 压缩",
          meta: contextBreakdown ? (
            <span className="font-mono text-[11px] text-[var(--text-muted)]">
              {Math.round(contextBreakdown.usageRatio * 100)}%
            </span>
          ) : null,
          onSelect: () => openSidePaneModule("trace"),
        },
      ].filter(
        (item) =>
          !q ||
          item.label.toLowerCase().includes(q) ||
          item.keywords.toLowerCase().includes(q)
      ),
    [
      isZh,
      diffs.length,
      totalAdds,
      totalDels,
      workspace.name,
      activeCommands,
      convArtifactCount,
      contextBreakdown,
      q,
      openSidePaneModule,
      openCommandInSidePane,
      setBrowserFullView,
    ]
  );

  const filteredSubagents = useMemo(
    () =>
      convSubagents.filter(
        (s) =>
          !q ||
          s.title.toLowerCase().includes(q) ||
          s.task.toLowerCase().includes(q)
      ),
    [convSubagents, q]
  );

  // Unified background task list (live running tasks first, then recent completed commands)
  const allTaskEntries = useMemo(() => {
    const items: Array<{
      id: string;
      taskId: string | null;
      label: string;
      kind: "command" | "mcp";
      running: boolean;
      elapsed: string;
    }> = [];

    for (const tk of activeCommands) {
      items.push({
        id: `live-${tk.id}`,
        taskId: tk.id,
        label: tk.label,
        kind: tk.kind === "mcp" ? "mcp" : "command",
        running: true,
        elapsed: formatSubElapsed(tk.startedAt, nowTick),
      });
    }

    for (const blk of recentCommandBlocks) {
      const label =
        typeof blk.input?.command === "string"
          ? blk.input.command
          : blk.summary || blk.name;
      items.push({
        id: `hist-${blk.id}`,
        taskId: null,
        label,
        kind: blk.category === "mcp" ? "mcp" : "command",
        running: false,
        elapsed:
          typeof blk.durationMs === "number"
            ? blk.durationMs >= 1000
              ? `${(blk.durationMs / 1000).toFixed(1)}s`
              : `${blk.durationMs}ms`
            : "",
      });
    }

    return items;
  }, [activeCommands, recentCommandBlocks, nowTick]);

  const taskEntries = useMemo(
    () => allTaskEntries.filter((item) => !q || item.label.toLowerCase().includes(q)),
    [allTaskEntries, q]
  );

  const fileSearch = usePreviewSearch(
    workspace.path,
    detectedUrl ? "" : query.trim(),
    Boolean(parseFilePathRef(query))
  );
  const matchingFiles = fileSearch.result?.files ?? [];

  const openUrlInBrowser = async (url: string) => {
    const activeBrowserTab = browserState.tabs.find(
      (tb) => tb.id === browserState.activeTabId && tb.mode === "webview"
    );
    setFailedUrl("");
    if (!URL.canParse(url)) {
      setFailedUrl(url);
      return;
    }
    // Open a new tab before mounting the pane to avoid its first-visit default tab.
    // Route both paths through the same timeout and error reporting as the address bar.
    const target = activeBrowserTab ?? await browserBridge.createTab("webview").catch(() => null);
    if (!target) {
      setFailedUrl(url);
      return;
    }
    openSidePaneModule("browser");
    await browserBridge.navigate(url, target.id, "webview").catch(() => null);
  };

  const handleSearchSubmit = (e: React.FormEvent) => {
    e.preventDefault();
    if (detectedUrl) {
      void openUrlInBrowser(detectedUrl);
      return;
    }
    if (coreActions.length > 0) {
      coreActions[0].onSelect();
      return;
    }
    if (filteredSubagents.length > 0) {
      openSubagentInSidePane(filteredSubagents[0].id);
      return;
    }
    if (taskEntries.length > 0) {
      openCommandInSidePane(taskEntries[0].taskId);
      return;
    }
    if (q) fileSearch.submit();
  };

  const totalBgTaskCount = allTaskEntries.length;

  return (
    <div className="flex h-full flex-col overflow-y-auto bg-[var(--bg-app)] px-5 pt-10 pb-8">
      <div className="mx-auto w-full max-w-[440px]">
        {/* Search or Enter a URL Pill Bar */}
        <form
          onSubmit={handleSearchSubmit}
          className="flex items-center gap-2.5 rounded-full border border-[var(--border-strong)] bg-[var(--bg-surface)] px-3.5 py-2 transition focus-within:border-[var(--text-secondary)] focus-within:ring-2 focus-within:ring-[var(--text-primary)]/12"
        >
          <Search className="h-3.5 w-3.5 shrink-0 text-[var(--text-muted)]" />
          <input
            ref={inputRef}
            value={query}
            onChange={(e) => setQuery(e.target.value)}
            placeholder={
              isZh ? "搜索模块、文件或输入网址" : "Search or enter a URL"
            }
            className="min-w-0 flex-1 bg-transparent text-[13px] text-[var(--text-primary)] placeholder:text-[var(--text-muted)] focus:outline-none"
          />
          {detectedUrl && (
            <button
              type="submit"
              className="shrink-0 rounded-full bg-[var(--bg-elevated)] px-2 py-0.5 text-[11px] font-medium text-[var(--text-primary)] transition hover:bg-[var(--bg-hover)]"
            >
              {isZh ? "打开网页 ↵" : "Go ↵"}
            </button>
          )}
          {query && (
            <button
              type="button"
              onClick={() => {
                setQuery("");
                inputRef.current?.focus();
              }}
              className="flex h-4 w-4 shrink-0 items-center justify-center rounded-full text-[var(--text-muted)] transition hover:bg-[var(--bg-hover)] hover:text-[var(--text-primary)]"
            >
              <X className="h-3 w-3" />
            </button>
          )}
        </form>

        {failedUrl && detectedUrl === failedUrl && (
          <p role="alert" className="mt-3 px-2 text-xs text-rose-600 dark:text-rose-400">
            {isZh ? "无法打开这个地址，请检查网址和端口。" : "Unable to open this address. Check the URL and port."}
          </p>
        )}

        {/* Clean Borderless Core Module Actions */}
        {coreActions.length > 0 && (
          <div className="mt-3 space-y-0.5">
            {coreActions.map((item) => {
              const Icon = TAB_ICONS[item.id];
              const extraAction = "extraAction" in item ? item.extraAction : undefined;
              return (
                <div
                  key={item.id}
                  className="group flex w-full items-center justify-between gap-2 rounded-lg px-2.5 py-1.5 transition hover:bg-[var(--bg-hover)]"
                >
                  <button
                    type="button"
                    onClick={item.onSelect}
                    className="flex min-w-0 flex-1 items-center justify-between gap-2 py-0.5 text-left text-[13px] text-[var(--text-secondary)] transition group-hover:text-[var(--text-primary)]"
                  >
                    <span className="flex min-w-0 items-center gap-2.5">
                      <Icon className="h-4 w-4 shrink-0 text-[var(--text-muted)] transition group-hover:text-[var(--text-primary)]" />
                      <span className="truncate">{item.label}</span>
                    </span>
                    {item.meta && <span className="shrink-0">{item.meta}</span>}
                  </button>
                  {extraAction && (
                    <button
                      type="button"
                      onClick={extraAction.onClick}
                      title={isZh ? "以全图视角打开浏览器" : "Open browser in full view"}
                      className="inline-flex shrink-0 items-center gap-1 rounded-md px-1.5 py-0.5 text-[11px] text-[var(--text-muted)] transition hover:bg-[var(--bg-subtle)] hover:text-[var(--text-primary)]"
                    >
                      <Maximize2 className="h-3 w-3" />
                      <span>{extraAction.label}</span>
                    </button>
                  )}
                </div>
              );
            })}
          </div>
        )}

        {/* Matching Workspace Files when Searching */}
        {fileSearch.isPath && (
          <button type="button" className="mt-4 w-full break-all rounded-lg px-2.5 py-2 text-left text-xs text-[var(--text-secondary)] hover:bg-[var(--bg-hover)]"
            onClick={() => fileSearch.select(query.trim())}>
            {isZh ? "按路径打开" : "Open path"} {query.trim()}
          </button>
        )}
        {fileSearch.searching && (
          <p role="status" className="mt-4 px-2.5 text-xs text-[var(--text-muted)]">
            {isZh ? "正在搜索项目文件…" : "Searching project files…"}
          </p>
        )}
        {matchingFiles.length > 0 && (
          <div className="mt-5">
            <div className="flex items-center gap-2 px-2.5 pb-1.5 text-[12px] font-medium text-[var(--text-muted)]">
              <span>{isZh ? "项目文件" : "Files"}</span>
              <span className="inline-flex h-[18px] min-w-[18px] items-center justify-center rounded-full bg-[var(--bg-subtle)] px-1.5 font-mono text-[10.5px] text-[var(--text-secondary)]">
                {matchingFiles.length}
              </span>
            </div>
            <div className="space-y-0.5">
              {matchingFiles.map((file) => (
                <button
                  key={file.path}
                  type="button"
                  onClick={() => fileSearch.select(file.path)}
                  className="group flex w-full items-center justify-between gap-2 rounded-lg px-2.5 py-1.5 text-left text-[13px] text-[var(--text-secondary)] transition hover:bg-[var(--bg-hover)] hover:text-[var(--text-primary)]"
                >
                  <span className="flex min-w-0 items-center gap-2.5">
                    <FileCode2 className="h-3.5 w-3.5 shrink-0 text-[var(--text-muted)]" />
                    <span className="truncate">{file.name}</span>
                  </span>
                  <span className="max-w-[160px] truncate font-mono text-[11px] text-[var(--text-muted)]">
                    {file.path}
                  </span>
                </button>
              ))}
            </div>
          </div>
        )}

        {/* Subagents Section */}
        <div className="mt-6">
          <div className="flex items-center gap-2 px-2.5 pb-1.5 text-[12px] font-medium text-[var(--text-muted)]">
            <span>{isZh ? "子 Agent" : "Subagents"}</span>
            <span className="inline-flex h-[18px] min-w-[18px] items-center justify-center rounded-full bg-[var(--bg-subtle)] px-1.5 font-mono text-[10.5px] text-[var(--text-secondary)]">
              {q ? filteredSubagents.length : convSubagents.length}
            </span>
          </div>

          {filteredSubagents.length > 0 ? (
            <div className="space-y-0.5">
              {filteredSubagents.slice(0, q ? 10 : 5).map((sub) => {
                const isRun = sub.status === "running";
                return (
                  <button
                    key={sub.id}
                    type="button"
                    onClick={() => openSubagentInSidePane(sub.id)}
                    className="group flex w-full items-center justify-between gap-2 rounded-lg px-2.5 py-1.5 text-left text-[13px] text-[var(--text-secondary)] transition hover:bg-[var(--bg-hover)] hover:text-[var(--text-primary)]"
                  >
                    <span className="flex min-w-0 items-center gap-2.5">
                      {isRun ? (
                        <Loader2 className="h-3.5 w-3.5 shrink-0 animate-spin text-emerald-400" />
                      ) : sub.status === "completed" ? (
                        <CheckCircle2 className="h-3.5 w-3.5 shrink-0 text-[var(--text-muted)]" />
                      ) : sub.status === "failed" ? (
                        <AlertTriangle className="h-3.5 w-3.5 shrink-0 text-rose-400" />
                      ) : (
                        <GitBranch className="h-3.5 w-3.5 shrink-0 text-[var(--text-muted)]" />
                      )}
                      <span className="truncate">{sub.title}</span>
                    </span>
                    <span className="shrink-0 font-mono text-[11px] text-[var(--text-muted)]">
                      {formatSubElapsed(sub.startedAt, isRun ? nowTick : sub.updatedAt)}
                    </span>
                  </button>
                );
              })}
              {filteredSubagents.length > 5 && !q && (
                <button
                  type="button"
                  onClick={() => openSidePaneModule("subagents")}
                  className="mt-0.5 rounded-md px-2.5 py-1 text-[12px] text-[var(--text-muted)] transition hover:text-[var(--text-primary)]"
                >
                  {isZh ? "查看全部" : "See all"}
                </button>
              )}
            </div>
          ) : (
            <div className="px-2.5 py-1 text-[12px] text-[var(--text-muted)]/70">
              {isZh ? "当前会话暂无子 Agent" : "No subagents in this session"}
            </div>
          )}
        </div>

        {/* Background Tasks / Commands Section */}
        <div className="mt-5">
          <div className="flex items-center gap-2 px-2.5 pb-1.5 text-[12px] font-medium text-[var(--text-muted)]">
            <span>{isZh ? "后台任务" : "Background Tasks"}</span>
            <span className="inline-flex h-[18px] min-w-[18px] items-center justify-center rounded-full bg-[var(--bg-subtle)] px-1.5 font-mono text-[10.5px] text-[var(--text-secondary)]">
              {q ? taskEntries.length : totalBgTaskCount}
            </span>
          </div>

          {taskEntries.length > 0 ? (
            <div className="space-y-0.5">
              {taskEntries.slice(0, q ? 8 : 3).map((item) => (
                <button
                  key={item.id}
                  type="button"
                  onClick={() => openCommandInSidePane(item.taskId)}
                  className="group flex w-full items-center justify-between gap-2 rounded-lg px-2.5 py-1.5 text-left text-[13px] text-[var(--text-secondary)] transition hover:bg-[var(--bg-hover)] hover:text-[var(--text-primary)]"
                >
                  <span className="flex min-w-0 items-center gap-2.5">
                    {item.running ? (
                      <Loader2 className="h-3.5 w-3.5 shrink-0 animate-spin text-emerald-400" />
                    ) : item.kind === "mcp" ? (
                      <Plug className="h-3.5 w-3.5 shrink-0 text-[var(--text-muted)]" />
                    ) : (
                      <Terminal className="h-3.5 w-3.5 shrink-0 text-[var(--text-muted)]" />
                    )}
                    <span className="truncate">{item.label}</span>
                  </span>
                  {item.elapsed && (
                    <span className="shrink-0 font-mono text-[11px] text-[var(--text-muted)]">
                      {item.elapsed}
                    </span>
                  )}
                </button>
              ))}
              <button
                type="button"
                onClick={() => openCommandInSidePane(activeCommands[0]?.id ?? null)}
                className="mt-0.5 rounded-md px-2.5 py-1 text-[12px] text-[var(--text-muted)] transition hover:text-[var(--text-primary)]"
              >
                {isZh ? "查看全部" : "See all"}
              </button>
            </div>
          ) : (
            <div className="px-2.5 py-1 text-[12px] text-[var(--text-muted)]/70">
              {isZh ? "暂无后台命令任务" : "No background tasks yet"}
            </div>
          )}
        </div>
      </div>
    </div>
  );
};

function SessionArtifactsShortcut() {
  const count = useCurrentSessionFiles().ready.length;
  const openArtifact = useAppStore((s) => s.openArtifact);
  const zh = useAppStore((s) => s.locale === "zh-CN");
  const title = zh ? "查看会话产物" : "View session artifacts";
  return (
    <button
      type="button"
      onClick={() => openArtifact(null)}
      aria-label={title}
      title={title}
      className="inline-flex h-7 items-center gap-1 rounded-md px-1.5 text-[11px] tabular-nums text-[var(--text-secondary)] hover:bg-[var(--bg-hover)] hover:text-[var(--text-primary)]"
    >
      <Package size={14} />
      {count}
    </button>
  );
}

export const SidePane: React.FC = () => {
  const t = useI18n();
  const { history } = useCurrentSessionFiles();
  const locale = useAppStore((s) => s.locale);
  const isZh = locale === "zh-CN";
  const sidePaneOpen = useAppStore((s) => s.sidePaneOpen);
  const sidePaneWidth = useAppStore((s) => s.sidePaneWidth);
  const leftWidth = useAppStore((s) => s.sidebarOpen ? s.sidebarWidth + 3 : 0);
  const tabs = useAppStore((s) => s.sidePaneTabs);
  const activeSidePaneTabId = useAppStore((s) => s.activeSidePaneTabId);
  const activateSidePaneTab = useAppStore((s) => s.activateSidePaneTab);
  const closeSidePaneTab = useAppStore((s) => s.closeSidePaneTab);
  const addSidePaneLauncherTab = useAppStore((s) => s.addSidePaneLauncherTab);
  const setSidePaneOpen = useAppStore((s) => s.setSidePaneOpen);
  const setBrowserFullView = useAppStore((s) => s.setBrowserFullView);
  const browserFullView = useAppStore((s) => s.browserFullView);
  const subagentsById = useAppStore((s) => s.subagentsById);
  const runningTasks = useAppStore((s) => s.runningTasks);
  const activeConversationId = useAppStore((s) => s.activeConversationId);

  const tabStripRef = useHorizontalWheelScroll();
  const selectedTab = useRef<HTMLDivElement>(null);
  useLayoutEffect(() => {
    selectedTab.current?.scrollIntoView({ block: "nearest", inline: "nearest" });
  }, [activeSidePaneTabId, sidePaneOpen, browserFullView]);

  if (!sidePaneOpen || browserFullView) return null;

  // A pinned subagent from a different conversation cannot be inspected or stopped here.
  // Keep the selected panel open as the current conversation's generic subagent list.
  const sidePaneTabs = tabs.flatMap<SidePaneTabItem>((tab) => {
    if (!tab.subagentId || resolveRootConversationId(tab.subagentId, subagentsById) === activeConversationId) {
      return [tab];
    }
    return tab.id === activeSidePaneTabId ? [{ id: tab.id, kind: "subagents" }] : [];
  });
  const activeTab: SidePaneTabItem | null =
    sidePaneTabs.find((tb) => tb.id === activeSidePaneTabId) ?? sidePaneTabs[0] ?? null;

  const hasRunningCommands = conversationCommands(activeConversationId, runningTasks, subagentsById).length > 0;

  const renderTabLabel = (tab: SidePaneTabItem): string => {
    if (tab.kind === "launcher") {
      return isZh ? "新标签页" : "New Tab";
    }
    if (tab.kind === "subagents" && tab.subagentId) {
      return subagentsById[tab.subagentId]?.title || tab.title || t.sidePane.tabs.subagents;
    }
    return tab.title || t.sidePane.tabs[tab.kind];
  };

  const isTabLive = (tab: SidePaneTabItem): boolean => {
    if (tab.kind === "commands") return hasRunningCommands;
    if (tab.kind === "subagents") {
      if (tab.subagentId) {
        return subagentsById[tab.subagentId]?.status === "running";
      }
      return Object.values(subagentsById).some(
        (s) =>
          resolveRootConversationId(s.id, subagentsById) === activeConversationId &&
          s.status === "running"
      );
    }
    return false;
  };

  return (
    <aside
      style={{
        width: sidePaneWidth,
        // Keep the chat and its Stop button accessible even after resizing the window.
        maxWidth: `max(300px, calc(100% - ${leftWidth + 3}px - var(--chat-min-width)))`,
      }}
      className="flex h-full min-w-0 shrink-0 flex-col border-l border-[var(--border-subtle)] bg-[var(--bg-app)]"
    >
      {/* Dynamic Closable Pill Tabs + "+" Launcher Trigger */}
      <div
        data-tauri-drag-region
        className="flex h-11 shrink-0 items-center justify-between gap-1.5 border-b border-[var(--border-subtle)] bg-[var(--bg-surface)] px-2"
      >
        <div
          ref={tabStripRef}
          role="tablist"
          className="no-drag flex min-w-0 flex-1 items-center gap-1 overflow-x-auto [scrollbar-width:none] [&::-webkit-scrollbar]:hidden"
        >
          {sidePaneTabs.map((tab) => {
            const isActive = tab.id === activeTab?.id;
            const live = isTabLive(tab);
            const Icon = tab.kind === "launcher" ? Search : TAB_ICONS[tab.kind];
            const label = renderTabLabel(tab);
            return (
              <div
                key={tab.id}
                role="tab"
                ref={isActive ? selectedTab : undefined}
                aria-label={label}
                tabIndex={0}
                onKeyDown={event => {
                  if (event.currentTarget !== event.target) return;
                  if (event.key === "Enter" || event.key === " ") {
                    event.preventDefault();
                    activateSidePaneTab(tab.id);
                  }
                }}
                aria-selected={isActive}
                onClick={() => activateSidePaneTab(tab.id)}
                title={tab.previewTarget ? [tab.previewTarget.workspacePath, tab.previewTarget.path].filter(Boolean).join(" · ") : label}
                className={`group inline-flex max-w-[168px] shrink-0 cursor-pointer items-center gap-1.5 rounded-full py-1 pr-1.5 pl-2.5 text-[12px] transition select-none ${
                  isActive
                    ? "bg-[var(--bg-active)] font-medium text-[var(--text-primary)] shadow-[inset_0_0_0_1px_var(--border-subtle)]"
                    : "text-[var(--text-secondary)] hover:bg-[var(--bg-hover)] hover:text-[var(--text-primary)]"
                }`}
              >
                {live ? (
                  <span className="h-1.5 w-1.5 shrink-0 animate-pulse rounded-full bg-emerald-400" />
                ) : (
                  <Icon className="h-3.5 w-3.5 shrink-0 opacity-75" />
                )}
                <span className="min-w-0 truncate">{label}</span>
                <button
                  type="button"
                  onClick={(e) => {
                    e.stopPropagation();
                    closeSidePaneTab(tab.id);
                  }}
                  title={isZh ? "关闭标签页" : "Close tab"}
                  aria-label={isZh ? "关闭标签页" : "Close tab"}
                  className={`flex h-4 w-4 shrink-0 items-center justify-center rounded-full text-[var(--text-muted)] transition hover:bg-[var(--bg-subtle)] hover:text-[var(--text-primary)] ${
                    isActive ? "opacity-75 hover:opacity-100" : "opacity-40 group-hover:opacity-90"
                  }`}
                >
                  <X className="h-3 w-3" />
                </button>
              </div>
            );
          })}

        </div>
        <div className="no-drag flex shrink-0 items-center gap-1">
          <SessionArtifactsShortcut />
          <button
            type="button"
            onClick={addSidePaneLauncherTab}
            title={isZh ? "添加标签页" : "New tab"}
            aria-label={isZh ? "添加标签页" : "New tab"}
            className="flex h-7 w-7 shrink-0 items-center justify-center rounded-full text-[var(--text-secondary)] transition hover:bg-[var(--bg-hover)] hover:text-[var(--text-primary)]"
          >
            <Plus className="h-4 w-4" />
          </button>
          {activeTab?.kind === "browser" && (
            <button
              type="button"
              onClick={() => setBrowserFullView(true)}
              title={isZh ? "切换浏览器全图视角" : "Expand browser to full view"}
              className="inline-flex h-7 items-center gap-1 rounded-lg border border-[var(--border-subtle)] bg-[var(--bg-app)] px-2 text-[11px] text-[var(--text-secondary)] transition hover:border-[var(--border-strong)] hover:text-[var(--text-primary)]"
            >
              <Maximize2 className="h-3 w-3" />
              <span>{isZh ? "全图视角" : "Full View"}</span>
            </button>
          )}
          <button
            type="button"
            onClick={() => setSidePaneOpen(false)}
            title={t.sidePane.closePane}
            aria-label={t.sidePane.closePane}
            className="flex h-7 w-7 shrink-0 items-center justify-center rounded-lg text-[var(--text-muted)] transition hover:bg-[var(--bg-hover)] hover:text-[var(--text-primary)]"
          >
            <PanelRightClose className="h-3.5 w-3.5" />
          </button>
        </div>
      </div>

      <div className="min-h-0 flex-1">
        {(!activeTab || activeTab.kind === "launcher") && <LauncherTabView key={activeConversationId} />}
        {activeTab?.kind === "preview" && <PreviewSidePane key={activeTab.id} tab={activeTab} />}
        {activeTab?.kind === "commands" && <CommandsTab />}
        {activeTab?.kind === "subagents" && (
          <HistoryFileChecks.Provider value={history}>
            <SubagentsTab tabSubagentId={activeTab.subagentId} />
          </HistoryFileChecks.Provider>
        )}
        {activeTab?.kind === "browser" && <BrowserPane />}
        {activeTab?.kind === "artifacts" && <ArtifactsTab />}
        {activeTab?.kind === "files" && <FilesTab />}
        {activeTab?.kind === "changes" && <ChangesTab />}
        {activeTab?.kind === "trace" && <TraceTab />}
      </div>
    </aside>
  );
};
