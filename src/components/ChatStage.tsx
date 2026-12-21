import React, { useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState } from "react";
import {
  AlertTriangle,
  ArrowDown,
  ArrowRight,
  BookmarkPlus,
  Check,
  Copy,
  FileCode2,
  Folder,
  Server,
  Zap,
} from "lucide-react";
import { replyArtifactId, resolveConversationModel, responseText, useAppStore, useI18n } from "../store/useAppStore";
import { HistoryFileChecks, useCurrentSessionFiles } from "../store/useSessionFiles";
import type { AssistantMessage, UserMessage } from "../types/agent";
import { AttachmentImageThumb, isImageFilePath } from "./AttachmentThumbnail";
import { Composer } from "./Composer";
import { RightActivityCard } from "./RightActivityCard";
import { ZeroLogo } from "./Sidebar";
import { AssistantBlockRenderer } from "./TimelineBlocks";
import { buildTurnNavItems, TurnNavigator } from "./TurnNavigator";

const UserTurn: React.FC<{ msg: UserMessage; workspacePath: string }> = React.memo(({ msg, workspacePath }) => {
  const t = useI18n();
  const locale = useAppStore((s) => s.locale);
  const isZh = locale === "zh-CN";
  const [copied, setCopied] = useState(false);
  const openFilePreview = useAppStore((s) => s.openFilePreview);
  const setSidePaneTab = useAppStore((s) => s.setSidePaneTab);
  const toggleDir = useAppStore((s) => s.toggleDir);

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

  const handleCopy = async () => {
    if (!hasText) return;
    try {
      await navigator.clipboard.writeText(msg.content);
      setCopied(true);
      setTimeout(() => setCopied(false), 1400);
    } catch {
      // Clipboard unavailable; do not show false "Copied" badge
    }
  };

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
                onPreview={() => openFilePreview({ path: att.path, workspacePath })}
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
        <div className="mt-1 flex items-center gap-1 pr-1 opacity-0 transition group-hover:opacity-100">
          <button
            type="button"
            onClick={handleCopy}
            className="inline-flex items-center gap-1 rounded px-1.5 py-0.5 text-[11px] text-[var(--text-muted)] hover:bg-[var(--bg-hover)] hover:text-[var(--text-primary)]"
          >
            {copied ? <Check className="h-3 w-3 text-emerald-400" /> : <Copy className="h-3 w-3" />}
            <span>{copied ? t.common.copied : t.common.copy}</span>
          </button>
        </div>
      )}
    </div>
  );
});

const AssistantTurn: React.FC<{
  msg: AssistantMessage;
  conversationId: string;
  conversationRunning: boolean;
}> = React.memo(({ msg, conversationId, conversationRunning }) => {
  const t = useI18n();
  const [copied, setCopied] = useState(false);

  const fullText = responseText(msg);
  const zh = useAppStore((s) => s.locale === "zh-CN");
  const saveResponse = useAppStore((s) => s.saveResponseArtifact);
  const saved = useAppStore((s) => Boolean(s.artifacts[replyArtifactId(conversationId, msg.id)]));

  const handleCopy = async () => {
    if (!fullText) return;
    try {
      await navigator.clipboard.writeText(fullText);
      setCopied(true);
      setTimeout(() => setCopied(false), 1400);
    } catch {
      // Clipboard unavailable
    }
  };

  const isMsgActivelyStreaming = conversationRunning && msg.status === "streaming";

  return (
    <div className="group w-full min-w-0">
      <div className="mb-1.5 flex items-center gap-1.5">
        <ZeroLogo className="h-4 w-4 opacity-85" />
      </div>
      <div className="w-full min-w-0">
        {msg.blocks.length === 0 && isMsgActivelyStreaming && (
          <div className="flex items-center gap-2 py-1 text-[12.5px] text-[var(--text-muted)]">
            <span className="h-1.5 w-1.5 animate-pulse rounded-full bg-[var(--text-secondary)]" />
            <span className="thinking-shimmer">{t.chat.preparing}</span>
          </div>
        )}

        {msg.blocks.map((block) => (
          <AssistantBlockRenderer
            key={block.id}
            block={block}
            conversationId={conversationId}
            isRunning={isMsgActivelyStreaming}
          />
        ))}

        {msg.status === "cancelled" && (
          <div className="mt-2 inline-flex items-center gap-1.5 rounded-lg bg-[var(--bg-subtle)] px-2.5 py-1 text-[11.5px] text-[var(--text-muted)]">
            {t.chat.stoppedByUser}
          </div>
        )}

        {msg.status === "error" && (
          <div className="mt-2.5 flex items-start gap-2 rounded-xl border border-rose-500/35 bg-rose-500/10 p-3 text-[12.5px] text-rose-700 dark:text-rose-300">
            <AlertTriangle className="mt-0.5 h-4 w-4 shrink-0 text-rose-500 dark:text-rose-400" />
            <span>{msg.errorMessage || t.chat.genericError}</span>
          </div>
        )}

        {msg.status === "done" && fullText.trim() && (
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
              <span>{copied ? t.common.copied : t.chat.copyResponse}</span>
            </button>
            <button
              type="button"
              onClick={() => saveResponse(msg.id)}
              className="inline-flex items-center gap-1 rounded-md px-1.5 py-0.5 text-[11px] text-[var(--text-muted)] hover:bg-[var(--bg-hover)] hover:text-[var(--text-primary)]"
            >
              <BookmarkPlus size={12} />
              {saved ? (zh ? "查看产物" : "View artifact") : (zh ? "保存为产物" : "Save as artifact")}
            </button>
          </div>
        )}
      </div>
    </div>
  );
});

