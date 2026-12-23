import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { mkdtempSync, rmSync } from "node:fs";
import fs from "node:fs/promises";
import { createRequire } from "node:module";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { after, test } from "node:test";
import { build } from "esbuild";

const root = mkdtempSync(join(tmpdir(), "zero-history-"));
after(() => rmSync(root, { recursive: true, force: true }));
const outfile = join(root, "historyArchive.cjs");
await build({ entryPoints: ["electron/historyArchive.ts"], bundle: true, platform: "node", outfile });
const { HistoryArchive } = createRequire(import.meta.url)(outfile);

function setup() {
  const dir = join(mkdtempSync(join(root, "profile-")), "history");
  return { dir, archive: new HistoryArchive(dir), page: key => join(dir, key + ".json") };
}

test("concurrent forks share one immutable UTF-8 page across restarts", async () => {
  const { dir, archive, page } = setup();
  const data = JSON.stringify([{ content: "中文🙂\n".repeat(90_000) }], null, 2);
  const key = createHash("sha256").update(data).digest("hex");
  const keys = await Promise.all([archive.write(data), archive.write(data), archive.write(data)]);
  assert.deepEqual(keys, [key, key, key]);
  const before = await fs.stat(page(key));
  if (process.platform !== "win32") assert.equal(before.mode & 0o077, 0);
  await archive.write(data);
  assert.equal((await fs.stat(page(key))).ino, before.ino);
  await archive.prune(keys.slice(1)); // The source was deleted, two forks still refer to this page.
  assert.deepEqual(await fs.readdir(dir), [key + ".json"]);
  assert.equal(await new HistoryArchive(dir).read(key), data);
});

test("a malformed retention list cannot delete pages or select arbitrary paths", async () => {
  const { archive } = setup();
  await archive.prune([]);
  for (const invalid of ["", "broken", null, { file: "page" }]) {
    await assert.rejects(archive.write(invalid), { code: "EINVAL" });
  }
  const key = await archive.write("{}");
  for (const invalid of [key + ".json", key.toUpperCase(), key + "/../", null, {}, 1]) {
    await assert.rejects(archive.read(invalid), { code: "EINVAL" });
    await assert.rejects(archive.prune(["a".repeat(64), invalid]), { code: "EINVAL" });
  }
  await assert.rejects(archive.prune("all"), { code: "EINVAL" });
  await assert.rejects(archive.prune(new Array(1)), { code: "EINVAL" });
  assert.equal(await archive.read(key), "{}");
});

test("damaged contents never load; failed atomic repair preserves prior bytes and permits a retry", async t => {
  const { archive, page, dir } = setup();
  const key = await archive.write("[1]");
  await fs.writeFile(page(key), "[2]");
  await assert.rejects(archive.read(key), { code: "EBADMSG" });
  const fail = t.mock.method(fs, "rename", async () => {
    throw Object.assign(new Error("disk full"), { code: "ENOSPC" });
  });
  await assert.rejects(archive.write("[1]"), { code: "ENOSPC" });
  fail.mock.restore();
  assert.deepEqual(await fs.readdir(dir), [key + ".json"]);
  assert.equal(await fs.readFile(page(key), "utf8"), "[2]");
  assert.equal(await archive.write("[1]"), key);
  assert.equal(await archive.read(key), "[1]");
});

test("cleanup protects overlapping reads, writes, and every retained fork", async t => {
  const { archive } = setup();
  const [unused, retained, opening, reusing] = await Promise.all(["[1]", "[2]", "[3]", "[4]"].map(data => archive.write(data)));
  const listing = Promise.withResolvers();
  const resume = Promise.withResolvers();
  const list = fs.readdir;
  t.mock.method(fs, "readdir", async (...args) => {
    const entries = await list(...args);
    listing.resolve();
    await resume.promise;
    return entries;
  });
  const inFlight = archive.write("[5]");
  const sweep = archive.prune([retained]);
  await listing.promise;
  const shared = archive.prune([retained, retained]);
  try {
    assert.equal(await archive.read(opening), "[3]");
    assert.equal(await archive.write("[4]"), reusing);
    await archive.write("[6]");
  } finally {
    resume.resolve();
  }
  await Promise.all([shared, sweep]);
  assert.equal(await archive.read(await inFlight), "[5]");
  assert.equal(await archive.read(retained), "[2]");
  assert.equal(await archive.read(opening), "[3]");
  assert.equal(await archive.read(reusing), "[4]");
  await assert.rejects(archive.read(unused), { code: "ENOENT" });
  await archive.prune([]);
  await assert.rejects(archive.read(retained), { code: "ENOENT" });
});

test("cleanup ignores unrelated files, directories and links", async () => {
  const { archive, dir, page } = setup();
  const key = await archive.write("[]");
  const folder = page("b".repeat(64));
  const unrelated = join(dir, "notes.json");
  await fs.mkdir(folder);
  await fs.writeFile(unrelated, "untouched");
  if (process.platform !== "win32") {
    const linkKey = "c".repeat(64);
    await fs.symlink(unrelated, page(linkKey));
    await assert.rejects(archive.read(linkKey), { code: "EINVAL" });
  }
  await archive.prune([]);
  assert.equal(await fs.readFile(unrelated, "utf8"), "untouched");
  assert.ok((await fs.stat(folder)).isDirectory());
  if (process.platform !== "win32") assert.ok((await fs.lstat(page("c".repeat(64)))).isSymbolicLink());
  await assert.rejects(archive.read(key), { code: "ENOENT" });
});
