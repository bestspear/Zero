import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { createRequire } from "node:module";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { after, test } from "node:test";
import zlib from "node:zlib";
import { build } from "esbuild";

const bundleDir = mkdtempSync(join(tmpdir(), "zero-file-preview-test-"));
const outfile = join(bundleDir, "preview.cjs");
const workspaceDir = mkdtempSync(join(tmpdir(), "zero-file-preview-ws-"));
const outsideDir = mkdtempSync(join(tmpdir(), "zero-file-preview-out-"));

after(() => {
  rmSync(bundleDir, { recursive: true, force: true });
  rmSync(workspaceDir, { recursive: true, force: true });
  rmSync(outsideDir, { recursive: true, force: true });
});

await build({
  stdin: {
    contents: `
      export * from "./electron/filePreviewService.ts";
      export * from "./src/utils/filePathDetector.ts";
      export * from "./src/store/sessionArtifacts.ts";
      export { upsertSidePaneTab } from "./src/store/useAppStore.ts";
    `,
    resolveDir: resolve("."),
  },
  bundle: true,
  platform: "node",
  outfile,
});

const {
  previewWorkspaceFile,
  stripPathLocation,
  parseCsvTable,
  extractImageDimensions,
  parseFilePathRef,
  splitTextWithFilePaths,
  formatCompactFileLabel,
  collectSessionArtifacts,
  upsertSidePaneTab,
} = createRequire(import.meta.url)(outfile);

/** Minimal valid ZIP builder (supports deflate method 8) for testing ZIP/DOCX/XLSX/PPTX */
function buildZip(files) {
  const localParts = [];
  const centralParts = [];
  let offset = 0;

  for (const { name, content, deflate = true } of files) {
    const nameBuf = Buffer.from(name, "utf8");
    const rawBuf = Buffer.isBuffer(content) ? content : Buffer.from(content, "utf8");
    const dataBuf = deflate ? zlib.deflateRawSync(rawBuf) : rawBuf;
    const method = deflate ? 8 : 0;

    const lh = Buffer.alloc(30);
    lh.writeUInt32LE(0x04034b50, 0);
    lh.writeUInt16LE(20, 4);
    lh.writeUInt16LE(0, 6);
    lh.writeUInt16LE(method, 8);
    lh.writeUInt16LE(0, 10);
    lh.writeUInt16LE(0, 12);
    lh.writeUInt32LE(0, 14); // crc ignored by preview reader
    lh.writeUInt32LE(dataBuf.length, 18);
    lh.writeUInt32LE(rawBuf.length, 22);
    lh.writeUInt16LE(nameBuf.length, 26);
    lh.writeUInt16LE(0, 28);
    localParts.push(lh, nameBuf, dataBuf);

    const cd = Buffer.alloc(46);
    cd.writeUInt32LE(0x02014b50, 0);
    cd.writeUInt16LE(20, 4);
    cd.writeUInt16LE(20, 6);
    cd.writeUInt16LE(0, 8);
    cd.writeUInt16LE(method, 10);
    cd.writeUInt16LE(0, 12);
    cd.writeUInt16LE(0, 14);
    cd.writeUInt32LE(0, 16);
    cd.writeUInt32LE(dataBuf.length, 20);
    cd.writeUInt32LE(rawBuf.length, 24);
    cd.writeUInt16LE(nameBuf.length, 28);
    cd.writeUInt16LE(0, 30);
    cd.writeUInt16LE(0, 32);
    cd.writeUInt16LE(0, 34);
    cd.writeUInt16LE(0, 36);
    cd.writeUInt32LE(0, 38);
    cd.writeUInt32LE(offset, 42);
    centralParts.push(cd, nameBuf);

    offset += lh.length + nameBuf.length + dataBuf.length;
  }

  const centralDirBuf = Buffer.concat(centralParts);
  const eocd = Buffer.alloc(22);
  eocd.writeUInt32LE(0x06054b50, 0);
  eocd.writeUInt16LE(0, 4);
  eocd.writeUInt16LE(0, 6);
  eocd.writeUInt16LE(files.length, 8);
  eocd.writeUInt16LE(files.length, 10);
  eocd.writeUInt32LE(centralDirBuf.length, 12);
  eocd.writeUInt32LE(offset, 16);
  eocd.writeUInt16LE(0, 20);

  return Buffer.concat([...localParts, centralDirBuf, eocd]);
}

