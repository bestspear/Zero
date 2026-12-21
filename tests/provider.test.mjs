import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createRequire } from "node:module";
import { after, test } from "node:test";
import { build } from "esbuild";

const root = mkdtempSync(join(tmpdir(), "zero-provider-"));
after(() => rmSync(root, { recursive: true, force: true }));
const outfile = join(root, "provider.cjs");
await build({
  stdin: {
    contents: `
      export { AgentBridge } from "./electron/agentBridge";
      export * from "./electron/agent/configStore";
      export * from "./electron/agent/providerFetcher";
      export * from "./electron/agent/llmClient";
      export * from "./electron/agent/messageSanitizer";
    `,
    resolveDir: process.cwd(),
  },
  bundle: true,
  platform: "node",
  outfile,
  plugins: [
    {
      name: "no-electron",
      setup(b) {
        b.onResolve({ filter: /^electron$/ }, () => ({ path: "electron", namespace: "mock" }));
        b.onLoad({ filter: /.*/, namespace: "mock" }, () => ({ contents: "export const app = {}" }));
      },
    },
  ],
});
const {
  AgentBridge,
  ConfigStore,
  callLlm,
  fetchProviderModels,
  isContextOverflowError,
  sanitizeMiddleMessages,
  validateMessageProtocol,
} = createRequire(import.meta.url)(outfile);

const provider = {
  id: "test",
  name: "qwenwork",
  protocol: "openai",
  baseUrl: "http://127.0.0.1:8787/v1",
  apiKey: "sk-local",
  enabled: true,
};
const model = { id: "qwen3.8-flash", name: "Qwen Flash", enabled: true };
const user = (content) => ({ role: "user", content, timestamp: Date.now() });
const store = new ConfigStore(join(root, "test"));
store.upsertProvider({ ...provider, models: [model] });
const config = store.resolveLlmConfig();

function chat(patch = {}, callbacks = {}, signal = new AbortController().signal) {
  return callLlm({ ...config, ...patch }, "system", [user("hello")], [], signal, callbacks);
}

function sse(...events) {
  return events
    .map((v) => "data: " + (typeof v === "string" ? v : JSON.stringify(v)) + "\r\n\r\n")
    .join("");
}
function streamingResponse(data, keepAlive = false) {
  const body = new ReadableStream({
    start(controller) {
      controller.enqueue(new TextEncoder().encode(data));
      if (!keepAlive) controller.close();
    },
  });
  return new Response(body, { headers: { "content-type": "text/event-stream; charset=utf-8" } });
}
const delta = (value) => ({ choices: [{ delta: value }] });

test("Stop suppresses later deltas already buffered in the same network chunk", async (t) => {
  const ctrl = new AbortController();
  const output = [];
  t.mock.method(globalThis, "fetch", async () =>
    streamingResponse(sse(delta({ content: "first" }), delta({ content: "late" }), "[DONE]"))
  );
  await assert.rejects(
    chat(
      {},
      {
        onTextDelta(text) {
          output.push(text);
          ctrl.abort();
        },
      },
      ctrl.signal
    ),
    { name: "AbortError" }
  );
  assert.deepEqual(output, ["first"]);
});

test("stopping during thinking also suppresses text in the same response", async (t) => {
  const ctrl = new AbortController();
  const output = [];
  t.mock.method(globalThis, "fetch", async () =>
    Response.json({
      choices: [{ message: { reasoning_content: "planning", content: "late" } }],
    })
  );
  await assert.rejects(
    chat(
      {},
      {
        onThinkingDelta: () => ctrl.abort(),
        onTextDelta: (text) => output.push(text),
      },
      ctrl.signal
    ),
    { name: "AbortError" }
  );
  assert.deepEqual(output, []);
});

test("a stream error after partial text rejects the turn before releasing the next item", async (t) => {
  t.mock.method(globalThis, "fetch", async () =>
    streamingResponse(
      sse(delta({ content: "partial" }), { error: { message: "relay interrupted" } }, "[DONE]")
    )
  );
  await assert.rejects(chat(), /relay interrupted/);
});

