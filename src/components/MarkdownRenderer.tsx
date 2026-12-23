import { useCopyText } from "./useCopyText";
import React, { useCallback, useEffect, useMemo, useState } from "react";
import ReactMarkdown, { type Components } from "react-markdown";
import remarkGfm from "remark-gfm";
import {
  AlertTriangle,
  Check,
  Copy,
  File,
  FileArchive,
  FileCode2,
  FileJson,
  FileSpreadsheet,
  FileText,
  Film,
  Image as ImageIcon,
  Info,
  Lightbulb,
  Music,
  Presentation,
  ShieldAlert,
} from "lucide-react";
import { openExternalUrl, previewWorkspaceFile } from "../services/desktopBridge";
import { TRANSLATIONS, type Locale } from "../i18n/translations";
import { useAppStore } from "../store/useAppStore";
import { HistoryFileChecks, useHistoryFileIssue } from "../store/useSessionFiles";
import { canResolveReference } from "../store/historyReferences";
import { normalizeArtifactPath } from "../store/sessionArtifacts";
import {
  formatCompactFileLabel,
  parseFilePathRef,
  relativeToDocument,
  splitTextWithFilePaths,
  type DetectedFileCategory,
  type DetectedFilePath,
} from "../utils/filePathDetector";

const REMARK_PLUGINS = [remarkGfm];
const InsideLink = React.createContext(false);
type FileHistory = React.ContextType<typeof HistoryFileChecks>;
type OpenFile = (file: DetectedFilePath, history: FileHistory) => void;

interface MarkdownRendererProps {
  content: string;
  className?: string;
  workspacePath?: string;
  /** Directory of the Markdown document, for resolving links and images. */
  baseDir?: string;
}

function getCategoryIcon(category: DetectedFileCategory) {
  switch (category) {
    case "image":
      return ImageIcon;
    case "spreadsheet":
      return FileSpreadsheet;
    case "data":
      return FileJson;
    case "archive":
      return FileArchive;
    case "audio":
      return Music;
    case "video":
      return Film;
    case "presentation":
      return Presentation;
    case "pdf":
    case "document":
    case "markdown":
      return FileText;
    case "code":
      return FileCode2;
    default:
      return File;
  }
}

function FileChip({
  file,
  displayText,
  onOpen,
}: {
  file: DetectedFilePath;
  displayText?: string;
  onOpen: OpenFile;
}) {
  // A filename used as a Markdown link label belongs to its destination.
  // Never insert a competing button that opens the label in the workspace root.
  const issue = useHistoryFileIssue(file.path);
  const history = React.useContext(HistoryFileChecks);
  if (React.useContext(InsideLink)) return <>{displayText || file.raw}</>;
  if (issue?.reason === "missing" && !/[\\/]/.test(file.path)) {
    return displayText ? <code>{displayText}</code> : <>{file.raw}</>;
  }
  const Icon = getCategoryIcon(file.category);
  const label = displayText || formatCompactFileLabel(file);
  const fullTitle =
    file.line !== undefined
      ? `${file.path}:${file.line}${file.endLine ? `-${file.endLine}` : ""}`
      : file.path;

  return (
    <button
      type="button"
      onClick={(e) => {
        e.preventDefault();
        e.stopPropagation();
        onOpen(file, history);
      }}
      title={issue ? [fullTitle, issue.label].join(" · ") : fullTitle}
      className="mx-0.5 inline-flex max-w-full cursor-pointer items-center gap-1 rounded-md border border-[var(--border-subtle)] bg-[var(--bg-subtle)]/90 px-1.5 py-[1px] align-baseline font-mono text-[12px] leading-[1.35] text-[var(--accent-text)] transition hover:border-[var(--border-focus)] hover:bg-[var(--bg-active)]"
    >
      {issue ? (
        <AlertTriangle className="h-3 w-3 shrink-0 text-amber-500" aria-label={issue.label} />
      ) : (
        <Icon className="h-3 w-3 shrink-0 opacity-85" />
      )}
      <span className="truncate">{label}</span>
    </button>
  );
}

/**
 * Renders markdown `![alt](src)`: external HTTP(S)/data images render directly,
 * while local file paths load through Electron IPC and open a preview tab.
 */
