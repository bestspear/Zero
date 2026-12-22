import assert from "node:assert/strict";
import { once } from "node:events";
import { readFileSync } from "node:fs";
import { createServer } from "node:http";
import { join } from "node:path";
import { setTimeout as sleep } from "node:timers/promises";
import { button, configure, desktop, draft, send, sessionTitle, shortcut, composerStop, untilIdle } from "./helpers.mjs";
import { eventually, tools, withRelay } from "./relay.mjs";

const silent = { silent: true };
const worker = (title) => ["subagent", { action: "spawn", title, task: "audit-" + title, blocking: false }];
const context = (r) => r.body.messages.map((m) => m.content).join("\n");
const isChild = (r) => r.body.messages[0].content.includes("scoped Zero subagent");

function finishWithTool(stream, id, name, args) {
  const call = tools([name, args]).tool_calls[0];
  const delta = { tool_calls: [{ ...call, id, index: 0 }] };
  stream.res.write("data: " + JSON.stringify({ choices: [{ delta, finish_reason: "tool_calls" }] }) + "\n\n");
  stream.res.end("data: [DONE]\n\n");
}

function assertOnce(text, ...markers) {
  for (const marker of markers) {
    assert.equal(text.split(marker).length - 1, 1, "Expected a single occurrence of " + marker);
  }
}

function assertParent(r, ...markers) {
  assert.equal(isChild(r), false);
  const text = context(r);
  for (const marker of markers) assert.ok(text.includes(marker), "Owner context lost " + marker);
  // No user or callback message is legal between a tool batch and its results.
  const pending = new Set();
  for (const m of r.body.messages) {
    if (m.role === "tool") {
      assert.ok(pending.delete(m.tool_call_id), "Duplicate or orphan tool result");
    } else {
      assert.equal(pending.size, 0, "Incomplete tool batch");
      for (const tc of m.tool_calls ?? []) pending.add(tc.id);
    }
  }
  assert.equal(pending.size, 0);
}

