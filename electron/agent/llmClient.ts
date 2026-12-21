import { sanitizeMiddleMessages } from "./messageSanitizer";
import type {
  CoreToolSchema,
  LlmResponse,
  MiddleMessage,
  ResolvedLlmConfig,
  ThinkingEffort,
  ToolCallItem,
} from "./types";

export interface LlmRetryInfo {
  attempt: number;
  maxRetries: number;
  delayMs: number;
  reason: string;
  hadPartialOutput: boolean;
}

export interface StreamCallbacks {
  onThinkingDelta?: (delta: string) => void;
  onTextDelta?: (delta: string) => void;
  onRetry?: (info: LlmRetryInfo) => void;
  /** After backoff, include any new session context without resetting the retry budget. */
  beforeRetry?: (info: LlmRetryInfo) => Promise<{
    messages: MiddleMessage[];
    systemPrompt: string;
    tools: CoreToolSchema[];
  } | void>;
}

export interface LlmRequestOptions {
  /** Max wait for TCP connect + HTTP response headers (TTFB). Defaults to 120s. */
  requestTimeoutMs?: number;
  /** Max idle gap between SSE progress events / timeout for a JSON response. Defaults to 120s. */
  streamInactivityTimeoutMs?: number;
  /** Max automatic retries on timeout, 408/429/5xx, or transient transport errors. Defaults to 3. */
  maxRetries?: number;
  /** Base exponential backoff delay in ms. Defaults to 1500ms. */
  retryBaseDelayMs?: number;
  /** Cap for exponential backoff and Retry-After delays in ms. Defaults to 30000ms. */
  retryMaxDelayMs?: number;
}

function thinkingBudgetTokens(effort: ThinkingEffort): number {
  if (effort === "low") return 2048;
  if (effort === "high") return 12288;
  if (effort === "max") return 32768;
  return 6144;
}

/**
 * Per-(provider, baseUrl, model, requestedEffort) memory of the highest
 * thinking tier confirmed to succeed on that endpoint. Prevents repeated
 * HTTP 400/422 probes on subsequent loop iterations once a model steps down.
 */
const thinkingCapabilityCache = new Map<string, number>();
const unsupportedStreamUsage = new Set<string>();

function thinkingCacheKey(
  provider: string,
  baseUrl: string,
  model: string,
  effort: ThinkingEffort | "off"
): string {
  return `${provider}::${baseUrl}::${model}::${effort}`;
}

// Emergency compaction mutates saved history. Only an explicit model input
// or context-window rejection justifies bypassing the user's trigger.
export function isContextOverflowError(errText: string): boolean {
  if (isAuthOrQuotaError(errText)) return false;
  if (/\b(?:context_(?:length|window|limit)_exceeded|prompt_too_long|input_too_long|input_token_limit_exceeded)\b/i.test(errText)) return true;
  const text = errText.replace(/[_-]+/g, " ");
  // An invalid output setting is not made valid by shortening the input.
  if (/\b(?:max (?:completion |output )?tokens|output tokens?|completion tokens?|output length)\b.{0,30}\b(?:exceeds?|exceeded|greater than|too large|too high)\b/i.test(text) ||
      /输出(?:令牌|长度|上限|\s*tokens?).{0,12}(?:超过|超出|过大)/i.test(text)) return false;
  return [
    /\b(?:prompt|input)(?: length| text)? (?:is )?too long\b/i,
    /\b(?:maximum |max )?context (?:length|window|limit|size)(?: of [\d,]+(?: tokens)?)? (?:has been |is )?(?:exceeded|too (?:long|large))\b/i,
    /\b(?:exceeds?|exceeded|longer than|greater than|over) (?:the |this model's )?(?:maximum |max |available )?context (?:length|window|limit|size)\b/i,
    /\b(?:maximum|max) context (?:length|window|size) (?:is |of )?[\d,]+[\s\S]{0,140}\b(?:you requested|your messages resulted in|resulted in|please reduce|input tokens?)\b/i,
    /\b(?:input|prompt) (?:token count|tokens?|length|token limit)\b.{0,80}\b(?:exceeds?|exceeded|longer than|greater than|too (?:long|large|many))\b/i,
    /\btoo many (?:input|prompt) tokens\b/i,
    /(?:上下文|输入文本|输入令牌|输入长度|提示词|输入\s*tokens?)(?:长度|数量|窗口)?.{0,24}(?:超出|超过|超限|过长|过多)/i,
    /(?:超出|超过)(?:了)?(?:模型的?)?(?:最大)?(?:上下文|输入长度|提示词长度)/,
    /(?:context|prompt) (?:length|window|tokens?).{0,32}is too (?:long|large)/i,
  ].some((pattern) => pattern.test(text));
}

function isAuthOrQuotaError(errText: string): boolean {
  return /(rate.?limit|quota|insufficient|unauthorized|invalid.?api.?key|authentication|forbidden|billing|payment|\(401\)|\(402\)|\(403\)|\(429\))/i.test(
    errText
  );
}

function isThinkingParamRejection(
  status: number,
  errText: string,
  allowOpaqueFallback = false
): boolean {
  if (status !== 400 && status !== 422) return false;
  // Never confuse context length / quota / billing / auth / vision-unsupported errors with thinking param rejection
  if (
    isContextOverflowError(errText) ||
    isAuthOrQuotaError(errText) ||
    /(image_url|inlineData|does not support image|image.{0,24}not supported|vision.{0,24}not supported|multimodal.{0,24}not supported)/i.test(
      errText
    )
  ) {
    return false;
  }
  if (
    /(reason|think|effort|budget|xhigh|max_tokens|max_completion_tokens|temperature|extra_forbidden|extra inputs are not permitted|unrecognized request argument|invalid.?param|unknown field|unsupported.?param|参数有误|参数错误|不支持的参数|\b1210\b)/i.test(
      errText
    )
  ) {
    return true;
  }
  // Gateways like MiniMax return a generic `{"code":"invalid_request","message":"invalid request"}`
  // when rejecting optional `reasoning_effort` / `thinking` / boosted `max_tokens` params.
  if (allowOpaqueFallback && /(invalid_request|invalid request|bad_request|bad request)/i.test(errText)) {
    return true;
  }
  return false;
}

function isAnthropicHistoryThinkingMismatch(errText: string): boolean {
  return /Expected\s+`?thinking`?\s+or\s+`?redacted_thinking`?/i.test(errText);
}

/**
 * Streaming parser that splits a leading `<think>...</think>` block embedded at the
 * start of text content (used by DeepSeek-R1, Qwen3, Ollama, vLLM, and OpenAI proxies)
 * into real-time thinking deltas and clean answer text deltas.
 * Once native reasoning is observed or normal answer text begins, `<think>` tags inside
 * code/markdown are passed through verbatim so answer content is never eaten.
 */
function createThinkTagSplitter(
  onThinking: (delta: string) => void,
  onText: (delta: string) => void
) {
  const OPEN_TAG = "<think>";
  const CLOSE_TAG = "</think>";
  let inThink = false;
  let thinkAllowed = true;
  let pending = "";
  let trimNextTextLeading = false;

  function partialTagSuffixLen(str: string, tag: string): number {
    const maxLen = Math.min(str.length, tag.length - 1);
    for (let len = maxLen; len > 0; len--) {
      if (str.endsWith(tag.slice(0, len))) return len;
    }
    return 0;
  }

  function emitText(chunk: string) {
    if (!chunk) return;
    let out = chunk;
    if (trimNextTextLeading) {
      out = out.replace(/^\s+/, "");
      if (!out) return;
      trimNextTextLeading = false;
    }
    if (out.trim().length > 0) {
      thinkAllowed = false;
    }
    onText(out);
  }

  return {
    disableThinkParsing() {
      if (!inThink) {
        thinkAllowed = false;
        if (pending) {
          emitText(pending);
          pending = "";
        }
      }
    },
    push(chunk: string) {
      if (!chunk) return;
      if (!thinkAllowed && !inThink) {
        emitText(chunk);
        return;
      }
      pending += chunk;
      while (pending.length > 0) {
        if (!inThink) {
          if (!thinkAllowed) {
            emitText(pending);
            pending = "";
            break;
          }
          // Only parse `<think>` at the very beginning of content (optional leading whitespace)
          const trimmedLead = pending.replace(/^\s+/, "");
          if (!trimmedLead) {
            // Pure leading whitespace: hold briefly until first non-space char arrives
            break;
          }
          if (trimmedLead.startsWith(OPEN_TAG)) {
            pending = trimmedLead.slice(OPEN_TAG.length);
            inThink = true;
            continue;
          }
          if (OPEN_TAG.startsWith(trimmedLead)) {
            // Partial prefix of `<think>` at start of stream; wait for more chars
            break;
          }
          // Non-`<think>` answer content has started — disable tag parsing for rest of turn
          thinkAllowed = false;
          emitText(pending);
          pending = "";
          break;
        } else {
          const idx = pending.indexOf(CLOSE_TAG);
          if (idx !== -1) {
            const thoughtPart = pending.slice(0, idx);
            if (thoughtPart) onThinking(thoughtPart);
            pending = pending.slice(idx + CLOSE_TAG.length);
            inThink = false;
            thinkAllowed = false;
            trimNextTextLeading = true;
            continue;
          }
          const hold = partialTagSuffixLen(pending, CLOSE_TAG);
          if (hold < pending.length) {
            const thoughtPart = pending.slice(0, pending.length - hold);
            if (thoughtPart) onThinking(thoughtPart);
            pending = pending.slice(pending.length - hold);
          }
          break;
        }
      }
    },
    flush() {
      if (!pending) return;
      if (inThink) {
        onThinking(pending);
      } else {
        emitText(pending);
      }
      pending = "";
    },
  };
}

function safeJsonParseWithError(raw: unknown): {
  args: Record<string, unknown>;
  parseError?: string;
} {
  if (raw && typeof raw === "object" && !Array.isArray(raw)) {
    return { args: raw as Record<string, unknown> };
  }
  const str = typeof raw === "string" ? raw : raw == null ? "" : String(raw);
  const trimmed = str.trim();
  if (!trimmed) return { args: {} };
  try {
    const parsed = JSON.parse(trimmed);
    if (parsed && typeof parsed === "object" && !Array.isArray(parsed)) {
      return { args: parsed as Record<string, unknown> };
    }
    return {
      args: {},
      parseError: `Tool arguments must be a JSON object, got ${Array.isArray(parsed) ? "array" : typeof parsed}.`,
    };
  } catch (err) {
    return {
      args: {},
      parseError: `Malformed JSON tool arguments: ${err instanceof Error ? err.message : String(err)} (raw: ${trimmed.slice(0, 240)})`,
    };
  }
}

const DEFAULT_REQUEST_TIMEOUT_MS = 120_000;
const STREAM_INACTIVITY_TIMEOUT_MS = 120_000;
const DEFAULT_MAX_RETRIES = 3;
const DEFAULT_RETRY_BASE_DELAY_MS = 1_500;
const DEFAULT_RETRY_MAX_DELAY_MS = 30_000;

const RETRYABLE_HTTP_STATUSES = new Set([
  408, 429, 500, 502, 503, 504, 520, 521, 522, 523, 524, 529,
]);

export class LlmTimeoutError extends Error {
  readonly phase: "request" | "stream";
  constructor(message: string, phase: "request" | "stream") {
    super(message);
    this.name = "LlmTimeoutError";
    this.phase = phase;
  }
}

export class LlmHttpError extends Error {
  readonly status: number;
  readonly retryAfterMs?: number;
  readonly rawBody: string;
  constructor(prefix: string, status: number, rawBody: string, retryAfterMs?: number) {
    super(`${prefix} (${status}): ${rawBody.slice(0, 400)}`);
    this.name = "LlmHttpError";
    this.status = status;
    this.rawBody = rawBody;
    this.retryAfterMs = retryAfterMs;
  }
}

class LlmStreamError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "LlmStreamError";
  }
}

