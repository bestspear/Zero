import fs from "node:fs";
import path from "node:path";
import type { AgentConfig, ProviderConfig, ResolvedLlmConfig } from "./types";

export const MAX_CONTEXT_WINDOW_TOKENS = 1_000_000;
export const MIN_COMPACTION_THRESHOLD = 0.1;
export const MAX_COMPACTION_THRESHOLD = 0.98;
export const CURRENT_CONFIG_SCHEMA_VERSION = 2;

/**
 * Single authoritative calculation for the auto-compaction token trigger across
 * ConfigStore, ContextManager, AgentLoop, and UI displays.
 */
export function computeCompactionTriggerTokens(
  contextWindowTokens: number,
  compactionThreshold: number
): number {
  const safeWindow = Math.max(
    4096,
    Math.min(
      MAX_CONTEXT_WINDOW_TOKENS,
      Math.round(Number.isFinite(contextWindowTokens) ? contextWindowTokens : 200_000)
    )
  );
  const safeRatio = Math.max(
    MIN_COMPACTION_THRESHOLD,
    Math.min(
      MAX_COMPACTION_THRESHOLD,
      Number.isFinite(compactionThreshold) ? compactionThreshold : 0.78
    )
  );
  return Math.max(1024, Math.round(safeWindow * safeRatio));
}

const LEGACY_RESTRICTIVE_CONSTRAINT =
  "所有文件读写与命令执行必须限定在当前项目工作区内，破坏性操作前必须明确确认。";

export const DEFAULT_HARD_CONSTRAINTS: string[] = [
  "始终围绕用户原始问题推进，不偏离目标，不编造未执行过的工具结果或文件内容。",
  "优先复用已有上下文与最小必要的工具调用，保持输出简洁、结构清晰。",
  "严格按当前执行计划逐步推进，步骤完成或范围变化时必须通过 plan 工具同步更新，禁止跳过未完成步骤直接结束。",
];

export const DEFAULT_AGENT_CONFIG: AgentConfig = {
  schemaVersion: CURRENT_CONFIG_SCHEMA_VERSION,
  providers: [],
  activeProviderId: null,
  activeModelId: null,
  contextWindowTokens: 200_000,
  compactionThreshold: 0.78,
  maxOutputTokens: 4096,
  temperature: 0.2,
  maxIterations: 80,
  thinkingEnabled: true,
  thinkingEffort: "medium",
  autoApprove: true,
  fullAccess: true,
  hardConstraints: DEFAULT_HARD_CONSTRAINTS,
};

export class ConfigStore {
  private filePath: string;
  private config: AgentConfig;

  constructor(storageDir: string) {
    fs.mkdirSync(storageDir, { recursive: true });
    this.filePath = path.join(storageDir, "agent-config.json");
    this.config = this.load();
  }

