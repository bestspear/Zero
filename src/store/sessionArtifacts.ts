import type {
  ArtifactDocument,
  AssistantMessage,
  Conversation,
  DiffPayload,
  SubagentViewState,
  ToolCallBlock,
} from "../types/agent";
import {
  getFileCategory,
  parseFilePathRef,
  splitTextWithFilePaths,
  type DetectedFileCategory,
} from "../utils/filePathDetector";
import { conversationSubagents } from "./conversationActivity";

export type SessionArtifactSource =
  | "document"
  | "created"
  | "edited"
  | "screenshot"
  | "output";

export interface SessionArtifactItem {
  id: string;
  /** File path (workspace-relative when inside workspace, or absolute) */
  filePath?: string;
  /** Backing ArtifactDocument id when this item is an in-memory ArtifactDocument */
  artifactId?: string;
  name: string;
  category: DetectedFileCategory;
  source: SessionArtifactSource;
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

/** High-signal deliverable categories always surfaced when emitted in assistant output */
const DELIVERABLE_CATEGORIES = new Set<DetectedFileCategory>([
  "image",
  "pdf",
  "spreadsheet",
  "document",
  "presentation",
  "markdown",
  "archive",
  "audio",
  "video",
  "data",
]);

function normalizeArtifactPath(rawPath: string, workspacePath?: string): string {
  let cleaned = rawPath.trim().replace(/\\/g, "/");
  if (/^file:\/\//i.test(cleaned)) {
    cleaned = cleaned.replace(/^file:\/\/localhost/i, "").replace(/^file:\/\//i, "");
    if (/^\/[A-Za-z]:\//.test(cleaned)) cleaned = cleaned.slice(1);
    try {
      cleaned = decodeURIComponent(cleaned);
    } catch {
      // keep raw
    }
  }
  const normRoot = (workspacePath || "").trim().replace(/\\/g, "/").replace(/\/+$/, "");
  if (normRoot && (cleaned === normRoot || cleaned.startsWith(`${normRoot}/`))) {
    cleaned = cleaned.slice(normRoot.length).replace(/^\/+/, "");
  }
  cleaned = cleaned.replace(/^\.\//, "");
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

/**
 * Extract candidate file paths mentioned in an assistant markdown response while
 * skipping fenced code blocks (``` ... ```) so example snippets aren't treated as deliverables.
 */
function extractPathsFromAssistantText(markdown: string): Array<{
  path: string;
  category: DetectedFileCategory;
  explicitDeliverable: boolean;
}> {
  if (!markdown || markdown.length < 4) return [];

  // Strip fenced code blocks (```...``` and ~~~...~~~)
  const stripped = markdown
    .replace(/```[\s\S]*?```/g, "\n")
    .replace(/~~~[\s\S]*?~~~/g, "\n");

  const results: Array<{
    path: string;
    category: DetectedFileCategory;
    explicitDeliverable: boolean;
  }> = [];

  // 1. Markdown links and images: ![alt](target) and [label](target)
  const mdLinkRe = /!?\[[^\]]*\]\(([^)\s]+)(?:\s+"[^"]*")?\)/g;
  let m: RegExpExecArray | null;
  while ((m = mdLinkRe.exec(stripped)) !== null) {
    const href = m[1];
    if (/^(https?:|mailto:|#)/i.test(href)) continue;
    const parsed = parseFilePathRef(href, { allowBareFilename: true });
    if (parsed) {
      results.push({
        path: parsed.path,
        category: parsed.category,
        explicitDeliverable: true,
      });
    }
  }

  // 2. Inline code spans (`path/to/file.ext`)
  const inlineCodeRe = /`([^`\n]{3,260})`/g;
  while ((m = inlineCodeRe.exec(stripped)) !== null) {
    const parsed = parseFilePathRef(m[1], { allowBareFilename: true });
    if (parsed) {
      const hasSlash = parsed.path.includes("/") || parsed.path.includes("\\");
      const ext = parsed.extension.replace(/^\./, "");
      const isHtml = ext === "html" || ext === "htm";
      if (DELIVERABLE_CATEGORIES.has(parsed.category) || isHtml || hasSlash) {
        results.push({
          path: parsed.path,
          category: parsed.category,
          explicitDeliverable: DELIVERABLE_CATEGORIES.has(parsed.category) || isHtml,
        });
      }
    }
  }

  // 3. Bare paths in plain prose (excluding markdown link targets & backtick spans already processed)
  const plainProse = stripped
    .replace(mdLinkRe, " ")
    .replace(inlineCodeRe, " ");
  for (const seg of splitTextWithFilePaths(plainProse)) {
    if (seg.type !== "file") continue;
    const f = seg.file;
    const hasSlash = f.path.includes("/") || f.path.includes("\\");
    const ext = f.extension.replace(/^\./, "");
    const isHtml = ext === "html" || ext === "htm";
    if (DELIVERABLE_CATEGORIES.has(f.category) || isHtml || hasSlash) {
      results.push({
        path: f.path,
        category: f.category,
        explicitDeliverable: DELIVERABLE_CATEGORIES.has(f.category) || isHtml,
      });
    }
  }

  return results;
}

function collectFromToolBlock(
  block: ToolCallBlock,
  timestamp: number,
  workspacePath: string | undefined,
  sourceLabel: string | undefined,
  upsertFile: (entry: {
    rawPath: string;
    source: SessionArtifactSource;
    sourceLabel?: string;
    additions?: number;
    deletions?: number;
    updatedAt: number;
  }) => void
) {
  if (block.status !== "success") return;

  // 1. Diff-bearing tool call (fs.write / fs.edit)
  if (block.diff?.filePath) {
    const isWrite = block.name === "fs" && block.input?.action === "write";
    upsertFile({
      rawPath: block.diff.filePath,
      source: isWrite ? "created" : "edited",
      sourceLabel,
      additions: block.diff.additions,
      deletions: block.diff.deletions,
      updatedAt: timestamp,
    });
    return;
  }

  // 2. fs.write / fs.edit without diff payload
  if (
    block.name === "fs" &&
    (block.input?.action === "write" || block.input?.action === "edit") &&
    typeof block.input?.path === "string" &&
    block.input.path.trim()
  ) {
    upsertFile({
      rawPath: block.input.path.trim(),
      source: block.input.action === "write" ? "created" : "edited",
      sourceLabel,
      updatedAt: timestamp,
    });
    return;
  }

  // 3. Desktop screenshot (`computer.screenshot`) returning JSON `{ path, bytes }`
  if (
    block.name === "computer" &&
    block.input?.action === "screenshot" &&
    typeof block.output === "string" &&
    block.output.trim().startsWith("{")
  ) {
    try {
      const parsed = JSON.parse(block.output) as { path?: string };
      if (typeof parsed.path === "string" && parsed.path.trim()) {
        upsertFile({
          rawPath: parsed.path.trim(),
          source: "screenshot",
          sourceLabel,
          updatedAt: timestamp,
        });
      }
    } catch {
      // ignore non-JSON output
    }
    return;
  }

  // Avoid warning on unused workspacePath parameter (kept for future tool path resolution)
  void workspacePath;
}

function scanAssistantMessages(
  messages: AssistantMessage[],
  workspacePath: string | undefined,
  sourceLabel: string | undefined,
  upsertFile: (entry: {
    rawPath: string;
    source: SessionArtifactSource;
    sourceLabel?: string;
    additions?: number;
    deletions?: number;
    updatedAt: number;
  }) => void
) {
  for (const msg of messages ?? []) {
    const ts = msg.createdAt || 0;
    for (const block of msg.blocks ?? []) {
      if (block.kind === "tool_call") {
        collectFromToolBlock(block, ts, workspacePath, sourceLabel, upsertFile);
      } else if (block.kind === "text" && block.content) {
        const extracted = extractPathsFromAssistantText(block.content);
        for (const item of extracted) {
          // Only include paths with slashes OR rich deliverables (images, docs, PDFs, sheets, md, html, zip, data)
          upsertFile({
            rawPath: item.path,
            source: "output",
            sourceLabel,
            updatedAt: ts,
          });
        }
      }
    }
  }
}

/**
 * Collects ALL artifacts ("产物") produced in a session:
 * 1. Explicit in-memory ArtifactDocuments (`artifact_upserted`)
 * 2. Files created or modified by the session (and its child subagents) via `fs.write` / `fs.edit` / `diffs`
 * 3. Tool-generated screenshots (`computer.screenshot`)
 * 4. Output deliverables (reports, images, PDFs, spreadsheets, archives, HTML, scripts) referenced in assistant replies
 *
 * Results are cleanly deduplicated by normalized workspace path and ordered newest-first.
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

  const workspacePath = params.workspacePath || conversation.workspacePath;
  const byFileKey = new Map<string, SessionArtifactItem>();
  const docItems: SessionArtifactItem[] = [];

  const upsertFile = (entry: {
    rawPath: string;
    source: SessionArtifactSource;
    sourceLabel?: string;
    additions?: number;
    deletions?: number;
    updatedAt: number;
  }) => {
    const normPath = normalizeArtifactPath(entry.rawPath, workspacePath);
    if (!normPath || normPath.endsWith("/")) return;
    const key = normPath.toLowerCase();
    const name = fileBaseName(normPath);
    const category = getFileCategory(extOf(name));
    const existing = byFileKey.get(key);

    if (!existing) {
      byFileKey.set(key, {
        id: `file:${normPath}`,
        filePath: normPath,
        name,
        category,
        source: entry.source,
        sourceLabel: entry.sourceLabel,
        additions: entry.additions,
        deletions: entry.deletions,
        updatedAt: entry.updatedAt,
      });
      return;
    }

    const upgradeSource =
      SOURCE_PRIORITY[entry.source] > SOURCE_PRIORITY[existing.source];
    byFileKey.set(key, {
      ...existing,
      source: upgradeSource ? entry.source : existing.source,
      sourceLabel: existing.sourceLabel || entry.sourceLabel,
      additions:
        typeof entry.additions === "number" ? entry.additions : existing.additions,
      deletions:
        typeof entry.deletions === "number" ? entry.deletions : existing.deletions,
      updatedAt: Math.max(existing.updatedAt, entry.updatedAt),
    });
  };

  // 1. Explicit ArtifactDocuments belonging to this conversation
  for (const doc of Object.values(artifacts ?? {})) {
    if (doc.conversationId !== conversation.id) continue;
    docItems.push({
      id: `doc:${doc.id}`,
      artifactId: doc.id,
      name: doc.title,
      category: doc.kind === "code" ? "code" : "markdown",
      source: "document",
      updatedAt: doc.updatedAt,
    });
  }

  // 2. Session diffs (guarantees all modified files with +/- stats appear even if messages were pruned)
  const safeDiffs = Array.isArray(diffs) ? diffs : [];
  for (let i = 0; i < safeDiffs.length; i++) {
    const diff = safeDiffs[i];
    upsertFile({
      rawPath: diff.filePath,
      source: diff.deletions === 0 && diff.additions > 0 ? "created" : "edited",
      additions: diff.additions,
      deletions: diff.deletions,
      updatedAt: (conversation.updatedAt || 0) - (safeDiffs.length - i),
    });
  }

  // 3. Primary conversation assistant messages (tool calls + output deliverables)
  const primaryAssistantMsgs = (conversation.messages ?? []).filter(
    (m): m is AssistantMessage => m.role === "assistant"
  );
  scanAssistantMessages(primaryAssistantMsgs, workspacePath, undefined, upsertFile);

  // 4. Child subagent messages (roll subagent-produced reports/files/charts up to parent session!)
  const subs = conversationSubagents(conversation.id, subagentsById ?? {});
  for (const sub of subs) {
    scanAssistantMessages(sub.messages ?? [], workspacePath, sub.title, upsertFile);
  }

  const all = [...docItems, ...byFileKey.values()];
  all.sort((a, b) => {
    // Keep created/document/screenshot/edited deliverables above purely referenced files when timestamps tie
    if (b.updatedAt !== a.updatedAt) return b.updatedAt - a.updatedAt;
    return SOURCE_PRIORITY[b.source] - SOURCE_PRIORITY[a.source];
  });
  return all;
}
