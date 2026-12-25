import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, readFileSync, renameSync, rmSync } from "node:fs";
import { createRequire } from "node:module";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { after, test } from "node:test";
import { build } from "esbuild";

const root = mkdtempSync(join(tmpdir(), "zero-fork-"));
after(() => rmSync(root, { recursive: true, force: true }));
await build({
  entryPoints: ["electron/agent/sessionStore.ts", "src/store/conversationFork.ts"],
  platform: "node", bundle: true, outdir: root, entryNames: "[name]", outExtension: { ".js": ".cjs" },
});
const require = createRequire(import.meta.url);
const { SessionStore } = require(join(root, "sessionStore.cjs"));
const { branchTitle, forkTimeline, replyArtifactId } = require(join(root, "conversationFork.cjs"));

test("nested forks preserve separate worker documents and exclude turns awaiting adoption", () => {
  const ids = ["artifact:root:report", "artifact:child:report", "reply:root:m1"];
  const docs = Object.fromEntries(ids.map((id, i) => [id, { id, conversationId: "root", content: "doc" + i }]));
  const source = {
    id: "root", projectId: "project", title: "Chat", titleColor: "blue", status: "running",
    activeRunId: "adopting", liveRetry: { id: "reconnect" }, unreadCompletion: true,
    messages: [
      { role: "user", id: "u1", content: "original", attachments: [{ name: "a.png" }] },
      { role: "assistant", id: "m1", runId: "first", status: "done", blocks: [
        { kind: "text", content: "saved" },
        ...ids.slice(0, 2).map(artifactId => ({ kind: "artifact_ref", artifactId })),
      ] },
      { role: "user", id: "u2", content: "submitted during callback wakeup" },
      { role: "assistant", id: "m2", runId: "adopting", status: "streaming", blocks: [] },
    ],
  };
  const input = { createdAt: 55, workspacePath: "/test", pendingRunIds: ["adopting"] };
  const { branch, copies } = forkTimeline(source, docs, "fork", branchTitle(source, [source], false), input);
  assert.equal(branch.titleColor, undefined);
  assert.equal(source.titleColor, "blue");
  assert.equal(branch.unreadCompletion, undefined);
  assert.equal(source.unreadCompletion, true);
  assert.equal(branch.status, "idle");
  assert.equal(branch.messages.length, 2);
  assert.equal(branch.liveRetry, undefined);
  assert.equal(branch.activeRunId, undefined);
  branch.messages[0].attachments[0].name = "b.png";
  assert.equal(source.messages[0].attachments[0].name, "a.png");
  const nested = forkTimeline(branch, copies, "nested", branchTitle(branch, [source, branch], false), input);
  assert.equal(nested.branch.title, "Fork 2 · Chat");
  assert.equal(Object.keys(nested.copies).length, 3);
  const inherited = nested.branch.messages[1];
  assert.equal(nested.copies[replyArtifactId("nested", inherited.id)].content, "doc2");
  assert.equal(inherited.blocks[1].artifactId, "artifact:nested:report");
  assert.equal(inherited.blocks[2].artifactId, "artifact:nested:artifact:child:report");
  assert.equal(nested.copies[inherited.blocks[2].artifactId].content, "doc1");
});

function setup(t) {
  const dir = mkdtempSync(join(root, "history-"));
  const store = new SessionStore(dir);
  t.after(() => store.flushSync());
  const source = store.getOrCreate({
    id: "main", title: "Original", workspacePath: dir, firstUserPrompt: "Original request ".repeat(20).trim(),
  });
  source.status = "running";
  source.middleMessages.push({ role: "user", content: "Compare the images", timestamp: 1 });
  return { dir, store, source };
}

