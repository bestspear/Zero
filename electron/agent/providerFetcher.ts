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

  const mergeModel = (
    id: string,
    name?: string,
    defaultEnabled = false
  ): ConfiguredModel => {
    const prev = existingById.get(id);
    // Only preserve explicit user-configured per-model context overrides; never auto-stamp
    // remote/hardcoded 200K limits onto fetched models so Settings' default context window stays authoritative.
    return {
      id,
      name: prev?.name || name || id,
      ...(typeof prev?.contextWindowTokens === "number"
        ? { contextWindowTokens: prev.contextWindowTokens }
        : {}),
      enabled: prev ? prev.enabled : defaultEnabled,
    };
  };

  const appendManualModels = (models: ConfiguredModel[]): ConfiguredModel[] => {
    const seen = new Set(models.map((m) => m.id));
    for (const prev of params.existingModels || []) {
      if (prev.id && !seen.has(prev.id)) {
        seen.add(prev.id);
        models.push(prev);
      }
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
      const json = (await res.json()) as {
        models?: Array<{ name: string; model?: string }>;
      };
      const raw = json.models || [];
      const models = appendManualModels(
        raw
          .map((m, idx) => mergeModel(m.name || m.model || "", m.name, idx < 5))
          .filter((m) => Boolean(m.id))
      );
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
      const json = (await res.json()) as {
        data?: Array<{ id: string; display_name?: string }>;
      };
      const raw = json.data || [];
      const models = appendManualModels(
        raw.map((m, idx) => mergeModel(m.id, m.display_name || m.id, idx < 4))
      );
      return { ok: true, models, latencyMs: Date.now() - start };
    }

    if (params.protocol === "gemini") {
      const base = cleanUrl(params.baseUrl || "https://generativelanguage.googleapis.com");
      const modelsBase = base.endsWith("/v1beta/models")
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
      const json = (await res.json()) as {
        models?: Array<{
          name: string;
          displayName?: string;
          inputTokenLimit?: number;
          supportedGenerationMethods?: string[];
        }>;
      };
      const raw = (json.models || []).filter(
        (m) =>
          !m.supportedGenerationMethods ||
          m.supportedGenerationMethods.includes("generateContent")
      );
      const models = appendManualModels(
        raw.map((m, idx) => {
          const cleanId = m.name.replace(/^models\//, "");
          return mergeModel(cleanId, m.displayName || cleanId, idx < 4);
        })
      );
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

    const rawList = Array.isArray(json.data)
      ? json.data
      : Array.isArray(json.models)
        ? json.models.map((m) => ({
            id: m.id || m.name || "",
            name: m.name,
            context_length: m.context_length,
            max_model_len: undefined,
          }))
        : [];

    const seen = new Set<string>();
    const models: ConfiguredModel[] = [];
    const sorted = rawList
      .filter((m) => typeof m?.id === "string" && m.id.trim())
      .map((m) => ({ ...m, id: m.id.trim() }))
      .sort((a, b) => a.id.localeCompare(b.id));

    for (const item of sorted) {
      if (seen.has(item.id)) continue;
      seen.add(item.id);
      // Enable up to first 6 models automatically if none were enabled previously
      const shouldEnableDefault =
        existingById.size === 0 && models.length < 6;
      models.push(mergeModel(item.id, item.name || item.id, shouldEnableDefault));
    }

    // Preserve any user-manually-added models that weren't in the remote response
    for (const prev of params.existingModels || []) {
      if (!seen.has(prev.id)) {
        models.push(prev);
      }
    }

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
