import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { createRequire } from "node:module";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { after, test } from "node:test";
import { build } from "esbuild";

const root = mkdtempSync(join(tmpdir(), "zero-session-artifacts-"));
after(() => rmSync(root, { recursive: true, force: true }));
const outfile = join(root, "session.cjs");
await build({
  stdin: {
    contents: `
      export { executeCoreTool } from "./electron/agent/coreTools";
      export { createSessionFileSelector } from "./src/store/useSessionFiles";
      export { commandHistory } from "./src/store/conversationActivity";
      export { collectSessionArtifacts, indexHistoryPage, normalizeArtifactPath } from "./src/store/sessionArtifacts";
    `,
    resolveDir: process.cwd(),
  },
  bundle: true,
  platform: "node",
  outfile,
});
const {
  executeCoreTool, collectSessionArtifacts, normalizeArtifactPath, createSessionFileSelector, indexHistoryPage, commandHistory,
} = createRequire(import.meta.url)(outfile);
const message = (createdAt, blocks, status = "done") => ({ role: "assistant", createdAt, blocks, status });
const text = (content) => ({ kind: "text", content });
const tool = (name, input, output, extras = {}) => ({
  kind: "tool_call", name, input, output, status: "success", ...extras,
});
const file = (action, path, extras) => tool("fs", { action, path }, undefined, extras);
const diff = (filePath, additions = 1) => ({ filePath, additions, deletions: 0, patch: "" });
const collect = (messages, options = {}) => collectSessionArtifacts({
  conversation: { id: "main", createdAt: 10, updatedAt: 990, workspacePath: "/project", messages },
  artifacts: {},
  diffs: [],
  subagentsById: {},
  ...options,
});

test("restored child results distinguish real fs changes from refusals and exceptions", async () => {
  // hydrateSubagentFromRecord keeps args and result text, strips diffs and
  // sets status to success for every result, including failed operations.
  const restored = async (input, ok = true, autoApprove = true) => {
    const result = await executeCoreTool("fs", input, {
      workspacePath: root, session: { role: "subagent" }, signal: new AbortController().signal,
      autoApprove, requestApproval: async () => "rejected",
    });
    assert.equal(result.ok, ok, result.output);
    return tool("fs", input, result.output);
  };
  const blocks = [
    await restored({ action: "write", path: "docs/a b.md", content: "hi" }),
    await restored({ action: "edit", path: "docs/a b.md", target: "hi", replacement: "你好" }),
    await restored({ action: "write", path: "remove.md" }),
    await restored({ action: "delete", path: "remove.md" }),
    await restored({ action: "delete", path: "docs/a b.md" }, false, false),
    await restored({ action: "write", path: "../outside.md" }, false),
    await restored({ action: "edit", path: "target.md" }, false),
    await restored({ action: "write", path: "rejected.md" }, false, false),
    text("[outside](../outside.md) [rejected](rejected.md) [target](target.md) [removed](remove.md)"),
  ];
  const items = collect([], {
    subagentsById: {
      sub: { id: "sub", parentConversationId: "main", messages: [] },
      grandchild: {
        id: "grandchild", parentConversationId: "sub", title: "Writer", messages: [message(20, blocks)],
      },
      other: { id: "other", parentConversationId: "elsewhere", messages: [message(30, blocks)] },
    },
  });
  assert.deepEqual(items.map((i) => [i.filePath, i.source, i.sourceLabel]), [["docs/a b.md", "created", "Writer"]]);
});

test("parent and child changes use completion time, including deletion and recreation", () => {
  const options = {
    diffs: [diff("docs/report.md"), diff("docs/other.md")],
    subagentsById: {
      writer: {
        id: "writer", parentConversationId: "main", title: "Writer",
        messages: [message(10, [
          file("write", "./docs//./tmp/../report.md", { startedAt: 20, durationMs: 30 }),
          file("write", "docs/./other.md", { startedAt: 23, durationMs: 5 }),
        ])],
      },
    },
  };
  const messages = [
    message(15, [file("delete", "/project/docs/", { startedAt: 35, durationMs: 5 })]),
    message(90, [text("[report](docs/report.md) [old](docs/other.md)")]),
  ];
  const items = collect(messages, options);
  assert.deepEqual(items.map((i) => [i.filePath, i.updatedAt, i.sourceLabel]), [["docs/report.md", 50, "Writer"]]);
  messages.push(message(100, [file("delete", "docs/report.md")]));
  assert.deepEqual(collect(messages, options), []);
});

