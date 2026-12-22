import { spawn, type ChildProcess } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { StringDecoder } from "node:string_decoder";
import { killProcessTree } from "./processTree";
import type { CoreToolSchema } from "./types";

/**
 * Application-level JSON-RPC error returned by a healthy MCP server.
 * Must NEVER trigger destructive transport auto-reconnect or tool re-execution.
 */
class McpRpcError extends Error {
  readonly code: number;
  constructor(code: number, message: string) {
    super(`MCP RPC error (${code}): ${message}`);
    this.name = "McpRpcError";
    this.code = code;
  }
}

export type McpTransport = "http" | "sse" | "stdio";

/**
 * Progressive 3-layer MCP disclosure threshold (mirrors `SKILL_LAYER1_THRESHOLD`):
 * - <= 12 registered MCP servers -> pinned context shows Layer 1 domain + Layer 2 server summary
 * - >  12 registered MCP servers -> pinned context shows Layer 1 domain counts only
 * - Layer 2 tool summaries (`mcp.list_tools`) & Layer 3 tool schemas (`mcp.describe_tool`)
 *   are ALWAYS loaded on demand — never dumped statically at Token 0.
 */
export const MCP_LAYER1_THRESHOLD = 12;

/**
 * On-demand MCP Registration Protocol.
 * ONLY injected into `<pinned_core_context>` when an MCP addition/onboarding intent is active
 * in the current session. Never loaded in normal conversations.
 */
export const MCP_AUTHORING_GUIDE = [
  "## MCP Registration Protocol (Active Only For This Session)",
  "You are registering and connecting a 3-layer progressive MCP server from the user's request:",
  "- Layer 1 (`domain`): concise capability domain tag (e.g. `reverse-engineering`, `database`, `browser`, `docs`, `devops`, `search`, `general`).",
  "- Layer 2 (`description`): ultra-short 1-sentence summary (<= 80 chars) describing what this MCP server does & when to use it.",
  "- Layer 3 (runtime tools & schemas): discovered automatically on connect and loaded on demand via `mcp(action=\"list_tools\")` -> `mcp(action=\"describe_tool\")` -> `mcp(action=\"call\")`.",
  "Workflow:",
  "1. Parse the user's natural-language instructions, URL/headers, stdio command/args, or `{ \"mcpServers\": { ... } }` JSON.",
  "2. Distill a clean Layer 1 `domain` and Layer 2 `description` for each server.",
  "3. Call `mcp(action=\"add\", name, domain, description, transport, url/headers or command/args)` or `mcp(action=\"import_json\", configJson, domain?, description?)`.",
  "4. Inspect the discovered tool count & sample tool summaries; if `domain` or `description` can be made more accurate, refine them via `mcp(action=\"update_meta\", server, domain, description)`.",
  "5. Confirm the registered server's Layer 1 domain, Layer 2 summary, transport, connection status, and tool count concisely to the user.",
].join("\n");

export interface McpDomainCount {
  domain: string;
  count: number;
}

export interface McpToolSummary {
  name: string;
  summary: string;
}

export interface McpServerRecord {
  id: string;
  name: string;
  /** Layer 1: Capability domain tag (e.g. "reverse-engineering", "devops", "general") */
  domain?: string;
  /** Layer 2: Short 1-line summary shown in the pinned never-compressed Core Context */
  description?: string;
  transport: McpTransport;
  /** For http / sse transports */
  url?: string;
  headers?: Record<string, string>;
  /** For stdio transport */
  command?: string;
  args?: string[];
  env?: Record<string, string>;
  enabled: boolean;
}

export interface McpToolSpec {
  name: string;
  description: string;
  inputSchema: Record<string, unknown>;
}

export interface McpServerStatus {
  id: string;
  name: string;
  domain?: string;
  description?: string;
  transport: McpTransport;
  url?: string;
  command?: string;
  args?: string[];
  headers?: Record<string, string>;
  env?: Record<string, string>;
  enabled: boolean;
  status: "connected" | "connecting" | "disconnected" | "error";
  error?: string;
  tools: McpToolSpec[];
  toolsCount: number;
  lastConnectedAt?: number;
}

export interface NativeMcpToolRef {
  nativeName: string;
  serverId: string;
  serverName: string;
  toolName: string;
}

interface JsonRpcResponse {
  jsonrpc?: string;
  id?: number | string | null;
  result?: unknown;
  error?: { code?: number; message?: string; data?: unknown };
}

interface LiveConnection {
  serverId: string;
  transport: McpTransport;
  serverDescription?: string;
  tools: McpToolSpec[];
  lastConnectedAt: number;
  callRpc: (
    method: string,
    params?: Record<string, unknown>,
    options?: { timeoutMs?: number; signal?: AbortSignal; notification?: boolean }
  ) => Promise<unknown>;
  close: () => void;
}

interface PendingConnection {
  controller: AbortController;
  promise: Promise<McpServerStatus>;
  waiters: number;
}

// Cancelling a request should stop server-side work too, without tearing
// down a shared MCP transport used by the user's other conversations.
function notifyCancelled(callRpc: LiveConnection["callRpc"], requestId: number): void {
  void callRpc("notifications/cancelled", { requestId, reason: "Cancelled by client" }, {
    notification: true,
    timeoutMs: 3000,
  }).catch(() => {});
}

function extractInitDescription(initResult: unknown): string | undefined {
  if (!initResult || typeof initResult !== "object") return undefined;
  const r = initResult as {
    instructions?: string;
    serverInfo?: { name?: string; title?: string; description?: string };
  };
  const candidate =
    r.serverInfo?.description ||
    (r.instructions ? r.instructions.split("\n")[0] : "") ||
    r.serverInfo?.title ||
    "";
  const cleaned = candidate.replace(/\s+/g, " ").trim();
  return cleaned ? cleaned.slice(0, 80) : undefined;
}

function normalizeMcpDomain(raw?: string): string {
  const cleaned = (raw || "")
    .trim()
    .toLowerCase()
    .replace(/[^a-z0-9\u4e00-\u9fa5_-]+/g, "-")
    .replace(/^-+|-+$/g, "")
    .slice(0, 36);
  return cleaned || "general";
}

function summarizeToolBriefly(tool: McpToolSpec): string {
  const raw = (tool.description || "").replace(/\s+/g, " ").trim();
  if (!raw) return tool.name;
  const firstSentence = raw.split(/(?<=[.!?。！？])\s+/)[0] || raw;
  const best = firstSentence.length <= 110 ? firstSentence : raw;
  return best.length > 110 ? `${best.slice(0, 107)}...` : best;
}

function summarizeServerBriefly(
  server: McpServerRecord,
  connDesc: string | undefined,
  tools: McpToolSpec[]
): string {
  if (server.description?.trim()) return server.description.replace(/\s+/g, " ").trim().slice(0, 80);
  if (connDesc?.trim()) return connDesc.slice(0, 80);
  if (tools.length > 0) {
    const sample = tools
      .slice(0, 3)
      .map((t) => t.name)
      .join(", ");
    return tools.length > 3
      ? `提供 ${sample} 等 ${tools.length} 个原生工具`
      : `提供 ${sample}（${tools.length} 个原生工具）`;
  }
  return server.transport === "stdio"
    ? `Stdio MCP (${server.command || server.name})`
    : `MCP 服务 (${server.transport.toUpperCase()})`;
}

function shortHash4(input: string): string {
  let hash = 2166136261;
  for (let i = 0; i < input.length; i++) {
    hash ^= input.charCodeAt(i);
    hash = Math.imul(hash, 16777619) >>> 0;
  }
  return hash.toString(36).slice(0, 4).padStart(4, "0");
}

function makeNativeToolName(
  serverId: string,
  toolName: string,
  usedNames?: Set<string>
): string {
  const rawSPart = serverId.replace(/[^a-zA-Z0-9_-]+/g, "_").replace(/^_+|_+$/g, "");
  const rawTPart = toolName.replace(/[^a-zA-Z0-9_-]+/g, "_").replace(/^_+|_+$/g, "");
  const sPart = rawSPart || `srv_${shortHash4(serverId)}`;
  const tPart = rawTPart || `tool_${shortHash4(toolName)}`;
  const rawKey = `${serverId}::${toolName}`;
  const lostChars = rawSPart !== serverId || rawTPart !== toolName;

  let base = `mcp__${sPart}__${tPart}`;
  if (lostChars && base.length <= 59) {
    base = `${base}_${shortHash4(rawKey)}`;
  }
  let candidate =
    base.length <= 64 ? base : `${base.slice(0, 59)}_${shortHash4(rawKey)}`;

  if (usedNames) {
    let salt = 2;
    while (usedNames.has(candidate)) {
      const suffix = `${shortHash4(`${rawKey}#${salt}`)}`;
      candidate = `${base.slice(0, 59)}_${suffix}`;
      salt += 1;
    }
    usedNames.add(candidate);
  }
  return candidate;
}

function resolveLocalRef(
  ref: string,
  defsRoot: Record<string, unknown>
): Record<string, unknown> | null {
  if (typeof ref !== "string" || !ref.startsWith("#/")) return null;
  const segments = ref
    .slice(2)
    .split("/")
    .map((s) => s.replace(/~1/g, "/").replace(/~0/g, "~"));
  let cur: unknown = defsRoot;
  for (const seg of segments) {
    if (!cur || typeof cur !== "object" || !(seg in (cur as Record<string, unknown>))) {
      return null;
    }
    cur = (cur as Record<string, unknown>)[seg];
  }
  return cur && typeof cur === "object" && !Array.isArray(cur)
    ? (cur as Record<string, unknown>)
    : null;
}

