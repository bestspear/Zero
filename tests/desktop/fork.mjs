import assert from "node:assert/strict";
import { existsSync, mkdirSync, rmdirSync } from "node:fs";
import { join } from "node:path";
import {
  answerRemoval, button, composerStop, configure, desktop, draft,
  renameActiveSession, send, sessionTitle, shortcut, untilIdle,
} from "./helpers.mjs";
import { eventually, tools, withRelay } from "./relay.mjs";

const context = (r) => JSON.stringify(r.body.messages);
const sourceOnly = /SOURCE_END|SOURCE_QUEUE|SOURCE_DRAFT/;

function assertForkContext(r) {
  assert.equal(r.body.model, "model-b");
  for (const marker of ["FORK_ROOT", "ANSWER_BEFORE", "FORK_TURN", "BRANCH_ONLY"]) {
    assert.ok(context(r).includes(marker), "Fork lost " + marker);
  }
  const messages = r.body.messages;
  const tool = messages.findIndex((m) => m.role === "tool" && m.content.includes("Local test token 7419"));
  assert.ok(tool > 0, "Missing inherited file read");
  assert.equal(messages[tool - 1].tool_calls[0].id, messages[tool].tool_call_id);
  assert.equal(messages.filter((m) => m.role === "assistant" && m.content === "FORK_PREFIX").length, 1);
  assert.doesNotMatch(context(r), sourceOnly);
}

