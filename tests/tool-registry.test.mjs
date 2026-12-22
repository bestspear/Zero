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
  // Includes adaptive plan edits, anchors on initial worker plans, 3-layer progressive MCP actions, streamlined subagent delegation, and parallel multi-subcommand exec.
  const digest = createHash("sha256").update(JSON.stringify(CORE_TOOL_SCHEMAS)).digest("hex");
  assert.equal(digest, "1f222a98810990f74aafe59d6445f25b4f0d17871ca302528bae9de82ec5e5b2");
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
