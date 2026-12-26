import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { createRequire } from "node:module";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { after, beforeEach, test } from "node:test";
import { setImmediate as tick } from "node:timers/promises";
import { build } from "esbuild";

const dir = mkdtempSync(join(tmpdir(), "zero-concurrent-ui-"));
const outfile = join(dir, "store.cjs");
await build({
  stdin: {
    resolveDir: process.cwd(),
    contents: `export { saveWorkspaceOnClose, useAppStore } from "./src/store/useAppStore";
      export { watchTaskCompletions } from "./src/store/taskCompletions";
      export * from "./src/store/sessionSelectors";`,
  },
  bundle: true, platform: "node", outfile,
});
const { saveWorkspaceOnClose, useAppStore: store, watchTaskCompletions } = createRequire(import.meta.url)(outfile);
const { createSidebarSelector, activeSessionInfo, selectBackgroundActivity, visibleProjectSessions } = createRequire(import.meta.url)(outfile);
const state = store.getState;
const main = () => state().conversations.find(c => c.id === "main");
const last = () => main().messages.at(-1);
const queue = () => state().queuedMessagesByConversation.main ?? [];
const sub = () => state().subagentsById.child;
const agentConfig = {
  providers: [{ id: "p", enabled: true, name: "test", apiKey: "test", models: [{ id: "m", enabled: true }] }],
};
let sent;
let agent;
let time;
const event = (type, fields = {}) => state().applyAgentEvent({
  type, runId: main().activeRunId, conversationId: "main", timestamp: ++time, ...fields,
});
const callback = (id, status = "completed") => event("callback_received", {
  runId: "cb-ev-" + id,
  callback: {
    taskId: "task-" + id, id, status, targetSessionId: "main", sourceSessionId: "sub-" + id,
    kind: "subagent", label: id, summary: id, payload: { result: { finalOutput: "result-" + id } },
  },
});
const child = (type, fields = {}) => event(type, {
  runId: "child-run", conversationId: "child", parentConversationId: "main", isSubagentEvent: true, ...fields,
});
const spawn = () => child("subagent_spawned", { title: "worker", task: "sample", taskId: "job" });

beforeEach(() => {
  time = 0;
  sent = [];
  agent = {
    startRun: async request => sent.push(request),
    interjectSession: async () => ({ ok: true, mode: "interjected" }),
  };
  global.window = { zeroDesktop: { agent }, localStorage: { setItem() {} } };
  store.setState({
    ...store.getInitialState(), agentConfig, activeConversationId: "main",
    conversations: [{ id: "main", title: "test", messages: [], status: "idle" }],
  }, true);
});
after(() => {
  delete global.window;
  rmSync(dir, { recursive: true, force: true });
});

function observeCompletions(t) {
  // Drain the store's pending save before switching to an isolated clock.
  saveWorkspaceOnClose();
  t.mock.timers.enable({ apis: ["setTimeout"] });
  const notices = [];
  t.after(watchTaskCompletions(task => notices.push(task)));
  return notices;
}

test("compact project view keeps foreground, approval and background work plus two idle chats in input order", () => {
  const rows = ["running", "recent", "approval", "previous", "older", "command", "subagent"].map(id => ({
    id, status: id === "approval" ? "waiting_approval" : id === "running" ? "running" : "idle",
  }));
  const activity = selectBackgroundActivity({
    runningTasks: [{ status: "running", callbackSessionId: "command" }],
    subagentsById: { worker: { status: "running", id: "worker", parentConversationId: "subagent", messages: [] } },
  });
  const view = project => visibleProjectSessions(rows, project, activity).map(row => row.id);
  assert.deepEqual(view({ sessionLimit: 5 }), ["running", "recent", "approval", "previous", "older"]);
  assert.deepEqual(view({ compactSessions: true, sessionLimit: 5 }),
    ["running", "recent", "approval", "previous", "command", "subagent"]);
  assert.deepEqual(view({ collapsed: true, compactSessions: true }), []);
  assert.equal(visibleProjectSessions(rows, {}, activity), rows);
});

