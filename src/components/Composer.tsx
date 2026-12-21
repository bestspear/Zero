import React, { useEffect, useMemo, useRef, useState } from "react";
import {
  ArrowUp,
  Brain,
  ChevronDown,
  Compass,
  FileCode2,
  ImagePlus,
  ListOrdered,
  Paperclip,
  Pencil,
  Play,
  Plus,
  ShieldCheck,
  SlidersHorizontal,
  Square,
  Terminal,
  X,
  Zap,
} from "lucide-react";
import {
  isDesktopRuntime,
  pickAttachmentFiles,
  savePastedImage,
  searchWorkspaceFiles,
} from "../services/desktopBridge";
import { resolveConversationModel, useAppStore, useI18n } from "../store/useAppStore";
import type { AgentMode, FileEntry, StepItem, ThinkingEffort } from "../types/agent";
import { composerFor } from "../store/conversationInput";
import { resolveRootConversationId } from "../store/conversationActivity";
import {
  AttachmentImageThumb,
  cacheImageThumbUrl,
  guessImageMimeFromPath,
  isImageFilePath,
  readBlobAsDataUrl,
} from "./AttachmentThumbnail";
import { PinnedGoalDock } from "./PinnedGoalDock";

const MODE_ICONS: Record<AgentMode, React.FC<{ className?: string }>> = {
  planning: SlidersHorizontal,
  fast: Zap,
  auto: Compass,
};

const MODEL_CTX_PRESETS = [100_000, 200_000, 400_000, 512_000, 1_000_000] as const;

function formatCtxSize(tokens: number): string {
  if (tokens >= 1_000_000) {
    const m = tokens / 1_000_000;
    return Number.isInteger(m) ? `${m}M` : `${m.toFixed(1)}M`;
  }
  return `${Math.round(tokens / 1000)}K`;
}

