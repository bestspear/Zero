import assert from "node:assert/strict";
import { join } from "node:path";
import { setTimeout as sleep } from "node:timers/promises";
import {
  button, composerStop, configure, desktop, draft, renameActiveSession, send, sessionTitle, shortcut, untilIdle,
} from "./helpers.mjs";
import { eventually, withRelay } from "./relay.mjs";

const row = (page, title) => page.locator("aside").getByRole("group", { name: title, exact: true });
const dot = (page, title) => row(page, title).locator("[data-unread-completion]");

await withRelay(async ({ url, script, request }) => {
  await desktop(async ({ page: p, app }) => {
    const trackPlayback = () => {
      window.sounds = [];
      const play = HTMLMediaElement.prototype.play;
      HTMLMediaElement.prototype.play = function () {
        const record = { src: this.src, ended: false };
        window.sounds.push(record);
        this.addEventListener("ended", () => { record.ended = true; }, { once: true });
        return play.call(this);
      };
    };
    await p.addInitScript(trackPlayback);
    await p.evaluate(trackPlayback);
    const sounds = () => p.evaluate(() => window.sounds);
    const notice = p.getByRole("status").filter({ hasText: "任务已完成" });
    const general = async () => {
      await p.keyboard.press(shortcut + "+,");
      await button(p, "通用与工具").click();
    };
    const sound = p.getByRole("switch", { name: "任务完成提示音" });
    const banner = p.getByRole("switch", { name: "任务完成通知" });
    const shot = async (name) => {
      if (process.env.ZERO_NOTIFICATION_SHOTS) {
        await p.screenshot({ path: join(process.env.ZERO_NOTIFICATION_SHOTS, name + ".png"), scale: "css" });
      }
    };
    await configure(p, url + "/v1", "fixture");
    await renameActiveSession(p, "项目进度汇总");
    script.push({ silent: true }, { silent: true });
    await send(p, "整理项目进度。");
    const first = await request(1);
    await send(p, "再列出下周的目标。");
    first.finish("本周的工作已整理。");
    const second = await request(2);
    await sleep(350);
    assert.equal(await notice.count(), 0);
    assert.deepEqual(await sounds(), []);
    await p.keyboard.press(shortcut + "+n");
    await draft(p).fill("在另一个会话中保留的草稿");
    second.finish("下周的目标已列出。");
    await notice.waitFor();
    await dot(p, "项目进度汇总").waitFor();
    assert.equal(await draft(p).inputValue(), "在另一个会话中保留的草稿");
    assert.notEqual(await sessionTitle(p).innerText(), "项目进度汇总");
    const box = await notice.boundingBox();
    assert.ok(box.y >= 44 && box.y < 80 && box.x + box.width > await p.evaluate(() => innerWidth - 30));
    const activity = p.getByTitle("收起卡片", { exact: true });
    assert.ok((await activity.boundingBox()).y >= box.y + box.height);
    const card = p.getByRole("region", { name: "会话产物", exact: true });
    await card.getByRole("button", { name: /会话产物/ }).click();
    const list = p.getByRole("region", { name: "产物", exact: true });
    await list.waitFor();
    const withinChat = await notice.boundingBox();
    assert.ok(withinChat.x + withinChat.width <= (await list.boundingBox()).x);
    await list.getByTitle("重新检查文件", { exact: true }).click();
    await p.getByRole("button", { name: /关闭右侧面板/ }).click();
    await eventually(async () => (await sounds())[0]?.ended, "bundled sound did not finish playback");
    assert.equal((await sounds()).length, 1);
    assert.match((await sounds())[0].src, /task-complete.*\.mp3$/);
    await shot("completion");
    await notice.getByRole("button", { name: /项目进度汇总/ }).click();
    await notice.waitFor({ state: "hidden" });
    await dot(p, "项目进度汇总").waitFor({ state: "detached" });
    assert.equal(await sessionTitle(p).innerText(), "项目进度汇总");
    await p.getByText("下周的目标已列出。", { exact: true }).waitFor();
    console.log("PASS a queue plays the bundled audio once and clicking its banner returns to the right conversation");

    await general();
    await sound.click();
    await shot("settings");
    await p.keyboard.press("Escape");
    await p.reload();
    await draft(p).waitFor();
    await general();
    assert.equal(await sound.getAttribute("aria-checked"), "false");
    await p.keyboard.press("Escape");
    await sleep(350);
    assert.deepEqual(await sounds(), []);
    assert.equal(await notice.count(), 0);
    script.push("已完成更新。");
    await send(p, "更新进度。");
    await notice.waitFor();
    assert.equal(await dot(p, "项目进度汇总").count(), 0);
    assert.deepEqual(await sounds(), []);
    await button(notice, "关闭通知").click();
    await notice.waitFor({ state: "detached" });
    console.log("PASS mute survives reload, old replies stay silent and the visual notice is dismissible");

    await general();
    await button(p, "试听提示音").click();
    await eventually(async () => (await sounds())[0]?.ended, "sound preview did not finish");
    assert.equal(await sound.getAttribute("aria-checked"), "false");
    await sound.click();
    await banner.click();
    await p.keyboard.press("Escape");
    script.push("检查结束。");
    await send(p, "请检查进度。");
    await eventually(async () => (await sounds())[1]?.ended, "sound-only completion did not play");
    assert.equal(await notice.count(), 0);
    await general();
    await banner.click();
    await p.keyboard.press("Escape");
    script.push({ silent: true });
    await send(p, "暂停这次检查。");
    await request(5);
    await composerStop(p).click();
    await untilIdle(p);
    await sleep(350);
    assert.equal(await notice.count(), 0);
    assert.equal((await sounds()).length, 2);
    console.log("PASS independent banner and audio preferences, explicit preview and silent cancellation");

    script.push({ silent: true });
    await send(p, "核对进度。");
    const duringSettings = await request(6);
    await general();
    duringSettings.finish("进度已核对。");
    await eventually(async () => (await sounds())[2]?.ended, "no alert while editing settings");
    assert.equal(await notice.count(), 0);
    await p.keyboard.press("Escape");
    await notice.waitFor();
    await p.mouse.move(30, 200);
    await notice.waitFor({ state: "detached", timeout: 7500 });
    console.log("PASS a banner waits behind settings and disappears after returning to the chat");

    // Capture the OS handoff without posting to the real notification center.
    await app.evaluate(({ Notification, BrowserWindow }) => {
      Notification.isSupported = () => true;
      Notification.prototype.show = function () { globalThis.nativeAlert = this; };
      BrowserWindow.getAllWindows()[0].isFocused = () => false;
    });
    script.push({ silent: true });
    await send(p, "确认完成。");
    const background = await request(7);
    await p.keyboard.press(shortcut + "+n");
    background.finish("确认成功。");
    await eventually(() => app.evaluate(() => !!globalThis.nativeAlert), "no system notification");
    await dot(p, "项目进度汇总").waitFor();
    assert.equal(await notice.count(), 0);
    await app.evaluate(() => { globalThis.nativeAlert.emit("click"); });
    await p.getByText("确认成功。", { exact: true }).waitFor();
    await dot(p, "项目进度汇总").waitFor({ state: "detached" });
    assert.equal(await sessionTitle(p).innerText(), "项目进度汇总");
    assert.equal((await sounds()).length, 4);
    console.log("PASS native notification click restores the conversation without a duplicate in-app banner");
  });
});