function sanitizeSchemaNode(
  node: unknown,
  depth = 0,
  defsRoot?: Record<string, unknown>,
  seenRefs?: Set<string>
): unknown {
  if (depth > 16 || !node || typeof node !== "object") return node;
  if (Array.isArray(node)) {
    return node.map((item) => sanitizeSchemaNode(item, depth + 1, defsRoot, seenRefs));
  }
  const src = node as Record<string, unknown>;
  const root = defsRoot ?? src;

  // Inline local JSON Schema `$ref` (#/$defs/... or #/definitions/...) before stripping `$defs`/`definitions`
  if (typeof src.$ref === "string") {
    const visited = seenRefs ?? new Set<string>();
    if (!visited.has(src.$ref)) {
      const target = resolveLocalRef(src.$ref, root);
      if (target) {
        const nextVisited = new Set(visited);
        nextVisited.add(src.$ref);
        const merged: Record<string, unknown> = { ...target };
        for (const [k, v] of Object.entries(src)) {
          if (k !== "$ref") merged[k] = v;
        }
        return sanitizeSchemaNode(merged, depth + 1, root, nextVisited);
      }
    }
    return {
      type: "object",
      ...(typeof src.description === "string" ? { description: src.description } : {}),
    };
  }

  const out: Record<string, unknown> = {};
  const STRIP_KEYS = new Set([
    "$schema",
    "$id",
    "$defs",
    "$ref",
    "definitions",
    "additionalProperties",
    "default",
    "title",
    "examples",
    "const",
  ]);
  for (const [k, v] of Object.entries(src)) {
    if (STRIP_KEYS.has(k)) continue;
    if (k === "properties" && v && typeof v === "object" && !Array.isArray(v)) {
      const props: Record<string, unknown> = {};
      for (const [pk, pv] of Object.entries(v as Record<string, unknown>)) {
        props[pk] = sanitizeSchemaNode(pv, depth + 1, root, seenRefs);
      }
      out[k] = props;
    } else {
      out[k] = sanitizeSchemaNode(v, depth + 1, root, seenRefs);
    }
  }
  return out;
}

function sanitizeMcpInputSchema(raw?: Record<string, unknown>): Record<string, unknown> {
  if (!raw || typeof raw !== "object") {
    return { type: "object", properties: {} };
  }
  const copy = sanitizeSchemaNode(raw, 0, raw) as Record<string, unknown>;
  if (!copy.type) copy.type = "object";
  if (copy.type === "object" && (!copy.properties || typeof copy.properties !== "object")) {
    copy.properties = {};
  }
  return copy;
}

function findNewestNvmBin(home: string): string | null {
  try {
    const versionsDir = path.join(home, ".nvm/versions/node");
    if (!fs.existsSync(versionsDir)) return null;
    const dirs = fs.readdirSync(versionsDir).filter((d) => d.startsWith("v")).sort().reverse();
    for (const d of dirs) {
      const bin = path.join(versionsDir, d, "bin");
      if (fs.existsSync(bin)) return bin;
    }
  } catch {
    // ignore
  }
  return null;
}

function buildEnrichedEnv(extra?: Record<string, string>): NodeJS.ProcessEnv {
  const env: NodeJS.ProcessEnv = { ...process.env, ...(extra || {}) };
  if (process.platform !== "win32") {
    const home = os.homedir();
    const preferred: string[] = [
      "/opt/homebrew/bin",
      "/opt/homebrew/sbin",
      "/usr/local/bin",
      path.join(home, ".local/bin"),
      path.join(home, ".volta/bin"),
      path.join(home, ".bun/bin"),
      path.join(home, ".cargo/bin"),
      path.join(home, "go/bin"),
    ];
    const nvmBin = findNewestNvmBin(home);
    if (nvmBin) preferred.unshift(nvmBin);

    const existing = (env.PATH || "").split(":").filter(Boolean);
    const merged: string[] = [];
    const seen = new Set<string>();
    const add = (p: string) => {
      if (p && !seen.has(p)) {
        seen.add(p);
        merged.push(p);
      }
    };
    // Prepend existing user paths (if hydrated from login shell), then Homebrew/user toolchains ahead of /usr/bin
    for (const p of existing) {
      if (p !== "/usr/bin" && p !== "/bin" && p !== "/usr/sbin" && p !== "/sbin") add(p);
    }
    for (const p of preferred) {
      if (fs.existsSync(p)) add(p);
    }
    for (const p of ["/usr/bin", "/bin", "/usr/sbin", "/sbin"]) add(p);
    env.PATH = merged.join(":");
  }
  return env;
}

function buildFetchHeaders(
  base: Record<string, string>,
  extra?: Record<string, string>,
  stripAuth = false
): Headers {
  const h = new Headers();
  if (extra) {
    for (const [k, v] of Object.entries(extra)) {
      if (stripAuth && k.toLowerCase() === "authorization") continue;
      h.set(k, v);
    }
  }
  for (const [k, v] of Object.entries(base)) {
    h.set(k, v);
  }
  return h;
}

function sanitizeId(raw: string): string {
  return (
    raw
      .trim()
      .toLowerCase()
      .replace(/[^a-z0-9\u4e00-\u9fa5_-]+/g, "-")
      .replace(/^-+|-+$/g, "") || `mcp-${Date.now().toString(36)}`
  );
}

const MCP_CONNECT_MAX_RETRIES = 2;
const MCP_CALL_MAX_RECONNECTS = 2;

async function sleepWithAbort(delayMs: number, signal?: AbortSignal): Promise<void> {
  if (signal?.aborted) {
    throw new Error("MCP connection aborted");
  }
  if (delayMs <= 0) return;
  await new Promise<void>((resolve, reject) => {
    const onAbort = () => {
      clearTimeout(timer);
      reject(new Error("MCP connection aborted"));
    };
    const timer = setTimeout(() => {
      signal?.removeEventListener("abort", onAbort);
      resolve();
    }, delayMs);
    signal?.addEventListener("abort", onAbort, { once: true });
  });
}

function isTransientMcpConnectError(err: unknown, transport: McpTransport): boolean {
  if (err instanceof McpRpcError) return false;
  const errObj = err as { message?: string; code?: string; cause?: { code?: string; message?: string } };
  const combined = `${errObj?.message || String(err)} ${errObj?.code || ""} ${errObj?.cause?.code || ""} ${errObj?.cause?.message || ""}`;
  if (
    /(aborted|superseded|cancelled|missing (url|command)|ENOENT|EACCES|Rejected non-HTTP|Invalid MCP SSE endpoint|MCP HTTP (400|401|403|405)|MCP SSE connect failed \((400|401|403)\))/i.test(
      combined
    )
  ) {
    return false;
  }
  if (transport === "stdio") {
    return /(timed out|EPIPE|ECONNRESET)/i.test(combined);
  }
  return /(MCP HTTP (408|429|500|502|503|504|520|522|524)|MCP SSE connect failed \((408|429|500|502|503|504)\)|MCP SSE POST failed \((408|429|500|502|503|504)\)|fetch failed|ECONNRESET|ETIMEDOUT|ECONNREFUSED|EPIPE|EAI_AGAIN|UND_ERR_|socket hang up|other side closed|Premature close|timed out|Timed out|stream closed before sending endpoint|connection closed)/i.test(
    combined
  );
}

function isReconnectableMcpCallError(err: unknown): boolean {
  if (err instanceof McpRpcError) return false;
  const errObj = err as { message?: string; code?: string; cause?: { code?: string; message?: string } };
  const combined = `${errObj?.message || String(err)} ${errObj?.code || ""} ${errObj?.cause?.code || ""} ${errObj?.cause?.message || ""}`;
  if (/MCP call aborted|MCP connection aborted/i.test(combined)) return false;
  // Never blindly replay a tool call that genuinely ran for its full execution timeout on the server
  if (/MCP (stdio |SSE )?call timed out after \d+s/i.test(combined)) return false;
  return /(not running|exited|EPIPE|ECONNRESET|ETIMEDOUT|fetch failed|socket hang up|other side closed|Premature close|UND_ERR_SOCKET|UND_ERR_BODY_TIMEOUT|UND_ERR_HEADERS_TIMEOUT|MCP HTTP (404|408|410|502|503|504)|MCP HTTP connection closed|MCP SSE connection closed|MCP SSE stream closed|MCP SSE POST failed \((404|408|410|502|503|504)\)|MCP SSE POST timed out or closed|MCP stdio)/i.test(
    combined
  );
}

/**
 * Parses an SSE text payload or stream to extract the JSON-RPC response matching `targetId`.
 */
