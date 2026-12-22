import assert from "node:assert/strict";
import { writeFileSync } from "node:fs";
import { join } from "node:path";
import { configure, desktop, send, shortcut, untilIdle } from "./helpers.mjs";
import { tools, withRelay } from "./relay.mjs";

await withRelay(async ({ url, script, request }) => {
  await desktop(async ({ page, workspace, app }) => {
    const history = page.getByRole("region", { name: "对话记录" });
    const turn = history.locator("[data-assistant-turn]").last();
    const capture = async name => {
      if (process.env.ZERO_TIMELINE_SHOTS) {
        await page.screenshot({ path: join(process.env.ZERO_TIMELINE_SHOTS, name + ".png"), scale: "css", animations: "disabled" });
      }
    };
    await configure(page, url + "/v1", "fixture");
    await page.emulateMedia({ reducedMotion: "reduce" });
    script.push({ silent: true }, "检查完成。项目文件可以正常读取。");
    await send(page, "检查项目文件是否能正常读取。");
    const stream = await request(1);
    const preparing = turn.getByRole("status");
    await preparing.waitFor();
    assert.equal(await turn.locator("svg").count(), 0);
    assert.equal(await preparing.evaluate(el => getComputedStyle(el).animationName), "none");
    await capture("preparing");

    const frame = delta => stream.res.write("data: " + JSON.stringify({ choices: [{ delta }] }) + "\n\n");
    frame({ reasoning_content: "正在核对项目目录和文件状态。" });
    const thinking = turn.getByRole("button", { name: /思考/ });
    await thinking.waitFor();
    assert.equal(await thinking.locator("svg, img").count(), 0);
    assert.equal(await thinking.getAttribute("aria-expanded"), "true");
    await capture("thinking");
    await thinking.press("Enter");
    assert.equal(await thinking.getAttribute("aria-expanded"), "false");
    await page.locator("main textarea").first().focus();
    await page.emulateMedia({ reducedMotion: "no-preference" });
    console.log("PASS the reply starts without a logo, reduced motion is honored and thinking is keyboard accessible");

    writeFileSync(join(workspace, "check.mjs"), [
      'import { existsSync, readFileSync } from "node:fs";',
      'const start = Date.now();',
      'while (!existsSync("release.txt") && Date.now() - start < 20000) await new Promise(r => setTimeout(r, 40));',
      'console.log(readFileSync("sample.txt", "utf8"));',
    ].join("\n"));
    const command = "node check.mjs --file sample.txt";
    const call = tools(["exec", { action: "run", command }]).tool_calls[0];
    frame({ tool_calls: [{ ...call, index: 0 }] });
    stream.res.end("data: [DONE]\n\n");
    const card = turn.locator('[data-tool="exec"]');
    const header = card.getByRole("button").first();
    await card.locator("svg.lucide-square-terminal").waitFor();
    await card.locator(".animate-spin").waitFor();
    assert.equal(await header.locator("code").textContent(), command);
    await page.getByTitle("停止该命令").waitFor();
    await capture("command-running");
    writeFileSync(join(workspace, "release.txt"), "ok");
    await turn.getByText("检查完成。项目文件可以正常读取。").waitFor();
    await untilIdle(page);
    assert.equal(await card.getAttribute("data-state"), "success");
    assert.equal(await header.locator("code").textContent(), command);
    assert.equal(await thinking.getAttribute("aria-expanded"), "false");
    assert.equal(await turn.locator(":scope > :first-child").getByRole("button", { name: /已思考/ }).count(), 1);
    assert.equal(await thinking.locator("svg, img").count(), 0);
    assert.doesNotMatch(await thinking.innerText(), /已思考 0\.0 秒/);
    await capture("dark");
    await header.press("Space");
    await card.getByText(/Local test token 7419/).waitFor();
    await capture("command-detail");
    await header.click();
    console.log("PASS a real command shows its text and timing, then opens its output without moving the thought toggle");

    await page.getByTitle("切换浅色主题").click();
    await page.locator("html:not(.dark)").waitFor();
    await capture("light");
    await app.evaluate(({ BrowserWindow }) => BrowserWindow.getAllWindows()[0].setSize(960, 640));
    await page.waitForFunction(() => innerWidth === 960);
    await page.keyboard.press(shortcut + "+n");
    script.push(tools(["exec", { command: "echo " + "test".repeat(80) }]), "长命令检查完成。");
    await send(page, "再检查一条较长的命令。");
    await turn.getByText("长命令检查完成。").waitFor();
    const bounds = await header.evaluate(el => {
      const code = el.querySelector("code");
      const last = el.querySelector("svg:last-child");
      return {
        clipped: code.scrollWidth > code.clientWidth,
        fits: el.scrollWidth <= el.clientWidth && last.getBoundingClientRect().right <= el.getBoundingClientRect().right,
      };
    });
    assert.deepEqual(bounds, { clipped: true, fits: true });
    await capture("compact");
    await page.keyboard.press(shortcut + "+n");
    script.push("已完成。");
    await send(page, "只返回文字。");
    await turn.getByText("已完成。", { exact: true }).waitFor();
    assert.equal(await turn.locator(":scope > :first-child svg").count(), 0);
    await capture("plain");
    console.log("PASS long commands leave controls visible at 960px and a text reply begins directly with the answer");

    script.push({ silent: true });
    await send(page, "核对后简短答复。");
    const live = await request(6);
    const reasoning = "核对样本的来源。";
    live.res.write("data: " + JSON.stringify({ choices: [{ delta: { reasoning_content: reasoning } }] }) + "\n\n");
    await turn.getByText(reasoning).waitFor();
    live.finish("核对完成。");
    await turn.getByText("核对完成。", { exact: true }).waitFor();
    await untilIdle(page);
    assert.equal(await thinking.getAttribute("aria-expanded"), "false");
    await thinking.click();
    await turn.getByText(reasoning).waitFor();
    console.log("PASS finished reasoning collapses by default and remains available on request");

    // Old clients stored the elapsed time inside the callback title, even when
    // the raw output was too large to keep. Replay one in the narrow layout.
    await page.addInitScript(() => {
      const key = "zero.workspaceState.v2";
      const workspace = JSON.parse(localStorage.getItem(key));
      const current = workspace.conversations.find(c => c.id === workspace.activeConversationId);
      current.messages.at(-1).blocks.push({
        kind: "tool_call", name: "subagent_callback", id: "old-callback", category: "mcp",
        status: "success", summary: "子 Agent「核对数据」已完成 (692036ms)",
        input: { status: "completed", label: "核对数据" }, output: "...",
      });
      localStorage.setItem(key, JSON.stringify(workspace));
    });
    await page.reload();
    const callback = history.locator('[data-tool="subagent_callback"]');
    const title = callback.getByText("子 Agent「核对数据」已完成", { exact: true });
    const time = callback.getByText("11m 32s", { exact: true });
    await time.waitFor();
    assert.doesNotMatch(await callback.innerText(), /692036ms/);
    assert.ok((await time.boundingBox()).x > (await title.boundingBox()).x);
    await capture("restored-duration");
    console.log("PASS a legacy callback restores its duration to the right of its title");
  });
});
