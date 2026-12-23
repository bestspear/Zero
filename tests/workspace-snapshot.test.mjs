import assert from "node:assert/strict";
import fs from "node:fs";
import fsp from "node:fs/promises";
import { createRequire } from "node:module";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { after, test } from "node:test";
import { build } from "esbuild";

const root = fs.mkdtempSync(join(tmpdir(), "zero-workspace-snapshot-"));
after(() => fs.rmSync(root, { recursive: true, force: true }));
const outfile = join(root, "workspaceSnapshot.cjs");
await build({ entryPoints: ["electron/workspaceSnapshot.ts"], platform: "node", bundle: true, outfile });
const { WorkspaceSnapshot } = createRequire(import.meta.url)(outfile);

function setup() {
  const directory = join(fs.mkdtempSync(join(root, "test-")), "data");
  const file = join(directory, "workspace-state.json");
  return { directory, file, store: new WorkspaceSnapshot(directory) };
}

test("large snapshots round-trip through both writers, including split surrogate pairs", async () => {
  const { directory, file, store } = setup();
  assert.deepEqual(store.read(), { data: null });
  // Place the first half of the emoji at the very end of the first UTF-16 chunk.
  const data = JSON.stringify("a".repeat(256 * 1024 - 2) + "🙂" + "中文\n".repeat(1_500_000));
  assert.ok(Buffer.byteLength(data) > 10 * 1024 * 1024);
  assert.equal(await store.write(data), null);
  assert.equal(new WorkspaceSnapshot(directory).read().data, data);
  if (process.platform !== "win32") {
    assert.equal(fs.statSync(file).mode & 0o077, 0);
    assert.equal(fs.statSync(directory).mode & 0o077, 0);
  }
  const changed = "[" + data + "]";
  assert.equal(store.writeSync(changed), null);
  assert.equal(store.read().data, changed);
  assert.deepEqual(fs.readdirSync(directory), ["workspace-state.json"]);
});

test("missing, unreadable and malformed snapshots are distinct; invalid inputs do not overwrite", async t => {
  const { directory, file, store } = setup();
  assert.equal(store.writeSync("{}"), null);
  assert.equal(await store.write(""), "EINVAL");
  assert.equal(store.writeSync(null), "EINVAL");
  assert.deepEqual(store.read(), { data: "{}" });
  fs.writeFileSync(file, "{broken");
  assert.deepEqual(store.read(), { data: "{broken" });
  t.mock.method(fs, "readFileSync", () => { throw Object.assign(new Error(), { code: "EACCES" }); });
  assert.deepEqual(new WorkspaceSnapshot(directory).read(), { data: null, error: "EACCES" });
});

// Pause the first save after writing its temp file but before publication.
function pauseFirstWrite(t) {
  const paused = Promise.withResolvers();
  const resume = Promise.withResolvers();
  const open = fsp.open;
  let first = true;
  t.mock.method(fsp, "open", async (...args) => {
    const handle = await open(...args);
    if (first) {
      first = false;
      const sync = handle.sync.bind(handle);
      handle.sync = async () => {
        await sync();
        paused.resolve();
        await resume.promise;
      };
    }
    return handle;
  });
  return { paused: paused.promise, resume: resume.resolve };
}

for (const method of ["write", "writeSync"]) {
  test(`a newer ${method} wins even when the first write finishes last`, async t => {
    const { directory, store } = setup();
    assert.equal(store.writeSync('["original"]'), null);
    const gate = pauseFirstWrite(t);
    const first = store.write('["first"]');
    await gate.paused;
    try {
      assert.equal(store.read().data, '["original"]');
      assert.equal(await store[method]('["newer"]'), null);
      assert.equal(store.read().data, '["newer"]');
    } finally {
      gate.resume();
    }
    assert.equal(await first, null);
    assert.equal(store.read().data, '["newer"]');
    assert.deepEqual(fs.readdirSync(directory), ["workspace-state.json"]);
  });
}

test("disk and replacement failures leave the last complete file and return only error codes", async t => {
  const { directory, store } = setup();
  assert.equal(store.writeSync('["safe"]'), null);
  const full = t.mock.method(fs, "fsyncSync", () => {
    throw Object.assign(new Error("private details"), { code: "ENOSPC" });
  });
  assert.equal(store.writeSync('["partial"]'), "ENOSPC");
  full.mock.restore();
  assert.deepEqual(store.read(), { data: '["safe"]' });
  const fail = t.mock.method(fs, "renameSync", () => { throw new Error("unspecified"); });
  assert.equal(await store.write('["partial"]'), "EIO");
  fail.mock.restore();
  assert.deepEqual(store.read(), { data: '["safe"]' });
  assert.deepEqual(fs.readdirSync(directory), ["workspace-state.json"]);
  assert.equal(await store.write('["retry"]'), null);
  assert.deepEqual(store.read(), { data: '["retry"]' });
});
