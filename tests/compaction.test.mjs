import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { createServer } from "node:http";
import { createRequire } from "node:module";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { after, test } from "node:test";
import { build } from "esbuild";

const bundleDir = mkdtempSync(join(tmpdir(), "zero-compaction-test-"));
const outfile = join(bundleDir, "compaction.cjs");
after(() => rmSync(bundleDir, { recursive: true, force: true }));

await build({
  stdin: {
    contents: `
      export * from "./configStore.ts";
      export * from "./contextManager.ts";
      export * from "./providerFetcher.ts";
      export { AgentBridge } from "../agentBridge.ts";
      export { app } from "electron";
    `,
    resolveDir: resolve("electron/agent"),
  },
  bundle: true,
  platform: "node",
  outfile,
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
  AgentBridge,
  ConfigStore,
  ContextManager,
  app,
  computeCompactionTriggerTokens,
  estimateTokens,
  fetchProviderModels,
} = createRequire(import.meta.url)(outfile);

const fakeSkillStore = {
  buildContextSection: () => ({ count: 0, layer: 2, text: "None." }),
};

function createBridge(events) {
  return new AgentBridge(
    {
      isDestroyed: () => false,
      webContents: {
        send: (_ch, ev) => events.push(ev),
        on: () => {},
        once: () => {},
        removeListener: () => {},
      },
    },
    { getToolDefinitions: () => [] }
  );
}

async function agentFixture(t, reply) {
  const dir = mkdtempSync(join(tmpdir(), "zero-loop-comp-"));
  app.getPath = () => dir;
  const server = createServer(async (req, res) => {
    const chunks = [];
    for await (const chunk of req) chunks.push(chunk);
    reply(JSON.parse(Buffer.concat(chunks).toString("utf8")), res);
  });
  await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
  const events = [];
  let bridge = createBridge(events);
  t.after(() => {
    bridge.dispose();
    server.close();
    rmSync(dir, { recursive: true, force: true });
  });

  const provider = {
    id: "p1",
    name: "TestProxy",
    protocol: "openai",
    baseUrl: `http://127.0.0.1:${server.address().port}/v1`,
    apiKey: "sk-test",
    enabled: true,
    models: [
      { id: "minimax-m4", name: "minimax-m4", enabled: true },
      { id: "narrow", name: "narrow", enabled: true, contextWindowTokens: 250_000 },
    ],
  };
  bridge.upsertProvider(provider);
  bridge.setActiveModel("p1", "minimax-m4");
  bridge.updateConfig({ contextWindowTokens: 512_000, compactionThreshold: 0.9 });

  let n = 0;
  const turn = async (conversationId, model = "minimax-m4") => {
    const runId = "run-" + ++n;
    bridge.startRun({
      runId,
      conversationId,
      workspacePath: dir,
      prompt: "Check this session's window",
      mode: "auto",
      providerId: "p1",
      model,
      locale: "zh-CN",
    });
    const terminal = () =>
      events.find(
        (event) => event.runId === runId && (event.type === "run_completed" || event.type === "run_error")
      );
    const deadline = Date.now() + 8000;
    while (!terminal() && Date.now() < deadline) await new Promise((resolve) => setTimeout(resolve, 10));
    assert.ok(terminal(), "no terminal event for " + runId);
    return terminal().type;
  };

  return {
    events,
    turn,
    provider,
    get bridge() {
      return bridge;
    },
    restart() {
      bridge.dispose();
      bridge = createBridge(events);
    },
  };
}

function makeSession(overrides = {}) {
  return {
    id: "sess-1",
    title: "Test",
    role: "primary",
    depth: 0,
    workspacePath: "/tmp/ws",
    originalUserRequest: "Analyze binary",
    currentPlan: [],
    compactedSummary: "",
    compactionCount: 0,
    middleMessages: [],
    pendingCallbacks: [],
    skillAuthoringActive: false,
    createdAt: Date.now(),
    updatedAt: Date.now(),
    ...overrides,
  };
}

test("computeCompactionTriggerTokens and ConfigStore honor full 10%-98% precision and exact trigger tokens", () => {
  const dir = mkdtempSync(join(tmpdir(), "zero-cfg-comp-"));
  try {
    const store = new ConfigStore(dir);
    // 512K window with 300,000 exact trigger (58.59375%)
    const exactRatio = 300_000 / 512_000;
    const updated = store.updateConfig({
      contextWindowTokens: 512_000,
      compactionThreshold: exactRatio,
    });
    assert.equal(updated.contextWindowTokens, 512_000);
    assert.equal(
      computeCompactionTriggerTokens(updated.contextWindowTokens, updated.compactionThreshold),
      300_000
    );

    // Supports wide range (e.g. 25% and 95%), never truncates back to 0.45..0.92
    const low = store.updateConfig({ compactionThreshold: 0.25 });
    assert.equal(low.compactionThreshold, 0.25);
    assert.equal(computeCompactionTriggerTokens(200_000, low.compactionThreshold), 50_000);

    const high = store.updateConfig({ compactionThreshold: 0.95 });
    assert.equal(high.compactionThreshold, 0.95);
    assert.equal(computeCompactionTriggerTokens(512_000, high.compactionThreshold), 486_400);

    // Reload from disk preserves exact threshold & window
    const reloaded = new ConfigStore(dir).getConfig();
    assert.equal(reloaded.contextWindowTokens, 512_000);
    assert.equal(reloaded.compactionThreshold, 0.95);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("providerFetcher never auto-stamps 200K onto fetched Anthropic/OpenAI models, preserving global Settings default", async (t) => {
  const srv = createServer((req, res) => {
    res.writeHead(200, { "Content-Type": "application/json" });
    if (req.url === "/anthropic/v1/models") {
      res.end(JSON.stringify({ data: [{ id: "claude-sonnet-4", display_name: "Claude Sonnet 4" }] }));
      return;
    }
    res.end(
      JSON.stringify({
        data: [
          { id: "minimax-m4", context_length: 200000 },
          { id: "custom-override", context_length: 128000 },
        ],
      })
    );
  });
  await new Promise((r) => srv.listen(0, "127.0.0.1", r));
  t.after(() => srv.close());
  const port = srv.address().port;

  // Anthropic fetch must NOT stamp 200000
  const anth = await fetchProviderModels({
    protocol: "anthropic",
    baseUrl: `http://127.0.0.1:${port}/anthropic`,
    apiKey: "sk-test",
  });
  assert.equal(anth.ok, true);
  assert.equal(anth.models[0].contextWindowTokens, undefined);

  // OpenAI-compatible fetch must NOT stamp gateway context_length, while keeping explicit user override
  const oai = await fetchProviderModels({
    protocol: "openai",
    baseUrl: `http://127.0.0.1:${port}/v1`,
    apiKey: "sk-test",
    existingModels: [
      { id: "custom-override", name: "custom-override", enabled: true, contextWindowTokens: 320_000 },
    ],
  });
  assert.equal(oai.ok, true);
  const mm = oai.models.find((m) => m.id === "minimax-m4");
  const ov = oai.models.find((m) => m.id === "custom-override");
  assert.equal(mm.contextWindowTokens, undefined);
  assert.equal(ov.contextWindowTokens, 320_000);
});

test("ContextManager calibrates against real API promptTokens and triggers strictly at configured window * threshold", async () => {
  const cm = new ContextManager(fakeSkillStore);
  const cfg512k = {
    providerId: "p1",
    model: "minimax-m4",
    contextWindowTokens: 512_000,
    compactionThreshold: 0.9, // 460,800 trigger
    hardConstraints: ["Stay accurate."],
  };

  // Session with 220,000 real API promptTokens must NOT trigger compaction on a 512K x 90% (460.8K) config!
  const session = makeSession({
    middleMessages: [
      { role: "user", content: "Analyze binary dump", timestamp: 1 },
      { role: "assistant", content: "Reading disassembly...", timestamp: 2 },
      { role: "user", content: "Continue ".repeat(2000), timestamp: 3 },
    ],
  });
  const baseCompiled = cm.compile(session, cfg512k, []);
  session.lastMeasuredPromptTokens = 220_000;
  session.lastMeasuredEstimatedTokens = baseCompiled.breakdown.estimatedTotalTokens;
  session.lastMeasuredModel = "minimax-m4";
  session.lastMeasuredProviderId = cfg512k.providerId;

  const compiled512 = cm.compile(session, cfg512k, []);
  assert.equal(compiled512.breakdown.tokenSource, "api");
  assert.equal(compiled512.breakdown.totalTokens, 220_000);
  assert.equal(compiled512.breakdown.compactionTriggerTokens, 460_800);
  assert.equal(cm.needsCompaction(compiled512, cfg512k), false);

  for (const tokens of [200_000, 210_000, 460_799, 460_800, 460_801]) {
    const measuredSession = { ...session, lastMeasuredPromptTokens: tokens };
    const outgoing = cm.compile(measuredSession, cfg512k, []);
    assert.equal(outgoing.breakdown.totalTokens, tokens);
    assert.equal(cm.needsCompaction(outgoing, cfg512k), tokens >= 460_800);
  }

  // Now user lowers threshold to 40% of 512K (= 204,800) OR sets model window to 250K x 80% (= 200,000)
  const cfgLower = { ...cfg512k, contextWindowTokens: 250_000, compactionThreshold: 0.8 };
  const compiledLower = cm.compile(session, cfgLower, []);
  assert.equal(compiledLower.breakdown.compactionTriggerTokens, 200_000);
  assert.equal(cm.needsCompaction(compiledLower, cfgLower), true);

  // When model switches to a different model, old model's tokenizer calibration does NOT leak
  const compiledOtherModel = cm.compile(session, { ...cfgLower, model: "deepseek-v4-pro" }, []);
  assert.equal(compiledOtherModel.breakdown.tokenSource, "estimated");

  // UI may round the percentage for display. It must not round the token
  // comparison, even at a single token below a non-integer percentage.
  const exact = { ...cfg512k, compactionThreshold: 220_001 / cfg512k.contextWindowTokens };
  assert.equal(cm.needsCompaction(cm.compile(session, exact, []), exact), false);
  session.lastMeasuredPromptTokens = 220_001;
  assert.equal(cm.needsCompaction(cm.compile(session, exact, []), exact), true);

  // Compaction resets calibration cleanly so post-compaction totalTokens drops accurately
  const fallback = structuredClone(session);
  const emergency = cm.fallbackCompactMiddleHistory(fallback, cfgLower, [], { keepTailMessages: 1 });
  assert.equal(emergency.compacted, true);
  assert.equal(fallback.lastMeasuredProviderId, undefined);
  assert.equal(cm.compile(fallback, cfgLower, []).breakdown.tokenSource, "estimated");
  const res = await cm.compactMiddleHistory(
    session,
    cfgLower,
    [],
    async () => "- Compacted findings summary",
    { keepTailMessages: 1 }
  );
  assert.equal(res.compacted, true);
  assert.equal(session.lastMeasuredPromptTokens, undefined);
  assert.equal(session.lastMeasuredEstimatedTokens, undefined);
  assert.equal(session.lastMeasuredProviderId, undefined);
  assert.ok(res.afterTokens < 20_000);
});

test("shrinking a calibrated prompt cannot jump from 200K to above a 460,800 token trigger", () => {
  const cm = new ContextManager(fakeSkillStore);
  const config = {
    model: "m",
    providerId: "p",
    contextWindowTokens: 512_000,
    compactionThreshold: 0.9,
    hardConstraints: [],
  };
  // Repetitive text compresses well for a tokenizer. The local character
  // estimate is more than triple the provider's measurement in this case.
  const message = { role: "user", content: "x".repeat(2_400_000), timestamp: 1 };
  const session = makeSession({ middleMessages: [message] });
  const base = cm.compile(session, config, []).breakdown.estimatedTotalTokens;
  Object.assign(session, {
    lastMeasuredModel: "m",
    lastMeasuredProviderId: "p",
    lastMeasuredPromptTokens: 200_000,
    lastMeasuredEstimatedTokens: base,
  });
  assert.equal(cm.compile(session, config, []).breakdown.totalTokens, 200_000);
  message.content = message.content.slice(20);
  const smaller = cm.compile(session, config, []);
  assert.ok(smaller.breakdown.estimatedTotalTokens < base);
  assert.ok(smaller.breakdown.totalTokens <= 200_000 && smaller.breakdown.totalTokens >= 199_980);
  assert.equal(cm.needsCompaction(smaller, config), false);
});

test("same-named models on different providers do not share calibration", () => {
  const cm = new ContextManager(fakeSkillStore);
  const config = {
    model: "same-name",
    providerId: "p1",
    contextWindowTokens: 512_000,
    compactionThreshold: 0.9,
    hardConstraints: [],
  };
  const session = makeSession({
    middleMessages: [{ role: "user", content: "Some short prompt", timestamp: 1 }],
  });
  const base = cm.compile(session, config, []).breakdown.estimatedTotalTokens;
  Object.assign(session, {
    lastMeasuredModel: config.model,
    lastMeasuredProviderId: config.providerId,
    lastMeasuredEstimatedTokens: base,
    lastMeasuredPromptTokens: 470_000,
  });
  assert.equal(cm.needsCompaction(cm.compile(session, config, []), config), true);
  const other = { ...config, providerId: "p2" };
  const fresh = cm.compile(session, other, []);
  assert.equal(fresh.breakdown.tokenSource, "estimated");
  assert.equal(fresh.breakdown.totalTokens, base);
  assert.equal(cm.needsCompaction(fresh, other), false);
});

test("a new user turn drops old OpenAI tool reasoning from the estimate even without API usage", () => {
  const cm = new ContextManager(fakeSkillStore);
  const config = {
    provider: "openai",
    model: "qwen",
    baseUrl: "http://127.0.0.1:8787/v1",
    contextWindowTokens: 32_000,
    compactionThreshold: 0.8,
    hardConstraints: [],
    thinkingEnabled: true,
  };
  const thinking = "sample ".repeat(16_000);
  const assistant = {
    role: "assistant",
    content: "",
    thinking,
    toolCalls: [{ id: "tool-1", name: "fs", args: { action: "list" } }],
    timestamp: 2,
  };
  const session = makeSession({
    middleMessages: [
      { role: "user", content: "List files", timestamp: 1 },
      assistant,
      { role: "tool", toolCallId: "tool-1", toolName: "fs", content: "sample.txt", timestamp: 3 },
    ],
  });
  assert.equal(cm.needsCompaction(cm.compile(session, config, []), config), true);
  session.middleMessages.push(
    { role: "assistant", content: "Done", timestamp: 4 },
    { role: "user", content: "What next?", timestamp: 5 }
  );
  const next = cm.compile(session, config, []);
  assert.equal(next.breakdown.tokenSource, "estimated");
  assert.equal(cm.needsCompaction(next, config), false);

  // Anthropic replays the signed block, without the duplicate plain text.
  const anthropic = { ...config, provider: "anthropic" };
  assistant.anthropicThinkingBlocks = [{ type: "thinking", thinking, signature: "test" }];
  const signed = cm.compile(session, anthropic, []);
  const off = cm.compile(session, { ...anthropic, thinkingEnabled: false }, []);
  assert.equal(signed.breakdown.totalTokens - off.breakdown.totalTokens, estimateTokens(thinking));
});

test("vision estimates respect the request-wide eight-image cap across user turns", () => {
  const cm = new ContextManager(fakeSkillStore);
  const config = { contextWindowTokens: 16_000, compactionThreshold: 0.8, hardConstraints: [] };
  const images = (prefix) => Array.from({ length: 8 }, (_, i) => ({ path: prefix + i + ".png" }));
  const prior = { role: "user", content: "First set", timestamp: 1 };
  const session = makeSession({
    middleMessages: [
      prior,
      { role: "assistant", content: "Done", timestamp: 2 },
      { role: "user", content: "Next set", images: images("new"), timestamp: 3 },
    ],
  });
  const current = cm.compile(session, config, []);
  assert.ok(current.breakdown.middleHistoryTokens >= 8_000);
  prior.images = images("old");
  const withHistory = cm.compile(session, config, []);
  assert.equal(withHistory.breakdown.totalTokens, current.breakdown.totalTokens);
  assert.equal(cm.needsCompaction(withHistory, config), false);
});

test("a later completion-only SSE usage frame preserves the provider's 200K prompt measurement", async (t) => {
  const { turn, events, bridge } = await agentFixture(t, (_body, res) => {
    res.writeHead(200, { "Content-Type": "text/event-stream" });
    const frame = (payload) => res.write("data: " + JSON.stringify(payload) + "\n\n");
    frame({ choices: [{ delta: { content: "OK" } }], usage: { prompt_tokens: 200_000 } });
    frame({ choices: [{ delta: {}, finish_reason: "stop" }], usage: { completion_tokens: 1 } });
    frame({ choices: [], usage: { prompt_tokens: 0, total_tokens: 200_001 } });
    res.end("data: [DONE]\n\n");
  });
  assert.equal(await turn("stream"), "run_completed");
  const measured = events.find((e) => e.type === "context_updated" && e.breakdown.tokenSource === "api");
  assert.equal(measured?.breakdown.totalTokens, 200_000);
  assert.equal(bridge.getContextSnapshot("stream").tokenSource, "api");
});

test("AgentLoop respects configured threshold and keeps plan evidence across compaction", async (t) => {
  let afterCompaction;
  let callCount = 0;
  let compactorCalls = 0;
  const { turn, events } = await agentFixture(t, (body, res) => {
    const sys = body.messages?.[0]?.content || "";

    if (sys.includes("working-memory compactor")) {
      compactorCalls++;
      res.writeHead(200, { "Content-Type": "application/json" });
      res.end(
        JSON.stringify({
          choices: [{ message: { role: "assistant", content: "- Compacted work summary" } }],
          usage: { prompt_tokens: 500, completion_tokens: 40 },
        })
      );
      return;
    }

    callCount++;
    res.writeHead(200, { "Content-Type": "application/json" });
    if (callCount === 1) {
      // Turn 1: report real API prompt_tokens = 210,000 while requesting a plan tool call
      // Under 512K x 90% (460.8K), iteration 2 MUST NOT compact at 210K!
      res.end(
        JSON.stringify({
          choices: [
            {
              message: {
                role: "assistant",
                content: "",
                tool_calls: [
                  {
                    id: "tc-1",
                    type: "function",
                    function: {
                      name: "plan",
                      arguments: JSON.stringify({
                        action: "set",
                        steps: [{ id: "s1", title: "Step 1", status: "in_progress", anchor: "Signed July report" }],
                      }),
                    },
                  },
                ],
              },
            },
          ],
          usage: { prompt_tokens: 210_000, completion_tokens: 50 },
        })
      );
      return;
    }
    if (callCount === 2) {
      // Turn 2: now report 470,000 prompt_tokens (> 460,800 trigger!) and call plan update
      res.end(
        JSON.stringify({
          choices: [
            {
              message: {
                role: "assistant",
                content: "",
                tool_calls: [
                  {
                    id: "tc-2",
                    type: "function",
                    function: {
                      name: "plan",
                      arguments: JSON.stringify({
                        action: "update",
                        stepId: "s1",
                        status: "done",
                      }),
                    },
                  },
                ],
              },
            },
          ],
          usage: { prompt_tokens: 470_000, completion_tokens: 40 },
        })
      );
      return;
    }
    // Turn 3: after auto-compaction triggered at 470K >= 460.8K, finish cleanly
    afterCompaction = body.messages.at(-1).content.split("## Current Plan").at(-1).split("## Skills")[0];
    res.end(
      JSON.stringify({
        choices: [
          { message: { role: "assistant", content: "All done after configured threshold compaction." } },
        ],
        usage: { prompt_tokens: 3_000, completion_tokens: 30 },
      })
    );
  });
  assert.equal(await turn("conv-comp"), "run_completed");
  assert.match(afterCompaction, /\[x\] s1: Step 1.*Signed July report/);
  // Compaction MUST have fired ONLY ONCE — after 470K crossed 460.8K, NOT after 210K!
  assert.equal(compactorCalls, 1);
  const compactStartEvents = events.filter(
    (e) => e.type === "tool_started" && e.name === "context_compact"
  );
  assert.equal(compactStartEvents.length, 1);
  assert.equal(compactStartEvents[0].input.triggerTokens, 460_800);
  assert.equal(compactStartEvents[0].input.contextWindowTokens, 512_000);
  assert.equal(compactStartEvents[0].input.tokenSource, "api");
  assert.ok(compactStartEvents[0].input.beforeTokens >= 470_000);
});

async function checkRejectedRequest(t, promptTokens, message) {
  let compactorCalls = 0;
  let primaryCalls = 0;
  const { bridge, turn, events } = await agentFixture(t, (body, res) => {
    const sys = body.messages?.[0]?.content || "";
    if (sys.includes("working-memory compactor")) {
      compactorCalls++;
      res.writeHead(200, { "Content-Type": "application/json" });
      res.end(JSON.stringify({ choices: [{ message: { role: "assistant", content: "- summary" } }] }));
      return;
    }
    primaryCalls++;
    if (primaryCalls <= 5) {
      res.writeHead(200, { "Content-Type": "application/json" });
      res.end(
        JSON.stringify({
          choices: [
            {
              message: {
                role: "assistant",
                content: "",
                tool_calls: [
                  {
                    id: `tc-${primaryCalls}`,
                    type: "function",
                    function: {
                      name: "plan",
                      arguments: JSON.stringify({
                        action: "set",
                        steps: [{ id: "s1", title: `Step ${primaryCalls}`, status: "in_progress" }],
                      }),
                    },
                  },
                ],
              },
            },
          ],
          usage: { prompt_tokens: promptTokens, completion_tokens: 30 },
        })
      );
      return;
    }
    // Enough history to compact if the engine misclassifies this API error.
    res.writeHead(400, { "Content-Type": "application/json" });
    res.end(JSON.stringify({ error: { code: "invalid_request", message } }));
  });
  bridge.updateConfig({ thinkingEnabled: false });
  assert.equal(await turn("conv-opaque"), "run_error");
  assert.equal(compactorCalls, 0);
  assert.equal(
    events.some((e) => e.type === "tool_started" && e.name === "context_compact"),
    false
  );
  const session = bridge.listSessions().find((s) => s.id === "conv-opaque");
  assert.equal(session.compactionCount, 0);
  assert.ok(session.messageCount >= 11, "the original tool history must be retained");
}

test("an opaque 400 on a short session with 10+ messages leaves history intact", (t) =>
  checkRejectedRequest(t, 4_000, "invalid request"));

test("an opaque 400 at 200K does not bypass a 460,800-token compaction trigger", (t) =>
  checkRejectedRequest(t, 200_000, "invalid request"));

test("an unsupported tools parameter at 200K is not an upstream context overflow", (t) =>
  checkRejectedRequest(t, 200_000, "Unknown parameter: tools[2].type"));

test("restarted sessions apply their own windows before and after compaction", async (t) => {
  const compactedModels = [];
  const fixture = await agentFixture(t, ({ model, messages }, res) => {
    const compacting = messages[0].content.includes("working-memory compactor");
    if (compacting) compactedModels.push(model);
    const compacted = messages.some((m) => m.content.includes("summary-after-restart"));
    res.writeHead(200, { "Content-Type": "application/json" });
    res.end(
      JSON.stringify({
        choices: [{ message: { role: "assistant", content: compacting ? "summary-after-restart" : "OK" } }],
        usage: { prompt_tokens: compacting || compacted ? 3_000 : 245_000, completion_tokens: 10 },
      })
    );
  });
  const { provider, events, turn } = fixture;
  fixture.bridge.upsertProvider({ ...provider, id: "p2", name: "Other proxy" });

  // Both models report 245K for the first call. The next turn should only
  // summarize the 250K model, even though the default model is the 512K one.
  assert.equal(await turn("wide"), "run_completed");
  assert.equal(await turn("narrow", "narrow"), "run_completed");
  fixture.restart();
  assert.equal(fixture.bridge.getContextSnapshot("wide").compactionTriggerTokens, 460_800);
  assert.equal(fixture.bridge.getContextSnapshot("narrow").compactionTriggerTokens, 225_000);
  assert.equal(await turn("wide"), "run_completed");
  assert.equal(await turn("narrow", "narrow"), "run_completed");
  assert.deepEqual(compactedModels, ["narrow"]);
  const compactions = events.filter((e) => e.type === "tool_started" && e.name === "context_compact");
  assert.equal(compactions.length, 1);
  assert.equal(compactions[0].conversationId, "narrow");
  assert.equal(compactions[0].input.triggerTokens, 225_000);
  assert.ok(compactions[0].input.beforeTokens >= 245_000);

  fixture.restart();
  const { bridge } = fixture;
  const wide = bridge.getContextSnapshot("wide");
  const narrow = bridge.getContextSnapshot("narrow");
  assert.equal(wide.compactionCount, 0);
  assert.equal(narrow.compactionCount, 1);
  assert.ok(wide.totalTokens > 200_000);
  assert.ok(narrow.totalTokens < 10_000);
  assert.equal(narrow.compactionTriggerTokens, 225_000);
  assert.equal(bridge.setSessionModel("wide", "p2", "minimax-m4"), true);
  assert.equal(bridge.getContextSnapshot("wide").tokenSource, "estimated");
  assert.equal(bridge.getContextSnapshot("narrow").compactionTriggerTokens, 225_000);
});
