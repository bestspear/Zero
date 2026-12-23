import assert from "node:assert/strict";
import { existsSync, mkdirSync, readFileSync, rmdirSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { button, configure, desktop, send, shortcut, composerStop, untilIdle } from "./helpers.mjs";
import { tools, withRelay } from "./relay.mjs";

await withRelay(async ({ url, script, received, request }) => {
  await desktop(async ({ page: p, workspace }, restart) => {
    const region = (name) => p.getByRole("region", { name, exact: true });
    const card = () => region("会话产物");
    const list = () => region("产物");
    const detail = () => region("产物详情");
    const preview = () => region("文件预览内容");
    const history = () => region("对话记录");
    const title = (scope, name) => scope.getByTitle(name, { exact: true });
    const check = (scope, text) => scope.getByText(text, { exact: true }).waitFor();
    const closePane = async () => {
      await p.getByRole("button", { name: /关闭右侧面板/ }).click();
      await card().waitFor();
    };
    const openList = async () => {
      await card()
        .getByRole("button", { name: /会话产物/ })
        .click();
      await list().waitFor();
    };
    const finish = async (prompt, reply, ...calls) => {
      if (calls.length) script.push(tools(...calls));
      script.push(reply);
      await send(p, prompt);
      await check(history(), reply);
      await untilIdle(p);
    };
    const report = (name, content) => [
      "artifact",
      { action: "write", id: "weekly", kind: "report", title: name, summary: "发布说明", content },
    ];
    const capture = async (name) => {
      if (process.env.ZERO_ARTIFACT_SHOTS)
        await p.screenshot({ path: join(process.env.ZERO_ARTIFACT_SHOTS, name + ".png"), scale: "css" });
    };

    await configure(p, url + "/v1", "fixture");
    await p.evaluate(() => window.zeroDesktop.agent.updateConfig({ fullAccess: false, autoApprove: true }));
    const north = "north/report.md";
    const south = "south/report.md";
    const first = "一组周报";
    const second = "二组周报";
    for (const dir of ["north", "south"]) mkdirSync(join(workspace, dir));
    const northContent = "# 北区\n\n北区完整正文";
    await finish(
      "一组文件",
      "文件已生成",
      ["fs", { action: "write", path: north, content: northContent }],
      ["fs", { action: "write", path: south, content: "# 南区\n\n南区独立正文" }]
    );
    assert.equal(readFileSync(join(workspace, north), "utf8"), northContent);
    await title(card(), north).waitFor();
    await title(card(), south).waitFor();
    assert.equal(await title(card(), "sample.txt").count(), 0);
    await title(card(), north).click();
    await check(preview(), "北区");
    await check(preview(), "北区完整正文");
    assert.equal(await region("文件").count(), 0);
    await closePane();
    await openList();
    await title(list(), north).waitFor();
    await title(list(), south).click();
    await check(preview(), "南区独立正文");
    assert.equal(await p.getByRole("tab", { name: "report.md", exact: true }).count(), 2);
    await title(p, "查看会话产物").click();
    await title(list(), south).click();
    await check(preview(), "南区独立正文");
    console.log("PASS session card and artifact list open distinct file pages for same-named outputs");

    // Hold the model's final reply until the newly created document can already be read.
    const markdown = "# 迭代记录\n\n**首版正文**";
    const finalRequest = received.length + 2;
    script.push(tools(report(first, markdown)), { silent: true });
    await send(p, "生成一组文档");
    const stream = await request(finalRequest);
    await check(history(), first);
    await check(preview(), "南区独立正文");
    await closePane();
    await title(card(), first).waitFor();
    await capture("card");
    await title(card(), first).click();
    await check(detail(), "迭代记录");
    await detail().locator("strong").filter({ hasText: "首版正文" }).waitFor();
    await composerStop(p).waitFor();
    stream.finish("文档已生成");
    await check(history(), "文档已生成");
    await untilIdle(p);
    await capture("document");
    await title(detail(), "源码").click();
    assert.equal(await detail().locator("pre").textContent(), markdown);
    await title(detail(), "预览").click();
    await check(detail(), "首版正文");
    console.log("PASS generated document is readable during streaming without replacing the active file");

    await finish("更新一组文档", "文档已更新", report(first, "# 迭代记录\n\n第二版正文"));
    await check(detail(), "第二版正文");
    assert.equal(await detail().getByText("首版正文").count(), 0);
    await button(detail(), "返回产物列表").click();
    await title(list(), first).waitFor();
    await title(list(), south).waitFor();
    await capture("list");
    await history().getByText(first, { exact: true }).first().click();
    await check(detail(), "第二版正文");
    console.log("PASS updating a document refreshes its open view, list entry and earlier chat reference");

    await p.keyboard.press(shortcut + "+n");
    await list().waitFor();
    assert.equal(await detail().count(), 0);
    assert.equal(await title(list(), first).count(), 0);
    assert.equal(await title(list(), north).count(), 0);
    await finish("二组文件", "二组已生成", report(second, "仅二组可见"));
    await title(list(), second).waitFor();
    await closePane();
    await title(card(), second).click();
    await check(detail(), "仅二组可见");
    await closePane();
    const save = () => button(history(), "保存为产物");
    const before = await save().count();
    const replyRequest = received.length + 1;
    script.push({ silent: true });
    await send(p, "普通回复");
    const reply = await request(replyRequest);
    reply.delta("# 临时方案\n\n");
    await check(history(), "临时方案");
    assert.equal(await save().count(), before);
    reply.finish("需要保留的普通回复");
    await check(history(), "需要保留的普通回复");
    await untilIdle(p);
    await save().last().click();
    await check(detail(), "需要保留的普通回复");
    await closePane();
    await title(card(), "临时方案").waitFor();
    await button(history(), "查看产物").click();
    await check(detail(), "需要保留的普通回复");
    await button(p, "查看会话产物").click();
    await title(list(), "临时方案").waitFor();
    await title(list(), second).waitFor();
    console.log("PASS new session clears the detail and can save and reopen a completed reply");

    script.push(
      tools(["subagent", { action: "spawn", title: "审阅员", task: "核对周报", blocking: true }]),
      tools(report("复核说明", "二组复核记录")),
      "复核完成"
    );
    await finish("请子任务复核", "已完成复核");
    await title(list(), "复核说明").click();
    await check(detail(), "二组复核记录");
    await closePane();
    await title(card(), second).click();
    await check(detail(), "仅二组可见");
    console.log("PASS subagent and parent documents with the same local ID remain independently readable");

    ({ page: p } = await restart());
    await title(card(), second).waitFor();
    await title(card(), "复核说明").waitFor();
    await title(card(), "临时方案").waitFor();
    assert.equal(await title(card(), first).count(), 0);
    assert.equal(await title(card(), south).count(), 0);
    await button(history(), "查看产物").click();
    await check(detail(), "需要保留的普通回复");
    await p.locator("aside").first().getByText("一组文件", { exact: true }).click();
    await title(list(), first).waitFor();
    await title(list(), north).waitFor();
    assert.equal(await title(list(), second).count(), 0);
    assert.equal(await title(list(), "复核说明").count(), 0);
    assert.equal(await title(list(), "临时方案").count(), 0);
    await title(list(), first).click();
    await check(detail(), "第二版正文");
    console.log(
      "PASS restart and session switch isolate files, saved replies and documents with shared IDs"
    );

    await closePane();
    await finish("删除南区文件", "南区已删除", ["fs", { action: "delete", path: south }]);
    assert.equal(existsSync(join(workspace, south)), false);
    await title(card(), south).waitFor({ state: "hidden" });
    await title(card(), north).waitFor();
    rmSync(join(workspace, north));
    await title(card(), "重新检查文件").click();
    await title(card(), north).waitFor({ state: "hidden" });
    await openList();
    await list().locator("summary").click();
    assert.equal(await title(list(), south).count(), 0);
    await title(list(), north).click();
    await check(preview(), "找不到文件");
    assert.equal(await preview().getByText("北区完整正文").count(), 0);
    writeFileSync(join(workspace, north), "北区恢复后的正文");
    await button(preview(), "重试").click();
    await check(preview(), "北区恢复后的正文");
    await closePane();
    await title(card(), north).waitFor();
    console.log(
      "PASS deleted files disappear, missing files report an error and recovered files can be retried"
    );

    await p.locator("aside").first().getByText("二组文件", { exact: true }).click();
    await title(card(), second).waitFor();
    const code = "export const sum = (a, b) => a + b;";
    await finish(
      "汇总数据",
      "汇总完成",
      ["fs", { action: "write", path: "north/totals.csv", content: "sum\n3" }],
      ["fs", { action: "write", path: "north/sum.ts", content: code }],
      ["artifact", { action: "write", kind: "code", title: "求和函数", content: code }]
    );
    await button(card(), "查看全部 (6)").click();
    const search = list().getByRole("searchbox");
    await search.fill("审阅员");
    await title(list(), "复核说明").waitFor();
    assert.equal(await title(list(), second).count(), 0);
    await search.fill("NORTH/");
    await title(list(), "north/totals.csv").waitFor();
    await button(list(), "代码 (2)").click();
    await title(list(), "north/sum.ts").waitFor();
    assert.equal(await title(list(), "north/totals.csv").count(), 0);
    await search.fill("不存在的产物");
    await check(list(), "没有匹配的产物");
    await search.fill("");
    await button(list(), "全部 (6)").click();
    rmSync(join(workspace, "north/totals.csv"));
    await title(list(), "重新检查文件").click();
    await list().locator("summary").waitFor();
    await search.fill("TOTALS");
    await title(list(), "north/totals.csv").waitFor();
    assert.equal(await list().getByText("没有匹配的产物").count(), 0);
    await search.fill("非本次任务");
    await check(list(), "没有匹配的产物");
    assert.equal(await list().locator("summary").count(), 0);
    writeFileSync(join(workspace, "north/totals.csv"), "sum\n3");
    await search.fill("TOTALS");
    await title(list(), "重新检查文件").click();
    await list().locator("summary").waitFor({ state: "hidden" });
    await title(list(), "north/totals.csv").waitFor();
    console.log("PASS artifact search includes unavailable files and rechecks a restored file under the same filter");
    await search.fill("");
    await title(list(), "求和函数").click();
    assert.equal(await detail().locator("pre").textContent(), code);
    console.log("PASS full list searches paths and subagent names, filters types and shows code as source");

    // Fail both the Chromium cache and the atomic disk replacement. The
    // prior snapshot must remain recoverable until retry succeeds.
    await closePane();
    await finish("存储满时保存", "回复仍然可读");
    const workspaceKey = "zero.workspaceState.v2";
    const blocked = join(workspace, "..", "Zero", "zero-agent-data", "workspace-state.json");
    mkdirSync(blocked);
    const previous = await p.evaluate((key) => {
      const original = Storage.prototype.setItem;
      Storage.prototype.setItem = function (name, value) {
        if (name === key) throw new DOMException("Out of space", "QuotaExceededError");
        return original.call(this, name, value);
      };
      window.restoreLocalSave = () => {
        Storage.prototype.setItem = original;
      };
      return localStorage.getItem(key);
    }, workspaceKey);
    await save().last().click();
    await detail().waitFor();
    await p.getByText(/本地保存失败/).waitFor();
    assert.equal(await p.evaluate((key) => localStorage.getItem(key), workspaceKey), previous);
    await p.evaluate(() => window.restoreLocalSave());
    rmdirSync(blocked);
    await button(p, "重试保存").click();
    await p.getByText(/本地保存失败/).waitFor({ state: "hidden" });
    ({ page: p } = await restart());
    await title(card(), "回复仍然可读").click();
    await title(detail(), "源码").click();
    assert.equal(await detail().locator("pre").textContent(), "回复仍然可读");
    console.log("PASS quota failure keeps prior data, warns, retries and persists the saved reply");

    // Finish a tool call for group two only after group one is reading a report.
    const pendingCall = received.length + 1;
    script.push({ silent: true }, "后台报告已更新");
    await send(p, "后台更新二组报告");
    const background = await request(pendingCall);
    await p.locator("aside").first().getByText("一组文件", { exact: true }).click();
    await title(list(), first).click();
    await check(detail(), "第二版正文");
    const call = tools(report("后台报告", "后台新版本\n\n[查看输入样本](sample.txt)")).tool_calls[0];
    const delta = { tool_calls: [{ ...call, index: 0 }] };
    background.res.end(
      "data: " +
        JSON.stringify({ choices: [{ delta, finish_reason: "tool_calls" }] }) +
        "\n\ndata: [DONE]\n\n"
    );
    await request(pendingCall + 1);
    await p.waitForFunction(async () => (await window.zeroDesktop.agent.listActiveRuns()).length === 0);
    await check(detail(), "第二版正文");
    await button(detail(), "返回产物列表").click();
    assert.equal(await title(list(), "后台报告").count(), 0);
    await p.locator("aside").first().getByText("二组文件", { exact: true }).click();
    await title(list(), "后台报告").click();
    await check(detail(), "后台新版本");
    await detail().getByText("查看输入样本").click();
    await check(preview(), "Local test token 7419");
    await p.getByRole("tab", { name: "产物", exact: true }).click();
    await check(detail(), "后台新版本");
    console.log(
      "PASS background writes stay in their session and document links return to the correct detail"
    );
  });
});
