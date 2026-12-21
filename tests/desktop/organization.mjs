import assert from "node:assert/strict";
import { mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { answerRemoval, button, configure, desktop, draft, send, shortcut, topStop, untilIdle } from "./helpers.mjs";
import { withRelay, eventually } from "./relay.mjs";

await withRelay(async ({ url, script, request }) => {
  await desktop(async ({ app, page: p, workspace }, restart) => {
    const sidebar = () => p.locator("aside").first();
    const title = () => p.getByTitle("点击重命名");
    const rename = async (name) => {
      await title().click();
      const input = p.locator("header input");
      await input.fill(name);
      await input.press("Enter");
      await sidebar().getByText(name, { exact: true }).waitFor();
    };
    const sessions = () => p.evaluate(() => window.zeroDesktop.agent.listSessions());
    await configure(p, url + "/v1", "fixture");
    await rename("会话名称 A");
    await draft(p).fill("草稿重启后继续");
    ({ app, page: p } = await restart());
    assert.equal(await draft(p).inputValue(), "草稿重启后继续");
    script.push("first response");
    await draft(p).press("Enter");
    await p.getByText("first response", { exact: true }).last().waitFor();
    await untilIdle(p);
    assert.equal(await title().innerText(), "会话名称 A");
    assert.equal((await sessions())[0].title, "会话名称 A");
    await rename("复盘计划·A");
    const session = (await sessions())[0];
    assert.equal(session.title, "复盘计划·A");
    assert.match(session.originalUserRequest, /草稿重启后继续/);
    await p.keyboard.press(shortcut + "+,");
    await button(p, "计费与流量").click();
    await button(p, "按会话 (1)").click();
    await p.getByRole("cell", { name: "复盘计划·A" }).waitFor();
    await p.keyboard.press("Escape");
    console.log("PASS manual chat title survives restart before first send, stays in sync with session and usage");

    await draft(p).fill("A only");
    await p.getByTitle("添加项目").click();
    const dialog = p.getByRole("dialog");
    await dialog.getByRole("checkbox").uncheck();
    const folder = dialog.getByPlaceholder("输入或选择本地文件夹路径");
    for (const [input, issue] of [["not-a-path", /完整路径/], [join(workspace, "missing"), /不存在/],
      [join(workspace, "sample.txt"), /不是文件夹/]]) {
      await folder.fill(input);
      await button(dialog, "添加到侧边栏").click();
      await dialog.getByRole("alert").filter({ hasText: issue }).waitFor();
      assert.equal(await title().innerText(), "复盘计划·A");
      assert.equal(await draft(p).inputValue(), "A only");
    }
    const project = join(workspace, "项目 B");
    mkdirSync(project);
    const localFile = join(project, "保留.md");
    writeFileSync(localFile, "keep");
    await folder.fill(project + "/./");
    await button(dialog, "添加到侧边栏").click();
    await sidebar().getByTitle(project, { exact: true }).waitFor();
    assert.equal(await draft(p).inputValue(), "");
    console.log("PASS invalid projects keep the form and draft, corrected path creates one canonical workspace");

    await rename("会话 B");
    await draft(p).fill("草稿 B");
    await sidebar().getByText("复盘计划·A").click();
    await p.keyboard.press(shortcut + "+n");
    await rename("会话 A2");
    await p.getByTitle("Switch to English").click();
    const row = sidebar().getByRole("group", { name: /^会话 A2/ });
    const inactiveRow = sidebar().getByRole("group", { name: "复盘计划·A", exact: true });
    const menu = p.getByRole("menu", { name: "Conversation actions" });
    const action = name => menu.getByRole("menuitem", { name, exact: true });
    await app.evaluate(({ Menu }) => {
      globalThis.nativeMenus = [];
      globalThis.originalPopup = Menu.prototype.popup;
      Menu.prototype.popup = function () { globalThis.nativeMenus.push(this.items.map(item => item.label)); };
    });
    await inactiveRow.click({ button: "right" });
    await action("Fork conversation").waitFor();
    await action("Pin").click();
    await sidebar().getByText("Pinned", { exact: true }).waitFor();
    await inactiveRow.press("Shift+F10");
    await action("Unpin").waitFor();
    await p.keyboard.press("ArrowDown");
    assert.ok(await action("Unpin").evaluate(button => button === document.activeElement));
    await p.keyboard.press("Escape");
    await menu.waitFor({ state: "hidden" });
    assert.ok(await inactiveRow.evaluate(row => row === document.activeElement));
    await inactiveRow.click({ button: "right" });
    await action("Unpin").click();
    await p.locator("header").getByText("会话 A2", { exact: true }).waitFor();
    await row.click({ button: "right" });
    await menu.waitFor();
    await draft(p).click();
    await menu.waitFor({ state: "hidden" });
    await row.click({ button: "right" });
    await action("Rename").click();
    const edit = sidebar().locator("[data-conversation-id] input");
    await edit.waitFor();
    assert.deepEqual(await app.evaluate(() => globalThis.nativeMenus), []);
    await edit.click({ button: "right" });
    await eventually(() => app.evaluate(() => globalThis.nativeMenus[0]?.includes("Paste")), "native edit menu unavailable");
    await menu.waitFor({ state: "hidden" });
    await app.evaluate(({ Menu }) => { Menu.prototype.popup = globalThis.originalPopup; });
    await edit.fill("会话 A2 · revised");
    await edit.press("Enter");
    await row.getByText("会话 A2 · revised", { exact: true }).waitFor();
    console.log("PASS conversation menu targets inactive and pinned chats, supports keyboard and preserves native editing");
    const removeChat = async () => {
      await row.hover();
      assert.equal(await row.getByTitle("Delete", { exact: true }).count(), 0);
      assert.equal(await row.getByRole("button", { name: "Delete", exact: true }).count(), 0);
      await row.click({ button: "right" });
      await action("Delete").click();
    };
    const cancel = await answerRemoval(app, removeChat, false);
    assert.match(cancel.message, /会话 A2 · revised/);
    await row.waitFor();
    await answerRemoval(app, removeChat, true);
    await row.waitFor({ state: "detached" });
    await p.getByTitle("切换为简体中文").click();
    assert.equal(await title().innerText(), "复盘计划·A");
    assert.equal(await draft(p).inputValue(), "A only");
    console.log("PASS cancel keeps a chat and confirmed deletion stays in the same project");

    await sidebar().getByText("会话 B").click();
    assert.equal(await draft(p).inputValue(), "草稿 B");
    await send(p, "先运行");
    const stream = await request(2);
    await topStop(p).waitFor();
    await send(p, "留在队列中");
    await p.getByText("排队待发 (1)").waitFor();
    const removeProject = async () => {
      await sidebar().getByText("项目 B").hover();
      await p.getByTitle("从列表移除项目").click();
    };
    const warning = await answerRemoval(app, removeProject, false);
    assert.match(warning.message, /项目 B.*1 条对话/);
    assert.match(warning.detail, /队列.*产物/);
    assert.equal(stream.closed, false);
    await p.getByText("排队待发 (1)").waitFor();
    await answerRemoval(app, removeProject, true);
    await eventually(() => stream.closed, "removed project's request still running");
    await sidebar().getByText("项目 B").waitFor({ state: "detached" });
    ({ page: p } = await restart());
    assert.equal(readFileSync(localFile, "utf8"), "keep");
    assert.equal(await sidebar().getByText("项目 B").count(), 0);
    assert.deepEqual((await sessions()).map(s => s.title), ["复盘计划·A"]);
    await sidebar().getByText("复盘计划·A").click();
    assert.equal(await draft(p).inputValue(), "A only");
    console.log("PASS project removal explains data loss, cancellation preserves queue, confirmation stops work and retains files");
  });
});

// Simulate reopening from a different directory, e.g. from Finder after a CLI launch.
await withRelay(async ({ url, script, received }) => {
  await desktop(async ({ page: p, workspace }, restart) => {
    const tree = () => p.getByRole("region", { name: "文件", exact: true });
    const openTree = async () => {
      await p.keyboard.press(shortcut + "+k");
      await p.getByPlaceholder("搜索对话、项目或命令...").fill("打开文件浏览器");
      await p.keyboard.press("Enter");
      await tree().waitFor();
    };
    const select = async (title) => p.locator("aside").first().getByText(title, {exact:true}).click();
    writeFileSync(join(workspace, "original.txt"), "original");
    await configure(p, url + "/v1", "fixture");
    script.push("first-folder");
    await send(p, "从旧目录运行");
    await p.getByText("first-folder").waitFor();
    await untilIdle(p);
    const next = await restart({ changeWorkspace: true });
    p = next.page;
    writeFileSync(join(next.workspace, "replacement.txt"), "replacement");
    await openTree();
    await tree().getByTitle("original.txt", { exact: true }).waitFor();
    await draft(p).fill("继续 @original");
    await p.locator("main").getByRole("button", { name: /original\.txt/ }).first().click();
    script.push("resume-folder");
    await draft(p).press("Enter");
    await p.getByText("resume-folder").waitFor();
    await untilIdle(p);
    assert.ok(JSON.stringify(received.at(-1).body).includes(workspace));
    await p.keyboard.press(shortcut + "+n");
    await tree().getByTitle("replacement.txt", { exact: true }).waitFor();
    await select("从旧目录运行");
    await tree().getByTitle("original.txt", { exact: true }).waitFor();
    await tree().getByTitle("sample.txt", { exact: true }).click();
    await p.getByRole("region", {name:"文件预览内容"}).getByText("Local test token 7419").waitFor();
    console.log("PASS relaunch elsewhere keeps the original chat, file tree, mentions, previews and tool root together");

    await p.addInitScript(() => {
      const key = "zero.workspaceState.v2";
      const data = JSON.parse(localStorage.getItem(key));
      data.projects.push({ id: "broken", name: "legacy", path: 42 });
      data.conversations.push({ id: "broken-chat", projectId: "broken", workspacePath: {} });
      localStorage.setItem(key, JSON.stringify(data));
    });
    await p.reload();
    await p.getByText("resume-folder").waitFor();
    assert.equal(await p.getByTitle("点击重命名").innerText(), "从旧目录运行");
    console.log("PASS malformed legacy workspace paths do not discard other projects or conversation history");
  });
});
