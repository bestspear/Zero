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
  text: string;
  highlightLine?: number;
  highlightEndLine?: number;
  wrapLines?: boolean;
}> = ({ text, highlightLine, highlightEndLine, wrapLines = false }) => {
  const highlightRef = useRef<HTMLTableRowElement>(null);
  const lines = useMemo(() => text.split("\n"), [text]);

  useEffect(() => {
    if (highlightLine && highlightRef.current) {
      highlightRef.current.scrollIntoView({ behavior: "smooth", block: "center" });
    }
  }, [highlightLine, text]);

  const start = highlightLine ?? -1;
  const end = highlightEndLine ?? highlightLine ?? -1;

  return (
    <div className="h-full overflow-auto p-3 font-mono text-[12px] leading-relaxed">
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

export const FilePreviewBody: React.FC<FilePreviewBodyProps> = ({
  payload,
  workspaceRoot,
  isZh,
  compact = false,
  renderMarkdown,
}) => {
  const [viewMode, setViewMode] = useState<"parsed" | "raw">("parsed");
  const [zoom, setZoom] = useState<number>(1);
  const [fitImage, setFitImage] = useState<boolean>(true);
  const [checkerboard, setCheckerboard] = useState<boolean>(true);
  const [wrapLines, setWrapLines] = useState<boolean>(false);
  const [searchQuery, setSearchQuery] = useState<string>("");
  const [activeSheetIdx, setActiveSheetIdx] = useState<number>(0);
  const [copiedText, setCopiedText] = useState<boolean>(false);

  // Reset UI controls whenever file changes
  useEffect(() => {
    setViewMode("parsed");
    setZoom(1);
    setFitImage(true);
    setSearchQuery("");
    setActiveSheetIdx(0);
    setCopiedText(false);
  }, [payload.absolutePath, payload.kind]);

  // Blob URL for PDF / Audio / Video (avoids Chromium data-URL size limits on multi-MB media)
  const blobUrl = useMemo(() => {
    if (
      !payload.base64 ||
      (payload.kind !== "pdf" && payload.kind !== "audio" && payload.kind !== "video")
    ) {
      return null;
    }
    try {
      return base64ToBlobUrl(payload.base64, payload.mimeType);
    } catch {
      return null;
    }
  }, [payload.base64, payload.kind, payload.mimeType]);

  useEffect(() => {
    return () => {
      if (blobUrl) URL.revokeObjectURL(blobUrl);
    };
  }, [blobUrl]);

  const handleCopyText = async () => {
    if (!payload.text) return;
    try {
      await navigator.clipboard.writeText(payload.text);
      setCopiedText(true);
      setTimeout(() => setCopiedText(false), 1500);
    } catch {
      // ignore
    }
  };

  // Oversized notice fallback
  if (payload.oversizedReason) {
    return (
      <div className="flex h-full flex-col items-center justify-center gap-4 p-6 text-center">
        <div className="flex h-12 w-12 items-center justify-center rounded-2xl border border-amber-500/30 bg-amber-500/10 text-amber-500">
          <AlertTriangle className="h-6 w-6" />
        </div>
        <div className="max-w-md space-y-1.5">
          <p className="text-[14px] font-medium text-[var(--text-primary)]">{payload.name}</p>
          <p className="text-[12.5px] leading-relaxed text-[var(--text-secondary)]">
            {payload.oversizedReason}
          </p>
        </div>
        <div className="flex flex-wrap items-center justify-center gap-2">
          <button
            type="button"
            onClick={() => void openPathWithSystem(workspaceRoot, payload.absolutePath)}
            className="inline-flex items-center gap-1.5 rounded-lg bg-[var(--accent)] px-3 py-1.5 text-[12px] font-medium text-white transition hover:opacity-90"
          >
            <ExternalLink className="h-3.5 w-3.5" />
            {isZh ? "用系统默认应用打开" : "Open with Default App"}
          </button>
          <button
            type="button"
            onClick={() => void revealPathInFolder(workspaceRoot, payload.absolutePath)}
            className="inline-flex items-center gap-1.5 rounded-lg border border-[var(--border-subtle)] bg-[var(--bg-elevated)] px-3 py-1.5 text-[12px] text-[var(--text-secondary)] transition hover:bg-[var(--bg-hover)] hover:text-[var(--text-primary)]"
          >
            <FolderOpen className="h-3.5 w-3.5" />
            {isZh ? "在访达中显示" : "Reveal in Finder"}
          </button>
        </div>
      </div>
    );
  }

  // 1. Images & SVG
  if (payload.kind === "image" || payload.kind === "svg") {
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
            {viewMode === "parsed" && (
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

        {payload.kind === "svg" && viewMode === "raw" ? (
          <CodeLinesView text={payload.text || ""} wrapLines={wrapLines} />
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
            {dataSrc ? (
              <img
                src={dataSrc}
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
            ) : (
              <span className="text-[12px] text-[var(--text-muted)]">
                {isZh ? "无法渲染图像数据" : "Unable to render image data"}
              </span>
            )}
          </div>
        )}
      </div>
    );
  }

  // 2. PDF
  if (payload.kind === "pdf") {
    return (
      <div className="flex h-full flex-col">
        {blobUrl ? (
          <iframe
            src={blobUrl}
            title={payload.name}
            className="h-full w-full flex-1 border-0 bg-neutral-900"
          />
        ) : (
          <div className="flex h-full items-center justify-center text-[12.5px] text-[var(--text-muted)]">
            {isZh ? "PDF 加载失败，请尝试用系统默认应用打开。" : "Failed to load PDF preview."}
          </div>
        )}
      </div>
    );
  }

  // 3. Audio & Video
  if (payload.kind === "audio" || payload.kind === "video") {
    return (
      <div className="flex h-full flex-col items-center justify-center gap-4 bg-black/20 p-6">
        {blobUrl ? (
          payload.kind === "audio" ? (
            <div className="w-full max-w-lg space-y-3 rounded-2xl border border-[var(--border-subtle)] bg-[var(--bg-surface)] p-5 shadow-sm">
              <div className="truncate text-[13px] font-medium text-[var(--text-primary)]">
                {payload.name}
              </div>
              <audio src={blobUrl} controls className="w-full" />
            </div>
          ) : (
            <video
              src={blobUrl}
              controls
              className="max-h-full max-w-full rounded-xl bg-black shadow-lg"
            />
          )
        ) : (
          <span className="text-[12.5px] text-[var(--text-muted)]">
            {isZh ? "媒体数据无法播放" : "Unable to play media file"}
          </span>
        )}
      </div>
    );
  }

  // 4. CSV / TSV Table Parser
  if (payload.kind === "csv" && payload.table) {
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

        {viewMode === "raw" ? (
          <CodeLinesView text={payload.text || ""} wrapLines={wrapLines} />
        ) : (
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
      (payload.kind === "jsonl" && Array.isArray(payload.jsonlRows));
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
              {copiedText ? (isZh ? "已复制" : "Copied") : isZh ? "复制" : "Copy"}
            </button>
          </div>
        </div>

        {payload.parseError && (
          <div className="border-b border-amber-500/25 bg-amber-500/10 px-3 py-1.5 text-[11.5px] text-amber-700 dark:text-amber-300">
            {isZh ? "解析提示：" : "Parse note: "}
            {payload.parseError}
          </div>
        )}

        {effectiveMode === "raw" ? (
          <CodeLinesView
            text={payload.text || ""}
            highlightLine={payload.line}
            highlightEndLine={payload.endLine}
            wrapLines={wrapLines}
          />
        ) : payload.kind === "json" ? (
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
            {copiedText ? (isZh ? "已复制" : "Copied") : isZh ? "复制正文" : "Copy text"}
          </button>
        </div>

        {viewMode === "raw" ? (
          <CodeLinesView text={payload.text || ""} wrapLines />
        ) : (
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
            {copiedText ? (isZh ? "已复制" : "Copied") : isZh ? "复制" : "Copy"}
          </button>
        </div>
        {effectiveMode === "parsed" && renderMarkdown ? (
          <div className={`flex-1 overflow-auto ${compact ? "p-3.5" : "p-6"}`}>
            <div className="mx-auto max-w-3xl">{renderMarkdown(payload.text || "")}</div>
          </div>
        ) : (
          <CodeLinesView
            text={payload.text || ""}
            highlightLine={payload.line}
            highlightEndLine={payload.endLine}
            wrapLines={wrapLines}
          />
        )}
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
            {copiedText ? (isZh ? "已复制" : "Copied") : isZh ? "复制" : "Copy"}
          </button>
        </div>
        {viewMode === "parsed" ? (
          <iframe
            srcDoc={payload.text || ""}
            sandbox=""
            title={payload.name}
            className="h-full w-full flex-1 border-0 bg-white"
          />
        ) : (
          <CodeLinesView
            text={payload.text || ""}
            highlightLine={payload.line}
            highlightEndLine={payload.endLine}
            wrapLines={wrapLines}
          />
        )}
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
              {copiedText ? (isZh ? "已复制" : "Copied") : isZh ? "复制" : "Copy"}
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
        <CodeLinesView
          text={payload.text || ""}
          highlightLine={payload.line}
          highlightEndLine={payload.endLine}
          wrapLines={wrapLines}
        />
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
          <div className="mt-3 flex flex-wrap items-center gap-2">
            <button
              type="button"
              onClick={() => void openPathWithSystem(workspaceRoot, payload.absolutePath)}
              className="inline-flex items-center gap-1.5 rounded-lg bg-[var(--accent)] px-3 py-1.5 text-[12px] font-medium text-white transition hover:opacity-90"
            >
              <ExternalLink className="h-3.5 w-3.5" />
              {isZh ? "用系统默认应用打开" : "Open with Default App"}
            </button>
            <button
              type="button"
              onClick={() => void revealPathInFolder(workspaceRoot, payload.absolutePath)}
              className="inline-flex items-center gap-1.5 rounded-lg border border-[var(--border-subtle)] bg-[var(--bg-elevated)] px-3 py-1.5 text-[12px] text-[var(--text-secondary)] transition hover:bg-[var(--bg-hover)] hover:text-[var(--text-primary)]"
            >
              <FolderOpen className="h-3.5 w-3.5" />
              {isZh ? "在访达中显示" : "Reveal in Finder"}
            </button>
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