export class LlmTransportError extends Error {
  readonly code: string;
  constructor(message: string, code: string) {
    super(message);
    this.name = "LlmTransportError";
    this.code = code;
  }
}

function makeAbortError(): Error {
  const err = new Error("Aborted");
  err.name = "AbortError";
  return err;
}

function isAbortError(err: unknown): boolean {
  return Boolean(err && typeof err === "object" && (err as { name?: string }).name === "AbortError");
}

function parseRetryAfterMs(headers: Headers | undefined, maxDelayMs: number): number | undefined {
  if (!headers) return undefined;
  const raw = headers.get("retry-after") || headers.get("x-ratelimit-reset-after");
  if (!raw) return undefined;
  const trimmed = raw.trim();
  if (!trimmed) return undefined;
  const asNum = Number(trimmed);
  if (Number.isFinite(asNum) && asNum >= 0) {
    return Math.min(maxDelayMs, Math.round(asNum * 1000));
  }
  const asDate = Date.parse(trimmed);
  if (Number.isFinite(asDate)) {
    return Math.min(maxDelayMs, Math.max(0, asDate - Date.now()));
  }
  return undefined;
}

interface TimedFetchHandle {
  response: Response;
  abortRequest: () => void;
  cleanup: () => void;
}

async function fetchWithTimeout(
  url: string,
  init: Omit<RequestInit, "signal">,
  signal: AbortSignal,
  timeoutMs: number
): Promise<TimedFetchHandle> {
  if (signal.aborted) throw makeAbortError();
  const reqCtrl = new AbortController();
  const abortRequest = () => reqCtrl.abort();
  const cleanup = () => signal.removeEventListener("abort", abortRequest);
  signal.addEventListener("abort", abortRequest, { once: true });
  try {
    const response = await awaitWithSignal(
      fetch(url, { ...init, signal: reqCtrl.signal }),
      signal,
      timeoutMs,
      abortRequest,
      "request"
    );
    if (signal.aborted) throw makeAbortError();
    return { response, abortRequest, cleanup };
  } catch (err) {
    cleanup();
    throw err;
  }
}

// Bound headers, body reads and retry preparation independently. Reject on
// cancellation even when a transport or an async refresh ignores the signal.
function awaitWithSignal<T>(
  pending: Promise<T>,
  signal: AbortSignal,
  timeoutMs?: number,
  abortRequest?: () => void,
  phase: "request" | "stream" = "stream"
): Promise<T> {
  return new Promise<T>((resolve, reject) => {
    let timer: ReturnType<typeof setTimeout> | undefined;
    const cleanup = () => {
      clearTimeout(timer);
      signal.removeEventListener("abort", onAbort);
    };
    const onAbort = () => {
      cleanup();
      reject(makeAbortError());
      abortRequest?.();
    };
    if (timeoutMs !== undefined) {
      timer = setTimeout(() => {
        cleanup();
        const seconds = Math.max(1, Math.round(timeoutMs / 1000));
        reject(new LlmTimeoutError(
          phase === "request"
            ? `LLM request timed out after ${seconds}s waiting for response headers`
            : `LLM response stalled for ${seconds}s without progress`,
          phase
        ));
        abortRequest?.();
      }, timeoutMs);
    }
    if (signal.aborted) onAbort();
    else signal.addEventListener("abort", onAbort, { once: true });
    pending.then(
      value => {
        cleanup();
        resolve(value);
      },
      err => {
        cleanup();
        reject(signal.aborted ? makeAbortError() : err);
      }
    );
  });
}

async function sleepWithSignal(delayMs: number, signal: AbortSignal): Promise<void> {
  if (signal.aborted) throw makeAbortError();
  if (delayMs <= 0) return;
  await new Promise<void>((resolve, reject) => {
    const onAbort = () => {
      clearTimeout(timer);
      reject(makeAbortError());
    };
    const timer = setTimeout(() => {
      signal.removeEventListener("abort", onAbort);
      resolve();
    }, delayMs);
    signal.addEventListener("abort", onAbort, { once: true });
  });
}

function classifyRetryableError(
  err: unknown,
  signal: AbortSignal,
  canReplay: boolean
): { retryable: boolean; reason: string; retryAfterMs?: number } {
  if (signal.aborted) return { retryable: false, reason: "aborted" };
  if (err instanceof LlmTimeoutError) {
    return {
      retryable: canReplay,
      reason: err.phase === "request" ? "request timeout" : "stream timeout",
    };
  }
  if (err instanceof LlmTransportError) {
    return {
      retryable: canReplay,
      reason: err.code,
    };
  }
  if (err instanceof LlmHttpError) {
    if (err.status === 429 && /insufficient.?quota|billing.?hard.?limit/i.test(err.rawBody)) {
      return { retryable: false, reason: "quota exhausted" };
    }
    if (RETRYABLE_HTTP_STATUSES.has(err.status)) {
      return {
        retryable: true,
        reason: err.status === 429 ? "HTTP 429 rate limit" : `HTTP ${err.status}`,
        retryAfterMs: err.retryAfterMs,
      };
    }
    return { retryable: false, reason: `HTTP ${err.status}` };
  }
  if (err instanceof LlmStreamError) {
    if (canReplay &&
        !/(insufficient.?quota|unauthorized|invalid.?api.?key|authentication|forbidden|billing|payment|\b40[123]\b)/i.test(err.message) &&
        /(timeout|timed out|rate.?limit|overloaded|temporarily unavailable|server_error|internal_error|bad gateway|service unavailable|connection reset|ECONNRESET|\b(408|429|500|502|503|504|52[0-49])\b)/i.test(err.message)) {
      return { retryable: true, reason: "transient stream error" };
    }
    return { retryable: false, reason: "stream error" };
  }

  if (err instanceof SyntaxError && canReplay && /unexpected end of json|unterminated string/i.test(err.message)) {
    return { retryable: true, reason: "truncated JSON response" };
  }

  const errObj = err as { message?: string; code?: string; cause?: { code?: string; message?: string } };
  const combined = `${errObj?.message || String(err)} ${errObj?.code || ""} ${errObj?.cause?.code || ""} ${errObj?.cause?.message || ""}`;
  if (
    /(fetch failed|ECONNRESET|ETIMEDOUT|ECONNREFUSED|EPIPE|ENOTFOUND|EAI_AGAIN|EHOSTUNREACH|ENETUNREACH|UND_ERR_CONNECT_TIMEOUT|UND_ERR_HEADERS_TIMEOUT|UND_ERR_BODY_TIMEOUT|UND_ERR_SOCKET|ERR_STREAM_PREMATURE_CLOSE|Premature close|BodyStreamBuffer|socket hang up|network error|other side closed|connection closed|broken pipe|\bterminated\b)/i.test(
      combined
    )
  ) {
    const code = errObj?.cause?.code || errObj?.code;
    return {
      retryable: canReplay,
      reason: code ? `network ${code}` : "network error",
    };
  }
  return { retryable: false, reason: "non-retryable" };
}

type SseEvent = "progress" | "terminal" | "stop" | void;

// Some proxies keep sending comments, pings and empty deltas after their
// upstream has stopped. Measure model progress, not socket activity.
async function readSseData<T extends object>(
  body: ReadableStream<Uint8Array>,
  signal: AbortSignal,
  onData: (event: T, terminal: boolean) => SseEvent,
  streamTimeoutMs: number,
  abortRequest: () => void
): Promise<{ sawDone: boolean; bytesReceived: number }> {
  const reader = body.getReader();
  const decoder = new TextDecoder();
  let buffer = "";
  let bytesReceived = 0;
  let terminal = false;
  let deadline = Date.now() + streamTimeoutMs;
  try {
    while (true) {
      signal.throwIfAborted();
      const remaining = deadline - Date.now();
      if (remaining <= 0) {
        if (terminal) return { sawDone: true, bytesReceived };
        abortRequest();
        throw new LlmTimeoutError("LLM stream stalled without progress", "stream");
      }
      let chunk: Awaited<ReturnType<typeof reader.read>>;
      try {
        chunk = await awaitWithSignal(reader.read(), signal, remaining, abortRequest);
      } catch (err) {
        if (signal.aborted) throw makeAbortError();
        // Once a provider has finished, a disconnected usage trailer must
        // never cause a replay of the completed answer or its tool batch.
        if (terminal) return { sawDone: true, bytesReceived };
        throw err;
      }
      signal.throwIfAborted();
      const { done, value } = chunk;
      if (value) bytesReceived += value.byteLength;
      buffer += done ? decoder.decode() : decoder.decode(value, { stream: true });
      const lines = buffer.split("\n");
      buffer = done ? "" : lines.pop() ?? "";
      for (const raw of lines) {
        const line = raw.trim();
        if (!line.startsWith("data:")) continue;
        const data = line.slice(5).trim();
        if (!data) continue;
        if (data === "[DONE]") return { sawDone: true, bytesReceived };
        // Ignore non-JSON pings. A broken JSON frame can hide part of
        // a tool invocation, so retry before exposing the response.
        if (!data.startsWith("{")) continue;
        let payload: T;
        try {
          payload = JSON.parse(data) as T;
        } catch {
          if (terminal) continue;
          throw new LlmTransportError("Malformed LLM stream frame", "truncated SSE frame");
        }
        const event = onData(payload, terminal);
        signal.throwIfAborted();
        if (event === "stop") return { sawDone: true, bytesReceived };
        if (terminal) continue;
        if (event === "terminal") {
          // Collect trailing usage even when split across chunks, but don't
          // hold up a queue for a full timeout waiting for a proxy's FIN.
          terminal = true;
          deadline = Date.now() + Math.min(1000, streamTimeoutMs);
        } else if (event === "progress") {
          deadline = Date.now() + streamTimeoutMs;
        }
      }
      if (done) return { sawDone: terminal, bytesReceived };
    }
  } finally {
    void reader.cancel().catch(() => {});
    reader.releaseLock();
  }
}