test("stream decoder handles split unicode bytes and a final line with no newline", async (t) => {
  const data = new TextEncoder().encode(sse(delta({ content: "中文🙂" })).trimEnd());
  const body = new ReadableStream({
    start(controller) {
      for (const byte of data) controller.enqueue(Uint8Array.of(byte));
      controller.close();
    },
  });
  t.mock.method(
    globalThis,
    "fetch",
    async () => new Response(body, { headers: { "content-type": "text/event-stream" } })
  );
  assert.equal((await chat()).text, "中文🙂");
});

test("interleaved parallel tool argument fragments stay bound to their ID without indexes", async (t) => {
  const part = (id, args, name) => ({ id, function: { name, arguments: args } });
  t.mock.method(globalThis, "fetch", async () =>
    streamingResponse(
      sse(
        delta({ tool_calls: [part("a", '{"key":', "read"), part("b", '{"key":', "read")] }),
        delta({ tool_calls: [part("a", '"A"}'), part("b", '"B"}')] }),
        "[DONE]"
      )
    )
  );
  const r = await chat();
  assert.deepEqual(
    r.toolCalls.map((tc) => [tc.id, tc.name, tc.args]),
    [
      ["a", "read", { key: "A" }],
      ["b", "read", { key: "B" }],
    ]
  );
});

test("OpenAI [DONE] releases a queued turn even when the relay keeps the connection open", async (t) => {
  t.mock.method(globalThis, "fetch", async () =>
    streamingResponse(
      sse(
        delta({ content: "<thi" }),
        delta({ content: "nk>foo</thi" }),
        delta({ content: "nk>好" }),
        { choices: [], usage: { prompt_tokens: 7, completion_tokens: 4 } },
        "[DONE]"
      ),
      true
    )
  );
  const ctrl = new AbortController();
  const timer = setTimeout(() => ctrl.abort(), 500);
  t.after(() => clearTimeout(timer));
  const r = await chat({}, {}, ctrl.signal);
  assert.equal(r.thinking, "foo");
  assert.equal(r.text, "好");
  assert.deepEqual(r.usage, { promptTokens: 7, completionTokens: 4 });
});

test("Anthropic message_stop finishes without FIN and preserves tool input", async (t) => {
  t.mock.method(globalThis, "fetch", async () =>
    streamingResponse(
      sse(
        {
          type: "content_block_start",
          index: 0,
          content_block: { type: "tool_use", name: "read", id: "abc", input: { path: "file" } },
        },
        { type: "content_block_stop", index: 0 },
        { type: "message_stop" }
      ),
      true
    )
  );
  const ctrl = new AbortController();
  const timer = setTimeout(() => ctrl.abort(), 500);
  t.after(() => clearTimeout(timer));
  const r = await chat({ provider: "anthropic", model: "test" }, {}, ctrl.signal);
  assert.deepEqual(r.toolCalls[0].args, { path: "file" });
});

test("Qwen thinking off is explicit, retries unsupported parameters and leaves enabled mode unchanged", async (t) => {
  const attempts = [];
  t.mock.method(globalThis, "fetch", async (url, init) => {
    assert.equal(url, provider.baseUrl + "/chat/completions");
    const body = JSON.parse(init.body);
    attempts.push(body.enable_thinking);
    if (body.enable_thinking === false)
      return new Response("Unknown field enable_thinking", { status: 400 });
    return Response.json({ choices: [{ message: { content: "reply" } }] });
  });
  const endpoint = { model: "qwen-fallback" };
  await chat({ ...endpoint, thinkingEnabled: false });
  await chat({ ...endpoint, thinkingEnabled: false });
  await chat({ ...endpoint, thinkingEnabled: true });
  assert.deepEqual(attempts, [false, undefined, undefined, true]);
});

