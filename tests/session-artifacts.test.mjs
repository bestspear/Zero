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
      export { collectSessionArtifacts, normalizeArtifactPath } from "./src/store/sessionArtifacts";
    `,
    resolveDir: process.cwd(),
  },
  bundle: true,
  platform: "node",
  outfile,
});
const { executeCoreTool, collectSessionArtifacts, normalizeArtifactPath } = createRequire(import.meta.url)(outfile);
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
