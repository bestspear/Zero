import React, { useEffect, useState } from "react";
import {
  AlertCircle,
  ArrowUpRight,
  Check,
  CheckCircle2,
  ChevronDown,
  ChevronRight,
  Circle,
  FileDiff,
  FileText,
  Globe,
  Loader2,
  PauseCircle,
  Plug,
  Search,
  ShieldAlert,
  Terminal,
  X,
  XCircle,
} from "lucide-react";
import { useAppStore, useI18n } from "../store/useAppStore";
import { progressExcerpt, subagentOutcomes } from "../store/subagentOutcomes";
import type {
  ApprovalBlock,
  ArtifactRefBlock,
  AssistantBlock,
  StepsBlock,
  ThinkingBlock,
  ToolCallBlock,
  ToolCategory,
} from "../types/agent";
import { MarkdownRenderer } from "./MarkdownRenderer";

const TOOL_ICONS: Record<ToolCategory, React.FC<{ className?: string }>> = {
  file: FileText,
  search: Search,
  terminal: Terminal,
  edit: FileDiff,
  mcp: Plug,
  web: Globe,
};

const ThinkingView: React.FC<{ block: ThinkingBlock }> = ({ block }) => {
  const t = useI18n();
  const [expanded, setExpanded] = useState(block.streaming);

  const label = block.streaming
    ? t.timeline.thinking
    : block.durationMs
      ? t.timeline.thoughtFor((block.durationMs / 1000).toFixed(1))
      : t.timeline.thought;

  return (
    <div className="my-1.5">
      <button
        type="button"
        onClick={() => setExpanded((v) => !v)}
        className="group inline-flex items-center gap-1.5 rounded-lg px-1.5 py-1 text-[12.5px] text-[var(--text-muted)] transition hover:bg-[var(--bg-hover)] hover:text-[var(--text-secondary)]"
      >
        <span
          className={`h-1.5 w-1.5 rounded-full ${
            block.streaming
              ? "animate-pulse bg-[var(--text-primary)]"
              : "bg-[var(--text-muted)]/70"
          }`}
        />
        <span className={block.streaming ? "thinking-shimmer font-medium" : "font-medium"}>
          {label}
        </span>
        {expanded ? (
          <ChevronDown className="h-3.5 w-3.5 opacity-60" />
        ) : (
          <ChevronRight className="h-3.5 w-3.5 opacity-60" />
        )}
      </button>

      {expanded && (
        <div className="mt-1 ml-2.5 min-w-0 whitespace-pre-wrap break-words [overflow-wrap:anywhere] border-l border-[var(--border-strong)] pl-3.5 text-[12.5px] leading-relaxed text-[var(--text-secondary)]">
          {block.content}
        </div>
      )}
    </div>
  );
};

const StepsView: React.FC<{ block: StepsBlock; isRunning?: boolean }> = ({
  block,
  isRunning = false,
}) => {
  const t = useI18n();
  const [collapsed, setCollapsed] = useState(false);
  const doneCount = block.steps.filter((s) => s.status === "done").length;
  const skippedCount = block.steps.filter((s) => s.status === "skipped").length;
  const total = block.steps.length;
  const pct = total > 0 ? Math.round(((doneCount + skippedCount) / total) * 100) : 0;

  return (
    <div className="my-2.5 min-w-0 max-w-full overflow-hidden rounded-xl border border-[var(--border-subtle)] bg-[var(--bg-elevated)]">
      <button
        type="button"
        onClick={() => setCollapsed((v) => !v)}
        className="flex w-full items-center justify-between px-3.5 py-2 text-left transition hover:bg-[var(--bg-hover)]"
      >
        <div className="flex items-center gap-2">
          <span className="text-[12px] font-semibold text-[var(--text-primary)]">
            {t.timeline.executionPlan}
          </span>
          <span className="rounded-full bg-[var(--bg-subtle)] px-2 py-0.5 font-mono text-[10.5px] text-[var(--text-secondary)]">
            {doneCount}/{total}
          </span>
        </div>
        <div className="flex items-center gap-2.5">
          <div className="h-1.5 w-20 overflow-hidden rounded-full bg-[var(--bg-subtle)]">
            <div
              className="h-full rounded-full bg-[var(--text-secondary)] transition-all duration-300"
              style={{ width: `${pct}%` }}
            />
          </div>
          {collapsed ? (
            <ChevronRight className="h-3.5 w-3.5 text-[var(--text-muted)]" />
          ) : (
            <ChevronDown className="h-3.5 w-3.5 text-[var(--text-muted)]" />
          )}
        </div>
      </button>

      {!collapsed && (
        <div className="space-y-1 border-t border-[var(--border-subtle)] px-3.5 py-2.5">
          {block.steps.map((step) => (
            <div key={step.id} className="flex items-center gap-2.5 py-0.5 text-[12.5px]">
              {step.status === "done" && (
                <CheckCircle2 className="h-3.5 w-3.5 shrink-0 text-emerald-400" />
              )}
              {step.status === "in_progress" &&
                (isRunning ? (
                  <Loader2 className="h-3.5 w-3.5 shrink-0 animate-spin text-[var(--accent)]" />
                ) : (
                  <PauseCircle className="h-3.5 w-3.5 shrink-0 text-amber-400" />
                ))}
              {step.status === "pending" && (
                <Circle className="h-3.5 w-3.5 shrink-0 text-[var(--text-muted)] opacity-60" />
              )}
              {step.status === "failed" && (
                <XCircle className="h-3.5 w-3.5 shrink-0 text-rose-400" />
              )}
              {step.status === "skipped" && (
                <AlertCircle className="h-3.5 w-3.5 shrink-0 text-amber-400/80" />
              )}
              <span
                className={`min-w-0 break-words [overflow-wrap:anywhere] ${
                  step.status === "done"
                    ? "text-[var(--text-secondary)]"
                    : step.status === "in_progress"
                      ? isRunning
                        ? "font-medium text-[var(--text-primary)]"
                        : "text-[var(--text-secondary)]"
                      : step.status === "failed"
                        ? "text-rose-400"
                        : step.status === "skipped"
                          ? "text-[var(--text-muted)] line-through opacity-75"
                          : "text-[var(--text-muted)]"
                }`}
              >
                {step.title}
              </span>
            </div>
          ))}
        </div>
      )}
    </div>
  );
};

