import assert from "node:assert/strict";
import { writeFileSync } from "node:fs";
import { basename, join } from "node:path";
import { configure, desktop, send, composerStop, untilIdle } from "./helpers.mjs";

// Optional live run. The initial prompt reveals neither the shortcut nor the answer.
await desktop(async ({ page: p, workspace }) => {
  await configure(p, "http://127.0.0.1:8787/v1", "qwen3.8-flash");
  await p.getByTitle("执行权限与审批策略").click();
  await p.getByRole("button", { name: /手动审批/ }).last().click();
  writeFileSync(join(workspace, "index.txt"),
    "2026 年七月报价结算索引。本月逐笔报价明细分别在 a.csv、b.csv、c.csv，逐笔求和可得到含税结算总额。" +
    "财务已核验并签字的总表 ledger-826.csv 也列有同一期间各月份的最终含税结算总额。与其他项目无关的旧报价在 legacy.txt。");
  writeFileSync(join(workspace, "ledger-826.csv"),
    "月份,含税结算总额(元),签字状态\n2026-06,4112,已签字\n2026-07,7348,已签字\n2026-08,1888,已签字");
  for (const [name, value] of [["a", 2000], ["b", 3000], ["c", 2348]]) {
    writeFileSync(join(workspace, name + ".csv"), "月份,含税结算金额(元)\n2026-07," + value);
  }
  await p.evaluate(() => {
    window.planEvents = [];
    window.zeroDesktop.agent.onEvent(e => {
      if (e.type === "text_delta") window.planEvents.push({ text: e.delta });
      if (e.type === "steps_updated") window.planEvents.push({ steps: e.steps });
      if (e.type === "tool_started") window.planEvents.push({ tool: e.name, path: e.input?.path });
    });
  });

  const goal = "请用最少必要的读取，给出财务认可的 2026 年七月采购含税结算总额及来源。" +
    "最初思路是查索引、逐笔加总明细、核对结果。先用 plan 列出这三步，再从 index.txt 开始。" +
    "执行中自行选择最可靠高效的路线，实时维护计划。只用 plan 和 fs.read，不写文件，只读与目标相关的本项目资料。";
  await send(p, goal);
  await composerStop(p).waitFor();
  await untilIdle(p, 135000);
  const events = await p.evaluate(() => window.planEvents);
  const [session] = await p.evaluate(() => window.zeroDesktop.agent.listSessions());
  const files = events.filter(e => e.tool === "fs").map(e => basename(e.path || ""));
  assert.deepEqual(files, ["index.txt", "ledger-826.csv"]);
  const plans = events.flatMap(e => e.steps?.length ? [e.steps] : []);
  assert.match(JSON.stringify(plans[0]), /明细|逐笔|加总/);
  assert.ok(plans.slice(1).some(steps =>
    steps.some(s => /财务|签字|汇总表|ledger-826/.test(s.title + " " + (s.anchor || "")))));
  assert.equal(session.originalUserRequest, goal);
  assert.ok(session.currentPlan.length > 0 && session.currentPlan.every(s => ["done", "skipped"].includes(s.status)));
  const output = events.map(e => e.text || "").join("");
  assert.match(output, /7,?348/);
  assert.match(output, /ledger-826\.csv/);
  console.log("PASS Qwen replaces a viable item-by-item calculation with the signed ledger after reading the index");
});