async function readSseJsonRpc(
  res: Response,
  targetId: number,
  signal?: AbortSignal
): Promise<JsonRpcResponse> {
  if (!res.body) {
    throw new Error("MCP SSE response body is empty");
  }
  const reader = res.body.getReader();
  const decoder = new TextDecoder();
  let buffer = "";
  let dataLines: string[] = [];

  const readChunk = async () => {
    if (!signal) return reader.read();
    if (signal.aborted) {
      const abortErr = new Error("Aborted");
      abortErr.name = "AbortError";
      throw abortErr;
    }
    return await new Promise<Awaited<ReturnType<typeof reader.read>>>((resolve, reject) => {
      let settled = false;
      const onAbort = () => {
        if (settled) return;
        settled = true;
        const abortErr = new Error("Aborted");
        abortErr.name = "AbortError";
        reject(abortErr);
      };
      signal.addEventListener("abort", onAbort, { once: true });
      reader.read().then(
        (v) => {
          if (settled) return;
          settled = true;
          signal.removeEventListener("abort", onAbort);
          resolve(v);
        },
        (e) => {
          if (settled) return;
          settled = true;
          signal.removeEventListener("abort", onAbort);
          reject(e);
        }
      );
    });
  };

  const flushEvent = (): JsonRpcResponse | null => {
    if (dataLines.length === 0) return null;
    const raw = dataLines.join("\n").trim();
    dataLines = [];
    if (!raw || raw === "[DONE]") return null;
    try {
      const parsed = JSON.parse(raw) as JsonRpcResponse & { method?: unknown };
      // Ignore server-initiated JSON-RPC requests (`method` present) and notifications (`id` absent)
      if (
        parsed &&
        typeof parsed === "object" &&
        typeof parsed.method !== "string" &&
        parsed.id !== undefined &&
        parsed.id !== null &&
        ("result" in parsed || "error" in parsed)
      ) {
        if (parsed.id === targetId || String(parsed.id) === String(targetId)) {
          return parsed;
        }
      }
    } catch {
      // ignore keepalive / non-JSON lines
    }
    return null;
  };

  try {
    while (true) {
      const { done, value } = await readChunk();
      if (done) break;
      buffer += decoder.decode(value, { stream: true });

      let nlIdx: number;
      while ((nlIdx = buffer.indexOf("\n")) !== -1) {
        const line = buffer.slice(0, nlIdx).replace(/\r$/, "");
        buffer = buffer.slice(nlIdx + 1);
        if (line === "") {
          const hit = flushEvent();
          if (hit) return hit;
        } else if (line.startsWith("data:")) {
          dataLines.push(line.slice(5).trimStart());
        }
      }
    }
    // Flush remaining UTF-8 bytes and trailing SSE line without final newline
    buffer += decoder.decode();
    if (buffer) {
      for (const rawLine of buffer.split("\n")) {
        const line = rawLine.replace(/\r$/, "");
        if (line === "") {
          const hit = flushEvent();
          if (hit) return hit;
        } else if (line.startsWith("data:")) {
          dataLines.push(line.slice(5).trimStart());
        }
      }
    }
    const finalHit = flushEvent();
    if (finalHit) return finalHit;
    throw new Error("MCP SSE stream closed without returning a matching JSON-RPC response");
  } finally {
    try {
      await reader.cancel();
    } catch {
      // ignore
    }
    try {
      reader.releaseLock();
    } catch {
      // ignore
    }
  }
}

/**
 * Connects to a Streamable HTTP MCP server (`POST <url>` supporting both JSON & SSE replies + `Mcp-Session-Id`).
 */
async function connectStreamableHttp(
  server: McpServerRecord,
  signal: AbortSignal
): Promise<LiveConnection> {
  if (!server.url?.trim()) {
    throw new Error(`MCP server "${server.name}" is missing url`);
  }
  const endpoint = server.url.trim();
  const connCtrl = new AbortController();
  let sessionId: string | null = null;
  let nextId = 1;

  const callRpc: LiveConnection["callRpc"] = async (method, params, options) => {
    if (connCtrl.signal.aborted) {
      throw new Error("MCP HTTP connection closed");
    }
    const id = options?.notification ? undefined : nextId++;
    const payload: Record<string, unknown> = {
      jsonrpc: "2.0",
      method,
    };
    if (id !== undefined) payload.id = id;
    if (params !== undefined) payload.params = params;

    const baseHeaders: Record<string, string> = {
      "Content-Type": "application/json",
      Accept: "application/json, text/event-stream",
    };
    if (sessionId) {
      baseHeaders["Mcp-Session-Id"] = sessionId;
    }
    const headers = buildFetchHeaders(baseHeaders, server.headers);

    const controller = new AbortController();
    const timeoutMs = options?.timeoutMs ?? 20 * 60 * 1000;
    const timer = setTimeout(() => controller.abort(), timeoutMs);
    timer.unref?.();
    const onAbort = () => {
      controller.abort();
      if (method === "tools/call" && id !== undefined && options?.signal?.aborted) {
        notifyCancelled(callRpc, id);
      }
    };
    if (options?.signal?.aborted) {
      clearTimeout(timer);
      throw new Error("MCP call aborted");
    }
    options?.signal?.addEventListener("abort", onAbort, { once: true });
    connCtrl.signal.addEventListener("abort", onAbort, { once: true });

    try {
      const res = await fetch(endpoint, {
        method: "POST",
        headers,
        body: JSON.stringify(payload),
        signal: controller.signal,
      });

      const returnedSid = res.headers.get("mcp-session-id");
      if (returnedSid) sessionId = returnedSid;

      if (options?.notification) {
        // Drain/cancel body to release undici keep-alive connection cleanly
        await res.body?.cancel().catch(() => {});
        return undefined;
      }

      if (!res.ok) {
        const text = await res.text().catch(() => "");
        throw new Error(`MCP HTTP ${res.status}: ${text.slice(0, 350)}`);
      }

      const ct = (res.headers.get("content-type") || "").toLowerCase();
      let rpc: JsonRpcResponse;
      if (ct.includes("text/event-stream")) {
        rpc = await readSseJsonRpc(res, id!, controller.signal);
      } else {
        const rawText = await res.text();
        if (!rawText.trim()) {
          return {};
        }
        rpc = JSON.parse(rawText) as JsonRpcResponse;
      }

      if (rpc.error) {
        throw new McpRpcError(
          rpc.error.code ?? -1,
          rpc.error.message || JSON.stringify(rpc.error)
        );
      }
      return rpc.result;
    } catch (err) {
      if (err instanceof Error && err.name === "AbortError") {
        throw new Error(
          connCtrl.signal.aborted
            ? "MCP HTTP connection closed"
            : options?.signal?.aborted
              ? "MCP call aborted"
              : `MCP call timed out after ${Math.round(timeoutMs / 1000)}s`
        );
      }
      throw err;
    } finally {
      clearTimeout(timer);
      options?.signal?.removeEventListener("abort", onAbort);
      connCtrl.signal.removeEventListener("abort", onAbort);
    }
  };

  // Standard MCP initialize handshake
  const initRes = await callRpc(
    "initialize",
    {
      protocolVersion: "2024-11-05",
      capabilities: {},
      clientInfo: { name: "Zero", version: "0.1.0" },
    },
    { timeoutMs: 20_000, signal }
  );

  // Best-effort notifications/initialized (some servers ignore or 202 it)
  await callRpc("notifications/initialized", {}, { timeoutMs: 10_000, notification: true, signal }).catch(
    () => {}
  );

  const toolsResult = (await callRpc("tools/list", {}, { timeoutMs: 20_000, signal })) as {
    tools?: Array<{
      name: string;
      description?: string;
      inputSchema?: Record<string, unknown>;
    }>;
  };

  const tools: McpToolSpec[] = (toolsResult?.tools || []).map((t) => ({
    name: t.name,
    description: t.description || "",
    inputSchema: t.inputSchema || { type: "object", properties: {} },
  }));

  return {
    serverId: server.id,
    transport: "http",
    serverDescription: extractInitDescription(initRes),
    tools,
    lastConnectedAt: Date.now(),
    callRpc,
    close: () => {
      connCtrl.abort();
      if (sessionId) {
        fetch(endpoint, {
          method: "DELETE",
          headers: { ...(server.headers || {}), "Mcp-Session-Id": sessionId },
        }).catch(() => {});
      }
    },
  };
}

/**
 * Connects to a legacy HTTP+SSE MCP server (`GET <url>` opens SSE & emits `endpoint`, then `POST` JSON-RPC).
 */