// Retain provider status/type fields even if the natural-language message
// omits the retryable error code (e.g. Anthropic overloaded_error).
function throwProviderError(prefix: string, error: unknown): never {
  const fields = error && typeof error === "object" ? error as Record<string, unknown> : {};
  const detail = typeof error === "string"
    ? error
    : [fields.code, fields.status, fields.type, fields.message || JSON.stringify(error)].filter(Boolean).join(" ");
  throw new LlmStreamError(`${prefix}: ${detail.slice(0, 400)}`);
}

function sanitizeGeminiSchema(schema: unknown, depth = 0): unknown {
  if (depth > 16 || !schema || typeof schema !== "object") return schema;
  if (Array.isArray(schema)) {
    return schema.map((item) => sanitizeGeminiSchema(item, depth + 1));
  }
  const src = schema as Record<string, unknown>;

  // Flatten simple `anyOf` / `oneOf` (e.g. nullable union from MCP tools)
  const unionList = Array.isArray(src.anyOf)
    ? src.anyOf
    : Array.isArray(src.oneOf)
      ? src.oneOf
      : null;
  if (unionList && unionList.length > 0) {
    let nullable = false;
    let chosen: Record<string, unknown> | null = null;
    for (const branch of unionList) {
      if (branch && typeof branch === "object" && (branch as Record<string, unknown>).type === "null") {
        nullable = true;
      } else if (!chosen && branch && typeof branch === "object") {
        chosen = branch as Record<string, unknown>;
      }
    }
    const merged: Record<string, unknown> = {
      ...(chosen || { type: "string" }),
      ...(typeof src.description === "string" ? { description: src.description } : {}),
      ...(nullable ? { nullable: true } : {}),
    };
    return sanitizeGeminiSchema(merged, depth + 1);
  }

  const out: Record<string, unknown> = {};
  const UNSUPPORTED = new Set([
    "$schema",
    "$id",
    "$defs",
    "$ref",
    "definitions",
    "additionalProperties",
    "patternProperties",
    "minProperties",
    "maxProperties",
    "default",
    "title",
    "examples",
    "const",
    "exclusiveMinimum",
    "exclusiveMaximum",
    "anyOf",
    "oneOf",
    "allOf",
  ]);
  for (const [k, v] of Object.entries(src)) {
    if (UNSUPPORTED.has(k)) continue;
    if (k === "type" && Array.isArray(v)) {
      const nonNull = v.find((t) => typeof t === "string" && t !== "null");
      out.type = typeof nonNull === "string" ? nonNull : "string";
      if (v.includes("null")) out.nullable = true;
      continue;
    }
    if (k === "properties" && v && typeof v === "object" && !Array.isArray(v)) {
      const cleanProps: Record<string, unknown> = {};
      for (const [pk, pv] of Object.entries(v as Record<string, unknown>)) {
        cleanProps[pk] = sanitizeGeminiSchema(pv, depth + 1);
      }
      out[k] = cleanProps;
    } else {
      out[k] = sanitizeGeminiSchema(v, depth + 1);
    }
  }

  // Gemini v1beta strictly requires non-empty `properties` on EVERY OBJECT node inside `parameters`.
  if (out.type === "object") {
    const props = out.properties as Record<string, unknown> | undefined;
    const propKeys = props && typeof props === "object" ? Object.keys(props) : [];
    if (propKeys.length === 0) {
      if (depth === 0) {
        // Top-level parameterless tool: omit `parameters` entirely
        return undefined;
      }
      // Nested free-form object (e.g. `cookie`, `headers`, `env`, `arguments`): accept JSON string
      const baseDesc = typeof out.description === "string" ? out.description.trim() : "";
      return {
        type: "string",
        description: baseDesc
          ? `${baseDesc} (JSON object string)`
          : "JSON object encoded as string",
        ...(out.nullable ? { nullable: true } : {}),
      };
    }
    if (Array.isArray(out.required)) {
      const propSet = new Set(propKeys);
      const validReq = out.required.filter((r) => typeof r === "string" && propSet.has(r));
      if (validReq.length > 0) {
        out.required = validReq;
      } else {
        delete out.required;
      }
    }
  }

  return out;
}

function normalizeBaseUrl(provider: ResolvedLlmConfig["provider"], baseUrl: string): string {
  const trimmed = baseUrl.trim().replace(/\/+$/, "").replace(/(\/(?:v\d+(?:beta)?|openai))\/models$/i, "$1");
  if (provider === "ollama") {
    if (!trimmed) return "http://127.0.0.1:11434/v1";
    return /\/v\d+$/i.test(trimmed) || trimmed.endsWith("/chat/completions")
      ? trimmed
      : `${trimmed}/v1`;
  }
  if (trimmed) return trimmed;
  if (provider === "anthropic") return "https://api.anthropic.com";
  if (provider === "gemini") return "https://generativelanguage.googleapis.com";
  return "https://api.openai.com/v1";
}

function toOpenAiMessages(
  systemPrompt: string,
  messages: MiddleMessage[],
  options: {
    allowReasoningContent: boolean;
    requireReasoningContent: boolean;
    omitReasoningContent?: boolean;
  }
) {
  const safeMessages = sanitizeMiddleMessages(messages).messages;
  // Find the last `role: "user"` turn boundary: DeepSeek / Kimi / MiniMax only need full
  // `reasoning_content` inside the active tool-calling chain after the latest user turn;
  // dropping huge historical scratchpad text from earlier completed turns saves 30-45% tokens!
  let lastUserIdx = -1;
  for (let i = safeMessages.length - 1; i >= 0; i--) {
    if (safeMessages[i].role === "user") {
      lastUserIdx = i;
      break;
    }
  }

  const out: Record<string, unknown>[] = [{ role: "system", content: systemPrompt }];
  for (let i = 0; i < safeMessages.length; i++) {
    const m = safeMessages[i];
    if (m.role === "user") {
      const textContent = m.content || "(empty)";
      const validImages = (m.images || []).filter((img) => Boolean(img.base64));
      if (validImages.length > 0) {
        const parts: Array<Record<string, unknown>> = [
          { type: "text", text: textContent },
          ...validImages.map((img) => ({
            type: "image_url",
            image_url: {
              url: `data:${img.mimeType || "image/png"};base64,${img.base64}`,
            },
          })),
        ];
        out.push({ role: "user", content: parts });
      } else {
        out.push({ role: "user", content: textContent });
      }
    } else if (m.role === "assistant") {
      const hasTools = Boolean(m.toolCalls && m.toolCalls.length > 0);
      const msg: Record<string, unknown> = {
        role: "assistant",
        // Use empty string `""` (not `null`) on tool-calling turns so strict `str`-typed proxies
        // (MiniMax / FastAPI / custom gateways) AND official OpenAI/DeepSeek APIs both accept it cleanly.
        content: m.content || (hasTools ? "" : "(continued)"),
      };
      if (options.allowReasoningContent && !options.omitReasoningContent && hasTools) {
        const isCurrentToolChain = i > lastUserIdx;
        if (isCurrentToolChain && m.thinking) {
          msg.reasoning_content = m.thinking;
        } else if (options.requireReasoningContent) {
          msg.reasoning_content = "";
        }
      }
      if (hasTools && m.toolCalls) {
        msg.tool_calls = m.toolCalls.map((tc) => ({
          id: tc.id,
          type: "function",
          function: {
            name: tc.name,
            arguments: JSON.stringify(tc.args),
          },
        }));
      }
      out.push(msg);
    } else if (m.role === "tool") {
      out.push({
        role: "tool",
        tool_call_id: m.toolCallId,
        content: m.content || "(empty output)",
      });
    }
  }
  return out;
}

interface OpenAiThinkingCandidate {
  label: string;
  preserveReasoning: boolean;
  /** Suggested thinking budget tokens for max_tokens headroom calculation */
  budgetHintTokens?: number;
  apply: (body: Record<string, unknown>) => void;
}

/**
 * Builds an ordered stepped degradation ladder for OpenAI-compatible endpoints.
 * When `effort === "max"`, probes highest tier first (`xhigh` / 32K) and steps
 * down gracefully to that model's true maximum (`high` / 12K / toggle-only)
 * rather than disabling thinking completely.
 */
function buildOpenAiThinkingLadder(
  config: ResolvedLlmConfig,
  baseUrl: string
): OpenAiThinkingCandidate[] {
  const off: OpenAiThinkingCandidate = {
    label: "off",
    preserveReasoning: false,
    apply: () => {},
  };
  const modelLower = config.model.toLowerCase();
  const baseLower = baseUrl.toLowerCase();
  const effort = config.thinkingEffort;
  const usesThinkingToggle =
    /(deepseek|glm-4\.[5-9]|glm-5|doubao|seed-thinking|kimi|minimax)/i.test(modelLower) ||
    /(api\.deepseek\.com|volces\.com|bigmodel\.cn|moonshot\.|minimax\.)/i.test(baseLower);
  const usesEnableThinking =
    /(qwen|qwq|r1)/i.test(modelLower) || /(dashscope|siliconflow|11434)/i.test(baseLower);

  if (!config.thinkingEnabled) {
    // Several compatible gateways default to thinking ON when the toggle is absent.
    // Keep the parameter-free fallback for proxies that reject vendor extensions.
    if (usesThinkingToggle || usesEnableThinking) {
      return [
        {
          ...off,
          apply: (body) => {
            if (usesThinkingToggle) body.thinking = { type: "disabled" };
            else body.enable_thinking = false;
          },
        },
        off,
      ];
    }
    return [off];
  }

  const budgetForLevel = (lvl: string): number => {
    if (lvl === "xhigh" || lvl === "max") return 32768;
    if (lvl === "high") return 12288;
    if (lvl === "low") return 2048;
    return 6144;
  };

  // 1. OpenAI o1 / o3 / o4 / gpt-5 reasoning series
  if (/(^|\/)(o1|o3|o4|gpt-5)/i.test(modelLower)) {
    const levels: string[] = effort === "max" ? ["xhigh", "high"] : [effort];
    return [
      ...levels.map((lvl) => ({
        label: `openai:${lvl}`,
        preserveReasoning: true,
        budgetHintTokens: budgetForLevel(lvl),
        apply: (body: Record<string, unknown>) => {
          body.reasoning_effort = lvl;
          delete body.temperature;
        },
      })),
      off,
    ];
  }

  // 2. DeepSeek / GLM / Volcano Ark / Doubao / Moonshot (Kimi) / MiniMax:
  //    try effort pass-through for smart proxies first, then cleanly step down to
  //    native binary toggle `thinking: { type: "enabled" }` (keeps thinking ON!)
  if (usesThinkingToggle) {
    const effortTries: string[] = effort === "max" ? ["xhigh", "high"] : [effort];
    return [
      ...effortTries.map((lvl) => ({
        label: `thinking+effort:${lvl}`,
        preserveReasoning: true,
        budgetHintTokens: budgetForLevel(lvl),
        apply: (body: Record<string, unknown>) => {
          body.thinking = { type: "enabled" };
          body.reasoning_effort = lvl;
        },
      })),
      {
        label: "thinking:enabled",
        preserveReasoning: true,
        budgetHintTokens: 12288,
        apply: (body: Record<string, unknown>) => {
          body.thinking = { type: "enabled" };
        },
      },
      off,
    ];
  }

  // 3. DashScope (Qwen3), SiliconFlow, Ollama, vLLM style `enable_thinking` + optional `thinking_budget`
  if (usesEnableThinking) {
    const budgets =
      effort === "max" ? [32768, 12288] : [thinkingBudgetTokens(effort)];
    return [
      ...budgets.map((b) => ({
        label: `enable_thinking:${b}`,
        preserveReasoning: true,
        budgetHintTokens: b,
        apply: (body: Record<string, unknown>) => {
          body.enable_thinking = true;
          body.thinking_budget = b;
        },
      })),
      {
        label: "enable_thinking",
        preserveReasoning: true,
        budgetHintTokens: 12288,
        apply: (body: Record<string, unknown>) => {
          body.enable_thinking = true;
        },
      },
      off,
    ];
  }

  // 4. Generic OpenAI-compatible gateways (OpenRouter, NewAPI, LiteLLM, custom local proxies)
  const levels: string[] = effort === "max" ? ["xhigh", "high"] : [effort];
  return [
    ...levels.map((lvl) => ({
      label: `effort:${lvl}`,
      preserveReasoning: true,
      budgetHintTokens: budgetForLevel(lvl),
      apply: (body: Record<string, unknown>) => {
        body.reasoning_effort = lvl;
      },
    })),
    off,
  ];
}

