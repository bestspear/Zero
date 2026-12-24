import { test, after, beforeEach } from "node:test";
import { mkdtempSync, rmSync } from "node:fs";
import { createRequire } from "node:module";
import { join } from "node:path";
import { tmpdir } from "node:os";
import assert from "node:assert/strict";
import { build } from "esbuild";

const dir = mkdtempSync(join(tmpdir(), "zero-queue-"));
const outfile = join(dir, "store.cjs");
await build({
  stdin: {
    resolveDir: process.cwd(),
    contents: `export {useAppStore} from "./src/store/useAppStore";
      export {composerFor, restoreInputs} from "./src/store/conversationInput";
      export {SessionStore} from "./electron/agent/sessionStore";`,
  },
  platform: "node",
  bundle: true,
  outfile,
});
const {
  useAppStore: store,
  composerFor,
  restoreInputs,
  SessionStore,
} = createRequire(import.meta.url)(outfile);
const state = store.getState;
const current = () => state().conversations.find((c) => c.id === state().activeConversationId);
const sent = [],
  cancelled = [];
const config = {
  providers: [{ id: "p", name: "p", enabled: true, apiKey: "test", models: [{ id: "m", enabled: true }] }],
};
let agent, id;
const event = (type, runId = current().activeRunId, fields = {}) =>
  state().applyAgentEvent({ type, runId, conversationId: id, timestamp: Date.now(), ...fields });
const queue = () => state().queuedMessagesByConversation[id] ?? [];
const pending = () => state().pendingInterjectionsByConversation[id] ?? [];
const tick = () => new Promise((r) => setImmediate(r));
function deferred() {
  let resolve;
  const promise = new Promise((done) => {
    resolve = done;
  });
  return { promise, resolve };
}
const att = { id: "att", path: "sample.txt", name: "sample.txt", kind: "file" };

beforeEach(async () => {
  sent.length = cancelled.length = 0;
  agent = {
    startRun: async (r) => sent.push(r),
    listTasks: async () => [],
    listResumableSessions: async () => [],
    cancelSession: async () => {},
    cancelInterjection: async (_, i) => {
      cancelled.push(i);
      return { ok: true, removed: true };
    },
    deleteSession: async () => {},
    listSubagentSessions: async () => [],
  };
  global.window = { zeroDesktop: { agent }, localStorage: { setItem() {} } };
  store.setState({ ...store.getInitialState(), agentConfig: config }, true);
  id = state().createConversation();
  await state().sendPrompt("start");
});
after(() => {
  delete global.window;
  rmSync(dir, { recursive: true, force: true });
});

test("new conversations start in auto mode independently of the previous chat's selection", async () => {
  assert.equal(sent[0].mode, "auto");
  state().setAgentMode("planning");
  state().enqueuePrompt("plan this");
  const next = state().createConversation();
  assert.equal(composerFor(state(), next).mode, "auto");
  await state().sendPrompt("new task");
  assert.equal(sent[1].mode, "auto");
  assert.equal(composerFor(state(), id).mode, "planning");
  assert.equal(queue()[0].mode, "planning");
});

test("restoring inputs defaults only missing or invalid modes to auto", () => {
  const modes = ["planning", "fast", "auto", undefined, "unknown"];
  const ids = modes.map((_, i) => "chat-" + i);
  const drafts = Object.fromEntries(ids.map((id, i) => [id, { text: "", attachments: [], mode: modes[i] }]));
  const items = ids.map((id, i) => ({ id, prompt: id, attachments: [], createdAt: i, mode: modes[i] }));
  const restored = restoreInputs(new Set(ids), drafts, { [ids[0]]: items }, (x) => x);
  const expected = ["planning", "fast", "auto", "auto", "auto"];
  assert.deepEqual(ids.map((id) => restored.draftsByConversation[id].mode), expected);
  assert.deepEqual(restored.queuedMessagesByConversation[ids[0]].map((item) => item.mode), expected);
});

test("reordering moves whole entries and ignores stale drops after an automatic send", async () => {
  state().enqueuePrompt("first");
  state().enqueuePrompt("second");
  state().setAgentMode("planning");
  state().enqueuePrompt("third", [att]);
  const [first, second, third] = queue();
  const other = state().createConversation();
  await state().sendPrompt("other run");
  state().enqueuePrompt("other queue");
  const otherQueue = state().queuedMessagesByConversation[other];
  state().moveQueuedPrompt(id, third.id, first.id);
  assert.deepEqual(queue(), [third, first, second]);
  assert.equal(state().queuedMessagesByConversation[other], otherQueue);
  event("run_completed", sent[0].runId);
  await tick();
  assert.equal(sent.at(-1).prompt, "third");
  assert.equal(sent.at(-1).mode, "planning");
  assert.deepEqual(sent.at(-1).attachments, [att]);
  const remaining = queue();
  state().moveQueuedPrompt(id, first.id, third.id);
  state().moveQueuedPrompt(id, third.id, first.id);
  state().moveQueuedPrompt(id, second.id, second.id);
  assert.equal(queue(), remaining);
  assert.deepEqual(queue(), [first, second]);
});

