import { MAX_VISION_IMAGES_PER_REQUEST } from "../shared/modelInput";
import fsp from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import zlib from "node:zlib";
import { fileURLToPath } from "node:url";
import type { ImageAttachmentRef, MiddleMessage } from "./agent/types";

export type FilePreviewKind =
  | "image"
  | "svg"
  | "pdf"
  | "audio"
  | "video"
  | "csv"
  | "json"
  | "jsonl"
  | "markdown"
  | "html"
  | "docx"
  | "xlsx"
  | "pptx"
  | "archive"
  | "code"
  | "text"
  | "binary";

export interface FilePreviewTable {
  headers: string[];
  rows: string[][];
  totalRows: number;
  delimiter: string;
}

export interface FilePreviewDocBlock {
  type: "heading" | "paragraph" | "table";
  level?: number;
  text?: string;
  rows?: string[][];
}

export interface FilePreviewSheet {
  name: string;
  rows: string[][];
  totalRows: number;
  truncated?: boolean;
}

export interface FilePreviewSlide {
  index: number;
  texts: string[];
}

export interface FilePreviewArchiveEntry {
  name: string;
  compressedSize: number;
  uncompressedSize: number;
  isDir: boolean;
}

export interface FilePreviewPayload {
  path: string;
  absolutePath: string;
  name: string;
  extension: string;
  mimeType: string;
  kind: FilePreviewKind;
  size: number;
  modifiedAt: number;
  truncated?: boolean;
  line?: number;
  endLine?: number;
  language?: string;
  lineCount?: number;
  text?: string;
  base64?: string;
  dimensions?: { width: number; height: number };
  table?: FilePreviewTable;
  parsedJson?: unknown;
  jsonlRows?: unknown[];
  parseError?: string;
  docBlocks?: FilePreviewDocBlock[];
  sheets?: FilePreviewSheet[];
  slides?: FilePreviewSlide[];
  archiveEntries?: FilePreviewArchiveEntry[];
  hexPreview?: string;
  oversizedReason?: string;
}

export interface PreviewFileOptions {
  allowOutsideRoot?: boolean;
  allowedExtraDirs?: string[];
  selectedFiles?: ReadonlySet<string>;
  line?: number;
  endLine?: number;
}

const MAX_TEXT_BYTES = 1024 * 1024; // 1 MB
const MAX_JSON_BYTES = 2 * 1024 * 1024; // 2 MB
const MAX_IMAGE_BYTES = 15 * 1024 * 1024; // 15 MB
const MAX_PDF_BYTES = 25 * 1024 * 1024; // 25 MB
const MAX_MEDIA_BYTES = 35 * 1024 * 1024; // 35 MB
const MAX_ARCHIVE_BYTES = 25 * 1024 * 1024; // 25 MB
const MAX_ZIP_ENTRY_BYTES = 8 * 1024 * 1024; // 8 MB per decompressed XML entry
const MAX_CSV_PREVIEW_ROWS = 500;
const MAX_JSONL_PREVIEW_ROWS = 200;
const MAX_XLSX_SHEETS = 12;
const MAX_XLSX_ROWS = 300;
const MAX_XLSX_COLS = 50;
const MAX_ARCHIVE_ENTRIES = 500;

const IMAGE_MIMES: Record<string, string> = {
  ".png": "image/png",
  ".jpg": "image/jpeg",
  ".jpeg": "image/jpeg",
  ".gif": "image/gif",
  ".webp": "image/webp",
  ".bmp": "image/bmp",
  ".ico": "image/x-icon",
  ".avif": "image/avif",
  ".tif": "image/tiff",
  ".tiff": "image/tiff",
};

const AUDIO_MIMES: Record<string, string> = {
  ".mp3": "audio/mpeg",
  ".wav": "audio/wav",
  ".ogg": "audio/ogg",
  ".m4a": "audio/mp4",
  ".flac": "audio/flac",
  ".aac": "audio/aac",
  ".opus": "audio/opus",
};

const VIDEO_MIMES: Record<string, string> = {
  ".mp4": "video/mp4",
  ".webm": "video/webm",
  ".mov": "video/quicktime",
  ".m4v": "video/x-m4v",
  ".ogv": "video/ogg",
};

const CODE_LANGUAGES: Record<string, string> = {
  ".ts": "typescript",
  ".tsx": "tsx",
  ".mts": "typescript",
  ".cts": "typescript",
  ".js": "javascript",
  ".jsx": "jsx",
  ".mjs": "javascript",
  ".cjs": "javascript",
  ".py": "python",
  ".go": "go",
  ".rs": "rust",
  ".java": "java",
  ".kt": "kotlin",
  ".kts": "kotlin",
  ".swift": "swift",
  ".c": "c",
  ".h": "c",
  ".cc": "cpp",
  ".cpp": "cpp",
  ".cxx": "cpp",
  ".hpp": "cpp",
  ".cs": "csharp",
  ".rb": "ruby",
  ".php": "php",
  ".lua": "lua",
  ".r": "r",
  ".scala": "scala",
  ".dart": "dart",
  ".zig": "zig",
  ".sh": "bash",
  ".bash": "bash",
  ".zsh": "zsh",
  ".fish": "fish",
  ".ps1": "powershell",
  ".bat": "batch",
  ".cmd": "batch",
  ".sql": "sql",
  ".css": "css",
  ".scss": "scss",
  ".sass": "sass",
  ".less": "less",
  ".xml": "xml",
  ".plist": "xml",
  ".yaml": "yaml",
  ".yml": "yaml",
  ".toml": "toml",
  ".ini": "ini",
  ".conf": "ini",
  ".cfg": "ini",
  ".env": "dotenv",
  ".dockerfile": "dockerfile",
  ".makefile": "makefile",
  ".cmake": "cmake",
  ".graphql": "graphql",
  ".gql": "graphql",
  ".proto": "protobuf",
  ".vue": "vue",
  ".svelte": "svelte",
  ".astro": "astro",
  ".tf": "hcl",
  ".hcl": "hcl",
  ".nix": "nix",
  ".diff": "diff",
  ".patch": "diff",
};

const ARCHIVE_EXTS = new Set([".zip", ".jar", ".war", ".apk", ".whl", ".epub", ".xpi", ".crx"]);

const TEXT_EXTS = new Set([".txt", ".log", ".out", ".err", ".srt", ".vtt", ".ics", ".vcf", ".lock"]);

const KNOWN_TEXT_BASENAMES = new Set([
  "dockerfile",
  "makefile",
  "gemfile",
  "procfile",
  "rakefile",
  "vagrantfile",
  "license",
  "readme",
  "changelog",
  "authors",
  "notice",
  ".gitignore",
  ".gitattributes",
  ".dockerignore",
  ".npmignore",
  ".editorconfig",
  ".env",
  ".env.local",
  ".env.example",
  ".env.development",
  ".env.production",
  ".bashrc",
  ".zshrc",
  ".profile",
]);

function expandHomePath(p: string): string {
  if (p === "~") return os.homedir();
  if (p.startsWith("~/") || p.startsWith("~\\")) {
    return path.join(os.homedir(), p.slice(2));
  }
  return p;
}

function previewError(code: string, message: string) {
  // Electron only forwards the message when an invoke handler throws.
  return Object.assign(new Error(`${code}: ${message}`), { code });
}

type PreviewLocation = { cleanPath: string; line?: number; endLine?: number };

function unquotePath(input: string): string {
  const value = input.trim();
  return value.length >= 2 && ["`", '"', "'"].includes(value[0]) && value.endsWith(value[0])
    ? value.slice(1, -1)
    : value;
}