function formatElapsed(ms: number): string {
  const totalSec = Math.max(0, Math.floor(ms / 1000));
  const mins = Math.floor(totalSec / 60);
  const secs = totalSec % 60;
  return mins > 0
    ? `${String(mins).padStart(2, "0")}:${String(secs).padStart(2, "0")}`
    : `${totalSec}s`;
}

const ToolCallView: React.FC<{ block: ToolCallBlock; isRunning?: boolean }> = ({
  block,
  isRunning = false,
}) => {
  const t = useI18n();
  const locale = useAppStore((s) => s.locale);
  const isZh = locale === "zh-CN";
  const [expanded, setExpanded] = useState(false);
  const [now, setNow] = useState(() => Date.now());
  const openChangeInSidePane = useAppStore((s) => s.openChangeInSidePane);
  const openFilePreview = useAppStore((s) => s.openFilePreview);
  const openSubagentInSidePane = useAppStore((s) => s.openSubagentInSidePane);
  const Icon = TOOL_ICONS[block.category] || Terminal;

  const isActivelyRunning = block.status === "running" && isRunning;

  const outcomes = React.useMemo(() => subagentOutcomes(block), [block]);
  const single = outcomes.length === 1 ? outcomes[0] : undefined;
  const linkedSubagentId = single?.id;
  const failures = outcomes.filter(item => item.status === "failed");
  const stopped = block.status === "cancelled" ||
    (outcomes.length > 0 && outcomes.every(item => item.status === "cancelled"));
  const failed = failures.length > 0 || (block.status === "error" && !stopped);
  const dispatched = single?.status === "running" || single?.status === "checkpoint";
  const summary = single?.status === "failed" && single.label && block.name !== "wait"
    ? isZh ? `子 Agent「${single.label}」失败` : `Subagent “${single.label}” failed`
    : stopped && outcomes.length
      ? isZh ? "子 Agent 已停止" : "Subagent stopped"
      : block.summary;

  useEffect(() => {
    if (!isActivelyRunning) return;
    setNow(Date.now());
    const id = setInterval(() => setNow(Date.now()), 1000);
    return () => clearInterval(id);
  }, [isActivelyRunning]);

  const liveElapsedMs =
    isActivelyRunning && block.startedAt ? Math.max(0, now - block.startedAt) : null;

  return (
    <div className="my-1.5 min-w-0 max-w-full overflow-hidden rounded-xl border border-[var(--border-subtle)] bg-[var(--bg-elevated)]/70 transition hover:border-[var(--border-strong)]">
      <button
        type="button"
        onClick={() => setExpanded((v) => !v)}
        className="flex w-full min-w-0 items-center justify-between gap-2 px-3 py-2 text-left"
      >
        <div className="flex min-w-0 flex-1 items-center gap-2 overflow-hidden">
          <div className="flex h-5 w-5 shrink-0 items-center justify-center rounded-md bg-[var(--bg-subtle)] text-[var(--text-secondary)]">
            <Icon className="h-3 w-3" />
          </div>
          <span className="min-w-0 truncate text-[12.5px] font-medium text-[var(--text-primary)]">
            {summary}
          </span>
          <span className="hidden max-w-[200px] min-w-0 shrink truncate rounded bg-[var(--bg-subtle)] px-1.5 py-0.5 font-mono text-[10.5px] text-[var(--text-muted)] xl:inline">
            {block.name}
          </span>
        </div>

        <div className="flex shrink-0 items-center gap-2">
          {linkedSubagentId && (
            <span
              role="button"
              tabIndex={0}
              onClick={(e) => {
                e.stopPropagation();
                openSubagentInSidePane(linkedSubagentId);
              }}
              onKeyDown={(e) => {
                if (e.key === "Enter" || e.key === " ") {
                  e.preventDefault();
                  e.stopPropagation();
                  openSubagentInSidePane(linkedSubagentId);
                }
              }}
              className="inline-flex items-center gap-0.5 rounded-md border border-[var(--border-subtle)] bg-[var(--bg-subtle)] px-1.5 py-0.5 text-[10.5px] text-[var(--text-secondary)] transition hover:border-[var(--border-strong)] hover:text-[var(--text-primary)]"
            >
              <span>{isZh ? "查看对话" : "View chat"}</span>
              <ArrowUpRight className="h-3 w-3" />
            </span>
          )}
          {block.diff && (
            <span className="font-mono text-[11px]">
              <span className="text-emerald-600 dark:text-emerald-400">+{block.diff.additions}</span>{" "}
              <span className="text-rose-600 dark:text-rose-400">-{block.diff.deletions}</span>
            </span>
          )}
          {liveElapsedMs !== null ? (
            <span className="font-mono text-[10.5px] text-[var(--text-secondary)]">
              {formatElapsed(liveElapsedMs)}
            </span>
          ) : (
            typeof block.durationMs === "number" && (
              <span className="font-mono text-[10.5px] text-[var(--text-muted)]">
                {block.durationMs >= 1000
                  ? `${(block.durationMs / 1000).toFixed(1)}s`
                  : `${block.durationMs}ms`}
              </span>
            )
          )}
          {isActivelyRunning && (
            <Loader2 className="h-3.5 w-3.5 animate-spin text-[var(--accent)]" />
          )}
          {block.status === "running" && !isActivelyRunning && (
            <PauseCircle className="h-3.5 w-3.5 text-amber-500 dark:text-amber-400" />
          )}
          {stopped && <PauseCircle className="h-3.5 w-3.5 text-amber-500 dark:text-amber-400" />}
          {block.status === "success" && !failed && !stopped && !dispatched && (
            <Check className="h-3.5 w-3.5 text-emerald-600 dark:text-emerald-400" />
          )}
          {failed && (
            <X className="h-3.5 w-3.5 text-rose-600 dark:text-rose-400" />
          )}
          {expanded ? (
            <ChevronDown className="h-3.5 w-3.5 text-[var(--text-muted)]" />
          ) : (
            <ChevronRight className="h-3.5 w-3.5 text-[var(--text-muted)]" />
          )}
        </div>
      </button>

      {failures.map((item, index) => (
        <div
          key={item.id || index}
          data-subagent-failure={item.id || "unknown"}
          className="space-y-1 border-t border-rose-500/20 bg-rose-500/5 px-3 py-2 text-[12px] [overflow-wrap:anywhere]"
        >
          <div className="flex items-start justify-between gap-2">
            <div className="max-h-24 min-w-0 overflow-y-auto whitespace-pre-wrap text-rose-700 dark:text-rose-300">
              {block.name === "wait" && item.label && <strong>{item.label} · </strong>}
              {item.error || (isZh ? "子 Agent 执行失败" : "Subagent failed")}
            </div>
            {!single && item.id && (
              <button
                type="button"
                onClick={() => openSubagentInSidePane(item.id)}
                className="shrink-0 text-[11px] text-[var(--text-secondary)] hover:underline"
              >
                {isZh ? "查看对话" : "View chat"}
              </button>
            )}
          </div>
          {item.lastAction && (
            <div className="text-[var(--text-secondary)]">{isZh ? "最后操作" : "Last action"} · {item.lastAction}</div>
          )}
          {item.partialOutput && (
            <div className="line-clamp-2 text-[var(--text-secondary)]">
              {isZh ? "失败前的输出" : "Partial output"} · {progressExcerpt(item.partialOutput)}
            </div>
          )}
          {isRunning && (
            <div role="status" className="text-[var(--text-secondary)]">
              {isZh ? "正在处理失败的子任务…" : "Handling subagent failure…"}
            </div>
          )}
        </div>
      ))}

      {expanded && (
        <div className="min-w-0 space-y-2.5 border-t border-[var(--border-subtle)] bg-[var(--bg-app)]/60 p-3 text-[12px]">
          <div className="min-w-0">
            <div className="mb-1 text-[10.5px] font-semibold uppercase tracking-wider text-[var(--text-muted)]">
              {t.timeline.arguments}
            </div>
            <pre className="max-w-full overflow-x-auto rounded-lg border border-[var(--border-subtle)] bg-[var(--bg-app)] p-2.5 font-mono text-[11.5px] text-[var(--text-secondary)]">
              {JSON.stringify(block.input, null, 2)}
            </pre>
          </div>

          {block.output && (
            <div className="min-w-0">
              <div className="mb-1 text-[10.5px] font-semibold uppercase tracking-wider text-[var(--text-muted)]">
                {t.timeline.output}
              </div>
              <pre className="max-h-48 max-w-full overflow-auto rounded-lg border border-[var(--border-subtle)] bg-[var(--bg-app)] p-2.5 font-mono text-[11.5px] leading-relaxed text-[var(--text-primary)] whitespace-pre-wrap break-words [overflow-wrap:anywhere]">
                {block.output}
              </pre>
            </div>
          )}

          {block.diff && (
            <div className="flex items-center justify-between gap-2 rounded-lg border border-[var(--border-subtle)] bg-[var(--bg-elevated)] px-2.5 py-1.5">
              <button
                type="button"
                onClick={() => openFilePreview({ path: block.diff!.filePath })}
                className="min-w-0 truncate text-left font-mono text-[11.5px] text-[var(--accent-text)] hover:underline"
                title={block.diff.filePath}
              >
                {block.diff.filePath}
              </button>
              <button
                type="button"
                onClick={() => openChangeInSidePane(block.diff!.filePath)}
                className="inline-flex shrink-0 items-center gap-1 text-[11.5px] font-medium text-[var(--accent-text)] hover:underline"
              >
                {t.timeline.inspectDiff}
                <ArrowUpRight className="h-3 w-3" />
              </button>
            </div>
          )}
        </div>
      )}
    </div>
  );
};

