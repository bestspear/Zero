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
  fetchProviderModels,
} = createRequire(import.meta.url)(outfile);

const fakeSkillStore = {
  buildContextSection: () => ({ count: 0, layer: 2, text: "None." }),
};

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

  const compiled512 = cm.compile(session, cfg512k, []);
  assert.equal(compiled512.breakdown.tokenSource, "api");
  assert.equal(compiled512.breakdown.totalTokens, 220_000);
  assert.equal(compiled512.breakdown.compactionTriggerTokens, 460_800);
  assert.equal(cm.needsCompaction(compiled512, cfg512k), false);

  // Now user lowers threshold to 40% of 512K (= 204,800) OR sets model window to 250K x 80% (= 200,000)
  const cfgLower = { ...cfg512k, contextWindowTokens: 250_000, compactionThreshold: 0.8 };
  const compiledLower = cm.compile(session, cfgLower, []);
  assert.equal(compiledLower.breakdown.compactionTriggerTokens, 200_000);
  assert.equal(cm.needsCompaction(compiledLower, cfgLower), true);

  // When model switches to a different model, old model's tokenizer calibration does NOT leak
  const compiledOtherModel = cm.compile(session, { ...cfgLower, model: "deepseek-v4-pro" }, []);
  assert.equal(compiledOtherModel.breakdown.tokenSource, "estimated");

  // Compaction resets calibration cleanly so post-compaction totalTokens drops accurately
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
  assert.ok(res.afterTokens < 20_000);
});

test("AgentLoop respects configured threshold via real API promptTokens and never compacts tiny sessions on opaque 400", async (t) => {
  const dir = mkdtempSync(join(tmpdir(), "zero-loop-comp-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  app.getPath = () => dir;

  let callCount = 0;
  let compactorCalls = 0;
  const srv = createServer(async (req, res) => {
    const chunks = [];
    for await (const ch of req) chunks.push(ch);
    const body = JSON.parse(Buffer.concat(chunks).toString("utf8"));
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
                        steps: [{ id: "s1", title: "Step 1", status: "in_progress" }],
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
    res.end(
      JSON.stringify({
        choices: [{ message: { role: "assistant", content: "All done after configured threshold compaction." } }],
        usage: { prompt_tokens: 3_000, completion_tokens: 30 },
      })
    );
  });
  await new Promise((r) => srv.listen(0, "127.0.0.1", r));
  t.after(() => srv.close());

  const events = [];
  const win = {
    isDestroyed: () => false,
    webContents: {
      send: (_ch, ev) => events.push(ev),
      on: () => {},
      once: () => {},
      removeListener: () => {},
    },
  };
  const bridge = new AgentBridge(win, { getToolDefinitions: () => [] });
  t.after(() => bridge.dispose());

  bridge.upsertProvider({
    id: "p1",
    name: "TestProxy",
    protocol: "openai",
    baseUrl: `http://127.0.0.1:${srv.address().port}/v1`,
    apiKey: "sk-test",
    enabled: true,
    models: [{ id: "minimax-m4", name: "minimax-m4", enabled: true }],
  });
  bridge.setActiveModel("p1", "minimax-m4");
  bridge.updateConfig({
    contextWindowTokens: 512_000,
    compactionThreshold: 0.9, // trigger = 460,800
    autoApprove: true,
    fullAccess: true,
  });

  bridge.startRun({
    runId: "run-1",
    conversationId: "conv-comp",
    workspacePath: dir,
    prompt: "Run test workflow",
    mode: "auto",
    providerId: "p1",
    model: "minimax-m4",
    locale: "zh-CN",
  });

  const deadline = Date.now() + 8000;
  while (Date.now() < deadline && !events.some((e) => e.type === "run_completed" || e.type === "run_error")) {
    await new Promise((r) => setTimeout(r, 20));
  }

  assert.ok(events.some((e) => e.type === "run_completed"), "run should complete");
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

test("Opaque 400 error on a small session (< 48K tokens) with 10+ messages does NOT wrongly trigger emergency compaction", async (t) => {
  const dir = mkdtempSync(join(tmpdir(), "zero-opaque-400-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  app.getPath = () => dir;

  let compactorCalls = 0;
  let primaryCalls = 0;
  const srv = createServer(async (req, res) => {
    const chunks = [];
    for await (const ch of req) chunks.push(ch);
    const body = JSON.parse(Buffer.concat(chunks).toString("utf8"));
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
          usage: { prompt_tokens: 4_000, completion_tokens: 30 },
        })
      );
      return;
    }
    // 6th call has 11+ middle messages (~4K tokens total) and gets an opaque 400
    res.writeHead(400, { "Content-Type": "application/json" });
    res.end(JSON.stringify({ error: { code: "invalid_request", message: "invalid request" } }));
  });
  await new Promise((r) => srv.listen(0, "127.0.0.1", r));
  t.after(() => srv.close());

  const events = [];
  const win = {
    isDestroyed: () => false,
    webContents: {
      send: (_ch, ev) => events.push(ev),
      on: () => {},
      once: () => {},
      removeListener: () => {},
    },
  };
  const bridge = new AgentBridge(win, { getToolDefinitions: () => [] });
  t.after(() => bridge.dispose());

  bridge.upsertProvider({
    id: "p1",
    name: "TestProxy",
    protocol: "openai",
    baseUrl: `http://127.0.0.1:${srv.address().port}/v1`,
    apiKey: "sk-test",
    enabled: true,
    models: [{ id: "minimax-m4", name: "minimax-m4", enabled: true }],
  });
  bridge.setActiveModel("p1", "minimax-m4");
  bridge.updateConfig({
    contextWindowTokens: 512_000,
    compactionThreshold: 0.9,
    thinkingEnabled: false,
    autoApprove: true,
    fullAccess: true,
  });

  bridge.startRun({
    runId: "run-opaque",
    conversationId: "conv-opaque",
    workspacePath: dir,
    prompt: "Short task",
    mode: "auto",
    providerId: "p1",
    model: "minimax-m4",
    locale: "zh-CN",
  });

  const deadline = Date.now() + 8000;
  while (Date.now() < deadline && !events.some((e) => e.type === "run_completed" || e.type === "run_error")) {
    await new Promise((r) => setTimeout(r, 20));
  }

  assert.ok(events.some((e) => e.type === "run_error"), "opaque 400 on tiny session should surface error directly");
  assert.equal(compactorCalls, 0, "must NOT trigger emergency compaction on tiny ~4K-token session");
});