const MarkdownImage: React.FC<{
  src?: string;
  alt?: string;
  workspacePath: string;
  baseDir?: string;
  onPreview: OpenFile;
}> = ({ src, alt, workspacePath, baseDir, onPreview }) => {
  const insideLink = React.useContext(InsideLink);
  const [dataSrc, setDataSrc] = useState<string | null>(null);
  const [failed, setFailed] = useState(false);

  const isRemoteOrData = Boolean(src && /^(https?:|data:|blob:)/i.test(src.trim()));
  const localRef = useMemo(
    () => (src && !isRemoteOrData ? parseFilePathRef(src, { markdownLink: true }) : null),
    [src, isRemoteOrData]
  );
  const history = React.useContext(HistoryFileChecks);
  const imagePath = localRef && !baseDir && history && canResolveReference(localRef.path)
    ? history.files?.get(normalizeArtifactPath(localRef.path, history.root))?.resolvedPath
    : undefined;

  useEffect(() => {
    if (!localRef) return;
    let cancelled = false;
    setDataSrc(null);
    setFailed(false);

    void previewWorkspaceFile(workspacePath, imagePath || relativeToDocument(localRef.path, baseDir))
      .then((res) => {
        if (cancelled) return;
        if ((res.kind === "image" || res.kind === "svg") && res.base64) {
          setDataSrc(`data:${res.mimeType};base64,${res.base64}`);
        } else {
          setFailed(true);
        }
      })
      .catch(() => {
        if (!cancelled) setFailed(true);
      });

    return () => {
      cancelled = true;
    };
  }, [localRef, workspacePath, baseDir, imagePath]);

  if (!src) return <>{alt}</>;

  if (isRemoteOrData) {
    return (
      <img
        src={src}
        alt={alt || ""}
        className="my-2 max-h-[360px] max-w-full rounded-xl border border-[var(--border-subtle)] object-contain"
      />
    );
  }

  if (localRef && dataSrc && !failed) {
    const image = (
      <img
        src={dataSrc}
        alt={alt || localRef.path}
        onError={() => setFailed(true)}
        className="max-h-[340px] max-w-full object-contain"
      />
    );
    if (insideLink) return image;
    return (
      <span className="my-2 inline-block max-w-full">
        <button
          type="button"
          onClick={() => onPreview(localRef, history)}
          title={localRef.path}
          className="group relative block max-w-full overflow-hidden rounded-xl border border-[var(--border-subtle)] bg-[var(--bg-surface)] text-left transition hover:border-[var(--border-focus)]"
        >
          {image}
          <span className="flex items-center gap-1.5 border-t border-[var(--border-subtle)] bg-[var(--bg-surface)]/95 px-2.5 py-1 font-mono text-[11px] text-[var(--text-muted)] group-hover:text-[var(--accent-text)]">
            <ImageIcon className="h-3 w-3 shrink-0" />
            <span className="truncate">{alt || formatCompactFileLabel(localRef)}</span>
          </span>
        </button>
      </span>
    );
  }

  if (localRef) {
    return <FileChip file={localRef} displayText={alt || undefined} onOpen={onPreview} />;
  }

  return <>{alt}</>;
};

function CodeBlock({
  className,
  children,
  locale,
}: {
  className?: string;
  children: React.ReactNode;
  locale: Locale;
}) {
  const t = TRANSLATIONS[locale];
  const match = /language-([\w-]+)/.exec(className || "");
  const lang = match?.[1] || "text";
  const raw = String(children ?? "").replace(/\n$/, "");

  const { copy: handleCopy, copied, failed } = useCopyText(raw);

  return (
    <div className="my-3 max-w-full overflow-hidden rounded-xl border border-[var(--border-subtle)] bg-[var(--bg-app)]">
      <div className="flex items-center justify-between border-b border-[var(--border-subtle)] bg-[var(--bg-subtle)]/70 px-3 py-1.5 text-[11px] text-[var(--text-muted)]">
        <span className="font-mono uppercase tracking-wider">{lang}</span>
        <button
          type="button"
          onClick={handleCopy}
          className="inline-flex items-center gap-1 rounded px-1.5 py-0.5 text-[var(--text-secondary)] transition hover:bg-[var(--bg-hover)] hover:text-[var(--text-primary)]"
        >
          {copied ? <Check className="h-3 w-3 text-emerald-400" /> : <Copy className="h-3 w-3" />}
          <span aria-live="polite">{failed ? t.common.copyFailed : copied ? t.common.copied : t.common.copy}</span>
        </button>
      </div>
      <pre className="max-w-full overflow-x-auto p-3.5 text-[12.5px] leading-relaxed text-[var(--text-primary)]">
        <code className="font-mono">{raw}</code>
      </pre>
    </div>
  );
}

