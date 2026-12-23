import type {
  AssistantBlock, Conversation, HistoryDetail, HistoryPageRef, TimelineMessage, ToolCallBlock,
} from "../types/agent";
import { indexHistoryPage } from "./sessionArtifacts";
import { buildHistoryIndex } from "./historyIndex";
export { buildHistoryIndex };

// Limits apply only to the UI transcript, never the model context.
const PAGE_CHARS = 256 * 1024;
const PAGE_MESSAGES = 16;
const keyFormat = /^[a-f0-9]{64}$/;
type WritePage = (data: string) => Promise<string>;

export function validDetail(value: unknown): value is HistoryDetail {
  const ref = value as HistoryDetail | undefined;
  return !!ref && typeof ref.key === "string" && keyFormat.test(ref.key) &&
    Number.isSafeInteger(ref.index) && ref.index >= 0;
}

export function restoreHistoryPages(value: unknown): HistoryPageRef[] | undefined {
  if (value == null) return undefined;
  if (!Array.isArray(value) || !value.every((page: HistoryPageRef) =>
    page && keyFormat.test(page.key) && Number.isSafeInteger(page.count) && page.count > 0 &&
    typeof page.firstId === "string" && typeof page.lastId === "string" && typeof page.ownerId === "string" &&
    Array.isArray(page.files) && Array.isArray(page.commands) && Array.isArray(page.attachments) &&
    (!page.detailKeys || (Array.isArray(page.detailKeys) && page.detailKeys.every(k => keyFormat.test(k)))) &&
    (!page.callbackIds || Array.isArray(page.callbackIds))
  )) throw new Error("Invalid conversation history index");
  // A broken derived preview can be rebuilt from the immutable page. Treat
  // it like a legacy page rather than losing access to the entire session.
  return value.map((page: HistoryPageRef) => {
    if (page.navigation === undefined && page.estimatedHeight === undefined) return page;
    if (typeof page.estimatedHeight === "number" && Number.isFinite(page.estimatedHeight) && page.estimatedHeight > 0 &&
        Array.isArray(page.navigation) && page.navigation.length <= page.count &&
        page.navigation.every(item => item && typeof item.id === "string" && item.id &&
          typeof item.prompt === "string" && Number.isFinite(item.createdAt) &&
          (item.responsePreview === undefined || typeof item.responsePreview === "string"))) return page;
    const { navigation: _navigation, estimatedHeight: _height, ...rest } = page;
    return rest;
  });
}

function detailKey(block: AssistantBlock) {
  return block.kind === "thinking" || block.kind === "tool_call" ? block.archivedDetail?.key : undefined;
}

export function retainedHistoryKeys(conversations: Conversation[]) {
  const retained = new Set<string>();
  for (const conv of conversations) {
    for (const page of conv.historyPages ?? []) {
      retained.add(page.key);
      for (const key of page.detailKeys ?? []) retained.add(key);
      for (const command of page.commands) {
        if (validDetail(command?.archivedDetail)) retained.add(command.archivedDetail.key);
      }
    }
    for (const msg of conv.messages) if (msg.role === "assistant") {
      for (const block of msg.blocks) {
        const key = detailKey(block);
        if (key) retained.add(key);
      }
    }
  }
  return [...retained];
}

const sizes = new WeakMap<TimelineMessage, number>();
function sizeOf(msg: TimelineMessage) {
  let chars = sizes.get(msg);
  if (chars !== undefined) return chars;
  chars = msg.role === "user"
    ? msg.attachments.reduce((sum, a) => sum + (a.previewDataUrl?.length ?? 0), msg.content.length)
    : msg.blocks.reduce((sum, b) =>
      sum + 160 + (b.kind === "text" || b.kind === "thinking" ? b.content.length :
        b.kind === "tool_call" ? (b.output?.length ?? 0) + (b.diff?.patch?.length ?? 0) +
          JSON.stringify(b.input).length : 0), msg.interruptedText?.length ?? 0);
  sizes.set(msg, chars);
  return chars;
}

