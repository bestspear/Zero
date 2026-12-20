import { desktop, configure, topStop, send, button, draft, shortcut, untilIdle } from "./helpers.mjs";
import assert from "node:assert/strict";

async function watchForStream(p) {
  await p.evaluate(() => {
    window.startedStreaming = false;
    const unsubscribe = window.zeroDesktop.agent.onEvent((event) => {
      if (event.type !== "text_delta" || !event.delta.trim()) return;
      window.startedStreaming = true;
      unsubscribe();
    });
  });
  return () => p.waitForFunction(() => window.startedStreaming, null, { timeout: 60000 });
}

await desktop(async ({ page: p }, restart) => {
  await configure(p, "http://127.0.0.1:8787/v1", "qwen3.8-flash");
  await p.getByTitle("执行权限与审批策略").click();
  await p
    .getByRole("button", { name: /手动审批/ })
    .last()
    .click();
  await send(p, "不要调用工具，不做计划，仅回复字符串 ZERO_7419");
  await topStop(p).waitFor();
  await untilIdle(p, 90000);
  await p.getByText("ZERO_7419", { exact: true }).last().waitFor();
  console.log("PASS real response");
  const firstOutput = await watchForStream(p);
  await send(p, "不要使用工具，请逐项列出一百个中文成语及解释，每项单独一段。");
  await topStop(p).waitFor();
  await send(p, "不调用工具，仅回复 SECOND_5523");
  await p.getByText("排队待发 (1)").waitFor();
  await firstOutput();
  await topStop(p).click();
  await untilIdle(p);
  await button(p, "继续执行").waitFor();
  console.log("PASS top Stop during real streamed text with one queued message");
  ({ page: p } = await restart());
  await button(p, "继续执行").waitFor();
  await untilIdle(p);
  await button(p, "发送下一条").click();
  await untilIdle(p, 90000);
  await p.getByText("SECOND_5523", { exact: true }).last().waitFor();
  console.log("PASS queue after restart");
  await p.keyboard.press(shortcut + "+n");
  await send(p, "请写一篇关于杭州历史的长文，不调用工具。");
  await topStop(p).waitFor();
  await send(p, "取消之前的写作要求，不调用工具，只回复 STEER_2097", shortcut + "+Enter");
  await untilIdle(p, 90000);
  await p.getByText("STEER_2097", { exact: true }).last().waitFor();
  assert.equal(await draft(p).inputValue(), "");
  console.log("PASS steer with real model");
  await p.keyboard.press(shortcut + "+n");
  await send(
    p,
    "请仅用 fs 工具 read 当前项目的 sample.txt。不要执行命令，不要修改文件。读取后只回复 TOKEN_ 加上文件末尾数字。"
  );
  await topStop(p).waitFor();
  await send(p, "不要调用任何工具，直接回复 FIFO_ONE");
  await send(p, "不要调用任何工具，直接回复 FIFO_TWO");
  await p.getByText("FIFO_TWO", { exact: true }).last().waitFor({ timeout: 120000 });
  await untilIdle(p, 30000);
  for (const reply of ["TOKEN_7419", "FIFO_ONE", "FIFO_TWO"]) {
    assert.equal(
      await p.getByRole("region", { name: "对话记录" }).getByText(reply, { exact: true }).count(),
      1
    );
  }
  const history = await p.getByRole("region", { name: "对话记录" }).innerText();
  assert.match(history, /TOKEN_7419[\s\S]+FIFO_ONE[\s\S]+FIFO_TWO/);
  const summary = await p.evaluate(async () => (await window.zeroDesktop.agent.listSessions())[0]);
  assert.ok(summary.messageCount >= 8, "missing tool round-trip or queue item");
  console.log("PASS real tool round-trip and automatic FIFO delivery");
  await p.keyboard.press(shortcut + "+n");
  const nextOutput = await watchForStream(p);
  await send(p, "不使用任何工具，逐项列出 80 种植物和每种的特征。");
  await nextOutput();
  await p.locator("main button[aria-label='停止']").last().click();
  await untilIdle(p);
  await button(p, "继续执行").waitFor();
  await send(p, "停止植物相关任务，不调用任何工具，只回复 RESET_OK");
  await p.getByText("RESET_OK", { exact: true }).last().waitFor({ timeout: 60000 });
  await untilIdle(p);
  console.log("PASS real stream Stop and immediate follow-up");
});
