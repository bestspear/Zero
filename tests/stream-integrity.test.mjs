import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { createRequire } from "node:module";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { after, test } from "node:test";
import { build } from "esbuild";

const root = mkdtempSync(join(tmpdir(), "zero-stream-integrity-"));
after(() => rmSync(root, { recursive: true, force: true }));
const outfile = join(root, "llm.cjs");
await build({ entryPoints: ["electron/agent/llmClient.ts"], bundle: true, platform: "node", outfile });
const { callLlm } = createRequire(import.meta.url)(outfile);
const request = (provider, cb = {}, options = {}) => callLlm({
  provider, model: "fixture", baseUrl: "http://localhost/v1", apiKey: "local", maxOutputTokens: 4096,
  temperature: 0, thinkingEnabled: false,
}, "system", [{ role: "user", content: "test", timestamp: 1 }], [],
new AbortController().signal, cb, {
  maxRetries: 1, retryBaseDelayMs: 0, streamInactivityTimeoutMs: 250, ...options,
});

const sse = (...frames) => frames.map(f => "data: " + (typeof f === "string" ? f : JSON.stringify(f)) + "\n\n").join("");
const stream = (data, type = "text/event-stream") => new Response(data, { headers: { "content-type": type } });
const delta = (value, finish_reason) => ({ choices: [{ delta: value, finish_reason }] });
const tool = { id: "one", function: { name: "exec", arguments: '{"command":"sample"}' } };
const answer = { choices: [{ message: { content: "ok" } }] };

for (const [caseName, response] of [
  ["event:error with status", () => stream(sse(delta({ content: "lost" })) + 'event: error\ndata: {"status":503,"message":"retry"}\n\n' + sse("[DONE]"))],
  ["event:error with text", () => stream(sse(delta({ content: "lost" })) + 'event: error\ndata: 502 Bad Gateway\n\n' + sse("[DONE]"))],
  ["incomplete error event at EOF", () => stream(sse(delta({ content: "lost" })) + "event: error")],
  ["plaintext gateway error", () => stream(sse(delta({ tool_calls: [tool] }), "502 Bad Gateway", "[DONE]"))],
  ["nested error with external status", () => stream(sse(delta({ content: "lost" }), { status: 503, error: "busy" }, "[DONE]"))],
  ["invalid UTF-8", () => stream(Uint8Array.from([...new TextEncoder().encode(sse(delta({ content: "lost" }))), 255]))],
  ["invalid UTF-8 in JSON tool arguments", () => {
    const json = JSON.stringify({ choices: [{ message: { tool_calls: [tool] } }] });
    const bytes = new TextEncoder().encode(json);
    bytes[json.indexOf("sample")] = 255;
    return new Response(bytes);
  }],
  ["malformed tool delta", () => stream(sse(delta({ tool_calls: [tool] }), delta({ tool_calls: {} }), "[DONE]"))],
  ["failed finish reason", () => stream(sse(delta({ tool_calls: [tool] }), delta({}, "error"), "[DONE]"))],
  ["nested choice error", () => stream(sse(delta({ tool_calls: [tool] }), { choices: [{ finish_reason: "error", error: { code: 503, message: "busy" } }] }, "[DONE]"))],
  ["typed stream error", () => stream(sse(delta({ tool_calls: [tool] }), { type: "error", code: 503, message: "retry" }, "[DONE]"))],
  ["200 JSON error envelope", () => Response.json({ code: 503, message: "retry" })],
  ["missing JSON envelope", () => Response.json(null)],
  ["malformed tool envelope", () => Response.json({ choices: [{ message: { tool_calls: [tool, { id: "broken" }] } }] })],
  ["truncated JSON literal", () => new Response('{"choices":[{"message":{"content":nu')],
]) {
  test(caseName + " does not silently complete or release an earlier tool", async t => {
    let attempts = 0;
    t.mock.method(globalThis, "fetch", async () => ++attempts === 1 ? response() : Response.json(answer));
    let text = "";
    const result = await request("openai", { onTextDelta: d => { text += d; }, onRetry: () => { text = ""; } });
    assert.equal(attempts, 2);
    assert.equal(text, "ok");
    assert.equal(result.text, "ok");
    assert.deepEqual(result.toolCalls, []);
  });
}

test("named auth errors preserve their code and do not retry", async t => {
  const fetch = t.mock.method(globalThis, "fetch", async () =>
    stream('event: error\ndata: {"status":401,"message":"bad request"}\n\n' + sse("[DONE]")));
  await assert.rejects(request("openai"), /401/);
  assert.equal(fetch.mock.callCount(), 1);
});

for (const [provider, response] of [
  ["openai", { choices: [{ message: { tool_calls: [{ id: "one", function: { name: "exec", arguments: [] } }] } }] }],
  ["anthropic", { content: [{ type: "tool_use", name: "exec", input: [] }] }],
  ["gemini", { candidates: [{ content: { parts: [{ functionCall: { name: "exec", args: [] } }] } }] }],
]) {
  test(provider + " flags invalid native tool arguments instead of using defaults", async t => {
    t.mock.method(globalThis, "fetch", async () => Response.json(response));
    const result = await request(provider);
    assert.match(result.toolCalls[0].parseError, /array/);
  });
}

