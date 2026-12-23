// Opt-in benchmark. Compare V8 heap samples from one renderer, using the
// same profile and viewport before and after migration. Excludes model data.
import assert from "node:assert/strict";
import { writeFileSync, unlinkSync, statSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { desktop } from "./helpers.mjs";

await desktop(async ({ page, workspace }) => {
  page.setDefaultTimeout(30000);
  const root = join(workspace, "..", "Zero", "zero-agent-data");
  const history = join(root, "history");
  const file = join(root, "workspace-state.json");
  const sessions = 10;
  const turns = 100;
  writeFileSync(history, "hold migration for baseline measurement", { flag: "wx" });
  await page.addInitScript(({ workspace, sessions, turns }) => {
    const ts = Date.now();
    const conversations = Array.from({ length: sessions }, (_, s) => ({
      id: "s" + s, projectId: "demo", workspacePath: workspace, title: "Project " + s,
      createdAt: ts, updatedAt: ts, pinned: false, status: "idle",
      messages: Array.from({ length: turns }, (_, i) => [
        { id: "u" + i, role: "user", content: "Report " + i, createdAt: ts, attachments: [] },
        { id: "a" + i, role: "assistant", runId: "r" + i, status: "done", createdAt: ts, blocks: [
          { id: "t" + i, kind: "thinking", content: ("调查批次" + s + "-" + i + "，").repeat(500), durationMs: 15000 },
          { id: "c" + i, kind: "tool_call", name: "exec", category: "terminal", status: "success",
            summary: "exec.run", input: { command: "echo " + i }, output: ("本地输出" + s + "-" + i + "，").repeat(800) },
          { id: "b" + i, kind: "text", content: "Response " + s + "-" + i },
        ] },
      ]).flat(),
    }));
    localStorage.setItem("zero.workspaceState.v2", JSON.stringify({
      schemaVersion: 6, projects: [{ id: "demo", name: "Demo", path: workspace, createdAt: ts }],
      activeProjectId: "demo", activeConversationId: "s0", conversations,
    }));
  }, { workspace, sessions, turns });
  await page.reload();
  const cdp = await page.context().newCDPSession(page);
  const sample = async () => {
    await cdp.send("HeapProfiler.collectGarbage");
    const heap = await cdp.send("Runtime.getHeapUsage");
    return { heapMiB: Math.round(heap.usedSize / 104857.6) / 10,
      displayed: await page.locator("[data-message-id]").count() };
  };
  await page.getByRole("alert").filter({ hasText: "旧消息归档失败" }).waitFor();
  const before = await sample();
  unlinkSync(history);
  await page.getByRole("button", { name: "重试保存" }).click();
  await page.waitForFunction(n => {
    const data = window.zeroDesktop.workspace.readSnapshot().data;
    if (!data) return false;
    const saved = JSON.parse(data);
    return saved.conversations.length === n && saved.conversations.every(c => c.historyPages?.length);
  }, sessions, { polling: 300 });
  const saved = JSON.parse(readFileSync(file, "utf8"));
  const retained = saved.conversations.reduce((sum, c) => sum + c.messages.length, 0);
  const archived = saved.conversations.flatMap(c => c.historyPages).reduce((n, p) => n + p.count, 0);
  assert.equal(retained + archived, sessions * turns * 2);
  assert.equal(retained, 12 + (sessions - 1) * 8);
  const after = await sample();
  await page.locator('[data-conversation-id="s9"]').click();
  await page.getByText("Response 9-99", { exact: true }).waitFor();
  await page.locator('[data-turn-id="u0"]').click();
  await page.locator('[data-message-id="u0"]').waitFor();
  await page.locator("[data-history-latest]").click();
  await page.locator('[data-history-pages="0"]').waitFor();
  console.log("PASS", { sessions, turns, archived, retained, snapshotBytes: statSync(file).size,
    before, after, returned: await sample() });
  await cdp.detach();
});
