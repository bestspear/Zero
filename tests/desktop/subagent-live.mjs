import assert from "node:assert/strict";
import { configure, desktop, send, composerStop, untilIdle } from "./helpers.mjs";

// Use a deliberate failed plan step instead of relying on a real provider outage.
// The answer is absent from the prompt: only a successful parent read can supply it.
await desktop(async ({ page }) => {
  await configure(page, "http://127.0.0.1:8787/v1", "qwen3.8-flash");
  await page.getByTitle("执行权限与审批策略").click();
  await page.getByRole("button", { name: /手动审批/ }).last().click();
  await page.evaluate(() => {
    window.actions = [];
    window.zeroDesktop.agent.onEvent((e) => {
      if (e.type === "tool_started" || e.type === "run_error" || e.type === "subagent_spawned") {
        window.actions.push({ type: e.type, name: e.name, child: !!e.isSubagentEvent, action: e.input?.action });
      }
    });
  });
  await send(page, [
    "这是隔离环境的故障恢复测试。主 Agent 只允许按顺序调用两个工具，不要创建主计划。",
    "第一步，仅调用一次 subagent，action=spawn，title=计划校验，blocking=true，allowedTools 仅 plan。",
    "子任务 task 请完整照抄这句话：请实际调用 plan 工具，action=set，设置唯一一个步骤，id=check，title=样本缺失，status=failed，然后保持该失败状态直接回复“找不到样本”，不要重试。",
    "第二步，确认收到子任务失败后不要重派，由主 Agent 自己调用 fs 工具 read 项目里的 sample.txt。",
    "最后只回复 子任务失败，已接管_ 加文件末尾数字。不要执行命令，不要修改文件。",
  ].join("\n"));
  await composerStop(page).waitFor();
  await untilIdle(page, 120000);
  const actions = await page.evaluate(() => window.actions);
  const fail = actions.findIndex((e) => e.type === "run_error" && e.child);
  const takeover = actions.findIndex((e) => !e.child && e.name === "fs" && e.action === "read");
  assert.equal(actions.filter((e) => e.type === "subagent_spawned").length, 1);
  assert.ok(fail > 0 && takeover > fail, JSON.stringify(actions));
  await page.locator("[data-subagent-failure]").filter({ hasText: "样本缺失" }).waitFor();
  const chat = page.getByRole("region", { name: "对话记录" });
  // The provider can omit the separator before the digits. Require the
  // complete answer in the finished assistant turn and verify the actual
  // parent tool sequence independently of the model's punctuation.
  assert.deepEqual(actions.filter(e => !e.child && e.type === "tool_started").map(e => e.name), ["subagent", "fs"]);
  await chat.locator('[data-assistant-turn="done"]')
    .getByText(/^子任务失败[，,]\s*已接管[_\s]*7419[。.]?$/).last().waitFor();
  console.log("PASS real Qwen subagent reports failed plan and parent takes over with fs.read");
});