await withRelay(async ({ url, received, request, script }) => {
  await desktop(async ({ app, page: p, workspace }, restart) => {
    const sessions = () => p.evaluate(() => window.zeroDesktop.agent.listSessions());
    const active = () => p.evaluate(() => window.zeroDesktop.agent.listActiveRuns());
    const chat = () => p.getByRole("region", { name: "对话记录" });
    const visible = (label) => chat().getByText(label, { exact: true }).waitFor();
    const title = () => sessionTitle(p);
    const row = (id) => p.locator(`[data-conversation-id="${id}"]`);
    const item = (name) => p.getByRole("menuitem", { name, exact: true });
    const fork = async (source) => {
      const before = await sessions();
      const count = received.length;
      await row(source.id).hover();
      assert.equal(await row(source.id).getByTitle("删除", { exact: true }).count(), 0);
      await row(source.id).click({ button: "right" });
      await item("创建分支").waitFor();
      await item("删除").waitFor();
      if (process.env.ZERO_FORK_SHOTS) {
        await p.screenshot({ path: join(process.env.ZERO_FORK_SHOTS, "fork-" + count + ".png"), scale: "css" });
      }
      await item("创建分支").click();
      await title().filter({ hasText: "分支" }).waitFor();
      const created = (await sessions()).filter((s) => !before.some((old) => old.id === s.id));
      assert.equal(created.length, 1);
      const [branch] = created;
      await row(branch.id).filter({ hasText: "分支" }).waitFor();
      assert.equal(await title().innerText(), branch.title);
      assert.equal(branch.workspacePath, workspace);
      assert.equal(branch.role, "primary");
      assert.equal(branch.model, "model-b");
      assert.equal(branch.providerId, source.providerId);
      assert.equal(branch.originalUserRequest, source.originalUserRequest);
      assert.equal(branch.compactionCount, source.compactionCount);
      assert.equal(await draft(p).inputValue(), "");
      assert.equal(await composerStop(p).isVisible(), false);
      assert.equal(received.length, count, "Fork submitted a model request");
      return branch;
    };

    await configure(p, url + "/v1", "fixture");
    await button(p, "fixture").click();
    await button(p, "model-b").click();
    script.push("ANSWER_BEFORE", tools(["fs", { action: "read", path: "sample.txt" }]), { silent: true });
    await send(p, "FORK_ROOT");
    await visible("ANSWER_BEFORE");
    await untilIdle(p);
    await send(p, "FORK_TURN");
    const stream = await request(3);
    assert.match(context(stream), /Local test token 7419/);
    stream.delta("FORK_PREFIX");
    await visible("FORK_PREFIX");
    const [source] = await sessions();
    const running = await active();
    assert.deepEqual(running.map((r) => r.conversationId), [source.id]);
    await send(p, "SOURCE_QUEUE");
    await p.getByText("排队待发 (1)").waitFor();
    await draft(p).fill("SOURCE_DRAFT");

    const branch = await fork(source);
    await visible("FORK_ROOT");
    await visible("ANSWER_BEFORE");
    await visible("FORK_TURN");
    await visible("FORK_PREFIX");
    assert.equal(await p.getByText("排队待发 (1)").count(), 0);
    assert.deepEqual(await active(), running);
    assert.equal(stream.closed, false);
    script.push({ silent: true });
    await send(p, "BRANCH_ONLY");
    const childStream = await request(4);
    assertForkContext(childStream);
    assert.deepEqual((await active()).map((r) => r.conversationId).sort(), [source.id, branch.id].sort());

    // Finish the source and drain its queue while the branch still has a live response.
    script.push("SOURCE_QUEUE_DONE");
    stream.finish("_SOURCE_END");
    const queued = await request(5);
    assert.match(context(queued), /FORK_PREFIX_SOURCE_END/);
    assert.match(context(queued), /SOURCE_QUEUE/);
    assert.doesNotMatch(context(queued), /BRANCH_ONLY|SOURCE_DRAFT/);
    await eventually(async () => (await active()).length === 1, "Source queue did not finish");
    assert.equal(childStream.closed, false);
    assert.equal(await title().innerText(), branch.title);
    assert.doesNotMatch(await chat().innerText(), sourceOnly);
    childStream.finish("BRANCH_RESULT");
    await visible("BRANCH_RESULT");
    await untilIdle(p);
    await row(source.id).click();
    await visible("FORK_PREFIX_SOURCE_END");
    await visible("SOURCE_QUEUE_DONE");
    assert.equal(await draft(p).inputValue(), "SOURCE_DRAFT");
    assert.doesNotMatch(await chat().innerText(), /BRANCH_ONLY|BRANCH_RESULT/);
    await row(branch.id).click();
    await visible("BRANCH_RESULT");
    console.log("PASS live fork preserves streamed text and tool history while drafts, runs and queues stay independent");

    ({ app, page: p } = await restart());
    await row(branch.id).click();
    await visible("BRANCH_RESULT");
    await answerRemoval(app, async () => {
      await row(source.id).click({ button: "right" });
      assert.equal(await title().innerText(), branch.title);
      await item("删除").click();
    }, true);
    await row(source.id).waitFor({ state: "detached" });
    await eventually(async () => !(await sessions()).some((s) => s.id === source.id), "Source still stored");
    await visible("FORK_PREFIX");
    await visible("BRANCH_RESULT");
    assert.doesNotMatch(await chat().innerText(), sourceOnly);
    script.push("RESTORED");
    await send(p, "AFTER_RESTART");
    const restored = await request(6);
    assertForkContext(restored);
    assert.match(context(restored), /BRANCH_RESULT/);
    await visible("RESTORED");
    await untilIdle(p);
    console.log("PASS deleting a non-active source after restart leaves the fork usable with its own context");

    script.push("SAVED_FORK_SUMMARY");
    await send(p, "/compact");
    assert.match(context(await request(7)), /BRANCH_RESULT/);
    await p.getByText(/已完成中间上下文压缩/).last().waitFor();
    await untilIdle(p);
    const compacted = (await sessions()).find((s) => s.id === branch.id);
    assert.equal(compacted.compactionCount, 1);
    await p.keyboard.press(shortcut + "+n");
    await p.getByText("今天想做点什么？").waitFor();
    await fork(compacted);
    await visible("BRANCH_RESULT");
    script.push("NESTED_OK");
    await send(p, "POST_COMPACT_FORK");
    const nested = await request(8);
    assert.equal(nested.body.model, "model-b");
    assert.match(context(nested), /FORK_ROOT/);
    assert.match(context(nested), /SAVED_FORK_SUMMARY/);
    assert.match(context(nested), /POST_COMPACT_FORK/);
    assert.doesNotMatch(context(nested), sourceOnly);
    await visible("NESTED_OK");
    await untilIdle(p);
    assert.equal(received.length, 8);
    console.log("PASS a completed background session can be forked again with pinned context and compaction intact");
  });
});

