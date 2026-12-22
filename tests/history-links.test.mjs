import assert from "node:assert/strict";
import { createRequire } from "node:module";
import { mkdtempSync, rmSync } from "node:fs";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { after, test } from "node:test";
import { build } from "esbuild";

const root = mkdtempSync(join(tmpdir(), "zero-history-links-"));
after(() => rmSync(root, { recursive: true, force: true }));
const outfile = join(root, "links.cjs");
await build({
  stdin: {
    contents: `
      import { createElement } from "react";
      import { renderToStaticMarkup } from "react-dom/server";
      import { MarkdownRenderer } from "./src/components/MarkdownRenderer";
      export * from "./src/utils/filePathDetector";
      export { collectSessionArtifacts } from "./src/store/sessionArtifacts";
      export function render(content) {
        return renderToStaticMarkup(createElement(MarkdownRenderer, { content }));
      }
    `,
    resolveDir: process.cwd(),
  },
  bundle: true,
  platform: "node",
  define: { "process.env.NODE_ENV": '"production"' },
  outfile,
});
const { collectSessionArtifacts, parseFilePathRef, relativeToDocument, render, splitTextWithFilePaths } =
  createRequire(import.meta.url)(outfile);
const link = (input) => parseFilePathRef(input, { markdownLink: true });
const message = (...blocks) => ({
  role: "assistant",
  status: "done",
  createdAt: 1,
  blocks,
});
const text = (content) => ({ kind: "text", content });
const file = (action, path, extra) => ({
  kind: "tool_call",
  name: "fs",
  status: "success",
  input: { action, path },
  ...extra,
});
const files = (messages, options = {}) =>
  collectSessionArtifacts({
    conversation: { id: "main", workspacePath: "/demo", messages },
    artifacts: {},
    diffs: [],
    subagentsById: {},
    ...options,
  })
    .map((item) => item.filePath)
    .sort();

test("document URLs decode once, preserve literal #, and resolve in the document directory", () => {
  const dest = link("../%E5%9B%BE%20%231%20(2).png?cache=4#L13-L9");
  assert.equal(dest.path, "../图 #1 (2).png");
  assert.deepEqual([dest.line, dest.endLine], [9, 13]);
  assert.equal(relativeToDocument(dest.path, "/projects/a/docs"), "/projects/a/docs/../图 #1 (2).png");
  assert.equal(relativeToDocument("./b.md", "docs/"), "docs/b.md");
  assert.equal(relativeToDocument("b.md", "/"), "/b.md");
  for (const absolute of ["~/my file.md", "/tmp/report.md", "C:\\My File\\a.md"]) {
    assert.equal(relativeToDocument(absolute, "docs"), absolute);
  }
  assert.equal(link("name%2520one.md").path, "name%20one.md");
  assert.equal(link("docs/file.md#summary").path, "docs/file.md");
  assert.equal(link("file://localhost/tmp/doc%20(1).md#summary").path, "/tmp/doc (1).md");
  assert.equal(link("src/文件.ts:32:8").line, 32);
  assert.equal(link("App.tsx:23").line, 23);
  assert.equal(link("file:///C:/Projects/test.md").path, "C:/Projects/test.md");
  assert.equal(parseFilePathRef("report #1 (v2).md").path, "report #1 (v2).md");
});

test("rendered links and historical artifacts agree on local names with spaces, hashes and Markdown quoting", () => {
  for (const [md, path] of [
    ["[报告](docs/第一%20版#2.md)", "docs/第一 版#2.md"],
    ["[报告](<docs/第一 版#2.md>)", "docs/第一 版#2.md"],
    ["[报告](`docs/实际.md`)", "docs/实际.md"],
    ["[报告](file:///tmp/报告 2026 (1).md)", "/tmp/报告 2026 (1).md"],
    ["[报告](docs/2025.1 #3.md)", "docs/2025.1 #3.md"],
    ["[报告](<C:\\Users\\me\\Project A\\报告.md>)", "C:\\Users\\me\\Project A\\报告.md"],
    ["输出在 资料/第一 版/报告.md", "资料/第一 版/报告.md"],
    ["文件已保存至资料/报告.md", "资料/报告.md"],
    ["请打开报告.md", "报告.md"],
  ]) {
    const html = render(md);
    assert.ok(html.includes('title="' + path + '"'), md);
    assert.deepEqual(files([message(text(md))]), [path.replaceAll("\\", "/")], md);
  }
  assert.equal(link("docs/guide.md#contents.md").path, "docs/guide.md");
  assert.equal(link("docs/README#usage.md").path, "docs/README");
  assert.equal(link("file:///tmp/notes?cache=1#section.md").path, "/tmp/notes");
  assert.deepEqual(files([message(text("file:///tmp/a.md、file:///tmp/b.md"))]), ["/tmp/a.md", "/tmp/b.md"]);
});

