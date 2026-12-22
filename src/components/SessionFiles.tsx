import { useCopyText } from "./useCopyText";
import { useState } from "react";
import {
  AlertCircle,
  ArrowLeft,
  Search,
  Check,
  CheckCircle2,
  ChevronRight,
  Code2,
  Copy,
  FileArchive,
  FileCode2,
  FileJson,
  FileSpreadsheet,
  FileText,
  Film,
  Image as ImageIcon,
  Music,
  Package,
  Presentation,
  RefreshCw,
} from "lucide-react";
import {
  fileIssueLabel,
  useSessionFiles,
  useCurrentSessionFiles,
  type SessionFile,
  type UnavailableFile,
} from "../store/useSessionFiles";
import { useAppStore, useI18n } from "../store/useAppStore";
import { MarkdownRenderer } from "./MarkdownRenderer";
import type { ArtifactDocument } from "../types/agent";

const icons = {
  image: ImageIcon,
  video: Film,
  audio: Music,
  spreadsheet: FileSpreadsheet,
  data: FileJson,
  code: FileCode2,
  archive: FileArchive,
  presentation: Presentation,
  text: FileText,
  markdown: FileText,
  pdf: FileText,
  document: FileText,
};

function fileGroup(item: SessionFile) {
  if (["image", "audio", "video"].includes(item.category)) return "media";
  if (["spreadsheet", "data", "archive"].includes(item.category)) return "data";
  return item.category === "code" ? "code" : "docs";
}

type Files = ReturnType<typeof useSessionFiles>;

function BackToArtifacts() {
  const zh = useAppStore((s) => s.locale === "zh-CN");
  const open = useAppStore((s) => s.openArtifact);
  return (
    <button
      type="button"
      onClick={() => open(null)}
      aria-label={zh ? "返回产物列表" : "Back to artifacts"}
      className="inline-flex items-center gap-1 rounded-md px-2 py-1 text-[12px] text-[var(--text-secondary)] hover:bg-[var(--bg-hover)]"
    >
      <ArrowLeft size={14} />
      {zh ? "会话产物" : "Artifacts"}
    </button>
  );
}

function ArtifactDocumentView({ doc, root }: { doc: ArtifactDocument; root: string }) {
  const i18n = useI18n();
  const t = i18n.sidePane.artifacts;
  const zh = useAppStore((s) => s.locale === "zh-CN");
  const approve = useAppStore((s) => s.approveArtifactFeedback);
  const [raw, setRaw] = useState(doc.kind === "code");
  // A saved reply often starts with its own Markdown heading.
  const firstLine = doc.content.split("\n", 1)[0].trim();
  const repeatedTitle = /^#{1,6}\s+/.test(firstLine) && firstLine.replace(/^#{1,6}\s+/, "") === doc.title;
  const { copy: handleCopy, copied, failed } = useCopyText(doc.content);
  return (
    <section aria-label={zh ? "产物详情" : "Artifact details"} className="flex h-full min-w-0 flex-col">
      <div className="flex shrink-0 items-center gap-2 border-b border-[var(--border-subtle)] px-3 py-2 text-[var(--text-secondary)]">
        <BackToArtifacts />
        <span className="flex-1" />
        <button
          type="button"
          title={raw ? t.renderedPreview : t.rawMarkdown}
          onClick={() => setRaw((v) => !v)}
          className="rounded p-1 hover:bg-[var(--bg-hover)]"
        >
          {raw ? <FileText size={15} /> : <Code2 size={15} />}
        </button>
        <button
          type="button"
          title={doc.kind === "code" ? i18n.common.copy : t.copyMarkdown}
          onClick={handleCopy}
          className="rounded p-1 hover:bg-[var(--bg-hover)]"
        >
          {copied ? <Check size={15} /> : <Copy size={15} />}
        </button>
      </div>
      <div className="min-h-0 flex-1 overflow-auto px-5 py-5">
        <article className="mx-auto max-w-3xl">
          <div className="mb-5 border-b border-[var(--border-subtle)] pb-4">
            <div className="mb-1 flex items-center gap-1.5 text-[11px] text-[var(--text-muted)]">
              <Package size={13} />
              {doc.id.startsWith("reply:")
                ? zh
                  ? "已保存的回复"
                  : "Saved reply"
                : i18n.timeline.artifactKinds[doc.kind]}
              {doc.sourceLabel && <span className="truncate">· {doc.sourceLabel}</span>}
            </div>
            {(raw || (!repeatedTitle && doc.content.trim() !== doc.title)) && (
              <h2 className="break-words text-[17px] font-semibold leading-snug">{doc.title}</h2>
            )}
            {doc.summary && (
              <p className="mt-1.5 whitespace-pre-wrap break-words text-[12px] leading-relaxed text-[var(--text-secondary)]">
                {doc.summary}
              </p>
            )}
          </div>
          {failed && (
            <p role="alert">{zh ? "复制失败，请检查剪贴板权限。" : "Check clipboard permissions."}</p>
          )}
          {doc.requestFeedback && (
            <div className="mb-2 flex items-center justify-between gap-2 rounded-lg bg-[var(--bg-subtle)] p-2 text-[12px]">
              <span>{doc.feedbackStatus === "approved" ? t.planApproved : t.reviewBeforeExec}</span>
              {doc.feedbackStatus === "approved" ? (
                <span className="inline-flex items-center gap-1 text-emerald-500">
                  <CheckCircle2 size={14} />
                  {t.approved}
                </span>
              ) : (
                <button
                  type="button"
                  onClick={() => approve(doc.id)}
                  className="rounded-lg bg-[var(--accent)] px-2.5 py-1 text-[var(--accent-fg)]"
                >
                  {t.proceed}
                </button>
              )}
            </div>
          )}
          {raw ? (
            <pre className="whitespace-pre-wrap break-words rounded-lg bg-[var(--bg-subtle)] p-3 font-mono text-[12px] leading-relaxed">
              {doc.content}
            </pre>
          ) : (
            <MarkdownRenderer content={doc.content} workspacePath={root} />
          )}
        </article>
      </div>
    </section>
  );
}

