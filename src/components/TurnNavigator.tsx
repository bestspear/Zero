import React, { useCallback, useLayoutEffect, useRef, useState } from "react";
import type { AssistantMessage, HistoryPageRef, UserMessage } from "../types/agent";

type ChatMessage = UserMessage | AssistantMessage;

export interface TurnNavItem {
  id: string;
  anchorMessageId: string;
  prompt: string;
  responsePreview: string;
  createdAt: number;
}

const PREVIEW_LIMIT = 1024;

function stripMarkdown(md: string): string {
  return md
    .replace(/```[\s\S]*?```/g, " [code] ")
    .replace(/`([^`]+)`/g, "$1")
    .replace(/!\[[^\]]*\]\([^)]+\)/g, "")
    .replace(/\[([^\]]+)\]\([^)]+\)/g, "$1")
    .replace(/^#{1,6}\s+/gm, "")
    .replace(/[*_~>]+/g, "")
    .replace(/\s+/g, " ")
    .trim();
}

function statusPreview(status: AssistantMessage["status"] | undefined, isZh: boolean) {
  if (status === "cancelled") return isZh ? "已停止生成" : "Stopped by user";
  if (status === "error") return isZh ? "执行失败" : "Run failed";
  if (status === "waiting_approval") return isZh ? "等待审批" : "Awaiting approval";
  if (status === "streaming") return isZh ? "正在生成回复…" : "Generating response…";
  return "";
}

function formatTimeHHMM(ts: number): string {
  const d = new Date(ts);
  const hh = String(d.getHours()).padStart(2, "0");
  const mm = String(d.getMinutes()).padStart(2, "0");
  return `${hh}:${mm}`;
}

// A user prompt can be followed by multiple assistant messages (retries,
// callbacks). Reuse its preview only while all those snapshots still match.
const previews = new WeakMap<UserMessage, {
  isZh: boolean;
  replies: ChatMessage[];
  item: TurnNavItem;
}>();

export function buildTurnNavItems(messages: ChatMessage[], isZh: boolean): TurnNavItem[] {
  const turns: TurnNavItem[] = [];
  for (let i = 0; i < messages.length;) {
    const cur = messages[i];
    // An archive boundary, retry or background callback can leave a leading
    // assistant message. It is not another user question.
    if (cur.role !== "user") {
      i++;
      continue;
    }
    let end = i + 1;
    while (end < messages.length && messages[end].role === "assistant") end++;
    const cached = previews.get(cur);
    if (cached && cached.isZh === isZh && cached.replies.length === end - i - 1 &&
        cached.replies.every((reply, index) => reply === messages[i + 1 + index])) {
      turns.push(cached.item);
      i = end;
      continue;
    }

    let respText = "";
    let toolCount = 0;
    let latestStatus: AssistantMessage["status"] | undefined;
    for (let j = i + 1; j < end; j++) {
      const asst = messages[j];
      if (asst.role !== "assistant") continue;
      latestStatus = asst.status;
      for (const b of asst.blocks) {
        if (b.kind === "tool_call") {
          toolCount++;
        } else if (respText.length < PREVIEW_LIMIT && b.kind === "text" && /\S/.test(b.content)) {
          if (respText) respText += " ";
          respText += b.content.slice(0, PREVIEW_LIMIT - respText.length);
        }
      }
    }

    const prompt = cached?.isZh === isZh ? cached.item.prompt :
      cur.content.trimStart().slice(0, PREVIEW_LIMIT).replace(/\s+/g, " ").trim() || attachmentLabel(isZh);
    const responsePreview = stripMarkdown(respText) || statusPreview(latestStatus, isZh) || (
      toolCount > 0 ? (isZh ? `执行了 ${toolCount} 次工具调用` : `Executed ${toolCount} tool calls`) :
      isZh ? "等待回复" : "Awaiting response"
    );
    const item = cached?.item.prompt === prompt && cached.item.responsePreview === responsePreview
      ? cached.item : { id: cur.id, anchorMessageId: cur.id, prompt, responsePreview, createdAt: cur.createdAt };
    previews.set(cur, { isZh, replies: messages.slice(i + 1, end), item });
    turns.push(item);
    i = end;
  }
  return turns;
}

function attachmentLabel(isZh: boolean) {
  return isZh ? "（附件消息）" : "(Attachment)";
}

// Page indexes contain prompts in transcript order. Never sort by timestamps
// (interjections can share a timestamp) or merge prompts with identical text.
type Navigation = NonNullable<HistoryPageRef["navigation"]>;
const pagePreviews = new WeakMap<Navigation, { isZh: boolean; items: TurnNavItem[] }>();
export function buildArchivedTurnNavItems(refs: HistoryPageRef[], isZh: boolean): TurnNavItem[] {
  const turns: TurnNavItem[] = [];
  for (const { navigation } of refs) {
    if (!navigation?.length) continue;
    let cached = pagePreviews.get(navigation);
    if (!cached || cached.isZh !== isZh) {
      const items = navigation.map(({ id, prompt, createdAt, responsePreview }) => ({
        id, anchorMessageId: id, createdAt,
        prompt: prompt.trim() || attachmentLabel(isZh),
        responsePreview: responsePreview || (isZh ? "点击查看该轮对话" : "View this turn"),
      }));
      cached = { isZh, items };
      pagePreviews.set(navigation, cached);
    }
    for (const item of cached.items) turns.push(item);
  }
  return turns;
}

interface TurnNavigatorProps {
  turns: TurnNavItem[];
  activeTurnId: string | null;
  conversationId: string;
  onSelectTurn: (anchorMessageId: string) => void;
}

type MarkerProps = Omit<TurnNavigatorProps, "conversationId">;

// Streaming the current response updates its preview, not every marker.
const TurnMarkers = React.memo(function TurnMarkers({ turns, activeTurnId, onSelectTurn }: MarkerProps) {
  return turns.map((turn, index) => {
    const active = turn.id === activeTurnId;
    return (
      <button
        key={turn.id}
        type="button"
        data-turn-id={turn.id}
        aria-current={active ? "step" : undefined}
        aria-label={`Turn ${index + 1}: ${turn.prompt.slice(0, 40)}`}
        tabIndex={active ? 0 : -1}
        onClick={() => onSelectTurn(turn.anchorMessageId)}
        className="group/turn flex h-[18px] w-7 shrink-0 cursor-pointer items-center justify-center rounded focus-visible:outline-1 focus-visible:outline-[var(--border-strong)]"
      >
        <span className={`rounded-full transition-all duration-100 group-hover/turn:size-2 group-hover/turn:bg-[var(--text-primary)] ${
          active ? "size-[6px] bg-[var(--text-secondary)]" : "size-[5px] bg-[var(--text-muted)]/45"
        }`} />
      </button>
    );
  });
}, (prev, next) =>
  prev.activeTurnId === next.activeTurnId && prev.onSelectTurn === next.onSelectTurn &&
  prev.turns.length === next.turns.length && prev.turns.every((item, index) => {
    const other = next.turns[index];
    return item === other || (item.id === other.id && item.prompt === other.prompt &&
      item.anchorMessageId === other.anchorMessageId);
  }));

type Preview = { id: string; top: number };

export const TurnNavigator = React.memo(function TurnNavigator({
  turns,
  activeTurnId,
  conversationId,
  onSelectTurn,
}: TurnNavigatorProps) {
  const containerRef = useRef<HTMLDivElement>(null);
  const railRef = useRef<HTMLDivElement>(null);
  const pointerY = useRef<number | null>(null);
  const hoverAnchor = useRef<{ id: string; center: number } | null>(null);
  const scrollTimer = useRef<ReturnType<typeof setInterval> | undefined>(undefined);
  const [preview, setPreview] = useState<Preview | null>(null);
  const [edges, setEdges] = useState({ up: false, down: false });
  const count = turns.length;
  const selectedId = activeTurnId && turns.some(turn => turn.id === activeTurnId)
    ? activeTurnId : turns.at(-1)?.id ?? null;
  const empty = count === 0;

  const updateEdges = useCallback(() => {
    const rail = railRef.current;
    if (!rail) return;
    const up = rail.scrollTop > 2;
    const down = rail.scrollTop + rail.clientHeight < rail.scrollHeight - 2;
    setEdges(prev => prev.up === up && prev.down === down ? prev : { up, down });
  }, []);

  const showPreview = useCallback((button?: HTMLElement | null) => {
    const rail = railRef.current;
    const container = containerRef.current;
    const id = button?.dataset.turnId;
    if (!rail || !container || !button || !id) {
      hoverAnchor.current = null;
      setPreview(null);
      return;
    }
    const bounds = container.getBoundingClientRect();
    const rect = button.getBoundingClientRect();
    const center = rect.top + rect.height / 2;
    hoverAnchor.current = { id, center };
    const inset = Math.min(80, bounds.height / 2);
    const top = Math.max(bounds.top + inset, Math.min(bounds.bottom - inset, center)) - rail.getBoundingClientRect().top;
    setPreview(prev => prev?.id === id && Math.abs(prev.top - top) < 0.5 ? prev : { id, top });
  }, []);

  // A wheel or trackpad can move the rail under a stationary pointer. Query
  // the button at its new position so preview, highlight and click agree.
  const previewUnderPointer = useCallback(() => {
    const rail = railRef.current;
    const y = pointerY.current;
    if (!rail || y === null) return;
    const rect = rail.getBoundingClientRect();
    const button = document.elementFromPoint(rect.left + rect.width / 2, y)?.closest<HTMLElement>("[data-turn-id]");
    showPreview(button && rail.contains(button) ? button : null);
  }, [showPreview]);

  const stopAutoScroll = useCallback(() => {
    clearInterval(scrollTimer.current);
    scrollTimer.current = undefined;
  }, []);

  // Keep a short dwell at the edge so a pointer moving to click an end
  // marker does not inadvertently select a different turn.
  const startEdgeScroll = useCallback(() => {
    const rail = railRef.current;
    if (!rail || rail.scrollHeight <= rail.clientHeight || scrollTimer.current !== undefined) return;
    const direction = () => {
      const y = pointerY.current;
      if (y === null) return 0;
      const rect = rail.getBoundingClientRect();
      const zone = Math.min(24, rect.height / 4);
      if (y < rect.top + zone && rail.scrollTop > 0) return -1;
      if (y > rect.bottom - zone && rail.scrollTop + rail.clientHeight < rail.scrollHeight - 1) return 1;
      return 0;
    };
    if (!direction()) return;
    const start = performance.now();
    scrollTimer.current = setInterval(() => {
      const sign = direction();
      if (!sign) return stopAutoScroll();
      if (performance.now() - start > 350) rail.scrollTop += sign * 6;
    }, 32);
  }, [stopAutoScroll]);

  const alignRail = useCallback(() => {
    const rail = railRef.current;
    if (!rail) return;
    // Indexes for older sessions may arrive in batches. Keep the hovered
    // question stationary as earlier entries are prepended.
    const anchor = hoverAnchor.current;
    if (anchor && pointerY.current !== null) {
      const button = rail.querySelector<HTMLElement>(`[data-turn-id="${CSS.escape(anchor.id)}"]`);
      if (button) {
        const rect = button.getBoundingClientRect();
        rail.scrollTop += rect.top + rect.height / 2 - anchor.center;
      }
      previewUnderPointer();
    } else {
      const active = rail.querySelector<HTMLElement>('[aria-current="step"]');
      if (active) {
        const rect = active.getBoundingClientRect();
        const box = rail.getBoundingClientRect();
        if (rect.top < box.top + 12) rail.scrollTop += rect.top - box.top - 12;
        else if (rect.bottom > box.bottom - 12) rail.scrollTop += rect.bottom - box.bottom + 12;
      }
    }
    updateEdges();
  }, [previewUnderPointer, updateEdges]);

  useLayoutEffect(() => {
    pointerY.current = null;
    showPreview();
    return stopAutoScroll;
  }, [conversationId, empty, showPreview, stopAutoScroll]);

  useLayoutEffect(() => {
    alignRail();
  }, [alignRail, selectedId, conversationId, count]);

  useLayoutEffect(() => {
    const rail = railRef.current;
    if (!rail) return;
    const resize = new ResizeObserver(alignRail);
    resize.observe(rail);
    return () => resize.disconnect();
  }, [alignRail, empty, conversationId]);

  const hoveredIdx = preview ? turns.findIndex(turn => turn.id === preview.id) : -1;
  const hoveredTurn = turns[hoveredIdx];
  if (empty) return null;

  return (
    <div ref={containerRef} className="pointer-events-none absolute inset-y-4 left-1.5 z-20 flex items-center">
      <div className="pointer-events-auto relative flex max-h-[min(68vh,100%)] flex-col opacity-55 transition-opacity duration-150 hover:opacity-100">
        {edges.up && (
          <div className="pointer-events-none absolute top-0 right-0 left-0 z-10 h-5 bg-gradient-to-b from-[var(--bg-surface)] to-transparent" />
        )}
        <div
          ref={railRef}
          data-turn-rail
          className="flex min-h-0 flex-col items-center overflow-y-auto overscroll-contain py-1.5 [scrollbar-width:none] [&::-webkit-scrollbar]:hidden"
          onMouseMove={e => {
            pointerY.current = e.clientY;
            previewUnderPointer();
            if (!e.buttons) startEdgeScroll();
          }}
          onMouseLeave={() => {
            pointerY.current = null;
            stopAutoScroll();
            showPreview();
          }}
          onScroll={() => {
            updateEdges();
            previewUnderPointer();
          }}
          onWheel={stopAutoScroll}
          onMouseDown={stopAutoScroll}
          onFocus={e => {
            if (e.target.matches(":focus-visible")) showPreview(e.target);
          }}
          onBlur={() => { if (pointerY.current === null) showPreview(); }}
          onKeyDown={e => {
            const rail = e.currentTarget;
            const button = e.target as HTMLElement;
            const target = e.key === "ArrowUp" ? button.previousElementSibling :
              e.key === "ArrowDown" ? button.nextElementSibling :
              e.key === "Home" ? rail.firstElementChild : e.key === "End" ? rail.lastElementChild : null;
            if (!(target instanceof HTMLButtonElement)) return;
            e.preventDefault();
            pointerY.current = null;
            stopAutoScroll();
            target.focus();
            showPreview(target);
          }}
        >
          <TurnMarkers turns={turns} activeTurnId={selectedId} onSelectTurn={onSelectTurn} />
        </div>
        {edges.down && (
          <div className="pointer-events-none absolute right-0 bottom-0 left-0 z-10 h-5 bg-gradient-to-t from-[var(--bg-surface)] to-transparent" />
        )}
        {hoveredTurn && preview && (
          <div
            data-turn-preview={hoveredTurn.id}
            style={{ top: preview.top, transform: "translateY(-50%)", boxShadow: "var(--shadow-popover)" }}
            className="pointer-events-none absolute left-full ml-2.5 w-[310px] rounded-xl border border-[var(--border-strong)] bg-[var(--bg-elevated)] px-4 py-3 text-left [overflow-wrap:anywhere]"
          >
            <div className="line-clamp-2 text-[13px] font-semibold leading-snug text-[var(--text-primary)]">
              {hoveredTurn.prompt}
            </div>
            <div className="mt-1.5 line-clamp-3 text-[12px] leading-relaxed text-[var(--text-secondary)]">
              {hoveredTurn.responsePreview}
            </div>
            <div className="mt-2.5 flex items-center justify-between font-mono text-[11px] text-[var(--text-muted)]">
              <span>{hoveredIdx + 1} of {count}</span>
              <span>{formatTimeHHMM(hoveredTurn.createdAt)}</span>
            </div>
          </div>
        )}
      </div>
    </div>
  );
}, (prev, next) =>
  prev.conversationId === next.conversationId && prev.activeTurnId === next.activeTurnId &&
  prev.onSelectTurn === next.onSelectTurn && prev.turns.length === next.turns.length &&
  prev.turns.every((turn, i) => turn === next.turns[i]));
