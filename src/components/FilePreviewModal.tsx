import React, { useEffect, useState } from "react";
import {
  AlertCircle,
  AtSign,
  Check,
  Copy,
  ExternalLink,
  File,
  FileArchive,
  FileCode2,
  FileJson,
  FileSpreadsheet,
  FileText,
  Film,
  FolderOpen,
  Image as ImageIcon,
  Loader2,
  Music,
  PanelRightOpen,
  Presentation,
  X,
} from "lucide-react";
import {
  openPathWithSystem,
  previewWorkspaceFile,
  revealPathInFolder,
} from "../services/desktopBridge";
import { useAppStore } from "../store/useAppStore";
import type { FilePreviewKind, FilePreviewPayload } from "../types/agent";
import { FilePreviewBody } from "./FilePreviewBody";
import { MarkdownRenderer } from "./MarkdownRenderer";

function formatBytes(bytes: number): string {
  if (bytes < 1024) return `${bytes} B`;
  if (bytes < 1024 * 1024) return `${(bytes / 1024).toFixed(1)} KB`;
  return `${(bytes / (1024 * 1024)).toFixed(2)} MB`;
}

function getKindIcon(kind?: FilePreviewKind) {
  switch (kind) {
    case "image":
    case "svg":
      return ImageIcon;
    case "csv":
    case "xlsx":
      return FileSpreadsheet;
    case "json":
    case "jsonl":
      return FileJson;
    case "pptx":
      return Presentation;
    case "archive":
      return FileArchive;
    case "audio":
      return Music;
    case "video":
      return Film;
    case "code":
    case "html":
      return FileCode2;
    case "pdf":
    case "docx":
    case "markdown":
    case "text":
      return FileText;
    default:
      return File;
  }
}