async function connectLegacySse(
  server: McpServerRecord,
  signal: AbortSignal,
  onClosed?: () => void
): Promise<LiveConnection> {
  if (!server.url?.trim()) {
    throw new Error(`MCP server "${server.name}" is missing url`);
  }
  const baseUrl = server.url.trim();
  const streamCtrl = new AbortController();
  const pending = new Map<
    string,
    { resolve: (val: unknown) => void; reject: (err: Error) => void }
  >();
  let nextId = 1;
  let closed = false;

  const connectTimer = setTimeout(() => streamCtrl.abort(), 15_000);
  connectTimer.unref?.();
  let res: Response;
  try {
    res = await fetch(baseUrl, {
      method: "GET",
      headers: {
        Accept: "text/event-stream",
        ...(server.headers || {}),
      },
      signal: AbortSignal.any([streamCtrl.signal, signal]),
    });
  } catch (err) {
    clearTimeout(connectTimer);
    if (signal.aborted) {
      throw new Error("MCP connection aborted");
    }
    if (err instanceof Error && err.name === "AbortError") {
      throw new Error("Timed out connecting to MCP SSE endpoint");
    }
    throw err;
  } finally {
    clearTimeout(connectTimer);
  }

  if (!res.ok || !res.body) {
    streamCtrl.abort();
    throw new Error(`MCP SSE connect failed (${res.status})`);
  }

  let postEndpoint = "";
  let resolveEndpoint!: (ep: string) => void;
  let rejectEndpoint!: (err: Error) => void;
  const endpointPromise = new Promise<string>((resolve, reject) => {
    resolveEndpoint = resolve;
    rejectEndpoint = reject;
  });

  const reader = res.body.getReader();
  const decoder = new TextDecoder();

  const cleanupStream = (reason = "MCP SSE closed") => {
    if (closed) return;
    closed = true;
    streamCtrl.abort();
    void reader.cancel().catch(() => {});
    for (const [, w] of pending) {
      w.reject(new Error(reason));
    }
    pending.clear();
  };

  // Pump SSE stream in background
  void (async () => {
    let buffer = "";
    let eventName = "message";
    let dataLines: string[] = [];

    const dispatch = () => {
      if (dataLines.length === 0) return;
      const data = dataLines.join("\n").trim();
      const ev = eventName;
      eventName = "message";
      dataLines = [];
      if (!data) return;

      if (ev === "endpoint") {
        try {
          const resolved = new URL(data, baseUrl);
          if (resolved.protocol !== "http:" && resolved.protocol !== "https:") {
            rejectEndpoint(new Error(`Rejected non-HTTP MCP SSE endpoint: ${resolved.protocol}`));
            return;
          }
          postEndpoint = resolved.toString();
          resolveEndpoint(postEndpoint);
        } catch {
          rejectEndpoint(new Error(`Invalid MCP SSE endpoint URL: ${data.slice(0, 120)}`));
        }
        return;
      }

      try {
        const msg = JSON.parse(data) as JsonRpcResponse & { method?: unknown };
        // Handle server-initiated JSON-RPC requests (`ping`, `roots/list`, etc.) so they never collide with client IDs
        if (typeof msg.method === "string") {
          if (msg.id !== undefined && msg.id !== null && postEndpoint) {
            const replyBody =
              msg.method === "ping"
                ? { jsonrpc: "2.0", id: msg.id, result: {} }
                : {
                    jsonrpc: "2.0",
                    id: msg.id,
                    error: { code: -32601, message: `Method not found: ${msg.method}` },
                  };
            const crossOrigin = (() => {
              try {
                return new URL(postEndpoint).origin !== new URL(baseUrl).origin;
              } catch {
                return true;
              }
            })();
            void fetch(postEndpoint, {
              method: "POST",
              headers: buildFetchHeaders({ "Content-Type": "application/json" }, server.headers, crossOrigin),
              body: JSON.stringify(replyBody),
            })
              .then((r) => r.body?.cancel().catch(() => {}))
              .catch(() => {});
          }
          return;
        }
        if (msg.id !== undefined && msg.id !== null && ("result" in msg || "error" in msg)) {
          const waiter = pending.get(String(msg.id));
          if (waiter) {
            pending.delete(String(msg.id));
            if (msg.error) {
              waiter.reject(
                new McpRpcError(msg.error.code ?? -1, msg.error.message || "Unknown")
              );
            } else {
              waiter.resolve(msg.result);
            }
          }
        }
      } catch {
        // ignore keepalives
      }
    };

    try {
      while (true) {
        const { done, value } = await reader.read();
        if (done) break;
        buffer += decoder.decode(value, { stream: true });
        let nlIdx: number;
        while ((nlIdx = buffer.indexOf("\n")) !== -1) {
          const line = buffer.slice(0, nlIdx).replace(/\r$/, "");
          buffer = buffer.slice(nlIdx + 1);
          if (line === "") {
            dispatch();
          } else if (line.startsWith("event:")) {
            eventName = line.slice(6).trim() || "message";
          } else if (line.startsWith("data:")) {
            dataLines.push(line.slice(5).trimStart());
          }
        }
      }
      if (!postEndpoint) {
        rejectEndpoint(new Error("MCP SSE stream closed before sending endpoint event"));
      }
    } catch (err) {
      if (!postEndpoint) {
        rejectEndpoint(err instanceof Error ? err : new Error(String(err)));
      }
    } finally {
      closed = true;
      try {
        reader.releaseLock();
      } catch {
        // ignore
      }
      for (const [, w] of pending) {
        w.reject(new Error("MCP SSE connection closed"));
      }
      pending.clear();
      onClosed?.();
    }
  })();

  let ep: string;
  let epTimer: ReturnType<typeof setTimeout> | undefined;
  try {
    ep = await Promise.race([
      endpointPromise,
      new Promise<string>((_, reject) => {
        epTimer = setTimeout(
          () => reject(new Error("Timed out waiting for MCP SSE endpoint event")),
          15_000
        );
        epTimer.unref?.();
      }),
    ]);
  } catch (err) {
    cleanupStream("MCP SSE handshake failed");
    throw err;
  } finally {
    if (epTimer) clearTimeout(epTimer);
  }

  const callRpc: LiveConnection["callRpc"] = async (method, params, options) => {
    if (closed) {
      throw new Error("MCP SSE connection closed");
    }
    if (options?.signal?.aborted) {
      throw new Error("MCP call aborted");
    }

    const id = options?.notification ? undefined : nextId++;
    const payload: Record<string, unknown> = { jsonrpc: "2.0", method };
    if (id !== undefined) payload.id = id;
    if (params !== undefined) payload.params = params;

    const timeoutMs = options?.timeoutMs ?? 20 * 60 * 1000;
    let waiterPromise: Promise<unknown> | null = null;
    let timer: ReturnType<typeof setTimeout> | undefined;
    let onWaitAbort: (() => void) | undefined;

    if (id !== undefined) {
      waiterPromise = new Promise<unknown>((resolve, reject) => {
        pending.set(String(id), { resolve, reject });
        timer = setTimeout(() => {
          pending.delete(String(id));
          reject(new Error(`MCP SSE call timed out after ${Math.round(timeoutMs / 1000)}s`));
        }, timeoutMs);
        timer.unref?.();
        onWaitAbort = () => {
          if (pending.delete(String(id)) && method === "tools/call") notifyCancelled(callRpc, id);
          if (timer) clearTimeout(timer);
          reject(new Error("MCP call aborted"));
        };
        options?.signal?.addEventListener("abort", onWaitAbort, { once: true });
      });
      // Prevent unhandled rejection if SSE drops while POST fetch is still in flight
      waiterPromise.catch(() => {});
    }

    const postCtrl = new AbortController();
    const postTimer = setTimeout(() => postCtrl.abort(), Math.min(timeoutMs, 30_000));
    postTimer.unref?.();
    const onPostAbort = () => postCtrl.abort();
    options?.signal?.addEventListener("abort", onPostAbort, { once: true });
    streamCtrl.signal.addEventListener("abort", onPostAbort, { once: true });

    try {
      const crossOrigin = (() => {
        try {
          return new URL(ep).origin !== new URL(baseUrl).origin;
        } catch {
          return true;
        }
      })();
      const postRes = await fetch(ep, {
        method: "POST",
        headers: buildFetchHeaders({ "Content-Type": "application/json" }, server.headers, crossOrigin),
        body: JSON.stringify(payload),
        signal: postCtrl.signal,
      });

      if (!postRes.ok) {
        const errText = await postRes.text().catch(() => "");
        throw new Error(`MCP SSE POST failed (${postRes.status}): ${errText.slice(0, 300)}`);
      }
      await postRes.body?.cancel().catch(() => {});
    } catch (err) {
      if (id !== undefined) pending.delete(String(id));
      if (timer) clearTimeout(timer);
      if (onWaitAbort) options?.signal?.removeEventListener("abort", onWaitAbort);
      if (err instanceof Error && err.name === "AbortError") {
        throw new Error(
          options?.signal?.aborted ? "MCP call aborted" : "MCP SSE POST timed out or closed"
        );
      }
      throw err;
    } finally {
      clearTimeout(postTimer);
      options?.signal?.removeEventListener("abort", onPostAbort);
      streamCtrl.signal.removeEventListener("abort", onPostAbort);
    }

    if (!waiterPromise) return undefined;
    try {
      return await waiterPromise;
    } finally {
      if (id !== undefined) pending.delete(String(id));
      if (timer) clearTimeout(timer);
      if (onWaitAbort) options?.signal?.removeEventListener("abort", onWaitAbort);
    }
  };

  try {
    const initRes = await callRpc(
      "initialize",
      {
        protocolVersion: "2024-11-05",
        capabilities: {},
        clientInfo: { name: "Zero", version: "0.1.0" },
      },
      { timeoutMs: 20_000, signal }
    );
    await callRpc("notifications/initialized", {}, { timeoutMs: 10_000, notification: true, signal }).catch(
      () => {}
    );

    const toolsResult = (await callRpc("tools/list", {}, { timeoutMs: 20_000, signal })) as {
      tools?: Array<{
        name: string;
        description?: string;
        inputSchema?: Record<string, unknown>;
      }>;
    };

    return {
      serverId: server.id,
      transport: "sse",
      serverDescription: extractInitDescription(initRes),
      tools: (toolsResult?.tools || []).map((t) => ({
        name: t.name,
        description: t.description || "",
        inputSchema: t.inputSchema || { type: "object", properties: {} },
      })),
      lastConnectedAt: Date.now(),
      callRpc,
      close: () => {
        cleanupStream("MCP SSE closed");
      },
    };
  } catch (err) {
    cleanupStream("MCP SSE initialize failed");
    throw err;
  }
}

/**
 * Connects to a local Stdio MCP server (newline-delimited JSON-RPC 2.0 over stdin/stdout).
 */
