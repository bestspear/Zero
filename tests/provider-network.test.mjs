import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { createServer } from "node:http";
import { createRequire } from "node:module";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { after, test } from "node:test";
import { setImmediate as settle } from "node:timers/promises";
import { build } from "esbuild";

const dir = mkdtempSync(join(tmpdir(), "zero-discovery-"));
after(() => rmSync(dir, { recursive: true, force: true }));
const outfile = join(dir, "test.cjs");
await build({
  stdin: {
    resolveDir: process.cwd(),
    contents: `
      export { AgentBridge } from "./electron/agentBridge";
      export { fetchProviderModels } from "./electron/agent/providerFetcher";
    `,
  },
  bundle: true, platform: "node", outfile,
  plugins: [{
    name: "mock-electron",
    setup(b) {
      b.onResolve({ filter: /^electron$/ }, () => ({ path: "electron", namespace: "mock" }));
      b.onLoad({ filter: /.*/, namespace: "mock" }, () => ({ contents: "export const app = {}" }));
    },
  }],
});
const { fetchProviderModels, AgentBridge } = createRequire(import.meta.url)(outfile);
const manual = { id: "manual", name: "Custom", source: "manual", contextWindowTokens: 456789, enabled: true };
const params = { protocol: "openai", baseUrl: "http://127.0.0.1:8787/v1", apiKey: "sk-local", existingModels: [manual] };
const models = () => Response.json({ data: [{ id: "fresh" }] });

test("model discovery recovers from a 503 and an interrupted response body without losing user choices", async (t) => {
  let calls = 0;
  const server = createServer((req, res) => {
    assert.equal(req.headers.authorization, "Bearer sk-local");
    assert.equal(req.url, "/v1/models");
    if (++calls === 1) return res.writeHead(503).end("busy");
    if (calls === 2) {
      res.writeHead(200, { "Content-Type": "application/json", "Content-Length": 100 });
      res.write('{"data":[{"id":');
      setImmediate(() => res.destroy());
      return;
    }
    res.end(JSON.stringify({ data: [{ id: "fresh" }, { id: "manual", name: "Renamed" }] }));
  });
  await new Promise(resolve => server.listen(0, "127.0.0.1", resolve));
  t.after(() => { server.closeAllConnections(); server.close(); });
  const result = await fetchProviderModels({ ...params, baseUrl: "http://127.0.0.1:" + server.address().port + "/v1" });
  assert.equal(calls, 3);
  assert.equal(result.ok, true);
  assert.deepEqual(result.models, [
    { id: "fresh", name: "fresh", source: "catalog", enabled: false },
    { ...manual, name: "Renamed" },
  ]);
});

test("model-list timeouts cover stuck headers and bodies under one 15-second deadline", async (t) => {
  t.mock.timers.enable({ apis: ["Date", "setTimeout"], now: 20_000 });
  const signals = [];
  t.mock.method(globalThis, "fetch", async (_url, { signal }) => {
    signals.push(signal);
    // Deliberately ignore abort to exercise the independent timer.
    if (signals.length === 1) return new Promise(() => {});
    return new Response(new ReadableStream({}));
  });
  const result = fetchProviderModels(params);
  await settle();
  t.mock.timers.tick(7000);
  await settle();
  assert.equal(signals[0].aborted, true);
  t.mock.timers.tick(250);
  await settle();
  t.mock.timers.tick(7000);
  await settle();
  const failure = await result;
  assert.equal(failure.ok, false);
  assert.match(failure.error, /timed out/);
  assert.deepEqual(failure.models, [manual]);
  assert.deepEqual(signals.map(s => s.aborted), [true, true]);
  assert.ok(failure.latencyMs <= 15_000);
});