test("Anthropic refuses orphan tool fragments and retries before publishing tools", async t => {
  let attempts = 0;
  t.mock.method(globalThis, "fetch", async () => ++attempts === 1 ? stream(sse(
    { type: "content_block_start", index: 0, content_block: { type: "tool_use", name: "exec", input: {} } },
    { type: "content_block_delta", index: 1, delta: { type: "input_json_delta", partial_json: "{}" } },
    { type: "message_stop" },
  )) : Response.json({ content: [{ type: "text", text: "ok" }] }));
  const result = await request("anthropic");
  assert.equal(result.text, "ok");
  assert.deepEqual(result.toolCalls, []);
});

test("terminal usage trailers can fail without replaying an already completed tool", async t => {
  const fetch = t.mock.method(globalThis, "fetch", async () =>
    stream(sse(delta({ tool_calls: [tool] }, "tool_calls")) + "event: error\ndata: 503 overloaded\n\n"));
  const result = await request("openai");
  assert.equal(fetch.mock.callCount(), 1);
  assert.deepEqual(result.toolCalls.map(tc => tc.name), ["exec"]);
});

for (const [provider, format, response] of [
  ["openai", "SSE", () => stream(sse(delta({ tool_calls: [tool] }), delta({}, "length"), "[DONE]"))],
  ["openai", "JSON", () => Response.json({ choices: [{ message: { tool_calls: [tool] }, finish_reason: "length" }] })],
  ["anthropic", "SSE", () => stream(sse(
    { type: "content_block_start", index: 0, content_block: { type: "tool_use", name: "exec", input: {} } },
    { type: "message_delta", delta: { stop_reason: "max_tokens" } },
    { type: "message_stop" },
  ))],
  ["anthropic", "JSON", () => Response.json({ content: [{ type: "tool_use", name: "exec", input: {} }], stop_reason: "max_tokens" })],
  ["gemini", "JSON", () => Response.json({ candidates: [{ content: { parts: [{ functionCall: { name: "exec" } }] }, finishReason: "MAX_TOKENS" }] })],
]) {
  test(provider + " " + format + " rejects a tool batch cut short by the output limit", async t => {
    const fetch = t.mock.method(globalThis, "fetch", async () => response());
    await assert.rejects(request(provider), /output.*limit/i);
    assert.equal(fetch.mock.callCount(), 1);
  });
}

test("case-insensitive SSE media type and CR-only events split across bytes", async t => {
  const bytes = new TextEncoder().encode(sse(delta({ content: "流" }), delta({ content: "式" }), "[DONE]").replaceAll("\n", "\r"));
  const out = new ReadableStream({ start(c) { for (const b of bytes) c.enqueue(Uint8Array.of(b)); c.close(); } });
  t.mock.method(globalThis, "fetch", async () => stream(out, "Text/Event-Stream; charset=utf-8"));
  assert.equal((await request("openai")).text, "流式");
});

test("a multiline SSE data event forms one JSON object", async t => {
  const event = JSON.stringify(delta({ content: "ok" }), null, 2).split("\n").map(line => "data: " + line).join("\n");
  t.mock.method(globalThis, "fetch", async () => stream(event + "\n\n" + sse("[DONE]")));
  assert.equal((await request("openai")).text, "ok");
});

test("a half-open stream of repeated tool IDs cannot defeat the inactivity watchdog", { timeout: 1500 }, async t => {
  let cancelled = false;
  let timer;
  let attempts = 0;
  t.after(() => clearInterval(timer));
  t.mock.method(globalThis, "fetch", async () => {
    if (++attempts > 1) return Response.json(answer);
    const bytes = new TextEncoder().encode(sse(delta({ tool_calls: [{ id: "one", index: 0, function: { name: "exec" } }] })));
    return stream(new ReadableStream({
      start(c) { timer = setInterval(() => c.enqueue(bytes), 10); },
      cancel() { cancelled = true; clearInterval(timer); },
    }));
  });
  const result = await request("openai", {}, { streamInactivityTimeoutMs: 65 });
  assert.equal(result.text, "ok");
  assert.equal(cancelled, true);
});

for (const status of [200, 503]) {
  test("HTTP " + status + " releases stalled JSON readers when fetch ignores cancellation", async t => {
    let attempts = 0;
    let cancelled = false;
    const body = new ReadableStream({
      start(c) { c.enqueue(new TextEncoder().encode('{"incomplete":')); },
      cancel() { cancelled = true; },
    });
    t.mock.method(globalThis, "fetch", async () => ++attempts === 1 ? new Response(body, { status }) : Response.json(answer));
    const result = await request("openai", {}, { requestTimeoutMs: 65, streamInactivityTimeoutMs: 65 });
    assert.equal(result.text, "ok");
    assert.equal(cancelled, true);
    assert.equal(body.locked, false);
  });
}
