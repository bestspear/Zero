import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { createServer } from "node:http";
import { createRequire } from "node:module";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { after, test } from "node:test";
import { setImmediate as nextTurn, setTimeout as delay } from "node:timers/promises";
import { build } from "esbuild";

const dir = mkdtempSync(join(tmpdir(), "zero-subagent-failure-"));
const outfile = join(dir, "bridge.cjs");
after(() => rmSync(dir, { recursive: true, force: true }));
await build({
  stdin: {
    contents: `
      export { AgentBridge } from "./agentBridge.ts";
      export { executeCoreTool } from "./agent/coreTools.ts";
      export { SessionStore } from "./agent/sessionStore.ts";
      export { TaskManager } from "./agent/taskManager.ts";
      export { app } from "electron";`,
    resolveDir: resolve("electron"),
  },
  bundle: true,
  platform: "node",
  outfile,
  plugins: [{
    name: "isolated-electron",
    setup(builder) {
      builder.onResolve({ filter: /^electron$/ }, () => ({ path: "electron", namespace: "mock" }));
      builder.onLoad({ filter: /.*/, namespace: "mock" }, () => ({ contents: "export const app = {}" }));
    },
  }],
});
const { AgentBridge, SessionStore, TaskManager, app, executeCoreTool } = createRequire(import.meta.url)(outfile);

function tasks(t) {
  const callbacks = [];
  const manager = new TaskManager((event) => callbacks.push(event));
  t.after(() => manager.disposeAll());
  const register = (id, options = {}) => manager.registerTask({
    id,
    label: id,
    callbackSessionId: "main",
    kind: "subagent",
    subagentSessionId: "session-" + id,
    cancelFn() {},
    ...options,
  });
  return { callbacks, manager, register };
}

for (const timing of ["before", "during"]) {
  test(`wait(all) surfaces a child failure ${timing} attachment once and keeps its sibling alive`, async (t) => {
    const { callbacks, manager, register } = tasks(t);
    const worker = register("worker");
    const sibling = register("sibling");
    const fail = () => worker.complete("failed", { partialOutput: "phase one" }, "worker crashed");
    if (timing === "before") fail();
    const wait = manager.waitForTasks({
      taskIds: ["worker", "sibling"],
      callbackSessionId: "main",
      mode: "all",
    });
    if (timing === "during") fail();

    // Completion and callback arbitration must settle without a watchdog tick.
    const result = await Promise.race([wait, nextTurn()]);
    assert.ok(result, "wait(all) remained blocked on the healthy sibling");
    assert.equal(result.timedOut, false);
    assert.equal(result.interjected, false);
    assert.deepEqual(result.completed.map((s) => [s.id, s.status]), [["worker", "failed"]]);
    assert.equal(result.completed[0].result.partialOutput, "phase one");
    assert.deepEqual(result.stillRunning.map((s) => s.id), ["sibling"]);
    sibling.complete("completed");
    await nextTurn();
    assert.deepEqual(callbacks.map((s) => s.taskId), ["sibling"]);
  });
}

test("acknowledged failures do not immediately interrupt a later wait(all) on the same IDs", async (t) => {
  const { callbacks, manager, register } = tasks(t);
  const worker = register("worker");
  const sibling = register("sibling");
  const wait = () => executeCoreTool("wait", { taskIds: ["worker", "sibling"], mode: "all" }, {
    taskManager: manager, session: { id: "main", role: "primary" }, signal: new AbortController().signal,
  });
  const first = wait();
  worker.complete("failed", {}, "worker crashed");
  assert.equal((await first).subagentFailed, true);
  manager.acknowledgeFailures("main", ["worker"]);
  assert.deepEqual(manager.pendingFailures("main"), []);
  const second = wait();
  assert.equal(await Promise.race([second, nextTurn()]), undefined);
  sibling.complete("completed");
  const outcome = await second;
  assert.ok(!outcome.subagentFailed, "an old failure must not skip the next batch of tools");
  const result = JSON.parse(outcome.output);
  assert.deepEqual(result.stillRunning, []);
  assert.equal(result.completed.find((s) => s.id === "sibling").status, "completed");
  assert.deepEqual(callbacks, []);
});