test("each background completion stays unread until that conversation is viewed", t => {
  const notices = observeCompletions(t);
  const rows = createSidebarSelector();
  store.setState({ conversations: [main(), { ...main(), id: "b" }, { ...main(), id: "c" }] });
  const unread = () => rows(state()).filter(c => c.unreadCompletion).map(c => c.id);
  for (const conversationId of ["main", "b", "c"]) {
    const run = { conversationId, runId: "reply-" + conversationId };
    event("run_started", run);
    event("run_completed", { ...run, completedResponse: true });
  }
  assert.deepEqual(unread(), []);
  t.mock.timers.tick(250);
  assert.equal(notices.length, 3);
  assert.deepEqual(unread(), ["b", "c"]);
  const before = rows(state());
  store.setState({ activeConversationId: "c" });
  assert.deepEqual(unread(), ["b"]);
  assert.equal(rows(state())[1], before[1]);
  assert.equal(rows(state())[2].lastUserInputAt, before[2].lastUserInputAt);
  store.setState({ activeConversationId: "b" });
  store.setState({ activeConversationId: "main" });
  assert.deepEqual(unread(), []);
});

test("closing during the notification delay preserves only unseen, finished conversations", t => {
  let saved;
  window.localStorage.setItem = (key, value) => {
    if (key === "zero.workspaceState.v2") saved = JSON.parse(value);
  };
  const notices = observeCompletions(t);
  store.setState({
    conversations: [main(), ...["first", "second", "worker"].map(id => ({ ...main(), id }))],
    runningTasks: [{ kind: "command", callbackSessionId: "worker", status: "running" }],
  });
  const complete = conversationId => {
    const run = { conversationId, runId: "close-" + conversationId };
    event("run_started", run);
    event("run_completed", { ...run, completedResponse: true });
  };
  complete("first");
  complete("second");
  complete("main");
  complete("worker");
  const unread = snapshot => snapshot.conversations.filter(c => c.unreadCompletion).map(c => c.id);
  assert.deepEqual(unread(state()), []);
  saveWorkspaceOnClose();
  assert.deepEqual(unread(saved), ["first", "second"]);
  t.mock.timers.tick(250);
  assert.deepEqual(notices, []);
});

test("a short visit during the notification delay counts, a covered chat remains unseen", t => {
  observeCompletions(t);
  store.setState({ conversations: [main(), { ...main(), id: "other" }], activeConversationId: "other" });
  event("run_started", { runId: "quick" });
  event("run_completed", { completedResponse: true });
  store.setState({ activeConversationId: "main" });
  store.setState({ activeConversationId: "other" });
  t.mock.timers.tick(250);
  assert.ok(!main().unreadCompletion);
  store.setState({ activeConversationId: "main", browserFullView: true });
  event("run_started", { runId: "covered" });
  event("run_completed", { completedResponse: true });
  t.mock.timers.tick(250);
  assert.ok(main().unreadCompletion);
  store.setState({ browserFullView: false });
  assert.ok(!main().unreadCompletion);
});

test("completion alerts ignore stale, repeated, replayed and non-response events", t => {
  const notices = observeCompletions(t);
  const reply = { completedResponse: true };
  event("run_started", { runId: "live" });
  event("run_completed", { ...reply, runId: "stale" });
  t.mock.timers.tick(1000);
  assert.deepEqual(notices, []);
  event("run_completed", reply);
  t.mock.timers.tick(1000);
  event("run_completed", { ...reply, runId: "live" });
  t.mock.timers.tick(1000);
  assert.deepEqual(notices, [{ conversationId: "main", runId: "live" }]);

  store.setState({ activeConversationId: "other" });
  for (const type of ["run_cancelled", "run_error", "run_completed"]) {
    event("run_started", { runId: type });
    event(type);
    t.mock.timers.tick(1000);
  }
  event("run_started", { runId: "old" });
  state().applyAgentEvent({
    type: "run_completed", conversationId: "main", runId: "old", timestamp: ++time, ...reply,
  }, true);
  t.mock.timers.tick(1000);
  event("run_started", { runId: "blocked" });
  event("steps_updated", { steps: [{ id: "a", title: "needs input", status: "failed" }] });
  event("run_completed", reply);
  t.mock.timers.tick(1000);
  assert.equal(notices.length, 1);
  assert.ok(!main().unreadCompletion);
});

