import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { createServer } from "node:http";
import { createRequire } from "node:module";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { after, test } from "node:test";
import { setTimeout as delay } from "node:timers/promises";
import { build } from "esbuild";

const bundleDir = mkdtempSync(join(tmpdir(), "zero-usage-test-"));
const outfile = join(bundleDir, "usage.cjs");
after(() => rmSync(bundleDir, { recursive: true, force: true }));

await build({
  stdin: {
    contents: `
      export * from "./usageStore.ts";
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
  UsageStore,
  app,
  computeRecordCostUsd,
  resolveModelPricing,
} = createRequire(import.meta.url)(outfile);

async function until(check, message, timeout = 3000) {
  const end = Date.now() + timeout;
  while (!check()) {
    if (Date.now() > end) assert.fail(message);
    await delay(10);
  }
}

test("pricing engine computes cached/uncached/output costs, supports local Ollama free and dynamic custom overrides", () => {
  const gpt4o = resolveModelPricing("openai", "openai/gpt-4o-2024-11-20");
  assert.equal(gpt4o.source, "builtin");
  assert.equal(gpt4o.inputPerMillionUsd, 2.5);
  assert.equal(gpt4o.cachedInputPerMillionUsd, 1.25);
  assert.equal(gpt4o.outputPerMillionUsd, 10.0);

  // 1M total prompt (500k cached + 500k uncached) + 100k output
  const cost = computeRecordCostUsd(
    { promptTokens: 1_000_000, cachedPromptTokens: 500_000, completionTokens: 100_000 },
    gpt4o
  );
  // 0.5 * 2.5 + 0.5 * 1.25 + 0.1 * 10 = 1.25 + 0.625 + 1.0 = 2.875
  assert.equal(cost, 2.875);

  const ollama = resolveModelPricing("ollama", "qwen3:32b");
  assert.equal(ollama.source, "local_free");
  assert.equal(computeRecordCostUsd({ promptTokens: 100_000, cachedPromptTokens: 0, completionTokens: 50_000 }, ollama), 0);

  const custom = resolveModelPricing("openai", "my-private-model-v2", [
    { modelPattern: "my-private-model", inputPerMillionUsd: 0.8, cachedInputPerMillionUsd: 0.2, outputPerMillionUsd: 3.2 },
  ]);
  assert.equal(custom.source, "custom");
  assert.equal(custom.inputPerMillionUsd, 0.8);
  assert.equal(custom.cachedInputPerMillionUsd, 0.2);
  assert.equal(custom.outputPerMillionUsd, 3.2);
});

test("exact custom pricing for a provider-qualified model wins over a longer substring", () => {
  const pricing = resolveModelPricing("openai", "gateway/deepseek-flash", [
    { modelPattern: "gateway/deepseek-fl", inputPerMillionUsd: 5, outputPerMillionUsd: 10 },
    { modelPattern: "deepseek-flash", inputPerMillionUsd: 2, outputPerMillionUsd: 4 },
  ]);

  assert.equal(pricing.source, "custom");
  assert.equal(pricing.inputPerMillionUsd, 2);
  assert.equal(pricing.outputPerMillionUsd, 4);
});

test("unpriced calls are counted separately until custom rates reprice the ledger", (t) => {
  const dir = mkdtempSync(join(tmpdir(), "zero-unpriced-usage-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const store = new UsageStore(dir);
  const now = new Date(2025, 5, 10, 12).getTime();
  const call = {
    conversationId: "session",
    sessionId: "session",
    role: "primary",
    provider: "openai",
    promptTokens: 100_000,
    cachedPromptTokens: 20_000,
    completionTokens: 10_000,
    status: "ok",
    timestamp: now,
  };

  store.upsertModelPricing({
    modelPattern: "rated-model",
    inputPerMillionUsd: 1,
    cachedInputPerMillionUsd: 0.5,
    outputPerMillionUsd: 2,
  });
  store.record({ ...call, model: "rated-model" });
  store.record({ ...call, provider: "ollama", model: "local-model" });
  const unpriced = store.record({ ...call, model: "deepseek-flash" });

  const buckets = (snapshot) => [
    snapshot.summary,
    snapshot.todaySummary,
    snapshot.monthSummary,
    snapshot.byRole.primary,
    snapshot.byConversation[0],
    snapshot.sessionTotals.session,
    snapshot.dailySeries.at(-1),
  ];
  const before = store.getSnapshot("all", now);
  for (const bucket of buckets(before)) {
    assert.equal(bucket.requests, 3);
    assert.equal(bucket.unpricedRequests, 1);
    assert.equal(bucket.costUsd, 0.11);
  }
  const model = before.byModel.find((row) => row.model === "deepseek-flash");
  assert.equal(model.pricing.source, "unknown");
  assert.equal(model.unpricedRequests, 1);
  const local = before.byModel.find((row) => row.model === "local-model");
  assert.equal(local.pricing.source, "local_free");
  assert.equal(local.unpricedRequests, 0);
  assert.equal(local.costUsd, 0);

  const [header, ...rows] = store.exportReport("csv", "all").split("\n").map((line) => line.split(","));
  const row = rows.find((cells) => cells[header.indexOf("id")] === unpriced.id);
  assert.equal(row[header.indexOf("costUsd")], "");
  assert.equal(row[header.indexOf("costCny")], "");
  assert.equal(row[header.indexOf("pricingSource")], "unknown");

  store.upsertModelPricing({
    modelPattern: "deepseek-flash",
    inputPerMillionUsd: 2,
    cachedInputPerMillionUsd: 1,
    outputPerMillionUsd: 5,
  });
  const repriced = new UsageStore(dir).getSnapshot("all", now);
  for (const bucket of buckets(repriced)) {
    assert.equal(bucket.requests, 3);
    assert.equal(bucket.unpricedRequests, 0);
    assert.equal(bucket.costUsd, 0.34);
  }
  const record = repriced.recentRecords.find((call) => call.id === unpriced.id);
  assert.equal(record.pricingSource, "custom");
  assert.equal(record.costUsd, 0.23);
});

test("UsageStore persists across reload, filters ranges, recalculates custom pricing, and exports CSV/JSON", () => {
  const dir = mkdtempSync(join(tmpdir(), "zero-usage-store-"));
  try {
    const store = new UsageStore(dir);
    const now = Date.now();
    const tenDaysAgo = now - 10 * 24 * 60 * 60 * 1000;

    store.record({
      conversationId: "conv-a",
      sessionId: "conv-a",
      sessionTitle: "Refactor Auth",
      role: "primary",
      providerId: "p1",
      providerName: "DeepSeek",
      provider: "openai",
      model: "deepseek-chat",
      promptTokens: 20_000,
      cachedPromptTokens: 10_000,
      completionTokens: 2_000,
      requestBytes: 12_000,
      responseBytes: 4_500,
      latencyMs: 850,
      retryCount: 1,
      status: "ok",
      timestamp: now,
    });
    store.record({
      conversationId: "conv-b",
      sessionId: "conv-b",
      sessionTitle: "Legacy Audit",
      role: "primary",
      providerId: "p2",
      providerName: "Custom Relay",
      provider: "openai",
      model: "acme-custom-1",
      promptTokens: 100_000,
      cachedPromptTokens: 0,
      completionTokens: 10_000,
      requestBytes: 40_000,
      responseBytes: 8_000,
      latencyMs: 1200,
      status: "ok",
      timestamp: tenDaysAgo,
    });

    store.updateBillingSettings({ currency: "USD", usdToCnyRate: 7.2, monthlyBudgetUsd: 50, dailyBudgetUsd: 5 });
    // Before custom pricing, acme-custom-1 is unpriced ($0)
    const before = store.getSnapshot("all", now);
    assert.equal(before.byModel.find((m) => m.model === "acme-custom-1").costUsd, 0);
    assert.equal(before.dailySeries.length, 14);
    assert.equal(before.todaySummary.requests, 1);
    assert.equal(store.getSnapshot("7d", now).summary.requests, 1);
    assert.equal(store.getSnapshot("30d", now).summary.requests, 2);

    // Add custom pricing and verify immediate recalculation
    store.upsertModelPricing({
      modelPattern: "acme-custom-1",
      inputPerMillionUsd: 2.0,
      outputPerMillionUsd: 10.0,
    });
    store.flushSync();

    const reloaded = new UsageStore(dir);
    const snap = reloaded.getSnapshot("all", now);
    assert.equal(snap.billing.currency, "USD");
    assert.equal(snap.billing.monthlyBudgetUsd, 50);
    const acmeRow = snap.byModel.find((m) => m.model === "acme-custom-1");
    // 0.1M * 2 + 0.01M * 10 = 0.2 + 0.1 = 0.3 USD
    assert.equal(acmeRow.costUsd, 0.3);
    assert.equal(acmeRow.pricing.source, "custom");

    const csv = reloaded.exportReport("csv", "all");
    assert.match(csv, /timestamp,id,conversationId/);
    assert.match(csv, /deepseek-chat/);
    assert.match(csv, /acme-custom-1/);

    const json = JSON.parse(reloaded.exportReport("json", "all"));
    assert.equal(json.summary.requests, 2);
    assert.equal(json.summary.totalBytes, 64_500);

    // Clear one conversation and verify the other stays intact
    reloaded.clear("conv-a");
    assert.equal(reloaded.getSnapshot("all", now).summary.requests, 1);
    reloaded.clear();
    assert.equal(reloaded.getSnapshot("all", now).summary.requests, 0);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("AgentBridge tracks real primary, subagent, and compaction tokens, cached hits, traffic bytes, and pushes usage updates", async (t) => {
  const dir = mkdtempSync(join(tmpdir(), "zero-usage-bridge-"));
  const usageUpdates = [];
  let mainTurn = 0;

  const server = createServer(async (req, res) => {
    let raw = "";
    for await (const chunk of req) raw += chunk;
    const payload = JSON.parse(raw);
    const sys = String(payload.messages?.[0]?.content || "");
    res.writeHead(200, { "Content-Type": "application/json" });

    if (sys.includes("scoped Zero subagent")) {
      // Omit usage on subagent to verify fallback estimation works seamlessly!
      res.end(
        JSON.stringify({
          choices: [{ message: { content: "Subagent verified findings with fallback estimation" } }],
        })
      );
      return;
    }

    if (sys.includes("working-memory compactor")) {
      res.end(
        JSON.stringify({
          choices: [{ message: { content: "- compacted working facts" } }],
          usage: { prompt_tokens: 500, completion_tokens: 80, total_tokens: 580 },
        })
      );
      return;
    }

    mainTurn += 1;
    if (mainTurn === 1) {
      res.end(
        JSON.stringify({
          choices: [
            {
              message: {
                content: "",
                tool_calls: [
                  {
                    id: "tc-sub",
                    type: "function",
                    function: {
                      name: "subagent",
                      arguments: JSON.stringify({
                        action: "spawn",
                        title: "Sub Billing Check",
                        task: "verify billing rollup",
                        blocking: true,
                      }),
                    },
                  },
                ],
              },
            },
          ],
          usage: {
            prompt_tokens: 1000,
            completion_tokens: 200,
            total_tokens: 1200,
            prompt_tokens_details: { cached_tokens: 600 },
          },
        })
      );
      return;
    }

    res.end(
      JSON.stringify({
        choices: [{ message: { content: "All billing checks completed" } }],
        usage: {
          prompt_tokens: 1500,
          completion_tokens: 300,
          total_tokens: 1800,
          prompt_cache_hit_tokens: 1000,
        },
      })
    );
  });
  await new Promise((done) => server.listen(0, "127.0.0.1", done));

  app.getPath = () => dir;
  const bridge = new AgentBridge(
    {
      isDestroyed: () => false,
      webContents: {
        on() {},
        send(channel, data) {
          if (channel === "agent://usage-changed") usageUpdates.push(data);
        },
      },
    },
    {}
  );
  bridge.upsertProvider({
    id: "openai-mock",
    name: "OpenAI Mock",
    protocol: "openai",
    enabled: true,
    baseUrl: `http://127.0.0.1:${server.address().port}/v1`,
    apiKey: "test",
    models: [{ id: "gpt-4o", name: "GPT-4o", enabled: true }],
  });
  bridge.updateConfig({ autoApprove: true, fullAccess: false, thinkingEnabled: false });

  t.after(async () => {
    bridge.dispose();
    server.closeAllConnections();
    await new Promise((done) => server.close(done));
    await delay(10);
    rmSync(dir, { recursive: true, force: true });
  });

  bridge.startRun({
    conversationId: "main-billing",
    runId: "r-bill-1",
    prompt: "Check billing and traffic metrics",
    mode: "auto",
    workspacePath: dir,
  });
  await until(() => bridge.listActiveRuns().length === 0 && mainTurn === 2, "primary + subagent run did not finish");

  // Also trigger manual compaction and confirm it records under role="compaction"
  await bridge.compactSession("main-billing");

  const snap = bridge.getUsageSnapshot("all");
  assert.equal(snap.summary.requests, 4); // 2 primary + 1 subagent + 1 compaction
  assert.equal(snap.byRole.primary.requests, 2);
  assert.equal(snap.byRole.subagent.requests, 1);
  assert.equal(snap.byRole.compaction.requests, 1);

  // Exact API prompt/cached/completion tokens on primary turns + estimated subagent + compaction
  assert.equal(snap.byRole.primary.promptTokens, 2500);
  assert.equal(snap.byRole.primary.cachedPromptTokens, 1600);
  assert.equal(snap.byRole.primary.completionTokens, 500);
  assert.ok(snap.byRole.subagent.promptTokens > 0);
  assert.ok(snap.byRole.subagent.completionTokens > 0);
  assert.equal(snap.byRole.compaction.promptTokens, 500);
  assert.equal(snap.byRole.compaction.completionTokens, 80);

  // Real wire traffic bytes recorded for every call
  assert.ok(snap.summary.requestBytes > 0);
  assert.ok(snap.summary.responseBytes > 0);
  assert.equal(snap.summary.totalBytes, snap.summary.requestBytes + snap.summary.responseBytes);
  assert.ok(snap.summary.costUsd > 0);

  // Subagent & compaction rolled up under root conversationId "main-billing"
  assert.equal(snap.byConversation.length, 1);
  assert.equal(snap.byConversation[0].conversationId, "main-billing");
  assert.equal(snap.byConversation[0].primaryRequests, 2);
  assert.equal(snap.byConversation[0].subagentRequests, 1);
  assert.equal(snap.byConversation[0].compactionRequests, 1);
  assert.equal(snap.sessionTotals["main-billing"].requests, 4);

  // Live IPC updates were pushed on every call
  assert.ok(usageUpdates.length >= 4);
});