async function connectStdio(
  server: McpServerRecord,
  signal: AbortSignal,
  onClosed?: () => void
): Promise<LiveConnection> {
  if (!server.command?.trim()) {
    throw new Error(`MCP stdio server "${server.name}" is missing command`);
  }
  const isWin = process.platform === "win32";
  const child: ChildProcess = spawn(server.command.trim(), server.args || [], {
    cwd: os.homedir(),
    env: buildEnrichedEnv(server.env),
    detached: !isWin,
    shell: isWin,
    stdio: ["pipe", "pipe", "pipe"],
  });

  const pending = new Map<
    string,
    { resolve: (val: unknown) => void; reject: (err: Error) => void }
  >();
  const stdoutDecoder = new StringDecoder("utf8");
  const stderrDecoder = new StringDecoder("utf8");
  let stderrLog = "";
  let buffer = "";
  let closed = false;
  let notifiedClosed = false;
  let nextId = 1;

  const failAll = (msg: string) => {
    closed = true;
    for (const [, w] of pending) {
      w.reject(new Error(msg));
    }
    pending.clear();
    if (!notifiedClosed) {
      notifiedClosed = true;
      onClosed?.();
    }
  };

  child.stdin?.on("error", (err) => {
    failAll(`MCP stdio stdin error: ${err.message}`);
  });

  child.stderr?.on("data", (chunk: Buffer) => {
    stderrLog = (stderrLog + stderrDecoder.write(chunk)).slice(-2000);
  });

  child.on("error", (err) => {
    failAll(`MCP stdio process error: ${err.message}`);
  });

  child.on("close", (code) => {
    stderrLog = (stderrLog + stderrDecoder.end()).slice(-2000);
    failAll(`MCP stdio process exited (${code ?? -1})${stderrLog ? `: ${stderrLog.slice(-400)}` : ""}`);
  });

  child.stdout?.on("data", (chunk: Buffer) => {
    buffer += stdoutDecoder.write(chunk);
    let nlIdx: number;
    while ((nlIdx = buffer.indexOf("\n")) !== -1) {
      const line = buffer.slice(0, nlIdx).trim();
      buffer = buffer.slice(nlIdx + 1);
      if (!line) continue;
      try {
        const msg = JSON.parse(line) as JsonRpcResponse & { method?: unknown };
        // Handle server-initiated JSON-RPC requests (`ping`, `roots/list`, etc.) instead of colliding with client IDs
        if (typeof msg.method === "string") {
          if (msg.id !== undefined && msg.id !== null && child.stdin && !child.stdin.destroyed) {
            const reply =
              msg.method === "ping"
                ? { jsonrpc: "2.0", id: msg.id, result: {} }
                : {
                    jsonrpc: "2.0",
                    id: msg.id,
                    error: { code: -32601, message: `Method not found: ${msg.method}` },
                  };
            child.stdin.write(`${JSON.stringify(reply)}\n`, () => {});
          }
          continue;
        }
        if (msg.id !== undefined && msg.id !== null && ("result" in msg || "error" in msg)) {
          const waiter = pending.get(String(msg.id));
          if (waiter) {
            pending.delete(String(msg.id));
            if (msg.error) {
              waiter.reject(
                new McpRpcError(msg.error.code ?? -1, msg.error.message || "Unknown")
              );
            } else {
              waiter.resolve(msg.result);
            }
          }
        }
      } catch {
        // Ignore non-JSON log lines printed to stdout by misbehaving servers
      }
    }
  });

  const callRpc: LiveConnection["callRpc"] = async (method, params, options) => {
    if (closed || !child.stdin || child.stdin.destroyed) {
      throw new Error(`MCP stdio server "${server.name}" is not running`);
    }
    if (options?.signal?.aborted) {
      throw new Error("MCP call aborted");
    }
    const id = options?.notification ? undefined : nextId++;
    const payload: Record<string, unknown> = { jsonrpc: "2.0", method };
    if (id !== undefined) payload.id = id;
    if (params !== undefined) payload.params = params;

    const line = `${JSON.stringify(payload)}\n`;

    if (id === undefined) {
      child.stdin.write(line, () => {
        // ignore best-effort notification write errors
      });
      return undefined;
    }

    const timeoutMs = options?.timeoutMs ?? 20 * 60 * 1000;
    return await new Promise<unknown>((resolve, reject) => {
      let settled = false;
      const cleanup = () => {
        clearTimeout(timer);
        options?.signal?.removeEventListener("abort", onAbort);
        pending.delete(String(id));
      };
      const timer = setTimeout(() => {
        if (settled) return;
        settled = true;
        cleanup();
        reject(new Error(`MCP stdio call timed out after ${Math.round(timeoutMs / 1000)}s`));
      }, timeoutMs);
      timer.unref?.();

      const onAbort = () => {
        if (settled) return;
        settled = true;
        cleanup();
        if (method === "tools/call") notifyCancelled(callRpc, id);
        reject(new Error("MCP call aborted"));
      };
      options?.signal?.addEventListener("abort", onAbort, { once: true });

      pending.set(String(id), {
        resolve: (val) => {
          if (settled) return;
          settled = true;
          cleanup();
          resolve(val);
        },
        reject: (err) => {
          if (settled) return;
          settled = true;
          cleanup();
          reject(err);
        },
      });

      child.stdin?.write(line, (err) => {
        if (err && !settled) {
          settled = true;
          cleanup();
          reject(new Error(`MCP stdio write failed: ${err.message}`));
        }
      });
    });
  };

  // Abort the process synchronously during handshake. On app shutdown
  // the rejected RPC may not reach its catch before Electron exits.
  const abortStartup = () => killProcessTree(child);
  signal.addEventListener("abort", abortStartup, { once: true });
  if (signal.aborted) abortStartup();
  try {
    const initRes = await callRpc(
      "initialize",
      {
        protocolVersion: "2024-11-05",
        capabilities: {},
        clientInfo: { name: "Zero", version: "0.1.0" },
      },
      { timeoutMs: 20_000, signal }
    );
    await callRpc("notifications/initialized", {}, { notification: true, signal }).catch(() => {});

    const toolsResult = (await callRpc("tools/list", {}, { timeoutMs: 20_000, signal })) as {
      tools?: Array<{
        name: string;
        description?: string;
        inputSchema?: Record<string, unknown>;
      }>;
    };

    return {
      serverId: server.id,
      transport: "stdio",
      serverDescription: extractInitDescription(initRes),
      tools: (toolsResult?.tools || []).map((t) => ({
        name: t.name,
        description: t.description || "",
        inputSchema: t.inputSchema || { type: "object", properties: {} },
      })),
      lastConnectedAt: Date.now(),
      callRpc,
      close: () => {
        killProcessTree(child);
        failAll("MCP stdio disconnected");
      },
    };
  } catch (err) {
    if (!signal.aborted) killProcessTree(child);
    failAll("MCP stdio initialize failed");
    throw err;
  } finally {
    signal.removeEventListener("abort", abortStartup);
  }
}

/**
 * Persistent MCP server registry + live JSON-RPC 2.0 client manager supporting:
 * - Streamable HTTP (`http`), Legacy HTTP+SSE (`sse`), and local `stdio`
 * - Standard `{ "mcpServers": { ... } }` JSON import
 * - On-demand auto-connect and tool discovery (`tools/list`, `tools/call`)
 */
export class McpManager {
  private filePath: string;
  private servers = new Map<string, McpServerRecord>();
  private connections = new Map<string, LiveConnection>();
  private nativeToolMap = new Map<string, NativeMcpToolRef>();
  private nativeToolSchemas = new Map<string, CoreToolSchema>();
  private errors = new Map<string, string>();
  private connecting = new Set<string>();
  private inFlightConnects = new Map<string, PendingConnection>();
  private serverEpochs = new Map<string, number>();
  private disposed = false;
  private listeners = new Set<() => void>();

  constructor(storageDir: string) {
    fs.mkdirSync(storageDir, { recursive: true });
    this.filePath = path.join(storageDir, "mcp-servers.json");
    this.load();
  }

  private bumpEpoch(serverId: string): number {
    const next = (this.serverEpochs.get(serverId) ?? 0) + 1;
    this.serverEpochs.set(serverId, next);
    // Clear any superseded in-flight connect & connecting badge immediately
    this.inFlightConnects.get(serverId)?.controller.abort();
    this.inFlightConnects.delete(serverId);
    this.connecting.delete(serverId);
    return next;
  }

  onChange(listener: () => void): () => void {
    this.listeners.add(listener);
    return () => this.listeners.delete(listener);
  }

  private notify() {
    if (this.disposed) return;
    for (const l of this.listeners) {
      try {
        l();
      } catch {
        // ignore
      }
    }
  }

  private load() {
    try {
      if (!fs.existsSync(this.filePath)) return;
      const list = JSON.parse(fs.readFileSync(this.filePath, "utf8")) as McpServerRecord[];
      if (Array.isArray(list)) {
        for (const s of list) {
          if (s?.id && s?.name && (s.transport === "http" || s.transport === "sse" || s.transport === "stdio")) {
            this.servers.set(s.id, {
              ...s,
              domain: normalizeMcpDomain(s.domain),
              enabled: s.enabled !== false,
              args: Array.isArray(s.args) ? s.args.map(String) : undefined,
              headers: s.headers && typeof s.headers === "object" ? s.headers : undefined,
              env: s.env && typeof s.env === "object" ? s.env : undefined,
            });
          }
        }
      }
    } catch {
      try {
        if (fs.existsSync(this.filePath)) {
          fs.renameSync(this.filePath, `${this.filePath}.corrupt.${Date.now()}`);
        }
      } catch {
        // ignore
      }
    }
  }

  private persist(next: Map<string, McpServerRecord>) {
    const arr = Array.from(next.values());
    const tmpPath = `${this.filePath}.tmp.${process.pid}`;
    try {
      fs.writeFileSync(tmpPath, JSON.stringify(arr, null, 2), "utf8");
      fs.renameSync(tmpPath, this.filePath);
      this.servers = next;
    } catch (err) {
      try {
        if (fs.existsSync(tmpPath)) fs.unlinkSync(tmpPath);
      } catch {
        // Report the original write error.
      }
      throw err;
    }
  }

  listServers(): McpServerStatus[] {
    return Array.from(this.servers.values()).map((s) => {
      const conn = this.connections.get(s.id);
      const err = this.errors.get(s.id);
      const isConn = this.connecting.has(s.id);
      return {
        ...s,
        status: conn ? "connected" : isConn ? "connecting" : err ? "error" : "disconnected",
        error: err,
        tools: conn?.tools || [],
        toolsCount: conn?.tools.length ?? 0,
        lastConnectedAt: conn?.lastConnectedAt,
      };
    });
  }

  private findServer(idOrName: string): McpServerRecord | undefined {
    const trimmed = idOrName.trim();
    const direct = this.servers.get(trimmed);
    if (direct) return direct;
    const lower = trimmed.toLowerCase();
    for (const s of this.servers.values()) {
      if (s.name.toLowerCase() === lower || s.id.toLowerCase() === lower) {
        return s;
      }
    }
    return undefined;
  }

  upsertServer(input: Partial<McpServerRecord> & { name: string }): McpServerRecord {
    const id = input.id?.trim() ? sanitizeId(input.id) : sanitizeId(input.name);
    const prev = this.servers.get(id);
    const transport: McpTransport =
      input.transport ||
      (input.command ? "stdio" : input.url?.includes("/sse") ? "sse" : "http");
    const domain = input.domain?.trim()
      ? normalizeMcpDomain(input.domain)
      : prev?.domain
        ? normalizeMcpDomain(prev.domain)
        : "general";
    const record: McpServerRecord = {
      id,
      name: input.name.trim() || id,
      domain,
      description: input.description?.replace(/\s+/g, " ").trim().slice(0, 80) || undefined,
      transport,
      url: input.url?.trim() || undefined,
      headers: input.headers && Object.keys(input.headers).length > 0 ? input.headers : undefined,
      command: input.command?.trim() || undefined,
      args: Array.isArray(input.args) ? input.args.map(String) : undefined,
      env: input.env && Object.keys(input.env).length > 0 ? input.env : undefined,
      enabled: input.enabled !== false,
    };

    // A failed edit must leave the previous connection and its tools usable.
    this.persist(new Map(this.servers).set(id, record));
    // Close old live connection & invalidate any in-flight connect if server config changed
    this.bumpEpoch(id);
    const existingConn = this.connections.get(id);
    if (existingConn) {
      existingConn.close();
      this.connections.delete(id);
    }
    this.errors.delete(id);
    this.rebuildNativeToolMap();
    this.notify();
    return record;
  }