test("a queue and worker continuation announce only the final owner reply", async t => {
  const notices = observeCompletions(t);
  await state().sendPrompt("first");
  state().enqueuePrompt("second");
  store.setState({ activeConversationId: "other" });
  event("run_completed", { completedResponse: true });
  t.mock.timers.tick(1000);
  await tick();
  assert.equal(sent.length, 2);
  assert.ok(!main().unreadCompletion);
  spawn();
  event("run_completed", { completedResponse: true });
  t.mock.timers.tick(1000);
  assert.deepEqual(notices, []);
  assert.ok(!main().unreadCompletion);
  child("run_completed", { completedResponse: true });
  callback("a");
  event("run_started", { runId: "run-cb-42-a" });
  t.mock.timers.tick(1000);
  assert.deepEqual(notices, []);
  event("run_completed", { completedResponse: true });
  t.mock.timers.tick(1000);
  assert.deepEqual(notices, [{ conversationId: "main", runId: "run-cb-42-a" }]);
  assert.ok(main().unreadCompletion);
});

test("waiting for background work in one chat does not delay another chat's alert", t => {
  const notices = observeCompletions(t);
  store.setState({
    conversations: [main(), { ...main(), id: "other" }],
    runningTasks: [{ id: "cmd", kind: "command", callbackSessionId: "main", status: "running" }],
  });
  for (const conversationId of ["main", "other"]) {
    const fields = { conversationId, runId: "run-" + conversationId };
    event("run_started", fields);
    event("run_completed", { ...fields, completedResponse: true });
  }
  t.mock.timers.tick(1000);
  assert.deepEqual(notices, [{ conversationId: "other", runId: "run-other" }]);
  store.setState({ runningTasks: [] });
  t.mock.timers.tick(1000);
  assert.deepEqual(notices.map(n => n.conversationId), ["other", "main"]);
});

test("primary loop rounds ignore worker, stale and final measurements and reset for the next run", async () => {
  await state().sendPrompt("first");
  const runId = main().activeRunId;
  const breakdown = { totalTokens: 100, contextWindowTokens: 512000 };
  event("context_updated", { breakdown, loopRound: 1 });
  spawn();
  child("context_updated", { breakdown, loopRound: 8 });
  event("context_updated", { breakdown, loopRound: 5, runId: "older" });
  assert.equal(main().loopRound, 1);
  event("context_updated", { breakdown, loopRound: 2 });
  event("context_updated", { breakdown });
  event("run_completed");
  assert.equal(main().loopRound, 2);
  await state().sendPrompt("second");
  assert.equal(main().loopRound, undefined);
  event("context_updated", { breakdown, loopRound: 3, runId });
  assert.equal(main().loopRound, undefined);
  event("context_updated", { breakdown, loopRound: 1 });
  event("run_cancelled");
  assert.equal(main().loopRound, 1);
});

test("one idle continuation integrates the whole callback burst without hiding a user message", async () => {
  await state().sendPrompt("initial");
  event("text_delta", { blockId: "answer", delta: "in progress" });
  event("run_completed");
  callback("a");
  callback("b", "failed");
  callback("c");
  event("run_started", { runId: "run-cb-123-a" });
  callback("b", "failed");
  event("text_delta", { blockId: "continued", delta: "combined result" });
  event("run_completed");
  assert.equal(main().messages.length, 3);
  assert.equal(main().messages[0].content, "initial");
  assert.equal(main().messages[1].blocks[0].content, "in progress");
  assert.deepEqual(last().blocks.map(b => b.id), ["cb-block-a", "cb-block-b", "cb-block-c", "continued"]);
});

test("retry resets only the current stream and keeps worker results, steering and FIFO separate", async () => {
  await state().sendPrompt("original");
  const oldRun = main().activeRunId;
  event("text_delta", { blockId: "earlier", delta: "earlier text" });
  event("text_delta", { blockId: "attempt", delta: "partial" });
  spawn();
  child("text_delta", { blockId: "worker", delta: "worker partial" });
  state().enqueuePrompt("queued");
  callback("a");
  child("block_reset", { blockId: "worker" });
  event("block_reset", { blockId: "attempt" });
  event("focus_updated", { focus: "reconnecting" });
  await state().interjectPrompt("steer");
  const [item] = state().pendingInterjectionsByConversation.main;
  event("interjection_absorbed", { interjectionId: item.id, prompt: item.prompt, continuationRunId: "steered" });
  assert.notEqual(main().liveFocus, "reconnecting");
  event("run_completed", { runId: oldRun });
  event("text_delta", { blockId: "attempt", delta: "stale", runId: oldRun });
  child("text_delta", { blockId: "worker", delta: "worker recovered" });
  child("run_completed");
  callback("b");
  event("text_delta", { blockId: "answer", delta: "final" });
  await tick();
  assert.deepEqual(sent.map(r => r.prompt), ["original"]);
  assert.equal(main().activeRunId, "steered");
  assert.deepEqual(main().messages[1].blocks.map(b => b.id), ["earlier", "cb-block-a"]);
  assert.deepEqual(main().messages.filter(m => m.role === "user").map(m => m.content), ["original", "steer"]);
  assert.deepEqual(last().blocks.map(b => b.id), ["cb-block-b", "answer"]);
  assert.equal(sub().messages[0].blocks[0].content, "worker recovered");
  event("run_completed");
  await tick();
  assert.deepEqual(sent.map(r => r.prompt), ["original", "queued"]);
  assert.deepEqual(queue(), []);
});

