import { spawn, type ChildProcess } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import type { CoreToolSchema } from "./types";

export type McpTransport = "http" | "sse" | "stdio";

export interface McpServerRecord {
  id: string;
  name: string;
  /** Short 1-line summary shown in the pinned never-compressed Core Context */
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

function makeNativeToolName(serverId: string, toolName: string): string {
  const sPart = serverId.replace(/[^a-zA-Z0-9_-]+/g, "_").replace(/^_+|_+$/g, "") || "srv";
  const tPart = toolName.replace(/[^a-zA-Z0-9_-]+/g, "_").replace(/^_+|_+$/g, "") || "tool";
  const full = `mcp__${sPart}__${tPart}`;
  if (full.length <= 64) return full;
  // Deterministic 4-char suffix to avoid collisions on >64 char names
  let hash = 0;
  for (let i = 0; i < full.length; i++) {
    hash = (hash * 31 + full.charCodeAt(i)) >>> 0;
  }
  const suffix = hash.toString(36).slice(0, 4).padStart(4, "0");
  return `${full.slice(0, 59)}_${suffix}`;
}

function sanitizeMcpInputSchema(raw?: Record<string, unknown>): Record<string, unknown> {
  if (!raw || typeof raw !== "object") {
    return { type: "object", properties: {} };
  }
  const copy: Record<string, unknown> = { ...raw };
  if (!copy.type) copy.type = "object";
  if (copy.type === "object" && (!copy.properties || typeof copy.properties !== "object")) {
    copy.properties = {};
  }
  // Remove JSON Schema meta keys rejected by some strict LLM providers (e.g. Gemini)
  delete copy.$schema;
  delete copy.additionalProperties;
  return copy;
}

function buildEnrichedEnv(extra?: Record<string, string>): NodeJS.ProcessEnv {
  const env: NodeJS.ProcessEnv = { ...process.env, ...(extra || {}) };
  if (process.platform !== "win32") {
    const parts = (env.PATH || "").split(":").filter(Boolean);
    for (const p of [
      "/opt/homebrew/bin",
      "/usr/local/bin",
      "/usr/bin",
      "/bin",
      "/usr/sbin",
      "/sbin",
    ]) {
      if (!parts.includes(p)) parts.push(p);
    }
    env.PATH = parts.join(":");
  }
  return env;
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

/**
 * Parses an SSE text payload or stream to extract the JSON-RPC response matching `targetId`.
 */
async function readSseJsonRpc(
  res: Response,
  targetId: number
): Promise<JsonRpcResponse> {
  if (!res.body) {
    throw new Error("MCP SSE response body is empty");
  }
  const reader = res.body.getReader();
  const decoder = new TextDecoder();
  let buffer = "";
  let dataLines: string[] = [];
  let lastValid: JsonRpcResponse | null = null;

  const flushEvent = (): JsonRpcResponse | null => {
    if (dataLines.length === 0) return null;
    const raw = dataLines.join("\n").trim();
    dataLines = [];
    if (!raw || raw === "[DONE]") return null;
    try {
      const parsed = JSON.parse(raw) as JsonRpcResponse;
      if (parsed && typeof parsed === "object") {
        lastValid = parsed;
        if (parsed.id === targetId || (parsed.id !== undefined && String(parsed.id) === String(targetId))) {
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
      const { done, value } = await reader.read();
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
    const finalHit = flushEvent();
    if (finalHit) return finalHit;
    if (lastValid) return lastValid;
    throw new Error("MCP SSE stream closed without returning a JSON-RPC response");
  } finally {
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
  server: McpServerRecord
): Promise<LiveConnection> {
  if (!server.url?.trim()) {
    throw new Error(`MCP server "${server.name}" is missing url`);
  }
  const endpoint = server.url.trim();
  let sessionId: string | null = null;
  let nextId = 1;

  const callRpc: LiveConnection["callRpc"] = async (method, params, options) => {
    const id = options?.notification ? undefined : nextId++;
    const payload: Record<string, unknown> = {
      jsonrpc: "2.0",
      method,
    };
    if (id !== undefined) payload.id = id;
    if (params !== undefined) payload.params = params;

    const headers: Record<string, string> = {
      "Content-Type": "application/json",
      Accept: "application/json, text/event-stream",
      ...(server.headers || {}),
    };
    if (sessionId) {
      headers["Mcp-Session-Id"] = sessionId;
    }

    const controller = new AbortController();
    const timeoutMs = options?.timeoutMs ?? 20 * 60 * 1000;
    const timer = setTimeout(() => controller.abort(), timeoutMs);
    const onAbort = () => controller.abort();
    options?.signal?.addEventListener("abort", onAbort, { once: true });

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
        // Notifications may return 202 Accepted or 204 No Content
        return undefined;
      }

      if (!res.ok) {
        const text = await res.text().catch(() => "");
        throw new Error(`MCP HTTP ${res.status}: ${text.slice(0, 350)}`);
      }

      const ct = (res.headers.get("content-type") || "").toLowerCase();
      let rpc: JsonRpcResponse;
      if (ct.includes("text/event-stream")) {
        rpc = await readSseJsonRpc(res, id!);
      } else {
        const rawText = await res.text();
        if (!rawText.trim()) {
          return {};
        }
        rpc = JSON.parse(rawText) as JsonRpcResponse;
      }

      if (rpc.error) {
        throw new Error(
          `MCP RPC error (${rpc.error.code ?? -1}): ${rpc.error.message || JSON.stringify(rpc.error)}`
        );
      }
      return rpc.result;
    } catch (err) {
      if (err instanceof Error && err.name === "AbortError") {
        throw new Error(
          options?.signal?.aborted
            ? "MCP call aborted"
            : `MCP call timed out after ${Math.round(timeoutMs / 1000)}s`
        );
      }
      throw err;
    } finally {
      clearTimeout(timer);
      options?.signal?.removeEventListener("abort", onAbort);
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
    { timeoutMs: 20_000 }
  );

  // Best-effort notifications/initialized (some servers ignore or 202 it)
  await callRpc("notifications/initialized", {}, { timeoutMs: 10_000, notification: true }).catch(
    () => {}
  );

  const toolsResult = (await callRpc("tools/list", {}, { timeoutMs: 20_000 })) as {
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
async function connectLegacySse(server: McpServerRecord): Promise<LiveConnection> {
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

  const res = await fetch(baseUrl, {
    method: "GET",
    headers: {
      Accept: "text/event-stream",
      ...(server.headers || {}),
    },
    signal: streamCtrl.signal,
  });

  if (!res.ok || !res.body) {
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
          postEndpoint = new URL(data, baseUrl).toString();
          resolveEndpoint(postEndpoint);
        } catch {
          postEndpoint = data;
          resolveEndpoint(postEndpoint);
        }
        return;
      }

      try {
        const msg = JSON.parse(data) as JsonRpcResponse;
        if (msg.id !== undefined && msg.id !== null) {
          const waiter = pending.get(String(msg.id));
          if (waiter) {
            pending.delete(String(msg.id));
            if (msg.error) {
              waiter.reject(
                new Error(
                  `MCP RPC error (${msg.error.code ?? -1}): ${msg.error.message || "Unknown"}`
                )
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
    } catch (err) {
      if (!postEndpoint) {
        rejectEndpoint(err instanceof Error ? err : new Error(String(err)));
      }
    } finally {
      for (const [, w] of pending) {
        w.reject(new Error("MCP SSE connection closed"));
      }
      pending.clear();
    }
  })();

  // Wait up to 15s for endpoint event
  const ep = await Promise.race([
    endpointPromise,
    new Promise<string>((_, reject) =>
      setTimeout(() => reject(new Error("Timed out waiting for MCP SSE endpoint event")), 15_000)
    ),
  ]);

  const callRpc: LiveConnection["callRpc"] = async (method, params, options) => {
    const id = options?.notification ? undefined : nextId++;
    const payload: Record<string, unknown> = { jsonrpc: "2.0", method };
    if (id !== undefined) payload.id = id;
    if (params !== undefined) payload.params = params;

    const timeoutMs = options?.timeoutMs ?? 20 * 60 * 1000;
    let waiterPromise: Promise<unknown> | null = null;
    let timer: ReturnType<typeof setTimeout> | undefined;

    if (id !== undefined) {
      waiterPromise = new Promise<unknown>((resolve, reject) => {
        pending.set(String(id), { resolve, reject });
        timer = setTimeout(() => {
          pending.delete(String(id));
          reject(new Error(`MCP SSE call timed out after ${Math.round(timeoutMs / 1000)}s`));
        }, timeoutMs);
        options?.signal?.addEventListener(
          "abort",
          () => {
            pending.delete(String(id));
            if (timer) clearTimeout(timer);
            reject(new Error("MCP call aborted"));
          },
          { once: true }
        );
      });
    }

    const postRes = await fetch(ep, {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        ...(server.headers || {}),
      },
      body: JSON.stringify(payload),
      signal: options?.signal,
    });

    if (!postRes.ok) {
      if (id !== undefined) pending.delete(String(id));
      if (timer) clearTimeout(timer);
      const errText = await postRes.text().catch(() => "");
      throw new Error(`MCP SSE POST failed (${postRes.status}): ${errText.slice(0, 300)}`);
    }

    if (!waiterPromise) return undefined;
    try {
      return await waiterPromise;
    } finally {
      if (timer) clearTimeout(timer);
    }
  };

  const initRes = await callRpc(
    "initialize",
    {
      protocolVersion: "2024-11-05",
      capabilities: {},
      clientInfo: { name: "Zero", version: "0.1.0" },
    },
    { timeoutMs: 20_000 }
  );
  await callRpc("notifications/initialized", {}, { timeoutMs: 10_000, notification: true }).catch(
    () => {}
  );

  const toolsResult = (await callRpc("tools/list", {}, { timeoutMs: 20_000 })) as {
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
      streamCtrl.abort();
      for (const [, w] of pending) {
        w.reject(new Error("MCP SSE closed"));
      }
      pending.clear();
    },
  };
}

/**
 * Connects to a local Stdio MCP server (newline-delimited JSON-RPC 2.0 over stdin/stdout).
 */
async function connectStdio(server: McpServerRecord): Promise<LiveConnection> {
  if (!server.command?.trim()) {
    throw new Error(`MCP stdio server "${server.name}" is missing command`);
  }
  const child: ChildProcess = spawn(server.command.trim(), server.args || [], {
    env: buildEnrichedEnv(server.env),
    stdio: ["pipe", "pipe", "pipe"],
  });

  const pending = new Map<
    string,
    { resolve: (val: unknown) => void; reject: (err: Error) => void }
  >();
  let stderrLog = "";
  let buffer = "";
  let closed = false;
  let nextId = 1;

  const failAll = (msg: string) => {
    closed = true;
    for (const [, w] of pending) {
      w.reject(new Error(msg));
    }
    pending.clear();
  };

  child.stderr?.on("data", (chunk: Buffer) => {
    stderrLog = (stderrLog + chunk.toString("utf8")).slice(-2000);
  });

  child.on("error", (err) => {
    failAll(`MCP stdio process error: ${err.message}`);
  });

  child.on("close", (code) => {
    failAll(`MCP stdio process exited (${code ?? -1})${stderrLog ? `: ${stderrLog.slice(-400)}` : ""}`);
  });

  child.stdout?.on("data", (chunk: Buffer) => {
    buffer += chunk.toString("utf8");
    let nlIdx: number;
    while ((nlIdx = buffer.indexOf("\n")) !== -1) {
      const line = buffer.slice(0, nlIdx).trim();
      buffer = buffer.slice(nlIdx + 1);
      if (!line) continue;
      try {
        const msg = JSON.parse(line) as JsonRpcResponse;
        if (msg.id !== undefined && msg.id !== null) {
          const waiter = pending.get(String(msg.id));
          if (waiter) {
            pending.delete(String(msg.id));
            if (msg.error) {
              waiter.reject(
                new Error(
                  `MCP RPC error (${msg.error.code ?? -1}): ${msg.error.message || "Unknown"}`
                )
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
    if (closed || !child.stdin) {
      throw new Error(`MCP stdio server "${server.name}" is not running`);
    }
    const id = options?.notification ? undefined : nextId++;
    const payload: Record<string, unknown> = { jsonrpc: "2.0", method };
    if (id !== undefined) payload.id = id;
    if (params !== undefined) payload.params = params;

    const line = `${JSON.stringify(payload)}\n`;

    if (id === undefined) {
      child.stdin.write(line);
      return undefined;
    }

    const timeoutMs = options?.timeoutMs ?? 20 * 60 * 1000;
    return await new Promise<unknown>((resolve, reject) => {
      const timer = setTimeout(() => {
        pending.delete(String(id));
        reject(new Error(`MCP stdio call timed out after ${Math.round(timeoutMs / 1000)}s`));
      }, timeoutMs);

      const onAbort = () => {
        pending.delete(String(id));
        clearTimeout(timer);
        reject(new Error("MCP call aborted"));
      };
      options?.signal?.addEventListener("abort", onAbort, { once: true });

      pending.set(String(id), {
        resolve: (val) => {
          clearTimeout(timer);
          options?.signal?.removeEventListener("abort", onAbort);
          resolve(val);
        },
        reject: (err) => {
          clearTimeout(timer);
          options?.signal?.removeEventListener("abort", onAbort);
          reject(err);
        },
      });

      child.stdin?.write(line);
    });
  };

  try {
    const initRes = await callRpc(
      "initialize",
      {
        protocolVersion: "2024-11-05",
        capabilities: {},
        clientInfo: { name: "Zero", version: "0.1.0" },
      },
      { timeoutMs: 20_000 }
    );
    await callRpc("notifications/initialized", {}, { notification: true }).catch(() => {});

    const toolsResult = (await callRpc("tools/list", {}, { timeoutMs: 20_000 })) as {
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
        try {
          child.kill("SIGTERM");
        } catch {
          // ignore
        }
        failAll("MCP stdio disconnected");
      },
    };
  } catch (err) {
    try {
      child.kill("SIGTERM");
    } catch {
      // ignore
    }
    throw err;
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
  private errors = new Map<string, string>();
  private connecting = new Set<string>();
  private listeners = new Set<() => void>();

  constructor(storageDir: string) {
    fs.mkdirSync(storageDir, { recursive: true });
    this.filePath = path.join(storageDir, "mcp-servers.json");
    this.load();
  }

  onChange(listener: () => void): () => void {
    this.listeners.add(listener);
    return () => this.listeners.delete(listener);
  }

  private notify() {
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
          if (s?.id && s?.name && s?.transport) {
            this.servers.set(s.id, s);
          }
        }
      }
    } catch {
      // ignore corrupt file
    }
  }

  private persist() {
    const arr = Array.from(this.servers.values());
    fs.writeFileSync(this.filePath, JSON.stringify(arr, null, 2), "utf8");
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
    const transport: McpTransport =
      input.transport ||
      (input.command ? "stdio" : input.url?.includes("/sse") ? "sse" : "http");
    const record: McpServerRecord = {
      id,
      name: input.name.trim() || id,
      description: input.description?.replace(/\s+/g, " ").trim().slice(0, 80) || undefined,
      transport,
      url: input.url?.trim() || undefined,
      headers: input.headers && Object.keys(input.headers).length > 0 ? input.headers : undefined,
      command: input.command?.trim() || undefined,
      args: Array.isArray(input.args) ? input.args.map(String) : undefined,
      env: input.env && Object.keys(input.env).length > 0 ? input.env : undefined,
      enabled: input.enabled !== false,
    };

    // Close old live connection if server config changed
    const existingConn = this.connections.get(id);
    if (existingConn) {
      existingConn.close();
      this.connections.delete(id);
    }
    this.errors.delete(id);
    this.servers.set(id, record);
    this.persist();
    this.notify();
    return record;
  }

  /**
   * Imports standard `{ "mcpServers": { "<name>": { url/command/headers/args/env } } }` JSON
   * (also accepts unwrapped `{ "<name>": { ... } }`).
   */
  importConfigJson(rawJson: string): McpServerRecord[] {
    const parsed = JSON.parse(rawJson) as Record<string, unknown>;
    if (!parsed || typeof parsed !== "object") {
      throw new Error("Invalid MCP JSON config");
    }
    const map =
      parsed.mcpServers && typeof parsed.mcpServers === "object"
        ? (parsed.mcpServers as Record<string, Record<string, unknown>>)
        : (parsed as Record<string, Record<string, unknown>>);

    const added: McpServerRecord[] = [];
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
      } else if (rawType === "sse") {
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
      if (typeof cfg.bearerToken === "string" && cfg.bearerToken.trim() && !headers.Authorization) {
        headers.Authorization = `Bearer ${cfg.bearerToken.trim()}`;
      }

      const env: Record<string, string> = {};
      if (cfg.env && typeof cfg.env === "object") {
        for (const [k, v] of Object.entries(cfg.env as Record<string, unknown>)) {
          if (v !== undefined && v !== null) env[k] = String(v);
        }
      }

      const args = Array.isArray(cfg.args) ? cfg.args.map(String) : undefined;
      const description =
        typeof cfg.description === "string" && cfg.description.trim()
          ? cfg.description.trim()
          : undefined;
      added.push(
        this.upsertServer({
          id: sanitizeId(name),
          name,
          description,
          transport,
          url,
          headers: Object.keys(headers).length > 0 ? headers : undefined,
          command,
          args,
          env: Object.keys(env).length > 0 ? env : undefined,
          enabled: cfg.disabled === true ? false : true,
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
    const conn = this.connections.get(s.id);
    if (conn) {
      conn.close();
      this.connections.delete(s.id);
    }
    this.errors.delete(s.id);
    this.servers.delete(s.id);
    this.rebuildNativeToolMap();
    this.persist();
    this.notify();
    return true;
  }

  disconnectServer(idOrName: string): boolean {
    const s = this.findServer(idOrName);
    if (!s) return false;
    const conn = this.connections.get(s.id);
    if (conn) {
      conn.close();
      this.connections.delete(s.id);
    }
    this.rebuildNativeToolMap();
    this.notify();
    return true;
  }

  async connectServer(idOrName: string): Promise<McpServerStatus> {
    const s = this.findServer(idOrName);
    if (!s) {
      throw new Error(`MCP server "${idOrName}" not found`);
    }

    const old = this.connections.get(s.id);
    if (old) {
      old.close();
      this.connections.delete(s.id);
    }

    this.connecting.add(s.id);
    this.errors.delete(s.id);
    this.notify();

    try {
      let conn: LiveConnection;
      if (s.transport === "stdio") {
        conn = await connectStdio(s);
      } else if (s.transport === "sse") {
        conn = await connectLegacySse(s);
      } else {
        try {
          conn = await connectStreamableHttp(s);
        } catch (httpErr) {
          // If server rejects POST with 405 or expects legacy SSE, automatically fall back to SSE
          const msg = httpErr instanceof Error ? httpErr.message : String(httpErr);
          if (/405|404|Method Not Allowed|text\/event-stream/i.test(msg)) {
            conn = await connectLegacySse(s);
          } else {
            throw httpErr;
          }
        }
      }
      this.connections.set(s.id, conn);
      this.errors.delete(s.id);
      // Auto-populate brief 1-line description on first connect if user did not supply one
      if (!s.description?.trim()) {
        s.description = summarizeServerBriefly(s, conn.serverDescription, conn.tools);
        this.servers.set(s.id, s);
        this.persist();
      }
      this.rebuildNativeToolMap();
    } catch (err) {
      this.errors.set(s.id, err instanceof Error ? err.message : String(err));
      throw err;
    } finally {
      this.connecting.delete(s.id);
      this.notify();
    }

    return this.listServers().find((x) => x.id === s.id)!;
  }

  async ensureConnected(idOrName: string): Promise<LiveConnection> {
    const s = this.findServer(idOrName);
    if (!s) {
      throw new Error(`MCP server "${idOrName}" not found`);
    }
    const existing = this.connections.get(s.id);
    if (existing) return existing;
    await this.connectServer(s.id);
    const fresh = this.connections.get(s.id);
    if (!fresh) {
      throw new Error(`Failed to connect MCP server "${s.name}"`);
    }
    return fresh;
  }

  async listTools(idOrName?: string): Promise<Array<{ server: string; tools: McpToolSpec[] }>> {
    if (idOrName?.trim()) {
      const s = this.findServer(idOrName);
      if (!s) throw new Error(`MCP server "${idOrName}" not found`);
      const conn = await this.ensureConnected(s.id);
      return [{ server: s.name, tools: conn.tools }];
    }
    const results: Array<{ server: string; tools: McpToolSpec[] }> = [];
    for (const s of this.servers.values()) {
      if (!s.enabled) continue;
      try {
        const conn = await this.ensureConnected(s.id);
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
    const conn = await this.ensureConnected(params.server);
    try {
      return await conn.callRpc(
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
      // Auto-reconnect once on stale session / broken transport (unless aborted or timed out)
      const msg = err instanceof Error ? err.message : String(err);
      if (!/aborted|timed out/i.test(msg) && /session|closed|ECONNRESET|404/i.test(msg)) {
        const s = this.findServer(params.server);
        if (s) {
          await this.connectServer(s.id);
          const fresh = this.connections.get(s.id);
          if (fresh) {
            return await fresh.callRpc(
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
          }
        }
      }
      throw err;
    }
  }

  private rebuildNativeToolMap() {
    this.nativeToolMap.clear();
    for (const s of this.servers.values()) {
      if (!s.enabled) continue;
      const conn = this.connections.get(s.id);
      if (!conn) continue;
      for (const tool of conn.tools) {
        const nativeName = makeNativeToolName(s.id, tool.name);
        this.nativeToolMap.set(nativeName, {
          nativeName,
          serverId: s.id,
          serverName: s.name,
          toolName: tool.name,
        });
      }
    }
  }

  /**
   * Builds the ultra-lean pinned MCP module for the never-compressed Core Context:
   * ONLY displays each MCP module's name + brief 1-line description.
   */
  buildContextSection(scopeFilter?: string[]): { text: string; count: number } {
    const filterSet =
      scopeFilter && scopeFilter.length > 0
        ? new Set(scopeFilter.map((x) => x.trim().toLowerCase()).filter(Boolean))
        : null;

    const scoped = Array.from(this.servers.values()).filter(
      (s) =>
        s.enabled &&
        (!filterSet || filterSet.has(s.id.toLowerCase()) || filterSet.has(s.name.toLowerCase()))
    );

    if (scoped.length === 0) {
      return {
        count: 0,
        text: "None registered. To connect an MCP server from user JSON, call `mcp(action=\"import_json\", configJson=...)`.",
      };
    }

    const lines = scoped.map((s) => {
      const conn = this.connections.get(s.id);
      const brief = summarizeServerBriefly(s, conn?.serverDescription, conn?.tools || []);
      return `- ${s.name}: ${brief}`;
    });

    return {
      count: scoped.length,
      text: `${lines.join("\n")}\nConnected MCP tools are mounted natively as \`mcp__<server>__<tool>\`; call \`mcp(action="connect", server="<name>")\` if a server is not yet connected.`,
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
    for (const s of this.servers.values()) {
      if (!s.enabled) continue;
      if (filterSet && !filterSet.has(s.id.toLowerCase()) && !filterSet.has(s.name.toLowerCase())) {
        continue;
      }
      const conn = this.connections.get(s.id);
      if (!conn) continue;

      for (const tool of conn.tools) {
        const nativeName = makeNativeToolName(s.id, tool.name);
        const cleanDesc = (tool.description || tool.name).replace(/\s+/g, " ").trim().slice(0, 140);
        schemas.push({
          name: nativeName,
          description: `[MCP:${s.name}] ${cleanDesc}`,
          parameters: sanitizeMcpInputSchema(tool.inputSchema),
        });
      }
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
    const enabled = Array.from(this.servers.values()).filter((s) => s.enabled);
    await Promise.allSettled(
      enabled.map((s) => this.connectServer(s.id).catch(() => {}))
    );
  }

  disposeAll() {
    for (const conn of this.connections.values()) {
      try {
        conn.close();
      } catch {
        // ignore
      }
    }
    this.connections.clear();
    this.nativeToolMap.clear();
  }
}
