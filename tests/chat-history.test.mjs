import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { mkdtempSync, rmSync } from "node:fs";
import { createRequire } from "node:module";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { after, test } from "node:test";
import { build } from "esbuild";

const dir = mkdtempSync(join(tmpdir(), "zero-chat-history-"));
after(() => rmSync(dir, { recursive: true, force: true }));
const outfile = join(dir, "chat.cjs");
await build({
  stdin: {
    resolveDir: process.cwd(),
    contents: `export * from "./src/store/chatHistory";
      export { HistoryLayout } from "./src/components/timeline/historyLayout";
      export { forkTimeline } from "./src/store/conversationFork";`,
  },
  bundle: true, platform: "node", outfile,
});
const {
  archiveBoundary, archiveDetails, archiveMessages, buildHistoryIndex, forkTimeline, loadHistoryDetail,
  loadHistoryPage, publishHistory, restoreHistoryPages, retainedHistoryKeys, HistoryLayout,
} = createRequire(import.meta.url)(outfile);

test("scroll extent and question addresses survive page measurements and viewport resizing", () => {
  const pages = Array.from({ length: 1000 }, (_, i) => ({
    firstId: "m-" + i, count: 4, estimatedHeight: 800,
    navigation: [{ id: "u-" + i }, { id: "v-" + i }],
  }));
  const layout = new HistoryLayout(pages, new WeakMap());
  assert.equal(layout.targets.get("v-793"), 793);
  assert.equal(layout.indexAt(793 * 800), 793);
  layout.measure(0, 1913);
  layout.measure(793, 80717);
  layout.measure(998, 35);
  for (const viewport of [280, 650, 1300]) {
    assert.equal(layout.extent(viewport), 800000);
    assert.equal(layout.toContent(800000 + 120, viewport), layout.height + 120);
    for (const y of [-24, 0, 12, 18000, 400000, 799990, 810000]) {
      assert.ok(Math.abs(layout.toScroll(layout.toContent(y, viewport), viewport) - y) < 0.001);
    }
    assert.equal(layout.indexAt(layout.offsets[793] + 80716), 793);
    assert.equal(layout.indexAt(layout.offsets[794]), 794);
  }
});

function workspace(t) {
  const files = new Map();
  const write = async data => {
    const key = createHash("sha256").update(data).digest("hex");
    files.set(key, data);
    return key;
  };
  const read = t.mock.fn(async key => {
    if (!files.has(key)) throw new Error("missing page");
    return files.get(key);
  });
  global.window = { zeroDesktop: { workspace: { readHistoryPage: read } } };
  t.after(() => { delete global.window; });
  return { write, read, files };
}

const text = id => ({ kind: "text", id, content: "Answer " + id });
const exec = id => ({
  kind: "tool_call", name: "exec", category: "terminal", status: "success", id,
  input: { command: "echo " + id }, output: "result " + id, summary: "exec.run",
});
const chat = turns => ({
  id: "original",
  messages: Array.from({ length: turns }, (_, i) => [
    { role: "user", id: "u" + i, content: "Question " + i, attachments: [], createdAt: 2 * i },
    { role: "assistant", id: "a" + i, runId: "r" + i, status: "done", blocks: [text("b" + i)], createdAt: 2 * i + 1 },
  ]).flat(),
});

