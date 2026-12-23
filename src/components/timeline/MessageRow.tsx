import React, { useCallback } from "react";
import type { Locale } from "../../i18n/translations";
import type { AssistantMessage, ModelRetryState, UserMessage, TimelineMessage } from "../../types/agent";
import { timelineMessage } from "../TimelineBlocks";
import { AssistantTurn, UserTurn } from "./MessageTurns";

export function visibleMessages(messages: TimelineMessage[]) {
  return messages.map(msg => msg.role === "assistant" ? timelineMessage(msg) : msg)
    .filter(msg => msg.role === "user" || msg.status !== "done" || msg.blocks.length > 0);
}

export const MessageRow = React.memo(function MessageRow({
  msg, nodes, compact, conversationId, workspacePath, locale, running, retry, pageKey,
}: {
  msg: UserMessage | AssistantMessage;
  nodes: React.RefObject<Record<string, HTMLDivElement | null>>;
  compact: boolean;
  conversationId: string;
  workspacePath: string;
  locale: Locale;
  running: boolean;
  retry?: ModelRetryState;
  pageKey?: string;
}) {
  const id = msg.id;
  const register = useCallback((el: HTMLDivElement | null) => {
    if (el) nodes.current[id] = el;
    else delete nodes.current[id];
  }, [id, nodes]);
  return (
    <div ref={register} data-message-id={id} data-user-turn={msg.role === "user" ? id : undefined} data-history-page={pageKey} className={`min-w-0 scroll-mt-4 ${
      msg.role === "user" ? compact ? "mb-1" : "mb-2" : compact ? "mb-4" : "mb-6"
    }`}>
      {msg.role === "user" ? (
        <UserTurn msg={msg} workspacePath={workspacePath} locale={locale} />
      ) : (
        <AssistantTurn msg={msg} archived={!!pageKey} conversationId={conversationId} conversationRunning={running}
          workspacePath={workspacePath} locale={locale} retry={retry} />
      )}
    </div>
  );
});