async function callOpenAiCompatible(
  config: ResolvedLlmConfig,
  systemPrompt: string,
  messages: MiddleMessage[],
  tools: CoreToolSchema[],
  signal: AbortSignal,
  cb?: StreamCallbacks,
  opts?: Required<LlmRequestOptions>
): Promise<LlmResponse> {
  const reqTimeoutMs = opts?.requestTimeoutMs ?? DEFAULT_REQUEST_TIMEOUT_MS;
  const streamTimeoutMs = opts?.streamInactivityTimeoutMs ?? STREAM_INACTIVITY_TIMEOUT_MS;
  const retryMaxDelayMs = opts?.retryMaxDelayMs ?? DEFAULT_RETRY_MAX_DELAY_MS;
  const base = normalizeBaseUrl(config.provider, config.baseUrl);
  const url = base.endsWith("/chat/completions")
    ? base
    : /(\/v\d+|\/openai)$/i.test(base)
      ? `${base}/chat/completions`
      : `${base}/v1/chat/completions`;
  const headers: Record<string, string> = { "Content-Type": "application/json" };
  if (config.apiKey.trim()) {
    headers.Authorization = `Bearer ${config.apiKey.trim()}`;
  }

  const modelLower = config.model.toLowerCase();
  const baseLower = base.toLowerCase();
  const isOpenAiReasoningSeries = /(^|\/)(o1|o3|o4|gpt-5)/i.test(modelLower);
  const isMiniMaxEndpoint = /minimax/i.test(modelLower) || /minimax\./i.test(baseLower);
  const allowReasoningContentField = !baseLower.includes("api.openai.com");
  const requireReasoningContentField =
    allowReasoningContentField &&
    (/(deepseek-reasoner|deepseek-r1|kimi-k2|minimax|glm-4\.[5-9]|glm-5|qwq|qwen3)/i.test(
      modelLower
    ) ||
      /(api\.deepseek\.com|moonshot\.|minimax\.|bigmodel\.cn)/i.test(baseLower));

  const ladder = buildOpenAiThinkingLadder(config, base);
  const cacheKey = thinkingCacheKey(
    config.provider, base, config.model, config.thinkingEnabled ? config.thinkingEffort : "off"
  );
  const cachedStart = Math.min(thinkingCapabilityCache.get(cacheKey) ?? 0, ladder.length - 1);

  const usageKey = JSON.stringify([config.providerId, url, config.model]);
  let requestUsage = config.provider === "openai" && !unsupportedStreamUsage.has(usageKey);
  const buildBody = (
    candidate: OpenAiThinkingCandidate,
    clampMaxTokens = false,
    omitReasoningContent = false
  ): Record<string, unknown> => {
    // When thinking is enabled, OpenAI-compatible reasoning models count thinking + answer tokens
    // together inside max_tokens/max_completion_tokens. Scale headroom to the candidate's actual tier,
    // unless a previous attempt rejected elevated max_tokens.
    const effectiveMaxTokens =
      candidate.preserveReasoning && !clampMaxTokens
        ? Math.max(
            config.maxOutputTokens,
            (candidate.budgetHintTokens ?? thinkingBudgetTokens(config.thinkingEffort)) + 4096
          )
        : config.maxOutputTokens;
    const body: Record<string, unknown> = {
      model: config.model,
      messages: toOpenAiMessages(systemPrompt, messages, {
        allowReasoningContent: allowReasoningContentField,
        requireReasoningContent: requireReasoningContentField,
        omitReasoningContent,
      }),
      stream: true,
      ...(requestUsage ? { stream_options: { include_usage: true } } : {}),
    };

    if (isOpenAiReasoningSeries) {
      // OpenAI o1/o3/o4/gpt-5 series require `max_completion_tokens` and forbid `max_tokens` / `temperature`
      body.max_completion_tokens = effectiveMaxTokens;
    } else {
      // MiniMax strictly requires temperature in (0, 1.0] (rejects 0 or >1 with 400 invalid_request)
      body.temperature = isMiniMaxEndpoint
        ? Math.min(1.0, Math.max(0.01, config.temperature))
        : config.temperature;
      body.max_tokens = effectiveMaxTokens;
    }

    candidate.apply(body);

    if (tools.length > 0) {
      body.tools = tools.map((t) => ({
        type: "function",
        function: {
          name: t.name,
          description: t.description,
          parameters: t.parameters,
        },
      }));
      body.tool_choice = "auto";
    }
    return body;
  };

  let activeHandle: TimedFetchHandle | null = null;
  let lastErrText = "";
  let lastStatus = 0;
  let lastRetryAfterMs: number | undefined;
  let clampMaxTokens = false;
  let sentRequestBytes = 0;

  for (let idx = cachedStart; idx < ladder.length; idx++) {
    const candidate = ladder[idx];
    const bodyStr = JSON.stringify(buildBody(candidate, clampMaxTokens, false));
    sentRequestBytes = Buffer.byteLength(bodyStr, "utf8");
    const handle = await fetchWithTimeout(
      url,
      {
        method: "POST",
        headers,
        body: bodyStr,
      },
      signal,
      reqTimeoutMs
    );
    const attempt = handle.response;
    if (attempt.ok) {
      if (ladder.length > 1) {
        thinkingCapabilityCache.set(cacheKey, idx);
      }
      activeHandle = handle;
      break;
    }
    lastStatus = attempt.status;
    lastRetryAfterMs = parseRetryAfterMs(attempt.headers, retryMaxDelayMs);
    lastErrText = await awaitWithSignal(
      attempt.text(),
      signal,
      Math.min(reqTimeoutMs, 15_000),
      handle.abortRequest
    ).catch(() => "");
    handle.cleanup();
    // Older compatible endpoints can reject this optional field. Retry
    // the same model and thinking tier once, without changing its history.
    if (
      requestUsage && (lastStatus === 400 || lastStatus === 422) &&
      /stream[_. ]?options|include[_. ]?usage/i.test(lastErrText) &&
      !isAuthOrQuotaError(lastErrText) && !isContextOverflowError(lastErrText)
    ) {
      requestUsage = false;
      unsupportedStreamUsage.add(usageKey);
      idx -= 1;
      continue;
    }
    // If boosted max_tokens was rejected (explicitly or via opaque 400 invalid_request),
    // retry the SAME thinking tier once with user's configured maxOutputTokens before stepping down.
    const boostedMaxTokens =
      candidate.preserveReasoning &&
      !clampMaxTokens &&
      (candidate.budgetHintTokens ?? thinkingBudgetTokens(config.thinkingEffort)) + 4096 >
        config.maxOutputTokens;
    if (
      boostedMaxTokens &&
      (lastStatus === 400 || lastStatus === 422) &&
      !isContextOverflowError(lastErrText) &&
      !isAuthOrQuotaError(lastErrText) &&
      (/(max_tokens|max_completion_tokens)/i.test(lastErrText) ||
        /(invalid_request|invalid request)/i.test(lastErrText))
    ) {
      clampMaxTokens = true;
      idx -= 1;
      continue;
    }
    if (
      idx < ladder.length - 1 &&
      isThinkingParamRejection(lastStatus, lastErrText, true)
    ) {
      if (!/(max_tokens|max_completion_tokens)/i.test(lastErrText)) {
        clampMaxTokens = false;
      }
      continue;
    }
    if (idx === cachedStart && cachedStart > 0 && !RETRYABLE_HTTP_STATUSES.has(lastStatus)) {
      thinkingCapabilityCache.delete(cacheKey);
    }
    // Final emergency fallback for strict OpenAI-compatible gateways that forbid `reasoning_content`
    // on historical tool messages: try once with `omitReasoningContent: true` and clamped `max_tokens`.
    const hasToolHistory = messages.some(
      (m) => m.role === "assistant" && m.toolCalls && m.toolCalls.length > 0
    );
    if (
      idx === ladder.length - 1 &&
      allowReasoningContentField &&
      hasToolHistory &&
      (lastStatus === 400 || lastStatus === 422) &&
      !isContextOverflowError(lastErrText) &&
      !isAuthOrQuotaError(lastErrText)
    ) {
      const strippedBody = JSON.stringify(buildBody(ladder[ladder.length - 1], true, true));
      sentRequestBytes = Buffer.byteLength(strippedBody, "utf8");
      const strippedHandle = await fetchWithTimeout(
        url,
        {
          method: "POST",
          headers,
          body: strippedBody,
        },
        signal,
        reqTimeoutMs
      );
      const strippedAttempt = strippedHandle.response;
      if (strippedAttempt.ok) {
        activeHandle = strippedHandle;
        break;
      }
      lastStatus = strippedAttempt.status;
      lastRetryAfterMs = parseRetryAfterMs(strippedAttempt.headers, retryMaxDelayMs);
      lastErrText = await awaitWithSignal(
        strippedAttempt.text(),
        signal,
        Math.min(reqTimeoutMs, 15_000),
        strippedHandle.abortRequest
      ).catch(() => lastErrText);
      strippedHandle.cleanup();
    }
    throw new LlmHttpError("LLM API error", lastStatus, lastErrText, lastRetryAfterMs);
  }

  if (!activeHandle) {
    throw new LlmHttpError("LLM API error", lastStatus, lastErrText, lastRetryAfterMs);
  }

  const res = activeHandle.response;
  let thinking = "";
  let text = "";
  const splitter = createThinkTagSplitter(
    (d) => {
      thinking += d;
      cb?.onThinkingDelta?.(d);
    },
    (d) => {
      text += d;
      cb?.onTextDelta?.(d);
    }
  );

  try {
  const contentType = res.headers.get("content-type") || "";
  if (!contentType.includes("text/event-stream") || !res.body) {
    const rawJsonText = await awaitWithSignal(
      res.text(),
      signal,
      streamTimeoutMs,
      activeHandle.abortRequest
    );
    const responseBytes = Buffer.byteLength(rawJsonText, "utf8");
    const json = JSON.parse(rawJsonText) as {
      error?: { message?: string; code?: string | number } | string;
      choices?: Array<{
        message?: {
          content?: string;
          reasoning_content?: string;
          reasoning?: string;
          tool_calls?: Array<{
            id: string;
            function: { name: string; arguments: unknown };
          }>;
        };
      }>;
      usage?: {
        prompt_tokens?: number;
        completion_tokens?: number;
        total_tokens?: number;
        prompt_cache_hit_tokens?: number;
        prompt_tokens_details?: { cached_tokens?: number };
      };
    };
    if (json.error) throwProviderError("LLM API error", json.error);
    const msg = json.choices?.[0]?.message;
    const rawThinking = msg?.reasoning_content || msg?.reasoning || "";
    if (rawThinking) {
      splitter.disableThinkParsing();
      thinking += rawThinking;
      cb?.onThinkingDelta?.(rawThinking);
    }
    if (msg?.content) {
      splitter.push(msg.content);
      splitter.flush();
    }
    const cachedPromptTokens =
      json.usage?.prompt_tokens_details?.cached_tokens ?? json.usage?.prompt_cache_hit_tokens;
    return {
      thinking,
      text,
      toolCalls: (msg?.tool_calls || []).map((tc, i) => {
        const parsed = safeJsonParseWithError(tc.function.arguments ?? "");
        return {
          id: tc.id || `tc-${Date.now()}-${i}`,
          name: tc.function.name,
          args: parsed.args,
          parseError: parsed.parseError,
        };
      }),
      usage: {
        promptTokens: json.usage?.prompt_tokens,
        completionTokens: json.usage?.completion_tokens,
        ...(typeof cachedPromptTokens === "number" ? { cachedPromptTokens } : {}),
        ...(typeof json.usage?.total_tokens === "number" ? { totalTokens: json.usage.total_tokens } : {}),
      },
      metrics: {
        requestBytes: sentRequestBytes,
        responseBytes,
        latencyMs: 0,
        retryCount: 0,
      },
    };
  }

  // Parse SSE stream with inactivity watchdog, EOF flush, and guaranteed reader cleanup
  const tcMap = new Map<number, { id: string; name: string; rawArgs: string }>();
  const toolIndexes = new Map<string, number>();
  let lastImplicitIdx = -1;
  let usage: LlmResponse["usage"];
  type OpenAiChunk = {
    error?: { message?: string; code?: string | number } | string;
    choices?: Array<{
      finish_reason?: string | null;
      delta?: {
        content?: string;
        reasoning_content?: string;
        reasoning?: string;
        tool_calls?: Array<{
          index?: number;
          id?: string;
          function?: { name?: string; arguments?: string };
        }>;
      };
    }>;
    usage?: {
      prompt_tokens?: number;
      completion_tokens?: number;
      total_tokens?: number;
      prompt_cache_hit_tokens?: number;
      prompt_tokens_details?: { cached_tokens?: number };
    };
  };
  const onChunk = (chunk: OpenAiChunk, terminal: boolean): SseEvent => {
    if (!terminal && chunk.error) throwProviderError("LLM stream error", chunk.error);
    if (chunk.usage) {
      // Providers may split prompt and completion metrics over several chunks.
      // Empty final counters must not discard a real prompt measurement.
      const { prompt_tokens, completion_tokens, total_tokens } = chunk.usage;
      const cached =
        chunk.usage.prompt_tokens_details?.cached_tokens ?? chunk.usage.prompt_cache_hit_tokens;
      usage ??= {};
      if (typeof prompt_tokens === "number" && prompt_tokens > 0) usage.promptTokens = prompt_tokens;
      if (typeof completion_tokens === "number") usage.completionTokens = completion_tokens;
      if (typeof cached === "number") usage.cachedPromptTokens = cached;
      if (typeof total_tokens === "number") usage.totalTokens = total_tokens;
    }

    if (terminal) return;
    const firstChoice = chunk.choices?.[0];
    const isTerminalChunk = Boolean(firstChoice?.finish_reason);
    const delta = firstChoice?.delta;
    if (!delta) return isTerminalChunk ? "terminal" : undefined;

    const rDelta = delta.reasoning_content || delta.reasoning;
    if (rDelta) {
      splitter.disableThinkParsing();
      // Guard against OpenAI-compatible proxies that echo full accumulated reasoning in the final chunk
      if (!(isTerminalChunk && thinking.length >= 4 && rDelta === thinking)) {
        thinking += rDelta;
        cb?.onThinkingDelta?.(rDelta);
      }
    }
    if (delta.content) {
      // Guard against OpenAI-compatible proxies that echo full accumulated content in the final chunk
      if (!(isTerminalChunk && text.length >= 4 && delta.content === text)) {
        splitter.push(delta.content);
      }
    }
    if (Array.isArray(delta.tool_calls)) {
      for (const tc of delta.tool_calls) {
        let idx: number;
        const knownIdx = tc.id ? toolIndexes.get(tc.id) : undefined;
        if (knownIdx !== undefined) {
          idx = knownIdx;
        } else if (typeof tc.index === "number" && Number.isFinite(tc.index)) {
          idx = tc.index;
        } else {
          // Some OpenAI-compatible proxies omit `tc.index`; allocate a new slot when a new `tc.id` arrives
          const prev = lastImplicitIdx >= 0 ? tcMap.get(lastImplicitIdx) : undefined;
          if (!prev || (tc.id && prev.id && tc.id !== prev.id)) {
            idx = tcMap.size;
            while (tcMap.has(idx)) idx++;
          } else {
            idx = lastImplicitIdx;
          }
        }
        lastImplicitIdx = idx;
        if (tc.id) toolIndexes.set(tc.id, idx);
        const cur = tcMap.get(idx) ?? {
          id: tc.id || `tc-${idx}-${Date.now()}`,
          name: "",
          rawArgs: "",
        };
        if (tc.id) cur.id = tc.id;
        if (tc.function?.name) {
          // Guard against proxies repeating the full function name on subsequent chunks
          if (!cur.name) {
            cur.name = tc.function.name;
          } else if (tc.function.name !== cur.name && !isTerminalChunk) {
            cur.name += tc.function.name;
          }
        }
        if (tc.function?.arguments) {
          const argStr =
            typeof tc.function.arguments === "string"
              ? tc.function.arguments
              : JSON.stringify(tc.function.arguments);
          // Guard against terminal chunk echoing full accumulated arguments
          if (!(isTerminalChunk && cur.rawArgs.length > 0 && argStr === cur.rawArgs)) {
            cur.rawArgs += argStr;
          }
        }
        tcMap.set(idx, cur);
      }
    }
    if (isTerminalChunk) return "terminal";
    if (rDelta || delta.content || (Array.isArray(delta.tool_calls) &&
        delta.tool_calls.some(tc => tc.id || tc.function?.name || tc.function?.arguments))) {
      return "progress";
    }
  };
  const sseStats = await readSseData(res.body, signal, onChunk, streamTimeoutMs, activeHandle.abortRequest);

  splitter.flush();

  const toolCalls: ToolCallItem[] = Array.from(tcMap.entries())
    .sort((a, b) => a[0] - b[0])
    .filter(([, tc]) => Boolean(tc.name))
    .map(([i, tc]) => {
      const parsed = safeJsonParseWithError(tc.rawArgs || "");
      return {
        id: tc.id || `tc-${Date.now()}-${i}`,
        name: tc.name,
        args: parsed.args,
        parseError: parsed.parseError,
      };
    });

  // Plain text at clean EOF is accepted for compatible gateways. Tool
  // execution requires a terminal frame even if a prefix happens to parse.
  if (!sseStats.sawDone) {
    if (tcMap.size) {
      throw new LlmTransportError("LLM SSE stream ended before confirming tool calls", "truncated tool stream");
    }
    if (!text.trim()) {
      throw new LlmTransportError("LLM SSE stream ended without an answer", "premature SSE EOF");
    }
  }

  return {
    thinking,
    text,
    toolCalls,
    usage,
    metrics: {
      requestBytes: sentRequestBytes,
      responseBytes: sseStats.bytesReceived,
      latencyMs: 0,
      retryCount: 0,
    },
  };
  } finally {
    activeHandle.cleanup();
  }
}

