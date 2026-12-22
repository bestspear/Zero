import assert from "node:assert/strict";
import { appendFileSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { createServer } from "node:http";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { test } from "node:test";
import { setTimeout as delay } from "node:timers/promises";
import { build } from "esbuild";

const { outputFiles } = await build({
  stdin: {
    contents: `
      export * from "./electron/agent/mcpManager.ts";
      export { formatMcpToolResult } from "./electron/agent/tools/mcpCall.ts";
      export { mcpTool } from "./electron/agent/tools/mcp.ts";
      export { ContextManager } from "./electron/agent/contextManager.ts";
      export { CORE_TOOL_SCHEMAS } from "./electron/agent/coreTools.ts";
      export { TaskManager } from "./electron/agent/taskManager.ts";
      export { detectMcpCreationIntent } from "./electron/agent/agentLoop.ts";
    `,
    resolveDir: resolve("."),
  },
  bundle: true,
  platform: "node",
  format: "esm",
  write: false,
  plugins: [
    {
      name: "mock-electron",
      setup(b) {
        b.onResolve({ filter: /^electron$/ }, () => ({ path: "electron", namespace: "mock" }));
        b.onLoad({ filter: /.*/, namespace: "mock" }, () => ({ contents: "export const app = {}" }));
      },
    },
  ],
});
const {
  McpManager,
  MCP_AUTHORING_GUIDE,
  MCP_LAYER1_THRESHOLD,
  formatMcpToolResult,
  mcpTool,
  ContextManager,
  CORE_TOOL_SCHEMAS,
  TaskManager,
  detectMcpCreationIntent,
} = await import(
  "data:text/javascript;base64," + Buffer.from(outputFiles[0].contents).toString("base64")
);

// Shared by the loopback endpoints and the isolated stdio child. A held call
// has no reply until the client cancels it or disconnects the transport.
function reply({ id, method, params }) {
  if (id === undefined) return;
  const envelope = { jsonrpc: "2.0", id };
  if (method === "initialize") {
    return {
      ...envelope,
      result: {
        protocolVersion: params.protocolVersion,
        capabilities: { tools: {} },
        serverInfo: { name: "lab", description: "Fixture tools", version: "1" },
      },
    };
  }
  if (method === "tools/list") {
    return {
      ...envelope,
      result: {
        tools: [
          {
            name: "echo",
            description: "Return the given text",
            inputSchema: {
              type: "object",
              properties: { text: { type: "string" } },
            },
          },
        ],
      },
    };
  }
  const text = params.arguments.text;
  if (text === "hold") return;
  if (text === "fail") return { ...envelope, error: { code: -32602, message: "404 from tool" } };
  return { ...envelope, result: { content: [{ type: "text", text }] } };
}

async function waitFor(find, label) {
  const limit = Date.now() + 3000;
  while (Date.now() < limit) {
    const value = find();
    if (value) return value;
    await delay(10);
  }
  assert.fail(label);
}

async function fixture(t, transport) {
  const dir = mkdtempSync(join(tmpdir(), "zero-mcp-"));
  const file = join(dir, "requests.jsonl");
  writeFileSync(file, "");
  const log = () =>
    readFileSync(file, "utf8")
      .trim()
      .split("\n")
      .filter(Boolean)
      .map((s) => JSON.parse(s));
  const manager = new McpManager(dir);
  let server;
  t.after(() => {
    manager.disposeAll();
    server?.closeAllConnections();
    server?.close();
    rmSync(dir, { recursive: true, force: true });
  });
  let entry;
  if (transport === "stdio") {
    const script = join(dir, "service.cjs");
    writeFileSync(
      script,
      `
      const { appendFileSync } = require("node:fs");
      const { createInterface } = require("node:readline");
      ${reply.toString()}
      createInterface({ input: process.stdin }).on("line", (line) => {
        appendFileSync(process.argv[2], line + "\\n");
        const result = reply(JSON.parse(line));
        if (result) console.log(JSON.stringify(result));
      });
    `
    );
    entry = { command: process.execPath, args: [script, file] };
  } else {
    let stream;
    server = createServer(async (req, res) => {
      if (req.method === "GET") {
        stream = res;
        res.writeHead(200, { "Content-Type": "text/event-stream" });
        res.write("event: endpoint\r\ndata: /rpc\r\n\r\n");
        return;
      }
      if (req.method === "DELETE") return res.writeHead(204).end();
      let body = "";
      for await (const chunk of req) body += chunk;
      const rpc = JSON.parse(body);
      appendFileSync(file, body + "\n");
      const result = reply(rpc);
      if (transport === "sse") {
        res.writeHead(202).end();
        if (result) stream.write("event: message\ndata: " + JSON.stringify(result) + "\n\n");
      } else if (rpc.method === "initialize") {
        res.writeHead(200, { "Content-Type": "application/json", "Mcp-Session-Id": "test-session" });
        res.end(JSON.stringify(result));
      } else if (req.headers["mcp-session-id"] !== "test-session") {
        res.writeHead(400).end("Missing session");
      } else if (rpc.id === undefined) {
        res.writeHead(202).end();
      } else if (result) {
        res.writeHead(200, { "Content-Type": "text/event-stream" });
        res.write('data: {"jsonrpc":"2.0","id":999,"result":{}}\n\n');
        res.end("data: " + JSON.stringify(result) + "\n\n");
      }
    });
    await new Promise((done) => server.listen(0, "127.0.0.1", done));
    entry = { type: transport, url: `http://127.0.0.1:${server.address().port}/${transport}` };
  }
  manager.importConfigJson(JSON.stringify({ mcpServers: { lab: entry } }));
  const call = (text, signal) =>
    manager.callTool({
      server: "lab",
      tool: "echo",
      arguments: { text },
      timeoutMs: 1200,
      signal,
    });
  const held = () => waitFor(() => log().find((m) => m.params?.arguments?.text === "hold"), "no held call");
  return { manager, call, held, log };
}

for (const transport of ["http", "sse", "stdio"]) {
  test(`${transport} discovers tools, dispatches concurrent calls and cancels only the requested one`, async (t) => {
    const { manager, call, held, log } = await fixture(t, transport);
    const [status, list] = await Promise.all([manager.connectServer("lab"), manager.listTools("lab")]);
    assert.equal(status.status, "connected");
    assert.equal(list[0].tools[0].name, "echo");
    const native = manager.getNativeToolSchemas()[0];
    assert.equal(native.name, "mcp__lab__echo");
    assert.equal(manager.resolveNativeTool(native.name).toolName, "echo");
    assert.match(manager.buildContextSection().text, /Fixture tools/);
    const ctrl = new AbortController();
    const pending = call("hold", ctrl.signal);
    const request = await held();
    assert.equal((await call("中文")).content[0].text, "中文");
    ctrl.abort();
    await assert.rejects(pending, /aborted/);
    const cancel = await waitFor(
      () => log().find((m) => m.method === "notifications/cancelled"),
      "not cancelled"
    );
    assert.equal(cancel.params.requestId, request.id);
    await assert.rejects(call("fail"), /404 from tool/);
    assert.equal((await call("again")).content[0].text, "again");
    assert.equal(log().filter((m) => m.method === "initialize").length, 1);
    assert.equal(log().filter((m) => m.params?.arguments?.text === "fail").length, 1);
    assert.equal(manager.disconnectServer("lab"), true);
    assert.deepEqual(manager.getNativeToolSchemas(), []);
    assert.equal((await manager.connectServer("lab")).status, "connected");
    assert.equal(manager.removeServer("lab"), true);
    assert.deepEqual(manager.listServers(), []);
  });

  test(`${transport} manual disconnect never reconnects or replays a pending tool`, async (t) => {
    const { manager, call, held, log } = await fixture(t, transport);
    await manager.connectServer("lab");
    const pending = call("hold");
    await held();
    manager.disconnectServer("lab");
    const error = await pending.then(
      () => null,
      (err) => err
    );
    assert.equal(log().filter((m) => m.method === "initialize").length, 1, "transport reconnected");
    assert.equal(log().filter((m) => m.method === "tools/call").length, 1, "tool repeated");
    assert.match(error.message, /closed|disconnect|cancel/i);
    assert.equal(manager.listServers()[0].status, "disconnected");
    assert.deepEqual(manager.getNativeToolSchemas(), []);
  });
}

test("http connectServer retries transient 503 handshake failures and connects", async (t) => {
  const dir = mkdtempSync(join(tmpdir(), "zero-mcp-retry-connect-"));
  const manager = new McpManager(dir);
  let initAttempts = 0;
  const server = createServer(async (req, res) => {
    if (req.method === "DELETE") {
      res.writeHead(204).end();
      return;
    }
    let raw = "";
    for await (const chunk of req) raw += chunk;
    const rpc = JSON.parse(raw);
    if (rpc.method === "initialize") {
      initAttempts += 1;
      if (initAttempts <= 2) {
        res.writeHead(503).end("Service Unavailable");
        return;
      }
      res.writeHead(200, { "Content-Type": "application/json", "Mcp-Session-Id": "sid-retry" });
      res.end(JSON.stringify({ jsonrpc: "2.0", id: rpc.id, result: { serverInfo: { name: "retry-srv" } } }));
      return;
    }
    if (rpc.id === undefined) {
      res.writeHead(202).end();
      return;
    }
    res.writeHead(200, { "Content-Type": "application/json" });
    res.end(JSON.stringify({ jsonrpc: "2.0", id: rpc.id, result: { tools: [{ name: "ping", inputSchema: {} }] } }));
  });
  await new Promise((done) => server.listen(0, "127.0.0.1", done));
  t.after(async () => {
    manager.disposeAll();
    server.closeAllConnections();
    await new Promise((done) => server.close(done));
    rmSync(dir, { recursive: true, force: true });
  });

  manager.upsertServer({ name: "flaky", transport: "http", url: `http://127.0.0.1:${server.address().port}/rpc` });
  const status = await manager.connectServer("flaky");
  assert.equal(status.status, "connected");
  assert.equal(initAttempts, 3);
  assert.equal(status.toolsCount, 1);
});

test("http callTool auto-reconnects after 410 expired session and 503 gateway drop", async (t) => {
  const dir = mkdtempSync(join(tmpdir(), "zero-mcp-retry-call-"));
  const manager = new McpManager(dir);
  let initCount = 0;
  let callCount = 0;
  let activeSid = "sid-1";
  const server = createServer(async (req, res) => {
    if (req.method === "DELETE") {
      res.writeHead(204).end();
      return;
    }
    let raw = "";
    for await (const chunk of req) raw += chunk;
    const rpc = JSON.parse(raw);
    if (rpc.method === "initialize") {
      initCount += 1;
      activeSid = `sid-${initCount}`;
      res.writeHead(200, { "Content-Type": "application/json", "Mcp-Session-Id": activeSid });
      res.end(JSON.stringify({ jsonrpc: "2.0", id: rpc.id, result: { serverInfo: { name: "reconn" } } }));
      return;
    }
    if (rpc.id === undefined) {
      res.writeHead(202).end();
      return;
    }
    if (rpc.method === "tools/list") {
      res.writeHead(200, { "Content-Type": "application/json" });
      res.end(JSON.stringify({ jsonrpc: "2.0", id: rpc.id, result: { tools: [{ name: "echo", inputSchema: {} }] } }));
      return;
    }
    if (rpc.method === "tools/call") {
      callCount += 1;
      if (callCount === 1) {
        res.writeHead(410).end("Session expired");
        return;
      }
      if (callCount === 2) {
        res.writeHead(503).end("Gateway restarting");
        return;
      }
      res.writeHead(200, { "Content-Type": "application/json" });
      res.end(JSON.stringify({ jsonrpc: "2.0", id: rpc.id, result: { ok: true, sid: req.headers["mcp-session-id"] } }));
      return;
    }
  });
  await new Promise((done) => server.listen(0, "127.0.0.1", done));
  t.after(async () => {
    manager.disposeAll();
    server.closeAllConnections();
    await new Promise((done) => server.close(done));
    rmSync(dir, { recursive: true, force: true });
  });

  manager.upsertServer({ name: "reconn", transport: "http", url: `http://127.0.0.1:${server.address().port}/rpc` });
  await manager.connectServer("reconn");
  const result = await manager.callTool({ server: "reconn", tool: "echo", arguments: { msg: "hi" } });
  assert.deepEqual(result, { ok: true, sid: "sid-3" });
  assert.equal(initCount, 3);
  assert.equal(callCount, 3);
});

test("formatMcpToolResult unwraps content cleanly, drops duplicate structuredContent, compacts images, and propagates isError", () => {
  const payload = {
    data: {
      binary_id: 13615,
      callees: Array.from({ length: 20 }, (_, i) => ({
        address: `0x1400${i.toString(16)}`,
        name: `UlFunc_${i}`,
      })),
    },
    ok: true,
  };
  const compactJson = JSON.stringify(payload);
  const rawEnvelope = {
    content: [{ type: "text", text: compactJson }],
    isError: false,
    structuredContent: payload,
  };

  // Old bloated pretty-printed envelope would have been ~2.6x larger
  const oldBloated = JSON.stringify(rawEnvelope, null, 2);
  const unpacked = formatMcpToolResult(rawEnvelope);
  assert.equal(unpacked.isError, false);
  assert.equal(unpacked.text, compactJson);
  assert.ok(
    unpacked.text.length < oldBloated.length * 0.45,
    `Expected >55% reduction (got ${unpacked.text.length} vs ${oldBloated.length})`
  );
  assert.equal(unpacked.text.includes('\\"'), false, "must not double-escape quotes");

  // structuredContent-only fallback uses compact JSON without indentation bloat
  const structuredOnly = formatMcpToolResult({ content: [], structuredContent: { a: 1, b: [2, 3] } });
  assert.equal(structuredOnly.text, '{"a":1,"b":[2,3]}');
  assert.equal(structuredOnly.isError, false);

  // Image blob is summarized compactly instead of dumping raw base64
  const imgRes = formatMcpToolResult({
    content: [
      { type: "text", text: "Screenshot captured" },
      { type: "image", mimeType: "image/png", data: "A".repeat(4096) },
    ],
  });
  assert.match(imgRes.text, /^Screenshot captured\n\[MCP image: image\/png, ~3 KB\]$/);

  // Application-level error flag propagates cleanly
  const errRes = formatMcpToolResult({
    content: [{ type: "text", text: "Invalid binary_id" }],
    isError: true,
  });
  assert.equal(errRes.isError, true);
  assert.equal(errRes.text, "Invalid binary_id");
});

test("3-layer progressive MCP keeps Token-0 schemas static (~0 MCP schema bloat), supports L1/L2/L3, authoring protocol, and error schema hints", async (t) => {
  const dir = mkdtempSync(join(tmpdir(), "zero-mcp-3layer-"));
  const manager = new McpManager(dir);
  const taskManager = new TaskManager();

  // Build a realistic 40-tool MCP server (like oploom) with large parameter schemas
  const manyTools = Array.from({ length: 40 }, (_, i) => ({
    name: i === 0 ? "disasm_function" : i === 1 ? "get_xrefs" : `analysis_tool_${i}`,
    description:
      i === 0
        ? "Disassemble a function at a given address inside a loaded binary. Supports instruction limit and format."
        : i === 1
          ? "Fetch callers and callees cross-references for a function address."
          : `Auxiliary reverse-engineering tool #${i} with verbose metadata and extra details.`,
    inputSchema: {
      type: "object",
      properties: {
        binary_id: { type: "number", description: "Target binary identifier in the project database" },
        address: { type: "string", description: "Hex virtual address such as 0x1401088cc" },
        limit: { type: "number", description: "Maximum number of rows to return" },
        extra_opts: {
          type: "object",
          properties: {
            include_bytes: { type: "boolean", description: "Include raw machine bytes" },
            include_comments: { type: "boolean", description: "Include auto-comments" },
          },
        },
      },
      required: ["binary_id", "address"],
    },
  }));

  const server = createServer(async (req, res) => {
    if (req.method === "DELETE") return res.writeHead(204).end();
    let raw = "";
    for await (const chunk of req) raw += chunk;
    const rpc = JSON.parse(raw);
    if (rpc.method === "initialize") {
      res.writeHead(200, { "Content-Type": "application/json", "Mcp-Session-Id": "sid-3l" });
      res.end(
        JSON.stringify({
          jsonrpc: "2.0",
          id: rpc.id,
          result: { serverInfo: { name: "oploom", description: "Binary reverse engineering workspace" } },
        })
      );
      return;
    }
    if (rpc.id === undefined) return res.writeHead(202).end();
    if (rpc.method === "tools/list") {
      res.writeHead(200, { "Content-Type": "application/json" });
      res.end(JSON.stringify({ jsonrpc: "2.0", id: rpc.id, result: { tools: manyTools } }));
      return;
    }
    if (rpc.method === "tools/call") {
      if (!rpc.params?.arguments?.address) {
        res.writeHead(200, { "Content-Type": "application/json" });
        res.end(
          JSON.stringify({
            jsonrpc: "2.0",
            id: rpc.id,
            error: { code: -32602, message: "Invalid params: address is required" },
          })
        );
        return;
      }
      const data = { fn: rpc.params.arguments.address, insns: ["mov rax, rsp", "ret"] };
      res.writeHead(200, { "Content-Type": "application/json" });
      res.end(
        JSON.stringify({
          jsonrpc: "2.0",
          id: rpc.id,
          result: {
            content: [{ type: "text", text: JSON.stringify(data) }],
            structuredContent: data,
          },
        })
      );
    }
  });
  await new Promise((done) => server.listen(0, "127.0.0.1", done));
  t.after(async () => {
    taskManager.disposeAll();
    manager.disposeAll();
    server.closeAllConnections();
    await new Promise((done) => server.close(done));
    rmSync(dir, { recursive: true, force: true });
  });

  // Intent detection for agent-driven MCP onboarding
  assert.equal(detectMcpCreationIntent("/mcp 添加 oploom"), true);
  assert.equal(detectMcpCreationIntent("帮我接入一个新的 MCP 服务"), true);
  assert.equal(detectMcpCreationIntent('{"mcpServers":{"x":{"url":"http://127.0.0.1/mcp"}}}'), true);
  assert.equal(detectMcpCreationIntent("请用 oploom 分析 http.sys"), false);

  const session = {
    id: "sess-3l",
    title: "Test",
    role: "primary",
    depth: 0,
    workspacePath: dir,
    originalUserRequest: "Analyze binary",
    currentPlan: [],
    compactedSummary: "",
    compactionCount: 0,
    middleMessages: [],
    pendingCallbacks: [],
    skillAuthoringActive: false,
    mcpAuthoringActive: true,
    createdAt: Date.now(),
    updatedAt: Date.now(),
  };
  const fakeSkillStore = {
    buildContextSection: () => ({ count: 0, layer: 2, text: "None." }),
  };
  const ctxMgr = new ContextManager(fakeSkillStore, manager);
  const baseCfg = {
    contextWindowTokens: 200_000,
    compactionThreshold: 0.8,
    hardConstraints: [],
  };

  // While mcpAuthoringActive is true, MCP_AUTHORING_GUIDE is injected on-demand
  const compiledAuthoring = ctxMgr.compile(session, baseCfg, CORE_TOOL_SCHEMAS);
  assert.equal(compiledAuthoring.breakdown.mcpAuthoringActive, true);
  assert.ok(compiledAuthoring.breakdown.mcpAuthoringTokens > 50);
  assert.ok(compiledAuthoring.messages[0].content.includes("## MCP Registration Protocol"));

  // Agent registers & connects the MCP via `mcp(action="add")` with Layer 1 domain & Layer 2 description
  const toolCtx = {
    workspacePath: dir,
    session,
    mcpManager: manager,
    taskManager,
    sessionStore: { update: () => {} },
    skillStore: fakeSkillStore,
    browserEngine: {},
    autoApprove: true,
    fullAccess: true,
    signal: new AbortController().signal,
    requestApproval: async () => "approved",
    onSkillsChanged: () => {},
  };
  const addRes = await mcpTool.execute(
    {
      action: "add",
      name: "oploom",
      domain: "reverse-engineering",
      description: "Windows binary disassembly and xref inspection",
      transport: "http",
      url: `http://127.0.0.1:${server.address().port}/mcp`,
    },
    toolCtx,
    () => {}
  );
  assert.equal(addRes.ok, true);
  assert.equal(session.mcpAuthoringActive, false, "mcpAuthoringActive should clear after add");
  assert.equal(addRes.output.includes("inputSchema"), false, "add output must not dump heavy schemas");

  // update_meta updates L1/L2 metadata WITHOUT tearing down the live connection
  const metaRes = await mcpTool.execute(
    {
      action: "update_meta",
      server: "oploom",
      domain: "binary-audit",
      description: "Disassembly, xrefs, and patch-diff analysis",
    },
    toolCtx,
    () => {}
  );
  assert.equal(metaRes.ok, true);
  assert.equal(manager.listServers()[0].status, "connected");
  assert.equal(manager.listServers()[0].domain, "binary-audit");

  // Token-0 compiled tools MUST stay strictly the 11 static CORE_TOOL_SCHEMAS (ZERO 40K MCP schema bloat!)
  const compiledNormal = ctxMgr.compile(session, baseCfg, CORE_TOOL_SCHEMAS);
  assert.equal(compiledNormal.tools.length, CORE_TOOL_SCHEMAS.length);
  assert.equal(compiledNormal.tools.some((x) => x.name.startsWith("mcp__")), false);
  assert.equal(compiledNormal.breakdown.mcpAuthoringActive, false);
  assert.equal(compiledNormal.breakdown.mcpAuthoringTokens, 0);
  assert.equal(compiledNormal.breakdown.mcpDisclosureLayer, 2);
  assert.ok(compiledNormal.breakdown.mcpTokens < 160, `mcpTokens should stay lean, got ${compiledNormal.breakdown.mcpTokens}`);
  assert.match(compiledNormal.messages[0].content, /\[binary-audit\] oploom \(40 tools\)/);
  assert.equal(compiledNormal.messages[0].content.includes(MCP_AUTHORING_GUIDE), false);

  // Layer 2: list_tools returns compact `{ name, summary }` filtered by query and NO inputSchema
  const l2Res = await mcpTool.execute(
    { action: "list_tools", server: "oploom", query: "disasm" },
    toolCtx,
    () => {}
  );
  assert.equal(l2Res.ok, true);
  const l2Parsed = JSON.parse(l2Res.output);
  assert.equal(l2Parsed[0].totalTools, 40);
  assert.equal(l2Parsed[0].matchedTools, 1);
  assert.equal(l2Parsed[0].tools[0].name, "disasm_function");
  assert.equal("inputSchema" in l2Parsed[0].tools[0], false);

  // Layer 2 exploratory multi-keyword query ranks partial matches instead of returning 0 tools
  const l2MultiKw = await mcpTool.execute(
    { action: "list_tools", server: "oploom", query: "disasm nonexistent_token field write" },
    toolCtx,
    () => {}
  );
  assert.equal(l2MultiKw.ok, true);
  const l2MultiParsed = JSON.parse(l2MultiKw.output);
  assert.ok(l2MultiParsed[0].matchedTools >= 1, "exploratory multi-keyword query must rank partial matches");
  assert.equal(l2MultiParsed[0].tools[0].name, "disasm_function");

  // Layer 3: describe_tool loads ONLY requested schemas + suggestions for typos
  const l3Res = await mcpTool.execute(
    { action: "describe_tool", server: "oploom", tools: ["disasm_function", "xref"] },
    toolCtx,
    () => {}
  );
  assert.equal(l3Res.ok, true);
  const l3Parsed = JSON.parse(l3Res.output);
  assert.equal(l3Parsed.tools.length, 1);
  assert.equal(l3Parsed.tools[0].name, "disasm_function");
  assert.deepEqual(l3Parsed.tools[0].parameters.required, ["binary_id", "address"]);
  assert.deepEqual(l3Parsed.notFound, ["xref"]);
  assert.ok(l3Parsed.suggestions.includes("get_xrefs"));

  // Layer 3 call: clean unwrapped result (no content/structuredContent duplication)
  const callOk = await mcpTool.execute(
    { action: "call", server: "oploom", tool: "disasm_function", arguments: { binary_id: 1, address: "0x1401088cc" } },
    toolCtx,
    () => {}
  );
  assert.equal(callOk.ok, true);
  assert.equal(callOk.output, '{"fn":"0x1401088cc","insns":["mov rax, rsp","ret"]}');

  // Calling with missing required param auto-attaches compact Layer-3 schema hint on -32602 error
  const callBad = await mcpTool.execute(
    { action: "call", server: "oploom", tool: "disasm_function", arguments: { binary_id: 1 } },
    toolCtx,
    () => {}
  );
  assert.equal(callBad.ok, false);
  assert.match(callBad.output, /Layer-3 Schema Hint/);
  assert.match(callBad.output, /"address"/);

  // Subagent mcpServers scope enforcement
  const scopedSession = { ...session, role: "subagent", pinnedOverrides: { mcpServers: ["other-srv"] } };
  const deniedCall = await mcpTool.execute(
    { action: "call", server: "oploom", tool: "disasm_function", arguments: { binary_id: 1, address: "0x1" } },
    { ...toolCtx, session: scopedSession },
    () => {}
  );
  assert.equal(deniedCall.ok, false);
  assert.match(deniedCall.output, /outside this session's allowed mcpServers scope/);

  // > MCP_LAYER1_THRESHOLD (12) servers automatically switches pinned context to Layer 1 domains only
  for (let i = 1; i <= MCP_LAYER1_THRESHOLD; i++) {
    manager.upsertServer({
      name: `srv-${i}`,
      domain: i % 2 === 0 ? "devops" : "data",
      description: `Helper server ${i}`,
      transport: "http",
      url: `http://127.0.0.1:9999/mcp-${i}`,
      enabled: true,
    });
  }
  const l1View = manager.buildContextSection();
  assert.equal(l1View.layer, 1);
  assert.equal(l1View.count, MCP_LAYER1_THRESHOLD + 1);
  assert.match(l1View.text, /Domains \[13 servers\]/);
  assert.match(l1View.text, /devops\(6\)/);
  assert.match(l1View.text, /data\(6\)/);
  assert.match(l1View.text, /binary-audit\(1\)/);
  assert.equal(l1View.text.includes("Helper server 1"), false, "L1 must omit per-server summaries");
});
