import { fromMarkdown } from "mdast-util-from-markdown";
import type {
  ArtifactDocument,
  AssistantMessage,
  Conversation,
  DiffPayload,
  SubagentViewState,
  ToolCallBlock,
  TextBlock,
} from "../types/agent";
import {
  getFileCategory,
  parseFilePathRef,
  splitTextWithFilePaths,
  type DetectedFileCategory,
  type DetectedFilePath,
} from "../utils/filePathDetector";
import { resolveRootConversationId } from "./conversationActivity";
import { canResolveReference } from "./historyReferences";

export type SessionArtifactSource = "document" | "created" | "edited" | "screenshot" | "output";

export interface SessionArtifactItem {
  id: string;
  /** File path (workspace-relative when inside workspace, or absolute) */
  filePath?: string;
  /** Backing ArtifactDocument id when this item is an in-memory ArtifactDocument */
  artifactId?: string;
  name: string;
  category: DetectedFileCategory;
  source: SessionArtifactSource;
  /** Mentioned as a bare filename, with no link, tool or directory. */
  inferredNameOnly?: boolean;
  /** An absolute reference may be displayed relative to its project. */
  exactPathOnly?: boolean;
  /** Subagent title when this artifact came from a child subagent */
  sourceLabel?: string;
  additions?: number;
  deletions?: number;
  updatedAt: number;
}

const SOURCE_PRIORITY: Record<SessionArtifactSource, number> = {
  document: 5,
  created: 4,
  screenshot: 4,
  edited: 3,
  output: 1,
};

export function normalizeArtifactPath(rawPath: string, workspacePath?: string): string {
  if (typeof rawPath !== "string") return "";
  let cleaned = rawPath.trim().replace(/\\/g, "/");
  if (/^file:\//i.test(cleaned)) {
    cleaned = parseFilePathRef(cleaned)?.path ?? "";
  }
  if (!cleaned || cleaned.includes("\0") || /^(?:[a-z][\w+.-]*:\/\/|data:)/i.test(cleaned)) return "";
  // fs resolves paths relative to the project. Normalize equivalent spellings
  // before deduplication and deletes, retaining leading ../ and absolute roots.
  const prefix = cleaned.match(/^(?:[a-z]:\/|\/\/|\/|~\/)/i)?.[0] ?? "";
  const parts: string[] = [];
  for (const part of cleaned.slice(prefix.length).split("/")) {
    if (!part || part === ".") continue;
    if (part === ".." && parts.length && parts.at(-1) !== "..") parts.pop();
    else parts.push(part);
  }
  if (!parts.length || parts.at(-1) === "..") return "";
  cleaned = prefix + parts.join("/") + (cleaned.endsWith("/") ? "/" : "");
  const normRoot =
    typeof workspacePath === "string" ? workspacePath.trim().replace(/\\/g, "/").replace(/\/+$/, "") : "";
  if (normRoot && (cleaned === normRoot || cleaned.startsWith(`${normRoot}/`))) {
    cleaned = cleaned.slice(normRoot.length).replace(/^\/+/, "");
  }
  return cleaned;
}

function fileBaseName(p: string): string {
  const parts = p.replace(/\\/g, "/").split("/").filter(Boolean);
  return parts[parts.length - 1] || p;
}

function extOf(name: string): string {
  const dot = name.lastIndexOf(".");
  return dot > 0 && dot < name.length - 1 ? name.slice(dot + 1).toLowerCase() : "";
}

interface Reference {
  rawPath: string;
  inferredNameOnly?: boolean;
}

const referencesByBlock = new WeakMap<TextBlock, { content: string; references: Reference[] }>();

/** Use the same Markdown syntax as the chat. A link label, example code block
 * or URI query is not a second deliverable. Cache the results on immutable
 * text blocks so streamed updates do not reparse previous responses. */
