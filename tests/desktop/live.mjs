import { desktop, configure, composerStop, send, button, draft, shortcut, untilIdle } from "./helpers.mjs";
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
  await composerStop(p).waitFor();
  await untilIdle(p, 90000);
  await p.getByText("ZERO_7419", { exact: true }).last().waitFor();
  console.log("PASS real response");
  const firstOutput = await watchForStream(p);
  await send(p, "不要使用工具，请逐项列出一百个中文成语及解释，每项单独一段。");
  await composerStop(p).waitFor();
  await send(p, "不调用工具，仅回复 SECOND_5523");
  await p.getByText("排队待发 (1)").waitFor();
  await firstOutput();
  await composerStop(p).click();
  await untilIdle(p);
  await button(p, "继续执行").waitFor();
  console.log("PASS composer Stop during real streamed text with one queued message");
  ({ page: p } = await restart());
  await button(p, "继续执行").waitFor();
  await untilIdle(p);
  await button(p, "发送下一条").click();
  await untilIdle(p, 90000);
  await p.getByText("SECOND_5523", { exact: true }).last().waitFor();
  console.log("PASS queue after restart");
  await p.keyboard.press(shortcut + "+n");
  await send(p, "请写一篇关于杭州历史的长文，不调用工具。");
  await composerStop(p).waitFor();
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
  await composerStop(p).waitFor();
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
  await composerStop(p).click();
  await untilIdle(p);
  await button(p, "继续执行").waitFor();
  await send(p, "停止植物相关任务，不调用任何工具，只回复 RESET_OK");
  await p.getByText("RESET_OK", { exact: true }).last().waitFor({ timeout: 60000 });
  await untilIdle(p);
  console.log("PASS real stream Stop and immediate follow-up");
  await p.keyboard.press(shortcut + "+n");
  await send(
    p,
    "不调用任何工具。仅原样回复这行 Markdown 链接，不加代码块或其他说明：[查看样本](sample.txt)"
  );
  await composerStop(p).waitFor();
  await untilIdle(p, 90000);
  const openSample = async () => {
    await p.getByRole("region", { name: "对话记录" }).getByText("查看样本", { exact: true }).click();
    const preview = p.getByRole("region", { name: "文件预览内容" });
    await preview.getByText("Local test token 7419", { exact: true }).waitFor();
    assert.equal(await p.getByRole("tab", { name: "sample.txt", exact: true }).count(), 1);
    assert.equal(await p.getByRole("region", { name: "文件", exact: true }).count(), 0);
  };
  await openSample();
  ({ page: p } = await restart());
  await openSample();
  await p.getByTitle("打开预览首页").click();
  await p.getByRole("region", { name: "会话文件" }).getByTitle("sample.txt", { exact: true }).click();
  await p.getByRole("region", { name: "文件预览内容" }).getByText("Local test token 7419").waitFor();
  assert.equal(await p.getByRole("tab", { name: "预览", exact: true }).count(), 1);
  console.log("PASS real model Markdown link, independent preview, persisted history and preview index");
  await p.keyboard.press(shortcut + "+n");
  await draft(p).fill("请用一行中文描述图中左右两个图形各自的颜色和形状。不要使用工具。");
  // The prompt and filename contain no answer. Only the pixels identify the two shapes.
  await draft(p).evaluate(async (el) => {
    const canvas = document.createElement("canvas");
    canvas.width = 520;
    canvas.height = 260;
    const ctx = canvas.getContext("2d");
    ctx.fillStyle = "#f6f7fa";
    ctx.fillRect(0, 0, 520, 260);
    ctx.fillStyle = "#d72723";
    ctx.fillRect(36, 53, 154, 154);
    ctx.fillStyle = "#124fe6";
    ctx.beginPath();
    ctx.arc(392, 130, 83, 0, Math.PI * 2);
    ctx.fill();
    const bytes = await new Promise((resolve) => canvas.toBlob(resolve));
    const data = new DataTransfer();
    data.items.add(new File([bytes], "sample.png", { type: "image/png" }));
    el.dispatchEvent(new ClipboardEvent("paste", { bubbles: true, cancelable: true, clipboardData: data }));
  });
  await p.getByRole("region", { name: "待发送图片" }).locator("img").waitFor();
  await draft(p).press("Enter");
  await composerStop(p).waitFor();
  await untilIdle(p, 90000);
  const answer = await p.getByRole("region", { name: "对话记录" }).innerText();
  for (const feature of ["红", "方", "蓝", "圆"]) assert.ok(answer.includes(feature), answer);
  console.log("PASS real multimodal request identifies both shapes and colors");
  await p.getByRole("button", { name: /关闭右侧面板/ }).click();
  await p.keyboard.press(shortcut + "+n");
  await send(
    p,
    "请只调用一次 artifact 工具写一份会话产物，参数 action 为 write，kind 为 report，title 为 联调记录，content 为单行文本 ARTIFACT7419。不要使用其他工具，完成后回复已生成。"
  );
  await composerStop(p).waitFor();
  await untilIdle(p, 90000);
  const readReport = async () => {
    const card = p.getByRole("region", { name: "会话产物", exact: true });
    await card.getByTitle("联调记录", { exact: true }).click();
    const detail = p.getByRole("region", { name: "产物详情" });
    await detail.getByText("ARTIFACT7419", { exact: true }).waitFor();
  };
  await readReport();
  ({ page: p } = await restart());
  await readReport();
  console.log("PASS real model artifact tool, session card, detail and restart");
});