test("a retry follows the working proxy route, respects Retry-After and never waits beyond budget", async (t) => {
  t.mock.timers.enable({ apis: ["Date", "setTimeout"], now: 20_000 });
  const calls = [];
  t.mock.method(globalThis, "fetch", async url => {
    calls.push(url);
    if (calls.length === 1) return new Response("", { status: 404 });
    if (calls.length === 3) return models();
    return new Response("busy", { status: 429, headers: { "Retry-After": calls.length === 2 ? "2" : "120" } });
  });
  const baseUrl = "http://127.0.0.1:8787";
  const result = fetchProviderModels({ ...params, baseUrl });
  await settle();
  t.mock.timers.tick(1999);
  await settle();
  assert.deepEqual(calls, [baseUrl + "/v1/models", baseUrl + "/models"]);
  t.mock.timers.tick(1);
  assert.equal((await result).ok, true);
  assert.equal(calls[2], baseUrl + "/models");
  const limited = await fetchProviderModels(params);
  assert.equal(limited.ok, false);
  assert.match(limited.error, /429/);
  assert.equal(calls.length, 4);
});

test("provider deletion, edits or a new manual model cancel scheduled discovery retries", async (t) => {
  t.mock.timers.enable({ apis: ["Date", "setTimeout"], now: 20_000 });
  const calls = t.mock.method(globalThis, "fetch", async () => new Response("busy", { status: 503 }));
  const provider = { ...params, id: "test", models: [manual] };
  for (const [n, change] of [null, { apiKey: "replacement" }, { baseUrl: "http://127.0.0.1:8888" },
    { models: [manual, { id: "extra", name: "Extra" }] }].entries()) {
    let providers = [provider];
    const configStore = { getConfig: () => ({ providers }), modelRefreshes: new Map() };
    const pending = AgentBridge.prototype.fetchModelsForProvider.call({ configStore }, { ...params, providerId: "test" });
    await settle();
    providers = change ? [{ ...provider, ...change }] : [];
    t.mock.timers.tick(250);
    assert.equal((await pending).ok, false);
    assert.equal(calls.mock.callCount(), n + 1);
  }
});

test("invalid addresses, credentials, certificates and exhausted quota are never retried", async (t) => {
  const key = "local/test key";
  const replies = [
    () => new Response("Denied " + key, { status: 401 }),
    () => new Response("URL key=" + encodeURIComponent(key), { status: 403 }),
    () => new Response("insufficient_quota", { status: 429 }),
    () => Response.json({ error: { message: "Authentication error: " + key } }),
    () => { throw new TypeError("fetch failed", { cause: { code: "CERT_HAS_EXPIRED" } }); },
    () => { throw new TypeError("fetch failed", { cause: new Error("bad port") }); },
    () => { throw new TypeError("fetch failed", { cause: { code: "ERR_INVALID_URL" } }); },
    () => { throw new TypeError("fetch failed", { cause: { code: "ERR_TLS_CERT_ALTNAME_INVALID" } }); },
  ];
  let calls = 0;
  t.mock.method(globalThis, "fetch", async () => replies[calls++]());
  const bad = await fetchProviderModels({ ...params, baseUrl: "https://" });
  assert.equal(bad.ok, false);
  assert.equal(calls, 0);
  for (let i = 0; i < replies.length; i++) {
    const result = await fetchProviderModels({ ...params, apiKey: key, protocol: "gemini" });
    assert.equal(result.ok, false);
    assert.equal(calls, i + 1);
    assert.deepEqual(result.models, [manual]);
    assert.doesNotMatch(result.error, /local\/test key|local%2Ftest%20key/i);
    if (i >= 4) assert.match(result.error, /TLS error|Invalid API Base URL/);
  }
});

test("offline retries stop after three requests, and manual retry works after recovery", async (t) => {
  t.mock.timers.enable({ apis: ["Date", "setTimeout"], now: 20_000 });
  let online = false;
  const calls = t.mock.method(globalThis, "fetch", async () => {
    if (online) return models();
    throw new TypeError("fetch failed", { cause: { code: "ENETUNREACH" } });
  });
  const pending = fetchProviderModels(params);
  await settle();
  t.mock.timers.tick(250);
  await settle();
  t.mock.timers.tick(500);
  const result = await pending;
  assert.equal(result.ok, false);
  assert.equal(result.error, "Could not connect to the model provider");
  assert.deepEqual(result.models, [manual]);
  assert.equal(calls.mock.callCount(), 3);
  online = true;
  assert.equal((await fetchProviderModels(params)).ok, true);
  assert.equal(calls.mock.callCount(), 4);
});
