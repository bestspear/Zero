import assert from "node:assert/strict";
import {
  chmodSync,
  mkdirSync,
  mkdtempSync,
  realpathSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { createRequire } from "node:module";
import { homedir, tmpdir } from "node:os";
import { join, relative } from "node:path";
import { after, test } from "node:test";
import { pathToFileURL } from "node:url";
import { build } from "esbuild";

const base = realpathSync(mkdtempSync(join(tmpdir(), "zero-preview-resolution-")));
const root = join(base, "项目 #1");
const outside = join(base, "other");
const outfile = join(base, "preview.cjs");
mkdirSync(root);
mkdirSync(outside);
after(() => rmSync(base, { recursive: true, force: true }));
await build({
  stdin: {
    contents: `
      export * from "./electron/filePreviewService";
      export {findWorkspaceFilesByName, searchWorkspaceFiles, findHistoryFiles} from "./electron/workspaceService";
      export {checkHistoryFiles} from "./src/store/historyReferences";
    `,
    resolveDir: process.cwd(),
  },
  bundle: true,
  platform: "node",
  outfile,
});
const {
  previewWorkspaceFile,
  resolvePreviewFilePath,
  checkWorkspaceFiles,
  findWorkspaceFilesByName,
  searchWorkspaceFiles,
  findHistoryFiles,
  checkHistoryFiles,
} = createRequire(import.meta.url)(outfile);

test("short chat paths use one project search, keep literal paths first and distinguish same-name choices", async () => {
  const work = join(base, "workspace");
  for (const dir of ["a/docs", "b", "node_modules", ".hidden"]) mkdirSync(join(work, dir), { recursive: true });
  for (const path of [
    "a/docs/记录.md", "b/记录.md", "b/code.ts", "literal.md", "a/literal.md", "a/input.txt",
    "a/removed.txt", "node_modules/code.ts", ".hidden/code.ts",
  ]) writeFileSync(join(work, path), "ok");
  const refs = ["记录.md", "docs/记录.md", "workspace/b/记录.md", "code.ts", "literal.md", "wrong/code.ts",
    "doc.md", "duplicate.md", "~/code.ts", "../code.ts", join(work, "code.ts")];
  const searches = [];
  const entries = await checkHistoryFiles(work, [...refs, "input.txt", "removed.txt"], new Set(refs), [
    { name: "doc.md", artifactId: "d" },
    { name: "duplicate.md", artifactId: "d1" }, { name: "duplicate.md", artifactId: "d2" },
  ], {
    checkFiles: checkWorkspaceFiles,
    findHistoryFiles: (dir, names) => { searches.push(names); return findHistoryFiles(dir, names); },
  });
  assert.equal(searches.length, 1);
  assert.deepEqual(entries.get("记录.md").choices.sort(), ["a/docs/记录.md", "b/记录.md"]);
  assert.equal(entries.get("docs/记录.md").resolvedPath, "a/docs/记录.md");
  assert.equal(entries.get("workspace/b/记录.md").resolvedPath, "b/记录.md");
  assert.equal(entries.get("code.ts").resolvedPath, "b/code.ts");
  assert.equal(entries.get("literal.md").absolutePath, join(work, "literal.md"));
  assert.equal(entries.get("doc.md").artifactId, "d");
  for (const name of ["duplicate.md", "wrong/code.ts", "../code.ts", join(work, "code.ts"), "input.txt", "removed.txt"]) {
    assert.equal(entries.get(name).status, "missing", name);
  }
});

test("session matches survive an unavailable project search without redirecting unreadable or deleted files", async () => {
  const paths = ["generated/result.md", "result.md", "blocked.txt", "generated/blocked.txt", "closed.md"];
  const calls = [];
  const rows = await checkHistoryFiles(root, paths, new Set(["result.md", "blocked.txt"]), [], {
    checkFiles: async (_, batch) => batch.map(path =>
      path.startsWith("generated/") ? { path, status: "ready", absolutePath: join(root, path) } :
        { path, status: path === "blocked.txt" ? "denied" : "missing" }),
    findHistoryFiles: async (_, names) => { calls.push(names); throw new Error("unavailable"); },
  });
  assert.deepEqual(calls, [["result.md"]]);
  assert.equal(rows.get("result.md").resolvedPath, "generated/result.md");
  assert.equal(rows.get("blocked.txt").status, "denied");
  assert.equal(rows.get("closed.md").status, "missing");
});

test("real local filenames with #, percent, spaces or location-like suffixes take precedence", async () => {
  writeFileSync(join(root, "data .txt"), "wrong");
  writeFileSync(join(root, "data"), "wrong");
  const names = ["data#1 文件.txt", "data%20.txt", "data#L45"];
  if (process.platform !== "win32") names.push("data:3", "data?version.txt");
  for (const name of names) {
    writeFileSync(join(root, name), name);
    const result = await previewWorkspaceFile(root, name);
    assert.equal(result.path, name);
    assert.equal(result.text, name);
    assert.equal(result.line, undefined);
    assert.equal((await previewWorkspaceFile(root, result.absolutePath)).text, name);
    assert.equal((await previewWorkspaceFile(root, pathToFileURL(result.absolutePath).href)).text, name);
  }
  await assert.rejects(previewWorkspaceFile(root, "data#missing.txt"), /ENOENT/);
  const positioned = await previewWorkspaceFile(root, '"data%20.txt:9"');
  assert.equal(positioned.text, "data%20.txt");
  assert.equal(positioned.line, 9);
});

test("file URLs, home, local quoted paths and line references resolve the intended file", async () => {
  const name = "记录 #1 & notes.txt";
  const target = join(root, name);
  writeFileSync(target, "matched");
  const url = pathToFileURL(target).href;
  const homePath = "~/" + relative(homedir(), target).split("\\").join("/");
  for (const input of [
    url + "?version=1#L8-L2",
    url.replace(/^file:\/\/\//, "file://localhost/") + "#L2-L8",
    url + ":2-8",
    "./" + encodeURIComponent(name) + ":2-8",
    '"' + name + '#L2-L8"',
    name + ":2-8",
    homePath + "#L2-L8",
  ]) {
    const result = await previewWorkspaceFile(root, input);
    assert.equal(result.absolutePath, target);
    assert.equal(result.text, "matched");
    assert.equal(result.line, 2);
    assert.equal(result.endLine, 8);
  }
  assert.equal((await resolvePreviewFilePath(root, name + ":4:9")).line, 4);
  const literal = join(root, "literal%20space.txt");
  writeFileSync(literal, "literal percent");
  assert.equal((await previewWorkspaceFile(root, pathToFileURL(literal).href)).text, "literal percent");
});

test("a missing workspace cannot redirect relative references to a different project", async () => {
  const lostRoot = join(base, "gone");
  const stillAvailable = join(outside, "notes.txt");
  writeFileSync(stillAvailable, "other project");
  await assert.rejects(previewWorkspaceFile(lostRoot, "notes.txt"), /EWORKSPACE/);
  const allowed = { allowOutsideRoot: true };
  const statuses = await checkWorkspaceFiles(lostRoot, ["notes.txt", stillAvailable], allowed);
  assert.deepEqual(
    statuses.map((item) => item.status),
    ["workspace", "ready"]
  );
  assert.equal((await previewWorkspaceFile(lostRoot, stillAvailable, allowed)).text, "other project");
  assert.equal(
    (await previewWorkspaceFile(lostRoot, '"' + stillAvailable + '"', allowed)).text,
    "other project"
  );
  const sameNameElsewhere = await checkWorkspaceFiles(root, ["notes.txt"], allowed);
  assert.equal(sameNameElsewhere[0].status, "missing");
});

test(
  "shell-escaped spaces and imported project separators resolve after a literal miss",
  { skip: process.platform === "win32" },
  async () => {
    const folder = join(root, "my docs");
    mkdirSync(folder);
    writeFileSync(join(folder, "report (1).txt"), "found");
    for (const path of ["my docs\\report (1).txt", "my\\ docs/report\\ \\(1\\).txt"]) {
      assert.equal((await previewWorkspaceFile(root, path)).text, "found");
    }
  }
);

test("batch checks report independent failures, preserve input order and never read directories as files", async () => {
  mkdirSync(join(root, "folder"));
  writeFileSync(join(root, "empty.txt"), "");
  const items = [
    "folder",
    "empty.txt",
    "./empty.txt",
    "not-there",
    "",
    "https://example.invalid/a.md",
    "x\0y",
  ];
  const statuses = await checkWorkspaceFiles(root, items);
  assert.deepEqual(
    statuses.map((x) => x.path),
    items
  );
  assert.deepEqual(
    statuses.map((x) => x.status),
    ["directory", "ready", "ready", "missing", "invalid", "invalid", "invalid"]
  );
  for (const item of statuses) {
    if (item.status === "ready") assert.equal(item.absolutePath, join(root, "empty.txt"));
    else assert.equal("absolutePath" in item, false);
  }
  await assert.rejects(previewWorkspaceFile(root, "folder"), /EISDIR/);
  await assert.rejects(previewWorkspaceFile(root, "file://server.example/some/path.txt"), /EINVAL/);
  assert.equal((await checkWorkspaceFiles(root, Array(90).fill("not-there"))).length, 64);
  assert.deepEqual(await checkWorkspaceFiles(root, null), []);
});

test("outside access is limited to configured directories and explicitly picked canonical files", async () => {
  const picked = join(outside, "picked.txt");
  const sibling = join(outside, "sibling.txt");
  writeFileSync(picked, "picked");
  writeFileSync(sibling, "unselected");
  const options = { selectedFiles: new Set([picked]) };
  const statuses = await checkWorkspaceFiles(root, [picked, sibling], options);
  assert.deepEqual(
    statuses.map((x) => x.status),
    ["ready", "outside"]
  );
  assert.equal((await previewWorkspaceFile(root, picked, options)).text, "picked");
  await assert.rejects(previewWorkspaceFile(root, sibling, options), /Access outside workspace root/);
  const extra = { allowedExtraDirs: [outside] };
  assert.equal((await previewWorkspaceFile(root, sibling, extra)).text, "unselected");
  assert.equal((await previewWorkspaceFile(root, sibling, { allowOutsideRoot: true })).text, "unselected");
});

test(
  "symlink loops, missing targets and redirected external links are not treated as ordinary files",
  {
    skip: process.platform === "win32",
  },
  async () => {
    const secret = join(outside, "target.txt");
    writeFileSync(secret, "private");
    symlinkSync("gone", join(root, "broken"));
    symlinkSync("loop", join(root, "loop"));
    symlinkSync(secret, join(root, "outside"));
    const statuses = await checkWorkspaceFiles(root, ["broken", "loop", "outside"]);
    assert.deepEqual(
      statuses.map((x) => x.status),
      ["broken", "broken", "outside"]
    );
    await assert.rejects(previewWorkspaceFile(root, "broken"), /EBROKENLINK/);
    await assert.rejects(previewWorkspaceFile(root, "outside"), /Access outside workspace root/);
  }
);

test(
  "unreadable files are distinguished from missing ones",
  {
    skip: process.platform === "win32" || process.getuid?.() === 0,
  },
  async () => {
    const file = join(root, "private.txt");
    writeFileSync(file, "private");
    chmodSync(file, 0);
    try {
      assert.equal((await checkWorkspaceFiles(root, [file]))[0].status, "denied");
      await assert.rejects(previewWorkspaceFile(root, file), /EACCES|EPERM/);
    } finally {
      chmodSync(file, 0o600);
    }
  }
);

test("missing-file suggestions match whole names, skip hidden build trees and never choose automatically", async () => {
  const name = "季度 报告.md";
  const workspace = join(base, "suggestions");
  const put = (dir, file = name) => {
    const folder = join(workspace, dir);
    mkdirSync(folder, { recursive: true });
    writeFileSync(join(folder, file), dir);
  };
  put("a");
  put("b");
  put(".git");
  put("node_modules");
  put("a/b/c/d/e/f/g/h");
  put("similar", "旧" + name);
  put("similar", name + ".backup");
  if (process.platform !== "win32") {
    mkdirSync(join(workspace, "alias"));
    const elsewhere = join(outside, "other.md");
    writeFileSync(elsewhere, "elsewhere");
    symlinkSync(elsewhere, join(workspace, "alias", name));
    symlinkSync(workspace, join(workspace, "loop"));
    if (process.getuid?.() !== 0) {
      put("forbidden");
      chmodSync(join(workspace, "forbidden", name), 0);
    }
  }
  await assert.rejects(previewWorkspaceFile(workspace, name), /ENOENT/);
  assert.deepEqual(await findWorkspaceFilesByName(workspace, name), ["a/" + name, "b/" + name]);
  assert.deepEqual(await findWorkspaceFilesByName(workspace, "./" + name), []);
  assert.deepEqual(await findWorkspaceFilesByName(workspace, "季度"), []);
  assert.equal((await searchWorkspaceFiles(workspace, "旧季度", 5))[0].path, "similar/旧" + name);
  for (let i = 0; i < 8; i++) put("candidate-" + i);
  assert.equal((await findWorkspaceFilesByName(workspace, name)).length, 6);
});