test("a paused queue retains its hold and custom order until Send next", async () => {
  state().enqueuePrompt("first");
  state().enqueuePrompt("second");
  event("run_error", current().activeRunId, { message: "offline" });
  const [first, second] = queue();
  state().moveQueuedPrompt(id, first.id, second.id);
  assert.deepEqual(queue(), [second, first]);
  assert.ok(queue().every(item => item.held));
  assert.equal(sent.length, 1);
  await state().dispatchNextQueuedPrompt(id);
  assert.equal(sent[1].prompt, "second");
  assert.equal(queue()[0].id, first.id);
  assert.ok(!queue()[0].held);
});

test("a model switch in flight dispatches the new head once after a reorder", async () => {
  state().enqueuePrompt("first");
  state().enqueuePrompt("second");
  const [first, second] = queue();
  const choice = deferred();
  agent.setActiveModel = () => choice.promise;
  agent.setSessionModel = async () => true;
  const saving = state().setConversationModel(id, "p", "m");
  event("run_completed");
  await tick();
  state().moveQueuedPrompt(id, second.id, first.id);
  choice.resolve({ ...config, activeProviderId: "p", activeModelId: "m" });
  await saving;
  await tick();
  assert.deepEqual(sent.map(item => item.prompt), ["start", "second"]);
  assert.deepEqual(queue().map(item => item.id), [first.id]);
});

test("terminal event before run_now acknowledgement does not dispatch an interjection twice", async () => {
  const { promise, resolve } = deferred();
  agent.interjectSession = () => promise;
  state().enqueuePrompt("normal");
  const dispatch = state().interjectPrompt("priority");
  event("run_completed");
  await tick();
  resolve({ ok: true, mode: "run_now" });
  await dispatch;
  event("run_completed");
  await tick();
  assert.deepEqual(
    sent.map((x) => x.prompt),
    ["start", "priority", "normal"]
  );
  assert.equal(queue().length, 0);
});

test("run_now before terminal event keeps steering ahead of normal queued messages", async () => {
  agent.interjectSession = async () => ({ ok: true, mode: "run_now" });
  state().enqueuePrompt("normal");
  await state().interjectPrompt("priority");
  event("run_completed");
  await tick();
  assert.equal(sent[1].prompt, "priority");
  assert.deepEqual(
    queue().map((i) => i.prompt),
    ["normal"]
  );
});

test("Stop while steering IPC is unresolved holds both prompts, ignores stale events and cannot revive itself", async () => {
  const old = current().activeRunId;
  const { promise, resolve } = deferred();
  agent.interjectSession = () => promise;
  state().enqueuePrompt("normal");
  const dispatch = state().interjectPrompt("steer");
  await state().cancelActiveRun();
  resolve({ ok: true, mode: "run_now" });
  await dispatch;
  for (const type of ["run_started", "run_completed", "approval_requested", "run_error"]) event(type, old);
  await tick();
  assert.deepEqual(
    queue().map((i) => i.prompt),
    ["steer", "normal"]
  );
  assert.equal(sent.length, 1);
  assert.equal(current().status, "idle");
  await state().dispatchNextQueuedPrompt(id);
  event("run_cancelled", old);
  assert.equal(current().activeRunId, sent[1].runId);
});

test("editing or cancelling pending input does not leak to a different conversation or send on late fallback", async () => {
  const { promise, resolve } = deferred();
  agent.interjectSession = () => promise;
  const first = state().interjectPrompt("take back", [att]);
  const second = state().interjectPrompt("discard");
  const [a, b] = pending();
  state().createConversation();
  state().setComposerDraft("other text");
  await state().editPendingInterjection(id, a.id);
  await state().cancelPendingInterjection(id, b.id);
  resolve({ ok: true, mode: "run_now" });
  await Promise.all([first, second]);
  assert.deepEqual(cancelled, [a.id, b.id]);
  assert.equal(pending().length, 0);
  assert.equal(composerFor(state()).text, "other text");
  assert.deepEqual(composerFor(state(), id), { text: "take back", attachments: [att], mode: "auto" });
  assert.equal(sent.length, 1);
});

