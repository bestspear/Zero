import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { button, configure, desktop, send, shortcut, composerStop, untilIdle } from "./helpers.mjs";
import { eventually, tools, withRelay } from "./relay.mjs";

const worker = (title, options = {}) => [
  "subagent",
  { action: "spawn", title, task: "work-" + title, blocking: false, ...options },
];
const spawn = (title, options) => tools(worker(title, options));
const silent = { silent: true };
const isChild = (req) => req.body.messages[0].content.includes("scoped Zero subagent");

function failStream(child, title, padding = "") {
  child.delta("start-" + title + " " + padding + "progress-" + title);
  child.res.end("data: " + JSON.stringify({ error: { message: "fault-" + title } }) + "\n\n");
}

function finishWithTool(req, name, args) {
  const call = tools([name, args]).tool_calls[0];
  const delta = { tool_calls: [{ ...call, index: 0 }] };
  req.res.write("data: " + JSON.stringify({ choices: [{ delta, finish_reason: "tool_calls" }] }) + "\n\n");
  req.res.end("data: [DONE]\n\n");
}

function checkParent(req, title, parent = title) {
  const { messages } = req.body;
  assert.doesNotMatch(messages[0].content, /scoped Zero subagent/);
  const context = messages
    .slice(1)
    .map((m) => m.content)
    .join("\n");
  for (const token of ["parent-" + parent, "fault-" + title, "progress-" + title]) {
    assert.ok(context.includes(token), "Parent did not receive " + token);
  }
  assert.match(context, /failed/i);
  assert.match(context, /retry|take over|接管/i);
  return context;
}

