import { useEffect, useRef, useState } from "react";
import { useAppStore } from "../store/useAppStore";
import { changeComposer, composerFor } from "../store/conversationInput";
import type { AttachmentRef } from "../types/agent";
import {
  imageCountError,
  imageSizeError,
  isImageAttachment,
  MAX_BYTES,
  MAX_IMAGES,
  prepareImage,
  prepareSelectedImage,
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
  const errors = useRef(new Map<string, { message: string; attachmentId?: string }>());
  const [, updateErrors] = useState(0);
  const waiting = useRef<symbol | null>(null);
  const [waitingOwner, setWaitingOwner] = useState<string | null>(null);

  const cancelSubmit = () => {
    waiting.current = null;
    setWaitingOwner(null);
  };
  const setError = (message: string | null, id = owner, attachmentId?: string) => {
    if (message) errors.current.set(id, { message, attachmentId });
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
    const error = errors.current.get(owner);
    if (error?.message === imageCountError(zh) || error?.attachmentId === id) setError(null);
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
    const original = composerFor(useAppStore.getState(), owner);
    const selected = original.attachments.filter(isImageAttachment);
    if (selected.length + pending.length > MAX_IMAGES) return setError(imageCountError(zh));
    const diskImages = selected.filter((a) => !a.id.startsWith("img-"));
    if (pending.length || diskImages.length) {
      const token = Symbol();
      waiting.current = token;
      setWaitingOwner(owner);
      const allowedIds = new Set([
        ...original.attachments.map((a) => a.id),
        ...pending.map((t) => t.preview.id),
      ]);
      // Only send the draft the user actually submitted. Switching conversations,
      // editing, removing attachments or stopping a run cancels deferred delivery.
      const unsubscribe = useAppStore.subscribe((state, previous) => {
        if (waiting.current !== token) return;
        const next = composerFor(state, owner);
        // A different chat finishing refreshes every paused-session object.
        // Cancel only for a new stop/failure of the owning run, including
        // immediate Stop before the main process has saved its checkpoint.
        const event = state.eventTrace[0];
        const stopped = event && event !== previous.eventTrace[0] &&
          event.conversationId === owner && !event.isSubagentEvent &&
          (event.type === "run_cancelled" || event.type === "run_error") &&
          (event.runId === "__manual_stop__" ||
            event.runId === previous.conversations.find((c) => c.id === owner)?.activeRunId);
        if (
          stopped ||
          state.activeConversationId !== owner ||
          next.text !== original.text ||
          next.mode !== original.mode ||
          next.attachments.some((a) => !allowedIds.has(a.id)) ||
          original.attachments.some((a) => !next.attachments.includes(a))
        )
          cancelSubmit();
      });
      const converted = new Map<string, AttachmentRef>();
      try {
        const results = await Promise.all(pending.map((t) => t.done));
        if (!results.every(Boolean) || errors.current.has(owner)) return;
        for (const source of diskImages) {
          if (waiting.current !== token) return;
          try {
            const prepared = await prepareSelectedImage(source, root, zh);
            if (prepared !== source) converted.set(source.id, prepared);
          } catch (error) {
            if (waiting.current === token)
              setError(source.name + " " + (error instanceof Error ? error.message : String(error)), owner, source.id);
            return;
          }
        }
        if (waiting.current !== token || errors.current.has(owner)) return;
      } finally {
        unsubscribe();
        if (waiting.current === token) cancelSubmit();
      }
      if (converted.size) {
        useAppStore.setState((state) => changeComposer(state, {
          attachments: composerFor(state, owner).attachments.map((a) => converted.get(a.id) ?? a),
        }, owner));
      }
    }
    const state = useAppStore.getState();
    if (state.activeConversationId !== owner) return;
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
    error: errors.current.get(owner)?.message,
  };
}