/** Build a valid minimal PNG header with exact width/height */
function buildTinyPng(width, height) {
  const buf = Buffer.alloc(33);
  Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]).copy(buf, 0);
  buf.writeUInt32BE(13, 8);
  buf.write("IHDR", 12, "ascii");
  buf.writeUInt32BE(width, 16);
  buf.writeUInt32BE(height, 20);
  buf[24] = 8; // bit depth
  buf[25] = 6; // RGBA
  return buf;
}

// ============================================================================
// 1. Conversation File Path Detection Tests
// ============================================================================

test("parseFilePathRef recognizes POSIX, home, Windows, relative, file://, and line ranges", () => {
  const p1 = parseFilePathRef("/Users/alice/Desktop/screenshot.png");
  assert.ok(p1);
  assert.equal(p1.path, "/Users/alice/Desktop/screenshot.png");
  assert.equal(p1.category, "image");

  const p2 = parseFilePathRef("src/components/TopBar.tsx:42-88");
  assert.ok(p2);
  assert.equal(p2.path, "src/components/TopBar.tsx");
  assert.equal(p2.line, 42);
  assert.equal(p2.endLine, 88);
  assert.equal(p2.category, "code");

  const p3 = parseFilePathRef("file:///Users/alice/docs/report%20v2.pdf#L12");
  assert.ok(p3);
  assert.equal(p3.path, "/Users/alice/docs/report v2.pdf");
  assert.equal(p3.line, 12);
  assert.equal(p3.category, "pdf");

  const p4 = parseFilePathRef("~/Desktop/sales.xlsx");
  assert.ok(p4);
  assert.equal(p4.category, "spreadsheet");

  const p5 = parseFilePathRef("C:\\Users\\alice\\Desktop\\spec.docx");
  assert.ok(p5);
  assert.equal(p5.category, "document");

  const p6 = parseFilePathRef("./README.md");
  assert.ok(p6);
  assert.equal(p6.category, "markdown");
});

test("parseFilePathRef rejects URLs, emails, versions, and ambiguous JS/framework tokens", () => {
  assert.equal(parseFilePathRef("https://example.com/assets/logo.png"), null);
  assert.equal(parseFilePathRef("http://localhost:3000/app.tsx"), null);
  assert.equal(parseFilePathRef("mailto:test@example.com"), null);
  assert.equal(parseFilePathRef("alice@example.com"), null);
  assert.equal(parseFilePathRef("v1.2.3"), null);
  assert.equal(parseFilePathRef("console.log"), null);
  assert.equal(parseFilePathRef("Next.js"), null);
  assert.equal(parseFilePathRef("Vue.js"), null);
  assert.equal(parseFilePathRef("Node.js"), null);
  assert.equal(parseFilePathRef("res.json"), null);
  assert.equal(parseFilePathRef("process.env"), null);
  assert.equal(parseFilePathRef("UI/UX"), null);
  assert.equal(parseFilePathRef("2026/12/21"), null);
});

test("splitTextWithFilePaths detects paths in mixed Chinese/English prose while preserving URLs and punctuation", () => {
  const prose =
    "已生成架构图 /Users/alice/桌面/架构图.png，代码见 src/App.tsx:15-30 和 report.xlsx。参考 https://example.com/demo.png 与 console.log(123)。";
  const segs = splitTextWithFilePaths(prose);
  const files = segs.filter((s) => s.type === "file").map((s) => s.file);

  assert.equal(files.length, 3);
  assert.equal(files[0].path, "/Users/alice/桌面/架构图.png");
  assert.equal(files[0].category, "image");
  assert.equal(files[1].path, "src/App.tsx");
  assert.equal(files[1].line, 15);
  assert.equal(files[1].endLine, 30);
  assert.equal(files[2].path, "report.xlsx");
  assert.equal(files[2].category, "spreadsheet");

  // Reconstructed text still preserves URL and method call untouched
  const textOnly = segs
    .filter((s) => s.type === "text")
    .map((s) => s.value)
    .join("");
  assert.ok(textOnly.includes("https://example.com/demo.png"));
  assert.ok(textOnly.includes("console.log(123)"));
  assert.ok(textOnly.includes("，"));
  assert.ok(textOnly.includes("。"));

  assert.equal(
    formatCompactFileLabel({
      raw: "/Users/alice/work/src/App.tsx:10-20",
      path: "/Users/alice/work/src/App.tsx",
      line: 10,
      endLine: 20,
      extension: ".tsx",
      category: "code",
    }),
    "…/src/App.tsx:10-20"
  );

  // Also test CJK text glued directly before and after paths without spaces + dotted folders & multi-dot filenames
  const glued = splitTextWithFilePaths(
    "请查看src/App.tsx中的实现以及/Users/alice.smith/v1.0/架构图.png用于展示和./Dockerfile配置还有docs/app.config.ts文件"
  );
  const gluedFiles = glued.filter((s) => s.type === "file").map((s) => s.file.path);
  assert.deepEqual(gluedFiles, [
    "src/App.tsx",
    "/Users/alice.smith/v1.0/架构图.png",
    "./Dockerfile",
    "docs/app.config.ts",
  ]);
});

