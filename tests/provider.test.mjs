import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { createServer } from "node:http";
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
      export * from "./electron/agent/modelRetry";
      export * from "./electron/agent/messageSanitizer";
      export { selectModel } from "./shared/modelSelection";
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
  ModelRetryGate,
  describeModelFailure,
  callLlm,
  fetchProviderModels,
  isContextOverflowError,
  sanitizeMiddleMessages,
  selectModel,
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

const picture = {
  path: "pixel.gif", name: "pixel.gif", mimeType: "image/gif",
  base64: "R0lGODlhAQABAIAAAAAAAP///ywAAAAAAQABAAACAUwAOw==",
};
function imageChat(patch = {}, history = []) {
  return callLlm(
    { ...config, model: "qwen-image-test", thinkingEnabled: true, thinkingEffort: "high", maxOutputTokens: 4096, ...patch },
    "system", [...history, { ...user("describe"), images: [picture] }], [], new AbortController().signal,
    {}, { maxRetries: 1, retryBaseDelayMs: 0 }
  );
}

test("a provider rejecting images gets one upload, without parameter probes or retries", async t => {
  let rejection;
  const fetch = t.mock.method(globalThis, "fetch", async () => rejection.clone());
  const cases = [
    ["openai", 400, "Invalid content type. image_url is only supported by certain models.", /不支持图片/, /vision model/],
    ["ollama", 400, "当前模型不支持图片输入", /不支持图片/, /vision model/],
    ["anthropic", 400, "Could not process image", /无法读取图片/, /PNG or JPEG/],
    ["gemini", 422, "Unsupported MIME type image/gif", /无法读取图片/, /PNG or JPEG/],
    ["gemini", 400, "Image input modality is not enabled for this model.", /不支持图片/, /vision model/],
    ["anthropic", 400, "image does not match provided media type image/png", /无法读取图片/, /PNG or JPEG/],
    ["openai", 503, "This model does not support image input", /不支持图片/, /vision model/],
    ["anthropic", 400, "image exceeds 5 MB", /压缩图片/, /Compress/],
    ["gemini", 413, "Request Entity Too Large", /压缩图片/, /Compress/],
  ];
  for (const [provider, status, message, zh, en] of cases) {
    const before = fetch.mock.callCount();
    rejection = Response.json({
      error: { type: "invalid_request_error", message: message + " data:image/gif;base64," + picture.base64 },
    }, { status });
    await assert.rejects(imageChat({ provider }), error => {
      assert.match(describeModelFailure(error, true), zh);
      assert.match(describeModelFailure(error, false), en);
      assert.ok(!error.message.includes(picture.base64));
      return true;
    });
    assert.equal(fetch.mock.callCount(), before + 1, message);
  }
});

test("a tool history fallback and error envelopes cannot trigger another rejected upload", async t => {
  const history = [
    user("inspect"),
    { role: "assistant", content: "", toolCalls: [{ id: "t1", name: "read", args: {} }] },
    { role: "tool", toolCallId: "t1", toolName: "read", content: "ok" },
  ];
  const replies = [
    new Response("image input is not supported", { status: 422 }),
    Response.json({ error: { code: "invalid_image_format", message: "bad data" } }),
    streamingResponse(sse({ error: { type: "server_error", message: "invalid base64 image" } })),
  ];
  const fetch = t.mock.method(globalThis, "fetch", async () => replies.shift());
  for (let i = 0; i < 3; i++) {
    await assert.rejects(imageChat({ model: "plain-gateway", thinkingEnabled: false }, history), error => {
      assert.match(describeModelFailure(error, true), i ? /无法读取图片/ : /不支持图片/);
      return true;
    });
    assert.equal(fetch.mock.callCount(), i + 1);
  }
});

