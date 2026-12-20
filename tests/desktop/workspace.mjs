import assert from "node:assert/strict";
import { desktop, button, draft, shortcut } from "./helpers.mjs";
import { withRelay, eventually } from "./relay.mjs";

await withRelay(async ({ url }) => {
  await desktop(async ({ page: p }) => {
    const clickTitle = (name) =>
      p.getByTitle(name, { exact: true }).filter({ visible: true }).first().click();
    const palette = async (name) => {
      await p.keyboard.press(shortcut + "+k");
      await p.getByPlaceholder("搜索对话、项目或命令...").fill(name);
      await p.keyboard.press("Enter");
    };
    const toggled = async (selector) => p.locator(selector).waitFor();
    const sidebar = p.locator("aside").first();
    await clickTitle("切换浅色主题");
    await toggled("html:not(.dark)");
    await clickTitle("Switch to English");
    await button(p, "Settings").waitFor();
    await clickTitle("切换为简体中文");
    await palette("切换深色主题");
    await toggled("html.dark");
    await p.keyboard.press(shortcut + "+b");
    await p.getByTitle("展开侧边栏 (⌘B)").waitFor();
    await p.keyboard.press(shortcut + "+b");
    await clickTitle("添加项目");
    await p.getByPlaceholder("留空则使用文件夹名称").fill("Second project");
    await button(p, "添加到侧边栏").click();
    await sidebar.getByText("Second project").waitFor();
    await clickTitle("点击重命名");
    await p.locator("header input").fill("Pinned test");
    await p.keyboard.press("Enter");
    const row = sidebar.getByText("Pinned test", { exact: true }).locator("..");
    await row.getByTitle("置顶", { exact: true }).dispatchEvent("click");
    await sidebar.getByText("1 条置顶对话", { exact: true }).waitFor();
    await p.reload();
    await sidebar.getByText("1 条置顶对话", { exact: true }).waitFor();
    await row.getByTitle("取消置顶", { exact: true }).dispatchEvent("click");
    await sidebar.getByText("1 条置顶对话", { exact: true }).waitFor({ state: "hidden" });
    await row.waitFor();
    await draft(p).fill("a project draft");
    await palette("打开文件浏览器");
    await p.getByText("sample.txt", { exact: true }).first().click();
    await p
      .getByText(/Local test token 7419/)
      .last()
      .waitFor();
    await palette("打开文件变更");
    await palette("打开事件日志");
    await palette("打开产物面板");
    await p.getByText("暂无文档产物").waitFor();
    await p.keyboard.press(shortcut + "+\\");
    await sidebar.getByText("Second project").hover();
    await p.getByTitle("从列表移除项目").dispatchEvent("click");
    await sidebar.getByText("Second project").waitFor({ state: "hidden" });
    assert.equal(await draft(p).inputValue(), "");
    console.log(
      "PASS locale, theme, shortcuts, project creation/removal, pin, rename, local file preview and pane tabs"
    );

    const used = new Set();
    const call = async (suffix, args = {}) => {
      const name = "browser_" + suffix;
      used.add(name);
      const result = await p.evaluate(
        ([name, args]) => window.zeroDesktop.browser.executeTool(name, args),
        [name, args]
      );
      assert.equal(result.ok, true, name + ": " + result.error);
      return result.data;
    };
    const state = () => p.evaluate(() => window.zeroDesktop.browser.getState());
    const pageUrl = url + "/page";
    const { tabId: web } = await call("new_tab", { mode: "webview", url: pageUrl });
    await palette("打开内置浏览器面板");
    await eventually(async () => (await state()).viewAttached, "webview didn't mount");
    await clickTitle("浏览器全图视角");
    await button(p, "侧栏模式").click();
    await p.getByTitle("浏览器全图视角", { exact: true }).waitFor();
    await p.keyboard.press(shortcut + "+,");
    await eventually(async () => !(await state()).viewAttached, "native view covers settings");
    await p.keyboard.press("Escape");
    await eventually(async () => (await state()).viewAttached, "webview didn't remount");
    await call("set_cookie", { url: pageUrl, name: "zero_test", value: "shared" });
    assert.equal((await call("get_cookies", { url: pageUrl })).count, 1);
    const { tabId } = await call("new_tab", { mode: "headless", url: pageUrl });
    const evaluate = async (expression) => (await call("evaluate", { tabId, expression })).result;
    assert.equal(await evaluate("document.cookie"), "zero_test=shared");
    await call("wait", { tabId, selector: "#sample", text: "Apply" });
    assert.match(JSON.stringify(await call("snapshot", { tabId })), /Apply/);
    await call("type", { tabId, selector: "#sample", text: "typed" });
    await call("press_key", { tabId, key: "x" });
    await call("click", { tabId, selector: "button" });
    assert.equal(await evaluate("document.title"), "typedx");
    await evaluate("document.body.style.height='5000px';console.log('zero-console');true");
    assert.ok((await call("scroll", { tabId, direction: "down", amount: 80 })).scrollY > 0);
    assert.match(JSON.stringify(await call("get_console_logs", { tabId })), /zero-console/);
    assert.ok((await call("screenshot", { tabId })).byteLength > 50);
    assert.equal((await call("list_tabs")).tabs.length, 2);
    await call("switch_tab", { tabId });
    await call("navigate", { tabId, url: pageUrl + "#next" });
    assert.ok((await call("back", { tabId })).navigated);
    assert.ok((await call("forward", { tabId })).navigated);
    await call("reload", { tabId });
    assert.match(JSON.stringify(await call("get_network_logs", { tabId })), /page/);
    await call("get_session_info");
    await call("clear_cookies", { url: pageUrl, clearCache: true });
    assert.equal(await evaluate("document.cookie"), "");
    await call("close_tab", { tabId });
    await call("close_tab", { tabId: web });
    assert.equal((await state()).tabs.length, 0);
    const names = await p.evaluate(async () =>
      (await window.zeroDesktop.browser.listTools()).map((t) => t.name)
    );
    assert.deepEqual([...used].sort(), names.sort());
    console.log(
      "PASS all",
      used.size,
      "browser tools, WebView visibility, full view, shared headless state"
    );
  });
});
