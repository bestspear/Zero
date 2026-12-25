import fs from "node:fs";
import fsp from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { StringDecoder } from "node:string_decoder";

const IGNORED_NAMES = new Set([
  ".git",
  "node_modules",
  "target",
  "dist",
  "dist-ssr",
  "dist-electron",
  ".next",
  ".turbo",
  ".DS_Store",
  "__pycache__",
  ".venv",
]);

const MAX_READ_BYTES = 512 * 1024;
const MAX_SEARCH_DEPTH = 6;
const MAX_SEARCH_SCANNED = 3500;

export interface WorkspaceInfo {
  path: string;
  name: string;
}

export interface FileEntry {
  name: string;
  path: string;
  isDir: boolean;
  size: number;
  extension?: string | null;
}

export interface FileContent {
  path: string;
  content: string;
  truncated: boolean;
  isBinary: boolean;
  size: number;
  lineCount: number;
}

function expandHomePath(p: string): string {
  if (p === "~") return os.homedir();
  if (p.startsWith("~/")) return path.join(os.homedir(), p.slice(2));
  return p;
}

export async function resolveWithin(
  root: string,
  relPath?: string | null,
  allowOutsideRoot = false
): Promise<{ rootCanon: string; targetCanon: string }> {
  const expandedRoot = expandHomePath(root.trim());
  const rootCanon = await fsp.realpath(expandedRoot);
  const trimmed = relPath ? expandHomePath(relPath.trim()) : "";
  let candidate: string;
  if (!trimmed || trimmed === "." || trimmed === "./") {
    candidate = rootCanon;
  } else if (path.isAbsolute(trimmed)) {
    candidate = path.resolve(trimmed);
  } else {
    candidate = path.resolve(rootCanon, trimmed);
  }
  const targetCanon = await fsp.realpath(candidate);

  if (!allowOutsideRoot) {
    const normalizedRoot = rootCanon.endsWith(path.sep) ? rootCanon : rootCanon + path.sep;
    if (targetCanon !== rootCanon && !targetCanon.startsWith(normalizedRoot)) {
      throw new Error("Access outside workspace root is not permitted");
    }
  }
  return { rootCanon, targetCanon };
}

function isInsideRoot(rootCanon: string, target: string): boolean {
  const normalizedRoot = rootCanon.endsWith(path.sep) ? rootCanon : rootCanon + path.sep;
  return target === rootCanon || target.startsWith(normalizedRoot);
}

function toRelPosix(root: string, full: string): string {
  return path.relative(root, full).split(path.sep).join("/");
}

export function getDefaultWorkspace(): WorkspaceInfo {
  const cwd = process.cwd();
  const isUnsafeRoot =
    !cwd ||
    cwd === path.parse(cwd).root ||
    /\.app[\\/]Contents([\\/]|$)/i.test(cwd) ||
    /[\\/]Programs[\\/]Zero([\\/]|$)/i.test(cwd);

  let usableCwd = !isUnsafeRoot;
  if (usableCwd) {
    try {
      fs.accessSync(cwd, fs.constants.W_OK);
    } catch {
      usableCwd = false;
    }
  }

  if (usableCwd) {
    return {
      path: cwd,
      name: path.basename(cwd) || "workspace",
    };
  }

  const fallbackDir = path.join(os.homedir(), "zero-workspace");
  try {
    fs.mkdirSync(fallbackDir, { recursive: true });
    return {
      path: fallbackDir,
      name: path.basename(fallbackDir) || "zero-workspace",
    };
  } catch {
    const home = os.homedir();
    return {
      path: home,
      name: path.basename(home) || "workspace",
    };
  }
}

/** Resolve the same absolute folder for the file tree, Agent tools and future launches. */
export async function resolveProjectFolder(raw: string): Promise<WorkspaceInfo> {
  const folder = expandHomePath(raw.trim());
  if (!path.isAbsolute(folder)) throw new Error("INVALID_PROJECT_PATH");
  const canonical = await fsp.realpath(folder);
  if (canonical === path.parse(canonical).root || /\.app[\\/]Contents([\\/]|$)/i.test(canonical)) {
    throw new Error("INVALID_PROJECT_PATH");
  }
  if (!(await fsp.stat(canonical)).isDirectory()) throw new Error("ENOTDIR");
  await fsp.access(canonical, fs.constants.R_OK | fs.constants.X_OK);
  return { path: canonical, name: path.basename(canonical) };
}

