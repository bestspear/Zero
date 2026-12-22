import assert from "node:assert/strict";
import { writeFileSync } from "node:fs";
import { join } from "node:path";
import { button, configure, desktop, send, topStop, untilIdle } from "./helpers.mjs";
import { tools, withRelay } from "./relay.mjs";

await withRelay(async ({ url, script, received, request }) => {
  await desktop(async ({ page: p, workspace }, restart) => {
    const goal = "只读核对七月采购报价，给出含税总额。";
    const clue = "索引列出七月含税汇总表 july.csv";
    writeFileSync(join(workspace, "index.txt"), clue);
    writeFileSync(join(workspace, "july.csv"), "月份,含税总额\n七月,2150");
    const index = { id: "index", title: "读取报价索引", status: "in_progress" };
    const slow = { id: "manual", title: "逐笔手动汇总报价", status: "pending" };
    const verify = { id: "verify", title: "核对汇总表的月份和税额", status: "in_progress", anchor: clue };
    const result = { id: "result", title: "报告含税总额", status: "pending" };
    const plan = (action, args) => ["plan", { action, ...args }];
    const read = path => ["fs", { action: "read", path }];
    const currentPlan = () => p.evaluate(async () => (await window.zeroDesktop.agent.listSessions())[0].currentPlan);
    const dock = () => p.locator("[data-plan-dock]");
    const timeline = () => p.locator("[data-plan-timeline]").last();
    const pinnedPlan = (r) => {
      // A replaced step can remain in history, but cannot remain a current objective.
      const pinned = r.body.messages.at(-1).content.match(/<pinned_core_context>([\s\S]*?)<\/pinned_core_context>/)?.[1];
      assert.ok(pinned?.includes(goal), "Plan revision lost the user's objective");
      const section = pinned.split("## Current Plan")[1].split("## Skills")[0];
      assert.ok(section.includes(index.title));
      assert.ok(section.includes(clue));
      return section;
    };
    const checkInserted = async () => {
      for (const card of [dock(), timeline()]) {
        await card.locator('[data-plan-step="verify"][data-step-status="in_progress"] [data-plan-anchor]')
          .filter({ hasText: clue }).waitFor();
        assert.deepEqual(await card.locator("[data-plan-step]").evaluateAll(rows => rows.map(r => r.dataset.planStep)),
          ["index", "verify", "manual"]);
      }
    };

    await configure(p, url + "/v1", "fixture");
    script.push(
      tools(plan("set", { steps: [index, slow] }), read("index.txt")),
      tools(
        plan("update", { stepId: index.id, status: "done" }),
        plan("add", {
          stepId: verify.id, title: verify.title, status: verify.status, anchor: clue,
          beforeStepId: slow.id, reason: "优先核对现成汇总表，避免重复计算",
        })
      ),
      { silent: true }
    );
    await send(p, goal);
    assert.ok((await request(2)).body.messages.at(-1).content.includes(clue));
    const inserted = pinnedPlan(await request(3));
    assert.ok(inserted.includes(verify.title) && inserted.indexOf(verify.title) < inserted.indexOf(slow.title));
    await checkInserted();
    await topStop(p).click();
    await button(p, "继续执行").waitFor();
    await untilIdle(p);
    ({ page: p } = await restart());
    await button(p, "继续执行").waitFor();
    await checkInserted();
    assert.equal((await currentPlan())[1].anchor, clue);
    console.log("PASS a tool finding becomes an earlier plan step and stays visible across pause and restart");

    const answer = "七月采购报价含税总额为 2150 元。";
    script.push(
      "已找到报价索引。",
      tools(plan("set", {
        steps: [{ ...index, status: "done" }, verify, result],
        reason: "直接从汇总表核对七月含税总额",
      }), read("july.csv")),
      tools(plan("update", { updates: [
        { stepId: verify.id, status: "done" },
        { stepId: result.id, status: "done" },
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
    assert.deepEqual((await currentPlan()).map(s => [s.id, s.status, s.anchor]), [
      ["index", "done", undefined], ["verify", "done", clue], ["result", "done", undefined],
    ]);
    assert.equal(await dock().count(), 0);
    assert.equal(await timeline().locator('[data-step-status="done"]').count(), 3);
    assert.ok(!(await timeline().innerText()).includes(slow.title));
    assert.equal(received.length, 7);
    console.log("PASS an unfinished answer prompts replanning, replacement keeps verified work and resolves the original goal");
  });
});
