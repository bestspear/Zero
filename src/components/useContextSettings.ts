import { useCallback, useEffect, useLayoutEffect, useRef, useState } from "react";
import { useAppStore } from "../store/useAppStore";
import { contextInputPatch, type ContextPatch, type NumericField } from "./contextSettings";

type Draft = { field: NumericField; raw: string; patch: ContextPatch };

export function useContextSettings() {
  const update = useAppStore((s) => s.updateAgentConfig);
  const setOpen = useAppStore((s) => s.setSettingsOpen);
  const [draft, setDraft] = useState<Draft | null>(null);
  const pendingEdit = useRef<Draft | null>(null);
  const timer = useRef<ReturnType<typeof setTimeout> | null>(null);
  const [pending, setPending] = useState<ContextPatch>({});
  const saving = useRef<{ patch: ContextPatch; result: Promise<boolean> } | null>(null);
  const [failed, setFailed] = useState<ContextPatch | null>(null);
  const [saved, setSaved] = useState(false);

  useEffect(() => {
    if (!saved) return;
    const clear = setTimeout(() => setSaved(false), 1500);
    return () => clearTimeout(clear);
  }, [saved]);

  const save = useCallback(
    (patch: ContextPatch) => {
      // Carry any unacknowledged edits into the latest write. An unrelated
      // settings response must not overwrite the number currently being typed.
      const changes = { ...saving.current?.patch, ...patch };
      const result = update(changes).then(
        () => true,
        () => false
      );
      saving.current = { patch: changes, result };
      setPending(changes);
      setSaved(false);
      void result.then((ok) => {
        if (saving.current?.result !== result) return;
        saving.current = null;
        setPending({});
        setFailed((previous) => {
          if (!ok) return { ...previous, ...changes };
          if (!previous) return null;
          const remaining = { ...previous };
          for (const field of Object.keys(changes) as (keyof ContextPatch)[]) delete remaining[field];
          return Object.keys(remaining).length ? remaining : null;
        });
        setSaved(ok);
      });
      return result;
    },
    [update]
  );

  const flush = useCallback(() => {
    if (timer.current) clearTimeout(timer.current);
    timer.current = null;
    const edit = pendingEdit.current;
    if (edit) {
      pendingEdit.current = null;
      setDraft(null);
      if (Object.keys(edit.patch).length) return save(edit.patch);
    }
    return saving.current?.result;
  }, [save]);

  // A keyboard shortcut, renderer reload or unmount may never fire blur.
  useLayoutEffect(() => {
    const finish = () => {
      void flush();
    };
    window.addEventListener("beforeunload", finish);
    return () => {
      window.removeEventListener("beforeunload", finish);
      finish();
    };
  }, [flush]);

  const close = useCallback(async () => {
    const result = flush();
    if (result && !(await result)) return;
    if (!saving.current && !pendingEdit.current) setOpen(false);
  }, [flush, setOpen]);

  const input = (field: NumericField, value: number, effectiveWindow: number) => ({
    value: draft?.field === field ? draft.raw : String(value),
    onChange: (event: React.ChangeEvent<HTMLInputElement>) => {
      const raw = event.currentTarget.value;
      const edit = { field, raw, patch: contextInputPatch(field, raw, effectiveWindow) };
      pendingEdit.current = edit;
      setSaved(false);
      setDraft(edit);
      if (timer.current) clearTimeout(timer.current);
      if (field === "ratio") timer.current = setTimeout(flush, 120);
    },
    onBlur: flush,
    onKeyDown: (event: React.KeyboardEvent<HTMLInputElement>) => {
      if (event.key === "Enter") {
        event.preventDefault();
        void flush();
      }
    },
  });

  return {
    input,
    flush,
    close,
    save,
    failed,
    saved: saved && !draft && !failed,
    retry: () => failed && save(failed),
    edits: { ...pending, ...draft?.patch },
  };
}
