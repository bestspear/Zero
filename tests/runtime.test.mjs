import assert from "node:assert/strict";
import { existsSync, mkdtempSync, readFileSync, rmSync, symlinkSync, truncateSync, writeFileSync } from "node:fs";
import { createServer } from "node:http";
import { createRequire } from "node:module";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { after, test } from "node:test";
import { setTimeout as delay } from "node:timers/promises";
import { build } from "esbuild";

const bundleDir = mkdtempSync(join(tmpdir(), "zero-runtime-"));
const outfile = join(bundleDir, "runtime.cjs");
after(() => rmSync(bundleDir, { recursive: true, force: true }));
await build({
  stdin: {
    contents:
      [
        "agentLoop",
        "configStore",
        "coreTools",
        "sessionStore",
        "skillStore",
        "taskManager",
        "messageSanitizer",
        "mcpManager",
      ]
        .map((file) => `export * from "./${file}.ts";`)
        .join("\n") + '\nexport { AgentBridge } from "../agentBridge.ts"; export { app } from "electron";',
    resolveDir: resolve("electron/agent"),
  },
  bundle: true,
  platform: "node",
  outfile,
  plugins: [
    {
      name: "isolated-electron",
      setup(builder) {
        builder.onResolve({ filter: /^electron$/ }, () => ({ path: "electron", namespace: "mock" }));
        builder.onLoad({ filter: /.*/, namespace: "mock" }, () => ({ contents: "export const app = {}" }));
      },
    },
  ],
});
const {
  AgentBridge,
  app,
  AgentLoopEngine,
  ConfigStore,
  McpManager,
  SessionStore,
  SkillStore,
  TaskManager,
  executeCoreTool,
  partitionToolCallsForParallel,
  validateMessageProtocol,
} = createRequire(import.meta.url)(outfile);

const posixOnly = { skip: process.platform === "win32" };
const textReply = (content) => ({ content });
const calls = (...items) => ({
  content: "",
  tool_calls: items.map(([name, args], i) => ({
    id: "call-" + i,
    type: "function",
    function: { name, arguments: JSON.stringify(args) },
  })),
});

async function until(check, message, timeout = 3000) {
  const end = Date.now() + timeout;
  while (!check()) {
    if (Date.now() > end) assert.fail(message);
    await delay(10);
  }
}

// Scripted loopback responses allow exact timing of Stop, resume and steering.
// An omitted response holds a real stream open until the client aborts.
async function setup(t, replies = []) {
  const dir = mkdtempSync(join(tmpdir(), "zero-agent-test-"));
  const requests = [],
    events = [],
    callbacks = [];
  const server = createServer(async (req, res) => {
    let body = "";
    for await (const chunk of req) body += chunk;
    const next = replies.shift();
    const payload = JSON.parse(body);
    const reply = typeof next === "function" ? next(payload) : next;
    requests.push({ body: payload, res, url: req.url, auth: req.headers.authorization });
    if (reply?.error) {
      res.writeHead(400, { "Content-Type": "application/json" });
      res.end(JSON.stringify(reply));
    } else if (reply) {
      res.writeHead(200, { "Content-Type": "application/json" });
      res.end(JSON.stringify({ choices: [{ message: reply }] }));
    } else {
      res.writeHead(200, { "Content-Type": "text/event-stream" });
      res.write('data: {"choices":[{"delta":{"content":"partial"}}]}\n\n');
    }
  });
  await new Promise((done) => server.listen(0, "127.0.0.1", done));
  const sessionStore = new SessionStore(dir);
  const configStore = new ConfigStore(dir);
  configStore.upsertProvider({
    id: "mock",
    name: "mock",
    protocol: "openai",
    enabled: true,
    baseUrl: `http://127.0.0.1:${server.address().port}/v1`,
    apiKey: "test",
    models: [{ id: "test", name: "test", enabled: true }],
  });
  configStore.updateConfig({ autoApprove: true, fullAccess: false, thinkingEnabled: false });
  const taskManager = new TaskManager((event) => callbacks.push(event));
  const deps = {
    sessionStore,
    configStore,
    taskManager,
    skillStore: new SkillStore(dir),
    mcpManager: new McpManager(dir),
    browserEngine: {},
  };
  const engine = new AgentLoopEngine(deps);
  const hooks = {
    emit: (ev) => events.push(ev),
    requestApproval: async () => "rejected",
    onSkillsChanged() {},
  };
  const run = (conversationId = "main", runId = "r", prompt = "start") =>
    engine.run(
      {
        conversationId,
        runId,
        prompt,
        mode: "auto",
        workspacePath: dir,
        locale: "en-US",
      },
      hooks
    );
  const steer = (id) => {
    sessionStore.enqueueInterjection("main", { id, prompt: "steer " + id, createdAt: Date.now() });
    engine.notifySessionInterjection("main");
  };
  const bridges = [];
  function openBridge(browser = {}) {
    app.getPath = () => dir;
    const bridge = new AgentBridge(
      {
        isDestroyed: () => false,
        webContents: {
          on() {},
          send(channel, event) {
            if (channel === "agent://event") events.push(event);
          },
        },
      },
      browser
    );
    bridge.updateConfig(configStore.getConfig());
    bridges.push(bridge);
    return bridge;
  }
  t.after(async () => {
    for (const bridge of bridges) bridge.dispose();
    engine.prepareShutdown();
    taskManager.disposeAll();
    deps.mcpManager.disposeAll();
    server.closeAllConnections();
    await new Promise((done) => server.close(done));
    await delay(10);
    sessionStore.flushSync();
    rmSync(dir, { recursive: true, force: true });
  });
  return { ...deps, dir, run, engine, events, requests, callbacks, hooks, steer, openBridge };
}

const png = "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg==";
const gif = "R0lGODlhAQABAIAAAAAAAP///ywAAAAAAQABAAACAUwAOw==";
const readTool = path => ["fs", { action: "read", path }];
const requestImages = request => request.body.messages.flatMap(m =>
  Array.isArray(m.content) ? m.content.filter(p => p.type === "image_url").map(p => p.image_url.url) : []);

test("mixed reads attach real image bytes in tool order for one request without saving pixels", async t => {
  const { dir, run, browserEngine, requests, sessionStore, events } = await setup(t, [
    calls(readTool("one.jpg"), readTool("note.txt"), readTool("two.gif"), ["browser", { action: "screenshot" }]),
    calls(readTool("note.txt")), textReply("done"),
  ]);
  writeFileSync(join(dir, "one.jpg"), Buffer.from(png, "base64"));
  writeFileSync(join(dir, "two.gif"), Buffer.from(gif, "base64"));
  writeFileSync(join(dir, "note.txt"), "sample text");
  const screenshot = "data:image/png;base64," + png;
  browserEngine.executeTool = async () => ({ ok: true, data: { dataUrl: screenshot } });
  await run();
  assert.deepEqual(requestImages(requests[0]), []);
  assert.deepEqual(requestImages(requests[1]), [screenshot, "data:image/gif;base64," + gif, screenshot]);
  const wire = requests[1].body.messages;
  const start = wire.findIndex(m => m.role === "tool");
  assert.deepEqual(wire.slice(start, start + 4).map(m => m.tool_call_id), ["call-0", "call-1", "call-2", "call-3"]);
  assert.match(wire[start + 1].content, /sample text/);
  assert.deepEqual(requestImages(requests[2]), []);
  const session = sessionStore.get("main");
  assert.deepEqual(validateMessageProtocol(session.middleMessages), []);
  assert.doesNotMatch(JSON.stringify({ session, events }), /Tool images in order|iVBORw0KGgo|R0lGODlh/);
});

test("an empty model reply retries the exact image that was read even after the file changes", async t => {
  const { dir, run, requests } = await setup(t, [
    calls(readTool("chart.png")),
    () => {
      writeFileSync(join(dir, "chart.png"), Buffer.from(gif, "base64"));
      return textReply("");
    },
    textReply("done"),
  ]);
  writeFileSync(join(dir, "chart.png"), Buffer.from(png, "base64"));
  await run();
  assert.deepEqual(requestImages(requests[1]), ["data:image/png;base64," + png]);
  assert.deepEqual(requestImages(requests[2]), requestImages(requests[1]));
});

test("unreadable or unauthorized images only produce tool errors, other binaries remain text summaries", async t => {
  const names = ["invalid.png", "huge.png", "missing.png", "other.bin"];
  if (process.platform !== "win32") names.push("outside.png");
  const { dir, run, requests, sessionStore } = await setup(t, [
    calls(...names.map(readTool)), textReply("done"),
  ]);
  writeFileSync(join(dir, "invalid.png"), "bad image");
  writeFileSync(join(dir, "huge.png"), "");
  truncateSync(join(dir, "huge.png"), 10 * 1024 * 1024 + 1);
  writeFileSync(join(dir, "other.bin"), Buffer.from([0, 1]));
  if (process.platform !== "win32") {
    const external = join(bundleDir, "fixture.png");
    writeFileSync(external, Buffer.from(png, "base64"));
    symlinkSync(external, join(dir, "outside.png"));
  }
  await run();
  assert.deepEqual(requestImages(requests[1]), []);
  const results = sessionStore.get("main").middleMessages.filter(m => m.role === "tool");
  assert.match(results[0].content, /Invalid image/);
  assert.match(results[1].content, /10 MB/);
  assert.equal(results[2].status, "error");
  assert.match(results[3].content, /Binary file/);
  if (process.platform !== "win32") assert.match(results[4].content, /outside workspace/);
});

test("new steering images take priority over a full batch of parallel image reads", async t => {
  const paths = Array.from({ length: 9 }, (_, i) => i + ".png");
  const { dir, run, engine, sessionStore, requests, events } = await setup(t, [
    calls(...paths.map(readTool)), null, textReply("done"),
  ]);
  for (const name of paths) writeFileSync(join(dir, name), Buffer.from(png, "base64"));
  writeFileSync(join(dir, "new.gif"), Buffer.from(gif, "base64"));
  const pending = run();
  await until(() => events.some(e => e.type === "text_delta"), "no image request");
  assert.equal(requestImages(requests[1]).length, 8);
  assert.match(JSON.stringify(requests[1].body.messages), /Image limit reached/);
  sessionStore.enqueueInterjection("main", {
    id: "new-input", prompt: "compare", createdAt: Date.now(),
    attachments: [{ id: "new", name: "new.gif", path: "new.gif", kind: "image" }],
  });
  engine.notifySessionInterjection("main");
  await pending;
  const images = requestImages(requests[2]);
  assert.equal(images.length, 8);
  assert.equal(images.at(-1), "data:image/gif;base64," + gif);
  assert.match(JSON.stringify(requests[2].body.messages), /No image for: call-7/);
});

