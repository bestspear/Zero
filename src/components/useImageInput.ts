import { useEffect, useRef, useState } from "react";
import { useAppStore } from "../store/useAppStore";
import { composerFor } from "../store/conversationInput";
import type { AttachmentRef } from "../types/agent";
import {
  imageCountError,
  imageSizeError,
  isImageAttachment,
  MAX_BYTES,
  MAX_IMAGES,
  prepareImage,
} from "./imageInput";

type Upload = {
  owner: string;
  preview: AttachmentRef;
  done: Promise<boolean>;
  cancelled: boolean;
};

// Pending object URLs never enter persisted drafts or the Agent request.
// Keep a synchronous list for paste + Enter within the same browser event turn.
export function useImageInput(owner: string, root: string, zh: boolean) {
  const tasks = useRef<Upload[]>([]);
  const [uploads, setUploads] = useState<Upload[]>([]);
  const errors = useRef(new Map<string, string>());
  const [, updateErrors] = useState(0);
  const waiting = useRef<symbol | null>(null);
  const [waitingOwner, setWaitingOwner] = useState<string | null>(null);

  const cancelSubmit = () => {
    waiting.current = null;
    setWaitingOwner(null);
  };
  const setError = (message: string | null, id = owner) => {
    if (message) errors.current.set(id, message);
    else errors.current.delete(id);
    updateErrors((n) => n + 1);
  };
  const retire = (task: Upload) => {
    task.cancelled = true;
    URL.revokeObjectURL(task.preview.path);
    tasks.current = tasks.current.filter((t) => t !== task);
    setUploads(tasks.current);
  };
  useEffect(
    () => () => {
      waiting.current = null;
    },
    []
  );

  const add = (files: File[]) => {
    if (!files.length) return;
    cancelSubmit();
    const queue = tasks.current.filter((t) => t.owner === owner);
    const count = composerFor(useAppStore.getState(), owner).attachments.filter(isImageAttachment).length;
    if (count + queue.length + files.length > MAX_IMAGES) return setError(imageCountError(zh));
    if (files.some((f) => f.size > MAX_BYTES)) return setError(imageSizeError(zh));
    setError(null);
    let previous = queue.at(-1)?.done;
    for (const file of files) {
      const id = "img-" + crypto.randomUUID();
      const path = URL.createObjectURL(file);
      const task: Upload = {
        owner,
        cancelled: false,
        done: Promise.resolve(false),
        preview: { id, path, name: file.name || "image.png", kind: "image", previewDataUrl: path },
      };
      tasks.current = [...tasks.current, task];
      // Preserve paste order across multiple fast pastes, even for large files.
      task.done = Promise.resolve(previous).then(async () => {
        try {
          if (task.cancelled) return false;
          const image = await prepareImage(file, path, root, id, zh);
          if (task.cancelled) return false;
          useAppStore.getState().addAttachment(image, owner);
          return true;
        } catch (error) {
          if (!task.cancelled) {
            setError(error instanceof Error ? error.message : String(error), owner);
          }
          return false;
        } finally {
          if (!task.cancelled) retire(task);
        }
      });
      previous = task.done;
    }
    setUploads(tasks.current);
  };

  const remove = (id: string) => {
    cancelSubmit();
    if (errors.current.get(owner) === imageCountError(zh)) setError(null);
    const task = tasks.current.find((t) => t.preview.id === id && t.owner === owner);
    if (task) retire(task);
    else useAppStore.getState().removeAttachment(id);
  };

  const preview = async (id: string) => {
    const task = tasks.current.find((t) => t.preview.id === id);
    if (task && !(await task.done)) return;
    const state = useAppStore.getState();
    const file = composerFor(state, owner).attachments.find((a) => a.id === id);
    if (file && state.activeConversationId === owner)
      state.openFilePreview({ path: file.path, workspacePath: root });
  };

  const submit = async (steer: boolean) => {
    if (errors.current.has(owner) || waiting.current) return;
    const pending = tasks.current.filter((t) => t.owner === owner);
    if (pending.length) {
      const token = Symbol();
      waiting.current = token;
      setWaitingOwner(owner);
      const before = useAppStore.getState();
      const original = composerFor(before, owner);
      const allowedIds = new Set([
        ...original.attachments.map((a) => a.id),
        ...pending.map((t) => t.preview.id),
      ]);
      // Only send the draft the user actually submitted. Switching conversations,
      // editing, removing attachments or stopping a run cancels deferred delivery.
      const unsubscribe = useAppStore.subscribe((state) => {
        const next = composerFor(state, owner);
        if (
          waiting.current === token &&
          (state.activeConversationId !== owner ||
            next.text !== original.text ||
            next.mode !== original.mode ||
            next.attachments.some((a) => !allowedIds.has(a.id)) ||
            original.attachments.some((a) => !next.attachments.includes(a)) ||
            state.resumableSessions[owner] !== before.resumableSessions[owner])
        )
          cancelSubmit();
      });
      const results = await Promise.all(pending.map((t) => t.done));
      unsubscribe();
      if (waiting.current !== token) return;
      cancelSubmit();
      if (!results.every(Boolean) || errors.current.has(owner)) return;
    }
    const state = useAppStore.getState();
    if (state.activeConversationId !== owner) return;
    const { attachments } = composerFor(state, owner);
    if (attachments.filter(isImageAttachment).length > MAX_IMAGES) return setError(imageCountError(zh));
    if (steer) await state.interjectPrompt();
    else await state.sendPrompt();
  };

  return {
    add,
    remove,
    preview,
    submit,
    setError,
    pending: uploads.filter((t) => t.owner === owner).map((t) => t.preview),
    waiting: waitingOwner === owner,
    error: errors.current.get(owner),
  };
}