function locationSuffix(raw: string): PreviewLocation {
  // Only a line reference has special meaning in a local path. A literal
  // '#' or '?' may be part of a filename or a parent directory.
  const suffix = raw.match(/#L(\d+)(?:-L?(\d+))?$/i) ?? raw.match(/:(\d+)(?:-(\d+)|:\d+)?$/);
  if (!suffix?.index) return { cleanPath: raw };
  let line = Number(suffix[1]);
  let endLine = Number(suffix[2]);
  if (Number.isSafeInteger(endLine) && endLine > 0 && endLine < line) [line, endLine] = [endLine, line];
  return {
    cleanPath: raw.slice(0, suffix.index),
    line: Number.isSafeInteger(line) && line > 0 ? line : undefined,
    endLine: Number.isSafeInteger(endLine) && endLine > 0 ? endLine : undefined,
  };
}

function previewLocations(raw: string): PreviewLocation[] {
  if (typeof raw !== "string" || !raw.trim() || raw.includes("\0")) {
    throw previewError("EINVAL", "Invalid file path");
  }
  const input = unquotePath(raw);
  if (/^file:\//i.test(input)) {
    try {
      const url = new URL(input);
      if (url.hostname) throw new Error();
      // Parse before decoding. Encoded %23 and %3A belong to the name.
      const anchor = /^#L\d+(?:-L?\d+)?$/i.test(url.hash) ? url.hash : "";
      const position = locationSuffix(url.pathname + anchor);
      const original = fileURLToPath(url);
      url.pathname = position.cleanPath;
      const parsed = { ...position, cleanPath: fileURLToPath(url) };
      return original === parsed.cleanPath ? [parsed] : [{ cleanPath: original }, parsed];
    } catch {
      throw previewError("EINVAL", "Invalid local file URL");
    }
  }
  if (/^[a-z][a-z0-9+.-]*:\/\//i.test(input)) throw previewError("EINVAL", "Expected a local file");

  // File tree and already-decoded links supply literal paths. Never choose a
  // decoded sibling unless the literal path with that exact name is missing.
  const locations: PreviewLocation[] = [{ cleanPath: raw }];
  if (raw !== input) locations.push({ cleanPath: input });
  const parsed = locationSuffix(input);
  if (parsed.cleanPath !== input) locations.push(parsed);
  if (path.sep === "/" && parsed.cleanPath.includes("\\") && !/^(?:[a-z]:|\\\\)/i.test(parsed.cleanPath)) {
    // Paths copied from a shell can escape spaces. An imported project may
    // also use Windows separators for a relative reference.
    const cleanPath = parsed.cleanPath.replace(/\\([ #()])/g, "$1").replace(/\\/g, "/");
    if (!path.isAbsolute(cleanPath) || path.isAbsolute(parsed.cleanPath)) {
      locations.push({ ...parsed, cleanPath });
    }
  }
  if (parsed.cleanPath.includes("%")) {
    try {
      const decoded = decodeURIComponent(parsed.cleanPath);
      if (decoded !== parsed.cleanPath) locations.push({ ...parsed, cleanPath: decoded });
    } catch {
      // A malformed percent escape can still be a valid local path.
    }
  }
  return locations;
}

export function stripPathLocation(rawInput: string): PreviewLocation {
  if (!rawInput.trim()) return { cleanPath: "" };
  return previewLocations(rawInput).at(-1)!;
}

function isInsideRoot(rootCanon: string, target: string): boolean {
  const rel = path.relative(rootCanon, target);
  return !path.isAbsolute(rel) && rel !== ".." && !rel.startsWith(".." + path.sep);
}

function toRelPosix(root: string, full: string): string {
  return path.relative(root, full).split(path.sep).join("/");
}

/** Canonicalize a batch's root once. A moved project can still contain
 * absolute references to explicitly selected files elsewhere on disk. */
async function previewScope(root: string, options: PreviewFileOptions) {
  let rootCanon: string | undefined;
  let rootError: unknown;
  try {
    if (!root?.trim()) throw previewError("EWORKSPACE", "Missing workspace path");
    const directory = await fsp.realpath(expandHomePath(root));
    if (!(await fsp.stat(directory)).isDirectory()) throw previewError("EWORKSPACE", "Not a workspace directory");
    rootCanon = directory;
  } catch (error) {
    const code = (error as NodeJS.ErrnoException).code;
    rootError = code === "EACCES" || code === "EPERM"
      ? error
      : previewError("EWORKSPACE", "Workspace directory unavailable");
  }
  const extraDirs = new Map<string, Promise<string | null>>();
  async function allowedOutside(target: string) {
    if (options.allowOutsideRoot || options.selectedFiles?.has(target)) return true;
    for (const dir of options.allowedExtraDirs ?? []) {
      if (!dir) continue;
      if (!extraDirs.has(dir)) {
        extraDirs.set(dir, fsp.realpath(expandHomePath(dir)).catch(() => null));
      }
      const canon = await extraDirs.get(dir);
      if (canon && isInsideRoot(canon, target)) return true;
    }
    return false;
  }

  return async (targetPath: string) => {
    const candidates = previewLocations(targetPath);
    for (const entry of candidates) {
      const { cleanPath, line, endLine } = entry;
      if (!cleanPath || cleanPath.includes("\0")) throw previewError("EINVAL", "Invalid file path");
      const file = expandHomePath(cleanPath);
      if (!rootCanon && !path.isAbsolute(file)) {
        if (entry !== candidates.at(-1)) continue;
        throw rootError;
      }
      const candidate = path.resolve(rootCanon ?? "", file);
      let targetCanon: string;
      try {
        targetCanon = await fsp.realpath(candidate);
      } catch (error) {
        if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
        const link = await fsp.lstat(candidate).catch(() => null);
        if (link?.isSymbolicLink()) throw previewError("EBROKENLINK", "Broken symbolic link");
        if (entry !== candidates.at(-1)) continue;
        throw error;
      }
      const inside = rootCanon && isInsideRoot(rootCanon, targetCanon);
      if (!inside && !(await allowedOutside(targetCanon))) {
        if (!rootCanon) throw rootError;
        throw previewError("EOUTSIDE", "Access outside workspace root is not permitted");
      }
      return {
        rootCanon: rootCanon ?? "",
        targetCanon,
        displayPath: rootCanon && inside ? toRelPosix(rootCanon, targetCanon) : targetCanon,
        line, endLine,
      };
    }
    throw previewError("EINVAL", "Invalid file path");
  };
}

export async function resolvePreviewFilePath(
  root: string,
  targetPath: string,
  allowOutsideRoot = false,
  allowedExtraDirs: string[] = [],
  selectedFiles?: ReadonlySet<string>
) {
  const resolveFile = await previewScope(root, { allowOutsideRoot, allowedExtraDirs, selectedFiles });
  return resolveFile(targetPath);
}

async function statPreviewFile(target: string) {
  const stat = await fsp.stat(target);
  if (stat.isDirectory()) throw previewError("EISDIR", "Target is a directory");
  if (!stat.isFile()) throw previewError("EINVAL", "Expected a regular file");
  await fsp.access(target, fsp.constants.R_OK);
  return stat;
}

const previewStatus = {
  ENOENT: "missing",
  ENOTDIR: "missing",
  EISDIR: "directory",
  EACCES: "denied",
  EPERM: "denied",
  EOUTSIDE: "outside",
  ELOOP: "broken",
  EBROKENLINK: "broken",
  EWORKSPACE: "workspace",
  ENAMETOOLONG: "invalid",
  EINVAL: "invalid",
} as const;

/** Lightweight checks for the history list. Never open or parse the file. */
export async function checkWorkspaceFiles(root: string, paths: string[], options: PreviewFileOptions = {}) {
  if (!Array.isArray(paths) || !paths.length) return [];
  const resolveFile = await previewScope(root, options);
  return Promise.all(paths.slice(0, 64).map(async (input) => {
    const filePath = typeof input === "string" ? input : "";
    try {
      const { targetCanon } = await resolveFile(filePath);
      await statPreviewFile(targetCanon);
      return { path: filePath, status: "ready" as const, absolutePath: targetCanon };
    } catch (error) {
      const code = (error as NodeJS.ErrnoException).code as keyof typeof previewStatus;
      return { path: filePath, status: previewStatus[code] ?? "error" };
    }
  }));
}

function formatHexPreview(buf: Buffer, maxBytes = 256): string {
  const slice = buf.subarray(0, Math.min(buf.length, maxBytes));
  const lines: string[] = [];
  for (let offset = 0; offset < slice.length; offset += 16) {
    const chunk = slice.subarray(offset, offset + 16);
    const addr = offset.toString(16).padStart(8, "0");
    const hexParts: string[] = [];
    for (let i = 0; i < 16; i++) {
      if (i < chunk.length) {
        hexParts.push(chunk[i].toString(16).padStart(2, "0"));
      } else {
        hexParts.push("  ");
      }
    }
    const hexStr = `${hexParts.slice(0, 8).join(" ")}  ${hexParts.slice(8).join(" ")}`;
    let ascii = "";
    for (let i = 0; i < chunk.length; i++) {
      const b = chunk[i];
      ascii += b >= 0x20 && b <= 0x7e ? String.fromCharCode(b) : ".";
    }
    lines.push(`${addr}:  ${hexStr}  |${ascii}|`);
  }
  return lines.join("\n");
}

function looksBinary(buf: Buffer): boolean {
  const limit = Math.min(buf.length, 4096);
  let suspicious = 0;
  for (let i = 0; i < limit; i++) {
    const b = buf[i];
    if (b === 0) return true;
    if (b < 0x09 || (b > 0x0d && b < 0x20)) {
      suspicious++;
    }
  }
  return limit > 0 && suspicious / limit > 0.15;
}

export function extractImageDimensions(
  buf: Buffer,
  ext: string
): { width: number; height: number } | undefined {
  try {
    // PNG: signature + IHDR chunk (width @ 16, height @ 20)
    if (
      ext === ".png" &&
      buf.length >= 24 &&
      buf[0] === 0x89 &&
      buf[1] === 0x50 &&
      buf[2] === 0x4e &&
      buf[3] === 0x47
    ) {
      const width = buf.readUInt32BE(16);
      const height = buf.readUInt32BE(20);
      if (width > 0 && height > 0) return { width, height };
    }

    // GIF: GIF87a / GIF89a (width @ 6 LE, height @ 8 LE)
    if (
      ext === ".gif" &&
      buf.length >= 10 &&
      buf.subarray(0, 3).toString("ascii") === "GIF"
    ) {
      const width = buf.readUInt16LE(6);
      const height = buf.readUInt16LE(8);
      if (width > 0 && height > 0) return { width, height };
    }

    // BMP: 'BM' (width @ 18 LE, height @ 22 LE)
    if (ext === ".bmp" && buf.length >= 26 && buf[0] === 0x42 && buf[1] === 0x4d) {
      const width = Math.abs(buf.readInt32LE(18));
      const height = Math.abs(buf.readInt32LE(22));
      if (width > 0 && height > 0) return { width, height };
    }

    // JPEG: walk SOF0..SOF15 markers
    if ((ext === ".jpg" || ext === ".jpeg") && buf.length >= 4 && buf[0] === 0xff && buf[1] === 0xd8) {
      let offset = 2;
      while (offset + 4 < buf.length) {
        if (buf[offset] !== 0xff) {
          offset++;
          continue;
        }
        let marker = buf[offset + 1];
        while (marker === 0xff && offset + 2 < buf.length) {
          offset++;
          marker = buf[offset + 1];
        }
        offset += 2;
        if (marker === 0xd8 || marker === 0xd9 || (marker >= 0xd0 && marker <= 0xd7)) {
          continue;
        }
        if (offset + 2 > buf.length) break;
        const segmentLength = buf.readUInt16BE(offset);
        if (segmentLength < 2) break;
        const isSof =
          (marker >= 0xc0 && marker <= 0xc3) ||
          (marker >= 0xc5 && marker <= 0xc7) ||
          (marker >= 0xc9 && marker <= 0xcb) ||
          (marker >= 0xcd && marker <= 0xcf);
        if (isSof && offset + 7 <= buf.length) {
          const height = buf.readUInt16BE(offset + 3);
          const width = buf.readUInt16BE(offset + 5);
          if (width > 0 && height > 0) return { width, height };
          break;
        }
        offset += segmentLength;
      }
    }

    // WebP: RIFF....WEBP + VP8 / VP8L / VP8X
    if (
      ext === ".webp" &&
      buf.length >= 25 &&
      buf.subarray(0, 4).toString("ascii") === "RIFF" &&
      buf.subarray(8, 12).toString("ascii") === "WEBP"
    ) {
      const chunk = buf.subarray(12, 16).toString("ascii");
      if (chunk === "VP8X" && buf.length >= 30) {
        const width = 1 + (buf[24] | (buf[25] << 8) | (buf[26] << 16));
        const height = 1 + (buf[27] | (buf[28] << 8) | (buf[29] << 16));
        if (width > 0 && height > 0) return { width, height };
      } else if (chunk === "VP8 " && buf.length >= 30 && buf[23] === 0x9d && buf[24] === 0x01 && buf[25] === 0x2a) {
        const width = buf.readUInt16LE(26) & 0x3fff;
        const height = buf.readUInt16LE(28) & 0x3fff;
        if (width > 0 && height > 0) return { width, height };
      } else if (chunk === "VP8L" && buf.length >= 25 && buf[20] === 0x2f) {
        const b0 = buf[21];
        const b1 = buf[22];
        const b2 = buf[23];
        const b3 = buf[24];
        const width = 1 + (((b1 & 0x3f) << 8) | b0);
        const height = 1 + (((b3 & 0x0f) << 10) | (b2 << 2) | ((b1 & 0xc0) >> 6));
        if (width > 0 && height > 0) return { width, height };
      }
    }
  } catch {
    // Ignore malformed dimension headers
  }
  return undefined;
}

function extractSvgDimensions(svgText: string): { width: number; height: number } | undefined {
  const openTag = svgText.match(/<svg\b[^>]*>/i)?.[0];
  if (!openTag) return undefined;
  const wMatch = openTag.match(/\bwidth\s*=\s*["']\s*([\d.]+)/i);
  const hMatch = openTag.match(/\bheight\s*=\s*["']\s*([\d.]+)/i);
  if (wMatch && hMatch) {
    const w = Math.round(Number(wMatch[1]));
    const h = Math.round(Number(hMatch[1]));
    if (w > 0 && h > 0) return { width: w, height: h };
  }
  const vbMatch = openTag.match(/\bviewBox\s*=\s*["']\s*[-\d.]+\s+[-\d.]+\s+([\d.]+)\s+([\d.]+)/i);
  if (vbMatch) {
    const w = Math.round(Number(vbMatch[1]));
    const h = Math.round(Number(vbMatch[2]));
    if (w > 0 && h > 0) return { width: w, height: h };
  }
  return undefined;
}

export function parseCsvTable(rawText: string, ext: string): FilePreviewTable {
  const cleaned = rawText.charCodeAt(0) === 0xfeff ? rawText.slice(1) : rawText;

  // Detect delimiter (TSV uses \t; CSV defaults to ',' unless ';' clearly dominates line 1)
  let delimiter = ext === ".tsv" ? "\t" : ",";
  if (ext !== ".tsv") {
    const firstLine = cleaned.split(/\r?\n/, 1)[0] || "";
    const commas = (firstLine.match(/,/g) || []).length;
    const semicolons = (firstLine.match(/;/g) || []).length;
    const tabs = (firstLine.match(/\t/g) || []).length;
    if (commas === 0 && tabs > 0) delimiter = "\t";
    else if (commas === 0 && semicolons > 0) delimiter = ";";
  }

  const allRows: string[][] = [];
  let row: string[] = [];
  let field = "";
  let inQuotes = false;

  for (let i = 0; i < cleaned.length; i++) {
    const ch = cleaned[i];
    if (inQuotes) {
      if (ch === '"') {
        if (cleaned[i + 1] === '"') {
          field += '"';
          i++;
        } else {
          inQuotes = false;
        }
      } else {
        field += ch;
      }
      continue;
    }

    if (ch === '"') {
      inQuotes = true;
    } else if (ch === delimiter) {
      row.push(field);
      field = "";
    } else if (ch === "\r") {
      if (cleaned[i + 1] === "\n") i++;
      row.push(field);
      allRows.push(row);
      row = [];
      field = "";
    } else if (ch === "\n") {
      row.push(field);
      allRows.push(row);
      row = [];
      field = "";
    } else {
      field += ch;
    }
  }
  if (field.length > 0 || row.length > 0) {
    row.push(field);
    allRows.push(row);
  }

  // Drop trailing blank lines
  while (allRows.length > 0 && allRows[allRows.length - 1].every((c) => c === "")) {
    allRows.pop();
  }

  if (allRows.length === 0) {
    return { headers: [], rows: [], totalRows: 0, delimiter };
  }

  const headers = allRows[0];
  const dataRows = allRows.slice(1);
  return {
    headers,
    rows: dataRows.slice(0, MAX_CSV_PREVIEW_ROWS),
    totalRows: dataRows.length,
    delimiter,
  };
}

// ============================================================================
// Zero-dependency ZIP & Office Open XML (DOCX / XLSX / PPTX) Reader
// ============================================================================

interface ZipCentralEntry {
  name: string;
  compressionMethod: number;
  compressedSize: number;
  uncompressedSize: number;
  localHeaderOffset: number;
  isDir: boolean;
}

function readZipCentralDirectory(buf: Buffer): ZipCentralEntry[] {
  // Locate End of Central Directory (EOCD) signature 0x06054b50 from end of buffer
  const minPos = Math.max(0, buf.length - 65557);
  let eocdOffset = -1;
  for (let i = buf.length - 22; i >= minPos; i--) {
    if (buf.readUInt32LE(i) === 0x06054b50) {
      eocdOffset = i;
      break;
    }
  }
  if (eocdOffset < 0) {
    throw new Error("Invalid ZIP archive (missing EOCD record)");
  }

  const totalEntries = buf.readUInt16LE(eocdOffset + 10);
  const centralDirSize = buf.readUInt32LE(eocdOffset + 12);
  const centralDirOffset = buf.readUInt32LE(eocdOffset + 16);

  if (centralDirOffset + centralDirSize > buf.length) {
    throw new Error("Truncated ZIP central directory");
  }

  const entries: ZipCentralEntry[] = [];
  let offset = centralDirOffset;
  const end = centralDirOffset + centralDirSize;

  for (let idx = 0; idx < totalEntries && offset + 46 <= end; idx++) {
    if (buf.readUInt32LE(offset) !== 0x02014b50) break;
    const compressionMethod = buf.readUInt16LE(offset + 10);
    const compressedSize = buf.readUInt32LE(offset + 20);
    const uncompressedSize = buf.readUInt32LE(offset + 24);
    const fileNameLen = buf.readUInt16LE(offset + 28);
    const extraLen = buf.readUInt16LE(offset + 30);
    const commentLen = buf.readUInt16LE(offset + 32);
    const localHeaderOffset = buf.readUInt32LE(offset + 42);
    const nameStart = offset + 46;
    const nameEnd = nameStart + fileNameLen;
    if (nameEnd > buf.length) break;
    const name = buf.subarray(nameStart, nameEnd).toString("utf8");
    entries.push({
      name,
      compressionMethod,
      compressedSize,
      uncompressedSize,
      localHeaderOffset,
      isDir: name.endsWith("/"),
    });
    offset = nameEnd + extraLen + commentLen;
  }

  return entries;
}

function extractZipEntry(buf: Buffer, entry: ZipCentralEntry): Buffer | null {
  if (entry.isDir) return Buffer.alloc(0);
  if (entry.uncompressedSize > MAX_ZIP_ENTRY_BYTES) return null;
  const lh = entry.localHeaderOffset;
  if (lh + 30 > buf.length || buf.readUInt32LE(lh) !== 0x04034b50) return null;
  const nameLen = buf.readUInt16LE(lh + 26);
  const extraLen = buf.readUInt16LE(lh + 28);
  const dataStart = lh + 30 + nameLen + extraLen;
  const dataEnd = dataStart + entry.compressedSize;
  if (dataEnd > buf.length) return null;

  const compressed = buf.subarray(dataStart, dataEnd);
  if (entry.compressionMethod === 0) {
    return Buffer.from(compressed);
  }
  if (entry.compressionMethod === 8) {
    return zlib.inflateRawSync(compressed, { maxOutputLength: MAX_ZIP_ENTRY_BYTES });
  }
  return null;
}

function decodeXmlEntities(input: string): string {
  return input
    .replace(/&#x([0-9a-fA-F]+);/g, (_m, hex) => {
      const cp = parseInt(hex, 16);
      return Number.isFinite(cp) ? String.fromCodePoint(cp) : "";
    })
    .replace(/&#(\d+);/g, (_m, dec) => {
      const cp = parseInt(dec, 10);
      return Number.isFinite(cp) ? String.fromCodePoint(cp) : "";
    })
    .replace(/&lt;/g, "<")
    .replace(/&gt;/g, ">")
    .replace(/&quot;/g, '"')
    .replace(/&apos;/g, "'")
    .replace(/&amp;/g, "&");
}

function extractDocxParagraphText(pXml: string): string {
  const parts: string[] = [];
  const tokenRe = /<w:t(?:\s[^>]*)?>([\s\S]*?)<\/w:t>|<w:tab\s*\/>|<w:br(?:\s[^>]*)?\/>/g;
  let m: RegExpExecArray | null;
  while ((m = tokenRe.exec(pXml)) !== null) {
    if (m[1] !== undefined) {
      parts.push(decodeXmlEntities(m[1]));
    } else if (m[0].startsWith("<w:tab")) {
      parts.push("\t");
    } else {
      parts.push("\n");
    }
  }
  return parts.join("");
}

function parseDocxBuffer(buf: Buffer): { blocks: FilePreviewDocBlock[]; plainText: string } {
  const entries = readZipCentralDirectory(buf);
  const docEntry = entries.find((e) => e.name === "word/document.xml");
  if (!docEntry) {
    throw new Error("Missing word/document.xml inside DOCX");
  }
  const xmlBuf = extractZipEntry(buf, docEntry);
  if (!xmlBuf) throw new Error("Unable to decompress word/document.xml");
  const xml = xmlBuf.toString("utf8");

  const bodyMatch = xml.match(/<w:body\b[^>]*>([\s\S]*?)<\/w:body>/);
  const body = bodyMatch ? bodyMatch[1] : xml;

  const blocks: FilePreviewDocBlock[] = [];
  const textLines: string[] = [];

  // Walk top-level tables and paragraphs in document order by scanning tags
  const elementRe = /<w:tbl\b[^>]*>[\s\S]*?<\/w:tbl>|<w:p\b[^>]*>[\s\S]*?<\/w:p>/g;
  let m: RegExpExecArray | null;
  while ((m = elementRe.exec(body)) !== null) {
    const chunk = m[0];
    if (chunk.startsWith("<w:tbl")) {
      const rows: string[][] = [];
      const rowRe = /<w:tr\b[^>]*>([\s\S]*?)<\/w:tr>/g;
      let rm: RegExpExecArray | null;
      while ((rm = rowRe.exec(chunk)) !== null) {
        const cells: string[] = [];
        const cellRe = /<w:tc\b[^>]*>([\s\S]*?)<\/w:tc>/g;
        let cm: RegExpExecArray | null;
        while ((cm = cellRe.exec(rm[1])) !== null) {
          const cellParas: string[] = [];
          const pRe = /<w:p\b[^>]*>[\s\S]*?<\/w:p>/g;
          let pm: RegExpExecArray | null;
          while ((pm = pRe.exec(cm[1])) !== null) {
            const t = extractDocxParagraphText(pm[0]).trim();
            if (t) cellParas.push(t);
          }
          cells.push(cellParas.join(" "));
        }
        if (cells.length > 0) rows.push(cells);
      }
      if (rows.length > 0) {
        blocks.push({ type: "table", rows });
        textLines.push(rows.map((r) => r.join(" | ")).join("\n"));
      }
    } else {
      const text = extractDocxParagraphText(chunk).trim();
      if (!text) continue;
      const styleMatch = chunk.match(/<w:pStyle\b[^>]*w:val="([^"]+)"/);
      const styleVal = styleMatch?.[1] || "";
      const headingMatch = styleVal.match(/^(?:Heading|Title)(\d)?$/i);
      if (headingMatch) {
        const level = headingMatch[1] ? Math.min(6, Math.max(1, Number(headingMatch[1]))) : 1;
        blocks.push({ type: "heading", level, text });
      } else {
        blocks.push({ type: "paragraph", text });
      }
      textLines.push(text);
    }
  }

  return { blocks, plainText: textLines.join("\n\n") };
}

function excelColToIndex(colLetters: string): number {
  let idx = 0;
  for (let i = 0; i < colLetters.length; i++) {
    idx = idx * 26 + (colLetters.charCodeAt(i) - 64);
  }
  return Math.max(0, idx - 1);
}

function parseXlsxBuffer(buf: Buffer): FilePreviewSheet[] {
  const entries = readZipCentralDirectory(buf);
  const byName = new Map(entries.map((e) => [e.name, e]));

  // 1. Parse shared strings if present
  const sharedStrings: string[] = [];
  const sstEntry = byName.get("xl/sharedStrings.xml");
  if (sstEntry) {
    const sstBuf = extractZipEntry(buf, sstEntry);
    if (sstBuf) {
      const sstXml = sstBuf.toString("utf8");
      const siRe = /<si\b[^>]*>([\s\S]*?)<\/si>/g;
      let sm: RegExpExecArray | null;
      while ((sm = siRe.exec(sstXml)) !== null) {
        const parts: string[] = [];
        const tRe = /<t(?:\s[^>]*)?>([\s\S]*?)<\/t>/g;
        let tm: RegExpExecArray | null;
        while ((tm = tRe.exec(sm[1])) !== null) {
          parts.push(decodeXmlEntities(tm[1]));
        }
        sharedStrings.push(parts.join(""));
      }
    }
  }

  // 2. Discover workbook sheet names & targets
  const relMap = new Map<string, string>();
  const relsEntry = byName.get("xl/_rels/workbook.xml.rels");
  if (relsEntry) {
    const relsBuf = extractZipEntry(buf, relsEntry);
    if (relsBuf) {
      const relsXml = relsBuf.toString("utf8");
      const relRe = /<Relationship\b[^>]*>/g;
      let rm: RegExpExecArray | null;
      while ((rm = relRe.exec(relsXml)) !== null) {
        const id = rm[0].match(/\bId="([^"]+)"/)?.[1];
        const target = rm[0].match(/\bTarget="([^"]+)"/)?.[1];
        if (id && target) {
          const norm = target.startsWith("/")
            ? target.replace(/^\/+/, "")
            : target.startsWith("xl/")
              ? target
              : `xl/${target.replace(/^\.\//, "")}`;
          relMap.set(id, norm);
        }
      }
    }
  }

  const sheetSpecs: Array<{ name: string; target: string }> = [];
  const wbEntry = byName.get("xl/workbook.xml");
  if (wbEntry) {
    const wbBuf = extractZipEntry(buf, wbEntry);
    if (wbBuf) {
      const wbXml = wbBuf.toString("utf8");
      const sheetRe = /<sheet\b[^>]*>/g;
      let sm: RegExpExecArray | null;
      let idx = 1;
      while ((sm = sheetRe.exec(wbXml)) !== null) {
        const name = decodeXmlEntities(sm[0].match(/\bname="([^"]+)"/)?.[1] || `Sheet${idx}`);
        const rid = sm[0].match(/\br:id="([^"]+)"/)?.[1];
        const target = (rid && relMap.get(rid)) || `xl/worksheets/sheet${idx}.xml`;
        sheetSpecs.push({ name, target });
        idx++;
      }
    }
  }

  // Fallback if workbook.xml wasn't parsed
  if (sheetSpecs.length === 0) {
    const sheetEntries = entries
      .filter((e) => /^xl\/worksheets\/sheet\d+\.xml$/i.test(e.name))
      .sort((a, b) => a.name.localeCompare(b.name, undefined, { numeric: true }));
    sheetEntries.forEach((e, idx) => {
      sheetSpecs.push({ name: `Sheet${idx + 1}`, target: e.name });
    });
  }

  const sheets: FilePreviewSheet[] = [];
  for (const spec of sheetSpecs.slice(0, MAX_XLSX_SHEETS)) {
    const entry = byName.get(spec.target);
    if (!entry) continue;
    const sheetBuf = extractZipEntry(buf, entry);
    if (!sheetBuf) continue;
    const sheetXml = sheetBuf.toString("utf8");

    const parsedRows: string[][] = [];
    let totalRows = 0;
    const rowRe = /<row\b[^>]*>([\s\S]*?)<\/row>/g;
    let rm: RegExpExecArray | null;
    while ((rm = rowRe.exec(sheetXml)) !== null) {
      totalRows++;
      if (parsedRows.length >= MAX_XLSX_ROWS) continue;
      const rowCells: string[] = [];
      let fallbackCol = 0;
      const cellRe = /<c\b([^>]*)>([\s\S]*?)<\/c>/g;
      let cm: RegExpExecArray | null;
      while ((cm = cellRe.exec(rm[1])) !== null) {
        const attrs = cm[1];
        const inner = cm[2];
        const ref = attrs.match(/\br="([A-Z]+)\d+"/)?.[1];
        const colIdx = ref ? excelColToIndex(ref) : fallbackCol;
        fallbackCol = colIdx + 1;
        if (colIdx >= MAX_XLSX_COLS) continue;
        while (rowCells.length <= colIdx) rowCells.push("");

        const cellType = attrs.match(/\bt="([^"]+)"/)?.[1] || "";
        let val = "";
        if (cellType === "inlineStr") {
          const parts: string[] = [];
          const tRe = /<t(?:\s[^>]*)?>([\s\S]*?)<\/t>/g;
          let tm: RegExpExecArray | null;
          while ((tm = tRe.exec(inner)) !== null) {
            parts.push(decodeXmlEntities(tm[1]));
          }
          val = parts.join("");
        } else {
          const vMatch = inner.match(/<v>([\s\S]*?)<\/v>/);
          const rawVal = vMatch ? decodeXmlEntities(vMatch[1]) : "";
          if (cellType === "s") {
            const sIdx = Number(rawVal);
            val = Number.isFinite(sIdx) ? (sharedStrings[sIdx] ?? "") : "";
          } else if (cellType === "b") {
            val = rawVal === "1" ? "TRUE" : "FALSE";
          } else {
            val = rawVal;
          }
        }
        rowCells[colIdx] = val;
      }
      if (rowCells.some((c) => c !== "")) {
        parsedRows.push(rowCells);
      }
    }

    // Normalize column count across rows for clean table alignment
    const maxCols = parsedRows.reduce((m, r) => Math.max(m, r.length), 0);
    for (const r of parsedRows) {
      while (r.length < maxCols) r.push("");
    }

    sheets.push({
      name: spec.name,
      rows: parsedRows,
      totalRows,
      truncated: totalRows > MAX_XLSX_ROWS,
    });
  }

  return sheets;
}

function parsePptxBuffer(buf: Buffer): FilePreviewSlide[] {
  const entries = readZipCentralDirectory(buf);
  const slideEntries = entries
    .filter((e) => /^ppt\/slides\/slide(\d+)\.xml$/i.test(e.name))
    .sort((a, b) => {
      const na = Number(a.name.match(/slide(\d+)\.xml/i)?.[1] || 0);
      const nb = Number(b.name.match(/slide(\d+)\.xml/i)?.[1] || 0);
      return na - nb;
    });

  const slides: FilePreviewSlide[] = [];
  for (let i = 0; i < slideEntries.length; i++) {
    const slideBuf = extractZipEntry(buf, slideEntries[i]);
    if (!slideBuf) continue;
    const xml = slideBuf.toString("utf8");
    const texts: string[] = [];
    const pRe = /<a:p\b[^>]*>([\s\S]*?)<\/a:p>/g;
    let pm: RegExpExecArray | null;
    while ((pm = pRe.exec(xml)) !== null) {
      const parts: string[] = [];
      const tRe = /<a:t(?:\s[^>]*)?>([\s\S]*?)<\/a:t>/g;
      let tm: RegExpExecArray | null;
      while ((tm = tRe.exec(pm[1])) !== null) {
        parts.push(decodeXmlEntities(tm[1]));
      }
      const line = parts.join("").trim();
      if (line) texts.push(line);
    }
    slides.push({ index: i + 1, texts });
  }
  return slides;
}

function classifyExtension(ext: string, baseName: string): {
  kind: FilePreviewKind;
  mimeType: string;
  language?: string;
} {
  const lowerExt = ext.toLowerCase();
  const lowerName = baseName.toLowerCase();

  if (lowerExt === ".svg") return { kind: "svg", mimeType: "image/svg+xml", language: "xml" };
  if (IMAGE_MIMES[lowerExt]) return { kind: "image", mimeType: IMAGE_MIMES[lowerExt] };
  if (lowerExt === ".pdf") return { kind: "pdf", mimeType: "application/pdf" };
  if (AUDIO_MIMES[lowerExt]) return { kind: "audio", mimeType: AUDIO_MIMES[lowerExt] };
  if (VIDEO_MIMES[lowerExt]) return { kind: "video", mimeType: VIDEO_MIMES[lowerExt] };
  if (lowerExt === ".csv") return { kind: "csv", mimeType: "text/csv" };
  if (lowerExt === ".tsv") return { kind: "csv", mimeType: "text/tab-separated-values" };
  if (lowerExt === ".json" || lowerExt === ".jsonc" || lowerExt === ".geojson") {
    return { kind: "json", mimeType: "application/json", language: "json" };
  }
  if (lowerExt === ".jsonl" || lowerExt === ".ndjson") {
    return { kind: "jsonl", mimeType: "application/x-ndjson", language: "json" };
  }
  if (lowerExt === ".md" || lowerExt === ".mdx" || lowerExt === ".markdown") {
    return { kind: "markdown", mimeType: "text/markdown", language: "markdown" };
  }
  if (lowerExt === ".html" || lowerExt === ".htm") {
    return { kind: "html", mimeType: "text/html", language: "html" };
  }
  if (lowerExt === ".docx") {
    return {
      kind: "docx",
      mimeType: "application/vnd.openxmlformats-officedocument.wordprocessingml.document",
    };
  }
  if (lowerExt === ".xlsx") {
    return {
      kind: "xlsx",
      mimeType: "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet",
    };
  }
  if (lowerExt === ".pptx") {
    return {
      kind: "pptx",
      mimeType: "application/vnd.openxmlformats-officedocument.presentationml.presentation",
    };
  }
  if (ARCHIVE_EXTS.has(lowerExt)) {
    return { kind: "archive", mimeType: "application/zip" };
  }
  if (CODE_LANGUAGES[lowerExt]) {
    return { kind: "code", mimeType: "text/plain", language: CODE_LANGUAGES[lowerExt] };
  }
  if (TEXT_EXTS.has(lowerExt) || KNOWN_TEXT_BASENAMES.has(lowerName) || lowerName.startsWith(".env.")) {
    return { kind: "text", mimeType: "text/plain", language: "text" };
  }
  return { kind: "binary", mimeType: "application/octet-stream" };
}

async function readHeadBytes(filePath: string, maxBytes: number): Promise<Buffer> {
  const fh = await fsp.open(filePath, "r");
  try {
    const buf = Buffer.allocUnsafe(maxBytes);
    const { bytesRead } = await fh.read(buf, 0, maxBytes, 0);
    return buf.subarray(0, bytesRead);
  } finally {
    await fh.close();
  }
}

export async function previewWorkspaceFile(
  root: string,
  targetPath: string,
  options: PreviewFileOptions = {}
): Promise<FilePreviewPayload> {
  const resolveFile = await previewScope(root, options);
  const { targetCanon, displayPath, line: parsedLine, endLine: parsedEndLine } = await resolveFile(targetPath);
  const stat = await statPreviewFile(targetCanon);

  const name = path.basename(targetCanon);
  const ext = path.extname(name).toLowerCase();
  const classified = classifyExtension(ext, name);
  const line = options.line ?? parsedLine;
  const endLine = options.endLine ?? parsedEndLine;

  const base: FilePreviewPayload = {
    path: displayPath,
    absolutePath: targetCanon,
    name,
    extension: ext,
    mimeType: classified.mimeType,
    kind: classified.kind,
    size: stat.size,
    modifiedAt: Math.round(stat.mtimeMs),
    ...(line !== undefined ? { line } : {}),
    ...(endLine !== undefined ? { endLine } : {}),
    ...(classified.language ? { language: classified.language } : {}),
  };

  // 1. Raster Images
  if (classified.kind === "image") {
    if (stat.size > MAX_IMAGE_BYTES) {
      return {
        ...base,
        oversizedReason: `图片较大 (${(stat.size / (1024 * 1024)).toFixed(1)} MB)，超过内置预览上限 (${MAX_IMAGE_BYTES / (1024 * 1024)} MB)，请使用系统默认应用打开。`,
      };
    }
    const buf = await fsp.readFile(targetCanon);
    const dimensions = extractImageDimensions(buf, ext);
    return {
      ...base,
      base64: buf.toString("base64"),
      ...(dimensions ? { dimensions } : {}),
    };
  }

  // 2. SVG (both rendered preview and raw XML)
  if (classified.kind === "svg") {
    if (stat.size > MAX_IMAGE_BYTES) {
      return {
        ...base,
        oversizedReason: `SVG 文件过大 (${(stat.size / (1024 * 1024)).toFixed(1)} MB)，请使用系统默认应用打开。`,
      };
    }
    const buf = await fsp.readFile(targetCanon);
    const text = buf.toString("utf8");
    const dimensions = extractSvgDimensions(text);
    return {
      ...base,
      text: text.length > MAX_TEXT_BYTES ? text.slice(0, MAX_TEXT_BYTES) : text,
      truncated: text.length > MAX_TEXT_BYTES,
      lineCount: text.split("\n").length,
      base64: buf.toString("base64"),
      ...(dimensions ? { dimensions } : {}),
    };
  }

  // 3. PDF
  if (classified.kind === "pdf") {
    if (stat.size > MAX_PDF_BYTES) {
      return {
        ...base,
        oversizedReason: `PDF 较大 (${(stat.size / (1024 * 1024)).toFixed(1)} MB)，超过内置预览上限 (${MAX_PDF_BYTES / (1024 * 1024)} MB)，请使用系统默认应用打开。`,
      };
    }
    const buf = await fsp.readFile(targetCanon);
    return { ...base, base64: buf.toString("base64") };
  }

  // 4. Audio / Video
  if (classified.kind === "audio" || classified.kind === "video") {
    if (stat.size > MAX_MEDIA_BYTES) {
      return {
        ...base,
        oversizedReason: `媒体文件较大 (${(stat.size / (1024 * 1024)).toFixed(1)} MB)，超过内置预览上限 (${MAX_MEDIA_BYTES / (1024 * 1024)} MB)，请使用系统默认应用打开。`,
      };
    }
    const buf = await fsp.readFile(targetCanon);
    return { ...base, base64: buf.toString("base64") };
  }

  // 5. Office Open XML (DOCX / XLSX / PPTX) & ZIP Archives
  if (
    classified.kind === "docx" ||
    classified.kind === "xlsx" ||
    classified.kind === "pptx" ||
    classified.kind === "archive"
  ) {
    if (stat.size > MAX_ARCHIVE_BYTES) {
      return {
        ...base,
        oversizedReason: `文档/压缩包较大 (${(stat.size / (1024 * 1024)).toFixed(1)} MB)，超过内置解析上限 (${MAX_ARCHIVE_BYTES / (1024 * 1024)} MB)，请使用系统默认应用打开。`,
      };
    }
    const buf = await fsp.readFile(targetCanon);
    try {
      if (classified.kind === "docx") {
        const { blocks, plainText } = parseDocxBuffer(buf);
        return { ...base, docBlocks: blocks, text: plainText };
      }
      if (classified.kind === "xlsx") {
        const sheets = parseXlsxBuffer(buf);
        return { ...base, sheets };
      }
      if (classified.kind === "pptx") {
        const slides = parsePptxBuffer(buf);
        return { ...base, slides };
      }
      const entries = readZipCentralDirectory(buf);
      return {
        ...base,
        archiveEntries: entries.slice(0, MAX_ARCHIVE_ENTRIES).map((e) => ({
          name: e.name,
          compressedSize: e.compressedSize,
          uncompressedSize: e.uncompressedSize,
          isDir: e.isDir,
        })),
        truncated: entries.length > MAX_ARCHIVE_ENTRIES,
      };
    } catch (err) {
      return {
        ...base,
        parseError: err instanceof Error ? err.message : String(err),
        hexPreview: formatHexPreview(buf),
      };
    }
  }

  // 6. Structured Text (CSV/TSV, JSON, JSONL)
  if (classified.kind === "csv" || classified.kind === "json" || classified.kind === "jsonl") {
    const cap = classified.kind === "json" ? MAX_JSON_BYTES : MAX_TEXT_BYTES;
    const rawBuf = await readHeadBytes(targetCanon, Math.min(stat.size, cap));
    if (looksBinary(rawBuf)) {
      return {
        ...base,
        kind: "binary",
        mimeType: "application/octet-stream",
        hexPreview: formatHexPreview(rawBuf),
      };
    }
    const truncated = stat.size > cap;
    const text = rawBuf.toString("utf8");
    const lineCount = text.length === 0 ? 0 : text.split("\n").length;

    if (classified.kind === "csv") {
      return {
        ...base,
        text,
        truncated,
        lineCount,
        table: parseCsvTable(text, ext),
      };
    }

    if (classified.kind === "json") {
      if (truncated) {
        return {
          ...base,
          text,
          truncated: true,
          lineCount,
          parseError: "JSON 文件超过 2 MB，已截断为原始文本预览。",
        };
      }
      try {
        const parsedJson = JSON.parse(text);
        return { ...base, text, truncated: false, lineCount, parsedJson };
      } catch (err) {
        return {
          ...base,
          text,
          truncated: false,
          lineCount,
          parseError: err instanceof Error ? err.message : String(err),
        };
      }
    }

    // JSONL / NDJSON
    const nonEmptyLines = text.split(/\r?\n/).filter((l) => l.trim().length > 0);
    const jsonlRows: unknown[] = [];
    for (const lineStr of nonEmptyLines.slice(0, MAX_JSONL_PREVIEW_ROWS)) {
      try {
        jsonlRows.push(JSON.parse(lineStr));
      } catch {
        jsonlRows.push({ _raw: lineStr });
      }
    }
    return {
      ...base,
      text,
      truncated: truncated || nonEmptyLines.length > MAX_JSONL_PREVIEW_ROWS,
      lineCount,
      jsonlRows,
    };
  }

  // 7. Markdown, HTML, Code, Plain Text — or unknown extension auto-sniffed as UTF-8 text vs binary
  const sampleSize = Math.min(stat.size, MAX_TEXT_BYTES);
  const rawBuf = await readHeadBytes(targetCanon, sampleSize);

  if (classified.kind === "binary") {
    // Auto-detect plain text files with uncommon or missing extensions (e.g. .conf, .txt-like, scripts with shebang)
    if (rawBuf.length > 0 && !looksBinary(rawBuf)) {
      const text = rawBuf.toString("utf8");
      const firstLine = text.split("\n", 1)[0] || "";
      const language = firstLine.startsWith("#!")
        ? firstLine.includes("python")
          ? "python"
          : firstLine.includes("node")
            ? "javascript"
            : "bash"
        : "text";
      return {
        ...base,
        kind: language === "text" ? "text" : "code",
        mimeType: "text/plain",
        language,
        text,
        truncated: stat.size > MAX_TEXT_BYTES,
        lineCount: text.split("\n").length,
      };
    }
    return {
      ...base,
      hexPreview: formatHexPreview(rawBuf),
    };
  }

  if (looksBinary(rawBuf)) {
    return {
      ...base,
      kind: "binary",
      mimeType: "application/octet-stream",
      hexPreview: formatHexPreview(rawBuf),
    };
  }

  const text = rawBuf.toString("utf8");
  return {
    ...base,
    text,
    truncated: stat.size > MAX_TEXT_BYTES,
    lineCount: text.length === 0 ? 0 : text.split("\n").length,
  };
}

const MAX_VISION_IMAGE_BYTES = 10 * 1024 * 1024; // 10 MB per image sent inline to LLM

// FileReader sometimes reports application/octet-stream for a pasted image.
// Use the bytes both when naming a saved file and when building a provider request.
function visionImageExtension(bytes: Buffer): string | undefined {
  if (bytes.length < 12) return;
  if (
    bytes.readUInt32BE(0) === 0x89504e47 &&
    bytes.readUInt32BE(4) === 0x0d0a1a0a &&
    bytes.includes("IEND", 24) &&
    extractImageDimensions(bytes, ".png")
  )
    return ".png";
  if (
    bytes.readUInt16BE(0) === 0xffd8 &&
    bytes.includes(Buffer.from([0xff, 0xd9]), 2) &&
    extractImageDimensions(bytes, ".jpg")
  )
    return ".jpg";
  if (
    /^GIF8[79]a$/.test(bytes.toString("latin1", 0, 6)) &&
    bytes.includes(0x3b, 12) &&
    extractImageDimensions(bytes, ".gif")
  )
    return ".gif";
  if (
    bytes.toString("latin1", 0, 4) === "RIFF" &&
    bytes.toString("latin1", 8, 12) === "WEBP" &&
    bytes.readUInt32LE(4) + 8 <= bytes.length &&
    extractImageDimensions(bytes, ".webp")
  )
    return ".webp";
}

function validateVisionImage(bytes: Buffer) {
  if (bytes.length > MAX_VISION_IMAGE_BYTES) throw previewError("EFBIG", "Image exceeds 10 MB");
  const ext = visionImageExtension(bytes);
  if (!ext) throw previewError("EFORMAT", "Invalid image. Use PNG, JPEG, GIF or WebP.");
  return { mimeType: IMAGE_MIMES[ext], base64: bytes.toString("base64") };
}

/** Only call after resolving the canonical path under the caller's file access policy. */
export async function readVisionImageFile(targetCanon: string, signal?: AbortSignal) {
  const stat = await statPreviewFile(targetCanon);
  if (stat.size > MAX_VISION_IMAGE_BYTES) throw previewError("EFBIG", "Image exceeds 10 MB");
  return validateVisionImage(await fsp.readFile(targetCanon, { signal }));
}

export function visionImageFromBase64(data: string, name: string): ImageAttachmentRef {
  if (Buffer.byteLength(data, "base64") > MAX_VISION_IMAGE_BYTES) {
    throw previewError("EFBIG", "Image exceeds 10 MB");
  }
  if (data.length % 4 === 1 || !/^[a-z0-9+/]+={0,2}$/i.test(data)) {
    throw previewError("EFORMAT", "Invalid base64 image data");
  }
  return { path: name, name, ...validateVisionImage(Buffer.from(data, "base64")) };
}

export interface SavedPastedImageResult {
  path: string;
  name: string;
  mimeType: string;
  size: number;
  dimensions?: { width: number; height: number };
}

/**
 * Persists a clipboard-pasted (or dropped binary) image cleanly under `storageDir/pasted-images/`
 * so localStorage and sessions.json never bloat with raw multi-MB base64 blobs.
 */
export async function savePastedImageToDir(
  storageDir: string,
  params: { dataBase64: string; mimeType?: string; suggestedName?: string }
): Promise<SavedPastedImageResult> {
  const rawB64 = (params.dataBase64 || "")
    .trim()
    .replace(/^data:[^,]*;base64,/i, "")
    .replace(/\s/g, "");
  if (!rawB64) throw new Error("粘贴的图片内容为空");
  if (Buffer.byteLength(rawB64, "base64") > MAX_VISION_IMAGE_BYTES) {
    throw new Error("单张图片最多 10 MB，请压缩后再试。");
  }
  if (rawB64.length % 4 === 1 || !/^[a-z0-9+/]+={0,2}$/i.test(rawB64)) {
    throw new Error("图片数据无效，请重新复制后粘贴。");
  }
  const buf = Buffer.from(rawB64, "base64");
  const ext = visionImageExtension(buf);
  if (!ext) throw new Error("图片损坏或格式不支持，请使用 PNG、JPEG、GIF 或 WebP。");
  const mime = IMAGE_MIMES[ext];
  const dir = path.join(storageDir, "pasted-images");
  await fsp.mkdir(dir, { recursive: true });

  const safeStem = (params.suggestedName || "")
    .replace(/\.[^.]+$/, "")
    .replace(/[^a-zA-Z0-9_\u4e00-\u9fff-]+/g, "-")
    .replace(/^-+|-+$/g, "")
    .slice(0, 32);
  const ts = new Date()
    .toISOString()
    .replace(/[-:T.Z]/g, "")
    .slice(0, 14);
  const rand = Math.random().toString(36).slice(2, 10);
  const name = `${safeStem || "paste"}-${ts}-${rand}${ext}`;
  const fullPath = path.join(dir, name);
  await fsp.writeFile(fullPath, buf, { flag: "wx", mode: 0o600 });

  const dimensions = extractImageDimensions(buf, ext);
  return {
    path: fullPath,
    name,
    mimeType: mime,
    size: buf.length,
    ...(dimensions ? { dimensions } : {}),
  };
}

/** Infer a vision-compatible MIME type for an attachment if it is an image file */
export function detectImageMimeType(filePath: string, explicitMime?: string): string | null {
  const lowerMime = (explicitMime || "").trim().toLowerCase();
  if (lowerMime.startsWith("image/")) {
    if (lowerMime === "image/jpg") return "image/jpeg";
    return lowerMime;
  }
  const ext = path.extname(filePath.trim()).toLowerCase();
  if (IMAGE_MIMES[ext]) return IMAGE_MIMES[ext];
  if (ext === ".svg") return "image/svg+xml";
  return null;
}

/**
 * Hydrates `base64` on recent `role: "user"` image attachments directly from disk right
 * before calling an LLM provider, keeping `sessions.json` lightweight while sending real
 * multimodal payloads (OpenAI `image_url`, Anthropic `image`, Gemini `inlineData`).
 */
export async function hydrateMultimodalMessages(
  messages: MiddleMessage[],
  workspaceRoot: string,
  allowOutsideRoot = true,
  allowedExtraDirs: string[] = [],
  options: {
    selectedFiles?: ReadonlySet<string>;
    requiredPaths?: ReadonlySet<string>;
    /** Space for tool results already validated in memory. New user input wins. */
    reservedImageSlots?: number;
    isZh?: boolean;
    signal?: AbortSignal;
  } = {}
): Promise<MiddleMessage[]> {
  const { requiredPaths, isZh = true, signal } = options;
  if (requiredPaths && requiredPaths.size > MAX_VISION_IMAGES_PER_REQUEST) {
    throw new Error(isZh ? "一次最多发送 8 张图片，请分批发送。" : "Send up to 8 images at a time.");
  }
  // Identify which user messages carry images; hydrate up to the most recent MAX_VISION_IMAGES_PER_REQUEST images
  const slots: Array<{ msgIdx: number; imgIdx: number; ref: ImageAttachmentRef }> = [];
  for (let i = 0; i < messages.length; i++) {
    const m = messages[i];
    if (m.role === "user" && Array.isArray(m.images) && m.images.length > 0) {
      for (let j = 0; j < m.images.length; j++) {
        slots.push({ msgIdx: i, imgIdx: j, ref: m.images[j] });
      }
    }
  }
  if (slots.length === 0 && !requiredPaths?.size) return messages;

  // If sanitization merged a retry into an older user message its attachment
  // may no longer be at the end. Reserve a slot for each newly submitted path.
  const required = new Map<string, (typeof slots)[number]>();
  for (const slot of slots) {
    if (requiredPaths?.has(slot.ref.path)) required.set(slot.ref.path, slot);
  }
  if (required.size !== (requiredPaths?.size ?? 0)) {
    throw new Error(
      isZh ? "本次输入缺少图片，请重新添加后发送。" : "An input image is missing. Attach it again."
    );
  }
  const activeSlots = [...required.values()];
  const limit = MAX_VISION_IMAGES_PER_REQUEST - Math.max(0, options.reservedImageSlots ?? 0);
  for (let i = slots.length - 1; i >= 0 && activeSlots.length < limit; i--) {
    if (required.get(slots[i].ref.path) !== slots[i]) activeSlots.push(slots[i]);
  }
  const resolveFile = await previewScope(workspaceRoot, {
    allowOutsideRoot,
    allowedExtraDirs,
    selectedFiles: options.selectedFiles,
  });
  const hydratedByKey = new Map<string, ImageAttachmentRef>();

  for (const slot of activeSlots) {
    signal?.throwIfAborted();
    const key = `${slot.msgIdx}:${slot.imgIdx}`;
    const ref = slot.ref;
    try {
      const image = ref.base64
        ? validateVisionImage(Buffer.from(ref.base64, "base64"))
        : await readVisionImageFile((await resolveFile(ref.path)).targetCanon, signal);
      hydratedByKey.set(key, { ...ref, ...image });
    } catch (error) {
      signal?.throwIfAborted();
      if (required.get(ref.path) !== slot) continue;
      const name = ref.name || path.basename(ref.path);
      const code = (error as NodeJS.ErrnoException).code;
      switch (code) {
        case "EFBIG":
          throw new Error(
            name + (isZh ? " 单张图片最多 10 MB，请压缩后再试。" : " exceeds 10 MB. Compress it and retry.")
          );
        case "EFORMAT":
          throw new Error(
            name +
              (isZh
                ? " 图片损坏或格式不支持，请使用 PNG、JPEG、GIF 或 WebP。"
                : " is invalid or unsupported. Use PNG, JPEG, GIF or WebP.")
          );
        case "EOUTSIDE":
        case "EPERM":
        case "EACCES":
          throw new Error(
            name + (isZh ? " 没有读取权限，请重新选择图片。" : " is not accessible. Select it again.")
          );
        default:
          throw new Error(
            name +
              (isZh ? " 图片不存在或无法读取，请重新添加。" : " is missing or unreadable. Attach it again.")
          );
      }
    }
  }

  return messages.map((m, i) => {
    if (m.role !== "user" || !m.images || m.images.length === 0) return m;
    const hydratedImages: ImageAttachmentRef[] = [];
    for (let j = 0; j < m.images.length; j++) {
      const h = hydratedByKey.get(`${i}:${j}`);
      if (h?.base64) hydratedImages.push(h);
    }
    if (hydratedImages.length === 0) {
      const { images: _drop, ...rest } = m;
      return rest;
    }
    return { ...m, images: hydratedImages };
  });
}
