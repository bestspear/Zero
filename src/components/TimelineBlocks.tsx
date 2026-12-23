import { ArchivedBlockGroups } from "./timeline/ArchivedBlockGroups";
import React from "react";
import {
  ArrowUpRight, CheckCircle2, FileText, ShieldAlert, XCircle,
} from "lucide-react";
import { TRANSLATIONS, type Locale } from "../i18n/translations";
import { useAppStore } from "../store/useAppStore";
import type {
  ApprovalBlock, ArtifactRefBlock, AssistantBlock, AssistantMessage,
} from "../types/agent";
import { MarkdownContent, MarkdownRenderer } from "./MarkdownRenderer";
import { ThinkingView } from "./timeline/ThinkingView";
import { ToolCallView } from "./timeline/ToolCallView";

// Older sessions include both plan tool calls and step snapshots. Keep the
// recorded history intact, but show the current goal only in its own dock.
function isTimelineBlock(block: AssistantBlock) {
  if (block.kind === "text") return /\S/.test(block.content);
  return block.kind !== "steps" && !(block.kind === "tool_call" && block.name === "plan");
}

// Preserve message identity for memoized turns while a newer reply streams.
const timelineMessages = new WeakMap<AssistantMessage, AssistantMessage>();
export function timelineMessage(message: AssistantMessage) {
  const cached = timelineMessages.get(message);
  if (cached) return cached;
  const visible = message.blocks.every(isTimelineBlock)
    ? message
    : { ...message, blocks: message.blocks.filter(isTimelineBlock) };
  timelineMessages.set(message, visible);
  return visible;
}

const ApprovalView: React.FC<{
  block: ApprovalBlock;
  conversationId: string;
  locale: Locale;
}> = ({ block, conversationId, locale }) => {
  const t = TRANSLATIONS[locale];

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
                useAppStore.getState().resolveApproval(conversationId, block.runId, block.id, "rejected")
              }
              className="rounded-lg border border-[var(--border-strong)] bg-[var(--bg-surface)] px-3 py-1.5 text-[12px] font-medium text-[var(--text-secondary)] transition hover:bg-[var(--bg-hover)] hover:text-[var(--text-primary)]"
            >
              {t.timeline.reject}
            </button>
            <button
              type="button"
              onClick={() =>
                useAppStore.getState().resolveApproval(conversationId, block.runId, block.id, "approved")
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

const ArtifactCardView: React.FC<{ block: ArtifactRefBlock; locale: Locale }> = ({ block, locale }) => {
  const t = TRANSLATIONS[locale];
  const isCurrentlyOpen = useAppStore((s) =>
    s.sidePaneOpen && s.sidePaneTab === "artifacts" && s.activeArtifactId === block.artifactId);

  return (
    <button
      type="button"
      onClick={() => useAppStore.getState().openArtifact(block.artifactId)}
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

interface BlockProps {
  block: AssistantBlock;
  conversationId: string;
  isRunning?: boolean;
}

export const AssistantBlockRenderer: React.FC<BlockProps> = React.memo((props) => {
  const locale = useAppStore((s) => s.locale);
  return <TimelineBlock {...props} locale={locale} />;
});

const TimelineBlock: React.FC<BlockProps & { locale: Locale; workspacePath?: string }> = React.memo(({
  block, conversationId, isRunning = false, locale, workspacePath,
}) => {
  if (!isTimelineBlock(block)) return null;
  switch (block.kind) {
    case "thinking":
      return <ThinkingView block={block} isRunning={isRunning} locale={locale} />;
    case "tool_call":
      return <ToolCallView conversationId={conversationId} block={block} isRunning={isRunning} locale={locale} />;
    case "approval":
      return <ApprovalView block={block} conversationId={conversationId} locale={locale} />;
    case "artifact_ref":
      return <ArtifactCardView block={block} locale={locale} />;
    case "text":
      return (
        <div className="mt-2.5 min-w-0 max-w-full first:mt-0">
          {workspacePath === undefined
            ? <MarkdownRenderer content={block.content} />
            : <MarkdownContent content={block.content} workspacePath={workspacePath} locale={locale} />}
        </div>
      );
    default:
      return null;
  }
});

// Keep a flat keyed list so inserting or resetting a block never remounts its
// neighbours. A delta replaces just the changed immutable block in the store.
export const AssistantBlocks = React.memo(function AssistantBlocks({
  blocks, conversationId, isRunning, locale, workspacePath, archived,
}: {
  archived: boolean;
  blocks: AssistantBlock[];
  conversationId: string;
  isRunning: boolean;
  locale: Locale;
  workspacePath: string;
}) {
  const elements = React.useMemo(() => new WeakMap<AssistantBlock, React.ReactElement>(),
    [conversationId, isRunning, locale, workspacePath]);
  const rows = blocks.map((block) => {
    const cached = elements.get(block);
    if (cached) return cached;
    const running = isRunning && (block.kind === "thinking" ? block.streaming :
      block.kind === "tool_call" && (block.status === "running" ||
        block.name === "wait" || block.name === "subagent" || block.name === "subagent_callback"));
    const element = (
      <TimelineBlock key={block.id} block={block} conversationId={conversationId}
        isRunning={running} locale={locale} workspacePath={workspacePath} />
    );
    elements.set(block, element);
    return element;
  });
  return archived && rows.length > 128 ? <ArchivedBlockGroups blocks={blocks}>{rows}</ArchivedBlockGroups> : rows;
});
