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
  return 6144;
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
  const out: Record<string, unknown>[] = [{ role: "system", content: systemPrompt }];
  for (const m of messages) {
    if (m.role === "user") {
      out.push({ role: "user", content: m.content });
    } else if (m.role === "assistant") {
      const msg: Record<string, unknown> = {
        role: "assistant",
        content: m.content || null,
      };
      // DeepSeek-reasoner / Kimi / GLM require reasoning_content preserved on assistant tool-call turns
      if (includeReasoningContent && m.thinking && m.toolCalls && m.toolCalls.length > 0) {
        msg.reasoning_content = m.thinking;
      }
      if (m.toolCalls && m.toolCalls.length > 0) {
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
        content: m.content,
      });
    }
  }
  return out;
}

function applyOpenAiThinkingParams(
  body: Record<string, unknown>,
  config: ResolvedLlmConfig,
  baseUrl: string
): boolean {
  if (!config.thinkingEnabled) return false;
  const modelLower = config.model.toLowerCase();
  const baseLower = baseUrl.toLowerCase();

  // OpenAI o1/o3/o4/gpt-5 reasoning series
  if (/(^|\/)(o1|o3|o4|gpt-5)/i.test(modelLower)) {
    body.reasoning_effort = config.thinkingEffort;
    delete body.temperature;
    return true;
  }

  // DeepSeek / GLM / Volcano Ark / Doubao thinking parameter
  if (
    /(deepseek|glm-4\.[5-9]|glm-5|doubao|seed-thinking)/i.test(modelLower) ||
    /(api\.deepseek\.com|volces\.com|bigmodel\.cn)/i.test(baseLower)
  ) {
    body.thinking = { type: "enabled" };
    return true;
  }

  // DashScope (Qwen3), SiliconFlow, Ollama, vLLM style `enable_thinking`
  if (
    /(qwen|qwq|r1)/i.test(modelLower) ||
    /(dashscope|siliconflow|11434)/i.test(baseLower)
  ) {
    body.enable_thinking = true;
    return true;
  }

  // Generic OpenAI-compatible gateways (OpenRouter, NewAPI, LiteLLM, etc.)
  body.reasoning_effort = config.thinkingEffort;
  return true;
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

  const buildBody = (withThinking: boolean): Record<string, unknown> => {
    const body: Record<string, unknown> = {
      model: config.model,
      messages: toOpenAiMessages(systemPrompt, messages, withThinking),
      temperature: config.temperature,
      max_tokens: config.maxOutputTokens,
      stream: true,
    };

    if (withThinking) {
      applyOpenAiThinkingParams(body, config, base);
    }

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

  let res = await fetch(url, {
    method: "POST",
    headers,
    body: JSON.stringify(buildBody(config.thinkingEnabled)),
    signal,
  });

  // Transparent fallback if a strict endpoint or non-reasoning model rejects thinking fields
  if (!res.ok && (res.status === 400 || res.status === 422) && config.thinkingEnabled) {
    const firstErr = await res.text().catch(() => "");
    if (/(reason|think|effort|temperature|unknown|extra_forbidden|unrecognized|unsupported|invalid)/i.test(firstErr)) {
      res = await fetch(url, {
        method: "POST",
        headers,
        body: JSON.stringify(buildBody(false)),
        signal,
      });
    } else {
      throw new Error(`LLM API error (${res.status}): ${firstErr.slice(0, 400)}`);
    }
  }

  if (!res.ok) {
    const errText = await res.text().catch(() => "");
    throw new Error(`LLM API error (${res.status}): ${errText.slice(0, 400)}`);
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

  // Convert MiddleMessages to Anthropic format (safely merging adjacent user/tool turns)
  const anthropicMessages: Array<{ role: "user" | "assistant"; content: unknown }> = [];
  for (const m of messages) {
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

  const buildAnthropicBody = (withThinking: boolean): Record<string, unknown> => {
    const budget = thinkingBudgetTokens(config.thinkingEffort);
    const body: Record<string, unknown> = {
      model: config.model,
      system: systemPrompt,
      max_tokens: withThinking ? Math.max(config.maxOutputTokens, budget + 2048) : config.maxOutputTokens,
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

  let res = await fetch(url, {
    method: "POST",
    headers: anthHeaders,
    body: JSON.stringify(buildAnthropicBody(config.thinkingEnabled)),
    signal,
  });

  if (!res.ok && res.status === 400 && config.thinkingEnabled) {
    const firstErr = await res.text().catch(() => "");
    if (/(thinking|budget_tokens|unsupported|not supported)/i.test(firstErr)) {
      res = await fetch(url, {
        method: "POST",
        headers: anthHeaders,
        body: JSON.stringify(buildAnthropicBody(false)),
        signal,
      });
    } else {
      throw new Error(`Anthropic API error (${res.status}): ${firstErr.slice(0, 400)}`);
    }
  }

  if (!res.ok) {
    const errText = await res.text().catch(() => "");
    throw new Error(`Anthropic API error (${res.status}): ${errText.slice(0, 400)}`);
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

  const contents: Array<{ role: "user" | "model"; parts: Record<string, unknown>[] }> = [];
  for (const m of messages) {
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

  const buildGeminiBody = (withThinking: boolean): Record<string, unknown> => {
    const generationConfig: Record<string, unknown> = {
      temperature: config.temperature,
      maxOutputTokens: config.maxOutputTokens,
    };
    if (withThinking) {
      generationConfig.thinkingConfig = {
        includeThoughts: true,
        thinkingBudget: thinkingBudgetTokens(config.thinkingEffort),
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

  let res = await fetch(url, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify(buildGeminiBody(config.thinkingEnabled)),
    signal,
  });

  if (!res.ok && res.status === 400 && config.thinkingEnabled) {
    const firstErr = await res.text().catch(() => "");
    if (/(thinking|thinkingConfig|Unknown name|not supported)/i.test(firstErr)) {
      res = await fetch(url, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify(buildGeminiBody(false)),
        signal,
      });
    } else {
      throw new Error(`Gemini API error (${res.status}): ${firstErr.slice(0, 400)}`);
    }
  }

  if (!res.ok) {
    const errText = await res.text().catch(() => "");
    throw new Error(`Gemini API error (${res.status}): ${errText.slice(0, 400)}`);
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