test("partial replies cannot invent files but cancelled turns keep successful tools", () => {
  const messages = ["cancelled", "error", "waiting_approval", "streaming"].map((status, index) =>
    message(20 + index, [
      text("[planned](planned-" + status + ".md)"),
      file("write", "saved-" + status + ".md"),
      file("write", "failed-" + status + ".md", { status: "error" }),
    ], status)
  );
  assert.deepEqual(collect(messages).map((i) => i.filePath), [
    "saved-streaming.md", "saved-waiting_approval.md", "saved-error.md", "saved-cancelled.md",
  ]);
});

test("screenshots require a successful saved local image path and never use truncated data URLs", () => {
  const shot = (name, result, extras = {}) =>
    tool(name, { action: "screenshot" }, JSON.stringify(result), extras);
  const blocks = [
    shot("computer", { path: "/tmp/zero-screen-1.png", bytes: 42 }),
    shot("browser", { path: "/project/图 1.jpeg", format: "jpeg", byteLength: 321 }),
    tool("browser", { action: "browser_screenshot" }, '{"path":"out/page.png"}'),
    shot("browser", { dataUrl: "data:image/png;base64,abcd... (45000 chars)" }),
    shot("browser", { path: "https://example.org/image.png" }),
    shot("browser", { error: "oops", path: "fail.png" }),
    shot("computer", { path: "invalid.txt" }),
    shot("computer", { path: "interrupted.png" }, { status: "error" }),
    shot("exec", { path: "unrelated.png" }),
    tool("browser", { action: "snapshot" }, '{"path":"snapshot.png"}'),
  ];
  const items = collect([message(20, blocks)]);
  assert.deepEqual(items.map((i) => i.filePath), ["/tmp/zero-screen-1.png", "图 1.jpeg", "out/page.png"]);
  assert.ok(items.every((i) => i.source === "screenshot" && i.category === "image"));
});

test("undated diffs preserve newest-first order and cannot override a known writer or date", () => {
  const diffs = [diff("current.md"), diff("./recent.md", 5), diff("recent.md", 1), diff("old.md")];
  const items = collect([message(20, [file("write", "current.md", { startedAt: 32, durationMs: 4 })])], {
    diffs,
    subagentsById: {
      reader: {
        id: "reader", parentConversationId: "main", title: "Reader",
        messages: [message(300, [text("[link](current.md)")])],
      },
    },
  });
  assert.deepEqual(items.map((i) => i.filePath), ["current.md", "recent.md", "old.md"]);
  assert.equal(items[0].updatedAt, 36);
  assert.equal(items[0].sourceLabel, undefined);
  assert.equal(items[1].additions, 5);
});

test("normalized paths preserve roots, literal filenames and references to parent directories", () => {
  assert.equal(normalizeArtifactPath("/project/a/.././b.txt", "/project"), "b.txt");
  assert.equal(normalizeArtifactPath("file:///project/f%20%231.png", "/project"), "f #1.png");
  assert.equal(normalizeArtifactPath("..\\a\\..\\b.txt", "/project"), "../b.txt");
  assert.equal(normalizeArtifactPath("C:\\work\\a\\..\\b.txt", "C:\\work"), "b.txt");
  assert.equal(normalizeArtifactPath("~/a/b.txt", "/project"), "~/a/b.txt");
  assert.equal(normalizeArtifactPath("/project-other/b.txt", "/project"), "/project-other/b.txt");
});

test("generated artifacts precede later references and preserve document attribution", () => {
  const document = {
    id: "report", conversationId: "main", title: "Report", kind: "report",
    content: "# Report", sourceLabel: "Analyst", updatedAt: 20,
  };
  const items = collect([
    message(30, [
      file("write", "overwrite.md", { diff: { ...diff("overwrite.md"), deletions: 3 } }),
      tool("fs", { action: "write" }, "Wrote 10 chars to recovered.md"),
    ]),
    message(90, [text("[recent](recent.png)")]),
    message(100, [text("ordinary discussion\n\n```sh\ncat fake.txt\n```")]),
  ], {
    artifacts: {
      report: document,
      other: { ...document, id: "other", conversationId: "another" },
      corrupt: { ...document, id: null },
    },
    subagentsById: {
      corrupt: null,
      loop: { id: "loop", parentConversationId: "loop", messages: [message(200, [file("write", "other.md")])] },
    },
  });
  assert.deepEqual(items.map((i) => [i.name, i.source]), [
    ["recovered.md", "created"], ["overwrite.md", "edited"], ["Report", "document"], ["recent.png", "output"],
  ]);
  assert.equal(items[2].sourceLabel, "Analyst");
});

test("interrupted child history keeps finished tools and ignores speculative text and unfinished calls", () => {
  const items = collect([message(12, [text("[known](known.md)")])], {
    subagentsById: {
      sub: {
        id: "sub", parentConversationId: "main", status: "interrupted", title: "Writer",
        messages: [message(20, [
          file("write", "saved.md", { output: "Wrote 4 chars to saved.md" }),
          file("write", "known.md", { status: "running" }),
          text("[planned](not-yet.md)"),
        ])],
      },
    },
  });
  assert.deepEqual(items.map((i) => [i.filePath, i.source]), [["saved.md", "created"], ["known.md", "output"]]);
});

