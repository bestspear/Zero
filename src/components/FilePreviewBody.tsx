import { useCopyText } from "./useCopyText";
import React, { useEffect, useMemo, useRef, useState } from "react";
import {
  AlertTriangle,
  Check,
  ChevronDown,
  ChevronRight,
  Code2,
  Copy,
  ExternalLink,
  Eye,
  FileArchive,
  FileText,
  Folder,
  FolderOpen,
  Grid3X3,
  Presentation,
  RotateCcw,
  Search,
  Table2,
  WrapText,
  ZoomIn,
  ZoomOut,
} from "lucide-react";
import { openPathWithSystem, revealPathInFolder } from "../services/desktopBridge";
import type { FilePreviewPayload } from "../types/agent";

function formatFileSize(bytes: number): string {
  if (bytes < 1024) return `${bytes} B`;
  if (bytes < 1024 * 1024) return `${(bytes / 1024).toFixed(1)} KB`;
  if (bytes < 1024 * 1024 * 1024) return `${(bytes / (1024 * 1024)).toFixed(2)} MB`;
  return `${(bytes / (1024 * 1024 * 1024)).toFixed(2)} GB`;
}

function indexToExcelCol(index: number): string {
  let n = index + 1;
  let out = "";
  while (n > 0) {
    const rem = (n - 1) % 26;
    out = String.fromCharCode(65 + rem) + out;
    n = Math.floor((n - 1) / 26);
  }
  return out;
}

function base64ToBlobUrl(base64: string, mimeType: string): string {
  const binary = atob(base64);
  // Chromium's PDF iframe can signal load even for a non-PDF or a truncated file.
  if (mimeType === "application/pdf" &&
      (!binary.slice(0, 1024).includes("%PDF-") || !binary.includes("%%EOF"))) {
    throw new Error("Incomplete PDF");
  }
  const len = binary.length;
  const bytes = new Uint8Array(len);
  for (let i = 0; i < len; i++) {
    bytes[i] = binary.charCodeAt(i);
  }
  const blob = new Blob([bytes], { type: mimeType });
  return URL.createObjectURL(blob);
}

const JsonNode: React.FC<{
  name?: string;
  value: unknown;
  depth?: number;
}> = ({ name, value, depth = 0 }) => {
  const isArray = Array.isArray(value);
  const isObj = value !== null && typeof value === "object";
  const [expanded, setExpanded] = useState(depth < 2);

  if (!isObj) {
    let valNode: React.ReactNode;
    if (value === null) {
      valNode = <span className="text-rose-400">null</span>;
    } else if (typeof value === "string") {
      valNode = <span className="text-emerald-600 dark:text-emerald-400 break-all">"{value}"</span>;
    } else if (typeof value === "number") {
      valNode = <span className="text-amber-600 dark:text-amber-300">{String(value)}</span>;
    } else if (typeof value === "boolean") {
      valNode = <span className="text-sky-600 dark:text-sky-400">{String(value)}</span>;
    } else {
      valNode = <span className="text-[var(--text-secondary)]">{String(value)}</span>;
    }

    return (
      <div className="flex items-start gap-1 py-0.5 font-mono text-[12px] leading-relaxed">
        <span className="w-3.5 shrink-0" />
        {name !== undefined && (
          <span className="shrink-0 text-indigo-600 dark:text-indigo-300">"{name}":</span>
        )}
        {valNode}
      </div>
    );
  }

  const entries = isArray
    ? (value as unknown[]).map((v, i) => [String(i), v] as const)
    : Object.entries(value as Record<string, unknown>);
  const openBracket = isArray ? "[" : "{";
  const closeBracket = isArray ? "]" : "}";

  if (entries.length === 0) {
    return (
      <div className="flex items-center gap-1 py-0.5 font-mono text-[12px]">
        <span className="w-3.5 shrink-0" />
        {name !== undefined && (
          <span className="text-indigo-600 dark:text-indigo-300">"{name}":</span>
        )}
        <span className="text-[var(--text-muted)]">
          {openBracket}
          {closeBracket}
        </span>
      </div>
    );
  }

  return (
    <div className="font-mono text-[12px] leading-relaxed">
      <button
        type="button"
        onClick={() => setExpanded((v) => !v)}
        className="flex items-center gap-1 rounded px-0.5 py-0.5 text-left hover:bg-[var(--bg-hover)]"
      >
        {expanded ? (
          <ChevronDown className="h-3.5 w-3.5 shrink-0 text-[var(--text-muted)]" />
        ) : (
          <ChevronRight className="h-3.5 w-3.5 shrink-0 text-[var(--text-muted)]" />
        )}
        {name !== undefined && (
          <span className="text-indigo-600 dark:text-indigo-300">"{name}":</span>
        )}
        <span className="text-[var(--text-muted)]">
          {openBracket}
          {!expanded && ` ${entries.length} ${isArray ? "items" : "keys"} ${closeBracket}`}
        </span>
      </button>
      {expanded && (
        <div className="ml-4 border-l border-[var(--border-subtle)] pl-2">
          {entries.slice(0, 300).map(([k, v]) => (
            <JsonNode
              key={k}
              name={isArray ? undefined : k}
              value={v}
              depth={depth + 1}
            />
          ))}
          {entries.length > 300 && (
            <div className="py-0.5 text-[11px] text-[var(--text-muted)]">
              … ({entries.length - 300} more)
            </div>
          )}
          <div className="py-0.5 text-[var(--text-muted)]">{closeBracket}</div>
        </div>
      )}
    </div>
  );
};

