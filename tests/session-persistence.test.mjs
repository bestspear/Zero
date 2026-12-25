import assert from "node:assert/strict";
import { mkdtempSync, readFileSync, readdirSync, rmSync } from "node:fs";
import fsp from "node:fs/promises";
import { createRequire } from "node:module";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { after, test } from "node:test";
import { build } from "esbuild";

const root = mkdtempSync(join(tmpdir(), "zero-session-persistence-"));
after(() => rmSync(root, { recursive: true, force: true }));
const outfile = join(root, "sessionStore.cjs");
await build({ entryPoints: ["electron/agent/sessionStore.ts"], platform: "node", bundle: true, outfile });
const { SessionStore } = createRequire(import.meta.url)(outfile);

function setup(t) {
  const dir = mkdtempSync(join(root, "store-"));
  const store = new SessionStore(dir);
  const add = (id) => store.getOrCreate({ id, workspacePath: dir, firstUserPrompt: id });
  const read = () => JSON.parse(readFileSync(join(dir, "sessions.json"), "utf8"));
  t.after(() => clearTimeout(store.persistTimer));
  return { dir, store, add, read };
}

test("large histories stream in multiple chunks and preserve JSON, unicode and image filtering", async (t) => {
  const { dir, store, add, read } = setup(t);
  const main = add("main");
  add("empty");
  const image = { name: "图片.png", path: join(dir, "图片.png"), mimeType: "image/png", base64: "secret" };
  main.middleMessages.push({ role: "user", content: "🗂", images: [image], timestamp: 1 });
  for (let i = 0; i < 180; i++) {
    main.middleMessages.push({ role: "assistant", content: '中文🙂\n",[]{}'.repeat(1000) + i, timestamp: i + 2 });
  }
  main.compactedSummary = "history";
  main.compactionCount = 3;
  const write = fsp.writeFile;
  let chunks = 0;
  t.mock.method(fsp, "writeFile", (path, data, options) => {
    assert.notEqual(typeof data, "string");
    return write(path, (function* () {
      for (const chunk of data) {
        chunks++;
        yield chunk;
      }
    })(), options);
  });
  await store.flushAsync();
  assert.ok(chunks > 1);
  const actual = read();
  assert.equal(image.base64, "secret");
  assert.equal(actual.find(s => s.id === "main").middleMessages[0].images[0].base64, undefined);
  assert.equal(store.flushSync(), true);
  assert.deepEqual(actual, read());
});

test("loading saved plans preserves completed work and keeps failures editable", () => {
  const dir = mkdtempSync(join(root, "old-plan-"));
  const store = new SessionStore(dir);
  const session = store.getOrCreate({ id: "monthly", workspacePath: dir, firstUserPrompt: "reports" });
  session.currentPlan = [
    { id: "one", title: "Read", status: "completed" },
    { id: "two", title: "Check", status: "failed", anchor: "Missing file" },
    { id: "three", title: "Write", status: "invalid" },
  ];
  store.flushSync();
  const restored = new SessionStore(dir);
  const steps = restored.get("monthly").currentPlan;
  assert.deepEqual(steps.map(s => s.status), ["done", "failed", "pending"]);
  assert.equal(steps[1].anchor, "Missing file");
  restored.flushSync();
});

test("ongoing mutations allow consistent checkpoints and schedule the latest changes", async (t) => {
  const { store, add, read } = setup(t);
  const main = add("main");
  main.middleMessages.push({ role: "user", content: "first", timestamp: 1 });
  main.currentPlan.push({ id: "step", title: "test", status: "pending" });
  for (let i = 0; i < 4; i++) {
    const before = structuredClone(main);
    const checkpoint = store.flushAsync();
    main.middleMessages[0].content = "updated " + i;
    main.currentPlan[0].status = "done";
    store.enqueueInterjection("main", { id: String(i), prompt: "queued " + i, createdAt: i });
    await checkpoint;
    assert.deepEqual(read(), [before]);
    assert.ok(store.persistTimer);
  }
  await store.flushAsync();
  assert.deepEqual(read(), [main]);
});

test("deletion and shutdown checkpoints supersede an older async write", async (t) => {
  const { dir, store, add, read } = setup(t);
  const kept = add("kept");
  kept.status = "running";
  add("deleted");
  const deleting = store.flushAsync();
  store.deleteSession("deleted");
  await deleting;
  assert.deepEqual(read(), [kept]);
  store.appendMessage("kept", { role: "user", content: "resume", timestamp: 1 });
  const closing = store.flushAsync();
  store.markRunningAsInterrupted();
  await closing;
  assert.equal(read()[0].status, "interrupted");
  assert.equal(read()[0].stopReason, "process_shutdown");
  assert.deepEqual(readdirSync(dir), ["sessions.json"]);
});

test("a failed streamed write preserves the last checkpoint and retries cleanly", async (t) => {
  const { dir, store, add, read } = setup(t);
  add("old");
  store.flushSync();
  const previous = read();
  add("new");
  const write = fsp.writeFile;
  const fail = t.mock.method(fsp, "writeFile", async path => {
    await write(path, "[");
    throw new Error("simulated disk failure");
  });
  await store.flushAsync();
  assert.deepEqual(read(), previous);
  assert.deepEqual(readdirSync(dir), ["sessions.json"]);
  fail.mock.restore();
  await store.flushAsync();
  assert.deepEqual(read().map(s => s.id).sort(), ["new", "old"]);
});
