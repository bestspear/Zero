import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { createRequire } from "node:module";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { after, test } from "node:test";
import { build } from "esbuild";

const root = mkdtempSync(join(tmpdir(), "zero-plan-"));
after(() => rmSync(root, { recursive: true, force: true }));
const outfile = join(root, "tools.cjs");
await build({ entryPoints: ["electron/agent/coreTools.ts"], platform: "node", bundle: true, outfile });
const { CORE_TOOL_SCHEMAS, executeCoreTool } = createRequire(import.meta.url)(outfile);

function fixture() {
  const session = {
    id: "reports",
    role: "primary",
    originalUserRequest: "整理本月项目报告并核对总数",
    currentPlan: [
      { id: "s-1", title: "确定报告范围", status: "done", anchor: "本月项目清单" },
      { id: "scan", title: "逐份核对所有报告", status: "in_progress" },
      { id: "draft", title: "撰写汇总", status: "pending" },
    ],
  };
  const writes = [];
  const events = [];
  const call = args => executeCoreTool("plan", args, {
    signal: new AbortController().signal,
    session,
    sessionStore: { setPlan: (id, steps) => writes.push({ id, steps: structuredClone(steps) }) },
    onPlanUpdated: steps => events.push(structuredClone(steps)),
  });
  const edit = async (args) => {
    const count = writes.length;
    const result = await call(args);
    assert.equal(result.ok, true, result.output);
    const output = JSON.parse(result.output);
    assert.equal(writes.length, count + 1);
    assert.equal(events.length, count + 1);
    assert.deepEqual(writes.at(-1), { id: session.id, steps: session.currentPlan });
    assert.deepEqual(events.at(-1), session.currentPlan);
    assert.deepEqual(output.steps, JSON.parse(JSON.stringify(session.currentPlan)));
    return output;
  };
  return { session, writes, events, call, edit };
}

test("all plan actions use one steps format, while initial worker steps require titles", () => {
  const params = CORE_TOOL_SCHEMAS.find(tool => tool.name === "plan").parameters;
  const fields = params.properties;
  assert.deepEqual(Object.keys(fields), ["action", "steps", "reason"]);
  assert.deepEqual(fields.action.enum, ["set", "update", "add", "remove", "move", "clear"]);
  assert.deepEqual(Object.keys(fields.steps.items.properties), ["id", "title", "status", "anchor", "before", "after"]);
  assert.equal(params.additionalProperties, false);
  assert.equal(fields.steps.items.additionalProperties, false);
  assert.equal(fields.steps.minItems, 1);
  const worker = CORE_TOOL_SCHEMAS.find(tool => tool.name === "subagent").parameters.properties.initialPlan;
  assert.deepEqual(worker.items.required, ["title"]);
  assert.ok(!worker.items.properties.before);
});

test("add, move, update and remove accept batches without resending the plan", async () => {
  const { edit } = fixture();
  const ids = result => result.steps.map(s => s.id);
  const added = await edit({ action: "add", reason: "核对两处来源", steps: [
    { title: "核对汇总表", after: "scan", anchor: "汇总表" },
    { id: "s-4", title: "核对日期", after: "scan" },
    { id: "intro", title: "核对范围", before: "s-1" },
  ] });
  assert.deepEqual(ids(added), ["intro", "s-1", "scan", "s-5", "s-4", "draft"]);
  assert.equal(added.reason, "核对两处来源");
  const moved = await edit({ action: "move", steps: [
    { id: "s-5", before: "scan" }, { id: "intro", after: "draft" },
  ] });
  assert.deepEqual(ids(moved), ["s-1", "s-5", "scan", "s-4", "draft", "intro"]);
  assert.equal(moved.steps[1].anchor, "汇总表");
  const revised = await edit({ action: "update", steps: [
    { id: "scan", status: "done", anchor: "清单已核对" },
    { id: "s-5", status: "in_progress", after: "scan", anchor: "" },
  ] });
  assert.deepEqual(ids(revised), ["s-1", "scan", "s-5", "s-4", "draft", "intro"]);
  assert.equal(revised.completedCount, 2);
  assert.equal(revised.inProgressCount, 1);
  assert.ok(!revised.steps[2].anchor);
  const removed = await edit({ action: "remove", steps: [{ id: "intro" }, { id: "s-4" }] });
  assert.deepEqual(ids(removed), ["s-1", "scan", "s-5", "draft"]);
  assert.equal(removed.steps[1].anchor, "清单已核对");
});