function extractAlertType(children: React.ReactNode): {
  type: "NOTE" | "TIP" | "IMPORTANT" | "WARNING" | "CAUTION" | null;
} {
  const text = React.Children.toArray(children)
    .map((child) => {
      if (typeof child === "string") return child;
      if (React.isValidElement<{ children?: React.ReactNode }>(child)) {
        const inner = child.props.children;
        if (typeof inner === "string") return inner;
        if (Array.isArray(inner) && typeof inner[0] === "string") return inner[0];
      }
      return "";
    })
    .join(" ")
    .trim();

  const match = text.match(/^\[!(NOTE|TIP|IMPORTANT|WARNING|CAUTION)\]/);
  if (!match) return { type: null };
  return { type: match[1] as "NOTE" | "TIP" | "IMPORTANT" | "WARNING" | "CAUTION" };
}

const ALERT_STYLES = {
  NOTE: {
    border: "border-l-blue-500 dark:border-l-blue-400",
    bg: "bg-blue-500/[0.07]",
    icon: Info,
    label: "Note",
    color: "text-blue-600 dark:text-blue-400",
  },
  TIP: {
    border: "border-l-emerald-500 dark:border-l-emerald-400",
    bg: "bg-emerald-500/[0.07]",
    icon: Lightbulb,
    label: "Tip",
    color: "text-emerald-600 dark:text-emerald-400",
  },
  IMPORTANT: {
    border: "border-l-indigo-500 dark:border-l-indigo-400",
    bg: "bg-indigo-500/[0.08]",
    icon: Info,
    label: "Important",
    color: "text-indigo-600 dark:text-indigo-400",
  },
  WARNING: {
    border: "border-l-amber-500 dark:border-l-amber-400",
    bg: "bg-amber-500/[0.08]",
    icon: AlertTriangle,
    label: "Warning",
    color: "text-amber-600 dark:text-amber-400",
  },
  CAUTION: {
    border: "border-l-rose-500 dark:border-l-rose-400",
    bg: "bg-rose-500/[0.08]",
    icon: ShieldAlert,
    label: "Caution",
    color: "text-rose-600 dark:text-rose-400",
  },
} as const;

