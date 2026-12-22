import React, { useCallback, useLayoutEffect, useMemo, useRef, useState } from "react";
import { ArrowDown, ArrowRight, Folder, Server } from "lucide-react";
import { resolveConversationModel, useAppStore, useI18n } from "../store/useAppStore";
import { HistoryFileChecks, useCurrentSessionFiles } from "../store/useSessionFiles";
import { timelineMessage } from "./TimelineBlocks";
import { Composer } from "./Composer";
import { RightActivityCard } from "./RightActivityCard";
import { AssistantTurn, UserTurn } from "./timeline/MessageTurns";
import { buildTurnNavItems, TurnNavigator } from "./TurnNavigator";

export const ChatStage: React.FC = () => {
  const t = useI18n();
  const sessionFiles = useCurrentSessionFiles();
  const locale = useAppStore((s) => s.locale);
  const activeConv = useAppStore((s) =>
    s.conversations.find((c) => c.id === s.activeConversationId)
  );
  const workspace = useAppStore((s) => s.workspace);
  const agentConfig = useAppStore((s) => s.agentConfig);
  const openSettingsTab = useAppStore((s) => s.openSettingsTab);
  const density = useAppStore((s) => s.density);
  const activeConversationId = activeConv?.id ?? "";
  const scrollRef = useRef<HTMLDivElement>(null);
  const messageNodeRefs = useRef<Record<string, HTMLDivElement | null>>({});
  const [showJumpDown, setShowJumpDown] = useState(false);
  const [activeTurnId, setActiveTurnId] = useState<string | null>(null);

  // Drop completed plan-only turns, but keep live status, retries,
  // cancellations and errors even when there are no visible blocks yet.
  const messages = useMemo(
    () => (activeConv?.messages ?? [])
      .map(msg => msg.role === "assistant" ? timelineMessage(msg) : msg)
      .filter(msg => msg.role === "user" || msg.status !== "done" || msg.blocks.length > 0),
    [activeConv?.messages]
  );
  const isEmpty = messages.length === 0;
  const isZh = locale === "zh-CN";

  const latestUserMessageId = useMemo(() => {
    for (let i = messages.length - 1; i >= 0; i--) {
      if (messages[i].role === "user") return messages[i].id;
    }
    return null;
  }, [messages]);

  const isPinnedToBottomRef = useRef(true);
  const prevScrollTopRef = useRef(0);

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
    isPinnedToBottomRef.current = false;
    setActiveTurnId(anchorMessageId);
    node.scrollIntoView({ behavior: "smooth", block: "start" });
  }, []);

  const hasConfiguredModel = Boolean(resolveConversationModel(activeConv, agentConfig));

  // Pin once on navigation or a real send. Queuing a draft doesn't change
  // the latest user message, and must not override a reader's position.
  useLayoutEffect(() => {
    const el = scrollRef.current;
    isPinnedToBottomRef.current = true;
    setShowJumpDown(false);
    if (!el) return;
    el.scrollTop = el.scrollHeight;
    prevScrollTopRef.current = el.scrollTop;
    setActiveTurnId(turnsRef.current.at(-1)?.id ?? null);
  }, [activeConversationId, latestUserMessageId, isEmpty]);

  const syncScroll = useCallback((resized: boolean) => {
    const el = scrollRef.current;
    if (!el) return;
    const distance = el.scrollHeight - el.clientHeight - el.scrollTop;
    const movement = el.scrollTop - prevScrollTopRef.current;
    // ResizeObserver may run before the scroll event for a thumb drag
    // or PageUp. Check the actual position before moving the viewport.
    if (distance <= 2) {
      isPinnedToBottomRef.current = true;
    } else if (movement < -2) {
      isPinnedToBottomRef.current = false;
    } else if (movement > 0 && distance < 24) {
      isPinnedToBottomRef.current = true;
    }
    if (resized && isPinnedToBottomRef.current) el.scrollTop = el.scrollHeight;
    prevScrollTopRef.current = el.scrollTop;
    setShowJumpDown(el.scrollHeight - el.scrollTop - el.clientHeight > 180);
    updateActiveTurnFromScroll();
  }, [updateActiveTurnFromScroll]);

  // Follow actual size changes in both the viewport (queue, goals, editor)
  // and the content (streaming text, collapsed reasoning, loaded images).
  useLayoutEffect(() => {
    const el = scrollRef.current;
    if (!el) return;
    const resize = new ResizeObserver(() => syncScroll(true));
    resize.observe(el);
    if (el.firstElementChild) resize.observe(el.firstElementChild);
    return () => resize.disconnect();
  }, [isEmpty, syncScroll]);

  const handleWheel = (e: React.WheelEvent<HTMLDivElement>) => {
    if (e.deltaY < 0 && e.currentTarget.scrollTop > 0) isPinnedToBottomRef.current = false;
  };

  const scrollToBottom = () => {
    const el = scrollRef.current;
    if (!el) return;
    isPinnedToBottomRef.current = true;
    setShowJumpDown(false);
    el.scrollTo({ top: el.scrollHeight, behavior: "smooth" });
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
                  onClick={() => openSettingsTab("providers")}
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
            onScroll={() => syncScroll(false)}
            onWheel={handleWheel}
            className="min-w-0 flex-1 overflow-x-hidden overflow-y-auto px-6 py-6 sm:px-8"
          >
            <div
              className="mx-auto w-full min-w-0 max-w-[760px]"
            >
              <HistoryFileChecks.Provider value={sessionFiles.history}>
                {messages.map((msg) => (
                  <div
                    key={msg.id}
                    ref={(el) => {
                      if (el) messageNodeRefs.current[msg.id] = el;
                      else delete messageNodeRefs.current[msg.id];
                    }}
                    className={`min-w-0 scroll-mt-4 last:mb-0 ${
                      msg.role === "user"
                        ? density === "compact" ? "mb-1" : "mb-2"
                        : density === "compact" ? "mb-4" : "mb-6"
                    }`}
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