test("fork keeps the full compressed context, model calibration and signed history across restart", (t) => {
  const { dir, store, source } = setup(t);
  const context = {
    originalUserRequest: source.originalUserRequest,
    workspacePath: dir,
    latestUserPrompt: "Compare the images",
    currentPlan: [{ id: "compare", title: "Compare", status: "in_progress" }],
    pinnedOverrides: { hardConstraints: ["Read only"], allowedTools: ["file.read"] },
    compactedSummary: "Earlier images were taken at noon.",
    compactionCount: 3,
    lastMeasuredPromptTokens: 234567,
    lastMeasuredEstimatedTokens: 210110,
    lastMeasuredProviderId: "local",
    lastMeasuredModel: "vision",
    lastRunConfig: { providerId: "local", model: "vision", mode: "planning", locale: "zh-CN" },
    skillAuthoringActive: true,
  };
  Object.assign(source, context);
  source.middleMessages[0].images = [
    { path: join(dir, "photo.png"), name: "photo.png", mimeType: "image/png", base64: "cached-image-bytes" },
  ];
  source.middleMessages.push(
    {
      role: "assistant", content: "Checking the files", timestamp: 2, thinking: "Compare",
      anthropicThinkingBlocks: [{ type: "thinking", thinking: "Compare", signature: "signed-block" }],
      geminiThoughtSignature: "signed-turn",
      toolCalls: [{ id: "read", name: "file.read", args: { path: "notes.txt" }, thoughtSignature: "signed-call" }],
    },
    { role: "tool", toolName: "file.read", toolCallId: "read", content: "Notes", status: "success", timestamp: 3 },
    { role: "assistant", content: "I found the notes", thinking: "Summarize", timestamp: 4 },
    { role: "user", content: "Worker report already consumed", synthetic: true, timestamp: 5 },
  );
  source.pendingCallbacks.push({
    id: "cb", taskId: "task", kind: "subagent", targetSessionId: "main", label: "worker",
    status: "completed", summary: "Unread report", payload: {}, createdAt: 6,
  });
  source.pendingInterjections.push({ id: "later", prompt: "Still queued", createdAt: 7 });
  const before = structuredClone(source);
  const fork = store.forkSession("main", "branch", "Alternative");
  assert.ok(fork);
  assert.deepEqual(source, before);
  const expectedHistory = structuredClone(before.middleMessages);
  delete expectedHistory[0].images[0].base64;
  assert.equal(readFileSync(join(dir, "sessions.json"), "utf8").includes("cached-image-bytes"), false);
  const reloaded = new SessionStore(dir);
  for (const copy of [fork, reloaded.get("branch")]) {
    assert.equal(copy.id, "branch");
    assert.equal(copy.title, "Alternative");
    assert.equal(copy.role, "primary");
    assert.equal(copy.depth, 0);
    assert.equal(copy.status, "idle");
    assert.deepEqual(copy.pendingCallbacks, []);
    assert.deepEqual(copy.pendingInterjections ?? [], []);
    for (const [key, expected] of Object.entries(context)) assert.deepEqual(copy[key], expected, key);
    assert.deepEqual(copy.middleMessages, copy === fork ? before.middleMessages : expectedHistory);
  }
  fork.currentPlan[0].status = "done";
  fork.pinnedOverrides.hardConstraints.push("No comments");
  fork.lastRunConfig.model = "other";
  fork.middleMessages[0].images[0].name = "new.png";
  fork.middleMessages[1].toolCalls[0].args.path = "other.txt";
  fork.middleMessages[1].anthropicThinkingBlocks[0].signature = "changed";
  assert.deepEqual(store.get("main"), before);
  store.deleteSession("main");
  assert.equal(new SessionStore(dir).get("branch").currentPlan[0].status, "done");
});

test("fork freezes the streamed answer once while the source keeps receiving tokens", (t) => {
  const { dir, store, source } = setup(t);
  const partialText = "The first image shows\na tree";
  const before = structuredClone(source.middleMessages);
  const fork = store.forkSession("main", "branch", "In progress", { partialText });
  assert.deepEqual(source.middleMessages, before);
  assert.equal(source.status, "running");
  source.middleMessages.push({ role: "assistant", content: partialText + " in bloom", timestamp: 2 });
  store.update(source);
  store.flushSync();
  const reloaded = new SessionStore(dir);
  for (const copy of [fork, reloaded.get("branch")]) {
    assert.equal(copy.status, "idle");
    assert.deepEqual(copy.middleMessages.map(m => [m.role, m.content]), [
      ["user", before[0].content], ["assistant", partialText],
    ]);
  }
  assert.equal(reloaded.get("main").middleMessages.at(-1).content, partialText + " in bloom");
});

test("fork pairs parallel tool calls in declaration order and closes only unanswered calls", (t) => {
  const { dir, store, source } = setup(t);
  source.middleMessages.push({
    role: "assistant", content: "", timestamp: 2,
    toolCalls: ["saved", "first", "pending", "last"].map(id => ({ id, name: "file.read", args: { path: id } })),
  });
  source.middleMessages.push({
    role: "tool", toolName: "file.read", toolCallId: "saved", content: "Saved result", status: "success", timestamp: 3,
  });
  const toolResults = ["last", "unrelated", "first"].map(toolCallId => ({
    role: "tool", toolName: "file.read", toolCallId, content: "Result " + toolCallId, status: "success", timestamp: 3,
  }));
  const before = structuredClone(source);
  const fork = store.forkSession("main", "branch", "Reading", { toolResults });
  assert.deepEqual(source, before);
  toolResults[0].content = "late change";
  for (const copy of [fork, new SessionStore(dir).get("branch")]) {
    const results = copy.middleMessages.slice(2);
    assert.deepEqual(results.map(m => [m.role, m.toolCallId, m.status]), [
      ["tool", "saved", "success"], ["tool", "first", "success"],
      ["tool", "pending", "error"], ["tool", "last", "success"],
    ]);
    assert.equal(results[0].content, "Saved result");
    assert.equal(results[1].content, "Result first");
    assert.equal(results[2].toolName, "file.read");
    assert.ok(results[2].content.trim());
    assert.equal(results[3].content, "Result last");
  }
});

