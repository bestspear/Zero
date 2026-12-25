import assert from "node:assert/strict";
import { writeFileSync } from "node:fs";
import { join } from "node:path";
import { button, configure, desktop, draft, send, composerStop, untilIdle } from "./helpers.mjs";
import { tools, withRelay } from "./relay.mjs";

const plan = (action, args) => ["plan", { action, ...args }];
const read = path => ["fs", { action: "read", path }];
const history = p => p.getByRole("region", { name: "对话记录", exact: true });
const dock = p => p.locator("[data-plan-dock]");
const currentPlanFromSession = p => p.evaluate(async () => (await window.zeroDesktop.agent.listSessions())[0].currentPlan);
const inlinePlan = '[data-plan-timeline], [data-plan-step], [data-plan-dock], [data-tool="plan"]';

function finishWithPlan(stream, action, args) {
  const [call] = tools(plan(action, args)).tool_calls;
  const delta = { tool_calls: [{ ...call, index: 0 }] };
  stream.res.write("data: " + JSON.stringify({ choices: [{ delta, finish_reason: "tool_calls" }] }) + "\n\n");
  stream.res.end("data: [DONE]\n\n");
}

async function checkPlan(p, expected, shot) {
  await history(p).waitFor();
  if (expected.length) {
    await dock(p).locator("[data-plan-step]").last().waitFor();
    assert.equal(await dock(p).count(), 1);
    const [log, card, input] = await Promise.all([history(p), dock(p), draft(p)].map(el => el.boundingBox()));
    assert.ok(log && card && input && log.y + log.height <= card.y + 1 && card.y + card.height <= input.y + 1,
      "The only goal panel must be between the message history and the input");
    const rows = await dock(p).locator("[data-plan-step]").evaluateAll(nodes =>
      nodes.map(el => [el.dataset.planStep, el.dataset.stepStatus]));
    assert.deepEqual(rows, expected);
  } else {
    await dock(p).waitFor({ state: "detached" });
  }
  assert.equal(await history(p).locator(inlinePlan).count(), 0, "Plan UI leaked into the conversation");
  if (shot && process.env.ZERO_PLAN_SHOTS) {
    await p.screenshot({ path: join(process.env.ZERO_PLAN_SHOTS, shot + ".png"), scale: "css", animations: "disabled" });
  }
}

