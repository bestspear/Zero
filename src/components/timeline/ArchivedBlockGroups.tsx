import { useLayoutEffect, useMemo, useRef, useState, type ReactElement } from "react";
import type { AssistantBlock } from "../../types/agent";
import { estimateBlockHeight } from "../../store/historyIndex";

const GROUP = 32;

// An individual archived answer can have thousands of tool calls. Mount
// nearby groups only, keeping their last height when collapsing them again.
export function ArchivedBlockGroups({ blocks, children }: { blocks: AssistantBlock[]; children: ReactElement[] }) {
  const root = useRef<HTMLDivElement>(null);
  const groups = useMemo(() => {
    const result: { start: number; height: number }[] = [];
    for (let start = 0; start < blocks.length; start += GROUP) {
      let height = 0;
      for (let i = start; i < start + GROUP && i < blocks.length; i++) height += estimateBlockHeight(blocks[i]);
      result.push({ start, height: Math.max(height, 1) });
    }
    return result;
  }, [blocks]);
  const [mounted, setMounted] = useState(() => new Set<number>());

  useLayoutEffect(() => {
    const el = root.current;
    if (!el) return;
    const viewport = el.closest("[data-history-total]");
    const observer = new IntersectionObserver(entries => {
      const changes: [number, boolean][] = [];
      for (const entry of entries) {
        const group = entry.target as HTMLElement;
        const index = Number(group.dataset.historyGroup);
        if (!entry.isIntersecting && group.childElementCount) {
          groups[index].height = entry.boundingClientRect.height;
        }
        if (entry.isIntersecting !== !!group.childElementCount) changes.push([index, entry.isIntersecting]);
      }
      if (changes.length) setMounted(prev => {
        const next = new Set(prev);
        for (const [index, active] of changes) {
          if (active) next.add(index);
          else next.delete(index);
        }
        return next;
      });
    }, { root: viewport, rootMargin: "850px 0px" });
    for (const part of el.children) observer.observe(part);
    return () => observer.disconnect();
  }, [groups]);

  return (
    <div ref={root}>
      {groups.map(({ start, height }, i) => (
        <div key={start} className="flow-root" data-history-group={i}
          style={mounted.has(i) ? undefined : { height }}>
          {mounted.has(i) && children.slice(start, start + GROUP)}
        </div>
      ))}
    </div>
  );
}
