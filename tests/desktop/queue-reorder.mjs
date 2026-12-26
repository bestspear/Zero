import assert from "node:assert/strict";
import { composerStop, configure, desktop, draft, send, untilIdle } from "./helpers.mjs";
import { eventually, withRelay } from "./relay.mjs";

await withRelay(async ({ url, received, request }) => {
  await desktop(async ({ page }) => {
    const rows = page.locator("[data-queue-item]");
    const handle = index => rows.nth(index).locator("button[data-queue-handle]");
    const expectOrder = async prompts => {
      for (const [index, prompt] of prompts.entries()) {
        await rows.nth(index).getByText(prompt, { exact: true }).waitFor();
      }
      assert.equal(await rows.count(), prompts.length);
    };
    const drag = async (from, to, { cancel = false } = {}) => {
      await handle(from).hover();
      const source = await handle(from).boundingBox();
      const target = await rows.nth(to).boundingBox();
      const x = source.x + source.width / 2;
      await page.mouse.move(x, source.y + source.height / 2);
      await page.mouse.down();
      await page.mouse.move(x, target.y + target.height / 2, { steps: 10 });
      if (cancel) await page.keyboard.press("Escape");
      await page.mouse.up();
    };

    await configure(page, url + "/v1", "fixture");
    await send(page, "hold the current turn");
    const current = await request(1);
    await composerStop(page).waitFor();
    const original = ["queue-alpha", "queue-bravo", "queue-charlie"];
    for (const prompt of original) await send(page, prompt);
    await expectOrder(original);
    assert.ok((await rows.allTextContents()).every(text => !/#\d+/.test(text)));
    await draft(page).fill("unsent draft");

    await handle(1).press("ArrowUp");
    await expectOrder(["queue-bravo", "queue-alpha", "queue-charlie"]);
    await handle(0).press("ArrowDown");
    await expectOrder(original);
    await drag(2, 0, { cancel: true });
    await expectOrder(original);
    await drag(2, 0);
    await expectOrder(["queue-charlie", "queue-alpha", "queue-bravo"]);
    await drag(1, 2);
    const reordered = ["queue-charlie", "queue-bravo", "queue-alpha"];
    await expectOrder(reordered);
    const steer = rows.first().getByRole("button", { name: "插队", exact: true });
    assert.match(await steer.getAttribute("title"), /插队/);
    assert.equal((await steer.textContent()).trim(), "");
    assert.ok(await steer.locator("svg").isVisible());
    assert.equal(await steer.evaluate(btn => document.getElementById(btn.getAttribute("aria-describedby"))?.textContent), reordered[0]);
    assert.equal(received.length, 1);
    assert.equal(current.closed, false);
    console.log("PASS queue handles move prompts by keyboard and pointer in both directions, Escape cancels a drag");

    await page.reload();
    await composerStop(page).waitFor();
    await expectOrder(reordered);
    current.finish(" done");
    for (const [index, prompt] of reordered.entries()) {
      const next = await request(index + 2);
      // Older prompts also appear in the history sent with each turn.
      assert.ok(next.body.messages.at(-1).content.includes(prompt), "Expected next prompt " + prompt);
      next.finish(" done");
    }
    await untilIdle(page);
    assert.equal(received.length, 1 + reordered.length);
    assert.equal(await rows.count(), 0);
    assert.equal(await draft(page).inputValue(), "unsent draft");
    console.log("PASS reordered queue survives reload and auto-sends once per prompt without disturbing the draft");

    await send(page, "long queue");
    await composerStop(page).waitFor();
    const prompts = Array.from({ length: 13 }, (_, i) => "long-item-" + i);
    for (const prompt of prompts) await send(page, prompt);
    const list = page.locator("[data-queue-list]");
    await handle(0).hover();
    const box = await list.boundingBox();
    await page.mouse.down();
    await page.mouse.move(box.x + 18, box.y + box.height - 4, { steps: 10 });
    await eventually(() => list.evaluate(el => el.scrollTop > 0 &&
      el.scrollTop + el.clientHeight >= el.scrollHeight - 1), "Dragging did not reach the last row");
    await page.mouse.up();
    await expectOrder([...prompts.slice(1), prompts[0]]);
    await composerStop(page).click();
    await untilIdle(page);
    await drag(12, 11);
    await expectOrder([...prompts.slice(1, 12), prompts[0], prompts[12]]);
    assert.equal(received.length, 5);
    console.log("PASS edge scrolling reaches the last item and paused queues can be reordered without sending");
  });
});