async function callAnthropic(
  config: ResolvedLlmConfig,
  systemPrompt: string,
  messages: MiddleMessage[],
  tools: CoreToolSchema[],
  signal: AbortSignal,
  cb?: StreamCallbacks,
  opts?: Required<LlmRequestOptions>
): Promise<LlmResponse> {
  const reqTimeoutMs = opts?.requestTimeoutMs ?? DEFAULT_REQUEST_TIMEOUT_MS;
  const streamTimeoutMs = opts?.streamInactivityTimeoutMs ?? STREAM_INACTIVITY_TIMEOUT_MS;
  const retryMaxDelayMs = opts?.retryMaxDelayMs ?? DEFAULT_RETRY_MAX_DELAY_MS;
  const base = normalizeBaseUrl("anthropic", config.baseUrl);
  const url = base.endsWith("/v1/messages")
    ? base
    : base.endsWith("/v1")
      ? `${base}/messages`
      : `${base}/v1/messages`;

  // Convert MiddleMessages to Anthropic format (sanitized & safely merging adjacent user/tool turns).
  // Deterministically normalize tool IDs to `^[a-zA-Z0-9_-]{1,40}$` so cross-provider switching never 400s.
  const safeMessages = sanitizeMiddleMessages(messages).messages;
  const buildAnthropicMessages = (withThinking: boolean) => {
    const toolIdMap = new Map<string, string>();
    const normAnthropicToolId = (rawId: string): string => {
      const existing = toolIdMap.get(rawId);
      if (existing) return existing;
      let clean = rawId.replace(/[^a-zA-Z0-9_-]/g, "_").slice(0, 40);
      if (!clean) clean = `toolu_${toolIdMap.size + 1}`;
      const usedValues = new Set(toolIdMap.values());
      if (usedValues.has(clean)) {
        clean = `${clean.slice(0, 32)}_${toolIdMap.size + 1}`;
      }
      toolIdMap.set(rawId, clean);
      return clean;
    };

    const anthropicMessages: Array<{ role: "user" | "assistant"; content: unknown }> = [];
    for (const m of safeMessages) {
      if (m.role === "user") {
        const validImages = (m.images || []).filter((img) => Boolean(img.base64));
        const userBlocks: Array<Record<string, unknown>> = [
          ...validImages.map((img) => ({
            type: "image",
            source: {
              type: "base64",
              media_type: img.mimeType || "image/png",
              data: img.base64,
            },
          })),
          ...(m.content && m.content.trim() ? [{ type: "text", text: m.content }] : []),
        ];
        if (userBlocks.length === 0) {
          userBlocks.push({ type: "text", text: "(empty)" });
        }
        const prev = anthropicMessages[anthropicMessages.length - 1];
        if (prev && prev.role === "user") {
          if (Array.isArray(prev.content)) {
            (prev.content as unknown[]).push(...userBlocks);
          } else if (validImages.length > 0) {
            prev.content = [{ type: "text", text: String(prev.content) }, ...userBlocks];
          } else {
            prev.content = `${String(prev.content)}\n\n${m.content}`;
          }
        } else {
          anthropicMessages.push({
            role: "user",
            content: validImages.length > 0 ? userBlocks : m.content,
          });
        }
      } else if (m.role === "assistant") {
        const blocks: Record<string, unknown>[] = [];
        // Replay preserved signed thinking / redacted_thinking blocks ONLY when thinking is enabled
        if (withThinking && Array.isArray(m.anthropicThinkingBlocks) && m.anthropicThinkingBlocks.length > 0) {
          for (const tb of m.anthropicThinkingBlocks) {
            blocks.push(tb);
          }
        }
        // Anthropic rejects whitespace-only text blocks with HTTP 400
        if (m.content && m.content.trim()) {
          blocks.push({ type: "text", text: m.content });
        }
        for (const tc of m.toolCalls || []) {
          blocks.push({
            type: "tool_use",
            id: normAnthropicToolId(tc.id),
            name: tc.name,
            input: tc.args,
          });
        }
        if (blocks.length === 0) blocks.push({ type: "text", text: "(continued)" });
        anthropicMessages.push({ role: "assistant", content: blocks });
      } else if (m.role === "tool") {
        const prev = anthropicMessages[anthropicMessages.length - 1];
        const trBlock = {
          type: "tool_result",
          tool_use_id: normAnthropicToolId(m.toolCallId),
          content: m.content,
        };
        if (prev && prev.role === "user" && Array.isArray(prev.content)) {
          (prev.content as unknown[]).push(trBlock);
        } else {
          anthropicMessages.push({ role: "user", content: [trBlock] });
        }
      }
    }
    return anthropicMessages;
  };

  const anthLadder: Array<{ budget: number | null }> = !config.thinkingEnabled
    ? [{ budget: null }]
    : config.thinkingEffort === "max"
      ? [{ budget: 32768 }, { budget: 16384 }, { budget: 12288 }, { budget: null }]
      : [{ budget: thinkingBudgetTokens(config.thinkingEffort) }, { budget: null }];

  const anthCacheKey = thinkingCacheKey("anthropic", base, config.model, config.thinkingEffort);
  const anthStart = config.thinkingEnabled
    ? Math.min(thinkingCapabilityCache.get(anthCacheKey) ?? 0, anthLadder.length - 1)
    : anthLadder.length - 1;

  const buildAnthropicBody = (budget: number | null): Record<string, unknown> => {
    const withThinking = budget !== null;
    const headroom = budget && budget >= 24576 ? 8192 : budget && budget >= 12288 ? 4096 : 2048;
    const body: Record<string, unknown> = {
      model: config.model,
      system: systemPrompt,
      max_tokens: withThinking
        ? Math.max(config.maxOutputTokens, budget + headroom)
        : config.maxOutputTokens,
      stream: true,
      messages: buildAnthropicMessages(withThinking),
    };
    if (withThinking) {
      body.thinking = { type: "enabled", budget_tokens: budget };
    } else {
      body.temperature = config.temperature;
    }
    if (tools.length > 0) {
      body.tools = tools.map((t) => ({
        name: t.name,
        description: t.description,
        input_schema: t.parameters,
      }));
    }
    return body;
  };

  const anthHeaders = {
    "Content-Type": "application/json",
    "x-api-key": config.apiKey.trim(),
    "anthropic-version": "2023-06-01",
  };

  let activeHandle: TimedFetchHandle | null = null;
  let anthLastErr = "";
  let anthLastStatus = 0;
  let anthRetryAfterMs: number | undefined;
  let steppedDownForHistoryMismatch = false;
  let anthSentBytes = 0;

  for (let idx = anthStart; idx < anthLadder.length; idx++) {
    const anthBodyStr = JSON.stringify(buildAnthropicBody(anthLadder[idx].budget));
    anthSentBytes = Buffer.byteLength(anthBodyStr, "utf8");
    const handle = await fetchWithTimeout(
      url,
      {
        method: "POST",
        headers: anthHeaders,
        body: anthBodyStr,
      },
      signal,
      reqTimeoutMs
    );
    const attempt = handle.response;
    if (attempt.ok) {
      // Never poison the global thinking capability cache when step-down was caused by a
      // session-specific cross-provider history mismatch (missing prior thinking blocks).
      if (config.thinkingEnabled && !steppedDownForHistoryMismatch) {
        thinkingCapabilityCache.set(anthCacheKey, idx);
      }
      activeHandle = handle;
      break;
    }
    anthLastStatus = attempt.status;
    anthRetryAfterMs = parseRetryAfterMs(attempt.headers, retryMaxDelayMs);
    anthLastErr = await awaitWithSignal(
      attempt.text(),
      signal,
      Math.min(reqTimeoutMs, 15_000),
      handle.abortRequest
    ).catch(() => "");
    handle.cleanup();
    if (idx < anthLadder.length - 1 && isAnthropicHistoryThinkingMismatch(anthLastErr)) {
      steppedDownForHistoryMismatch = true;
      // Jump directly to budget: null for this turn only
      idx = anthLadder.length - 2;
      continue;
    }
    if (
      idx < anthLadder.length - 1 &&
      isThinkingParamRejection(anthLastStatus, anthLastErr, anthLadder[idx].budget !== null)
    ) {
      continue;
    }
    if (idx === anthStart && anthStart > 0 && !RETRYABLE_HTTP_STATUSES.has(anthLastStatus)) {
      thinkingCapabilityCache.delete(anthCacheKey);
    }
    throw new LlmHttpError("Anthropic API error", anthLastStatus, anthLastErr, anthRetryAfterMs);
  }

  if (!activeHandle) {
    throw new LlmHttpError("Anthropic API error", anthLastStatus, anthLastErr, anthRetryAfterMs);
  }

  const res = activeHandle.response;
  let thinking = "";
  let text = "";
  const toolCalls: ToolCallItem[] = [];
  const anthropicThinkingBlocks: Array<Record<string, unknown>> = [];
  let promptTokens: number | undefined;
  let completionTokens: number | undefined;
  let cachedPromptTokens: number | undefined;
  let cacheWriteTokens: number | undefined;

  try {
  const anthContentType = res.headers.get("content-type") || "";
  if (anthContentType.includes("text/event-stream") && res.body) {
    const blockState = new Map<
      number,
      {
        type: string;
        thinking: string;
        signature: string;
        data: string;
        id: string;
        name: string;
        initialInput: unknown;
        rawInput: string;
      }
    >();

    const onChunk = (ev: Record<string, unknown>, terminal: boolean): SseEvent => {
      const evType = ev.type;
      if (evType === "message_stop") return "stop";
      if (terminal && evType !== "message_delta") return;
      if (evType === "error" || ev.error) throwProviderError("Anthropic stream error", ev.error || ev);
      if (evType === "message_start") {
        const msgObj = ev.message as {
          usage?: {
            input_tokens?: number;
            output_tokens?: number;
            cache_read_input_tokens?: number;
            cache_creation_input_tokens?: number;
          };
        } | undefined;
        if (typeof msgObj?.usage?.input_tokens === "number") {
          promptTokens =
            msgObj.usage.input_tokens +
            (msgObj.usage.cache_read_input_tokens || 0) +
            (msgObj.usage.cache_creation_input_tokens || 0);
        }
        if (typeof msgObj?.usage?.cache_read_input_tokens === "number") {
          cachedPromptTokens = msgObj.usage.cache_read_input_tokens;
        }
        if (typeof msgObj?.usage?.cache_creation_input_tokens === "number") {
          cacheWriteTokens = msgObj.usage.cache_creation_input_tokens;
        }
        if (typeof msgObj?.usage?.output_tokens === "number") {
          completionTokens = msgObj.usage.output_tokens;
        }
        return;
      }
      if (evType === "message_delta") {
        const deltaObj = ev.delta as { stop_reason?: unknown } | undefined;
        const usageObj = ev.usage as { output_tokens?: number } | undefined;
        if (typeof usageObj?.output_tokens === "number") {
          completionTokens = usageObj.output_tokens;
        }
        return deltaObj?.stop_reason ? "terminal" : undefined;
      }
      if (evType === "content_block_start") {
        const idx = typeof ev.index === "number" ? ev.index : blockState.size;
        const cbObj = (ev.content_block || {}) as Record<string, unknown>;
        const bType = typeof cbObj.type === "string" ? cbObj.type : "";
        const initThinking = typeof cbObj.thinking === "string" ? cbObj.thinking : "";
        const initSig = typeof cbObj.signature === "string" ? cbObj.signature : "";
        const initData = typeof cbObj.data === "string" ? cbObj.data : "";
        const initText = typeof cbObj.text === "string" ? cbObj.text : "";
        blockState.set(idx, {
          type: bType,
          thinking: initThinking,
          signature: initSig,
          data: initData,
          id: typeof cbObj.id === "string" ? cbObj.id : "",
          name: typeof cbObj.name === "string" ? cbObj.name : "",
          initialInput: cbObj.input,
          rawInput: "",
        });
        if (bType === "thinking" && initThinking) {
          thinking += initThinking;
          cb?.onThinkingDelta?.(initThinking);
        } else if (bType === "text" && initText) {
          text += initText;
          cb?.onTextDelta?.(initText);
        }
        return "progress";
      }
      if (evType === "content_block_delta") {
        const idx = typeof ev.index === "number" ? ev.index : 0;
        const st = blockState.get(idx);
        const delta = (ev.delta || {}) as Record<string, unknown>;
        if (!st) return;
        if (delta.type === "thinking_delta" && typeof delta.thinking === "string") {
          st.thinking += delta.thinking;
          thinking += delta.thinking;
          cb?.onThinkingDelta?.(delta.thinking);
        } else if (delta.type === "signature_delta" && typeof delta.signature === "string") {
          st.signature += delta.signature;
        } else if (delta.type === "text_delta" && typeof delta.text === "string") {
          text += delta.text;
          cb?.onTextDelta?.(delta.text);
        } else if (delta.type === "input_json_delta" && typeof delta.partial_json === "string") {
          st.rawInput += delta.partial_json;
        }
        if (delta.thinking || delta.signature || delta.text || delta.partial_json) return "progress";
      }
    };
    const anthSseStats = await readSseData(res.body, signal, onChunk, streamTimeoutMs, activeHandle.abortRequest);

    for (const [, st] of Array.from(blockState.entries()).sort((a, b) => a[0] - b[0])) {
      if (st.type === "thinking" && st.signature) {
        anthropicThinkingBlocks.push({
          type: "thinking",
          thinking: st.thinking,
          signature: st.signature,
        });
      } else if (st.type === "redacted_thinking" && st.data) {
        anthropicThinkingBlocks.push({
          type: "redacted_thinking",
          data: st.data,
        });
      } else if (st.type === "tool_use" && st.name) {
        const parsed = safeJsonParseWithError(st.rawInput || st.initialInput);
        toolCalls.push({
          id: st.id || `tc-${Date.now()}-${toolCalls.length}`,
          name: st.name,
          args: parsed.args,
          parseError: parsed.parseError,
        });
      }
    }

    if (!anthSseStats.sawDone) {
      if (Array.from(blockState.values()).some(st => st.type === "tool_use")) {
        throw new LlmTransportError("Anthropic SSE stream ended before confirming tool calls", "truncated tool stream");
      }
      if (!text.trim()) {
        throw new LlmTransportError("Anthropic SSE stream ended without an answer", "premature SSE EOF");
      }
    }

    return {
      thinking,
      text,
      toolCalls,
      anthropicThinkingBlocks: anthropicThinkingBlocks.length > 0 ? anthropicThinkingBlocks : undefined,
      usage: {
        promptTokens,
        completionTokens,
        ...(typeof cachedPromptTokens === "number" ? { cachedPromptTokens } : {}),
        ...(typeof cacheWriteTokens === "number" ? { cacheWriteTokens } : {}),
      },
      metrics: {
        requestBytes: anthSentBytes,
        responseBytes: anthSseStats.bytesReceived,
        latencyMs: 0,
        retryCount: 0,
      },
    };
  }

  const rawAnthText = await awaitWithSignal(
    res.text(),
    signal,
    streamTimeoutMs,
    activeHandle.abortRequest
  );
  const anthResponseBytes = Buffer.byteLength(rawAnthText, "utf8");
  const json = JSON.parse(rawAnthText) as {
    error?: unknown;
    content?: Array<
      Record<string, unknown> & {
        type: string;
        text?: string;
        thinking?: string;
        signature?: string;
        data?: string;
        id?: string;
        name?: string;
        input?: Record<string, unknown>;
      }
    >;
    usage?: {
      input_tokens?: number;
      output_tokens?: number;
      cache_read_input_tokens?: number;
      cache_creation_input_tokens?: number;
    };
  };

  if (json.error) throwProviderError("Anthropic API error", json.error);
  for (const block of json.content || []) {
    if (block.type === "thinking") {
      if (block.thinking) {
        thinking += block.thinking;
        cb?.onThinkingDelta?.(block.thinking);
      }
      if (block.signature) {
        anthropicThinkingBlocks.push({
          type: "thinking",
          thinking: block.thinking || "",
          signature: block.signature,
        });
      }
    } else if (block.type === "redacted_thinking" && typeof block.data === "string") {
      anthropicThinkingBlocks.push({
        type: "redacted_thinking",
        data: block.data,
      });
    } else if (block.type === "text" && block.text) {
      text += block.text;
      cb?.onTextDelta?.(block.text);
    } else if (block.type === "tool_use" && block.name) {
      toolCalls.push({
        id: block.id || `tc-${Date.now()}-${toolCalls.length}`,
        name: block.name,
        args: block.input && typeof block.input === "object" ? block.input : {},
      });
    }
  }

  const jsonPromptTokens =
    typeof json.usage?.input_tokens === "number"
      ? json.usage.input_tokens +
        (json.usage.cache_read_input_tokens || 0) +
        (json.usage.cache_creation_input_tokens || 0)
      : undefined;

  return {
    thinking,
    text,
    toolCalls,
    anthropicThinkingBlocks: anthropicThinkingBlocks.length > 0 ? anthropicThinkingBlocks : undefined,
    usage: {
      promptTokens: jsonPromptTokens,
      completionTokens: json.usage?.output_tokens,
      ...(typeof json.usage?.cache_read_input_tokens === "number"
        ? { cachedPromptTokens: json.usage.cache_read_input_tokens }
        : {}),
      ...(typeof json.usage?.cache_creation_input_tokens === "number"
        ? { cacheWriteTokens: json.usage.cache_creation_input_tokens }
        : {}),
    },
    metrics: {
      requestBytes: anthSentBytes,
      responseBytes: anthResponseBytes,
      latencyMs: 0,
      retryCount: 0,
    },
  };
  } finally {
    activeHandle.cleanup();
  }
}

