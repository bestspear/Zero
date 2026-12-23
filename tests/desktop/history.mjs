import assert from "node:assert/strict";
import { existsSync, readFileSync, renameSync, statSync, unlinkSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { configure, desktop, send, sessionTitle, untilIdle } from "./helpers.mjs";
import { tools, withRelay } from "./relay.mjs";

const key = "zero.workspaceState.v2";
await withRelay(async ({ url, script, request }) => {
  await desktop(async ({ page, workspace }, restart) => {
    const data = join(workspace, "..", "Zero", "zero-agent-data");
    const manifest = join(data, "workspace-state.json");
    const file = ref => join(data, "history", ref.key + ".json");
    const stored = id => JSON.parse(readFileSync(manifest, "utf8")).conversations.find(c => c.id === id);
    const sessions = () => page.evaluate(() => window.zeroDesktop.agent.listSessions());
    const row = id => page.locator('[data-conversation-id="' + id + '"]');
    const area = () => page.getByRole("region", { name: "对话记录" });
    const latest = () => page.locator("[data-history-latest]");
    const marker = i => page.locator('[data-turn-id="u-' + i + '"]');
    const jump = async i => {
      await marker(i).click();
      await page.waitForFunction(i => {
        const el = document.querySelector("[data-history-total]");
        const node = document.querySelector('[data-message-id="u-' + i + '"]');
        if (!node || !el) return false;
        const top = node.getBoundingClientRect().top - el.getBoundingClientRect().top;
        return top >= -1 && top <= 32 && document.querySelector('[aria-current=step]')?.dataset.turnId === "u-" + i;
      }, i);
    };
    const markers = () => page.locator("[data-turn-id]").evaluateAll(nodes => nodes.map(b => b.getAttribute("aria-label")));

    await configure(page, url + "/v1", "fixture");
    script.push("LIVE_END");
    await send(page, "LIVE_ROOT");
    await untilIdle(page);
    const [source] = await sessions();
    await page.waitForFunction(k => localStorage.getItem(k)?.includes("LIVE_END"), key);
    // Seed only the legacy UI cache. No synthetic turns should reach the model.
    await page.addInitScript(({ key, id }) => {
      const saved = JSON.parse(localStorage.getItem(key));
      if (!saved) return;
      const c = saved.conversations.find(c => c.id === id);
      const now = Date.now() - 50000;
      c.messages.unshift(...Array.from({ length: 80 }, (_, i) => [
        { id: "u-" + i, role: "user", content: "older question " + i, attachments: [], createdAt: now + i * 2 },
        { id: "a-" + i, role: "assistant", runId: "old-" + i, createdAt: now + i * 2 + 1, status: "done",
          blocks: [
            { kind: "text", id: "ans-" + i, content: "older response " + i + "\n\nSecond paragraph." },
            { kind: "tool_call", id: "tool-" + i, category: "terminal", name: "exec", status: "success",
              summary: "exec.run", input: { command: "echo " + i }, output: "old output " + i + "\n" + "data ".repeat(600) },
          ] },
      ]).flat());
      localStorage.setItem(key, JSON.stringify(saved));
    }, { key, id: source.id });
    // Block the directory in this temporary profile to reproduce an I/O error.
    const blocked = join(data, "history");
    writeFileSync(blocked, "unavailable", { flag: "wx" });
    await page.reload();
    await page.getByRole("alert").filter({ hasText: "旧消息归档失败" }).waitFor();
    assert.equal(await area().locator("[data-message-id]").count(), 162);
    await jump(20);
    const relativeTop = () => area().evaluate(el => el.querySelector('[data-message-id="u-20"]')
      .getBoundingClientRect().top - el.getBoundingClientRect().top);
    const savedTop = await relativeTop();
    await page.evaluate(() => new Promise(resolve => requestAnimationFrame(() => requestAnimationFrame(resolve))));
    unlinkSync(blocked);
    await page.getByRole("button", { name: "重试保存" }).click();
    await page.waitForFunction(() => Number(document.querySelector("[data-history-total]")?.dataset.historyTotal) > 3);
    await page.waitForFunction(() => window.zeroDesktop.workspace.readSnapshot().data?.includes("historyPages"));
    const hot = stored(source.id);
    const refs = hot.historyPages;
    await area().locator('[data-message-id="u-20"][data-history-page]').waitFor();
    assert.ok(Math.abs((await relativeTop()) - savedTop) < 3, "Archiving displaced the current question");
    await latest().click();
    await page.locator('[data-history-pages="0"]').waitFor();
    assert.equal(await area().locator("[data-message-id]").count(), 12);
    assert.equal(hot.messages.length, 12);
    assert.equal(refs.reduce((n, ref) => n + ref.count, 0), 150);
    assert.equal(await area().getAttribute("data-history-pages"), "0");
    assert.ok(!readFileSync(manifest, "utf8").includes("old output 0"));
    assert.equal(JSON.parse(readFileSync(file(refs[0]), "utf8")).messages[0].id, "u-0");
    console.log("PASS migrated 162 UI messages", { pages: refs.length, hot: hot.messages.length,
      archiveBytes: refs.reduce((n, ref) => n + statSync(file(ref)).size, 0), snapshotBytes: statSync(manifest).size });

    const expected = await markers();
    assert.equal(expected.length, 81);
    assert.deepEqual(expected.slice(0, 80), Array.from({ length: 80 }, (_, i) => "Turn " + (i + 1) + ": older question " + i));
    const fullHeight = await area().evaluate(el => el.scrollHeight);
    assert.ok(fullHeight > 13000);
    const rail = page.locator("[data-turn-rail]");
    assert.ok(await rail.evaluate(el => el.clientHeight > 0 && el.scrollHeight > el.clientHeight));
    await marker(0).hover();
    await page.locator('[data-turn-preview="u-0"]').waitFor();
    await jump(0);
    assert.equal(await area().getAttribute("data-history-live"), "false");
    await jump(61);
    await jump(25);
    await page.evaluate(() => {
      for (const i of [62, 24, 72, 9]) document.querySelector('[data-turn-id="u-' + i + '"]').click();
    });
    await page.waitForFunction(() => document.querySelector('[data-message-id="u-9"]') &&
      document.querySelector('[aria-current=step]')?.dataset.turnId === "u-9");
    for (const ratio of [0.52, 0, 0.83, 0.35, 0]) {
      await area().evaluate((el, ratio) => { el.scrollTop = (el.scrollHeight - el.clientHeight) * ratio; }, ratio);
      await page.waitForFunction(() => {
        const el = document.querySelector("[data-history-total]");
        const center = el.getBoundingClientRect().top + el.clientHeight / 2;
        return [...el.querySelectorAll("[data-history-index][data-state=ready]")].some(node => {
          const b = node.getBoundingClientRect();
          return b.top <= center && b.bottom >= center;
        });
      });
      assert.ok(Number(await area().getAttribute("data-history-pages")) <= 3);
      assert.equal(await area().evaluate(el => el.scrollHeight), fullHeight);
      assert.deepEqual(await markers(), expected);
    }
    await area().locator('[data-message-id="u-0"]').waitFor();
    assert.equal(await area().evaluate(el => el.scrollTop), 0);
    await latest().click();
    await page.locator('[data-history-pages="0"]').waitFor();
    await area().getByText("LIVE_END").waitFor();
    console.log("PASS stable scroll extent, direct thumb seeks, rapid jumps, all 81 markers and return-to-latest", fullHeight);

    // Simulate the previous release's index, which has no prompt metadata.
    await page.evaluate(() => window.addEventListener("beforeunload", () => {
      const ws = window.zeroDesktop.workspace;
      const snapshot = JSON.parse(ws.readSnapshot().data);
      for (const conv of snapshot.conversations) for (const p of conv.historyPages ?? []) {
        delete p.navigation;
        delete p.estimatedHeight;
      }
      ws.commitSnapshot(JSON.stringify(snapshot));
    }, { once: true }));
    await page.reload();
    await marker(0).waitFor();
    assert.deepEqual(await markers(), expected);
    await page.waitForFunction(() => window.zeroDesktop.workspace.readSnapshot().data?.includes("estimatedHeight"));
    console.log("PASS legacy indexes rebuilt and persisted");

    ({ page } = await restart());
    await area().getByText("LIVE_END").waitFor();
    const missing = file(refs[0]);
    renameSync(missing, missing + ".backup");
    await area().evaluate(el => { el.scrollTop = 0; });
    const retry = page.getByRole("button", { name: "消息加载失败，点击重试" });
    await retry.waitFor();
    renameSync(missing + ".backup", missing);
    await retry.click();
    await area().locator('[data-message-id="u-0"]').waitFor();
    await row(source.id).click({ button: "right" });
    await page.getByRole("menuitem", { name: "创建分支", exact: true }).click();
    await sessionTitle(page).filter({ hasText: "分支" }).waitFor();
    const branch = (await sessions()).find(s => s.id !== source.id);
    assert.deepEqual(stored(branch.id).historyPages.map(p => p.key), refs.map(p => p.key));
    await page.locator('[data-history-pages="0"]').waitFor();
    await jump(73);
    const old = area().locator('[data-message-id="' + refs.at(-1).lastId + '"]');
    await old.getByRole("button", { name: "保存为产物" }).click();
    await old.getByRole("button", { name: "查看产物" }).waitFor();
    await row(source.id).click();
    await page.locator('[data-history-pages="0"]').waitFor();
    await jump(73);
    await old.getByRole("button", { name: "保存为产物" }).waitFor();
    console.log("PASS restart, missing page retry, shared immutable pages, independent artifacts and session switch");

    script.push({ silent: true });
    await send(page, "FOLLOW_UP");
    const live = await request(2);
    assert.match(JSON.stringify(live.body.messages), /LIVE_ROOT/);
    assert.doesNotMatch(JSON.stringify(live.body.messages), /older question|older response|old output/);
    await page.locator('[data-history-pages="0"]').waitFor();
    await jump(4);
    live.finish("LATEST_RESULT");
    await untilIdle(page);
    assert.equal(await area().getAttribute("data-history-live"), "false");
    await latest().click();
    await area().getByText("LATEST_RESULT").waitFor();
    ({ page } = await restart());
    await area().getByText("LATEST_RESULT").waitFor();
    await jump(73);
    console.log("PASS UI archives are absent from model context; live completion while reading history survives restart");

    await page.getByTitle("执行权限与审批策略").click();
    await page.getByRole("button", { name: /手动审批/ }).last().click();
    script.push(tools(["fs", { action: "write", path: "pending.txt", content: "must not run" }]), "DENIED_OK");
    await send(page, "Request approval");
    const deny = page.getByRole("button", { name: "拒绝", exact: true });
    await deny.waitFor();
    await jump(4);
    assert.equal(await area().getAttribute("data-history-live"), "false");
    await page.getByRole("button", { name: "查看待审批操作" }).click();
    await page.waitForFunction(() => {
      const region = document.querySelector("[data-history-total]").getBoundingClientRect();
      const approval = document.querySelector("[data-pending-approval]").getBoundingClientRect();
      return approval.top >= region.top && approval.bottom <= region.bottom;
    });
    await deny.click();
    await area().getByText("DENIED_OK").waitFor();
    await untilIdle(page);
    assert.ok(!existsSync(join(workspace, "pending.txt")));
    console.log("PASS approval is reachable when browsing the oldest pages");
  });
});