// Leave the latest user turn and unfinished operations intact. Separate
// high/low marks prevent a tiny file being created on every send.
export function archiveBoundary(conv: Conversation, active: boolean): number {
  const messages = conv.messages;
  const keep = active ? 12 : 8;
  const budget = active ? PAGE_CHARS * 2 : PAGE_CHARS;
  let protectedAt = Math.max(0, messages.length - 2);
  let lastPrompt = -1;
  for (let i = 0; i < messages.length; i++) {
    const m = messages[i];
    if (m.role === "user") {
      lastPrompt = i;
    } else if (m.status === "streaming" || m.status === "waiting_approval" ||
      m.runId === conv.activeRunId || m.blocks.some(b =>
        (b.kind === "tool_call" && b.status === "running") ||
        (b.kind === "approval" && b.status === "pending") ||
        (b.kind === "thinking" && b.streaming))) {
      protectedAt = Math.min(protectedAt, lastPrompt < 0 ? i : lastPrompt);
      break;
    }
  }
  if (lastPrompt >= 0) protectedAt = Math.min(protectedAt, lastPrompt);
  // A newly sent prompt may not have an assistant row yet. A two-message
  // tail would otherwise cut the preceding answer off from its question.
  if (lastPrompt > protectedAt) {
    while (protectedAt > 0 && messages[protectedAt].role === "assistant") protectedAt--;
  }
  if (!protectedAt) return 0;
  let chars = 0;
  let boundary = protectedAt;
  for (let i = messages.length - 1; i >= 0; --i) {
    const m = messages[i];
    if (m.role === "user" || m.status !== "streaming") chars += sizeOf(m);
    // If this turn crosses the budget, archive the entire turn. Do not
    // keep a huge first prompt merely because it is at position zero.
    if (chars > budget) return boundary;
    if (i <= protectedAt && m.role === "user" && messages.length - boundary < keep) boundary = i;
  }
  return messages.length >= keep * 2 ? boundary : 0;
}

export function callbackKeys(b: ToolCallBlock) {
  const { taskId, targetSessionId, status } = b.input;
  return taskId && status !== "checkpoint"
    ? [b.id, JSON.stringify([b.name, taskId, targetSessionId])] : [b.id];
}

function pageMetadata(messages: TimelineMessage[], ownerId: string, key: string): HistoryPageRef {
  const detailKeys = new Set<string>();
  const callbackIds = new Set<string>();
  const artifactIds = new Map<string, string>();
  for (const m of messages) if (m.role === "assistant") {
    for (const b of m.blocks) {
      const detail = detailKey(b);
      if (detail) detailKeys.add(detail);
      if (b.kind === "artifact_ref") artifactIds.set(b.artifactId, b.artifactId);
      if (b.kind === "tool_call" && b.name.endsWith("_callback")) {
        for (const token of callbackKeys(b)) callbackIds.add(token);
      }
    }
  }
  return {
    key, ownerId, count: messages.length, firstId: messages[0].id, lastId: messages[messages.length - 1].id,
    ...indexHistoryPage(messages),
    ...buildHistoryIndex(messages),
    ...(artifactIds.size && { artifactIds: Object.fromEntries(artifactIds) }),
    ...(callbackIds.size && { callbackIds: [...callbackIds] }),
    ...(detailKeys.size && { detailKeys: [...detailKeys] }),
  };
}

export async function archiveMessages(conv: Conversation, count: number, write: WritePage) {
  const pages: HistoryPageRef[] = [];
  for (let start = 0; start < count;) {
    let end = start;
    let chars = 0;
    do {
      chars += sizeOf(conv.messages[end++]);
    } while (end < count && (end - start < PAGE_MESSAGES && chars < PAGE_CHARS ||
      (conv.messages[end - 1].role === "user" && conv.messages[end].role === "assistant")));
    const chunk = conv.messages.slice(start, end);
    // A single legacy answer can contain hundreds of command results.
    // Opening that page should fetch only the headers of collapsed details.
    const details = chars >= PAGE_CHARS ? await archiveDetails(chunk, write, 0) : new Map();
    const messages = chunk.map(m => m.role === "user" && m.attachments.length
      ? { ...m, attachments: m.attachments.map(({ previewDataUrl: _, ...attachment }) => attachment) }
      : releaseDetails(m, details));
    const key = await write(JSON.stringify({ version: 1, messages }));
    if (!keyFormat.test(key)) throw new Error("Invalid history page key");
    pages.push(pageMetadata(messages, conv.id, key));
    start = end;
  }
  return pages;
}

export async function loadHistoryPage(page: HistoryPageRef, conversationId: string): Promise<TimelineMessage[]> {
  const read = window.zeroDesktop?.workspace.readHistoryPage;
  if (!read) throw new Error("History unavailable");
  const { version, messages } = JSON.parse(await read(page.key)) as { version: number; messages: TimelineMessage[] };
  if (version !== 1 || !Array.isArray(messages) || messages.length !== page.count ||
      messages[0]?.id !== page.firstId || messages.at(-1)?.id !== page.lastId) {
    throw new Error("Incomplete history page");
  }
  // Forks share immutable pages but own their artifact IDs and cannot control
  // the original workers. These objects were parsed for this reader alone.
  if (page.ownerId !== conversationId) for (const m of messages) if (m.role === "assistant") {
    for (const b of m.blocks) {
      if (b.kind === "tool_call") b.inherited = true;
      if (b.kind === "artifact_ref") {
        b.artifactId = page.artifactIds?.[b.artifactId] ?? b.artifactId;
        b.id = "art-ref-" + b.artifactId;
      }
    }
  }
  return messages;
}

