import {
  transportIssue, RETRYABLE_HTTP_STATUSES, parseRetryAfterMs, exhaustedQuota, rejectedCredentials,
} from "./modelRetry";
import { validProviderBaseUrl } from "../../shared/providerUrl";
import type { ConfiguredModel, FetchModelsResult, LlmProvider } from "./types";

const DISCOVERY_BUDGET_MS = 15_000;

function cleanUrl(url: string): string {
  return url.trim().replace(/\/+$/, "");
}

// A single deadline covers response headers, body reads, route fallback and backoff.
async function loadCatalog(
  url: string,
  headers: Record<string, string>,
  label: string,
  deadline: number,
  isCurrent: () => boolean,
  fallback?: string
): Promise<Record<string, unknown>> {
  for (let attempt = 0; ; attempt++) {
    if (!isCurrent()) throw new Error("Provider changed while fetching models. Refresh the list again.");
    const remaining = deadline - Date.now();
    if (remaining <= 0) throw new Error("Model list request timed out");
    const controller = new AbortController();
    const { signal } = controller;
    const timer = setTimeout(() => controller.abort(), Math.min(7_000, remaining));
    let response: Response | undefined;
    let wait: number;
    const read = async () => {
      response = await fetch(url, { headers, signal });
      signal.throwIfAborted();
      if (fallback && (response.status === 404 || response.status === 405) && isCurrent()) {
        void response.body?.cancel().catch(() => {});
        url = fallback;
        fallback = undefined;
        response = undefined;
        response = await fetch(url, { headers, signal });
      }
      if (!response.ok) {
        const detail = await response.text().catch(() => "");
        throw new Error(`${label} ${response.status}: ${detail}`);
      }
      const json = await response.json();
      if (!json || typeof json !== "object") throw new Error("Invalid models response");
      if ("error" in json && json.error) {
        const message = typeof json.error === "object" && "message" in json.error ? json.error.message : json.error;
        throw new Error(`Models API error: ${typeof message === "string" ? message : JSON.stringify(message)}`);
      }
      return json as Record<string, unknown>;
    };
    try {
      // Some proxies or transports keep a pending body read alive despite abort.
      return await Promise.race([
        read(),
        new Promise<never>((_, reject) => {
          signal.addEventListener("abort", () => reject(new Error("Model list request timed out")), { once: true });
        }),
      ]);
    } catch (err) {
      const status = response?.status;
      const detail = err instanceof Error ? err.message : String(err);
      const httpError = response && !response.ok;
      const issue = httpError || detail.startsWith("Models API error:") ? undefined : transportIssue(err);
      if (issue === "address") throw new Error("Invalid API Base URL");
      if (issue === "certificate") throw new Error("Model provider TLS error");
      const incomplete = err instanceof SyntaxError && /unexpected end of json|unterminated string/i.test(detail);
      const retry = status && httpError
        ? RETRYABLE_HTTP_STATUSES.has(status) && !exhaustedQuota.test(detail) && !rejectedCredentials.test(detail)
        : signal.aborted || incomplete || issue === "network";
      wait = Math.max(250 * (2 ** attempt), parseRetryAfterMs(response?.headers) ?? 0);
      if (!retry || attempt >= 2 || wait + 500 >= deadline - Date.now()) {
        if (httpError && signal.aborted) throw new Error(`${label} ${status}`);
        if (issue === "network") throw new Error("Could not connect to the model provider");
        if (incomplete) throw new Error("Incomplete models response");
        throw err;
      }
    } finally {
      clearTimeout(timer);
    }
    await new Promise(resolve => setTimeout(resolve, wait));
  }
}

/**
 * Fetches live available models directly from a provider's API in Electron Main
 * (completely free of browser CORS restrictions).
 */
