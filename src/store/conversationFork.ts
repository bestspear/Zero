import type { ArtifactDocument, Conversation, ForkSessionSnapshot } from "../types/agent";

export function replyArtifactId(conversationId: string, messageId: string) {
  return `reply:${conversationId}:${messageId}`;
}

export function branchTitle(source: Conversation, conversations: Conversation[], zh: boolean) {
  const prefix = zh ? "分支" : "Fork";
  const title = source.title.replace(/^(?:分支|Fork)(?: \d+)? · /, "");
  const taken = new Set(conversations.filter(c => c.projectId === source.projectId).map(c => c.title));
  let candidate = prefix + " · " + title;
  for (let n = 2; taken.has(candidate); n++) candidate = prefix + " " + n + " · " + title;
  return candidate;
}

/** The main process owns model history. Copy the visible timeline and documents
 * separately, without leaving any live controls bound to the original run. */
export function forkTimeline(
  source: Conversation,
  documents: Record<string, ArtifactDocument>,
  id: string,
  title: string,
  snapshot: ForkSessionSnapshot
) {
  const branch: Conversation = {
    ...structuredClone(source),
    id, title, titleIsCustom: true, titleColor: undefined, pinned: false, unreadCompletion: undefined,
    workspacePath: snapshot.workspacePath,
    createdAt: snapshot.createdAt, updatedAt: snapshot.createdAt, lastUserInputAt: snapshot.createdAt,
    status: "idle", liveFocus: undefined, liveRetry: undefined, activeRunId: undefined, loopRound: undefined,
  };
  const pending = new Set(snapshot.pendingRunIds);
  const keys = new Map<string, string>();
  const from = "artifact:" + encodeURIComponent(source.id) + ":";
  const to = "artifact:" + encodeURIComponent(id) + ":";
  const messages: Conversation["messages"] = [];
  for (const [i, message] of branch.messages.entries()) {
    const next = branch.messages[i + 1];
    if (message.role === "user" && next?.role === "assistant" && pending.has(next.runId)) continue;
    const messageId = "msg-" + id + "-" + i;
    if (message.role === "assistant") {
      if (pending.has(message.runId)) continue;
      const live = message.status === "streaming" || message.status === "waiting_approval";
      if (live) message.status = "done";
      message.runId = "run-" + id + "-" + i;
      message.blocks = message.blocks.filter(b => b.kind !== "approval" || b.status !== "pending");
      if (live && !message.blocks.length) continue;
      keys.set(replyArtifactId(source.id, message.id), replyArtifactId(id, messageId));
      for (const b of message.blocks) {
        if (b.kind === "thinking") b.streaming = false;
        if (b.kind === "approval") b.runId = message.runId;
        if (b.kind === "tool_call") {
          b.inherited = true;
          if (b.status === "running") b.status = "snapshot";
        }
      }
    }
    message.id = messageId;
    messages.push(message);
  }
  branch.messages = messages;

  // Keep provider-local keys for future artifact writes. Child-agent documents
  // have their own namespace, and saved replies follow the new message IDs.
  const copies: Record<string, ArtifactDocument> = {};
  for (const doc of Object.values(documents)) {
    if (doc.conversationId !== source.id) continue;
    // Immutable page messages keep their IDs, while their saved replies
    // still belong to the new conversation.
    const replyPrefix = "reply:" + source.id + ":";
    const key = keys.get(doc.id) ?? (doc.id.startsWith(replyPrefix)
      ? replyArtifactId(id, doc.id.slice(replyPrefix.length))
      : doc.id.startsWith(from) ? to + doc.id.slice(from.length) : to + doc.id);
    keys.set(doc.id, key);
    copies[key] = { ...doc, id: key, conversationId: id };
  }
  for (const page of branch.historyPages ?? []) {
    if (page.artifactIds) {
      for (const [original, current] of Object.entries(page.artifactIds)) {
        page.artifactIds[original] = keys.get(current) ?? to + current;
      }
    }
    for (const command of page.commands) command.inherited = true;
  }
  for (const msg of messages) {
    if (msg.role !== "assistant") continue;
    for (const b of msg.blocks) {
      if (b.kind !== "artifact_ref") continue;
      b.artifactId = keys.get(b.artifactId) ?? to + b.artifactId;
      b.id = "art-ref-" + b.artifactId;
    }
  }
  return { branch, copies };
}
