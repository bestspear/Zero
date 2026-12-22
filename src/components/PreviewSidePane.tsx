import { useEffect, useRef, useState } from "react";
import {
  AlertCircle,
  AtSign,
  Check,
  Copy,
  ExternalLink,
  Eye,
  FileCode2,
  FolderOpen,
  Loader2,
  Maximize2,
  PanelRightOpen,
  RefreshCw,
  Search,
  X,
} from "lucide-react";
import {
  isDesktopRuntime,
  openPathWithSystem,
  pickAttachmentFiles,
  previewWorkspaceFile,
  revealPathInFolder,
} from "../services/desktopBridge";
import { useAppStore } from "../store/useAppStore";
import { usePreviewSearch } from "../store/usePreviewSearch";
import { fileIssue, fileIssueLabel, refreshSessionFiles } from "../store/useSessionFiles";
import type { FileCheck, FilePreviewPayload, FilePreviewTarget, SidePaneTabItem } from "../types/agent";
import { guessImageMimeFromPath } from "./AttachmentThumbnail";
import { FilePreviewBody } from "./FilePreviewBody";
import { MarkdownRenderer } from "./MarkdownRenderer";
import { PreviewSessionFiles } from "./SessionFiles";

const iconButton =
  "inline-flex h-7 w-7 shrink-0 items-center justify-center rounded-md text-[var(--text-secondary)] hover:bg-[var(--bg-hover)] hover:text-[var(--text-primary)]";
const button =
  "inline-flex items-center justify-center gap-1.5 rounded-lg border border-[var(--border-subtle)] bg-[var(--bg-surface)] px-3 py-1.5 text-xs text-[var(--text-secondary)] hover:bg-[var(--bg-hover)] hover:text-[var(--text-primary)]";

function formatBytes(size: number) {
  if (size < 1024) return size + " B";
  if (size < 1024 * 1024) return (size / 1024).toFixed(1) + " KB";
  return (size / (1024 * 1024)).toFixed(1) + " MB";
}

function usePickPreview(root: string, zh: boolean) {
  const open = useAppStore((s) => s.openFilePreview);
  const [error, setError] = useState("");
  async function pick() {
    setError("");
    try {
      const files = await pickAttachmentFiles(root, zh ? "选择要预览的文件" : "Select files to preview");
      if (files.length) refreshSessionFiles();
      for (const path of files) open({ path, workspacePath: root });
    } catch {
      setError(zh ? "无法打开文件选择器，请重试。" : "Could not open the file picker. Try again.");
    }
  }
  return { pick, error };
}

function PreviewHome() {
  const zh = useAppStore((s) => s.locale === "zh-CN");
  const root = useAppStore(
    (s) => s.conversations.find((c) => c.id === s.activeConversationId)?.workspacePath || s.workspace.path
  );
  const picker = usePickPreview(root, zh);
  const [input, setInput] = useState("");
  const query = input.trim();
  const { searching, result, select, submit } = usePreviewSearch(root, query);

  return (
    <div className="h-full overflow-y-auto bg-[var(--bg-app)] px-4 py-5">
      <div className="mx-auto max-w-[620px] space-y-4">
        <div className="flex items-center justify-between gap-2">
          <h2 className="flex items-center gap-2 text-sm font-semibold text-[var(--text-primary)]">
            <Eye size={16} />
            {zh ? "文件预览" : "File preview"}
          </h2>
          {isDesktopRuntime() && (
            <button type="button" className={button} onClick={picker.pick}>
              <FolderOpen size={14} />
              {zh ? "选择本地文件" : "Choose files"}
            </button>
          )}
        </div>
        <form
          onSubmit={(e) => {
            e.preventDefault();
            if (query) submit();
          }}
          className="flex items-center gap-2 rounded-xl border border-[var(--border-strong)] bg-[var(--bg-surface)] px-3 py-2.5 focus-within:border-[var(--border-focus)]"
        >
          <Search size={14} className="shrink-0 text-[var(--text-muted)]" />
          <input
            autoFocus
            className="min-w-0 flex-1 bg-transparent text-[12.5px] text-[var(--text-primary)] outline-none"
            value={input}
            onChange={(e) => {
              setInput(e.target.value);
            }}
            placeholder={zh ? "搜索项目文件或粘贴路径" : "Search project files or paste a path"}
          />
          {input && (
            <button
              type="button"
              title={zh ? "清空" : "Clear"}
              className="text-[var(--text-muted)]"
              onClick={() => {
                setInput("");
              }}
            >
              <X size={14} />
            </button>
          )}
        </form>
        {picker.error && (
          <p role="alert" className="text-xs text-rose-500">
            {picker.error}
          </p>
        )}
        {query ? (
          <div className="space-y-1 text-xs text-[var(--text-secondary)]">
            {searching && <p role="status">{zh ? "正在搜索…" : "Searching…"}</p>}
            {result?.failed && (
              <p role="alert">
                {zh ? "无法搜索项目目录，可直接打开路径。" : "Search unavailable. Open a path directly."}
              </p>
            )}
            {result?.files.map((entry) => (
              <button
                key={entry.path}
                type="button"
                className="flex w-full items-center gap-2 rounded-lg p-2 hover:bg-[var(--bg-hover)]"
                onClick={() => select(entry.path)}
                title={entry.path}
              >
                <FileCode2 size={14} className="shrink-0" />
                <span className="break-all text-left font-mono">{entry.path}</span>
              </button>
            ))}
            {!searching && !result?.files.some((file) => file.path === query) && (
              <button type="button" onClick={() => select(query)} className={button + " w-full break-all"}>
                {zh ? "按路径打开" : "Open path"} {query}
              </button>
            )}
          </div>
        ) : (
          <PreviewSessionFiles />
        )}
      </div>
    </div>
  );
}

