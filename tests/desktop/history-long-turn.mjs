import assert from "node:assert/strict";
import { writeFileSync } from "node:fs";
import { join } from "node:path";
import { configure, desktop, send, untilIdle } from "./helpers.mjs";
import { tools, withRelay } from "./relay.mjs";

await withRelay(async ({ url, script }) => {
  await desktop(async ({ page, workspace }, restart) => {
    const original = "Sample record ".repeat(700) + "ORIGINAL_END";
    const key = "zero.workspaceState.v2";
    writeFileSync(join(workspace, "data.txt"), original);
    await configure(page, url + "/v1", "fixture");
    script.push(tools(["fs", { action: "read", path: "data.txt" }]), "REPORT_OK");
    await send(page, "Read the report");
    await untilIdle(page);
    await page.waitForFunction(k => localStorage.getItem(k)?.includes("ORIGINAL_END"), key);
    ({ page } = await restart());
    const area = () => page.locator("[data-history-total]");
    const inspect = async () => {
      const card = area().locator('[data-tool="fs"]').first();
      await card.locator("button").first().click();
      await card.getByText(/ORIGINAL_END/).waitFor();
      assert.equal(await card.locator("pre").last().innerText(), "1: " + original);
    };
    await inspect();
    console.log("PASS the full tool result above 8000 characters survives a restart");
    await page.addInitScript(key => {
      const ws = JSON.parse(localStorage.getItem(key));
      if (!ws) return;
      const conv = ws.conversations.find(c => c.id === ws.activeConversationId);
      const answer = conv.messages.at(-1);
      const action = answer.blocks.find(b => b.name === "fs");
      action.output = action.output.slice(0, 8000) + "\n... [trimmed in local cache]";
      // Long completed turns must not require mounting every historical card.
      answer.blocks.splice(1, 0, ...Array.from({ length: 3000 }, (_, i) => ({
        kind: "tool_call", id: "x" + i, name: "exec", category: "terminal", status: "success",
        summary: "exec.run", input: { command: "echo " + i }, output: "Value " + i + " " + "data ".repeat(85),
      })));
      const ts = Date.now();
      for (let i = 0; i < 20; ++i) {
        conv.messages.push(
          { id: "u" + i, role: "user", content: "Check", createdAt: ts, attachments: [], interjected: i === 9 },
          { id: "a" + i, role: "assistant", status: "done", runId: "rr" + i, createdAt: ts,
            blocks: [{ kind: "text", id: "x" + i, content: "Report " + i }] }
        );
      }
      localStorage.setItem(key, JSON.stringify(ws));
    }, key);
    await page.reload();
    await page.waitForFunction(() => window.zeroDesktop.workspace.readSnapshot().data?.includes("historyPages"),
      undefined, { timeout: 15000 });
    ({ page } = await restart());
    const markers = page.locator("[data-turn-id]");
    assert.equal(await markers.count(), 21);
    const height = await area().evaluate(el => el.scrollHeight);
    assert.ok(height > 100000);
    const start = performance.now();
    await markers.first().click();
    await area().locator('[data-tool="fs"]').first().waitFor();
    const jumpMs = Math.round(performance.now() - start);
    await inspect();
    assert.ok(await area().locator('[data-tool="exec"]').count() < 220);
    for (const fraction of [.46, .82, .17]) {
      await area().evaluate((el, fraction) => { el.scrollTop = Math.round(el.scrollHeight * fraction); }, fraction);
      await page.waitForFunction(() => {
        const el = document.querySelector("[data-history-total]");
        const { top, height } = el.getBoundingClientRect();
        const center = top + height / 2;
        // The midpoint can fall into the gap between consecutive cards.
        return [...el.querySelectorAll("[data-tool=exec]")].some(card => {
          const b = card.getBoundingClientRect();
          return b.top < center + 10 && b.bottom > center - 10;
        });
      });
      assert.equal(await area().evaluate(el => el.scrollHeight), height);
      assert.ok(await area().locator('[data-tool="exec"]').count() < 220);
    }
    await page.locator('[data-turn-id="u9"]').click();
    await page.locator('[data-message-id="u9"]').getByText("插队引导").waitFor();
    await page.waitForFunction(() => document.querySelector('[aria-current=step]')?.dataset.turnId === "u9");
    await page.locator("[data-history-latest]").click();
    await area().getByText("Report 19").waitFor();
    console.log("PASS exact recovery from original call, 3000 process blocks, duplicate prompts, interjection and random seeks", { height, jumpMs });
  });
});