test("prompt token totals already include both cache reads and writes", () => {
  const pricing = { inputPerMillionUsd: 10, cachedInputPerMillionUsd: 1, outputPerMillionUsd: 20 };
  const cost = computeRecordCostUsd({
    promptTokens: 1_000_000, cachedPromptTokens: 300_000, cacheWriteTokens: 500_000, completionTokens: 100_000
  }, pricing);
  // 0.2M direct, 0.3M read, 0.5M write and 0.1M output
  assert.equal(cost, 2 + 0.3 + 6.25 + 2);
});

test("exports retain details beyond 60 rows and follow the selected date and price", () => {
  const dir = mkdtempSync(join(tmpdir(), "zero-usage-report-"));
  try {
    const store = new UsageStore(dir);
    for (let i = 0; i < 82; i++) {
      store.record({
        conversationId: "conversation", sessionId: "conversation", role: "primary",
        provider: "openai", model: "custom-test", promptTokens: 100_000, cachedPromptTokens: 0,
        completionTokens: 0, requestBytes: 1, responseBytes: 1, latencyMs: 5, status: "ok",
        timestamp: Date.now() - (i === 0 ? 45 * 86400000 : 0),
      });
    }
    store.upsertModelPricing({ modelPattern: "custom-test", inputPerMillionUsd: 1, outputPerMillionUsd: 0 });
    assert.equal(store.getSnapshot("7d").recentRecords.length, 60);
    for (const [range, count] of [["7d", 81], ["all", 82]]) {
      const json = JSON.parse(store.exportReport("json", range));
      assert.equal(json.recentRecords.length, count);
      assert.equal(json.summary.requests, count);
      assert.equal(new Set(json.recentRecords.map(rec => rec.id)).size, count);
      assert.ok(json.recentRecords.every(rec => rec.costUsd === 0.1 && rec.pricingSource === "custom"));
      assert.equal(store.exportReport("csv", range).split("\n").length, count + 1);
    }
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("local day filters and 14-day charts span daylight saving changes without gaps", () => {
  const savedTZ = process.env.TZ;
  const dir = mkdtempSync(join(tmpdir(), "zero-usage-range-"));
  try {
    process.env.TZ = "America/New_York";
    const store = new UsageStore(dir);
    for (const month of [2, 10]) {
      const now = new Date(2025, month, month === 2 ? 12 : 5, 14);
      const firstDay = new Date(now);
      firstDay.setDate(firstDay.getDate() - 6);
      firstDay.setHours(0, 0, 0, 0);
      for (const offset of [-1, 0]) {
        store.record({
          conversationId: "calendar", sessionId: "calendar", role: "primary", provider: "openai", model: "test",
          promptTokens: 10, completionTokens: 1, requestBytes: 1, responseBytes: 1, latencyMs: 1,
          timestamp: firstDay.getTime() + offset, status: "ok",
        });
      }
      const snap = store.getSnapshot("7d", now.getTime());
      assert.equal(snap.summary.requests, 1);
      assert.equal(new Set(snap.dailySeries.map(p => p.date)).size, 14);
      assert.equal(snap.dailySeries.at(-7).requests, 1);
      assert.equal(snap.dailySeries.at(-8).requests, 1);
    }
    store.flushSync();
  } finally {
    if (savedTZ === undefined) delete process.env.TZ;
    else process.env.TZ = savedTZ;
    rmSync(dir, { recursive: true, force: true });
  }
});