test("count and size thresholds archive complete old turns while protecting live work", () => {
  for (const [active, keep] of [[true, 12], [false, 8]]) {
    assert.equal(archiveBoundary(chat(keep - 1), active), 0);
    assert.equal(archiveBoundary(chat(keep), active), keep);
    const short = chat(3);
    short.messages[0].content = "大".repeat(600 * 1024);
    const boundary = archiveBoundary(short, active);
    assert.ok(boundary >= 2 && boundary <= 4);
    assert.equal(short.messages[boundary].role, "user");
    assert.equal(archiveBoundary({ ...short, messages: short.messages.slice(0, 2) }, active), 0);
  }
  const source = chat(20);
  for (const block of [
    { ...exec("cmd"), status: "running" },
    { kind: "approval", status: "pending" },
    { kind: "thinking", content: "partial", streaming: true },
  ]) {
    source.messages[5].blocks = [block];
    assert.equal(archiveBoundary(source, true), 4);
  }
  assert.equal(archiveBoundary({ ...source, activeRunId: "r1" }, true), 2);
  const sending = chat(3);
  sending.messages.pop();
  sending.messages.at(-1).content = "x".repeat(600 * 1024);
  assert.equal(archiveBoundary(sending, true), 2, "a pending prompt cannot split the previous turn");
});

test("the lightweight index keeps every user anchor and skips standalone callbacks", async t => {
  const { write } = workspace(t);
  const source = chat(4);
  const [first, answer, image, command, followUp, report, repeated] = source.messages;
  const callback = { ...answer, id: "callback", blocks: [exec("callback")] };
  image.content = "";
  image.attachments.push({ path: "image.png", kind: "image" });
  command.blocks = [exec("cmd"), { id: "th", kind: "thinking", content: "private", streaming: false }];
  followUp.interjected = true;
  followUp.content = "项目".repeat(900);
  report.blocks[0].content = "**结果**  [链接](example.md) " + "文".repeat(900);
  repeated.content = first.content;
  source.messages.unshift(callback);
  const [page] = await archiveMessages(source, source.messages.length, write);
  assert.deepEqual(page.navigation.map(item => item.id), ["u0", "u1", "u2", "u3"]);
  assert.equal(page.navigation[0].responsePreview, "Answer b0");
  assert.equal(page.navigation[1].prompt, "");
  assert.equal(page.navigation[1].responsePreview, undefined);
  assert.equal(page.navigation[2].createdAt, followUp.createdAt);
  assert.match(page.navigation[2].responsePreview, /^结果 链接/);
  assert.ok(page.navigation[2].prompt.length <= 160 && page.navigation[2].responsePreview.length <= 160);
  assert.equal(page.navigation[3].prompt, page.navigation[0].prompt);
  assert.doesNotMatch(JSON.stringify(page.navigation), /private|result cmd|result callback/);
  assert.deepEqual(buildHistoryIndex([callback]).navigation, []);
  assert.ok(page.estimatedHeight > buildHistoryIndex(chat(4).messages).estimatedHeight);
  const collapsed = buildHistoryIndex([command]).estimatedHeight;
  command.blocks[0].output = "x".repeat(500_000);
  command.blocks[1].content = "z".repeat(500_000);
  assert.equal(buildHistoryIndex([command]).estimatedHeight, collapsed);
});

test("legacy navigation backfill can overlap archiving without losing pages or overwriting the new metadata", async t => {
  const { write } = workspace(t);
  const source = chat(25);
  const [page] = await archiveMessages(source, 4, write);
  const { navigation, estimatedHeight, ...legacy } = page;
  for (const candidate of [legacy, { ...page, navigation: [null] }, { ...page, estimatedHeight: -1 }]) {
    const [restored] = restoreHistoryPages([candidate]);
    assert.deepEqual(restored, legacy);
    assert.deepEqual(buildHistoryIndex(await loadHistoryPage(restored, source.id)), { navigation, estimatedHeight });
  }
  const prior = publishHistory(source, source, 4, [legacy], new Map());
  const indexed = { ...prior, historyPages: [page] };
  const pages = await archiveMessages(prior, 32, write);
  const publish = refs => publishHistory(prior, indexed, 32, refs, new Map());
  assert.equal(publish(pages.slice(1)), indexed);
  assert.equal(publish([...pages].reverse()), indexed);
  const next = publish(pages);
  assert.deepEqual(next.historyPages, [page, ...pages]);
  assert.deepEqual(next.messages, source.messages.slice(36));
  assert.deepEqual(next.historyPages.flatMap(p => p.navigation.map(n => n.id)),
    source.messages.slice(0, 36).filter(m => m.role === "user").map(m => m.id));
});