function extractPathsFromAssistantText(block: TextBlock): Reference[] {
  const text = block.content;
  if (typeof text !== "string" || !/[.\[`/\\]/.test(text)) return [];
  const cached = referencesByBlock.get(block);
  if (cached && cached.content === text) return cached.references;
  const references: Reference[] = [];
  const include = (file: DetectedFilePath | null, linked = false) => {
    if (!file) return;
    const bare = !linked && !/[\\/]/.test(file.path);
    references.push(bare ? { rawPath: file.path, inferredNameOnly: true } : { rawPath: file.path });
  };
  try {
    const tree = fromMarkdown(text);
    const definitions = new Map<string, string>();
    const links: Array<{ url?: string; identifier?: string }> = [];
    const nodes = [...tree.children].reverse();
    while (nodes.length) {
      const node = nodes.pop()!;
      switch (node.type) {
        case "definition":
          if (!definitions.has(node.identifier)) definitions.set(node.identifier, node.url);
          break;
        case "link":
        case "image":
        case "linkReference":
        case "imageReference":
          links.push(node);
          break;
        case "inlineCode":
          include(parseFilePathRef(node.value));
          break;
        case "text":
          for (const segment of splitTextWithFilePaths(node.value)) {
            if (segment.type === "file") include(segment.file);
          }
          break;
        default:
          if ("children" in node) {
            for (let i = node.children.length - 1; i >= 0; i--) nodes.push(node.children[i]);
          }
      }
    }
    for (const link of links) {
      const href = link.url ?? definitions.get(link.identifier ?? "");
      if (href && !href.startsWith("#")) include(parseFilePathRef(href, { markdownLink: true }), true);
    }
  } catch {
    // Malformed history should not hide real tool outputs or crash the sidebar.
  }
  referencesByBlock.set(block, { content: text, references });
  return references;
}

interface FileEvent extends Reference {
  source: SessionArtifactSource | "deleted" | "failed";
  sourceLabel?: string;
  additions?: number;
  deletions?: number;
  updatedAt: number;
}

// Restored subagents mark every tool result as "success", even if it was
// denied, interrupted or threw. Without a recorded diff only accept the
// acknowledgements emitted by coreTools for that particular fs action.
function confirmedFsPath(action: unknown, output: string): string | undefined {
  switch (action) {
    case "write": return /^Wrote \d+ chars to (.+)$/.exec(output)?.[1];
    case "edit": return /^Updated (.+)$/.exec(output)?.[1];
    case "delete": return /^Deleted (.+)$/.exec(output)?.[1];
  }
}

function toolFileEvent(block: ToolCallBlock, timestamp: number, sourceLabel?: string): FileEvent | null {
  if (block.status === "running") return null;
  const updatedAt =
    typeof block.startedAt === "number" ? block.startedAt + Math.max(0, block.durationMs || 0) : timestamp;
  const action = block.name === "fs" ? block.input?.action : undefined;
  const diffPath = typeof block.diff?.filePath === "string" && block.diff.filePath.trim();
  if (diffPath || action === "write" || action === "edit" || action === "delete") {
    const confirmedPath = typeof block.output === "string" && confirmedFsPath(action, block.output.trim());
    const inputPath = typeof block.input?.path === "string" && block.input.path.trim();
    const rawPath = diffPath || confirmedPath || inputPath;
    if (!rawPath) return null;
    const failed =
      block.status !== "success" || (!diffPath && block.output !== undefined && !confirmedPath);
    if (action === "delete") return failed ? null : { rawPath, source: "deleted", updatedAt };
    return {
      rawPath,
      source: failed ? "failed" : action === "write" && !block.diff?.deletions ? "created" : "edited",
      additions: block.diff?.additions,
      deletions: block.diff?.deletions,
      sourceLabel,
      updatedAt,
    };
  }
  const screenshot =
    (block.name === "computer" && block.input?.action === "screenshot") ||
    (block.name === "browser" &&
      (block.input?.action === "screenshot" || block.input?.action === "browser_screenshot")) ||
    block.name === "browser_screenshot";
  if (screenshot && block.status === "success" && typeof block.output === "string") {
    try {
      const parsed = JSON.parse(block.output);
      if (
        !parsed?.error && parsed?.ok !== false &&
        typeof parsed?.path === "string" &&
        getFileCategory(extOf(parsed.path.trim())) === "image"
      ) {
        return { rawPath: parsed.path, source: "screenshot", sourceLabel, updatedAt };
      }
    } catch {
      // A truncated tool output is not evidence that a screenshot was saved.
    }
  }
  return null;
}

function scanMessages(messages: AssistantMessage[], events: FileEvent[], sub?: SubagentViewState) {
  const sourceLabel = sub?.title;
  for (const msg of messages) {
    if (!Array.isArray(msg?.blocks)) continue;
    const updatedAt = msg.createdAt || 0;
    // A restored interrupted subagent can have a single synthetic "done" message.
    const completed = msg.status === "done" && sub?.status !== "interrupted";
    for (const block of msg.blocks) {
      if (block?.kind === "tool_call") {
        const event = toolFileEvent(block, updatedAt, sourceLabel);
        if (event) events.push(event);
      } else if (block?.kind === "text" && completed) {
        for (const ref of extractPathsFromAssistantText(block)) {
          events.push({ ...ref, source: "output", sourceLabel, updatedAt });
        }
      }
    }
  }
}

/**
 * Collects ALL artifacts ("产物") produced in a session:
 * 1. Explicit in-memory ArtifactDocuments (`artifact_upserted`)
 * 2. Files created or modified by the session (and its child subagents) via `fs.write` / `fs.edit` / `diffs`
 * 3. Tool-generated screenshots with an explicit saved path
 * 4. Output deliverables (reports, images, PDFs, spreadsheets, archives, HTML, scripts) referenced in assistant replies
 *
 * Results are deduplicated by normalized path, newest first within generated files and references.
 */
export function collectSessionArtifacts(params: {
  conversation: Conversation | undefined;
  diffs: DiffPayload[];
  subagentsById: Record<string, SubagentViewState>;
  artifacts: Record<string, ArtifactDocument>;
  workspacePath?: string;
}): SessionArtifactItem[] {
  const { conversation, diffs, subagentsById, artifacts } = params;
  if (!conversation) return [];

  const workspacePath = conversation.workspacePath || params.workspacePath;
  const byFileKey = new Map<string, SessionArtifactItem>();
  const docItems: SessionArtifactItem[] = [];

  const hidden = new Set<string>();
  const upsertFile = (entry: FileEvent) => {
    const normPath = normalizeArtifactPath(entry.rawPath, workspacePath);
    const key = entry.source === "deleted" ? normPath.replace(/\/+$/, "") : normPath;
    if (!key || key.endsWith("/")) return;
    if (entry.source === "deleted") {
      // Session diffs predate the retained message history. An explicit deletion
      // invalidates them, including files beneath a removed directory.
      hidden.add(key);
      for (const path of byFileKey.keys()) {
        if (path === key || path.startsWith(key + "/")) byFileKey.delete(path);
      }
      return;
    }
    if (entry.source === "failed") {
      if (byFileKey.get(key)?.source === "output") byFileKey.delete(key);
      hidden.add(key);
      return;
    }
    if (entry.source === "output") {
      if (hidden.has(key) || [...hidden].some((dir) => key.startsWith(dir + "/"))) return;
    } else {
      hidden.delete(key);
    }
    const name = fileBaseName(normPath);
    const category = getFileCategory(extOf(name));
    const existing = byFileKey.get(key);
    const exactPathOnly = entry.source === "output" && !canResolveReference(entry.rawPath);

    if (!existing) {
      byFileKey.set(key, {
        id: `file:${normPath}`,
        filePath: normPath,
        name,
        category,
        source: entry.source,
        ...(entry.inferredNameOnly ? { inferredNameOnly: true } : {}),
        ...(exactPathOnly ? { exactPathOnly: true } : {}),
        sourceLabel: entry.sourceLabel,
        additions: entry.additions,
        deletions: entry.deletions,
        updatedAt: entry.updatedAt,
      });
      return;
    }

    // Mentioning a generated file later does not change its author or date.
    if (entry.source === "output" && existing.source !== "output") return;
    const upgradeSource = SOURCE_PRIORITY[entry.source] > SOURCE_PRIORITY[existing.source];
    byFileKey.set(key, {
      ...existing,
      inferredNameOnly: existing.inferredNameOnly && entry.inferredNameOnly,
      exactPathOnly: existing.exactPathOnly && exactPathOnly,
      source: upgradeSource ? entry.source : existing.source,
      sourceLabel: entry.source === "output" ? existing.sourceLabel || entry.sourceLabel : entry.sourceLabel,
      additions: typeof entry.additions === "number" ? entry.additions : existing.additions,
      deletions: typeof entry.deletions === "number" ? entry.deletions : existing.deletions,
      updatedAt: entry.updatedAt,
    });
  };

  // 1. Explicit ArtifactDocuments belonging to this conversation
  for (const doc of Object.values(artifacts ?? {})) {
    if (!doc || doc.conversationId !== conversation.id || typeof doc.title !== "string") continue;
    if (typeof doc.id !== "string" || !doc.id.trim()) continue;
    docItems.push({
      id: `doc:${doc.id}`,
      artifactId: doc.id,
      name: doc.title,
      category: doc.kind === "code" ? "code" : "markdown",
      source: "document",
      sourceLabel: doc.sourceLabel,
      updatedAt: doc.updatedAt || conversation.createdAt || 0,
    });
  }

  // 2. Session diffs (guarantees all modified files with +/- stats appear even if messages were pruned)
  const safeDiffs = Array.isArray(diffs) ? diffs : [];
  // The store prepends the latest diff. Undated diffs are a fallback for
  // pruned messages, so never assign them a fresh time on each new response.
  for (let i = safeDiffs.length - 1; i >= 0; i--) {
    const diff = safeDiffs[i];
    if (!diff || typeof diff.filePath !== "string") continue;
    upsertFile({
      rawPath: diff.filePath,
      source: diff.deletions === 0 && diff.additions > 0 ? "created" : "edited",
      additions: diff.additions,
      deletions: diff.deletions,
      updatedAt: (conversation.createdAt || 0) - i,
    });
  }

  // 3. Primary conversation assistant messages (tool calls + output deliverables)
  const events: FileEvent[] = [];
  const primary = Array.isArray(conversation.messages) ? conversation.messages : [];
  scanMessages(
    primary.filter((m): m is AssistantMessage => m?.role === "assistant"),
    events
  );

  // 4. Merge parent and child operations chronologically. Later writes can
  // recreate a deleted file, and a later deletion wins over a child output.
  for (const sub of Object.values(subagentsById ?? {})) {
    if (!sub?.id || !Array.isArray(sub.messages)) continue;
    if (resolveRootConversationId(sub.id, subagentsById) !== conversation.id) continue;
    scanMessages(sub.messages, events, sub);
  }
  events.sort((a, b) => a.updatedAt - b.updatedAt);
  for (const event of events) upsertFile(event);

  const all = [...docItems, ...byFileKey.values()];
  all.sort((a, b) => {
    // A recent link to a reference should never displace actual session outputs.
    if ((a.source === "output") !== (b.source === "output")) return a.source === "output" ? 1 : -1;
    if (b.updatedAt !== a.updatedAt) return b.updatedAt - a.updatedAt;
    return SOURCE_PRIORITY[b.source] - SOURCE_PRIORITY[a.source];
  });
  return all;
}
