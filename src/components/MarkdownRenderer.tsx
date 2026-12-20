import React, { useState } from "react";
import ReactMarkdown from "react-markdown";
import remarkGfm from "remark-gfm";
import { Check, Copy, FileCode2, Info, Lightbulb, AlertTriangle, ShieldAlert } from "lucide-react";
import { openExternalUrl } from "../services/desktopBridge";
import { useAppStore, useI18n } from "../store/useAppStore";

interface MarkdownRendererProps {
  content: string;
  className?: string;
}

function CodeBlock({
  className,
  children,
}: {
  className?: string;
  children: React.ReactNode;
}) {
  const t = useI18n();
  const [copied, setCopied] = useState(false);
  const match = /language-([\w-]+)/.exec(className || "");
  const lang = match?.[1] || "text";
  const raw = String(children ?? "").replace(/\n$/, "");

  const handleCopy = async () => {
    try {
      await navigator.clipboard.writeText(raw);
      setCopied(true);
      setTimeout(() => setCopied(false), 1600);
    } catch {
      // Ignore clipboard failures in restricted contexts
    }
  };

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
          <span>{copied ? t.common.copied : t.common.copy}</span>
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
  // Block dangerous script/data schemes while explicitly preserving `file://`, `https://`, `http://`, `mailto:`, `#`, and relative paths
  if (/^(javascript|vbscript|data):/i.test(trimmed)) return "";
  if (/^(https?:|file:|mailto:|#|\/|\.)/i.test(trimmed)) return trimmed;
  if (!/^[a-zA-Z][a-zA-Z0-9+.-]*:/.test(trimmed)) return trimmed;
  return "";
}

export const MarkdownRenderer: React.FC<MarkdownRendererProps> = ({
  content,
  className = "",
}) => {
  const t = useI18n();
  const openFileInPane = useAppStore((s) => s.openFileInPane);
  const workspacePath = useAppStore((s) => s.workspace.path);

  const handleLinkClick = async (
    e: React.MouseEvent<HTMLAnchorElement>,
    href?: string
  ) => {
    e.preventDefault();
    if (!href) return;
    if (href.startsWith("#")) return;
    if (href.startsWith("http://") || href.startsWith("https://")) {
      await openExternalUrl(href);
      return;
    }
    if (href.startsWith("mailto:")) {
      await openExternalUrl(href);
      return;
    }
    if (href.startsWith("file://") || !/^[a-zA-Z][a-zA-Z0-9+.-]*:/.test(href)) {
      const rawPath = href.replace(/^file:\/\//, "").split("#")[0];
      let cleaned = rawPath;
      try {
        cleaned = decodeURIComponent(rawPath);
      } catch {
        // Keep rawPath if percent-encoding is malformed
      }
      const normRoot = workspacePath.replace(/\/+$/, "");
      if (normRoot && (cleaned === normRoot || cleaned.startsWith(`${normRoot}/`))) {
        cleaned = cleaned.slice(normRoot.length).replace(/^\/+/, "");
      }
      if (cleaned) {
        await openFileInPane(cleaned);
      }
    }
  };

  return (
    <div className={`zero-markdown min-w-0 max-w-full break-words [overflow-wrap:anywhere] ${className}`}>
      <ReactMarkdown
        remarkPlugins={[remarkGfm]}
        urlTransform={safeUrlTransform}
        components={{
          pre({ children }) {
            return <>{children}</>;
          },
          table({ children }) {
            return (
              <div className="my-3.5 max-w-full overflow-x-auto rounded-lg border border-[var(--border-subtle)]">
                <table>{children}</table>
              </div>
            );
          },
          code({ className: codeClass, children, ...props }) {
            const isBlock = Boolean(codeClass) || String(children ?? "").includes("\n");
            if (isBlock) {
              return <CodeBlock className={codeClass}>{children}</CodeBlock>;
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
                      child.type === "p" &&
                      child.props.children
                    ) {
                      const inner = child.props.children;
                      if (typeof inner === "string") {
                        strippedFirst = true;
                        const cleaned = inner.replace(
                          /^\[!(NOTE|TIP|IMPORTANT|WARNING|CAUTION)\]\s*/,
                          ""
                        );
                        return cleaned ? <p>{cleaned}</p> : null;
                      }
                      if (Array.isArray(inner) && typeof inner[0] === "string") {
                        strippedFirst = true;
                        const first = inner[0].replace(
                          /^\[!(NOTE|TIP|IMPORTANT|WARNING|CAUTION)\]\s*/,
                          ""
                        );
                        const rest = first ? [first, ...inner.slice(1)] : inner.slice(1);
                        return rest.length > 0 ? <p>{rest}</p> : null;
                      }
                    }
                    return child;
                  })}
                </div>
              </div>
            );
          },
          a({ href, children, ...props }) {
            const isFile = href?.startsWith("file://");
            return (
              <a
                href={href}
                target={isFile ? undefined : "_blank"}
                rel={isFile ? undefined : "noopener noreferrer"}
                onClick={(e) => handleLinkClick(e, href)}
                className={
                  isFile
                    ? "inline-flex max-w-full items-center gap-1 break-all rounded bg-[var(--bg-subtle)] px-1.5 py-0.5 font-mono text-[12px] text-[var(--accent-text)] hover:bg-[var(--bg-active)]"
                    : "break-words [overflow-wrap:anywhere]"
                }
                {...props}
              >
                {isFile && <FileCode2 className="h-3 w-3 shrink-0" />}
                {children}
              </a>
            );
          },
        }}
      >
        {content}
      </ReactMarkdown>
    </div>
  );
};