test("a mixed update names the new ID and explains how to retry without losing progress", async () => {
  const { session, writes, events, call, edit } = fixture();
  const before = structuredClone(session.currentPlan);
  const done = { id: "scan", status: "done", anchor: "全部核对" };
  const next = { id: "audit", title: "复核数据", status: "in_progress" };
  const rejected = await call({ action: "update", steps: [done, next] });
  assert.equal(rejected.ok, false);
  const details = JSON.parse(rejected.output);
  assert.match(details.error, /update\.steps\[1\]\.id.*audit.*add.*title/);
  assert.deepEqual(details.currentStepIds, ["s-1", "scan", "draft"]);
  assert.deepEqual(session.currentPlan, before);
  assert.equal(writes.length + events.length, 0);
  await edit({ action: "add", steps: [{ ...next, after: "scan" }] });
  const result = await edit({ action: "update", steps: [done] });
  assert.equal(result.completedCount, 2);
  assert.deepEqual(result.steps.map(s => s.status), ["done", "done", "in_progress", "pending"]);
});

test("validation identifies the offending field and leaves the entire plan untouched", async () => {
  const { session, writes, events, call } = fixture();
  const before = structuredClone(session.currentPlan);
  const step = { id: "scan", status: "done" };
  for (const [args, problem] of [
    [{ steps: [step] }, /action.*set.*update/],
    [{ action: "clear", steps: [step] }, /clear takes no steps/],
    [{ action: "set", steps: [step] }, /set\.steps\[0\]\.title/],
    [{ action: "update", steps: [step], updates: [step] }, /update\.updates.*steps/],
    [{ action: "update", steps: [step], status: "done" }, /update\.status.*steps/],
    [{ action: "update", steps: [step, step] }, /steps\[1\]\.id duplicates/],
    [{ action: "update", steps: [{ status: "done" }] }, /steps\[0\]\.id/],
    [{ action: "update", steps: [{ id: "scan" }] }, /steps\[0\].*status/],
    [{ action: "update", steps: [{ ...step, status: "complete" }] }, /\.status.*done/],
    [{ action: "update", steps: [{ ...step, note: "OK" }] }, /\.note.*anchor/],
    [{ action: "update", steps: [{ ...step, id: "逐份核对所有报告" }] }, /\.id.*current ID/],
    [{ action: "add", steps: [{}] }, /\.title/],
    [{ action: "add", steps: [{ title: "核对", before: "scan", after: "draft" }] }, /before or after/],
    [{ action: "move", steps: [{ id: "scan" }] }, /before or after/],
    [{ action: "move", steps: [{ id: "scan", after: "scan" }] }, /\.after.*different/],
    [{ action: "move", steps: [{ id: "scan", before: "missing" }] }, /\.before.*missing/],
    [{ action: "remove", steps: [{ id: "scan" }, { id: "gone" }] }, /steps\[1\]\.id.*gone/],
    [{ action: "remove", steps: [step] }, /\.status.*id/],
    [{ action: "update", reason: 1, steps: [step] }, /reason.*text/],
  ]) {
    const result = await call(args);
    assert.equal(result.ok, false, JSON.stringify(args));
    assert.match(JSON.parse(result.output).error, problem);
    assert.deepEqual(session.currentPlan, before);
  }
  assert.equal(writes.length + events.length, 0);
});