  /**
   * Updates Layer 1 (`domain`) and/or Layer 2 (`description`) metadata in-place
   * WITHOUT tearing down an active live MCP connection.
   */
  updateServerMeta(
    idOrName: string,
    patch: { domain?: string; description?: string }
  ): McpServerRecord | null {
    const existing = this.findServer(idOrName);
    if (!existing) return null;
    const nextRecord: McpServerRecord = {
      ...existing,
      ...(patch.domain !== undefined ? { domain: normalizeMcpDomain(patch.domain) } : {}),
      ...(patch.description !== undefined
        ? {
            description:
              patch.description.replace(/\s+/g, " ").trim().slice(0, 80) || existing.description,
          }
        : {}),
    };
    this.persist(new Map(this.servers).set(existing.id, nextRecord));
    this.notify();
    return nextRecord;
  }

  /**
   * Imports standard `{ "mcpServers": { "<name>": { url/command/headers/args/env } } }` JSON
   * (also accepts unwrapped `{ "<name>": { ... } }`).
   */
  importConfigJson(
    rawJson: string,
    options?: { disableStdio?: boolean; defaultDomain?: string; defaultDescription?: string }
  ): McpServerRecord[] {
    const parsed = JSON.parse(rawJson) as Record<string, unknown>;
    if (!parsed || typeof parsed !== "object") {
      throw new Error("Invalid MCP JSON config");
    }
    const map =
      parsed.mcpServers && typeof parsed.mcpServers === "object"
        ? (parsed.mcpServers as Record<string, Record<string, unknown>>)
        : (parsed as Record<string, Record<string, unknown>>);

    const added: McpServerRecord[] = [];
    const batchIds = new Set<string>();
    for (const [name, cfg] of Object.entries(map)) {
      if (!cfg || typeof cfg !== "object") continue;
      const url =
        typeof cfg.url === "string"
          ? cfg.url
          : typeof cfg.serverUrl === "string"
            ? cfg.serverUrl
            : typeof cfg.httpUrl === "string"
              ? cfg.httpUrl
              : undefined;
      const command = typeof cfg.command === "string" ? cfg.command : undefined;
      if (!url && !command) continue;

      const rawType = String(cfg.type || cfg.transport || "").toLowerCase();
      let transport: McpTransport;
      if (rawType === "stdio" || (!url && command)) {
        transport = "stdio";
      } else if (rawType === "sse" || (rawType === "" && url?.includes("/sse"))) {
        transport = "sse";
      } else {
        transport = "http";
      }

      const headers: Record<string, string> = {};
      if (cfg.headers && typeof cfg.headers === "object") {
        for (const [k, v] of Object.entries(cfg.headers as Record<string, unknown>)) {
          if (v !== undefined && v !== null) headers[k] = String(v);
        }
      }
      const hasAuthHeader = Object.keys(headers).some((k) => k.toLowerCase() === "authorization");
      if (typeof cfg.bearerToken === "string" && cfg.bearerToken.trim() && !hasAuthHeader) {
        headers.Authorization = `Bearer ${cfg.bearerToken.trim()}`;
      }

      const env: Record<string, string> = {};
      if (cfg.env && typeof cfg.env === "object") {
        for (const [k, v] of Object.entries(cfg.env as Record<string, unknown>)) {
          if (v !== undefined && v !== null) env[k] = String(v);
        }
      }

      const args = Array.isArray(cfg.args) ? cfg.args.map(String) : undefined;
      const domain =
        typeof cfg.domain === "string" && cfg.domain.trim()
          ? normalizeMcpDomain(cfg.domain)
          : options?.defaultDomain?.trim()
            ? normalizeMcpDomain(options.defaultDomain)
            : undefined;
      const description =
        typeof cfg.description === "string" && cfg.description.trim()
          ? cfg.description.trim()
          : options?.defaultDescription?.trim() || undefined;

      let id = sanitizeId(name);
      if (batchIds.has(id)) {
        let suffix = 2;
        while (batchIds.has(`${id}-${suffix}`)) suffix++;
        id = `${id}-${suffix}`;
      }
      batchIds.add(id);

      added.push(
        this.upsertServer({
          id,
          name,
          domain,
          description,
          transport,
          url,
          headers: Object.keys(headers).length > 0 ? headers : undefined,
          command,
          args,
          env: Object.keys(env).length > 0 ? env : undefined,
          enabled: cfg.disabled !== true && cfg.enabled !== false && !(options?.disableStdio && transport === "stdio"),
        })
      );
    }

    if (added.length === 0) {
      throw new Error("No valid MCP server entries found in JSON (expected url or command)");
    }
    return added;
  }

  removeServer(idOrName: string): boolean {
    const s = this.findServer(idOrName);
    if (!s) return false;
    const next = new Map(this.servers);
    next.delete(s.id);
    this.persist(next);
    this.bumpEpoch(s.id);
    const conn = this.connections.get(s.id);
    if (conn) {
      conn.close();
      this.connections.delete(s.id);
    }
    this.errors.delete(s.id);
    this.rebuildNativeToolMap();
    this.notify();
    return true;
  }

  disconnectServer(idOrName: string): boolean {
    const s = this.findServer(idOrName);
    if (!s) return false;
    this.bumpEpoch(s.id);
    const conn = this.connections.get(s.id);
    if (conn) {
      conn.close();
      this.connections.delete(s.id);
    }
    this.rebuildNativeToolMap();
    this.notify();
    return true;
  }

  private joinConnection(id: string, pending: PendingConnection, signal?: AbortSignal): Promise<McpServerStatus> {
    pending.waiters++;
    if (!signal) return pending.promise;
    return new Promise((resolve, reject) => {
      const onAbort = () => {
        if (--pending.waiters === 0 && this.inFlightConnects.get(id) === pending) {
          this.bumpEpoch(id);
          this.notify();
        }
        reject(new Error("MCP connection aborted"));
      };
      signal.addEventListener("abort", onAbort, { once: true });
      pending.promise.then(resolve, reject).finally(() => signal.removeEventListener("abort", onAbort));
      if (signal.aborted) onAbort();
    });
  }

  async connectServer(idOrName: string, signal?: AbortSignal): Promise<McpServerStatus> {
    signal?.throwIfAborted();
    if (this.disposed) {
      throw new Error("McpManager has been disposed");
    }
    const s = this.findServer(idOrName);
    if (!s) {
      throw new Error(`MCP server "${idOrName}" not found`);
    }

    // Deduplicate concurrent connection attempts to the same server
    const existingFlight = this.inFlightConnects.get(s.id);
    if (existingFlight) {
      return this.joinConnection(s.id, existingFlight, signal);
    }

    const epoch = this.bumpEpoch(s.id);
    const old = this.connections.get(s.id);
    if (old) {
      old.close();
      this.connections.delete(s.id);
    }

    this.connecting.add(s.id);
    this.errors.delete(s.id);
    this.notify();

    const handleRuntimeClose = () => {
      if (this.serverEpochs.get(s.id) !== epoch) return;
      if (this.connections.has(s.id)) {
        this.connections.delete(s.id);
        this.rebuildNativeToolMap();
        this.notify();
      }
    };

    const controller = new AbortController();
    const connectOnce = async (): Promise<LiveConnection> => {
      if (s.transport === "stdio") {
        return connectStdio(s, controller.signal, handleRuntimeClose);
      }
      if (s.transport === "sse") {
        return connectLegacySse(s, controller.signal, handleRuntimeClose);
      }
      try {
        return await connectStreamableHttp(s, controller.signal);
      } catch (httpErr) {
        controller.signal.throwIfAborted();
        // If server rejects POST with 405 or expects legacy SSE, automatically fall back to SSE
        const msg = httpErr instanceof Error ? httpErr.message : String(httpErr);
        if (/405|404|Method Not Allowed|text\/event-stream/i.test(msg)) {
          return connectLegacySse(s, controller.signal, handleRuntimeClose);
        }
        throw httpErr;
      }
    };

    let flight!: Promise<McpServerStatus>;
    flight = (async (): Promise<McpServerStatus> => {
      try {
        let conn!: LiveConnection;
        for (let attempt = 0; ; attempt++) {
          try {
            conn = await connectOnce();
            break;
          } catch (attemptErr) {
            const canRetry =
              attempt < MCP_CONNECT_MAX_RETRIES &&
              !this.disposed &&
              this.serverEpochs.get(s.id) === epoch &&
              this.servers.has(s.id) &&
              !controller.signal.aborted &&
              isTransientMcpConnectError(attemptErr, s.transport);
            if (!canRetry) throw attemptErr;
            const backoffMs = Math.round(400 * Math.pow(2, attempt) * (0.85 + Math.random() * 0.3));
            await sleepWithAbort(backoffMs, controller.signal);
            if (this.disposed || this.serverEpochs.get(s.id) !== epoch || !this.servers.has(s.id)) {
              throw new Error(`MCP server "${s.name}" connection superseded or cancelled`);
            }
          }
        }

        // Guard against dispose / disconnect / remove / re-upsert racing with handshake
        if (this.disposed || this.serverEpochs.get(s.id) !== epoch || !this.servers.has(s.id)) {
          try {
            conn.close();
          } catch {
            // ignore
          }
          throw new Error(`MCP server "${s.name}" connection superseded or cancelled`);
        }

        this.connections.set(s.id, conn);
        this.errors.delete(s.id);
        // Auto-populate brief 1-line description on first connect if user did not supply one
        if (!s.description?.trim()) {
          const description = summarizeServerBriefly(s, conn.serverDescription, conn.tools);
          try {
            this.persist(new Map(this.servers).set(s.id, { ...s, description }));
          } catch {
            // The live connection remains usable without this optional cache.
          }
        }
        this.rebuildNativeToolMap();
      } catch (err) {
        if (!this.disposed && this.serverEpochs.get(s.id) === epoch && this.servers.has(s.id)) {
          this.errors.set(s.id, err instanceof Error ? err.message : String(err));
        }
        throw err;
      } finally {
        if (this.inFlightConnects.get(s.id)?.promise === flight) {
          this.inFlightConnects.delete(s.id);
        }
        if (this.serverEpochs.get(s.id) === epoch) {
          this.connecting.delete(s.id);
        }
        this.notify();
      }

      const st = this.listServers().find((x) => x.id === s.id);
      if (!st) throw new Error(`MCP server "${s.name}" was removed`);
      return st;
    })();

    const pending = { controller, promise: flight, waiters: 0 };
    this.inFlightConnects.set(s.id, pending);
    return this.joinConnection(s.id, pending, signal);
  }

