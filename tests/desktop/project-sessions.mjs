import assert from "node:assert/strict";
import { join } from "node:path";
import {
  button, configure, desktop, draft, renameActiveSession, send, sessionTitle, shortcut, untilIdle,
} from "./helpers.mjs";
import { eventually, withRelay } from "./relay.mjs";

await withRelay(async ({ url, request }) => {
  await desktop(async ({ page: p }, restart) => {
    await configure(p, url + "/v1", "fixture");
    await p.getByTitle("添加项目").click();
    await p.getByPlaceholder("留空则使用文件夹名称").fill("Application");
    await button(p, "添加到侧边栏").click();
    const project = () => p.locator('aside [data-project-id][aria-label="Application"]');
    const rows = () => project().locator("..").locator("[data-conversation-id]");
    const labels = () => rows().evaluateAll(els => els.map(el => el.getAttribute("aria-label")));
    const limit = () => button(project(), "显示对话数量");
    const compact = () => project().locator("button[aria-pressed]");
    const option = name => p.getByRole("menuitemradio", { name, exact: true });
    const capture = async name => {
      if (process.env.ZERO_SIDEBAR_SHOTS) {
        await p.locator("aside").first().screenshot({ path: join(process.env.ZERO_SIDEBAR_SHOTS, name + ".png"), scale: "css" });
      }
    };
    const titles = ["生成周报", "整理笔记", "项目规划", "会议记录", "翻译", "校对", "总结"];
    for (const [i, title] of titles.entries()) {
      if (i) await p.keyboard.press(shortcut + "+n");
      await renameActiveSession(p, title);
      if (i < 2) {
        await send(p, title);
        await request(i + 1);
      }
    }
    const all = [...titles].reverse();
    assert.deepEqual(await labels(), all);
    await draft(p).fill("草稿");
    const projectName = () => project().getByText("Application", { exact: true });
    await projectName().click();
    assert.equal(await rows().count(), 0);
    await projectName().click();
    assert.deepEqual(await labels(), all);
    const toggle = button(project(), "收起项目");
    const area = await toggle.boundingBox();
    const title = await projectName().boundingBox();
    assert.ok(area.x + area.width - 2 > title.x + title.width);
    await toggle.click({ position: { x: area.width - 2, y: area.height / 2 } });
    assert.equal(await rows().count(), 0);
    await button(project(), "展开项目").press("Space");
    assert.deepEqual(await labels(), all);
    await projectName().click({ button: "right" });
    await p.getByRole("menuitem", { name: "重命名" }).waitFor();
    await p.keyboard.press("Escape");
    assert.deepEqual(await labels(), all);
    const folder = () => project().locator("button[aria-expanded]:not([aria-haspopup]) svg").last();
    await folder().click();
    assert.equal(await rows().count(), 0);
    await folder().click();
    assert.deepEqual(await labels(), all);
    for (const action of [limit(), compact()]) {
      assert.equal(await action.textContent(), "");
      assert.ok(await action.locator("svg").isVisible());
    }
    await limit().click();
    await capture("options");
    await limit().click();
    assert.equal(await p.getByRole("menu").count(), 0);
    await limit().click();
    await option("全部").press("Home");
    await p.keyboard.press("Enter");
    assert.deepEqual(await labels(), all.slice(0, 5));
    await compact().click();
    assert.deepEqual(await labels(), ["总结", "校对", "整理笔记", "生成周报"]);
    await capture("compact");
    assert.equal(await compact().getAttribute("aria-pressed"), "true");
    assert.equal(await sessionTitle(p).innerText(), "总结");
    assert.equal(await draft(p).inputValue(), "草稿");
    const other = p.locator('aside [data-project-id][aria-label="默认空间"]');
    await button(other, "收起项目").click();
    await button(other, "展开项目").click();
    assert.equal(await sessionTitle(p).innerText(), "总结");
    assert.equal(await other.locator("button[aria-pressed]").getAttribute("aria-pressed"), "false");
    console.log("PASS folder clicks and project-specific view controls preserve drafts, selection and concurrent work");

    (await request(1)).finish("周报完成");
    await eventually(async () => (await rows().count()) === 3, "Finished session did not leave the compact list");
    // One marker is visible, the second completion is still in the alert delay at shutdown.
    await project().getByTitle("任务已完成，尚未查看").waitFor();
    (await request(2)).finish("笔记整理完成");
    await untilIdle(p);
    assert.deepEqual(await labels(), all.slice(0, 2));
    ({ page: p } = await restart());
    await compact().waitFor();
    assert.deepEqual(await labels(), all.slice(0, 2));
    await compact().click();
    assert.deepEqual(await labels(), all.slice(0, 5));
    await compact().click();
    await limit().click();
    assert.equal(await option("5").getAttribute("aria-checked"), "true");
    await option("全部").click();
    assert.deepEqual(await labels(), all);
    assert.equal(await rows().locator("[data-unread-completion]").count(), 2);
    assert.equal(await compact().getAttribute("aria-pressed"), "false");
    console.log("PASS compact status follows completions and survives restart, restores the previous limit, and preserves unread markers");

    const splitter = await p.locator(".cursor-col-resize").first().boundingBox();
    const y = splitter.y + splitter.height / 2;
    await p.mouse.move(splitter.x + splitter.width / 2, y);
    await p.mouse.down();
    await p.mouse.move(170, y, { steps: 6 });
    await p.mouse.up();
    const aside = p.locator("aside").first();
    await eventually(async () => (await aside.boundingBox()).width === 210, "Did not reach minimum width");
    const hits = await project().getByRole("button").evaluateAll(buttons => buttons.map(btn => {
      const rect = btn.getBoundingClientRect();
      return rect.width >= 24 && rect.height >= 24 &&
        btn.contains(document.elementFromPoint(rect.left + rect.width / 2, rect.top + rect.height / 2));
    }));
    assert.deepEqual(hits, [true, true, true, true]);
    await projectName().click();
    assert.equal(await rows().count(), 0);
    await projectName().click();
    assert.deepEqual(await labels(), all);
    await limit().click();
    const bounds = await p.getByRole("menu").boundingBox();
    assert.ok(bounds.x >= 0 && bounds.x + bounds.width <= 210);
    await capture("minimum");
    await p.keyboard.press("Escape");
    assert.ok(await limit().evaluate(el => el === document.activeElement));
    assert.deepEqual(await labels(), all);
    console.log("PASS all project controls and the count picker fit at minimum sidebar width, Escape returns focus");
  });
});
