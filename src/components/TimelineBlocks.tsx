import React, { useState } from "react";
import {
  AlertCircle, ArrowUpRight, CheckCircle2, ChevronDown, ChevronRight, Circle, FileText, Loader2,
  PauseCircle, ShieldAlert, XCircle,
} from "lucide-react";
import { useAppStore, useI18n } from "../store/useAppStore";
import type {
  ApprovalBlock, ArtifactRefBlock, AssistantBlock, StepsBlock,
} from "../types/agent";
import { MarkdownRenderer } from "./MarkdownRenderer";
import { ThinkingView } from "./timeline/ThinkingView";
import { ToolCallView } from "./timeline/ToolCallView";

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
      return <ThinkingView block={block} isRunning={isRunning} />;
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
        <div className="mt-2.5 min-w-0 max-w-full first:mt-0">
          <MarkdownRenderer content={block.content} />
        </div>
      );
    default:
      return null;
  }
});