test("file selection ignores streaming deltas, tracks out-of-order file tools and rechecks on idle", () => {
  const select = createSessionFileSelector();
  const history = message(1, [text("[old](old.md)")]);
  const write = file("write", "new.md", { status: "running" });
  const state = {
    activeConversationId: "main", workspace: { path: "/project" },
    diffsByConversation: {}, artifacts: {}, subagentsById: {},
  };
  const frame = (blocks, status = "streaming", runStatus = "running") => ({
    ...state, conversations: [{ id: "main", status: runStatus, messages: [history, message(2, blocks, status)] }],
  });
  const initial = select(frame([write, text("draft")]));
  const finalText = text("[link](linked.md)");
  const execution = tool("exec", {}, "ok");
  assert.strictEqual(select(frame([write, finalText, execution])), initial);
  const saved = file("write", "new.md");
  const writing = select(frame([saved, finalText, execution]));
  assert.deepEqual(writing.candidates.map(x => x.filePath), ["new.md", "old.md"]);
  const completed = frame([saved, finalText, execution], "done");
  const done = select(completed);
  assert.deepEqual(done.candidates.map(x => x.filePath), ["new.md", "linked.md", "old.md"]);
  const idle = select({ ...completed, conversations: [{ ...completed.conversations[0], status: "idle" }] });
  assert.equal(idle.status, "idle");
  assert.strictEqual(idle.candidates, done.candidates);
});

test("file selection follows child ancestry, interrupted replies, attachments and session switches", () => {
  const select = createSessionFileSelector(true);
  const first = { id: "main", messages: [{ role: "user", attachments: [{ path: "input.txt" }] }] };
  const second = { id: "other", messages: [], workspacePath: "/other" };
  const state = {
    activeConversationId: "main", conversations: [first, second], workspace: { path: "/project" },
    diffsByConversation: {}, artifacts: {},
  };
  const child = { id: "child", parentConversationId: "main", messages: [] };
  const nested = { id: "nested", parentConversationId: "child", messages: [message(10, [text("[child](child.md)")])] };
  const background = { id: "bg", parentConversationId: "other", messages: [] };
  const inputs = { ...state, subagentsById: { child, nested, bg: background } };
  const initial = select(inputs);
  assert.deepEqual(initial.candidates.map(x => x.filePath), ["child.md", "input.txt"]);
  const doc = { id: "doc", title: "Notes", conversationId: "other" };
  assert.strictEqual(select({ ...inputs, artifacts: { doc } }), initial);
  assert.strictEqual(select({ ...inputs, subagentsById: { ...inputs.subagentsById,
    bg: { ...background, messages: [message(11, [file("write", "other.md")])] },
  } }), initial);
  const interrupted = select({ ...inputs, subagentsById: { child, nested: { ...nested, status: "interrupted" } } });
  assert.deepEqual(interrupted.candidates.map(x => x.filePath), ["input.txt"]);
  const moved = { ...inputs, subagentsById: { child: { ...child, parentConversationId: "other" }, nested } };
  assert.deepEqual(select(moved).candidates.map(x => x.filePath), ["input.txt"]);
  const switched = select({ ...moved, activeConversationId: "other" });
  assert.equal(switched.root, "/other");
  assert.deepEqual(switched.candidates.map(x => x.filePath), ["child.md"]);
  const updated = select({ ...moved, activeConversationId: "other", artifacts: { doc },
    diffsByConversation: { other: [diff("out.txt")] } });
  assert.deepEqual(updated.candidates.map(x => x.name), ["Notes", "out.txt", "child.md"]);
});

const storedPage = messages => JSON.parse(JSON.stringify(indexHistoryPage(messages)));

