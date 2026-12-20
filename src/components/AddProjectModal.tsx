import React, { useEffect, useState } from "react";
import { Folder, FolderOpen, X } from "lucide-react";
import { isDesktopRuntime } from "../services/desktopBridge";
import { useAppStore, useI18n } from "../store/useAppStore";

export const AddProjectModal: React.FC = () => {
  const t = useI18n();
  const open = useAppStore((s) => s.addProjectModalOpen);
  const setOpen = useAppStore((s) => s.setAddProjectModalOpen);
  const defaultWorkspacePath = useAppStore((s) => s.defaultWorkspacePath);
  const pickFolderForNewProject = useAppStore((s) => s.pickFolderForNewProject);
  const addProject = useAppStore((s) => s.addProject);

  const [name, setName] = useState("");
  const [folderPath, setFolderPath] = useState("");
  const [useDefault, setUseDefault] = useState(true);
  const [submitting, setSubmitting] = useState(false);

  useEffect(() => {
    if (open) {
      setName("");
      setFolderPath("");
      setUseDefault(true);
      setSubmitting(false);
    }
  }, [open]);

  useEffect(() => {
    if (!open) return;
    const onKeyDown = (e: KeyboardEvent) => {
      if (e.key === "Escape") {
        e.preventDefault();
        setOpen(false);
      }
    };
    window.addEventListener("keydown", onKeyDown);
    return () => window.removeEventListener("keydown", onKeyDown);
  }, [open, setOpen]);

  if (!open) return null;

  const handleChooseFolder = async () => {
    if (isDesktopRuntime()) {
      const picked = await pickFolderForNewProject();
      if (picked) {
        setFolderPath(picked.path);
        setUseDefault(false);
        if (!name.trim()) {
          setName(picked.name);
        }
      }
    } else {
      setUseDefault(false);
    }
  };

  const canSubmit = !submitting && (useDefault || Boolean(folderPath.trim()));

  const handleSubmit = async (e: React.FormEvent) => {
    e.preventDefault();
    if (!canSubmit) return;
    setSubmitting(true);
    try {
      await addProject({
        name: name.trim() || undefined,
        path: useDefault ? undefined : folderPath.trim(),
        useDefault,
      });
      setOpen(false);
    } finally {
      setSubmitting(false);
    }
  };

  return (
    <div
      onClick={() => setOpen(false)}
      className="fixed inset-0 z-50 flex items-center justify-center bg-black/55 p-4 backdrop-blur-[2px]"
    >
      <form
        role="dialog"
        aria-modal="true"
        aria-label={t.addProject.title}
        onSubmit={(e) => void handleSubmit(e)}
        onClick={(e) => e.stopPropagation()}
        style={{ boxShadow: "var(--shadow-popover)" }}
        className="w-full max-w-[440px] overflow-hidden rounded-2xl border border-[var(--border-strong)] bg-[var(--bg-elevated)]"
      >
        <div className="flex items-center justify-between border-b border-[var(--border-subtle)] px-5 py-3.5">
          <h2 className="text-[14px] font-semibold text-[var(--text-primary)]">
            {t.addProject.title}
          </h2>
          <button
            type="button"
            onClick={() => setOpen(false)}
            aria-label={t.common.close}
            className="flex h-7 w-7 items-center justify-center rounded-lg text-[var(--text-muted)] transition hover:bg-[var(--bg-hover)] hover:text-[var(--text-primary)]"
          >
            <X className="h-4 w-4" />
          </button>
        </div>

        <div className="space-y-4 p-5 text-[13px]">
          <div>
            <label className="mb-1.5 block text-[12px] font-medium text-[var(--text-secondary)]">
              {t.addProject.nameLabel}
            </label>
            <input
              autoFocus
              value={name}
              onChange={(e) => setName(e.target.value)}
              placeholder={t.addProject.namePlaceholder}
              className="w-full rounded-lg border border-[var(--border-subtle)] bg-[var(--bg-app)] px-3 py-2 text-[13px] text-[var(--text-primary)] placeholder:text-[var(--text-muted)] focus:border-[var(--border-focus)] focus:outline-none"
            />
          </div>

          <div>
            <div className="mb-1.5 flex items-center justify-between">
              <label className="text-[12px] font-medium text-[var(--text-secondary)]">
                {t.addProject.folderLabel}
              </label>
              <button
                type="button"
                onClick={() => void handleChooseFolder()}
                className="inline-flex items-center gap-1 rounded-md px-2 py-0.5 text-[11.5px] font-medium text-[var(--text-primary)] transition hover:bg-[var(--bg-hover)]"
              >
                <FolderOpen className="h-3.5 w-3.5 text-[var(--text-secondary)]" />
                <span>{t.addProject.chooseFolder}</span>
              </button>
            </div>

            {!useDefault ? (
              <div className="flex items-center gap-2 rounded-lg border border-[var(--border-subtle)] bg-[var(--bg-app)] px-3 py-2 focus-within:border-[var(--border-focus)]">
                <Folder className="h-3.5 w-3.5 shrink-0 text-[var(--text-muted)]" />
                <input
                  value={folderPath}
                  onChange={(e) => setFolderPath(e.target.value)}
                  placeholder={t.addProject.folderPlaceholder}
                  className="w-full bg-transparent font-mono text-[12px] text-[var(--text-primary)] placeholder:text-[var(--text-muted)] focus:outline-none"
                />
              </div>
            ) : (
              <div className="rounded-lg border border-[var(--border-subtle)] bg-[var(--bg-app)]/60 px-3 py-2 font-mono text-[11.5px] text-[var(--text-muted)]">
                {t.addProject.defaultFolderHint(defaultWorkspacePath)}
              </div>
            )}

            <label className="mt-2.5 flex cursor-pointer items-center gap-2 text-[12px] text-[var(--text-secondary)] select-none">
              <input
                type="checkbox"
                checked={useDefault}
                onChange={(e) => setUseDefault(e.target.checked)}
                className="h-3.5 w-3.5 rounded accent-[var(--text-primary)]"
              />
              <span>{t.addProject.useDefaultFolder}</span>
            </label>
          </div>
        </div>

        <div className="flex items-center justify-end gap-2 border-t border-[var(--border-subtle)] px-5 py-3">
          <button
            type="button"
            onClick={() => setOpen(false)}
            className="rounded-lg px-3 py-1.5 text-[12.5px] text-[var(--text-secondary)] transition hover:bg-[var(--bg-hover)] hover:text-[var(--text-primary)]"
          >
            {t.common.cancel}
          </button>
          <button
            type="submit"
            disabled={!canSubmit}
            className="rounded-lg bg-[var(--accent)] px-3.5 py-1.5 text-[12.5px] font-medium text-[var(--accent-fg)] transition hover:opacity-90 disabled:cursor-not-allowed disabled:opacity-40"
          >
            {t.addProject.submit}
          </button>
        </div>
      </form>
    </div>
  );
};