export const ChatStage: React.FC = () => {
  const t = useI18n();
  const sessionFiles = useCurrentSessionFiles();
  const locale = useAppStore((s) => s.locale);
  const activeConv = useAppStore((s) =>
    s.conversations.find((c) => c.id === s.activeConversationId)
  );
  const workspace = useAppStore((s) => s.workspace);
  const agentConfig = useAppStore((s) => s.agentConfig);
  const setSettingsOpen = useAppStore((s) => s.setSettingsOpen);
  const density = useAppStore((s) => s.density);
  const activeConversationId = activeConv?.id ?? "";
  const scrollRef = useRef<HTMLDivElement>(null);
  const messageNodeRefs = useRef<Record<string, HTMLDivElement | null>>({});
  const [showJumpDown, setShowJumpDown] = useState(false);
  const [activeTurnId, setActiveTurnId] = useState<string | null>(null);

  const messages = activeConv?.messages ?? [];
  const isEmpty = messages.length === 0;
  const isZh = locale === "zh-CN";

  const latestUserMessageId = useMemo(() => {
    for (let i = messages.length - 1; i >= 0; i--) {
      if (messages[i].role === "user") return messages[i].id;
    }
    return null;
  }, [messages]);

  const isPinnedToBottomRef = useRef(true);
  const programmaticScrollUntilRef = useRef(0);
  const prevScrollTopRef = useRef(0);
  const prevConvIdRef = useRef(activeConversationId);
  const prevLatestUserMsgRef = useRef<string | null>(latestUserMessageId);

  const turns = useMemo(() => buildTurnNavItems(messages, isZh), [messages, isZh]);
  const turnsRef = useRef(turns);
  turnsRef.current = turns;

  const updateActiveTurnFromScroll = useCallback(() => {
    const el = scrollRef.current;
    const list = turnsRef.current;
    if (!el || list.length === 0) return;
    // Near bottom -> highlight latest turn
    if (el.scrollHeight - el.scrollTop - el.clientHeight < 60) {
      setActiveTurnId(list[list.length - 1].id);
      return;
    }
    const containerTop = el.getBoundingClientRect().top;
    const anchorLine = containerTop + Math.min(180, el.clientHeight * 0.3);
    let currentId = list[0].id;
    for (const turn of list) {
      const node = messageNodeRefs.current[turn.anchorMessageId];
      if (!node) continue;
      if (node.getBoundingClientRect().top <= anchorLine) {
        currentId = turn.id;
      } else {
        break;
      }
    }
    setActiveTurnId(currentId);
  }, []);

  const jumpToTurn = useCallback((anchorMessageId: string) => {
    const node = messageNodeRefs.current[anchorMessageId];
    if (!node) return;
    // Explicitly unpin from bottom so live streaming doesn't yank user back down
    programmaticScrollUntilRef.current = 0;
    isPinnedToBottomRef.current = false;
    setActiveTurnId(anchorMessageId);
    node.scrollIntoView({ behavior: "smooth", block: "start" });
  }, []);

  const hasConfiguredModel = Boolean(resolveConversationModel(activeConv, agentConfig));

  const forceScrollToBottom = useCallback((smooth = false) => {
    const el = scrollRef.current;
    if (!el) return;
    isPinnedToBottomRef.current = true;
    programmaticScrollUntilRef.current = Date.now() + (smooth ? 450 : 120);
    setShowJumpDown(false);
    if (smooth) {
      el.scrollTo({ top: el.scrollHeight, behavior: "smooth" });
    } else {
      el.scrollTop = el.scrollHeight;
    }
  }, []);

  // Always jump straight to the very bottom whenever opening or switching a conversation
  useLayoutEffect(() => {
    const el = scrollRef.current;
    isPinnedToBottomRef.current = true;
    programmaticScrollUntilRef.current = Date.now() + 150;
    if (!el || isEmpty) return;
    el.scrollTop = el.scrollHeight;
    prevScrollTopRef.current = el.scrollTop;
    setShowJumpDown(false);
    if (turns.length > 0) {
      setActiveTurnId(turns[turns.length - 1].id);
    }
    const raf1 = requestAnimationFrame(() => {
      if (scrollRef.current && isPinnedToBottomRef.current) {
        scrollRef.current.scrollTop = scrollRef.current.scrollHeight;
      }
    });
    const raf2 = setTimeout(() => {
      if (scrollRef.current && isPinnedToBottomRef.current) {
        scrollRef.current.scrollTop = scrollRef.current.scrollHeight;
      }
    }, 60);
    return () => {
      cancelAnimationFrame(raf1);
      clearTimeout(raf2);
    };
  }, [activeConversationId, isEmpty]);

  // The queue, editor, and side panels can resize the viewport without new tokens.
  // Keep the latest output in view unless the reader has scrolled back.
  useLayoutEffect(() => {
    const el = scrollRef.current;
    if (!el) return;
    const resize = new ResizeObserver(() => {
      if (isPinnedToBottomRef.current) {
        el.scrollTop = el.scrollHeight;
        prevScrollTopRef.current = el.scrollTop;
      }
      setShowJumpDown(el.scrollHeight - el.scrollTop - el.clientHeight > 180);
      updateActiveTurnFromScroll();
    });
    resize.observe(el);
    return () => resize.disconnect();
  }, [isEmpty, updateActiveTurnFromScroll]);

  // Immediately scroll all the way to the bottom whenever the user sends a new message
  useLayoutEffect(() => {
    const sameConv = prevConvIdRef.current === activeConversationId;
    const isNewUserMessage =
      sameConv &&
      latestUserMessageId !== null &&
      latestUserMessageId !== prevLatestUserMsgRef.current;

    prevConvIdRef.current = activeConversationId;
    prevLatestUserMsgRef.current = latestUserMessageId;

    if (!isNewUserMessage) return;

    isPinnedToBottomRef.current = true;
    programmaticScrollUntilRef.current = Date.now() + 450;
    setShowJumpDown(false);
    const list = turnsRef.current;
    if (list.length > 0) {
      setActiveTurnId(list[list.length - 1].id);
    }

    const raf1 = requestAnimationFrame(() => {
      const el = scrollRef.current;
      if (!el) return;
      el.scrollTo({ top: el.scrollHeight, behavior: "smooth" });
    });
    const t1 = setTimeout(() => {
      if (scrollRef.current && isPinnedToBottomRef.current) {
        scrollRef.current.scrollTop = scrollRef.current.scrollHeight;
      }
    }, 120);
    return () => {
      cancelAnimationFrame(raf1);
      clearTimeout(t1);
    };
  }, [activeConversationId, latestUserMessageId]);

  // Stick to bottom during live streaming unless user intentionally scrolled up
  useEffect(() => {
    const el = scrollRef.current;
    if (!el || !isPinnedToBottomRef.current) return;
    if (Date.now() < programmaticScrollUntilRef.current) {
      el.scrollTo({ top: el.scrollHeight, behavior: "smooth" });
    } else {
      el.scrollTop = el.scrollHeight;
      prevScrollTopRef.current = el.scrollTop;
    }
  }, [messages, activeConv?.liveFocus, activeConv?.currentPlan]);

  const handleScroll = () => {
    const el = scrollRef.current;
    if (!el) return;
    const curTop = el.scrollTop;
    const scrolledUp = curTop < prevScrollTopRef.current - 2;
    prevScrollTopRef.current = curTop;

    const dist = el.scrollHeight - curTop - el.clientHeight;
    if (dist <= 2) {
      // A shrinking queue can clamp scrollTop upward even while pinned.
      isPinnedToBottomRef.current = true;
    } else if (scrolledUp) {
      // Any upward scroll (wheel, scrollbar thumb drag, trackpad, PageUp) immediately disengages auto-pin
      programmaticScrollUntilRef.current = 0;
      isPinnedToBottomRef.current = false;
    } else if (Date.now() >= programmaticScrollUntilRef.current) {
      isPinnedToBottomRef.current = dist < 120;
    } else if (dist < 24) {
      isPinnedToBottomRef.current = true;
    }
    setShowJumpDown(dist > 180);
    updateActiveTurnFromScroll();
  };

  const handleWheel = (e: React.WheelEvent<HTMLDivElement>) => {
    // Immediate disengagement if the user intentionally scrolls upward
    if (e.deltaY < 0 && e.currentTarget.scrollTop > 0) {
      programmaticScrollUntilRef.current = 0;
      isPinnedToBottomRef.current = false;
    }
  };

  const scrollToBottom = () => {
    forceScrollToBottom(true);
  };

  return (
    <div className="relative flex min-h-0 min-w-0 flex-1 overflow-hidden bg-[var(--bg-surface)]">
      {/* Main Centered Conversation Column (strictly separated from right activity card) */}
      <div className="relative flex min-h-0 min-w-0 flex-1 flex-col overflow-hidden">
        {isEmpty ? (
        <div className="flex flex-1 flex-col items-center justify-center overflow-x-hidden overflow-y-auto px-6 py-10">
          <div className="w-full max-w-[540px] text-center">
            <h1 className="text-[22px] font-medium tracking-tight text-[var(--text-primary)]">
              {t.chat.welcomeTitle}
            </h1>
            <p className="mt-2 inline-flex items-center gap-1.5 text-[12px] text-[var(--text-muted)]">
              <Folder className="h-3.5 w-3.5" />
              <span>{workspace.name}</span>
              <span className="opacity-50">·</span>
              <span className="max-w-[340px] truncate font-mono">{workspace.path}</span>
            </p>

            {!hasConfiguredModel && (
              <div className="mt-6">
                <button
                  type="button"
                  onClick={() => setSettingsOpen(true)}
                  className="inline-flex items-center gap-2 rounded-xl border border-[var(--border-strong)] bg-[var(--bg-elevated)] px-4 py-2.5 text-[12.5px] text-[var(--text-primary)] transition hover:bg-[var(--bg-hover)]"
                >
                  <Server className="h-3.5 w-3.5 text-[var(--text-muted)]" />
                  <span>
                    {isZh
                      ? "先添加模型供应商并加载模型"
                      : "Add a model provider and load models"}
                  </span>
                  <ArrowRight className="h-3.5 w-3.5 text-[var(--text-muted)]" />
                </button>
              </div>
            )}
          </div>
        </div>
      ) : (
        <div className="relative flex min-h-0 min-w-0 flex-1 flex-col overflow-hidden">
          {/* Left-edge Dot Timeline Navigator with Hover Preview & Edge Auto-Scroll */}
          <TurnNavigator
            turns={turns}
            activeTurnId={activeTurnId ?? turns[turns.length - 1]?.id ?? null}
            conversationId={activeConversationId}
            onSelectTurn={jumpToTurn}
          />

          <div
            ref={scrollRef}
            role="region"
            aria-label={isZh ? "对话记录" : "Conversation history"}
            onScroll={handleScroll}
            onWheel={handleWheel}
            className="min-w-0 flex-1 overflow-x-hidden overflow-y-auto px-6 py-6 sm:px-8"
          >
            <div
              className={`mx-auto w-full min-w-0 max-w-[760px] ${
                density === "compact" ? "space-y-4" : "space-y-6"
              }`}
            >
              <HistoryFileChecks.Provider value={sessionFiles.history}>
                {messages.map((msg) => (
                  <div
                    key={msg.id}
                    ref={(el) => {
                      if (el) messageNodeRefs.current[msg.id] = el;
                      else delete messageNodeRefs.current[msg.id];
                    }}
                    className="min-w-0 scroll-mt-4"
                  >
                    {msg.role === "user" ? (
                      <UserTurn msg={msg} workspacePath={activeConv?.workspacePath || workspace.path} />
                    ) : (
                      <AssistantTurn
                        msg={msg}
                        conversationId={activeConversationId}
                        conversationRunning={activeConv?.status === "running"}
                      />
                    )}
                  </div>
                ))}
              </HistoryFileChecks.Provider>
              <div className="h-4" />
            </div>
          </div>

          {showJumpDown && (
            <button
              type="button"
              onClick={scrollToBottom}
              className="absolute right-1/2 bottom-3 z-20 translate-x-1/2 rounded-full border border-[var(--border-strong)] bg-[var(--bg-elevated)] p-2 text-[var(--text-secondary)] shadow-md transition hover:text-[var(--text-primary)]"
              title={t.chat.jumpToLatest}
              aria-label={t.chat.jumpToLatest}
            >
              <ArrowDown className="h-3.5 w-3.5" />
            </button>
          )}
        </div>
      )}

      <Composer />
      </div>

      {/* Dedicated Right Lane for Activity Card (Commands · Subagents · Changes) */}
      <RightActivityCard sessionFiles={sessionFiles} />
    </div>
  );
};