test("fork detaches stale task bindings and never becomes an automatic restart candidate", (t) => {
  const { dir, store, source } = setup(t);
  Object.assign(source, {
    status: "interrupted", stopReason: "process_shutdown", errorMessage: "disconnected",
    taskId: "stale-task", parentSessionId: "stale-parent", depth: 2,
  });
  const before = structuredClone(source);
  const fork = store.forkSession("main", "branch", "Continue separately");
  assert.deepEqual(source, before);
  const reloaded = new SessionStore(dir);
  for (const copy of [fork, reloaded.get("branch")]) {
    assert.equal(copy.status, "idle");
    assert.equal(copy.depth, 0);
    for (const key of ["stopReason", "errorMessage", "taskId", "parentSessionId"]) assert.equal(copy[key], undefined);
  }
  assert.deepEqual(reloaded.listResumableSessions().map(s => s.id), ["main"]);
});

test("fork rejects missing sources, child sessions and ID collisions without touching existing history", (t) => {
  const { dir, store, source } = setup(t);
  const child = store.createSubagentSession({
    id: "worker", parentSessionId: "main", depth: 1, title: "Worker", workspacePath: dir,
    originalUserRequest: "Read a file", initialPlan: [], pinnedOverrides: {},
  });
  const before = structuredClone([source, child]);
  for (const [from, to] of [["missing", "branch"], ["worker", "branch"], ["main", "worker"], ["main", "main"]]) {
    assert.equal(store.forkSession(from, to, "Rejected"), null);
  }
  assert.deepEqual([store.get("main"), store.get("worker")], before);
  assert.equal(store.get("branch"), null);
});

test("forking the oldest history at capacity keeps both independent roots across saves", (t) => {
  const { dir, store, source } = setup(t);
  source.status = "completed";
  source.updatedAt = 0;
  for (let i = 1; i < 120; i++) {
    store.getOrCreate({ id: "recent-" + i, workspacePath: dir, firstUserPrompt: "New chat" }).updatedAt = i;
  }
  assert.ok(store.forkSession("main", "branch", "Fork"));
  assert.equal(store.get("main"), source);
  const reloaded = new SessionStore(dir);
  reloaded.flushSync();
  assert.deepEqual(new SessionStore(dir).get("main").middleMessages, source.middleMessages);
  assert.deepEqual(reloaded.deleteSession("branch"), ["branch"]);
  assert.ok(reloaded.get("main"));
});

test("rolling back a fork at capacity does not evict unrelated conversations", (t) => {
  const { dir, store } = setup(t);
  for (let i = 1; i < 120; i++) {
    store.getOrCreate({ id: "old-" + i, workspacePath: dir, firstUserPrompt: "Earlier chat" }).updatedAt = i;
  }
  assert.ok(store.forkSession("main", "branch", "Temporary"));
  store.deleteSession("branch");
  assert.equal(new SessionStore(dir).get("old-1").originalUserRequest, "Earlier chat");
});

test("a failed atomic save rolls the fork back and the same branch ID can be retried", (t) => {
  const { dir, store, source } = setup(t);
  // Fill the 120-session retention window so a failed flush would also prune the oldest record.
  for (let i = 1; i < 120; i++) {
    store.getOrCreate({ id: "old-" + i, workspacePath: dir, firstUserPrompt: "Older chat" }).updatedAt = i;
  }
  store.flushSync();
  const file = join(dir, "sessions.json");
  const backup = file + ".saved";
  renameSync(file, backup);
  mkdirSync(file); // Force rename failure even when tests run with elevated permissions.
  const before = structuredClone(source);
  try {
    assert.throws(() => store.forkSession("main", "branch", "Failed"));
    assert.equal(store.get("branch"), null);
    assert.ok(store.get("old-1"));
    assert.deepEqual(store.get("main"), before);
  } finally {
    rmSync(file, { recursive: true, force: true });
    renameSync(backup, file);
  }
  assert.equal(new SessionStore(dir).get("branch"), null);
  assert.ok(store.forkSession("main", "branch", "Retry"));
  assert.equal(new SessionStore(dir).get("branch").title, "Retry");
});