test("round trip keeps complete message pairs, lightweight indexes and no attachment previews", async t => {
  const { write, files } = workspace(t);
  const source = chat(30);
  source.messages[0].attachments.push({ id: "image", kind: "image", path: "in.png", previewDataUrl: "data:image/png;base64,abc" });
  source.messages[1].blocks.push(exec("cmd"), {
    ...exec("cb"), name: "subagent_callback", input: { taskId: "worker", targetSessionId: "original" },
  });
  const count = archiveBoundary(source, true);
  const pages = await archiveMessages(source, count, write);
  assert.ok(pages.length > 1);
  assert.equal(pages[0].attachments[0].path, "in.png");
  assert.ok(pages[0].callbackIds.includes('["subagent_callback","worker","original"]'));
  assert.ok(pages[0].callbackIds.includes("cb"));
  assert.equal(pages[0].commands[0].output, undefined);
  assert.doesNotMatch(files.get(pages[0].key), /previewDataUrl/);
  const result = publishHistory(source, source, count, pages, new Map());
  const restored = restoreHistoryPages(JSON.parse(JSON.stringify(result.historyPages)));
  const loaded = await Promise.all(restored.map(page => loadHistoryPage(page, source.id)));
  assert.ok(loaded.every(page => page[0].role === "user" && page.at(-1).role === "assistant"));
  const expected = structuredClone(source.messages);
  delete expected[0].attachments[0].previewDataUrl;
  assert.deepEqual([...loaded.flat(), ...result.messages], expected);
  assert.ok(source.messages[0].attachments[0].previewDataUrl);
});

test("large legacy turns only read the collapsed output chunk when expanded", async t => {
  const { write, read } = workspace(t);
  const source = chat(2);
  const output = "full log".repeat(2000);
  source.messages[1].blocks.push(...Array.from({ length: 40 }, (_, i) => ({
    ...exec("read-" + i), name: "fs", input: { action: "read", path: "example.txt" }, output: output + i,
  })));
  const [page] = await archiveMessages(source, 2, write);
  assert.ok(page.detailKeys.length > 1);
  const [, answer] = await loadHistoryPage(page, source.id);
  assert.equal(read.mock.callCount(), 1);
  const last = answer.blocks.at(-1);
  assert.equal(last.output, undefined);
  assert.equal(await loadHistoryDetail(last.archivedDetail), output + "39");
  assert.equal(read.mock.callCount(), 2);
});

test("publishing after an asynchronous save preserves new messages and rejects stale prefixes", async t => {
  const { write } = workspace(t);
  const source = chat(12);
  const pages = await archiveMessages(source, 12, write);
  const publish = current => publishHistory(source, current, 12, pages, new Map());
  const extra = chat(13).messages.slice(-2);
  const newer = { ...source, messages: [...source.messages, ...extra] };
  assert.deepEqual(publish(newer).messages, newer.messages.slice(12));
  const edited = { ...source, messages: [{ ...source.messages[0], content: "edited" }, ...source.messages.slice(1)] };
  for (const stale of [edited, { ...source, id: "other" }, { ...source, historyPages: [] }, publish(source)]) {
    assert.equal(publish(stale), stale);
  }
});

