import assert from "node:assert/strict";
import { desktop, configure, send, composerStop, untilIdle, button, shortcut, draft } from "./helpers.mjs";
import { withRelay, tools } from "./relay.mjs";

await withRelay(async ({ url, script, request, received }) => {
  await desktop(async ({ page: p }) => {
    await configure(p, url + "/v1", "fixture");
    await send(p, "finish while renderer reloads");
    await composerStop(p).waitFor();
    const stream = await request(1);
    await p.getByText("stream1", { exact: true }).waitFor();
    await send(p, "queued during reload");
    script.push("after-reload");
    p.once("framenavigated", () => stream.finish(" END_AT_RELOAD"));
    await p.reload();
    await p.getByText("after-reload", { exact: true }).last().waitFor();
    await p.getByText("stream1 END_AT_RELOAD", { exact: true }).waitFor();
    await untilIdle(p);
    assert.equal(received.length, 2);
    console.log("PASS exact stream completion at page reload preserves final tokens and drains once");

    await p.keyboard.press(shortcut + "+n");
    const shell = process.platform === "win32" ? "ping -n 30 127.0.0.1 > NUL" : "sleep 25";
    script.push(tools(["exec", { action: "run", command: shell }]));
    await send(p, "hold shell");
    const running = p.getByRole("region", { name: "对话记录" }).locator("button .animate-spin");
    await running.first().waitFor();
    await p.getByTitle("停止该命令").waitFor();
    const header = p.locator("header");
    await header.getByText("正在调用 exec...", { exact: true }).waitFor();
    assert.equal(await button(header, "停止").count(), 0);
    await p.reload();
    await p.getByTitle("停止该命令").waitFor();
    await running.first().waitFor();
    await composerStop(p).click();
    await untilIdle(p);
    console.log("PASS header shows the active tool and the composer stops it after reload");

    await p.keyboard.press(shortcut + "+n");
    const childN = received.length + 2;
    script.push(
      tools(["subagent", { action: "spawn", title: "Child", task: "Live subtask", blocking: true }]),
      null,
      "parent-done"
    );
    await send(p, "hold child");
    const child = await request(childN);
    await p.getByTitle("Child", { exact: true }).click();
    await p.getByText("stream" + childN, { exact: true }).waitFor();
    await p.reload();
    await p.getByTitle("Child", { exact: true }).click();
    await p.getByText("stream" + childN, { exact: true }).waitFor();
    child.finish(" SECOND");
    await p.getByText("stream" + childN + " SECOND", { exact: true }).waitFor();
    await p.getByText("parent-done", { exact: true }).waitFor();
    await untilIdle(p);
    console.log("PASS subagent stream retains both halves on reload");

    await p.keyboard.press(shortcut + "+n");
    await draft(p).fill("what @sample");
    await draft(p).press("Enter");
    await p.getByText("sample.txt", { exact: true }).first().waitFor();
    await draft(p).fill("what @never-found");
    await draft(p).press("Enter");
    assert.equal(await draft(p).inputValue(), "what @never-found");
    await p.keyboard.press("Escape");
    assert.equal(await p.getByText("sample.txt", { exact: true }).count(), 0);
    assert.equal(received.length, childN + 1);
    console.log("PASS fast mention searches never attach stale results or send before search completes");

    const beforeApproval = received.length;
    await p.evaluate(() =>
      window.zeroDesktop.agent.updateConfig({ autoApprove: false, fullAccess: false })
    );
    script.push(
      tools(["fs", { action: "write", path: "approval.txt", content: "test" }]),
      "approval-finished"
    );
    await send(p, "hold approval");
    await button(p, "拒绝").waitFor();
    await p.reload();
    await button(p, "拒绝").waitFor();
    await button(p, "拒绝").click();
    await p.getByText("approval-finished", { exact: true }).waitFor();
    await untilIdle(p);
    assert.equal(received.length, beforeApproval + 2);
    console.log("PASS pending approval survives renderer reload and settles once");
  });
});
