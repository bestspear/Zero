import React, { useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState } from "react";
import type { AssistantMessage, UserMessage } from "../types/agent";

type ChatMessage = UserMessage | AssistantMessage;

export interface TurnNavItem {
  id: string;
  anchorMessageId: string;
  prompt: string;
  responsePreview: string;
  createdAt: number;
}

function stripMarkdown(md: string): string {
  // Only three lines are visible. Keep parsing costs bounded as long replies stream.
  return md.slice(0, 1024)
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

export function buildTurnNavItems(messages: ChatMessage[], isZh: boolean): TurnNavItem[] {
  const turns: TurnNavItem[] = [];
  let i = 0;
  while (i < messages.length) {
    const cur = messages[i];
    if (cur.role === "user") {
      const promptText = cur.content.replace(/\s+/g, " ").trim() || (isZh ? "（附件消息）" : "(Attachment)");
      let respText = "";
      let toolCount = 0;
      let latestStatus: AssistantMessage["status"] | undefined;
      let j = i + 1;
      while (j < messages.length && messages[j].role === "assistant") {
        const asst = messages[j];
        if (asst.role === "assistant") {
          latestStatus = asst.status;
          for (const b of asst.blocks) {
            if (b.kind === "text" && b.content.trim()) {
              respText = respText ? `${respText} ${b.content}` : b.content;
            } else if (b.kind === "tool_call") {
              toolCount += 1;
            }
          }
        }
        j++;
      }
      const cleanResp = stripMarkdown(respText);
      const preview =
        cleanResp ||
        statusPreview(latestStatus, isZh) ||
        (toolCount > 0
          ? isZh
            ? `执行了 ${toolCount} 次工具调用`
            : `Executed ${toolCount} tool calls`
          : isZh
            ? "等待回复"
            : "Awaiting response");

      turns.push({
        id: cur.id,
        anchorMessageId: cur.id,
        prompt: promptText,
        responsePreview: preview,
        createdAt: cur.createdAt,
      });
      i = j;
    } else {
      // Standalone assistant message (e.g. async callback wakeup)
      let respText = "";
      let firstSummary = "";
      for (const b of cur.blocks) {
        if (b.kind === "text" && b.content.trim()) {
          respText = respText ? `${respText} ${b.content}` : b.content;
        } else if (!firstSummary && b.kind === "tool_call") {
          firstSummary = b.summary;
        }
      }
      turns.push({
        id: cur.id,
        anchorMessageId: cur.id,
        prompt: firstSummary || (isZh ? "异步回调 / 续跑" : "Async Callback"),
        responsePreview: stripMarkdown(respText) || statusPreview(cur.status, isZh) || firstSummary || "…",
        createdAt: cur.createdAt,
      });
      i++;
    }
  }
  return turns;
}

interface TurnNavigatorProps {
  turns: TurnNavItem[];
  activeTurnId: string | null;
  conversationId: string;
  onSelectTurn: (anchorMessageId: string) => void;
}

const HOT_ZONE_PX = 44;

export const TurnNavigator: React.FC<TurnNavigatorProps> = ({
  turns,
  activeTurnId,
  conversationId,
  onSelectTurn,
}) => {
  const containerRef = useRef<HTMLDivElement>(null);
  const railWrapperRef = useRef<HTMLDivElement>(null);
  const railRef = useRef<HTMLDivElement>(null);
  const dotRefs = useRef<Array<HTMLButtonElement | null>>([]);
  const pointerYRef = useRef<number | null>(null);
  const rafRef = useRef<number | null>(null);

  const [hoveredIdx, setHoveredIdx] = useState<number | null>(null);
  const [cardTopPx, setCardTopPx] = useState<number>(0);
  const [scrollEdge, setScrollEdge] = useState<{ canUp: boolean; canDown: boolean }>({
    canUp: false,
    canDown: false,
  });
  const turnsCountRef = useRef(turns.length);
  turnsCountRef.current = turns.length;

  const updateEdgeHints = useCallback(() => {
    const rail = railRef.current;
    if (!rail) return;
    const canUp = rail.scrollTop > 2;
    const canDown = rail.scrollTop + rail.clientHeight < rail.scrollHeight - 2;
    setScrollEdge((prev) =>
      prev.canUp === canUp && prev.canDown === canDown ? prev : { canUp, canDown }
    );
  }, []);

  // Reset hover preview when switching conversations
  useEffect(() => {
    setHoveredIdx(null);
    pointerYRef.current = null;
  }, [conversationId]);

  // Scroll rail to bottom whenever opening/switching conversation or when new turns append
  useLayoutEffect(() => {
    const rail = railRef.current;
    if (!rail) return;
    rail.scrollTop = rail.scrollHeight;
    updateEdgeHints();
  }, [conversationId, turns.length, updateEdgeHints]);

  const computeHoverFromClientY = useCallback((clientY: number) => {
    const container = containerRef.current;
    const count = turnsCountRef.current;
    if (!container || count === 0) return;

    let bestIdx = 0;
    let bestDist = Infinity;
    for (let i = 0; i < count; i++) {
      const btn = dotRefs.current[i];
      if (!btn) continue;
      const r = btn.getBoundingClientRect();
      const mid = r.top + r.height / 2;
      const dist = Math.abs(clientY - mid);
      if (dist < bestDist) {
        bestDist = dist;
        bestIdx = i;
      }
    }

    setHoveredIdx((prev) => (prev === bestIdx ? prev : bestIdx));
    const targetBtn = dotRefs.current[bestIdx];
    const wrapper = railWrapperRef.current;
    if (targetBtn && wrapper) {
      const cRect = container.getBoundingClientRect();
      const wRect = wrapper.getBoundingClientRect();
      const bRect = targetBtn.getBoundingClientRect();
      const dotMidY = bRect.top + bRect.height / 2;
      // Clamp card center within outer chat container bounds, then convert to railWrapper local Y
      const clampedViewportY = Math.max(cRect.top + 72, Math.min(cRect.bottom - 72, dotMidY));
      const nextTop = clampedViewportY - wRect.top;
      setCardTopPx((prev) => (Math.abs(prev - nextTop) < 0.5 ? prev : nextTop));
    }
  }, []);

  const stopAutoScroll = useCallback(() => {
    if (rafRef.current !== null) {
      cancelAnimationFrame(rafRef.current);
      rafRef.current = null;
    }
  }, []);

  const ensureAutoScrollLoop = useCallback(() => {
    if (rafRef.current !== null) return;
    const initialRail = railRef.current;
    const initialY = pointerYRef.current;
    if (!initialRail || initialY === null) return;
    const initialMax = initialRail.scrollHeight - initialRail.clientHeight;
    if (initialMax <= 1) return;
    const initialRect = initialRail.getBoundingClientRect();
    const initialRelY = initialY - initialRect.top;
    const inTopZone = initialRelY >= -16 && initialRelY <= HOT_ZONE_PX && initialRail.scrollTop > 0;
    const inBottomZone =
      initialRelY >= initialRect.height - HOT_ZONE_PX &&
      initialRelY <= initialRect.height + 16 &&
      initialRail.scrollTop < initialMax;
    if (!inTopZone && !inBottomZone) return;

    const step = () => {
      const rail = railRef.current;
      const clientY = pointerYRef.current;
      if (!rail || clientY === null) {
        rafRef.current = null;
        return;
      }

      const maxScroll = rail.scrollHeight - rail.clientHeight;
      if (maxScroll <= 1) {
        rafRef.current = null;
        return;
      }

      const rect = rail.getBoundingClientRect();
      const relY = clientY - rect.top;
      let delta = 0;

      if (relY >= -16 && relY <= HOT_ZONE_PX && rail.scrollTop > 0) {
        // Hovering near the very top: rapidly scroll UP (faster closer to the top edge)
        const ratio = Math.min(1, Math.max(0, 1 - Math.max(0, relY) / HOT_ZONE_PX));
        delta = -(4 + ratio * 13);
      } else if (
        relY >= rect.height - HOT_ZONE_PX &&
        relY <= rect.height + 16 &&
        rail.scrollTop < maxScroll
      ) {
        // Hovering near the very bottom: rapidly scroll DOWN
        const distFromBottom = Math.max(0, rect.height - relY);
        const ratio = Math.min(1, Math.max(0, 1 - distFromBottom / HOT_ZONE_PX));
        delta = 4 + ratio * 13;
      }

      if (delta !== 0) {
        rail.scrollTop = Math.max(0, Math.min(maxScroll, rail.scrollTop + delta));
        updateEdgeHints();
        computeHoverFromClientY(clientY);
        rafRef.current = requestAnimationFrame(step);
      } else {
        rafRef.current = null;
      }
    };

    rafRef.current = requestAnimationFrame(step);
  }, [computeHoverFromClientY, updateEdgeHints]);

  useEffect(() => stopAutoScroll, [stopAutoScroll]);

  const hoveredTurn = useMemo(
    () => (hoveredIdx !== null ? turns[hoveredIdx] ?? null : null),
    [hoveredIdx, turns]
  );

  if (turns.length < 2) return null;

  return (
    <div
      ref={containerRef}
      className="pointer-events-none absolute inset-y-4 left-1.5 z-20 flex items-center"
    >
      <div
        ref={railWrapperRef}
        className="pointer-events-auto relative flex max-h-full items-center opacity-55 transition-opacity duration-150 hover:opacity-100"
        onMouseMove={(e) => {
          pointerYRef.current = e.clientY;
          computeHoverFromClientY(e.clientY);
          ensureAutoScrollLoop();
        }}
        onMouseLeave={() => {
          pointerYRef.current = null;
          stopAutoScroll();
          setHoveredIdx(null);
        }}
      >
        {/* Scrollable Vertical Dot Rail */}
        <div className="relative flex max-h-[68vh] flex-col items-center">
          {scrollEdge.canUp && (
            <div className="pointer-events-none absolute top-0 right-0 left-0 z-10 h-5 bg-gradient-to-b from-[var(--bg-surface)] to-transparent" />
          )}

          <div
            ref={railRef}
            onScroll={updateEdgeHints}
            className="flex max-h-[68vh] flex-col items-center gap-1 overflow-y-auto px-1.5 py-2 [scrollbar-width:none] [&::-webkit-scrollbar]:hidden"
          >
            {turns.map((turn, idx) => {
              const isActive = turn.id === activeTurnId;
              const isHovered = idx === hoveredIdx;
              return (
                <button
                  key={turn.id}
                  ref={(el) => {
                    dotRefs.current[idx] = el;
                  }}
                  type="button"
                  onClick={() => onSelectTurn(turn.anchorMessageId)}
                  aria-label={`Turn ${idx + 1}: ${turn.prompt.slice(0, 40)}`}
                  className="flex h-3.5 w-4 shrink-0 cursor-pointer items-center justify-center focus:outline-none"
                >
                  <span
                    className={`rounded-full transition-all duration-100 ${
                      isHovered
                        ? "h-2 w-2 bg-[var(--text-primary)]"
                        : isActive
                          ? "h-[6px] w-[6px] bg-[var(--text-secondary)]"
                          : "h-[5px] w-[5px] bg-[var(--text-muted)]/45 hover:bg-[var(--text-secondary)]"
                    }`}
                  />
                </button>
              );
            })}
          </div>

          {scrollEdge.canDown && (
            <div className="pointer-events-none absolute right-0 bottom-0 left-0 z-10 h-5 bg-gradient-to-t from-[var(--bg-surface)] to-transparent" />
          )}
        </div>

        {/* Floating Hover Preview Card */}
        {hoveredTurn && hoveredIdx !== null && (
          <div
            style={{
              top: `${cardTopPx}px`,
              transform: "translateY(-50%)",
              boxShadow: "var(--shadow-popover)",
            }}
            className="pointer-events-none absolute left-full ml-2.5 w-[310px] rounded-xl border border-[var(--border-strong)] bg-[var(--bg-elevated)] px-4 py-3 text-left"
          >
            <div className="line-clamp-2 text-[13px] font-semibold leading-snug text-[var(--text-primary)]">
              {hoveredTurn.prompt}
            </div>
            <div className="mt-1.5 line-clamp-3 text-[12px] leading-relaxed text-[var(--text-secondary)]">
              {hoveredTurn.responsePreview}
            </div>
            <div className="mt-2.5 flex items-center justify-between font-mono text-[11px] text-[var(--text-muted)]">
              <span>
                {hoveredIdx + 1} of {turns.length}
              </span>
              <span>{formatTimeHHMM(hoveredTurn.createdAt)}</span>
            </div>
          </div>
        )}
      </div>
    </div>
  );
};