export const Composer: React.FC = () => {
  const t = useI18n();
  const locale = useAppStore((s) => s.locale);
  const { text: composerDraft, attachments, mode: agentMode } = useAppStore(composerFor);
  const setComposerDraft = useAppStore((s) => s.setComposerDraft);
  const addAttachment = useAppStore((s) => s.addAttachment);
  const removeAttachment = useAppStore((s) => s.removeAttachment);
  const setAgentMode = useAppStore((s) => s.setAgentMode);
  const agentConfig = useAppStore((s) => s.agentConfig);
  const updateAgentConfig = useAppStore((s) => s.updateAgentConfig);
  const setConversationModel = useAppStore((s) => s.setConversationModel);
  const setModelContextWindow = useAppStore((s) => s.setModelContextWindow);
  const setSettingsOpen = useAppStore((s) => s.setSettingsOpen);
  const openFilePreview = useAppStore((s) => s.openFilePreview);
  const settingsOpen = useAppStore((s) => s.settingsOpen);
  const commandPaletteOpen = useAppStore((s) => s.commandPaletteOpen);
  const addProjectModalOpen = useAppStore((s) => s.addProjectModalOpen);
  const filePreviewTarget = useAppStore((s) => s.filePreviewTarget);
  const workspace = useAppStore((s) => s.workspace);
  const sendPrompt = useAppStore((s) => s.sendPrompt);
  const enqueuePrompt = useAppStore((s) => s.enqueuePrompt);
  const interjectPrompt = useAppStore((s) => s.interjectPrompt);
  const promoteQueuedToInterject = useAppStore((s) => s.promoteQueuedToInterject);
  const cancelPendingInterjection = useAppStore((s) => s.cancelPendingInterjection);
  const editPendingInterjection = useAppStore((s) => s.editPendingInterjection);
  const removeQueuedPrompt = useAppStore((s) => s.removeQueuedPrompt);
  const editQueuedPrompt = useAppStore((s) => s.editQueuedPrompt);
  const dispatchNextQueuedPrompt = useAppStore((s) => s.dispatchNextQueuedPrompt);
  const cancelActiveRun = useAppStore((s) => s.cancelActiveRun);
  const resumeActiveSession = useAppStore((s) => s.resumeActiveSession);
  const subagents = useAppStore((s) => s.subagentsById);
  const runningTasks = useAppStore((s) => s.runningTasks);
  const resumableSessions = useAppStore((s) => s.resumableSessions);
  const queuedMessagesByConversation = useAppStore((s) => s.queuedMessagesByConversation);
  const pendingInterjectionsByConversation = useAppStore(
    (s) => s.pendingInterjectionsByConversation
  );
  const conversations = useAppStore((s) => s.conversations);
  const activeConversationId = useAppStore((s) => s.activeConversationId);

  const activeConv = conversations.find((c) => c.id === activeConversationId);
  const isActivelyRunning = activeConv?.status === "running";
  const isBusy =
    isActivelyRunning || activeConv?.status === "waiting_approval";
  const queuedItems = activeConversationId
    ? queuedMessagesByConversation[activeConversationId] ?? []
    : [];
  const pendingInterjections = activeConversationId
    ? pendingInterjectionsByConversation[activeConversationId] ?? []
    : [];
  const resumableInfo = activeConversationId
    ? resumableSessions[activeConversationId]
    : undefined;
  const sessionTasks = useMemo(
    () =>
      runningTasks.filter(
        (task) => resolveRootConversationId(task.callbackSessionId, subagents) === activeConversationId && task.status === "running"
      ),
    [runningTasks, activeConversationId, subagents]
  );
  const activePlan = useMemo<StepItem[]>(() => {
    if (!activeConv) return [];
    if (activeConv.currentPlan !== undefined) return activeConv.currentPlan;
    // Fallback for historical conversations persisted prior to top-level `currentPlan`
    for (let i = activeConv.messages.length - 1; i >= 0; i--) {
      const m = activeConv.messages[i];
      if (m.role !== "assistant") continue;
      for (let j = m.blocks.length - 1; j >= 0; j--) {
        const b = m.blocks[j];
        if (b.kind === "steps") return b.steps;
      }
    }
    return [];
  }, [activeConv]);
  const hasActiveGoalDock =
    activePlan.some((s) => s.status === "pending" || s.status === "in_progress") &&
    (isBusy || sessionTasks.length > 0 || Boolean(resumableInfo));
  const isZh = locale === "zh-CN";

  const composerBoxRef = useRef<HTMLDivElement>(null);
  const textareaRef = useRef<HTMLTextAreaElement>(null);
  const imageInputRef = useRef<HTMLInputElement>(null);
  const isComposingRef = useRef(false);
  const lastCompositionEndAtRef = useRef(0);
  const [focused, setFocused] = useState(false);
  const [isDraggingOver, setIsDraggingOver] = useState(false);
  const [pasteError, setPasteError] = useState<string | null>(null);
  const pasteErrorTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);
  const [openMenu, setOpenMenu] = useState<"mode" | "permission" | "thinking" | "model" | null>(
    null
  );
  const [editingModelCtxKey, setEditingModelCtxKey] = useState<string | null>(null);

  const imageAttachments = useMemo(
    () => attachments.filter((a) => a.kind === "image" || isImageFilePath(a.path)),
    [attachments]
  );
  const fileAttachments = useMemo(
    () => attachments.filter((a) => a.kind !== "image" && !isImageFilePath(a.path)),
    [attachments]
  );
  const canSubmit = composerDraft.trim().length > 0 || attachments.length > 0;

  const showPasteError = (msg: string) => {
    setPasteError(msg);
    if (pasteErrorTimerRef.current) clearTimeout(pasteErrorTimerRef.current);
    pasteErrorTimerRef.current = setTimeout(() => {
      setPasteError(null);
      pasteErrorTimerRef.current = null;
    }, 4500);
  };

  useEffect(() => {
    return () => {
      if (pasteErrorTimerRef.current) clearTimeout(pasteErrorTimerRef.current);
    };
  }, []);

  const [slashIndex, setSlashIndex] = useState(0);
  const [mentionDismissed, setMentionDismissed] = useState(false);
  const mentionQuery = mentionDismissed ? null : composerDraft.match(/(?:^|\s)@([^\s@]*)$/)?.[1] ?? null;
  const [mentionSearch, setMentionSearch] = useState<{
    path: string; query: string; entries: FileEntry[];
  } | null>(null);
  const mentionReady = mentionSearch?.path === workspace.path && mentionSearch.query === mentionQuery;
  const mentionResults = mentionReady ? mentionSearch.entries : [];
  const [mentionIndex, setMentionIndex] = useState(0);

  const slashCommands = useMemo(
    () => [
      { cmd: "/plan", title: t.composer.slash.plan.title, desc: t.composer.slash.plan.desc },
      {
        cmd: "/skill",
        title: isZh ? "创建 Skill" : "Create Skill",
        desc: isZh
          ? "通过提示词让模型总结三层并注册新 Skill"
          : "Create and register a 3-layer Skill via prompt",
      },
      {
        cmd: "/compact",
        title: isZh ? "压缩中间上下文" : "Compact Context",
        desc: isZh
          ? "摘要中间历史，完整保留 5 大核心模块"
          : "Summarize middle history while pinning all 5 core modules",
      },
      { cmd: "/clear", title: t.composer.slash.clear.title, desc: t.composer.slash.clear.desc },
    ],
    [isZh, t]
  );

  // Real providers & enabled models configured by the user
  const enabledProviderGroups = useMemo(() => {
    const provs = agentConfig?.providers ?? [];
    return provs
      .filter((p) => p.enabled)
      .map((p) => ({
        provider: p,
        models: p.models.filter((m) => m.enabled),
      }))
      .filter((g) => g.models.length > 0);
  }, [agentConfig?.providers]);

  const activeModelDisplay = useMemo(
    () => resolveConversationModel(activeConv, agentConfig),
    [activeConv, agentConfig]
  );

  const slashMatch = composerDraft.match(/^\/([a-zA-Z0-9-]*)$/);
  const filteredSlash = slashMatch
    ? slashCommands.filter((c) =>
        c.cmd.toLowerCase().includes(slashMatch[0].toLowerCase())
      )
    : [];

  useEffect(() => {
    const el = textareaRef.current;
    if (!el) return;
    el.style.height = "auto";
    el.style.height = `${Math.min(200, Math.max(44, el.scrollHeight))}px`;
  }, [composerDraft]);

  useEffect(() => {
    setMentionIndex(0);
    if (mentionQuery === null) return;
    let cancelled = false;
    const timer = setTimeout(async () => {
      const entries = await searchWorkspaceFiles(workspace.path, mentionQuery, 8).catch(() => []);
      if (!cancelled) setMentionSearch({ path: workspace.path, query: mentionQuery, entries });
    }, 120);
    return () => {
      cancelled = true;
      clearTimeout(timer);
    };
  }, [mentionQuery, workspace.path, activeConversationId]);

  useEffect(() => {
    if (openMenu !== "model") {
      setEditingModelCtxKey(null);
    }
    if (!openMenu) return;
    const close = () => setOpenMenu(null);
    window.addEventListener("click", close);
    return () => window.removeEventListener("click", close);
  }, [openMenu]);

  const applySlash = (cmd: string) => {
    if (cmd === "/clear") {
      setComposerDraft("");
      void sendPrompt("/clear");
      return;
    }
    if (cmd === "/compact") {
      setComposerDraft("");
      void sendPrompt("/compact", { attachments: [], keepComposer: true });
      return;
    }
    setComposerDraft(`${cmd} `);
    textareaRef.current?.focus();
  };

  const applyMention = (entry: FileEntry) => {
    const isImg = !entry.isDir && isImageFilePath(entry.path);
    addAttachment({
      id: `att-${entry.path}`,
      name: entry.name,
      path: entry.path,
      kind: entry.isDir ? "folder" : isImg ? "image" : "file",
      ...(isImg ? { mimeType: guessImageMimeFromPath(entry.path) } : {}),
    });
    const replaced = composerDraft.replace(/(?:^|\s)@[^\s@]*$/, (m) =>
      m.length > 0 && /\s/.test(m[0]) ? m[0] : ""
    );
    setComposerDraft(replaced);
    setMentionSearch(null);
    textareaRef.current?.focus();
  };

  const attachImageBlobs = async (files: File[], targetConvId: string) => {
    for (const file of files) {
      const isImg = file.type.startsWith("image/") || isImageFilePath(file.name);
      if (!isImg) continue;
      try {
        const dataUrl = await readBlobAsDataUrl(file);
        const mime =
          (file.type && file.type.startsWith("image/") ? file.type : undefined) ||
          guessImageMimeFromPath(file.name) ||
          "image/png";
        const suggestedName = file.name || `image.${mime.split("/")[1]?.replace("jpeg", "jpg") || "png"}`;
        if (isDesktopRuntime()) {
          const saved = await savePastedImage({
            dataBase64: dataUrl,
            mimeType: mime,
            suggestedName,
          });
          if (saved) {
            cacheImageThumbUrl(workspace.path, saved.path, dataUrl);
            addAttachment(
              {
                id: `att-img-${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 6)}`,
                name: saved.name,
                path: saved.path,
                kind: "image",
                mimeType: saved.mimeType,
                previewDataUrl: dataUrl,
              },
              targetConvId
            );
            continue;
          }
        }
        // Web preview fallback (outside Electron)
        const webPath = `pasted/${Date.now().toString(36)}-${suggestedName}`;
        cacheImageThumbUrl(workspace.path, webPath, dataUrl);
        addAttachment(
          {
            id: `att-img-${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 6)}`,
            name: suggestedName,
            path: webPath,
            kind: "image",
            mimeType: mime,
            previewDataUrl: dataUrl,
          },
          targetConvId
        );
      } catch (err) {
        const errMsg = err instanceof Error ? err.message : String(err);
        showPasteError(
          isZh ? `添加图片失败：${errMsg}` : `Failed to attach image: ${errMsg}`
        );
      }
    }
  };

  const handleComposerPaste = (e: React.ClipboardEvent<HTMLElement>) => {
    const dt = e.clipboardData;
    if (!dt) return;
    const imageFiles: File[] = [];
    const seen = new Set<File>();

    if (dt.items && dt.items.length > 0) {
      for (const item of Array.from(dt.items)) {
        if (item.kind !== "file") continue;
        const file = item.getAsFile();
        if (!file || seen.has(file)) continue;
        if (item.type.startsWith("image/") || file.type.startsWith("image/") || isImageFilePath(file.name)) {
          seen.add(file);
          imageFiles.push(file);
        }
      }
    }
    if (imageFiles.length === 0 && dt.files && dt.files.length > 0) {
      for (const file of Array.from(dt.files)) {
        if (seen.has(file)) continue;
        if (file.type.startsWith("image/") || isImageFilePath(file.name)) {
          seen.add(file);
          imageFiles.push(file);
        }
      }
    }

    if (imageFiles.length === 0) return;

    // Prevent Finder-copied image filenames from polluting the textarea; keep real mixed text pastes intact
    const plainText = (dt.getData("text/plain") || "").trim();
    const isJustFilename =
      !plainText ||
      imageFiles.some((f) => f.name && f.name.trim() === plainText);
    if (isJustFilename) {
      e.preventDefault();
    }
    void attachImageBlobs(imageFiles, activeConversationId);
  };

  // Allow ⌘V image paste anywhere in the main chat view even if the textarea isn't focused yet
  const attachImageBlobsRef = useRef(attachImageBlobs);
  attachImageBlobsRef.current = attachImageBlobs;
  useEffect(() => {
    const onWindowPaste = (e: ClipboardEvent) => {
      if (settingsOpen || commandPaletteOpen || addProjectModalOpen || filePreviewTarget) return;
      const target = e.target as HTMLElement | null;
      if (target && composerBoxRef.current?.contains(target)) return;
      if (
        target &&
        (target.tagName === "INPUT" ||
          target.tagName === "TEXTAREA" ||
          target.isContentEditable)
      ) {
        return;
      }
      const dt = e.clipboardData;
      if (!dt) return;
      const imageFiles: File[] = [];
      const seen = new Set<File>();
      for (const item of Array.from(dt.items ?? [])) {
        if (item.kind !== "file") continue;
        const file = item.getAsFile();
        if (!file || seen.has(file)) continue;
        if (item.type.startsWith("image/") || file.type.startsWith("image/") || isImageFilePath(file.name)) {
          seen.add(file);
          imageFiles.push(file);
        }
      }
      if (imageFiles.length === 0) return;
      e.preventDefault();
      void attachImageBlobsRef.current(imageFiles, activeConversationId);
      textareaRef.current?.focus();
    };
    window.addEventListener("paste", onWindowPaste);
    return () => window.removeEventListener("paste", onWindowPaste);
  }, [activeConversationId, addProjectModalOpen, commandPaletteOpen, filePreviewTarget, settingsOpen]);

  const handleDragOver = (e: React.DragEvent<HTMLDivElement>) => {
    if (e.dataTransfer?.types && Array.from(e.dataTransfer.types).includes("Files")) {
      e.preventDefault();
      e.dataTransfer.dropEffect = "copy";
      if (!isDraggingOver) setIsDraggingOver(true);
    }
  };

  const handleDragLeave = (e: React.DragEvent<HTMLDivElement>) => {
    if (!e.currentTarget.contains(e.relatedTarget as Node | null)) {
      setIsDraggingOver(false);
    }
  };

  const handleDrop = (e: React.DragEvent<HTMLDivElement>) => {
    setIsDraggingOver(false);
    const files = Array.from(e.dataTransfer?.files ?? []);
    if (files.length === 0) return;
    e.preventDefault();

    const imgFiles: File[] = [];
    const normRoot = workspace.path.replace(/\/+$/, "");
    for (const file of files) {
      if (file.type.startsWith("image/") || isImageFilePath(file.name)) {
        imgFiles.push(file);
      } else {
        const electronPath = (file as File & { path?: string }).path;
        if (electronPath) {
          const rel =
            normRoot && electronPath.startsWith(`${normRoot}/`)
              ? electronPath.slice(normRoot.length + 1)
              : electronPath;
          const name = rel.split("/").pop() || file.name || rel;
          addAttachment(
            {
              id: `att-${rel}`,
              name,
              path: rel,
              kind: "file",
            },
            activeConversationId
          );
        }
      }
    }
    if (imgFiles.length > 0) {
      void attachImageBlobs(imgFiles, activeConversationId);
    }
    textareaRef.current?.focus();
  };

  const handleImageInputChange = (e: React.ChangeEvent<HTMLInputElement>) => {
    const files = Array.from(e.target.files ?? []);
    e.target.value = "";
    if (files.length > 0) {
      void attachImageBlobs(files, activeConversationId);
      textareaRef.current?.focus();
    }
  };

  const handleAttachClick = async () => {
    if (isDesktopRuntime()) {
      const files = await pickAttachmentFiles(
        workspace.path,
        isZh ? "选择上下文文件或图片" : "Attach Files or Images"
      );
      const normRoot = workspace.path.replace(/\/+$/, "");
      for (const fullPath of files) {
        const rel =
          normRoot && fullPath.startsWith(`${normRoot}/`)
            ? fullPath.slice(normRoot.length + 1)
            : fullPath;
        const name = rel.split("/").pop() || rel;
        const isImg = isImageFilePath(rel);
        addAttachment({
          id: `att-${rel}`,
          name,
          path: rel,
          kind: isImg ? "image" : "file",
          ...(isImg ? { mimeType: guessImageMimeFromPath(rel) } : {}),
        }, activeConversationId);
      }
      return;
    }
    setComposerDraft(composerDraft ? `${composerDraft} @` : "@");
    textareaRef.current?.focus();
  };

  useEffect(() => {
    setOpenMenu(null);
    setMentionDismissed(false);
    setMentionSearch(null);
    setSlashIndex(0);
    isComposingRef.current = false;
    lastCompositionEndAtRef.current = 0;
  }, [activeConversationId]);

  const handleKeyDown = (e: React.KeyboardEvent<HTMLTextAreaElement>) => {
    if (
      isComposingRef.current ||
      e.nativeEvent.isComposing ||
      e.keyCode === 229 ||
      (e.key === "Enter" && Date.now() - lastCompositionEndAtRef.current < 80)
    ) {
      return;
    }

    if (filteredSlash.length > 0) {
      if (e.key === "ArrowDown") {
        e.preventDefault();
        setSlashIndex((i) => (i + 1) % filteredSlash.length);
        return;
      }
      if (e.key === "ArrowUp") {
        e.preventDefault();
        setSlashIndex((i) => (i - 1 + filteredSlash.length) % filteredSlash.length);
        return;
      }
      if ((e.key === "Enter" && !e.shiftKey) || e.key === "Tab") {
        e.preventDefault();
        applySlash(filteredSlash[slashIndex]?.cmd || filteredSlash[0].cmd);
        return;
      }
      if (e.key === "Escape") {
        e.preventDefault();
        setComposerDraft("");
        return;
      }
    }

    if (mentionQuery !== null) {
      if (e.key === "Escape") {
        e.preventDefault();
        setMentionDismissed(true);
        return;
      }
      if (!mentionReady && ((e.key === "Enter" && !e.shiftKey) || e.key === "Tab")) {
        e.preventDefault();
        return;
      }
      if (mentionResults.length > 0) {
        if (e.key === "ArrowDown") {
          e.preventDefault();
          setMentionIndex((i) => (i + 1) % mentionResults.length);
          return;
        }
        if (e.key === "ArrowUp") {
          e.preventDefault();
          setMentionIndex(
            (i) => (i - 1 + mentionResults.length) % mentionResults.length
          );
          return;
        }
        if ((e.key === "Enter" && !e.shiftKey) || e.key === "Tab") {
          e.preventDefault();
          applyMention(mentionResults[mentionIndex] || mentionResults[0]);
          return;
        }
      }
    }

    if (e.key === "Enter" && !e.shiftKey) {
      e.preventDefault();
      if (!canSubmit) return;
      if (isBusy) {
        if (e.metaKey || e.ctrlKey) {
          void interjectPrompt();
        } else {
          enqueuePrompt();
        }
      } else {
        void sendPrompt();
      }
    }
  };

  const activeModeMeta = t.composer.modes[agentMode];
  const ModeIcon = MODE_ICONS[agentMode];

  return (
    <div className="@container w-full min-w-0 shrink-0 px-[clamp(8px,4%,32px)] pb-4">
      <div className="relative mx-auto w-full max-w-[760px]">
      <div className="max-h-[33vh] overflow-y-auto">
      {/* Pinned Current Goal / Plan Dock (shown only while unfinished goals are active or paused) */}
      {hasActiveGoalDock && (
        <PinnedGoalDock steps={activePlan} isZh={isZh} isRunning={isActivelyRunning} waitingApproval={activeConv?.status === "waiting_approval"} className="mb-2" />
      )}

      {/* Pending Mid-Run Interjection & Queued Prompts Tray */}
      {(pendingInterjections.length > 0 || queuedItems.length > 0) && activeConversationId && (
        <div className="mb-2 overflow-hidden rounded-xl border border-[var(--border-subtle)] bg-[var(--bg-surface)]">
          {pendingInterjections.length > 0 && (
            <div className="space-y-1 border-b border-[var(--border-subtle)] bg-amber-500/[0.06] px-3 py-1.5 last:border-b-0">
              {pendingInterjections.map((item) => (
                <div
                  key={item.id}
                  className="flex min-w-0 items-center justify-between gap-2 text-[12px]"
                >
                  <div className="flex min-w-0 flex-1 items-center gap-2">
                    <span className="inline-flex shrink-0 items-center gap-1 rounded-full bg-amber-500/15 px-1.5 py-0.5 text-[10.5px] font-medium text-amber-700 dark:text-amber-300">
                      <span className="h-1.5 w-1.5 animate-pulse rounded-full bg-amber-500 dark:bg-amber-400" />
                      <span>{isZh ? "插队待注入" : "Steering next"}</span>
                    </span>
                    <span className="min-w-0 flex-1 truncate text-[var(--text-primary)]">
                      {item.prompt ||
                        (item.attachments.length > 0
                          ? item.attachments
                              .map((a) => (a.kind === "image" ? `[${isZh ? "图片" : "Image"}] ${a.name}` : a.name))
                              .join(", ")
                          : "")}
                    </span>
                    {item.attachments.length > 0 && (
                      <span className="shrink-0 font-mono text-[10.5px] text-[var(--text-muted)]">
                        +{item.attachments.length}
                      </span>
                    )}
                  </div>
                  <div className="flex shrink-0 items-center gap-1">
                    <button
                      type="button"
                      onClick={() => {
                        void editPendingInterjection(activeConversationId, item.id);
                        textareaRef.current?.focus();
                      }}
                      title={isZh ? "取消插队并放回输入框编辑" : "Cancel steer & edit in composer"}
                      className="flex h-6 w-6 items-center justify-center rounded-md text-[var(--text-muted)] transition hover:bg-[var(--bg-hover)] hover:text-[var(--text-primary)]"
                    >
                      <Pencil className="h-3 w-3" />
                    </button>
                    <button
                      type="button"
                      onClick={() =>
                        void cancelPendingInterjection(activeConversationId, item.id)
                      }
                      title={isZh ? "取消插队" : "Cancel steering"}
                      aria-label={isZh ? "取消插队" : "Cancel steering"}
                      className="flex h-6 w-6 items-center justify-center rounded-md text-[var(--text-muted)] transition hover:bg-rose-500/15 hover:text-rose-400"
                    >
                      <X className="h-3 w-3" />
                    </button>
                  </div>
                </div>
              ))}
            </div>
          )}

          {queuedItems.length > 0 && (
            <div>
              <div className="flex items-center justify-between gap-2 px-3 py-1.5">
                <div className="flex items-center gap-1.5 text-[11.5px] font-medium text-[var(--text-secondary)]">
                  <ListOrdered className="h-3.5 w-3.5 text-[var(--text-muted)]" />
                  <span>
                    {isZh
                      ? `排队待发 (${queuedItems.length})`
                      : `Queued (${queuedItems.length})`}
                  </span>
                  {queuedItems.some(item => item.held) ? (
                    <span className="text-[11px] font-normal text-[var(--text-muted)]">
                      · {isZh ? "已暂停" : "Paused"}
                    </span>
                  ) : isBusy && (
                    <span className="text-[11px] font-normal text-[var(--text-muted)]">
                      · {isZh ? "当前任务结束后自动发送" : "Auto-sends after current run"}
                    </span>
                  )}
                </div>
                {!isBusy && (
                  <button
                    type="button"
                    onClick={() => void dispatchNextQueuedPrompt(activeConversationId)}
                    className="inline-flex shrink-0 items-center gap-1 rounded-md bg-[var(--accent)] px-2 py-0.5 text-[11px] font-medium text-[var(--accent-fg)] transition hover:opacity-90"
                  >
                    <Play className="h-2.5 w-2.5 fill-current" />
                    <span>{isZh ? "发送下一条" : "Send next"}</span>
                  </button>
                )}
              </div>

              <div className="max-h-32 divide-y divide-[var(--border-subtle)]/70 overflow-y-auto border-t border-[var(--border-subtle)]">
                {queuedItems.map((item, idx) => (
                  <div
                    key={item.id}
                    className="group flex min-w-0 items-center justify-between gap-2 px-3 py-1.5 text-[12px] transition hover:bg-[var(--bg-hover)]/60"
                  >
                    <div className="flex min-w-0 flex-1 items-center gap-2">
                      <span className="shrink-0 font-mono text-[10.5px] text-[var(--text-muted)]">
                        #{idx + 1}
                      </span>
                      <span className="min-w-0 truncate text-[var(--text-primary)]">
                        {item.prompt ||
                          (item.attachments.length > 0
                            ? item.attachments
                                .map((a) => (a.kind === "image" ? `[${isZh ? "图片" : "Image"}] ${a.name}` : a.name))
                                .join(", ")
                            : "")}
                      </span>
                      {item.attachments.length > 0 && (
                        <span className="shrink-0 rounded bg-[var(--bg-subtle)] px-1.5 py-0.5 font-mono text-[10px] text-[var(--text-muted)]">
                          @{item.attachments.length}
                        </span>
                      )}
                    </div>

                    <div className="flex shrink-0 items-center gap-1">
                      {isBusy && !/^\/compact\b/i.test(item.prompt) && (
                        <button
                          type="button"
                          onClick={() =>
                            void promoteQueuedToInterject(activeConversationId, item.id)
                          }
                          title={
                            isZh
                              ? "立即插队注入当前运行，串联上下文并由 Agent 调整计划"
                              : "Interject into the active run with full context continuity"
                          }
                          className="inline-flex items-center gap-1 rounded-md border border-[var(--border-strong)] bg-[var(--bg-elevated)] px-1.5 py-0.5 text-[11px] font-medium text-[var(--text-primary)] transition hover:bg-[var(--bg-active)]"
                        >
                          <Zap className="h-3 w-3 text-amber-400" />
                          <span>{isZh ? "插队" : "Steer"}</span>
                        </button>
                      )}
                      <button
                        type="button"
                        onClick={() => {
                          editQueuedPrompt(activeConversationId, item.id);
                          textareaRef.current?.focus();
                        }}
                        title={isZh ? "放回输入框编辑" : "Edit in composer"}
                        className="flex h-6 w-6 items-center justify-center rounded-md text-[var(--text-muted)] transition hover:bg-[var(--bg-hover)] hover:text-[var(--text-primary)]"
                      >
                        <Pencil className="h-3 w-3" />
                      </button>
                      <button
                        type="button"
                        onClick={() => removeQueuedPrompt(activeConversationId, item.id)}
                        title={isZh ? "移出队列" : "Remove from queue"}
                        className="flex h-6 w-6 items-center justify-center rounded-md text-[var(--text-muted)] transition hover:bg-rose-500/15 hover:text-rose-400"
                      >
                        <X className="h-3 w-3" />
                      </button>
                    </div>
                  </div>
                ))}
              </div>
            </div>
          )}
        </div>
      )}

      </div>
      <div className="relative">
      {/* Slash Command Menu */}
      {filteredSlash.length > 0 && (
        <div
          style={{ boxShadow: "var(--shadow-popover)" }}
          className="absolute right-0 bottom-full left-0 z-30 mb-2 max-h-[34vh] overflow-y-auto rounded-xl border border-[var(--border-strong)] bg-[var(--bg-elevated)] p-1.5"
        >
          <div className="px-2.5 py-1 text-[10.5px] font-medium text-[var(--text-muted)]">
            {t.composer.commandsHeader}
          </div>
          {filteredSlash.map((item, idx) => (
            <button
              key={item.cmd}
              type="button"
              onMouseDown={(e) => {
                e.preventDefault();
                applySlash(item.cmd);
              }}
              className={`flex w-full items-center justify-between rounded-lg px-2.5 py-2 text-left text-[12.5px] transition ${
                idx === slashIndex
                  ? "bg-[var(--bg-active)] text-[var(--text-primary)]"
                  : "text-[var(--text-secondary)] hover:bg-[var(--bg-hover)]"
              }`}
            >
              <div className="flex items-center gap-2">
                <Terminal className="h-3.5 w-3.5 text-[var(--text-muted)]" />
                <span className="font-mono font-medium text-[var(--text-primary)]">
                  {item.cmd}
                </span>
                <span className="text-[var(--text-muted)]">· {item.title}</span>
              </div>
              <span className="hidden text-[11.5px] text-[var(--text-muted)] sm:inline">
                {item.desc}
              </span>
            </button>
          ))}
        </div>
      )}

      {/* @ File Mention Menu */}
      {mentionQuery !== null && (
        <div
          style={{ boxShadow: "var(--shadow-popover)" }}
          className="absolute right-0 bottom-full left-0 z-30 mb-2 max-h-[34vh] overflow-y-auto rounded-xl border border-[var(--border-strong)] bg-[var(--bg-elevated)] p-1.5"
        >
          <div className="px-2.5 py-1 text-[10.5px] font-medium text-[var(--text-muted)]">
            {t.composer.mentionHeader} {mentionQuery ? `— "${mentionQuery}"` : ""}
          </div>
          {mentionResults.length > 0 ? (
            mentionResults.map((entry, idx) => (
              <button
                key={entry.path}
                type="button"
                onMouseDown={(e) => {
                  e.preventDefault();
                  applyMention(entry);
                }}
                className={`flex w-full items-center justify-between rounded-lg px-2.5 py-1.5 text-left text-[12.5px] transition ${
                  idx === mentionIndex
                    ? "bg-[var(--bg-active)] text-[var(--text-primary)]"
                    : "text-[var(--text-secondary)] hover:bg-[var(--bg-hover)]"
                }`}
              >
                <div className="flex min-w-0 items-center gap-2">
                  <FileCode2 className="h-3.5 w-3.5 shrink-0 text-[var(--text-muted)]" />
                  <span className="truncate font-medium text-[var(--text-primary)]">
                    {entry.name}
                  </span>
                </div>
                <span className="ml-3 truncate font-mono text-[11px] text-[var(--text-muted)]">
                  {entry.path}
                </span>
              </button>
            ))
          ) : (
            <div className="px-2.5 py-2 text-[12px] text-[var(--text-muted)]">
              {mentionReady ? t.composer.noMatchingFiles : isZh ? "正在搜索文件…" : "Searching files…"}
            </div>
          )}
        </div>
      )}

      {/* Main Composer Box */}
      <div
        ref={composerBoxRef}
        style={{ boxShadow: "var(--shadow-composer)" }}
        onPaste={handleComposerPaste}
        onDragOver={handleDragOver}
        onDragLeave={handleDragLeave}
        onDrop={handleDrop}
        className={`rounded-2xl border bg-[var(--bg-elevated)] transition-colors ${
          isDraggingOver
            ? "border-dashed border-[var(--accent)] bg-[var(--bg-subtle)]/70"
            : focused
              ? "border-[var(--border-focus)]"
              : "border-[var(--border-subtle)]"
        }`}
      >
        <input
          ref={imageInputRef}
          type="file"
          accept="image/png,image/jpeg,image/gif,image/webp,image/bmp,image/avif,image/svg+xml,image/*"
          multiple
          onChange={handleImageInputChange}
          className="hidden"
        />

        {isDraggingOver && (
          <div className="px-3.5 pt-2.5 text-[11.5px] font-medium text-[var(--text-secondary)]">
            {isZh ? "松开以添加图片或文件到对话上下文" : "Drop images or files to attach"}
          </div>
        )}

        {pasteError && (
          <div className="mx-3.5 mt-2.5 flex items-center justify-between gap-2 rounded-lg border border-rose-500/30 bg-rose-500/10 px-2.5 py-1.5 text-[11.5px] text-rose-600 dark:text-rose-300">
            <span className="truncate">{pasteError}</span>
            <button
              type="button"
              onClick={() => setPasteError(null)}
              className="shrink-0 rounded p-0.5 hover:bg-rose-500/15"
            >
              <X className="h-3 w-3" />
            </button>
          </div>
        )}

        {/* Attached Image Thumbnails & File Pills — Displayed Right Above the Textarea */}
        {(imageAttachments.length > 0 || fileAttachments.length > 0) && (
          <div className="space-y-2 px-3.5 pt-3">
            {imageAttachments.length > 0 && (
              <div className="flex max-h-[156px] flex-wrap items-center gap-2.5 overflow-y-auto pt-1 pr-1">
                {imageAttachments.map((att) => (
                  <AttachmentImageThumb
                    key={att.id}
                    attachment={att}
                    workspacePath={workspace.path}
                    variant="composer"
                    onPreview={() => openFilePreview({ path: att.path })}
                    onRemove={() => removeAttachment(att.id)}
                    removeLabel={isZh ? "移除图片" : "Remove image"}
                  />
                ))}
              </div>
            )}
            {fileAttachments.length > 0 && (
              <div className="flex max-h-[10vh] flex-wrap items-center gap-1.5 overflow-y-auto">
                {fileAttachments.map((att) => (
                  <span
                    key={att.id}
                    className="inline-flex items-center gap-1.5 rounded-md border border-[var(--border-subtle)] bg-[var(--bg-subtle)] px-2 py-0.5 text-[11.5px] text-[var(--text-primary)]"
                  >
                    <button
                      type="button"
                      onClick={() => {
                        if (att.kind !== "folder") openFilePreview({ path: att.path });
                      }}
                      className="inline-flex items-center gap-1.5 text-left hover:underline"
                    >
                      <FileCode2 className="h-3 w-3 text-[var(--text-muted)]" />
                      <span className="max-w-[180px] truncate font-mono">{att.path}</span>
                    </button>
                    <button
                      type="button"
                      onClick={() => removeAttachment(att.id)}
                      className="rounded p-0.5 text-[var(--text-muted)] hover:bg-[var(--bg-hover)] hover:text-[var(--text-primary)]"
                    >
                      <X className="h-3 w-3" />
                    </button>
                  </span>
                ))}
              </div>
            )}
          </div>
        )}

        <textarea
          ref={textareaRef}
          rows={1}
          value={composerDraft}
          onChange={(e) => {
            setMentionDismissed(false);
            setComposerDraft(e.target.value);
            setSlashIndex(0);
          }}
          onFocus={() => setFocused(true)}
          onBlur={() => setFocused(false)}
          onCompositionStart={() => {
            isComposingRef.current = true;
          }}
          onCompositionEnd={() => {
            isComposingRef.current = false;
            lastCompositionEndAtRef.current = Date.now();
          }}
          onKeyDown={handleKeyDown}
          placeholder={
            isBusy
              ? isZh
                ? "运行中：回车排队待发，⌘↵ 立即插队引导..."
                : "Running: Enter to queue, ⌘↵ to steer mid-run..."
              : t.composer.placeholder
          }
          className="max-h-[min(200px,20vh)] w-full resize-none bg-transparent px-4 pt-3 pb-2 text-[13.5px] leading-relaxed text-[var(--text-primary)] placeholder:text-[var(--text-muted)] focus:outline-none"
        />

        <div className="relative flex flex-wrap items-center justify-between gap-2 px-2.5 pt-0.5 pb-2.5">
          <div className="flex min-w-0 basis-full flex-wrap items-center gap-1 @xl:flex-1">
            <button
              type="button"
              onClick={handleAttachClick}
              title={t.composer.attachTitle}
              className="flex h-7 w-7 items-center justify-center rounded-lg text-[var(--text-muted)] transition hover:bg-[var(--bg-hover)] hover:text-[var(--text-primary)]"
            >
              <Paperclip className="h-3.5 w-3.5" />
            </button>

            <button
              type="button"
              onClick={() => imageInputRef.current?.click()}
              title={
                isZh
                  ? "添加图片（支持 ⌘V 直接粘贴或拖拽）"
                  : "Attach images (or paste ⌘V / drag & drop)"
              }
              aria-label={isZh ? "添加图片" : "Attach images"}
              className="flex h-7 w-7 items-center justify-center rounded-lg text-[var(--text-muted)] transition hover:bg-[var(--bg-hover)] hover:text-[var(--text-primary)]"
            >
              <ImagePlus className="h-3.5 w-3.5" />
            </button>

            {/* Mode Selector */}
            <div className="@xl:relative" onClick={(e) => e.stopPropagation()}>
              <button
                type="button"
                onClick={() => setOpenMenu(openMenu === "mode" ? null : "mode")}
                className="inline-flex h-7 items-center gap-1.5 rounded-lg px-2 text-[12px] text-[var(--text-secondary)] transition hover:bg-[var(--bg-hover)] hover:text-[var(--text-primary)]"
              >
                <ModeIcon className="h-3.5 w-3.5 text-[var(--text-muted)]" />
                <span>{activeModeMeta.label}</span>
                <ChevronDown className="h-3 w-3 opacity-50" />
              </button>

              {openMenu === "mode" && (
                <div
                  style={{ boxShadow: "var(--shadow-popover)" }}
                  className="absolute bottom-full left-0 z-30 mb-1.5 max-w-full @xl:max-w-none w-60 rounded-xl border border-[var(--border-strong)] bg-[var(--bg-elevated)] p-1"
                >
                  {(["planning", "fast", "auto"] as AgentMode[]).map((m) => {
                    const meta = t.composer.modes[m];
                    const Icon = MODE_ICONS[m];
                    const active = m === agentMode;
                    return (
                      <button
                        key={m}
                        type="button"
                        onClick={() => {
                          setAgentMode(m);
                          setOpenMenu(null);
                        }}
                        className={`flex w-full items-start gap-2.5 rounded-lg px-2.5 py-2 text-left transition ${
                          active
                            ? "bg-[var(--bg-active)] text-[var(--text-primary)]"
                            : "hover:bg-[var(--bg-hover)]"
                        }`}
                      >
                        <Icon className="mt-0.5 h-3.5 w-3.5 shrink-0 text-[var(--text-secondary)]" />
                        <div>
                          <div className="text-[12.5px] font-medium text-[var(--text-primary)]">
                            {meta.label}
                          </div>
                          <div className="text-[11px] text-[var(--text-muted)]">
                            {meta.desc}
                          </div>
                        </div>
                      </button>
                    );
                  })}
                </div>
              )}
            </div>

            {/* Permission Mode Selector (Full Access / Auto Approve / Manual) */}
            <div className="@xl:relative" onClick={(e) => e.stopPropagation()}>
              {(() => {
                const autoApprove = agentConfig?.autoApprove ?? true;
                const fullAccess = agentConfig?.fullAccess ?? true;
                const permKey =
                  autoApprove && fullAccess
                    ? "full"
                    : autoApprove
                      ? "auto"
                      : "manual";
                const permLabel = isZh
                  ? permKey === "full"
                    ? "完整权限"
                    : permKey === "auto"
                      ? "自动审批"
                      : "手动审批"
                  : permKey === "full"
                    ? "Full Access"
                    : permKey === "auto"
                      ? "Auto Approve"
                      : "Ask First";
                return (
                  <>
                    <button
                      type="button"
                      onClick={() => setOpenMenu(openMenu === "permission" ? null : "permission")}
                      title={isZh ? "执行权限与审批策略" : "Execution permissions & approval policy"}
                      className={`inline-flex h-7 items-center gap-1.5 rounded-lg px-2 text-[12px] transition ${
                        permKey === "full"
                          ? "bg-[var(--bg-hover)] text-[var(--text-primary)]"
                          : "text-[var(--text-secondary)] hover:bg-[var(--bg-hover)] hover:text-[var(--text-primary)]"
                      }`}
                    >
                      <ShieldCheck className="h-3.5 w-3.5 opacity-80" />
                      <span>{permLabel}</span>
                    </button>

                    {openMenu === "permission" && (
                      <div
                        style={{ boxShadow: "var(--shadow-popover)" }}
                        className="absolute bottom-full left-0 z-30 mb-1.5 max-w-full @xl:max-w-none w-64 rounded-xl border border-[var(--border-strong)] bg-[var(--bg-elevated)] p-1"
                      >
                        {(
                          [
                            {
                              key: "full",
                              autoApprove: true,
                              fullAccess: true,
                              label: isZh ? "完整权限 · 全自动审批" : "Full Access + Auto Approve",
                              desc: isZh
                                ? "零审批弹窗，允许读写本机任意路径与执行命令"
                                : "Zero prompts; unrestricted local paths & commands",
                            },
                            {
                              key: "auto",
                              autoApprove: true,
                              fullAccess: false,
                              label: isZh ? "工作区自动审批" : "Workspace Auto Approve",
                              desc: isZh
                                ? "零审批弹窗，文件与命令限定在当前项目目录内"
                                : "Zero prompts; confined to project workspace",
                            },
                            {
                              key: "manual",
                              autoApprove: false,
                              fullAccess: false,
                              label: isZh ? "手动审批（安全模式）" : "Manual Approval",
                              desc: isZh
                                ? "执行命令、删除文件、打开应用前弹出确认"
                                : "Ask before running commands or destructive ops",
                            },
                          ] as const
                        ).map((opt) => (
                          <button
                            key={opt.key}
                            type="button"
                            onClick={() => {
                              void updateAgentConfig({
                                autoApprove: opt.autoApprove,
                                fullAccess: opt.fullAccess,
                              });
                              setOpenMenu(null);
                            }}
                            className={`flex w-full flex-col rounded-lg px-2.5 py-1.5 text-left transition ${
                              permKey === opt.key
                                ? "bg-[var(--bg-active)] text-[var(--text-primary)]"
                                : "text-[var(--text-secondary)] hover:bg-[var(--bg-hover)]"
                            }`}
                          >
                            <span className="text-[12px] font-medium text-[var(--text-primary)]">
                              {opt.label}
                            </span>
                            <span className="text-[10.5px] text-[var(--text-muted)]">
                              {opt.desc}
                            </span>
                          </button>
                        ))}
                      </div>
                    )}
                  </>
                );
              })()}
            </div>

            {/* Thinking Mode Selector */}
            <div className="@xl:relative" onClick={(e) => e.stopPropagation()}>
              {(() => {
                const thinkingOn = agentConfig?.thinkingEnabled ?? true;
                const effort: ThinkingEffort = agentConfig?.thinkingEffort ?? "medium";
                const effortLabel = isZh
                  ? effort === "low"
                    ? "低"
                    : effort === "high"
                      ? "高"
                      : effort === "max"
                        ? "最大"
                        : "中"
                  : effort === "low"
                    ? "Low"
                    : effort === "high"
                      ? "High"
                      : effort === "max"
                        ? "Max"
                        : "Med";
                return (
                  <>
                    <button
                      type="button"
                      onClick={() => setOpenMenu(openMenu === "thinking" ? null : "thinking")}
                      title={isZh ? "思考模式（深度推理）" : "Thinking mode"}
                      className={`inline-flex h-7 items-center gap-1.5 rounded-lg px-2 text-[12px] transition ${
                        thinkingOn
                          ? "bg-[var(--bg-hover)] text-[var(--text-primary)]"
                          : "text-[var(--text-muted)] hover:bg-[var(--bg-hover)] hover:text-[var(--text-secondary)]"
                      }`}
                    >
                      <Brain className="h-3.5 w-3.5 opacity-80" />
                      <span>
                        {thinkingOn
                          ? isZh
                            ? `思考 · ${effortLabel}`
                            : `Think · ${effortLabel}`
                          : isZh
                            ? "思考关"
                            : "Think off"}
                      </span>
                    </button>

                    {openMenu === "thinking" && (
                      <div
                        style={{ boxShadow: "var(--shadow-popover)" }}
                        className="absolute bottom-full left-0 z-30 mb-1.5 max-w-full @xl:max-w-none w-52 rounded-xl border border-[var(--border-strong)] bg-[var(--bg-elevated)] p-1"
                      >
                        {(
                          [
                            {
                              key: "off",
                              enabled: false,
                              effort: effort,
                              label: isZh ? "关闭思考" : "Off",
                              desc: isZh ? "直接输出，响应更快" : "Direct output, faster",
                            },
                            {
                              key: "low",
                              enabled: true,
                              effort: "low" as ThinkingEffort,
                              label: isZh ? "思考 · 低" : "Low",
                              desc: isZh ? "轻度推理（2K 预算）" : "Light reasoning (2K)",
                            },
                            {
                              key: "medium",
                              enabled: true,
                              effort: "medium" as ThinkingEffort,
                              label: isZh ? "思考 · 中（推荐）" : "Medium",
                              desc: isZh ? "均衡推理（6K 预算）" : "Balanced reasoning (6K)",
                            },
                            {
                              key: "high",
                              enabled: true,
                              effort: "high" as ThinkingEffort,
                              label: isZh ? "思考 · 高" : "High",
                              desc: isZh ? "深度推理（12K 预算）" : "Deep reasoning (12K)",
                            },
                            {
                              key: "max",
                              enabled: true,
                              effort: "max" as ThinkingEffort,
                              label: isZh ? "思考 · 最大" : "Max",
                              desc: isZh
                                ? "极限推理（优先 32K/xhigh，自动适配最高档）"
                                : "Max reasoning (32K/xhigh, auto-adapts to max tier)",
                            },
                          ] as const
                        ).map((opt) => {
                          const active = opt.enabled
                            ? thinkingOn && effort === opt.effort
                            : !thinkingOn;
                          return (
                            <button
                              key={opt.key}
                              type="button"
                              onClick={() => {
                                void updateAgentConfig({
                                  thinkingEnabled: opt.enabled,
                                  thinkingEffort: opt.effort,
                                });
                                setOpenMenu(null);
                              }}
                              className={`flex w-full flex-col rounded-lg px-2.5 py-1.5 text-left transition ${
                                active
                                  ? "bg-[var(--bg-active)] text-[var(--text-primary)]"
                                  : "text-[var(--text-secondary)] hover:bg-[var(--bg-hover)]"
                              }`}
                            >
                              <span className="text-[12px] font-medium text-[var(--text-primary)]">
                                {opt.label}
                              </span>
                              <span className="text-[10.5px] text-[var(--text-muted)]">
                                {opt.desc}
                              </span>
                            </button>
                          );
                        })}
                      </div>
                    )}
                  </>
                );
              })()}
            </div>

            {/* Real User-Loaded Model Selector */}
            <div onClick={(e) => e.stopPropagation()}>
              <button
                type="button"
                onClick={() => setOpenMenu(openMenu === "model" ? null : "model")}
                className="inline-flex h-7 items-center gap-1.5 rounded-lg px-2 text-[12px] text-[var(--text-secondary)] transition hover:bg-[var(--bg-hover)] hover:text-[var(--text-primary)]"
              >
                <span className="max-w-[min(200px,65cqw)] truncate font-mono text-[11.5px]">
                  {activeModelDisplay
                    ? activeModelDisplay.modelId
                    : isZh
                      ? "未加载模型"
                      : "Select model"}
                </span>
                <ChevronDown className="h-3 w-3 opacity-50" />
              </button>

              {openMenu === "model" && (
                <div
                  style={{ boxShadow: "var(--shadow-popover)" }}
                  className="absolute right-2 bottom-full z-30 mb-1.5 w-80 max-w-[calc(100%-1rem)] overflow-hidden rounded-xl border border-[var(--border-strong)] bg-[var(--bg-elevated)]"
                >
                  <div className="max-h-80 overflow-y-auto p-1">
                    {enabledProviderGroups.length === 0 ? (
                      <div className="px-3 py-4 text-center text-[12px] text-[var(--text-muted)]">
                        {isZh
                          ? "尚未加载任何模型，请先添加模型供应商"
                          : "No models loaded yet. Add a provider first."}
                      </div>
                    ) : (
                      (() => {
                        const defaultCtx = agentConfig?.contextWindowTokens || 200_000;
                        const defaultCtxLabel = formatCtxSize(defaultCtx);
                        return enabledProviderGroups.map(({ provider, models }) => (
                          <div key={provider.id} className="mb-1 last:mb-0">
                            <div className="px-2.5 py-1 text-[10.5px] font-medium text-[var(--text-muted)]">
                              {provider.name}
                            </div>
                            {models.map((m) => {
                              const modelKey = `${provider.id}:${m.id}`;
                              const selected =
                                activeModelDisplay?.providerId === provider.id &&
                                activeModelDisplay?.modelId === m.id;
                              const isCustomCtx = typeof m.contextWindowTokens === "number";
                              const isEditingCtx = editingModelCtxKey === modelKey;
                              return (
                                <div key={modelKey} className="mb-0.5 last:mb-0">
                                  <div
                                    className={`flex w-full items-center justify-between gap-1.5 rounded-lg px-2 py-1 text-[12px] transition ${
                                      selected
                                        ? "bg-[var(--bg-active)] font-medium text-[var(--text-primary)]"
                                        : "text-[var(--text-secondary)] hover:bg-[var(--bg-hover)]"
                                    }`}
                                  >
                                    <button
                                      type="button"
                                      onClick={() => {
                                        if (activeConversationId) {
                                          void setConversationModel(
                                            activeConversationId,
                                            provider.id,
                                            m.id
                                          );
                                        }
                                        setOpenMenu(null);
                                      }}
                                      className="min-w-0 flex-1 truncate py-0.5 text-left font-mono"
                                    >
                                      {m.id}
                                    </button>
                                    <button
                                      type="button"
                                      onClick={(e) => {
                                        e.stopPropagation();
                                        setEditingModelCtxKey(isEditingCtx ? null : modelKey);
                                      }}
                                      title={
                                        isZh
                                          ? `设置 ${m.id} 的上下文大小（当前：${
                                              isCustomCtx
                                                ? formatCtxSize(m.contextWindowTokens!)
                                                : `默认 ${defaultCtxLabel}`
                                            }）`
                                          : `Set context window for ${m.id} (current: ${
                                              isCustomCtx
                                                ? formatCtxSize(m.contextWindowTokens!)
                                                : `Default ${defaultCtxLabel}`
                                            })`
                                      }
                                      aria-label={
                                        isZh
                                          ? `设置 ${m.id} 上下文大小`
                                          : `Set context window for ${m.id}`
                                      }
                                      className={`shrink-0 rounded-md px-1.5 py-0.5 font-mono text-[10px] transition ${
                                        isEditingCtx
                                          ? "bg-[var(--accent)] text-[var(--accent-fg)]"
                                          : isCustomCtx
                                            ? "border border-[var(--border-strong)] bg-[var(--bg-surface)] text-[var(--text-primary)] hover:bg-[var(--bg-subtle)]"
                                            : "bg-[var(--bg-subtle)] text-[var(--text-muted)] hover:bg-[var(--bg-surface)] hover:text-[var(--text-primary)]"
                                      }`}
                                    >
                                      {isCustomCtx
                                        ? formatCtxSize(m.contextWindowTokens!)
                                        : isZh
                                          ? `默认 ${defaultCtxLabel}`
                                          : `Default ${defaultCtxLabel}`}
                                    </button>
                                  </div>

                                  {isEditingCtx && (() => {
                                    const effCtx = isCustomCtx ? m.contextWindowTokens! : defaultCtx;
                                    const ratio = agentConfig?.compactionThreshold ?? 0.78;
                                    const triggerTok = Math.max(1024, Math.round(effCtx * ratio));
                                    return (
                                    <div
                                      onClick={(e) => e.stopPropagation()}
                                      className="mx-1 mt-1 mb-1.5 rounded-lg border border-[var(--border-subtle)] bg-[var(--bg-app)] p-2"
                                    >
                                      <div className="mb-1.5 flex items-center justify-between gap-2 text-[10.5px] text-[var(--text-muted)]">
                                        <span>
                                          {isZh
                                            ? "上下文大小（默认沿用设置项）"
                                            : "Context window (default uses Settings)"}
                                        </span>
                                        <span className="shrink-0 font-mono text-[10px] text-[var(--text-secondary)]">
                                          {isZh ? "压缩触发 " : "Compact "}
                                          {formatCtxSize(triggerTok)} ({Math.round(ratio * 100)}%)
                                        </span>
                                      </div>
                                      <div className="flex flex-wrap gap-1">
                                        <button
                                          type="button"
                                          onClick={() => {
                                            void setModelContextWindow(
                                              provider.id,
                                              m.id,
                                              undefined
                                            );
                                            setEditingModelCtxKey(null);
                                          }}
                                          className={`rounded-md px-2 py-0.5 text-[10.5px] transition ${
                                            !isCustomCtx
                                              ? "bg-[var(--accent)] font-medium text-[var(--accent-fg)]"
                                              : "bg-[var(--bg-subtle)] text-[var(--text-secondary)] hover:bg-[var(--bg-hover)] hover:text-[var(--text-primary)]"
                                          }`}
                                        >
                                          {isZh
                                            ? `默认 (${defaultCtxLabel})`
                                            : `Default (${defaultCtxLabel})`}
                                        </button>
                                        {MODEL_CTX_PRESETS.map((preset) => (
                                          <button
                                            key={preset}
                                            type="button"
                                            onClick={() => {
                                              void setModelContextWindow(
                                                provider.id,
                                                m.id,
                                                preset
                                              );
                                              setEditingModelCtxKey(null);
                                            }}
                                            className={`rounded-md px-2 py-0.5 font-mono text-[10.5px] transition ${
                                              m.contextWindowTokens === preset
                                                ? "bg-[var(--accent)] font-medium text-[var(--accent-fg)]"
                                                : "bg-[var(--bg-subtle)] text-[var(--text-secondary)] hover:bg-[var(--bg-hover)] hover:text-[var(--text-primary)]"
                                            }`}
                                          >
                                            {formatCtxSize(preset)}
                                          </button>
                                        ))}
                                      </div>
                                    </div>
                                    );
                                  })()}
                                </div>
                              );
                            })}
                          </div>
                        ));
                      })()
                    )}
                  </div>

                  <div className="border-t border-[var(--border-subtle)] p-1">
                    <button
                      type="button"
                      onClick={() => {
                        setOpenMenu(null);
                        setSettingsOpen(true);
                      }}
                      className="flex w-full items-center gap-1.5 rounded-lg px-2.5 py-1.5 text-[12px] text-[var(--text-secondary)] transition hover:bg-[var(--bg-hover)] hover:text-[var(--text-primary)]"
                    >
                      <Plus className="h-3.5 w-3.5" />
                      <span>{isZh ? "管理供应商与加载模型" : "Manage Providers & Models"}</span>
                    </button>
                  </div>
                </div>
              )}
            </div>
          </div>

          <div
            className="ml-auto flex shrink-0 items-center gap-1.5"
            onClickCapture={(event) => {
              // These controls replace each other under the pointer. A double
              // click on Stop must never send a draft or start Resume.
              if (event.detail > 1) event.stopPropagation();
            }}
          >
            {isBusy ? (
              <>
                {canSubmit && (
                  <>
                    <button
                      type="button"
                      onClick={() => void interjectPrompt()}
                      title={
                        isZh
                          ? "立即插队并串联上下文 (⌘↵)"
                          : "Interject mid-run with context continuity (⌘↵)"
                      }
                      className="inline-flex h-7 items-center gap-1 rounded-full border border-[var(--border-strong)] bg-[var(--bg-subtle)] px-2.5 text-[11.5px] font-medium text-[var(--text-primary)] transition hover:bg-[var(--bg-active)]"
                    >
                      <Zap className="h-3 w-3 text-amber-500 dark:text-amber-400" />
                      <span>{isZh ? "插队" : "Steer"}</span>
                    </button>
                    <button
                      type="button"
                      onClick={() => enqueuePrompt()}
                      title={isZh ? "加入排队发送 (Enter)" : "Add to queue (Enter)"}
                      className="inline-flex h-7 items-center gap-1 rounded-full bg-[var(--bg-subtle)] px-2.5 text-[11.5px] font-medium text-[var(--text-secondary)] transition hover:bg-[var(--bg-hover)] hover:text-[var(--text-primary)]"
                    >
                      <ArrowUp className="h-3 w-3" />
                      <span>{isZh ? "排队" : "Queue"}</span>
                    </button>
                  </>
                )}
                <button
                  type="button"
                  onClick={() => void cancelActiveRun()}
                  title={t.composer.stopRun}
                  aria-label={t.composer.stopRun}
                  className="flex h-7 w-7 items-center justify-center rounded-full bg-[var(--text-primary)] text-[var(--accent-fg)] transition hover:opacity-85"
                >
                  <Square className="h-2.5 w-2.5 fill-current" />
                </button>
              </>
            ) : resumableInfo ? (
              <>
                <button
                  type="button"
                  onClick={() => void resumeActiveSession()}
                  title={
                    resumableInfo.stopReason === "error"
                      ? isZh
                        ? "继续执行（从上次中断快照重试）"
                        : "Resume from snapshot"
                      : resumableInfo.planProgress !== "none"
                        ? isZh
                          ? `继续执行 (${resumableInfo.planProgress})`
                          : `Resume (${resumableInfo.planProgress})`
                        : isZh
                          ? "继续执行"
                          : "Resume"
                  }
                  aria-label={isZh ? "继续执行" : "Resume"}
                  className={
                    canSubmit
                      ? "flex h-7 w-7 items-center justify-center rounded-full border border-[var(--border-strong)] bg-[var(--bg-subtle)] text-[var(--text-primary)] transition hover:bg-[var(--bg-active)]"
                      : "flex h-7 w-7 items-center justify-center rounded-full bg-[var(--accent)] text-[var(--accent-fg)] transition hover:opacity-90"
                  }
                >
                  <Play className="h-3 w-3 translate-x-[0.5px] fill-current" />
                </button>
                {canSubmit && (
                  <button
                    type="button"
                    onClick={() => void sendPrompt()}
                    title={t.composer.sendMessage}
                    aria-label={t.composer.sendMessage}
                    className="flex h-7 w-7 items-center justify-center rounded-full bg-[var(--accent)] text-[var(--accent-fg)] transition hover:opacity-90"
                  >
                    <ArrowUp className="h-3.5 w-3.5" />
                  </button>
                )}
              </>
            ) : (
              <button
                type="button"
                disabled={!canSubmit}
                onClick={() => void sendPrompt()}
                title={t.composer.sendMessage}
                aria-label={t.composer.sendMessage}
                className="flex h-7 w-7 items-center justify-center rounded-full bg-[var(--accent)] text-[var(--accent-fg)] transition hover:opacity-90 disabled:cursor-not-allowed disabled:opacity-25"
              >
                <ArrowUp className="h-3.5 w-3.5" />
              </button>
            )}
          </div>
        </div>
      </div>
      </div>
      </div>
    </div>
  );
};
