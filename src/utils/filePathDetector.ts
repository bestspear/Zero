export type DetectedFileCategory =
  | "image"
  | "pdf"
  | "spreadsheet"
  | "document"
  | "presentation"
  | "archive"
  | "audio"
  | "video"
  | "data"
  | "markdown"
  | "code"
  | "text";

export interface DetectedFilePath {
  raw: string;
  path: string;
  line?: number;
  endLine?: number;
  extension: string;
  category: DetectedFileCategory;
}

export type PathTextSegment =
  | { type: "text"; value: string }
  | { type: "file"; file: DetectedFilePath };

const EXTENSION_CATEGORY: Record<string, DetectedFileCategory> = {
  // Images
  png: "image",
  jpg: "image",
  jpeg: "image",
  gif: "image",
  webp: "image",
  bmp: "image",
  ico: "image",
  avif: "image",
  svg: "image",
  tif: "image",
  tiff: "image",

  // PDF
  pdf: "pdf",

  // Spreadsheets & tabular
  xlsx: "spreadsheet",
  xls: "spreadsheet",
  csv: "spreadsheet",
  tsv: "spreadsheet",

  // Documents
  docx: "document",
  doc: "document",
  rtf: "document",

  // Presentations
  pptx: "presentation",
  ppt: "presentation",

  // Archives
  zip: "archive",
  jar: "archive",
  war: "archive",
  apk: "archive",
  whl: "archive",
  epub: "archive",
  tar: "archive",
  gz: "archive",
  tgz: "archive",
  "7z": "archive",
  rar: "archive",

  // Audio
  mp3: "audio",
  wav: "audio",
  ogg: "audio",
  m4a: "audio",
  flac: "audio",
  aac: "audio",
  opus: "audio",

  // Video
  mp4: "video",
  webm: "video",
  mov: "video",
  m4v: "video",
  ogv: "video",

  // Structured Data
  json: "data",
  jsonc: "data",
  geojson: "data",
  jsonl: "data",
  ndjson: "data",
  yaml: "data",
  yml: "data",
  toml: "data",
  xml: "data",
  plist: "data",

  // Markdown
  md: "markdown",
  mdx: "markdown",
  markdown: "markdown",

  // Code
  ts: "code",
  tsx: "code",
  mts: "code",
  cts: "code",
  js: "code",
  jsx: "code",
  mjs: "code",
  cjs: "code",
  py: "code",
  go: "code",
  rs: "code",
  java: "code",
  kt: "code",
  kts: "code",
  swift: "code",
  c: "code",
  h: "code",
  cc: "code",
  cpp: "code",
  cxx: "code",
  hpp: "code",
  cs: "code",
  rb: "code",
  php: "code",
  lua: "code",
  scala: "code",
  dart: "code",
  zig: "code",
  sh: "code",
  bash: "code",
  zsh: "code",
  fish: "code",
  ps1: "code",
  bat: "code",
  cmd: "code",
  sql: "code",
  html: "code",
  htm: "code",
  css: "code",
  scss: "code",
  sass: "code",
  less: "code",
  vue: "code",
  svelte: "code",
  astro: "code",
  graphql: "code",
  gql: "code",
  proto: "code",
  tf: "code",
  hcl: "code",
  nix: "code",
  diff: "code",
  patch: "code",
  ini: "code",
  conf: "code",
  cfg: "code",
  env: "code",
  cmake: "code",

  // Plain text
  txt: "text",
  log: "text",
  out: "text",
  err: "text",
  srt: "text",
  vtt: "text",
  ics: "text",
  lock: "text",
};

const KNOWN_EXTENSIONLESS_FILENAMES = new Set([
  "dockerfile",
  "makefile",
  "gemfile",
  "procfile",
  "rakefile",
  "license",
  "readme",
  "changelog",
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
]);

/** Common framework / JS expression tokens that resemble bare filenames without a slash */
const AMBIGUOUS_BARE_TOKENS = new Set([
  "node.js",
  "next.js",
  "vue.js",
  "react.js",
  "nuxt.js",
  "three.js",
  "chart.js",
  "d3.js",
  "p5.js",
  "express.js",
  "nest.js",
  "electron.js",
  "svelte.js",
  "solid.js",
  "alpine.js",
  "moment.js",
  "day.js",
  "anime.js",
  "pixi.js",
  "tone.js",
  "fabric.js",
  "paper.js",
  "leaflet.js",
  "backbone.js",
  "ember.js",
  "ember.ts",
  "angular.js",
  "remix.js",
  "astro.js",
  "console.log",
  "math.log",
  "logger.log",
  "res.json",
  "req.json",
  "response.json",
  "request.json",
  "process.env",
  "import.meta.env",
  "window.env",
  "bun.sh",
]);

