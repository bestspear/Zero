import { desktop, configure, button, send, shortcut, topStop, untilIdle } from "./helpers.mjs";
import assert from "node:assert/strict";
const model = process.env.ZERO_COMP_MODEL || "qwen3.8-flash";
await desktop(async ({ page: p }, restart) => {
  await configure(p, "http://127.0.0.1:8787/v1", model);
  await p.evaluate(() =>
    window.zeroDesktop.agent.updateConfig({ fullAccess: false, autoApprove: false, thinkingEnabled: false })
  );
  const change = async (size, tokens) => {
    await p.keyboard.press(shortcut + "+,");
    await button(p, "上下文与约束").click();
    const win = p.getByRole("spinbutton", { name: /默认上下文窗口大小/ });
    const trigger = p.getByRole("spinbutton", { name: /压缩触发大小/ });
    await win.fill(String(size));
    await win.press("Enter");
    await trigger.fill(String(tokens));
    await p.keyboard.press("Escape");
    await button(p, "上下文与约束").waitFor({ state: "hidden" });
    const cfg = await p.evaluate(() => window.zeroDesktop.agent.getConfig());
    assert.equal(cfg.contextWindowTokens, size);
    assert.equal(Math.round(cfg.contextWindowTokens * cfg.compactionThreshold), tokens);
  };
  await change(512000, 460800);
  await p.evaluate(() => {
    window.checks = [];
    window.zeroDesktop.agent.onEvent((e) => {
      if (e.type === "context_updated")
        window.checks.push({
          used: e.breakdown.totalTokens,
          source: e.breakdown.tokenSource,
          trigger: e.breakdown.compactionTriggerTokens,
          count: e.breakdown.compactionCount,
        });
      if (e.type === "tool_started" && e.name === "context_compact")
        window.checks.push({
          reason: e.input.reason,
          trigger: e.input.triggerTokens,
          used: e.input.beforeTokens,
        });
    });
  });
  await send(p, "请只输出 FIRST_OK。无需工具，不要列计划。");
  await topStop(p).waitFor();
  await untilIdle(p, 90000);
  const history = p.getByRole("region", { name: "对话记录" });
  await history.getByText("FIRST_OK", { exact: true }).last().waitFor();
  const initial = await p.evaluate(() => window.checks);
  assert.ok(
    initial.some((item) => item.source === "api"),
    "no API prompt measurement returned"
  );
  console.log(JSON.stringify(initial));
  assert.equal(initial.at(-1).trigger, 460800);
  assert.equal(initial.at(-1).count, 0);
  await p
    .locator("header")
    .getByTitle(/上下文占用.*460,?800/)
    .click();
  await p.getByText(/自动压缩触发.*460,?800/).waitFor();
  await p.getByRole("button", { name: /关闭右侧面板/ }).click();
  console.log("PASS", model, "512000 at 90%, no early compaction, exact header and trace threshold");
  // Trigger a real summary with a short prompt without sending a synthetic 460K-token job.
  const small = Math.max(1024, Math.min(7000, Math.floor(initial.at(-1).used * 0.8)));
  await change(8192, small);
  await send(p, "现在仅输出 SECOND_OK。不要使用任何工具。");
  await topStop(p).waitFor();
  await untilIdle(p, 100000);
  const all = await p.evaluate(() => window.checks);
  console.log(JSON.stringify(all.slice(initial.length)));
  assert.equal(all.filter((c) => c.reason === "configured_threshold").length, 1);
  assert.equal(all.at(-1).count, 1);
  await history.getByText("SECOND_OK", { exact: true }).last().waitFor();
  await change(512000, 460800);
  ({ page: p } = await restart());
  await p
    .locator("header")
    .getByTitle(/上下文占用.*460,?800/)
    .click();
  await p.getByText("已压缩 1 次", { exact: true }).waitFor();
  await p.getByText(/自动压缩触发.*460,?800/).waitFor();
  console.log(
    "PASS",
    model,
    "real summary after a lowered threshold and restored 460800 threshold on restart"
  );
});