test("paged file events preserve chronological deletes, re-creations, child actions and ambiguous links", () => {
  const oldest = [
    message(10, [
      file("write", "/project/old/report.md"), file("write", "other/report.md"),
      file("write", "./gone/entry.md"), file("write", "late.md", { startedAt: 10, durationMs: 40 }),
      text("[read me](report.md) [draft](draft.md) [before](before.md)"),
      tool("browser", { action: "screenshot" }, '{"path":"pictures/capture.png"}'),
    ]),
    message(12, [text("[ignore](interrupted.md)")], "cancelled"),
  ];
  const middle = [
    message(20, [
      file("delete", "./gone/"), file("delete", "late.md"),
      file("write", "draft.md", { status: "error" }), file("delete", "old/report.md"),
    ]),
    message(21, [text("[gone](gone/entry.md) [draft](draft.md)")]),
  ];
  const recent = [message(30, [file("write", "old/report.md"), file("delete", "before.md")])];
  const options = {
    diffs: [diff("gone/entry.md"), diff("unrelated.md")],
    subagentsById: { sub: { id: "sub", parentConversationId: "main", title: "Child", messages: [
      message(15, [file("write", "gone/child.md")]), message(25, [file("write", "gone/new.md")]),
    ] } },
  };
  const expected = collect([...oldest, ...middle, ...recent], options);
  const pages = [storedPage(oldest), storedPage(middle)];
  const actual = collect(recent, { ...options, conversation: {
    id: "main", createdAt: 10, workspacePath: "/project", messages: recent, historyPages: pages,
  } });
  assert.deepEqual(actual, expected);
  assert.deepEqual(actual.map(x => x.filePath).sort(), [
    "gone/new.md", "late.md", "old/report.md", "other/report.md", "pictures/capture.png", "report.md", "unrelated.md",
  ]);
  assert.equal(actual.find(x => x.filePath === "gone/new.md").sourceLabel, "Child");
});

test("archived attachments remain available without thumbnails or duplicate paths, newest metadata wins", () => {
  const select = createSessionFileSelector(true);
  const attachment = (name, path, kind = "image") => ({ id: name, name, kind, path, previewDataUrl: "DATA_URL" });
  const photo = "photos/image.png";
  const oldest = [{ role: "user", createdAt: 11, attachments: [
    attachment("old", photo), attachment("other", "more/image.png"), attachment("folder", "photos", "folder"),
  ] }];
  const next = [{ role: "user", createdAt: 20, attachments: [attachment("updated", photo)] }];
  const recent = [message(21, [text("[photo](photos/image.png)")])];
  const pages = [storedPage(oldest), storedPage(next)];
  assert.doesNotMatch(JSON.stringify(pages), /DATA_URL/);
  const frame = (messages, historyPages) => ({
    activeConversationId: "main", workspace: { path: "/project" },
    conversations: [{ id: "main", createdAt: 10, messages, historyPages }],
    diffsByConversation: diffs, artifacts, subagentsById: subs,
  });
  const diffs = {}, artifacts = {}, subs = {};
  const full = select(frame([...oldest, ...next, ...recent]));
  const short = select(frame(recent, []));
  const archived = select(frame(recent, pages));
  assert.equal(short.candidates.length, 1);
  assert.deepEqual(archived.candidates, full.candidates);
  assert.deepEqual(archived.candidates.map(x => x.filePath), [photo, "more/image.png"]);
  assert.ok(archived.candidates.every(x => x.attachment));
  const onlyPages = select(frame([], pages));
  assert.equal(onlyPages.candidates[0].name, "updated");
  assert.equal(onlyPages.candidates[0].updatedAt, 20);
});

test("command indexes keep the latest 30 per page, task IDs and detail pointers without large payloads", () => {
  const payload = "x".repeat(30000) + "LOG_END";
  const blocks = Array.from({ length: 40 }, (_, i) => tool("exec",
    { command: "run " + i + payload, data: payload }, payload,
    { id: "cmd-" + i, category: "terminal", summary: payload, diff: { patch: payload },
      durationMs: 20, archivedDetail: { key: "tools", index: i } }));
  const first = storedPage([message(1, blocks.slice(0, 20)), message(2, blocks.slice(20))]);
  assert.equal(first.commands.length, 30);
  assert.equal(first.commands[0].id, "cmd-39");
  assert.equal(first.commands.at(-1).id, "cmd-10");
  assert.equal(first.commands[0].durationMs, 20);
  assert.deepEqual(first.commands[0].archivedDetail, { key: "tools", index: 39 });
  assert.ok(first.commands[0].input.command.startsWith("run 39"));
  assert.ok(JSON.stringify(first).length < 30_000);
  assert.doesNotMatch(JSON.stringify(first), /LOG_END|"output"|"patch"/);
  const second = storedPage([message(3, [
    tool("mcp", { background: true }, '{"taskId":"active"}', { id: "dispatch" }),
    tool("server/search", { options: payload }, payload, { id: "search", category: "mcp" }),
    tool("exec_callback", {}, payload, { id: "callback" }),
    tool("exec", {}, "", { id: "running", status: "running" }),
  ])]);
  const conversation = {
    messages: [message(4, [tool("exec", {}, "recent", { id: "latest" })])],
    historyPages: [first, second],
  };
  const filtered = commandHistory(conversation, [{ id: "active" }]);
  assert.deepEqual(filtered.slice(0, 4).map(x => x.id), ["latest", "callback", "search", "cmd-39"]);
  assert.equal(filtered[0].output, "recent");
  assert.equal(commandHistory(conversation, [])[3].id, "dispatch");
});