export function getFileCategory(extOrName: string): DetectedFileCategory {
  const clean = extOrName.replace(/^\./, "").toLowerCase();
  return EXTENSION_CATEGORY[clean] ?? "text";
}

function extractLineRange(input: string): {
  pathPart: string;
  line?: number;
  endLine?: number;
} {
  let s = input;
  let line: number | undefined;
  let endLine: number | undefined;

  const hashMatch = s.match(/#L(\d+)(?:-L?(\d+))?$/i);
  if (hashMatch && hashMatch.index !== undefined) {
    line = Number(hashMatch[1]);
    if (hashMatch[2]) endLine = Number(hashMatch[2]);
    s = s.slice(0, hashMatch.index);
  } else {
    const colonRange = s.match(/:(\d+)-(\d+)$/);
    if (colonRange && colonRange.index && colonRange.index > 2) {
      line = Number(colonRange[1]);
      endLine = Number(colonRange[2]);
      s = s.slice(0, colonRange.index);
    } else {
      const colonLineCol = s.match(/:(\d+)(?::\d+)?$/);
      if (colonLineCol && colonLineCol.index && colonLineCol.index > 2) {
        line = Number(colonLineCol[1]);
        s = s.slice(0, colonLineCol.index);
      }
    }
  }

  if (line !== undefined && (!Number.isFinite(line) || line < 1)) line = undefined;
  if (endLine !== undefined && (!Number.isFinite(endLine) || endLine < 1)) endLine = undefined;
  if (line !== undefined && endLine !== undefined && endLine < line) {
    const tmp = line;
    line = endLine;
    endLine = tmp;
  }

  return { pathPart: s, line, endLine };
}

function getBaseName(p: string): string {
  const normalized = p.replace(/\\/g, "/").replace(/\/+$/, "");
  const idx = normalized.lastIndexOf("/");
  return idx >= 0 ? normalized.slice(idx + 1) : normalized;
}

function getExtension(baseName: string): string {
  const dot = baseName.lastIndexOf(".");
  if (dot <= 0 || dot === baseName.length - 1) return "";
  return baseName.slice(dot + 1).toLowerCase();
}

/**
 * Validate whether a candidate string (e.g. inline code span or link target)
 * represents a real local file path.
 */
export function parseFilePathRef(
  rawInput: string,
  options: { allowBareFilename?: boolean } = {}
): DetectedFilePath | null {
  const allowBareFilename = options.allowBareFilename ?? true;
  const trimmed = rawInput.trim();
  if (!trimmed || trimmed.length > 512) return null;
  if (/[\r\n\t]/.test(trimmed)) return null;

  // Exclude external URLs & email addresses
  if (/^(https?:|ftp:|mailto:|ws:|wss:|data:|javascript:|vbscript:)/i.test(trimmed)) {
    return null;
  }
  if (/^[^\s/\\]+@[^\s/\\]+\.[A-Za-z]{2,}$/.test(trimmed)) {
    return null;
  }

  // Handle file:// URI
  let working = trimmed;
  let isFileUri = false;
  if (/^file:\/\//i.test(working)) {
    isFileUri = true;
    working = working.replace(/^file:\/\/localhost/i, "").replace(/^file:\/\//i, "");
    if (/^\/[a-zA-Z]:[\\/]/.test(working)) {
      working = working.slice(1);
    }
    if (working.includes("%")) {
      try {
        working = decodeURIComponent(working);
      } catch {
        // Keep raw if malformed
      }
    }
  }

  const { pathPart, line, endLine } = extractLineRange(working);
  const cleaned = pathPart.trim();
  if (!cleaned) return null;
  // Directory-only paths ending with slash are not file previews
  if (cleaned.endsWith("/") || cleaned.endsWith("\\")) return null;
  // Reject shell flags, glob patterns, or code expressions
  if (/[*?<>"|{}()[\];$&!~`^]/.test(cleaned.replace(/^~/, ""))) return null;

  const hasPathSep =
    cleaned.startsWith("/") ||
    cleaned.startsWith("~/") ||
    cleaned.startsWith("./") ||
    cleaned.startsWith("../") ||
    /^[A-Za-z]:[\\/]/.test(cleaned) ||
    cleaned.includes("/") ||
    cleaned.includes("\\");

  if (!hasPathSep && !allowBareFilename) return null;

  const baseName = getBaseName(cleaned);
  if (!baseName || baseName === "." || baseName === "..") return null;

  const lowerBase = baseName.toLowerCase();
  const ext = getExtension(baseName);

  // Reject ambiguous bare names like `console.log`, `next.js`, `res.json`, `process.env`
  if (!hasPathSep && AMBIGUOUS_BARE_TOKENS.has(lowerBase)) {
    return null;
  }

  // For paths without `file://`, require either a recognized file extension or a well-known extensionless filename
  if (!isFileUri) {
    const knownExt = Boolean(ext && EXTENSION_CATEGORY[ext]);
    const knownSpecial =
      KNOWN_EXTENSIONLESS_FILENAMES.has(lowerBase) || lowerBase.startsWith(".env.");

    if (!knownExt && !knownSpecial) {
      return null;
    }

    // For relative paths with slashes (not starting with /, ~/, ./, ../, or Drive:\),
    // guard against false positives like `foo/bar.com` (already excluded by knownExt) or `a/b`
    if (hasPathSep && !cleaned.startsWith("/") && !cleaned.startsWith("~/") && !cleaned.startsWith("./") && !cleaned.startsWith("../") && !/^[A-Za-z]:[\\/]/.test(cleaned)) {
      // Disallow leading dots-only or weird double slashes like `http://` remnants
      if (cleaned.includes("://") || cleaned.startsWith(":")) return null;
    }
  }

  const category = ext ? getFileCategory(ext) : "text";
  return {
    raw: trimmed,
    path: cleaned,
    ...(line !== undefined ? { line } : {}),
    ...(endLine !== undefined ? { endLine } : {}),
    extension: ext ? `.${ext}` : "",
    category,
  };
}

/**
 * Scanner regex used to tokenize plain prose into text + detected file paths.
 * Branch 1 & 2 match URLs and emails FIRST so they are preserved untouched as plain text.
 * Branch 3 matches `file://` URIs.
 * Branch 4 matches explicit absolute / home / Windows / dot-relative paths ending in an extension (+ optional :line / #Lline)
 *          or well-known extensionless dotfiles (Dockerfile, Makefile, .env, etc.), cleanly stopping before glued CJK prose.
 * Branch 5 matches multi-segment relative paths (`dir/sub/file.ext:10-20`).
 * Branch 6 matches bare filenames (`report.pdf`, `App.tsx:42`).
 */
const SEG_CHAR = String.raw`[^\s<>()[\]"'\x60,;:!?，。；：！？（）【】《》「」『』/\\]`;
const LOC_SUFFIX = String.raw`(?::\d+(?:-\d+|:\d+)?|#L\d+(?:-L?\d+)?)?`;
const END_BOUNDARY = String.raw`(?![A-Za-z0-9_.\\/-])`;
const SPECIAL_BASENAME = String.raw`(?:Dockerfile|Makefile|Gemfile|Procfile|Rakefile|LICENSE|README|CHANGELOG|\.gitignore|\.gitattributes|\.dockerignore|\.npmignore|\.editorconfig|\.env(?:\.[A-Za-z0-9_-]+)?)`;

const SAFE_PROSE_REGEX = new RegExp(
  [
    String.raw`(?<url>(?:https?|ftp|wss?|mailto|data):[^\s<>()[\]"'）】，。；：]+)`,
    String.raw`(?<email>[A-Za-z0-9._%+-]+@[A-Za-z0-9.-]+\.[A-Za-z]{2,})`,
    String.raw`(?<fileUri>file:\/\/[^\s<>()[\]"'）】，。；：]+)`,
    String.raw`(?<explicitPath>(?:\/|~\/|\.\.?\/|[A-Za-z]:[\\/])(?:${SEG_CHAR}+[\\/])*?(?:${SEG_CHAR}+?\.[A-Za-z0-9]{1,10}${LOC_SUFFIX}${END_BOUNDARY}|${SPECIAL_BASENAME}${LOC_SUFFIX}${END_BOUNDARY}))`,
    String.raw`(?<relPath>(?:[A-Za-z0-9_.-]+(?:[\\/]${SEG_CHAR}+)*?[\\/](?:${SEG_CHAR}+?\.[A-Za-z0-9]{1,10}${LOC_SUFFIX}${END_BOUNDARY}|${SPECIAL_BASENAME}${LOC_SUFFIX}${END_BOUNDARY})))`,
    String.raw`(?<bareFile>[A-Za-z0-9_][A-Za-z0-9_.-]*\.[A-Za-z0-9]{1,10}${LOC_SUFFIX}${END_BOUNDARY})`,
  ].join("|"),
  "g"
);

const TRAILING_PUNCT_RE = /[.,;:!?'"）)】】》」』]+$/;

function trimTrailingPunctuation(token: string): { core: string; trailing: string } {
  // Preserve trailing :line / #Lline; strip trailing sentence punctuation
  let core = token;
  let trailing = "";
  while (core.length > 0) {
    const m = core.match(TRAILING_PUNCT_RE);
    if (!m) break;
    trailing = m[0] + trailing;
    core = core.slice(0, -m[0].length);
  }
  return { core, trailing };
}

/**
 * Split a plain text node (inside paragraphs, list items, table cells, blockquotes)
 * into alternating text and clickable detected file path segments.
 */
export function splitTextWithFilePaths(text: string): PathTextSegment[] {
  if (!text || text.length < 3) {
    return [{ type: "text", value: text }];
  }

  const segments: PathTextSegment[] = [];
  let lastIndex = 0;

  SAFE_PROSE_REGEX.lastIndex = 0;
  let match: RegExpExecArray | null;

  const pushText = (val: string) => {
    if (!val) return;
    const prev = segments[segments.length - 1];
    if (prev && prev.type === "text") {
      prev.value += val;
    } else {
      segments.push({ type: "text", value: val });
    }
  };

  while ((match = SAFE_PROSE_REGEX.exec(text)) !== null) {
    const full = match[0];
    const start = match.index;
    const end = start + full.length;
    const groups = match.groups || {};

    // Skip URLs and emails as plain text
    if (groups.url || groups.email) {
      pushText(text.slice(lastIndex, end));
      lastIndex = end;
      continue;
    }

    // Check preceding character boundary to avoid slicing identifiers/URLs/paths in half
    const prevChar = start > 0 ? text[start - 1] : "";
    if (groups.explicitPath && /[A-Za-z0-9_.:/-]/.test(prevChar)) {
      pushText(text.slice(lastIndex, end));
      lastIndex = end;
      continue;
    }
    if ((groups.relPath || groups.bareFile) && /[A-Za-z0-9_@./\\:-]/.test(prevChar)) {
      pushText(text.slice(lastIndex, end));
      lastIndex = end;
      continue;
    }

    const { core, trailing } = trimTrailingPunctuation(full);
    const nextChar = text[end - trailing.length] || "";

    // Reject method invocations like `console.log(` or `res.json(`
    if (groups.bareFile && nextChar === "(") {
      pushText(text.slice(lastIndex, end));
      lastIndex = end;
      continue;
    }

    const parsed = parseFilePathRef(core, { allowBareFilename: true });
    if (!parsed) {
      pushText(text.slice(lastIndex, end));
      lastIndex = end;
      continue;
    }

    if (start > lastIndex) {
      pushText(text.slice(lastIndex, start));
    }
    segments.push({ type: "file", file: parsed });
    if (trailing) {
      pushText(trailing);
    }
    lastIndex = end;
  }

  if (lastIndex < text.length) {
    pushText(text.slice(lastIndex));
  }

  return segments.length > 0 ? segments : [{ type: "text", value: text }];
}

/** Format a compact display label for a file chip inside conversation prose */
export function formatCompactFileLabel(file: DetectedFilePath): string {
  const norm = file.path.replace(/\\/g, "/");
  const parts = norm.split("/").filter(Boolean);
  let label: string;
  if (parts.length <= 2) {
    label = norm;
  } else {
    label = `…/${parts.slice(-2).join("/")}`;
  }
  if (file.line !== undefined) {
    label += file.endLine !== undefined ? `:${file.line}-${file.endLine}` : `:${file.line}`;
  }
  return label;
}