function RefreshFiles({ files }: { files: Files }) {
  const zh = useAppStore((s) => s.locale === "zh-CN");
  return (
    <button
      type="button"
      title={zh ? "重新检查文件" : "Recheck files"}
      onClick={files.refresh}
      className="shrink-0 rounded-md p-1.5 text-[var(--text-muted)] hover:bg-[var(--bg-hover)] hover:text-[var(--text-primary)]"
    >
      <RefreshCw size={13} className={files.checking ? "animate-spin" : ""} />
    </button>
  );
}

function FileRow({
  item,
  root,
  compact = false,
}: {
  item: SessionFile | UnavailableFile;
  root: string;
  compact?: boolean;
}) {
  const zh = useAppStore((s) => s.locale === "zh-CN");
  const openPreview = useAppStore((s) => s.openFilePreview);
  const openArtifact = useAppStore((s) => s.openArtifact);
  const doc = useAppStore((s) => (item.artifactId ? s.artifacts[item.artifactId] : undefined));
  const t = useI18n();
  const Icon = icons[item.category] || FileText;
  const missing = "reason" in item;
  const source = {
    created: zh ? "新建" : "Created",
    edited: zh ? "修改" : "Edited",
    screenshot: zh ? "截图" : "Screenshot",
    document: doc?.id.startsWith("reply:")
      ? zh
        ? "回复"
        : "Reply"
      : doc
        ? t.timeline.artifactKinds[doc.kind]
        : zh
          ? "文档"
          : "Doc",
    output: item.attachment ? (zh ? "附件" : "Attachment") : zh ? "引用" : "Reference",
  };
  const badge = missing
    ? item.matchingPaths ? (zh ? "选择同名文件" : "Choose matching file") : fileIssueLabel(item.reason, zh)
    : source[item.source];
  const path =
    item.filePath !== item.name && item.filePath
      ? item.filePath.slice(0, item.filePath.lastIndexOf("/") + 1)
      : "";
  const caption = [item.sourceLabel, path, !compact && doc?.summary].filter(Boolean).join(" · ");
  return (
    <button
      type="button"
      title={item.filePath || item.name}
      onClick={() =>
        item.filePath
          ? openPreview({ path: item.filePath, workspacePath: root, matchingPaths: missing ? item.matchingPaths : undefined })
          : openArtifact(item.artifactId)
      }
      className={
        "group flex w-full min-w-0 items-center rounded-lg text-left hover:bg-[var(--bg-hover)] " +
        (compact ? "gap-1.5 px-1.5 py-1.5" : "gap-2.5 px-2.5 py-2")
      }
    >
      {missing ? (
        <AlertCircle size={15} className="shrink-0 text-amber-500" />
      ) : (
        <Icon size={compact ? 14 : 16} className="shrink-0 text-[var(--text-muted)]" />
      )}
      <span className="min-w-0 flex-1">
        <span
          className={
            "block truncate font-medium text-[var(--text-primary)] " +
            (compact ? "text-[11.5px]" : "text-[12.5px]")
          }
        >
          {item.name}
        </span>
        {caption && (
          <span className="block truncate text-[10.5px] text-[var(--text-muted)]">{caption}</span>
        )}
      </span>
      <span className="shrink-0 rounded bg-[var(--bg-subtle)] px-1 py-0.5 text-[10px] text-[var(--text-secondary)]">
        {badge}
      </span>
      {!compact && <ChevronRight size={13} className="shrink-0 text-[var(--text-muted)]" />}
    </button>
  );
}

