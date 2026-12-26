import assert from "node:assert/strict";
import { existsSync, mkdirSync, readFileSync, renameSync, rmdirSync } from "node:fs";
import { dirname, join } from "node:path";
import {
  button, composerStop, configure, dashboardButton, desktop, draft, finishStream, hoverDashboard, send, shortcut, untilIdle,
} from "./helpers.mjs";
import { eventually, tools, withRelay } from "./relay.mjs";

await withRelay(async ({ url, script, request, received }) => {
  await desktop(async ({ page: p }, restart) => {
    await configure(p, url + "/v1", "fixture");
    const toggle = dashboardButton(p);
    const panel = await hoverDashboard(p);
    const hidden = async () => {
      await panel.waitFor({ state: "hidden" });
      assert.equal(await toggle.getAttribute("aria-expanded"), "false");
      assert.equal(await toggle.getAttribute("aria-pressed"), "false");
    };
    const loop = async (round) => {
      await panel.filter({ hasText: /Agent Loop/ }).waitFor();
      await panel.filter({ hasText: round }).waitFor();
    };
    assert.equal(await toggle.getAttribute("aria-expanded"), "true");
    assert.equal(await toggle.getAttribute("aria-pressed"), "false");
    assert.doesNotMatch(await panel.innerText(), /第\s*\d+\s*轮/);
    const loopValue = "dt:has-text('Agent Loop') + dd";
    assert.equal(await panel.locator(loopValue).innerText(), "0 轮");
    await draft(p).hover();
    await hidden();
    await toggle.press("Enter");
    await panel.waitFor();
    assert.equal(await toggle.getAttribute("aria-pressed"), "true");
    await p.keyboard.press("Tab");
    assert.ok(await button(panel, "上下文详情").evaluate((el) => el === document.activeElement));
    await p.keyboard.press("Escape");
    await hidden();
    assert.ok(await toggle.evaluate((el) => el === document.activeElement));
    console.log("PASS session dashboard opens on hover, closes on mouse leave and supports Enter and Escape");

    await p.evaluate(() => {
      window.zeroDesktop.agent.onEvent((event) => {
        if (event.type === "context_updated") window.lastContext = event.breakdown;
      });
    });
    // Hold each request until the dashboard has rendered that iteration.
    script.push({ silent: true }, { silent: true });
    await send(p, "仪表盘联调");
    const first = await request(1);
    await composerStop(p).waitFor();
    await hoverDashboard(p);
    await loop(/第\s*1\s*轮/);
    await toggle.click();
    assert.equal(await toggle.getAttribute("aria-pressed"), "true");
    await draft(p).hover();
    const [read] = tools(["fs", { action: "read", path: "sample.txt" }]).tool_calls;
    finishStream(first, 21_000, { tool_calls: [{ ...read, index: 0 }] });
    const second = await request(2);
    assert.match(second.body.messages.filter((m) => m.role === "tool").at(-1).content, /Local test token 7419/);
    await loop(/第\s*2\s*轮/);
    assert.doesNotMatch(await panel.innerText(), /上次\s*·\s*第/);
    const context = await p.evaluate(() => window.lastContext);
    assert.ok(context.compactionTriggerTokens > context.totalTokens);
    const exactUsage = `${context.totalTokens.toLocaleString("en-US")} / ${context.contextWindowTokens.toLocaleString("en-US")} tokens`;
    const contextValue = panel.getByTitle(exactUsage, { exact: true });
    const display = [context.totalTokens, context.contextWindowTokens]
      .map((n) => n / 1_000 + "K").join(" / ");
    assert.ok((await contextValue.innerText()).startsWith(display));
    await panel.getByText("0.021024M", { exact: true }).waitFor();
    await panel.getByText("未设置单价", { exact: true }).waitFor();
    await draft(p).click();
    await hidden();
    assert.equal(second.closed, false);
    console.log("PASS pinned dashboard updates during a real tool iteration and an outside click keeps the run active");

    await p.reload();
    await composerStop(p).waitFor();
    await hoverDashboard(p, context.compactionTriggerTokens);
    await loop(/第\s*2\s*轮/);
    await contextValue.waitFor();
    assert.equal(received.length, 2);
    finishStream(second, 21_250, { content: "仪表盘联调完成" });
    await p.getByRole("region", { name: "对话记录" }).getByText("仪表盘联调完成", { exact: true }).waitFor();
    await untilIdle(p);
    await hoverDashboard(p);
    await loop(/上次\s*·\s*第\s*2\s*轮/);
    await panel.getByText("0.042298M", { exact: true }).waitFor();
    await panel.getByText(/^2 次 · /).waitFor();
    await button(panel, "计费与流量").click();
    await panel.waitFor({ state: "hidden" });
    await button(p, "调用明细 (2)").waitFor();
    await p.keyboard.press("Escape");
    await button(p, "调用明细 (2)").waitFor({ state: "hidden" });
    console.log("PASS dashboard restores the running iteration and context after reload, then links to both billed calls");

    await p.keyboard.press(shortcut + "+n");
    await hoverDashboard(p);
    assert.equal(await panel.getByTitle("0 tokens", { exact: true }).innerText(), "0.00M");
    assert.doesNotMatch(await panel.innerText(), /第\s*\d+\s*轮/);
    await p.locator("aside").first().getByText("仪表盘联调", { exact: true }).click();
    await hoverDashboard(p);
    await loop(/上次\s*·\s*第\s*2\s*轮/);
    await panel.getByText("0.042298M", { exact: true }).waitFor();
    await p.getByTitle("Switch to English").click();
    await button(p.locator("header"), "Session dashboard").hover();
    const english = p.getByRole("region", { name: "Session dashboard" });
    await english.filter({ hasText: /Last run · Round 2/ }).waitFor();
    await button(english, "Context details").waitFor();
    await button(english, "Usage & billing").waitFor();
    ({ page: p } = await restart());
    await button(p.locator("header"), "Session dashboard").hover();
    const restored = p.getByRole("region", { name: "Session dashboard" });
    await restored.getByText("0.042298M", { exact: true }).waitFor();
    assert.equal(await restored.locator(loopValue).innerText(), "0 rounds");
    assert.equal(received.length, 2);
    script.push({ silent: true });
    await send(p, "重启后继续");
    const next = await request(3);
    await button(p.locator("header"), "Session dashboard").hover();
    await restored.locator(loopValue).filter({ hasText: /^Round 1$/ }).waitFor();
    finishStream(next, 21_500, { content: "继续完成" });
    await untilIdle(p);
    console.log("PASS restart clears the loop counter, preserves cumulative usage and starts the next turn at round 1");
  });
});

