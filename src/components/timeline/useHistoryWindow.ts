import { useCallback, useLayoutEffect, useMemo, useRef, useState, type RefObject } from "react";
import type { HistoryPageRef } from "../../types/agent";
import { HistoryLayout } from "./historyLayout";
import { useHistoryIndexRepair } from "./historyIndexRepair";

const empty: HistoryPageRef[] = [];
const measuredHeights = new WeakMap<HistoryPageRef, number>();

export function useHistoryWindow(
  id: string,
  pages: HistoryPageRef[] | undefined,
  scroll: RefObject<HTMLDivElement | null>,
  nodes: RefObject<Record<string, HTMLDivElement | null>>,
  pinned: RefObject<boolean>,
  previousTop: RefObject<number>,
  updateMarker: () => void,
) {
  const refs = pages ?? empty;
  useHistoryIndexRepair(id, refs);
  const layout = useMemo(() => new HistoryLayout(refs, measuredHeights), [refs]);
  const archive = useRef<HTMLDivElement>(null);
  const layer = useRef<HTMLDivElement>(null);
  const pending = useRef<{ id: string; message: string; top: number; inset: number } | null>(null);
  const [range, setRange] = useState({ id, start: refs.length, end: refs.length });
  const start = range.id === id ? Math.min(range.start, refs.length) : refs.length;
  const end = range.id === id ? Math.min(range.end, refs.length) : refs.length;
  const cancel = useCallback(() => { pending.current = null; }, []);

  // The scroll thumb can skip any number of pages. Compute the destination
  // directly; request only the viewport and a short lead on either side.
  const sync = useCallback(() => {
    const el = scroll.current, box = archive.current, content = layer.current;
    if (!el || !box || !content) return;
    const vh = el.clientHeight;
    const y = el.getBoundingClientRect().top - box.getBoundingClientRect().top;
    const top = layout.toContent(y, vh);
    const pad = pinned.current ? 0 : Math.max(320, vh * 0.65);
    const first = layout.indexAt(top - pad);
    const last = Math.min(refs.length, layout.indexAt(top + vh + pad) + 1);
    const current = Number(content.dataset.firstPage);
    content.style.transform = "translateY(" + (layout.offsets[current] + y - top) + "px)";
    if (current !== first || Number(content.dataset.endPage) !== last) {
      setRange(prev => prev.id === id && prev.start === first && prev.end === last ? prev : { id, start: first, end: last });
    }
    if (pending.current && Math.abs(el.scrollTop - pending.current.top) > 2) cancel();
  }, [id, refs, layout, scroll, pinned, cancel]);

  const locate = useCallback((message: string, inset = 16) => {
    const el = scroll.current, box = archive.current;
    const index = layout.targets.get(message);
    if (!el || !box || index === undefined) return false;
    const node = nodes.current[message];
    const section = node?.closest<HTMLElement>("[data-history-index]");
    const prompts = refs[index].navigation ?? [];
    const position = Math.max(0, prompts.findIndex(turn => turn.id === message));
    const offset = section && node
      ? node.getBoundingClientRect().top - section.getBoundingClientRect().top
      : (layout.offsets[index + 1] - layout.offsets[index]) * position / Math.max(1, prompts.length);
    const y = el.getBoundingClientRect().top - box.getBoundingClientRect().top;
    el.scrollTop += layout.toScroll(layout.offsets[index] + offset - (section ? inset : 16), el.clientHeight) - y;
    previousTop.current = el.scrollTop;
    pending.current = section ? null : { id, message, top: el.scrollTop, inset };
    sync();
    return true;
  }, [id, refs, layout, nodes, scroll, previousTop, sync]);

  // Record heights only, never a reference to a page body. Preserve the
  // point being read when a preceding placeholder is replaced or resized.
  const measure = useCallback(() => {
    const el = scroll.current, box = archive.current, content = layer.current;
    if (!el || !box || !content) return;
    const vh = el.clientHeight;
    const y = el.getBoundingClientRect().top - box.getBoundingClientRect().top;
    const oldTop = layout.toContent(y, vh);
    const firstVisible = layout.indexAt(oldTop);
    const before = layout.offsets[firstVisible];
    let changed = false;
    for (const section of content.children) {
      const row = section as HTMLElement;
      if (row.dataset.state !== "ready") continue;
      const index = Number(row.dataset.historyIndex);
      const height = Math.max(1, row.getBoundingClientRect().height);
      if (layout.offsets[index + 1] - layout.offsets[index] === height) continue;
      measuredHeights.set(refs[index], height);
      layout.measure(index, height);
      changed = true;
    }
    box.style.height = layout.extent(vh) + "px";
    const target = pending.current;
    if (target?.id === id && nodes.current[target.message] && Math.abs(el.scrollTop - target.top) <= 2) {
      locate(target.message, target.inset);
    } else if (changed && !pinned.current && oldTop > 0) {
      const anchor = oldTop + layout.offsets[firstVisible] - before;
      el.scrollTop += layout.toScroll(anchor, vh) - y;
      previousTop.current = el.scrollTop;
      if (target) target.top = el.scrollTop;
    }
    sync();
    updateMarker();
  }, [id, refs, layout, nodes, scroll, previousTop, locate, pinned, sync, updateMarker]);

  useLayoutEffect(() => {
    const el = scroll.current, content = layer.current;
    if (!el || !content) return;
    measure();
    const observer = new ResizeObserver(measure);
    observer.observe(el);
    for (const child of content.children) observer.observe(child);
    return () => observer.disconnect();
  }, [start, end, scroll, measure]);

  return { refs, start, end, archive, layer, sync, locate, cancel, measure, extent: layout.reserved };
}
