import assert from "node:assert/strict";
import { existsSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { button, configure, desktop, send, shortcut, composerStop, untilIdle } from "./helpers.mjs";
import { eventually, tools, withRelay } from "./relay.mjs";

function alive(pid) {
  try {
    process.kill(pid, 0);
    return true;
  } catch (error) {
    if (error.code === "ESRCH") return false;
    throw error;
  }
}

await withRelay(async ({ url, script, received, request }) => {
  await desktop(async ({ page: p, workspace }, restart) => {
    await configure(p, url + "/v1", "fixture");
    const text = (content) => p.getByText(content, { exact: true });
    const tasks = () => p.evaluate(() => window.zeroDesktop.agent.listTasks());
    const fresh = () => p.keyboard.press(shortcut + "+n");
    const background = (name) => tools(["exec", {
      command: JSON.stringify(process.execPath) + " fixture.cjs " + name,
      background: true,
      autoCallback: true,
    }]);
    // Record the actual worker PID, which can differ from its launching shell.
    // The bounded fixture needs escalation beyond the first graceful signal.
    writeFileSync(join(workspace, "fixture.cjs"), [
      "const fs = require('node:fs');",
      "const name = process.argv[2];",
      "process.on('SIGTERM', () => {});",
      "fs.writeFileSync(name, String(process.pid));",
      "setTimeout(() => process.exit(8), 15000);",
      "if (name === 'nested') setInterval(() => {",
      "  if (!fs.existsSync('finish')) return;",
      "  fs.writeSync(2, 'nested_failure_detail');",
      "  process.exit(7);",
      "}, 25);",
    ].join("\n"));

    const interrupted = () => p.getByText(/应用退出时后台命令中断/);
    for (const name of ["shutdown", "stopped"]) {
      if (name === "stopped") await fresh();
      const marker = join(workspace, name);
      script.push(background(name), name + "_dispatched");
      await send(p, name + "_prompt");
      await text(name + "_dispatched").waitFor();
      await eventually(() => existsSync(marker), "worker not started");
      const pid = Number(readFileSync(marker, "utf8"));
      assert.ok(pid > 0 && alive(pid));
      try {
        const [command] = await tasks();
        assert.equal(command.kind, "command");
        const prior = received.length;
        if (name === "stopped") await composerStop(p).click();
        ({ page: p } = await restart());
        await eventually(() => !alive(pid), "worker outlived Electron", 2200);
        await button(p, "继续执行").waitFor();
        assert.deepEqual(await tasks(), []);
        assert.equal(received.length, prior, "shutdown retried a command without user confirmation");
        if (name === "stopped") {
          assert.equal(await interrupted().count(), 0);
          console.log("PASS Stop followed immediately by exit still terminates the worker and keeps the session paused");
          continue;
        }
        await interrupted().waitFor();
        await p.reload();
        await interrupted().waitFor();
        assert.equal(await interrupted().count(), 1);
        script.push("manual_recovery");
        await button(p, "继续执行").click();
        await text("manual_recovery").waitFor();
        await untilIdle(p);
        const context = JSON.stringify(received.at(-1).body.messages);
        assert.ok(context.includes("[TASK FAILED | taskId=" + command.id));
        assert.equal(context.split("interruptedByShutdown").length - 1, 1);
        assert.equal(received.length, prior + 1);
        assert.equal(await interrupted().count(), 1);
        console.log("PASS exit stops detached commands, reports interruption once and waits for manual recovery");
      } finally {
        if (alive(pid)) process.kill(pid, "SIGKILL");
      }
    }

    await fresh();
    script.push(
      tools(["subagent", { action: "spawn", title: "Worker", task: "launch", blocking: true }]),
      background("nested"),
      "worker_replied",
      "parent_replied"
    );
    await send(p, "nested_background");
    await text("parent_replied").waitFor();
    const [nested] = await tasks();
    assert.equal(nested.kind, "command");
    const prior = received.length;
    script.push("parent_notified");
    writeFileSync(join(workspace, "finish"), "");
    const continuation = await request(prior + 1);
    const forwarded = JSON.stringify(continuation.body.messages);
    assert.ok(forwarded.includes("[TASK FAILED | taskId=" + nested.id));
    assert.equal(forwarded.split("nested_failure_detail").length - 1, 1);
    await text("parent_notified").waitFor();
    await untilIdle(p);
    assert.equal(received.length, prior + 1);
    console.log("PASS a failed background command reaches the owning chat after its worker has finished");

    await fresh();
    await p.getByTitle("执行权限与审批策略").click();
    await p.getByRole("button", { name: /手动审批/ }).last().click();
    const write = tools(["fs", { action: "write", path: "needs-approval.txt", content: "review" }]);
    script.push(write);
    await send(p, "ask_first");
    await button(p, "拒绝").waitFor();
    await send(p, "queued_while_reviewing");
    await p.getByText("排队待发 (1)").waitFor();
    script.push(write, "declined_after_restart", "queue_delivered");
    ({ page: p } = await restart());
    await button(p, "拒绝").waitFor();
    assert.equal(await button(p, "继续").count(), 1);
    assert.equal(existsSync(join(workspace, "needs-approval.txt")), false);
    await button(p, "拒绝").click();
    await text("declined_after_restart").waitFor();
    await text("queue_delivered").waitFor();
    await untilIdle(p);
    assert.match(JSON.stringify(received.at(-1).body.messages), /queued_while_reviewing/);
    assert.equal(existsSync(join(workspace, "needs-approval.txt")), false);
    console.log("PASS restart while awaiting approval requires a fresh decision before releasing the queue");
  });
});

let startupPid;
try {
  await desktop(async ({ page, workspace }) => {
    const marker = join(workspace, "stdio-worker");
    const script = join(workspace, "stdio.cjs");
    writeFileSync(script, [
      "process.on('SIGTERM', () => {});",
      "require('node:fs').writeFileSync(process.argv[2], String(process.pid));",
      "setTimeout(() => process.exit(0), 15000);",
    ].join("\n"));
    await page.evaluate(async (server) => {
      await window.zeroDesktop.agent.upsertMcpServer(server);
      void window.zeroDesktop.agent.connectMcpServer(server.name).catch(() => {});
    }, { name: "startup", transport: "stdio", command: process.execPath, args: [script, marker] });
    await eventually(() => existsSync(marker), "stdio worker did not start");
    startupPid = Number(readFileSync(marker, "utf8"));
    assert.ok(startupPid > 0 && alive(startupPid));
  });
  await eventually(() => !alive(startupPid), "MCP initialization outlived Electron", 2200);
  console.log("PASS exiting during an unfinished stdio MCP handshake also stops its local process");
} finally {
  if (startupPid && alive(startupPid)) process.kill(startupPid, "SIGKILL");
}