test("upgrading the old plan rule preserves custom constraints, empty lists and compression settings", (t) => {
  const dir = mkdtempSync(join(tmpdir(), "zero-plan-config-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const path = join(dir, "agent-config.json");
  const old = "严格按当前执行计划逐步推进，步骤完成或范围变化时必须通过 plan 工具同步更新，禁止跳过未完成步骤直接结束。";
  const custom = "仅使用本月资料。";
  const config = { schemaVersion: 2, hardConstraints: [custom, old], compactionThreshold: 0.91, contextWindowTokens: 500000 };
  writeFileSync(path, JSON.stringify(config));
  const store = new ConfigStore(dir);
  const upgraded = store.getConfig();
  assert.equal(upgraded.hardConstraints[0], custom);
  assert.match(upgraded.hardConstraints[1], /新证据/);
  assert.equal(upgraded.compactionThreshold, config.compactionThreshold);
  assert.equal(upgraded.contextWindowTokens, config.contextWindowTokens);
  assert.deepEqual(new ConfigStore(dir).getConfig().hardConstraints, upgraded.hardConstraints);
  store.updateConfig({ hardConstraints: [old] });
  assert.deepEqual(new ConfigStore(dir).getConfig().hardConstraints, [old]);
  writeFileSync(path, JSON.stringify({ ...config, hardConstraints: [] }));
  assert.deepEqual(new ConfigStore(dir).getConfig().hardConstraints, []);
});

test("a failed route keeps its evidence available for a new approach on the user's next turn", async (t) => {
  const { run, sessionStore, requests } = await setup(t, [
    calls(["plan", { action: "set", steps: [
      { id: "paper", title: "Read paper copies", anchor: "Copies archived", status: "failed" },
    ] }]),
    textReply("Copies unavailable"),
    textReply("Blocked until a digital record is available"),
    calls(["plan", { action: "set", steps: [
      { id: "digital", title: "Use signed index", anchor: "July ledger", status: "done" },
    ] }]),
    textReply("Index checked"),
  ]);
  await run("main", "one", "Check July reports");
  assert.match(requests[2].body.messages.at(-1).content, /\[Plan Recovery\]/);
  assert.equal(sessionStore.get("main").currentPlan[0].status, "failed");
  await run("main", "two", "Use digital records");
  const pinned = requests[3].body.messages.at(-1).content.split("<pinned_core_context>").at(-1);
  assert.match(pinned, /Copies archived/);
  assert.match(pinned, /Check July reports/);
  assert.match(pinned, /Use digital records/);
  assert.equal(sessionStore.get("main").currentPlan[0].id, "digital");
});

const failedPlan = () => calls(["plan", { action: "set", steps: [
  { id: "ok", title: "Locate report", status: "done" },
  { id: "a", title: "Read totals", status: "failed", anchor: "Page missing" },
  { id: "b", title: "Read notes", status: "failed", anchor: "Empty appendix" },
  { id: "next", title: "Reconcile records", status: "pending" },
] }]);

test("failed steps share one corrective pass, even if a tool reports the same blocker", async (t) => {
  const { run, sessionStore, requests } = await setup(t, [
    failedPlan(), textReply("Missing sources"),
    calls(["plan", { action: "update", stepId: "a", anchor: "Awaiting page", status: "failed" }]),
    textReply("Awaiting sources"),
    calls(["fs", { action: "list", path: "." }]), textReply("Files listed"),
  ]);
  await run("main", "one", "Review records");
  assert.equal(requests.length, 4);
  const session = sessionStore.get("main");
  const reviews = session.middleMessages.filter(m => m.synthetic && m.content.startsWith("[Plan Recovery]"));
  assert.equal(reviews.length, 1);
  assert.match(reviews[0].content, /a: Read totals .*Page missing/);
  assert.match(reviews[0].content, /b: Read notes .*Empty appendix/);
  assert.doesNotMatch(reviews[0].content, /Locate report|Reconcile records/);
  assert.equal(session.latestUserPrompt, "Review records");
  assert.equal(session.currentPlan[0].status, "done");
  assert.equal(session.currentPlan[1].anchor, "Awaiting page");
  assert.deepEqual(validateMessageProtocol(session.middleMessages), []);
  await run("main", "two", "List files in this folder");
  assert.equal(requests.length, 6);
  assert.equal(sessionStore.get("main").currentPlan[1].status, "failed");
});

test("a verified alternative retires obsolete failures and only its final answer stays in chat", async (t) => {
  const { run, sessionStore, requests, events } = await setup(t, [
    failedPlan(),
    calls(["plan", { action: "update", stepId: "next", status: "done", anchor: "Signed register" }]),
    textReply("Draft answer"),
    calls(["plan", { action: "update", updates: [
      { stepId: "a", status: "skipped", anchor: "Missing page replaced by signed register" },
      { stepId: "b", status: "skipped", anchor: "Empty appendix replaced by signed register" },
    ] }]),
    textReply("Verified answer"),
  ]);
  await run();
  assert.equal(requests.length, 5);
  const review = requests[3].body.messages.at(-1).content;
  assert.match(review, /verified route .*skipped/);
  const session = sessionStore.get("main");
  assert.deepEqual(session.currentPlan.map(step => step.status), ["done", "skipped", "skipped", "done"]);
  assert.equal(session.lastOutput, "Verified answer");
  const draft = events.find(e => e.type === "text_delta" && e.delta === "Draft answer");
  assert.deepEqual(events.filter(e => e.type === "block_reset").map(e => e.blockId), [draft.blockId]);
  assert.ok(session.middleMessages.some(m => m.role === "assistant" && m.content === "Draft answer"));
  assert.deepEqual(validateMessageProtocol(session.middleMessages), []);
});

test("Stop interrupts an automatic plan review and preserves unresolved steps", async (t) => {
  const { run, engine, sessionStore, requests } = await setup(t, [
    failedPlan(), textReply("Missing sources"), null,
  ]);
  const pending = run();
  await until(() => requests.length === 3, "review never started");
  assert.match(requests.at(-1).body.messages.at(-1).content, /\[Plan Recovery\]/);
  engine.cancelSession("main");
  await pending;
  const session = sessionStore.get("main");
  assert.equal(session.status, "paused");
  assert.equal(session.currentPlan.filter(s => s.status === "failed").length, 2);
  assert.equal(requests.length, 3);
  assert.deepEqual(validateMessageProtocol(session.middleMessages), []);
});

test("steering supersedes a failed plan review without restarting the abandoned work", async (t) => {
  const { run, steer, sessionStore, requests } = await setup(t, [
    failedPlan(), textReply("Missing sources"), null, textReply("Here is the summary"), textReply("Unexpected retry"),
  ]);
  const pending = run("main", "one", "Review records");
  await until(() => requests.length === 3, "review never started");
  steer("pause the search and summarize");
  await pending;
  const session = sessionStore.get("main");
  assert.equal(requests.length, 4);
  assert.equal(session.latestUserPrompt, "steer pause the search and summarize");
  assert.equal(session.lastOutput, "Here is the summary");
  assert.equal(session.currentPlan.filter(s => s.status === "failed").length, 2);
  assert.deepEqual(validateMessageProtocol(session.middleMessages), []);
});

test("a denied write does not prompt the agent to try again during plan review", async (t) => {
  const { run, hooks, requests, configStore, dir } = await setup(t, [
    calls(["fs", { action: "write", path: "denied.txt", content: "X" }]),
    failedPlan(), textReply("Declined"), textReply("Unexpected retry"),
  ]);
  let approvals = 0;
  configStore.updateConfig({ autoApprove: false });
  hooks.requestApproval = async () => { approvals++; return "rejected"; };
  await run();
  assert.equal(approvals, 1);
  assert.equal(requests.length, 3);
  assert.equal(existsSync(join(dir, "denied.txt")), false);
});

test("the advertised plan format and field error allow an update and an insertion to be retried together", async (t) => {
  const report = { id: "report", title: "Read report", status: "in_progress" };
  const done = { id: report.id, status: "done" };
  const verify = { id: "verify", title: "Verify total", status: "in_progress" };
  const { run, requests, events, sessionStore } = await setup(t, [
    calls(["plan", { action: "set", steps: [report] }]),
    calls(["plan", { action: "update", steps: [done, verify] }]),
    calls(
      ["plan", { action: "update", steps: [done] }],
      ["plan", { action: "add", steps: [{ ...verify, after: report.id }] }]
    ),
    calls(["plan", { action: "update", steps: [{ id: verify.id, status: "done" }] }]),
    textReply("Verified"),
  ]);
  await run();
  const plan = requests[0].body.tools.find(t => t.function.name === "plan").function;
  assert.deepEqual(Object.keys(plan.parameters.properties), ["action", "steps", "reason"]);
  const feedback = requests[2].body.messages.filter(m => m.role === "tool").at(-1).content;
  assert.match(feedback, /update\.steps\[1\]\.id.*verify.*add/);
  assert.match(feedback, /No changes applied/);
  // The loop also publishes snapshots at the start and end of the run.
  const snapshots = events.filter(e => e.type === "steps_updated").map(e => e.steps.map(s => s.status));
  assert.deepEqual(snapshots, [
    [], ["in_progress"], ["done"], ["done", "in_progress"], ["done", "done"], ["done", "done"],
  ]);
  assert.deepEqual(validateMessageProtocol(sessionStore.get("main").middleMessages), []);
});

test("a rejected route change never runs its dependent action or alters the goal", async (t) => {
  const { run, sessionStore, requests, events, dir } = await setup(t, [
    calls(["plan", { action: "set", steps: [{ id: "review", title: "Review draft", status: "in_progress" }] }]),
    calls(
      ["plan", { action: "update", updates: [
        { stepId: "review", status: "skipped" }, { stepId: "missing", status: "in_progress" },
      ] }],
      ["fs", { action: "write", path: "wrong.txt", content: "should never run" }]
    ),
    calls(["plan", { action: "set", reason: "Use the available outline", steps: [
      { id: "outline", title: "Check outline", anchor: "contents.md", status: "done" },
    ] }]),
    textReply("checked"),
  ]);
  await run("main", "r", "Review the report");
  assert.equal(existsSync(join(dir, "wrong.txt")), false);
  const correction = requests[2].body.messages.filter(m => m.role === "tool").slice(-2);
  assert.match(correction[0].content, /No changes applied/);
  assert.match(correction[1].content, /plan edit failed/);
  assert.match(correction[1].content, /\[>\] review: Review draft/);
  const pinned = requests[3].body.messages.at(-1).content.split("<pinned_core_context>").at(-1);
  assert.match(pinned, /Review the report/);
  assert.match(pinned, /contents.md/);
  assert.doesNotMatch(pinned, /Review draft/);
  assert.ok(!events.some(e => e.type === "steps_updated" && e.steps.some(s => s.status === "skipped")));
  assert.deepEqual(validateMessageProtocol(sessionStore.get("main").middleMessages), []);
});

test("Stop during SSE is immediately resumable, doesn't cancel other sessions or restart on reload", async (t) => {
  const { engine, run, events, hooks, sessionStore, dir, requests } = await setup(t, [
    null,
    null,
    textReply("resumed"),
  ]);
  const first = run();
  const other = run("other", "other-run");
  await until(() => events.filter((e) => e.type === "text_delta").length === 2, "streams did not start");
  engine.cancelSession("main", "other-run");
  assert.equal(engine.isSessionRunning("main"), false);
  assert.deepEqual(engine.listActiveRuns(), [{ conversationId: "other", runId: "other-run" }]);
  sessionStore.flushSync();
  const reloaded = new SessionStore(dir);
  reloaded.markRunningAsInterrupted();
  assert.equal(reloaded.listResumableSessions().find((s) => s.id === "main").canAutoResume, false);
  const resumed = engine.resumeFromSnapshot(
    { conversationId: "main", runId: "again", reason: "user_resume" },
    hooks
  );
  await until(() => events.some((e) => e.runId === "again" && e.type === "run_completed"), "resume missed");
  await Promise.all([first, resumed]);
  assert.equal(sessionStore.get("main").lastOutput, "resumed");
  assert.equal(sessionStore.get("main").middleMessages.filter((m) => m.role === "user").length, 1);
  assert.match(JSON.stringify(requests[2].body), /Snapshot Resume/);
  assert.equal(requests[2].body.messages.filter((m) => m.content === "partial").length, 1);
  assert.deepEqual(validateMessageProtocol(sessionStore.get("main").middleMessages), []);
  engine.cancel("other-run");
  await other;
});

test("rapid Stop and Send ignores old terminal events while a new run is active", async (t) => {
  const { engine, run, events, sessionStore } = await setup(t, [null, textReply("fresh")]);
  const old = run();
  await until(() => events.some((e) => e.type === "text_delta"), "no text");
  engine.cancelSession("main");
  const fresh = run("main", "second", "new input");
  await Promise.all([old, fresh]);
  assert.equal(sessionStore.get("main").status, "idle");
  assert.equal(sessionStore.get("main").lastOutput, "fresh");
  assert.equal(events.at(-1).runId, "second");
  assert.deepEqual(engine.listActiveRuns(), []);
});

test("steering can replace an in-progress route while keeping the goal and verified leads", async (t) => {
  const first = { id: "scope", title: "Check dates", status: "done", anchor: "July" };
  const { run, events, requests, sessionStore, steer } = await setup(t, [
    calls(["plan", { action: "set", steps: [first, { id: "one", title: "Read receipts", status: "in_progress" }] }]),
    null,
    calls(["plan", { action: "set", steps: [first, { id: "two", title: "Use index", status: "done" }] }]),
    textReply("checked"),
  ]);
  const pending = run("main", "main-run", "Check the total");
  await until(() => events.some(e => e.type === "text_delta"), "no stream");
  steer("use signed index");
  await pending;
  const pinned = requests[2].body.messages.at(-1).content.split("<pinned_core_context>").at(-1);
  assert.match(pinned, /Check the total/);
  assert.match(pinned, /steer use signed index/);
  assert.match(pinned, /July/);
  const active = requests[3].body.messages.at(-1).content.split("## Current Plan").at(-1);
  assert.match(active, /Use index/);
  assert.doesNotMatch(active, /Read receipts/);
  assert.deepEqual(sessionStore.get("main").currentPlan[0], first);
  assert.deepEqual(validateMessageProtocol(sessionStore.get("main").middleMessages), []);
});

test("multiple steering messages interrupt stalled inference and chain run IDs in order", async (t) => {
  const { engine, run, events, requests, sessionStore, steer } = await setup(t);
  const pending = run();
  await until(() => events.some((e) => e.type === "text_delta"), "no stream");
  steer("one");
  steer("two");
  await until(() => requests.length === 2, "steering blocked on previous stream");
  assert.deepEqual(
    events.filter((e) => e.type === "interjection_absorbed").map((e) => [e.runId, e.continuationRunId]),
    [
      ["r", "r-int-1"],
      ["r-int-1", "r-int-2"],
    ]
  );
  assert.deepEqual(engine.listActiveRuns(), [{ conversationId: "main", runId: "r-int-2" }]);
  const context = JSON.stringify(requests[1].body.messages);
  for (const text of ["steer one", "steer two", "partial"]) assert.ok(context.includes(text));
  engine.cancel("r");
  await pending;
  assert.equal(events.at(-1).type, "run_cancelled");
  assert.equal(events.at(-1).runId, "r-int-2");
  assert.equal(sessionStore.get("main").pendingInterjections.length, 0);
});

test("Stop while waiting for approval repairs tool history and a late approval cannot write", async (t) => {
  const { hooks, configStore, engine, run, requests, sessionStore, dir } = await setup(t, [
    calls(["fs", { action: "write", path: "late", content: "late" }]),
    textReply("continued"),
  ]);
  let approve;
  hooks.requestApproval = () =>
    new Promise((done) => {
      approve = done;
    });
  configStore.updateConfig({ autoApprove: false });
  const pending = run();
  await until(() => approve, "approval not requested");
  engine.cancelSession("main");
  await pending;
  approve("approved");
  assert.equal(sessionStore.get("main").status, "paused");
  assert.deepEqual(validateMessageProtocol(sessionStore.get("main").middleMessages), []);
  await engine.resumeFromSnapshot(
    { conversationId: "main", runId: "resume", reason: "user_resume" },
    hooks
  );
  assert.equal(existsSync(join(dir, "late")), false);
  assert.match(JSON.stringify(requests[1].body), /Stopped by user/);
});

test(
  "steering detaches an exec wait even with killOnTimeout and skips later stale writes",
  posixOnly,
  async (t) => {
    const { run, steer, taskManager, dir, sessionStore, callbacks, requests } = await setup(t, [
      calls(
        ["exec", { command: "sleep 10", killOnTimeout: true }],
        ["fs", { action: "write", path: "stale", content: "old" }]
      ),
      textReply("adjusted"),
    ]);
    const pending = run();
    await until(() => taskManager.listRunningTasks().length, "command did not start");
    steer("change");
    await until(() => requests.length === 2, "wait did not detach");
    await pending;
    assert.equal(existsSync(join(dir, "stale")), false);
    assert.deepEqual(validateMessageProtocol(sessionStore.get("main").middleMessages), []);
    assert.equal(taskManager.listRunningTasks().length, 1);
    const task = taskManager.listRunningTasks()[0];
    assert.equal(taskManager.cancelTask(task.id), true);
    await delay(20);
    assert.deepEqual(callbacks, []);
  }
);

test("blocking subagent detaches on steer and parent Stop cancels the whole tree", posixOnly, async (t) => {
  const { run, steer, engine, taskManager, sessionStore, callbacks, requests } = await setup(t, [
    calls(["subagent", { action: "spawn", blocking: true, task: "child" }]),
    calls(["exec", { command: "sleep 10" }]),
    null,
  ]);
  const pending = run();
  await until(() => taskManager.listRunningTasks().length === 2, "missing child or command");
  const child = sessionStore.listSubagentSessions("main")[0];
  steer("change");
  await until(() => requests.length === 3, "parent waiting on child");
  engine.cancelSession("main");
  await pending;
  await until(() => sessionStore.get(child.id).status === "cancelled", "child still running");
  assert.deepEqual(taskManager.listRunningTasks(), []);
  assert.deepEqual(engine.listActiveRuns(), []);
  assert.deepEqual(callbacks, []);
});

test(
  "cancelling a command stops descendants that ignore SIGTERM after their shell exits",
  posixOnly,
  async (t) => {
    const deps = await setup(t);
    const { dir, sessionStore, taskManager } = deps;
    const session = sessionStore.getOrCreate({ id: "main", workspacePath: dir, firstUserPrompt: "test" });
    const result = await executeCoreTool(
      "exec",
      {
        command: `/bin/sh -c 'trap "" TERM; echo $$ > child.pid; sleep 8' & wait`,
        background: true,
      },
      { ...deps, session, workspacePath: dir, autoApprove: true, signal: new AbortController().signal }
    );
    const { taskId } = JSON.parse(result.output);
    const pidFile = join(dir, "child.pid");
    await until(() => existsSync(pidFile) && readFileSync(pidFile, "utf8").trim(), "missing child pid");
    const pid = Number(readFileSync(pidFile, "utf8").trim());
    assert.ok(pid > 1);
    assert.equal(taskManager.cancelTask(taskId), true);
    await until(() => {
      try {
        process.kill(pid, 0);
        return false;
      } catch (e) {
        return e.code === "ESRCH";
      }
    }, "a descendant is still alive");
  }
);

test("steering during approval retracts stale approvals before continuing", async (t) => {
  const { hooks, configStore, run, steer, requests, sessionStore, dir } = await setup(t, [
    calls(["fs", { action: "write", path: "late", content: "old" }]),
    textReply("changed course"),
  ]);
  let approval;
  hooks.requestApproval = ({ signal }) =>
    new Promise((done) => {
      approval = signal;
      signal.addEventListener("abort", () => done("rejected"), { once: true });
    });
  configStore.updateConfig({ autoApprove: false });
  const pending = run();
  await until(() => approval, "approval not requested");
  steer("cancel write");
  await until(() => requests.length === 2, "stale approval blocked steering");
  await pending;
  assert.equal(approval.aborted, true);
  assert.equal(existsSync(join(dir, "late")), false);
  assert.equal(sessionStore.get("main").lastOutput, "changed course");
});

test("subagent with a restricted empty tool scope cannot use a disallowed tool", async (t) => {
  const { run, requests, dir, callbacks } = await setup(t, [
    calls(["subagent", { action: "spawn", task: "child", allowedTools: [] }]),
    calls(["fs", { action: "write", path: "unexpected", content: "wrong" }]),
    textReply("child done"),
    textReply("parent done"),
  ]);
  await run();
  assert.equal(requests[1].body.tools?.length ?? 0, 0);
  assert.equal(existsSync(join(dir, "unexpected")), false);
  assert.match(JSON.stringify(requests[2].body), /not allowed/);
  assert.deepEqual(callbacks, []);
});

test("Stop on an async subagent does not let its cancellation wake the parent", async (t) => {
  const isChild = (body) => body.messages[0].content.includes("scoped Zero subagent");
  const respond = (body) => (isChild(body) ? null : textReply("yield"));
  const { engine, run, requests, sessionStore, callbacks, taskManager } = await setup(t, [
    calls(["subagent", { action: "spawn", task: "child", blocking: false }]),
    respond,
    respond,
  ]);
  const parent = run();
  await until(() => requests.length === 3, "child missing");
  await parent;
  const child = sessionStore.listSubagentSessions("main")[0];
  engine.cancelSession(child.id);
  await until(() => requests.find((r) => isChild(r.body))?.res.destroyed, "child stream still open");
  assert.deepEqual(taskManager.listRunningTasks(), []);
  assert.equal(sessionStore.get(child.id).status, "cancelled");
  assert.equal(sessionStore.get("main").status, "idle");
  assert.deepEqual(callbacks, []);
});

test("completion queued just before Stop cannot be delivered to the next run", async () => {
  const callbacks = [];
  const manager = new TaskManager((event) => callbacks.push(event));
  for (const id of ["a", "b"]) {
    const handle = manager.registerTask({
      id,
      callbackSessionId: id,
      kind: "command",
      label: id,
      cancelFn() {},
    });
    handle.complete("completed");
  }
  manager.cancelSessionTasks("a");
  await delay(0);
  assert.deepEqual(
    callbacks.map((event) => event.targetSessionId),
    ["b"]
  );
});

test("pending local MCP approvals stay disabled after Stop and restart", async (t) => {
  const configs = { mcpServers: { a: { command: "mock-a" }, b: { command: "mock-b" } } };
  const { hooks, configStore, engine, run, dir } = await setup(t, [
    calls(["mcp", { action: "import_json", configJson: JSON.stringify(configs) }]),
  ]);
  let approval;
  hooks.requestApproval = ({ signal }) =>
    new Promise((done) => {
      approval = signal;
      signal.addEventListener("abort", () => done("rejected"), { once: true });
    });
  configStore.updateConfig({ autoApprove: false });
  const pending = run();
  await until(() => approval, "no MCP approval");
  engine.cancelSession("main");
  await pending;
  const restarted = new McpManager(dir);
  assert.deepEqual(
    restarted.listServers().map((s) => s.enabled),
    [false, false]
  );
  await assert.rejects(restarted.ensureConnected("a"), /disabled/);
  restarted.disposeAll();
});

test("MCP handshake cancellation respects other waiters and closes an abandoned transport", async (t) => {
  const { mcpManager } = await setup(t);
  const connections = [];
  const server = createServer((_req, res) => {
    connections.push(res);
  });
  await new Promise((done) => server.listen(0, "127.0.0.1", done));
  t.after(() => {
    server.closeAllConnections();
    server.close();
  });
  mcpManager.upsertServer({ name: "shared", url: `http://127.0.0.1:${server.address().port}/rpc` });
  const a = new AbortController();
  const b = new AbortController();
  const first = mcpManager.connectServer("shared", a.signal);
  const second = mcpManager.connectServer("shared", b.signal);
  await until(() => connections.length, "handshake not started");
  a.abort();
  await assert.rejects(first, /aborted/);
  assert.equal(mcpManager.listServers()[0].status, "connecting");
  b.abort();
  await assert.rejects(second, /aborted/);
  assert.equal(mcpManager.listServers()[0].status, "disconnected");
  await until(() => connections[0].destroyed, "abandoned handshake was left open");
  assert.equal(connections.length, 1);
});

test("Stop sends MCP cancellation to the server and leaves the transport usable", async (t) => {
  const { mcpManager, taskManager, run, engine, callbacks } = await setup(t, [
    calls(["mcp", { action: "call", server: "local", tool: "slow" }]),
  ]);
  const rpc = [];
  const server = createServer(async (req, res) => {
    let body = "";
    for await (const chunk of req) body += chunk;
    const message = JSON.parse(body);
    rpc.push(message);
    if (message.params?.name === "slow") return;
    const result =
      message.method === "tools/list" ? { tools: [{ name: "slow" }, { name: "fast" }] } : { ok: true };
    res.writeHead(200, { "Content-Type": "application/json" });
    res.end(JSON.stringify({ jsonrpc: "2.0", id: message.id, result }));
  });
  await new Promise((done) => server.listen(0, "127.0.0.1", done));
  t.after(() => {
    server.closeAllConnections();
    server.close();
  });
  mcpManager.upsertServer({ name: "local", url: `http://127.0.0.1:${server.address().port}/rpc` });
  const pending = run();
  await until(() => rpc.some((r) => r.params?.name === "slow"), "no long MCP call");
  engine.cancelSession("main");
  await pending;
  await until(() => rpc.some((r) => r.method === "notifications/cancelled"), "MCP server not notified");
  assert.equal(rpc.at(-1).params.requestId, rpc.find((r) => r.params?.name === "slow").id);
  assert.deepEqual(taskManager.listRunningTasks(), []);
  assert.deepEqual(callbacks, []);
  assert.deepEqual(await mcpManager.callTool({ server: "local", tool: "fast" }), { ok: true });
  assert.equal(rpc.filter((r) => r.method === "initialize").length, 1);
});

test("bridge restart resumes interrupted sessions once and never wakes user-paused work", async (t) => {
  const { openBridge, events, requests, dir } = await setup(t, [null, null, textReply("recovered")]);
  const before = openBridge();
  for (const id of ["paused", "interrupted"]) {
    before.startRun({ conversationId: id, runId: id, prompt: id, mode: "auto", workspacePath: dir });
    await until(() => events.some((e) => e.runId === id && e.type === "text_delta"), "stream not ready");
  }
  before.cancelSession("paused");
  before.prepareShutdown();
  before.dispose();
  const after = openBridge();
  assert.deepEqual(after.triggerAutoResume().autoResumedIds, ["interrupted"]);
  assert.deepEqual(after.triggerAutoResume().autoResumedIds, []);
  await until(() => after.listActiveRuns().length === 0, "recovery did not complete");
  assert.equal(requests.length, 3);
  assert.match(JSON.stringify(requests[2].body), /desktop process restarted/);
  assert.equal(requests[2].body.messages.filter((m) => m.content === "partial").length, 1);
  assert.deepEqual(
    after.listResumableSessions().map((s) => [s.id, s.canAutoResume]),
    [["paused", false]]
  );
  assert.deepEqual(after.resumeSession("interrupted"), { started: false });
  assert.equal(events.filter((e) => e.type === "run_started" && e.conversationId === "paused").length, 1);
});

test("Stop is durable even if the process exits before a debounced save", async (t) => {
  const { engine, run, sessionStore, events, dir } = await setup(t);
  const pending = run();
  await until(() => events.some((e) => e.type === "text_delta"), "stream not ready");
  sessionStore.flushSync();
  engine.cancelSession("main");
  const disk = new SessionStore(dir);
  assert.deepEqual(disk.markRunningAsInterrupted(), []);
  assert.equal(disk.get("main").status, "paused");
  assert.equal(disk.get("main").middleMessages.at(-1).content, "partial");
  await pending;
});

test("removed steering is never absorbed and never affects later actions", async (t) => {
  const { openBridge, events, requests, dir, configStore } = await setup(t, [
    calls(["browser", { action: "snapshot" }], ["fs", { action: "write", path: "allowed", content: "ok" }]),
    textReply("done"),
  ]);
  configStore.updateConfig({ autoApprove: false });
  let finish;
  const bridge = openBridge({
    executeTool: () =>
      new Promise((resolve) => {
        finish = resolve;
      }),
  });
  bridge.startRun({
    conversationId: "main",
    runId: "r",
    prompt: "original",
    mode: "auto",
    workspacePath: dir,
  });
  await until(() => finish, "no blocking tool");
  assert.equal(bridge.interjectSession("main", { id: "drop", prompt: "never send" }).mode, "interjected");
  assert.equal(bridge.listSessions()[0].pendingInterjections.length, 1);
  assert.equal(bridge.cancelInterjection("main", "drop").removed, true);
  finish({ ok: true, data: { ready: true } });
  await until(() => events.some((e) => e.type === "approval_requested"), "approval silently discarded");
  const { approvalId } = events.find((e) => e.type === "approval_requested");
  bridge.resolveApproval("r", "main", approvalId, "approved");
  await until(() => bridge.listActiveRuns().length === 0, "run did not finish");
  assert.equal(readFileSync(join(dir, "allowed"), "utf8"), "ok");
  assert.equal(
    events.some((e) => e.type === "interjection_absorbed"),
    false
  );
  assert.doesNotMatch(JSON.stringify(requests[1].body), /never send/);
});

test("only unabsorbed steering survives a shutdown and is delivered exactly once on restart", async (t) => {
  const { openBridge, events, requests, dir } = await setup(t, [
    calls(["browser", { action: "snapshot" }]),
    textReply("resumed"),
  ]);
  let finish;
  const before = openBridge({
    executeTool: () =>
      new Promise((resolve) => {
        finish = resolve;
      }),
  });
  before.startRun({
    conversationId: "main",
    runId: "r",
    prompt: "original",
    mode: "auto",
    workspacePath: dir,
  });
  await until(() => finish, "no blocking tool");
  before.interjectSession("main", { id: "gone", prompt: "never send" });
  before.cancelInterjection("main", "gone");
  before.interjectSession("main", { id: "keep", prompt: "new guidance" });
  before.dispose();
  finish({ ok: true, data: {} });
  const after = openBridge();
  assert.deepEqual(
    after.listSessions()[0].pendingInterjections.map((item) => item.id),
    ["keep"]
  );
  assert.deepEqual(after.triggerAutoResume().autoResumedIds, ["main"]);
  await until(() => after.listActiveRuns().length === 0, "auto resume blocked");
  const absorbed = events.filter((e) => e.type === "interjection_absorbed");
  assert.deepEqual(
    absorbed.map((e) => e.interjectionId),
    ["keep"]
  );
  assert.deepEqual(after.listSessions()[0].pendingInterjections, []);
  assert.match(JSON.stringify(requests[1].body), /new guidance/);
  assert.doesNotMatch(JSON.stringify(requests[1].body), /never send/);
});

test("manual compaction never creates or reactivates an agent task", async (t) => {
  const { engine, run, sessionStore, requests } = await setup(t, [
    textReply("first answer"),
    null,
    null,
    textReply("summary"),
  ]);
  await run("main", "empty", "/compact");
  assert.equal(sessionStore.get("main"), null);
  await run("main", "first", "original instruction");
  const original = sessionStore.get("main");
  assert.equal(original.originalUserRequest, "original instruction");
  const before = structuredClone(original.middleMessages);
  const compact = run("main", "compress", "/compact");
  await until(() => requests.length === 2, "no compaction");
  engine.cancelSession("main");
  await compact;
  assert.deepEqual(sessionStore.listResumableSessions(), []);
  assert.deepEqual(original.middleMessages, before);
  const follow = run("main", "follow", "next instruction");
  await until(() => requests.length === 3, "no second turn");
  engine.cancelSession("main");
  await follow;
  await run("main", "paused-compress", "/compact");
  assert.equal(original.compactedSummary, "summary");
  assert.equal(original.status, "paused");
  assert.equal(original.stopReason, "user_paused");
});

test("Stop still reaches orphaned background work after more than 100 newer tasks", async () => {
  const manager = new TaskManager(() => {});
  const register = (id, callbackSessionId, subagentSessionId) =>
    manager.registerTask({
      id,
      callbackSessionId,
      subagentSessionId,
      kind: subagentSessionId ? "subagent" : "command",
      label: id,
      cancelFn() {},
      autoCallback: false,
    });
  const parent = register("child", "root", "child");
  const nested = register("grandchild", "child", "grandchild");
  register("background", "grandchild");
  nested.complete("completed");
  parent.complete("completed");
  await delay(5);
  for (let i = 0; i < 105; i++) register("done-" + i, "other").complete("completed");
  assert.deepEqual(manager.cancelSessionTasks("root"), ["background"]);
  assert.deepEqual(manager.listRunningTasks(), []);
});

test("Stop during emergency context compaction never commits a stale summary or retries", async (t) => {
  const overflow = { error: { message: "maximum context length exceeded" } };
  const { engine, run, sessionStore, requests } = await setup(t, [
    textReply("first answer"),
    overflow,
    null,
  ]);
  await run();
  const next = run("main", "second", "new instruction");
  await until(() => requests.length === 3, "missing compaction attempt");
  engine.cancelSession("main");
  await next;
  const saved = sessionStore.get("main");
  assert.equal(saved.compactionCount, 0);
  assert.equal(saved.status, "paused");
  assert.equal(requests.length, 3);
  assert.deepEqual(
    saved.middleMessages.map((m) => m.content),
    ["start", "first answer", "new instruction"]
  );
});

test("context overflow compacts once and retries the current message without duplication", async (t) => {
  const { run, requests, events, sessionStore } = await setup(t, [
    textReply("answer one"),
    { error: { message: "maximum context length exceeded" } },
    textReply("summary from earlier turns"),
    textReply("finished on retry"),
  ]);
  await run();
  await run("main", "next", "specific follow-up");
  assert.equal(requests.length, 4);
  const retry = requests.at(-1).body.messages;
  assert.match(JSON.stringify(retry), /summary from earlier turns/);
  assert.match(JSON.stringify(retry), /specific follow-up/);
  assert.equal(
    sessionStore
      .get("main")
      .middleMessages.filter((m) => m.role === "user" && m.content === "specific follow-up").length,
    1
  );
  assert.equal(sessionStore.get("main").lastOutput, "finished on retry");
  assert.equal(events.at(-1).type, "run_completed");
});

test("two empty responses are a recoverable failure and never release the next turn", async (t) => {
  const { run, requests, events, sessionStore } = await setup(t, [textReply(""), textReply("")]);
  await run();
  assert.equal(requests.length, 2);
  assert.equal(events.at(-1).type, "run_error");
  assert.match(events.at(-1).message, /empty response/);
  assert.equal(sessionStore.get("main").status, "failed");
});

test("wait(any) consumes one result, protects other sessions and leaves remaining callbacks intact", async () => {
  const callbacks = [];
  const manager = new TaskManager((event) => callbacks.push(event));
  const register = (id, callbackSessionId) =>
    manager.registerTask({
      id,
      callbackSessionId,
      kind: "command",
      label: id,
      cancelFn() {},
    });
  const first = register("fast", "main");
  const second = register("slow", "main");
  const other = register("other", "another");
  const pending = manager.waitForTasks({
    taskIds: ["fast", "slow", "other", "fast"],
    callbackSessionId: "main",
    mode: "any",
  });
  first.complete("completed");
  const result = await pending;
  assert.deepEqual(
    result.completed.map((s) => s.id),
    ["fast"]
  );
  assert.deepEqual(
    result.stillRunning.map((s) => s.id),
    ["slow"]
  );
  assert.deepEqual(result.missing, ["other"]);
  second.complete("completed");
  other.complete("completed");
  await delay(0);
  assert.deepEqual(
    callbacks.map((s) => [s.taskId, s.targetSessionId]),
    [
      ["slow", "main"],
      ["other", "another"],
    ]
  );
});

test("watchdog pauses during wait(all), re-arms after steering and stops on cancellation", async () => {
  const callbacks = [];
  const manager = new TaskManager((event) => callbacks.push(event));
  manager.registerTask({
    id: "rpc",
    kind: "mcp",
    label: "slow",
    callbackSessionId: "main",
    getLiveState: () => ({ elapsed: 1 }),
    checkpointIntervalMs: 20,
    cancelFn() {},
  });
  const result = manager.waitForTasks({ taskIds: [], callbackSessionId: "main" });
  await delay(40);
  assert.deepEqual(callbacks, []);
  manager.notifySessionInterjection("main");
  assert.equal((await result).interjected, true);
  await until(() => callbacks.length, "no checkpoint after detach");
  assert.equal(callbacks[0].status, "checkpoint");
  assert.match(callbacks[0].payload.hint, /mcp\(\{ action: "cancel"/);
  manager.cancelSessionTasks("main");
  const count = callbacks.length;
  await delay(50);
  assert.equal(callbacks.length, count);
});

test("subagent returning mid-flow after user interjection integrates without disrupting active work or sibling subagents", async (t) => {
  const dir = mkdtempSync(join(tmpdir(), "zero-multiagent-flow-"));
  const events = [];
  const primaryRequests = [];
  let releaseSubA;
  let releaseSubB;
  let releaseTool1;
  let releaseTool2;
  let toolCallCount = 0;

  const server = createServer(async (req, res) => {
    let raw = "";
    for await (const chunk of req) raw += chunk;
    const payload = JSON.parse(raw);
    const sys = String(payload.messages?.[0]?.content || "");
    const fullText = JSON.stringify(payload.messages || []);

    if (sys.includes("scoped Zero subagent")) {
      if (fullText.includes("audit module A")) {
        await new Promise((resolve) => {
          releaseSubA = resolve;
        });
        res.writeHead(200, { "Content-Type": "application/json" });
        res.end(JSON.stringify({ choices: [{ message: textReply("SUBAGENT_A_VERIFIED_FINDINGS") }] }));
        return;
      }
      if (fullText.includes("audit module B")) {
        await new Promise((resolve) => {
          releaseSubB = resolve;
        });
        res.writeHead(200, { "Content-Type": "application/json" });
        res.end(JSON.stringify({ choices: [{ message: textReply("SUBAGENT_B_LATE_FINDINGS") }] }));
        return;
      }
    }

    primaryRequests.push(payload);
    const step = primaryRequests.length;
    res.writeHead(200, { "Content-Type": "application/json" });
    if (step === 1) {
      res.end(
        JSON.stringify({
          choices: [
            {
              message: calls(
                ["subagent", { action: "spawn", title: "Sub A", task: "audit module A", blocking: false }],
                ["subagent", { action: "spawn", title: "Sub B", task: "audit module B", blocking: false }]
              ),
            },
          ],
        })
      );
      return;
    }
    if (step === 2) {
      res.end(
        JSON.stringify({
          choices: [{ message: calls(["browser", { action: "snapshot" }]) }],
        })
      );
      return;
    }
    if (step === 3) {
      // Main agent absorbed mid-run user interjection and runs a steered tool step
      res.end(
        JSON.stringify({
          choices: [{ message: calls(["browser", { action: "snapshot" }]) }],
        })
      );
      return;
    }
    if (step === 4) {
      // Main agent synthesizes steered step + Sub A callback while Sub B stays running
      res.end(JSON.stringify({ choices: [{ message: textReply("MAIN_SYNTHESIZED_STEER_AND_SUB_A") }] }));
      return;
    }
    // Step 5: Idle wakeup after Sub B finishes later
    res.end(JSON.stringify({ choices: [{ message: textReply("MAIN_INTEGRATED_LATE_SUB_B") }] }));
  });
  await new Promise((done) => server.listen(0, "127.0.0.1", done));

  app.getPath = () => dir;
  const bridge = new AgentBridge(
    {
      isDestroyed: () => false,
      webContents: {
        on() {},
        send(channel, ev) {
          if (channel === "agent://event") events.push(ev);
        },
      },
    },
    {
      executeTool: () =>
        new Promise((resolve) => {
          toolCallCount += 1;
          if (toolCallCount === 1) releaseTool1 = () => resolve({ ok: true, data: { step: "initial_tool" } });
          else releaseTool2 = () => resolve({ ok: true, data: { step: "steered_tool_ok" } });
        }),
    }
  );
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

  t.after(async () => {
    bridge.dispose();
    server.closeAllConnections();
    await new Promise((done) => server.close(done));
    await delay(10);
    rmSync(dir, { recursive: true, force: true });
  });

  bridge.startRun({
    conversationId: "main",
    runId: "r-main",
    prompt: "kick off parallel audits",
    mode: "auto",
    workspacePath: dir,
    locale: "zh-CN",
  });

  // Wait for both background subagents AND main's initial tool to be live simultaneously
  await until(() => releaseSubA && releaseSubB && releaseTool1, "parallel subagents + main tool did not start");
  assert.equal(bridge.listRunningTasks("main").length, 2);

  // User sends a mid-run interjection while both subagents are still running
  const intj = bridge.interjectSession("main", {
    id: "intj-1",
    prompt: "先优先做主线核查，顺便整合后台返回结果",
  });
  assert.equal(intj.mode, "interjected");

  // Main finishes its first tool -> absorbs interjection -> starts steered tool step
  releaseTool1();
  await until(() => Boolean(releaseTool2), "main did not absorb interjection and start steered step");
  assert.equal(events.filter((e) => e.type === "interjection_absorbed").length, 1);

  // CRITICAL: While main is actively inside steered step, Sub A completes and returns!
  releaseSubA();
  await until(
    () => events.some((e) => e.type === "callback_received" && e.callback?.label === "Sub A"),
    "Sub A callback event was not emitted"
  );

  // Main's active steered run MUST NOT be interrupted or duplicated; Sub B MUST stay running
  assert.equal(bridge.listActiveRuns().filter((r) => r.conversationId === "main").length, 1);
  assert.equal(bridge.listRunningTasks("main").length, 1);
  assert.equal(bridge.listRunningTasks("main")[0].label, "Sub B");

  // Complete steered tool -> main integrates BOTH steered result + Sub A callback in Step 4
  releaseTool2();
  await until(
    () => events.some((e) => e.conversationId === "main" && !e.isSubagentEvent && e.type === "run_completed"),
    "main steered run did not complete"
  );

  const step4Text = JSON.stringify(primaryRequests[3].messages);
  assert.match(step4Text, /steered_tool_ok/);
  assert.match(step4Text, /SUBAGENT_A_VERIFIED_FINDINGS/);
  assert.match(step4Text, /Background Callback Integrated/);
  assert.match(step4Text, /Sub B/);

  // Main is now idle while Sub B is still running; release Sub B and verify idle wakeup delivery
  assert.equal(bridge.listActiveRuns().filter((r) => r.conversationId === "main").length, 0);
  releaseSubB();
  await until(() => primaryRequests.length >= 5, "Sub B idle callback wakeup did not fire");
  await until(
    () => events.filter((e) => e.conversationId === "main" && !e.isSubagentEvent && e.type === "run_completed").length >= 2,
    "Sub B wakeup run did not complete"
  );

  const step5Text = JSON.stringify(primaryRequests[4].messages);
  assert.match(step5Text, /SUBAGENT_B_LATE_FINDINGS/);
  assert.equal(bridge.listRunningTasks("main").length, 0);
  bridge.prepareShutdown();
  const savedMain = new SessionStore(join(dir, "zero-agent-data")).get("main");
  assert.ok(savedMain, "saved main session should be flushed to disk");
  assert.deepEqual(validateMessageProtocol(savedMain.middleMessages), []);
});

test("subagent tool supports status inspection, mcpServers scoping, and cancel by subagentSessionId", async (t) => {
  const isChild = (body) => body.messages[0].content.includes("scoped Zero subagent");
  let mainTurn = 0;
  let capturedSubId = "";
  let capturedTaskId = "";
  const router = (body) => {
    if (isChild(body)) return null; // keep subagent alive while parent inspects & cancels it
    mainTurn += 1;
    if (mainTurn === 1) {
      return calls([
        "subagent",
        {
          action: "spawn",
          title: "Scoped Worker",
          task: "inspect scoped mcp",
          blocking: false,
          mcpServers: ["allowed-srv"],
          initialPlan: [{ id: "p1", title: "Step 1", status: "in_progress" }],
        },
      ]);
    }
    if (mainTurn === 2) {
      const sub = sessionStore.listSubagentSessions("main")[0];
      capturedSubId = sub.id;
      capturedTaskId = taskManager.listRunningTasks("main")[0].id;
      return calls(["subagent", { action: "status", subagentSessionId: capturedSubId }]);
    }
    if (mainTurn === 3) {
      return calls(["subagent", { action: "cancel", subagentSessionId: capturedSubId }]);
    }
    return textReply("all inspected and cancelled");
  };
  const { run, requests, sessionStore, taskManager } = await setup(t, [
    router,
    router,
    router,
    router,
    router,
    router,
  ]);

  await run();
  assert.equal(mainTurn, 4);
  assert.ok(capturedSubId && capturedTaskId);
  const subSess = sessionStore.get(capturedSubId);
  assert.deepEqual(subSess.pinnedOverrides?.mcpServers, ["allowed-srv"]);
  assert.equal(subSess.status, "cancelled");
  assert.deepEqual(taskManager.listRunningTasks("main"), []);
  const statusReq = JSON.stringify(
    requests.find((r) => !isChild(r.body) && JSON.stringify(r.body).includes("planProgress"))?.body || ""
  );
  assert.match(statusReq, /planProgress/);
  assert.match(statusReq, /0\/1/);
});

test("subagent callback arriving during /compact is delivered after compact finishes instead of stranded", async (t) => {
  const dir = mkdtempSync(join(tmpdir(), "zero-compact-cb-"));
  const events = [];
  let releaseSub;
  let releaseCompact;
  const primaryBodies = [];

  const server = createServer(async (req, res) => {
    let raw = "";
    for await (const chunk of req) raw += chunk;
    const payload = JSON.parse(raw);
    const sys = String(payload.messages?.[0]?.content || "");
    if (sys.includes("scoped Zero subagent")) {
      await new Promise((resolve) => {
        releaseSub = resolve;
      });
      res.writeHead(200, { "Content-Type": "application/json" });
      res.end(JSON.stringify({ choices: [{ message: textReply("SUB_FINISHED_DURING_COMPACT") }] }));
      return;
    }
    if (sys.includes("working-memory compactor")) {
      await new Promise((resolve) => {
        releaseCompact = resolve;
      });
      res.writeHead(200, { "Content-Type": "application/json" });
      res.end(JSON.stringify({ choices: [{ message: textReply("- compacted summary") }] }));
      return;
    }
    primaryBodies.push(payload);
    res.writeHead(200, { "Content-Type": "application/json" });
    if (primaryBodies.length === 1) {
      res.end(
        JSON.stringify({
          choices: [
            {
              message: calls([
                "subagent",
                { action: "spawn", title: "BG Worker", task: "do bg work", blocking: false },
              ]),
            },
          ],
        })
      );
      return;
    }
    if (primaryBodies.length === 2) {
      res.end(JSON.stringify({ choices: [{ message: textReply("spawned bg worker") }] }));
      return;
    }
    res.end(JSON.stringify({ choices: [{ message: textReply("delivered after compact") }] }));
  });
  await new Promise((done) => server.listen(0, "127.0.0.1", done));

  app.getPath = () => dir;
  const bridge = new AgentBridge(
    {
      isDestroyed: () => false,
      webContents: {
        on() {},
        send(channel, ev) {
          if (channel === "agent://event") events.push(ev);
        },
      },
    },
    {}
  );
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

  t.after(async () => {
    bridge.dispose();
    server.closeAllConnections();
    await new Promise((done) => server.close(done));
    await delay(10);
    rmSync(dir, { recursive: true, force: true });
  });

  bridge.startRun({
    conversationId: "main",
    runId: "r-1",
    prompt: "spawn background subagent",
    mode: "auto",
    workspacePath: dir,
  });
  await until(
    () => Boolean(releaseSub) && events.some((e) => e.runId === "r-1" && e.type === "run_completed"),
    "initial spawn run did not settle"
  );

  // Start /compact on main while BG Worker is still running
  bridge.startRun({
    conversationId: "main",
    runId: "r-compact",
    prompt: "/compact",
    mode: "auto",
    workspacePath: dir,
  });
  await until(() => Boolean(releaseCompact), "compactor did not start");

  // BG Worker finishes RIGHT WHILE /compact is running!
  releaseSub();
  await until(
    () => events.some((e) => e.type === "callback_received" && e.callback?.label === "BG Worker"),
    "BG Worker callback did not arrive during compact"
  );

  // Finish /compact -> onRunFinalized must automatically wake main with the queued subagent result!
  releaseCompact();
  await until(() => primaryBodies.length >= 3, "queued callback was stranded after /compact");
  await until(() => bridge.listActiveRuns().length === 0, "post-compact wakeup run did not settle");
  assert.match(JSON.stringify(primaryBodies[2].messages), /SUB_FINISHED_DURING_COMPACT/);
});

test("mid-run subagent failure preserves partial progress, cleans up children, and alerts parent in callback + pinned context", async (t) => {
  const dir = mkdtempSync(join(tmpdir(), "zero-subagent-fail-"));
  const events = [];
  const primaryBodies = [];
  let subFailStep = 0;
  let releaseFailTrigger;
  let releaseSibling;
  let releaseMainTool;

  const server = createServer(async (req, res) => {
    let raw = "";
    for await (const chunk of req) raw += chunk;
    const payload = JSON.parse(raw);
    const sys = String(payload.messages?.[0]?.content || "");
    const bodyStr = JSON.stringify(payload.messages || []);

    if (sys.includes("scoped Zero subagent")) {
      if (bodyStr.includes("failing audit task")) {
        subFailStep += 1;
        if (subFailStep === 1) {
          // Subagent does partial work + tool call before crashing on step 2
          res.writeHead(200, { "Content-Type": "application/json" });
          res.end(
            JSON.stringify({
              choices: [
                {
                  message: {
                    content: "PARTIAL_SUBAGENT_DISCOVERY_BEFORE_CRASH",
                    tool_calls: [
                      {
                        id: "sub-tc-1",
                        type: "function",
                        function: {
                          name: "fs",
                          arguments: JSON.stringify({ action: "list", path: "." }),
                        },
                      },
                    ],
                  },
                },
              ],
            })
          );
          return;
        }
        await new Promise((resolve) => {
          releaseFailTrigger = resolve;
        });
        // Non-retryable 401 failure mid-run
        res.writeHead(401, { "Content-Type": "application/json" });
        res.end(JSON.stringify({ error: { message: "upstream auth expired mid-run" } }));
        return;
      }
      if (bodyStr.includes("healthy sibling task")) {
        await new Promise((resolve) => {
          releaseSibling = resolve;
        });
        res.writeHead(200, { "Content-Type": "application/json" });
        res.end(JSON.stringify({ choices: [{ message: textReply("SIBLING_STILL_HEALTHY_OK") }] }));
        return;
      }
    }

    primaryBodies.push(payload);
    res.writeHead(200, { "Content-Type": "application/json" });
    if (primaryBodies.length === 1) {
      res.end(
        JSON.stringify({
          choices: [
            {
              message: calls(
                [
                  "subagent",
                  {
                    action: "spawn",
                    title: "Failing Worker",
                    task: "failing audit task",
                    blocking: false,
                    initialPlan: [{ id: "sp1", title: "Scan module", status: "in_progress" }],
                  },
                ],
                [
                  "subagent",
                  {
                    action: "spawn",
                    title: "Healthy Sibling",
                    task: "healthy sibling task",
                    blocking: false,
                  },
                ]
              ),
            },
          ],
        })
      );
      return;
    }
    if (primaryBodies.length === 2) {
      res.end(JSON.stringify({ choices: [{ message: calls(["browser", { action: "snapshot" }]) }] }));
      return;
    }
    if (primaryBodies.length === 3) {
      res.end(JSON.stringify({ choices: [{ message: textReply("PARENT_HANDLED_SUBAGENT_FAILURE") }] }));
      return;
    }
    res.end(JSON.stringify({ choices: [{ message: textReply("PARENT_RECEIVED_HEALTHY_SIBLING") }] }));
  });
  await new Promise((done) => server.listen(0, "127.0.0.1", done));

  app.getPath = () => dir;
  const bridge = new AgentBridge(
    {
      isDestroyed: () => false,
      webContents: {
        on() {},
        send(channel, ev) {
          if (channel === "agent://event") events.push(ev);
        },
      },
    },
    {
      executeTool: () =>
        new Promise((resolve) => {
          releaseMainTool = () => resolve({ ok: true, data: { ok: true } });
        }),
    }
  );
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

  t.after(async () => {
    bridge.dispose();
    server.closeAllConnections();
    await new Promise((done) => server.close(done));
    await delay(10);
    rmSync(dir, { recursive: true, force: true });
  });

  bridge.startRun({
    conversationId: "main",
    runId: "r-fail-aware",
    prompt: "run parallel workers",
    mode: "auto",
    workspacePath: dir,
    locale: "zh-CN",
  });

  await until(
    () => Boolean(releaseFailTrigger && releaseSibling && releaseMainTool),
    "workers and main tool did not start"
  );

  // Trigger mid-run failure on Failing Worker while main's tool and Healthy Sibling are running!
  releaseFailTrigger();
  await until(
    () => events.some((e) => e.type === "callback_received" && e.callback?.status === "failed"),
    "parent did not receive failed callback event"
  );

  // Subagent's in_progress plan step should have transitioned to `failed`
  const subPlanUpdate = events
    .filter((e) => e.isSubagentEvent && e.type === "steps_updated" && e.subagentTitle === "Failing Worker")
    .at(-1);
  assert.equal(subPlanUpdate?.steps?.[0]?.status, "failed");

  // Healthy Sibling MUST still be running undisturbed
  assert.equal(bridge.listRunningTasks("main").length, 1);
  assert.equal(bridge.listRunningTasks("main")[0].label, "Healthy Sibling");

  // Main finishes its active tool -> next turn MUST perceive every failure detail + pinned alert
  releaseMainTool();
  await until(() => primaryBodies.length >= 3, "main did not advance to failure-handling turn");
  await until(
    () => bridge.listActiveRuns().filter((r) => r.conversationId === "main").length === 0,
    "main turn did not finish"
  );

  const failAwareContext = JSON.stringify(primaryBodies[2].messages);
  assert.match(failAwareContext, /\[SUBAGENT FAILED/);
  assert.match(failAwareContext, /upstream auth expired mid-run/);
  assert.match(failAwareContext, /PARTIAL_SUBAGENT_DISCOVERY_BEFORE_CRASH/);
  assert.match(failAwareContext, /fs\.list/);
  assert.match(failAwareContext, /Subagent \/ Task Failure Detected/);
  assert.match(failAwareContext, /Failed Background Tasks/);
  assert.match(failAwareContext, /Healthy Sibling/);

  // Healthy sibling finishes later and still delivers cleanly
  releaseSibling();
  await until(() => primaryBodies.length >= 4, "healthy sibling wakeup did not fire");
  await until(() => bridge.listActiveRuns().length === 0, "sibling wakeup run did not finish");
  assert.match(JSON.stringify(primaryBodies[3].messages), /SIBLING_STILL_HEALTHY_OK/);
});

test("blocking subagent failure and wait() both surface explicit failure warnings and recovery hints", async (t) => {
  const dir = mkdtempSync(join(tmpdir(), "zero-subagent-wait-fail-"));
  const primaryBodies = [];
  let subAttempts = 0;

  const server = createServer(async (req, res) => {
    let raw = "";
    for await (const chunk of req) raw += chunk;
    const payload = JSON.parse(raw);
    const sys = String(payload.messages?.[0]?.content || "");
    const bodyStr = JSON.stringify(payload.messages || []);

    if (sys.includes("scoped Zero subagent")) {
      subAttempts += 1;
      if (bodyStr.includes("must fail")) {
        res.writeHead(401, { "Content-Type": "application/json" });
        res.end(JSON.stringify({ error: { message: "bad subagent token" } }));
        return;
      }
      res.writeHead(200, { "Content-Type": "application/json" });
      res.end(JSON.stringify({ choices: [{ message: textReply("SUB_OK_RESULT") }] }));
      return;
    }

    primaryBodies.push(payload);
    res.writeHead(200, { "Content-Type": "application/json" });
    if (primaryBodies.length === 1) {
      // Spawn one blocking failing subagent
      res.end(
        JSON.stringify({
          choices: [
            {
              message: calls([
                "subagent",
                { action: "spawn", title: "Blocking Fail", task: "must fail blocking", blocking: true },
              ]),
            },
          ],
        })
      );
      return;
    }
    if (primaryBodies.length === 2) {
      // Spawn two background subagents (one fails, one succeeds), then wait(all) on both
      res.end(
        JSON.stringify({
          choices: [
            {
              message: calls(
                ["subagent", { action: "spawn", title: "Wait Fail", task: "must fail bg", blocking: false }],
                ["subagent", { action: "spawn", title: "Wait Ok", task: "succeed bg", blocking: false }]
              ),
            },
          ],
        })
      );
      return;
    }
    if (primaryBodies.length === 3) {
      const spawned = taskManager
        .listTasks("main", "subagent")
        .filter((tk) => tk.label === "Wait Fail" || tk.label === "Wait Ok")
        .map((tk) => tk.id);
      res.end(JSON.stringify({ choices: [{ message: calls(["wait", { taskIds: spawned, mode: "all" }]) }] }));
      return;
    }
    res.end(JSON.stringify({ choices: [{ message: textReply("handled both blocking and wait failures") }] }));
  });
  await new Promise((done) => server.listen(0, "127.0.0.1", done));

  const sessionStore = new SessionStore(dir);
  const configStore = new ConfigStore(dir);
  configStore.upsertProvider({
    id: "mock",
    name: "mock",
    protocol: "openai",
    enabled: true,
    baseUrl: `http://127.0.0.1:${server.address().port}/v1`,
    apiKey: "test",
    models: [{ id: "test", name: "test", enabled: true }],
  });
  configStore.updateConfig({ autoApprove: true, fullAccess: false, thinkingEnabled: false });
  const taskManager = new TaskManager(() => {});
  const engine = new AgentLoopEngine({
    sessionStore,
    configStore,
    taskManager,
    skillStore: new SkillStore(dir),
    mcpManager: new McpManager(dir),
    browserEngine: {},
  });

  t.after(async () => {
    engine.prepareShutdown();
    taskManager.disposeAll();
    server.closeAllConnections();
    await new Promise((done) => server.close(done));
    rmSync(dir, { recursive: true, force: true });
  });

  await engine.run(
    { conversationId: "main", runId: "r-bf", prompt: "test subagent failures", mode: "auto", workspacePath: dir },
    { emit() {}, requestApproval: async () => "approved", onSkillsChanged() {} }
  );

  assert.equal(subAttempts, 3);
  const blockingToolMsg = primaryBodies[1].messages.find((m) => m.role === "tool")?.content || "";
  assert.match(blockingToolMsg, /"failed":\s*true/);
  assert.match(blockingToolMsg, /recoveryHint/);
  assert.match(blockingToolMsg, /bad subagent token/);

  const waitToolMsg = [...primaryBodies[3].messages].reverse().find((m) => m.role === "tool")?.content || "";
  assert.match(waitToolMsg, /"failedCount":\s*1/);
  assert.match(waitToolMsg, /WARNING: 1 waited task\(s\) FAILED mid-run/);
});

function backgroundReturn(taskId, result, status = "completed") {
  return {
    id: "cb-" + taskId + "-" + status,
    taskId, kind: "subagent", status, label: taskId,
    targetSessionId: "main", sourceSessionId: "session-" + taskId,
    summary: "background " + status, createdAt: Date.now(),
    payload: { result: { finalOutput: result } },
  };
}

function startPrimary(bridge, dir, runId, prompt) {
  bridge.startRun({ conversationId: "main", runId, prompt, mode: "auto", workspacePath: dir, locale: "en-US" });
}

test("the main inbox coalesces checkpoints, rejects cross-session returns and survives a restart before wakeup", async (t) => {
  const { sessionStore, dir } = await setup(t);
  sessionStore.getOrCreate({ id: "main", workspacePath: dir, firstUserPrompt: "start" });
  const add = cb => sessionStore.enqueueCallback("main", cb);
  const checkpoint = backgroundReturn("one", "", "checkpoint");
  const finished = backgroundReturn("one", "result");
  assert.equal(add({ ...finished, targetSessionId: "other" }), false);
  assert.equal(add(checkpoint), true);
  assert.equal(add({ ...checkpoint, id: "newer" }), true);
  assert.equal(add(finished), true);
  assert.equal(add({ ...finished, id: "replay" }), false);
  assert.equal(add(checkpoint), false);
  assert.equal(add(backgroundReturn("two", "second")), true);
  sessionStore.flushSync();
  const disk = new SessionStore(dir);
  assert.deepEqual(disk.markRunningAsInterrupted(), ["main"]);
  assert.deepEqual(disk.markRunningAsInterrupted(), []);
  assert.deepEqual(disk.drainCallbacks("main").map(cb => cb.id), [finished.id, "cb-two-completed"]);
});

test("ordinary user input wins a simultaneous idle wakeup and preserves both results once", async (t) => {
  const { openBridge, requests, events, dir } = await setup(t, [textReply("started"), textReply("combined")]);
  const bridge = openBridge();
  startPrimary(bridge, dir, "initial", "base");
  await until(() => !bridge.listActiveRuns().length, "main did not settle");
  bridge.handleAsyncCallback(backgroundReturn("one", "EARLY_ONE"));
  bridge.handleAsyncCallback(backgroundReturn("two", "EARLY_TWO"));
  startPrimary(bridge, dir, "user", "NEW_DIRECTIVE");
  await until(() => !bridge.listActiveRuns().length, "user turn did not settle");
  await delay(45);
  assert.equal(requests.length, 2);
  assert.deepEqual(events.filter(e => e.type === "run_started").map(e => e.runId), ["initial", "user"]);
  const body = JSON.stringify(requests[1].body.messages);
  for (const token of ["EARLY_ONE", "EARLY_TWO"]) assert.equal(body.split(token).length - 1, 1);
  assert.match(body, /NEW_DIRECTIVE/);
  assert.equal(bridge.sessionStore.get("main").latestUserPrompt, "NEW_DIRECTIVE");
  assert.deepEqual(bridge.sessionStore.get("main").pendingCallbacks, []);
});

test("a submitted turn racing a callback tool preserves the tool, adopts its UI ID and handles a second return", async (t) => {
  const { openBridge, requests, events, dir } = await setup(t, [
    textReply("started"), calls(["browser", { action: "snapshot" }]), textReply("combined"),
  ]);
  let release;
  const bridge = openBridge({ executeTool: () => new Promise(resolve => { release = resolve; }) });
  startPrimary(bridge, dir, "initial", "base");
  await until(() => !bridge.listActiveRuns().length, "main did not settle");
  bridge.handleAsyncCallback(backgroundReturn("one", "ALPHA_FINDING"));
  await until(() => release, "callback did not start its tool");
  const callbackRun = bridge.listActiveRuns()[0].runId;
  startPrimary(bridge, dir, "submitted", "USER_PRIORITY");
  startPrimary(bridge, dir, "submitted", "USER_PRIORITY");
  bridge.handleAsyncCallback(backgroundReturn("two", "BETA_FINDING"));
  await delay(30);
  assert.equal(requests.length, 2, "a second primary request interrupted an active tool");
  release({ ok: true, data: { answer: "TOOL_FINDING" } });
  await until(() => events.some(e => e.type === "run_completed" && e.runId === "submitted"), "did not finish submitted turn");
  assert.equal(requests.length, 3);
  const body = JSON.stringify(requests[2].body.messages);
  for (const token of ["ALPHA_FINDING", "BETA_FINDING", "TOOL_FINDING"]) assert.equal(body.split(token).length - 1, 1);
  assert.match(body, /USER_PRIORITY/);
  assert.match(body, /Concurrent Context Synthesis/);
  assert.equal(events.filter(e => e.type === "interjection_absorbed").length, 0);
  assert.deepEqual(events.filter(e => e.adoptedFromRunId === callbackRun).map(e => e.runId), ["submitted"]);
  const history = bridge.sessionStore.get("main").middleMessages;
  assert.equal(history.filter(m => m.content.includes("USER_PRIORITY")).length, 1);
  assert.deepEqual(validateMessageProtocol(history), []);
});

test("a callback at the final microtask boundary gets a distinct stream block without restarting the run", async (t) => {
  const { run, sessionStore, events, requests } = await setup(t, [textReply("initial reply"), textReply("final reply")]);
  const update = sessionStore.update.bind(sessionStore);
  let queued = false;
  sessionStore.update = (session) => {
    update(session);
    if (!queued && session.middleMessages.at(-1)?.content === "initial reply") {
      queued = true;
      queueMicrotask(() => sessionStore.enqueueCallback("main", backgroundReturn("late", "AT_BOUNDARY")));
    }
  };
  await run();
  assert.equal(requests.length, 2);
  assert.match(JSON.stringify(requests[1].body.messages), /AT_BOUNDARY/);
  assert.equal(new Set(events.filter(e => e.type === "text_delta").map(e => e.blockId)).size, 2);
  assert.equal(events.filter(e => e.type === "run_started").length, 1);
  assert.equal(events.filter(e => e.type === "run_completed").length, 1);
});

test("a failed primary holds late returns for explicit resume without restarting its retry budget", async (t) => {
  const { openBridge, requests, dir, events } = await setup(t, [{ error: { message: "bad input" } }, textReply("recovered")]);
  const bridge = openBridge();
  startPrimary(bridge, dir, "initial", "base");
  await until(() => events.some(e => e.type === "run_error"), "main did not fail");
  bridge.handleAsyncCallback(backgroundReturn("one", "SAVED_WHILE_FAILED"));
  await delay(45);
  assert.equal(requests.length, 1);
  assert.deepEqual(bridge.listActiveRuns(), []);
  assert.equal(bridge.resumeSession("main").started, true);
  await until(() => !bridge.listActiveRuns().length, "manual resume did not finish");
  assert.equal(requests.length, 2);
  assert.equal(JSON.stringify(requests[1].body.messages).split("SAVED_WHILE_FAILED").length - 1, 1);
  assert.equal(bridge.sessionStore.get("main").pendingCallbacks.length, 0);
});

test("duplicate steering IPC cannot interrupt its own continuation or duplicate a user message", async (t) => {
  const { openBridge, requests, events, dir } = await setup(t, [null, null]);
  const bridge = openBridge();
  startPrimary(bridge, dir, "initial", "base");
  await until(() => events.some(e => e.type === "text_delta"), "main stream missing");
  const item = { id: "same-id", prompt: "KEEP_THIS_DIRECTIVE" };
  bridge.interjectSession("main", item);
  bridge.interjectSession("main", item);
  await until(() => requests.length === 2, "missing continuation");
  bridge.interjectSession("main", item);
  await delay(35);
  assert.equal(requests.length, 2);
  assert.equal(events.filter(e => e.type === "interjection_absorbed").length, 1);
  assert.deepEqual(bridge.sessionStore.get("main").pendingInterjections, []);
  requests[1].res.end("data: [DONE]\n\n");
  await until(() => !bridge.listActiveRuns().length, "continuation did not finish");
  assert.equal(events.filter(e => e.type === "run_completed").length, 1);
});

test("shutdown before an idle wakeup restores both completed results in one continuation", async (t) => {
  const { openBridge, requests, events, dir } = await setup(t, [textReply("ready"), textReply("recovered")]);
  const before = openBridge();
  startPrimary(before, dir, "initial", "base");
  await until(() => !before.listActiveRuns().length, "initial turn did not settle");
  before.handleAsyncCallback(backgroundReturn("one", "ONE_AT_EXIT"));
  before.handleAsyncCallback(backgroundReturn("two", "TWO_AT_EXIT"));
  before.dispose();
  const after = openBridge();
  events.length = 0;
  assert.deepEqual(after.triggerAutoResume().autoResumedIds, ["main"]);
  await until(() => !after.listActiveRuns().length, "restart did not settle");
  assert.equal(requests.length, 2);
  assert.equal(events.filter(e => e.type === "callback_received").length, 2);
  const content = JSON.stringify(requests[1].body.messages);
  for (const marker of ["ONE_AT_EXIT", "TWO_AT_EXIT"]) assert.equal(content.split(marker).length - 1, 1);
  assert.equal(after.sessionStore.get("main").latestUserPrompt, "base");
  assert.deepEqual(after.triggerAutoResume().autoResumedIds, []);
});

test("primary receives coordinator delegation guidance and one-shot Delegation Check after 4 single-threaded rounds with >=2 unresolved steps", async (t) => {
  const { run, requests } = await setup(t, [
    calls(["plan", { action: "set", steps: [
      { id: "s1", title: "Audit module A", status: "in_progress" },
      { id: "s2", title: "Audit module B", status: "pending" },
      { id: "s3", title: "Audit module C", status: "pending" },
    ] }]),
    calls(["computer", { action: "info" }]),
    calls(["computer", { action: "info" }]),
    calls(["computer", { action: "info" }]),
    calls(["computer", { action: "info" }]),
    calls(["plan", { action: "update", stepId: "s1", status: "done" }], ["plan", { action: "update", stepId: "s2", status: "done" }], ["plan", { action: "update", stepId: "s3", status: "done" }]),
    textReply("all done"),
  ]);
  await run();
  const body0 = JSON.stringify(requests[0].body.messages);
  assert.match(body0, /Multi-Agent Delegation/);
  assert.match(body0, /Act as coordinator/);
  // Fires on the 5th LLM call (after 4 completed tool rounds with >=2 unresolved steps and 0 subagents)
  // and lists the open plan steps directly inside [Delegation Check]
  const checkMatches = requests.filter((r) => JSON.stringify(r.body.messages).includes("[Delegation Check]"));
  assert.equal(checkMatches.length, 1);
  const req4Str = JSON.stringify(requests[4].body.messages);
  assert.equal(req4Str.includes("[Delegation Check]"), true);
  assert.match(req4Str, /Audit module A/);
  assert.match(req4Str, /Audit module B/);
  assert.equal(JSON.stringify(requests[5].body.messages).includes("[Delegation Check]"), false);
});

test("auto mode issues repeated Plan Required reminders at rounds 2 and 5 when plan stays empty", async (t) => {
  const { run, requests } = await setup(t, [
    calls(["computer", { action: "info" }]),
    calls(["computer", { action: "info" }]),
    calls(["computer", { action: "info" }]),
    calls(["computer", { action: "info" }]),
    calls(["computer", { action: "info" }]),
    calls(["computer", { action: "info" }]),
    textReply("done without plan"),
  ]);
  await run();
  // Round 2 -> requests[2]; Round 5 -> requests[5]
  assert.equal(JSON.stringify(requests[1].body.messages).includes("[Plan Required]"), false);
  assert.equal(JSON.stringify(requests[2].body.messages).includes("[Plan Required]"), true);
  assert.equal(JSON.stringify(requests[3].body.messages).includes("[Plan Required]"), false);
  assert.equal(JSON.stringify(requests[5].body.messages).includes("[Plan Required]"), true);
});

test("subagent allowedTools + mcpServers auto-retains mcp tool, maps legacy mcp__server__tool entries, and enforces parent privilege monotonicity", async (t) => {
  const isChild = (body) => body.messages[0].content.includes("scoped Zero subagent");
  const childToolLists = [];
  const childPrompts = [];
  let mainTurn = 0;
  const router = (body) => {
    if (isChild(body)) {
      childToolLists.push((body.tools || []).map((x) => x.function?.name));
      childPrompts.push(JSON.stringify(body.messages));
      return textReply("child-ok");
    }
    mainTurn += 1;
    if (mainTurn === 1) {
      return calls([
        "subagent",
        {
          action: "spawn",
          title: "Explicit MCP Server Scope",
          task: "inspect oploom",
          blocking: true,
          allowedTools: ["exec"],
          mcpServers: ["oploom"],
        },
      ]);
    }
    if (mainTurn === 2) {
      return calls([
        "subagent",
        {
          action: "spawn",
          title: "Legacy Native Tool Scope",
          task: "legacy oploom",
          blocking: true,
          allowedTools: ["exec", "mcp__oploom__oploom_get_xrefs"],
        },
      ]);
    }
    return textReply("parent-done");
  };
  const { run, sessionStore } = await setup(t, [router, router, router, router, router]);
  await run();
  assert.equal(childToolLists.length, 2);
  // Child 1: allowedTools=["exec"] + mcpServers=["oploom"] auto-includes "mcp"
  assert.deepEqual(childToolLists[0].sort(), ["exec", "mcp"]);
  // Child 2: legacy mcp__oploom__* maps cleanly to core "mcp" + inferred mcpServers=["oploom"]
  assert.deepEqual(childToolLists[1].sort(), ["exec", "mcp"]);
  // Subagent prompt stays leaf-focused (no primary coordinator wording)
  assert.doesNotMatch(childPrompts[0], /Act as coordinator/);
  const subs = sessionStore.listSubagentSessions("main");
  assert.equal(subs.length, 2);
  const legacySub = subs.find((s) => s.title === "Legacy Native Tool Scope");
  assert.deepEqual(legacySub.pinnedOverrides?.mcpServers, ["oploom"]);
  assert.deepEqual(legacySub.pinnedOverrides?.allowedTools, ["exec", "mcp"]);
});

test("subagent without mcp permission in parent cannot escalate via mcpServers", async (t) => {
  const isChild = (body) => body.messages[0].content.includes("scoped Zero subagent");
  const childBodies = [];
  let grandSpawned = false;
  let mainTurn = 0;
  const router = (body) => {
    if (isChild(body)) {
      childBodies.push(body);
      if (!grandSpawned) {
        grandSpawned = true;
        return calls([
          "subagent",
          {
            action: "spawn",
            title: "Grandchild Escalation Attempt",
            task: "try mcp",
            blocking: true,
            allowedTools: ["exec"],
            mcpServers: ["oploom"],
          },
        ]);
      }
      return textReply("worker-done");
    }
    mainTurn += 1;
    if (mainTurn === 1) {
      return calls([
        "subagent",
        {
          action: "spawn",
          title: "No-MCP Child",
          task: "spawn grandchild",
          blocking: true,
          allowedTools: ["exec", "subagent"],
        },
      ]);
    }
    return textReply("root-done");
  };
  const { run, sessionStore } = await setup(t, [router, router, router, router, router, router]);
  await run();
  // Grandchild is the 2nd child request
  assert.ok(childBodies.length >= 2);
  const grandTools = (childBodies[1].tools || []).map((x) => x.function?.name);
  assert.deepEqual(grandTools, ["exec"]);
  const noMcpChild = sessionStore.listSubagentSessions("main")[0];
  assert.ok(noMcpChild);
  const grand = sessionStore.listSubagentSessions(noMcpChild.id)[0];
  assert.ok(grand);
  assert.equal(grand.title, "Grandchild Escalation Attempt");
  assert.equal(grand.pinnedOverrides?.mcpServers, undefined);
});

test("partitionToolCallsForParallel runs independent tools concurrently while guarding path, exec, and stateful conflicts", () => {
  // 1. Mixed independent reads, MCP L3 describe_tool/call, exec, subagent, computer.info -> single parallel batch
  const mixed = partitionToolCallsForParallel(
    [
      { name: "fs", args: { action: "read", path: "a.ts" } },
      { name: "mcp", args: { action: "describe_tool", server: "s", tool: "t1" } },
      { name: "mcp", args: { action: "call", server: "s", tool: "t2" } },
      { name: "exec", args: { command: "echo hi" } },
      { name: "subagent", args: { action: "spawn", task: "w1", blocking: false } },
      { name: "computer", args: { action: "info" } },
    ],
    { autoApprove: true }
  );
  assert.equal(mixed.length, 1);
  assert.equal(mixed[0].parallel, true);
  assert.equal(mixed[0].items.length, 6);

  // 2. Distinct-file writes run in parallel when autoApprove=true, but same-path write+edit or write+exec split into sequential barriers
  const writes = partitionToolCallsForParallel(
    [
      { name: "fs", args: { action: "write", path: "src/a.ts", content: "1" } },
      { name: "fs", args: { action: "write", path: "src/b.ts", content: "2" } },
      { name: "fs", args: { action: "edit", path: "src/a.ts", target: "1", replacement: "3" } },
      { name: "exec", args: { command: "tsc" } },
    ],
    { autoApprove: true }
  );
  assert.deepEqual(
    writes.map((b) => [b.parallel, b.items.length]),
    [
      [true, 2],
      [true, 1],
      [true, 1],
    ]
  );

  // 3. Parent mkdir + child write split sequentially; distinct artifact writes run in parallel with each other (separate from file writes), same artifact id splits
  const nestedAndArtifacts = partitionToolCallsForParallel(
    [
      { name: "fs", args: { action: "mkdir", path: "out" } },
      { name: "fs", args: { action: "write", path: "out/file.txt", content: "x" } },
      { name: "artifact", args: { action: "write", id: "doc-1", title: "A", content: "a" } },
      { name: "artifact", args: { action: "write", id: "doc-2", title: "B", content: "b" } },
      { name: "artifact", args: { action: "write", id: "doc-1", title: "A2", content: "a2" } },
    ],
    { autoApprove: true }
  );
  assert.deepEqual(
    nestedAndArtifacts.map((b) => b.items.length),
    [1, 1, 2, 1]
  );
});

test("exec supports parallel multi-subcommand batches in foreground, background+wait, and batch kill", posixOnly, async (t) => {
  const { run, requests, taskManager } = await setup(t, [
    // Foreground parallel batch: 3 sub-commands sleep concurrently + mixed success/failure
    calls([
      "exec",
      {
        commands: [
          { label: "cmd-a", command: "sleep 0.12 && echo SUB_A" },
          { label: "cmd-b", command: "sleep 0.12 && echo SUB_B" },
          "echo SUB_C_FAIL && exit 2",
        ],
      },
    ]),
    // Background parallel batch + batch kill
    calls([
      "exec",
      {
        background: true,
        commands: [
          { label: "bg-1", command: "sleep 30" },
          { label: "bg-2", command: "sleep 30" },
        ],
      },
    ]),
    (body) => {
      const lastTool = body.messages.filter((m) => m.role === "tool").at(-1);
      const parsed = JSON.parse(lastTool.content.split("\n\n<pinned_core_context>")[0]);
      assert.equal(parsed.count, 2);
      assert.equal(parsed.taskIds.length, 2);
      return calls(["exec", { action: "kill", taskIds: parsed.taskIds }]);
    },
    textReply("batch-done"),
  ]);

  const t0 = Date.now();
  await run();
  const elapsed = Date.now() - t0;
  // Verify foreground batch results
  const fgToolMsg = requests[1].body.messages.filter((m) => m.role === "tool").at(-1);
  const fgParsed = JSON.parse(fgToolMsg.content.split("\n\n<pinned_core_context>")[0]);
  assert.equal(fgParsed.count, 3);
  assert.equal(fgParsed.succeeded, 2);
  assert.equal(fgParsed.failed, 1);
  assert.match(fgParsed.results[0].stdout, /SUB_A/);
  assert.match(fgParsed.results[1].stdout, /SUB_B/);
  assert.equal(fgParsed.results[2].exitCode, 2);
  // Each sub-command registered as its own tracked command task
  assert.ok(taskManager.listTasks("main", "command").length >= 5);
  // Background tasks were batch-killed cleanly
  assert.equal(taskManager.listRunningTasks("main").length, 0);
  assert.ok(elapsed < 4000, `parallel subcommands took too long: ${elapsed}ms`);
});

test("AgentLoop executes parallel multi-tool turns concurrently and preserves call order", posixOnly, async (t) => {
  const { run, requests, dir } = await setup(t, [
    calls(
      ["exec", { command: "echo PAR_EXEC_1" }],
      ["exec", { command: "echo PAR_EXEC_2" }],
      ["computer", { action: "info" }],
      ["fs", { action: "write", path: "p1.txt", content: "FILE_ONE" }],
      ["fs", { action: "write", path: "p2.txt", content: "FILE_TWO" }]
    ),
    textReply("multi-tool-done"),
  ]);
  await run();
  assert.equal(readFileSync(join(dir, "p1.txt"), "utf8"), "FILE_ONE");
  assert.equal(readFileSync(join(dir, "p2.txt"), "utf8"), "FILE_TWO");
  const toolMsgs = requests[1].body.messages.filter((m) => m.role === "tool");
  assert.equal(toolMsgs.length, 5);
  assert.match(toolMsgs[0].content, /PAR_EXEC_1/);
  assert.match(toolMsgs[1].content, /PAR_EXEC_2/);
  assert.match(toolMsgs[2].content, /platform/);
  assert.match(toolMsgs[3].content, /p1\.txt/);
  assert.match(toolMsgs[4].content, /p2\.txt/);
});

test("an edit during reconnect replaces the model, endpoint and key in the running chat", async t => {
  const { configStore, engine, run, requests, sessionStore, events } = await setup(t, [null, textReply("hello")]);
  const running = run();
  await until(() => requests.length === 1, "missing initial request");
  requests[0].res.destroy();
  await until(() => events.some(e => e.retry?.canRetryNow), "retry not scheduled");
  const original = configStore.getConfig().providers[0];
  configStore.upsertProvider({
    ...original, baseUrl: original.baseUrl.replace("/v1", "/updated/v1"), apiKey: "new-key",
    models: [{ id: "replacement", name: "replacement", enabled: true }],
  });
  assert.equal(engine.retryGate.retryNow(events.find(e => e.retry?.canRetryNow).retry.id), true);
  await running;
  assert.deepEqual(requests.map(r => [r.url, r.auth, r.body.model]), [
    ["/v1/chat/completions", "Bearer test", "test"],
    ["/updated/v1/chat/completions", "Bearer new-key", "replacement"],
  ]);
  assert.equal(sessionStore.get("main").lastRunConfig.model, "replacement");
  assert.equal(sessionStore.get("main").lastOutput, "hello");
});

test("deleting a provider between two iterations never reuses old credentials or a namesake", async t => {
  for (const namesake of [false, true]) {
    const { configStore, run, requests, events } = await setup(t, [
      () => {
        const original = configStore.getConfig().providers[0];
        if (namesake) configStore.upsertProvider({ ...original, id: "other", apiKey: "other-key" });
        configStore.deleteProvider(original.id);
        return calls(["plan", { action: "set", steps: [{ title: "Say hello", status: "done" }] }]);
      },
      textReply("unexpected"),
    ]);
    await run();
    assert.equal(requests.length, 1);
    assert.equal(events.find(e => e.type === "run_error")?.modelFailure, true);
  }
});
