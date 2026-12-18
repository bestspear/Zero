import fs from "node:fs";
import fsp from "node:fs/promises";
import os from "node:os";
import path from "node:path";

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
  const rootCanon = await fsp.realpath(root);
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

function toRelPosix(root: string, full: string): string {
  return path.relative(root, full).split(path.sep).join("/");
}

export function getDefaultWorkspace(): WorkspaceInfo {
  const resolved = process.cwd();
  return {
    path: resolved,
    name: path.basename(resolved) || "workspace",
  };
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
      const s = await fsp.stat(full);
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
      path: allowOutsideRoot && !full.startsWith(rootCanon) ? full : toRelPosix(rootCanon, full),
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

  const buf = await fsp.readFile(targetCanon);
  const sampleLen = Math.min(buf.length, 8192);
  let isBinary = false;
  for (let i = 0; i < sampleLen; i++) {
    if (buf[i] === 0) {
      isBinary = true;
      break;
    }
  }

  const normalizedRel =
    allowOutsideRoot && !targetCanon.startsWith(rootCanon)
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

  const truncated = buf.length > MAX_READ_BYTES;
  const content = (truncated ? buf.subarray(0, MAX_READ_BYTES) : buf).toString("utf8");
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

  const walk = (dir: string, depth: number) => {
    if (depth > MAX_SEARCH_DEPTH || scanned >= MAX_SEARCH_SCANNED || results.length >= maxResults) {
      return;
    }
    let dirents: fs.Dirent[];
    try {
      dirents = fs.readdirSync(dir, { withFileTypes: true });
    } catch {
      return;
    }

    const subdirs: string[] = [];
    for (const dirent of dirents) {
      if (scanned >= MAX_SEARCH_SCANNED || results.length >= maxResults) break;
      if (IGNORED_NAMES.has(dirent.name)) continue;
      scanned += 1;

      const full = path.join(dir, dirent.name);
      if (dirent.isDirectory()) {
        subdirs.push(full);
      } else {
        const rel = toRelPosix(rootCanon, full);
        if (!q || rel.toLowerCase().includes(q)) {
          let size = 0;
          try {
            size = fs.statSync(full).size;
          } catch {
            // ignore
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
      walk(sub, depth + 1);
    }
  };

  walk(rootCanon, 0);
  results.sort((a, b) => a.path.length - b.path.length || a.path.localeCompare(b.path));
  return results;
}