async function callGemini(
  config: ResolvedLlmConfig,
  systemPrompt: string,
  messages: MiddleMessage[],
  tools: CoreToolSchema[],
  signal: AbortSignal,
  cb?: StreamCallbacks,
  opts?: Required<LlmRequestOptions>
): Promise<LlmResponse> {
  const reqTimeoutMs = opts?.requestTimeoutMs ?? DEFAULT_REQUEST_TIMEOUT_MS;
  const streamTimeoutMs = opts?.streamInactivityTimeoutMs ?? STREAM_INACTIVITY_TIMEOUT_MS;
  const retryMaxDelayMs = opts?.retryMaxDelayMs ?? DEFAULT_RETRY_MAX_DELAY_MS;
  const base = normalizeBaseUrl("gemini", config.baseUrl);
  const modelsRoot = /\/v1(beta)?$/i.test(base) ? `${base}/models` : `${base}/v1beta/models`;
  const url = `${modelsRoot}/${encodeURIComponent(config.model)}:generateContent?key=${encodeURIComponent(
    config.apiKey.trim()
  )}`;

  const safeMessages = sanitizeMiddleMessages(messages).messages;
  const isGemini3 = /gemini-3/i.test(config.model);
  const contents: Array<{ role: "user" | "model"; parts: Record<string, unknown>[] }> = [];
  for (const m of safeMessages) {
    if (m.role === "user") {
      const validImages = (m.images || []).filter((img) => Boolean(img.base64));
      const userParts: Record<string, unknown>[] = [
        ...validImages.map((img) => ({
          inlineData: {
            mimeType: img.mimeType || "image/png",
            data: img.base64,
          },
        })),
        { text: m.content || "(empty)" },
      ];
      const prev = contents[contents.length - 1];
      if (prev && prev.role === "user") {
        prev.parts.push(...userParts);
      } else {
        contents.push({ role: "user", parts: userParts });
      }
    } else if (m.role === "assistant") {
      const parts: Record<string, unknown>[] = [];
      const hasTools = Boolean(m.toolCalls && m.toolCalls.length > 0);
      if (m.content) {
        const textPart: Record<string, unknown> = { text: m.content };
        if (!hasTools && m.geminiThoughtSignature) {
          textPart.thoughtSignature = m.geminiThoughtSignature;
        }
        parts.push(textPart);
      }
      for (let i = 0; i < (m.toolCalls || []).length; i++) {
        const tc = m.toolCalls![i];
        const fcPart: Record<string, unknown> = {
          functionCall: { name: tc.name, args: tc.args },
        };
        const sig =
          tc.thoughtSignature ||
          (i === 0 ? m.geminiThoughtSignature : undefined) ||
          (isGemini3 && i === 0 ? "skip_thought_signature_validator" : undefined);
        if (sig) {
          fcPart.thoughtSignature = sig;
        }
        parts.push(fcPart);
      }
      if (parts.length === 0) parts.push({ text: "(continued)" });
      contents.push({ role: "model", parts });
    } else if (m.role === "tool") {
      const part = {
        functionResponse: {
          name: m.toolName,
          response: { output: m.content },
        },
      };
      const prev = contents[contents.length - 1];
      if (prev && prev.role === "user") {
        prev.parts.push(part);
      } else {
        contents.push({ role: "user", parts: [part] });
      }
    }
  }

  const geminiLadder: Array<{ mode: "budget" | "dynamic" | "off"; budget?: number }> =
    !config.thinkingEnabled
      ? [{ mode: "off" }]
      : config.thinkingEffort === "max"
        ? [
            { mode: "budget", budget: 24576 },
            { mode: "budget", budget: 12288 },
            { mode: "dynamic" },
            { mode: "off" },
          ]
        : [
            { mode: "budget", budget: thinkingBudgetTokens(config.thinkingEffort) },
            { mode: "off" },
          ];

  const gemCacheKey = thinkingCacheKey("gemini", base, config.model, config.thinkingEffort);
  const gemStart = config.thinkingEnabled
    ? Math.min(thinkingCapabilityCache.get(gemCacheKey) ?? 0, geminiLadder.length - 1)
    : geminiLadder.length - 1;

  const buildGeminiBody = (step: {
    mode: "budget" | "dynamic" | "off";
    budget?: number;
  }): Record<string, unknown> => {
    const generationConfig: Record<string, unknown> = {
      temperature: config.temperature,
      maxOutputTokens:
        step.mode === "budget" && step.budget
          ? Math.max(config.maxOutputTokens, step.budget + 4096)
          : config.maxOutputTokens,
    };
    if (step.mode === "budget" && step.budget) {
      generationConfig.thinkingConfig = {
        includeThoughts: true,
        thinkingBudget: step.budget,
      };
    } else if (step.mode === "dynamic") {
      generationConfig.thinkingConfig = {
        includeThoughts: true,
      };
    }
    const body: Record<string, unknown> = {
      systemInstruction: { parts: [{ text: systemPrompt }] },
      contents,
      generationConfig,
    };
    if (tools.length > 0) {
      body.tools = [
        {
          functionDeclarations: tools.map((t) => {
            const cleanParams = sanitizeGeminiSchema(t.parameters);
            return {
              name: t.name,
              description: t.description,
              ...(cleanParams ? { parameters: cleanParams } : {}),
            };
          }),
        },
      ];
    }
    return body;
  };

  let activeHandle: TimedFetchHandle | null = null;
  let gemLastErr = "";
  let gemLastStatus = 0;
  let gemRetryAfterMs: number | undefined;
  let gemSentBytes = 0;

  for (let idx = gemStart; idx < geminiLadder.length; idx++) {
    const gemBodyStr = JSON.stringify(buildGeminiBody(geminiLadder[idx]));
    gemSentBytes = Buffer.byteLength(gemBodyStr, "utf8");
    const handle = await fetchWithTimeout(
      url,
      {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: gemBodyStr,
      },
      signal,
      reqTimeoutMs
    );
    const attempt = handle.response;
    if (attempt.ok) {
      if (config.thinkingEnabled) {
        thinkingCapabilityCache.set(gemCacheKey, idx);
      }
      activeHandle = handle;
      break;
    }
    gemLastStatus = attempt.status;
    gemRetryAfterMs = parseRetryAfterMs(attempt.headers, retryMaxDelayMs);
    gemLastErr = await awaitWithSignal(
      attempt.text(),
      signal,
      Math.min(reqTimeoutMs, 15_000),
      handle.abortRequest
    ).catch(() => "");
    handle.cleanup();
    if (
      idx < geminiLadder.length - 1 &&
      isThinkingParamRejection(gemLastStatus, gemLastErr, geminiLadder[idx].mode !== "off")
    ) {
      continue;
    }
    if (idx === gemStart && gemStart > 0 && !RETRYABLE_HTTP_STATUSES.has(gemLastStatus)) {
      thinkingCapabilityCache.delete(gemCacheKey);
    }
    throw new LlmHttpError("Gemini API error", gemLastStatus, gemLastErr, gemRetryAfterMs);
  }

  if (!activeHandle) {
    throw new LlmHttpError("Gemini API error", gemLastStatus, gemLastErr, gemRetryAfterMs);
  }

  const res = activeHandle.response;
  let json: {
    error?: unknown;
    candidates?: Array<{
      content?: {
        parts?: Array<{
          text?: string;
          thought?: boolean;
          thoughtSignature?: string;
          functionCall?: { name: string; args?: Record<string, unknown> };
        }>;
      };
    }>;
    usageMetadata?: {
      promptTokenCount?: number;
      candidatesTokenCount?: number;
      cachedContentTokenCount?: number;
      totalTokenCount?: number;
    };
  };
  let gemResponseBytes = 0;
  try {
    const rawGemText = await awaitWithSignal(
      res.text(),
      signal,
      streamTimeoutMs,
      activeHandle.abortRequest
    );
    gemResponseBytes = Buffer.byteLength(rawGemText, "utf8");
    json = JSON.parse(rawGemText) as typeof json;
    if (json.error) throwProviderError("Gemini API error", json.error);
  } finally {
    activeHandle.cleanup();
  }

  let thinking = "";
  let text = "";
  let geminiThoughtSignature: string | undefined;
  const toolCalls: ToolCallItem[] = [];

  for (const part of json.candidates?.[0]?.content?.parts || []) {
    if (part.thoughtSignature && !geminiThoughtSignature) {
      geminiThoughtSignature = part.thoughtSignature;
    }
    if (part.thought && part.text) {
      thinking += part.text;
      cb?.onThinkingDelta?.(part.text);
    } else if (part.text) {
      text += part.text;
      cb?.onTextDelta?.(part.text);
    } else if (part.functionCall?.name) {
      // Capture per-functionCall signature (required by Gemini 2.5/3 for parallel/multi-turn replay)
      const fcSig = part.thoughtSignature || undefined;
      if (fcSig && !geminiThoughtSignature) {
        geminiThoughtSignature = fcSig;
      }
      toolCalls.push({
        id: `gm-${Date.now()}-${toolCalls.length}`,
        name: part.functionCall.name,
        args: part.functionCall.args || {},
        ...(fcSig ? { thoughtSignature: fcSig } : {}),
      });
    }
  }

  return {
    thinking,
    text,
    toolCalls,
    geminiThoughtSignature,
    usage: {
      promptTokens: json.usageMetadata?.promptTokenCount,
      completionTokens: json.usageMetadata?.candidatesTokenCount,
      ...(typeof json.usageMetadata?.cachedContentTokenCount === "number"
        ? { cachedPromptTokens: json.usageMetadata.cachedContentTokenCount }
        : {}),
      ...(typeof json.usageMetadata?.totalTokenCount === "number"
        ? { totalTokens: json.usageMetadata.totalTokenCount }
        : {}),
    },
    metrics: {
      requestBytes: gemSentBytes,
      responseBytes: gemResponseBytes,
      latencyMs: 0,
      retryCount: 0,
    },
  };
}