await withRelay(async ({ url, script, received, request }) => {
  await desktop(async ({ page: p, workspace, app }, restart) => {
    const goal = "只读核对七月采购报价，给出含税总额。";
    const clue = "索引列出七月含税汇总表 july.csv";
    writeFileSync(join(workspace, "index.txt"), clue);
    writeFileSync(join(workspace, "july.csv"), "月份,含税总额\n七月,2150");
    const index = { id: "index", title: "读取报价索引", status: "in_progress" };
    const slow = { id: "manual", title: "逐笔手动汇总报价", status: "pending" };
    const verify = { id: "verify", title: "核对汇总表的月份和税额", status: "in_progress", anchor: clue };
    const result = { id: "result", title: "报告含税总额", status: "pending" };
    const pinnedPlan = (r) => {
      // A replaced step can remain in history, but cannot remain a current objective.
      const pinned = r.body.messages.at(-1).content.match(/<pinned_core_context>([\s\S]*?)<\/pinned_core_context>/)?.[1];
      assert.ok(pinned?.includes(goal), "Plan revision lost the user's objective");
      const section = pinned.split("## Current Plan")[1].split("## Skills")[0];
      assert.ok(section.includes(index.title));
      assert.ok(section.includes(clue));
      return section;
    };
    const checkInserted = async (shot) => {
      await dock(p).locator('[data-plan-step="verify"] [data-plan-anchor]').filter({ hasText: clue }).waitFor();
      await checkPlan(p, [["index", "done"], ["verify", "in_progress"], ["manual", "pending"]], shot);
      assert.ok(!(await history(p).innerText()).includes(verify.title));
    };

    await configure(p, url + "/v1", "fixture");
    script.push(
      tools(plan("set", { steps: [index, slow] }), read("index.txt")),
      tools(
        plan("update", { steps: [{ id: index.id, status: "done" }] }),
        plan("add", {
          steps: [{ ...verify, before: slow.id }],
          reason: "优先核对现成汇总表，避免重复计算",
        })
      ),
      { silent: true }
    );
    await send(p, goal);
    assert.ok((await request(2)).body.messages.at(-1).content.includes(clue));
    const inserted = pinnedPlan(await request(3));
    assert.ok(inserted.includes(verify.title) && inserted.indexOf(verify.title) < inserted.indexOf(slow.title));
    await checkInserted("pending");
    await app.evaluate(({ BrowserWindow }) => {
      const win = BrowserWindow.getAllWindows().find(w => w.isVisible());
      win.setSize(...win.getMinimumSize());
    });
    await send(p, "稍后再处理这个问题");
    const queue = p.getByText("排队待发 (1)", { exact: true });
    await queue.waitFor();
    await checkInserted("queued");
    const queuedLabel = await queue.boundingBox();
    assert.ok(queuedLabel.y + queuedLabel.height <= (await dock(p).boundingBox()).y);
    const toggle = dock(p).getByRole("button");
    await toggle.click();
    await dock(p).locator("[data-plan-step]").first().waitFor({ state: "detached" });
    assert.ok((await toggle.innerText()).includes(verify.title));
    await toggle.click();
    await checkInserted();
    await p.getByTitle("移出队列").click();
    await queue.waitFor({ state: "detached" });
    assert.equal(received.length, 3);
    console.log("PASS a queued prompt stays above the collapsible goal panel at minimum window size");
    await composerStop(p).click();
    await button(p, "继续执行").waitFor();
    await untilIdle(p);
    ({ page: p } = await restart());
    await button(p, "继续执行").waitFor();
    await checkInserted();
    assert.equal((await currentPlanFromSession(p))[1].anchor, clue);
    console.log("PASS a tool finding becomes an earlier plan step and stays visible across pause and restart");

    const answer = "七月采购报价含税总额为 2150 元。";
    script.push(
      "已找到报价索引。",
      tools(plan("set", {
        steps: [{ ...index, status: "done" }, verify, result],
        reason: "直接从汇总表核对七月含税总额",
      }), read("july.csv")),
      tools(plan("update", { steps: [
        { id: verify.id, status: "done" },
        { id: result.id, status: "done" },
      ] })),
      answer
    );
    await button(p, "继续执行").click();
    assert.ok(pinnedPlan(await request(4)).includes(slow.title));
    assert.match((await request(5)).body.messages.at(-1).content, /\[Plan Gate\]/);
    const revised = await request(6);
    assert.match(revised.body.messages.at(-1).content, /七月,2150/);
    const active = pinnedPlan(revised);
    assert.ok(active.includes(verify.title) && active.includes(result.title));
    assert.ok(!active.includes(slow.title));
    assert.ok(!pinnedPlan(await request(7)).includes(slow.title));
    await p.getByText(answer, { exact: true }).last().waitFor();
    await untilIdle(p);
    assert.deepEqual((await currentPlanFromSession(p)).map(s => [s.id, s.status, s.anchor]), [
      ["index", "done", undefined], ["verify", "done", clue], ["result", "done", undefined],
    ]);
    await checkPlan(p, []);
    assert.equal(await history(p).locator('[data-tool="fs"]').count(), 2);
    assert.ok(!(await history(p).innerText()).includes(slow.title));
    assert.equal(received.length, 7);
    console.log("PASS an unfinished answer prompts replanning, replacement keeps verified work and resolves the original goal");

    // Conversations saved before the dock-only UI contain both kinds of inline plan blocks.
    await p.addInitScript(() => {
      const key = "zero.workspaceState.v2";
      const state = JSON.parse(localStorage.getItem(key));
      const chat = state.conversations.find(c => c.id === state.activeConversationId);
      const reply = chat.messages.find(m => m.role === "assistant");
      reply.blocks.unshift(
        { kind: "steps", id: "legacy", steps: [{ id: "old", title: "旧目标不应重现", status: "pending" }] },
        { kind: "tool_call", id: "old-set", name: "plan", category: "mcp", status: "success", input: {}, summary: "旧计划调用" }
      );
      localStorage.setItem(key, JSON.stringify(state));
    });
    await p.reload();
    await history(p).getByText(answer, { exact: true }).waitFor();
    await checkPlan(p, []);
    assert.doesNotMatch(await history(p).innerText(), /旧计划调用|旧目标不应重现/);
    console.log("PASS old inline plan and tool cards stay hidden without losing the saved reply");
  });
});

