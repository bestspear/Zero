import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { createRequire } from "node:module";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { after, test } from "node:test";
import { build } from "esbuild";

const dir = mkdtempSync(join(tmpdir(), "zero-ui-transcript-"));
after(() => rmSync(dir, { recursive: true, force: true }));
const outfile = join(dir, "renderer.cjs");
await build({ entryPoints: ["src/store/useAppStore.ts"], bundle: true, platform: "node", outfile });
const require = createRequire(import.meta.url);
const key = "zero.workspaceState.v2";
const output = "full tool output 中文🙂\n".repeat(2300) + "END OF TOOL RESULT";
const diff = { filePath: "example.txt", additions: 1000, deletions: 0, patch: "+保留这一行\n".repeat(1000) + "+LAST" };

// Load a fresh renderer for each restart. Only serialized bytes can cross
// this boundary. The renderer runs the normal hydration and save subscribers.
function profile(t, disk) {
  t.mock.timers.enable({ apis: ["setTimeout"] });
  const snapshot = {
    schemaVersion: 6, activeConversationId: "main", activeProjectId: "",
    projects: [], conversations: ["main", "other"].map(id => ({
      id, projectId: "", workspacePath: "/demo", title: id, status: "idle",
      messages: [{ id: "u-" + id, role: "user", content: "first question", attachments: [], createdAt: 1 }],
    })),
  };
  let bytes = JSON.stringify(snapshot);
  let quota = Infinity;
  let close;
  let writes = 0;
  const save = data => { bytes = data; writes++; return null; };
  const workspace = {
    readSnapshot: () => ({ data: bytes }),
    commitSnapshot: save,
    saveSnapshot: async data => save(data),
  };
  global.window = {
    addEventListener(type, fn) { if (type === "beforeunload") close = fn; },
    localStorage: {
      getItem: name => name === key ? bytes : null,
      setItem(name, data) {
        assert.equal(name, key);
        if (data.length > quota) throw new DOMException("full", "QuotaExceededError");
        save(data);
      },
    },
    zeroDesktop: disk ? { workspace } : undefined,
  };
  t.after(() => { delete global.window; });
  const boot = () => {
    delete require.cache[require.resolve(outfile)];
    return require(outfile).useAppStore;
  };
  const renderer = boot();
  let timestamp = 1;
  const send = (type, fields = {}) => renderer.getState().applyAgentEvent({
    type, conversationId: "main", runId: "first", timestamp: ++timestamp, ...fields,
  });
  const record = () => {
    send("run_started");
    send("thinking_delta", { blockId: "thought", delta: "Inspecting the file" });
    send("thinking_done", { blockId: "thought", durationMs: 35 });
    send("tool_started", { toolCallId: "edit", name: "fs", input: { action: "edit" }, category: "edit", summary: "fs.edit" });
    send("tool_completed", { toolCallId: "edit", status: "success", output, diff, durationMs: 44 });
  };
  return {
    renderer, boot, send, record, close: () => close(), writes: () => writes,
    bytes: () => bytes, replace(data) { bytes = data; }, setQuota(limit) { quota = limit; },
  };
}

for (const disk of [false, true]) {
  test((disk ? "file" : "localStorage") + " never restores loop rounds from an earlier app launch", t => {
    const p = profile(t, disk);
    for (const [conversationId, loopRound] of [["main", 2], ["other", 50]]) {
      const run = { conversationId, runId: "run-" + conversationId };
      p.send("run_started", run);
      p.send("context_updated", { ...run, loopRound, breakdown: { totalTokens: 100 } });
      if (conversationId === "main") p.send("run_completed", run);
    }
    const rounds = store => store.getState().conversations.map(c => c.loopRound);
    p.close();
    assert.deepEqual(rounds(p.renderer), [2, 50], "saving must not mutate live conversations");
    const saved = JSON.parse(p.bytes());
    assert.ok(saved.conversations.every(c => !Object.hasOwn(c, "loopRound")));
    // Older builds persisted this field on both completed and interrupted sessions.
    for (const c of saved.conversations) c.loopRound = 99;
    p.replace(JSON.stringify(saved));
    const restored = p.boot();
    assert.deepEqual(rounds(restored), [undefined, undefined]);
    assert.equal(restored.getState().conversations[0].messages[0].content, "first question");
  });

  test((disk ? "file" : "localStorage") + " keeps full recent tool outputs, diffs and inline prompts after restart", t => {
    const p = profile(t, disk);
    p.send("run_started", { conversationId: "other", runId: "background" });
    p.record();
    t.mock.timers.tick(10);
    assert.equal(p.writes(), 1);
    p.send("interjection_absorbed", {
      interjectionId: "id", prompt: "inline question", attachments: [], continuationRunId: "second",
    });
    t.mock.timers.tick(10);
    assert.equal(p.writes(), 2);
    p.send("text_delta", { runId: "second", blockId: "answer", delta: "final answer" });
    t.mock.timers.tick(20);
    assert.equal(p.writes(), 2, "ordinary tokens must not force a checkpoint");
    p.send("run_completed", { runId: "second" });
    t.mock.timers.tick(10);
    assert.equal(p.writes(), 3, "another session is streaming but the completed result should already be saved");
    const restored = p.boot().getState();
    const [u0, a0, u1, a1] = restored.conversations[0].messages;
    assert.equal(u0.content, "first question");
    assert.equal(u1.content, "inline question");
    assert.equal(u1.interjected, true);
    assert.equal(a0.blocks[0].content, "Inspecting the file");
    assert.equal(a0.blocks[1].category, "edit");
    assert.equal(a0.blocks[1].output, output);
    assert.deepEqual(a0.blocks[1].diff, diff);
    assert.deepEqual(restored.diffsByConversation.main, [diff]);
    assert.equal(a1.blocks[0].content, "final answer");
    assert.equal(a1.status, "done");
  });

  test((disk ? "file" : "localStorage") + " protects unreadable content across close and retry", t => {
    const p = profile(t, disk);
    const saved = JSON.parse(p.bytes());
    saved.conversations[0].messages.push({
      id: "a", role: "assistant", runId: "r", status: "done", createdAt: 1,
      blocks: [{ id: "old", kind: "thinking", archivedDetail: { key: "a".repeat(64), index: -1 } }],
    });
    for (const bad of ["{broken", JSON.stringify(saved)]) {
      p.replace(bad);
      const state = p.boot().getState();
      assert.equal(state.workspaceLoadFailed, true);
      state.retryWorkspaceSave();
      p.close();
      assert.equal(p.bytes(), bad);
    }
  });
}

test("a small cache cannot silently replace a valid snapshot with shortened logs", t => {
  const p = profile(t, false);
  const original = p.bytes();
  p.setQuota(5000);
  p.record();
  p.close();
  assert.equal(p.renderer.getState().workspaceSaveFailed, true);
  assert.equal(p.bytes(), original);
  p.setQuota(Infinity);
  p.renderer.getState().retryWorkspaceSave();
  assert.equal(p.renderer.getState().workspaceSaveFailed, false);
  assert.equal(p.boot().getState().conversations[0].messages[1].blocks[1].output, output);
});
