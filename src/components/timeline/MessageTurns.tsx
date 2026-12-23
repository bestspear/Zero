import React, { useMemo } from "react";
import { AlertTriangle, BookmarkPlus, Check, Copy, FileCode2, Folder, Zap } from "lucide-react";
import { TRANSLATIONS, type Locale } from "../../i18n/translations";
import { replyArtifactId, responseText, useAppStore } from "../../store/useAppStore";
import type { AssistantMessage, ModelRetryState, UserMessage } from "../../types/agent";
import { AttachmentImageThumb, isImageFilePath } from "../AttachmentThumbnail";
import { AssistantBlocks } from "../TimelineBlocks";
import { InterruptedText, ModelRetryNotice } from "./ModelRetryNotice";
import { useCopyText } from "../useCopyText";

export const UserTurn: React.FC<{ msg: UserMessage; workspacePath: string; locale: Locale }> = React.memo(({ msg, workspacePath, locale }) => {
  const t = TRANSLATIONS[locale];
  const isZh = locale === "zh-CN";

  const { imageAttachments, otherAttachments } = useMemo(() => {
    const imageAttachments: UserMessage["attachments"] = [];
    const otherAttachments: UserMessage["attachments"] = [];
    for (const att of msg.attachments) {
      const isImage = att.kind === "image" || (att.kind !== "folder" && isImageFilePath(att.path));
      (isImage ? imageAttachments : otherAttachments).push(att);
    }
    return { imageAttachments, otherAttachments };
  }, [msg.attachments]);
  const hasText = msg.content.trim().length > 0;

  const { copy: handleCopy, copied, failed } = useCopyText(msg.content);

  return (
    <div className="group flex min-w-0 flex-col items-end">
      <div className="relative max-w-[85%] min-w-0 break-words [overflow-wrap:anywhere] rounded-2xl border border-[var(--border-subtle)] bg-[var(--bg-elevated)] px-4 py-3 text-[13.5px] leading-relaxed text-[var(--text-primary)]">
        {msg.interjected && (
          <div className="mb-1.5 inline-flex items-center gap-1 rounded-full border border-amber-500/25 bg-amber-500/10 px-2 py-0.5 text-[10.5px] font-medium text-amber-700 dark:text-amber-300">
            <Zap className="h-2.5 w-2.5" />
            <span>{isZh ? "插队引导" : "Interjected"}</span>
          </div>
        )}
        {imageAttachments.length > 0 && (
          <div className={`flex flex-wrap gap-2 ${hasText || otherAttachments.length > 0 ? "mb-2.5" : ""}`}>
            {imageAttachments.map((att) => (
              <AttachmentImageThumb
                key={JSON.stringify([workspacePath, att.path, att.id])}
                attachment={att}
                workspacePath={workspacePath}
                variant="bubble"
                singleInBubble={imageAttachments.length === 1}
                onPreview={() => useAppStore.getState().openFilePreview({ path: att.path, workspacePath })}
              />
            ))}
          </div>
        )}
        {otherAttachments.length > 0 && (
          <div className={`flex flex-wrap gap-1.5 ${hasText ? "mb-2" : ""}`}>
            {otherAttachments.map((att) => (
              <button
                key={att.id}
                type="button"
                onClick={() => {
                  const { setSidePaneTab, toggleDir, openFilePreview } = useAppStore.getState();
                  if (att.kind === "folder") {
                    setSidePaneTab("files");
                    void toggleDir(att.path);
                  } else {
                    openFilePreview({ path: att.path, workspacePath });
                  }
                }}
                className="inline-flex max-w-full items-center gap-1 rounded-md border border-[var(--border-subtle)] bg-[var(--bg-subtle)] px-2 py-0.5 font-mono text-[11px] text-[var(--text-secondary)] transition hover:border-[var(--border-strong)] hover:text-[var(--text-primary)]"
              >
                {att.kind === "folder" ? (
                  <Folder className="h-3 w-3 shrink-0" />
                ) : (
                  <FileCode2 className="h-3 w-3 shrink-0" />
                )}
                <span className="truncate">{att.path}</span>
              </button>
            ))}
          </div>
        )}
        {hasText && (
          <div className="whitespace-pre-wrap break-words [overflow-wrap:anywhere]">{msg.content}</div>
        )}
      </div>
      {hasText && (
        <div className="mt-1 flex items-center gap-1 pr-1 opacity-0 transition group-hover:opacity-100 focus-within:opacity-100">
          <button
            type="button"
            onClick={handleCopy}
            className="inline-flex items-center gap-1 rounded px-1.5 py-0.5 text-[11px] text-[var(--text-muted)] hover:bg-[var(--bg-hover)] hover:text-[var(--text-primary)]"
          >
            {copied ? <Check className="h-3 w-3 text-emerald-400" /> : <Copy className="h-3 w-3" />}
            <span aria-live="polite">{failed ? t.common.copyFailed : copied ? t.common.copied : t.common.copy}</span>
          </button>
        </div>
      )}
    </div>
  );
});