// One user request can contain hundreds of iterations. Move only the closed,
// collapsible details of older iterations, never the text of a live reply.
function closedDetail(block: AssistantBlock) {
  if (block.kind === "thinking" && !block.streaming) return block.content;
  if (block.kind !== "tool_call" || block.status !== "success" || block.input.background) return;
  // Leave outcome, file mutation and screenshot payloads available for
  // status cards, callback matching and artifact discovery.
  if (block.name === "exec" || block.name === "mcp" ||
      (block.name === "fs" && (block.input.action === "read" || block.input.action === "list"))) return block.output;
}

export async function archiveDetails(messages: TimelineMessage[], write: WritePage, keepBlocks = 24) {
  const archived = new Map<AssistantBlock, HistoryDetail>();
  const pending: { block: AssistantBlock; text: string }[] = [];
  let chars = 0;
  for (const msg of messages) {
    if (msg.role !== "assistant") continue;
    for (let i = 0; i < msg.blocks.length - keepBlocks; i++) {
      const block = msg.blocks[i];
      const text = closedDetail(block);
      if (!text || text.length < 256) continue;
      chars += text.length;
      pending.push({ block, text });
    }
  }
  if (chars < PAGE_CHARS) return archived;
  for (let start = 0; start < pending.length;) {
    let end = start;
    let size = 0;
    do { size += pending[end++].text.length; } while (end < pending.length && size < PAGE_CHARS);
    const group = pending.slice(start, end);
    const key = await write(JSON.stringify({ version: 1, details: group.map(item => item.text) }));
    if (!keyFormat.test(key)) throw new Error("Invalid history detail key");
    group.forEach(({ block }, index) => archived.set(block, { key, index }));
    start = end;
  }
  return archived;
}

function releaseDetails(m: TimelineMessage, archived: Map<AssistantBlock, HistoryDetail>): TimelineMessage {
  if (!archived.size || m.role !== "assistant" || !m.blocks.some(b => archived.has(b))) return m;
  const blocks = m.blocks.map(b => {
    const archivedDetail = archived.get(b);
    if (!archivedDetail) return b;
    if (b.kind === "thinking") return { ...b, content: "", archivedDetail };
    if (b.kind === "tool_call") return { ...b, output: undefined, archivedDetail };
    return b;
  });
  return { ...m, blocks };
}

// Reconcile by object identity after asynchronous I/O. Concurrent events may
// have appended a reply, edited an earlier block or deleted the entire chat.
export function publishHistory(
  original: Conversation, current: Conversation, count: number,
  pages: HistoryPageRef[], archived: Map<AssistantBlock, HistoryDetail>,
): Conversation {
  // A legacy navigation index may have been backfilled while writing.
  // Preserve those metadata updates, but reject a changed page sequence.
  const before = original.historyPages;
  const samePages = current.historyPages === before ||
    (current.historyPages && before && current.historyPages.length === before.length &&
      current.historyPages.every((p, i) => p.key === before[i].key));
  if (current.id !== original.id || !samePages ||
      original.messages.slice(0, count).some((m, i) => current.messages[i] !== m)) return current;
  // Never evict a prefix without a complete ordered set of references.
  let covered = 0;
  for (const page of pages) {
    if (page.firstId !== current.messages[covered]?.id ||
        page.lastId !== current.messages[covered + page.count - 1]?.id) return current;
    covered += page.count;
  }
  if (covered !== count) return current;
  let changed = count > 0;
  const messages = current.messages.slice(count).map(m => {
    const updated = releaseDetails(m, archived);
    if (updated !== m) changed = true;
    return updated;
  });
  return changed ? {
    ...current, messages,
    ...(pages.length && { historyPages: [...(current.historyPages ?? []), ...pages] }),
  } : current;
}

// Readers of the same chunk share only in-flight work, not a permanent cache.
const reads = new Map<string, Promise<string[]>>();
export async function loadHistoryDetail(ref: HistoryDetail) {
  const read = window.zeroDesktop?.workspace.readHistoryPage;
  if (!read || !validDetail(ref)) throw new Error("History unavailable");
  let request = reads.get(ref.key);
  if (!request) {
    request = read(ref.key).then(data => {
      const page = JSON.parse(data);
      if (page.version !== 1 || !Array.isArray(page.details)) throw new Error("Invalid history detail");
      return page.details as string[];
    }).finally(() => reads.delete(ref.key));
    reads.set(ref.key, request);
  }
  const text = (await request)[ref.index];
  if (typeof text !== "string") throw new Error("Missing history detail");
  return text;
}
