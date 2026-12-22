import assert from "node:assert/strict";
import { answerRemoval, desktop, button, draft, shortcut } from "./helpers.mjs";
import { withRelay, eventually } from "./relay.mjs";

await withRelay(async ({ url }) => {
  await desktop(async ({ page: p, app }) => {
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
    const project = sidebar.getByText("Second project", { exact: true });
    await project.hover();
    assert.equal(await sidebar.getByTitle("从列表移除项目").count(), 0);
    const remove = p.getByRole("menu").getByRole("menuitem", { name: "删除项目", exact: true });
    await project.click({ button: "right" });
    await remove.waitFor();
    await p.keyboard.press("Escape");
    await remove.waitFor({ state: "hidden" });
    assert.equal(await draft(p).inputValue(), "a project draft");
    await answerRemoval(app, async () => {
      await project.click({ button: "right" });
      await remove.click();
    }, true);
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
    await button(p, "侧栏模式").waitFor();
    await clickTitle("Switch to English");
    await p.locator("aside + .cursor-col-resize").first().hover();
    await p.mouse.down();
    await p.mouse.move(160, 240, { steps: 5 });
    await p.mouse.up();
    await eventually(async () => (await sidebar.boundingBox()).width === 210, "sidebar did not reach minimum width");
    await sidebar.locator("[data-project-id]").click({ button: "right" });
    await p.getByRole("menuitem", { name: "Delete default workspace" }).waitFor();
    const bounds = await p.getByRole("menu").boundingBox();
    assert.ok(bounds.x >= 0 && bounds.x + bounds.width <= (await sidebar.boundingBox()).width,
      "project menu overlaps the native browser");
    await p.keyboard.press("Escape");
    await clickTitle("切换为简体中文");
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

await desktop(async ({ page: p, workspace }) => {
  const { mkdirSync, symlinkSync, writeFileSync } = await import("node:fs");
  const { join } = await import("node:path");
  const folders = ["constructor", "toString", "__proto__"];
  for (const name of folders) {
    mkdirSync(join(workspace, name));
    writeFileSync(join(workspace, name, "entry.txt"), "Folder " + name);
  }
  if (process.platform !== "win32") symlinkSync(".", join(workspace, "loop"));
  await p.keyboard.press(shortcut + "+k");
  await p.getByPlaceholder("搜索对话、项目或命令...").fill("打开文件浏览器");
  await p.keyboard.press("Enter");
  const tree = p.getByRole("region", { name: "文件", exact: true });
  const preview = p.getByRole("region", { name: "文件预览内容", exact: true });
  const directory = (name) => tree.getByTitle(name, { exact: true });
  for (const name of folders) {
    await directory(name).click();
    await directory(name + "/entry.txt").click();
    await preview.getByText("Folder " + name, { exact: true }).waitFor();
    await p.getByRole("tab", { selected: true }).getByTitle("关闭标签页").click();
  }
  if (process.platform !== "win32") {
    await directory("loop").click();
    await tree.getByText("循环链接").waitFor();
    assert.equal(await directory("loop").count(), 2);
    assert.equal(await directory("loop").last().isDisabled(), true);
    await directory("loop").first().click();
  }
  await directory("sample.txt").click();
  await preview.getByText("Local test token 7419").waitFor();
  console.log("PASS file tree opens reserved names and stops circular folder links without losing the workspace");

  await p.getByTitle("添加标签页", { exact: true }).click();
  const launcher = p.getByPlaceholder("搜索模块、文件或输入网址");
  await launcher.fill("http://localhost:99999");
  await launcher.press("Enter");
  await p.getByRole("alert").filter({ hasText: "检查网址" }).waitFor();
  await launcher.fill("sample.txt:1");
  await launcher.press("Enter");
  await preview.getByText("L1", { exact: true }).first().waitFor();
  await preview.getByText("Local test token 7419").waitFor();
  assert.equal(await p.getByRole("tab", { name: "浏览器", exact: true }).count(), 0);
  console.log("PASS launcher reports invalid ports and opens local file line numbers as previews");
});

await withRelay(async ({ url, stalledPages, disconnect, reconnect }) => {
  await desktop(async ({ page: p, app }) => {
    const call = (name, args) => p.evaluate(
      ([name, args]) => window.zeroDesktop.browser.executeTool("browser_" + name, args),
      [name, args]
    );
    const state = () => p.evaluate(() => window.zeroDesktop.browser.getState());
    await p.keyboard.press(shortcut + "+\\");
    const launcher = p.getByPlaceholder("搜索模块、文件或输入网址");
    await launcher.fill(url + "/page");
    await launcher.press("Enter");
    const address = p.getByPlaceholder("输入网址或搜索内容...");
    await eventually(async () => (await address.inputValue()) === url + "/page", "launcher did not open the page");
    const web = await state();
    assert.equal(web.tabs.length, 1);
    const navigate = async (target) => {
      await address.fill(target);
      await address.press("Enter");
    };
    const error = p.getByRole("alert");
    await navigate("ftp://invalid.example");
    await error.filter({ hasText: "检查网址" }).waitFor();
    assert.equal(await address.inputValue(), "ftp://invalid.example");
    assert.equal((await state()).tabs[0].url, url + "/page");
    const invalid = await call("new_tab", { mode: "headless", url: "http://localhost:99999" });
    assert.equal(invalid.ok, false);
    assert.equal((await state()).tabs.length, 1);
    const local = url.replace("http://127.0.0.1", "localhost") + "/page";
    await navigate(local);
    await eventually(async () => (await address.inputValue()) === "http://" + local, "localhost was rejected");
    await error.waitFor({ state: "hidden" });
    console.log("PASS invalid browser input is editable and localhost with a port opens in the current tab");

    await p.getByTitle("新建 Headless 后台标签").click();
    await button(p, "抓取画面").waitFor();
    const { activeTabId: tabId, activeHeadlessTabId } = await state();
    assert.equal(tabId, activeHeadlessTabId);
    await navigate(url + "/page");
    await eventually(async () => {
      const tab = (await state()).tabs.find(t => t.id === tabId);
      return tab?.url === url + "/page" && !tab.loading;
    }, "headless page did not load");
    await button(p, "抓取画面").click();
    await eventually(async () => (await state()).tabs.some(t => t.lastScreenshot), "thumbnail missing");
    const loaded = async target => eventually(async () => {
      const tab = (await state()).tabs.find(t => t.id === tabId);
      return tab?.url === target && !tab.loading && !tab.navigationError && tab.title === "Zero sample";
    }, "Page did not load: " + target);
    await navigate(url + "/page?next");
    assert.equal((await state()).tabs.some(t => t.lastScreenshot), false, "stale thumbnail during navigation");
    await loaded(url + "/page?next");
    assert.equal((await state()).tabs.some(t => t.lastScreenshot), false);
    console.log("PASS user-created headless tab is selected and navigating clears the old screenshot");

    const timeout = await call("navigate", { tabId, url: url + "/hold", timeoutMs: 1000 });
    assert.equal(timeout.ok, false);
    assert.match(timeout.error, /timed out/);
    await eventually(() => stalledPages[0]?.closed, "navigation timeout left the HTTP request open");
    await error.filter({ hasText: "ERR_TIMED_OUT" }).waitFor();
    await navigate(url + "/page");
    await error.waitFor({ state: "hidden" });
    await loaded(url + "/page");
    await navigate(url + "/hold");
    await eventually(() => stalledPages.length === 2, "stalled page was not opened");
    await navigate(url + "/page?replacement");
    await eventually(() => stalledPages[1].closed, "replacement did not cancel the previous request");
    await loaded(url + "/page?replacement");
    assert.equal(await error.count(), 0);
    console.log("PASS browser timeout fails, closes the stalled request and supports retry or immediate replacement");

    await disconnect();
    await navigate(url + "/page?offline");
    await error.filter({ hasText: "ERR_CONNECTION_REFUSED" }).waitFor();
    assert.equal(await address.inputValue(), url + "/page?offline");
    assert.equal(await address.getAttribute("aria-invalid"), "false");
    await reconnect();
    await address.press("Enter");
    await loaded(url + "/page?offline");
    await error.waitFor({ state: "hidden" });
    console.log("PASS an unreachable site keeps the valid URL editable and retries on Enter after restart");

    await app.evaluate(({ BrowserWindow }) => {
      BrowserWindow.getAllWindows().find(w => w.isVisible()).setSize(960, 680);
    });
    await p.getByTitle("Tools 调试").click();
    const run = button(p, "执行");
    const rect = await run.boundingBox();
    assert.ok(rect && rect.x + rect.width <= await p.evaluate(() => window.innerWidth));
    await run.click();
    await p.getByText("browser_snapshot · OK").waitFor();
    const tabs = p.getByRole("tablist", { name: "浏览器标签" });
    await tabs.getByRole("tab", { selected: true }).getByRole("button", { name: "关闭浏览器标签" }).click();
    await eventually(async () => (await state()).activeTabId === web.activeTabId, "existing webview was lost");
    await eventually(async () => (await state()).viewAttached, "native webview was not restored");
    console.log("PASS browser tool console stays operable in a narrow window and close restores the webview");
  });
});