test("image requests still reconnect, negotiate optional parameters and report actual context overflow", async t => {
  const bodies = [];
  const replies = [
    new Response("Could not process image: upstream timed out", { status: 503 }),
    Response.json({ error: { message: "Unknown field stream_options" } }, { status: 422 }),
    new Response("Model image-retry: unsupported parameter reasoning_effort", { status: 400 }),
    Response.json({ choices: [{ message: { content: "ok" } }] }),
    new Response("Image input exceeds the maximum context length", { status: 413 }),
    new Response("Request Entity Too Large", { status: 413 }),
  ];
  t.mock.method(globalThis, "fetch", async (_, init) => {
    bodies.push(JSON.parse(init.body));
    return replies.shift();
  });
  assert.equal((await imageChat({ model: "image-retry" })).text, "ok");
  assert.equal(bodies.length, 4);
  assert.equal(bodies[1].stream_options.include_usage, true);
  assert.equal(bodies[2].stream_options, undefined);
  assert.equal(bodies[2].reasoning_effort, "high");
  assert.equal(bodies[3].reasoning_effort, undefined);
  for (const body of bodies) {
    const parts = body.messages.at(-1).content;
    assert.equal(parts.find(p => p.type === "image_url").image_url.url, "data:image/gif;base64," + picture.base64);
  }
  await assert.rejects(imageChat(), err => isContextOverflowError(err.rawBody));
  await assert.rejects(chat(), err => err.status === 413 && !describeModelFailure(err, true));
  assert.equal(bodies.length, 6);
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

function reconnect({ patch = {}, callbacks, ctrl = new AbortController(), options = {} } = {}) {
  return callLlm(
    { ...config, ...patch }, "system", [user("original")], [], ctrl.signal, callbacks,
    { maxRetries: 2, retryBaseDelayMs: 0, ...options }
  );
}

test("a stalled header request is abandoned even if the transport ignores abort", { timeout: 1500 }, async (t) => {
  const signals = [];
  const retries = [];
  t.mock.method(globalThis, "fetch", async (_, init) => {
    signals.push(init.signal);
    if (signals.length === 1) return new Promise(() => {});
    return streamingResponse(sse(delta({ content: "new response" }), "[DONE]"));
  });
  const answer = await reconnect({
    callbacks: { onRetry: info => retries.push(info.reason) },
    options: { requestTimeoutMs: 60 },
  });
  assert.equal(answer.text, "new response");
  assert.deepEqual(retries, ["request timeout"]);
  assert.deepEqual(signals.map(s => s.aborted), [true, false]);
});

for (const provider of ["openai", "anthropic"]) {
  test(provider + " keepalives and empty deltas cannot mask a stalled worker", { timeout: 1500 }, async (t) => {
    const anthropic = provider === "anthropic";
    const retries = [];
    let timer, attempts = 0, cancelled = false;
    t.after(() => clearInterval(timer));
    t.mock.method(globalThis, "fetch", async () => {
      if (++attempts > 1) {
        return Response.json(anthropic
          ? { content: [{ type: "text", text: "ok" }] }
          : { choices: [{ message: { content: "ok" } }] });
      }
      const heartbeat = anthropic ? sse({ type: "ping" }) : sse(delta({ content: "" }), {});
      const body = new ReadableStream({
        start(out) {
          timer = setInterval(() => {
            out.enqueue(new TextEncoder().encode(": keep-alive\n\n" + heartbeat));
          }, 10);
        },
        cancel() {
          clearInterval(timer);
          cancelled = true;
        },
      });
      return new Response(body, { headers: { "content-type": "text/event-stream" } });
    });
    const answer = await reconnect({
      patch: { provider, model: "test" },
      callbacks: { onRetry: info => retries.push(info.reason) },
      options: { streamInactivityTimeoutMs: 60 },
    });
    assert.equal(cancelled, true);
    assert.deepEqual(retries, ["stream timeout"]);
    assert.equal(answer.text, "ok");
  });

  test(provider + " never publishes tool calls at EOF without protocol confirmation", async (t) => {
    const anthropic = provider === "anthropic";
    const retries = [];
    let attempts = 0;
    t.mock.method(globalThis, "fetch", async () => {
      const id = ++attempts === 1 ? "discard" : "confirmed";
      const tool = anthropic
        ? { type: "content_block_start", index: 0, content_block: { type: "tool_use", name: "fs", id, input: {} } }
        : delta({ tool_calls: [{ id, function: { name: "fs", arguments: "{}" } }] });
      if (attempts === 1) return streamingResponse(sse(tool));
      return streamingResponse(sse(tool, anthropic ? { type: "message_stop" } : "[DONE]"));
    });
    const answer = await reconnect({
      patch: { provider, model: "test" },
      callbacks: { onRetry: info => retries.push(info.reason) },
    });
    assert.deepEqual(retries, ["truncated tool stream"]);
    assert.deepEqual(answer.toolCalls.map(tc => tc.id), ["confirmed"]);
  });
}

test("OpenAI finish_reason ends a half-open stream, preserving trailer usage without replay", async (t) => {
  const finish = { choices: [{ delta: { content: "answer" }, finish_reason: "stop" }] };
  const fetch = t.mock.method(globalThis, "fetch", async () =>
    streamingResponse(sse(finish, finish, { choices: [], usage: { prompt_tokens: 77 } }), true));
  const answer = await reconnect({ options: { streamInactivityTimeoutMs: 60 } });
  assert.equal(answer.text, "answer");
  assert.equal(answer.usage.promptTokens, 77);
  assert.equal(fetch.mock.callCount(), 1);
});

test("a malformed SSE delta cannot silently produce a shorter answer", async (t) => {
  const attempts = [];
  t.mock.method(globalThis, "fetch", async () => {
    attempts.push(1);
    return attempts.length === 1
      ? streamingResponse(sse(delta({ content: "partial" }), '{"choices":[{"delta":', "[DONE]"))
      : streamingResponse(sse(delta({ content: "complete" }), "[DONE]"));
  });
  const answer = await reconnect();
  assert.equal(answer.text, "complete");
  assert.equal(answer.metrics.retryCount, 1);
});

test("retry refresh uses returned worker context, discards stale partial text and preserves the retry budget", async (t) => {
  const requests = [], order = [], visible = [];
  t.mock.method(globalThis, "fetch", async (_, init) => {
    requests.push(JSON.parse(init.body));
    if (requests.length === 1) {
      return streamingResponse(sse(delta({ content: "stale" }), { error: { code: 503, message: "try later" } }));
    }
    if (requests.length === 2) return new Response("unavailable", { status: 503 });
    return streamingResponse(sse(delta({ content: "fresh" }), "[DONE]"));
  });
  const response = await reconnect({
    callbacks: {
      onTextDelta: text => visible.push(text),
      onRetry(info) {
        order.push(["retry", info.attempt, info.hadPartialOutput]);
        if (info.hadPartialOutput) visible.length = 0;
      },
      async beforeRetry(info) {
        order.push(["refresh", info.attempt]);
        if (info.attempt === 1) {
          return {
            messages: [user("original\nworker finished")],
            systemPrompt: "updated",
            tools: [{ name: "inspect", description: "test", parameters: { type: "object" } }],
          };
        }
      },
    },
  });
  assert.deepEqual(visible, ["fresh"]);
  assert.deepEqual(order, [["retry", 1, true], ["refresh", 1], ["retry", 2, false], ["refresh", 2]]);
  assert.equal(response.metrics.retryCount, 2);
  assert.equal(requests.length, 3);
  assert.equal(requests[0].messages[0].content, "system");
  for (const request of requests.slice(1)) {
    assert.equal(request.messages[0].content, "updated");
    assert.match(request.messages.at(-1).content, /worker finished/);
    assert.equal(request.tools[0].function.name, "inspect");
  }
});

test("retry preparation cannot reset the retry limit or suppress the last failure", async (t) => {
  const fetch = t.mock.method(globalThis, "fetch", async () =>
    streamingResponse(sse({ type: "error", error: { type: "overloaded_error", message: "try later" } })));
  const refreshed = [];
  await assert.rejects(reconnect({
    patch: { provider: "anthropic" },
    callbacks: {
      async beforeRetry(info) {
        refreshed.push(info.attempt);
        return { messages: [user("update")], systemPrompt: "new", tools: [] };
      },
    },
  }), /overloaded_error/);
  assert.deepEqual(refreshed, [1, 2]);
  assert.equal(fetch.mock.callCount(), 3);
});

for (const phase of ["backoff", "refresh"]) {
  test("Stop during retry " + phase + " prevents any subsequent request", { timeout: 1500 }, async (t) => {
    const ctrl = new AbortController();
    let refreshes = 0;
    const fetch = t.mock.method(globalThis, "fetch", async () => new Response("busy", { status: 503 }));
    await assert.rejects(reconnect({
      ctrl,
      callbacks: {
        onRetry() {
          if (phase === "backoff") setImmediate(() => ctrl.abort());
        },
        async beforeRetry() {
          refreshes++;
          setImmediate(() => ctrl.abort());
          return new Promise(() => {});
        },
      },
      options: { retryBaseDelayMs: phase === "backoff" ? 5000 : 0 },
    }), { name: "AbortError" });
    assert.equal(fetch.mock.callCount(), 1);
    assert.equal(refreshes, phase === "refresh" ? 1 : 0);
  });
}

test("permanent errors and unresettable visible text never replay", async (t) => {
  const fetch = t.mock.method(globalThis, "fetch", async () =>
    streamingResponse(sse(delta({ content: "partial" }), { error: { message: "503 temporarily unavailable" } })));
  await assert.rejects(reconnect({ callbacks: { onTextDelta() {} } }), /503/);
  assert.equal(fetch.mock.callCount(), 1);
  fetch.mock.mockImplementation(async () =>
    streamingResponse(sse({ error: { code: "invalid_api_key", message: "authentication temporarily unavailable" } })));
  await assert.rejects(reconnect({ callbacks: { onRetry() {} } }), /invalid_api_key/);
  assert.equal(fetch.mock.callCount(), 2);
});

test("a real socket drop after partial output reconnects only the failed request", { timeout: 4000 }, async (t) => {
  let dropped, attempts = 0, resets = 0;
  const server = createServer(async (req, res) => {
    for await (const _ of req) { /* consume request */ }
    res.writeHead(200, { "content-type": "text/event-stream" });
    if (++attempts === 1) {
      dropped = res;
      res.write(sse(delta({ content: "before" })));
    } else {
      res.end(sse(delta({ content: "after" }), "[DONE]"));
    }
  });
  await new Promise(resolve => server.listen(0, "127.0.0.1", resolve));
  t.after(async () => {
    server.closeAllConnections();
    await new Promise(resolve => server.close(resolve));
  });
  let visible = "";
  const response = await reconnect({
    patch: { baseUrl: "http://127.0.0.1:" + server.address().port + "/v1" },
    callbacks: {
      onTextDelta(text) {
        visible += text;
        if (text === "before") dropped.destroy();
      },
      onRetry(info) {
        assert.ok(info.hadPartialOutput);
        resets++;
        visible = "";
      },
    },
  });
  assert.equal(visible, "after");
  assert.equal(response.text, "after");
  assert.equal(resets, 1);
  assert.equal(attempts, 2);
});

test("a provider abort is distinct from a user cancellation", async (t) => {
  const fetch = t.mock.method(globalThis, "fetch", async () => {
    throw new DOMException("connection lost", "AbortError");
  });
  await assert.rejects(reconnect({ options: { maxRetries: 1 } }), { name: "LlmTransportError" });
  assert.equal(fetch.mock.callCount(), 2);
});

test("rate limiting respects the delay cap, while exhausted quota is final", async (t) => {
  const delays = [];
  const fetch = t.mock.method(globalThis, "fetch", async () => {
    const message = delays.length ? "insufficient_quota" : "rate limit";
    return new Response(message, { status: 429, headers: { "Retry-After": "90" } });
  });
  await assert.rejects(reconnect({
    callbacks: { onRetry: info => delays.push(info.delayMs) },
    options: { retryBaseDelayMs: 100, retryMaxDelayMs: 20 },
  }), /insufficient_quota/);
  assert.deepEqual(delays, [20]);
  assert.equal(fetch.mock.callCount(), 2);
});

test("offline attempts have a bounded budget, with one wake per delay even on double clicks", { timeout: 2000 }, async t => {
  const gate = new ModelRetryGate();
  const ids = new Set();
  const fetch = t.mock.method(globalThis, "fetch", async () => {
    const cause = Object.assign(new Error("offline"), { code: "ENETDOWN" });
    throw new TypeError("fetch failed", { cause });
  });
  await assert.rejects(chat({}, {
    retryGate: gate,
    onRetry(info) {
      assert.equal(info.kind, "network");
      assert.equal(info.attempt, ids.size + 1);
      assert.equal(info.maxRetries, 10);
      const base = Math.min(60_000, 5_000 * 2 ** (info.attempt - 1));
      assert.ok(info.delayMs >= base * 0.85 && info.delayMs <= Math.min(60_000, base * 1.15));
      assert.ok(!ids.has(info.id));
      ids.add(info.id);
      assert.equal(gate.retryNow(info.id), true);
      assert.equal(gate.retryNow(info.id), false);
      gate.networkRestored();
    },
  }), /fetch failed/);
  assert.equal(ids.size, 10);
  assert.equal(fetch.mock.callCount(), 11);
});

test("HTTP 503 retries ten times with exponential backoff even without an interactive gate", { timeout: 2000 }, async t => {
  t.mock.timers.enable({ apis: ["setTimeout", "Date"], now: 10_000 });
  t.mock.method(Math, "random", () => 0.5); // Neutral jitter to check the base delays exactly.
  const times = [];
  t.mock.method(globalThis, "fetch", async () => {
    times.push(Date.now());
    return new Response("temporarily unavailable", { status: 503 });
  });
  await assert.rejects(chat({}, {
    onRetry(info) {
      assert.equal(info.kind, "busy");
      assert.equal(info.attempt, times.length);
      assert.equal(info.maxRetries, 10);
      t.mock.timers.tick(info.delayMs);
    },
  }), /503/);
  assert.deepEqual(times.slice(1).map((time, i) => time - times[i]), [
    5_000, 10_000, 20_000, 40_000, 60_000, 60_000, 60_000, 60_000, 60_000, 60_000,
  ]);
});

test("a partial reply and a subsequent outage share one retry budget", async t => {
  const gate = new ModelRetryGate();
  let attempts = 0;
  t.mock.method(globalThis, "fetch", async () => {
    if (++attempts === 1) return streamingResponse(sse(
      delta({ content: "unfinished" }), { error: { code: 503, message: "try later" } }
    ));
    if (attempts <= 10) throw new TypeError("fetch failed");
    return Response.json({ choices: [{ message: { content: "recovered" } }] });
  });
  const answer = await chat({}, {
    retryGate: gate,
    onTextDelta() {},
    onRetry(info) {
      assert.equal(info.hadPartialOutput, info.attempt === 1);
      assert.equal(info.maxRetries, 10);
      assert.equal(gate.retryNow(info.id), true);
    },
  });
  assert.equal(answer.text, "recovered");
  assert.equal(answer.metrics.retryCount, 10);
  assert.equal(attempts, 11);
});

test("network restoration cannot wake another run's overload or bypass a cancelled delay", async () => {
  const gate = new ModelRetryGate();
  const stopped = new AbortController();
  const active = new AbortController();
  const state = { attempt: 1, maxRetries: 3, canRetryNow: true };
  const ids = {};
  const wait = (kind, signal) => gate.wait({ ...state, kind }, 3000, signal, s => { ids[kind] = s.id; });
  const pending = wait("network", stopped.signal);
  const busy = wait("busy", active.signal);
  stopped.abort();
  gate.networkRestored();
  await assert.rejects(pending, { name: "AbortError" });
  assert.equal(gate.retryNow(ids.network), false);
  assert.equal(gate.retryNow(ids.busy), true);
  active.abort();
  await assert.rejects(busy, { name: "AbortError" });
});

test("server-directed waits are never cut to the ordinary 60s cap or skipped on reconnect", { timeout: 2000 }, async t => {
  const gate = new ModelRetryGate();
  const fetch = t.mock.method(globalThis, "fetch", async () =>
    new Response("busy", { status: 503, headers: { "Retry-After": "90" } }));
  const ctrl = new AbortController();
  let info;
  await assert.rejects(chat({}, {
    retryGate: gate,
    onRetry(retry) {
      info = retry;
      gate.networkRestored();
      assert.equal(gate.retryNow(retry.id), false);
      ctrl.abort();
    },
  }, ctrl.signal), { name: "AbortError" });
  assert.equal(info.canRetryNow, false);
  assert.equal(info.delayMs, 90000);
  assert.equal(fetch.mock.callCount(), 1);
});

test("an excessive Retry-After stops instead of retrying early or hanging the session", async t => {
  const fetch = t.mock.method(globalThis, "fetch", async () =>
    new Response("busy", { status: 429, headers: { "Retry-After": "7200" } }));
  await assert.rejects(chat({}, { retryGate: new ModelRetryGate(), onRetry: assert.fail }), /429/);
  assert.equal(fetch.mock.callCount(), 1);
});

test("fetch wraps TLS and address errors, which require correction before replay", async t => {
  for (const code of ["ERR_TLS_CERT_ALTNAME_INVALID", "CERT_HAS_EXPIRED", "ERR_SOCKET_BAD_PORT", "ERR_INVALID_URL"]) {
    const cause = Object.assign(new Error(code), { code });
    const fetch = t.mock.method(globalThis, "fetch", async () => { throw new TypeError("fetch failed", { cause }); });
    await assert.rejects(reconnect(), err => {
      assert.match(describeModelFailure(err, true), /证书|模型地址/);
      return true;
    });
    assert.equal(fetch.mock.callCount(), 1);
    fetch.mock.restore();
  }
});

test("a gateway masking a permanent credentials or billing issue with 503 does not get retries", async t => {
  const errors = ["insufficient_quota", "invalid_api_key sk-example", "余额不足"];
  const fetch = t.mock.method(globalThis, "fetch", async () =>
    Response.json({ error: { message: errors.shift() } }, { status: 503 }));
  for (let n = 0; n < 3; n++) {
    await assert.rejects(reconnect(), err => {
      const message = describeModelFailure(err, true);
      assert.match(message, /额度|权限/);
      assert.doesNotMatch(message, /sk-example/);
      return true;
    });
  }
  assert.equal(fetch.mock.callCount(), 3);
});

test("switching protocols during backoff replaces URL, credentials and payload together", async t => {
  const seen = [];
  t.mock.method(globalThis, "fetch", async (url, init) => {
    seen.push({ url, headers: new Headers(init.headers), body: JSON.parse(init.body) });
    if (seen.length === 1) return new Response("busy", { status: 503 });
    return Response.json({ content: [{ type: "text", text: "ready" }], stop_reason: "end_turn" });
  });
  const response = await reconnect({
    callbacks: {
      beforeRetry: async () => ({
        config: { ...config, provider: "anthropic", model: "alternate", baseUrl: "https://example.invalid", apiKey: "new-key" },
        systemPrompt: "updated", messages: [user("next")], tools: [],
      }),
    },
  });
  assert.equal(response.text, "ready");
  assert.equal(seen.length, 2);
  assert.match(seen[1].url, /^https:\/\/example\.invalid\/v1\/messages/);
  assert.equal(seen[1].headers.get("x-api-key"), "new-key");
  assert.equal(seen[1].headers.get("authorization"), null);
  assert.equal(seen[1].body.model, "alternate");
  assert.match(JSON.stringify(seen[1].body), /next/);
  assert.doesNotMatch(JSON.stringify(seen[1].body), /original/);
});

test("an incomplete saved base URL never turns an API route into a hostname", async t => {
  const fetch = t.mock.method(globalThis, "fetch", async () => { throw new Error("unexpected request"); });
  for (const provider of ["openai", "anthropic", "gemini", "ollama"]) {
    for (const baseUrl of ["https://", "https:///v1", "http://localhost:99999", "ftp://example.invalid"]) {
      await assert.rejects(reconnect({ patch: { provider, baseUrl } }), /Invalid URL/);
    }
  }
  assert.equal(fetch.mock.callCount(), 0);
});

test("permanent model errors bypass parameter probes and retries, unlike endpoint errors", async t => {
  const bad = { error: { type: "invalid_request_error", message: "Model qwen not found or not available" } };
  const replies = [
    Response.json(bad, { status: 400 }),
    Response.json(bad, { status: 503 }),
    streamingResponse(sse({ error: { code: "model_not_found", message: "unrecognized ID" } })),
    new Response("Not found", { status: 404 }),
  ];
  const fetch = t.mock.method(globalThis, "fetch", async () => replies.shift());
  for (let i = 0; i < 4; i++) {
    await assert.rejects(reconnect(), error => {
      assert.match(describeModelFailure(error, true), i === 3 ? /Base URL/ : /重新选择模型/);
      return true;
    });
    assert.equal(fetch.mock.callCount(), i + 1);
  }
});

test("a temporarily unavailable model still reconnects", async t => {
  let count = 0;
  t.mock.method(globalThis, "fetch", async () => ++count === 1
    ? new Response("The model is temporarily not available", { status: 503 })
    : Response.json({ choices: [{ message: { content: "back" } }] }));
  assert.equal((await reconnect()).text, "back");
  assert.equal(count, 2);
});

test("a deleted provider cannot redirect a chat to a namesake ahead of its configured default", () => {
  const fallback = { ...model, id: "default" };
  const catalog = {
    providers: [
      { ...provider, id: "namesake", models: [model] },
      { ...provider, id: "active", models: [fallback] },
    ],
    activeProviderId: "active", activeModelId: fallback.id,
  };
  const pin = { providerId: "removed", modelId: model.id };
  assert.equal(selectModel(catalog, pin).provider.id, "active");
  assert.equal(selectModel(catalog, pin, false), null);
  assert.equal(selectModel(catalog, { ...pin, providerId: "namesake" }).provider.id, "namesake");
});

test("same-site discovery prunes legacy and overridden IDs missing from the catalog but keeps manual aliases", async t => {
  const path = join(root, "catalog-replacement");
  const old = new ConfigStore(path);
  old.upsertProvider({
    ...provider, lastFetchedAt: 1, models: [
      { ...model, source: "catalog" }, { ...model, id: "legacy" },
      { ...model, id: "custom", source: "catalog", contextWindowTokens: 345678 },
      { ...model, id: "alias", source: "manual" },
    ],
  });
  const configStore = new ConfigStore(path);
  t.mock.method(globalThis, "fetch", async () => Response.json({ data: [{ id: "new" }] }));
  const result = await AgentBridge.prototype.fetchModelsForProvider.call(
    { configStore }, { ...provider, providerId: provider.id }
  );
  assert.equal(result.ok, true);
  assert.deepEqual(result.models.map(m => [m.id, m.enabled]), [
    ["new", true], ["alias", true],
  ]);

  const restored = new ConfigStore(path);
  const pin = { providerId: provider.id, modelId: model.id };
  assert.equal(restored.resolveLlmConfig(pin).model, "new");
  restored.upsertProvider({ ...provider, id: "duplicate", models: [model] });
  restored.deleteProvider(provider.id);
  assert.equal(restored.resolveLlmConfig(pin), null);
  assert.equal(restored.resolveLlmConfig().providerId, "duplicate");
});

test("a smaller catalog after a failed site change and restart contains only the new site's models", async t => {
  const path = join(root, "smaller-catalog");
  const store = new ConfigStore(path);
  const previous = {
    ...provider, lastFetchedAt: 1, models: [
      { ...model, source: "catalog", contextWindowTokens: 345678 },
      { ...model, id: "removed", contextWindowTokens: 123456 },
      { ...model, id: "old-manual", source: "manual" },
      { ...model, id: "old-disabled", enabled: false, source: "catalog" },
    ],
  };
  store.upsertProvider(previous);
  const next = { ...previous, baseUrl: provider.baseUrl + "/other" };
  store.upsertProvider(next);
  const discover = configStore => AgentBridge.prototype.fetchModelsForProvider.call(
    { configStore }, { ...next, providerId: next.id }
  );
  const replies = [
    new Response("unauthorized", { status: 401 }),
    Response.json({ data: [{ id: model.id, name: "New name" }, { id: "added" }] }),
    Response.json({ data: [] }),
  ];
  t.mock.method(globalThis, "fetch", async () => replies.shift());
  assert.equal((await discover(store)).ok, false);
  assert.equal(store.getConfig().providers[0].models.length, 4);
  const restarted = new ConfigStore(path);
  const refreshed = await discover(restarted);
  assert.deepEqual(refreshed.models.map(m => m.id), ["added", model.id]);
  assert.equal(refreshed.models[0].enabled, true);
  assert.equal(refreshed.models[1].name, "New name");
  assert.equal(refreshed.models[1].contextWindowTokens, 345678);
  assert.deepEqual(new ConfigStore(path).getConfig().providers[0].models.map(m => m.id), ["added", model.id]);
  assert.deepEqual((await discover(restarted)).models, []);
  assert.equal(new ConfigStore(path).resolveLlmConfig(), null);
});
