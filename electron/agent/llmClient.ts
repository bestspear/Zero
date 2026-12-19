import { sanitizeMiddleMessages } from "./messageSanitizer";
import type {
  CoreToolSchema,
  LlmResponse,
  MiddleMessage,
  ResolvedLlmConfig,
  ThinkingEffort,
  ToolCallItem,
} from "./types";

export interface StreamCallbacks {
  onThinkingDelta?: (delta: string) => void;
  onTextDelta?: (delta: string) => void;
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

function thinkingCacheKey(
  provider: string,
  baseUrl: string,
  model: string,
  effort: ThinkingEffort
): string {
  return `${provider}::${baseUrl}::${model}::${effort}`;
}

function isThinkingParamRejection(status: number, errText: string): boolean {
  if (status !== 400 && status !== 422) return false;
  // Never confuse context length / quota / billing errors with thinking param rejection
  if (/(context_length|maximum context|too many tokens|rate.?limit|quota|insufficient)/i.test(errText)) {
    return false;
  }
  return /(reason|think|effort|budget|xhigh|max_tokens|temperature|unknown|extra_forbidden|unrecognized|unsupported|invalid|enum|one of|must be|not allowed|unexpected|schema)/i.test(
    errText
  );
}

/**
 * Streaming parser that splits `<think>...</think>` blocks embedded inside
 * text content (used by DeepSeek-R1, Qwen3, Ollama, vLLM, and OpenAI proxies)
 * into real-time thinking deltas and clean answer text deltas.
 */
function createThinkTagSplitter(
  onThinking: (delta: string) => void,
  onText: (delta: string) => void
) {
  const OPEN_TAG = "<think>";
  const CLOSE_TAG = "</think>";
  let inThink = false;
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
    onText(out);
  }