// ============================================================================
// 2. Backend Multi-Format File Parser Tests
// ============================================================================

test("previewWorkspaceFile parses PNG dimensions & SVG XML + base64", async () => {
  const pngPath = join(workspaceDir, "chart.png");
  writeFileSync(pngPath, buildTinyPng(1280, 720));

  const pngPreview = await previewWorkspaceFile(workspaceDir, "chart.png");
  assert.equal(pngPreview.kind, "image");
  assert.equal(pngPreview.mimeType, "image/png");
  assert.deepEqual(pngPreview.dimensions, { width: 1280, height: 720 });
  assert.ok(pngPreview.base64 && pngPreview.base64.length > 0);
  assert.deepEqual(extractImageDimensions(buildTinyPng(640, 480), ".png"), {
    width: 640,
    height: 480,
  });

  const svgPath = join(workspaceDir, "logo.svg");
  writeFileSync(svgPath, '<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 240 120"><circle r="10"/></svg>');
  const svgPreview = await previewWorkspaceFile(workspaceDir, "./logo.svg");
  assert.equal(svgPreview.kind, "svg");
  assert.deepEqual(svgPreview.dimensions, { width: 240, height: 120 });
  assert.ok(svgPreview.text?.includes("<svg"));
  assert.ok(svgPreview.base64);
});

test("previewWorkspaceFile parses RFC-4180 CSV with quoted commas/newlines, JSON, and JSONL", async () => {
  const csvContent = '\uFEFFName,Notes,Amount\n"Alice, Jr.","Line 1\nLine 2",120.5\n"Bob ""B""",OK,42\n';
  writeFileSync(join(workspaceDir, "data.csv"), csvContent, "utf8");

  const csvPreview = await previewWorkspaceFile(workspaceDir, "data.csv");
  assert.equal(csvPreview.kind, "csv");
  assert.deepEqual(csvPreview.table.headers, ["Name", "Notes", "Amount"]);
  assert.equal(csvPreview.table.totalRows, 2);
  assert.equal(csvPreview.table.rows[0][0], "Alice, Jr.");
  assert.equal(csvPreview.table.rows[0][1], "Line 1\nLine 2");
  assert.equal(csvPreview.table.rows[1][0], 'Bob "B"');

  // Also test semicolon-delimited CSV detection
  const semi = parseCsvTable("a;b;c\n1;2;3\n", ".csv");
  assert.equal(semi.delimiter, ";");
  assert.deepEqual(semi.headers, ["a", "b", "c"]);

  writeFileSync(join(workspaceDir, "config.json"), JSON.stringify({ ok: true, count: 3 }), "utf8");
  const jsonPreview = await previewWorkspaceFile(workspaceDir, "config.json");
  assert.equal(jsonPreview.kind, "json");
  assert.deepEqual(jsonPreview.parsedJson, { ok: true, count: 3 });

  writeFileSync(join(workspaceDir, "events.jsonl"), '{"id":1}\n{"id":2}\nnot-json\n', "utf8");
  const jsonlPreview = await previewWorkspaceFile(workspaceDir, "events.jsonl");
  assert.equal(jsonlPreview.kind, "jsonl");
  assert.equal(jsonlPreview.jsonlRows.length, 3);
  assert.deepEqual(jsonlPreview.jsonlRows[0], { id: 1 });
  assert.deepEqual(jsonlPreview.jsonlRows[2], { _raw: "not-json" });
});