await withRelay(async ({ url, received, request, script }) => {
  await desktop(async ({ page: p, workspace }, restart) => {
    await configure(p, url + "/v1", "fixture");
    const capture = async (name) => {
      const dir = process.env.ZERO_SUBAGENT_SHOTS;
      if (dir) await p.screenshot({ path: join(dir, name + ".png"), scale: "css" });
    };
    const fresh = () => p.keyboard.press(shortcut + "+n");
    const chat = () => p.getByRole("region", { name: "对话记录" });
    const failure = (title) =>
      chat()
        .locator("[data-subagent-failure]")
        .filter({ hasText: "fault-" + title });
    const row = (title) =>
      p.locator('[data-subagent-row][data-status="failed"]').filter({ has: p.getByTitle(title, { exact: true }) });
    const checkFailedRow = async (title) => {
      const item = row(title);
      await item.hover();
      assert.doesNotMatch(await item.innerText(), /失败|fault-/);
      assert.deepEqual(await item.locator("[title]").evaluateAll(nodes => nodes.map(n => n.title)), [title]);
      const dot = item.getByRole("img", { name: "失败", exact: true });
      assert.ok(await dot.isVisible());
      assert.match(await dot.getAttribute("class"), /bg-rose-/);
    };
    const finished = async (answer, count) => {
      await chat().getByText(answer, { exact: true }).waitFor();
      await untilIdle(p);
      assert.deepEqual(await p.evaluate(() => window.zeroDesktop.agent.listTasks()), []);
      assert.equal(received.length, count, "Unexpected extra callback");
    };
    const background = async (title, options) => {
      const n = received.length;
      script.push(spawn(title, options), silent, silent);
      await send(p, "parent-" + title);
      await request(n + 3);
      // The two requests can reach the relay in either order.
      const pair = received.slice(n + 1);
      const child = pair.find(isChild);
      const parent = pair.find((r) => !isChild(r));
      assert.ok(child && parent);
      return { child, parent, next: n + 4 };
    };
    const yieldParent = async (parent) => {
      parent.finish("parent-yielded");
      await p.getByText("后台任务运行中", { exact: true }).waitFor();
    };

    const stopped = await background("Stopped");
    stopped.child.delta("partial-before-stop");
    await yieldParent(stopped.parent);
    await button(p, "停止 Stopped").and(p.getByTitle("停止该子 Agent")).click();
    await eventually(() => stopped.child.closed, "Stopped child's stream was left open");
    await untilIdle(p);
    await p
      .locator('[data-subagent-row][data-status="cancelled"]')
      .filter({ hasText: "Stopped" })
      .waitFor();
    script.push("after-stop");
    await send(p, "next-user-turn");
    assert.match(JSON.stringify((await request(stopped.next)).body.messages), /next-user-turn/);
    await finished("after-stop", stopped.next);
    assert.equal(await chat().locator("[data-subagent-failure]").count(), 0);
    assert.equal(await p.locator('[data-subagent-row][data-status="failed"]').count(), 0);
    console.log("PASS user cancellation closes the child stream without a false failure or parent wakeup");

    await fresh();
    const pending = await background("Pending");
    failStream(pending.child, "Pending");
    await failure("Pending").waitFor();
    await composerStop(p).click();
    await eventually(() => pending.parent.closed, "Stop left the parent request open");
    await untilIdle(p);
    assert.equal(received.length, pending.next - 1);
    assert.equal(await failure("Pending").getByRole("status").count(), 0);
    script.push("next-after-stop");
    await send(p, "resume-by-user");
    assert.match(JSON.stringify((await request(pending.next)).body.messages), /resume-by-user/);
    await finished("next-after-stop", pending.next);
    console.log("PASS session Stop clears pending recovery and allows a new user turn");

    await fresh();
    const live = await background("Live");
    live.parent.delta("still-working");
    failStream(live.child, "Live");
    await failure("Live").waitFor();
    assert.match(await failure("Live").innerText(), /progress-Live/);
    await capture("live-failure");
    assert.equal(live.parent.closed, false);
    assert.equal(received.length, live.next - 1, "Child failure raced the in-flight parent request");
    script.push(silent);
    live.parent.finish("-finished");
    const continuation = await request(live.next);
    checkParent(continuation, "Live");
    continuation.finish("live-recovered");
    await finished("live-recovered", live.next);
    assert.equal(await failure("Live").count(), 1);
    console.log("PASS active parent receives child failure and partial output once at the next safe turn");

    await fresh();
    const idle = await background("Idle", { autoCallback: false });
    await yieldParent(idle.parent);
    await fresh();
    script.push(silent);
    failStream(idle.child, "Idle");
    const wakeup = await request(idle.next);
    checkParent(wakeup, "Idle");
    assert.equal(await failure("Idle").count(), 0);
    await p.getByText("parent-Idle", { exact: true }).first().click();
    await failure("Idle").getByRole("status").waitFor();
    await capture("idle-recovery");
    await fresh();
    wakeup.finish("idle-recovered");
    await eventually(
      async () => !(await p.evaluate(() => window.zeroDesktop.agent.listActiveRuns())).length,
      "Background recovery did not finish"
    );
    assert.equal(await failure("Idle").count(), 0);
    assert.equal(await p.getByText("idle-recovered").count(), 0);
    await p.getByText("parent-Idle", { exact: true }).first().click();
    await finished("idle-recovered", idle.next);
    await failure("Idle").waitFor();
    assert.equal(await failure("Idle").getByRole("status").count(), 0);
    await checkFailedRow("Idle");
    await p.getByTitle("收起卡片").click();
    const collapsed = p.getByTitle("展开卡片");
    await collapsed.getByRole("img", { name: "失败" }).waitFor();
    assert.doesNotMatch(await collapsed.innerText(), /失败|fault-/);
    await collapsed.click();
    await checkFailedRow("Idle");
    console.log(
      "PASS late failure wakes the original idle parent even with normal completion callbacks disabled"
    );

    await fresh();
    const nested = received.length;
    script.push(spawn("Outer", { blocking: true }), spawn("Inner"), silent, silent, "root-yielded");
    await send(p, "parent-Nested");
    await request(nested + 4);
    const pair = received.slice(nested + 2);
    const outer = pair.find((r) => r.body.messages.some((m) => m.role === "tool"));
    const inner = pair.find((r) => r !== outer);
    assert.ok(outer && inner);
    outer.finish("outer-finished");
    await chat().getByText("root-yielded", { exact: true }).waitFor();
    await p.getByText("后台任务运行中", { exact: true }).waitFor();
    script.push(silent);
    failStream(inner, "Inner");
    const delegated = await request(nested + 6);
    checkParent(delegated, "Inner", "Nested");
    delegated.finish("root-recovered");
    await finished("root-recovered", nested + 6);
    await failure("Inner").waitFor();
    console.log("PASS nested failure reaches the primary agent even after the intermediate agent finished");

    await fresh();
    const batch = received.length;
    script.push(tools(worker("Broken"), worker("Healthy")), silent, silent, silent);
    await send(p, "parent-Batch");
    await request(batch + 4);
    const streams = received.slice(batch + 1);
    const children = streams.filter(isChild);
    const broken = children.find((r) => JSON.stringify(r.body.messages).includes("work-Broken"));
    const healthy = children.find((r) => JSON.stringify(r.body.messages).includes("work-Healthy"));
    const owner = streams.find((r) => !isChild(r));
    assert.ok(broken && healthy && owner && broken !== healthy);
    const tasks = () => p.evaluate(() => window.zeroDesktop.agent.listTasks());
    const taskIds = (await tasks()).map((t) => t.id);
    assert.equal(taskIds.length, 2);
    finishWithTool(owner, "wait", { taskIds, mode: "all" });
    // Hold both child streams until the parent has entered wait(all).
    await chat().locator("button").filter({ hasText: "wait" }).locator(".animate-spin").waitFor();
    script.push(silent);
    failStream(broken, "Broken");
    const waited = await request(batch + 5);
    checkParent(waited, "Broken", "Batch");
    const toolResult = waited.body.messages.filter((m) => m.role === "tool").at(-1).content;
    assert.match(toolResult, /"failedCount":\s*1/);
    assert.match(toolResult, /"stillRunning":[\s\S]*Healthy/);
    await failure("Broken").waitFor();
    await checkFailedRow("Broken");
    await p.getByRole("button", { name: "停止 Healthy" }).and(p.getByTitle("停止该子 Agent")).waitFor();
    assert.equal(healthy.closed, false);
    assert.deepEqual(
      (await tasks()).map((t) => t.label),
      ["Healthy"]
    );
    await capture("wait-first-failure");
    await yieldParent(waited);
    script.push("batch-recovered");
    healthy.finish("healthy-result");
    const result = await request(batch + 6);
    assert.match(result.body.messages.at(-1).content, /healthy-result/);
    await finished("batch-recovered", batch + 6);
    assert.equal(await failure("Broken").count(), 1);
    console.log("PASS wait(all) reports the first failure while its sibling continues and completes once");

    await fresh();
    const interrupted = await background("Interrupted");
    await yieldParent(interrupted.parent);
    const [workerTask] = await tasks();
    assert.equal(workerTask.label, "Interrupted");
    await p.getByTitle("Interrupted", { exact: true }).click();
    interrupted.child.delta("partial-progress");
    // Shut down only after the renderer has received the child's in-flight text.
    await p.locator("[data-subagent-detail]").getByText("partial-progress", { exact: true }).waitFor();
    script.push(silent);
    ({ page: p } = await restart());
    const resumed = await request(interrupted.next);
    assert.equal(interrupted.child.closed, true);
    assert.equal(isChild(resumed), false);
    const restored = resumed.body.messages.map((m) => m.content).join("\n");
    const notices = restored.match(/\[SUBAGENT FAILED\s*\|[^\]]+\]/g);
    assert.equal(notices?.length, 1);
    assert.ok(notices[0].includes("taskId=" + workerTask.id));
    assert.ok(notices[0].includes("subagentSessionId=" + workerTask.subagentSessionId));
    assert.match(restored, /parent-Interrupted/);
    assert.match(restored, /Failure Reason: .*中断/);
    assert.match(restored, /partial-progress/);
    await p.getByText("parent-Interrupted", { exact: true }).first().click();
    const notice = chat().locator("[data-subagent-failure]");
    await notice.waitFor();
    assert.match(await notice.innerText(), /中断/);
    assert.match(await notice.innerText(), /partial-progress/);
    await capture("interrupted-recovery");
    resumed.finish("interrupted-recovered");
    await finished("interrupted-recovered", interrupted.next);
    assert.equal(await notice.count(), 1);
    console.log(
      "PASS restart with only a child running reports its interruption and progress to the parent once"
    );

    await fresh();
    const n = received.length;
    script.push(
      spawn("Blocking", { blocking: true }),
      tools(["fs", { action: "read", path: "sample.txt" }]),
      silent,
      silent
    );
    await send(p, "parent-Blocking");
    const child = await request(n + 3);
    assert.match(JSON.stringify(child.body.messages), /Local test token 7419/);
    failStream(child, "Blocking", "long progress ".repeat(300));
    const recovery = await request(n + 4);
    const context = checkParent(recovery, "Blocking");
    assert.match(context, /fs\.read/);
    assert.match(context, /start-Blocking/);
    assert.match(context, /truncated/i);
    // Only after checking the actual request, let the parent take over with a real workspace tool.
    const content = "Recovered progress-Blocking after fault-Blocking";
    script.push("blocking-recovered");
    finishWithTool(recovery, "fs", { action: "write", path: "recovered.txt", content });
    await finished("blocking-recovered", n + 5);
    assert.equal(readFileSync(join(workspace, "recovered.txt"), "utf8"), content);
    await failure("Blocking").waitFor();
    assert.match(await failure("Blocking").innerText(), /fs\.read/);
    await capture("blocking-recovered");
    await checkFailedRow("Blocking");
    await row("Blocking").getByRole("button").click();
    const checkDetail = async () => {
      const detail = p.locator('[data-subagent-detail][data-status="failed"]');
      const alert = detail.getByRole("alert");
      await alert.filter({ hasText: "fault-Blocking" }).waitFor();
      assert.doesNotMatch(await alert.innerText(), /progress-Blocking/);
      assert.equal((await detail.innerText()).split("progress-Blocking").length - 1, 1);
    };
    await checkDetail();
    console.log("PASS failed activity rows show only a red status dot until the user opens the child details");
    console.log(
      "PASS blocking failure retains last tool and progress tail, and parent can finish the work"
    );

    ({ page: p } = await restart());
    await p.getByText("parent-Blocking", { exact: true }).first().click();
    await finished("blocking-recovered", n + 5);
    await checkFailedRow("Blocking");
    await failure("Blocking").waitFor();
    await button(chat(), "查看对话").click();
    await checkDetail();
    await capture("restarted-detail");
    console.log("PASS restart restores the error and full child transcript without duplicating progress");
  });
});