  async ensureConnected(idOrName: string, signal?: AbortSignal): Promise<LiveConnection> {
    signal?.throwIfAborted();
    const s = this.findServer(idOrName);
    if (!s) {
      throw new Error(`MCP server "${idOrName}" not found`);
    }
    const existing = this.connections.get(s.id);
    if (existing) return existing;
    if (!s.enabled) throw new Error(`MCP server "${s.name}" is disabled. Connect it explicitly first.`);
    await this.connectServer(s.id, signal);
    const fresh = this.connections.get(s.id);
    if (!fresh) {
      throw new Error(`Failed to connect MCP server "${s.name}"`);
    }
    return fresh;
  }

  async listTools(idOrName?: string, signal?: AbortSignal): Promise<Array<{ server: string; tools: McpToolSpec[] }>> {
    if (idOrName?.trim()) {
      const s = this.findServer(idOrName);
      if (!s) throw new Error(`MCP server "${idOrName}" not found`);
      const conn = await this.ensureConnected(s.id, signal);
      return [{ server: s.name, tools: conn.tools }];
    }
    const results: Array<{ server: string; tools: McpToolSpec[] }> = [];
    for (const s of this.servers.values()) {
      if (!s.enabled && !this.connections.has(s.id)) continue;
      try {
        const conn = await this.ensureConnected(s.id, signal);
        results.push({ server: s.name, tools: conn.tools });
      } catch (err) {
        results.push({
          server: s.name,
          tools: [
            {
              name: "__connection_error__",
              description: err instanceof Error ? err.message : String(err),
              inputSchema: {},
            },
          ],
        });
      }
    }
    return results;
  }

  async callTool(params: {
    server: string;
    tool: string;
    arguments?: Record<string, unknown>;
    timeoutMs?: number;
    signal?: AbortSignal;
  }): Promise<unknown> {
    let activeConn = await this.ensureConnected(params.server, params.signal);
    if (this.connections.get(activeConn.serverId) !== activeConn) {
      throw new Error("MCP connection superseded");
    }
    let expectedEpoch = this.serverEpochs.get(activeConn.serverId);

    for (let reconnectAttempt = 0; ; reconnectAttempt++) {
      try {
        return await activeConn.callRpc(
          "tools/call",
          {
            name: params.tool,
            arguments: params.arguments || {},
          },
          {
            timeoutMs: params.timeoutMs ?? 20 * 60 * 1000,
            signal: params.signal,
          }
        );
      } catch (err) {
        // Auto-reconnect ONLY on true transport/session/gateway failures — NEVER on application-level
        // MCP RPC errors (e.g. "404 Not Found" / "Issue closed"), aborts, manual disconnects, or tool execution timeouts!
        const canReconnect =
          reconnectAttempt < MCP_CALL_MAX_RECONNECTS &&
          !this.disposed &&
          this.serverEpochs.get(activeConn.serverId) === expectedEpoch &&
          !params.signal?.aborted &&
          isReconnectableMcpCallError(err);

        if (!canReconnect) {
          throw err;
        }

        const s = this.findServer(params.server);
        if (!s) throw err;

        if (reconnectAttempt > 0) {
          const backoffMs = Math.round(250 * Math.pow(2, reconnectAttempt - 1) * (0.85 + Math.random() * 0.3));
          await sleepWithAbort(backoffMs, params.signal);
          // Re-verify manual disconnect / removal did not happen during backoff
          if (this.disposed || this.serverEpochs.get(activeConn.serverId) !== expectedEpoch) {
            throw err;
          }
        }

        await this.connectServer(s.id, params.signal);
        const fresh = this.connections.get(s.id);
        if (!fresh) throw err;
        activeConn = fresh;
        expectedEpoch = this.serverEpochs.get(s.id);
      }
    }
  }

  private rebuildNativeToolMap() {
    this.nativeToolMap.clear();
    this.nativeToolSchemas.clear();
    const usedNames = new Set<string>();
    for (const s of this.servers.values()) {
      // An explicitly approved one-off connection is usable even when
      // startup auto-connection is disabled.
      const conn = this.connections.get(s.id);
      if (!conn) continue;
      for (const tool of conn.tools) {
        const nativeName = makeNativeToolName(s.id, tool.name, usedNames);
        const cleanDesc = (tool.description || tool.name)
          .replace(/\s+/g, " ")
          .trim()
          .slice(0, 140);
        this.nativeToolMap.set(nativeName, {
          nativeName,
          serverId: s.id,
          serverName: s.name,
          toolName: tool.name,
        });
        this.nativeToolSchemas.set(nativeName, {
          name: nativeName,
          description: `[MCP:${s.name}] ${cleanDesc}`,
          parameters: sanitizeMcpInputSchema(tool.inputSchema),
        });
      }
    }
  }

  /** Layer 1: Capability domain counts for progressive disclosure */
  listDomains(scopeFilter?: string[]): McpDomainCount[] {
    const filterSet =
      scopeFilter && scopeFilter.length > 0
        ? new Set(scopeFilter.map((x) => x.trim().toLowerCase()).filter(Boolean))
        : null;
    const counts = new Map<string, number>();
    for (const s of this.servers.values()) {
      if (!s.enabled && !this.connections.has(s.id)) continue;
      if (filterSet && !filterSet.has(s.id.toLowerCase()) && !filterSet.has(s.name.toLowerCase())) {
        continue;
      }
      const dom = normalizeMcpDomain(s.domain);
      counts.set(dom, (counts.get(dom) ?? 0) + 1);
    }
    return Array.from(counts.entries())
      .map(([domain, count]) => ({ domain, count }))
      .sort((a, b) => b.count - a.count || a.domain.localeCompare(b.domain));
  }

  /**
   * Layer 2: Compact tool summary catalog (`{ name, summary }`, strictly NO `inputSchema`).
   * Supports keyword filtering (`query`) and bounded page size (`limit`) so even 80+ tool
   * servers cost only a few hundred tokens on demand.
   */
  async listToolSummaries(params: {
    server?: string;
    domain?: string;
    query?: string;
    limit?: number;
    scopeFilter?: string[];
    signal?: AbortSignal;
  }): Promise<
    Array<{
      server: string;
      domain: string;
      totalTools: number;
      matchedTools: number;
      truncated: boolean;
      tools: McpToolSummary[];
      error?: string;
    }>
  > {
    const filterSet =
      params.scopeFilter && params.scopeFilter.length > 0
        ? new Set(params.scopeFilter.map((x) => x.trim().toLowerCase()).filter(Boolean))
        : null;
    const domainFilter = params.domain?.trim().toLowerCase();
    const tokens = (params.query || "")
      .trim()
      .toLowerCase()
      .split(/[\s,;|/]+/)
      .filter(Boolean);
    const limit = Math.min(100, Math.max(1, Math.floor(params.limit ?? 40)));

    const targets: McpServerRecord[] = [];
    if (params.server?.trim()) {
      const s = this.findServer(params.server);
      if (!s) throw new Error(`MCP server "${params.server}" not found`);
      if (filterSet && !filterSet.has(s.id.toLowerCase()) && !filterSet.has(s.name.toLowerCase())) {
        throw new Error(`MCP server "${s.name}" is outside this session's allowed mcpServers scope`);
      }
      targets.push(s);
    } else {
      for (const s of this.servers.values()) {
        if (!s.enabled && !this.connections.has(s.id)) continue;
        if (filterSet && !filterSet.has(s.id.toLowerCase()) && !filterSet.has(s.name.toLowerCase())) {
          continue;
        }
        const dom = normalizeMcpDomain(s.domain);
        if (domainFilter && dom !== domainFilter && !dom.includes(domainFilter)) continue;
        targets.push(s);
      }
    }

    const results: Array<{
      server: string;
      domain: string;
      totalTools: number;
      matchedTools: number;
      truncated: boolean;
      tools: McpToolSummary[];
      error?: string;
    }> = [];

    for (const s of targets) {
      const dom = normalizeMcpDomain(s.domain);
      try {
        const conn = await this.ensureConnected(s.id, params.signal);
        let matched = conn.tools;
        if (tokens.length > 0) {
          // Rank full-AND matches highest, then partial multi-keyword matches by hit count & tool-name weight
          // so exploratory queries like "search immediates field access write" never return 0/130 tools.
          const scored: Array<{ tool: (typeof conn.tools)[number]; score: number }> = [];
          for (const t of conn.tools) {
            const nameLow = t.name.toLowerCase();
            const hay = `${nameLow} ${(t.description || "").toLowerCase()}`;
            let hits = 0;
            let nameHits = 0;
            for (const tok of tokens) {
              if (hay.includes(tok)) {
                hits += 1;
                if (nameLow.includes(tok)) nameHits += 1;
              }
            }
            if (hits > 0) {
              const allMatchBonus = hits === tokens.length ? 1000 : 0;
              scored.push({ tool: t, score: allMatchBonus + hits * 10 + nameHits * 5 });
            }
          }
          scored.sort((a, b) => b.score - a.score || a.tool.name.localeCompare(b.tool.name));
          matched = scored.map((entry) => entry.tool);
        }
        const sliced = matched.slice(0, limit).map((t) => ({
          name: t.name,
          summary: summarizeToolBriefly(t),
        }));
        results.push({
          server: s.name,
          domain: dom,
          totalTools: conn.tools.length,
          matchedTools: matched.length,
          truncated: matched.length > sliced.length,
          tools: sliced,
        });
      } catch (err) {
        results.push({
          server: s.name,
          domain: dom,
          totalTools: 0,
          matchedTools: 0,
          truncated: false,
          tools: [],
          error: err instanceof Error ? err.message : String(err),
        });
      }
    }
    return results;
  }