test("a better report source can replace the route while keeping the goal and verified evidence", async () => {
  const { session, edit } = fixture();
  const original = session.originalUserRequest;
  const { steps } = await edit({
    action: "set",
    reason: "已找到按月汇总的索引，先核对索引可减少重复读取",
    steps: [
      session.currentPlan[0],
      { id: "index", title: "核对索引覆盖范围", status: "in_progress", anchor: "月报索引.csv" },
      { id: "draft", title: "按索引汇总数量", status: "pending", anchor: "核对项目清单与索引总数" },
    ],
  });
  assert.deepEqual(steps.map(s => s.id), ["s-1", "index", "draft"]);
  assert.deepEqual(steps.map(s => s.anchor), ["本月项目清单", "月报索引.csv", "核对项目清单与索引总数"]);
  assert.equal(steps[0].status, "done");
  assert.equal(session.originalUserRequest, original);
});

test("add before and after steps, reorder a batch, then revise and clear one anchor", async () => {
  const { edit, events } = fixture();
  const added = await edit({
    action: "add", beforeStepId: "scan", title: "核对索引", anchor: "月报索引.csv",
  });
  const indexId = added.steps[1].id;
  assert.ok(indexId && !["s-1", "scan", "draft"].includes(indexId));
  assert.equal(added.steps[1].anchor, "月报索引.csv");
  const more = await edit({
    action: "add", stepId: "audit", afterStepId: indexId, title: "抽查日期", anchor: "修订记录",
  });
  assert.deepEqual(more.steps.map(s => s.id), ["s-1", indexId, "audit", "scan", "draft"]);
  const moved = await edit({
    action: "update",
    updates: [
      { stepId: "scan", status: "skipped", afterStepId: "1" },
      { stepId: "audit", beforeStepId: indexId, status: "in_progress", anchor: "索引更新日期有差异" },
      { stepId: "1", title: "确认当月项目清单" },
    ],
  });
  assert.deepEqual(moved.steps.map(s => s.id), ["s-1", "scan", "audit", indexId, "draft"]);
  assert.equal(moved.steps[0].title, "确认当月项目清单");
  assert.equal(moved.steps[0].anchor, "本月项目清单");
  assert.equal(moved.steps[1].status, "skipped");
  assert.equal(moved.steps[2].status, "in_progress");
  assert.equal(moved.steps[2].anchor, "索引更新日期有差异");
  const revised = await edit({ action: "update", stepId: "audit", afterStepId: indexId, anchor: "" });
  assert.deepEqual(revised.steps.map(s => s.id), ["s-1", "scan", indexId, "audit", "draft"]);
  assert.equal(revised.steps[2].anchor, "月报索引.csv");
  assert.ok(!revised.steps[3].anchor);
  assert.equal(events[2][2].anchor, "索引更新日期有差异");
  const trimmed = await edit({ action: "remove", stepId: "scan" });
  assert.deepEqual(trimmed.steps.map(s => s.id), ["s-1", indexId, "audit", "draft"]);
  assert.deepEqual((await edit({ action: "clear" })).steps, []);
});

test("set preserves evidence for explicitly retained steps, never for a new task reusing an ID", async () => {
  const { edit } = fixture();
  const { steps } = await edit({ action: "set", steps: [
    { id: "s-1", title: "确定报告范围" },
    { title: "核对项目名称" },
    { id: "scan", title: "检查汇总表" },
    { id: "s-2", title: "整理结论" },
  ] });
  assert.equal(steps[0].status, "done");
  assert.equal(steps[0].anchor, "本月项目清单");
  assert.equal(steps[1].id, "s-3");
  assert.equal(steps[2].status, "pending");
  const replaced = await edit({ action: "set", steps: [{ id: "s-1", title: "复核月份" }] });
  assert.deepEqual(replaced.steps, [{ id: "s-1", title: "复核月份", status: "pending" }]);
});

