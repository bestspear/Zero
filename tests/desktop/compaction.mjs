import assert from "node:assert/strict";
import { mkdirSync, readFileSync, rmdirSync } from "node:fs";
import { dirname, join } from "node:path";
import {
  button, configure, desktop, draft, finishStream, hoverDashboard, openContextTrace, send, shortcut, untilIdle,
} from "./helpers.mjs";
import { eventually, tools, withRelay } from "./relay.mjs";

function readFile(id) {
  const call = tools(["fs", { action: "read", path: "sample.txt" }]).tool_calls[0];
  return { tool_calls: [{ ...call, index: 0, id }] };
}

await withRelay(async ({ url, received, request, script }) => {
  await desktop(async ({ page: p, workspace }, restart) => {
    await configure(p, url + "/v1", "fixture");
    const config = () => p.evaluate(() => window.zeroDesktop.agent.getConfig());
    const open = () => p.keyboard.press(shortcut + "+,");
    const context = () => button(p, "上下文与约束").click();
    const openContext = async () => {
      await open();
      await context();
    };
    const close = async () => {
      await p.keyboard.press("Escape");
      await button(p, "上下文与约束").waitFor({ state: "hidden" });
    };
    const windowSize = () => p.getByRole("spinbutton", { name: /默认上下文窗口大小/ });
    const trigger = () => p.getByRole("spinbutton", { name: /压缩触发大小/ });
    const slider = () => p.getByRole("slider", { name: "自动压缩触发比例" });
    const capture = async (name) => {
      const dir = process.env.ZERO_COMPACTION_SHOTS;
      if (dir) await p.screenshot({ path: join(dir, name + ".png"), scale: "css" });
    };
    const budget = async (size, tokens) => {
      await eventually(
        async () => {
          const cfg = await config();
          return cfg.contextWindowTokens === size && Math.round(size * cfg.compactionThreshold) === tokens;
        },
        "Saved compaction settings did not match " + tokens + " / " + size
      );
    };
    const setTrigger = async (tokens) => {
      await openContext();
      await trigger().fill(String(tokens));
      await close();
      await budget(512_000, tokens);
    };
    const reply = async (text) => {
      await p.getByRole("region", { name: "对话记录" }).getByText(text, { exact: true }).waitFor();
      await untilIdle(p);
    };
    const expectSummary = (req) => assert.match(req.body.messages[0].content, /working-memory compactor/);
    const start = async (prompt, ...responses) => {
      const index = received.length + 1;
      script.push({ silent: true }, ...responses);
      await send(p, prompt);
      return request(index);
    };

    await openContext();
    await windowSize().fill("512000");
    await close();
    await budget(512_000, 399_360);
    await openContext();
    await slider().press("End");
    await close();
    await budget(512_000, 501_760);
    await setTrigger(309_876);
    console.log("PASS closing settings immediately commits the window, ratio and exact token input");

    await openContext();
    assert.equal(await trigger().inputValue(), "309876");
    // Tabbing through a stepped slider must not round a previously exact token value.
    await slider().focus();
    await slider().press("Tab");
    assert.equal(await trigger().inputValue(), "309876");
    await button(p, "保存设置").click();
    await close();
    await budget(512_000, 309_876);
    // Avoid thinking-parameter compatibility retries in the opaque HTTP error case below.
    await p.evaluate(() => window.zeroDesktop.agent.updateConfig({ thinkingEnabled: false }));
    ({ page: p } = await restart());
    await openContext();
    assert.equal(await windowSize().inputValue(), "512000");
    assert.equal(await trigger().inputValue(), "309876");
    await capture("settings");
    await close();
    await budget(512_000, 309_876);
    console.log("PASS fractional thresholds survive keyboard navigation, save and desktop restart");

    await p.evaluate(() => {
      window.compactions = [];
      window.compactionEvents = [];
      window.usage = [];
      window.zeroDesktop.agent.onEvent((event) => {
        if (event.type === "tool_started" && event.name === "context_compact") {
          window.compactions.push(event.input);
          window.compactionEvents.push({ id: event.toolCallId, summary: event.summary });
        }
        if (event.type === "tool_completed") {
          const entry = window.compactionEvents.find((e) => e.id === event.toolCallId);
          if (entry) entry.output = event.output;
        }
        if (event.type === "context_updated") window.usage.push(event.breakdown);
      });
    });
    const compactions = () => p.evaluate(() => window.compactions);
    const silent = { silent: true };
    const first = await start("压缩边界", silent, "summary", "SUMMARY_DONE");
    assert.equal(first.body.stream_options?.include_usage, true);
    finishStream(first, 210_000, readFile("step1"));
    const second = await request(2);
    assert.doesNotMatch(second.body.messages[0].content, /working-memory compactor/);
    assert.deepEqual(await compactions(), []);
    const measured = await p.evaluate(() =>
      window.usage.find((b) => b.tokenSource === "api" && b.totalTokens === 210_000)
    );
    assert.equal(measured?.contextWindowTokens, 512_000);
    assert.equal(measured?.compactionTriggerTokens, 309_876);
    await openContextTrace(p, 309_876);
    await p.getByText(/自动压缩触发.*309\.876K/).waitFor();
    await p.getByText(/210(?:\.\d{1,3})?K\s*\/\s*512K/).waitFor();
    await capture("below-trigger");
    finishStream(second, 309_876, readFile("step2"));
    expectSummary(await request(3));
    await reply("SUMMARY_DONE");
    const [compact] = await compactions();
    assert.equal((await compactions()).length, 1);
    assert.equal(compact.triggerTokens, 309_876);
    assert.equal(compact.contextWindowTokens, 512_000);
    assert.equal(compact.tokenSource, "api");
    assert.ok(compact.beforeTokens >= 309_876);
    const labels = await p.evaluate(() => window.compactionEvents[0]);
    assert.match(labels.summary, /309\.876K \/ 512K/);
    assert.match(labels.output, /^\d+(?:\.\d{1,3})?K -> \d+(?:\.\d{1,3})?K tokens/);
    await p.getByText("已压缩 1 次", { exact: true }).waitFor();
    await p.locator('main [data-tool="context_compact"] svg.lucide-layers').first().waitFor();
    await capture("compacted");
    await p.getByRole("button", { name: /关闭右侧面板/ }).click();
    console.log(
      "PASS streamed prompt usage above 200K stays intact and reaching the exact trigger compacts once"
    );

    await p.keyboard.press(shortcut + "+n");
    const liveIndex = received.length + 1;
    const live = await start("运行中调整阈值", silent, "updated summary", "LIVE_DONE");
    await setTrigger(420_000);
    finishStream(live, 350_000, readFile("live1"));
    const next = await request(liveIndex + 1);
    assert.doesNotMatch(next.body.messages[0].content, /working-memory compactor/);
    assert.equal((await compactions()).length, 1);
    await openContext();
    await trigger().fill("310000");
    await trigger().press("Enter");
    await close();
    await budget(512_000, 310_000);
    finishStream(next, 351_000, readFile("live2"));
    expectSummary(await request(liveIndex + 2));
    await reply("LIVE_DONE");
    assert.equal((await compactions()).length, 2);
    assert.equal((await compactions())[1].triggerTokens, 310_000);
    console.log("PASS raising and lowering the trigger while streaming applies at each next tool boundary");

    await p.keyboard.press(shortcut + "+n");
    const setup = await start("已使用较长上下文");
    finishStream(setup, 210_000, { content: "HISTORY_PRESENT" });
    await reply("HISTORY_PRESENT");
    const failedIndex = received.length;
    script.push({ error: "invalid request" });
    await send(p, "无具体原因的请求错误");
    await request(failedIndex + 1);
    await untilIdle(p);
    assert.equal((await compactions()).length, 2);
    assert.equal(received.length, failedIndex + 1);
    console.log("PASS an opaque HTTP 400 below the trigger does not cause emergency compaction");

    const overflowIndex = received.length;
    script.push({ error: "context_length_exceeded" }, "emergency summary", "OVERFLOW_RECOVERED");
    await send(p, "明确的上游长度限制");
    expectSummary(await request(overflowIndex + 2));
    await reply("OVERFLOW_RECOVERED");
    assert.equal((await compactions()).length, 3);
    assert.equal((await compactions())[2].reason, "upstream_context_overflow");
    console.log("PASS explicit upstream context overflow still recovers below the configured threshold");

    // Change the limit *during* summarization. The pending summary must neither
    // erase history nor postpone a real compaction at the new threshold.
    await p.keyboard.press(shortcut + "+n");
    await setTrigger(210_000);
    const history = await start("生成一条历史回复");
    finishStream(history, 120_000, { content: "KEEP_ORIGINAL_REPLY" });
    await reply("KEEP_ORIGINAL_REPLY");
    const changingIndex = received.length + 1;
    const changing = await start("压缩执行中调整设置", silent, silent, "FRESH_SUMMARY", "FRESH_DONE");
    finishStream(changing, 210_000, readFile("pending"));
    const staleSummary = await request(changingIndex + 1);
    expectSummary(staleSummary);
    assert.match(JSON.stringify(staleSummary.body.messages), /KEEP_ORIGINAL_REPLY/);
    await setTrigger(400_000);
    staleSummary.finish("OBSOLETE_SUMMARY");
    const preserved = await request(changingIndex + 2);
    const original = JSON.stringify(preserved.body.messages);
    assert.match(original, /KEEP_ORIGINAL_REPLY/);
    assert.doesNotMatch(original, /OBSOLETE_SUMMARY|Compacted Middle History/);
    const latest = await p.evaluate(() => window.usage.at(-1));
    assert.equal(latest.compactionCount, 0);
    assert.equal(latest.compactionTriggerTokens, 400_000);
    finishStream(preserved, 400_000, readFile("fresh"));
    expectSummary(await request(changingIndex + 3));
    await reply("FRESH_DONE");
    const compacted = JSON.stringify(received.at(-1).body.messages);
    assert.match(compacted, /Compacted Middle History #1/);
    assert.match(compacted, /FRESH_SUMMARY/);
    assert.doesNotMatch(compacted, /OBSOLETE_SUMMARY/);
    assert.equal((await compactions()).at(-1).triggerTokens, 400_000);
    console.log("PASS raising the limit while summarizing preserves history until the next valid trigger");

    await open();
    await button(p, "模型供应商").click();
    const manual = p.getByPlaceholder(/手动添加模型 ID/);
    await manual.fill("override");
    await p.getByPlaceholder("上下文(可选)").fill("200000");
    await manual.press("Enter");
    const row = p.getByText("override", { exact: true }).locator("../..");
    await button(row, "设为默认").click();
    await row.getByText("默认模型").waitFor();
    await close();
    await p.keyboard.press(shortcut + "+n");
    await p.getByText("override", { exact: true }).waitFor();
    await openContext();
    assert.equal(await trigger().inputValue(), String(Math.round((200_000 * 400_000) / 512_000)));
    await trigger().fill("160000");
    await trigger().press("Enter");
    await budget(512_000, 409_600);
    await close();
    const overridden = await start("单模型覆盖");
    assert.equal(overridden.body.model, "override");
    finishStream(overridden, 120_000, { content: "MODEL_LIMIT" });
    await reply("MODEL_LIMIT");
    const current = await p.evaluate(() => window.usage.at(-1));
    assert.equal(current.contextWindowTokens, 200_000);
    assert.equal(current.compactionTriggerTokens, 160_000);
    await openContext();
    await capture("model-override");
    await p.getByTitle("恢复跟随默认上下文大小").click();
    await eventually(
      async () => (await trigger().inputValue()) === "409600",
      "reset did not update trigger"
    );
    await button(p, "模型供应商").click();
    await button(p, "保存配置").click();
    await close();
    ({ page: p } = await restart());
    const restored = await config();
    const model = restored.providers[0].models.find((m) => m.id === "override");
    assert.ok(model);
    assert.equal(model.contextWindowTokens, undefined);
    assert.equal(restored.compactionThreshold, 0.8);
    const info = await p.evaluate(() => window.zeroDesktop.agent.getRuntimeInfo());
    assert.equal(info.contextWindowTokens, 512_000);
    const restoredDashboard = await hoverDashboard(p, 409_600);
    await draft(p).hover();
    await restoredDashboard.waitFor({ state: "hidden" });
    console.log(
      "PASS effective model window drives exact token input and reset survives provider save and restart"
    );

    // Block only the disposable profile's atomic temporary write. The renderer
    // and the live engine must both retain the last committed settings.
    const configFile = join(dirname(workspace), "Zero", "zero-agent-data", "agent-config.json");
    const before = readFileSync(configFile, "utf8");
    const temporary = configFile + ".tmp";
    await openContext();
    mkdirSync(temporary);
    try {
      await trigger().fill("393287");
      await p.keyboard.press("Escape");
      await p.getByText(/设置保存失败/).waitFor();
      assert.equal(await trigger().inputValue(), "409600");
      assert.equal((await config()).compactionThreshold, 0.8);
      assert.equal(readFileSync(configFile, "utf8"), before);
      await capture("save-error");
    } finally {
      rmdirSync(temporary);
    }
    await button(p, "重试保存").click();
    await budget(512_000, 393_287);
    await p.getByText(/设置保存失败/).waitFor({ state: "hidden" });
    await close();
    ({ page: p } = await restart());
    await budget(512_000, 393_287);
    await openContext();
    assert.equal(await trigger().inputValue(), "393287");
    console.log(
      "PASS a failed settings write leaves the runtime and disk intact, then retries across restart"
    );
  });
});
