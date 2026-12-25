import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { existsSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { createRequire } from "node:module";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { after, test } from "node:test";
import { build } from "esbuild";

const root = mkdtempSync(join(tmpdir(), "zero-tool-registry-"));
after(() => rmSync(root, { recursive: true, force: true }));
const outfile = join(root, "tools.cjs");
await build({ entryPoints: ["electron/agent/coreTools.ts"], platform: "node", bundle: true, outfile });
const { CORE_TOOL_SCHEMAS, executeCoreTool } = createRequire(import.meta.url)(outfile);

test("the serialized built-in tools retain their order and reviewed schema and descriptions", () => {
  assert.deepEqual(CORE_TOOL_SCHEMAS.map(tool => tool.name), [
    "browser", "fs", "computer", "skill", "exec", "session",
    "artifact", "plan", "subagent", "wait", "mcp",
  ]);
  // fs.read lists image formats and plan.update describes same-ID status changes.
  const digest = createHash("sha256").update(JSON.stringify(CORE_TOOL_SCHEMAS)).digest("hex");
  assert.equal(digest, "991b069bd04a990dc492465c510fa21c9ebcc2ab839c4db75e3c8259a16287f0");
});

function context() {
  return {
    signal: new AbortController().signal,
    session: { id: "root", role: "primary", currentPlan: [] },
    workspacePath: root,
  };
}

test("browser defaults to visible navigation and passes the trusted run separately from the model arguments", async () => {
  const calls = [];
  const ctx = {
    ...context(),
    browserOwner: { conversationId: "root", sessionId: "child", runId: "run" },
    browserEngine: { executeTool: async (...args) => {
      calls.push(args);
      return { ok: true, data: {} };
    } },
  };
  for (const [args, operation, expectedMode] of [
    [{ action: "navigate", url: "https://example.com" }, "browser_navigate", "webview"],
    [{ action: "browser_navigate" }, "browser_navigate", "webview"],
    [{ action: "new_tab" }, "browser_new_tab", "webview"],
    [{ action: "new_tab", mode: "headless" }, "browser_new_tab", "headless"],
    [{ action: "navigate", tabId: "existing" }, "browser_navigate", undefined],
    [{ action: "snapshot" }, "browser_snapshot", undefined],
  ]) {
    await executeCoreTool("browser", { ...args, conversationId: "other" }, ctx);
    const [name, input, signal, owner] = calls.shift();
    assert.equal(name, operation);
    assert.equal(input.mode, expectedMode);
    assert.equal(input.tabId, args.tabId);
    assert.equal(signal, ctx.signal);
    assert.equal(owner, ctx.browserOwner);
  }
  ctx.signal = AbortSignal.abort(new Error("stopped"));
  await executeCoreTool("browser", { action: "new_tab" }, ctx);
  assert.equal(calls.length, 0);
});

const screenshotPng = "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNk+A8AAQUBAScY42YAAAAASUVORK5CYII=";

test("explicit browser screenshot actions return the original image separately from the tool text", async () => {
  const byteLength = Buffer.byteLength(screenshotPng, "base64");
  const data = { format: "png", byteLength, dataUrl: "data:image/png;base64," + screenshotPng };
  let slots = 0;
  const ctx = {
    ...context(),
    reserveImageSlot: () => { slots++; },
    browserEngine: { executeTool: async name => {
      assert.equal(name, "browser_screenshot");
      return { ok: true, data };
    } },
  };
  for (const action of ["screenshot", "browser_screenshot"]) {
    const result = await executeCoreTool("browser", { action }, ctx);
    assert.equal(result.ok, true);
    assert.equal(result.image.name, "browser-screenshot.png");
    assert.equal(result.image.mimeType, "image/png");
    assert.equal(result.image.base64, screenshotPng);
    assert.deepEqual(JSON.parse(result.output), { format: "png", byteLength });
  }
  assert.equal(slots, 2);
  ctx.reserveImageSlot = () => { throw new Error("Too many images"); };
  const full = await executeCoreTool("browser", { action: "screenshot" }, ctx);
  assert.equal(full.ok, false);
  assert.equal(full.image, undefined);
  assert.equal(full.output, "Too many images");
});

test("browser screenshots report missing or damaged captures without leaking bytes into tool text", async () => {
  for (const dataUrl of [undefined, "data:image/png;base64,YnJva2Vu", "data:image/jpeg;base64," + screenshotPng]) {
    const ctx = {
      ...context(),
      browserEngine: { executeTool: async () => ({ ok: true, data: { dataUrl } }) },
    };
    const result = await executeCoreTool("browser", { action: "screenshot" }, ctx);
    assert.equal(result.ok, false);
    assert.equal(result.category, "web");
    assert.equal(result.image, undefined);
    assert.doesNotMatch(result.output, /data:image|YnJva2Vu|iVBOR/);
  }
});

test("other browser actions and failed captures never attach images or reserve a slot", async () => {
  let slots = 0;
  for (const [action, ok] of [["snapshot", true], ["evaluate", true], ["screenshot", false]]) {
    const ctx = {
      ...context(),
      reserveImageSlot: () => { slots++; },
      browserEngine: { executeTool: async () => ({
        ok, data: { dataUrl: "data:image/png;base64," + screenshotPng }, error: "capture failed",
      }) },
    };
    const result = await executeCoreTool("browser", { action }, ctx);
    assert.equal(result.ok, ok);
    assert.equal(result.image, undefined);
    assert.doesNotMatch(result.output, /data:image|iVBOR/);
  }
  assert.equal(slots, 0);
});

test("all built-ins dispatch through their registered handlers with the expected output categories", async () => {
  writeFileSync(join(root, "input.txt"), "hello");
  const ctx = {
    ...context(),
    browserEngine: { executeTool: async name => ({ ok: true, data: { name } }) },
    skillStore: { getSkill: id => ({ id }) },
    sessionStore: { listSessions: () => [], setPlan: () => {} },
    onPlanUpdated: () => {},
    taskManager: {
      listTasks: () => [],
      waitForTasks: async () => ({ completed: [], stillRunning: [], missing: [] }),
    },
    mcpManager: { resolveNativeTool: () => null, listServers: () => [] },
  };
  const cases = [
    ["browser", { action: "tabs" }, "web", /browser_list_tabs/],
    ["fs", { action: "read", path: "input.txt" }, "file", /^1: hello$/],
    ["computer", { action: "info" }, "terminal", /"platform"/],
    ["skill", { action: "read", id: "sample" }, "mcp", /"sample"/],
    ["exec", { action: "status" }, "terminal", /^\[\]$/],
    ["session", { action: "list" }, "search", /^\[\]$/],
    ["artifact", { action: "write", title: "Title", content: "body", id: "doc" }, "file", /artifact:root:doc/],
    ["plan", { action: "clear" }, "mcp", /"steps": \[\]/],
    ["subagent", { action: "list" }, "mcp", /^\[\]$/],
    ["wait", {}, "mcp", /"failedCount": 0/],
    ["mcp", { action: "servers" }, "mcp", /^\[\]$/],
  ];
  assert.deepEqual(cases.map(([name]) => name), CORE_TOOL_SCHEMAS.map(schema => schema.name));
  for (const [name, args, category, pattern] of cases) {
    const result = await executeCoreTool(name, args, ctx);
    assert.equal(result.ok, true, name);
    assert.equal(result.category, category, name);
    assert.match(result.output, pattern, name);
  }
});

test("forked documents accept ancestor IDs without conflating a worker's same-named document", async () => {
  const ctx = context();
  ctx.session = { ...ctx.session, id: "fork", forkSources: ["first", "root"] };
  const write = async (id) => (await executeCoreTool("artifact", {
    action: "write", title: "Summary", content: "updated", id,
  }, ctx)).artifact.id;
  for (const key of ["doc", "artifact:root:doc", "artifact:first:doc", "artifact:fork:doc"]) {
    assert.equal(await write(key), "artifact:fork:doc");
  }
  assert.equal(await write("artifact:child:doc"), "artifact:fork:artifact:child:doc");
});

test("native and built-in tools share the pre-dispatch stop and steering checks", async () => {
  for (const name of ["exec", "mcp__test__read"]) {
    let lookups = 0;
    const ctx = {
      ...context(),
      mcpManager: { resolveNativeTool: () => { lookups++; return null; } },
    };
    ctx.session.pendingInterjections = [{}];
    const skipped = await executeCoreTool(name, {}, ctx);
    assert.match(skipped.output, /Skipped because the user sent a new instruction/);
    ctx.signal = AbortSignal.abort(new Error("user stopped"));
    const aborted = await executeCoreTool(name, {}, ctx);
    assert.equal(aborted.output, "user stopped");
    assert.equal(lookups, 0);
  }
});

test("a new instruction during approval still prevents the original file write", async () => {
  const ctx = context();
  ctx.requestApproval = async () => {
    ctx.session.pendingInterjections = [{}];
    return "approved";
  };
  const result = await executeCoreTool("fs", { action: "write", path: "pending.txt", content: "ignored" }, ctx);
  assert.equal(result.ok, false);
  assert.equal(result.output, "Cancelled");
  assert.equal(existsSync(join(root, "pending.txt")), false);
});

test("unknown names and rejected handlers keep the tool-error envelope", async () => {
  for (const name of ["unknown", "constructor", "__proto__"]) {
    assert.deepEqual(await executeCoreTool(name, {}, context()), {
      ok: false, category: "mcp", summary: name, output: "Unknown core tool: " + name,
    });
  }
  const ctx = { ...context(), browserEngine: { executeTool: async () => { throw new Error("offline"); } } };
  assert.deepEqual(await executeCoreTool("browser", { action: "tabs" }, ctx), {
    ok: false, category: "mcp", summary: "browser", output: "offline",
  });
});
