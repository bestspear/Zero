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
await build({ entryPoints: ["src/store/useAppStore.ts"], bundle: true, platform: "node", outfile });
const { useAppStore: store } = createRequire(import.meta.url)(outfile);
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