test("large parallel failures retain parseable errors, progress tails and recovery instructions", async (t) => {
  const { callbacks, manager, register } = tasks(t);
  const jobs = [register("a"), register("b"), register("c")];
  const wait = executeCoreTool("wait", { taskIds: [], mode: "all" }, {
    taskManager: manager, session: { id: "main", role: "primary" }, signal: new AbortController().signal,
  });
  for (const [i, job] of jobs.entries()) {
    job.complete("failed", {
      partialOutput: "start-" + i + "-".repeat(5000) + "end-" + i,
      finalPlan: Array.from({ length: 18 }, (_, n) => ({
        title: "step-" + n + "-".repeat(600), status: n === 17 ? "failed" : "done",
      })),
    }, "failure-" + i);
  }
  const result = await wait;
  assert.equal(result.ok, false);
  assert.ok(result.output.length <= 12000);
  const report = JSON.parse(result.output);
  assert.equal(report.failedCount, 3);
  assert.match(report.hint, /take over/);
  for (const [i, task] of report.failed.entries()) {
    assert.equal(task.error, "failure-" + i);
    assert.ok(task.result.partialOutput.startsWith("start-" + i));
    assert.ok(task.result.partialOutput.endsWith("end-" + i));
    assert.ok(task.result.finalPlan.some(step => step.status === "failed"));
  }
  assert.deepEqual(callbacks, []);
});

test("a selected session includes older nested workers beyond the startup list", () => {
  const store = new SessionStore(mkdtempSync(join(dir, "nested-history-")));
  const create = (id, parentSessionId) => {
    const record = store.createSubagentSession({
      id, parentSessionId, depth: 1, workspacePath: dir, title: id,
      originalUserRequest: id, initialPlan: [], pinnedOverrides: {},
    });
    record.status = "completed";
    record.updatedAt = id === "outer" ? 1 : 2;
  };
  create("outer", "main");
  create("inner", "outer");
  for (let i = 0; i < 42; ++i) create("other-" + i, "another");
  store.flushSync();
  assert.deepEqual(store.listSubagentSessions("main").map(s => s.id), ["inner", "outer"]);
  assert.equal(store.listSubagentSessions("another").length, 42);
  assert.equal(store.listSubagentSessions().length, 41);
});

test("a failed child is delivered once when its waiter aborts in the same tick", async (t) => {
  const { callbacks, manager, register } = tasks(t);
  const worker = register("worker");
  const ctrl = new AbortController();
  const wait = manager.waitForTasks({
    taskIds: ["worker"], callbackSessionId: "main", signal: ctrl.signal,
  });
  ctrl.abort();
  worker.complete("failed", {}, "worker crashed");
  assert.equal((await wait).aborted, true);
  await nextTurn();
  assert.deepEqual(callbacks.map((s) => [s.taskId, s.status]), [["worker", "failed"]]);
});

test("silent successes, non-subagent failures and Stop suppress automatic wakeups", async (t) => {
  const { callbacks, manager, register } = tasks(t);
  register("quiet", { autoCallback: false }).complete("completed");
  register("command", { kind: "command", autoCallback: false }).complete("failed");
  register("mcp", { kind: "mcp", autoCallback: false }).complete("failed");
  await nextTurn();
  assert.deepEqual(callbacks, []);

  // Stop lands after failure but before the queued delivery microtask.
  register("failed").complete("failed", {}, "too late");
  manager.cancelSessionTasks("main");
  await nextTurn();
  assert.deepEqual(callbacks, []);
});

async function until(check, message) {
  const deadline = Date.now() + 4000;
  while (!check()) {
    if (Date.now() > deadline) assert.fail(message);
    await delay(5);
  }
}