test("a failed check remains unresolved even if all other report steps are finished", async () => {
  const { edit } = fixture();
  const result = await edit({
    action: "update", updates: [
      { stepId: "scan", status: "failed", anchor: "缺少一份报告" },
      { stepId: "draft", status: "skipped" },
    ],
  });
  assert.equal(result.failedCount, 1);
  assert.equal(result.allResolved, false);
  const retried = await edit({ action: "update", stepId: "scan", status: "done", anchor: "已补齐报告" });
  assert.equal(retried.allResolved, true);
});

test("failed steps can reopen, fail again or finish directly without replacing their IDs", async () => {
  const { edit, events } = fixture();
  const update = (...steps) => edit({ action: "update", steps });
  const blocked = await update(
    { id: "scan", status: "failed", anchor: "缺少一份报告" },
    { id: "draft", status: "failed", anchor: "缺少模板" }
  );
  assert.equal(blocked.remainingCount, 2);
  assert.equal(blocked.failedCount, 2);
  const retry = await update(
    { id: "scan", status: "in_progress", anchor: "补件核对中" },
    { id: "draft", status: "completed", anchor: "模板已补齐，汇总已写好" }
  );
  assert.deepEqual(retry.steps.map(s => s.status), ["done", "in_progress", "done"]);
  assert.equal(retry.failedCount, 0);
  assert.equal(retry.remainingCount, 1);
  assert.equal(retry.completedCount, 2);
  const again = await update({ id: "scan", status: "failed", anchor: "补件日期有误" });
  assert.equal(again.failedCount, 1);
  assert.equal(again.allResolved, false);
  const verified = await update({ id: "scan", status: "done", anchor: "日期已核实" });
  assert.deepEqual(verified.steps[1], { id: "scan", title: "逐份核对所有报告", status: "done", anchor: "日期已核实" });
  assert.deepEqual(verified.steps.map(s => s.id), ["s-1", "scan", "draft"]);
  assert.equal(verified.remainingCount, 0);
  assert.equal(verified.allResolved, true);
  assert.deepEqual(events.map(steps => steps[1].status), ["failed", "in_progress", "failed", "done"]);
});

test("invalid edits leave the report plan, persisted copy and UI unchanged and return usable IDs", async () => {
  const { session, writes, events, call } = fixture();
  const before = structuredClone(session);
  for (const args of [
    { action: "unknown" },
    { action: "set" },
    { action: "set", steps: [] },
    { action: "set", steps: [null] },
    { action: "set", steps: [{ title: "A", id: "match" }, { title: "B", id: "match" }] },
    { action: "set", steps: [{ title: " " }] },
    { action: "update", stepId: "draft", status: "unknown" },
    { action: "update", stepId: "draft", beforeStepId: "draft" },
    { action: "add", stepId: "draft", title: "Still drafting" },
    { action: "add", title: "New", beforeStepId: "scan", afterStepId: "draft" },
    { action: "add", title: "抽查日期", beforeStepId: "missing" },
    { action: "add", title: "抽查日期", afterStepId: "missing" },
    { action: "update", stepId: "scan", beforeStepId: "missing" },
    { action: "remove", stepId: "missing" },
    { action: "update", updates: [
      { stepId: "scan", status: "skipped" },
      { stepId: "missing", status: "in_progress" },
    ] },
    { action: "update", updates: [
      { stepId: "draft", title: "汇总报告", beforeStepId: "scan", anchor: "汇总表" },
      { stepId: "scan", afterStepId: "missing" },
    ] },
  ]) {
    const result = await call(args);
    const label = JSON.stringify(args);
    assert.equal(result.ok, false, label);
    assert.deepEqual(session, before, label);
    assert.deepEqual(writes, [], label);
    assert.deepEqual(events, [], label);
    assert.match(result.output, /s-1/, label);
  }
});