const CodeLinesView: React.FC<{
  isZh: boolean;
  text: string;
  highlightLine?: number;
  highlightEndLine?: number;
  wrapLines?: boolean;
}> = ({ text, highlightLine, highlightEndLine, isZh, wrapLines = false }) => {
  const highlightRef = useRef<HTMLTableRowElement>(null);
  const rangeRef = useRef<HTMLElement>(null);
  const lines = useMemo(() => text.split("\n"), [text]);

  useEffect(() => {
    const anchor = highlightRef.current ?? rangeRef.current;
    anchor?.scrollIntoView({ behavior: "smooth", block: "center" });
  }, [highlightLine, text]);

  const start = highlightLine ?? -1;
  const end = Math.max(start, highlightEndLine ?? start);
  const rangeNotice = end > lines.length && (
    <p role="status" className="mb-2 text-xs text-amber-700 dark:text-amber-300">
      {isZh
        ? `引用的行号超出了当前预览范围。当前可显示 ${lines.length} 行。`
        : `The referenced line is outside the preview. Showing ${lines.length} lines.`}
    </p>
  );
  if (!text) {
    return <p className="p-4 text-xs">{isZh ? "没有可显示的文本内容。" : "No text content to display."}</p>;
  }

  // A file within the byte limit can still have hundreds of thousands of short
  // lines. Keep those in text nodes and pin the addressed range separately.
  if (lines.length > 10000) {
    const hasRange = start > 0 && start <= lines.length;
    return (
      <div className="h-full overflow-auto p-3 text-[12px] leading-relaxed">
        {rangeNotice}
        <pre className={wrapLines ? "whitespace-pre-wrap break-all" : "whitespace-pre"}>
          {hasRange ? (
            <>
              {start > 1 && lines.slice(0, start - 1).join("\n") + "\n"}
              <mark ref={rangeRef} className="bg-amber-500/20 text-inherit">
                {lines.slice(start - 1, end).join("\n")}
              </mark>
              {end < lines.length && "\n" + lines.slice(end).join("\n")}
            </>
          ) : text}
        </pre>
      </div>
    );
  }

  return (
    <div className="h-full overflow-auto p-3 font-mono text-[12px] leading-relaxed">
      {rangeNotice}
      <table className="w-full border-collapse">
        <tbody>
          {lines.map((line, idx) => {
            const lineNum = idx + 1;
            const isHighlighted = start > 0 && lineNum >= start && lineNum <= end;
            return (
              <tr
                key={idx}
                ref={lineNum === start ? highlightRef : undefined}
                className={
                  isHighlighted
                    ? "bg-amber-500/18 dark:bg-amber-400/15"
                    : "hover:bg-[var(--bg-hover)]"
                }
              >
                <td
                  className={`w-11 pr-3 text-right align-top select-none ${
                    isHighlighted
                      ? "font-semibold text-amber-600 dark:text-amber-300"
                      : "text-[var(--text-muted)] opacity-60"
                  }`}
                >
                  {lineNum}
                </td>
                <td
                  className={`text-[var(--text-primary)] ${
                    wrapLines ? "whitespace-pre-wrap break-all" : "whitespace-pre"
                  }`}
                >
                  {line}
                </td>
              </tr>
            );
          })}
        </tbody>
      </table>
    </div>
  );
};

interface FilePreviewBodyProps {
  payload: FilePreviewPayload;
  workspaceRoot: string;
  isZh: boolean;
  compact?: boolean;
  renderMarkdown?: (content: string) => React.ReactNode;
}

type PreviewContext = Pick<FilePreviewBodyProps, "payload" | "workspaceRoot" | "isZh">;

const FileActions: React.FC<PreviewContext> = ({ workspaceRoot, payload, isZh }) => {
  const [error, setError] = useState("");
  const [pending, setPending] = useState(false);
  const run = async (action: typeof openPathWithSystem) => {
    setPending(true);
    setError("");
    try {
      const result = await action(workspaceRoot, payload.absolutePath);
      if (!result.ok) throw new Error(result.error);
    } catch {
      setError(isZh
        ? "操作失败。请检查文件是否仍在原位置，并确认有读取权限。"
        : "Action failed. Check the file location and read permissions.");
    } finally {
      setPending(false);
    }
  };
  return (
    <div className="flex flex-wrap items-center gap-2">
      <button
        type="button"
        disabled={pending}
        onClick={() => void run(openPathWithSystem)}
        className="inline-flex items-center gap-1.5 rounded-lg bg-[var(--accent)] px-3 py-1.5 text-[12px] font-medium text-[var(--accent-fg)] transition hover:opacity-90 disabled:opacity-50"
      >
        <ExternalLink className="h-3.5 w-3.5" />
        {isZh ? "用系统默认应用打开" : "Open with Default App"}
      </button>
      <button
        type="button"
        disabled={pending}
        onClick={() => void run(revealPathInFolder)}
        className="inline-flex items-center gap-1.5 rounded-lg border border-[var(--border-subtle)] bg-[var(--bg-elevated)] px-3 py-1.5 text-[12px] text-[var(--text-secondary)] hover:bg-[var(--bg-hover)] disabled:opacity-50"
      >
        <FolderOpen className="h-3.5 w-3.5" />
        {isZh ? "打开所在文件夹" : "Show in folder"}
      </button>
      {error && <p role="alert" className="w-full text-xs text-amber-700 dark:text-amber-300">{error}</p>}
    </div>
  );
};

const PreviewNotice: React.FC<PreviewContext & { message: string }> = ({ message, ...context }) => (
  <div className="h-full overflow-auto p-5">
    <div className="mx-auto flex min-h-full max-w-md flex-col items-center justify-center gap-3 text-center">
      {context.payload.size ? <AlertTriangle className="h-6 w-6 text-amber-500" /> :
        <FileText className="h-6 w-6 text-[var(--text-muted)]" />}
      <p className="max-w-full break-all text-[14px] font-medium">{context.payload.name}</p>
      <p role="status" className="break-words text-[12.5px] text-[var(--text-secondary)]">{message}</p>
      <FileActions {...context} />
    </div>
  </div>
);

const MediaPreview: React.FC<PreviewContext> = (context) => {
  const { payload, isZh } = context;
  const { base64, mimeType, kind } = payload;
  const [source, setSource] = useState<string>();
  const [status, setStatus] = useState<"loading" | "ready" | "failed">("loading");

  // Every effect creates and releases its own URL, including a StrictMode remount.
  useEffect(() => {
    if (!base64) return;
    let url: string;
    try {
      url = base64ToBlobUrl(base64, mimeType);
    } catch {
      setStatus("failed");
      return;
    }
    setStatus("loading");
    setSource(url);
    return () => URL.revokeObjectURL(url);
  }, [base64, mimeType]);

  useEffect(() => {
    if (status !== "loading" || !source) return;
    const timer = setTimeout(() => setStatus("failed"), 20000);
    return () => clearTimeout(timer);
  }, [source, status]);

  if (!base64 || status === "failed") {
    const message = kind === "pdf"
      ? (isZh ? "无法预览 PDF。请检查文件是否完整，或用系统应用打开。" : "Cannot preview this PDF. Check the file or open it in another app.")
      : (isZh ? "无法播放。文件可能已损坏或使用了不支持的编码。" : "The file may be damaged or use an unsupported codec.");
    return <PreviewNotice {...context} message={message} />;
  }
  if (!source) return <div role="status" className="p-4 text-xs">{isZh ? "正在准备预览…" : "Preparing preview…"}</div>;
  const ready = () => setStatus("ready");
  const failed = () => setStatus("failed");
  if (kind === "pdf") {
    return <iframe src={source} title={payload.name} onLoad={ready} onError={failed} className="h-full w-full border-0 bg-neutral-900" />;
  }
  const player = { src: source, controls: true, onLoadedMetadata: ready, onError: failed };
  return (
    <div className="flex h-full flex-col items-center justify-center gap-4 bg-black/20 p-6">
      {kind === "audio" ? (
        <div className="w-full max-w-lg space-y-3 rounded-2xl border border-[var(--border-subtle)] bg-[var(--bg-surface)] p-5 shadow-sm">
          <div className="truncate text-[13px] font-medium">{payload.name}</div>
          <audio {...player} className="w-full" />
        </div>
      ) : (
        <video {...player} className="max-h-full max-w-full rounded-xl bg-black shadow-lg" />
      )}
    </div>
  );
};