test("previewWorkspaceFile natively parses real DOCX, XLSX, PPTX, and ZIP archives", async () => {
  // 1. DOCX
  const docxBuf = buildZip([
    {
      name: "word/document.xml",
      content: `<?xml version="1.0" encoding="UTF-8"?>
        <w:document xmlns:w="http://schemas.openxmlformats.org/wordprocessingml/2006/main">
          <w:body>
            <w:p><w:pPr><w:pStyle w:val="Heading1"/></w:pPr><w:r><w:t>季度总结 &amp; 规划</w:t></w:r></w:p>
            <w:p><w:r><w:t>核心指标达成 120%。</w:t></w:r></w:p>
            <w:tbl>
              <w:tr><w:tc><w:p><w:r><w:t>模块</w:t></w:r></w:p></w:tc><w:tc><w:p><w:r><w:t>状态</w:t></w:r></w:p></w:tc></w:tr>
              <w:tr><w:tc><w:p><w:r><w:t>预览器</w:t></w:r></w:p></w:tc><w:tc><w:p><w:r><w:t>完成</w:t></w:r></w:p></w:tc></w:tr>
            </w:tbl>
          </w:body>
        </w:document>`,
    },
  ]);
  writeFileSync(join(workspaceDir, "report.docx"), docxBuf);
  const docxPreview = await previewWorkspaceFile(workspaceDir, "report.docx");
  assert.equal(docxPreview.kind, "docx");
  assert.equal(docxPreview.docBlocks.length, 3);
  assert.equal(docxPreview.docBlocks[0].type, "heading");
  assert.equal(docxPreview.docBlocks[0].text, "季度总结 & 规划");
  assert.equal(docxPreview.docBlocks[1].text, "核心指标达成 120%。");
  assert.equal(docxPreview.docBlocks[2].type, "table");
  assert.deepEqual(docxPreview.docBlocks[2].rows[1], ["预览器", "完成"]);

  // 2. XLSX (with sharedStrings + sparse columns + multiple sheets)
  const xlsxBuf = buildZip([
    {
      name: "xl/sharedStrings.xml",
      content: `<sst><si><t>Product</t></si><si><t>Price</t></si><si><t>Zero Pro</t></si></sst>`,
    },
    {
      name: "xl/workbook.xml",
      content: `<workbook><sheets><sheet name="Sales" sheetId="1" r:id="rId1"/></sheets></workbook>`,
    },
    {
      name: "xl/_rels/workbook.xml.rels",
      content: `<Relationships><Relationship Id="rId1" Target="worksheets/sheet1.xml"/></Relationships>`,
    },
    {
      name: "xl/worksheets/sheet1.xml",
      content: `<worksheet><sheetData>
        <row r="1"><c r="A1" t="s"><v>0</v></c><c r="C1" t="s"><v>1</v></c></row>
        <row r="2"><c r="A2" t="s"><v>2</v></c><c r="B2" t="b"><v>1</v></c><c r="C2"><v>99</v></c></row>
      </sheetData></worksheet>`,
    },
  ]);
  writeFileSync(join(workspaceDir, "sheet.xlsx"), xlsxBuf);
  const xlsxPreview = await previewWorkspaceFile(workspaceDir, "sheet.xlsx");
  assert.equal(xlsxPreview.kind, "xlsx");
  assert.equal(xlsxPreview.sheets.length, 1);
  assert.equal(xlsxPreview.sheets[0].name, "Sales");
  assert.deepEqual(xlsxPreview.sheets[0].rows[0], ["Product", "", "Price"]);
  assert.deepEqual(xlsxPreview.sheets[0].rows[1], ["Zero Pro", "TRUE", "99"]);

  // 3. PPTX
  const pptxBuf = buildZip([
    {
      name: "ppt/slides/slide1.xml",
      content: `<p:sld><a:p><a:r><a:t>Zero Architecture</a:t></a:r></a:p><a:p><a:r><a:t>Tail-Anchored Context</a:t></a:r></a:p></p:sld>`,
    },
    {
      name: "ppt/slides/slide2.xml",
      content: `<p:sld><a:p><a:r><a:t>Slide Two</a:t></a:r></a:p></p:sld>`,
    },
  ]);
  writeFileSync(join(workspaceDir, "deck.pptx"), pptxBuf);
  const pptxPreview = await previewWorkspaceFile(workspaceDir, "deck.pptx");
  assert.equal(pptxPreview.kind, "pptx");
  assert.equal(pptxPreview.slides.length, 2);
  assert.deepEqual(pptxPreview.slides[0].texts, ["Zero Architecture", "Tail-Anchored Context"]);
  assert.deepEqual(pptxPreview.slides[1].texts, ["Slide Two"]);

  // 4. ZIP archive listing
  const zipBuf = buildZip([
    { name: "docs/readme.txt", content: "hello world" },
    { name: "bin/app.dat", content: Buffer.from([1, 2, 3, 4]), deflate: false },
  ]);
  writeFileSync(join(workspaceDir, "bundle.zip"), zipBuf);
  const zipPreview = await previewWorkspaceFile(workspaceDir, "bundle.zip");
  assert.equal(zipPreview.kind, "archive");
  assert.equal(zipPreview.archiveEntries.length, 2);
  assert.equal(zipPreview.archiveEntries[0].name, "docs/readme.txt");
  assert.equal(zipPreview.archiveEntries[0].uncompressedSize, 11);
});

