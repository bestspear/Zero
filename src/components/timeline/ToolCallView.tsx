import React, { useEffect, useState } from "react";
import { ArrowUpRight, Check, ChevronDown, ChevronRight, Loader2, PauseCircle, X } from "lucide-react";
import { useAppStore, useI18n } from "../../store/useAppStore";
import { progressExcerpt, subagentOutcomes } from "../../store/subagentOutcomes";
import type { ToolCallBlock } from "../../types/agent";
import { ToolIcon } from "./ToolIcon";

function formatElapsed(ms: number): string {
  const totalSec = Math.max(0, Math.floor(ms / 1000));
  const mins = Math.floor(totalSec / 60);
  const secs = totalSec % 60;
  return mins > 0
    ? `${String(mins).padStart(2, "0")}:${String(secs).padStart(2, "0")}`
    : `${totalSec}s`;
}

export const ToolCallView: React.FC<{ block: ToolCallBlock; isRunning?: boolean }> = ({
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
  const detailsId = React.useId();

  const isActivelyRunning = block.status === "running" && isRunning;

  const outcomes = React.useMemo(() => subagentOutcomes(block), [block]);
  const single = outcomes.length === 1 ? outcomes[0] : undefined;
  const linkedSubagentId = block.inherited ? undefined : single?.id;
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

  const command = block.name === "exec" && typeof block.input?.command === "string"
    ? block.input.command.trim() : "";
  // Preserve the tool's own diagnostic, background or checkpoint title.
  const showCommand = command && (summary === "exec.run" || summary === "exec" ||
    summary.startsWith("执行命令 "));
  const commandLabel = isActivelyRunning
    ? (isZh ? "正在执行" : "Running")
    : (isZh ? "执行命令" : "Command");

  useEffect(() => {
    if (!isActivelyRunning) return;
    setNow(Date.now());
    const id = setInterval(() => setNow(Date.now()), 1000);
    return () => clearInterval(id);
  }, [isActivelyRunning]);

  const state = failed ? "error" : stopped ? "cancelled"
    : block.status === "running" && !isRunning ? "paused" : block.status;
  const liveElapsedMs =
    isActivelyRunning && block.startedAt ? Math.max(0, now - block.startedAt) : null;

  return (
    <div
      data-tool={block.name}
      data-state={state}
      className="my-2 min-w-0 max-w-full overflow-hidden rounded-xl border border-[var(--border-subtle)] bg-[var(--bg-elevated)] transition-colors first:mt-0 hover:border-[var(--border-strong)]"
    >
      <div className="flex min-w-0 items-center">
        <button
          type="button"
          aria-expanded={expanded}
          aria-controls={expanded ? detailsId : undefined}
          onClick={() => setExpanded(value => !value)}
          className="flex min-w-0 flex-1 items-center gap-2.5 px-3 py-2 text-left focus-visible:rounded-xl focus-visible:outline-1 focus-visible:outline-offset-[-2px] focus-visible:outline-[var(--link)]"
        >
          <ToolIcon block={block} />
          <span className="flex min-w-0 flex-1 items-baseline gap-2 overflow-hidden">
            {showCommand ? (
              <>
                <span className="shrink-0 text-[12.5px] font-medium text-[var(--text-primary)]">{commandLabel}</span>
                <code dir="ltr" title={command} className="min-w-0 truncate text-[12px] text-[var(--text-secondary)]">{command}</code>
              </>
            ) : (
              <span title={summary} className="min-w-0 truncate text-[12.5px] font-medium text-[var(--text-primary)]">
                {summary}
              </span>
            )}
          </span>
          <span className="flex shrink-0 items-center gap-2">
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
                <span className="font-mono text-[11px] text-[var(--text-secondary)]">
                  {block.durationMs >= 1000
                    ? `${(block.durationMs / 1000).toFixed(1)}s`
                    : `${block.durationMs}ms`}
                </span>
              )
            )}
            {state === "snapshot" && (
              <span className="text-[11px] text-[var(--text-secondary)]">
                {isZh ? "分支时未完成" : "Pending at fork"}
              </span>
            )}
            {!dispatched && state !== "snapshot" && (
              <span className="sr-only">
                {state === "running" ? (isZh ? "进行中" : "Running") :
                  state === "paused" ? (isZh ? "已暂停" : "Paused") :
                  state === "error" ? (isZh ? "失败" : "Failed") :
                  state === "cancelled" ? (isZh ? "已停止" : "Stopped") :
                  (isZh ? "已完成" : "Completed")}
              </span>
            )}
            {isActivelyRunning && (
              <Loader2 className="h-3.5 w-3.5 animate-spin text-[var(--text-secondary)] motion-reduce:animate-none" />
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
          </span>
        </button>
        {linkedSubagentId && (
          <button
            type="button"
            onClick={() => openSubagentInSidePane(linkedSubagentId)}
            className="mr-2 inline-flex shrink-0 items-center gap-0.5 rounded-md border border-[var(--border-subtle)] px-2 py-1 text-[11px] text-[var(--text-secondary)] transition-colors hover:bg-[var(--bg-hover)] hover:text-[var(--text-primary)]"
          >
            {isZh ? "查看对话" : "View chat"}
            <ArrowUpRight aria-hidden="true" className="size-3" />
          </button>
        )}
      </div>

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
            {!block.inherited && !single && item.id && (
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
        <div id={detailsId} className="min-w-0 space-y-2.5 border-t border-[var(--border-subtle)] bg-[var(--bg-app)]/60 p-3 text-[12px]">
          <div className="min-w-0">
            <div className="mb-1 text-[10.5px] font-semibold uppercase tracking-wider text-[var(--text-muted)]">
              {t.timeline.arguments} · {block.name}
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
