import assert from "node:assert/strict";
import { join } from "node:path";
import { configure, desktop, send, shortcut, composerStop, untilIdle } from "./helpers.mjs";
import { eventually, tools, withRelay } from "./relay.mjs";

function replyWithTool(held, action, args) {
  const [call] = tools(["browser", { action, ...args }]).tool_calls;
  const delta = { tool_calls: [{ ...call, id: "open-page", index: 0 }] };
  held.res.write("data: " + JSON.stringify({ choices: [{ delta, finish_reason: "tool_calls" }] }) + "\n\n");
  held.res.end("data: [DONE]\n\n");
}

await withRelay(async ({ url, script, received, stalledPages, request }) => {
  await desktop(async ({ page: p, app }) => {
    await configure(p, url + "/v1", "fixture");
    const state = () => p.evaluate(() => window.zeroDesktop.browser.getState());
    const browser = p.getByRole("tab", { name: "浏览器", exact: true });
    const files = p.getByRole("tab", { name: "文件", exact: true });
    const address = p.getByPlaceholder("输入网址或搜索内容...");
    const closePane = p.getByRole("button", { name: /^关闭右侧面板/ });
    const pageUrl = url + "/page";
    const capture = async name => {
      if (process.env.ZERO_REVEAL_SHOTS) {
        await p.screenshot({ path: join(process.env.ZERO_REVEAL_SHOTS, name + ".png"), scale: "css" });
      }
    };

    // Route all actions through the assistant tool loop, never the browser panel's IPC controls.
    const run = async (action, args) => {
      const answer = "已执行 " + (received.length + 1);
      script.push(tools(["browser", { action, ...args }]), answer);
      await send(p, "执行浏览器操作 " + action);
      await p.getByText(answer, { exact: true }).last().waitFor();
      await untilIdle(p);
      return received.at(-1).body.messages.filter(m => m.role === "tool").at(-1).content;
    };
    const visiblePage = async target => {
      await eventually(async () => (await state()).viewAttached, "Agent did not reveal the browser view");
      assert.equal(await browser.count(), 1);
      assert.equal(await browser.getAttribute("aria-selected"), "true");
      await eventually(async () => (await address.inputValue()) === target, "Wrong address selected");
      // A selected tab alone doesn't guarantee that Electron mounted its native view.
      await eventually(() => app.evaluate(({ BrowserWindow, WebContentsView }, expected) => {
        const win = BrowserWindow.getAllWindows().find(w => w.isVisible());
        const views = win.contentView.children.filter(view => view instanceof WebContentsView);
        if (views.length !== 1) return false;
        const view = views[0];
        const { x, y, width, height } = view.getBounds();
        const [windowWidth, windowHeight] = win.getContentSize();
        return view.getVisible() && view.webContents.getURL() === expected &&
          x > 0 && y > 0 && width > 100 && height > 100 &&
          x + width <= windowWidth + 1 && y + height <= windowHeight + 1;
      }, target), "The page is not mounted in a visible WebContentsView");
    };

    assert.equal(await closePane.count(), 0);
    await run("navigate", { url: pageUrl });
    await visiblePage(pageUrl);
    const first = await state();
    assert.deepEqual(first.tabs.map(t => [t.mode, t.url]), [["webview", pageUrl]]);
    await capture("opened");
    console.log("PASS default Agent navigation reveals the live page without an extra starter tab");

    await p.keyboard.press(shortcut + "+k");
    await p.getByPlaceholder("搜索对话、项目或命令...").fill("打开文件浏览器");
    await p.keyboard.press("Enter");
    await p.getByRole("region", { name: "文件", exact: true }).waitFor();
    const other = pageUrl + "?second";
    await run("new_tab", { mode: "webview", url: other });
    await visiblePage(other);
    assert.equal(await files.getAttribute("aria-selected"), "false");
    assert.equal((await state()).tabs.length, 2);
    await capture("files-preserved");
    await files.click();
    await run("switch_tab", { tabId: first.activeTabId });
    await visiblePage(pageUrl);
    assert.equal((await state()).tabs.length, 2);
    console.log("PASS Agent opens and selects web tabs without replacing Files or duplicating the browser pane");

    const next = received.length + 1;
    script.push({ silent: true }, "全图浏览完成");
    await send(p, "打开另一个标签");
    const held = await request(next);
    await p.getByTitle("浏览器全图视角", { exact: true }).click();
    const dock = p.getByRole("button", { name: "侧栏模式" });
    await dock.waitFor();
    const second = (await state()).tabs.find(t => t.url === other);
    replyWithTool(held, "navigate", { tabId: second.id, url: other + "#expanded" });
    await eventually(async () => (await address.inputValue()) === other + "#expanded", "Full view did not navigate");
    assert.ok(await dock.isVisible());
    await eventually(async () => !(await p.evaluate(() => window.zeroDesktop.agent.listActiveRuns())).length,
      "The full view task did not finish");
    await dock.click();
    await untilIdle(p);
    await visiblePage(other + "#expanded");
    console.log("PASS targeting an inactive web tab keeps the user's full view and docks the right page");

    await closePane.click();
    await eventually(async () => !(await state()).viewAttached, "Closing the side pane left a native view");
    assert.match(await run("snapshot", { tabId: first.activeTabId }), /Apply/);
    assert.equal(await closePane.count(), 0);
    await run("new_tab", { mode: "headless", url: pageUrl + "?background" });
    assert.equal((await state()).tabs.filter(t => t.mode === "headless").length, 1);
    await run("navigate", { tabId: (await state()).activeHeadlessTabId, url: pageUrl + "?hidden" });
    assert.equal(await closePane.count(), 0);
    assert.equal((await state()).viewAttached, false);
    console.log("PASS inspecting a page and explicit headless work respect manual dismissal");

    await run("close_tab", { tabId: second.id });
    assert.match(await run("navigate", { url: "http://localhost:99999" }), /Invalid browser URL/);
    assert.match(await run("switch_tab", { tabId: second.id }), /Browser tab not found/);
    assert.equal((await state()).tabs.length, 2);
    assert.equal(await closePane.count(), 0);
    console.log("PASS invalid URLs and closed tab IDs report an error without reopening the pane");

    script.push(tools(["browser", { action: "navigate", tabId: first.activeTabId, url: url + "/hold" }]));
    await send(p, "打开慢加载页面");
    await eventually(() => stalledPages.length === 1, "Navigation did not start");
    await eventually(async () => (await state()).viewAttached, "Slow navigation waited for completion to show the pane");
    assert.equal(await browser.getAttribute("aria-selected"), "true");
    assert.equal(stalledPages[0].closed, false);
    await closePane.click();
    await composerStop(p).click();
    await untilIdle(p);
    await eventually(() => stalledPages[0].closed, "Stop did not cancel the page request");
    assert.equal(await closePane.count(), 0);
    assert.equal((await state()).viewAttached, false);
    console.log("PASS slow Agent navigation appears before completion and Stop leaves a dismissed pane closed");

    await run("navigate", { url: pageUrl });
    await visiblePage(pageUrl);
    const pending = received.length + 1;
    script.push({ silent: true });
    await send(p, "继续查看下一页");
    const continuation = await request(pending);
    await p.keyboard.press(shortcut + "+n");
    await p.locator("main textarea").first().waitFor();
    script.push(tools(["browser", { action: "snapshot" }]), "后台翻页完成");
    const otherPage = pageUrl + "?next";
    replyWithTool(continuation, "navigate", { url: otherPage });
    const nextPage = (await request(pending + 2)).body.messages.filter(m => m.role === "tool").at(-1);
    assert.ok(nextPage.content.includes(otherPage));
    await eventually(async () => !(await p.evaluate(() => window.zeroDesktop.agent.listActiveRuns())).length,
      "The background navigation did not finish");
    const afterSwitch = await state();
    assert.equal(afterSwitch.activeTabId, first.activeTabId);
    assert.equal(afterSwitch.tabs.find(t => t.id === first.activeTabId).url, pageUrl);
    console.log("PASS changing chats protects the last visible page from subsequent background navigation");
  });
});

