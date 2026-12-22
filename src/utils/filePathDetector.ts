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

export type PathTextSegment = { type: "text"; value: string } | { type: "file"; file: DetectedFilePath };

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
  return Object.hasOwn(EXTENSION_CATEGORY, clean) ? EXTENSION_CATEGORY[clean] : "text";
}

// Share the complete location grammar with the prose scanner. Otherwise
// "src/a.ts:4:2-8:3" can be truncated to the nonexistent "src/a.ts:4:2-8".
const LOCATION_PATTERN = String.raw`(?:#L|:L?)(\d+)(?:[C:]\d+)?(?:-L?(\d+)(?:[C:]\d+)?)?`;
const LOCATION = new RegExp(LOCATION_PATTERN + "$", "i");

function extractLineRange(input: string): {
  pathPart: string;
  line?: number;
  endLine?: number;
} {
  const match = input.match(LOCATION);
  if (!match?.index) return { pathPart: input };
  let line = Number(match[1]);
  let endLine = Number(match[2]);
  if (Number.isSafeInteger(endLine) && endLine > 0 && endLine < line) [line, endLine] = [endLine, line];
  return {
    pathPart: input.slice(0, match.index),
    line: Number.isSafeInteger(line) && line > 0 ? line : undefined,
    endLine: Number.isSafeInteger(endLine) && endLine > 0 ? endLine : undefined,
  };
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

/** Models sometimes leave a literal '#' unescaped in a local filename.
 * Preserve it only when it completes a filename, not after a complete file
 * or a query. Encoded %23 is always literal and decoded by the caller. */
function localLinkTarget(value: string): string {
  const [base, suffix] = value.split("?", 1)[0].split("#", 2);
  if (!base) return "";
  let path = base;
  if (suffix) {
    const name = getBaseName(base);
    if (
      (!getExtension(name) || /(?:\s|%20)$/.test(name)) &&
      !KNOWN_EXTENSIONLESS_FILENAMES.has(name.toLowerCase()) &&
      Object.hasOwn(EXTENSION_CATEGORY, getExtension(getBaseName(suffix)))
    ) {
      path += "#" + suffix;
    }
  }
  const anchor = value.slice(path.length).replace(/^\?[^#]*/, "");
  return path + (anchor.match(LOCATION)?.index === 0 ? anchor : "");
}

/** A Markdown destination is an encoded URL. A plain code span can name a file
 * with a literal # or %, so do not decode it as an URL. */
export function parseFilePathRef(
  rawInput: string,
  options: { allowBareFilename?: boolean; markdownLink?: boolean } = {}
): DetectedFilePath | null {
  if (typeof rawInput !== "string") return null;
  const raw = rawInput.trim();
  if (!raw || raw.length > 4096 || /[\u0000-\u001f]/.test(raw)) return null;
  let target = raw;
  if (/^(["'`]).*\1$/.test(target)) target = target.slice(1, -1);
  // React Markdown encodes backticks and Windows separators before rendering.
  if (options.markdownLink) target = target.replace(/^%60(.+)%60$/i, "$1").replace(/^([a-z]):%5c/i, "$1:\\");
  const fileUri = /^file:\//i.test(target);
  if (fileUri) {
    // Only local file URIs are valid. Do not reinterpret the host as a folder.
    if (/^file:\/\/(?!localhost\/|\/)/i.test(target)) return null;
    target = target.replace(/^file:(?:\/\/(?:localhost)?)?/i, "").replace(/^\/(?=[a-z]:[\\/])/i, "");
  } else if (
    /^\/\/|^\\\\/.test(target) ||
    (/^[a-z][\w+.-]*:/i.test(target) &&
      !/^[a-z]:[\\/]/i.test(target) &&
      target.match(LOCATION)?.index !== target.indexOf(":"))
  ) {
    return null;
  }

  const isLink = options.markdownLink || fileUri;
  // Preserve line anchors, discard other link fragments and cache-busting queries.
  // Parse the suffix BEFORE decoding so a literal %23 in a name is not a fragment.
  if (isLink) target = localLinkTarget(target);
  const { pathPart, line, endLine } = extractLineRange(target);
  let cleaned = pathPart.trim();
  if (isLink && cleaned.includes("%")) {
    try {
      cleaned = decodeURIComponent(cleaned);
    } catch {
      // An unescaped % in a filename is legal.
    }
  }
  if (!cleaned || /[\u0000-\u001f]/.test(cleaned) || /[\\/]$/.test(cleaned)) return null;
  if (/(?:^|[\\/])(?:\.{3,}|…)[\\/]/.test(cleaned)) return null;
  if (!isLink) {
    if (/[*?<>"|{}`^]|\$[\w({]|(?:^|\s)[;&!]|\[\w+-\w+\]/.test(cleaned)) return null;
    // Shell snippets such as "cat result.md" and "node ./scripts/build.js"
    // have a real extension but are never the name of the output file.
    if (
      /^(?:[-+]|(?:cat|cd|cp|mv|rm|ls|chmod|touch|mkdir|head|tail|less|more|grep|rg|find|echo|open|curl|wget|git|npm|npx|pnpm|yarn|node|deno|bun|bash|sh|zsh|python\d*(?:\.\d+)?|pip|java|go|ruby|cargo|read|write|edit|delete|source|import|from|export|sudo|docker)\s)/i.test(
        cleaned
      )
    )
      return null;
    if (/(?:^|\s)(?:\w+=|--?\w)|\s(?:\.\.?|~)?\/|\s[\w.]+:\/\/|^[\d]+[.)]\s|^[^\\/]+：/.test(cleaned))
      return null;
    if (/^[^\s/\\]+@[^\s/\\]+\.[A-Za-z]{2,}$/.test(cleaned)) return null;
  }

  const hasPathSep = /[\\/]/.test(cleaned);
  if (!hasPathSep && options.allowBareFilename === false) return null;
  const baseName = getBaseName(cleaned);
  if (!baseName || baseName === "." || baseName === "..") return null;
  const lowerBase = baseName.toLowerCase();
  const ext = getExtension(baseName);
  if (!isLink) {
    if (!hasPathSep && AMBIGUOUS_BARE_TOKENS.has(lowerBase)) return null;
    if (
      !Object.hasOwn(EXTENSION_CATEGORY, ext) &&
      !KNOWN_EXTENSIONLESS_FILENAMES.has(lowerBase) &&
      !lowerBase.startsWith(".env.")
    )
      return null;
    if (cleaned.includes("://") || cleaned.startsWith(":")) return null;
  }

  return {
    raw,
    path: cleaned,
    ...(line !== undefined ? { line } : {}),
    ...(endLine !== undefined ? { endLine } : {}),
    extension: ext ? `.${ext}` : "",
    category: ext ? getFileCategory(ext) : "text",
  };
}

/** A document link is relative to its containing folder, not to the chat
 * selected when the user later opens the link. Leave '..' for the filesystem. */
export function relativeToDocument(filePath: string, baseDir?: string): string {
  if (!baseDir || baseDir === "." || /^(?:[\\/]|~[\\/]|[a-z]:[\\/])/i.test(filePath)) return filePath;
  return `${baseDir.replace(/[\\/]+$/, "")}/${filePath.replace(/^\.[\\/]/, "")}`;
}

/** Keep the scan bounded and anchored at a token boundary. Otherwise a long
 * unbroken console log or data URL can be retried at every single byte. */
const SEG_CHAR = String.raw`[^\s<>()[\]"'\x60,;:!?，。、；：！？（）【】《》「」『』/\\]`;
const LOC_SUFFIX = `(?:${LOCATION_PATTERN})?`;
const END_BOUNDARY = String.raw`(?![A-Za-z0-9_+\\/-]|\.[\w.])`;
const SPECIAL_BASENAME = String.raw`(?:Dockerfile|Makefile|Gemfile|Procfile|Rakefile|LICENSE|README|CHANGELOG|\.gitignore|\.gitattributes|\.dockerignore|\.npmignore|\.editorconfig|\.env(?:\.[A-Za-z0-9_-]+)?)`;
const FILENAME = String.raw`(?:${SEG_CHAR}+?\.[A-Za-z0-9]{1,10}|${SPECIAL_BASENAME})${LOC_SUFFIX}${END_BOUNDARY}`;
const START_BOUNDARY = String.raw`(?<![A-Za-z0-9_@./\\:%$=+~*?}\]\-…])`;
const ROOT = String.raw`(?:/|~/|\.\.?/|[A-Za-z]:[\\/])`;
const REL_FOLDER = String.raw`(?:[\w.-]+|(?<!\p{Script=Han})[\p{Script=Han}\d_-]+)`;

const SAFE_PROSE_REGEX = new RegExp(
  [
    String.raw`(?<url>(?:https?|ftp|wss?|mailto|data|sandbox):[^\s<>"'）】，。；：]+)`,
    String.raw`(?<email>[A-Za-z0-9._%+-]+@[A-Za-z0-9.-]+\.[A-Za-z]{2,})`,
    // CommonMark leaves these as plain text. Consume the whole destination
    // before scanning for individual paths separated by whitespace.
    String.raw`(?<=\]\()(?<spacedLink>(?:file:/|${ROOT}|${REL_FOLDER}[\\/])[^\n<>"'\x60\[\]]{1,512}?\.[A-Za-z0-9]{1,10}${LOC_SUFFIX}(?:[?#][^()\s]{0,256})?)(?=\))`,
    String.raw`(?<fileUri>file:/[^\s<>"'）】，。、；：]+)`,
    // Quoted paths can contain spaces, brackets and characters which delimit prose.
    String.raw`(?<quoted>"[^"\n]{1,4096}"|'[^'\n]{1,4096}'|“[^”\n]{1,4096}”|「[^」\n]{1,4096}」)`,
    String.raw`(?<explicitPath>${ROOT}(?:${SEG_CHAR}+[\\/])*?${FILENAME})`,
    String.raw`(?<relPath>${REL_FOLDER}(?:[\\/]${SEG_CHAR}+)*?[\\/]${FILENAME})`,
    // Paths starting with a folder may also contain spaces or parentheses.
    String.raw`(?<spacedPath>(?:${ROOT}|${REL_FOLDER}[\\/])[^\n<>"'\x60,;:!?，。、；：！？【】《》「」『』]{1,512}?\.[A-Za-z0-9]{1,10}${LOC_SUFFIX}${END_BOUNDARY})`,
    String.raw`(?<bareFile>(?:(?:[A-Za-z0-9_][\w.-]*|(?<!\p{Script=Han})[\p{Script=Han}\d_-]+)(?:[ ]?(?:\([^()\n]{1,120}\)|（[^（）\n]{1,120}）))?\.[A-Za-z0-9]{1,10}|\.(?:gitignore|gitattributes|dockerignore|npmignore|editorconfig|env(?:\.[\w-]+)?))${LOC_SUFFIX}${END_BOUNDARY})`,
  ]
    .map((pattern) => START_BOUNDARY + pattern)
    .join("|"),
  "giu"
);

const TRAILING_PUNCT_RE = /[.,;:!?'"）)】》」』]+$/;

/** Scan prose without truncating a mixed Chinese/English folder name to
 * /file.ext, or treating trailing sentence punctuation as part of the path. */
export function splitTextWithFilePaths(text: string): PathTextSegment[] {
  if (!text || text.length < 3) return [{ type: "text", value: text }];
  const segments: PathTextSegment[] = [];
  let lastIndex = 0;

  SAFE_PROSE_REGEX.lastIndex = 0;
  let match: RegExpExecArray | null;
  while ((match = SAFE_PROSE_REGEX.exec(text)) !== null) {
    const groups = match.groups || {};
    // CommonMark leaves links with unescaped spaces as plain text. Skip the
    // label even in that case, so only the destination becomes a file chip.
    if (groups.url || groups.email || text.startsWith("](", SAFE_PROSE_REGEX.lastIndex)) continue;
    let start = match.index;
    let core = match[0];
    if (groups.quoted) {
      core = core.slice(1, -1);
      start++;
    } else if (!groups.spacedLink) {
      if (groups.bareFile && text[SAFE_PROSE_REGEX.lastIndex] === "(") continue;
      if (groups.fileUri) core = core.replace(TRAILING_PUNCT_RE, "");
      // In "例如/Users/name/..." a prose prefix can look like a folder.
      const glued =
        core.match(
          /^[\p{Script=Han}]+(?=\/(?:Users|home|tmp|var|etc|private|Volumes|mnt|opt|usr|root)\/)/u
        ) ??
        core.match(/^(?:(?:文件|报告|结果)?(?:已经|已)?(?:写入|保存|导出|生成|输出)[到至]|请打开)(?=\p{Script=Han})/u) ??
        core.match(
          /^(?:(?:已经|这次|请|已|另)?(?:查看|生成|更新|输出|写入|保存|参考|详见|参见|请见|见|和|与|以及|还有|另见))(?=\p{Script=Han})/u
        );
      if (glued) {
        start += glued[0].length;
        core = core.slice(glued[0].length);
      }
    }
    const parsed = parseFilePathRef(core, { markdownLink: Boolean(groups.spacedLink) });
    if (!parsed) continue;
    if (start > lastIndex) segments.push({ type: "text", value: text.slice(lastIndex, start) });
    segments.push({ type: "file", file: parsed });
    lastIndex = start + core.length;
  }

  if (lastIndex < text.length) segments.push({ type: "text", value: text.slice(lastIndex) });
  return segments;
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