test("a long active turn releases old closed details and keeps streaming changes and recent blocks", async t => {
  const { write, read } = workspace(t);
  const source = chat(1);
  const answer = source.messages[1];
  answer.status = "streaming";
  const body = "循环内容".repeat(34_000);
  const thought = { kind: "thinking", id: "thought", content: body, streaming: false };
  const output = { ...exec("cmd"), output: body + "\nend" };
  const keep = [
    { ...thought, streaming: true }, { ...output, status: "running" }, { ...output, status: "error" },
    { ...output, input: { background: true } }, { ...text("plain"), content: body },
    ...Array.from({ length: 24 }, (_, i) => exec(i)),
  ];
  answer.blocks = [thought, output, ...keep];
  const details = await archiveDetails(source.messages, write);
  assert.equal(details.size, 2);
  const delta = text("next");
  const current = blocks => ({ ...source, messages: [source.messages[0], { ...answer, blocks }] });
  const publish = blocks => publishHistory(source, current(blocks), 0, [], details);
  const updated = publish([...answer.blocks, delta]);
  const [a, b, ...tail] = updated.messages[1].blocks;
  assert.equal(a.content, "");
  assert.equal(b.output, undefined);
  assert.deepEqual(tail, [...keep, delta]);
  const replaced = { ...output, output: "new result" };
  assert.equal(publish([thought, replaced, ...keep]).messages[1].blocks[1], replaced);
  assert.deepEqual(await Promise.all([a, b].map(block => loadHistoryDetail(block.archivedDetail))), [body, output.output]);
  assert.equal(read.mock.callCount(), 1);
  assert.equal(await loadHistoryDetail(b.archivedDetail), output.output);
  assert.equal(read.mock.callCount(), 2, "finished reads should release the loaded chunk");
  const pages = await archiveMessages(updated, 2, write);
  const cold = publishHistory(updated, updated, 2, pages, new Map());
  assert.deepEqual(new Set(retainedHistoryKeys([cold])), new Set([pages[0].key, ...retainedHistoryKeys([updated])]));
});

test("a fork of a fork shares immutable pages but owns its documents, saved replies and commands", async t => {
  const { write, files } = workspace(t);
  const source = chat(3);
  source.messages[1].blocks = [exec("cmd"), { kind: "artifact_ref", artifactId: "artifact:original:report" }];
  const pages = await archiveMessages(source, 2, write);
  const original = publishHistory(source, source, 2, pages, new Map());
  let branch = original;
  let copies = Object.fromEntries(["artifact:original:report", "reply:original:a0"].map(id =>
    [id, { id, conversationId: "original", content: "saved" }]));
  for (const id of ["fork", "second"]) {
    ({ branch, copies } = forkTimeline(branch, copies, id, id, { createdAt: 50, pendingRunIds: [] }));
    const [page] = branch.historyPages;
    assert.equal(page.key, pages[0].key);
    assert.equal(page.commands[0].inherited, true);
    const [command, doc] = (await loadHistoryPage(page, id))[1].blocks;
    assert.equal(command.inherited, true);
    assert.equal(doc.artifactId, "artifact:" + id + ":report");
    assert.equal(copies[doc.artifactId].conversationId, id);
    assert.equal(copies["reply:" + id + ":a0"].content, "saved");
  }
  assert.equal(files.size, 1);
  assert.deepEqual(await loadHistoryPage(pages[0], source.id), source.messages.slice(0, 2));
  assert.deepEqual(retainedHistoryKeys([original, branch]), [pages[0].key]);
});

test("failed saves leave the source untouched, invalid indexes fail closed and missing pages can be retried", async t => {
  const { write, files } = workspace(t);
  const source = chat(20);
  const before = structuredClone(source);
  await assert.rejects(archiveMessages(source, 32, async data => {
    if (files.size) throw new Error("disk full");
    return write(data);
  }), /disk full/);
  assert.deepEqual(source, before);
  const [page] = await archiveMessages(source, 2, write);
  assert.throws(() => restoreHistoryPages([{ ...page, key: "missing" }]));
  await assert.rejects(loadHistoryPage({ ...page, lastId: "wrong" }, source.id));
  const key = await write(JSON.stringify({ version: 1, details: ["restored"] }));
  const data = files.get(key);
  files.delete(key);
  await assert.rejects(loadHistoryDetail({ key, index: 0 }), /missing page/);
  files.set(key, data);
  await assert.rejects(loadHistoryDetail({ key, index: 1 }));
  assert.equal(await loadHistoryDetail({ key, index: 0 }), "restored");
});