await withRelay(async ({ url, script, received, request }) => {
  await desktop(async ({ page: p }) => {
    await configure(p, url + "/v1", "fixture");
    const state = () => p.evaluate(() => window.zeroDesktop.browser.getState());
    const foreground = url + "/page#child";
    const background = url + "/page#background";
    script.push({ silent: true });
    await send(p, "后台查询");
    const held = await request(1);
    await p.keyboard.press(shortcut + "+n");
    script.push(
      tools(["subagent", { action: "spawn", title: "Viewer", task: "查看前台页面", blocking: true }]),
      tools(["browser", { action: "navigate", url: foreground }]),
      "子任务完成", "前台查看完成"
    );
    await send(p, "子任务打开网页");
    const answer = p.getByRole("region", { name: "对话记录" }).getByText("前台查看完成", { exact: true });
    await answer.waitFor();
    assert.match(received[2].body.messages[0].content, /scoped Zero subagent/);
    await eventually(async () => (await state()).viewAttached, "The front conversation's child did not reveal its page");
    const address = p.getByPlaceholder("输入网址或搜索内容...");
    assert.equal(await address.inputValue(), foreground);
    const { activeTabId } = await state();
    console.log("PASS foreground subagent navigation reveals its page in the owner's browser pane");

    // Detect even a temporary selection of the wrong tab during the hidden conversation's work.
    await p.evaluate(() => {
      window.browserSelections = [];
      window.zeroDesktop.browser.onStateChange(s => window.browserSelections.push(s.activeTabId));
    });
    const before = received.length;
    script.push(tools(["browser", { action: "snapshot" }]), "后台查看完成");
    replyWithTool(held, "new_tab", { url: background });
    const result = (await request(before + 2)).body.messages.filter(m => m.role === "tool").at(-1).content;
    const snapshot = JSON.parse(result.split("<pinned_core_context>")[0]);
    assert.equal(snapshot.url, background);
    assert.match(snapshot.text, /Apply/);
    await eventually(async () => !(await p.evaluate(() => window.zeroDesktop.agent.listActiveRuns())).length,
      "The background browser task did not finish");
    assert.deepEqual(await p.evaluate(() => [...new Set(window.browserSelections)]), [activeTabId]);
    assert.equal((await state()).viewAttached, true);
    assert.equal(await address.inputValue(), foreground);
    assert.ok(await answer.isVisible());
    console.log("PASS a background chat reads its own new tab without tabId and never takes the foreground selection");
  });
});
