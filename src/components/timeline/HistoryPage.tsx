import { memo, useEffect, useLayoutEffect, useRef, useState, type RefObject } from "react";
import type { Locale } from "../../i18n/translations";
import type { HistoryPageRef, TimelineMessage } from "../../types/agent";
import { readPage, repairLoadedPage } from "./historyIndexRepair";
import { MessageRow, visibleMessages } from "./MessageRow";

export const HistoryPage = memo(function HistoryPage({
  page, index, conversationId, locale, workspacePath, compact, nodes, measure,
}: {
  page: HistoryPageRef;
  index: number;
  conversationId: string;
  locale: Locale;
  workspacePath: string;
  compact: boolean;
  nodes: RefObject<Record<string, HTMLDivElement | null>>;
  measure: () => void;
}) {
  const [messages, setMessages] = useState<TimelineMessage[] | null>();
  const [attempt, setAttempt] = useState(0);
  // Keyed by conversation and page checksum. A new index for the same page
  // should not cancel an in-flight read or clear expanded details.
  const original = useRef(page);
  useEffect(() => {
    let disposed = false;
    const ref = original.current;
    void readPage(ref, conversationId).then(rows => {
      if (disposed) return;
      setMessages(visibleMessages(rows));
      if (!ref.navigation) repairLoadedPage(conversationId, ref, rows);
    }).catch(() => { if (!disposed) setMessages(null); });
    return () => { disposed = true; };
  }, [conversationId, attempt]);
  useLayoutEffect(() => { if (messages) measure(); }, [measure, messages]);

  const zh = locale === "zh-CN";
  return (
    <section data-history-index={index} data-state={messages ? "ready" : messages === null ? "error" : "loading"}
      className="flow-root min-w-0" style={messages ? undefined : { height: page.estimatedHeight ?? page.count * 100 }}>
      {messages ? messages.map(msg => (
        <MessageRow key={msg.id} msg={msg} nodes={nodes} compact={compact} conversationId={conversationId}
          pageKey={page.key} workspacePath={workspacePath} locale={locale} running={false} />
      )) : (
        <div className="sticky top-10 flex justify-center py-3 text-xs text-[var(--text-muted)]">
          {messages === null ? (
            <button type="button" onClick={() => { setMessages(undefined); setAttempt(n => n + 1); }}
              className="rounded-lg bg-[var(--bg-elevated)] px-3 py-2 text-rose-500">
              {zh ? "消息加载失败，点击重试" : "Couldn’t load messages. Retry"}
            </button>
          ) : <span role="status">{zh ? "正在加载消息…" : "Loading messages…"}</span>}
        </div>
      )}
    </section>
  );
});