test("model discovery reports authorization errors without retrying the same endpoint", async (t) => {
  const calls = [];
  t.mock.method(globalThis, "fetch", async (url) => {
    calls.push(url);
    return new Response("Denied", { status: 401 });
  });
  const result = await fetchProviderModels({ ...provider, existingModels: [model] });
  assert.equal(result.ok, false);
  assert.match(result.error, /401/);
  assert.deepEqual(result.models, [model]);
  assert.deepEqual(calls, [provider.baseUrl + "/models"]);
});

test("late model discovery never restores old endpoint, model choices or a deleted provider", async (t) => {
  const configStore = new ConfigStore(join(root, "discovery"));
  let release;
  t.mock.method(
    globalThis,
    "fetch",
    () =>
      new Promise((done) => {
        release = done;
      })
  );
  const initial = { ...provider, models: [model] };
  for (const change of [
    { baseUrl: "https://example.invalid/v1" },
    { apiKey: "new-key" },
    { models: [{ ...model, enabled: false }] },
    null,
  ]) {
    configStore.upsertProvider(initial);
    const pending = AgentBridge.prototype.fetchModelsForProvider.call(
      { configStore },
      {
        ...provider,
        providerId: provider.id,
        existingModels: [model],
      }
    );
    if (change) configStore.upsertProvider({ ...initial, ...change });
    else configStore.deleteProvider(provider.id);
    const latest = configStore.getConfig();
    release(Response.json({ data: [{ id: "old-result" }] }));
    assert.equal((await pending).ok, false);
    assert.deepEqual(configStore.getConfig(), latest);
  }
});

test("invalid model-list responses never replace saved choices", async (t) => {
  t.mock.method(globalThis, "fetch", async () => Response.json({ error: { message: "wrong route" } }));
  const r = await fetchProviderModels({ ...provider, existingModels: [model] });
  assert.equal(r.ok, false);
  assert.match(r.error, /wrong route/);
  assert.deepEqual(r.models, [model]);
});

test("the selected provider wins when several providers own the same model", () => {
  const dir = join(root, "duplicate");
  const local = new ConfigStore(dir);
  local.upsertProvider({ ...provider, models: [model] });
  local.upsertProvider({ ...provider, id: "second", models: [model] });
  local.setActiveModel("second", model.id);
  assert.equal(new ConfigStore(dir).resolveLlmConfig({ modelId: model.id }).providerId, "second");
  assert.equal(
    local.resolveLlmConfig({ providerId: provider.id, modelId: model.id }).providerId,
    provider.id
  );
});

test("stopped parallel tool calls can be resumed with a new prompt", () => {
  const call = (id) => ({ id, name: "read", args: {} });
  const { messages } = sanitizeMiddleMessages([
    user("check"),
    { role: "assistant", content: "", toolCalls: [call("a"), call("b")], timestamp: 1 },
    { role: "tool", toolCallId: "b", toolName: "read", content: "DONE", timestamp: 2 },
    user("continue"),
  ]);
  assert.deepEqual(validateMessageProtocol(messages), []);
  assert.equal(messages[2].toolCallId, "a");
  assert.equal(messages[3].content, "DONE");
  assert.equal(messages.at(-1).content, "continue");
});

test("Ollama can discover tags and chat through the same local base without an API key", async (t) => {
  const baseUrl = "http://127.0.0.1:11434/v1/";
  const urls = [];
  t.mock.method(globalThis, "fetch", async (url, init) => {
    urls.push(url);
    if (url.endsWith("/api/tags")) return Response.json({ models: [{ name: "local:latest" }] });
    assert.equal(init.headers.Authorization, undefined);
    assert.equal(JSON.parse(init.body).model, "local:latest");
    return streamingResponse(sse(delta({ content: "local response" }), "[DONE]"));
  });
  const result = await fetchProviderModels({ baseUrl, apiKey: "", protocol: "ollama" });
  assert.ok(result.ok);
  const response = await chat({ baseUrl, apiKey: "", provider: "ollama", model: result.models[0].id });
  assert.equal(response.text, "local response");
  assert.deepEqual(urls, ["http://127.0.0.1:11434/api/tags", baseUrl + "chat/completions"]);
});

