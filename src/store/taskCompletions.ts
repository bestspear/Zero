import { backgroundActivity } from "./conversationActivity";
import { useAppStore } from "./useAppStore";

export interface CompletedTask {
  conversationId: string;
  runId: string;
}

function setUnread(id: string, unread: boolean) {
  useAppStore.setState(state => {
    const index = state.conversations.findIndex(c => c.id === id);
    if (index < 0 || Boolean(state.conversations[index].unreadCompletion) === unread) return state;
    const conversations = state.conversations.slice();
    conversations[index] = { ...conversations[index], unreadCompletion: unread || undefined };
    return { conversations };
  });
}

// A worker can return just after its owner goes idle. Let the callback or
// the next queued prompt take over before announcing the final reply.
export function watchTaskCompletions(onComplete: (task: CompletedTask) => void) {
  const pending = new Map<string, { runId: string; seen: boolean; timer?: ReturnType<typeof setTimeout> }>();
  const forget = (id: string) => {
    clearTimeout(pending.get(id)?.timer);
    pending.delete(id);
  };
  // A visit counts even if the user switches away before the timer fires.
  // This also covers selection via search, project navigation or a notification.
  let viewed: string | undefined;
  const trackView = () => {
    const state = useAppStore.getState();
    const covered = state.browserFullView || state.settingsOpen || state.commandPaletteOpen ||
      state.addProjectModalOpen || state.filePreviewTarget || (typeof document !== "undefined" && document.hidden);
    const id = covered ? undefined : state.activeConversationId;
    if (id === viewed) return;
    viewed = id;
    if (!id) return;
    const task = pending.get(id);
    if (task) task.seen = true;
    setUnread(id, false);
  };
  trackView();
  if (typeof document !== "undefined") document.addEventListener("visibilitychange", trackView);
  // Run before the store's beforeunload snapshot. Only idle tasks with a pending
  // alert qualify; closing the window must not play a sound or send a banner.
  const savePendingUnread = () => {
    for (const [id, task] of pending) {
      if (task.timer === undefined) continue;
      forget(id);
      if (!task.seen) setUnread(id, true);
    }
  };
  globalThis.window?.addEventListener?.("beforeunload", savePendingUnread, true);
  const unsubscribe = useAppStore.subscribe((state, previous) => {
    trackView();
    const end = state.lastTaskEnd;
    if (end && end !== previous.lastTaskEnd) {
      forget(end.conversationId);
      if (end.notify) pending.set(end.conversationId, { runId: end.runId, seen: end.conversationId === viewed });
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
          if (!task.seen) setUnread(id, true);
          onComplete({ conversationId: id, runId: task.runId });
        }, 200);
      }
    }
  });
  return () => {
    unsubscribe();
    globalThis.window?.removeEventListener?.("beforeunload", savePendingUnread, true);
    if (typeof document !== "undefined") document.removeEventListener("visibilitychange", trackView);
    for (const id of pending.keys()) forget(id);
  };
}