await withRelay(async ({ url, script, request }) => {
  await desktop(async ({ app, page: p, workspace }, restart) => {
    await configure(p, url + "/v1", "fixture");
    script.push({ silent: true });
    await send(p, "测试用量");
    finishStream(await request(1), 10_000, { content: "ready" });
    await p.getByText("ready", { exact: true }).last().waitFor();
    await untilIdle(p);
    const open = async () => {
      await p.keyboard.press(shortcut + "+,");
      await button(p, "计费与流量").click();
      await button(p, "按模型 (1)").waitFor();
    };
    const snapshot = () => p.evaluate(() => window.zeroDesktop.agent.getUsageSnapshot());
    await open();
    const unpriced = await snapshot();
    assert.equal(unpriced.summary.unpricedRequests, 1);
    assert.equal(unpriced.summary.costUsd, 0);
    await p.getByRole("cell", { name: "未设置单价", exact: true }).waitFor();
    await button(p, "设置单价").click();
    const pattern = p.getByPlaceholder(/模型 ID \/ 前缀/);
    assert.equal(await pattern.inputValue(), "fixture");
    assert.equal(await p.getByPlaceholder("输入 $/1M").inputValue(), "");
    assert.equal(await p.getByPlaceholder("输出 $/1M").inputValue(), "");
    for (const [name, range] of [["今日", "today"], ["近 7 天", "7d"], ["近 30 天", "30d"], ["全部", "all"]]) {
      await button(p, name).click();
      await eventually(async () => (await snapshot()).range === range, name);
    }
    await button(p, "调用明细 (1)").click();
    await p.getByRole("cell", { name: "fixture" }).waitFor();
    await button(p, "计费单价与预算").click();
    await button(p, "$ USD").click();
    const rate = () => p.getByLabel("USD → CNY");
    const daily = () => p.getByLabel("每日预算");
    const monthly = () => p.getByLabel("每月预算");
    await rate().fill("7.5");
    await daily().fill("2.5");
    await monthly().fill("20");
    await button(p, "保存预算").click();
    await button(p, "已保存").waitFor();
    const saved = (await snapshot()).billing;
    assert.equal(saved.dailyBudgetUsd, 2.5);
    assert.equal(saved.monthlyBudgetUsd, 20);
    await daily().fill("-1");
    await button(p, "保存预算").click();
    await p.getByRole("alert").filter({ hasText: /预算须/ }).waitFor();
    await rate().fill("0");
    await button(p, "保存预算").click();
    await p.getByRole("alert").filter({ hasText: /汇率/ }).waitFor();
    assert.deepEqual((await snapshot()).billing, saved);
    await button(p, "¥ CNY").click();
    await eventually(async () => await daily().inputValue() === "18.75", "converted budget");
    console.log("PASS usage ranges, ledger and currency conversion, invalid budgets and rates preserve previous values");

    await p.getByPlaceholder("输入 $/1M").fill("-1");
    await button(p, "保存").click();
    await p.getByRole("alert").filter({ hasText: /不能为负/ }).waitFor();
    assert.deepEqual((await snapshot()).billing.customPricing, []);
    await p.getByPlaceholder("输入 $/1M").fill("1000");
    await p.getByPlaceholder("输出 $/1M").fill("20");
    await button(p, "保存").click();
    await p.getByTitle("删除自定义单价").waitFor();
    const snap = await snapshot();
    assert.ok(snap.summary.costUsd > 0);
    assert.equal(snap.summary.costUsd, 10.00048);
    assert.equal(snap.summary.unpricedRequests, 0);
    assert.equal(snap.byModel[0].pricing.source, "custom");
    assert.equal(snap.range, "all");
    await p.keyboard.press("Escape");
    const dashboard = await hoverDashboard(p);
    await dashboard.getByText("¥75.00", { exact: true }).waitFor();
    assert.equal(await dashboard.getByText("未设置单价", { exact: true }).count(), 0);
    await open();
    await button(p, "计费单价与预算").click();
    console.log("PASS model pricing rejects bad input and reprices previous requests");

    // Intercept the native save location for each actual Electron download.
    for (const format of ["JSON", "CSV"]) {
      const output = join(workspace, "report." + format.toLowerCase());
      await app.evaluate(({ session }, file) => {
        session.defaultSession.once("will-download", (_event, item) => item.setSavePath(file));
      }, output);
      await button(p, format).click();
      await eventually(() => existsSync(output) && readFileSync(output).byteLength > 100, format + " export");
      const data = readFileSync(output, "utf8");
      if (format === "JSON") {
        const report = JSON.parse(data);
        assert.equal(report.range, "all");
        assert.equal(report.summary.costUsd, snap.summary.costUsd);
        assert.equal(report.recentRecords[0].model, "fixture");
      } else {
        assert.match(data, /测试用量/);
        assert.match(data, /fixture/);
      }
    }
    console.log("PASS actual CSV and JSON downloads contain the selected model, conversation and recalculated usage");

    const ledger = join(dirname(workspace), "Zero", "zero-agent-data", "usage-ledger.json");
    renameSync(ledger, ledger + ".bak");
    mkdirSync(ledger);
    try {
      await daily().fill("50");
      await button(p, "保存预算").click();
      await p.getByRole("alert").filter({ hasText: /保存失败/ }).waitFor();
      assert.deepEqual((await snapshot()).billing, snap.billing);
      await p.getByTitle("清空统计记录").click();
      await button(p, "确认清空").click();
      await button(p, "确认清空").waitFor();
      assert.equal((await snapshot()).summary.requests, 1);
    } finally {
      rmdirSync(ledger);
      renameSync(ledger + ".bak", ledger);
    }
    await button(p, "取消").click();
    await button(p, "保存预算").click();
    await button(p, "已保存").waitFor();
    ({ page: p } = await restart());
    await open();
    await button(p, "计费单价与预算").click();
    assert.equal(await daily().inputValue(), "50");
    await p.getByTitle("删除自定义单价").click();
    await eventually(async () => (await snapshot()).summary.costUsd === 0, "pricing rule removal");
    await p.getByTitle("清空统计记录").click();
    await button(p, "确认清空").click();
    await button(p, "按模型 (0)").waitFor();
    await p.keyboard.press("Escape");
    await p.getByText("ready", { exact: true }).last().waitFor();
    console.log("PASS storage errors roll back edits and clear, retry persists, clearing usage retains chat history");
  });
});
