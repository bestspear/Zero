import assert from "node:assert/strict";
import { appendFileSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { createServer } from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { setTimeout as delay } from "node:timers/promises";
import { build } from "esbuild";

const { outputFiles } = await build({
  entryPoints: ["electron/agent/mcpManager.ts"],
  bundle: true,
  platform: "node",
  format: "esm",
  write: false,
});
const { McpManager } = await import(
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
