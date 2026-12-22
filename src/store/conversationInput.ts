import type { AgentMode, AttachmentRef, QueuedPromptItem } from "../types/agent";

export interface ComposerInput {
  text: string;
  attachments: AttachmentRef[];
  mode: AgentMode;
}

type InputState = {
  activeConversationId: string;
  draftsByConversation: Record<string, ComposerInput>;
};

const empty: ComposerInput = { text: "", attachments: [], mode: "auto" };

export function composerFor(state: InputState, id = state.activeConversationId) {
  return state.draftsByConversation[id] ?? empty;
}

export function changeComposer(
  state: InputState,
  patch: Partial<ComposerInput>,
  id = state.activeConversationId
) {
  return {
    draftsByConversation: {
      ...state.draftsByConversation,
      [id]: { ...composerFor(state, id), ...patch },
    },
  };
}

export function restorePrompt(state: InputState, id: string, item: QueuedPromptItem) {
  const draft = composerFor(state, id);
  const paths = new Set(draft.attachments.map((a) => a.path));
  const nextText = draft.text.trim()
    ? item.prompt.trim()
      ? draft.text + "\n" + item.prompt
      : draft.text
    : item.prompt;
  return changeComposer(
    state,
    {
      text: nextText,
      attachments: [...draft.attachments, ...item.attachments.filter((a) => !paths.has(a.path))],
      mode: draft.text.trim() ? draft.mode : (item.mode ?? draft.mode),
    },
    id
  );
}

export function setQueueHold(items: QueuedPromptItem[], held: boolean) {
  return items.map((item) => (Boolean(item.held) === held ? item : { ...item, held }));
}

export function restoreInputs(
  ids: Set<string>,
  drafts: Record<string, ComposerInput> | undefined,
  queues: Record<string, QueuedPromptItem[]> | undefined,
  sanitizeAttachments: (raw: unknown) => AttachmentRef[]
) {
  const draftsByConversation: Record<string, ComposerInput> = {};
  const queuedMessagesByConversation: Record<string, QueuedPromptItem[]> = {};
  const mode = (value: unknown): AgentMode =>
    value === "planning" || value === "fast" || value === "auto" ? value : empty.mode;
  for (const id of ids) {
    const draft = drafts?.[id];
    if (draft && typeof draft.text === "string") {
      draftsByConversation[id] = {
        text: draft.text,
        attachments: sanitizeAttachments(draft.attachments),
        mode: mode(draft.mode),
      };
    }
    const queue = queues?.[id];
    if (!Array.isArray(queue)) continue;
    const seen = new Set<string>();
    for (const item of queue) {
      if (
        !item ||
        typeof item.id !== "string" ||
        !item.id ||
        seen.has(item.id) ||
        typeof item.prompt !== "string"
      )
        continue;
      const cleanAttachments = sanitizeAttachments(item.attachments);
      if (!item.prompt.trim() && cleanAttachments.length === 0) continue;
      seen.add(item.id);
      (queuedMessagesByConversation[id] ??= []).push({
        id: item.id,
        prompt: item.prompt,
        attachments: cleanAttachments,
        createdAt: Number.isFinite(item.createdAt) ? item.createdAt : Date.now(),
        mode: mode(item.mode),
        ...(item.held === true ? { held: true } : {}),
      });
    }
  }
  return { draftsByConversation, queuedMessagesByConversation };
}