test("a callback and a replayed start preserve the primary approval gate", async () => {
  await state().sendPrompt("original");
  event("approval_requested", { approvalId: "approval", title: "write", description: "file", risk: "high" });
  callback("first");
  event("run_started");
  callback("second");
  assert.equal(main().status, "waiting_approval");
  assert.equal(last().status, "waiting_approval");
  assert.equal(last().blocks[0].status, "pending");
  assert.deepEqual(last().blocks.map(b => b.id), ["approval", "cb-block-first", "cb-block-second"]);
});

test("a prior completion microtask cannot release the queue after an intervening failure", async () => {
  await state().sendPrompt("original");
  state().enqueuePrompt("queued");
  event("run_completed");
  callback("a");
  event("run_started", { runId: "run-cb-42-a" });
  event("run_error", { message: "connection timed out" });
  await tick();
  assert.equal(sent.length, 1);
  assert.equal(queue()[0].held, true);
  assert.equal(main().status, "idle");
});

test("a slow task poll cannot resurrect a worker after a newer update", async () => {
  let resolve;
  agent.listTasks = () => new Promise(done => { resolve = done; });
  const poll = state().refreshRunningTasks();
  store.setState({ runningTasks: [] });
  resolve([{ id: "worker", status: "running" }]);
  await poll;
  assert.deepEqual(state().runningTasks, []);
});

test("a terminal snapshot closes a worker even if its last event was missed on reconnect", async () => {
  spawn();
  child("text_delta", { blockId: "part", delta: "first" });
  agent.listSubagentSessions = async () => [{
    id: "child", title: "worker", taskId: "job", parentSessionId: "main", status: "completed",
    currentPlan: [], originalUserRequest: "sample", createdAt: 1, updatedAt: 9,
    middleMessages: [{ role: "assistant", content: "first and last" }],
  }];
  await state().loadSubagentsForConversation("main");
  assert.equal(sub().status, "completed");
  assert.equal(sub().messages[0].status, "done");
  assert.deepEqual(sub().messages[0].blocks.map(b => b.content), ["first and last"]);
});

function mockReconnect(pending, { activeRuns = [], events = [] } = {}) {
  const subscribe = () => () => {};
  Object.assign(agent, {
    getConfig: async () => agentConfig,
    getSkills: async () => ({}),
    listCoreTools: async () => [],
    listMcpServers: async () => [],
    listTasks: async () => [],
    listSubagentSessions: async () => [],
    listSessions: async () => [{ id: "main", role: "primary", pendingInterjections: pending }],
    attachRenderer: async () => ({ activeRuns, events }),
    triggerAutoResume: async () => ({ autoResumedIds: [], resumable: [] }),
    onEvent: subscribe, onTasksChanged: subscribe, onResumableChanged: subscribe,
    onSkillsChanged: subscribe, onMcpChanged: subscribe,
  });
}

async function liveEvents(t) {
  t.mock.timers.enable({ apis: ["setTimeout"] });
  mockReconnect([]);
  let publish;
  agent.onEvent = listener => { publish = listener; return () => {}; };
  agent.cancelSession = async () => {};
  agent.listResumableSessions = async () => [];
  const dispose = await state().initAgent();
  t.after(dispose);
  const send = (type, fields = {}) => publish({
    type, runId: "stream-main", conversationId: "main", timestamp: ++time, ...fields,
  });
  send("run_started");
  return { send, dispose };
}

