import { backgroundActivity } from "./conversationActivity";
import { useAppStore } from "./useAppStore";

export interface CompletedTask {
  conversationId: string;
  runId: string;
}

// A worker can return just after its owner goes idle. Let the callback or
// the next queued prompt take over before announcing the final reply.
export function watchTaskCompletions(onComplete: (task: CompletedTask) => void) {
  const pending = new Map<string, { runId: string; timer?: ReturnType<typeof setTimeout> }>();
  const forget = (id: string) => {
    clearTimeout(pending.get(id)?.timer);
    pending.delete(id);
  };
  const unsubscribe = useAppStore.subscribe((state, previous) => {
    const end = state.lastTaskEnd;
    if (end && end !== previous.lastTaskEnd) {
      forget(end.conversationId);
      if (end.notify) pending.set(end.conversationId, { runId: end.runId });
    }
    if (!pending.size) return;
    if (end === previous.lastTaskEnd && state.conversations === previous.conversations &&
        state.subagentsById === previous.subagentsById && state.runningTasks === previous.runningTasks &&
        state.queuedMessagesByConversation === previous.queuedMessagesByConversation) return;

    const { running } = backgroundActivity(state.runningTasks, state.subagentsById);
    for (const [id, task] of pending) {
      const chat = state.conversations.find(c => c.id === id);
      if (!chat || chat.status !== "idle" || state.queuedMessagesByConversation[id]?.length) {
        forget(id);
      } else if (running.has(id)) {
        clearTimeout(task.timer);
        task.timer = undefined;
      } else if (task.timer === undefined) {
        task.timer = setTimeout(() => {
          pending.delete(id);
          onComplete({ conversationId: id, runId: task.runId });
        }, 200);
      }
    }
  });
  return () => {
    unsubscribe();
    for (const id of pending.keys()) forget(id);
  };
}