export const FilePreviewModal: React.FC = () => {
  const target = useAppStore((s) => s.filePreviewTarget);
  const closeFilePreview = useAppStore((s) => s.closeFilePreview);
  const openFileInPane = useAppStore((s) => s.openFileInPane);
  const addAttachment = useAppStore((s) => s.addAttachment);
  const workspacePath = useAppStore((s) => s.workspace.path);
  const locale = useAppStore((s) => s.locale);
  const isZh = locale === "zh-CN";

  const [payload, setPayload] = useState<FilePreviewPayload | null>(null);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState<string | null>(null);
  const [copiedPath, setCopiedPath] = useState(false);

  const effectiveRoot = target?.workspacePath || workspacePath;

  useEffect(() => {
    if (!target) return;
    let cancelled = false;
    setLoading(true);
    setError(null);
    setPayload(null);

    void previewWorkspaceFile(effectiveRoot, target.path, {
      line: target.line,
      endLine: target.endLine,
    })
      .then((res) => {
        if (!cancelled) {
          setPayload(res);
          setLoading(false);
        }
      })
      .catch((err) => {
        if (!cancelled) {
          const msg = err instanceof Error ? err.message : String(err);
          setError(msg);
          setLoading(false);
        }
      });

    return () => {
      cancelled = true;
    };
  }, [effectiveRoot, target]);

  useEffect(() => {
    const onKeyDown = (e: KeyboardEvent) => {
      if (e.key === "Escape") {
        e.preventDefault();
        closeFilePreview();
      }
    };
    window.addEventListener("keydown", onKeyDown);
    return () => window.removeEventListener("keydown", onKeyDown);
  }, [closeFilePreview]);

  if (!target) return null;

  const Icon = getKindIcon(payload?.kind);
  const displayName =
    payload?.name || target.path.replace(/\\/g, "/").split("/").pop() || target.path;
  const displaySubpath = payload?.absolutePath || target.path;

  const handleCopyPath = async () => {
    try {
      await navigator.clipboard.writeText(displaySubpath);
      setCopiedPath(true);
      setTimeout(() => setCopiedPath(false), 1500);
    } catch {
      // ignore
    }
  };

  return (
    <div
      className="fixed inset-0 z-50 flex items-center justify-center bg-black/60 p-4 backdrop-blur-[2px] sm:p-6"
      onMouseDown={(e) => {
        if (e.target === e.currentTarget) closeFilePreview();
      }}
    >
      <div className="flex h-[min(86vh,860px)] w-[min(1060px,94vw)] flex-col overflow-hidden rounded-2xl border border-[var(--border-strong)] bg-[var(--bg-app)] shadow-2xl">
        {/* Header Bar */}
        <div className="flex items-center justify-between gap-3 border-b border-[var(--border-subtle)] bg-[var(--bg-surface)] px-4 py-2.5">
          <div className="flex min-w-0 items-center gap-2.5">
            <div className="flex h-8 w-8 shrink-0 items-center justify-center rounded-lg border border-[var(--border-subtle)] bg-[var(--bg-elevated)] text-[var(--accent-text)]">
              <Icon className="h-4 w-4" />
            </div>
            <div className="min-w-0">
              <div className="flex items-center gap-2">
                <span className="truncate text-[13.5px] font-semibold text-[var(--text-primary)]">
                  {displayName}
                </span>
                {payload && (
                  <span className="shrink-0 rounded-md border border-[var(--border-subtle)] bg-[var(--bg-subtle)] px-1.5 py-0.5 font-mono text-[10.5px] uppercase text-[var(--text-muted)]">
                    {payload.kind}
                  </span>
                )}
                {payload && (
                  <span className="shrink-0 font-mono text-[11px] text-[var(--text-muted)]">
                    {formatBytes(payload.size)}
                  </span>
                )}
                {payload?.dimensions && (
                  <span className="hidden shrink-0 font-mono text-[11px] text-[var(--text-muted)] sm:inline">
                    {payload.dimensions.width}×{payload.dimensions.height}
                  </span>
                )}
              </div>
              <div
                className="truncate font-mono text-[11px] text-[var(--text-muted)]"
                title={displaySubpath}
              >
                {displaySubpath}
              </div>
            </div>
          </div>

          <div className="flex shrink-0 items-center gap-1">
            {payload && (
              <>
                <button
                  type="button"
                  onClick={() => {
                    addAttachment({
                      id: `att-${payload.path}`,
                      name: payload.name,
                      path: payload.path,
                      kind: payload.kind === "image" || payload.kind === "svg" ? "image" : "file",
                    });
                  }}
                  title={isZh ? "添加到输入框上下文 (@)" : "Attach to composer"}
                  className="inline-flex h-7 items-center gap-1 rounded-lg border border-[var(--border-subtle)] bg-[var(--bg-elevated)] px-2 text-[11.5px] text-[var(--text-secondary)] transition hover:bg-[var(--bg-hover)] hover:text-[var(--text-primary)]"
                >
                  <AtSign className="h-3.5 w-3.5" />
                  <span className="hidden md:inline">{isZh ? "引用" : "Attach"}</span>
                </button>
                <button
                  type="button"
                  onClick={() => {
                    const targetToOpen = payload.path;
                    closeFilePreview();
                    void openFileInPane(targetToOpen, {
                      line: payload.line,
                      endLine: payload.endLine,
                    });
                  }}
                  title={isZh ? "在右侧文件栏打开" : "Open in Side Pane"}
                  className="inline-flex h-7 items-center gap-1 rounded-lg border border-[var(--border-subtle)] bg-[var(--bg-elevated)] px-2 text-[11.5px] text-[var(--text-secondary)] transition hover:bg-[var(--bg-hover)] hover:text-[var(--text-primary)]"
                >
                  <PanelRightOpen className="h-3.5 w-3.5" />
                  <span className="hidden lg:inline">{isZh ? "侧栏" : "Side Pane"}</span>
                </button>
                <button
                  type="button"
                  onClick={() => void revealPathInFolder(effectiveRoot, payload.absolutePath)}
                  title={isZh ? "在访达中显示" : "Reveal in Finder"}
                  className="flex h-7 w-7 items-center justify-center rounded-lg border border-[var(--border-subtle)] bg-[var(--bg-elevated)] text-[var(--text-secondary)] transition hover:bg-[var(--bg-hover)] hover:text-[var(--text-primary)]"
                >
                  <FolderOpen className="h-3.5 w-3.5" />
                </button>
                <button
                  type="button"
                  onClick={() => void openPathWithSystem(effectiveRoot, payload.absolutePath)}
                  title={isZh ? "用系统默认应用打开" : "Open in Default App"}
                  className="flex h-7 w-7 items-center justify-center rounded-lg border border-[var(--border-subtle)] bg-[var(--bg-elevated)] text-[var(--text-secondary)] transition hover:bg-[var(--bg-hover)] hover:text-[var(--text-primary)]"
                >
                  <ExternalLink className="h-3.5 w-3.5" />
                </button>
              </>
            )}
            <button
              type="button"
              onClick={() => void handleCopyPath()}
              title={isZh ? "复制文件路径" : "Copy path"}
              className="flex h-7 w-7 items-center justify-center rounded-lg border border-[var(--border-subtle)] bg-[var(--bg-elevated)] text-[var(--text-secondary)] transition hover:bg-[var(--bg-hover)] hover:text-[var(--text-primary)]"
            >
              {copiedPath ? (
                <Check className="h-3.5 w-3.5 text-emerald-400" />
              ) : (
                <Copy className="h-3.5 w-3.5" />
              )}
            </button>
            <button
              type="button"
              onClick={closeFilePreview}
              title={isZh ? "关闭 (Esc)" : "Close (Esc)"}
              className="ml-1 flex h-7 w-7 items-center justify-center rounded-lg text-[var(--text-muted)] transition hover:bg-[var(--bg-hover)] hover:text-[var(--text-primary)]"
            >
              <X className="h-4 w-4" />
            </button>
          </div>
        </div>

        {/* Body */}
        <div className="min-h-0 flex-1 overflow-hidden">
          {loading ? (
            <div className="flex h-full items-center justify-center gap-2 text-[13px] text-[var(--text-muted)]">
              <Loader2 className="h-4 w-4 animate-spin" />
              <span>{isZh ? "正在读取并解析文件…" : "Loading and parsing file…"}</span>
            </div>
          ) : error ? (
            <div className="flex h-full flex-col items-center justify-center gap-3 p-6 text-center">
              <div className="flex h-11 w-11 items-center justify-center rounded-2xl border border-rose-500/30 bg-rose-500/10 text-rose-400">
                <AlertCircle className="h-5 w-5" />
              </div>
              <div className="max-w-lg space-y-1">
                <p className="text-[13.5px] font-medium text-[var(--text-primary)]">
                  {isZh ? "无法预览该文件" : "Unable to preview file"}
                </p>
                <p className="break-all font-mono text-[12px] text-[var(--text-muted)]">
                  {target.path}
                </p>
                <p className="pt-1 text-[12px] text-rose-400">{error}</p>
              </div>
            </div>
          ) : payload ? (
            <FilePreviewBody
              payload={payload}
              workspaceRoot={effectiveRoot}
              isZh={isZh}
              renderMarkdown={(md) => <MarkdownRenderer content={md} />}
            />
          ) : null}
        </div>
      </div>
    </div>
  );
};