test("IPC bursts publish once across sessions and preserve tool snapshots, retry resets and completion order", async t => {
  const { send } = await liveEvents(t);
  const worker = { runId: "stream-child", conversationId: "child", parentConversationId: "main", isSubagentEvent: true };
  send("subagent_spawned", { ...worker, title: "worker", task: "sample", taskId: "stream-job" });
  send("tool_started", { name: "exec", toolCallId: "one", input: {} });
  send("tool_started", { name: "exec", toolCallId: "two", input: {} });
  const select = createSidebarSelector();
  const initial = select(state());
  const info = activeSessionInfo(state());
  const activity = selectBackgroundActivity(state());
  let updates = 0;
  t.after(store.subscribe(() => { updates++; }));
  for (const delta of ["one", "two", "three"]) {
    send("text_delta", { blockId: "same", delta });
    send("thinking_delta", { ...worker, blockId: "same", delta: delta.toUpperCase() });
    send("tool_output_delta", { toolCallId: "one", output: delta });
  }
  assert.equal(updates, 0);
  t.mock.timers.tick(30);
  assert.equal(updates, 1);
  assert.equal(last().blocks[0].output, "three");
  assert.equal(last().blocks.at(-1).content, "onetwothree");
  assert.equal(sub().messages[0].blocks[0].content, "ONETWOTHREE");
  assert.equal(select(state()), initial);
  assert.deepEqual(activeSessionInfo(state()), info);
  assert.equal(selectBackgroundActivity(state()), activity);
  send("text_delta", { blockId: "retry", delta: "discard" });
  send("block_reset", { blockId: "retry" });
  send("text_delta", { blockId: "retry", delta: "keep" });
  send("run_completed");
  assert.equal(main().status, "idle");
  assert.equal(last().blocks.at(-1).content, "keep");
  assert.notEqual(select(state()), initial);
  assert.equal(select(state())[0].status, "idle");
  assert.equal(state().eventTrace[0].type, "run_completed");
  assert.deepEqual(state().eventTrace.slice(1, 4).map(e => e.type), ["text_delta", "block_reset", "text_delta"]);
});

test("fork captures an IPC delta received while waiting for the main checkpoint", async t => {
  const { send } = await liveEvents(t);
  send("text_delta", { blockId: "text", delta: "before " });
  agent.forkSession = async () => {
    send("text_delta", { blockId: "text", delta: "checkpoint" });
    return { createdAt: ++time, workspacePath: "/test", pendingRunIds: [] };
  };
  const branchId = await state().forkConversation("main");
  send("text_delta", { blockId: "text", delta: " after" });
  send("run_completed");
  const branch = state().conversations.find(c => c.id === branchId);
  assert.equal(branch.messages.at(-1).blocks[0].content, "before checkpoint");
  assert.equal(last().blocks[0].content, "before checkpoint after");
});

test("failed fork checkpoints report the failing store and roll back only the new branch", async () => {
  const created = [], removed = [];
  agent.forkSession = async (_, id) => {
    created.push(id);
    return { createdAt: ++time, workspacePath: "/test", pendingRunIds: [] };
  };
  agent.deleteSession = async id => removed.push(id);
  global.window.localStorage.setItem = () => { throw new DOMException("full", "QuotaExceededError"); };
  for (const [code, message] of [["EACCES", /写入权限/], ["ENOSPC", /磁盘空间/], ["EIO", /工作区记录失败/]]) {
    global.window.zeroDesktop.workspace = { commitSnapshot: () => code };
    await assert.rejects(state().forkConversation("main"), message);
    assert.deepEqual(removed, created);
    assert.deepEqual(state().conversations.map(c => c.id), ["main"]);
  }
  agent.forkSession = async () => { throw new Error("IPC failed"); };
  await assert.rejects(state().forkConversation("main"), /分支的会话上下文/);
  assert.equal(removed.length, 3);
});

test("stop and listener disposal drain pending text and reject late output", async t => {
  const { send, dispose } = await liveEvents(t);
  send("text_delta", { blockId: "a", delta: "partial" });
  await state().cancelActiveRun();
  send("text_delta", { blockId: "a", delta: "-late" });
  t.mock.timers.tick(30);
  assert.equal(last().status, "cancelled");
  assert.equal(last().blocks[0].content, "partial");
  send("run_started", { runId: "resumed" });
  send("text_delta", { runId: "resumed", blockId: "b", delta: "before reload" });
  dispose();
  assert.equal(last().blocks.at(-1).content, "before reload");
  t.mock.timers.tick(100);
  assert.equal(last().blocks.at(-1).content, "before reload");
});

