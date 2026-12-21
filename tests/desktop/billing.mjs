import assert from "node:assert/strict";
import { existsSync, mkdirSync, readFileSync, renameSync, rmdirSync } from "node:fs";
import { dirname, join } from "node:path";
import { button, configure, desktop, send, shortcut, untilIdle } from "./helpers.mjs";
import { eventually, withRelay } from "./relay.mjs";

await withRelay(async ({ url, script }) => {
  await desktop(async ({ app, page: p, workspace }, restart) => {
    await configure(p, url + "/v1", "fixture");
    script.push("ready");
    await send(p, "测试用量");
    await p.getByText("ready", { exact: true }).last().waitFor();
    await untilIdle(p);
    const open = async () => {
      await p.keyboard.press(shortcut + "+,");
      await button(p, "计费与流量").click();
      await button(p, "按模型 (1)").waitFor();
    };
    const snapshot = () => p.evaluate(() => window.zeroDesktop.agent.getUsageSnapshot());
    await open();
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

    const pattern = p.getByPlaceholder(/模型 ID \/ 前缀/);
    await pattern.fill("fixture");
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
    assert.equal(snap.byModel[0].pricing.source, "custom");
    assert.equal(snap.range, "all");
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
