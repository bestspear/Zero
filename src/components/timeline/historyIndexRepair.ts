import { useEffect } from "react";
import type { HistoryPageRef, TimelineMessage } from "../../types/agent";
import { buildHistoryIndex, loadHistoryPage } from "../../store/chatHistory";
import { useAppStore } from "../../store/useAppStore";

// A viewport jump during a legacy migration can join that single page read.
const pending = new WeakMap<HistoryPageRef, Promise<TimelineMessage[]>>();
export function readPage(ref: HistoryPageRef, conversationId: string) {
  const current = pending.get(ref);
  if (current) return current;
  const read = loadHistoryPage(ref, conversationId).finally(() => pending.delete(ref));
  pending.set(ref, read);
  return read;
}

function updateIndex(id: string, rebuilt: Map<string, ReturnType<typeof buildHistoryIndex>>) {
  if (!rebuilt.size) return;
  useAppStore.setState(state => {
    const index = state.conversations.findIndex(c => c.id === id);
    const source = state.conversations[index];
    if (!source?.historyPages?.some(p => !p.navigation && rebuilt.has(p.key))) return state;
    const conversations = state.conversations.slice();
    const historyPages = source.historyPages.map(p =>
      !p.navigation && rebuilt.has(p.key) ? { ...p, ...rebuilt.get(p.key) } : p);
    conversations[index] = { ...source, historyPages };
    return { conversations };
  });
}

export function repairLoadedPage(id: string, ref: HistoryPageRef, messages: TimelineMessage[]) {
  if (!ref.navigation) updateIndex(id, new Map([[ref.key, buildHistoryIndex(messages)]]));
}

// Legacy profiles have no prompt index. Visit each such page once, serially,
// dropping its body immediately. Commit together to keep numbers stable.
export function useHistoryIndexRepair(id: string, refs: HistoryPageRef[]) {
  useEffect(() => {
    if (!refs.some(ref => !ref.navigation)) return;
    let stopped = false;
    const rebuild = async () => {
      const rebuilt = new Map<string, ReturnType<typeof buildHistoryIndex>>();
      for (const ref of refs) {
        if (stopped) return;
        if (ref.navigation) continue;
        try {
          const messages = await readPage(ref, id);
          if (stopped) return;
          rebuilt.set(ref.key, buildHistoryIndex(messages));
        } catch {
          // The page stays in place with a retry action when reached.
        }
      }
      if (!stopped) updateIndex(id, rebuilt);
    };
    void rebuild();
    return () => { stopped = true; };
  }, [id, refs]);
}