test("transport failure, disabled provider and queue actions preserve unsent drafts and attachments", async () => {
  agent.interjectSession = async () => ({ ok: true, mode: "interjected" });
  await state().interjectPrompt("pending", [att]);
  state().setAgentMode("fast");
  state().enqueuePrompt("queue");
  state().setComposerDraft("not sent");
  event("run_error", current().activeRunId, { message: "offline" });
  store.setState({ agentConfig: { providers: [] } });
  await state().dispatchNextQueuedPrompt(id);
  assert.equal(sent.length, 1);
  assert.equal(queue().length, 2);
  assert.deepEqual(queue()[0].attachments, [att]);
  store.setState({ agentConfig: config });
  state().setAgentMode("planning");
  await state().dispatchNextQueuedPrompt(id);
  event("run_completed");
  await tick();
  assert.equal(sent[2].mode, "fast");
  assert.equal(composerFor(state()).text, "not sent");
});

test("an immediate resume error cannot be overwritten by a late IPC acknowledgement", async () => {
  await state().cancelActiveRun();
  store.setState({ resumableSessions: { [id]: { id } } });
  agent.resumeSession = async () => {
    event("run_error", "resume-id", { message: "missing provider" });
    return { started: true, runId: "resume-id" };
  };
  await state().resumeActiveSession();
  assert.equal(current().status, "idle");
  assert.equal(current().messages.at(-1).status, "error");
});

test("multiple steering fallbacks preserve submission order and the promoted item's original mode", async () => {
  agent.interjectSession = async () => ({ ok: true, mode: "run_now" });
  state().enqueuePrompt("normal");
  state().setAgentMode("fast");
  state().enqueuePrompt("priority-2");
  state().setAgentMode("planning");
  await state().interjectPrompt("priority-1");
  await state().promoteQueuedToInterject(id, queue()[1].id);
  event("run_completed");
  await tick();
  assert.equal(sent[1].prompt, "priority-1");
  event("run_completed");
  await tick();
  assert.equal(sent[2].prompt, "priority-2");
  assert.equal(sent[2].mode, "fast");
  assert.deepEqual(
    queue().map((i) => i.prompt),
    ["normal"]
  );
});

test("unrelated turns, callbacks and maintenance cannot release messages paused by a failure", async () => {
  state().enqueuePrompt("hold-1");
  state().enqueuePrompt("hold-2");
  event("run_error", current().activeRunId, { message: "offline" });
  await state().sendPrompt("unrelated");
  event("run_completed");
  await tick();
  event("run_started", "callback");
  event("run_completed", "callback");
  await tick();
  await state().sendPrompt("/compact");
  event("run_completed");
  await tick();
  assert.deepEqual(
    sent.map((x) => x.prompt),
    ["start", "unrelated", "/compact"]
  );
  assert.equal(queue().length, 2);
  assert.ok(queue().every((item) => item.held));
  await state().dispatchNextQueuedPrompt(id);
  event("run_completed");
  await tick();
  assert.deepEqual(
    sent.slice(-2).map((x) => x.prompt),
    ["hold-1", "hold-2"]
  );
});

test("deleting an active conversation prunes input and nested children, then rejects late updates", async () => {
  state().setComposerDraft("mine");
  state().enqueuePrompt("queued");
  const old = current().activeRunId;
  store.setState({
    subagentsById: {
      child: { id: "child", parentConversationId: id },
      nested: { id: "nested", parentConversationId: "child" },
    },
  });
  state().deleteConversation(id);
  event("run_completed", old);
  await tick();
  assert.deepEqual(state().subagentsById, {});
  assert.equal(state().draftsByConversation[id], undefined);
  assert.equal(state().queuedMessagesByConversation[id], undefined);
  assert.equal(sent.length, 1);
});

test("queue restoration drops invalid and duplicate records without altering FIFO order", () => {
  const item = { id: "id", prompt: "ok", attachments: [], createdAt: 0 };
  const restored = restoreInputs(
    new Set(["a"]),
    {},
    { a: [null, item, item, { ...item, id: "other" }, { ...item, prompt: "" }], b: [item] },
    (x) => x
  );
  assert.deepEqual(
    restored.queuedMessagesByConversation.a.map((i) => i.id),
    ["id", "other"]
  );
  assert.equal(restored.queuedMessagesByConversation.b, undefined);
});

test("history pruning cannot evict a long-running or paused session", () => {
  const sessions = new SessionStore(dir);
  for (const id of ["running", "paused", "interrupted"]) {
    const session = sessions.getOrCreate({ id, workspacePath: dir, firstUserPrompt: id });
    session.status = id;
    session.updatedAt = 1;
  }
  for (let i = 0; i < 125; i++)
    sessions.getOrCreate({ id: "idle-" + i, workspacePath: dir, firstUserPrompt: "other" });
  sessions.flushSync();
  const restored = new SessionStore(dir);
  for (const id of ["running", "paused", "interrupted"]) assert.equal(restored.get(id)?.status, id);
});

