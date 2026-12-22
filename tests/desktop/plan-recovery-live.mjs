import assert from "node:assert/strict";
import { writeFileSync } from "node:fs";
import { basename, join } from "node:path";
import { configure, desktop, send, composerStop, untilIdle } from "./helpers.mjs";

// Optional live check. The prompt supplies two known failures, but neither
// the replacement file name nor the result of reading it.
await desktop(async ({ page: p, workspace }) => {
  await configure(p, "http://127.0.0.1:8787/v1", "qwen3.8-flash");
  await p.getByTitle("执行权限与审批策略").click();
  await p.getByRole("button", { name: /手动审批/ }).last().click();
  writeFileSync(join(workspace, "index.txt"), "原纸质件和备份均已停用。请以本期登记处签章的 record-128.txt 为准。");
  writeFileSync(join(workspace, "record-128.txt"), "本期项目归档号 AC-7312。状态：签章核验通过。");
  await p.evaluate(() => {
    window.recoveryEvents = [];
    window.zeroDesktop.agent.onEvent(e => {
      if (e.type === "steps_updated") window.recoveryEvents.push({ steps: e.steps });
      if (e.type === "tool_started" && e.name === "fs") window.recoveryEvents.push({ path: e.input?.path });
    });
  });

  await send(p, "帮我核实本期归档号。上次已经确认两条路径失败了，原纸质件和备份都已停用。" +
    "请先用 plan.set 原样登记这两个 failed 步骤并注明原因，再根据目前项目中的 index.txt 自行接手解决，及时更新计划。" +
    "不要再去重试已经停用的路径。只允许使用 plan 和 fs.read。答复请只给出归档号和依据。");
  await composerStop(p).waitFor();
  await untilIdle(p, 135000);
  const events = await p.evaluate(() => window.recoveryEvents);
  const [session] = await p.evaluate(() => window.zeroDesktop.agent.listSessions());
  assert.ok(events.some(e => e.steps?.filter(s => s.status === "failed").length >= 2));
  assert.deepEqual(events.filter(e => e.path).map(e => basename(e.path)), ["index.txt", "record-128.txt"]);
  assert.ok(session.currentPlan.some(s => s.status === "done"));
  assert.ok(session.currentPlan.every(s => ["done", "skipped"].includes(s.status)));
  const history = p.getByRole("region", { name: "对话记录" });
  const answers = history.locator("[data-assistant-turn] .zero-markdown").filter({ hasText: "AC-7312" });
  assert.equal(await answers.count(), 1);
  assert.match(await answers.innerText(), /record-128/);
  assert.equal(await p.locator('[data-plan-dock], [data-plan-timeline], [data-tool="plan"]').count(), 0);
  if (process.env.ZERO_PLAN_SHOTS) {
    await p.screenshot({ path: join(process.env.ZERO_PLAN_SHOTS, "live-recovery.png"), scale: "css" });
  }
  console.log("PASS live Qwen replaces two failed routes, verifies the source and leaves one answer with no stale goals");
});