export function SessionArtifactCard({ files }: { files: Files }) {
  const zh = useAppStore((s) => s.locale === "zh-CN");
  const open = useAppStore((s) => s.openArtifact);
  const title = zh ? "会话产物" : "Session artifacts";
  const { ready, root, checking, unavailable } = files;
  const showList = () => open(null);
  const limit = 5;
  return (
    <section aria-label={title} className="border-b border-[var(--border-subtle)] px-2 py-1.5">
      <div className="flex items-center gap-0.5">
        <button
          type="button"
          onClick={showList}
          className="flex min-w-0 flex-1 items-center gap-1.5 rounded-md px-1 py-1 font-medium hover:bg-[var(--bg-hover)]"
        >
          <Package size={13} className="shrink-0 text-[var(--text-muted)]" />
          <span className="truncate">{title}</span>
          <span className="ml-auto tabular-nums text-[var(--text-muted)]">{ready.length}</span>
          <ChevronRight size={12} className="shrink-0 text-[var(--text-muted)]" />
        </button>
        <RefreshFiles files={files} />
      </div>
      {ready.slice(0, limit).map((item) => (
        <FileRow key={item.id} root={root} item={item} compact />
      ))}
      {!ready.length && (
        <div className="px-1.5 py-1 text-[10.5px] text-[var(--text-muted)]">
          {checking
            ? zh
              ? "正在检查文件…"
              : "Checking files…"
            : zh
              ? "暂无会话产物"
              : "No session artifacts"}
        </div>
      )}
      {ready.length > limit && (
        <button
          type="button"
          onClick={showList}
          className="w-full rounded-md px-1.5 py-1 text-left text-[11px] text-[var(--text-secondary)] hover:bg-[var(--bg-hover)]"
        >
          {zh ? "查看全部" : "View all"} ({ready.length})
        </button>
      )}
      {!!unavailable.length && (
        <button
          type="button"
          onClick={showList}
          className="w-full rounded-md px-1.5 py-1 text-left text-[10.5px] text-[var(--text-muted)] hover:bg-[var(--bg-hover)]"
        >
          {zh ? "不可用的文件引用" : "Unavailable references"} ({unavailable.length})
        </button>
      )}
    </section>
  );
}

// Preview includes user attachments. The artifact list uses the same checked
// files as the activity card and does not add input attachments.
export function PreviewSessionFiles() {
  const files = useSessionFiles(true);
  return <FileIndex files={files} preview />;
}

