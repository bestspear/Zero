import assert from "node:assert/strict";
import { join } from "node:path";
import { button, configure, desktop, draft, shortcut, untilIdle } from "./helpers.mjs";
import { eventually, withRelay } from "./relay.mjs";

await withRelay(async ({ url, request, received, script }) => {
  await desktop(async ({ page, app }) => {
    await configure(page, url + "/v1", "fixture");
    const minSize = await app.evaluate(({ BrowserWindow }) =>
      BrowserWindow.getAllWindows().find(w => w.isVisible()).getMinimumSize());
    assert.deepEqual(minSize, [960, 640]);
    const toolbar = page.getByTestId("composer-toolbar");
    const control = name => toolbar.locator('[data-composer-control="' + name + '"]');
    const selectors = ["mode", "permission", "thinking", "model"];
    await button(toolbar, "自动").waitFor();
    assert.equal(await control("attach").count(), 0);
    assert.equal(await control("image").count(), 0);
    const resize = async (width, height = 640) => {
      await app.evaluate(({ BrowserWindow }, size) => {
        const win = BrowserWindow.getAllWindows().find(w => w.isVisible());
        win.setSize(...size);
      }, [width, height]);
      await page.waitForFunction(w => innerWidth === w, width);
    };
    const drag = async (splitter, x) => {
      const bounds = await splitter.boundingBox();
      const y = bounds.y + bounds.height / 2;
      await page.mouse.move(bounds.x + bounds.width / 2, y);
      await page.mouse.down();
      await page.mouse.move(x, y, { steps: 8 });
      await page.mouse.up();
    };
    const capture = async name => {
      if (process.env.ZERO_COMPOSER_SHOTS) {
        await page.screenshot({ path: join(process.env.ZERO_COMPOSER_SHOTS, name + ".png"), scale: "css" });
      }
    };

    // Measure rendered buttons after layout and ResizeObserver, including the
    // actual hit target. A single-line flex row can still clip its last item.
    const check = async (actions, labels) => {
      await control(actions.at(-1)).waitFor();
      const row = await toolbar.evaluate(async el => {
        await new Promise(resolve => requestAnimationFrame(() => requestAnimationFrame(resolve)));
        const rect = el.getBoundingClientRect();
        const buttons = [...el.querySelectorAll("[data-composer-control]")].map(btn => {
          const { left, right, width, top, height } = btn.getBoundingClientRect();
          const y = top + height / 2;
          const visible = node => node.getBoundingClientRect().width > 1 && node.checkVisibility();
          return {
            name: btn.dataset.composerControl,
            left, right, width, height, y,
            hit: btn.contains(document.elementFromPoint(left + width / 2, y)),
            icon: [...btn.querySelectorAll("svg")].some(visible),
            text: [...btn.querySelectorAll("span")].some(span => span.textContent.trim() && visible(span)),
          };
        });
        return { left: rect.left, right: rect.right, overflow: el.scrollWidth - el.clientWidth, buttons };
      });
      const expected = [...selectors, ...actions];
      const info = JSON.stringify(row);
      assert.deepEqual(row.buttons.map(b => b.name), expected, info);
      assert.equal(await toolbar.getByRole("button").count(), expected.length, "unexpected toolbar button " + info);
      assert.ok(row.overflow <= 1, "toolbar overflows " + info);
      let edge = row.left;
      for (const btn of row.buttons) {
        assert.ok(Math.abs(btn.y - row.buttons[0].y) <= 1, "buttons on different rows " + info);
        assert.ok(btn.left >= edge - 0.5 && btn.right <= row.right + 0.5, "overlap or clipping " + info);
        assert.ok(btn.width >= 24 && btn.height >= 24 && btn.hit, "unusable control " + info);
        if (btn.name === "steer") {
          assert.ok(btn.icon && !btn.text && btn.width === btn.height, "Steer should be a square icon button " + info);
        } else if (labels !== undefined && [...selectors, "queue"].includes(btn.name)) {
          assert.equal(btn.text, labels, "unexpected label visibility " + info);
          if (!labels) assert.ok(btn.icon, "missing compact icon " + info);
        }
        edge = btn.right;
      }
    };

    const longModel = "layout-model-" + "long-model-name-".repeat(4);
    await page.keyboard.press(shortcut + "+,");
    const modelInput = page.getByPlaceholder(/手动添加模型 ID/);
    await modelInput.fill(longModel);
    await modelInput.press("Enter");
    await page.getByText(longModel, { exact: true }).waitFor();
    await page.keyboard.press("Escape");
    await control("model").click();
    await button(page, longModel).click();
    await control("model").and(page.getByTitle(longModel)).waitFor();
    await draft(page).fill("检查工具栏布局");
    await resize(1260, 800);
    await check(["send"], true);
    for (const w of [1160, 1120, 1114, 1102, 1101, 1080, 1024, 960]) {
      await resize(w);
      await check(["send"]);
      if (w === 1120) await capture("medium");
    }
    await page.keyboard.press(shortcut + "+\\");
    const launcher = page.getByPlaceholder("搜索模块、文件或输入网址");
    await launcher.waitFor();
    await check(["send"], false);
    await button(toolbar, "自动").waitFor();
    await capture("compact");
    for (const [name, label] of [
      ["mode", "快速"], ["permission", "手动审批（安全模式）"], ["thinking", "思考 · 最大"], ["model", "model-b"],
    ]) {
      await control(name).click();
      await page.getByText(label, { exact: true }).click();
      await check(["send"], false);
    }
    console.log("PASS composer stays aligned across window widths and compact selectors remain usable with both panes open");

    script.push({ silent: true }, "已恢复");
    await control("send").click();
    const stream = await request(1);
    assert.equal(stream.body.model, "model-b");
    assert.match(stream.body.messages.at(-1).content, /Mode: fast\b/);
    await check(["stop"], false);
    const pending = "保留这条未发送的输入";
    await draft(page).fill(pending);
    const busy = ["steer", "queue", "stop"];
    await check(busy, false);
    const steer = button(toolbar, "插队");
    assert.match(await steer.getAttribute("title"), /插队.*(⌘↵|Ctrl\+Enter)/);
    assert.ok((await steer.getAttribute("aria-keyshortcuts")).split(" ").includes(shortcut + "+Enter"));
    await capture("compact-running");
    await page.getByTitle("Switch to English").click();
    await button(page, "Settings").waitFor();
    await check(busy, false);
    assert.match(await button(toolbar, "Steer").getAttribute("title"), /Steer/);
    await page.getByTitle("切换为简体中文").click();
    await button(page, "设置").waitFor();
    await page.keyboard.press(shortcut + "+b");
    await page.getByTitle("展开侧边栏 (⌘B)").waitFor();
    await check(busy);
    await page.keyboard.press(shortcut + "+\\");
    await launcher.waitFor({ state: "hidden" });
    await resize(1260, 800);
    await check(busy, true);
    await capture("wide-running");
    console.log("PASS Steer, Queue and Stop stay on one line while typing, switching languages and restoring labels");

    await page.keyboard.press(shortcut + "+b");
    await page.keyboard.press(shortcut + "+\\");
    await launcher.waitFor();
    // Change the available column width without a window resize, then
    // shrink the whole window while both panes retain their preferred widths.
    const splitters = page.locator(".cursor-col-resize");
    const before = (await toolbar.boundingBox()).width;
    await drag(splitters.first(), 340);
    await check(busy);
    await drag(splitters.last(), 680);
    await check(busy);
    assert.ok((await toolbar.boundingBox()).width < before, "dragging the panes did not resize the composer");
    await resize(960);
    await check(busy, false);
    assert.ok((await page.locator("main").boundingBox()).width >= 380);
    await control("stop").click();
    await eventually(() => stream.closed, "Stop did not close the stream");
    await check(["resume", "send"], false);
    assert.equal(await draft(page).inputValue(), pending);
    await capture("compact-paused");
    await control("resume").click();
    await page.getByText("已恢复", { exact: true }).waitFor();
    await untilIdle(page);
    assert.equal(received.length, 2);
    assert.doesNotMatch(JSON.stringify(received[1].body), /保留这条未发送的输入/);
    assert.equal(await draft(page).inputValue(), pending);
    await check(["send"], false);
    console.log("PASS compact Stop and Resume work beside Send without submitting or losing the draft");
  });
});