test("line and column ranges never become part of a Markdown, code or prose filename", () => {
  for (const suffix of [":12:4-14:7", ":L12-L14", "#L12C4-L14C7", "#L12:4-L14:7"]) {
    for (const path of ["src/main.ts", "main.ts"]) {
      const target = path + suffix;
      const parsed = link(target);
      assert.deepEqual([parsed.path, parsed.line, parsed.endLine], [path, 12, 14], target);
      assert.ok(render("[code](" + target + ")").includes('title="' + path + '"'), target);
      for (const md of ["`" + target + "`", "见 " + target + "。"]) {
        assert.ok(render(md).includes('title="' + path + ':12-14"'), md);
        assert.deepEqual(files([message(text(md))]), [path]);
      }
    }
  }
  const withQuery = link("file:///tmp/data#2.md?cache=1#L12C2-L15C9");
  assert.deepEqual([withQuery.path, withQuery.line, withQuery.endLine], ["/tmp/data#2.md", 12, 15]);
});

test("external links, glob patterns and commands are not local filenames", () => {
  for (const href of [
    "file://example.org/secret.txt",
    "//server/file.md",
    "sandbox:/mnt/data/report.pdf",
    "https://example.org/test.png",
    "javascript:alert(123)",
    "#section",
    "?x=1",
    "a%00b.md",
  ]) {
    assert.equal(link(href), null, href);
  }
  for (const code of [
    "1.3.0",
    "git show HEAD:docs/report.md",
    "cat sample.txt",
    "node src/main.js",
    "rm -rf report.md",
    "python3 ./jobs/test.py",
    "npm run build > report.md",
    "src/**/*.ts",
    "src/{x,y}/report.md",
    "$OUT/charts.pdf",
  ]) {
    assert.equal(parseFilePathRef(code), null, code);
  }
});

test("mixed-language prose keeps spaces, Chinese folder names and punctuation intact", () => {
  const input =
    "文档/报告.xlsx，结果 “/work/项目 1/预算 (2).pdf”，C:\\Users\\A B\\a.docx 和 src/index.ts:4. 详情 src/*.ts。";
  const segments = splitTextWithFilePaths(input);
  assert.equal(segments.map((s) => (s.type === "file" ? s.file.raw : s.value)).join(""), input);
  assert.deepEqual(
    segments.filter((s) => s.type === "file").map((s) => s.file.path),
    ["文档/报告.xlsx", "/work/项目 1/预算 (2).pdf", "C:\\Users\\A B\\a.docx", "src/index.ts"]
  );
});

test("Markdown labels do not create competing file buttons or duplicate artifacts", () => {
  const md = "[`wrong.md`](reports/actual%20(1).md#abstract) and [other.pdf](https://example.test/a.pdf)";
  assert.deepEqual(files([message(text(md))]), ["reports/actual (1).md"]);
  assert.deepEqual(files([message(text("[alias.md](docs/报告 (1).pdf)"))]), ["docs/报告 (1).pdf"]);
  assert.deepEqual(files([message(text("`Dockerfile`"))]), ["Dockerfile"]);
  const html = render(md);
  assert.match(html, /title="reports\/actual \(1\).md"/);
  assert.doesNotMatch(html, /<button\b/);
  assert.match(render("[code](App.tsx:30)"), /title="App.tsx"/);
  assert.match(render("[link](file:///tmp/a%20b%23c.md)"), /title="\/tmp\/a b#c.md"/);
  assert.doesNotMatch(render("[`oops.md`](javascript:alert)"), /href=|<button/);
});