  private load(): AgentConfig {
    try {
      if (!fs.existsSync(this.filePath)) {
        return {
          ...DEFAULT_AGENT_CONFIG,
          providers: [],
          hardConstraints: [...DEFAULT_HARD_CONSTRAINTS],
        };
      }
      const raw = JSON.parse(fs.readFileSync(this.filePath, "utf8")) as Partial<AgentConfig> & {
        // Migrate legacy single-provider shape if present
        provider?: "openai" | "anthropic" | "gemini" | "ollama";
        baseUrl?: string;
        apiKey?: string;
        model?: string;
      };

      let needsMigrationPersist = false;
      const rawVersion = typeof raw.schemaVersion === "number" ? raw.schemaVersion : 0;
      if (rawVersion < CURRENT_CONFIG_SCHEMA_VERSION) {
        needsMigrationPersist = true;
      }

      const VALID_PROTOCOLS = new Set(["openai", "anthropic", "gemini", "ollama"]);
      let providers: ProviderConfig[] = [];
      if (Array.isArray(raw.providers)) {
        for (const rawProv of raw.providers) {
          if (!rawProv || typeof rawProv !== "object" || typeof rawProv.id !== "string" || !rawProv.id.trim()) {
            needsMigrationPersist = true;
            continue;
          }
          const protocol = VALID_PROTOCOLS.has(String(rawProv.protocol))
            ? rawProv.protocol
            : "openai";
          const seenModelIds = new Set<string>();
          const models = Array.isArray(rawProv.models)
            ? rawProv.models
                .filter((m): m is ProviderConfig["models"][number] => Boolean(m && typeof m === "object" && typeof m.id === "string" && m.id.trim()))
                .filter((m) => {
                  if (seenModelIds.has(m.id.trim())) {
                    needsMigrationPersist = true;
                    return false;
                  }
                  seenModelIds.add(m.id.trim());
                  return true;
                })
                .map((m) => ({
                  id: m.id.trim(),
                  name: typeof m.name === "string" && m.name.trim() ? m.name.trim() : m.id.trim(),
                  enabled: m.enabled !== false,
                  ...(typeof m.contextWindowTokens === "number" &&
                  Number.isFinite(m.contextWindowTokens) &&
                  m.contextWindowTokens >= 4096
                    ? { contextWindowTokens: Math.min(MAX_CONTEXT_WINDOW_TOKENS, Math.round(m.contextWindowTokens)) }
                    : {}),
                }))
            : [];
          providers.push({
            id: rawProv.id.trim(),
            name: typeof rawProv.name === "string" && rawProv.name.trim() ? rawProv.name.trim() : rawProv.id.trim(),
            protocol,
            baseUrl: typeof rawProv.baseUrl === "string" ? rawProv.baseUrl : "",
            apiKey: typeof rawProv.apiKey === "string" ? rawProv.apiKey : "",
            enabled: rawProv.enabled !== false,
            models,
            ...(typeof rawProv.lastFetchedAt === "number" ? { lastFetchedAt: rawProv.lastFetchedAt } : {}),
          });
        }
      }
      let activeProviderId: string | null =
        typeof raw.activeProviderId === "string" && raw.activeProviderId.trim()
          ? raw.activeProviderId.trim()
          : null;
      let activeModelId: string | null =
        typeof raw.activeModelId === "string" && raw.activeModelId.trim()
          ? raw.activeModelId.trim()
          : null;

      // Seamless migration if user saved legacy single-provider config
      if (providers.length === 0 && raw.provider && (raw.apiKey || raw.provider === "ollama")) {
        needsMigrationPersist = true;
        const migratedId = `prov-${raw.provider}`;
        const modelId = raw.model || "gpt-4.1";
        providers = [
          {
            id: migratedId,
            name: raw.provider.toUpperCase(),
            protocol: raw.provider,
            baseUrl: raw.baseUrl || "https://api.openai.com/v1",
            apiKey: raw.apiKey || "",
            enabled: true,
            models: [{ id: modelId, name: modelId, enabled: true }],
          },
        ];
        activeProviderId = migratedId;
        activeModelId = modelId;
      }

      // Repair stale/deleted activeProviderId / activeModelId after upgrades or provider edits
      const activeProv = activeProviderId
        ? providers.find((p) => p.id === activeProviderId && p.enabled && p.models.some((m) => m.enabled))
        : undefined;
      if (!activeProv) {
        const fallbackProv = providers.find((p) => p.enabled && p.models.some((m) => m.enabled));
        const nextProvId = fallbackProv?.id ?? null;
        const nextModId = fallbackProv?.models.find((m) => m.enabled)?.id ?? null;
        if (nextProvId !== activeProviderId || nextModId !== activeModelId) {
          needsMigrationPersist = true;
          activeProviderId = nextProvId;
          activeModelId = nextModId;
        }
      } else if (!activeModelId || !activeProv.models.some((m) => m.id === activeModelId && m.enabled)) {
        const nextModId = activeProv.models.find((m) => m.enabled)?.id ?? null;
        if (nextModId !== activeModelId) {
          needsMigrationPersist = true;
          activeModelId = nextModId;
        }
      }

      const migrated: AgentConfig = {
        schemaVersion: CURRENT_CONFIG_SCHEMA_VERSION,
        providers,
        activeProviderId,
        activeModelId,
        contextWindowTokens: Math.max(
          4096,
          Math.min(
            MAX_CONTEXT_WINDOW_TOKENS,
            Number(raw.contextWindowTokens) || DEFAULT_AGENT_CONFIG.contextWindowTokens
          )
        ),
        compactionThreshold: Math.max(
          MIN_COMPACTION_THRESHOLD,
          Math.min(
            MAX_COMPACTION_THRESHOLD,
            Number(raw.compactionThreshold) || DEFAULT_AGENT_CONFIG.compactionThreshold
          )
        ),
        maxOutputTokens: Math.max(
          256,
          Math.min(65536, Number(raw.maxOutputTokens) || DEFAULT_AGENT_CONFIG.maxOutputTokens)
        ),
        temperature:
          typeof raw.temperature === "number"
            ? Math.max(0, Math.min(2, raw.temperature))
            : DEFAULT_AGENT_CONFIG.temperature,
        maxIterations: Math.max(
          1,
          Math.min(500, Number(raw.maxIterations) || DEFAULT_AGENT_CONFIG.maxIterations)
        ),
        thinkingEnabled:
          typeof raw.thinkingEnabled === "boolean"
            ? raw.thinkingEnabled
            : DEFAULT_AGENT_CONFIG.thinkingEnabled,
        thinkingEffort:
          raw.thinkingEffort === "low" ||
          raw.thinkingEffort === "medium" ||
          raw.thinkingEffort === "high" ||
          raw.thinkingEffort === "max"
            ? raw.thinkingEffort
            : DEFAULT_AGENT_CONFIG.thinkingEffort,
        autoApprove:
          typeof raw.autoApprove === "boolean"
            ? raw.autoApprove
            : DEFAULT_AGENT_CONFIG.autoApprove,
        fullAccess:
          typeof raw.fullAccess === "boolean"
            ? raw.fullAccess
            : DEFAULT_AGENT_CONFIG.fullAccess,
        hardConstraints: (() => {
          const filtered = Array.isArray(raw.hardConstraints)
            ? raw.hardConstraints
                .map((s) => String(s).trim())
                .filter((s) => Boolean(s) && s !== LEGACY_RESTRICTIVE_CONSTRAINT)
            : [];
          return filtered.length > 0 ? filtered : [...DEFAULT_HARD_CONSTRAINTS];
        })(),
      };
      if (needsMigrationPersist) {
        try {
          const tmpPath = `${this.filePath}.tmp`;
          fs.writeFileSync(tmpPath, JSON.stringify(migrated, null, 2), "utf8");
          fs.renameSync(tmpPath, this.filePath);
        } catch {
          // ignore migration persist error; in-memory config is still clean
        }
      }
      return migrated;
    } catch {
      try {
        if (fs.existsSync(this.filePath)) {
          fs.copyFileSync(this.filePath, `${this.filePath}.corrupt.${Date.now()}`);
        }
      } catch {
        // ignore backup failure
      }
      return {
        ...DEFAULT_AGENT_CONFIG,
        providers: [],
        hardConstraints: [...DEFAULT_HARD_CONSTRAINTS],
      };
    }
  }