  return {
    push(chunk: string) {
      if (!chunk) return;
      pending += chunk;
      while (pending.length > 0) {
        if (!inThink) {
          const idx = pending.indexOf(OPEN_TAG);
          if (idx !== -1) {
            emitText(pending.slice(0, idx));
            pending = pending.slice(idx + OPEN_TAG.length);
            inThink = true;
            continue;
          }
          const hold = partialTagSuffixLen(pending, OPEN_TAG);
          if (hold < pending.length) {
            emitText(pending.slice(0, pending.length - hold));
            pending = pending.slice(pending.length - hold);
          }
          break;
        } else {
          const idx = pending.indexOf(CLOSE_TAG);
          if (idx !== -1) {
            const thoughtPart = pending.slice(0, idx);
            if (thoughtPart) onThinking(thoughtPart);
            pending = pending.slice(idx + CLOSE_TAG.length);
            inThink = false;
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

function safeJsonParse(raw: string): Record<string, unknown> {
  try {
    const parsed = JSON.parse(raw);
    return parsed && typeof parsed === "object" ? (parsed as Record<string, unknown>) : {};
  } catch {
    return {};
  }
}

function normalizeBaseUrl(provider: ResolvedLlmConfig["provider"], baseUrl: string): string {
  const trimmed = baseUrl.trim().replace(/\/+$/, "");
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
  includeReasoningContent = true
) {
  const safeMessages = sanitizeMiddleMessages(messages).messages;
  const out: Record<string, unknown>[] = [{ role: "system", content: systemPrompt }];
  for (const m of safeMessages) {
    if (m.role === "user") {
      out.push({ role: "user", content: m.content || "(empty)" });
    } else if (m.role === "assistant") {
      const hasTools = Boolean(m.toolCalls && m.toolCalls.length > 0);
      const msg: Record<string, unknown> = {
        role: "assistant",
        // Never emit `{ role: "assistant", content: null }` with zero tool_calls (rejected with HTTP 400 by strict APIs!)
        content: m.content || (hasTools ? null : "(continued)"),
      };
      // DeepSeek-reasoner / Kimi / GLM require reasoning_content preserved on assistant tool-call turns
      if (includeReasoningContent && m.thinking && hasTools) {
        msg.reasoning_content = m.thinking;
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
  if (!config.thinkingEnabled) return [off];

  const modelLower = config.model.toLowerCase();
  const baseLower = baseUrl.toLowerCase();
  const effort = config.thinkingEffort;

  // 1. OpenAI o1 / o3 / o4 / gpt-5 reasoning series
  if (/(^|\/)(o1|o3|o4|gpt-5)/i.test(modelLower)) {
    const levels: string[] = effort === "max" ? ["xhigh", "high"] : [effort];
    return [
      ...levels.map((lvl) => ({
        label: `openai:${lvl}`,
        preserveReasoning: true,
        apply: (body: Record<string, unknown>) => {
          body.reasoning_effort = lvl;
          delete body.temperature;
        },
      })),
      off,
    ];
  }

  // 2. DeepSeek / GLM / Volcano Ark / Doubao: try effort pass-through for smart proxies first,
  //    then cleanly step down to native binary toggle `thinking: { type: "enabled" }` (keeps thinking ON!)
  if (
    /(deepseek|glm-4\.[5-9]|glm-5|doubao|seed-thinking)/i.test(modelLower) ||
    /(api\.deepseek\.com|volces\.com|bigmodel\.cn)/i.test(baseLower)
  ) {
    const effortTries: string[] = effort === "max" ? ["xhigh", "high"] : [effort];
    return [
      ...effortTries.map((lvl) => ({
        label: `thinking+effort:${lvl}`,
        preserveReasoning: true,
        apply: (body: Record<string, unknown>) => {
          body.thinking = { type: "enabled" };
          body.reasoning_effort = lvl;
        },
      })),
      {
        label: "thinking:enabled",
        preserveReasoning: true,
        apply: (body: Record<string, unknown>) => {
          body.thinking = { type: "enabled" };
        },
      },
      off,
    ];
  }

  // 3. DashScope (Qwen3), SiliconFlow, Ollama, vLLM style `enable_thinking` + optional `thinking_budget`
  if (
    /(qwen|qwq|r1)/i.test(modelLower) ||
    /(dashscope|siliconflow|11434)/i.test(baseLower)
  ) {
    const budgets =
      effort === "max" ? [32768, 12288] : [thinkingBudgetTokens(effort)];
    return [
      ...budgets.map((b) => ({
        label: `enable_thinking:${b}`,
        preserveReasoning: true,
        apply: (body: Record<string, unknown>) => {
          body.enable_thinking = true;
          body.thinking_budget = b;
        },
      })),
      {
        label: "enable_thinking",
        preserveReasoning: true,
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
  cb?: StreamCallbacks
): Promise<LlmResponse> {
  const base = normalizeBaseUrl(config.provider, config.baseUrl);
  const url = base.endsWith("/chat/completions")
    ? base
    : /\/v\d+$/i.test(base)
      ? `${base}/chat/completions`
      : `${base}/v1/chat/completions`;
  const headers: Record<string, string> = { "Content-Type": "application/json" };
  if (config.apiKey.trim()) {
    headers.Authorization = `Bearer ${config.apiKey.trim()}`;
  }

  const ladder = buildOpenAiThinkingLadder(config, base);
  const cacheKey = thinkingCacheKey(config.provider, base, config.model, config.thinkingEffort);
  const cachedStart = config.thinkingEnabled
    ? Math.min(thinkingCapabilityCache.get(cacheKey) ?? 0, ladder.length - 1)
    : ladder.length - 1;

  const buildBody = (candidate: OpenAiThinkingCandidate): Record<string, unknown> => {
    // When thinking is enabled, OpenAI-compatible reasoning models count thinking + answer tokens
    // together inside `max_tokens`. Ensure enough headroom so thinking never truncates before output/tool_calls.
    const effectiveMaxTokens = candidate.preserveReasoning
      ? Math.max(config.maxOutputTokens, thinkingBudgetTokens(config.thinkingEffort) + 4096)
      : config.maxOutputTokens;
    const body: Record<string, unknown> = {
      model: config.model,
      messages: toOpenAiMessages(systemPrompt, messages, candidate.preserveReasoning),
      temperature: config.temperature,
      max_tokens: effectiveMaxTokens,
      stream: true,
    };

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

  let res: Response | null = null;
  let lastErrText = "";
  let lastStatus = 0;

  for (let idx = cachedStart; idx < ladder.length; idx++) {
    const attempt = await fetch(url, {
      method: "POST",
      headers,
      body: JSON.stringify(buildBody(ladder[idx])),
      signal,
    });
    if (attempt.ok) {
      if (config.thinkingEnabled) {
        thinkingCapabilityCache.set(cacheKey, idx);
      }
      res = attempt;
      break;
    }
    lastStatus = attempt.status;
    lastErrText = await attempt.text().catch(() => "");
    if (idx < ladder.length - 1 && isThinkingParamRejection(lastStatus, lastErrText)) {
      continue;
    }
    if (idx === cachedStart && cachedStart > 0) {
      thinkingCapabilityCache.delete(cacheKey);
    }
    throw new Error(`LLM API error (${lastStatus}): ${lastErrText.slice(0, 400)}`);
  }

  if (!res) {
    throw new Error(`LLM API error (${lastStatus}): ${lastErrText.slice(0, 400)}`);
  }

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

  const contentType = res.headers.get("content-type") || "";
  if (!contentType.includes("text/event-stream") || !res.body) {
    const json = (await res.json()) as {
      choices?: Array<{
        message?: {
          content?: string;
          reasoning_content?: string;
          reasoning?: string;
          tool_calls?: Array<{
            id: string;
            function: { name: string; arguments: string };
          }>;
        };
      }>;
      usage?: { prompt_tokens?: number; completion_tokens?: number };
    };
    const msg = json.choices?.[0]?.message;
    const rawThinking = msg?.reasoning_content || msg?.reasoning || "";
    if (rawThinking) {
      thinking += rawThinking;
      cb?.onThinkingDelta?.(rawThinking);
    }
    if (msg?.content) {
      splitter.push(msg.content);
      splitter.flush();
    }
    return {
      thinking,
      text,
      toolCalls: (msg?.tool_calls || []).map((tc) => ({
        id: tc.id || `tc-${Date.now()}`,
        name: tc.function.name,
        args: safeJsonParse(tc.function.arguments || "{}"),
      })),
      usage: {
        promptTokens: json.usage?.prompt_tokens,
        completionTokens: json.usage?.completion_tokens,
      },
    };
  }

  // Parse SSE stream
  const reader = res.body.getReader();
  const decoder = new TextDecoder();
  let buffer = "";
  const tcMap = new Map<number, { id: string; name: string; rawArgs: string }>();
  let usage: LlmResponse["usage"];

  while (true) {
    const { done, value } = await reader.read();
    if (done) break;
    buffer += decoder.decode(value, { stream: true });

    let nlIdx: number;
    while ((nlIdx = buffer.indexOf("\n")) !== -1) {
      const line = buffer.slice(0, nlIdx).trim();
      buffer = buffer.slice(nlIdx + 1);
      if (!line.startsWith("data:")) continue;
      const dataStr = line.slice(5).trim();
      if (!dataStr || dataStr === "[DONE]") continue;

      try {
        const chunk = JSON.parse(dataStr) as {
          choices?: Array<{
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
          usage?: { prompt_tokens?: number; completion_tokens?: number };
        };

        if (chunk.usage) {
          usage = {
            promptTokens: chunk.usage.prompt_tokens,
            completionTokens: chunk.usage.completion_tokens,
          };
        }

        const delta = chunk.choices?.[0]?.delta;
        if (!delta) continue;

        const rDelta = delta.reasoning_content || delta.reasoning;
        if (rDelta) {
          thinking += rDelta;
          cb?.onThinkingDelta?.(rDelta);
        }
        if (delta.content) {
          splitter.push(delta.content);
        }
        if (Array.isArray(delta.tool_calls)) {
          for (const tc of delta.tool_calls) {
            const idx = tc.index ?? 0;
            const cur = tcMap.get(idx) ?? {
              id: tc.id || `tc-${idx}-${Date.now()}`,
              name: "",
              rawArgs: "",
            };
            if (tc.id) cur.id = tc.id;
            if (tc.function?.name) cur.name += tc.function.name;
            if (tc.function?.arguments) cur.rawArgs += tc.function.arguments;
            tcMap.set(idx, cur);
          }
        }
      } catch {
        // Ignore partial non-JSON keepalive lines
      }
    }
  }

  splitter.flush();

  const toolCalls: ToolCallItem[] = Array.from(tcMap.entries())
    .sort((a, b) => a[0] - b[0])
    .filter(([, tc]) => Boolean(tc.name))
    .map(([, tc]) => ({
      id: tc.id,
      name: tc.name,
      args: safeJsonParse(tc.rawArgs || "{}"),
    }));

  return { thinking, text, toolCalls, usage };
}

async function callAnthropic(
  config: ResolvedLlmConfig,
  systemPrompt: string,
  messages: MiddleMessage[],
  tools: CoreToolSchema[],
  signal: AbortSignal,
  cb?: StreamCallbacks
): Promise<LlmResponse> {
  const base = normalizeBaseUrl("anthropic", config.baseUrl);
  const url = base.endsWith("/v1/messages")
    ? base
    : base.endsWith("/v1")
      ? `${base}/messages`
      : `${base}/v1/messages`;

  // Convert MiddleMessages to Anthropic format (sanitized & safely merging adjacent user/tool turns)
  const safeMessages = sanitizeMiddleMessages(messages).messages;
  const anthropicMessages: Array<{ role: "user" | "assistant"; content: unknown }> = [];
  for (const m of safeMessages) {
    if (m.role === "user") {
      const prev = anthropicMessages[anthropicMessages.length - 1];
      if (prev && prev.role === "user") {
        if (Array.isArray(prev.content)) {
          (prev.content as unknown[]).push({ type: "text", text: m.content });
        } else {
          prev.content = `${String(prev.content)}\n\n${m.content}`;
        }
      } else {
        anthropicMessages.push({ role: "user", content: m.content });
      }
    } else if (m.role === "assistant") {
      const blocks: Record<string, unknown>[] = [];
      if (m.content) blocks.push({ type: "text", text: m.content });
      for (const tc of m.toolCalls || []) {
        blocks.push({ type: "tool_use", id: tc.id, name: tc.name, input: tc.args });
      }
      if (blocks.length === 0) blocks.push({ type: "text", text: "(continued)" });
      anthropicMessages.push({ role: "assistant", content: blocks });
    } else if (m.role === "tool") {
      const prev = anthropicMessages[anthropicMessages.length - 1];
      const trBlock = {
        type: "tool_result",
        tool_use_id: m.toolCallId,
        content: m.content,
      };
      if (prev && prev.role === "user" && Array.isArray(prev.content)) {
        (prev.content as unknown[]).push(trBlock);
      } else {
        anthropicMessages.push({ role: "user", content: [trBlock] });
      }
    }
  }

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
      messages: anthropicMessages,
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

  let res: Response | null = null;
  let anthLastErr = "";
  let anthLastStatus = 0;

  for (let idx = anthStart; idx < anthLadder.length; idx++) {
    const attempt = await fetch(url, {
      method: "POST",
      headers: anthHeaders,
      body: JSON.stringify(buildAnthropicBody(anthLadder[idx].budget)),
      signal,
    });
    if (attempt.ok) {
      if (config.thinkingEnabled) {
        thinkingCapabilityCache.set(anthCacheKey, idx);
      }
      res = attempt;
      break;
    }
    anthLastStatus = attempt.status;
    anthLastErr = await attempt.text().catch(() => "");
    if (idx < anthLadder.length - 1 && isThinkingParamRejection(anthLastStatus, anthLastErr)) {
      continue;
    }
    if (idx === anthStart && anthStart > 0) {
      thinkingCapabilityCache.delete(anthCacheKey);
    }
    throw new Error(`Anthropic API error (${anthLastStatus}): ${anthLastErr.slice(0, 400)}`);
  }

  if (!res) {
    throw new Error(`Anthropic API error (${anthLastStatus}): ${anthLastErr.slice(0, 400)}`);
  }

  const json = (await res.json()) as {
    content?: Array<{
      type: string;
      text?: string;
      thinking?: string;
      id?: string;
      name?: string;
      input?: Record<string, unknown>;
    }>;
    usage?: { input_tokens?: number; output_tokens?: number };
  };

  let thinking = "";
  let text = "";
  const toolCalls: ToolCallItem[] = [];

  for (const block of json.content || []) {
    if (block.type === "thinking" && block.thinking) {
      thinking += block.thinking;
      cb?.onThinkingDelta?.(block.thinking);
    } else if (block.type === "text" && block.text) {
      text += block.text;
      cb?.onTextDelta?.(block.text);
    } else if (block.type === "tool_use" && block.name) {
      toolCalls.push({
        id: block.id || `tc-${Date.now()}`,
        name: block.name,
        args: block.input || {},
      });
    }
  }

  return {
    thinking,
    text,
    toolCalls,
    usage: {
      promptTokens: json.usage?.input_tokens,
      completionTokens: json.usage?.output_tokens,
    },
  };
}

async function callGemini(
  config: ResolvedLlmConfig,
  systemPrompt: string,
  messages: MiddleMessage[],
  tools: CoreToolSchema[],
  signal: AbortSignal,
  cb?: StreamCallbacks
): Promise<LlmResponse> {
  const base = normalizeBaseUrl("gemini", config.baseUrl);
  const modelsRoot = /\/v1(beta)?$/i.test(base) ? `${base}/models` : `${base}/v1beta/models`;
  const url = `${modelsRoot}/${encodeURIComponent(config.model)}:generateContent?key=${encodeURIComponent(
    config.apiKey.trim()
  )}`;

  const safeMessages = sanitizeMiddleMessages(messages).messages;
  const contents: Array<{ role: "user" | "model"; parts: Record<string, unknown>[] }> = [];
  for (const m of safeMessages) {
    if (m.role === "user") {
      const prev = contents[contents.length - 1];
      if (prev && prev.role === "user") {
        prev.parts.push({ text: m.content });
      } else {
        contents.push({ role: "user", parts: [{ text: m.content }] });
      }
    } else if (m.role === "assistant") {
      const parts: Record<string, unknown>[] = [];
      if (m.content) parts.push({ text: m.content });
      for (const tc of m.toolCalls || []) {
        parts.push({ functionCall: { name: tc.name, args: tc.args } });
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
      maxOutputTokens: config.maxOutputTokens,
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
          functionDeclarations: tools.map((t) => ({
            name: t.name,
            description: t.description,
            parameters: t.parameters,
          })),
        },
      ];
    }
    return body;
  };

  let res: Response | null = null;
  let gemLastErr = "";
  let gemLastStatus = 0;

  for (let idx = gemStart; idx < geminiLadder.length; idx++) {
    const attempt = await fetch(url, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify(buildGeminiBody(geminiLadder[idx])),
      signal,
    });
    if (attempt.ok) {
      if (config.thinkingEnabled) {
        thinkingCapabilityCache.set(gemCacheKey, idx);
      }
      res = attempt;
      break;
    }
    gemLastStatus = attempt.status;
    gemLastErr = await attempt.text().catch(() => "");
    if (idx < geminiLadder.length - 1 && isThinkingParamRejection(gemLastStatus, gemLastErr)) {
      continue;
    }
    if (idx === gemStart && gemStart > 0) {
      thinkingCapabilityCache.delete(gemCacheKey);
    }
    throw new Error(`Gemini API error (${gemLastStatus}): ${gemLastErr.slice(0, 400)}`);
  }

  if (!res) {
    throw new Error(`Gemini API error (${gemLastStatus}): ${gemLastErr.slice(0, 400)}`);
  }

  const json = (await res.json()) as {
    candidates?: Array<{
      content?: {
        parts?: Array<{
          text?: string;
          thought?: boolean;
          functionCall?: { name: string; args?: Record<string, unknown> };
        }>;
      };
    }>;
    usageMetadata?: { promptTokenCount?: number; candidatesTokenCount?: number };
  };

  let thinking = "";
  let text = "";
  const toolCalls: ToolCallItem[] = [];

  for (const part of json.candidates?.[0]?.content?.parts || []) {
    if (part.thought && part.text) {
      thinking += part.text;
      cb?.onThinkingDelta?.(part.text);
    } else if (part.text) {
      text += part.text;
      cb?.onTextDelta?.(part.text);
    } else if (part.functionCall?.name) {
      toolCalls.push({
        id: `gm-${Date.now()}-${toolCalls.length}`,
        name: part.functionCall.name,
        args: part.functionCall.args || {},
      });
    }
  }

  return {
    thinking,
    text,
    toolCalls,
    usage: {
      promptTokens: json.usageMetadata?.promptTokenCount,
      completionTokens: json.usageMetadata?.candidatesTokenCount,
    },
  };
}

export async function callLlm(
  config: ResolvedLlmConfig,
  systemPrompt: string,
  messages: MiddleMessage[],
  tools: CoreToolSchema[],
  signal: AbortSignal,
  cb?: StreamCallbacks
): Promise<LlmResponse> {
  if (config.provider === "anthropic") {
    return callAnthropic(config, systemPrompt, messages, tools, signal, cb);
  }
  if (config.provider === "gemini") {
    return callGemini(config, systemPrompt, messages, tools, signal, cb);
  }
  return callOpenAiCompatible(config, systemPrompt, messages, tools, signal, cb);
}

export async function callLlmTextOnly(
  config: ResolvedLlmConfig,
  systemPrompt: string,
  userContent: string,
  signal: AbortSignal
): Promise<string> {
  const res = await callLlm(
    {
      ...config,
      temperature: 0.1,
      thinkingEnabled: false,
      maxOutputTokens: Math.min(1200, config.maxOutputTokens),
    },
    systemPrompt,
    [{ role: "user", content: userContent, timestamp: Date.now() }],
    [],
    signal
  );
  return res.text;
}