export const AssistantTurn: React.FC<{
  msg: AssistantMessage;
  conversationId: string;
  conversationRunning: boolean;
  archived: boolean;
  locale: Locale;
  workspacePath: string;
  retry?: ModelRetryState;
}> = React.memo(({ msg, conversationId, conversationRunning, locale, workspacePath, retry, archived }) => {
  const t = TRANSLATIONS[locale];
  const zh = locale === "zh-CN";
  const isMsgActivelyStreaming = conversationRunning && msg.status === "streaming";

  return (
    <div className="group w-full min-w-0" data-assistant-turn={msg.status}>
      {msg.blocks.length === 0 && isMsgActivelyStreaming && !retry && (
        <div role="status" className="thinking-shimmer w-fit py-1 text-[12.5px]">{t.chat.preparing}</div>
      )}
      <AssistantBlocks archived={archived} blocks={msg.blocks} conversationId={conversationId}
        isRunning={isMsgActivelyStreaming} locale={locale} workspacePath={workspacePath} />
      {retry && <ModelRetryNotice retry={retry} />}
      {msg.interruptedText && (msg.status === "error" || msg.status === "cancelled") && (
        <InterruptedText text={msg.interruptedText} />
      )}
      {msg.status === "cancelled" && (
        <div className="mt-2 inline-flex items-center gap-1.5 rounded-lg bg-[var(--bg-subtle)] px-2.5 py-1 text-[11.5px] text-[var(--text-muted)]">
          {t.chat.stoppedByUser}
        </div>
      )}
      {msg.status === "error" && (
        <div className="mt-2.5 flex items-start gap-2 rounded-xl border border-rose-500/35 bg-rose-500/10 p-3 text-[12.5px] text-rose-700 dark:text-rose-300">
          <AlertTriangle className="mt-0.5 h-4 w-4 shrink-0 text-rose-500 dark:text-rose-400" />
          <div className="min-w-0 [overflow-wrap:anywhere]">
            <span>{msg.errorMessage || t.chat.genericError}</span>
            {msg.modelFailure && (
              <button type="button" onClick={() => useAppStore.getState().openSettingsTab("providers")}
                className="ml-2 inline-flex whitespace-nowrap font-medium underline underline-offset-2">
                {zh ? "检查模型设置" : "Check model settings"}
              </button>
            )}
          </div>
        </div>
      )}
      {msg.status === "done" && <ReplyActions msg={msg} conversationId={conversationId} locale={locale} />}
    </div>
  );
});

// Copy and save are only available after completion. Don't rebuild the entire
// reply string or reset clipboard effects on each streaming update.
function ReplyActions({ msg, conversationId, locale }: {
  msg: AssistantMessage;
  conversationId: string;
  locale: Locale;
}) {
  const t = TRANSLATIONS[locale];
  const zh = locale === "zh-CN";
  const fullText = useMemo(() => responseText(msg), [msg]);
  const artifactId = replyArtifactId(conversationId, msg.id);
  const saved = useAppStore((s) => Boolean(s.artifacts[artifactId]));
  const { copy: handleCopy, copied, failed } = useCopyText(fullText);
  if (!fullText.trim()) return null;
  return (
    <div className="mt-2 flex items-center gap-2 opacity-0 transition group-hover:opacity-100 focus-within:opacity-100">
      <button
        type="button"
        onClick={handleCopy}
        className="inline-flex items-center gap-1 rounded-md px-1.5 py-0.5 text-[11px] text-[var(--text-muted)] hover:bg-[var(--bg-hover)] hover:text-[var(--text-primary)]"
      >
        {copied ? (
          <Check className="h-3 w-3 text-emerald-400" />
        ) : (
          <Copy className="h-3 w-3" />
        )}
        <span aria-live="polite">{failed ? t.common.copyFailed : copied ? t.common.copied : t.chat.copyResponse}</span>
      </button>
      <button
        type="button"
        onClick={() => useAppStore.getState().saveResponseArtifact(msg.id, msg, conversationId)}
        className="inline-flex items-center gap-1 rounded-md px-1.5 py-0.5 text-[11px] text-[var(--text-muted)] hover:bg-[var(--bg-hover)] hover:text-[var(--text-primary)]"
      >
        <BookmarkPlus size={12} />
        {saved ? (zh ? "查看产物" : "View artifact") : (zh ? "保存为产物" : "Save as artifact")}
      </button>
    </div>
  );
}
