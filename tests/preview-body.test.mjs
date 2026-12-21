import assert from "node:assert/strict";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { createRequire } from "node:module";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { after, test } from "node:test";
import { build } from "esbuild";

const root = mkdtempSync(join(tmpdir(), "zero-preview-body-"));
after(() => rmSync(root, { recursive: true, force: true }));
const outfile = join(root, "preview.cjs");
await build({
  stdin: {
    resolveDir: process.cwd(),
    contents: `
      import { createElement } from "react";
      import { renderToStaticMarkup } from "react-dom/server";
      import { FilePreviewBody } from "./src/components/FilePreviewBody";
      export { previewWorkspaceFile } from "./electron/filePreviewService";
      export function render(payload, isZh = true) {
        return renderToStaticMarkup(createElement(FilePreviewBody, { payload, isZh, workspaceRoot: "." }));
      }
    `,
  },
  platform: "node",
  bundle: true,
  define: { "process.env.NODE_ENV": '"production"' },
  outfile,
});
const { render, previewWorkspaceFile } = createRequire(import.meta.url)(outfile);

async function read(name, content) {
  writeFileSync(join(root, name), content);
  return previewWorkspaceFile(root, name);
}

test("zero-byte files display an empty state before any preview renderer runs", async () => {
  for (const ext of ["txt", "json", "pdf", "png", "xlsx", "mp3", "md", "html", "bin"]) {
    const payload = await read("zero." + ext, "");
    const html = render(payload);
    assert.match(html, /空文件（0 字节）/);
    assert.doesNotMatch(html, /<(?:iframe|img|audio|video|table)\b/);
    assert.match(render(payload, false), /This file is empty/);
  }
});

test("blank text, empty JSONL and missing media bytes have explicit fallback states", async () => {
  for (const ext of ["md", "jsonl", "txt", "html"]) {
    const payload = await read("blank." + ext, "  \r\n ");
    assert.match(render(payload), /没有可显示的文本/);
  }
  for (const ext of ["svg", "jpg", "pdf", "wav", "mp4"]) {
    const payload = await read("lost." + ext, "broken");
    const html = render({ ...payload, base64: undefined });
    assert.match(html, /无法显示图片|无法预览 PDF|无法播放/);
    assert.match(html, /用系统默认应用打开/);
    assert.match(html, /打开所在文件夹/);
    if (ext === "svg") assert.match(html, /SVG XML/);
  }
});

test("malformed documents retain diagnostic context and a way to open the original", async () => {
  for (const ext of ["docx", "pptx", "xlsx", "zip"]) {
    const payload = await read("corrupt." + ext, "not a valid archive");
    assert.ok(payload.parseError);
    const html = render(payload);
    assert.match(html, /文件头十六进制预览/);
    assert.match(html, /用系统默认应用打开/);
  }
  const invalidJson = await read("invalid.json", "{bad}");
  assert.match(render(invalidJson), /解析提示/);
  assert.match(render(invalidJson), /\{bad\}/);
  const validJson = await read("valid.json", "null");
  assert.match(render(validJson), />null</);
});

test("empty archives and oversized files keep their own explanation", async () => {
  const original = await read("archive.zip", "placeholder");
  assert.match(render({ ...original, archiveEntries: [], parseError: undefined }), /压缩包为空/);
  assert.match(render({ ...original, oversizedReason: "file too large" }), /file too large/);
});

test("historical line references select raw source and report stale ranges without hiding content", async () => {
  const html = await read("changed.html", "<h1>Hello</h1>\ncurrent content");
  const stale = render({ ...html, line: 17 });
  assert.match(stale, /引用的行号超出了当前预览范围/);
  assert.match(stale, /current content/);
  assert.doesNotMatch(stale, /<iframe/);
  const valid = render({ ...html, line: 2 });
  assert.match(valid, /bg-amber-500\/18/);
  assert.doesNotMatch(valid, /引用的行号超出了当前预览范围/);
});

test("dense text and wide CSV files avoid unbounded table rendering", async () => {
  const log = await read("dense.txt", "line\n".repeat(12000) + "target\nend");
  const text = render({ ...log, line: 12001 });
  assert.match(text, /<mark[^>]*>target<\/mark>/);
  assert.doesNotMatch(text, /<tr/);
  assert.match(text, /end/);
  const csv = await read("wide.csv", "column,".repeat(110) + "\nrow".repeat(500));
  const preview = render(csv);
  assert.match(preview, /已切换为原始文本/);
  assert.doesNotMatch(preview, /<th\b/);
  assert.match(preview, /column,/);
});
