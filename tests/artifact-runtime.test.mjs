import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { createServer } from "node:http";
import { createRequire } from "node:module";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { after, test } from "node:test";
import { build } from "esbuild";

const dir = mkdtempSync(join(tmpdir(), "zero-artifact-runtime-"));
after(() => rmSync(dir, { recursive: true, force: true }));
const outfile = join(dir, "runtime.cjs");
await build({
  stdin: {
    contents: ["agentLoop", "configStore", "coreTools", "sessionStore", "skillStore", "taskManager"]
      .map((name) => `export * from "./${name}.ts";`)
      .join("\n"),
    resolveDir: resolve("electron/agent"),
  },
  platform: "node",
  bundle: true,
  outfile,
});
const { AgentLoopEngine, ConfigStore, executeCoreTool, SessionStore, SkillStore, TaskManager, toolArgsForHistory } =
  createRequire(import.meta.url)(outfile);

const doc = { action: "write", title: "同名报告", content: "  正文标记\n" };
const write = (sessionId, args = {}, signal = new AbortController().signal) =>
  executeCoreTool("artifact", { ...doc, ...args }, { session: { id: sessionId, role: "primary" }, signal });

test("artifact writes preserve source text, isolate sessions and update only by id", async () => {
  const first = await write("main");
  const second = await write("main");
  assert.notEqual(first.artifact.id, second.artifact.id);
  assert.equal(first.artifact.content, doc.content);
  assert.equal(first.artifact.kind, "report");
  assert.doesNotMatch(first.output, /正文标记/);
  const id = JSON.parse(first.output).id;
  const updated = await write("main", { id, kind: "code", title: "Script", content: "  print(42)\n" });
  assert.equal(updated.artifact.id, first.artifact.id);
  assert.equal(updated.artifact.content, "  print(42)\n");
  assert.notEqual((await write("other", { id })).artifact.id, id);
  const local = await write("main", { id: "report" });
  assert.equal((await write("main", { id: "report" })).artifact.id, local.artifact.id);
  assert.notEqual((await write("other", { id: "report" })).artifact.id, local.artifact.id);
});

test("invalid and cancelled writes never return publishable artifacts", async () => {
  for (const args of [
    { action: "delete" }, { id: " " }, { title: "" }, { content: "\n" },
    { content: ["text"] }, { kind: "invalid" }, { summary: 12 },
  ]) {
    const result = await write("main", args);
    assert.equal(result.ok, false);
    assert.equal(result.artifact, undefined);
  }
  const cancelled = await write("main", {}, AbortSignal.abort());
  assert.equal(cancelled.ok, false);
  assert.equal(cancelled.artifact, undefined);
});

test("oversized documents fail explicitly and malformed metadata cannot inflate replay", async () => {
  const exact = "a".repeat(512 * 1024);
  assert.equal((await write("main", { content: exact })).artifact.content, exact);
  const oversized = await write("main", { content: "文".repeat(180_000) });
  assert.equal(oversized.ok, false);
  assert.match(oversized.output, /512 KiB/);
  assert.equal(oversized.artifact, undefined);
  const args = { ...doc, summary: exact, extra: exact };
  assert.equal((await write("main", args)).ok, false);
  const replay = toolArgsForHistory({ name: "artifact", args });
  assert.equal(replay.title, doc.title);
  assert.ok(JSON.stringify(replay).length < 128);
  assert.equal(toolArgsForHistory({ name: "fs", args }), args);
});

test("streamed parent and child documents reach their own timelines once and stay out of model replay", async (t) => {
  const requests = [];
  const events = [];
  const step = [
    [
      ["artifact", { ...doc, id: "shared", kind: "plan", summary: "摘要" }],
      ["subagent", { action: "spawn", title: "child", task: "example", blocking: true, allowedTools: ["artifact"] }],
    ],
    [["artifact", { ...doc, id: "shared", kind: "walkthrough", content: "子任务正文标记" }]],
  ];
  const server = createServer(async (req, res) => {
    let json = "";
    for await (const chunk of req) json += chunk;
    const calls = step[requests.length];
    requests.push(JSON.parse(json));
    res.writeHead(200, { "content-type": "text/event-stream" });
    const send = (delta, finish_reason = null) =>
      res.write(`data: ${JSON.stringify({ choices: [{ delta, finish_reason }] })}\n\n`);
    if (calls) {
      calls.forEach(([name, args], index) => {
        const raw = JSON.stringify(args);
        const split = Math.floor(raw.length / 2);
        send({
          tool_calls: [
            { index, id: "call-" + index, type: "function", function: { name, arguments: raw.slice(0, split) } },
          ],
        });
        send({ tool_calls: [{ index, function: { arguments: raw.slice(split) } }] });
      });
      send({}, "tool_calls");
    } else {
      send({ content: "done" }, "stop");
    }
    res.end("data: [DONE]\n\n");
  });
  await new Promise((done) => server.listen(0, "127.0.0.1", done));
  const configStore = new ConfigStore(dir);
  configStore.upsertProvider({
    id: "mock", name: "mock", protocol: "openai", enabled: true,
    baseUrl: `http://127.0.0.1:${server.address().port}/v1`, apiKey: "test",
    models: [{ id: "test", name: "test", enabled: true }],
  });
  configStore.updateConfig({ fullAccess: false, thinkingEnabled: false });
  const taskManager = new TaskManager(() => {});
  const sessionStore = new SessionStore(dir);
  const engine = new AgentLoopEngine({
    configStore, taskManager, sessionStore, skillStore: new SkillStore(dir), browserEngine: {},
  });
  t.after(async () => {
    engine.prepareShutdown();
    taskManager.disposeAll();
    server.closeAllConnections();
    await new Promise((done) => server.close(done));
  });
  await engine.run(
    { conversationId: "main", runId: "run", prompt: "Write reports", mode: "auto", workspacePath: dir },
    { emit: (event) => events.push(event), requestApproval: async () => "rejected", onSkillsChanged() {} }
  );
  const published = events.filter((event) => event.type === "artifact_upserted");
  assert.equal(published.length, 2);
  const [parent, child] = published;
  assert.equal(parent.conversationId, "main");
  assert.equal(parent.runId, "run");
  assert.equal(parent.content, doc.content);
  assert.equal(parent.summary, "摘要");
  assert.equal(parent.kind, "plan");
  assert.equal(child.isSubagentEvent, true);
  assert.equal(child.parentConversationId, "main");
  assert.equal(child.conversationId, child.subagentSessionId);
  assert.equal(child.kind, "walkthrough");
  assert.equal(child.content, "子任务正文标记");
  assert.notEqual(child.id, parent.id);
  assert.equal(requests.length, 4);
  assert.deepEqual(requests[1].tools.map((tool) => tool.function.name), ["artifact"]);
  assert.doesNotMatch(JSON.stringify(requests), /正文标记/);
  assert.doesNotMatch(JSON.stringify(events.filter((event) => event.type !== "artifact_upserted")), /正文标记/);
  sessionStore.flushSync();
  const reloaded = new SessionStore(dir);
  for (const { id, conversationId } of published) {
    const history = JSON.stringify(reloaded.get(conversationId).middleMessages);
    assert.ok(history.includes(id));
    assert.doesNotMatch(history, /正文标记/);
  }
});