  /**
   * Layer 3 (sync helper for already-connected servers): returns sanitized compact
   * parameter schemas for specifically requested tool names.
   */
  describeConnectedTools(
    serverIdOrName: string,
    toolNames: string[]
  ): {
    server: string;
    tools: Array<{ name: string; description: string; parameters: Record<string, unknown> }>;
    notFound: string[];
    suggestions?: string[];
  } {
    const s = this.findServer(serverIdOrName);
    if (!s) return { server: serverIdOrName, tools: [], notFound: toolNames };
    const conn = this.connections.get(s.id);
    if (!conn) return { server: s.name, tools: [], notFound: toolNames };

    const byLower = new Map<string, McpToolSpec>();
    for (const t of conn.tools) byLower.set(t.name.toLowerCase(), t);

    const found: Array<{ name: string; description: string; parameters: Record<string, unknown> }> = [];
    const notFound: string[] = [];
    const seen = new Set<string>();
    for (const rawName of toolNames.slice(0, 10)) {
      const clean = rawName.trim();
      if (!clean) continue;
      // Also allow callers passing `mcp__<server>__<tool>` form
      const stripped = clean.startsWith("mcp__")
        ? clean.replace(/^mcp__[^_]+(?:_[^_]+)*__/, "")
        : clean;
      const spec = byLower.get(clean.toLowerCase()) ?? byLower.get(stripped.toLowerCase());
      if (spec) {
        if (!seen.has(spec.name)) {
          seen.add(spec.name);
          found.push({
            name: spec.name,
            description: (spec.description || spec.name).replace(/\s+/g, " ").trim().slice(0, 220),
            parameters: sanitizeMcpInputSchema(spec.inputSchema),
          });
        }
      } else {
        notFound.push(clean);
      }
    }

    let suggestions: string[] | undefined;
    if (notFound.length > 0 && conn.tools.length > 0) {
      const needles = notFound.map((n) => n.toLowerCase());
      const matches = conn.tools
        .filter((t) => {
          const tl = t.name.toLowerCase();
          return needles.some((n) => tl.includes(n) || n.includes(tl));
        })
        .slice(0, 8)
        .map((t) => t.name);
      if (matches.length > 0) suggestions = matches;
    }

    return { server: s.name, tools: found, notFound, ...(suggestions ? { suggestions } : {}) };
  }

  /**
   * Layer 3 (async): ensures the server is connected, then returns sanitized full
   * parameter schemas ONLY for the requested tool name(s) (1-10 tools).
   */
  async describeTools(params: {
    server: string;
    tools: string[];
    scopeFilter?: string[];
    signal?: AbortSignal;
  }): Promise<{
    server: string;
    tools: Array<{ name: string; description: string; parameters: Record<string, unknown> }>;
    notFound: string[];
    suggestions?: string[];
  }> {
    const filterSet =
      params.scopeFilter && params.scopeFilter.length > 0
        ? new Set(params.scopeFilter.map((x) => x.trim().toLowerCase()).filter(Boolean))
        : null;
    const s = this.findServer(params.server);
    if (!s) throw new Error(`MCP server "${params.server}" not found`);
    if (filterSet && !filterSet.has(s.id.toLowerCase()) && !filterSet.has(s.name.toLowerCase())) {
      throw new Error(`MCP server "${s.name}" is outside this session's allowed mcpServers scope`);
    }
    await this.ensureConnected(s.id, params.signal);
    return this.describeConnectedTools(s.id, params.tools);
  }

  /**
   * Builds the progressive 3-layer pinned MCP module for `<pinned_core_context>`:
   * - Never dumps full tool JSON schemas at Token 0 (eliminates 30K-40K baseline bloat & preserves ~99% KV cache).
   * - <= 12 servers: Layer 1 domain + Layer 2 concise 1-line summary per server.
   * - >  12 servers: Layer 1 domain counts only.
   */
  buildContextSection(scopeFilter?: string[]): {
    text: string;
    count: number;
    layer: 1 | 2;
    domains: McpDomainCount[];
  } {
    const filterSet =
      scopeFilter && scopeFilter.length > 0
        ? new Set(scopeFilter.map((x) => x.trim().toLowerCase()).filter(Boolean))
        : null;

    const scoped = Array.from(this.servers.values()).filter(
      (s) =>
        (s.enabled || this.connections.has(s.id)) &&
        (!filterSet || filterSet.has(s.id.toLowerCase()) || filterSet.has(s.name.toLowerCase()))
    );

    if (scoped.length === 0) {
      return {
        count: 0,
        layer: 2,
        domains: [],
        text: filterSet
          ? `No MCP servers in scoped list (${Array.from(filterSet).join(", ")}).`
          : "None registered. To add an MCP server from user instructions or JSON, call `mcp(action=\"begin_add\")` or `mcp(action=\"add\" / \"import_json\")`.",
      };
    }

    const domainCounts = new Map<string, number>();
    for (const s of scoped) {
      const dom = normalizeMcpDomain(s.domain);
      domainCounts.set(dom, (domainCounts.get(dom) ?? 0) + 1);
    }
    const domains: McpDomainCount[] = Array.from(domainCounts.entries())
      .map(([domain, count]) => ({ domain, count }))
      .sort((a, b) => b.count - a.count || a.domain.localeCompare(b.domain));

    if (scoped.length > MCP_LAYER1_THRESHOLD) {
      const domainList = domains.map((d) => `${d.domain}(${d.count})`).join(", ");
      return {
        count: scoped.length,
        layer: 1,
        domains,
        text: [
          `Domains [${scoped.length} servers]: ${domainList}`,
          `Progressive 3-layer usage: \`mcp(action="servers", domain="<domain>")\` -> \`mcp(action="list_tools", server="<name>", query="<kw>")\` (L2 summaries) -> \`mcp(action="describe_tool", server="<name>", tools=[...])\` (L3 schemas) -> \`mcp(action="call", server="<name>", tool="<tool>", arguments={...})\`.`,
        ].join("\n"),
      };
    }

    const lines = scoped.map((s) => {
      const conn = this.connections.get(s.id);
      const dom = normalizeMcpDomain(s.domain);
      const brief = summarizeServerBriefly(s, conn?.serverDescription, conn?.tools || []);
      const stateTag = conn
        ? `${conn.tools.length} tools`
        : this.connecting.has(s.id)
          ? "connecting"
          : "disconnected";
      return `- [${dom}] ${s.name} (${stateTag}): ${brief}`;
    });

    return {
      count: scoped.length,
      layer: 2,
      domains,
      text: `${lines.join("\n")}\nProgressive MCP tools: call \`mcp(action="list_tools", server="<name>", query="<kw>")\` for L2 summaries, \`mcp(action="describe_tool", server="<name>", tools=[...])\` for L3 parameter schemas, then \`mcp(action="call", server="<name>", tool="<tool>", arguments={...})\`.`,
    };
  }

  /**
   * Returns native LLM function-calling schemas (`mcp__<server>__<tool>`) for all
   * currently connected enabled MCP servers so models can invoke MCP tools natively.
   */
  getNativeToolSchemas(scopeFilter?: string[]): CoreToolSchema[] {
    this.rebuildNativeToolMap();
    const filterSet =
      scopeFilter && scopeFilter.length > 0
        ? new Set(scopeFilter.map((x) => x.trim().toLowerCase()).filter(Boolean))
        : null;

    const schemas: CoreToolSchema[] = [];
    for (const [nativeName, ref] of this.nativeToolMap.entries()) {
      if (
        filterSet &&
        !filterSet.has(ref.serverId.toLowerCase()) &&
        !filterSet.has(ref.serverName.toLowerCase())
      ) {
        continue;
      }
      const schema = this.nativeToolSchemas.get(nativeName);
      if (schema) schemas.push(schema);
    }
    return schemas;
  }

  resolveNativeTool(nativeToolName: string): NativeMcpToolRef | null {
    return this.nativeToolMap.get(nativeToolName) ?? null;
  }

  /**
   * Connects all enabled persisted MCP servers in parallel (best-effort on startup).
   */
  async connectAllEnabled(): Promise<void> {
    if (this.disposed) return;
    const enabled = Array.from(this.servers.values()).filter((s) => s.enabled);
    await Promise.allSettled(
      enabled.map((s) => this.connectServer(s.id).catch(() => {}))
    );
  }

  disposeAll() {
    this.disposed = true;
    for (const id of this.servers.keys()) {
      this.bumpEpoch(id);
    }
    for (const conn of this.connections.values()) {
      try {
        conn.close();
      } catch {
        // ignore
      }
    }
    this.connections.clear();
    this.nativeToolMap.clear();
    this.nativeToolSchemas.clear();
    this.connecting.clear();
    this.inFlightConnects.clear();
    this.listeners.clear();
  }
}
