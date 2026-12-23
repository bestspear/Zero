import React, { useCallback, useLayoutEffect, useMemo, useRef, useState } from "react";
import { ArrowDown, ArrowRight, Folder, Server } from "lucide-react";
import { resolveConversationModel, useAppStore, useI18n } from "../store/useAppStore";
import { HistoryFileChecks, useCurrentSessionFiles } from "../store/useSessionFiles";
import { MessageRow, visibleMessages } from "./timeline/MessageRow";
import { Composer } from "./Composer";
import { RightActivityCard } from "./RightActivityCard";
import { HistoryPage } from "./timeline/HistoryPage";
import { useHistoryWindow } from "./timeline/useHistoryWindow";
import { buildArchivedTurnNavItems, buildTurnNavItems, TurnNavigator } from "./TurnNavigator";

const MemoActivityCard = React.memo(RightActivityCard);

export const ChatStage = React.memo(function ChatStage() {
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
  const isPinnedToBottomRef = useRef(true);
  const prevScrollTopRef = useRef(0);
  const liveAnchor = useRef<{ session: string; message: string; inset: number } | null>(null);
  const isZh = locale === "zh-CN";
  const messages = useMemo(() => visibleMessages(activeConv?.messages ?? []), [activeConv?.messages]);
  const isEmpty = !messages.length && !activeConv?.historyPages?.length;
  const archivedTurns = useMemo(() => buildArchivedTurnNavItems(activeConv?.historyPages ?? [], isZh),
    [activeConv?.historyPages, isZh]);
  const liveTurns = useMemo(() => buildTurnNavItems(messages, isZh), [messages, isZh]);
  const turns = useMemo(() => archivedTurns.concat(liveTurns), [archivedTurns, liveTurns]);
  const turnsRef = useRef(turns);
  turnsRef.current = turns;
  const latestUserMessageId = liveTurns.at(-1)?.id;

  const updateActiveTurnFromScroll = useCallback(() => {
    const el = scrollRef.current;
    const list = turnsRef.current;
    if (!el || !list.length) return;
    if (el.scrollHeight - el.scrollTop - el.clientHeight < 3) {
      setActiveTurnId(list.at(-1)!.id);
      return;
    }
    const line = el.getBoundingClientRect().top + 48;
    // Only mounted question rows have geometry. The complete marker list
    // remains in transcript order even across unloaded pages and callbacks.
    const anchors = el.querySelectorAll<HTMLElement>("[data-user-turn]");
    let low = 0, high = anchors.length;
    while (low < high) {
      const mid = (low + high) >>> 1;
      if (anchors[mid].getBoundingClientRect().top <= line) low = mid + 1;
      else high = mid;
    }
    if (low) {
      const row = anchors[low - 1];
      setActiveTurnId(row.dataset.userTurn!);
      return row;
    } else if (anchors.length) {
      const first = list.findIndex(item => item.id === anchors[0].dataset.userTurn);
      setActiveTurnId(list[Math.max(0, first - 1)].id);
    }
  }, []);

  const history = useHistoryWindow(activeConversationId, activeConv?.historyPages, scrollRef, messageNodeRefs,
    isPinnedToBottomRef, prevScrollTopRef, updateActiveTurnFromScroll);
  const { start, end, refs, sync, locate, cancel } = history;
  const jumpToTurn = useCallback((messageId: string) => {
    liveAnchor.current = null;
    isPinnedToBottomRef.current = false;
    cancel();
    if (!locate(messageId)) {
      messageNodeRefs.current[messageId]?.scrollIntoView({ block: "start" });
    }
    setActiveTurnId(messageId);
  }, [cancel, locate]);

  const hasConfiguredModel = isEmpty && Boolean(resolveConversationModel(activeConv, agentConfig));
  const scrollToBottom = useCallback(() => {
    const el = scrollRef.current;
    liveAnchor.current = null;
    isPinnedToBottomRef.current = true;
    cancel();
    setShowJumpDown(false);
    if (!el) return;
    el.scrollTop = el.scrollHeight;
    prevScrollTopRef.current = el.scrollTop;
    setActiveTurnId(turnsRef.current.at(-1)?.id ?? null);
  }, [cancel]);

  // A new user submission can follow the live stream. Index repairs, page
  // loads and background completions must never force a reader to the end.
  useLayoutEffect(scrollToBottom, [scrollToBottom, activeConversationId, latestUserMessageId, isEmpty]);

  // While the reader is in the live tail, a background write may relocate
  // that very turn to disk. Follow its stable ID through the transition.
  useLayoutEffect(() => {
    const anchor = liveAnchor.current;
    const el = scrollRef.current;
    if (!anchor || anchor.session !== activeConversationId || isPinnedToBottomRef.current || !el) return;
    const node = messageNodeRefs.current[anchor.message];
    if (!node) {
      locate(anchor.message, anchor.inset);
    } else {
      el.scrollTop += node.getBoundingClientRect().top - el.getBoundingClientRect().top - anchor.inset;
      prevScrollTopRef.current = el.scrollTop;
    }
  }, [activeConversationId, locate]);

  const syncScroll = useCallback((resized: boolean) => {
    const el = scrollRef.current;
    if (!el) return;
    const distance = el.scrollHeight - el.clientHeight - el.scrollTop;
    const movement = el.scrollTop - prevScrollTopRef.current;
    if (movement < -2) isPinnedToBottomRef.current = false;
    else if (distance <= 2 || (movement > 0 && distance < 24)) isPinnedToBottomRef.current = true;
    if (resized && isPinnedToBottomRef.current) el.scrollTop = el.scrollHeight;
    prevScrollTopRef.current = el.scrollTop;
    sync();
    setShowJumpDown(el.scrollHeight - el.clientHeight - el.scrollTop > 96);
    const row = updateActiveTurnFromScroll();
    if (!resized) {
      liveAnchor.current = row && !row.dataset.historyPage && !isPinnedToBottomRef.current
        ? { session: activeConversationId, message: row.dataset.userTurn!,
            inset: row.getBoundingClientRect().top - el.getBoundingClientRect().top }
        : null;
    }
  }, [sync, updateActiveTurnFromScroll, activeConversationId]);

  useLayoutEffect(() => {
    const el = scrollRef.current;
    if (!el) return;
    syncScroll(true);
    const resize = new ResizeObserver(() => syncScroll(true));
    resize.observe(el);
    if (el.firstElementChild) resize.observe(el.firstElementChild);
    return () => resize.disconnect();
  }, [isEmpty, syncScroll]);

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
            data-history-pages={end - start}
            data-history-live={end === refs.length}
            data-history-total={refs.length}
            aria-label={isZh ? "对话记录" : "Conversation history"}
            onScroll={() => syncScroll(false)}
            onWheel={e => {
              cancel();
              if (e.deltaY < 0) isPinnedToBottomRef.current = false;
            }}
            style={{ overflowAnchor: "none" }}
            className="min-w-0 flex-1 overflow-x-hidden overflow-y-auto px-6 py-6 sm:px-8"
          >
            <div
              className="mx-auto w-full min-w-0 max-w-[760px]"
            >
              <HistoryFileChecks.Provider value={sessionFiles.history}>
                {refs.length > 0 && (
                  <div ref={history.archive} className="relative overflow-clip" style={{ height: history.extent }}>
                    <div ref={history.layer} data-first-page={start} data-end-page={end} className="absolute inset-x-0 top-0">
                      {refs.slice(start, end).map((page, i) => (
                        <HistoryPage key={activeConversationId + ":" + page.key} page={page} index={start + i}
                          nodes={messageNodeRefs} compact={density === "compact"} measure={history.measure}
                          conversationId={activeConversationId} workspacePath={activeConv?.workspacePath || workspace.path}
                          locale={locale} />
                      ))}
                    </div>
                  </div>
                )}
                {messages.map((msg) => {
                  const running = msg.role === "assistant" && msg.status === "streaming" && activeConv?.status === "running";
                  return (
                    <MessageRow key={msg.id} msg={msg} nodes={messageNodeRefs} compact={density === "compact"}
                      workspacePath={activeConv?.workspacePath || workspace.path} locale={locale}
                      conversationId={activeConversationId} running={running}
                      retry={running && activeConv.activeRunId === msg.runId ? activeConv.liveRetry : undefined} />
                  );
                })}
              </HistoryFileChecks.Provider>
              <div className="h-4" />
            </div>
          </div>

          {showJumpDown && (
            <button
              type="button"
              data-history-latest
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
      <MemoActivityCard sessionFiles={sessionFiles} />
    </div>
  );
});