await withRelay(async ({ url, received, request, script }) => {
  await desktop(async ({ app, page: p, workspace }, restart) => {
    const sessions = () => p.evaluate(() => window.zeroDesktop.agent.listSessions());
    const active = () => p.evaluate(() => window.zeroDesktop.agent.listActiveRuns());
    const row = (id) => p.locator(`[data-conversation-id="${id}"]`);
    const item = (name) => p.getByRole("menuitem", { name, exact: true });
    const region = (name) => p.getByRole("region", { name, exact: true });
    const history = () => region("对话记录");
    const card = () => region("会话产物");
    const detail = () => region("产物详情");
    const check = (scope, label) => scope.getByText(label, { exact: true }).waitFor();
    const closePane = async () => {
      await p.getByRole("button", { name: /关闭右侧面板/ }).click();
      await card().waitFor();
    };
    const pendingFile = join(workspace, "approval.txt");
    const documentTitle = "项目报告";
    const replyTitle = "会议纪要";

    await configure(p, url + "/v1", "fixture");
    script.push(
      tools(["artifact", {
        action: "write", id: "report", title: documentTitle, kind: "report", content: "# 进度\n\n文档原始内容",
      }]),
      "报告已生成",
      "# " + replyTitle + "\n\n保留这条回复"
    );
    await send(p, "生成项目文档");
    await check(history(), "报告已生成");
    await untilIdle(p);
    await send(p, "请总结会议");
    await check(history(), "保留这条回复");
    await untilIdle(p);
    await button(history(), "保存为产物").last().click();
    await check(detail(), "保留这条回复");
    await closePane();

    await p.getByTitle("执行权限与审批策略").click();
    await p.getByRole("button", { name: /手动审批/ }).last().click();
    const batch = tools(
      ["fs", { action: "read", path: "sample.txt" }],
      ["fs", { action: "write", path: "approval.txt", content: "approval required" }]
    );
    batch.tool_calls[0].id = "completed_read";
    batch.tool_calls[1].id = "pending_write";
    script.push(batch);
    await send(p, "读取样本并写文件");
    await button(p, "拒绝").waitFor();
    const [source] = await sessions();
    const running = await active();
    assert.deepEqual(running.map((r) => r.conversationId), [source.id]);
    await row(source.id).click({ button: "right" });
    await item("创建分支").click();
    await sessionTitle(p).filter({ hasText: "分支" }).waitFor();
    const branch = (await sessions()).find((s) => s.id !== source.id);
    assert.equal(branch.status, "idle");
    await history().getByText("分支时未完成", { exact: true }).waitFor();
    assert.deepEqual(await active(), running);
    assert.equal(received.length, 4);
    assert.equal(await p.locator("[data-pending-approval]").count(), 0);
    assert.equal(await button(p, "继续").count(), 0);
    assert.equal(await button(p, "拒绝").count(), 0);
    assert.equal(existsSync(pendingFile), false);

    // Check timeline links as well as the sidebar copies after deleting the source.
    await history().getByText(documentTitle, { exact: true }).first().click();
    await check(detail(), "文档原始内容");
    await closePane();
    await button(history(), "查看产物").click();
    await check(detail(), "保留这条回复");
    await closePane();
    script.push("BRANCH_DURING_APPROVAL");
    await send(p, "继续独立对话");
    const messages = (await request(5)).body.messages;
    const calls = messages.flatMap((m) => m.tool_calls ?? []);
    const results = messages.filter((m) => m.role === "tool");
    assert.deepEqual(calls.map((call) => call.function.name), ["artifact", "fs", "fs"]);
    assert.deepEqual(results.map((m) => m.tool_call_id), calls.map((call) => call.id));
    assert.match(results[1].content, /Local test token 7419/);
    assert.match(results[2].content, /original session/);
    assert.doesNotMatch(results[2].content, /Rejected by user/);
    await check(history(), "BRANCH_DURING_APPROVAL");
    await composerStop(p).waitFor({ state: "hidden" });
    assert.deepEqual(await active(), running);
    await row(source.id).click();
    script.push("SOURCE_REJECTED");
    await button(p, "拒绝").click();
    const rejected = await request(6);
    assert.match(context(rejected), /Rejected by user/);
    assert.doesNotMatch(context(rejected), /BRANCH_DURING_APPROVAL|No result at fork/);
    await check(history(), "SOURCE_REJECTED");
    await untilIdle(p);
    assert.equal(existsSync(pendingFile), false);
    console.log("PASS fork leaves approvals on the source and pairs completed and pending calls without re-execution");

    await row(branch.id).click();
    await check(history(), "BRANCH_DURING_APPROVAL");
    await answerRemoval(app, async () => {
      await row(source.id).click({ button: "right" });
      await item("删除").click();
    }, true);
    await row(source.id).waitFor({ state: "detached" });
    ({ page: p } = await restart());
    await row(branch.id).click();
    assert.deepEqual((await sessions()).map((s) => s.id), [branch.id]);
    await card().getByTitle(documentTitle, { exact: true }).click();
    await check(detail(), "文档原始内容");
    await closePane();
    await card().getByTitle(replyTitle, { exact: true }).click();
    await check(detail(), "保留这条回复");
    assert.equal(await button(history(), "查看产物").count(), 1);
    assert.equal(await p.locator("[data-pending-approval]").count(), 0);
    assert.equal(received.length, 6);
    assert.equal(existsSync(pendingFile), false);
    console.log("PASS document and saved reply remain readable in the fork after source deletion and restart");
    await closePane();
    const inherited = JSON.parse(results[0].content).id;
    script.push(tools(["artifact", {
      action: "write", id: inherited, title: documentTitle, kind: "report", content: "# 新版\n\n分支内容",
    }]), "UPDATED_DOC");
    await send(p, "更新分支文档");
    const updated = await request(8);
    // The last wire message carries the pinned context after the tool JSON.
    const output = updated.body.messages.filter(m => m.role === "tool").at(-1).content;
    assert.equal(JSON.parse(output.split("\n\n<pinned_core_context>")[0]).id,
      "artifact:" + encodeURIComponent(branch.id) + ":report");
    await check(history(), "UPDATED_DOC");
    await untilIdle(p);
    await card().getByTitle(documentTitle, { exact: true }).click();
    await check(detail(), "分支内容");
    console.log("PASS reusing the original document ID updates the fork copy without duplicating it");
  });
});

