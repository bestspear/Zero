import type { AgentConfig, ConfiguredModel, ProviderConfig } from "./contracts/agent";

type Catalog = Pick<AgentConfig, "providers" | "activeProviderId" | "activeModelId">;
type Selection = { providerId?: string; modelId?: string };
type Match = { provider: ProviderConfig; model: ConfiguredModel };

function match(provider?: ProviderConfig, modelId?: string | null): Match | null {
  if (!provider?.enabled) return null;
  const model = provider.models.find(m => m.enabled && (!modelId || m.id === modelId));
  return model ? { provider, model } : null;
}

// A missing model can move to its own provider's replacement. A missing
// provider must never be inferred from a matching model name on another host.
export function selectModel(
  config: Catalog,
  selection?: Selection | null,
  allowProviderFallback = true
): Match | null {
  const { providers, activeProviderId, activeModelId } = config;
  const active = providers.find(p => p.id === activeProviderId);
  if (selection?.providerId) {
    const provider = providers.find(p => p.id === selection.providerId);
    const choice = (selection.modelId && match(provider, selection.modelId)) ||
      (provider === active && match(provider, activeModelId)) || match(provider);
    if (choice || !allowProviderFallback) return choice;
  } else if (selection?.modelId) {
    // Legacy sessions stored only a model ID. Prefer the selected provider,
    // and don't guess between multiple other owners.
    const preferred = match(active, selection.modelId);
    if (preferred) return preferred;
    const owners = providers.map(p => match(p, selection.modelId)).filter(Boolean);
    if (owners.length === 1) return owners[0];
  }

  const preferred = match(active, activeModelId) ?? match(active);
  if (preferred) return preferred;
  for (const provider of providers) {
    const first = match(provider);
    if (first) return first;
  }
  return null;
}

export function modelDefaults(config: Catalog) {
  const current = selectModel(config);
  return {
    activeProviderId: current?.provider.id ?? null,
    activeModelId: current?.model.id ?? null,
  };
}