test("Gemini filters non-chat models and replays a model tool call with its signature", async (t) => {
  const baseUrl = "http://127.0.0.1:12345/v1beta";
  const endpoint = { provider: "gemini", baseUrl, model: "gemini-3-test", apiKey: "dummy" };
  const messages = [];
  t.mock.method(globalThis, "fetch", async (url, init) => {
    if (!init.body)
      return Response.json({
        models: [
          { name: "models/embed", supportedGenerationMethods: ["embedContent"] },
          { name: "models/gemini-3-test", supportedGenerationMethods: ["generateContent"] },
        ],
      });
    assert.equal(url, baseUrl + "/models/gemini-3-test:generateContent?key=dummy");
    messages.push(JSON.parse(init.body).contents);
    const parts =
      messages.length === 1
        ? [{ functionCall: { name: "fs", args: { action: "list" } }, thoughtSignature: "signature" }]
        : [{ text: "done" }];
    return Response.json({ candidates: [{ content: { parts } }] });
  });
  const models = await fetchProviderModels({ ...endpoint, protocol: "gemini" });
  assert.deepEqual(
    models.models.map((m) => m.id),
    ["gemini-3-test"]
  );
  const first = await chat(endpoint);
  assert.equal(first.toolCalls[0].thoughtSignature, "signature");
  const answer = await callLlm(
    { ...config, ...endpoint },
    "system",
    [
      user("hello"),
      { role: "assistant", content: "", toolCalls: first.toolCalls, timestamp: Date.now() },
      {
        role: "tool",
        content: "example.txt",
        toolCallId: first.toolCalls[0].id,
        toolName: "fs",
        timestamp: Date.now(),
      },
    ],
    [],
    new AbortController().signal
  );
  assert.equal(answer.text, "done");
  assert.equal(messages[1][1].parts[0].thoughtSignature, "signature");
  assert.equal(messages[1][2].parts[0].functionResponse.response.output, "example.txt");
});

test("premature OpenAI SSE EOF (empty drop and truncated tool JSON) automatically reconnects", async (t) => {
  let attempt = 0;
  const retries = [];
  t.mock.method(globalThis, "fetch", async () => {
    attempt += 1;
    if (attempt === 1) {
      // Abrupt socket close with zero events and no [DONE]
      return streamingResponse("");
    }
    if (attempt === 2) {
      // Disconnected mid-tool-call arguments without [DONE] or finish_reason
      return streamingResponse(
        sse(
          delta({
            tool_calls: [{ index: 0, id: "tc-1", function: { name: "fs", arguments: '{"action":"re' } }],
          })
        )
      );
    }
    return streamingResponse(
      sse(
        delta({
          tool_calls: [{ index: 0, id: "tc-1", function: { name: "fs", arguments: '{"action":"read"}' } }],
        }),
        { choices: [{ delta: {}, finish_reason: "tool_calls" }] },
        "[DONE]"
      )
    );
  });

  const res = await callLlm(
    config,
    "system",
    [user("hello")],
    [],
    new AbortController().signal,
    { onRetry: (info) => retries.push(info.reason) },
    { maxRetries: 3, retryBaseDelayMs: 5, retryMaxDelayMs: 20 }
  );
  assert.equal(attempt, 3);
  assert.deepEqual(retries, ["premature SSE EOF", "truncated tool stream"]);
  assert.equal(res.toolCalls.length, 1);
  assert.deepEqual(res.toolCalls[0].args, { action: "read" });
});