function FileIndex({ files, preview = false }: { files: Files; preview?: boolean }) {
  const zh = useAppStore((s) => s.locale === "zh-CN");
  const t = useI18n();
  const { root, ready, unavailable, checking } = files;
  const [filter, setFilter] = useState("all");
  const [query, setQuery] = useState("");
  const groups = [
    ["all", zh ? "全部" : "All"],
    ["media", zh ? "图片和媒体" : "Media"],
    ["docs", zh ? "文档" : "Docs"],
    ["data", zh ? "数据" : "Data"],
    ["code", zh ? "代码" : "Code"],
  ]
    .map(([id, label]) => ({
      id,
      label,
      count: id === "all" ? ready.length : ready.filter((item) => fileGroup(item) === id).length,
    }))
    .filter((group) => group.count);
  const current = groups.length > 2 && groups.some((group) => group.id === filter) ? filter : "all";
  const search = query.trim().toLocaleLowerCase();
  const matches = (item: SessionFile) =>
    (current === "all" || fileGroup(item) === current) &&
    (!search || [item.name, item.filePath, item.sourceLabel].some((label) =>
      label?.toLocaleLowerCase().includes(search)
    ));
  const visible = ready.filter(matches);
  const missing = unavailable.filter(matches);
  const row = (item: SessionFile | UnavailableFile) => <FileRow key={item.id} root={root} item={item} />;
  return (
    <section aria-label={preview ? (zh ? "会话文件" : "Session files") : t.sidePane.tabs.artifacts}>
      <div className="mb-1 flex items-center justify-between gap-2 px-2 text-[12px] font-medium text-[var(--text-secondary)]">
        <span>
          {preview ? (zh ? "会话文件" : "Session files") : zh ? "会话产物" : "Artifacts"} ({ready.length})
        </span>
        <RefreshFiles files={files} />
      </div>
      {!preview && (ready.length + unavailable.length > 5 || query) && (
        <label className="mx-2 mb-2 flex items-center gap-2 rounded-lg border border-[var(--border-subtle)] px-2 py-1.5 text-[var(--text-muted)] focus-within:border-[var(--border-focus)]">
          <Search size={14} />
          <input
            type="search"
            value={query}
            onChange={(e) => setQuery(e.target.value)}
            placeholder={zh ? "搜索名称、路径或子任务" : "Search names, paths or subagents"}
            className="min-w-0 flex-1 bg-transparent text-[12px] text-[var(--text-primary)] outline-none"
          />
        </label>
      )}
      {groups.length > 2 && (
        <div className="mb-1 flex flex-wrap gap-1 px-2">
          {groups.map((group) => (
            <button
              type="button"
              key={group.id}
              aria-pressed={current === group.id}
              onClick={() => setFilter(group.id)}
              className="rounded-md px-2 py-1 text-[11px] text-[var(--text-muted)] hover:bg-[var(--bg-hover)] aria-pressed:bg-[var(--bg-active)] aria-pressed:text-[var(--text-primary)]"
            >
              {group.label} ({group.count})
            </button>
          ))}
        </div>
      )}
      {visible.map(row)}
      {(!!ready.length || !!search) && !visible.length && !missing.length && (
        <p className="px-2 py-6 text-center text-xs text-[var(--text-muted)]">
          {zh ? "没有匹配的产物" : "No matching artifacts"}
        </p>
      )}
      {!ready.length && !search && (
        <div className="flex flex-col items-center gap-2 px-4 py-8 text-center text-[12px] text-[var(--text-muted)]">
          {!checking && <Package size={22} className="opacity-60" />}
          {checking
            ? zh
              ? "正在检查文件…"
              : "Checking files…"
            : unavailable.length
              ? zh
                ? "本次会话暂时没有可读取的文件"
                : "No readable files in this conversation"
              : preview
                ? zh
                  ? "会话中的附件和生成文件会显示在这里"
                  : "Attachments and generated files will appear here"
                : t.sidePane.artifacts.emptyTitle}
        </div>
      )}
      {!!missing.length && (
        <details key={search} open={!!search} className="mt-2 border-t border-[var(--border-subtle)] pt-2">
          <summary className="cursor-pointer px-2 py-1.5 text-[11.5px] text-[var(--text-muted)] hover:text-[var(--text-primary)]">
            {zh ? "不可用的文件引用" : "Unavailable references"} ({missing.length})
          </summary>
          {missing.map(row)}
        </details>
      )}
    </section>
  );
}

export function ArtifactsTab() {
  const files = useCurrentSessionFiles();
  const conversationId = useAppStore((s) => s.activeConversationId);
  const activeId = useAppStore((s) => s.activeArtifactId);
  const doc = useAppStore((s) => (activeId ? s.artifacts[activeId] : undefined));
  const zh = useAppStore((s) => s.locale === "zh-CN");
  if (activeId) {
    if (doc?.conversationId === conversationId && doc.content.trim()) {
      return <ArtifactDocumentView key={doc.id + doc.kind} doc={doc} root={files.root} />;
    }
    return (
      <div className="p-3">
        <BackToArtifacts />
        <p role="alert" className="p-5 text-center text-[13px] text-[var(--text-secondary)]">
          {zh
            ? "当前会话中找不到这份产物，可能已被删除。"
            : "This artifact is missing from the current conversation."}
        </p>
      </div>
    );
  }
  return (
    <div className="h-full overflow-y-auto p-3">
      <FileIndex key={conversationId} files={files} />
    </div>
  );
}
