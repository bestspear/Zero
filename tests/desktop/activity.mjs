import assert from "node:assert/strict";
import { existsSync } from "node:fs";
import { join } from "node:path";
import { button, composerStop, configure, desktop, draft, send, shortcut, untilIdle } from "./helpers.mjs";
import { eventually, tools, withRelay } from "./relay.mjs";

const spawn = (title) => tools(["subagent", { action: "spawn", title, task: "work-" + title }]);
const background = (name) => [
  "exec",
  {
    command:
      process.platform === "win32"
        ? `echo ${name} && ping -n 30 127.0.0.1 > NUL`
        : `echo ${name} && sleep 30`,
    background: true,
  },
];
const stopped = (pid) => {
  try {
    process.kill(pid, 0);
    return false;
  } catch (err) {
    if (err.code === "ESRCH") return true;
    throw err;
  }
};

await withRelay(async ({ url, received, request, script }) => {
  await desktop(async ({ page: p, workspace }) => {
    await configure(p, url + "/v1", "fixture");
    const tasks = () => p.evaluate(() => window.zeroDesktop.agent.listTasks());
    const fresh = () => p.keyboard.press(shortcut + "+n");
    const togglePane = () => p.keyboard.press(shortcut + "+\\");
    const text = (name) => p.getByText(name, { exact: true });
    const backgroundStatus = p.locator("header").getByText("后台任务运行中", { exact: true });
    const commandStop = (task) =>
      button(p, "停止 " + task.label).and(p.getByTitle("停止该命令", { exact: true }));
    const finished = async (name) => {
      await text(name).waitFor();
      await untilIdle(p);
      assert.deepEqual(await tasks(), []);
    };
    const childStream = async (name) => {
      const n = received.length;
      script.push(spawn(name), null);
      await send(p, "run-" + name);
      const stream = await request(n + 2);
      assert.match(JSON.stringify(stream.body.messages), new RegExp("work-" + name));
      return stream;
    };

    const first = await childStream("ChildA");
    script.push("parent-A-finished");
    await button(p, "停止 ChildA").and(p.getByTitle("停止该子 Agent")).click();
    await eventually(() => first.closed, "child stream still open after card Stop");
    await finished("parent-A-finished");
    assert.match(JSON.stringify(received.at(-1).body.messages), /cancelled/);
    console.log("PASS activity card stops only the selected child and releases its waiting parent");

    await fresh();
    const second = await childStream("ChildB");
    await p.getByTitle("ChildB", { exact: true }).click();
    await text("work-ChildB").waitFor();
    await fresh();
    const third = await childStream("ChildC");
    await text("work-ChildC").waitFor();
    assert.equal(await text("work-ChildB").count(), 0);
    script.push("parent-C-finished");
    await p.getByTitle("停止 ChildC").click();
    await eventually(() => third.closed, "child stream still open after panel Stop");
    await text("parent-C-finished").waitFor();
    assert.equal(second.closed, false);
    assert.deepEqual(
      (await tasks()).map((t) => t.label),
      ["ChildB"]
    );
    await text("run-ChildB").first().click();
    await text("work-ChildB").waitFor();
    await composerStop(p).click();
    await eventually(() => second.closed, "session Stop did not stop child");
    await untilIdle(p);
    assert.deepEqual(await tasks(), []);
    console.log("PASS switching sessions scopes the child inspector and session Stop");

    await togglePane();
    await fresh();
    script.push(tools(background("jobOne"), background("jobTwo")), "commands-dispatched");
    await send(p, "parallel-background");
    await text("commands-dispatched").waitFor();
    await eventually(async () => (await tasks()).length === 2, "commands failed to start");
    const [one, two] = await tasks();
    assert.ok(one.liveState.pid && two.liveState.pid);
    await commandStop(one).click();
    await eventually(() => stopped(one.liveState.pid), "card Stop left the command running");
    assert.deepEqual(
      (await tasks()).map((t) => t.id),
      [two.id]
    );
    assert.equal(stopped(two.liveState.pid), false);
    await p.getByTitle(two.label, { exact: true }).click();
    await text("运行中命令").waitFor();
    await p.getByTitle("停止 " + two.label).click();
    await eventually(() => stopped(two.liveState.pid), "panel Stop left the command running");
    await untilIdle(p);
    assert.deepEqual(await tasks(), []);
    console.log("PASS command card and inspector stop individual processes without affecting siblings");

    await togglePane();
    await fresh();
    script.push(tools(background("jobThird")), "foreground-complete");
    await send(p, "background-only");
    await text("foreground-complete").waitFor();
    await untilIdle(p);
    await backgroundStatus.waitFor();
    const [remaining] = await tasks();
    await composerStop(p).waitFor();
    await fresh();
    await composerStop(p).waitFor({ state: "hidden" });
    assert.equal(await backgroundStatus.isVisible(), false);
    assert.equal(stopped(remaining.liveState.pid), false);
    await text("background-only").first().click();
    await composerStop(p).waitFor();
    script.push("follow-up-complete");
    await draft(p).fill("send while a background command runs");
    await button(p.getByTestId("composer-toolbar"), "发送").click();
    await text("follow-up-complete").waitFor();
    await untilIdle(p);
    assert.equal(stopped(remaining.liveState.pid), false);
    await composerStop(p).click();
    await eventually(() => stopped(remaining.liveState.pid), "background command outlived session Stop");
    await composerStop(p).waitFor({ state: "hidden" });
    await untilIdle(p);
    console.log("PASS composer Send and Stop remain available in the session that owns the background command");

    await fresh();
    script.push(tools(background("trayFirst"), background("traySecond")), "tray-dispatched");
    await send(p, "tray-commands");
    await text("tray-dispatched").waitFor();
    const trayTasks = await tasks();
    assert.equal(trayTasks.length, 2);
    await button(p, "全部停止").click();
    await eventually(
      () => trayTasks.every((task) => stopped(task.liveState.pid)),
      "tray Stop all left a process alive"
    );
    await untilIdle(p);
    assert.deepEqual(await tasks(), []);
    console.log("PASS Stop all in the composer task tray terminates both processes");

    await fresh();
    const n = received.length;
    script.push(
      tools([
        "subagent",
        { action: "spawn", title: "AsyncChild", task: "async-child-task", blocking: false },
      ]),
      null,
      null
    );
    await send(p, "async-parent");
    await request(n + 3);
    const pair = received.slice(n + 1);
    const parent = pair.find((r) => JSON.stringify(r.body.messages).includes("async-parent"));
    const child = pair.find((r) => r !== parent);
    assert.ok(parent && child);
    parent.finish(" parent-done");
    await backgroundStatus.waitFor();
    await fresh();
    script.push("callback-consumed");
    child.finish(" async-child-result");
    const callback = await request(n + 4);
    assert.match(JSON.stringify(callback.body.messages), /async-child-result/);
    await eventually(
      async () => !(await p.evaluate(() => window.zeroDesktop.agent.listActiveRuns())).length,
      "callback did not finish"
    );
    assert.equal(await text("callback-consumed").count(), 0);
    await text("async-parent").first().click();
    await finished("callback-consumed");
    assert.equal(received.length, n + 4);
    console.log("PASS asynchronous child callback reaches its original conversation exactly once");

    await fresh();
    const nestedIndex = received.length + 4;
    script.push(spawn("Worker"), spawn("InnerWorker"), tools(background("nestedCommand")), null);
    await send(p, "nested-work");
    const nested = await request(nestedIndex);
    const childCommand = (await tasks()).find((t) => t.kind === "command");
    await commandStop(childCommand).waitFor();
    await composerStop(p).click();
    await eventually(
      () => nested.closed && stopped(childCommand.liveState.pid),
      "nested work survived Stop"
    );
    await untilIdle(p);
    assert.deepEqual(await tasks(), []);
    console.log("PASS nested commands are visible and stopped with their owning session");

    await fresh();
    const longIndex = received.length + 1;
    await send(p, "scroll-stream");
    const long = await request(longIndex);
    long.delta(" streaming output".repeat(600));
    const history = p.getByRole("region", { name: "对话记录" });
    const atBottom = () =>
      history.evaluate(
        (el) =>
          el.scrollHeight > el.clientHeight * 2 && el.scrollHeight - el.scrollTop - el.clientHeight < 3
      );
    await eventually(atBottom, "initial output did not scroll to bottom");
    await text("进行中命令").click();
    await text("当前无正在运行的命令").waitFor();
    await eventually(atBottom, "sidebar reflow hid the latest message");
    await send(p, "long-queue");
    await text("排队待发 (1)").waitFor();
    await eventually(atBottom, "queue expansion hid the latest message");
    const reflow = await history.evaluate(async (el) => {
      const nextFrame = () => new Promise(requestAnimationFrame);
      const maxHeight = el.style.maxHeight;
      // Resize and drag the scrollbar after this frame's scroll events.
      // ResizeObserver sees the new viewport before the next scroll event.
      await nextFrame();
      const original = el.clientHeight;
      el.style.maxHeight = Math.floor(original * 0.75) + "px";
      el.scrollTop = 120;
      await nextFrame();
      const smaller = el.clientHeight;
      const afterResize = el.scrollTop;
      el.style.maxHeight = maxHeight;
      await nextFrame();
      return { original, smaller, restored: el.clientHeight, afterResize, afterRestore: el.scrollTop };
    });
    assert.ok(reflow.smaller < reflow.original && reflow.restored > reflow.smaller, "history did not resize");
    assert.ok(Math.abs(reflow.afterResize - 120) < 2, "resize overrode a same-frame scroll up");
    assert.ok(Math.abs(reflow.afterRestore - 120) < 2, "restoring history height moved the reader");
    await p.getByTitle("回到底部").waitFor();
    long.delta(" end-of-delta");
    await history.getByText(/end-of-delta/).waitFor();
    assert.ok(
      await history.evaluate((el) => el.scrollTop < 200),
      "new tokens pulled the reader to the bottom"
    );
    await p.getByTitle("回到底部").click();
    await eventually(atBottom, "jump to latest did not restore scrolling");
    await p.getByTitle("移出队列").click();
    long.delta(" more".repeat(200));
    await history.getByText(/more/).waitFor();
    await eventually(atBottom, "scroll tracking lost after the queue shrank");
    await composerStop(p).click();
    await eventually(() => long.closed, "scroll test stream still open after Stop");
    await togglePane();
    console.log("PASS streaming follows resize and queue changes and respects manual scrolling");

    await fresh();
    await p.getByTitle("执行权限与审批策略").click();
    await p
      .getByRole("button", { name: /手动审批/ })
      .last()
      .click();
    script.push(
      spawn("Approver"),
      tools(["fs", { action: "write", path: "blocked.txt", content: "blocked" }])
    );
    await send(p, "child-approval");
    await button(p, "拒绝").waitFor();
    await togglePane();
    await button(p, "子 Agent 待审批").click();
    await button(p, "拒绝").waitFor();
    await composerStop(p).click();
    await untilIdle(p);
    assert.equal(await button(p, "继续").count(), 0);
    assert.equal(existsSync(join(workspace, "blocked.txt")), false);
    assert.deepEqual(await tasks(), []);
    console.log("PASS pending child approval can be reopened and cancelled before file writes");
  });
});
