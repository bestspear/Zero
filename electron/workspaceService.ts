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

async function resolveWithin(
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
  limit = 25
): Promise<FileEntry[]> {
  const { rootCanon } = await resolveWithin(root, null);
  const maxResults = Math.min(100, Math.max(1, limit));
  const q = query.trim().toLowerCase();
  const results: FileEntry[] = [];
  let scanned = 0;

  const visitedDirs = new Set<string>([rootCanon]);

  const walk = async (dir: string, depth: number): Promise<void> => {
    if (depth > MAX_SEARCH_DEPTH || scanned >= MAX_SEARCH_SCANNED || results.length >= maxResults) {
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
      if (scanned >= MAX_SEARCH_SCANNED || results.length >= maxResults) break;
      if (IGNORED_NAMES.has(dirent.name)) continue;
      scanned += 1;

      const full = path.join(dir, dirent.name);
      if (dirent.isSymbolicLink()) {
        // Safely resolve symlinks and skip broken or workspace-escaping links
        try {
          const target = await fsp.realpath(full);
          if (!isInsideRoot(rootCanon, target)) continue;
          const st = await fsp.stat(target);
          if (st.isDirectory()) {
            if (!visitedDirs.has(target)) {
              visitedDirs.add(target);
              subdirs.push(full);
            }
            continue;
          }
          if (!st.isFile()) continue;
          const rel = toRelPosix(rootCanon, full);
          if (!q || rel.toLowerCase().includes(q)) {
            results.push({
              name: dirent.name,
              path: rel,
              isDir: false,
              size: st.size,
              extension: path.extname(dirent.name).replace(/^\./, "").toLowerCase() || null,
            });
          }
        } catch {
          continue;
        }
        continue;
      }

      if (dirent.isDirectory()) {
        try {
          const realSub = await fsp.realpath(full);
          if (!visitedDirs.has(realSub)) {
            visitedDirs.add(realSub);
            subdirs.push(full);
          }
        } catch {
          subdirs.push(full);
        }
      } else if (dirent.isFile()) {
        const rel = toRelPosix(rootCanon, full);
        if (!q || rel.toLowerCase().includes(q)) {
          let size = 0;
          try {
            size = (await fsp.stat(full)).size;
          } catch {
            continue;
          }
          results.push({
            name: dirent.name,
            path: rel,
            isDir: false,
            size,
            extension: path.extname(dirent.name).replace(/^\./, "").toLowerCase() || null,
          });
        }
      }
    }

    for (const sub of subdirs) {
      await walk(sub, depth + 1);
    }
  };

  await walk(rootCanon, 0);
  results.sort((a, b) => a.path.length - b.path.length || a.path.localeCompare(b.path));
  return results;
}