export function PreviewSidePane({ tab }: { tab: SidePaneTabItem }) {
  const id = useAppStore((s) => s.activeConversationId);
  return tab.previewTarget ? <PreviewPage target={tab.previewTarget} /> : <PreviewHome key={id} />;
}

function issueHint(reason: FileCheck["status"], zh: boolean) {
  switch (reason) {
    case "missing":
      return zh
        ? "原路径下没有这个文件。它可能已移动、改名，或只在对话中被提及。"
        : "The file may have moved, been renamed, or only been mentioned in the conversation.";
    case "denied":
      return zh
        ? "请检查文件和所在目录的读取权限，然后重试。"
        : "Check read permissions for the file and its folder, then retry.";
    case "outside":
      return zh
        ? "可以通过“选择本地文件”单独打开该文件。"
        : "Choose this file in the file picker to grant access.";
    case "broken":
      return zh
        ? "请检查链接目标是否存在，或直接选择源文件。"
        : "Check the link target or choose the original file.";
    case "directory":
      return zh ? "请在文件夹内选择具体的文件。" : "Choose a file inside the folder.";
    case "workspace":
      return zh
        ? "请确认原项目目录仍在，或重新选择文件。"
        : "Check the original project directory or choose the file again.";
    case "invalid":
      return zh ? "请检查路径格式，或选择一个本地文件。" : "Check the path or choose a local file.";
    default:
      return zh ? "请检查文件是否可读，或重试。" : "Check that the file is readable and retry.";
  }
}