const ApprovalView: React.FC<{
  block: ApprovalBlock;
  conversationId: string;
}> = ({ block, conversationId }) => {
  const t = useI18n();
  const resolveApproval = useAppStore((s) => s.resolveApproval);

  if (block.status !== "pending") {
    const approved = block.status === "approved";
    return (
      <div className="my-2 flex items-center justify-between rounded-xl border border-[var(--border-subtle)] bg-[var(--bg-elevated)]/60 px-3.5 py-2 text-[12px]">
        <div className="flex items-center gap-2 text-[var(--text-secondary)]">
          {approved ? (
            <CheckCircle2 className="h-3.5 w-3.5 text-emerald-400" />
          ) : (
            <XCircle className="h-3.5 w-3.5 text-rose-400" />
          )}
          <span className="font-medium text-[var(--text-primary)]">{block.title}</span>
        </div>
        <span
          className={`shrink-0 whitespace-nowrap rounded-full px-2 py-0.5 text-[11px] font-medium ${
            approved
              ? "bg-emerald-500/12 text-emerald-400"
              : "bg-rose-500/12 text-rose-400"
          }`}
        >
          {approved ? t.timeline.approved : t.timeline.rejected}
        </span>
      </div>
    );
  }

  return (
    <div data-pending-approval={conversationId} className="my-3 min-w-0 max-w-full overflow-hidden rounded-xl border border-amber-500/35 bg-amber-500/[0.05]">
      <div className="flex items-start gap-2.5 p-3.5">
        <ShieldAlert className="mt-0.5 h-4 w-4 shrink-0 text-amber-400" />
        <div className="min-w-0 flex-1">
          <div className="flex items-center justify-between gap-2">
            <h4 className="min-w-0 truncate text-[13px] font-semibold text-[var(--text-primary)]">
              {block.title}
            </h4>
            <span className="shrink-0 whitespace-nowrap rounded-full bg-amber-500/15 px-2 py-0.5 font-mono text-[10px] text-amber-400">
              {t.timeline.risk[block.risk]}
            </span>
          </div>
          <p className="mt-1 break-words [overflow-wrap:anywhere] text-[12.5px] leading-relaxed text-[var(--text-secondary)]">
            {block.description}
          </p>
          {block.command && (
            <pre className="mt-2.5 max-h-48 max-w-full overflow-auto rounded-lg border border-[var(--border-subtle)] bg-[var(--bg-app)] px-3 py-2 font-mono text-[11.5px] whitespace-pre-wrap [overflow-wrap:anywhere] text-[var(--text-primary)]">
              {block.command}
            </pre>
          )}
          <div className="mt-3 flex flex-wrap items-center justify-end gap-2">
            <button
              type="button"
              onClick={() =>
                resolveApproval(conversationId, block.runId, block.id, "rejected")
              }
              className="rounded-lg border border-[var(--border-strong)] bg-[var(--bg-surface)] px-3 py-1.5 text-[12px] font-medium text-[var(--text-secondary)] transition hover:bg-[var(--bg-hover)] hover:text-[var(--text-primary)]"
            >
              {t.timeline.reject}
            </button>
            <button
              type="button"
              onClick={() =>
                resolveApproval(conversationId, block.runId, block.id, "approved")
              }
              className="rounded-lg bg-[var(--accent)] px-3.5 py-1.5 text-[12px] font-medium text-[var(--accent-fg)] transition hover:opacity-90"
            >
              {t.timeline.proceed}
            </button>
          </div>
        </div>
      </div>
    </div>
  );
};

