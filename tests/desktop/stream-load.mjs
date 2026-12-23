// Opt-in load test. Exercise production IPC and rendering in a disposable profile.
// Compare on the same machine. Only correctness is asserted, not frame rate.
import assert from "node:assert/strict";
import { setTimeout as sleep } from "node:timers/promises";
import { desktop, draft, sessionTitle } from "./helpers.mjs";

const sessions = Number(process.env.ZERO_LOAD_SESSIONS || 6);
const loops = Number(process.env.ZERO_LOAD_LOOPS || 100);
const ticks = Number(process.env.ZERO_LOAD_TICKS || 80);
const ids = Array.from({ length: sessions }, (_, i) => "load-" + i);

await desktop(async ({ page, app, workspace }) => {
  page.setDefaultTimeout(60_000);
  await page.addInitScript(({ ids, loops, workspace }) => {
    const now = Date.now();
    const conversations = ids.map((id, index) => ({
      id, projectId: "test", title: id, workspacePath: workspace, pinned: false,
      createdAt: now - index, updatedAt: now - index, lastUserInputAt: now - index,
      messages: [
        { id: "user-" + id, role: "user", content: "Report " + id, createdAt: now, attachments: [] },
        { id: "answer-" + id, role: "assistant", runId: "old-" + id, status: "done", createdAt: now,
          blocks: Array.from({ length: loops }, (_, i) => [
            { id: "think-" + i, kind: "thinking", content: "Review " + i + " " + "item ".repeat(40), durationMs: 4290 },
            { id: "tool-" + i, kind: "tool_call", name: "exec", category: "terminal", status: "success",
              summary: "exec.run", input: { command: "echo " + id + " " + i }, output: "row data ".repeat(180), durationMs: 120 },
            { id: "text-" + i, kind: "text", content: "**Step " + i + "** completed. Reviewed `item` and recorded the progress." },
          ]).flat() },
      ],
    }));
    localStorage.setItem("zero.workspaceState.v2", JSON.stringify({
      schemaVersion: 6, projects: [{ id: "test", name: "Demo", path: workspace, createdAt: now }],
      activeProjectId: "test", activeConversationId: ids[0], conversations,
    }));
  }, { ids, loops, workspace });
  await page.reload();
  const history = page.getByRole("region", { name: "对话记录" });
  await history.getByText("Step " + (loops - 1), { exact: true }).waitFor();
  await sleep(250);
  await app.evaluate(({ BrowserWindow }, ids) => {
    const renderer = BrowserWindow.getAllWindows()[0].webContents;
    for (const id of ids) {
      const base = { runId: id + "-run", conversationId: id, timestamp: Date.now() };
      renderer.send("agent://event", { ...base, type: "run_started", isResume: true });
      renderer.send("agent://event", { ...base, type: "text_delta", blockId: id + "-live", delta: id + " START " });
    }
  }, ids);
  await history.getByText(/load-0 START/).waitFor();
  await sleep(200);
  await draft(page).focus();
  const cdp = await page.context().newCDPSession(page);
  await cdp.send("Performance.enable");
  const busyTime = async () => {
    const { metrics } = await cdp.send("Performance.getMetrics");
    return metrics.find(m => m.name === "TaskDuration").value * 1000;
  };
  await page.evaluate(() => {
    window.inputFrames = [];
    document.querySelector("main textarea").addEventListener("input", e => {
      requestAnimationFrame(() => window.inputFrames.push(performance.now() - e.timeStamp));
    });
    window.frameGaps = [];
    let previous = performance.now();
    requestAnimationFrame(function frame() {
      const now = performance.now();
      if (!window.frameGaps) return;
      window.frameGaps.push(now - previous);
      previous = now;
      requestAnimationFrame(frame);
    });
  });
  const initialBusy = await busyTime();
  const start = performance.now();
  const stream = app.evaluate(async ({ BrowserWindow }, { ids, ticks }) => {
    const renderer = BrowserWindow.getAllWindows()[0].webContents;
    for (let i = 0; i < ticks; i++) {
      for (const id of ids) {
        renderer.send("agent://event", {
          type: "text_delta", runId: id + "-run", conversationId: id, timestamp: Date.now(),
          blockId: id + "-live", delta: i + " ",
        });
      }
      await new Promise(resolve => setTimeout(resolve, 25));
    }
    for (const id of ids) {
      const base = { runId: id + "-run", conversationId: id, timestamp: Date.now() };
      renderer.send("agent://event", { ...base, type: "text_delta", blockId: id + "-live", delta: "END" });
      renderer.send("agent://event", { ...base, type: "run_completed" });
    }
  }, { ids, ticks });
  await sleep(150);
  const typed = "typing during streaming";
  await page.keyboard.type(typed, { delay: 30 });
  await stream;
  const expected = " START " + Array.from({ length: ticks }, (_, i) => i).join(" ") + " END";
  await history.getByText(ids[0] + expected, { exact: true }).waitFor();
  const totalMs = performance.now() - start;
  const busyMs = Math.round(await busyTime() - initialBusy);
  await cdp.detach();
  const gaps = await page.evaluate(() => {
    const result = window.frameGaps;
    window.frameGaps = null;
    return result;
  });
  const inputFrames = await page.evaluate(() => window.inputFrames);
  assert.equal(await draft(page).inputValue(), typed);
  assert.equal(inputFrames.length, typed.length);
  const switching = performance.now();
  await page.locator('[data-conversation-id="' + ids.at(-1) + '"]').click();
  await history.getByText(ids.at(-1) + expected, { exact: true }).waitFor();
  const switchMs = performance.now() - switching;
  assert.equal(await sessionTitle(page).innerText(), ids.at(-1));
  assert.equal(await history.locator('[data-tool="exec"]').count(), loops);
  gaps.sort((a, b) => a - b);
  inputFrames.sort((a, b) => a - b);
  const measurements = {
    sessions, loops, ticks, busyMs, elapsed: Math.round(totalMs), switchMs: Math.round(switchMs),
    p95InputFrameMs: Math.round(inputFrames[Math.floor(inputFrames.length * 0.95)]),
    frames: gaps.length, p95FrameMs: Math.round(gaps[Math.floor(gaps.length * 0.95)]), worstFrameMs: Math.round(gaps.at(-1)),
  };
  // Older offscreen cards must still be reachable and expandable.
  const firstTool = history.locator('[data-tool="exec"]').first().getByRole("button").first();
  await firstTool.click();
  assert.equal(await firstTool.getAttribute("aria-expanded"), "true");
  await page.locator('[data-conversation-id="' + ids[0] + '"]').click();
  assert.equal(await draft(page).inputValue(), typed);
  const editor = draft(page);
  const singleLine = await editor.evaluate(el => el.clientHeight);
  await editor.fill("first\nsecond\nthird\nfourth");
  assert.ok(await editor.evaluate(el => el.clientHeight) > singleLine);
  await editor.fill(typed);
  assert.equal(await editor.evaluate(el => el.clientHeight), singleLine);
  // Check persisted background sessions too. The UI should never drop a tail
  // delta when completions arrive together or copy it into another session.
  await page.waitForFunction(({ ids, expected }) => {
    const saved = JSON.parse(window.zeroDesktop.workspace.readSnapshot().data ?? localStorage.getItem("zero.workspaceState.v2"));
    return ids.every(id => {
      const chat = saved.conversations.find(c => c.id === id);
      const reply = chat?.messages.at(-1);
      return reply?.status === "done" && reply.blocks.at(-1).content === id + expected;
    });
  }, { ids, expected }, { polling: 250, timeout: 5000 });
  console.log("PASS", JSON.stringify(measurements));
});