test("history ignores command snippets, unclosed code fences and unrelated tool output", () => {
  const result = files([
    message(
      text(
        "图表 [表格.xlsx][sheet] 和 ![图](<结果/图 (1).png>)\n\n[sheet]: output/a.xlsx\n\n`cat missing.md`\n\n    example.js\n\n`bad/*.pdf`\n\n~~~sh\necho hello > fake.md"
      ),
      {
        kind: "tool_call",
        name: "exec",
        status: "success",
        output: "foo/missing.pdf",
        input: { command: "cat bar/old.xlsx" },
      },
      {
        kind: "tool_call",
        name: "fs",
        status: "success",
        input: { action: "read", path: "read-only/data.md" },
      },
      { kind: "tool_call", name: "fs", status: "success", input: { action: "mkdir", path: "data.md" } }
    ),
  ]);
  assert.deepEqual(result, ["output/a.xlsx", "结果/图 (1).png"]);
});

test("a successful deletion takes precedence over stale diffs and subagent output, a later write restores it", () => {
  const diff = (path) => ({ filePath: path, additions: 1, deletions: 0, patch: "" });
  const changes = {
    diffs: [diff("docs/old.md"), diff("docs/direct.md"), diff("docs2/keep.md"), diff("keep.md")],
    subagentsById: {
      child: {
        id: "child",
        parentConversationId: "main",
        title: "Worker",
        messages: [message(file("write", "docs/child.png", { startedAt: 2 }))],
      },
    },
  };
  const history = [
    message(
      file("write", "docs/direct.md", { startedAt: 2 }),
      file("delete", "/demo/docs/", { startedAt: 4 }),
      file("delete", "keep.md", { status: "error" })
    ),
    { ...message(text("[old](docs/old.md)")), createdAt: 5 },
  ];
  assert.deepEqual(files(history, changes), ["docs2/keep.md", "keep.md"]);
  history.push(message(file("write", "./docs/direct.md", { startedAt: 7 })));
  assert.deepEqual(files(history, changes), ["docs/direct.md", "docs2/keep.md", "keep.md"]);
});

test("failed writes and corrupted records do not hide valid outputs or fabricate files", () => {
  const history = [
    null,
    {},
    message(
      null,
      file("write", "missing.md", { status: "error" }),
      file("write", "denied.md", { output: "Rejected by user" }),
      text("[missing](missing.md) `denied.md`"),
      file("write", "OK.md"),
      file("write", "ok.md"),
      {
        kind: "tool_call",
        status: "success",
        name: "computer",
        input: { action: "screenshot" },
        output: '{"path":',
      }
    ),
  ];
  assert.deepEqual(files(history, { diffs: [null, { filePath: 22 }] }), ["OK.md", "ok.md"]);
  assert.deepEqual(files(undefined), []);
});

test("historical short references stay distinct from same-named files, ignoring ellipsis paths", () => {
  const md = [
    "1. 子项目/docs/报告.md（已生成）",
    "2. 另一个项目/docs/报告.md 和 `docs/报告.md`，另见报告.md",
    "3. 最新配置在 `~/.app.json`，摘要中的 .../data/config.json 或 …/data/config.json 不能定位",
    "4. 核心代码见 `src/组件.tsx:8:7` 和 `App.tsx`",
    "5. 生成清单（/Users/a/项目/清单 (1).md）",
    "6. 已生成报告（最终）.pdf",
  ].join("\n");
  assert.deepEqual(
    files([message(text(md))]),
    [
      "子项目/docs/报告.md",
      "另一个项目/docs/报告.md",
      "docs/报告.md",
      "报告.md",
      "~/.app.json",
      "src/组件.tsx",
      "App.tsx",
      "/Users/a/项目/清单 (1).md",
      "报告（最终）.pdf",
    ].sort()
  );
  assert.equal(parseFilePathRef(".../data/config.json"), null);
  assert.equal(link("…/data/config.json"), null);
});
