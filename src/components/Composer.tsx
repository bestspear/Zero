import { compactionPercent, computeCompactionTriggerTokens } from "../../shared/compaction";
import React, { useEffect, useMemo, useRef, useState } from "react";
import {
  ArrowUp,
  Brain,
  ChevronDown,
  Compass,
  Cpu,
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
  getDroppedFilePath,
  isDesktopRuntime,
  pickAttachmentFiles,
  searchWorkspaceFiles,
} from "../services/desktopBridge";
import { resolveConversationModel, useAppStore, useI18n } from "../store/useAppStore";
import type { AgentMode, FileEntry, StepItem, ThinkingEffort } from "../types/agent";
import { composerFor } from "../store/conversationInput";
import { resolveRootConversationId } from "../store/conversationActivity";
import {
  AttachmentImageThumb,
  guessImageMimeFromPath,
  isImageFilePath,
} from "./AttachmentThumbnail";
import { isImageAttachment, readImagePaste } from "./imageInput";
import { useImageInput } from "./useImageInput";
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
  const setAgentMode = useAppStore((s) => s.setAgentMode);
  const agentConfig = useAppStore((s) => s.agentConfig);
  const updateAgentConfig = useAppStore((s) => s.updateAgentConfig);
  const setConversationModel = useAppStore((s) => s.setConversationModel);
  const setModelContextWindow = useAppStore((s) => s.setModelContextWindow);
  const openSettingsTab = useAppStore((s) => s.openSettingsTab);
  const openFilePreview = useAppStore((s) => s.openFilePreview);
  const settingsOpen = useAppStore((s) => s.settingsOpen);
  const commandPaletteOpen = useAppStore((s) => s.commandPaletteOpen);
  const addProjectModalOpen = useAppStore((s) => s.addProjectModalOpen);
  const filePreviewTarget = useAppStore((s) => s.filePreviewTarget);
  const workspace = useAppStore((s) => s.workspace);
  const sendPrompt = useAppStore((s) => s.sendPrompt);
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

  const textareaRef = useRef<HTMLTextAreaElement>(null);
  const imageInputRef = useRef<HTMLInputElement>(null);
  const isComposingRef = useRef(false);
  const lastCompositionEndAtRef = useRef(0);
  const [focused, setFocused] = useState(false);
  const [isDraggingOver, setIsDraggingOver] = useState(false);
  const [openMenu, setOpenMenu] = useState<"mode" | "permission" | "thinking" | "model" | null>(
    null
  );
  const [editingModelCtxKey, setEditingModelCtxKey] = useState<string | null>(null);

  const [modelSwitchError, setModelSwitchError] = useState(false);
  const [switchingModel, setSwitchingModel] = useState(false);
  const switchModel = async (providerId: string, modelId: string) => {
    if (!activeConversationId || switchingModel) return;
    setSwitchingModel(true);
    setModelSwitchError(false);
    try {
      await setConversationModel(activeConversationId, providerId, modelId);
      if (useAppStore.getState().activeConversationId === activeConversationId)
        setOpenMenu((menu) => menu === "model" ? null : menu);
    } catch {
      if (useAppStore.getState().activeConversationId === activeConversationId)
        setModelSwitchError(true);
    } finally {
      setSwitchingModel(false);
    }
  };

  const [windowSaveError, setWindowSaveError] = useState(false);
  const changeWindow = async (providerId: string, modelId: string, tokens?: number) => {
    setWindowSaveError(false);
    try {
      await setModelContextWindow(providerId, modelId, tokens);
      setEditingModelCtxKey(null);
    } catch {
      setWindowSaveError(true);
    }
  };

  const inputRoot = activeConv?.workspacePath || workspace.path;
  const images = useImageInput(activeConversationId, inputRoot, isZh);
  const imageAttachments = [...attachments.filter(isImageAttachment), ...images.pending];
  const fileAttachments = attachments.filter(a => !isImageAttachment(a));
  const canSubmit = composerDraft.trim().length > 0 || attachments.length > 0 || images.pending.length > 0;
  const imageStrip = useRef<HTMLDivElement>(null);
  useEffect(() => {
    const el = imageStrip.current;
    if (el) el.scrollLeft = el.scrollWidth;
  }, [imageAttachments.length, activeConversationId]);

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
      setModelSwitchError(false);
      setWindowSaveError(false);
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

  // Collect native clipboard files once, even when Chromium advertises both
  // image and HTML versions. Leave ordinary text paste and other editors alone.
  const pasteRef = useRef<(event: ClipboardEvent) => void>(() => {});
  pasteRef.current = (event) => {
    if (event.defaultPrevented || settingsOpen || commandPaletteOpen || addProjectModalOpen || filePreviewTarget) return;
    const target = event.target as HTMLElement | null;
    const textarea = textareaRef.current;
    if (!textarea || !event.clipboardData) return;
    if (target && target !== textarea && (target.closest?.("input,textarea,[role=dialog]") || target.isContentEditable)) return;
    try {
      // A separate paste gesture ends any IME confirmation key sequence.
      lastCompositionEndAtRef.current = 0;
      const { files, text } = readImagePaste(event.clipboardData, isZh);
      if (!files.length) return;
      event.preventDefault();
      textarea.focus({ preventScroll: true });
      if (text) {
        textarea.setRangeText(text, textarea.selectionStart, textarea.selectionEnd, "end");
        setComposerDraft(textarea.value);
      }
      setMentionDismissed(true);
      images.add(files);
    } catch (error) {
      event.preventDefault();
      images.setError(error instanceof Error ? error.message : String(error));
    }
  };
  useEffect(() => {
    const paste = (event: ClipboardEvent) => pasteRef.current(event);
    window.addEventListener("paste", paste);
    return () => window.removeEventListener("paste", paste);
  }, []);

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

  const attachPath = (fullPath: string, isDir = false) => {
    const normalize = (path: string) =>
      window.zeroDesktop?.platform === "win32" ? path.replaceAll("\\", "/") : path;
    const root = normalize(inputRoot).replace(/\/+$/, "");
    const path = normalize(fullPath);
    const rel = root && path.startsWith(root + "/") ? path.slice(root.length + 1) : path;
    const isImg = !isDir && isImageFilePath(rel);
    addAttachment({
      id: "att-" + rel,
      name: rel.split("/").pop() || rel,
      path: rel,
      kind: isDir ? "folder" : isImg ? "image" : "file",
      ...(isImg ? { mimeType: guessImageMimeFromPath(rel) } : {}),
    }, activeConversationId);
  };

  const handleDrop = (e: React.DragEvent<HTMLDivElement>) => {
    setIsDraggingOver(false);
    const files = Array.from(e.dataTransfer?.files ?? []);
    if (files.length === 0) return;
    e.preventDefault();

    const imgFiles: File[] = [];
    const items = Array.from(e.dataTransfer.items).filter((item) => item.kind === "file");
    let missingPath = false;
    files.forEach((file, i) => {
      const isDir = items[i]?.webkitGetAsEntry?.()?.isDirectory ?? false;
      if (!isDir && (file.type.startsWith("image/") || isImageFilePath(file.name))) {
        imgFiles.push(file);
        return;
      }
      const path = getDroppedFilePath(file);
      if (path) attachPath(path, isDir);
      else missingPath = true;
    });
    if (imgFiles.length) images.add(imgFiles);
    if (missingPath) {
      images.setError(isZh
        ? "无法获取拖入文件的路径，请改用回形针按钮选择文件。"
        : "Could not read a dropped file path. Use the paperclip to select it.");
    }
    textareaRef.current?.focus();
  };

  const handleImageInputChange = (e: React.ChangeEvent<HTMLInputElement>) => {
    const files = Array.from(e.target.files ?? []);
    e.target.value = "";
    if (files.length > 0) {
      images.add(files);
      textareaRef.current?.focus();
    }
  };

  const handleAttachClick = async () => {
    if (isDesktopRuntime()) {
      try {
        const files = await pickAttachmentFiles(
          inputRoot,
          isZh ? "选择上下文文件或图片" : "Attach Files or Images"
        );
        for (const path of files) attachPath(path);
        if (useAppStore.getState().activeConversationId === activeConversationId)
          textareaRef.current?.focus();
      } catch {
        images.setError(isZh ? "选择文件失败，请重试。" : "Unable to select files. Try again.");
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
    if (!activeConv?.messages.length && !settingsOpen && !commandPaletteOpen && !addProjectModalOpen && !filePreviewTarget)
      textareaRef.current?.focus({ preventScroll: true });
  }, [activeConversationId]);

  const handleKeyDown = (e: React.KeyboardEvent<HTMLTextAreaElement>) => {
    if (
      isComposingRef.current ||
      e.nativeEvent.isComposing ||
      e.keyCode === 229
    ) {
      return;
    }
    // Some IMEs end composition before delivering the confirming Enter.
    // Ignore only that keystroke, not a new key after keyup or a paste.
    const justComposed = Date.now() - lastCompositionEndAtRef.current < 80;
    lastCompositionEndAtRef.current = 0;
    if (e.key === "Enter" && justComposed) {
      e.preventDefault();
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
      void images.submit(isBusy && (e.metaKey || e.ctrlKey));
    }
  };

  const activeModeMeta = t.composer.modes[agentMode];
  const ModeIcon = MODE_ICONS[agentMode];
  const modelLabel = activeModelDisplay?.modelId ?? (isZh ? "未加载模型" : "Select model");

  return (
    <div className="@container w-full min-w-0 shrink-0 px-[clamp(8px,4%,32px)] pb-4">
      <div className="relative mx-auto w-full max-w-[760px]">
      <div className="max-h-[33vh] overflow-y-auto">
      {/* Pinned Current Goal / Plan Dock (shown only while unfinished goals are active or paused) */}
      {hasActiveGoalDock && (
        <PinnedGoalDock key={activeConversationId} steps={activePlan} isZh={isZh} isRunning={isActivelyRunning} waitingApproval={activeConv?.status === "waiting_approval"} className="mb-2" />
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

      {imageAttachments.length > 0 && (
        <section
          aria-label={isZh ? "待发送图片" : "Images to send"}
          className="mb-2 rounded-2xl border border-[var(--border-subtle)] bg-[var(--bg-elevated)] px-3 pt-2.5 pb-1"
          onDragOver={handleDragOver}
          onDragLeave={handleDragLeave}
          onDrop={handleDrop}
        >
          <div className="flex items-center justify-between gap-2 text-[11.5px] text-[var(--text-secondary)]">
            <span className="flex items-center gap-1.5 font-medium">
              <ImagePlus className="h-3.5 w-3.5" />
              {isZh ? "图片" : "Images"} · {imageAttachments.length}
            </span>
            <span role="status" className="truncate text-[var(--text-muted)]">
              {images.waiting ? (isZh ? "图片处理完成后发送" : "Sending when ready")
                : images.pending.length ? (isZh ? "正在处理图片…" : "Preparing images…")
                : (isZh ? "点击图片预览" : "Click an image to preview")}
            </span>
          </div>
          <div ref={imageStrip} className="flex items-center gap-3 overflow-x-auto px-0.5 py-2.5 pr-2">
            {imageAttachments.map(att => (
              <AttachmentImageThumb
                key={JSON.stringify([activeConversationId,att.id,att.path])}
                attachment={att}
                workspacePath={inputRoot}
                variant="composer"
                onPreview={() => void images.preview(att.id)}
                onRemove={() => images.remove(att.id)}
                removeLabel={isZh ? "移除图片" : "Remove image"}
              />
            ))}
          </div>
        </section>
      )}

      {/* Main Composer Box */}
      <div
        style={{ boxShadow: "var(--shadow-composer)" }}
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

        {images.error && (
          <div role="alert" className="mx-3.5 mt-2.5 flex items-center justify-between gap-2 rounded-lg border border-rose-500/30 bg-rose-500/10 px-2.5 py-1.5 text-[11.5px] text-rose-600 dark:text-rose-300">
            <span className="break-words">{images.error}</span>
            <button
              type="button"
              aria-label={isZh ? "关闭图片提示" : "Dismiss image warning"}
              onClick={() => images.setError(null)}
              className="shrink-0 rounded p-0.5 hover:bg-rose-500/15"
            >
              <X className="h-3 w-3" />
            </button>
          </div>
        )}

        {fileAttachments.length > 0 && (
          <div className="px-3.5 pt-3">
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
                      onClick={() => images.remove(att.id)}
                      className="rounded p-0.5 text-[var(--text-muted)] hover:bg-[var(--bg-hover)] hover:text-[var(--text-primary)]"
                    >
                      <X className="h-3 w-3" />
                    </button>
                  </span>
                ))}
              </div>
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
          onKeyUp={() => { lastCompositionEndAtRef.current = 0; }}
          placeholder={
            isBusy
              ? isZh
                ? "运行中：回车排队待发，⌘↵ 立即插队引导..."
                : "Running: Enter to queue, ⌘↵ to steer mid-run..."
              : imageAttachments.length
                ? isZh ? "输入与图片相关的问题，或直接发送图片…" : "Ask about these images or send them as they are…"
                : t.composer.placeholder
          }
          className="max-h-[min(200px,20vh)] w-full resize-none bg-transparent px-4 pt-3 pb-2 text-[13.5px] leading-relaxed text-[var(--text-primary)] placeholder:text-[var(--text-muted)] focus:outline-none"
        />

        <div
          data-testid="composer-toolbar"
          className="@container/composer-tools relative flex items-center gap-2 px-2.5 pt-0.5 pb-2.5"
        >
          <div className="composer-options flex min-w-0 flex-1 items-center gap-1">
            <button
              type="button"
              data-composer-control="attach"
              onClick={handleAttachClick}
              title={t.composer.attachTitle}
              className="flex h-7 w-7 items-center justify-center rounded-lg text-[var(--text-muted)] transition hover:bg-[var(--bg-hover)] hover:text-[var(--text-primary)]"
            >
              <Paperclip className="h-3.5 w-3.5" />
            </button>

            <button
              type="button"
              data-composer-control="image"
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
            <div className="flex shrink-0 @xl:relative" onClick={(e) => e.stopPropagation()}>
              <button
                type="button"
                data-composer-control="mode"
                aria-label={activeModeMeta.label}
                title={activeModeMeta.label}
                aria-expanded={openMenu === "mode"}
                onClick={() => setOpenMenu(openMenu === "mode" ? null : "mode")}
                className="inline-flex h-7 items-center gap-1.5 rounded-lg px-2 text-[12px] text-[var(--text-secondary)] transition hover:bg-[var(--bg-hover)] hover:text-[var(--text-primary)]"
              >
                <ModeIcon className="h-3.5 w-3.5 text-[var(--text-muted)]" />
                <span>{activeModeMeta.label}</span>
                <ChevronDown className="composer-caret h-3 w-3 shrink-0 opacity-50" />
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
            <div className="flex shrink-0 @xl:relative" onClick={(e) => e.stopPropagation()}>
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
                      data-composer-control="permission"
                      aria-label={permLabel}
                      aria-expanded={openMenu === "permission"}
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
                                ? "写入文件、执行命令或访问桌面、剪贴板前确认"
                                : "Ask before file writes, commands, desktop or clipboard access",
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
            <div className="flex shrink-0 @xl:relative" onClick={(e) => e.stopPropagation()}>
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
                const thinkingLabel = thinkingOn
                  ? `${isZh ? "思考" : "Think"} · ${effortLabel}`
                  : isZh ? "思考关" : "Think off";
                return (
                  <>
                    <button
                      type="button"
                      data-composer-control="thinking"
                      aria-label={thinkingLabel}
                      aria-expanded={openMenu === "thinking"}
                      onClick={() => setOpenMenu(openMenu === "thinking" ? null : "thinking")}
                      title={isZh ? "思考模式（深度推理）" : "Thinking mode"}
                      className={`inline-flex h-7 items-center gap-1.5 rounded-lg px-2 text-[12px] transition ${
                        thinkingOn
                          ? "bg-[var(--bg-hover)] text-[var(--text-primary)]"
                          : "text-[var(--text-muted)] hover:bg-[var(--bg-hover)] hover:text-[var(--text-secondary)]"
                      }`}
                    >
                      <Brain className="h-3.5 w-3.5 opacity-80" />
                      <span>{thinkingLabel}</span>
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
            <div className="flex min-w-0" onClick={(e) => e.stopPropagation()}>
              <button
                type="button"
                data-composer-control="model"
                aria-label={modelLabel}
                title={modelLabel}
                aria-expanded={openMenu === "model"}
                onClick={() => setOpenMenu(openMenu === "model" ? null : "model")}
                className="inline-flex h-7 min-w-0 items-center gap-1.5 rounded-lg px-2 text-[12px] text-[var(--text-secondary)] transition hover:bg-[var(--bg-hover)] hover:text-[var(--text-primary)]"
              >
                <Cpu className="composer-model-icon hidden h-3.5 w-3.5" />
                <span className="max-w-[200px] truncate font-mono text-[11.5px]">{modelLabel}</span>
                <ChevronDown className="composer-caret h-3 w-3 shrink-0 opacity-50" />
              </button>

              {openMenu === "model" && (
                <div
                  style={{ boxShadow: "var(--shadow-popover)" }}
                  className="absolute right-2 bottom-full z-30 mb-1.5 w-80 max-w-[calc(100%-1rem)] overflow-hidden rounded-xl border border-[var(--border-strong)] bg-[var(--bg-elevated)]"
                >
                  {modelSwitchError && (
                    <div role="alert" className="px-3 py-2 text-[11.5px] text-amber-600 dark:text-amber-300">
                      {isZh ? "模型切换失败，请重试" : "Failed to switch model. Try again."}
                    </div>
                  )}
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
                                      disabled={switchingModel}
                                      onClick={() => void switchModel(provider.id, m.id)}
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
                                    const triggerTok = computeCompactionTriggerTokens(effCtx, ratio);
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
                                          {triggerTok.toLocaleString()} ({compactionPercent(ratio)}%)
                                        </span>
                                      </div>
                                      {windowSaveError && (
                                        <div role="alert" className="pb-1 text-[11px] text-amber-600 dark:text-amber-300">
                                          {isZh ? "保存失败，仍使用原窗口。请重试。" : "Save failed. The previous window is still in use."}
                                        </div>
                                      )}
                                      <div className="flex flex-wrap gap-1">
                                        <button
                                          type="button"
                                          onClick={() => {
                                            void changeWindow(provider.id, m.id, undefined);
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
                                              void changeWindow(provider.id, m.id, preset);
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
                        openSettingsTab("providers");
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
            className="composer-actions flex shrink-0 items-center gap-1.5"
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
                      disabled={!!images.error || images.waiting}
                      data-composer-control="steer"
                      aria-label={isZh ? "插队" : "Steer"}
                      onClick={() => void images.submit(true)}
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
                      disabled={!!images.error || images.waiting}
                      onClick={() => void images.submit(false)}
                      data-composer-control="queue"
                      aria-label={isZh ? "排队" : "Queue"}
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
                  data-composer-control="stop"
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
                  data-composer-control="resume"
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
                    disabled={!!images.error || images.waiting}
                    onClick={() => void images.submit(false)}
                    data-composer-control="send"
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
                disabled={!canSubmit || !!images.error || images.waiting}
                onClick={() => void images.submit(false)}
                data-composer-control="send"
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