function PreviewProblem({
  target,
  root,
  reason,
  retry,
}: {
  target: FilePreviewTarget;
  root: string;
  reason: FileCheck["status"];
  retry: () => void;
}) {
  const zh = useAppStore((s) => s.locale === "zh-CN");
  const open = useAppStore((s) => s.openFilePreview);
  const picker = usePickPreview(root, zh);
  const [matches, setMatches] = useState<string[]>();
  const [failed, setFailed] = useState(false);
  const name = target.path
    .split(/[\\/]/)
    .pop()
    ?.replace(/(?:#L\d+(?:-L?\d+)?|:\d+(?:[-:]\d+)?)$/i, "");
  const choices = reason === "missing" ? target.matchingPaths : undefined;
  const suggest = !choices && reason === "missing" && name && !!window.zeroDesktop?.workspace.findByName;
  useEffect(() => {
    if (!suggest || !name) return;
    let current = true;
    void window
      .zeroDesktop!.workspace.findByName(root, name)
      .then((paths) => {
        if (current) setMatches(paths);
      })
      .catch(() => {
        if (current) setFailed(true);
      });
    return () => {
      current = false;
    };
  }, [root, name, suggest]);
  if (choices?.length) {
    return (
      <div className="h-full overflow-y-auto px-4 py-5">
        <h3 className="text-sm font-medium text-[var(--text-primary)]">
          {zh ? "选择要打开的文件" : "Choose a file to open"}
        </h3>
        <p className="mt-1 mb-3 text-xs text-[var(--text-muted)]">
          {zh ? "项目中有多个匹配的文件，请确认路径。" : "Several files match this reference. Check the paths below."}
        </p>
        {choices.map(path => (
          <button
            key={path}
            type="button"
            onClick={() => open({ ...target, path, matchingPaths: undefined, workspacePath: root })}
            className="flex w-full items-center gap-2 break-all rounded-lg px-2 py-2 text-left font-mono text-xs text-[var(--accent-text)] hover:bg-[var(--bg-hover)]"
          >
            <FileCode2 size={14} className="shrink-0" />
            {path}
          </button>
        ))}
      </div>
    );
  }
  return (
    <div className="flex h-full overflow-y-auto px-5 py-6">
      <div className="m-auto w-full max-w-[440px] text-center">
        <AlertCircle className="mx-auto mb-3 text-amber-500" size={23} />
        <h3 role="alert" className="text-sm font-semibold text-[var(--text-primary)]">
          {fileIssueLabel(reason, zh)}
        </h3>
        <p className="mx-auto mt-2 max-w-sm text-[12.5px] leading-5 text-[var(--text-secondary)]">
          {issueHint(reason, zh)}
        </p>
        <div className="my-3 rounded-lg border border-[var(--border-subtle)] bg-[var(--bg-surface)] p-3 text-left text-[11px] text-[var(--text-muted)]">
          <div>{zh ? "原路径" : "Original path"}</div>
          <p className="break-all font-mono text-[var(--text-secondary)]">{target.path}</p>
          <div className="mt-1.5">{zh ? "项目目录" : "Project"}</div>
          <p className="break-all font-mono text-[var(--text-secondary)]">{root}</p>
        </div>
        <div className="flex flex-wrap justify-center gap-2">
          <button type="button" onClick={retry} className={button}>
            <RefreshCw size={13} />
            {zh ? "重试" : "Retry"}
          </button>
          {isDesktopRuntime() && (
            <button type="button" className={button} onClick={picker.pick}>
              <FolderOpen size={14} />
              {zh ? "选择本地文件" : "Choose files"}
            </button>
          )}
        </div>
        {picker.error && (
          <p role="alert" className="mt-2 text-xs text-rose-500">
            {picker.error}
          </p>
        )}
        {suggest && (
          <div className="mt-5 text-left text-[11.5px] text-[var(--text-muted)]">
            {failed
              ? zh
                ? "暂时无法查找同名文件"
                : "Could not search this project"
              : !matches
                ? zh
                  ? "正在项目中查找同名文件…"
                  : "Looking for matching filenames…"
                : matches.length
                  ? zh
                    ? "项目中的同名文件，请确认路径后打开"
                    : "Check the path before opening a file with the same name"
                  : zh
                    ? "在项目搜索范围内未找到同名文件"
                    : "No matching filename found in project search"}
            {matches?.map((path) => (
              <button
                key={path}
                type="button"
                onClick={() => open({ ...target, path, workspacePath: root })}
                className="mt-1 flex w-full items-center gap-2 break-all rounded-lg px-2 py-2 text-left font-mono text-xs text-[var(--accent-text)] hover:bg-[var(--bg-hover)]"
              >
                <FileCode2 size={14} className="shrink-0" />
                {path}
              </button>
            ))}
          </div>
        )}
      </div>
    </div>
  );
}

type PreviewResult = { payload: FilePreviewPayload } | { reason: FileCheck["status"] };

export function PreviewPage({
  target,
  expanded = false,
}: {
  target: FilePreviewTarget;
  expanded?: boolean;
}) {
  const zh = useAppStore((s) => s.locale === "zh-CN");
  const currentRoot = useAppStore(
    (s) => s.conversations.find((c) => c.id === s.activeConversationId)?.workspacePath || s.workspace.path
  );
  const root = target.workspacePath || currentRoot;
  const fullAccess = useAppStore((s) => s.agentConfig?.fullAccess);
  const addAttachment = useAppStore((s) => s.addAttachment);
  const openPreview = useAppStore((s) => s.openFilePreview);
  const expand = useAppStore((s) => s.openFilePreviewModal);
  const close = useAppStore((s) => s.closeFilePreview);
  const openModule = useAppStore((s) => s.setSidePaneTab);
  const diff = useAppStore((s) =>
    currentRoot === root
      ? s.diffsByConversation[s.activeConversationId]?.find(
          (d) => d.filePath === target.path || root + "/" + d.filePath === target.path
        )
      : undefined
  );
  const [result, setResult] = useState<PreviewResult>();
  const [notice, setNotice] = useState("");
  const [sequence, setSequence] = useState(0);
  const [copied, setCopied] = useState(false);
  const copyTimer = useRef<ReturnType<typeof setTimeout> | undefined>(undefined);
  const refresh = () => {
    setSequence((n) => n + 1);
    refreshSessionFiles();
  };
  useEffect(() => {
    let current = true;
    setResult(undefined);
    setNotice("");
    setCopied(false);
    const timer = setTimeout(() => {
      current = false;
      setResult({ reason: "error" });
    }, 30000);
    void previewWorkspaceFile(root, target.path, { line: target.line, endLine: target.endLine })
      .then((payload) => {
        if (current) setResult({ payload });
      })
      .catch((error) => {
        if (current) setResult({ reason: fileIssue(error) });
      })
      .finally(() => clearTimeout(timer));
    return () => {
      current = false;
      clearTimeout(timer);
      clearTimeout(copyTimer.current);
    };
  }, [root, target, diff, sequence, fullAccess]);
  const payload = result && "payload" in result ? result.payload : undefined;
  const display = payload?.absolutePath || target.path;
  const title = payload?.name || target.path.split(/[\\/]/).pop() || target.path;
  const row = payload?.line ?? target.line;
  const endRow = payload?.endLine ?? target.endLine;

  const doAction = async (action: "copy" | "reveal" | "open") => {
    setNotice("");
    try {
      if (action === "copy") {
        await navigator.clipboard.writeText(display);
        setCopied(true);
        clearTimeout(copyTimer.current);
        copyTimer.current = setTimeout(() => setCopied(false), 1500);
        return;
      }
      const res = await (action === "open" ? openPathWithSystem : revealPathInFolder)(root, display);
      if (!res.ok)
        setNotice(
          zh
            ? "系统无法打开此文件，请检查文件是否存在及默认应用设置。"
            : "Check the file and the default application."
        );
    } catch (err) {
      if (action === "copy")
        setNotice(zh ? "复制失败，请检查剪贴板权限。" : "Check clipboard permissions.");
      else setResult({ reason: fileIssue(err) });
    }
  };
  const attach = async () => {
    if (!payload) return;
    const { activeConversationId } = useAppStore.getState();
    const path = currentRoot === root ? payload.path : payload.absolutePath;
    try {
      const [file] = await window.zeroDesktop!.workspace.checkFiles(currentRoot, [path]);
      if (useAppStore.getState().activeConversationId !== activeConversationId) return;
      if (file?.status !== "ready" || file.absolutePath !== payload.absolutePath) {
        if (currentRoot !== root && file?.status === "outside") {
          setNotice(
            zh
              ? "当前对话无权访问这个文件，请通过附件选择器添加。"
              : "Choose this file with the attachment picker to grant access to this conversation."
          );
        } else {
          refresh();
        }
        return;
      }
    } catch {
      setNotice(
        zh ? "无法确认文件是否可读，请重新加载后重试。" : "Unable to verify this file. Reload and retry."
      );
      return;
    }
    const image = payload.kind === "image" || payload.kind === "svg";
    addAttachment(
      {
        id: "att-" + path,
        name: payload.name,
        path,
        kind: image ? "image" : "file",
        ...(image ? { mimeType: payload.mimeType || guessImageMimeFromPath(path) } : {}),
      },
      activeConversationId
    );
    if (expanded) close();
  };

  return (
    <section
      aria-label={zh ? "文件预览内容" : "File preview content"}
      className="flex h-full min-h-0 flex-col bg-[var(--bg-app)]"
    >
      <div className="shrink-0 border-b border-[var(--border-subtle)] bg-[var(--bg-surface)]/75 px-3 py-2">
        <div className="flex flex-wrap items-center justify-between gap-x-2 gap-y-1">
          <div className="flex min-w-0 flex-1 basis-28 items-center gap-1.5">
            <span title={title} className="truncate text-[13px] font-semibold text-[var(--text-primary)]">
              {title}
            </span>
            {row && (
              <span className="shrink-0 font-mono text-[10.5px] text-[var(--accent-text)]">
                L{row}
                {endRow && endRow > row ? "-" + endRow : ""}
              </span>
            )}
          </div>
          <div className="ml-auto flex items-center">
            {!expanded && (
              <button
                type="button"
                title={zh ? "打开预览首页" : "Open preview home"}
                className={iconButton}
                onClick={() => openModule("preview")}
              >
                <Search size={14} />
              </button>
            )}
            <button
              type="button"
              title={zh ? "刷新文件内容" : "Reload file"}
              onClick={refresh}
              className={iconButton}
            >
              <RefreshCw size={14} className={!result ? "animate-spin" : ""} />
            </button>
            {payload && (
              <>
                <button
                  type="button"
                  title={zh ? "引用到输入框 (@)" : "Attach to composer"}
                  onClick={attach}
                  className={iconButton}
                >
                  <AtSign size={14} />
                </button>
                <button
                  type="button"
                  title={zh ? "在文件夹中显示" : "Show in folder"}
                  onClick={() => void doAction("reveal")}
                  className={iconButton}
                >
                  <FolderOpen size={14} />
                </button>
                <button
                  type="button"
                  title={zh ? "用系统默认应用打开" : "Open in default app"}
                  onClick={() => void doAction("open")}
                  className={iconButton}
                >
                  <ExternalLink size={14} />
                </button>
              </>
            )}
            <button
              type="button"
              title={zh ? "复制文件路径" : "Copy path"}
              onClick={() => void doAction("copy")}
              className={iconButton}
            >
              {copied ? <Check size={14} /> : <Copy size={14} />}
            </button>
            {expanded ? (
              <>
                <button
                  type="button"
                  title={zh ? "在右侧打开" : "Open in side pane"}
                  onClick={() => openPreview(target)}
                  className={iconButton}
                >
                  <PanelRightOpen size={14} />
                </button>
                <button
                  type="button"
                  title={zh ? "关闭 (Esc)" : "Close (Esc)"}
                  onClick={close}
                  className={iconButton}
                >
                  <X size={16} />
                </button>
              </>
            ) : (
              payload && (
                <button
                  type="button"
                  title={zh ? "弹窗放大预览" : "Expand in modal"}
                  className={iconButton}
                  onClick={() => expand(target)}
                >
                  <Maximize2 size={14} />
                </button>
              )
            )}
          </div>
        </div>
        <div className="mt-1 flex items-center justify-between gap-2 font-mono text-[10.5px] text-[var(--text-muted)]">
          <span dir="rtl" title={display} className="min-w-0 truncate text-left">
            <bdi dir="ltr">{display}</bdi>
          </span>
          {payload && (
            <span className="shrink-0">
              {formatBytes(payload.size)}
              {payload.dimensions ? " · " + payload.dimensions.width + "×" + payload.dimensions.height : ""}
            </span>
          )}
        </div>
        {notice && (
          <p role="alert" className="mt-2 text-xs text-rose-500">
            {notice}
          </p>
        )}
      </div>
      <div className="min-h-0 flex-1 overflow-hidden">
        {!result ? (
          <div
            role="status"
            className="flex h-full items-center justify-center gap-2 text-xs text-[var(--text-muted)]"
          >
            <Loader2 className="animate-spin" size={15} />
            {zh ? "正在读取文件…" : "Loading file…"}
          </div>
        ) : "reason" in result ? (
          <PreviewProblem target={target} root={root} reason={result.reason} retry={refresh} />
        ) : (
          <FilePreviewBody
            payload={result.payload}
            workspaceRoot={root}
            isZh={zh}
            renderMarkdown={(md) => (
              <MarkdownRenderer
                content={md}
                workspacePath={root}
                baseDir={result.payload.absolutePath.replace(/[^/\\]+$/, "")}
              />
            )}
          />
        )}
      </div>
    </section>
  );
}