await withRelay(async ({ url, received, request, script }) => {
  await desktop(async ({ page: p, workspace }) => {
    await configure(p, url + "/v1", "fixture");
    await p.evaluate(() => {
      window.observed = [];
      window.zeroDesktop.agent.onEvent((event) => window.observed.push(event));
    });
    const chat = p.getByRole("region", { name: "对话记录" });
    const visible = (marker) => chat.getByText(marker, { exact: true }).waitFor();
    const events = (type) => p.evaluate((name) => window.observed.filter((e) => e.type === name), type);
    const tasks = () => p.evaluate(() => window.zeroDesktop.agent.listTasks());
    const callbacks = async (labels) => {
      await eventually(async () => (await events("callback_received")).length >= labels.length,
        "Returned work did not reach the owner");
      const seen = (await events("callback_received")).map((e) => e.callback.label);
      assert.deepEqual(seen.sort(), [...labels].sort());
    };
    const capture = async (name) => {
      const dir = process.env.ZERO_CONCURRENT_SHOTS;
      if (dir) await p.screenshot({ path: join(dir, name + ".png"), scale: "css" });
    };
    const start = async (prompt, ...labels) => {
      const before = received.length;
      if (before) await p.keyboard.press(shortcut + "+n");
      await p.evaluate(() => { window.observed.length = 0; });
      script.push(tools(...labels.map(worker)), silent, ...labels.map(() => silent));
      await send(p, prompt);
      const n = before + labels.length + 2;
      await request(n);
      assert.equal(received.length, n);
      const streams = received.slice(before + 1);
      const parent = streams.find((r) => !isChild(r));
      const children = labels.map((label) =>
        streams.find((r) => isChild(r) && context(r).includes("audit-" + label))
      );
      assert.ok(parent && children.every(Boolean));
      assert.equal(new Set(children).size, labels.length);
      assert.equal((await tasks()).length, labels.length);
      return { parent, children, n };
    };
    const finished = async (answer, count) => {
      await visible(answer);
      await untilIdle(p);
      assert.equal(received.length, count, "Unexpected extra requests");
      assert.deepEqual(await tasks(), []);
      assert.equal((await events("run_error")).length, 0);
    };

    {
      const { parent, children: [a, b], n } = await start("MAIN_FLOW", "Alpha", "Beta");
      parent.delta("INITIAL_PARTIAL");
      await visible("INITIAL_PARTIAL");
      await send(p, "FIFO_ONE");
      await send(p, "FIFO_TWO");
      await p.getByText("排队待发 (2)").waitFor();
      script.push(silent);
      await send(p, "STEER_FIRST", shortcut + "+Enter");
      const current = await request(n + 1);
      await eventually(() => parent.closed, "Steering did not supersede the old stream");
      assertParent(current, "MAIN_FLOW", "INITIAL_PARTIAL", "STEER_FIRST");
      assert.equal(a.closed || b.closed, false);
      current.delta("NEW_DIRECTION");
      await visible("NEW_DIRECTION");
      await draft(p).fill("private-draft");
      a.finish("FIRST_FINDING");
      await callbacks(["Alpha"]);
      const completed = chat.locator('[data-tool="subagent_callback"]').first();
      await completed.getByText("子 Agent「Alpha」已完成", { exact: true }).waitFor();
      await completed.getByText(/^(?:<0\.1|\d+\.\d)s$/).waitFor();
      assert.doesNotMatch(await completed.innerText(), /\d+ms\b/);
      assert.equal(current.closed || b.closed, false);
      assert.equal(received.length, n + 1);
      script.push(silent);
      finishWithTool(current, "read-once", "fs", { action: "read", path: "sample.txt" });
      const afterTool = await request(n + 2);
      assertParent(afterTool, "MAIN_FLOW", "INITIAL_PARTIAL", "STEER_FIRST", "Beta");
      assertOnce(context(afterTool), "FIRST_FINDING", "NEW_DIRECTION", "Local test token 7419");
      afterTool.delta("SECOND_STAGE");
      await visible("SECOND_STAGE");
      b.finish("SECOND_FINDING");
      await callbacks(["Alpha", "Beta"]);
      assert.equal(received.length, n + 2);
      assert.equal(afterTool.closed, false);
      await capture("stream-and-callbacks");
      script.push(silent);
      afterTool.finish("_END");
      const merged = await request(n + 3);
      assertParent(merged, "STEER_FIRST", "NEW_DIRECTION", "SECOND_STAGE_END");
      assertOnce(context(merged), "FIRST_FINDING", "SECOND_FINDING");
      assert.doesNotMatch(context(merged), /FIFO_ONE|FIFO_TWO|private-draft/);
      script.push("QUEUE_RESULT_ONE", "QUEUE_RESULT_TWO");
      merged.finish("INTEGRATED");
      await finished("QUEUE_RESULT_TWO", n + 5);
      const [one, two] = received.slice(n + 3);
      assertParent(one, "INTEGRATED", "FIFO_ONE");
      assert.doesNotMatch(context(one), /FIFO_TWO/);
      assertParent(two, "QUEUE_RESULT_ONE", "FIFO_TWO");
      assert.equal((await events("interjection_absorbed")).length, 1);
      assert.equal(await draft(p).inputValue(), "private-draft");
      assertOnce(await chat.innerText(), "STEER_FIRST", "INTEGRATED", "FIFO_ONE", "QUEUE_RESULT_ONE",
        "FIFO_TWO", "QUEUE_RESULT_TWO");
      console.log("PASS steering preserves both workers, the active tool and stream, the FIFO queue and the draft");
    }

    {
      const { parent, children: [a, b], n } = await start("FORK_FLOW", "Early", "Late");
      const source = p.locator("[data-conversation-id]").filter({ hasText: "FORK_FLOW" }).first();
      const sourceId = await source.getAttribute("data-conversation-id");
      parent.delta("PARENT_PREFIX");
      await visible("PARENT_PREFIX");
      a.finish("EARLY_FINDING");
      await callbacks(["Early"]);
      await source.click({ button: "right" });
      await p.getByRole("menuitem", { name: "创建分支" }).click();
      await sessionTitle(p).filter({ hasText: "分支" }).waitFor();
      await visible("PARENT_PREFIX");
      assert.equal(await chat.getByRole("button", { name: "查看对话" }).count(), 0);
      assert.equal(parent.closed || b.closed, false);
      b.finish("LATE_FINDING");
      await callbacks(["Early", "Late"]);
      script.push("FORK_ANSWER");
      await send(p, "NEW_FORK_INPUT");
      const branch = await request(n + 1);
      assertOnce(context(branch), "EARLY_FINDING", "PARENT_PREFIX");
      assert.doesNotMatch(context(branch), /LATE_FINDING/);
      await visible("FORK_ANSWER");
      assert.doesNotMatch(await chat.innerText(), /LATE_FINDING/);
      await p.locator('[data-conversation-id="' + sourceId + '"]').click();
      script.push("ORIGINAL_MERGED");
      parent.finish("_SUFFIX");
      const original = await request(n + 2);
      assertOnce(context(original), "EARLY_FINDING", "LATE_FINDING", "PARENT_PREFIX_SUFFIX");
      assert.doesNotMatch(context(original), /NEW_FORK_INPUT|FORK_ANSWER/);
      await finished("ORIGINAL_MERGED", n + 2);
      console.log("PASS fork includes returned worker results exactly once and keeps later callbacks with the original");
    }

    {
      // Hold a real browser tool pending until both callbacks AND steering have reached the owner.
      let navigation;
      const server = createServer((req, res) => {
        if (req.url === "/main-tool") navigation = res;
        else res.writeHead(204).end();
      });
      server.listen(0, "127.0.0.1");
      await once(server, "listening");
      try {
        const { parent, children: [a, b], n } = await start("TOOL_FLOW", "First", "Second");
        finishWithTool(parent, "open-tab", "browser", {
          action: "new_tab", mode: "headless", url: "http://127.0.0.1:" + server.address().port + "/main-tool",
        });
        await eventually(() => navigation, "Browser tool did not start");
        await send(p, "STEER_DURING_TOOL", shortcut + "+Enter");
        await p.getByTitle("取消插队", { exact: true }).waitFor();
        b.finish("B_RESULT");
        a.finish("A_RESULT");
        await callbacks(["First", "Second"]);
        assert.equal(navigation.destroyed, false);
        assert.equal(received.length, n);
        script.push(silent);
        navigation.writeHead(200, { "content-type": "text/html" }).end("<title>MAIN_TOOL_RESULT</title>");
        const next = await request(n + 1);
        assertParent(next, "TOOL_FLOW", "STEER_DURING_TOOL", "MAIN_TOOL_RESULT");
        assertOnce(context(next), "A_RESULT", "B_RESULT");
        next.finish("TOOL_MERGED");
        await finished("TOOL_MERGED", n + 1);
        assert.equal((await events("interjection_absorbed")).length, 1);
        console.log("PASS simultaneous sibling returns and steering join the active browser result without interruption");
      } finally {
        server.closeAllConnections();
        server.close();
      }
    }

    {
      const { parent, children: [a, b], n } = await start("RETRY_FLOW", "Early", "Late");
      script.push(silent);
      await send(p, "STEER_RETRY", shortcut + "+Enter");
      const current = await request(n + 1);
      await eventually(() => parent.closed, "Old request stayed open");
      current.delta("DISCARDED_PARENT_TEXT");
      await visible("DISCARDED_PARENT_TEXT");
      script.push(silent);
      current.res.destroy();
      await eventually(async () => (await events("block_reset")).length > 0, "Missing stream reset");
      a.finish("RETURN_DURING_BACKOFF");
      await callbacks(["Early"]);
      const retried = await request(n + 2);
      assertParent(retried, "RETRY_FLOW", "STEER_RETRY", "Late", "RETURN_DURING_BACKOFF");
      assert.doesNotMatch(context(retried), /DISCARDED_PARENT_TEXT/);
      assert.equal(b.closed, false);
      await capture("reconnected-main");
      script.push(silent);
      finishWithTool(retried, "save-once", "fs", { action: "write", path: "once.txt", content: "ONE_WRITE" });
      const active = await request(n + 3);
      assert.equal(readFileSync(join(workspace, "once.txt"), "utf8"), "ONE_WRITE");
      b.finish("RETURN_AFTER_RECONNECT");
      await callbacks(["Early", "Late"]);
      script.push("RETRY_FINISHED");
      active.finish("RECONNECT_IN_PROGRESS");
      const final = await request(n + 4);
      assertParent(final, "STEER_RETRY", "RECONNECT_IN_PROGRESS");
      assertOnce(context(final), "RETURN_DURING_BACKOFF", "RETURN_AFTER_RECONNECT");
      await finished("RETRY_FINISHED", n + 4);
      assert.doesNotMatch(await chat.innerText(), /DISCARDED_PARENT_TEXT/);
      assert.equal((await events("tool_started")).filter((e) => e.name === "fs").length, 1);
      console.log("PASS the first reconnect incorporates callbacks received during backoff and executes the tool once");
    }

    {
      const { parent, children: [a, b], n } = await start("IDLE_FLOW", "BurstA", "BurstB");
      parent.finish("YIELD_TO_WORKERS");
      await p.getByText("后台任务运行中", { exact: true }).waitFor();
      script.push(silent);
      a.finish("BURST_ONE");
      b.finish("BURST_TWO");
      const wake = await request(n + 1);
      await callbacks(["BurstA", "BurstB"]);
      assertParent(wake, "YIELD_TO_WORKERS", "IDLE_FLOW");
      assertOnce(context(wake), "BURST_ONE", "BURST_TWO");
      wake.delta("CONTINUING_BURST");
      await visible("CONTINUING_BURST");
      script.push(silent);
      await send(p, "STEER_AWAKE", shortcut + "+Enter");
      const steered = await request(n + 2);
      await eventually(() => wake.closed, "Old callback stream did not close on steering");
      assertParent(steered, "STEER_AWAKE", "CONTINUING_BURST");
      assertOnce(context(steered), "BURST_ONE", "BURST_TWO");
      steered.finish("BURST_MERGED");
      await finished("BURST_MERGED", n + 2);
      assert.equal((await events("run_started")).filter((e) => e.runId.startsWith("run-cb-")).length, 1);
      console.log("PASS simultaneous idle returns yield one continuation that accepts a new user directive");
    }

    {
      const { parent, children: [supervisor, direct], n } = await start("TREE_FLOW", "Supervisor", "Direct");
      script.push(silent, silent);
      finishWithTool(supervisor, "delegate", ...worker("Nested"));
      await request(n + 2);
      const children = received.slice(n);
      const nested = children.find((r) => !r.body.messages.some((m) => m.role === "tool"));
      const supervisorNext = children.find((r) => r !== nested);
      assert.ok(nested && supervisorNext && isChild(nested) && isChild(supervisorNext));
      supervisorNext.finish("SUPERVISOR_DONE");
      await callbacks(["Supervisor"]);
      script.push(silent);
      await send(p, "STEER_TREE", shortcut + "+Enter");
      const next = await request(n + 3);
      assertParent(next, "TREE_FLOW", "STEER_TREE", "SUPERVISOR_DONE");
      await eventually(() => parent.closed, "Old owner request stayed open");
      nested.finish("NESTED_DONE");
      direct.finish("DIRECT_DONE");
      await callbacks(["Supervisor", "Nested", "Direct"]);
      assert.equal(next.closed, false);
      script.push("TREE_MERGED");
      next.finish("MAIN_STILL_WORKING");
      const merged = await request(n + 4);
      assertParent(merged, "TREE_FLOW", "STEER_TREE", "MAIN_STILL_WORKING");
      assertOnce(context(merged), "SUPERVISOR_DONE", "NESTED_DONE", "DIRECT_DONE");
      await finished("TREE_MERGED", n + 4);
      console.log("PASS nested and direct results join their active owner after the intermediate worker exits");
    }

    {
      const { parent, children: [child, sibling], n } = await start("RECONNECT_CHILD", "Retrying", "Sibling");
      parent.delta("TRANSIENT_MAIN_FRAGMENT");
      await visible("TRANSIENT_MAIN_FRAGMENT");
      parent.res.destroy();
      await eventually(async () => (await events("block_reset")).length > 0, "Missing main retry event");
      script.push(silent);
      await send(p, "STEER_IN_BACKOFF", shortcut + "+Enter");
      const active = await request(n + 1);
      assertParent(active, "RECONNECT_CHILD", "STEER_IN_BACKOFF");
      assert.doesNotMatch(context(active), /TRANSIENT_MAIN_FRAGMENT/);
      active.delta("WORK_CONTINUES");
      await visible("WORK_CONTINUES");
      await p.getByTitle("Retrying", { exact: true }).click();
      const detail = p.locator("[data-subagent-detail]");
      child.delta("STALE_WORKER_FRAGMENT");
      await detail.getByText("STALE_WORKER_FRAGMENT", { exact: true }).waitFor();
      script.push(silent);
      child.res.end('data: {"error":{"message":"503 temporarily unavailable"}}\n\n');
      sibling.finish("SUCCESSFUL_SIBLING");
      const reconnected = await request(n + 2);
      assert.equal(isChild(reconnected), true, "Main retry timer survived steering");
      assert.match(context(reconnected), /audit-Retrying/);
      assert.doesNotMatch(context(reconnected), /STEER_IN_BACKOFF|STALE_WORKER_FRAGMENT|SUCCESSFUL_SIBLING/);
      await callbacks(["Sibling"]);
      assert.equal(active.closed, false);
      reconnected.finish("WORKER_RECOVERED");
      await callbacks(["Retrying", "Sibling"]);
      await detail.getByText("WORKER_RECOVERED", { exact: true }).waitFor();
      assert.doesNotMatch(await detail.innerText(), /STALE_WORKER_FRAGMENT/);
      await capture("reconnected-worker");
      script.push("CHILD_RETRY_MERGED");
      active.finish("_END");
      const merged = await request(n + 3);
      assertParent(merged, "STEER_IN_BACKOFF", "WORK_CONTINUES_END");
      assertOnce(context(merged), "WORKER_RECOVERED", "SUCCESSFUL_SIBLING");
      assert.doesNotMatch(context(merged), /STALE_WORKER_FRAGMENT|TRANSIENT_MAIN_FRAGMENT/);
      await finished("CHILD_RETRY_MERGED", n + 3);
      assert.doesNotMatch(await chat.innerText(), /STALE_WORKER_FRAGMENT|TRANSIENT_MAIN_FRAGMENT/);
      console.log("PASS steering cancels parent backoff while a child reconnects without replaying stale text");
    }

    {
      const { parent, children: [a, b], n } = await start("ORIGINAL_USER", "BackgroundA", "BackgroundB");
      parent.finish("FIRST_REPLY");
      await p.getByText("后台任务运行中", { exact: true }).waitFor();
      script.push(silent);
      await send(p, "ORDINARY_FOLLOWUP");
      const userTurn = await request(n + 1);
      assertParent(userTurn, "ORIGINAL_USER", "FIRST_REPLY", "ORDINARY_FOLLOWUP");
      userTurn.delta("NORMAL_STREAM");
      await visible("NORMAL_STREAM");
      a.finish("DELAYED_A");
      b.finish("DELAYED_B");
      await callbacks(["BackgroundA", "BackgroundB"]);
      assert.equal(userTurn.closed, false);
      assert.equal(received.length, n + 1);
      script.push("FOLLOWUP_MERGED");
      userTurn.finish("_END");
      const merged = await request(n + 2);
      assertParent(merged, "FIRST_REPLY", "ORDINARY_FOLLOWUP", "NORMAL_STREAM_END");
      assertOnce(context(merged), "DELAYED_A", "DELAYED_B");
      await finished("FOLLOWUP_MERGED", n + 2);
      assertOnce(await chat.innerText(), "ORIGINAL_USER", "FIRST_REPLY", "ORDINARY_FOLLOWUP", "NORMAL_STREAM_END");
      assert.equal((await events("interjection_absorbed")).length, 0);
      assert.equal((await events("run_started")).filter((e) => !e.isSubagentEvent).length, 2);
      console.log("PASS ordinary follow-up while only workers are running keeps both user messages and late results");
    }

    {
      const { parent, children: [a, b], n } = await start("BEFORE_COMPACT", "CompactA", "CompactB");
      parent.finish("BUSY_WORKERS");
      await p.getByText("后台任务运行中", { exact: true }).waitFor();
      script.push(silent);
      await send(p, "/compact");
      const summary = await request(n + 1);
      assert.match(context(summary), /BUSY_WORKERS/);
      await send(p, "AFTER_COMPACT_QUEUE");
      await send(p, "COMPACT_STEERING", shortcut + "+Enter");
      a.finish("FROM_COMPACT_A");
      b.finish("FROM_COMPACT_B");
      await callbacks(["CompactA", "CompactB"]);
      assert.equal(summary.closed, false);
      assert.equal(received.length, n + 1);
      script.push(silent);
      summary.finish("PREVIOUS_SUMMARY");
      const steered = await request(n + 2);
      assertParent(steered, "BEFORE_COMPACT", "PREVIOUS_SUMMARY", "COMPACT_STEERING");
      assertOnce(context(steered), "FROM_COMPACT_A", "FROM_COMPACT_B");
      assert.doesNotMatch(context(steered), /AFTER_COMPACT_QUEUE/);
      script.push("AFTER_COMPACT_DONE");
      steered.finish("COMPACT_MERGED");
      const queued = await request(n + 3);
      assertParent(queued, "COMPACT_MERGED", "AFTER_COMPACT_QUEUE");
      await finished("AFTER_COMPACT_DONE", n + 3);
      assertOnce(await chat.innerText(), "BEFORE_COMPACT", "COMPACT_STEERING", "AFTER_COMPACT_QUEUE", "COMPACT_MERGED");
      console.log("PASS steering and both worker results follow manual compaction before the existing queue");
    }

    {
      const { parent, children: [a, b], n } = await start("STOP_RECONNECT", "Cancelling", "StillRunning");
      await send(p, "HELD_USER_MESSAGE");
      parent.delta("STALE_BEFORE_STOP");
      await visible("STALE_BEFORE_STOP");
      a.delta("STALE_CHILD_BEFORE_STOP");
      a.res.end('data: {"error":{"message":"timeout while streaming"}}\n\n');
      parent.res.destroy();
      await eventually(async () => (await events("block_reset")).length >= 2, "Retry timers were not armed");
      await composerStop(p).click();
      await untilIdle(p);
      await eventually(() => b.closed, "Stop left a sibling connected");
      // Wait beyond both initial backoff windows (1500 ms plus up to 15% jitter).
      await sleep(1900);
      assert.equal(received.length, n, "A retry or queued prompt survived Stop");
      assert.deepEqual(await tasks(), []);
      assert.equal((await events("callback_received")).length, 0);
      script.push("USER_RELEASED_QUEUE");
      await button(p, "发送下一条").click();
      const released = await request(n + 1);
      assertParent(released, "HELD_USER_MESSAGE");
      assert.doesNotMatch(context(released), /STALE_BEFORE_STOP|STALE_CHILD_BEFORE_STOP/);
      await finished("USER_RELEASED_QUEUE", n + 1);
      assertOnce(await chat.innerText(), "HELD_USER_MESSAGE", "USER_RELEASED_QUEUE");
      console.log("PASS Stop cancels both retry timers and a connected sibling without releasing queued work");
    }
  });
});