test("previewWorkspaceFile handles code line ranges, PDF base64, binary hex dump, and outside-root security", async () => {
  mkdirSync(join(workspaceDir, "src"), { recursive: true });
  writeFileSync(join(workspaceDir, "src/index.ts"), "const a = 1;\nconst b = 2;\nconst c = 3;\n");

  const codePreview = await previewWorkspaceFile(workspaceDir, "src/index.ts:2-3");
  assert.equal(codePreview.kind, "code");
  assert.equal(codePreview.language, "typescript");
  assert.equal(codePreview.line, 2);
  assert.equal(codePreview.endLine, 3);
  assert.equal(codePreview.lineCount, 4);

  // PDF
  writeFileSync(join(workspaceDir, "doc.pdf"), Buffer.from("%PDF-1.4\n1 0 obj\n<<>>\nendobj\n"));
  const pdfPreview = await previewWorkspaceFile(workspaceDir, "doc.pdf");
  assert.equal(pdfPreview.kind, "pdf");
  assert.equal(pdfPreview.mimeType, "application/pdf");
  assert.ok(pdfPreview.base64);

  // Unknown binary -> hex dump fallback
  writeFileSync(join(workspaceDir, "raw.bin"), Buffer.from([0x00, 0x01, 0x41, 0x42, 0xff, 0x00]));
  const binPreview = await previewWorkspaceFile(workspaceDir, "raw.bin");
  assert.equal(binPreview.kind, "binary");
  assert.ok(binPreview.hexPreview?.includes("00 01 41 42 ff 00"));
  assert.ok(binPreview.hexPreview?.includes("|..AB..|"));

  // Outside workspace root policy
  const outsideFile = join(outsideDir, "secret.txt");
  writeFileSync(outsideFile, "outside content");
  await assert.rejects(
    () => previewWorkspaceFile(workspaceDir, outsideFile, { allowOutsideRoot: false }),
    /Access outside workspace root/
  );
  const allowedOutside = await previewWorkspaceFile(workspaceDir, outsideFile, {
    allowOutsideRoot: true,
  });
  assert.equal(allowedOutside.kind, "text");
  assert.equal(allowedOutside.text, "outside content");

  // stripPathLocation
  const loc = stripPathLocation("file:///tmp/a%20b.ts#L5-L12");
  assert.equal(loc.cleanPath, "/tmp/a b.ts");
  assert.equal(loc.line, 5);
  assert.equal(loc.endLine, 12);
});