function safeUrlTransform(url: string): string {
  const trimmed = url.trim();
  if (!trimmed) return "";
  // Block dangerous script/data schemes while explicitly preserving `file://`, `https://`, `http://`, `mailto:`, `#`, and relative/local paths
  if (/^(javascript|vbscript|data):/i.test(trimmed)) return "";
  if (/^(https?:|file:|mailto:|#|\/|\.|~|[A-Za-z]:(?:[\\/]|%5c))/i.test(trimmed)) return trimmed;
  if (!/^[a-zA-Z][a-zA-Z0-9+.-]*:/.test(trimmed)) return trimmed;
  // A bare filename followed by a source location can resemble a URL scheme.
  return parseFilePathRef(trimmed, { markdownLink: true })?.line ? trimmed : "";
}

export const MarkdownRenderer: React.FC<MarkdownRendererProps> = React.memo((props) => {
  const locale = useAppStore((s) => s.locale);
  const workspacePath = useAppStore((s) => props.workspacePath ||
    s.conversations.find((c) => c.id === s.activeConversationId)?.workspacePath || s.workspace.path);
  return <MarkdownContent {...props} locale={locale} workspacePath={workspacePath} />;
});

// ChatStage already supplies the language and workspace for the whole timeline.
// Only link/image leaves need history updates; never reparse old Markdown on a file check.
export const MarkdownContent: React.FC<MarkdownRendererProps & { locale: Locale; workspacePath: string }> = React.memo(
  ({ content, className = "", workspacePath: activeWorkspacePath, baseDir, locale }) => {
    const t = TRANSLATIONS[locale];

    const handleOpenDetectedFile = useCallback(
      async (file: DetectedFilePath, history: FileHistory) => {
        let path = relativeToDocument(file.path, baseDir);
        let matchingPaths: string[] | undefined;
        if (!baseDir && history?.root === activeWorkspacePath && canResolveReference(file.path)) {
          const conversation = useAppStore.getState().activeConversationId;
          const ref = await history.resolve(file.path);
          if (useAppStore.getState().activeConversationId !== conversation) return;
          if (ref?.artifactId) {
            useAppStore.getState().openArtifact(ref.artifactId);
            return;
          }
          if (ref?.resolvedPath) path = ref.resolvedPath;
          matchingPaths = ref?.choices;
        }
        useAppStore.getState().openFilePreview({
          path,
          matchingPaths,
          line: file.line,
          endLine: file.endLine,
          workspacePath: activeWorkspacePath,
        });
      },
      [activeWorkspacePath, baseDir]
    );

    const renderTextWithFileChips = useCallback(
      (children: React.ReactNode): React.ReactNode => {
        return React.Children.map(children, (child, childIdx) => {
          if (typeof child !== "string") return child;
          const segments = splitTextWithFilePaths(child);
          if (segments.length === 1 && segments[0].type === "text") {
            return child;
          }
          return (
            <React.Fragment key={childIdx}>
              {segments.map((seg, segIdx) =>
                seg.type === "text" ? (
                  <React.Fragment key={segIdx}>{seg.value}</React.Fragment>
                ) : (
                  <FileChip
                    key={segIdx}
                    file={seg.file}
                    onOpen={handleOpenDetectedFile}
                  />
                )
              )}
            </React.Fragment>
          );
        });
      },
      [handleOpenDetectedFile]
    );

    const handleLinkClick = useCallback(
      (e: React.MouseEvent<HTMLAnchorElement>, href: string, file: DetectedFilePath | null, history: FileHistory) => {
        e.preventDefault();
        if (file) handleOpenDetectedFile(file, history);
        else if (/^(https?:\/\/|mailto:)/i.test(href)) void openExternalUrl(href);
      },
      [handleOpenDetectedFile]
    );

    const components = useMemo<Components>(
      () => ({
        pre({ children }) {
          return <>{children}</>;
        },
        p({ children }) {
          return <p>{renderTextWithFileChips(children)}</p>;
        },
        li({ children }) {
          return <li>{renderTextWithFileChips(children)}</li>;
        },
        td({ children, node: _node, ...props }) {
          return <td {...props}>{renderTextWithFileChips(children)}</td>;
        },
        th({ children, node: _node, ...props }) {
          return <th {...props}>{renderTextWithFileChips(children)}</th>;
        },
        strong({ children }) {
          return <strong>{renderTextWithFileChips(children)}</strong>;
        },
        em({ children }) {
          return <em>{renderTextWithFileChips(children)}</em>;
        },
        del({ children }) {
          return <del>{renderTextWithFileChips(children)}</del>;
        },
        table({ children }) {
          return (
            <div className="my-3.5 max-w-full overflow-x-auto rounded-lg border border-[var(--border-subtle)]">
              <table>{children}</table>
            </div>
          );
        },
        img({ src, alt }) {
          return (
            <MarkdownImage
              key={JSON.stringify([activeWorkspacePath, baseDir, src])}
              src={src}
              alt={alt}
              workspacePath={activeWorkspacePath}
              baseDir={baseDir}
              onPreview={handleOpenDetectedFile}
            />
          );
        },
        code({ className: codeClass, children, node: _node, ...props }) {
          const rawText = String(children ?? "");
          const isBlock = Boolean(codeClass) || rawText.includes("\n");
          if (isBlock) {
            return <CodeBlock className={codeClass} locale={locale}>{children}</CodeBlock>;
          }
          const detected = parseFilePathRef(rawText, { allowBareFilename: true });
          if (detected) {
            return (
              <FileChip
                file={detected}
                displayText={rawText.trim()}
                onOpen={handleOpenDetectedFile}
              />
            );
          }
          return (
            <code className={codeClass} {...props}>
              {children}
            </code>
          );
        },
        blockquote({ children }) {
          const { type } = extractAlertType(children);
          if (!type) {
            return <blockquote>{children}</blockquote>;
          }
          const cfg = ALERT_STYLES[type];
          const Icon = cfg.icon;
          let strippedFirst = false;
          return (
            <div
              className={`my-3 rounded-r-lg border-l-2 ${cfg.border} ${cfg.bg} px-3.5 py-2.5 text-[13px]`}
            >
              <div className={`mb-1 flex items-center gap-1.5 text-xs font-semibold ${cfg.color}`}>
                <Icon className="h-3.5 w-3.5" />
                <span>{t.markdown.alerts[type]}</span>
              </div>
              <div className="text-[var(--text-secondary)] [&>p]:my-0.5">
                {React.Children.map(children, (child) => {
                  if (
                    !strippedFirst &&
                    React.isValidElement<{ children?: React.ReactNode }>(child) &&
                    child.props.children
                  ) {
                    const inner = child.props.children;
                    if (typeof inner === "string") {
                      strippedFirst = true;
                      const cleaned = inner.replace(
                        /^\[!(NOTE|TIP|IMPORTANT|WARNING|CAUTION)\]\s*/,
                        ""
                      );
                      return cleaned ? <p>{renderTextWithFileChips(cleaned)}</p> : null;
                    }
                    if (Array.isArray(inner) && typeof inner[0] === "string") {
                      strippedFirst = true;
                      const first = inner[0].replace(
                        /^\[!(NOTE|TIP|IMPORTANT|WARNING|CAUTION)\]\s*/,
                        ""
                      );
                      const rest = first ? [first, ...inner.slice(1)] : inner.slice(1);
                      return rest.length > 0 ? <p>{renderTextWithFileChips(rest)}</p> : null;
                    }
                  }
                  return child;
                })}
              </div>
            </div>
          );
        },
        a({ href, children, node: _node, ...props }) {
          const isExternal = Boolean(href && /^(https?:|mailto:)/i.test(href));
          const detectedFile =
            !isExternal && href ? parseFilePathRef(href, { markdownLink: true }) : null;
          const issue = useHistoryFileIssue(detectedFile?.path);
          const history = React.useContext(HistoryFileChecks);
          const label = <InsideLink.Provider value={true}>{children}</InsideLink.Provider>;
          if (!href || (!isExternal && !detectedFile)) return label;
          const isFile = Boolean(detectedFile);
          const FileIcon = detectedFile ? getCategoryIcon(detectedFile.category) : FileCode2;

          return (
            <a
              href={href}
              target={isFile ? undefined : "_blank"}
              rel={isFile ? undefined : "noopener noreferrer"}
              onClick={(e) => handleLinkClick(e, href, detectedFile, history)}
              title={issue ? [detectedFile?.path, issue.label].join(" · ") : detectedFile?.path || href}
              className={
                isFile
                  ? "mx-0.5 inline-flex max-w-full items-center gap-1 break-all rounded-md border border-[var(--border-subtle)] bg-[var(--bg-subtle)]/90 px-1.5 py-[1px] font-mono text-[12px] text-[var(--accent-text)] no-underline transition hover:border-[var(--border-focus)] hover:bg-[var(--bg-active)]"
                  : "break-words [overflow-wrap:anywhere]"
              }
              {...props}
            >
              {issue ? (
                <AlertTriangle className="h-3 w-3 shrink-0 text-amber-500" aria-label={issue.label} />
              ) : isFile && <FileIcon className="h-3 w-3 shrink-0 opacity-85" />}
              {label}
            </a>
          );
        },
      }),
      [
        activeWorkspacePath,
        baseDir,
        handleLinkClick,
        handleOpenDetectedFile,
        locale,
        renderTextWithFileChips,
        t.markdown.alerts,
      ]
    );

    return (
      <div
        className={`zero-markdown min-w-0 max-w-full break-words [overflow-wrap:anywhere] ${className}`}
      >
        <ReactMarkdown
          remarkPlugins={REMARK_PLUGINS}
          urlTransform={safeUrlTransform}
          components={components}
        >
          {content}
        </ReactMarkdown>
      </div>
    );
  }
);
