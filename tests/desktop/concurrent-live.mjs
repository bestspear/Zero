import assert from "node:assert/strict";
import { randomBytes } from "node:crypto";
import { once } from "node:events";
import { writeFileSync } from "node:fs";
import { createServer } from "node:http";
import { join } from "node:path";
import { configure, desktop, send, shortcut, untilIdle } from "./helpers.mjs";
import { eventually } from "./relay.mjs";

// Real Qwen delegation, reads and synthesis. Buffer the two worker answers so
// both arrive in the same retry window, independent of network timing.
const codes = ["A", "B"].map(letter => letter + randomBytes(4).toString("hex").toUpperCase());
const directive = "MERGE_" + randomBytes(3).toString("hex").toUpperCase();
const ready = [];
const active = new Set();
let heldMain;
let steered;
let retry;
let retryRequests = 0;
const proxy = createServer(async (req, res) => {
  try {
    assert.equal(req.headers.authorization, "Bearer sk-local");
    assert.ok(["/v1/chat/completions", "/v1/models"].includes(req.url));
    const chunks = [];
    for await (const part of req) chunks.push(part);
    const body = Buffer.concat(chunks).toString("utf8");
    const messages = body ? JSON.parse(body).messages : undefined;
    const child = messages?.[0].content.includes("scoped Zero subagent");
    if (messages && !child) {
      if (body.includes(directive)) {
        if (!steered) {
          steered = res;
          return;
        }
        retryRequests++;
        retry ??= body;
      } else if (messages.filter(m => m.role === "tool" && m.content.includes("subagentSessionId")).length >= 2) {
        heldMain = res;
        res.writeHead(200, { "Content-Type": "text/event-stream" });
        res.flushHeaders();
        return;
      }
    }
    const ctrl = new AbortController();
    active.add(ctrl);
    const upstream = await fetch("http://127.0.0.1:8787" + req.url, {
      method: req.method,
      headers: { Authorization: "Bearer sk-local", "Content-Type": "application/json" },
      body: body || undefined,
      signal: ctrl.signal,
    });
    const data = Buffer.from(await upstream.arrayBuffer());
    active.delete(ctrl);
    const forward = () => res.writeHead(upstream.status, {
      "Content-Type": upstream.headers.get("content-type") || "application/json",
    }).end(data);
    if (child && codes.some(code => body.includes(code))) ready.push(forward);
    else forward();
  } catch (error) {
    if (!res.destroyed) res.writeHead(502).end(String(error));
  }
});
proxy.listen(0, "127.0.0.1");
await once(proxy, "listening");
try {
  await desktop(async ({ page, workspace }) => {
    for (const [index, name] of ["a.txt", "b.txt"].entries()) writeFileSync(join(workspace, name), codes[index]);
    await configure(page, "http://127.0.0.1:" + proxy.address().port + "/v1", "qwen3.8-flash");
    await page.getByTitle("执行权限与审批策略").click();
    await page.getByRole("button", { name: /手动审批/ }).last().click();
    await page.evaluate(() => {
      window.trace = [];
      window.zeroDesktop.agent.onEvent(e => window.trace.push(e));
    });
    await send(page, [
      "并行任务验证。第一轮一次并行调用两次 subagent 工具。两个都必须 action=spawn，blocking=false，autoCallback=true，allowedTools 只包括 fs。",
      "第一个 title=甲，task=只调用 fs.read 读取 a.txt，原样回复其中的唯一编号。第二个 title=乙，task=只调用 fs.read 读取 b.txt，原样回复其中的唯一编号。",
      "主 Agent 禁止亲自读取文件或使用其他工具，也不要做计划。收到两份结果之后按我的最新指令整合。",
    ].join("\n"));
    await eventually(() => heldMain, "Qwen did not launch both background workers", 60000);
    await send(page, directive + " 改用先乙后甲的顺序。不要重新派发或调用工具，最终只输出乙和甲的两个原始编号，中间用空格分隔。", shortcut + "+Enter");
    await eventually(() => steered && ready.length === 2, "Missing steering or real worker output", 75000);
    steered.writeHead(503, { "Content-Type": "application/json", "Retry-After": "2" })
      .end(JSON.stringify({ error: { message: "brief test outage" } }));
    await eventually(() => page.evaluate(() => window.trace.some(e =>
      !e.isSubagentEvent && e.type === "focus_updated" && e.focus.includes("自动重连"))), "Missing retry notice");
    for (const forward of ready) forward();
    await eventually(() => retry, "Missing retry request", 12000);
    assert.ok(retry.includes(directive));
    for (const code of codes) assert.equal(retry.split(code).length - 1, 1);
    await untilIdle(page, 90000);
    const trace = await page.evaluate(() => window.trace);
    const finalText = trace.filter(e => !e.isSubagentEvent && e.type === "text_delta").map(e => e.delta).join("");
    assert.ok(finalText.includes(codes[1] + " " + codes[0]), "Qwen did not follow the updated order: " + finalText);
    assert.equal(trace.filter(e => e.type === "callback_received").length, 2);
    assert.equal(trace.filter(e => e.type === "subagent_spawned").length, 2);
    assert.equal(trace.filter(e => e.type === "tool_started" && e.name === "fs" && e.isSubagentEvent).length, 2);
    assert.equal(trace.filter(e => e.type === "run_error").length, 0);
    assert.equal(retryRequests, 1);
    console.log("PASS Qwen spawned two workers, received both hidden file codes during one injected 503 and used the new order on retry");
  });
} finally {
  for (const ctrl of active) ctrl.abort();
  proxy.closeAllConnections();
  proxy.close();
}