export async function callLlm(
  config: ResolvedLlmConfig,
  systemPrompt: string,
  messages: MiddleMessage[],
  tools: CoreToolSchema[],
  signal: AbortSignal,
  cb?: StreamCallbacks,
  options?: LlmRequestOptions
): Promise<LlmResponse> {
  signal.throwIfAborted();
  const resolvedOpts: Required<LlmRequestOptions> = {
    requestTimeoutMs: Math.max(50, options?.requestTimeoutMs ?? DEFAULT_REQUEST_TIMEOUT_MS),
    streamInactivityTimeoutMs: Math.max(
      50,
      options?.streamInactivityTimeoutMs ?? STREAM_INACTIVITY_TIMEOUT_MS
    ),
    maxRetries: options?.maxRetries !== undefined && Number.isFinite(options.maxRetries)
      ? Math.max(0, Math.floor(options.maxRetries))
      : DEFAULT_MAX_RETRIES,
    retryBaseDelayMs: Math.max(0, options?.retryBaseDelayMs ?? DEFAULT_RETRY_BASE_DELAY_MS),
    retryMaxDelayMs: Math.max(0, options?.retryMaxDelayMs ?? DEFAULT_RETRY_MAX_DELAY_MS),
  };

  const request =
    config.provider === "anthropic"
      ? callAnthropic
      : config.provider === "gemini"
        ? callGemini
        : callOpenAiCompatible;

  const callStartMs = Date.now();
  for (let attempt = 0; ; attempt++) {
    signal.throwIfAborted();
    let emittedThinking = false;
    let emittedText = false;
    // Some gateways send reasoning and text in the same JSON response. A stop
    // during either callback must suppress all subsequent output from this run.
    const callbacks: StreamCallbacks | undefined = cb
      ? {
          onThinkingDelta: (delta: string) => {
            signal.throwIfAborted();
            if (delta) emittedThinking = true;
            cb.onThinkingDelta?.(delta);
          },
          onTextDelta: (delta: string) => {
            signal.throwIfAborted();
            if (delta) emittedText = true;
            cb.onTextDelta?.(delta);
          },
          onRetry: cb.onRetry,
        }
      : undefined;

    try {
      const response = await request(
        config,
        systemPrompt,
        messages,
        tools,
        signal,
        callbacks,
        resolvedOpts
      );
      signal.throwIfAborted();
      const baseMetrics = response.metrics ?? {
        requestBytes: 0,
        responseBytes: 0,
        latencyMs: 0,
        retryCount: 0,
      };
      return {
        ...response,
        metrics: {
          ...baseMetrics,
          latencyMs: Math.max(0, Date.now() - callStartMs),
          retryCount: attempt,
        },
      };
    } catch (err) {
      if (signal.aborted) throw makeAbortError();
      // Some transports surface an upstream disconnect as AbortError.
      // Only the caller signal denotes a user-initiated Stop or steering.
      if (isAbortError(err)) {
        err = new LlmTransportError("Provider aborted the connection", "upstream disconnect");
      }
      // A visible partial attempt can be replayed only if the consumer
      // can retract it. No tool calls are published until request() succeeds.
      const visible = (emittedText && !!cb?.onTextDelta) || (emittedThinking && !!cb?.onThinkingDelta);
      const cls = classifyRetryableError(err, signal, !visible || !!cb?.onRetry);
      if (!cls.retryable || attempt >= resolvedOpts.maxRetries) {
        throw err;
      }

      const nextAttempt = attempt + 1;
      const expDelay = Math.min(
        resolvedOpts.retryMaxDelayMs,
        resolvedOpts.retryBaseDelayMs * Math.pow(2, attempt)
      );
      const jitter = 0.85 + Math.random() * 0.3;
      const delayMs =
        cls.retryAfterMs !== undefined
          ? Math.min(resolvedOpts.retryMaxDelayMs, Math.max(cls.retryAfterMs, resolvedOpts.retryBaseDelayMs))
          : Math.min(resolvedOpts.retryMaxDelayMs, Math.round(expDelay * jitter));

      const info: LlmRetryInfo = {
        attempt: nextAttempt,
        maxRetries: resolvedOpts.maxRetries,
        delayMs,
        reason: cls.reason,
        hadPartialOutput: emittedThinking || emittedText,
      };
      cb?.onRetry?.(info);
      await sleepWithSignal(delayMs, signal);
      signal.throwIfAborted();
      if (cb?.beforeRetry) {
        const refreshed = await awaitWithSignal(cb.beforeRetry(info), signal);
        if (refreshed) ({ systemPrompt, messages, tools } = refreshed);
      }
    }
  }
}