  private persist() {
    const tmpPath = `${this.filePath}.tmp`;
    fs.writeFileSync(tmpPath, JSON.stringify(this.config, null, 2), "utf8");
    fs.renameSync(tmpPath, this.filePath);
  }

  getConfig(): AgentConfig {
    return {
      ...this.config,
      providers: this.config.providers.map((p) => ({
        ...p,
        models: p.models.map((m) => ({ ...m })),
      })),
      hardConstraints: [...this.config.hardConstraints],
    };
  }

  updateConfig(patch: Partial<AgentConfig>): AgentConfig {
    const clampFinite = (val: unknown, fallback: number, min: number, max: number): number => {
      if (val === undefined || val === null || val === "") return fallback;
      const n = typeof val === "number" ? val : Number(val);
      return Number.isFinite(n) ? Math.max(min, Math.min(max, n)) : fallback;
    };
    const next: AgentConfig = {
      ...this.config,
      ...patch,
      providers: Array.isArray(patch.providers) ? patch.providers : this.config.providers,
      activeProviderId:
        patch.activeProviderId !== undefined
          ? patch.activeProviderId
          : this.config.activeProviderId,
      activeModelId:
        patch.activeModelId !== undefined ? patch.activeModelId : this.config.activeModelId,
      contextWindowTokens: Math.round(
        clampFinite(
          patch.contextWindowTokens,
          this.config.contextWindowTokens,
          4096,
          MAX_CONTEXT_WINDOW_TOKENS
        )
      ),
      compactionThreshold: clampFinite(
        patch.compactionThreshold,
        this.config.compactionThreshold,
        MIN_COMPACTION_THRESHOLD,
        MAX_COMPACTION_THRESHOLD
      ),
      maxOutputTokens: clampFinite(
        patch.maxOutputTokens,
        this.config.maxOutputTokens,
        256,
        65536
      ),
      temperature: clampFinite(patch.temperature, this.config.temperature, 0, 2),
      maxIterations: clampFinite(patch.maxIterations, this.config.maxIterations, 1, 500),
      thinkingEnabled:
        typeof patch.thinkingEnabled === "boolean"
          ? patch.thinkingEnabled
          : this.config.thinkingEnabled,
      thinkingEffort:
        patch.thinkingEffort === "low" ||
        patch.thinkingEffort === "medium" ||
        patch.thinkingEffort === "high" ||
        patch.thinkingEffort === "max"
          ? patch.thinkingEffort
          : this.config.thinkingEffort,
      autoApprove:
        typeof patch.autoApprove === "boolean" ? patch.autoApprove : this.config.autoApprove,
      fullAccess:
        typeof patch.fullAccess === "boolean" ? patch.fullAccess : this.config.fullAccess,
      hardConstraints: Array.isArray(patch.hardConstraints)
        ? patch.hardConstraints.map((s) => String(s).trim()).filter(Boolean)
        : this.config.hardConstraints,
    };

    // Ensure activeProviderId / activeModelId remain valid if providers changed
    if (next.activeProviderId) {
      const prov = next.providers.find((p) => p.id === next.activeProviderId && p.enabled);
      if (!prov) {
        next.activeProviderId = null;
        next.activeModelId = null;
      } else if (
        next.activeModelId &&
        !prov.models.some((m) => m.id === next.activeModelId && m.enabled)
      ) {
        const firstEnabled = prov.models.find((m) => m.enabled);
        next.activeModelId = firstEnabled?.id ?? null;
      }
    }

    if (!next.activeProviderId || !next.activeModelId) {
      for (const p of next.providers) {
        if (!p.enabled) continue;
        const first = p.models.find((m) => m.enabled);
        if (first) {
          next.activeProviderId = p.id;
          next.activeModelId = first.id;
          break;
        }
      }
    }

    this.config = next;
    this.persist();
    return this.getConfig();
  }