test("collectSessionArtifacts aggregates & deduplicates docs, fs writes, screenshots, subagent outputs, and prose deliverables", () => {
  const conv = {
    id: "conv-1",
    projectId: "proj-1",
    title: "Audit Session",
    workspacePath: "/work/demo",
    pinned: false,
    createdAt: 1000,
    updatedAt: 5000,
    status: "idle",
    messages: [
      {
        id: "m1",
        role: "assistant",
        status: "done",
        createdAt: 2000,
        blocks: [
          {
            kind: "tool_call",
            id: "t1",
            name: "fs",
            category: "edit",
            summary: "写入报告",
            status: "success",
            input: { action: "write", path: "reports/summary.md" },
            diff: { filePath: "reports/summary.md", additions: 42, deletions: 0, patch: "" },
          },
          {
            kind: "tool_call",
            id: "t2",
            name: "computer",
            category: "terminal",
            summary: "截取桌面屏幕",
            status: "success",
            input: { action: "screenshot" },
            output: JSON.stringify({ path: "/tmp/zero-screen-123.png", bytes: 4096 }),
          },
          {
            kind: "text",
            id: "txt1",
            // Duplicate reference to /work/demo/reports/summary.md + new chart.png + ignored fenced code block
            content:
              "已生成 [总结报告](file:///work/demo/reports/summary.md) 与图表 `output/chart.png`。\n```ts\nconst fake = 'ignored/inside/fence.ts';\n```",
          },
        ],
      },
    ],
  };

  const subagentsById = {
    "sub-1": {
      id: "sub-1",
      parentConversationId: "conv-1",
      title: "Excel Generator",
      task: "Generate table",
      status: "completed",
      startedAt: 2500,
      updatedAt: 3500,
      messages: [
        {
          id: "sm1",
          role: "assistant",
          status: "done",
          createdAt: 3200,
          blocks: [
            {
              kind: "text",
              id: "st1",
              content: "子任务已完成，输出文件为 `exports/metrics.xlsx`。",
            },
          ],
        },
      ],
    },
    "sub-other": {
      id: "sub-other",
      parentConversationId: "conv-other",
      title: "Unrelated",
      task: "Other",
      status: "completed",
      startedAt: 4000,
      updatedAt: 4100,
      messages: [
        {
          id: "sm2",
          role: "assistant",
          status: "done",
          createdAt: 4100,
          blocks: [{ kind: "text", id: "st2", content: "输出 `secret/other.pdf`" }],
        },
      ],
    },
  };

  const artifacts = {
    "art-1": {
      id: "art-1",
      conversationId: "conv-1",
      title: "Architecture Plan",
      kind: "plan",
      content: "# Plan",
      updatedAt: 4500,
    },
    "art-other": {
      id: "art-other",
      conversationId: "conv-other",
      title: "Other Plan",
      kind: "plan",
      content: "# Other",
      updatedAt: 4600,
    },
  };

  const items = collectSessionArtifacts({
    conversation: conv,
    diffs: [{ filePath: "reports/summary.md", additions: 42, deletions: 0, patch: "" }],
    subagentsById,
    artifacts,
    workspacePath: "/work/demo",
  });

  // Should contain 5 deduplicated items for conv-1 only (no conv-other leaks, no fenced code block leak, no duplicate summary.md)
  const pathsOrNames = items.map((i) => i.filePath || i.name);
  assert.equal(items.length, 5);
  assert.ok(pathsOrNames.includes("Architecture Plan"));
  assert.ok(pathsOrNames.includes("reports/summary.md"));
  assert.ok(pathsOrNames.includes("/tmp/zero-screen-123.png"));
  assert.ok(pathsOrNames.includes("output/chart.png"));
  assert.ok(pathsOrNames.includes("exports/metrics.xlsx"));
  assert.ok(!pathsOrNames.includes("ignored/inside/fence.ts"));
  assert.ok(!pathsOrNames.includes("secret/other.pdf"));
  assert.ok(!pathsOrNames.includes("Other Plan"));

  // reports/summary.md should keep high-priority source "created" + diff stats despite also being mentioned in prose
  const summaryItem = items.find((i) => i.filePath === "reports/summary.md");
  assert.equal(summaryItem.source, "created");
  assert.equal(summaryItem.additions, 42);

  // subagent artifact keeps sourceLabel attribution
  const subItem = items.find((i) => i.filePath === "exports/metrics.xlsx");
  assert.equal(subItem.sourceLabel, "Excel Generator");
  assert.equal(subItem.category, "spreadsheet");
});