await withRelay(async ({ url, received, script }) => {
  await desktop(async ({ page: p, workspace }) => {
    const rows = p.locator("[data-conversation-id]");
    const source = rows.filter({ has: p.getByText("异常测试原会话", { exact: true }) });
    const title = sessionTitle(p);
    const history = p.getByRole("region", { name: "对话记录" });
    const sessionIds = () => p.evaluate(async () => (await window.zeroDesktop.agent.listSessions()).map(s => s.id).sort());
    const rowIds = () => rows.evaluateAll((all) => all.map(el => el.dataset.conversationId).sort());
    const fork = async () => {
      await source.click({ button: "right" });
      await p.getByRole("menuitem", { name: "创建分支", exact: true }).click();
    };
    const expectFailure = async (reason) => {
      const ui = await rowIds();
      const stored = await sessionIds();
      await fork();
      await p.getByRole("alert").filter({ hasText: reason }).waitFor();
      assert.equal(await title.innerText(), "异常测试原会话");
      assert.equal(await draft(p).inputValue(), "SECOND_DRAFT");
      await history.getByText("UNSENT_FIRST", { exact: true }).waitFor();
      await history.getByText("SOURCE_HISTORY", { exact: true }).waitFor();
      assert.deepEqual(await rowIds(), ui);
      assert.deepEqual(await sessionIds(), stored);
      assert.equal(received.length, 1);
    };

    await configure(p, url + "/v1", "fixture");
    await renameActiveSession(p, "异常测试原会话");
    const sourceId = await source.getAttribute("data-conversation-id");
    const before = await rows.count();
    await draft(p).fill("UNSENT_FIRST");
    await fork();
    await title.filter({ hasText: "分支" }).waitFor();
    assert.equal(await rows.count(), before + 1);
    assert.equal(await draft(p).inputValue(), "");
    assert.equal(received.length, 0);
    assert.deepEqual(await sessionIds(), []);
    await source.click();
    assert.equal(await draft(p).inputValue(), "UNSENT_FIRST");

    script.push("SOURCE_HISTORY");
    await draft(p).press("Enter");
    await history.getByText("SOURCE_HISTORY", { exact: true }).waitFor();
    await untilIdle(p);
    assert.deepEqual(await sessionIds(), [sourceId]);
    await draft(p).fill("SECOND_DRAFT");
    const key = "zero.workspaceState.v2";
    await p.waitForFunction((key) => localStorage.getItem(key)?.includes("SECOND_DRAFT"), key);
    // Block the fallback checkpoint as well as Chromium's cache. Only a
    // failure of both stores should roll the main-process branch back.
    const blocked = join(workspace, "..", "Zero", "zero-agent-data", "workspace-state.json");
    mkdirSync(blocked);
    const previous = await p.evaluate((key) => {
      const setItem = Storage.prototype.setItem;
      Storage.prototype.setItem = function (name, value) {
        if (name === key) throw new DOMException("Storage full", "QuotaExceededError");
        return setItem.call(this, name, value);
      };
      window.restoreStorage = () => { Storage.prototype.setItem = setItem; };
      return localStorage.getItem(key);
    }, key);
    try {
      await expectFailure(/无法保存分支/);
      assert.doesNotMatch(await p.getByRole("alert").first().innerText(), /检查本地存储空间/);
      assert.equal(await p.evaluate((key) => localStorage.getItem(key), key), previous);
    } finally {
      await p.evaluate(() => window.restoreStorage());
      rmdirSync(blocked);
    }
    await fork();
    await title.filter({ hasText: "分支" }).waitFor();
    await history.getByText("SOURCE_HISTORY", { exact: true }).waitFor();
    assert.equal(await rows.count(), before + 2);
    assert.equal((await sessionIds()).length, 2);
    assert.equal(await draft(p).inputValue(), "");

    await source.click();
    const removed = await p.evaluate((id) => window.zeroDesktop.agent.deleteSession(id), sourceId);
    assert.deepEqual(removed.deletedIds, [sourceId]);
    await expectFailure(/原会话的上下文已不可用/);
    console.log("PASS draft-only fork, quota rollback and retry, missing context keeps original history and draft");
  });
});