const ArtifactCardView: React.FC<{ block: ArtifactRefBlock }> = ({ block }) => {
  const t = useI18n();
  const openArtifact = useAppStore((s) => s.openArtifact);
  const activeArtifactId = useAppStore((s) => s.activeArtifactId);
  const sidePaneOpen = useAppStore((s) => s.sidePaneOpen);
  const sidePaneTab = useAppStore((s) => s.sidePaneTab);

  const isCurrentlyOpen =
    sidePaneOpen && sidePaneTab === "artifacts" && activeArtifactId === block.artifactId;

  return (
    <button
      type="button"
      onClick={() => openArtifact(block.artifactId)}
      className={`group my-2.5 flex w-full min-w-0 max-w-full items-center justify-between gap-3 overflow-hidden rounded-xl border p-3 text-left transition ${
        isCurrentlyOpen
          ? "border-[var(--border-focus)] bg-[var(--bg-active)]"
          : "border-[var(--border-subtle)] bg-[var(--bg-elevated)] hover:border-[var(--border-strong)]"
      }`}
    >
      <div className="flex min-w-0 items-center gap-3">
        <div className="flex h-8 w-8 shrink-0 items-center justify-center rounded-lg bg-[var(--bg-subtle)] text-[var(--text-secondary)]">
          <FileText className="h-4 w-4" />
        </div>
        <div className="min-w-0">
          <div className="flex items-center gap-2">
            <span className="truncate font-mono text-[12.5px] font-medium text-[var(--text-primary)]">
              {block.title}
            </span>
            <span className="rounded bg-[var(--bg-subtle)] px-1.5 py-0.5 text-[10px] text-[var(--text-muted)]">
              {t.timeline.artifactKinds[block.artifactKind]}
            </span>
          </div>
          <p className="mt-0.5 truncate text-[12px] text-[var(--text-secondary)]">
            {block.summary}
          </p>
        </div>
      </div>

      <span className="inline-flex shrink-0 items-center gap-1 rounded-lg bg-[var(--bg-subtle)] px-2.5 py-1 text-[11.5px] font-medium text-[var(--text-primary)] transition group-hover:bg-[var(--accent)] group-hover:text-[var(--accent-fg)]">
        {t.common.open}
        <ArrowUpRight className="h-3 w-3" />
      </span>
    </button>
  );
};

export const AssistantBlockRenderer: React.FC<{
  block: AssistantBlock;
  conversationId: string;
  isRunning?: boolean;
}> = React.memo(({ block, conversationId, isRunning = false }) => {
  switch (block.kind) {
    case "thinking":
      return <ThinkingView block={block} />;
    case "steps":
      return <StepsView block={block} isRunning={isRunning} />;
    case "tool_call":
      return <ToolCallView block={block} isRunning={isRunning} />;
    case "approval":
      return <ApprovalView block={block} conversationId={conversationId} />;
    case "artifact_ref":
      return <ArtifactCardView block={block} />;
    case "text":
      return (
        <div className="mt-2.5 min-w-0 max-w-full">
          <MarkdownRenderer content={block.content} />
        </div>
      );
    default:
      return null;
  }
});