await withRelay(async ({ url, script, received, request }) => {
  await desktop(async ({ page: p }, restart) => {
    await configure(p, url + "/v1", "fixture");
    const failed = [
      { id: "old", title: "查阅旧清单", status: "failed", anchor: "旧清单已移走" },
      { id: "backup", title: "检查备份目录", status: "failed", anchor: "备份未同步" },
    ];
    const fallback = { id: "sample", title: "读取现有样本", status: "in_progress", anchor: "sample.txt" };
    script.push(tools(plan("set", { steps: failed })), "两条路径都没有找到编号。", { silent: true });
    await send(p, "查找测试样本编号。");
    const recovery = await request(3);
    assert.match(recovery.body.messages.at(-1).content, /\[Plan Recovery\]/);
    for (const step of failed) assert.ok(recovery.body.messages.at(-1).content.includes(step.title));
    await checkPlan(p, [["old", "failed"], ["backup", "failed"]], "failed");
    assert.equal(await dock(p).locator('[data-plan-anchor]').count(), 2);

    // Resolve the held recovery request with a replacement plan. No second user send.
    script.push(tools(read("sample.txt")), { silent: true });
    finishWithPlan(recovery, "set", { steps: [fallback], reason: "直接核对项目中的样本" });
    const revision = await request(5);
    assert.match(revision.body.messages.at(-1).content, /Local test token 7419/);
    await dock(p).getByText(fallback.title, { exact: true }).waitFor();
    await checkPlan(p, [["sample", "in_progress"]], "revised");
    script.push("已核对样本编号 7419。");
    finishWithPlan(revision, "update", { steps: [{ id: fallback.id, status: "done" }] });
    await history(p).getByText("已核对样本编号 7419。", { exact: true }).waitFor();
    await untilIdle(p);
    assert.equal(received.length, 6);
    assert.doesNotMatch(await history(p).innerText(), /两条路径都没有找到编号|Plan Recovery/);
    await checkPlan(p, [], "recovered");
    script.push({ silent: true });
    await send(p, "简要说明来源。");
    const next = await request(7);
    await checkPlan(p, []);
    assert.doesNotMatch(await history(p).innerText(), /查阅旧清单|检查备份目录|读取现有样本/);
    next.finish("来源是项目样本。");
    await history(p).getByText("来源是项目样本。", { exact: true }).waitFor();
    await untilIdle(p);
    console.log("PASS failed goals recover in one turn and the next prompt shows no stale plan");

    const blocked = { id: "missing", title: "核实八月报价", status: "failed", anchor: "缺少八月原件" };
    const report = "请提供八月原始报价单。";
    script.push(tools(plan("set", { steps: [blocked] })), "没有八月报价。", report);
    await send(p, "核实八月的含税总额。");
    assert.match((await request(10)).body.messages.at(-1).content, /\[Plan Recovery\]/);
    await history(p).getByText(report, { exact: true }).waitFor();
    await untilIdle(p, 5000);
    await checkPlan(p, [["missing", "failed"]], "blocked");
    ({ page: p } = await restart());
    await history(p).getByText(report, { exact: true }).waitFor();
    await checkPlan(p, [["missing", "failed"]]);
    await dock(p).getByText(blocked.anchor, { exact: true }).waitFor();
    assert.equal(received.length, 10);
    assert.doesNotMatch(await history(p).innerText(), /没有八月报价|Plan Recovery/);
    script.push("你好。");
    await send(p, "你好");
    await history(p).getByText("你好。", { exact: true }).waitFor();
    await untilIdle(p, 5000);
    assert.equal(received.length, 11);
    await checkPlan(p, [["missing", "failed"]]);
    console.log("PASS a blocked goal stays above the input after restart without triggering a loop on a greeting");

    // A later turn can work on the same failed step. Hold each response so
    // the intermediate dock state is observed before the next tool call.
    script.push({ silent: true }, { silent: true }, { silent: true });
    await send(p, "八月原件已经补齐，请继续核对原来的目标。");
    const resumed = await request(12);
    const pinned = resumed.body.messages.at(-1).content.split("## Current Plan").at(-1);
    assert.match(pinned, /\[!\] missing: 核实八月报价/);
    assert.match(pinned, /same id.*in_progress.*done/);
    finishWithPlan(resumed, "update", { steps: [{ id: blocked.id, status: "in_progress", anchor: "复核补件中" }] });
    const checking = await request(13);
    await dock(p).getByText("复核补件中", { exact: true }).waitFor();
    await checkPlan(p, [["missing", "in_progress"]]);
    assert.doesNotMatch(await dock(p).innerText(), /失败|缺少八月原件/);
    finishWithPlan(checking, "update", { steps: [{ id: blocked.id, status: "completed", anchor: "原件已核实" }] });
    const resolved = await request(14);
    await checkPlan(p, []);
    assert.match(resolved.body.messages.at(-1).content, /\[x\] missing: 核实八月报价.*原件已核实/);
    resolved.finish("八月原件已核实。");
    await history(p).getByText("八月原件已核实。", { exact: true }).waitFor();
    await untilIdle(p);
    assert.equal(received.length, 14);
    ({ page: p } = await restart());
    await history(p).getByText("八月原件已核实。", { exact: true }).waitFor();
    await checkPlan(p, []);
    assert.deepEqual(await currentPlanFromSession(p), [{ ...blocked, status: "done", anchor: "原件已核实" }]);
    console.log("PASS the same failed ID reopens, completes and stays resolved after restart");
  });
});
