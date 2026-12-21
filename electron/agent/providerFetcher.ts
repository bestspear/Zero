import type { ConfiguredModel, FetchModelsResult, LlmProvider } from "./types";

function cleanUrl(url: string): string {
  return url.trim().replace(/\/+$/, "");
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
}): Promise<FetchModelsResult> {
  const start = Date.now();
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), 15_000);

  const existingById = new Map<string, ConfiguredModel>(
    (params.existingModels || []).map((m) => [m.id, m])
  );

  // Catalogs come from third-party gateways. Invalid display names must not
  // reach the renderer's model search, and duplicate IDs are a single choice.
  const mergeCatalog = (
    raw: unknown,
    extract: (entry: Record<string, unknown>) => { id: unknown; name?: unknown } | null,
    autoEnable: number,
    sort = false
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
    if (sort) entries.sort(([a], [b]) => a.localeCompare(b));
    const models = entries.map(([id, name], index): ConfiguredModel => {
      // Preserve user choices and explicit context overrides. Remote default
      // limits must never replace the window configured in settings.
      const prev = existingById.get(id);
      return prev ?? { id, name, enabled: index < autoEnable };
    });
    for (const prev of existingById.values()) {
      if (!catalog.has(prev.id)) models.push(prev);
    }
    return models;
  };

  try {
    if (params.protocol === "ollama") {
      const base = cleanUrl(params.baseUrl || "http://127.0.0.1:11434")
        .replace(/\/chat\/completions$/i, "")
        .replace(/\/v1$/i, "");
      const res = await fetch(`${base}/api/tags`, { signal: controller.signal });
      if (!res.ok) {
        throw new Error(`Ollama API ${res.status}: ${(await res.text().catch(() => "")).slice(0, 200)}`);
      }
      const json = (await res.json()) as Record<string, unknown>;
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

      const res = await fetch(url, {
        headers: {
          "x-api-key": params.apiKey.trim(),
          "anthropic-version": "2023-06-01",
        },
        signal: controller.signal,
      });
      if (!res.ok) {
        throw new Error(`Anthropic API ${res.status}: ${(await res.text().catch(() => "")).slice(0, 240)}`);
      }
      const json = (await res.json()) as Record<string, unknown>;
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
      const res = await fetch(url, { signal: controller.signal });
      if (!res.ok) {
        throw new Error(`Gemini API ${res.status}: ${(await res.text().catch(() => "")).slice(0, 240)}`);
      }
      const json = (await res.json()) as Record<string, unknown>;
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

    let res = await fetch(url, { headers, signal: controller.signal });
    // Some non-standard OpenAI proxies mount directly at `{base}/models` without `/v1`
    const alt = `${base}/models`;
    if ((res.status === 404 || res.status === 405) && url === `${base}/v1/models`) {
      void res.body?.cancel().catch(() => {});
      res = await fetch(alt, { headers, signal: controller.signal });
    }

    if (!res.ok) {
      throw new Error(`API ${res.status}: ${(await res.text().catch(() => "")).slice(0, 240)}`);
    }

    const json = (await res.json()) as {
      error?: { message?: string } | string;
      data?: Array<{ id: string; name?: string; context_length?: number; max_model_len?: number }>;
      models?: Array<{ id?: string; name?: string; context_length?: number }>;
    };
    if (json.error) {
      const message = typeof json.error === "string"
        ? json.error
        : json.error.message || JSON.stringify(json.error);
      throw new Error(`Models API error: ${message.slice(0, 240)}`);
    }
    if (!Array.isArray(json.data) && !Array.isArray(json.models)) {
      throw new Error("Invalid models response: expected a data or models array");
    }

    const hasData = Array.isArray(json.data);
    const models = mergeCatalog(
      hasData ? json.data : json.models,
      (m) => ({ id: hasData ? m.id : m.id || m.name, name: m.name }),
      existingById.size === 0 ? 6 : 0,
      true
    );
    return { ok: true, models, latencyMs: Date.now() - start };
  } catch (err) {
    return {
      ok: false,
      models: params.existingModels || [],
      latencyMs: Date.now() - start,
      error:
        err instanceof Error
          ? err.name === "AbortError"
            ? "请求超时（15秒）"
            : err.message
          : String(err),
    };
  } finally {
    clearTimeout(timer);
  }
}