test("mid-stream subagent callback attaches inside active bubble without disrupting stream and is replay-idempotent", async () => {
  const runId = current().activeRunId;
  event("text_delta", runId, { blockId: "b-text", delta: "working..." });
  const cb = {
    id: "cb-123",
    taskId: "subtask-1",
    kind: "subagent",
    targetSessionId: current().id,
    sourceSessionId: "sub-1",
    label: "Sub A",
    status: "completed",
    summary: "Sub A done",
    payload: { result: { finalOutput: "ok" } },
    createdAt: Date.now(),
  };
  event("callback_received", "cb-ev-cb-123", { callback: cb });
  // Simulate reconnect replay of the same callback
  event("callback_received", "cb-ev-cb-123", { callback: cb });
  // Subsequent stream deltas on the active run continue cleanly
  event("text_delta", runId, { blockId: "b-text", delta: " integrated!" });

  const assistant = current().messages.at(-1);
  assert.equal(assistant.role, "assistant");
  assert.equal(assistant.status, "streaming");
  assert.equal(
    assistant.blocks.filter((b) => b.id === "cb-block-cb-123").length,
    1,
    "duplicate callback block rendered"
  );
  assert.equal(assistant.blocks.find((b) => b.id === "b-text")?.content, "working... integrated!");
});

test("late config acknowledgements and old context events cannot roll back the active trigger", async () => {
  const delayed = deferred();
  const fresh = { ...config, revision: 3, contextWindowTokens: 512000, compactionThreshold: 0.9 };
  agent.updateConfig = async (patch) => (patch.compactionThreshold === 0.78 ? delayed.promise : fresh);
  const firstWrite = state().updateAgentConfig({ compactionThreshold: 0.78 });
  await state().updateAgentConfig({ compactionThreshold: 0.9 });
  delayed.resolve({ ...config, revision: 2, contextWindowTokens: 200000, compactionThreshold: 0.78 });
  await firstWrite;
  assert.equal(state().agentConfig.compactionThreshold, 0.9);
  event("context_updated", current().activeRunId, {
    breakdown: {
      totalTokens: 210000,
      contextWindowTokens: 200000,
      compactionThreshold: 0.78,
      compactionTriggerTokens: 156000,
    },
  });
  assert.equal(state().contextByConversation[id].totalTokens, 210000);
  assert.equal(state().contextByConversation[id].compactionTriggerTokens, 460800);
});

test("rapid model changes, late acknowledgements and immediate Enter use only the latest choice", async () => {
  event("run_completed");
  await tick();
  const old = deferred();
  const latest = deferred();
  const pins = [];
  agent.setActiveModel = (_, model) => model === "first" ? old.promise : latest.promise;
  agent.setSessionModel = async (...args) => pins.push(args);
  const select = (activeModelId) => ({
    providers: [{ ...config.providers[0], models: [{ id: activeModelId, enabled: true }] }],
    activeProviderId: "p",
    activeModelId,
  });
  const first = state().setConversationModel(id, "p", "first");
  const second = state().setConversationModel(id, "p", "second");
  state().setComposerDraft("exactly once");
  const a = state().sendPrompt();
  const b = state().sendPrompt();
  assert.equal(sent.length, 1);
  latest.resolve(select("second"));
  await Promise.all([second, a, b]);
  old.resolve(select("first"));
  await first;
  assert.deepEqual(pins, [[id, "p", "second"]]);
  assert.equal(current().modelId, "second");
  assert.equal(sent.length, 2);
  assert.equal(sent[1].model, "second");
  assert.equal(sent[1].prompt, "exactly once");
});

test("a failed model write, an edit or a chat switch cancels a deferred send", async () => {
  event("run_completed");
  await tick();
  agent.setSessionModel = async () => true;
  for (const operation of ["fail", "edit", "navigate"]) {
    const choice = deferred();
    agent.setActiveModel = () => choice.promise;
    const saving = state().setConversationModel(id, "p", "m");
    state().setComposerDraft("original");
    const sending = state().sendPrompt();
    if (operation === "fail") {
      choice.resolve(Promise.reject(new Error("disk full")));
      await assert.rejects(saving, /disk full/);
    } else {
      if (operation === "edit") state().setComposerDraft("updated");
      else state().createConversation();
      choice.resolve({ ...config, activeProviderId: "p", activeModelId: "m" });
      await saving;
    }
    await sending;
    assert.equal(sent.length, 1);
    assert.equal(composerFor(state(), id).text, operation === "edit" ? "updated" : "original");
  }
});