// Malformed document trees or a failed Markdown renderer should affect only this file.
class PreviewBoundary extends React.Component<FilePreviewBodyProps, { failed: boolean }> {
  state = { failed: false };
  static getDerivedStateFromError() {
    return { failed: true };
  }
  render() {
    if (this.state.failed) {
      return <PreviewNotice {...this.props} message={this.props.isZh
        ? "无法显示此文件的内容。请刷新预览，或用系统应用打开。"
        : "Unable to display this file. Reload the preview or open it in another app."} />;
    }
    return <PreviewContent {...this.props} />;
  }
}

export const FilePreviewBody: React.FC<FilePreviewBodyProps> = (props) => {
  const { absolutePath, kind, modifiedAt, size, line, endLine } = props.payload;
  return <PreviewBoundary key={JSON.stringify([absolutePath, kind, modifiedAt, size, line, endLine])} {...props} />;
};

const PreviewContent: React.FC<FilePreviewBodyProps> = ({
  payload,
  workspaceRoot,
  isZh,
  compact = false,
  renderMarkdown,
}) => {
  const [viewMode, setViewMode] = useState<"parsed" | "raw">(
    payload.line && payload.text ? "raw" : "parsed"
  );
  const [zoom, setZoom] = useState<number>(1);
  const [fitImage, setFitImage] = useState<boolean>(true);
  const [checkerboard, setCheckerboard] = useState<boolean>(true);
  const [wrapLines, setWrapLines] = useState<boolean>(false);
  const [searchQuery, setSearchQuery] = useState<string>("");
  const [activeSheetIdx, setActiveSheetIdx] = useState<number>(0);
  const { copy: handleCopyText, copied: copiedText, failed } = useCopyText(payload.text);

  const [imageFailed, setImageFailed] = useState(false);
  const context = { payload, workspaceRoot, isZh };
  const sourceView = (
    <CodeLinesView
      text={payload.text || ""}
      highlightLine={payload.line}
      highlightEndLine={payload.endLine}
      wrapLines={wrapLines || payload.kind === "docx"}
      isZh={isZh}
    />
  );

  if (payload.oversizedReason) {
    return <PreviewNotice {...context} message={payload.oversizedReason} />;
  }
  if (payload.size === 0) {
    return <PreviewNotice {...context} message={isZh ? "这是一个空文件（0 字节）。" : "This file is empty (0 bytes)."} />;
  }
  if (["code", "text", "markdown", "html", "csv", "json", "jsonl"].includes(payload.kind) &&
      !payload.text?.trim() && !payload.table?.rows.length && payload.parsedJson === undefined && !payload.jsonlRows?.length) {
    return <PreviewNotice {...context} message={isZh ? "没有可显示的文本内容。" : "No text content to display."} />;
  }

  // 1. Images & SVG
  if (payload.kind === "image" || payload.kind === "svg") {
    const unavailable = imageFailed || !payload.base64;
    const imageError = isZh
      ? "无法显示图片。文件可能已损坏，或使用了不支持的格式。"
      : "The image may be damaged or use an unsupported format.";
    if (unavailable && !payload.text) return <PreviewNotice {...context} message={imageError} />;
    const dataSrc = payload.base64
      ? `data:${payload.mimeType};base64,${payload.base64}`
      : "";
    return (
      <div className="flex h-full flex-col">
        <div className="flex flex-wrap items-center justify-between gap-2 border-b border-[var(--border-subtle)] bg-[var(--bg-surface)]/80 px-3 py-1.5 text-[11.5px]">
          <div className="flex items-center gap-1.5">
            {payload.kind === "svg" && (
              <div className="mr-1 inline-flex rounded-lg border border-[var(--border-subtle)] bg-[var(--bg-app)] p-0.5">
                <button
                  type="button"
                  onClick={() => setViewMode("parsed")}
                  className={`inline-flex items-center gap-1 rounded-md px-2 py-0.5 text-[11px] transition ${
                    viewMode === "parsed"
                      ? "bg-[var(--bg-active)] font-medium text-[var(--text-primary)]"
                      : "text-[var(--text-muted)] hover:text-[var(--text-primary)]"
                  }`}
                >
                  <Eye className="h-3 w-3" />
                  {isZh ? "图像" : "Preview"}
                </button>
                <button
                  type="button"
                  onClick={() => setViewMode("raw")}
                  className={`inline-flex items-center gap-1 rounded-md px-2 py-0.5 text-[11px] transition ${
                    viewMode === "raw"
                      ? "bg-[var(--bg-active)] font-medium text-[var(--text-primary)]"
                      : "text-[var(--text-muted)] hover:text-[var(--text-primary)]"
                  }`}
                >
                  <Code2 className="h-3 w-3" />
                  SVG XML
                </button>
              </div>
            )}
            {viewMode === "parsed" && !unavailable && (
              <>
                <button
                  type="button"
                  onClick={() => {
                    setFitImage(false);
                    setZoom((z) => Math.max(0.25, Number((z - 0.25).toFixed(2))));
                  }}
                  title={isZh ? "缩小" : "Zoom out"}
                  className="rounded p-1 text-[var(--text-secondary)] hover:bg-[var(--bg-hover)] hover:text-[var(--text-primary)]"
                >
                  <ZoomOut className="h-3.5 w-3.5" />
                </button>
                <span className="min-w-[44px] text-center font-mono text-[11px] text-[var(--text-secondary)]">
                  {fitImage ? (isZh ? "适应" : "Fit") : `${Math.round(zoom * 100)}%`}
                </span>
                <button
                  type="button"
                  onClick={() => {
                    setFitImage(false);
                    setZoom((z) => Math.min(4, Number((z + 0.25).toFixed(2))));
                  }}
                  title={isZh ? "放大" : "Zoom in"}
                  className="rounded p-1 text-[var(--text-secondary)] hover:bg-[var(--bg-hover)] hover:text-[var(--text-primary)]"
                >
                  <ZoomIn className="h-3.5 w-3.5" />
                </button>
                <button
                  type="button"
                  onClick={() => {
                    setFitImage(true);
                    setZoom(1);
                  }}
                  title={isZh ? "自适应窗口" : "Fit to view"}
                  className="inline-flex items-center gap-1 rounded px-1.5 py-0.5 text-[11px] text-[var(--text-secondary)] hover:bg-[var(--bg-hover)] hover:text-[var(--text-primary)]"
                >
                  <RotateCcw className="h-3 w-3" />
                  {isZh ? "自适应" : "Fit"}
                </button>
                <button
                  type="button"
                  onClick={() => setCheckerboard((v) => !v)}
                  title={isZh ? "切换透明棋盘格背景" : "Toggle checkerboard"}
                  className={`inline-flex items-center gap-1 rounded px-1.5 py-0.5 text-[11px] transition ${
                    checkerboard
                      ? "bg-[var(--bg-active)] text-[var(--text-primary)]"
                      : "text-[var(--text-muted)] hover:bg-[var(--bg-hover)]"
                  }`}
                >
                  <Grid3X3 className="h-3 w-3" />
                </button>
              </>
            )}
          </div>
          <div className="flex items-center gap-2 font-mono text-[11px] text-[var(--text-muted)]">
            {payload.dimensions && (
              <span>
                {payload.dimensions.width} × {payload.dimensions.height}
              </span>
            )}
            <span>{formatFileSize(payload.size)}</span>
          </div>
        </div>

        {payload.kind === "svg" && viewMode === "raw" ? sourceView : unavailable ? (
          <PreviewNotice {...context} message={imageError} />
        ) : (
          <div
            className="flex flex-1 items-center justify-center overflow-auto p-4"
            style={
              checkerboard
                ? {
                    backgroundImage:
                      "linear-gradient(45deg, rgba(128,128,128,0.14) 25%, transparent 25%), linear-gradient(-45deg, rgba(128,128,128,0.14) 25%, transparent 25%), linear-gradient(45deg, transparent 75%, rgba(128,128,128,0.14) 75%), linear-gradient(-45deg, transparent 75%, rgba(128,128,128,0.14) 75%)",
                    backgroundSize: "16px 16px",
                    backgroundPosition: "0 0, 0 8px, 8px -8px, -8px 0px",
                  }
                : undefined
            }
          >
            <img
              src={dataSrc}
              onError={() => setImageFailed(true)}
              alt={payload.name}
              onDoubleClick={() => {
                setFitImage((v) => !v);
                setZoom(1);
              }}
              style={
                fitImage
                  ? undefined
                  : {
                      width: payload.dimensions
                        ? `${Math.round(payload.dimensions.width * zoom)}px`
                        : `${Math.round(zoom * 100)}%`,
                      maxWidth: "none",
                    }
              }
              className={
                fitImage
                  ? "max-h-full max-w-full cursor-zoom-in rounded-lg object-contain shadow-sm"
                  : "cursor-zoom-out rounded-lg shadow-sm"
              }
            />
          </div>
        )}
      </div>
    );
  }

  // 2–3. PDF, audio and video
  if (payload.kind === "pdf" || payload.kind === "audio" || payload.kind === "video") {
    return <MediaPreview {...context} />;
  }

  // 4. CSV / TSV Table Parser
  if (payload.kind === "csv" && payload.table) {
    // Missing cells are padded when rendered. Bound the resulting grid, not
    // just the number of rows read from disk.
    if (payload.table.headers.length * (payload.table.rows.length + 1) > 50000) {
      return (
        <div className="flex h-full flex-col">
          <p role="status" className="px-3 py-2 text-xs text-[var(--text-secondary)]">
            {isZh ? "表格单元格过多，已切换为原始文本。" : "The table is too large. Showing raw text."}
          </p>
          {sourceView}
        </div>
      );
    }
    const query = searchQuery.trim().toLowerCase();
    const filteredRows = query
      ? payload.table.rows.filter((r) => r.some((cell) => cell.toLowerCase().includes(query)))
      : payload.table.rows;

    return (
      <div className="flex h-full flex-col">
        <div className="flex flex-wrap items-center justify-between gap-2 border-b border-[var(--border-subtle)] bg-[var(--bg-surface)]/80 px-3 py-1.5">
          <div className="flex items-center gap-2">
            <div className="inline-flex rounded-lg border border-[var(--border-subtle)] bg-[var(--bg-app)] p-0.5">
              <button
                type="button"
                onClick={() => setViewMode("parsed")}
                className={`inline-flex items-center gap-1 rounded-md px-2 py-0.5 text-[11px] transition ${
                  viewMode === "parsed"
                    ? "bg-[var(--bg-active)] font-medium text-[var(--text-primary)]"
                    : "text-[var(--text-muted)] hover:text-[var(--text-primary)]"
                }`}
              >
                <Table2 className="h-3 w-3" />
                {isZh ? "表格解析" : "Table"}
              </button>
              <button
                type="button"
                onClick={() => setViewMode("raw")}
                className={`inline-flex items-center gap-1 rounded-md px-2 py-0.5 text-[11px] transition ${
                  viewMode === "raw"
                    ? "bg-[var(--bg-active)] font-medium text-[var(--text-primary)]"
                    : "text-[var(--text-muted)] hover:text-[var(--text-primary)]"
                }`}
              >
                <Code2 className="h-3 w-3" />
                {isZh ? "原始文本" : "Raw"}
              </button>
            </div>
            <span className="font-mono text-[11px] text-[var(--text-muted)]">
              {payload.table.headers.length} {isZh ? "列" : "cols"} · {payload.table.totalRows}{" "}
              {isZh ? "行" : "rows"}
            </span>
          </div>

          {viewMode === "parsed" && (
            <div className="relative">
              <Search className="pointer-events-none absolute top-1/2 left-2 h-3 w-3 -translate-y-1/2 text-[var(--text-muted)]" />
              <input
                type="text"
                value={searchQuery}
                onChange={(e) => setSearchQuery(e.target.value)}
                placeholder={isZh ? "筛选表格内容…" : "Filter rows…"}
                className="w-44 rounded-lg border border-[var(--border-subtle)] bg-[var(--bg-app)] py-1 pr-2.5 pl-6 text-[11.5px] text-[var(--text-primary)] outline-none focus:border-[var(--border-focus)]"
              />
            </div>
          )}
        </div>

        {viewMode === "raw" ? sourceView : (
          <div className="flex-1 overflow-auto">
            {payload.table.totalRows > payload.table.rows.length && (
              <div className="border-b border-amber-500/20 bg-amber-500/10 px-3 py-1 text-[11px] text-amber-700 dark:text-amber-300">
                {isZh
                  ? `共 ${payload.table.totalRows} 行，当前展示前 ${payload.table.rows.length} 行。`
                  : `Showing first ${payload.table.rows.length} of ${payload.table.totalRows} rows.`}
              </div>
            )}
            <table className="w-full border-collapse text-left text-[12px]">
              <thead className="sticky top-0 z-10 bg-[var(--bg-elevated)]">
                <tr>
                  <th className="w-10 border-b border-r border-[var(--border-subtle)] px-2.5 py-1.5 text-right font-mono text-[10.5px] text-[var(--text-muted)]">
                    #
                  </th>
                  {payload.table.headers.map((h, i) => (
                    <th
                      key={i}
                      className="border-b border-r border-[var(--border-subtle)] px-2.5 py-1.5 font-semibold whitespace-nowrap text-[var(--text-primary)]"
                    >
                      {h || `Col ${i + 1}`}
                    </th>
                  ))}
                </tr>
              </thead>
              <tbody>
                {filteredRows.map((row, rIdx) => (
                  <tr
                    key={rIdx}
                    className="border-b border-[var(--border-subtle)]/60 hover:bg-[var(--bg-hover)]"
                  >
                    <td className="border-r border-[var(--border-subtle)]/60 px-2.5 py-1 text-right font-mono text-[10.5px] text-[var(--text-muted)]">
                      {rIdx + 1}
                    </td>
                    {payload.table!.headers.map((_h, cIdx) => (
                      <td
                        key={cIdx}
                        className="max-w-[340px] truncate border-r border-[var(--border-subtle)]/50 px-2.5 py-1 text-[var(--text-secondary)]"
                        title={row[cIdx] ?? ""}
                      >
                        {row[cIdx] ?? ""}
                      </td>
                    ))}
                  </tr>
                ))}
                {filteredRows.length === 0 && (
                  <tr>
                    <td
                      colSpan={payload.table.headers.length + 1}
                      className="px-4 py-8 text-center text-[12px] text-[var(--text-muted)]"
                    >
                      {isZh ? "无匹配数据行" : "No matching rows"}
                    </td>
                  </tr>
                )}
              </tbody>
            </table>
          </div>
        )}
      </div>
    );
  }

  // 5. Excel (.xlsx) Multi-Sheet Parser
  if (payload.kind === "xlsx" && payload.sheets) {
    const sheets = payload.sheets;
    const sheet = sheets[Math.min(activeSheetIdx, Math.max(0, sheets.length - 1))];
    const query = searchQuery.trim().toLowerCase();
    const rows = sheet?.rows ?? [];
    const colCount = rows[0]?.length ?? 0;
    const filteredRows = query
      ? rows.filter((r) => r.some((cell) => cell.toLowerCase().includes(query)))
      : rows;

    return (
      <div className="flex h-full flex-col">
        <div className="flex flex-wrap items-center justify-between gap-2 border-b border-[var(--border-subtle)] bg-[var(--bg-surface)]/80 px-3 py-1.5">
          <div className="flex min-w-0 flex-1 items-center gap-1 overflow-x-auto">
            {sheets.map((s, idx) => (
              <button
                key={`${s.name}-${idx}`}
                type="button"
                onClick={() => setActiveSheetIdx(idx)}
                className={`shrink-0 rounded-md px-2.5 py-1 text-[11.5px] transition ${
                  idx === activeSheetIdx
                    ? "bg-[var(--bg-active)] font-medium text-[var(--text-primary)]"
                    : "text-[var(--text-muted)] hover:bg-[var(--bg-hover)] hover:text-[var(--text-primary)]"
                }`}
              >
                {s.name}
              </button>
            ))}
          </div>
          <div className="relative shrink-0">
            <Search className="pointer-events-none absolute top-1/2 left-2 h-3 w-3 -translate-y-1/2 text-[var(--text-muted)]" />
            <input
              type="text"
              value={searchQuery}
              onChange={(e) => setSearchQuery(e.target.value)}
              placeholder={isZh ? "搜索单元格…" : "Search cells…"}
              className="w-40 rounded-lg border border-[var(--border-subtle)] bg-[var(--bg-app)] py-1 pr-2.5 pl-6 text-[11.5px] text-[var(--text-primary)] outline-none focus:border-[var(--border-focus)]"
            />
          </div>
        </div>

        {sheet ? (
          <div className="flex-1 overflow-auto">
            {sheet.truncated && (
              <div className="border-b border-amber-500/20 bg-amber-500/10 px-3 py-1 text-[11px] text-amber-700 dark:text-amber-300">
                {isZh
                  ? `工作表共 ${sheet.totalRows} 行，当前展示前 ${sheet.rows.length} 行。`
                  : `Showing first ${sheet.rows.length} of ${sheet.totalRows} rows.`}
              </div>
            )}
            <table className="w-full border-collapse text-left text-[12px]">
              <thead className="sticky top-0 z-10 bg-[var(--bg-elevated)]">
                <tr>
                  <th className="w-10 border-b border-r border-[var(--border-subtle)] px-2 py-1.5 text-right font-mono text-[10.5px] text-[var(--text-muted)]">
                    #
                  </th>
                  {Array.from({ length: colCount }).map((_, cIdx) => (
                    <th
                      key={cIdx}
                      className="border-b border-r border-[var(--border-subtle)] px-2.5 py-1.5 font-mono text-[11px] font-medium text-[var(--text-muted)]"
                    >
                      {indexToExcelCol(cIdx)}
                    </th>
                  ))}
                </tr>
              </thead>
              <tbody>
                {filteredRows.map((row, rIdx) => (
                  <tr
                    key={rIdx}
                    className={`border-b border-[var(--border-subtle)]/60 hover:bg-[var(--bg-hover)] ${
                      rIdx === 0 && !query ? "bg-[var(--bg-subtle)]/50 font-medium" : ""
                    }`}
                  >
                    <td className="border-r border-[var(--border-subtle)]/60 px-2 py-1 text-right font-mono text-[10.5px] text-[var(--text-muted)]">
                      {rIdx + 1}
                    </td>
                    {row.map((cell, cIdx) => (
                      <td
                        key={cIdx}
                        className="max-w-[320px] truncate border-r border-[var(--border-subtle)]/50 px-2.5 py-1 text-[var(--text-primary)]"
                        title={cell}
                      >
                        {cell}
                      </td>
                    ))}
                  </tr>
                ))}
                {filteredRows.length === 0 && (
                  <tr>
                    <td
                      colSpan={Math.max(2, colCount + 1)}
                      className="px-4 py-8 text-center text-[12px] text-[var(--text-muted)]"
                    >
                      {isZh ? "当前工作表无内容或无匹配项" : "Empty sheet or no matching cells"}
                    </td>
                  </tr>
                )}
              </tbody>
            </table>
          </div>
        ) : (
          <div className="flex flex-1 items-center justify-center text-[12.5px] text-[var(--text-muted)]">
            {isZh ? "未在工作簿中解析到工作表" : "No worksheets found"}
          </div>
        )}
      </div>
    );
  }

  // 6. JSON & JSONL Structured Inspector
  if (payload.kind === "json" || payload.kind === "jsonl") {
    const hasParsed =
      (payload.kind === "json" && payload.parsedJson !== undefined) ||
      (payload.kind === "jsonl" && Boolean(payload.jsonlRows?.length));
    const effectiveMode = hasParsed ? viewMode : "raw";

    return (
      <div className="flex h-full flex-col">
        <div className="flex items-center justify-between gap-2 border-b border-[var(--border-subtle)] bg-[var(--bg-surface)]/80 px-3 py-1.5">
          <div className="inline-flex rounded-lg border border-[var(--border-subtle)] bg-[var(--bg-app)] p-0.5">
            <button
              type="button"
              disabled={!hasParsed}
              onClick={() => setViewMode("parsed")}
              className={`inline-flex items-center gap-1 rounded-md px-2 py-0.5 text-[11px] transition disabled:opacity-40 ${
                effectiveMode === "parsed"
                  ? "bg-[var(--bg-active)] font-medium text-[var(--text-primary)]"
                  : "text-[var(--text-muted)] hover:text-[var(--text-primary)]"
              }`}
            >
              <Eye className="h-3 w-3" />
              {isZh ? "结构解析" : "Tree"}
            </button>
            <button
              type="button"
              onClick={() => setViewMode("raw")}
              className={`inline-flex items-center gap-1 rounded-md px-2 py-0.5 text-[11px] transition ${
                effectiveMode === "raw"
                  ? "bg-[var(--bg-active)] font-medium text-[var(--text-primary)]"
                  : "text-[var(--text-muted)] hover:text-[var(--text-primary)]"
              }`}
            >
              <Code2 className="h-3 w-3" />
              {isZh ? "源码" : "Raw"}
            </button>
          </div>
          <div className="flex items-center gap-2">
            {payload.kind === "jsonl" && payload.jsonlRows && (
              <span className="font-mono text-[11px] text-[var(--text-muted)]">
                {payload.jsonlRows.length} {isZh ? "条记录" : "records"}
              </span>
            )}
            <button
              type="button"
              onClick={() => void handleCopyText()}
              className="inline-flex items-center gap-1 rounded px-2 py-0.5 text-[11px] text-[var(--text-secondary)] hover:bg-[var(--bg-hover)] hover:text-[var(--text-primary)]"
            >
              {copiedText ? <Check className="h-3 w-3 text-emerald-400" /> : <Copy className="h-3 w-3" />}
              {failed ? (isZh ? "复制失败" : "Copy failed") : copiedText ? (isZh ? "已复制" : "Copied") : isZh ? "复制" : "Copy"}
            </button>
          </div>
        </div>

        {payload.parseError && (
          <div className="border-b border-amber-500/25 bg-amber-500/10 px-3 py-1.5 text-[11.5px] text-amber-700 dark:text-amber-300">
            {isZh ? "解析提示：" : "Parse note: "}
            {payload.parseError}
          </div>
        )}

        {effectiveMode === "raw" ? sourceView : payload.kind === "json" ? (
          <div className="flex-1 overflow-auto p-3">
            <JsonNode value={payload.parsedJson} depth={0} />
          </div>
        ) : (
          <div className="flex-1 space-y-2 overflow-auto p-3">
            {(payload.jsonlRows ?? []).map((row, idx) => (
              <div
                key={idx}
                className="rounded-lg border border-[var(--border-subtle)] bg-[var(--bg-surface)]/70 p-2.5"
              >
                <div className="mb-1 font-mono text-[10.5px] text-[var(--text-muted)]">
                  #{idx + 1}
                </div>
                <JsonNode value={row} depth={1} />
              </div>
            ))}
          </div>
        )}
      </div>
    );
  }

  // 7. Word (.docx) Parsed Document Viewer
  if (payload.kind === "docx" && payload.docBlocks) {
    return (
      <div className="flex h-full flex-col">
        <div className="flex items-center justify-between border-b border-[var(--border-subtle)] bg-[var(--bg-surface)]/80 px-3 py-1.5">
          <div className="inline-flex rounded-lg border border-[var(--border-subtle)] bg-[var(--bg-app)] p-0.5">
            <button
              type="button"
              onClick={() => setViewMode("parsed")}
              className={`inline-flex items-center gap-1 rounded-md px-2 py-0.5 text-[11px] transition ${
                viewMode === "parsed"
                  ? "bg-[var(--bg-active)] font-medium text-[var(--text-primary)]"
                  : "text-[var(--text-muted)] hover:text-[var(--text-primary)]"
              }`}
            >
              <FileText className="h-3 w-3" />
              {isZh ? "文档排版" : "Document"}
            </button>
            <button
              type="button"
              onClick={() => setViewMode("raw")}
              className={`inline-flex items-center gap-1 rounded-md px-2 py-0.5 text-[11px] transition ${
                viewMode === "raw"
                  ? "bg-[var(--bg-active)] font-medium text-[var(--text-primary)]"
                  : "text-[var(--text-muted)] hover:text-[var(--text-primary)]"
              }`}
            >
              <Code2 className="h-3 w-3" />
              {isZh ? "纯文本" : "Plain Text"}
            </button>
          </div>
          <button
            type="button"
            onClick={() => void handleCopyText()}
            className="inline-flex items-center gap-1 rounded px-2 py-0.5 text-[11px] text-[var(--text-secondary)] hover:bg-[var(--bg-hover)] hover:text-[var(--text-primary)]"
          >
            {copiedText ? <Check className="h-3 w-3 text-emerald-400" /> : <Copy className="h-3 w-3" />}
            {failed ? (isZh ? "复制失败" : "Copy failed") : copiedText ? (isZh ? "已复制" : "Copied") : isZh ? "复制正文" : "Copy text"}
          </button>
        </div>

        {viewMode === "raw" ? sourceView : (
          <div className="flex-1 overflow-auto p-5">
            <div className="mx-auto max-w-3xl space-y-3 text-[13.5px] leading-relaxed text-[var(--text-primary)]">
              {payload.docBlocks.length === 0 ? (
                <div className="py-10 text-center text-[12.5px] text-[var(--text-muted)]">
                  {isZh ? "文档中未解析到文本内容" : "No text content extracted from document"}
                </div>
              ) : (
                payload.docBlocks.map((block, idx) => {
                  if (block.type === "heading") {
                    const cls =
                      block.level === 1
                        ? "text-[20px] font-bold mt-4"
                        : block.level === 2
                          ? "text-[16px] font-semibold mt-3"
                          : "text-[14px] font-semibold mt-2";
                    return (
                      <div key={idx} className={cls}>
                        {block.text}
                      </div>
                    );
                  }
                  if (block.type === "table" && block.rows) {
                    return (
                      <div
                        key={idx}
                        className="my-3 overflow-x-auto rounded-lg border border-[var(--border-subtle)]"
                      >
                        <table className="w-full border-collapse text-[12.5px]">
                          <tbody>
                            {block.rows.map((row, rIdx) => (
                              <tr
                                key={rIdx}
                                className={`border-b border-[var(--border-subtle)] last:border-b-0 ${
                                  rIdx === 0 ? "bg-[var(--bg-subtle)]/70 font-medium" : ""
                                }`}
                              >
                                {row.map((cell, cIdx) => (
                                  <td
                                    key={cIdx}
                                    className="border-r border-[var(--border-subtle)]/60 px-2.5 py-1.5 last:border-r-0"
                                  >
                                    {cell}
                                  </td>
                                ))}
                              </tr>
                            ))}
                          </tbody>
                        </table>
                      </div>
                    );
                  }
                  return (
                    <p key={idx} className="whitespace-pre-wrap text-[var(--text-secondary)]">
                      {block.text}
                    </p>
                  );
                })
              )}
            </div>
          </div>
        )}
      </div>
    );
  }

  // 8. PowerPoint (.pptx) Slide Deck Parser
  if (payload.kind === "pptx" && payload.slides) {
    return (
      <div className="h-full overflow-auto p-4">
        <div className="mx-auto max-w-3xl space-y-3">
          {payload.slides.length === 0 ? (
            <div className="py-10 text-center text-[12.5px] text-[var(--text-muted)]">
              {isZh ? "未在演示文稿中解析到幻灯片文本" : "No slide text extracted"}
            </div>
          ) : (
            payload.slides.map((slide) => (
              <div
                key={slide.index}
                className="rounded-xl border border-[var(--border-subtle)] bg-[var(--bg-surface)] p-4 shadow-sm"
              >
                <div className="mb-2 flex items-center gap-1.5 text-[11px] font-semibold uppercase tracking-wider text-[var(--text-muted)]">
                  <Presentation className="h-3.5 w-3.5" />
                  <span>
                    {isZh ? `第 ${slide.index} 页` : `Slide ${slide.index}`}
                  </span>
                </div>
                {slide.texts.length > 0 ? (
                  <div className="space-y-1.5 text-[13px] leading-relaxed text-[var(--text-primary)]">
                    {slide.texts.map((line, i) => (
                      <p
                        key={i}
                        className={i === 0 ? "text-[14.5px] font-semibold" : "text-[var(--text-secondary)]"}
                      >
                        {line}
                      </p>
                    ))}
                  </div>
                ) : (
                  <p className="text-[12px] italic text-[var(--text-muted)]">
                    {isZh ? "（此页无提取文本，可能仅含图片/图形）" : "(No text on this slide)"}
                  </p>
                )}
              </div>
            ))
          )}
        </div>
      </div>
    );
  }

  // 9. ZIP / JAR / EPUB Archive Entries Viewer
  if (payload.kind === "archive" && payload.archiveEntries) {
    const query = searchQuery.trim().toLowerCase();
    const filtered = query
      ? payload.archiveEntries.filter((e) => e.name.toLowerCase().includes(query))
      : payload.archiveEntries;

    return (
      <div className="flex h-full flex-col">
        <div className="flex items-center justify-between gap-2 border-b border-[var(--border-subtle)] bg-[var(--bg-surface)]/80 px-3 py-1.5">
          <div className="flex items-center gap-1.5 text-[11.5px] text-[var(--text-secondary)]">
            <FileArchive className="h-3.5 w-3.5 text-[var(--text-muted)]" />
            <span>
              {payload.archiveEntries.length} {isZh ? "个压缩包条目" : "archive entries"}
            </span>
          </div>
          <div className="relative">
            <Search className="pointer-events-none absolute top-1/2 left-2 h-3 w-3 -translate-y-1/2 text-[var(--text-muted)]" />
            <input
              type="text"
              value={searchQuery}
              onChange={(e) => setSearchQuery(e.target.value)}
              placeholder={isZh ? "筛选文件名…" : "Filter entries…"}
              className="w-44 rounded-lg border border-[var(--border-subtle)] bg-[var(--bg-app)] py-1 pr-2.5 pl-6 text-[11.5px] text-[var(--text-primary)] outline-none focus:border-[var(--border-focus)]"
            />
          </div>
        </div>
        <div className="flex-1 overflow-auto">
          <table className="w-full border-collapse text-left font-mono text-[11.5px]">
            <thead className="sticky top-0 bg-[var(--bg-elevated)] text-[var(--text-muted)]">
              <tr>
                <th className="border-b border-[var(--border-subtle)] px-3 py-1.5 font-medium">
                  {isZh ? "路径" : "Entry"}
                </th>
                <th className="w-24 border-b border-[var(--border-subtle)] px-3 py-1.5 text-right font-medium">
                  {isZh ? "原始大小" : "Size"}
                </th>
                <th className="w-24 border-b border-[var(--border-subtle)] px-3 py-1.5 text-right font-medium">
                  {isZh ? "压缩后" : "Packed"}
                </th>
              </tr>
            </thead>
            <tbody>
              {filtered.length === 0 && (
                <tr>
                  <td colSpan={3} className="px-4 py-8 text-center text-[12px] text-[var(--text-muted)]">
                    {query ? (isZh ? "没有匹配的条目" : "No matching entries") : (isZh ? "压缩包为空" : "This archive is empty")}
                  </td>
                </tr>
              )}
              {filtered.map((entry, idx) => (
                <tr
                  key={`${entry.name}-${idx}`}
                  className="border-b border-[var(--border-subtle)]/50 hover:bg-[var(--bg-hover)]"
                >
                  <td className="px-3 py-1 text-[var(--text-primary)]">
                    <div className="flex items-center gap-1.5">
                      {entry.isDir ? (
                        <Folder className="h-3.5 w-3.5 shrink-0 text-[var(--text-muted)]" />
                      ) : (
                        <FileText className="h-3.5 w-3.5 shrink-0 text-[var(--text-muted)]" />
                      )}
                      <span className="break-all">{entry.name}</span>
                    </div>
                  </td>
                  <td className="px-3 py-1 text-right text-[var(--text-secondary)]">
                    {entry.isDir ? "—" : formatFileSize(entry.uncompressedSize)}
                  </td>
                  <td className="px-3 py-1 text-right text-[var(--text-muted)]">
                    {entry.isDir ? "—" : formatFileSize(entry.compressedSize)}
                  </td>
                </tr>
              ))}
            </tbody>
          </table>
        </div>
      </div>
    );
  }

  // 10. Markdown (Rendered <-> Raw)
  if (payload.kind === "markdown") {
    const canRender = Boolean(renderMarkdown);
    const effectiveMode = canRender ? viewMode : "raw";
    return (
      <div className="flex h-full flex-col">
        <div className="flex items-center justify-between border-b border-[var(--border-subtle)] bg-[var(--bg-surface)]/80 px-3 py-1.5">
          <div className="inline-flex rounded-lg border border-[var(--border-subtle)] bg-[var(--bg-app)] p-0.5">
            {canRender && (
              <button
                type="button"
                onClick={() => setViewMode("parsed")}
                className={`inline-flex items-center gap-1 rounded-md px-2 py-0.5 text-[11px] transition ${
                  effectiveMode === "parsed"
                    ? "bg-[var(--bg-active)] font-medium text-[var(--text-primary)]"
                    : "text-[var(--text-muted)] hover:text-[var(--text-primary)]"
                }`}
              >
                <Eye className="h-3 w-3" />
                {isZh ? "渲染预览" : "Rendered"}
              </button>
            )}
            <button
              type="button"
              onClick={() => setViewMode("raw")}
              className={`inline-flex items-center gap-1 rounded-md px-2 py-0.5 text-[11px] transition ${
                effectiveMode === "raw"
                  ? "bg-[var(--bg-active)] font-medium text-[var(--text-primary)]"
                  : "text-[var(--text-muted)] hover:text-[var(--text-primary)]"
              }`}
            >
              <Code2 className="h-3 w-3" />
              {isZh ? "源码" : "Source"}
            </button>
          </div>
          <button
            type="button"
            onClick={() => void handleCopyText()}
            className="inline-flex items-center gap-1 rounded px-2 py-0.5 text-[11px] text-[var(--text-secondary)] hover:bg-[var(--bg-hover)] hover:text-[var(--text-primary)]"
          >
            {copiedText ? <Check className="h-3 w-3 text-emerald-400" /> : <Copy className="h-3 w-3" />}
            {failed ? (isZh ? "复制失败" : "Copy failed") : copiedText ? (isZh ? "已复制" : "Copied") : isZh ? "复制" : "Copy"}
          </button>
        </div>
        {effectiveMode === "parsed" && renderMarkdown ? (
          <div className={`flex-1 overflow-auto ${compact ? "p-3.5" : "p-6"}`}>
            <div className="mx-auto max-w-3xl">{renderMarkdown(payload.text || "")}</div>
          </div>
        ) : sourceView}
      </div>
    );
  }

  // 11. HTML (Sandboxed Preview <-> Source)
  if (payload.kind === "html") {
    return (
      <div className="flex h-full flex-col">
        <div className="flex items-center justify-between border-b border-[var(--border-subtle)] bg-[var(--bg-surface)]/80 px-3 py-1.5">
          <div className="inline-flex rounded-lg border border-[var(--border-subtle)] bg-[var(--bg-app)] p-0.5">
            <button
              type="button"
              onClick={() => setViewMode("parsed")}
              className={`inline-flex items-center gap-1 rounded-md px-2 py-0.5 text-[11px] transition ${
                viewMode === "parsed"
                  ? "bg-[var(--bg-active)] font-medium text-[var(--text-primary)]"
                  : "text-[var(--text-muted)] hover:text-[var(--text-primary)]"
              }`}
            >
              <Eye className="h-3 w-3" />
              {isZh ? "沙箱预览" : "Sandboxed"}
            </button>
            <button
              type="button"
              onClick={() => setViewMode("raw")}
              className={`inline-flex items-center gap-1 rounded-md px-2 py-0.5 text-[11px] transition ${
                viewMode === "raw"
                  ? "bg-[var(--bg-active)] font-medium text-[var(--text-primary)]"
                  : "text-[var(--text-muted)] hover:text-[var(--text-primary)]"
              }`}
            >
              <Code2 className="h-3 w-3" />
              HTML
            </button>
          </div>
          <button
            type="button"
            onClick={() => void handleCopyText()}
            className="inline-flex items-center gap-1 rounded px-2 py-0.5 text-[11px] text-[var(--text-secondary)] hover:bg-[var(--bg-hover)] hover:text-[var(--text-primary)]"
          >
            {copiedText ? <Check className="h-3 w-3 text-emerald-400" /> : <Copy className="h-3 w-3" />}
            {failed ? (isZh ? "复制失败" : "Copy failed") : copiedText ? (isZh ? "已复制" : "Copied") : isZh ? "复制" : "Copy"}
          </button>
        </div>
        {viewMode === "parsed" ? (
          <iframe
            srcDoc={payload.text || ""}
            sandbox=""
            title={payload.name}
            className="h-full w-full flex-1 border-0 bg-white"
          />
        ) : sourceView}
      </div>
    );
  }

  // 12. Code & Plain Text
  if (payload.kind === "code" || payload.kind === "text") {
    return (
      <div className="flex h-full flex-col">
        <div className="flex items-center justify-between border-b border-[var(--border-subtle)] bg-[var(--bg-surface)]/80 px-3 py-1.5 text-[11px]">
          <div className="flex items-center gap-2 font-mono text-[var(--text-muted)]">
            <span className="uppercase">{payload.language || "text"}</span>
            {payload.lineCount !== undefined && (
              <span>
                {payload.lineCount} {isZh ? "行" : "lines"}
              </span>
            )}
            {payload.line !== undefined && (
              <span className="rounded bg-amber-500/15 px-1.5 py-0.5 text-amber-600 dark:text-amber-300">
                L{payload.line}
                {payload.endLine && payload.endLine !== payload.line ? `–L${payload.endLine}` : ""}
              </span>
            )}
          </div>
          <div className="flex items-center gap-1.5">
            <button
              type="button"
              onClick={() => setWrapLines((w) => !w)}
              title={isZh ? "自动换行" : "Toggle word wrap"}
              className={`inline-flex items-center gap-1 rounded px-1.5 py-0.5 transition ${
                wrapLines
                  ? "bg-[var(--bg-active)] text-[var(--text-primary)]"
                  : "text-[var(--text-muted)] hover:bg-[var(--bg-hover)] hover:text-[var(--text-primary)]"
              }`}
            >
              <WrapText className="h-3 w-3" />
              {isZh ? "换行" : "Wrap"}
            </button>
            <button
              type="button"
              onClick={() => void handleCopyText()}
              className="inline-flex items-center gap-1 rounded px-1.5 py-0.5 text-[var(--text-secondary)] hover:bg-[var(--bg-hover)] hover:text-[var(--text-primary)]"
            >
              {copiedText ? <Check className="h-3 w-3 text-emerald-400" /> : <Copy className="h-3 w-3" />}
              {failed ? (isZh ? "复制失败" : "Copy failed") : copiedText ? (isZh ? "已复制" : "Copied") : isZh ? "复制" : "Copy"}
            </button>
          </div>
        </div>
        {payload.truncated && (
          <div className="border-b border-amber-500/25 bg-amber-500/10 px-3 py-1 text-[11px] text-amber-700 dark:text-amber-300">
            {isZh
              ? `文件较大（${formatFileSize(payload.size)}），预览已截断显示前 1 MB 内容。`
              : `Large file (${formatFileSize(payload.size)}) — preview truncated to first 1 MB.`}
          </div>
        )}
        {sourceView}
      </div>
    );
  }

  // 13. Binary / Fallback Metadata & Hex Dump
  return (
    <div className="flex h-full flex-col overflow-auto p-5">
      <div className="mx-auto w-full max-w-2xl space-y-4">
        <div className="rounded-xl border border-[var(--border-subtle)] bg-[var(--bg-surface)] p-4">
          <div className="flex items-start justify-between gap-3">
            <div className="min-w-0 space-y-1">
              <div className="truncate text-[14px] font-semibold text-[var(--text-primary)]">
                {payload.name}
              </div>
              <div className="font-mono text-[11.5px] text-[var(--text-muted)]">
                {payload.mimeType} · {formatFileSize(payload.size)} ·{" "}
                {new Date(payload.modifiedAt).toLocaleString()}
              </div>
              {payload.parseError && (
                <div className="pt-1 text-[12px] text-amber-600 dark:text-amber-300">
                  {payload.parseError}
                </div>
              )}
            </div>
          </div>
          <div className="mt-3">
            <FileActions {...context} />
          </div>
        </div>

        {payload.hexPreview && (
          <div className="overflow-hidden rounded-xl border border-[var(--border-subtle)] bg-[var(--bg-app)]">
            <div className="border-b border-[var(--border-subtle)] bg-[var(--bg-subtle)]/70 px-3 py-1.5 font-mono text-[11px] text-[var(--text-muted)]">
              {isZh ? "文件头十六进制预览（前 256 字节）" : "Hex Header Preview (first 256 bytes)"}
            </div>
            <pre className="overflow-x-auto p-3 font-mono text-[11.5px] leading-relaxed text-[var(--text-secondary)]">
              {payload.hexPreview}
            </pre>
          </div>
        )}
      </div>
    </div>
  );
};