  upsertProvider(provider: ProviderConfig): AgentConfig {
    const clean: ProviderConfig = {
      ...provider,
      id: provider.id || `prov-${Date.now().toString(36)}`,
      name: provider.name.trim() || "Custom Provider",
      baseUrl: provider.baseUrl.trim(),
      apiKey: provider.apiKey.trim(),
      models: Array.isArray(provider.models)
        ? provider.models.map((m) => ({
            ...m,
            contextWindowTokens:
              typeof m.contextWindowTokens === "number" && m.contextWindowTokens >= 4096
                ? Math.min(MAX_CONTEXT_WINDOW_TOKENS, m.contextWindowTokens)
                : undefined,
          }))
        : [],
    };
    const exists = this.config.providers.some((p) => p.id === clean.id);
    const providers = exists
      ? this.config.providers.map((p) => (p.id === clean.id ? clean : p))
      : [...this.config.providers, clean];
    return this.updateConfig({ providers });
  }

  deleteProvider(providerId: string): AgentConfig {
    const providers = this.config.providers.filter((p) => p.id !== providerId);
    return this.updateConfig({
      providers,
      activeProviderId:
        this.config.activeProviderId === providerId ? null : this.config.activeProviderId,
      activeModelId:
        this.config.activeProviderId === providerId ? null : this.config.activeModelId,
    });
  }

  setActiveModel(providerId: string, modelId: string): AgentConfig {
    return this.updateConfig({
      activeProviderId: providerId,
      activeModelId: modelId,
    });
  }

  /**
   * Resolves the concrete LLM credentials, endpoint, model ID, and context window
   * for a run (optionally accepting explicit `providerId` / `modelId` overrides).
   */
  resolveLlmConfig(override?: {
    providerId?: string;
    modelId?: string;
  }): ResolvedLlmConfig | null {
    const provId = override?.providerId || this.config.activeProviderId;
    const modId = override?.modelId || this.config.activeModelId;

    let prov = provId
      ? this.config.providers.find(
          (p) => p.id === provId && p.enabled && p.models.some((m) => m.enabled)
        )
      : undefined;

    // If modelId was explicitly requested WITHOUT an explicit providerId (or that provider is gone),
    // find an enabled provider owning that enabled model.
    if (
      override?.modelId &&
      (!prov || (!override.providerId && !prov.models.some((m) => m.enabled && m.id === override.modelId)))
    ) {
      const owner = this.config.providers.find(
        (p) => p.enabled && p.models.some((m) => m.id === override.modelId && m.enabled)
      );
      if (owner) prov = owner;
    }

    if (!prov) {
      prov = this.config.providers.find(
        (p) => p.enabled && p.models.some((m) => m.enabled)
      );
    }
    if (!prov) return null;

    const model =
      (modId ? prov.models.find((m) => m.id === modId && m.enabled) : undefined) ||
      prov.models.find((m) => m.enabled);

    if (!model) return null;

    return {
      providerId: prov.id,
      providerName: prov.name,
      provider: prov.protocol,
      baseUrl: prov.baseUrl,
      apiKey: prov.apiKey,
      model: model.id,
      contextWindowTokens: Math.min(
        MAX_CONTEXT_WINDOW_TOKENS,
        model.contextWindowTokens || this.config.contextWindowTokens
      ),
      compactionThreshold: this.config.compactionThreshold,
      maxOutputTokens: this.config.maxOutputTokens,
      temperature: this.config.temperature,
      maxIterations: this.config.maxIterations,
      thinkingEnabled: this.config.thinkingEnabled,
      thinkingEffort: this.config.thinkingEffort,
      autoApprove: this.config.autoApprove,
      fullAccess: this.config.fullAccess,
      hardConstraints: [...this.config.hardConstraints],
    };
  }
}