for (const restart of [true, false]) {
  test((restart ? "restart" : "renderer reload") + " adopts an already rendered user turn exactly once", async () => {
    callback("a");
    await state().sendPrompt("my turn");
    const submittedRunId = main().activeRunId;
    const old = restart ? "run-res-42" : "run-cb-42-a";
    // Workspace restore converts in-flight bubbles into inactive snapshots.
    const messages = main().messages.map(m => m.runId === submittedRunId ? { ...m, status: "cancelled" } : m);
    store.setState({ conversations: [{ ...main(), activeRunId: undefined, status: "idle", messages }] });
    mockReconnect([{ id: submittedRunId, submittedRunId, prompt: "my turn", attachments: [] }], {
      activeRuns: restart ? [] : [{ conversationId: "main", runId: old }],
    });
    const dispose = await state().initAgent();
    try {
      if (restart) event("run_started", { runId: old, isResume: true, resumeReason: "auto_restart" });
      callback("b");
      assert.deepEqual(state().pendingInterjectionsByConversation.main ?? [], []);
      event("run_started", { runId: submittedRunId, adoptedFromRunId: old });
      event("text_delta", { runId: submittedRunId, blockId: "reply", delta: "all done" });
      event("run_completed", { runId: submittedRunId });
      await tick();
      assert.equal(main().status, "idle");
      assert.equal(main().messages.length, 3);
      assert.equal(main().messages[1].content, "my turn");
      assert.deepEqual(last().blocks.map(b => b.id), ["cb-block-b", "reply"]);
      assert.equal(sent.length, 1);
    } finally {
      dispose();
    }
  });
}

test("renderer cache and initial task poll cannot resurrect a worker closed while disconnected", async () => {
  spawn();
  child("text_delta", { blockId: "part", delta: "partial" });
  const cache = JSON.stringify([sub()]);
  store.setState({ subagentsById: {} });
  global.window.sessionStorage = { getItem: () => cache, removeItem() {} };
  mockReconnect([], { activeRuns: [{ conversationId: "child", runId: "child-run" }] });
  let publish;
  agent.onTasksChanged = listener => { publish = listener; return () => {}; };
  agent.listTasks = async () => [{ id: "job", status: "running" }];
  agent.listSubagentSessions = async () => {
    publish([]);
    return [{
      id: "child", title: "worker", taskId: "job", parentSessionId: "main", status: "completed",
      currentPlan: [], originalUserRequest: "sample", createdAt: 1, updatedAt: 9,
      middleMessages: [{ role: "assistant", content: "partial result" }],
    }];
  };
  const dispose = await state().initAgent();
  try {
    assert.equal(sub().status, "completed");
    assert.equal(sub().messages[0].blocks[0].content, "partial result");
    assert.deepEqual(state().runningTasks, []);
  } finally {
    dispose();
  }
});

test("terminal snapshot restores tool completion during sibling callback and output", async () => {
  spawn();
  child("tool_started", { toolCallId: "child-run-tc-1-read-a", name: "fs", input: {} });
  child("text_delta", { blockId: "text", delta: "part" });
  child("callback_received", { callback: {
    taskId: "nested", id: "s", status: "completed", targetSessionId: "child",
    kind: "subagent", label: "inner", summary: "done", payload: {},
  } });
  agent.listSubagentSessions = async () => [{
    id: "child", title: "worker", taskId: "job", parentSessionId: "main", status: "completed",
    currentPlan: [], originalUserRequest: "sample", createdAt: 1, updatedAt: 9,
    middleMessages: [
      { role: "assistant", content: "", toolCalls: [{ id: "read-a", name: "fs" }] },
      { role: "tool", toolCallId: "read-a", content: "sample data", status: "success" },
      { role: "assistant", content: "part two" },
    ],
  }];
  await state().loadSubagentsForConversation("main");
  const { blocks } = sub().messages[0];
  assert.deepEqual(blocks.map(b => b.id), ["child-run-tc-1-read-a", "text", "cb-block-s"]);
  assert.equal(blocks[0].output, "sample data");
  assert.equal(blocks[0].status, "success");
  assert.equal(blocks[1].content, "part two");
});

test("a slow browser session refresh preserves newer tab snapshots", async () => {
  const old = { ...state().browserState, activeTabId: "old" };
  const latest = { ...old, activeTabId: "new" };
  const metrics = Promise.withResolvers();
  window.zeroDesktop.browser = {
    getState: async () => old,
    getSessionInfo: () => metrics.promise,
  };
  store.setState({ browserState: old });
  const pending = state().refreshBrowserSession();
  await tick();
  store.setState({ browserState: latest });
  metrics.resolve({ cookieCount: 2 });
  await pending;
  assert.equal(state().browserState, latest);
  assert.equal(state().browserSessionInfo.cookieCount, 2);
});