// Keep each OpenAI request open until the test releases that specific turn.
// This lets a nested worker fail after its direct parent has already exited.
async function conversation(t) {
  const workspace = mkdtempSync(join(dir, "workspace-"));
  const requests = [];
  const events = [];
  const server = createServer(async (req, res) => {
    let body = "";
    for await (const chunk of req) body += chunk;
    const { messages } = JSON.parse(body);
    const content = messages.map((m) => m.content).join("\n");
    const name = content.match(/^## Assigned Subagent Task\n([^\n]+)/m)?.[1] ?? "main";
    requests.push({
      name,
      content,
      reply(message) {
        res.writeHead(200, { "Content-Type": "application/json" });
        res.end(JSON.stringify({ choices: [{ message }] }));
      },
      progress() {
        res.writeHead(200, { "Content-Type": "text/event-stream" });
        const delta = { reasoning_content: "PRIVATE_WORKER_REASONING", content: "VISIBLE_PROGRESS" };
        res.write(`data: ${JSON.stringify({ choices: [{ delta }] })}\n\n`);
      },
      fail() {
        this.progress();
        res.end('data: {"error":{"message":"worker stream rejected"}}\n\n');
      },
    });
  });
  await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
  app.getPath = () => workspace;
  const openBridge = () => new AgentBridge({
    isDestroyed: () => false,
    webContents: {
      on() {},
      send(channel, event) {
        if (channel === "agent://event") events.push(event);
      },
    },
  }, {});
  let bridge = openBridge();
  const restart = () => {
    bridge.prepareShutdown();
    bridge.dispose();
    bridge = openBridge();
    return bridge;
  };
  t.after(async () => {
    bridge.dispose();
    server.closeAllConnections();
    await new Promise((resolve) => server.close(resolve));
  });
  bridge.upsertProvider({
    id: "mock",
    name: "mock",
    protocol: "openai",
    enabled: true,
    baseUrl: `http://127.0.0.1:${server.address().port}/v1`,
    apiKey: "test",
    models: [{ id: "test", name: "test", enabled: true }],
  });
  bridge.updateConfig({ autoApprove: true, fullAccess: false, thinkingEnabled: false });
  bridge.startRun({
    conversationId: "main", runId: "start", mode: "auto",
    prompt: "run workers", workspacePath: workspace, locale: "en-US",
  });
  const turn = async (name) => {
    const index = () => requests.findIndex((r) => r.name === name);
    await until(() => index() >= 0, `missing request from ${name}`);
    return requests.splice(index(), 1)[0];
  };
  const callbacks = () => events.filter((e) => e.type === "callback_received");
  const idle = () => until(
    () => !bridge.listActiveRuns().some((r) => r.conversationId === "main"),
    "primary session did not settle"
  );
  return { bridge, restart, turn, events, requests, callbacks, idle, workspace };
}

const call = (name, args, id = name) => ({
  content: "",
  tool_calls: [{
    id: "call-" + id, type: "function",
    function: { name, arguments: JSON.stringify(args) },
  }],
});

const spawn = (title, options = {}) => call("subagent", {
  action: "spawn", title, task: title, blocking: false, ...options,
}, title);

for (const nested of [false, true]) {
  const scenario = nested ? "its direct parent finished" : "autoCallback was disabled";
  test(`a mid-stream failure wakes the idle primary exactly once when ${scenario}`, async (t) => {
    const { turn, events, requests, callbacks, idle } = await conversation(t);
    if (nested) {
      (await turn("main")).reply(spawn("supervisor", { blocking: true }));
      (await turn("supervisor")).reply(spawn("worker"));
      (await turn("supervisor")).reply({ content: "dispatched" });
    } else {
      (await turn("main")).reply(spawn("worker", { autoCallback: false }));
    }
    const worker = await turn("worker");
    (await turn("main")).reply({ content: "waiting" });
    await idle();
    worker.fail();

    const recovery = await turn("main");
    const source = events.find((e) => e.type === "subagent_spawned" && e.title === "worker");
    assert.equal(callbacks().length, 1);
    const [event] = callbacks();
    assert.equal(event.conversationId, "main");
    assert.equal(event.callback.targetSessionId, "main");
    assert.equal(event.callback.sourceSessionId, source.subagentSessionId);
    assert.equal(event.callback.taskId, source.taskId);
    assert.equal(event.callback.status, "failed");
    assert.match(recovery.content, /\[SUBAGENT FAILED/);
    assert.match(recovery.content, /worker stream rejected/);
    assert.match(recovery.content, /VISIBLE_PROGRESS/);
    assert.doesNotMatch(recovery.content, /PRIVATE_WORKER_REASONING/);
    recovery.reply({ content: "taking over" });
    await idle();
    assert.equal(callbacks().length, 1);
    assert.deepEqual(requests, []);
  });
}

test("Stop discards a failed child callback already queued behind the active model turn", async (t) => {
  const { bridge, turn, events, requests, callbacks, idle } = await conversation(t);
  (await turn("main")).reply(spawn("worker"));
  await turn("main");
  (await turn("worker")).fail();
  await until(() => callbacks().length === 1, "failure callback was never queued");
  bridge.cancelSession("main");
  await until(() => events.some((e) => e.type === "run_cancelled" && e.conversationId === "main"),
    "Stop never terminated the main turn");
  await idle();
  assert.equal(events.filter((e) => e.type === "run_started" && e.conversationId === "main").length, 1);
  assert.deepEqual(requests, []);
});

test("a failed plan step overrides a normal worker exit and persists across reload", async (t) => {
  const { bridge, turn, callbacks, idle, workspace } = await conversation(t);
  const spawnWorker = spawn("worker", { blocking: true });
  const publish = call("artifact", { action: "write", title: "report", content: "premature" });
  (await turn("main")).reply({ content: "", tool_calls: [...spawnWorker.tool_calls, ...publish.tool_calls] });
  (await turn("worker")).reply(call("plan", {
    action: "set", steps: [{ id: "check", title: "Verify fixtures", status: "failed" }],
  }));
  (await turn("worker")).reply({ content: "PARTIAL_REPORT" });
  const recovery = await turn("main");
  assert.match(recovery.content, /Verify fixtures/);
  assert.match(recovery.content, /PARTIAL_REPORT/);
  assert.match(recovery.content, /Skipped before execution due to a subagent failure/);
  assert.equal(callbacks().length, 0);
  recovery.reply({ content: "taking over" });
  await idle();

  bridge.dispose();
  const reloaded = new SessionStore(join(workspace, "zero-agent-data"));
  const [worker] = reloaded.listSubagentSessions("main");
  assert.equal(worker.status, "failed");
  assert.equal(worker.lastOutput, "PARTIAL_REPORT");
  assert.match(worker.errorMessage, /Verify fixtures/);
  const tools = reloaded.get("main").middleMessages.filter((m) => m.role === "tool");
  assert.deepEqual(tools.map((m) => [m.toolName, m.status]), [
    ["subagent", "error"], ["artifact", "error"],
  ]);
});

test("a failed blocking spawn frees its batch without cancelling or duplicating the healthy worker", async (t) => {
  const { bridge, turn, callbacks, idle } = await conversation(t);
  const both = ["worker", "sibling"].flatMap((name) => spawn(name, { blocking: true }).tool_calls);
  (await turn("main")).reply({ content: "", tool_calls: both });
  const sibling = await turn("sibling");
  (await turn("worker")).fail();
  const recovery = await turn("main");
  assert.match(recovery.content, /worker stream rejected/);
  assert.match(recovery.content, /VISIBLE_PROGRESS/);
  assert.match(recovery.content, /Failed Background Tasks/);
  assert.deepEqual(bridge.listRunningTasks("main").map((task) => task.label), ["sibling"]);
  assert.equal(callbacks().length, 0, "the blocking tool already conveyed the failure");
  recovery.reply({ content: "taking over" });
  await idle();

  sibling.reply({ content: "SIBLING_DONE" });
  const completion = await turn("main");
  assert.match(completion.content, /SIBLING_DONE/);
  assert.doesNotMatch(completion.content, /Failed Background Tasks/);
  assert.deepEqual(callbacks().map((e) => e.callback.label), ["sibling"]);
  completion.reply({ content: "all done" });
  await idle();
});

test("a nested failure reaches the nearest active ancestor without waking another session", async (t) => {
  const { turn, events, requests, callbacks, idle } = await conversation(t);
  (await turn("main")).reply(spawn("supervisor", { blocking: true }));
  (await turn("supervisor")).reply(spawn("relay", { blocking: true }));
  (await turn("relay")).reply(spawn("worker"));
  (await turn("relay")).reply({ content: "dispatched" });
  const inFlight = await turn("supervisor");
  (await turn("worker")).fail();
  await until(() => callbacks().length > 0, "the failure never reached the active supervisor");
  const supervisor = events.find((e) => e.type === "subagent_spawned" && e.title === "supervisor");
  assert.equal(callbacks()[0].callback.targetSessionId, supervisor.subagentSessionId);
  inFlight.reply({ content: "checking" });
  const recovery = await turn("supervisor");
  assert.match(recovery.content, /worker stream rejected/);
  recovery.reply({ content: "SUPERVISOR_HANDLED" });
  const main = await turn("main");
  assert.match(main.content, /SUPERVISOR_HANDLED/);
  main.reply({ content: "all done" });
  await idle();
  assert.equal(callbacks().length, 1);
  assert.deepEqual(requests, []);
});

test("stopping a single background worker is durable before the next save timer", async (t) => {
  const { bridge, turn, events, workspace, idle } = await conversation(t);
  (await turn("main")).reply(spawn("worker"));
  await turn("worker");
  (await turn("main")).reply({ content: "background work" });
  await idle();
  const { taskId } = events.find(event => event.type === "subagent_spawned");
  assert.equal(bridge.cancelTask(taskId), true);
  const saved = new SessionStore(join(workspace, "zero-agent-data"));
  assert.equal(saved.listSubagentSessions("main")[0].status, "cancelled");
  assert.deepEqual(saved.markRunningAsInterrupted(), []);
  assert.deepEqual(saved.listResumableSessions(), []);
});

for (const blocking of [true, false]) {
  const scenario = blocking ? "a blocking worker" : "an idle primary and a background worker";
  for (const stopped of [false, true]) {
    const outcome = stopped ? "respects Stop" : "reports the interrupted task once";
    test(`restart with ${scenario} ${outcome}`, async (t) => {
      const { bridge, restart, turn, events, requests, idle } = await conversation(t);
      (await turn("main")).reply(spawn("worker", { blocking }));
      (await turn("worker")).progress();
      await until(() => events.some((e) => e.isSubagentEvent &&
        e.type === "text_delta" && e.delta.includes("VISIBLE_PROGRESS")), "worker did not start streaming");
      if (!blocking) {
        (await turn("main")).reply({ content: "waiting for worker" });
        await idle();
      }
      const { taskId, subagentSessionId } = events.find((e) => e.type === "subagent_spawned");
      if (stopped) bridge.cancelSession("main");
      const restored = restart();
      assert.deepEqual(restored.triggerAutoResume().autoResumedIds, stopped ? [] : ["main"]);
      assert.deepEqual(restored.triggerAutoResume().autoResumedIds, []);
      if (!stopped) {
        const recovery = await turn("main");
        const headers = recovery.content.match(/\[SUBAGENT FAILED\s*\|[^\]]+\]/g);
        assert.equal(headers?.length, 1);
        assert.ok(headers[0].includes(`taskId=${taskId}`));
        assert.ok(headers[0].includes(`subagentSessionId=${subagentSessionId}`));
        assert.match(recovery.content, /Failure Reason: .*interrupted/i);
        assert.match(recovery.content, /VISIBLE_PROGRESS/);
        assert.doesNotMatch(recovery.content, /PRIVATE_WORKER_REASONING/);
        recovery.reply({ content: "recovered" });
        await idle();
      }
      assert.deepEqual(restored.listActiveRuns(), []);
      assert.deepEqual(requests, []);
      assert.deepEqual(restart().triggerAutoResume().autoResumedIds, []);
    });
  }
}