await withRelay(async ({ url, script, request }) => {
  await desktop(async ({ page: p }, restart) => {
    await configure(p, url + "/v1", "fixture");
    await p.keyboard.press(shortcut + "+,");
    await button(p, "通用与工具").click();
    for (const name of ["任务完成通知", "任务完成提示音"]) {
      await p.getByRole("switch", { name }).click();
    }
    await p.keyboard.press("Escape");
    const titles = ["核对月报", "整理会议记录"];
    script.push({ silent: true }, { silent: true });
    for (const [i, title] of titles.entries()) {
      await renameActiveSession(p, title);
      await send(p, title);
      await request(i + 1);
      await p.keyboard.press(shortcut + "+n");
    }
    assert.equal(await p.locator("[data-unread-completion]").count(), 0);
    (await request(2)).finish("会议记录整理完成。");
    (await request(1)).finish("月报核对完成。");
    for (const title of titles) await dot(p, title).waitFor();
    assert.equal(await p.getByRole("status").filter({ hasText: "任务已完成" }).count(), 0);
    const first = row(p, titles[0]);
    const bounds = await dot(p, titles[0]).boundingBox();
    const name = await first.getByText(titles[0], { exact: true }).boundingBox();
    assert.ok(bounds.width >= 6 && bounds.width <= 9 && bounds.x + bounds.width < name.x);
    assert.ok(Math.abs(bounds.y + bounds.height / 2 - name.y - name.height / 2) < 1);
    await first.click({ button: "right" });
    await p.keyboard.press("Escape");
    await first.hover();
    await button(first, "置顶").click();
    await dot(p, titles[0]).waitFor();
    await p.mouse.move(400, 300);
    if (process.env.ZERO_NOTIFICATION_SHOTS) {
      await p.locator("aside").first().screenshot({ path: join(process.env.ZERO_NOTIFICATION_SHOTS, "unread.png") });
    }
    ({ page: p } = await restart());
    for (const title of titles) await dot(p, title).waitFor();
    const pinned = row(p, titles[0]);
    const titleX = async () => (await pinned.getByText(titles[0], { exact: true }).boundingBox()).x;
    const unreadX = await titleX();
    await pinned.click();
    await dot(p, titles[0]).waitFor({ state: "detached" });
    assert.equal(await titleX(), unreadX);
    await dot(p, titles[1]).waitFor();
    await row(p, titles[1]).press("Enter");
    await dot(p, titles[1]).waitFor({ state: "detached" });
    await p.keyboard.press(shortcut + "+n");
    ({ page: p } = await restart());
    for (const title of titles) await row(p, title).waitFor();
    assert.equal(await p.locator("[data-unread-completion]").count(), 0);
    console.log("PASS independent unread dots survive muted notifications, pinning and restart until click or keyboard selection");
  });
});
