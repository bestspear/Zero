import assert from "node:assert/strict";
import { readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { configure, desktop, draft, renameActiveSession, send, sessionTitle, untilIdle } from "./helpers.mjs";
import { withRelay } from "./relay.mjs";

const key = "zero.workspaceState.v2";
const lines = 400;
const body = "正在核对项目数据，当前批次已完成。".repeat(420);
assert.ok(body.length < 7900); // Each individual output fits the normal 8,000-character cache.

await withRelay(async ({ url, script, received }) => {
  await desktop(async ({ page, workspace }, restart) => {
    const file = join(workspace, "..", "Zero", "zero-agent-data", "workspace-state.json");
    const sessions = () => page.evaluate(() => window.zeroDesktop.agent.listSessions());
    const row = id => page.locator(`[data-conversation-id="${id}"]`);
    const history = () => page.getByRole("region", { name: "对话记录" });
    const reply = text => history().getByText(text, { exact: true });
    const checkHistory = async id => {
      await row(id).click();
      await reply("SOURCE_OK").waitFor();
      const tools = history().locator('[data-tool="exec"]');
      assert.equal(await tools.count(), lines, "Lost tool calls");
      // Expanded cards can load older output asynchronously from the archive.
      // Check every character without exporting megabytes over CDP.
      const mismatch = await tools.evaluateAll(async (cards, body) => {
        const toggles = cards.map(card => card.querySelector("button[aria-expanded]"));
        for (const toggle of toggles) toggle.click();
        try {
          const deadline = performance.now() + 6000;
          let index = 0;
          while (index < cards.length && performance.now() < deadline) {
            await new Promise(resolve => requestAnimationFrame(resolve));
            while (index < cards.length && cards[index].querySelectorAll("pre")[1]?.textContent ===
              `记录 ${index}\n${body}\n结束 ${index}`) index++;
          }
          return index === cards.length ? -1 : index;
        } finally {
          for (const toggle of toggles) toggle.click();
        }
      }, body);
      assert.equal(mismatch, -1, `Missing or truncated output at index ${mismatch}`);
    };

    // Use a real model turn from the local fixture so the main process also
    // has a valid session to fork. Only enlarge its renderer-side history.
    await configure(page, url + "/v1", "fixture");
    script.push("SOURCE_OK");
    await send(page, "历史记录存储回归");
    await reply("SOURCE_OK").waitFor();
    await untilIdle(page);
    const [source] = await sessions();
    await page.waitForFunction(key => localStorage.getItem(key)?.includes("SOURCE_OK"), key);
    // A reload flushes the old renderer on beforeunload. Seed the next one
    // before the app starts. A desktop restart does not inherit this script.
    await page.addInitScript(({ key, id, body, lines }) => {
      const saved = JSON.parse(localStorage.getItem(key));
      const conversation = saved.conversations.find(c => c.id === id);
      conversation.messages.at(-1).blocks.unshift(...Array.from({ length: lines }, (_, i) => ({
        id: "record-" + i, kind: "tool_call", name: "exec", category: "terminal", status: "success",
        summary: "exec.run", input: { command: "echo " + i }, durationMs: 10,
        output: `记录 ${i}\n${body}\n结束 ${i}`,
      })));
      const single = JSON.stringify(saved);
      localStorage.setItem(key, single);
      // Electron's quota varies across versions (100 MiB in Electron 35).
      // Reserve space in this disposable profile to keep the UI fixture small.
      // Leave 2–4 MiB free for ordinary saves, but not a second 5+ MiB history.
      const chunk = "占".repeat(1024 * 1024);
      let chunks = 0;
      try {
        for (; chunks < 64; chunks++) localStorage.setItem("test-quota-" + chunks, chunk);
      } catch (error) {
        if (error.name !== "QuotaExceededError") throw error;
      }
      if (chunks) localStorage.removeItem("test-quota-" + (chunks - 1));
      // Probe a second copy against Chromium's actual quota, without replacing
      // Storage.prototype.setItem or simulating a write failure.
      const duplicate = JSON.stringify({ ...saved, conversations: [...saved.conversations, { ...conversation, id: "probe" }] });
      try {
        localStorage.setItem(key, duplicate);
      } catch (error) {
        window.quotaProbe = { name: error.name, message: error.message, single: single.length, duplicate: duplicate.length };
      } finally {
        localStorage.setItem(key, single);
      }
    }, { key, id: source.id, body, lines });
    await page.reload();
    const probe = await page.evaluate(() => window.quotaProbe);
    assert.equal(probe?.name, "QuotaExceededError", "Fixture must cross the real Chromium quota only when duplicated");
    console.log("PASS single workspace fits, duplicate exceeds Chromium quota", probe);
    await checkHistory(source.id);
    await row(source.id).click({ button: "right" });
    await page.getByRole("menuitem", { name: "创建分支", exact: true }).click();
    await sessionTitle(page).filter({ hasText: "分支" }).waitFor();
    const branch = (await sessions()).find(s => s.id !== source.id);
    assert.ok(branch, "Missing main-process fork");
    assert.equal(received.length, 1);
    assert.equal(await page.evaluate(key => localStorage.getItem(key), key), null);
    assert.equal(JSON.parse(readFileSync(file, "utf8")).activeConversationId, branch.id);

    ({ page } = await restart());
    await checkHistory(source.id);
    await checkHistory(branch.id);
    await renameActiveSession(page, "独立的长历史分支");
    script.push("BRANCH_ONLY");
    await send(page, "继续分支");
    await reply("BRANCH_ONLY").waitFor();
    await untilIdle(page);
    await draft(page).fill("重启后保留的草稿");
    // Wait for a normal asynchronous save before closing the window.
    await page.waitForFunction(() => window.zeroDesktop.workspace.readSnapshot().data.includes("重启后保留的草稿"),
      undefined, { polling: 300 });

    ({ page } = await restart());
    await checkHistory(branch.id);
    assert.equal(await sessionTitle(page).innerText(), "独立的长历史分支");
    await reply("BRANCH_ONLY").waitFor();
    assert.equal(await draft(page).inputValue(), "重启后保留的草稿");
    await checkHistory(source.id);
    assert.equal(await reply("BRANCH_ONLY").count(), 0);
    assert.equal(await draft(page).inputValue(), "");
    assert.equal(received.length, 2);
    console.log("PASS large fork and source retain every tool output through two restarts and independent follow-up changes");

    // Simulate damage after the app's last checkpoint in the disposable profile.
    const original = readFileSync(file);
    await page.evaluate(() => {
      window.addEventListener("beforeunload", () => window.zeroDesktop.workspace.commitSnapshot("{broken"), { once: true });
    });
    await page.reload();
    const warning = page.getByRole("alert").filter({ hasText: "无法读取工作区记录" });
    await warning.waitFor();
    await page.reload();
    await warning.waitFor();
    assert.equal(readFileSync(file, "utf8"), "{broken");
    writeFileSync(file, original);
    await page.getByRole("button", { name: "重新加载" }).click();
    await row(branch.id).waitFor();
    await row(source.id).waitFor();
    console.log("PASS corrupt snapshots are protected from overwrite and can be reloaded after repair");
  });
});