export async function listWorkspaceDir(
  root: string,
  relPath?: string | null,
  allowOutsideRoot = false
): Promise<FileEntry[]> {
  const { rootCanon, targetCanon } = await resolveWithin(root, relPath, allowOutsideRoot);
  const stat = await fsp.stat(targetCanon);
  if (!stat.isDirectory()) {
    throw new Error(`Not a directory: ${targetCanon}`);
  }

  const dirents = await fsp.readdir(targetCanon, { withFileTypes: true });
  const entries: FileEntry[] = [];

  for (const dirent of dirents) {
    if (IGNORED_NAMES.has(dirent.name)) continue;
    const full = path.join(targetCanon, dirent.name);
    let size = 0;
    let isDir = dirent.isDirectory();

    try {
      if (!allowOutsideRoot && dirent.isSymbolicLink()) {
        const real = await fsp.realpath(full);
        if (!isInsideRoot(rootCanon, real)) continue;
      }
      const s = await fsp.stat(full);
      if (!s.isDirectory() && !s.isFile()) continue;
      isDir = s.isDirectory();
      size = isDir ? 0 : s.size;
    } catch {
      continue;
    }

    const ext = isDir
      ? null
      : path.extname(dirent.name).replace(/^\./, "").toLowerCase() || null;

    entries.push({
      name: dirent.name,
      path: allowOutsideRoot && !isInsideRoot(rootCanon, full) ? full : toRelPosix(rootCanon, full),
      isDir,
      size,
      extension: ext,
    });
  }

  entries.sort((a, b) => {
    if (a.isDir !== b.isDir) return a.isDir ? -1 : 1;
    return a.name.toLowerCase().localeCompare(b.name.toLowerCase());
  });

  return entries;
}

export async function readWorkspaceFile(
  root: string,
  relPath: string,
  allowOutsideRoot = false
): Promise<FileContent> {
  const { rootCanon, targetCanon } = await resolveWithin(root, relPath, allowOutsideRoot);
  const stat = await fsp.stat(targetCanon);
  if (!stat.isFile()) {
    throw new Error(`Not a file: ${relPath}`);
  }

  const readLen = Math.min(stat.size, MAX_READ_BYTES);
  const buf = Buffer.allocUnsafe(readLen);
  let bytesRead = 0;
  if (readLen > 0) {
    const fh = await fsp.open(targetCanon, "r");
    try {
      while (bytesRead < readLen) {
        const res = await fh.read(buf, bytesRead, readLen - bytesRead, bytesRead);
        if (res.bytesRead === 0) break;
        bytesRead += res.bytesRead;
      }
    } finally {
      await fh.close();
    }
  }
  const slice = buf.subarray(0, bytesRead);
  const sampleLen = Math.min(slice.length, 8192);
  let isBinary = false;
  for (let i = 0; i < sampleLen; i++) {
    if (slice[i] === 0) {
      isBinary = true;
      break;
    }
  }

  const normalizedRel =
    allowOutsideRoot && !isInsideRoot(rootCanon, targetCanon)
      ? targetCanon
      : toRelPosix(rootCanon, targetCanon);
  if (isBinary) {
    return {
      path: normalizedRel,
      content: "",
      truncated: false,
      isBinary: true,
      size: stat.size,
      lineCount: 0,
    };
  }

  const truncated = stat.size > MAX_READ_BYTES;
  // Use StringDecoder without final flush when truncated so a split trailing UTF-8 sequence doesn't emit U+FFFD
  const decoder = new StringDecoder("utf8");
  const content = truncated ? decoder.write(slice) : decoder.write(slice) + decoder.end();
  const lineCount = content.length === 0 ? 0 : content.split(/\r?\n/).length;

  return {
    path: normalizedRel,
    content,
    truncated,
    isBinary: false,
    size: stat.size,
    lineCount,
  };
}

