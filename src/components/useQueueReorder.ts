import { useLayoutEffect, useRef, type KeyboardEvent, type PointerEvent } from "react";
import { useAppStore } from "../store/useAppStore";
import type { QueuedPromptItem } from "../types/agent";

export function useQueueReorder(conversationId: string, items: QueuedPromptItem[]) {
  const move = useAppStore(s => s.moveQueuedPrompt);
  const listRef = useRef<HTMLDivElement>(null);
  const cancel = useRef<(() => void) | null>(null);

  // A conversation switch or an automatic dequeue invalidates the row geometry.
  useLayoutEffect(() => () => cancel.current?.(), [conversationId, items]);

  function start(event: PointerEvent<HTMLButtonElement>, from: number) {
    const list = listRef.current;
    if (!list || !event.isPrimary || event.button !== 0 || items.length < 2 || cancel.current) return;
    const rows = Array.from(list.querySelectorAll<HTMLElement>("[data-queue-item]"));
    const row = rows[from];
    const height = row.getBoundingClientRect().height;
    const handle: HTMLButtonElement = event.currentTarget;
    const { pointerId, clientY: startY } = event;
    const startScroll = list.scrollTop;
    let y = startY;
    let to = from;
    let frame = 0;
    const listeners = new AbortController();
    const options = { signal: listeners.signal };
    event.preventDefault();
    handle.setPointerCapture(pointerId);

    // Preview the move locally. Only the drop should write a workspace snapshot.
    const preview = () => {
      const offset = y - startY + list.scrollTop - startScroll;
      const dy = Math.max(-from * height, Math.min((rows.length - 1 - from) * height, offset));
      row.style.translate = `0 ${dy}px`;
      const target = from + Math.round(dy / height);
      if (target === to) return;
      to = target;
      rows.forEach((other, index) => {
        if (index === from) return;
        const shift = index > from && index <= to ? -height : index < from && index >= to ? height : 0;
        other.style.translate = shift ? `0 ${shift}px` : "";
      });
    };

    const scroll = () => {
      frame = 0;
      const { top, bottom } = list.getBoundingClientRect();
      const speed = y < top + 14 ? -6 : y > bottom - 14 ? 6 : 0;
      const before = list.scrollTop;
      list.scrollTop += speed;
      if (list.scrollTop !== before) {
        preview();
        frame = requestAnimationFrame(scroll);
      }
    };
    const stop = () => {
      listeners.abort();
      cancelAnimationFrame(frame);
      cancel.current = null;
      if (handle.hasPointerCapture(pointerId)) handle.releasePointerCapture(pointerId);
      delete row.dataset.dragging;
      for (const other of rows) other.style.translate = "";
    };
    cancel.current = stop;
    handle.addEventListener("pointermove", e => {
      if (e.pointerId !== pointerId) return;
      if (!row.dataset.dragging && Math.abs(e.clientY - startY) < 3) return;
      row.dataset.dragging = "true";
      y = e.clientY;
      preview();
      if (!frame) frame = requestAnimationFrame(scroll);
    }, options);
    handle.addEventListener("pointerup", e => {
      if (e.pointerId !== pointerId) return;
      stop();
      if (to !== from) move(conversationId, items[from].id, items[to].id);
    }, options);
    handle.addEventListener("pointercancel", stop, options);
    handle.addEventListener("lostpointercapture", stop, options);
    window.addEventListener("blur", stop, options);
    window.addEventListener("keydown", e => {
      if (e.key !== "Escape") return;
      e.preventDefault();
      e.stopPropagation();
      stop();
    }, { ...options, capture: true });
  }

  function handleProps(index: number) {
    return {
      disabled: items.length < 2,
      onPointerDown: (event: PointerEvent<HTMLButtonElement>) => start(event, index),
      onKeyDown: (event: KeyboardEvent<HTMLButtonElement>) => {
        if (event.key !== "ArrowUp" && event.key !== "ArrowDown") return;
        event.preventDefault();
        const target = items[index + (event.key === "ArrowUp" ? -1 : 1)];
        if (!target || cancel.current) return;
        const button = event.currentTarget;
        move(conversationId, items[index].id, target.id);
        requestAnimationFrame(() => button.scrollIntoView({ block: "nearest" }));
      },
    };
  }

  return { listRef, handleProps };
}