export async function callLlmTextOnly(
  config: ResolvedLlmConfig,
  systemPrompt: string,
  userContent: string,
  signal: AbortSignal,
  onCompleted?: (response: LlmResponse) => void
): Promise<string> {
  const modelLower = config.model.toLowerCase();
  const isOpenAiReasoning = /(^|\/)(o1|o3|o4|gpt-5)/i.test(modelLower);
  const isAlwaysReasoning =
    isOpenAiReasoning ||
    /(deepseek-reasoner|deepseek-r1|qwq|kimi-k2|gemini-2\.5|gemini-3)/i.test(modelLower);
  const res = await callLlm(
    {
      ...config,
      temperature: 0.1,
      thinkingEnabled: isOpenAiReasoning,
      thinkingEffort: "low",
      // Always-reasoning models consume hidden thinking tokens from maxOutputTokens;
      // clamping to 1200 starves the answer and breaks context compaction!
      maxOutputTokens: isAlwaysReasoning
        ? Math.max(4096, Math.min(8192, config.maxOutputTokens || 4096))
        : Math.min(1600, Math.max(1200, config.maxOutputTokens || 1200)),
    },
    systemPrompt,
    [{ role: "user", content: userContent, timestamp: Date.now() }],
    [],
    signal
  );
  onCompleted?.(res);
  return res.text;
}