test("premature Anthropic SSE EOF triggers automatic reconnect and recovers", async (t) => {
  let attempt = 0;
  const retries = [];
  t.mock.method(globalThis, "fetch", async () => {
    attempt += 1;
    if (attempt === 1) {
      return streamingResponse("");
    }
    return streamingResponse(
      sse(
        { type: "content_block_start", index: 0, content_block: { type: "text", text: "" } },
        { type: "content_block_delta", index: 0, delta: { type: "text_delta", text: "anthropic ok" } },
        { type: "message_stop" }
      )
    );
  });

  const res = await callLlm(
    { ...config, provider: "anthropic", model: "claude-test" },
    "system",
    [user("hello")],
    [],
    new AbortController().signal,
    { onRetry: (info) => retries.push(info.reason) },
    { maxRetries: 2, retryBaseDelayMs: 5, retryMaxDelayMs: 20 }
  );
  assert.equal(attempt, 2);
  assert.deepEqual(retries, ["premature SSE EOF"]);
  assert.equal(res.text, "anthropic ok");
});

test("stream inactivity timeout triggers onRetry with hadPartialOutput and recovers", async (t) => {
  let attempt = 0;
  const retries = [];
  t.mock.method(globalThis, "fetch", async () => {
    attempt += 1;
    if (attempt === 1) {
      return streamingResponse(sse(delta({ content: "half" })), true); // keepAlive=true stalls until stream timeout
    }
    return streamingResponse(sse(delta({ content: "full answer" }), "[DONE]"));
  });

  const res = await callLlm(
    config,
    "system",
    [user("hello")],
    [],
    new AbortController().signal,
    { onRetry: (info) => retries.push(info) },
    { streamInactivityTimeoutMs: 60, maxRetries: 2, retryBaseDelayMs: 5, retryMaxDelayMs: 20 }
  );
  assert.equal(attempt, 2);
  assert.equal(retries.length, 1);
  assert.equal(retries[0].reason, "stream timeout");
  assert.equal(retries[0].hadPartialOutput, true);
  assert.equal(res.text, "full answer");
});

test("only explicit prompt or context errors allow automatic overflow recovery", () => {
  for (const message of [
    "context_length_exceeded",
    "Maximum context length exceeded",
    "The input token count (210459) exceeds the maximum number of tokens allowed (200000).",
    "This model's maximum context length is 128000 tokens. However, you requested 134561 tokens.",
    "prompt is too long: 201001 tokens > 200000 maximum",
    "上下文长度超过模型最大值",
    "输入长度超出限制",
  ])
    assert.equal(isContextOverflowError(message), true, message);
  for (const message of [
    "LLM API error (400): invalid_request",
    "LLM API error (422): bad request",
    "HTTP 413 payload too large",
    "Exceeded monthly token limit",
    "token limit per minute exceeded",
    "rate_limit_exceeded: too many input tokens per minute",
    "max_tokens exceeds the maximum context length",
    "max_completion_tokens exceeds maximum output length",
    "invalid context_length parameter",
    "Unknown parameter: tools[2].type",
    "image size exceeds maximum",
    "请求体超过最大长度",
    "输出长度超过最大上下文",
    "余额超出限制",
  ])
    assert.equal(isContextOverflowError(message), false, message);
});

test("stream usage rejection retries once without that field and preserves prompt and thinking options", async (t) => {
  const bodies = [];
  t.mock.method(globalThis, "fetch", async (_, init) => {
    const body = JSON.parse(init.body);
    bodies.push(body);
    if (body.stream_options)
      return Response.json({ error: { message: "Unknown field stream_options" } }, { status: 422 });
    return streamingResponse(sse(delta({ content: "OK" }), "[DONE]"));
  });
  const opts = { providerId: "strict-sse", model: "mock-qwen3" };
  assert.equal((await chat(opts)).text, "OK");
  assert.equal((await chat(opts)).text, "OK");
  assert.equal(bodies.length, 3);
  const { stream_options, ...initial } = bodies[0];
  assert.equal(stream_options.include_usage, true);
  assert.deepEqual(bodies[1], initial);
  assert.deepEqual(bodies[2], initial);
});