test("upsertSidePaneTab manages independent preview tabs in Right SidePane (dedupe, multi-tab, persistent preview index, cap)", () => {
  // 1. Opening empty preview from launcher replaces launcher tab and widens narrow side pane
  const launcherTab = { id: "tab-launch", kind: "launcher" };
  const s1 = upsertSidePaneTab([launcherTab], launcherTab.id, 400, "preview");
  assert.equal(s1.sidePaneOpen, true);
  assert.equal(s1.sidePaneTab, "preview");
  assert.equal(s1.sidePaneWidth, 520);
  assert.equal(s1.sidePaneTabs.length, 1);
  assert.equal(s1.sidePaneTabs[0].kind, "preview");
  assert.equal(s1.sidePaneTabs[0].previewTarget, undefined);

  // 2. Opening a file keeps the preview index available for the next selection
  const s2 = upsertSidePaneTab(s1.sidePaneTabs, s1.activeSidePaneTabId, s1.sidePaneWidth, "preview", {
    previewTarget: { path: "docs/report.md", line: 12 },
  });
  assert.equal(s2.sidePaneTabs.length, 2);
  assert.equal(s2.sidePaneTabs[0].id, s1.sidePaneTabs[0].id);
  assert.equal(s2.sidePaneTabs[1].title, "report.md");
  assert.equal(s2.sidePaneTabs[1].previewTarget.line, 12);

  // 3. Opening a second distinct file creates a SECOND independent preview tab
  const s3 = upsertSidePaneTab(s2.sidePaneTabs, s2.activeSidePaneTabId, s2.sidePaneWidth, "preview", {
    previewTarget: { path: "assets/diagram.png" },
  });
  assert.equal(s3.sidePaneTabs.length, 3);
  assert.equal(s3.sidePaneTabs[2].title, "diagram.png");
  assert.equal(s3.activeSidePaneTabId, s3.sidePaneTabs[2].id);

  // 4. Re-opening docs/report.md with a new line range focuses existing tab instead of duplicating
  const s4 = upsertSidePaneTab(s3.sidePaneTabs, s3.activeSidePaneTabId, s3.sidePaneWidth, "preview", {
    previewTarget: { path: "docs/report.md", line: 45, endLine: 60 },
  });
  assert.equal(s4.sidePaneTabs.length, 3);
  assert.equal(s4.activeSidePaneTabId, s2.sidePaneTabs[1].id);
  assert.equal(s4.sidePaneTabs[1].previewTarget.line, 45);
  assert.equal(s4.sidePaneTabs[1].previewTarget.endLine, 60);

  // 5. Opening >10 preview tabs caps preview tabs at 10 while keeping non-preview tabs intact
  let state = {
    sidePaneTabs: [{ id: "tab-files", kind: "files" }, ...s4.sidePaneTabs],
    activeSidePaneTabId: s4.activeSidePaneTabId,
    sidePaneWidth: s4.sidePaneWidth,
  };
  for (let i = 1; i <= 12; i++) {
    state = upsertSidePaneTab(state.sidePaneTabs, state.activeSidePaneTabId, state.sidePaneWidth, "preview", {
      previewTarget: { path: `src/file-${i}.ts` },
    });
  }
  const previewCount = state.sidePaneTabs.filter((t) => t.kind === "preview" && t.previewTarget).length;
  assert.equal(previewCount, 10);
  assert.ok(state.sidePaneTabs.some(t => t.id === s1.activeSidePaneTabId && !t.previewTarget));
  assert.ok(state.sidePaneTabs.some((t) => t.id === "tab-files"), "non-preview tabs must never be evicted");
});

test("preview tabs resolve relative paths against the original project, even with duplicate names", () => {
  const open = (state, workspacePath, path) =>
    upsertSidePaneTab(state.sidePaneTabs, state.activeSidePaneTabId, 550, "preview", {
      previewTarget: {path, workspacePath},
    });
  const a = open({ sidePaneTabs: [], activeSidePaneTabId: null }, "/project-a", "docs/report.md");
  const b = open(a, "/project-b", "docs/report.md");
  assert.equal(b.sidePaneTabs.length, 2);
  const c = open(b, "/project-a", "./docs/report.md");
  assert.equal(c.activeSidePaneTabId, a.activeSidePaneTabId);
  assert.equal(open(c, "/project-a", "/project-a/docs/report.md").sidePaneTabs.length, 2);
  assert.equal(open(c, "/project-a", "file:///project-a/docs/report.md").activeSidePaneTabId, a.activeSidePaneTabId);
  const outside = open(c, "/project-b", "/project-a/docs/report.md");
  assert.equal(outside.sidePaneTabs.length, 3);
  assert.equal(outside.sidePaneTabs[0].previewTarget.workspacePath, "/project-a");
  assert.equal(outside.sidePaneTabs.at(-1).returnTabId, c.activeSidePaneTabId);
  const home = upsertSidePaneTab(c.sidePaneTabs, c.activeSidePaneTabId, 550, "preview");
  assert.equal(home.sidePaneTabs.length, 3);
  assert.ok(!home.sidePaneTabs.at(-1).previewTarget);
});