export async function searchWorkspaceFiles(
  root: string,
  query: string,
  limit = 25,
  exactName: boolean | ReadonlySet<string> = false
): Promise<FileEntry[]> {
  const { rootCanon } = await resolveWithin(root, null);
  const maxResults = Math.min(100, Math.max(1, limit));
  const q = exactName ? query.normalize("NFC") : query.trim().toLowerCase();
  const historyNames = typeof exactName === "boolean" ? undefined : exactName;
  if (historyNames && (rootCanon === path.parse(rootCanon).root || rootCanon === os.homedir())) return [];
  const maxDepth = exactName ? 7 : MAX_SEARCH_DEPTH;
  const maxScanned = exactName ? 30_000 : MAX_SEARCH_SCANNED;
  const results: FileEntry[] = [];
  let scanned = 0;

  const visitedDirs = new Set<string>([rootCanon]);

  const walk = async (dir: string, depth: number): Promise<void> => {
    if (depth > maxDepth || scanned >= maxScanned || results.length >= maxResults) {
      return;
    }
    let dirents: import("node:fs").Dirent[];
    try {
      dirents = await fsp.readdir(dir, { withFileTypes: true });
    } catch {
      return;
    }

    const subdirs: string[] = [];
    for (const dirent of dirents) {
      if (scanned >= maxScanned || results.length >= maxResults) break;
      if (IGNORED_NAMES.has(dirent.name)) continue;
      if (historyNames && (dirent.name.startsWith(".") || dirent.isSymbolicLink())) continue;
      scanned += 1;

      const full = path.join(dir, dirent.name);
      if (dirent.isDirectory()) {
        // Walk each real directory at most once, even when a symlink in the
        // ordinary search points at a sibling directory.
        if (!visitedDirs.has(full)) {
          visitedDirs.add(full);
          subdirs.push(full);
        }
        continue;
      }
      if (!dirent.isFile() && !dirent.isSymbolicLink()) continue;
      if (exactName) {
        const name = dirent.name.normalize("NFC");
        if (historyNames ? !historyNames.has(name) : name !== q) continue;
      }

      const rel = toRelPosix(rootCanon, full);
      if (!exactName && !dirent.isSymbolicLink() && q && !rel.toLowerCase().includes(q)) continue;
      try {
        const target = dirent.isSymbolicLink() || exactName ? await fsp.realpath(full) : full;
        if (!isInsideRoot(rootCanon, target)) continue;
        const stat = await fsp.stat(target);
        if (stat.isDirectory() && !exactName && !visitedDirs.has(target)) {
          visitedDirs.add(target);
          subdirs.push(target);
        }
        if (!stat.isFile()) continue;
        if (exactName) {
          // A missing-file suggestion must be readable, not merely listed.
          await fsp.access(target, fs.constants.R_OK);
        } else if (q && !rel.toLowerCase().includes(q)) {
          continue;
        }
        results.push({
          name: dirent.name,
          path: rel,
          isDir: false,
          size: stat.size,
          extension: path.extname(dirent.name).replace(/^\./, "").toLowerCase() || null,
        });
      } catch {
        // Ignore broken links, inaccessible files and entries moved mid-scan.
      }
    }

    for (const sub of subdirs) {
      if (scanned >= maxScanned || results.length >= maxResults) break;
      await walk(sub, depth + 1);
    }
  };

  await walk(rootCanon, 0);
  // A truncated list cannot establish that a short reference is unique.
  if (historyNames && (scanned >= maxScanned || results.length >= maxResults)) return [];
  results.sort((a, b) => a.path.length - b.path.length || a.path.localeCompare(b.path));
  return results;
}

/** Used only when a user explicitly requests alternatives for a missing file. */
export async function findWorkspaceFilesByName(root: string, name: string): Promise<string[]> {
  if (!root?.trim() || typeof name !== "string" || !name.trim() || /[\/\\\0]/.test(name)) return [];
  const matches = await searchWorkspaceFiles(root, name, 6, true);
  return matches.map(item => item.path);
}

/** Search missing chat references in one project pass, never once per link. */
export async function findHistoryFiles(root: string, names: string[]): Promise<string[]> {
  if (!root?.trim() || !Array.isArray(names)) return [];
  const wanted = new Set(names.slice(0, 512)
    .filter(n => typeof n === "string" && n && !/^[.]|[\/\\\0]/.test(n))
    .map(n => n.normalize("NFC")));
  if (!wanted.size) return [];
  const matches = await searchWorkspaceFiles(root, "", 100, wanted);
  return matches.map(item => item.path);
}