export async function fetchProviderModels(params: {
  protocol: LlmProvider;
  baseUrl: string;
  apiKey: string;
  existingModels?: ConfiguredModel[];
}, isCurrent: () => boolean = () => true): Promise<FetchModelsResult> {
  const start = Date.now();
  const deadline = start + DISCOVERY_BUDGET_MS;

  const existingById = new Map<string, ConfiguredModel>(
    (params.existingModels || []).map((m) => [m.id, m])
  );

  // Catalogs come from third-party gateways. Invalid display names must not
  // reach the renderer's model search, and duplicate IDs are a single choice.
  const mergeCatalog = (
    raw: unknown,
    extract: (entry: Record<string, unknown>) => { id: unknown; name?: unknown } | null,
    autoEnable: number,
    openAiCatalog = false
  ): ConfiguredModel[] => {
    if (!Array.isArray(raw)) throw new Error("Invalid models response: expected a model list");
    const catalog = new Map<string, string>();
    for (const item of raw) {
      if (!item || typeof item !== "object") continue;
      const model = extract(item);
      if (!model || typeof model.id !== "string") continue;
      const id = model.id.trim();
      if (!id || catalog.has(id)) continue;
      catalog.set(id, typeof model.name === "string" && model.name.trim() ? model.name.trim() : id);
    }
    if (raw.length && !catalog.size) throw new Error("No valid chat models found in model list");
    const entries = [...catalog.entries()];
    if (openAiCatalog) entries.sort(([a], [b]) => a.localeCompare(b));
    // An edited gateway can serve an entirely different catalog. Treat its
    // first choices like a new provider if all enabled remote models vanished.
    const previous = [...existingById.values()];
    const replaced = previous.some(m => m.enabled && m.source !== "manual") &&
      !previous.some(m => m.enabled && catalog.has(m.id));
    const enableCount = openAiCatalog && previous.length && !replaced ? 0 : autoEnable;
    const models = entries.map(([id, name], index): ConfiguredModel => {
      // Preserve user choices and explicit context overrides. Remote default
      // limits must never replace the window configured in settings.
      const prev = existingById.get(id);
      if (prev) return { ...prev, source: prev.source ?? "catalog" };
      return { id, name, source: "catalog", enabled: index < enableCount };
    });
    for (const prev of previous) {
      if (catalog.has(prev.id)) continue;
      if (prev.source === "manual") models.push(prev);
      else if (!prev.source || prev.contextWindowTokens) {
        // Preserve legacy aliases and custom windows for explicit re-enabling.
        models.push({ ...prev, enabled: false });
      }
    }
    return models;
  };

  try {
    if (!validProviderBaseUrl(params.baseUrl)) {
      throw new Error("Invalid API Base URL");
    }
    if (params.protocol === "ollama") {
      const base = cleanUrl(params.baseUrl || "http://127.0.0.1:11434")
        .replace(/\/chat\/completions$/i, "")
        .replace(/\/v1$/i, "");
      const json = await loadCatalog(`${base}/api/tags`, {}, "Ollama API", deadline, isCurrent);
      const models = mergeCatalog(json.models, (m) => ({
        id: typeof m.name === "string" && m.name.trim() ? m.name : m.model,
      }), 5);
      return { ok: true, models, latencyMs: Date.now() - start };
    }

    if (params.protocol === "anthropic") {
      const base = cleanUrl(params.baseUrl || "https://api.anthropic.com").replace(
        /\/messages$/i,
        ""
      );
      const url = base.endsWith("/v1/models")
        ? base
        : base.endsWith("/v1")
          ? `${base}/models`
          : `${base}/v1/models`;

      const json = await loadCatalog(url, {
        "x-api-key": params.apiKey.trim(),
        "anthropic-version": "2023-06-01",
      }, "Anthropic API", deadline, isCurrent);
      const models = mergeCatalog(json.data, (m) => ({ id: m.id, name: m.display_name }), 4);
      return { ok: true, models, latencyMs: Date.now() - start };
    }

    if (params.protocol === "gemini") {
      const base = cleanUrl(params.baseUrl || "https://generativelanguage.googleapis.com");
      const modelsBase = /\/v1(beta)?\/models$/i.test(base)
        ? base
        : /\/v1(beta)?$/i.test(base)
          ? `${base}/models`
          : `${base}/v1beta/models`;
      const url = `${modelsBase}?pageSize=200&key=${encodeURIComponent(
        params.apiKey.trim()
      )}`;
      const json = await loadCatalog(url, {}, "Gemini API", deadline, isCurrent);
      const models = mergeCatalog(json.models, (m) => {
        const methods = m.supportedGenerationMethods;
        if (typeof m.name !== "string" || (methods && (!Array.isArray(methods) || !methods.includes("generateContent")))) {
          return null;
        }
        return { id: m.name.trim().replace(/^models\//, ""), name: m.displayName };
      }, 4);
      return { ok: true, models, latencyMs: Date.now() - start };
    }

    // OpenAI & OpenAI-compatible gateways (OpenAI, DeepSeek, OpenRouter, SiliconFlow, DashScope, vLLM, NewAPI, etc.)
    const base = cleanUrl(params.baseUrl || "https://api.openai.com/v1").replace(
      /\/chat\/completions$/i,
      ""
    );
    const url = base.endsWith("/models")
      ? base
      : /\/(v\d+|openai)$/i.test(base)
        ? `${base}/models`
        : `${base}/v1/models`;

    const headers: Record<string, string> = {};
    if (params.apiKey.trim()) {
      headers.Authorization = `Bearer ${params.apiKey.trim()}`;
    }

    // Some non-standard OpenAI proxies mount directly at `{base}/models` without `/v1`
    const alt = url === `${base}/v1/models` ? `${base}/models` : undefined;
    const json = await loadCatalog(url, headers, "API", deadline, isCurrent, alt);
    if (!Array.isArray(json.data) && !Array.isArray(json.models)) {
      throw new Error("Invalid models response: expected a data or models array");
    }

    const hasData = Array.isArray(json.data);
    const models = mergeCatalog(
      hasData ? json.data : json.models,
      (m) => ({ id: hasData ? m.id : m.id || m.name, name: m.name }),
      6,
      true
    );
    return { ok: true, models, latencyMs: Date.now() - start };
  } catch (err) {
    // A proxy may echo authorization headers or Gemini's key-bearing URL.
    const key = params.apiKey.trim();
    let message = err instanceof Error ? err.message : String(err);
    if (key) message = message.replaceAll(encodeURIComponent(key), "[redacted]").replaceAll(key, "[redacted]");
    return {
      ok: false,
      models: params.existingModels || [],
      latencyMs: Date.now() - start,
      error: message.slice(0, 260),
    };
  }
}
