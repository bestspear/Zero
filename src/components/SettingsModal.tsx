import React, { useEffect, useLayoutEffect, useMemo, useRef, useState } from "react";
import {
  BarChart3,
  BookOpen,
  Check,
  ChevronDown,
  ChevronRight,
  Eye,
  EyeOff,
  Languages,
  Loader2,
  Moon,
  Palette,
  Plug,
  Plus,
  RefreshCw,
  Search,
  Server,
  SlidersHorizontal,
  Sun,
  Trash2,
  Wrench,
  X,
} from "lucide-react";
import { isDesktopRuntime } from "../services/desktopBridge";
import { resolveConversationModel, useAppStore, useI18n } from "../store/useAppStore";
import type {
  ConfiguredModel,
  LlmProvider,
  McpTransport,
  ProviderConfig,
  SettingsTab,
} from "../types/agent";
import { UsageBillingPanel } from "./UsageBillingPanel";

const PROVIDER_PRESETS: Array<{
  key: string;
  name: string;
  protocol: LlmProvider;
  baseUrl: string;
}> = [
  { key: "openai", name: "OpenAI", protocol: "openai", baseUrl: "https://api.openai.com/v1" },
  { key: "deepseek", name: "DeepSeek", protocol: "openai", baseUrl: "https://api.deepseek.com/v1" },
  { key: "anthropic", name: "Anthropic", protocol: "anthropic", baseUrl: "https://api.anthropic.com" },
  {
    key: "gemini",
    name: "Google Gemini",
    protocol: "gemini",
    baseUrl: "https://generativelanguage.googleapis.com",
  },
  {
    key: "openrouter",
    name: "OpenRouter",
    protocol: "openai",
    baseUrl: "https://openrouter.ai/api/v1",
  },
  {
    key: "siliconflow",
    name: "硅基流动 SiliconFlow",
    protocol: "openai",
    baseUrl: "https://api.siliconflow.cn/v1",
  },
  {
    key: "dashscope",
    name: "阿里云百炼 DashScope",
    protocol: "openai",
    baseUrl: "https://dashscope.aliyuncs.com/compatible-mode/v1",
  },
  {
    key: "ollama",
    name: "Ollama 本地",
    protocol: "ollama",
    baseUrl: "http://127.0.0.1:11434",
  },
  {
    key: "custom",
    name: "自定义 OpenAI 兼容",
    protocol: "openai",
    baseUrl: "https://",
  },
];

const PROTOCOL_LABELS: Record<LlmProvider, string> = {
  openai: "OpenAI 兼容",
  anthropic: "Anthropic",
  gemini: "Google Gemini",
  ollama: "Ollama 本地",
};

const MAX_CONTEXT_TOKENS = 1_000_000;
const CONTEXT_PRESETS = [
  32_768,
  64_000,
  100_000,
  128_000,
  200_000,
  400_000,
  512_000,
  1_000_000,
];

function formatCtxLabel(tokens: number): string {
  if (tokens >= 1_000_000) {
    const m = tokens / 1_000_000;
    return Number.isInteger(m) ? `${m}M` : `${m.toFixed(1)}M`;
  }
  if (tokens >= 1000) return `${Math.round(tokens / 1000)}K`;
  return String(tokens);
}

export const SettingsModal: React.FC = () => {
  const t = useI18n();
  const open = useAppStore((s) => s.settingsOpen);
  const setOpen = useAppStore((s) => s.setSettingsOpen);
  const locale = useAppStore((s) => s.locale);
  const setLocale = useAppStore((s) => s.setLocale);
  const theme = useAppStore((s) => s.theme);
  const setTheme = useAppStore((s) => s.setTheme);
  const density = useAppStore((s) => s.density);
  const setDensity = useAppStore((s) => s.setDensity);

  const agentConfig = useAppStore((s) => s.agentConfig);
  const conversations = useAppStore((s) => s.conversations);
  const activeConversationId = useAppStore((s) => s.activeConversationId);
  const updateAgentConfig = useAppStore((s) => s.updateAgentConfig);
  const setModelContextWindow = useAppStore((s) => s.setModelContextWindow);
  const upsertProvider = useAppStore((s) => s.upsertProvider);
  const deleteProvider = useAppStore((s) => s.deleteProvider);
  const setActiveModel = useAppStore((s) => s.setActiveModel);
  const fetchProviderModels = useAppStore((s) => s.fetchProviderModels);
  const skillsSnapshot = useAppStore((s) => s.skillsSnapshot);
  const deleteSkill = useAppStore((s) => s.deleteSkill);
  const coreTools = useAppStore((s) => s.coreTools);
  const mcpServers = useAppStore((s) => s.mcpServers);
  const importMcpJson = useAppStore((s) => s.importMcpJson);
  const upsertMcpServer = useAppStore((s) => s.upsertMcpServer);
  const connectMcpServer = useAppStore((s) => s.connectMcpServer);
  const disconnectMcpServer = useAppStore((s) => s.disconnectMcpServer);
  const removeMcpServer = useAppStore((s) => s.removeMcpServer);

  const tab = useAppStore((s) => s.settingsTab);
  const setTab = useAppStore((s) => s.setSettingsTab);

  // MCP editor state
  const [mcpJsonInput, setMcpJsonInput] = useState("");
  const [mcpBusy, setMcpBusy] = useState<string | null>(null);
  const [mcpStatusMsg, setMcpStatusMsg] = useState<{ ok: boolean; msg: string } | null>(null);
  const [mcpManualName, setMcpManualName] = useState("");
  const [mcpManualDesc, setMcpManualDesc] = useState("");
  const [mcpManualTransport, setMcpManualTransport] = useState<McpTransport>("http");
  const [mcpManualUrl, setMcpManualUrl] = useState("");
  const [mcpManualAuth, setMcpManualAuth] = useState("");
  const [mcpManualCmd, setMcpManualCmd] = useState("");
  const [mcpManualArgs, setMcpManualArgs] = useState("");
  const [expandedMcpId, setExpandedMcpId] = useState<string | null>(null);

  // Provider editor state
  const [selectedProviderId, setSelectedProviderId] = useState<string | null>(null);
  const [addingPresetOpen, setAddingPresetOpen] = useState(false);
  const [showApiKey, setShowApiKey] = useState(false);
  const [provName, setProvName] = useState("");
  const [provProtocol, setProvProtocol] = useState<LlmProvider>("openai");
  const [provBaseUrl, setProvBaseUrl] = useState("");
  const [provApiKey, setProvApiKey] = useState("");
  const [provEnabled, setProvEnabled] = useState(true);
  const [provModels, setProvModels] = useState<ConfiguredModel[]>([]);
  const [modelSearch, setModelSearch] = useState("");
  const [manualModelId, setManualModelId] = useState("");
  const [manualModelCtx, setManualModelCtx] = useState("");
  const [fetchingModels, setFetchingModels] = useState(false);
  const [fetchStatus, setFetchStatus] = useState<{ ok: boolean; msg: string } | null>(null);
  const [provSaved, setProvSaved] = useState(false);

  // Context & Constraints tab state
  const [contextWindowTokens, setContextWindowTokens] = useState(200_000);
  const [contextWindowDraft, setContextWindowDraft] = useState("200000");
  const [compactionThreshold, setCompactionThreshold] = useState(0.78);
  const [compactionTriggerDraft, setCompactionTriggerDraft] = useState("156000");
  const [maxOutputTokens, setMaxOutputTokens] = useState(4096);
  const [maxOutputDraft, setMaxOutputDraft] = useState("4096");
  const [autoApprove, setAutoApprove] = useState(true);
  const [fullAccess, setFullAccess] = useState(true);
  const [constraintsText, setConstraintsText] = useState("");
  const [ctxSaved, setCtxSaved] = useState(false);
  const ctxSavedTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);
  const sliderSaveTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);

  useEffect(() => {
    return () => {
      if (ctxSavedTimerRef.current) clearTimeout(ctxSavedTimerRef.current);
      if (sliderSaveTimerRef.current) clearTimeout(sliderSaveTimerRef.current);
    };
  }, []);

  const [expandedSkillId, setExpandedSkillId] = useState<string | null>(null);
  const fetchSeqRef = useRef(0);
  const selectedProviderIdRef = useRef<string | null>(null);
  selectedProviderIdRef.current = selectedProviderId;
  const initializedForOpenRef = useRef(false);

  const providers = agentConfig?.providers ?? [];

  // Initialize Context & Rules fields ONLY when the modal opens (or when agentConfig first hydrates while open),
  // so toggling models / saving providers never wipes unsaved Context edits or hides the visible API key.
  useEffect(() => {
    if (!open) {
      initializedForOpenRef.current = false;
      return;
    }
    if (!agentConfig || initializedForOpenRef.current) return;
    initializedForOpenRef.current = true;
    setContextWindowTokens(agentConfig.contextWindowTokens);
    setContextWindowDraft(String(agentConfig.contextWindowTokens));
    setCompactionThreshold(agentConfig.compactionThreshold);
    setCompactionTriggerDraft(
      String(Math.max(1024, Math.round(agentConfig.contextWindowTokens * agentConfig.compactionThreshold)))
    );
    setMaxOutputTokens(agentConfig.maxOutputTokens);
    setMaxOutputDraft(String(agentConfig.maxOutputTokens));
    setAutoApprove(agentConfig.autoApprove ?? true);
    setFullAccess(agentConfig.fullAccess ?? true);
    setConstraintsText(agentConfig.hardConstraints.join("\n"));
    setAddingPresetOpen(false);
    setShowApiKey(false);
  }, [open, agentConfig]);

  // Ensure selectedProviderId points to an existing provider when modal opens or providers list changes
  useEffect(() => {
    if (!open || !agentConfig) return;
    if (
      !selectedProviderId ||
      !agentConfig.providers.some((p) => p.id === selectedProviderId)
    ) {
      const target =
        agentConfig.providers.find((p) => p.id === agentConfig.activeProviderId) ||
        agentConfig.providers[0] ||
        null;
      setSelectedProviderId(target?.id ?? null);
    }
  }, [open, agentConfig, selectedProviderId]);

  // Sync editor fields when modal opens or selectedProvider changes
  const selectedProvider = useMemo(
    () => providers.find((p) => p.id === selectedProviderId) ?? null,
    [providers, selectedProviderId]
  );

  // Avoid showing the previous provider's fields (especially a revealed key)
  // for a frame after selecting a different provider.
  useLayoutEffect(() => {
    fetchSeqRef.current += 1;
    if (!open || !selectedProvider) return;
    setProvName(selectedProvider.name);
    setProvProtocol(selectedProvider.protocol);
    setProvBaseUrl(selectedProvider.baseUrl);
    setProvApiKey(selectedProvider.apiKey);
    setProvEnabled(selectedProvider.enabled);
    setProvModels(selectedProvider.models);
    setModelSearch("");
    setManualModelId("");
    setManualModelCtx("");
    setProvSaved(false);
    setFetchStatus(null);
    setFetchingModels(false);
    setShowApiKey(false);
  }, [open, selectedProvider?.id]);

  // A fetch can finish while this provider is closed and then re-opened.
  // Synchronize its model list without discarding unsaved connection fields.
  useEffect(() => {
    if (open && selectedProvider?.lastFetchedAt) setProvModels(selectedProvider.models);
  }, [open, selectedProvider?.id, selectedProvider?.lastFetchedAt]);

  // Escape key closes preset dropdown first, then the modal; outside click closes preset dropdown
  useEffect(() => {
    if (!open) return;
    const onKeyDown = (e: KeyboardEvent) => {
      if (e.key === "Escape") {
        e.preventDefault();
        if (addingPresetOpen) {
          setAddingPresetOpen(false);
        } else {
          setOpen(false);
        }
      }
    };
    const onClick = () => {
      if (addingPresetOpen) setAddingPresetOpen(false);
    };
    window.addEventListener("keydown", onKeyDown);
    window.addEventListener("click", onClick);
    return () => {
      window.removeEventListener("keydown", onKeyDown);
      window.removeEventListener("click", onClick);
    };
  }, [open, addingPresetOpen, setOpen]);

  const filteredModels = useMemo(() => {
    const q = modelSearch.trim().toLowerCase();
    if (!q) return provModels;
    return provModels.filter(
      (m) => m.id.toLowerCase().includes(q) || m.name.toLowerCase().includes(q)
    );
  }, [provModels, modelSearch]);

  if (!open) return null;

  const isZh = locale === "zh-CN";
  const inDesktop = isDesktopRuntime();

  const handleAddPreset = async (preset: (typeof PROVIDER_PRESETS)[number]) => {
    const id = `prov-${preset.key}-${Date.now().toString(36).slice(-4)}`;
    const created: ProviderConfig = {
      id,
      name: preset.name,
      protocol: preset.protocol,
      baseUrl: preset.baseUrl,
      apiKey: "",
      enabled: true,
      models: [],
    };
    await upsertProvider(created);
    setSelectedProviderId(id);
    setAddingPresetOpen(false);
  };

  const providerDraft = selectedProvider && {
    ...selectedProvider,
    name: provName.trim() || selectedProvider.name,
    protocol: provProtocol,
    baseUrl: provBaseUrl.trim(),
    apiKey: provApiKey.trim(),
    enabled: provEnabled,
    models: provModels,
  };

  const persistCurrentProvider = async (nextModels?: ConfiguredModel[]) => {
    if (!providerDraft) return;
    const seq = ++fetchSeqRef.current;
    setFetchingModels(false);
    setFetchStatus(null);
    setProvSaved(false);
    try {
      await upsertProvider({ ...providerDraft, models: nextModels ?? provModels });
      if (fetchSeqRef.current !== seq) return;
      setProvSaved(true);
      setTimeout(() => {
        if (fetchSeqRef.current === seq) setProvSaved(false);
      }, 1400);
    } catch (err) {
      if (fetchSeqRef.current !== seq) return;
      if (nextModels && selectedProvider) setProvModels(selectedProvider.models);
      setFetchStatus({ ok: false, msg: err instanceof Error ? err.message : String(err) });
    }
  };

  const handleFetchModels = async () => {
    if (!providerDraft) return;
    const targetProvId = providerDraft.id;
    const seq = ++fetchSeqRef.current;
    setProvSaved(false);
    setFetchingModels(true);
    setFetchStatus(null);
    try {
      await upsertProvider(providerDraft);
      if (fetchSeqRef.current !== seq || selectedProviderIdRef.current !== targetProvId) return;
      const res = await fetchProviderModels({
        providerId: targetProvId,
        protocol: providerDraft.protocol,
        baseUrl: providerDraft.baseUrl,
        apiKey: providerDraft.apiKey,
        existingModels: providerDraft.models,
      });
      if (fetchSeqRef.current !== seq || selectedProviderIdRef.current !== targetProvId) {
        return;
      }
      if (res.ok) {
        setProvModels(res.models);
        setFetchStatus({
          ok: true,
          msg: isZh
            ? `已拉取 ${res.models.length} 个模型 (${res.latencyMs}ms)`
            : `Loaded ${res.models.length} models (${res.latencyMs}ms)`,
        });
      } else {
        setFetchStatus({
          ok: false,
          msg: res.error || (isZh ? "拉取失败" : "Failed to fetch models"),
        });
      }
    } catch (err) {
      if (fetchSeqRef.current === seq && selectedProviderIdRef.current === targetProvId) {
        setFetchStatus({
          ok: false,
          msg: err instanceof Error ? err.message : String(err),
        });
      }
    } finally {
      if (fetchSeqRef.current === seq) {
        setFetchingModels(false);
      }
    }
  };

  const handleAddManualModel = async () => {
    const id = manualModelId.trim();
    if (!id || !selectedProvider) return;
    if (provModels.some((m) => m.id === id)) {
      setManualModelId("");
      return;
    }
    const ctxNum = Number(manualModelCtx);
    const nextModel: ConfiguredModel = {
      id,
      name: id,
      contextWindowTokens:
        ctxNum >= 4096 ? Math.min(MAX_CONTEXT_TOKENS, ctxNum) : undefined,
      enabled: true,
    };
    const nextModels = [nextModel, ...provModels];
    setProvModels(nextModels);
    setManualModelId("");
    setManualModelCtx("");
    await persistCurrentProvider(nextModels);
  };

  const handleToggleModel = async (modelId: string) => {
    const nextModels = provModels.map((m) =>
      m.id === modelId ? { ...m, enabled: !m.enabled } : m
    );
    setProvModels(nextModels);
    await persistCurrentProvider(nextModels);
  };

  const handleSetFilteredModelsEnabled = async (enabled: boolean) => {
    if (filteredModels.length === 0) return;
    const targetIds = new Set(filteredModels.map((m) => m.id));
    const nextModels = provModels.map((m) =>
      targetIds.has(m.id) ? { ...m, enabled } : m
    );
    setProvModels(nextModels);
    await persistCurrentProvider(nextModels);
  };

  const handleRemoveModel = async (modelId: string) => {
    const nextModels = provModels.filter((m) => m.id !== modelId);
    setProvModels(nextModels);
    await persistCurrentProvider(nextModels);
  };

  const handleDeleteProvider = async (id: string) => {
    await deleteProvider(id);
    if (selectedProviderId === id) {
      setSelectedProviderId(null);
    }
  };

  const flashCtxSaved = () => {
    setCtxSaved(true);
    if (ctxSavedTimerRef.current) clearTimeout(ctxSavedTimerRef.current);
    ctxSavedTimerRef.current = setTimeout(() => setCtxSaved(false), 1500);
  };

  const persistContextPatch = async (patch: {
    contextWindowTokens?: number;
    compactionThreshold?: number;
    maxOutputTokens?: number;
    autoApprove?: boolean;
    fullAccess?: boolean;
    hardConstraints?: string[];
  }) => {
    await updateAgentConfig(patch);
    flashCtxSaved();
  };

  const commitContextWindow = async (rawVal: number) => {
    const clamped = Math.min(
      MAX_CONTEXT_TOKENS,
      Math.max(4096, Number.isFinite(rawVal) && rawVal > 0 ? Math.round(rawVal) : contextWindowTokens || 200_000)
    );
    const nextTrigger = Math.max(1024, Math.round(clamped * compactionThreshold));
    setContextWindowTokens(clamped);
    setContextWindowDraft(String(clamped));
    setCompactionTriggerDraft(String(nextTrigger));
    await persistContextPatch({ contextWindowTokens: clamped, compactionThreshold });
  };

  const commitCompactionRatio = async (rawRatio: number) => {
    const clampedRatio = Math.max(
      0.1,
      Math.min(0.98, Number.isFinite(rawRatio) ? rawRatio : compactionThreshold || 0.78)
    );
    const nextTrigger = Math.max(1024, Math.round(contextWindowTokens * clampedRatio));
    setCompactionThreshold(clampedRatio);
    setCompactionTriggerDraft(String(nextTrigger));
    await persistContextPatch({ compactionThreshold: clampedRatio });
  };

  const commitCompactionTriggerTokens = async (rawTokens: number) => {
    const minTrigger = Math.max(1024, Math.round(contextWindowTokens * 0.1));
    const maxTrigger = Math.max(minTrigger, Math.round(contextWindowTokens * 0.98));
    const clampedTokens = Math.min(
      maxTrigger,
      Math.max(
        minTrigger,
        Number.isFinite(rawTokens) && rawTokens > 0
          ? Math.round(rawTokens)
          : Math.round(contextWindowTokens * compactionThreshold)
      )
    );
    const derivedRatio = Math.max(0.1, Math.min(0.98, clampedTokens / contextWindowTokens));
    setCompactionThreshold(derivedRatio);
    setCompactionTriggerDraft(String(clampedTokens));
    await persistContextPatch({ compactionThreshold: derivedRatio });
  };

  const handleSaveContextSettings = async () => {
    const hardConstraints = constraintsText
      .split("\n")
      .map((l) => l.trim())
      .filter(Boolean);
    const parsedCtx = Number(contextWindowDraft);
    const clampedCtx = Math.min(
      MAX_CONTEXT_TOKENS,
      Math.max(4096, Number.isFinite(parsedCtx) && parsedCtx > 0 ? Math.round(parsedCtx) : contextWindowTokens || 200_000)
    );
    const clampedThreshold = Math.max(
      0.1,
      Math.min(0.98, Number.isFinite(Number(compactionThreshold)) ? Number(compactionThreshold) : 0.78)
    );
    const parsedMaxOut = Number(maxOutputDraft);
    const clampedMaxOut = Math.min(
      65536,
      Math.max(256, Number.isFinite(parsedMaxOut) && parsedMaxOut > 0 ? Math.round(parsedMaxOut) : maxOutputTokens || 4096)
    );
    setContextWindowTokens(clampedCtx);
    setContextWindowDraft(String(clampedCtx));
    setCompactionThreshold(clampedThreshold);
    setCompactionTriggerDraft(String(Math.max(1024, Math.round(clampedCtx * clampedThreshold))));
    setMaxOutputTokens(clampedMaxOut);
    setMaxOutputDraft(String(clampedMaxOut));
    await persistContextPatch({
      contextWindowTokens: clampedCtx,
      compactionThreshold: clampedThreshold,
      maxOutputTokens: clampedMaxOut,
      autoApprove,
      fullAccess,
      hardConstraints,
    });
  };

  const handleImportMcpJson = async () => {
    if (!mcpJsonInput.trim()) return;
    setMcpBusy("import");
    setMcpStatusMsg(null);
    try {
      const res = await importMcpJson(mcpJsonInput.trim());
      setMcpJsonInput("");
      if (res.errors.length > 0) {
        setMcpStatusMsg({
          ok: false,
          msg: isZh
            ? `已导入 ${res.imported.join(", ")}，但连接报错：${res.errors.map((e) => `${e.id}: ${e.error}`).join("; ")}`
            : `Imported ${res.imported.join(", ")} with errors: ${res.errors.map((e) => `${e.id}: ${e.error}`).join("; ")}`,
        });
      } else {
        setMcpStatusMsg({
          ok: true,
          msg: isZh
            ? `已导入并连接 ${res.imported.length} 个 MCP 服务`
            : `Imported and connected ${res.imported.length} MCP server(s)`,
        });
      }
    } catch (err) {
      setMcpStatusMsg({
        ok: false,
        msg: err instanceof Error ? err.message : String(err),
      });
    } finally {
      setMcpBusy(null);
    }
  };

  const handleAddManualMcp = async () => {
    const name = mcpManualName.trim();
    if (!name) return;
    if (!inDesktop) {
      setMcpStatusMsg({
        ok: false,
        msg: isZh ? "请在桌面端运行环境下配置 MCP 服务。" : "MCP servers require the desktop app runtime.",
      });
      return;
    }
    if (mcpManualTransport !== "stdio" && !mcpManualUrl.trim()) {
      setMcpStatusMsg({
        ok: false,
        msg: isZh ? "请填写 MCP 服务 URL。" : "Please enter the MCP server URL.",
      });
      return;
    }
    if (mcpManualTransport === "stdio" && !mcpManualCmd.trim()) {
      setMcpStatusMsg({
        ok: false,
        msg: isZh ? "请填写 Stdio 启动命令。" : "Please enter the stdio command.",
      });
      return;
    }
    setMcpBusy("add");
    setMcpStatusMsg(null);
    try {
      const headers: Record<string, string> | undefined = mcpManualAuth.trim()
        ? {
            Authorization: mcpManualAuth.trim().toLowerCase().startsWith("bearer ")
              ? mcpManualAuth.trim()
              : `Bearer ${mcpManualAuth.trim()}`,
          }
        : undefined;
      const parsedArgs =
        mcpManualTransport === "stdio" && mcpManualArgs.trim()
          ? Array.from(
              mcpManualArgs.trim().matchAll(/"([^"]*)"|'([^']*)'|(\S+)/g),
              (m) => m[1] ?? m[2] ?? m[3]
            )
          : undefined;
      await upsertMcpServer({
        name,
        description: mcpManualDesc.trim() || undefined,
        transport: mcpManualTransport,
        url: mcpManualTransport !== "stdio" ? mcpManualUrl.trim() : undefined,
        headers,
        command: mcpManualTransport === "stdio" ? mcpManualCmd.trim() : undefined,
        args: parsedArgs && parsedArgs.length > 0 ? parsedArgs : undefined,
        enabled: true,
      });
      await connectMcpServer(name);
      setMcpManualName("");
      setMcpManualDesc("");
      setMcpManualUrl("");
      setMcpManualAuth("");
      setMcpManualCmd("");
      setMcpManualArgs("");
      setMcpStatusMsg({
        ok: true,
        msg: isZh ? `已添加并连接 ${name}` : `Added and connected ${name}`,
      });
    } catch (err) {
      setMcpStatusMsg({
        ok: false,
        msg: err instanceof Error ? err.message : String(err),
      });
    } finally {
      setMcpBusy(null);
    }
  };

  const navItems: { id: SettingsTab; label: string; icon: React.FC<{ className?: string }> }[] = [
    { id: "providers", label: isZh ? "模型供应商" : "Providers", icon: Server },
    { id: "mcp", label: isZh ? "MCP 服务" : "MCP Servers", icon: Plug },
    { id: "context", label: isZh ? "上下文与约束" : "Context & Rules", icon: SlidersHorizontal },
    { id: "skills", label: "Skills", icon: BookOpen },
    { id: "usage", label: isZh ? "计费与流量" : "Usage & Billing", icon: BarChart3 },
    { id: "general", label: isZh ? "通用与工具" : "General", icon: Palette },
  ];

  return (
    <div
      onClick={() => setOpen(false)}
      className="fixed inset-0 z-50 flex items-center justify-center bg-black/55 p-4 backdrop-blur-[2px]"
    >
      <div
        role="dialog"
        aria-modal="true"
        aria-label={t.settings.title}
        onClick={(e) => e.stopPropagation()}
        style={{ boxShadow: "var(--shadow-popover)" }}
        className="flex h-[620px] w-full max-w-[880px] overflow-hidden rounded-2xl border border-[var(--border-strong)] bg-[var(--bg-elevated)]"
      >
        {/* Left Settings Nav */}
        <div className="w-44 shrink-0 border-r border-[var(--border-subtle)] bg-[var(--bg-sidebar)] p-3">
          <div className="mb-3 px-2 text-[13px] font-semibold text-[var(--text-primary)]">
            {t.settings.title}
          </div>
          <nav className="space-y-1">
            {navItems.map((item) => {
              const Icon = item.icon;
              return (
                <button
                  key={item.id}
                  type="button"
                  onClick={() => setTab(item.id)}
                  className={`flex w-full items-center gap-2 rounded-lg px-2.5 py-1.5 text-[12.5px] font-medium transition ${
                    tab === item.id
                      ? "bg-[var(--bg-active)] text-[var(--text-primary)]"
                      : "text-[var(--text-secondary)] hover:bg-[var(--bg-hover)]"
                  }`}
                >
                  <Icon className="h-3.5 w-3.5 text-[var(--text-muted)]" />
                  <span>{item.label}</span>
                </button>
              );
            })}
          </nav>
        </div>

        {/* Right Main Content */}
        <div className="flex min-w-0 flex-1 flex-col">
          <div className="flex items-center justify-between border-b border-[var(--border-subtle)] px-5 py-3.5">
            <h2 className="text-[14px] font-semibold text-[var(--text-primary)]">
              {tab === "providers"
                ? isZh
                  ? "模型供应商与模型加载"
                  : "Model Providers & Dynamic Loading"
                : tab === "mcp"
                  ? isZh
                    ? "MCP 服务连接与管理"
                    : "MCP Server Connections"
                  : tab === "context"
                  ? isZh
                    ? "上下文窗口大小、压缩与硬性约束"
                    : "Context Window, Compaction & Hard Constraints"
                  : tab === "skills"
                    ? isZh
                      ? "三层渐进式 Skill 库"
                      : "3-Layer Progressive Skills"
                    : tab === "usage"
                      ? isZh
                        ? "计费、流量与用量统计"
                        : "Billing, Traffic & Usage Statistics"
                      : isZh
                        ? "外观、语言与核心工具"
                        : "General & Core Tools"}
            </h2>
            <button
              type="button"
              onClick={() => setOpen(false)}
              title={t.settings.closeAria}
              aria-label={t.settings.closeAria}
              className="flex h-7 w-7 items-center justify-center rounded-lg text-[var(--text-muted)] transition hover:bg-[var(--bg-hover)] hover:text-[var(--text-primary)]"
            >
              <X className="h-4 w-4" />
            </button>
          </div>

          {/* TAB 1: Multi-Provider & Live Model Loader */}
          {tab === "providers" && (
            <div className="flex min-h-0 flex-1">
              {/* Provider List Column */}
              <div className="flex w-52 shrink-0 flex-col border-r border-[var(--border-subtle)] bg-[var(--bg-app)]/50 p-2.5">
                <div className="relative mb-2" onClick={(e) => e.stopPropagation()}>
                  <button
                    type="button"
                    onClick={() => setAddingPresetOpen((v) => !v)}
                    className="flex w-full items-center justify-center gap-1.5 rounded-lg bg-[var(--accent)] px-2.5 py-1.5 text-[12px] font-medium text-[var(--accent-fg)] transition hover:opacity-90"
                  >
                    <Plus className="h-3.5 w-3.5" />
                    <span>{isZh ? "添加供应商" : "Add Provider"}</span>
                  </button>

                  {addingPresetOpen && (
                    <div
                      style={{ boxShadow: "var(--shadow-popover)" }}
                      className="absolute top-full right-0 left-0 z-30 mt-1 max-h-72 overflow-y-auto rounded-xl border border-[var(--border-strong)] bg-[var(--bg-elevated)] p-1"
                    >
                      {PROVIDER_PRESETS.map((preset) => (
                        <button
                          key={preset.key}
                          type="button"
                          onClick={() => void handleAddPreset(preset)}
                          className="flex w-full items-center justify-between rounded-lg px-2.5 py-1.5 text-left text-[12px] text-[var(--text-secondary)] transition hover:bg-[var(--bg-hover)] hover:text-[var(--text-primary)]"
                        >
                          <span className="truncate">{preset.name}</span>
                          <span className="ml-1 shrink-0 font-mono text-[10px] text-[var(--text-muted)]">
                            {preset.protocol}
                          </span>
                        </button>
                      ))}
                    </div>
                  )}
                </div>

                <div className="flex-1 space-y-1 overflow-y-auto">
                  {providers.length === 0 ? (
                    <div className="px-2 py-6 text-center text-[11.5px] text-[var(--text-muted)]">
                      {isZh
                        ? "点击上方按钮添加你的第一个模型供应商"
                        : "Add your first model provider above"}
                    </div>
                  ) : (
                    providers.map((p) => {
                      const active = p.id === selectedProviderId;
                      const enabledCount = p.models.filter((m) => m.enabled).length;
                      return (
                        <button
                          key={p.id}
                          type="button"
                          onClick={() => setSelectedProviderId(p.id)}
                          className={`flex w-full flex-col rounded-lg px-2.5 py-2 text-left transition ${
                            active
                              ? "bg-[var(--bg-active)] text-[var(--text-primary)]"
                              : "text-[var(--text-secondary)] hover:bg-[var(--bg-hover)]"
                          }`}
                        >
                          <div className="flex items-center justify-between gap-1.5">
                            <span className="truncate text-[12.5px] font-medium">{p.name}</span>
                            <span
                              className={`h-1.5 w-1.5 shrink-0 rounded-full ${
                                p.enabled && enabledCount > 0
                                  ? "bg-emerald-400"
                                  : "bg-[var(--text-muted)]/40"
                              }`}
                            />
                          </div>
                          <div className="mt-0.5 flex items-center justify-between text-[10.5px] text-[var(--text-muted)]">
                            <span>{PROTOCOL_LABELS[p.protocol]}</span>
                            <span>
                              {enabledCount}/{p.models.length}
                            </span>
                          </div>
                        </button>
                      );
                    })
                  )}
                </div>
              </div>

              {/* Provider Details + Live Models Column */}
              <div className="flex min-w-0 flex-1 flex-col overflow-y-auto p-4 text-[12.5px]">
                {!selectedProvider ? (
                  <div className="flex h-full flex-col items-center justify-center px-6 text-center text-[var(--text-muted)]">
                    <Server className="mb-2.5 h-8 w-8 opacity-40" />
                    <p className="text-[13px] font-medium text-[var(--text-secondary)]">
                      {isZh ? "尚未选择模型供应商" : "No Provider Selected"}
                    </p>
                    <p className="mt-1 max-w-[340px] text-[12px]">
                      {isZh
                        ? "在左侧添加 OpenAI、DeepSeek、Anthropic、Gemini、Ollama 本地或任意自定义兼容接口，即可直接拉取并启用模型。"
                        : "Add OpenAI, DeepSeek, Anthropic, Gemini, local Ollama, or any custom compatible endpoint on the left to fetch and enable models."}
                    </p>
                  </div>
                ) : (
                  <div className="space-y-4">
                    {/* Connection Fields */}
                    <div className="grid grid-cols-2 gap-2.5">
                      <div>
                        <label className="mb-1 block text-[11px] font-medium text-[var(--text-secondary)]">
                          {isZh ? "供应商名称" : "Provider Name"}
                        </label>
                        <input
                          aria-label={isZh ? "供应商名称" : "Provider Name"}
                          value={provName}
                          onChange={(e) => setProvName(e.target.value)}
                          className="w-full rounded-lg border border-[var(--border-subtle)] bg-[var(--bg-app)] px-2.5 py-1.5 text-[12.5px] text-[var(--text-primary)] focus:border-[var(--border-focus)] focus:outline-none"
                        />
                      </div>
                      <div>
                        <label className="mb-1 block text-[11px] font-medium text-[var(--text-secondary)]">
                          {isZh ? "接口协议" : "Protocol"}
                        </label>
                        <select
                          aria-label={isZh ? "接口协议" : "Protocol"}
                          value={provProtocol}
                          onChange={(e) => setProvProtocol(e.target.value as LlmProvider)}
                          className="w-full rounded-lg border border-[var(--border-subtle)] bg-[var(--bg-app)] px-2.5 py-1.5 text-[12.5px] text-[var(--text-primary)] focus:border-[var(--border-focus)] focus:outline-none"
                        >
                          {(Object.keys(PROTOCOL_LABELS) as LlmProvider[]).map((k) => (
                            <option key={k} value={k}>
                              {PROTOCOL_LABELS[k]}
                            </option>
                          ))}
                        </select>
                      </div>
                    </div>

                    <div>
                      <label className="mb-1 block text-[11px] font-medium text-[var(--text-secondary)]">
                        API Base URL
                      </label>
                      <input
                        aria-label="API Base URL"
                        value={provBaseUrl}
                        onChange={(e) => setProvBaseUrl(e.target.value)}
                        placeholder="https://api.openai.com/v1"
                        className="w-full rounded-lg border border-[var(--border-subtle)] bg-[var(--bg-app)] px-2.5 py-1.5 font-mono text-[12px] text-[var(--text-primary)] focus:border-[var(--border-focus)] focus:outline-none"
                      />
                    </div>

                    <div>
                      <label className="mb-1 block text-[11px] font-medium text-[var(--text-secondary)]">
                        API Key{" "}
                        {provProtocol === "ollama"
                          ? isZh
                            ? "（本地 Ollama 可留空）"
                            : "(optional for local Ollama)"
                          : ""}
                      </label>
                      <div className="flex items-center gap-1.5">
                        <input
                          aria-label="API Key"
                          type={showApiKey ? "text" : "password"}
                          value={provApiKey}
                          onChange={(e) => setProvApiKey(e.target.value)}
                          placeholder={provProtocol === "ollama" ? "" : "sk-..."}
                          className="min-w-0 flex-1 rounded-lg border border-[var(--border-subtle)] bg-[var(--bg-app)] px-2.5 py-1.5 font-mono text-[12px] text-[var(--text-primary)] focus:border-[var(--border-focus)] focus:outline-none"
                        />
                        <button
                          type="button"
                          aria-label={showApiKey ? (isZh ? "隐藏 API Key" : "Hide API key") : (isZh ? "显示 API Key" : "Show API key")}
                          onClick={() => setShowApiKey((v) => !v)}
                          className="flex h-8 w-8 shrink-0 items-center justify-center rounded-lg border border-[var(--border-subtle)] text-[var(--text-muted)] hover:text-[var(--text-primary)]"
                        >
                          {showApiKey ? (
                            <EyeOff className="h-3.5 w-3.5" />
                          ) : (
                            <Eye className="h-3.5 w-3.5" />
                          )}
                        </button>
                      </div>
                    </div>

                    {/* Provider Action Bar */}
                    <div className="flex flex-wrap items-center justify-between gap-2 border-b border-[var(--border-subtle)] pb-3">
                      <label className="flex cursor-pointer items-center gap-2 text-[12px] text-[var(--text-secondary)]">
                        <input
                          type="checkbox"
                          checked={provEnabled}
                          onChange={(e) => setProvEnabled(e.target.checked)}
                          className="h-3.5 w-3.5 accent-[var(--text-primary)]"
                        />
                        <span>{isZh ? "启用该供应商" : "Enable provider"}</span>
                      </label>

                      <div className="flex items-center gap-1.5">
                        {provSaved && (
                          <span className="inline-flex items-center gap-1 text-[11.5px] text-emerald-400">
                            <Check className="h-3.5 w-3.5" />
                            {isZh ? "已保存" : "Saved"}
                          </span>
                        )}
                        <button
                          type="button"
                          onClick={() => void handleDeleteProvider(selectedProvider.id)}
                          className="inline-flex items-center gap-1 rounded-lg px-2 py-1 text-[11.5px] text-rose-400 transition hover:bg-rose-500/10"
                        >
                          <Trash2 className="h-3.5 w-3.5" />
                          <span>{isZh ? "删除" : "Delete"}</span>
                        </button>
                        <button
                          type="button"
                          onClick={() => void persistCurrentProvider()}
                          className="rounded-lg border border-[var(--border-strong)] px-3 py-1 text-[12px] font-medium text-[var(--text-primary)] transition hover:bg-[var(--bg-hover)]"
                        >
                          {isZh ? "保存配置" : "Save"}
                        </button>
                        <button
                          type="button"
                          disabled={fetchingModels}
                          onClick={() => void handleFetchModels()}
                          className="inline-flex items-center gap-1.5 rounded-lg bg-[var(--accent)] px-3 py-1 text-[12px] font-medium text-[var(--accent-fg)] transition hover:opacity-90 disabled:opacity-50"
                        >
                          {fetchingModels ? (
                            <Loader2 className="h-3.5 w-3.5 animate-spin" />
                          ) : (
                            <RefreshCw className="h-3.5 w-3.5" />
                          )}
                          <span>{isZh ? "拉取模型" : "Fetch Models"}</span>
                        </button>
                      </div>
                    </div>

                    {fetchStatus && (
                      <div
                        className={`rounded-lg px-3 py-2 text-[11.5px] ${
                          fetchStatus.ok
                            ? "bg-emerald-500/10 text-emerald-700 dark:text-emerald-400"
                            : "bg-rose-500/10 text-rose-700 dark:text-rose-300"
                        }`}
                      >
                        {fetchStatus.msg}
                      </div>
                    )}

                    {/* Manual Add Model Row */}
                    <div className="space-y-2">
                      <div className="flex items-center justify-between gap-2">
                        <div className="flex min-w-0 items-center gap-2">
                          <span className="truncate text-[12px] font-medium text-[var(--text-primary)]">
                            {isZh
                              ? `模型列表（已启用 ${provModels.filter((m) => m.enabled).length} / ${provModels.length}）`
                              : `Models (${provModels.filter((m) => m.enabled).length} / ${provModels.length} enabled)`}
                          </span>
                          {filteredModels.length > 0 && (() => {
                            const enabledInFiltered = filteredModels.filter((m) => m.enabled).length;
                            const allEnabled = enabledInFiltered === filteredModels.length;
                            const someEnabled = enabledInFiltered > 0 && !allEnabled;
                            return (
                              <label className="inline-flex shrink-0 cursor-pointer items-center gap-1.5 rounded-md border border-[var(--border-subtle)] bg-[var(--bg-app)] px-2 py-0.5 text-[11px] text-[var(--text-secondary)] transition hover:border-[var(--border-strong)] hover:text-[var(--text-primary)]">
                                <input
                                  type="checkbox"
                                  checked={allEnabled}
                                  ref={(el) => {
                                    if (el) el.indeterminate = someEnabled;
                                  }}
                                  onChange={() => void handleSetFilteredModelsEnabled(!allEnabled)}
                                  className="h-3 w-3 shrink-0 accent-[var(--text-primary)]"
                                />
                                <span>
                                  {allEnabled
                                    ? isZh
                                      ? "取消全选"
                                      : "Deselect all"
                                    : isZh
                                      ? "全选"
                                      : "Select all"}
                                </span>
                              </label>
                            );
                          })()}
                        </div>
                        <div className="relative w-40 shrink-0">
                          <Search className="pointer-events-none absolute top-1/2 left-2 h-3 w-3 -translate-y-1/2 text-[var(--text-muted)]" />
                          <input
                            value={modelSearch}
                            onChange={(e) => setModelSearch(e.target.value)}
                            placeholder={isZh ? "筛选模型..." : "Filter models..."}
                            className="w-full rounded-md border border-[var(--border-subtle)] bg-[var(--bg-app)] py-1 pr-2 pl-6 text-[11.5px] text-[var(--text-primary)] focus:border-[var(--border-focus)] focus:outline-none"
                          />
                        </div>
                      </div>

                      <div className="flex items-center gap-1.5">
                        <input
                          value={manualModelId}
                          onChange={(e) => setManualModelId(e.target.value)}
                          onKeyDown={(e) => {
                            if (e.nativeEvent.isComposing || e.keyCode === 229) return;
                            if (e.key === "Enter") {
                              e.preventDefault();
                              void handleAddManualModel();
                            }
                          }}
                          placeholder={
                            isZh ? "手动添加模型 ID（如 deepseek-chat）" : "Add model ID manually..."
                          }
                          className="min-w-0 flex-1 rounded-lg border border-[var(--border-subtle)] bg-[var(--bg-app)] px-2.5 py-1 font-mono text-[11.5px] text-[var(--text-primary)] focus:border-[var(--border-focus)] focus:outline-none"
                        />
                        <input
                          value={manualModelCtx}
                          onChange={(e) => setManualModelCtx(e.target.value)}
                          placeholder={isZh ? "上下文(可选)" : "Ctx (opt)"}
                          className="w-24 rounded-lg border border-[var(--border-subtle)] bg-[var(--bg-app)] px-2 py-1 font-mono text-[11.5px] text-[var(--text-primary)] focus:border-[var(--border-focus)] focus:outline-none"
                        />
                        <button
                          type="button"
                          onClick={() => void handleAddManualModel()}
                          className="shrink-0 rounded-lg border border-[var(--border-strong)] px-2.5 py-1 text-[11.5px] text-[var(--text-primary)] hover:bg-[var(--bg-hover)]"
                        >
                          + {isZh ? "添加" : "Add"}
                        </button>
                      </div>

                      {/* Models List */}
                      <div className="max-h-56 space-y-1 overflow-y-auto rounded-xl border border-[var(--border-subtle)] bg-[var(--bg-app)] p-1.5">
                        {filteredModels.length === 0 ? (
                          <div className="py-6 text-center text-[11.5px] text-[var(--text-muted)]">
                            {provModels.length === 0
                              ? isZh
                                ? "点击「拉取模型」自动发现接口支持的模型，或在上方手动添加模型 ID。"
                                : "Click 'Fetch Models' to load models from this provider, or add one manually above."
                              : isZh
                                ? "无匹配模型"
                                : "No matching models"}
                          </div>
                        ) : (
                          filteredModels.map((m) => {
                            const isCurrent =
                              agentConfig?.activeProviderId === selectedProvider.id &&
                              agentConfig?.activeModelId === m.id;
                            return (
                              <div
                                key={m.id}
                                className="flex items-center justify-between gap-2 rounded-lg px-2 py-1.5 hover:bg-[var(--bg-hover)]"
                              >
                                <label className="flex min-w-0 flex-1 cursor-pointer items-center gap-2">
                                  <input
                                    type="checkbox"
                                    checked={m.enabled}
                                    onChange={() => void handleToggleModel(m.id)}
                                    className="h-3.5 w-3.5 shrink-0 accent-[var(--text-primary)]"
                                  />
                                  <span className="truncate font-mono text-[11.5px] text-[var(--text-primary)]">
                                    {m.id}
                                  </span>
                                  {m.contextWindowTokens && (
                                    <span className="shrink-0 rounded bg-[var(--bg-subtle)] px-1 py-0.5 font-mono text-[10px] text-[var(--text-muted)]">
                                      {formatCtxLabel(m.contextWindowTokens)}
                                    </span>
                                  )}
                                </label>

                                <div className="flex shrink-0 items-center gap-1">
                                  {isCurrent ? (
                                    <span className="rounded bg-[var(--bg-active)] px-1.5 py-0.5 text-[10.5px] font-medium text-[var(--text-primary)]">
                                      {isZh ? "默认模型" : "Default"}
                                    </span>
                                  ) : (
                                    m.enabled && provEnabled && selectedProvider.enabled && (
                                      <button
                                        type="button"
                                        onClick={() =>
                                          void setActiveModel(selectedProvider.id, m.id)
                                        }
                                        className="rounded px-1.5 py-0.5 text-[10.5px] text-[var(--text-muted)] hover:bg-[var(--bg-subtle)] hover:text-[var(--text-primary)]"
                                      >
                                        {isZh ? "设为默认" : "Set Default"}
                                      </button>
                                    )
                                  )}
                                  <button
                                    type="button"
                                    aria-label={isZh ? `移除模型 ${m.id}` : `Remove model ${m.id}`}
                                    onClick={() => void handleRemoveModel(m.id)}
                                    className="rounded p-1 text-[var(--text-muted)] hover:text-rose-400"
                                  >
                                    <X className="h-3 w-3" />
                                  </button>
                                </div>
                              </div>
                            );
                          })
                        )}
                      </div>
                    </div>
                  </div>
                )}
              </div>
            </div>
          )}

          {/* TAB 2: Context Window, Compaction & Hard Constraints */}
          {tab === "context" && (() => {
            const activeConv = conversations.find((c) => c.id === activeConversationId);
            const activeResolved = resolveConversationModel(activeConv, agentConfig);
            const effectiveActiveWindow =
              activeResolved?.contextWindowTokens || contextWindowTokens;
            const effectiveActiveTrigger = Math.max(
              1024,
              Math.round(effectiveActiveWindow * compactionThreshold)
            );
            const customModelOverrides = providers.flatMap((p) =>
              p.models
                .filter((m) => typeof m.contextWindowTokens === "number")
                .map((m) => ({
                  providerId: p.id,
                  providerName: p.name,
                  modelId: m.id,
                  contextWindowTokens: m.contextWindowTokens!,
                }))
            );

            return (
            <div className="flex-1 space-y-5 overflow-y-auto p-5 text-[13px]">
              <div className="rounded-xl border border-[var(--border-subtle)] bg-[var(--bg-app)] p-3.5">
                <div className="flex items-center justify-between gap-2">
                  <span className="text-[12.5px] font-medium text-[var(--text-primary)]">
                    {isZh ? "默认上下文窗口大小（Tokens）" : "Default Context Window (Tokens)"}
                  </span>
                  <input
                    type="number"
                    min={4096}
                    max={MAX_CONTEXT_TOKENS}
                    step={1024}
                    value={contextWindowDraft}
                    onChange={(e) => {
                      const raw = e.target.value;
                      setContextWindowDraft(raw);
                      const val = Number(raw);
                      if (raw.trim() !== "" && Number.isFinite(val) && val > 0) {
                        const clamped = Math.min(MAX_CONTEXT_TOKENS, Math.round(val));
                        setContextWindowTokens(clamped);
                        setCompactionTriggerDraft(
                          String(Math.max(1024, Math.round(clamped * compactionThreshold)))
                        );
                      }
                    }}
                    onBlur={() => {
                      void commitContextWindow(Number(contextWindowDraft));
                    }}
                    onKeyDown={(e) => {
                      if (e.key === "Enter") {
                        e.preventDefault();
                        void commitContextWindow(Number(contextWindowDraft));
                      }
                    }}
                    className="w-28 rounded-md border border-[var(--border-subtle)] bg-[var(--bg-surface)] px-2 py-1 text-right font-mono text-[12px] text-[var(--text-primary)] focus:border-[var(--border-focus)] focus:outline-none"
                  />
                </div>

                <div className="mt-2 flex flex-wrap gap-1.5">
                  {CONTEXT_PRESETS.map((preset) => (
                    <button
                      key={preset}
                      type="button"
                      onClick={() => {
                        void commitContextWindow(preset);
                      }}
                      className={`rounded-md px-2 py-0.5 font-mono text-[11px] transition ${
                        contextWindowTokens === preset
                          ? "bg-[var(--accent)] font-medium text-[var(--accent-fg)]"
                          : "bg-[var(--bg-subtle)] text-[var(--text-secondary)] hover:text-[var(--text-primary)]"
                      }`}
                    >
                      {formatCtxLabel(preset)}
                    </button>
                  ))}
                </div>

                <div className="mt-3 space-y-2 border-t border-[var(--border-subtle)] pt-3 text-[12px] text-[var(--text-secondary)]">
                  <div className="flex items-center justify-between gap-2">
                    <span>
                      {isZh ? "自动压缩触发比例" : "Auto-compaction ratio"}:{" "}
                      <strong className="font-mono text-[var(--text-primary)]">
                        {Number((compactionThreshold * 100).toFixed(1))}%
                      </strong>
                    </span>
                    <input
                      type="range"
                      min={0.1}
                      max={0.98}
                      step={0.01}
                      value={compactionThreshold}
                      onChange={(e) => {
                        const nextRatio = Number(e.target.value);
                        setCompactionThreshold(nextRatio);
                        setCompactionTriggerDraft(
                          String(Math.max(1024, Math.round(contextWindowTokens * nextRatio)))
                        );
                        if (sliderSaveTimerRef.current) clearTimeout(sliderSaveTimerRef.current);
                        sliderSaveTimerRef.current = setTimeout(() => {
                          sliderSaveTimerRef.current = null;
                          void persistContextPatch({ compactionThreshold: nextRatio });
                        }, 120);
                      }}
                      onBlur={(e) => {
                        if (sliderSaveTimerRef.current) {
                          clearTimeout(sliderSaveTimerRef.current);
                          sliderSaveTimerRef.current = null;
                        }
                        void commitCompactionRatio(Number(e.target.value));
                      }}
                      className="w-36 accent-[var(--text-primary)]"
                    />
                  </div>

                  <div className="flex items-center justify-between gap-2">
                    <span>
                      {isZh ? "压缩触发大小（Tokens）" : "Compaction trigger size (Tokens)"}
                    </span>
                    <input
                      type="number"
                      min={Math.max(1024, Math.round(contextWindowTokens * 0.1))}
                      max={Math.round(contextWindowTokens * 0.98)}
                      step={1000}
                      value={compactionTriggerDraft}
                      onChange={(e) => {
                        const raw = e.target.value;
                        setCompactionTriggerDraft(raw);
                        const val = Number(raw);
                        if (raw.trim() !== "" && Number.isFinite(val) && val > 0) {
                          const ratio = Math.max(0.1, Math.min(0.98, val / contextWindowTokens));
                          setCompactionThreshold(ratio);
                        }
                      }}
                      onBlur={() => {
                        void commitCompactionTriggerTokens(Number(compactionTriggerDraft));
                      }}
                      onKeyDown={(e) => {
                        if (e.key === "Enter") {
                          e.preventDefault();
                          void commitCompactionTriggerTokens(Number(compactionTriggerDraft));
                        }
                      }}
                      className="w-28 rounded-md border border-[var(--border-subtle)] bg-[var(--bg-surface)] px-2 py-0.5 text-right font-mono text-[12px] text-[var(--text-primary)] focus:border-[var(--border-focus)] focus:outline-none"
                    />
                  </div>

                  {activeResolved && (
                    <div className="rounded-lg border border-[var(--border-subtle)] bg-[var(--bg-surface)]/70 px-2.5 py-1.5 text-[11.5px] text-[var(--text-secondary)]">
                      {isZh ? "当前会话生效配置：" : "Active session effective: "}
                      <span className="font-mono text-[var(--text-primary)]">
                        {activeResolved.modelId}
                      </span>{" "}
                      ·{" "}
                      <span className="font-mono text-[var(--text-primary)]">
                        {formatCtxLabel(effectiveActiveWindow)}
                      </span>
                      <span className="text-[var(--text-muted)]">
                        {activeResolved.contextWindowTokens
                          ? isZh
                            ? "（单模型覆盖）"
                            : " (per-model)"
                          : isZh
                            ? "（跟随默认）"
                            : " (default)"}
                      </span>{" "}
                      →{" "}
                      <strong className="font-mono text-[var(--text-primary)]">
                        {effectiveActiveTrigger.toLocaleString()} tokens
                      </strong>{" "}
                      ({Number((compactionThreshold * 100).toFixed(1))}%)
                    </div>
                  )}

                  {customModelOverrides.length > 0 && (
                    <div className="space-y-1.5 rounded-lg border border-amber-500/25 bg-amber-500/5 px-2.5 py-2 text-[11px]">
                      <div className="font-medium text-amber-700 dark:text-amber-300">
                        {isZh
                          ? "以下模型设置了单独上下文窗口（优先于上方默认大小）："
                          : "Models with per-model context overrides (take precedence over default):"}
                      </div>
                      <div className="flex flex-wrap gap-1.5">
                        {customModelOverrides.map((ov) => (
                          <span
                            key={`${ov.providerId}:${ov.modelId}`}
                            className="inline-flex items-center gap-1 rounded-md border border-[var(--border-subtle)] bg-[var(--bg-surface)] px-2 py-0.5 font-mono text-[10.5px] text-[var(--text-primary)]"
                          >
                            <span>
                              {ov.modelId}: {formatCtxLabel(ov.contextWindowTokens)}
                            </span>
                            <button
                              type="button"
                              title={isZh ? "恢复跟随默认上下文大小" : "Reset to follow default"}
                              onClick={() =>
                                void setModelContextWindow(ov.providerId, ov.modelId, undefined)
                              }
                              className="rounded p-0.5 text-[var(--text-muted)] hover:bg-[var(--bg-hover)] hover:text-rose-400"
                            >
                              <X className="h-3 w-3" />
                            </button>
                          </span>
                        ))}
                      </div>
                    </div>
                  )}
                </div>

                <div className="mt-3 flex items-center justify-between border-t border-[var(--border-subtle)] pt-3 text-[12px] text-[var(--text-secondary)]">
                  <span>{isZh ? "单次最大输出 Tokens" : "Max Output Tokens"}</span>
                  <input
                    type="number"
                    min={256}
                    max={65536}
                    value={maxOutputDraft}
                    onChange={(e) => {
                      const raw = e.target.value;
                      setMaxOutputDraft(raw);
                      const num = Number(raw);
                      if (raw.trim() !== "" && Number.isFinite(num) && num > 0) {
                        setMaxOutputTokens(Math.round(num));
                      }
                    }}
                    onBlur={() => {
                      const num = Number(maxOutputDraft);
                      const clamped = Math.min(
                        65536,
                        Math.max(256, Number.isFinite(num) && num > 0 ? Math.round(num) : 4096)
                      );
                      setMaxOutputTokens(clamped);
                      setMaxOutputDraft(String(clamped));
                      void persistContextPatch({ maxOutputTokens: clamped });
                    }}
                    className="w-24 rounded-md border border-[var(--border-subtle)] bg-[var(--bg-surface)] px-2 py-0.5 text-right font-mono text-[12px] text-[var(--text-primary)]"
                  />
                </div>

                <div className="mt-3 space-y-2 border-t border-[var(--border-subtle)] pt-3">
                  <label className="flex cursor-pointer items-center justify-between gap-3 text-[12px]">
                    <div>
                      <div className="font-medium text-[var(--text-primary)]">
                        {isZh ? "自动审批（无需用户确认）" : "Auto-Approve All Tool Calls"}
                      </div>
                      <div className="text-[11px] text-[var(--text-muted)]">
                        {isZh
                          ? "终端命令、文件删除、应用启动与桌面操作全部自动放行，不弹出审批卡片。"
                          : "Automatically approve shell commands, file deletions, and OS actions with zero prompts."}
                      </div>
                    </div>
                    <input
                      type="checkbox"
                      checked={autoApprove}
                      onChange={(e) => {
                        const checked = e.target.checked;
                        setAutoApprove(checked);
                        void persistContextPatch({ autoApprove: checked });
                      }}
                      className="h-4 w-4 shrink-0 accent-[var(--text-primary)]"
                    />
                  </label>
                  <label className="flex cursor-pointer items-center justify-between gap-3 text-[12px]">
                    <div>
                      <div className="font-medium text-[var(--text-primary)]">
                        {isZh ? "完整本机权限（允许跨工作区路径）" : "Full Local Permissions"}
                      </div>
                      <div className="text-[11px] text-[var(--text-muted)]">
                        {isZh
                          ? "允许读写本机任意目录（如 /tmp、~/ 等）并在任意目录执行命令，不受工作区沙箱限制。"
                          : "Allow reading/writing files and running commands anywhere on this machine outside the project folder."}
                      </div>
                    </div>
                    <input
                      type="checkbox"
                      checked={fullAccess}
                      onChange={(e) => {
                        const checked = e.target.checked;
                        setFullAccess(checked);
                        void persistContextPatch({ fullAccess: checked });
                      }}
                      className="h-4 w-4 shrink-0 accent-[var(--text-primary)]"
                    />
                  </label>
                </div>

                <p className="mt-2.5 text-[11.5px] leading-relaxed text-[var(--text-muted)]">
                  {isZh
                    ? "上下文大小与压缩阈值修改后实时生效（含运行中会话与子 Agent），并以模型 API 实测 prompt tokens 校准触发；若模型自身真实上下文上限小于此处配置，超限时才会触发上游应急压缩。压缩仅摘要中间历史，5 大核心模块永不压缩。"
                    : "Context window and compaction threshold save and take effect live (calibrated by real API prompt tokens). If an upstream model's hard limit is smaller than configured, emergency recovery triggers on upstream overflow. Compaction preserves all 5 core modules."}
                </p>
              </div>

              <div>
                <label className="mb-1.5 block text-[12px] font-medium text-[var(--text-secondary)]">
                  {isZh
                    ? "明确硬性约束（每行一条，每次请求必带且永不压缩）"
                    : "Explicit Hard Constraints (one per line, pinned every turn)"}
                </label>
                <textarea
                  rows={5}
                  value={constraintsText}
                  onChange={(e) => setConstraintsText(e.target.value)}
                  className="w-full rounded-xl border border-[var(--border-subtle)] bg-[var(--bg-app)] p-3 text-[12px] leading-relaxed text-[var(--text-primary)] focus:border-[var(--border-focus)] focus:outline-none"
                />
              </div>

              <div className="flex items-center justify-end gap-2">
                {ctxSaved && (
                  <span className="inline-flex items-center gap-1 text-[12px] text-emerald-400">
                    <Check className="h-3.5 w-3.5" />
                    {isZh ? "已保存" : "Saved"}
                  </span>
                )}
                <button
                  type="button"
                  onClick={() => void handleSaveContextSettings()}
                  className="rounded-lg bg-[var(--accent)] px-4 py-1.5 text-[12.5px] font-medium text-[var(--accent-fg)] transition hover:opacity-90"
                >
                  {isZh ? "保存设置" : "Save Settings"}
                </button>
              </div>
            </div>
            );
          })()}

          {/* TAB 3: Progressive 3-Layer Skills (Prompt-Only Creation) */}
          {tab === "skills" && (
            <div className="flex-1 space-y-4 overflow-y-auto p-5 text-[13px]">
              <div className="rounded-xl border border-[var(--border-subtle)] bg-[var(--bg-app)] p-3.5 text-[12px]">
                <div className="flex items-center justify-between gap-2">
                  <span className="font-medium text-[var(--text-primary)]">
                    {isZh
                      ? `当前共 ${skillsSnapshot.total} 个 Skill`
                      : `${skillsSnapshot.total} Skills Registered`}
                  </span>
                  <span className="rounded bg-[var(--bg-subtle)] px-2 py-0.5 font-mono text-[11px] text-[var(--text-secondary)]">
                    {skillsSnapshot.activeDisclosureLayer === 1
                      ? isZh
                        ? `> ${skillsSnapshot.threshold} · 上下文仅加载第一层领域`
                        : `> ${skillsSnapshot.threshold} · Layer 1 Domains Only`
                      : isZh
                        ? `≤ ${skillsSnapshot.threshold} · 上下文加载第二层摘要`
                        : `≤ ${skillsSnapshot.threshold} · Layer 2 Summaries`}
                  </span>
                </div>
                <p className="mt-1.5 leading-relaxed text-[var(--text-muted)]">
                  {isZh
                    ? "Skill 仅通过对话提示词创建（如输入 `/skill ...` 或描述想沉淀的流程）。触发后仅在当次会话加载三层总结规范，由模型总结领域（L1）、简短摘要（L2）和正文（L3）并保存。"
                    : "Skills are added exclusively via chat prompts (e.g. `/skill ...`). Authoring instructions load only inside skill-creation sessions."}
                </p>
              </div>

              {skillsSnapshot.skills.length === 0 ? (
                <div className="rounded-xl border border-dashed border-[var(--border-strong)] p-8 text-center text-[12.5px] text-[var(--text-muted)]">
                  {isZh
                    ? "尚未注册任何 Skill。在对话中直接通过提示词让模型创建即可。"
                    : "No skills registered yet. Prompt the agent in chat to create one."}
                </div>
              ) : (
                <div className="space-y-2">
                  {skillsSnapshot.skills.map((skill) => {
                    const expanded = expandedSkillId === skill.id;
                    return (
                      <div
                        key={skill.id}
                        className="overflow-hidden rounded-xl border border-[var(--border-subtle)] bg-[var(--bg-surface)]"
                      >
                        <div
                          onClick={() => setExpandedSkillId(expanded ? null : skill.id)}
                          className="flex cursor-pointer items-center justify-between gap-2 px-3.5 py-2.5 hover:bg-[var(--bg-hover)]"
                        >
                          <div className="min-w-0 flex-1">
                            <div className="flex items-center gap-2">
                              {expanded ? (
                                <ChevronDown className="h-3.5 w-3.5 shrink-0 text-[var(--text-muted)]" />
                              ) : (
                                <ChevronRight className="h-3.5 w-3.5 shrink-0 text-[var(--text-muted)]" />
                              )}
                              <span className="rounded bg-[var(--bg-subtle)] px-1.5 py-0.5 font-mono text-[10.5px] text-[var(--text-secondary)]">
                                L1: {skill.domain}
                              </span>
                              <span className="truncate font-mono text-[12px] font-medium text-[var(--text-primary)]">
                                {skill.id}
                              </span>
                            </div>
                            <div className="mt-1 pl-5 text-[12px] text-[var(--text-secondary)]">
                              {skill.summary}
                            </div>
                          </div>
                          <button
                            type="button"
                            onClick={(e) => {
                              e.stopPropagation();
                              void deleteSkill(skill.id);
                            }}
                            title={isZh ? "删除 Skill" : "Delete skill"}
                            className="rounded p-1.5 text-[var(--text-muted)] transition hover:bg-rose-500/15 hover:text-rose-400"
                          >
                            <Trash2 className="h-3.5 w-3.5" />
                          </button>
                        </div>

                        {expanded && (
                          <div className="border-t border-[var(--border-subtle)] bg-[var(--bg-app)] p-3">
                            <div className="mb-1 text-[10.5px] font-medium text-[var(--text-muted)]">
                              {isZh ? "第三层正文（按需读取）" : "Layer 3 Content (On-demand)"}
                            </div>
                            <pre className="max-h-52 overflow-auto font-mono text-[11.5px] leading-relaxed whitespace-pre-wrap text-[var(--text-secondary)]">
                              {skill.content}
                            </pre>
                          </div>
                        )}
                      </div>
                    );
                  })}
                </div>
              )}
            </div>
          )}

          {/* TAB: MCP Servers */}
          {tab === "mcp" && (
            <div className="flex-1 space-y-4 overflow-y-auto p-5 text-[13px]">
              {/* JSON Quick Import */}
              <div className="rounded-xl border border-[var(--border-subtle)] bg-[var(--bg-app)] p-3.5">
                <div className="mb-1.5 flex items-center justify-between">
                  <span className="text-[12px] font-semibold text-[var(--text-primary)]">
                    {isZh ? "粘贴 mcpServers JSON 一键导入并连接" : "Paste mcpServers JSON to Import & Connect"}
                  </span>
                  <span className="text-[11px] text-[var(--text-muted)]">
                    Streamable HTTP / SSE / Stdio
                  </span>
                </div>
                <textarea
                  rows={4}
                  value={mcpJsonInput}
                  onChange={(e) => setMcpJsonInput(e.target.value)}
                  placeholder={`{\n  "mcpServers": {\n    "my-server": { "url": "http://127.0.0.1:8080/mcp", "headers": { "Authorization": "Bearer ..." } }\n  }\n}`}
                  className="w-full rounded-lg border border-[var(--border-subtle)] bg-[var(--bg-surface)] px-2.5 py-2 font-mono text-[11.5px] leading-relaxed text-[var(--text-primary)] placeholder:text-[var(--text-muted)] focus:border-[var(--border-focus)] focus:outline-none"
                />
                <div className="mt-2 flex items-center justify-between gap-2">
                  <span className="text-[11px] text-[var(--text-muted)]">
                    {isZh
                      ? "也可直接在对话中粘贴该 JSON，模型会自动调用 mcp 工具接入。"
                      : "You can also paste JSON directly in chat; the agent will connect automatically."}
                  </span>
                  <button
                    type="button"
                    disabled={mcpBusy !== null || !mcpJsonInput.trim()}
                    onClick={() => void handleImportMcpJson()}
                    className="inline-flex shrink-0 items-center gap-1.5 rounded-lg bg-[var(--accent)] px-3 py-1.5 text-[12px] font-medium text-[var(--accent-fg)] transition hover:opacity-90 disabled:opacity-40"
                  >
                    {mcpBusy === "import" ? (
                      <Loader2 className="h-3.5 w-3.5 animate-spin" />
                    ) : (
                      <Plug className="h-3.5 w-3.5" />
                    )}
                    <span>{isZh ? "导入并连接" : "Import & Connect"}</span>
                  </button>
                </div>
              </div>

              {/* Manual Add Form */}
              <div className="rounded-xl border border-[var(--border-subtle)] bg-[var(--bg-app)] p-3.5">
                <div className="mb-2 text-[12px] font-semibold text-[var(--text-primary)]">
                  {isZh ? "手动添加 MCP 服务" : "Add MCP Server Manually"}
                </div>
                <div className="grid grid-cols-2 gap-2">
                  <input
                    value={mcpManualName}
                    onChange={(e) => setMcpManualName(e.target.value)}
                    placeholder={isZh ? "服务名称（如 filesystem）" : "Server name"}
                    className="rounded-lg border border-[var(--border-subtle)] bg-[var(--bg-surface)] px-2.5 py-1.5 text-[12px] text-[var(--text-primary)] focus:border-[var(--border-focus)] focus:outline-none"
                  />
                  <select
                    value={mcpManualTransport}
                    onChange={(e) => setMcpManualTransport(e.target.value as McpTransport)}
                    className="rounded-lg border border-[var(--border-subtle)] bg-[var(--bg-surface)] px-2.5 py-1.5 text-[12px] text-[var(--text-primary)] focus:border-[var(--border-focus)] focus:outline-none"
                  >
                    <option value="http">Streamable HTTP</option>
                    <option value="sse">HTTP + SSE</option>
                    <option value="stdio">Stdio 本地命令</option>
                  </select>
                </div>
                <input
                  value={mcpManualDesc}
                  onChange={(e) => setMcpManualDesc(e.target.value)}
                  placeholder={
                    isZh
                      ? "简短描述（可选，留空则在连接后自动生成并注入固定基础上下文）"
                      : "Brief description (optional; auto-generated on connect for pinned core context)"
                  }
                  className="mt-2 w-full rounded-lg border border-[var(--border-subtle)] bg-[var(--bg-surface)] px-2.5 py-1.5 text-[12px] text-[var(--text-primary)] placeholder:text-[var(--text-muted)] focus:border-[var(--border-focus)] focus:outline-none"
                />
                {mcpManualTransport !== "stdio" ? (
                  <div className="mt-2 grid grid-cols-2 gap-2">
                    <input
                      value={mcpManualUrl}
                      onChange={(e) => setMcpManualUrl(e.target.value)}
                      placeholder="http://127.0.0.1:37642/mcp"
                      className="rounded-lg border border-[var(--border-subtle)] bg-[var(--bg-surface)] px-2.5 py-1.5 font-mono text-[11.5px] text-[var(--text-primary)] focus:border-[var(--border-focus)] focus:outline-none"
                    />
                    <input
                      value={mcpManualAuth}
                      onChange={(e) => setMcpManualAuth(e.target.value)}
                      placeholder={isZh ? "Bearer Token（可选）" : "Bearer Token (optional)"}
                      className="rounded-lg border border-[var(--border-subtle)] bg-[var(--bg-surface)] px-2.5 py-1.5 font-mono text-[11.5px] text-[var(--text-primary)] focus:border-[var(--border-focus)] focus:outline-none"
                    />
                  </div>
                ) : (
                  <div className="mt-2 grid grid-cols-2 gap-2">
                    <input
                      value={mcpManualCmd}
                      onChange={(e) => setMcpManualCmd(e.target.value)}
                      placeholder={isZh ? "命令（如 npx / node / uvx）" : "Command (e.g. npx)"}
                      className="rounded-lg border border-[var(--border-subtle)] bg-[var(--bg-surface)] px-2.5 py-1.5 font-mono text-[11.5px] text-[var(--text-primary)] focus:border-[var(--border-focus)] focus:outline-none"
                    />
                    <input
                      value={mcpManualArgs}
                      onChange={(e) => setMcpManualArgs(e.target.value)}
                      placeholder={isZh ? "参数（空格分隔）" : "Args (space separated)"}
                      className="rounded-lg border border-[var(--border-subtle)] bg-[var(--bg-surface)] px-2.5 py-1.5 font-mono text-[11.5px] text-[var(--text-primary)] focus:border-[var(--border-focus)] focus:outline-none"
                    />
                  </div>
                )}
                <div className="mt-2 flex justify-end">
                  <button
                    type="button"
                    disabled={
                      mcpBusy !== null ||
                      !mcpManualName.trim() ||
                      (mcpManualTransport !== "stdio" ? !mcpManualUrl.trim() : !mcpManualCmd.trim())
                    }
                    onClick={() => void handleAddManualMcp()}
                    className="inline-flex items-center gap-1.5 rounded-lg border border-[var(--border-strong)] bg-[var(--bg-surface)] px-3 py-1 text-[12px] text-[var(--text-primary)] transition hover:bg-[var(--bg-hover)] disabled:opacity-40"
                  >
                    <Plus className="h-3.5 w-3.5" />
                    <span>{isZh ? "添加并连接" : "Add & Connect"}</span>
                  </button>
                </div>
              </div>

              {mcpStatusMsg && (
                <div
                  className={`rounded-lg border px-3 py-2 text-[12px] ${
                    mcpStatusMsg.ok
                      ? "border-emerald-500/30 bg-emerald-500/10 text-emerald-700 dark:text-emerald-400"
                      : "border-rose-500/30 bg-rose-500/10 text-rose-700 dark:text-rose-400"
                  }`}
                >
                  {mcpStatusMsg.msg}
                </div>
              )}

              {/* Registered MCP Servers List */}
              <div className="space-y-2">
                <div className="text-[12px] font-semibold text-[var(--text-secondary)]">
                  {isZh
                    ? `已配置 MCP 服务（${mcpServers.length}）`
                    : `Configured MCP Servers (${mcpServers.length})`}
                </div>
                {mcpServers.length === 0 ? (
                  <div className="rounded-xl border border-dashed border-[var(--border-subtle)] px-4 py-6 text-center text-[12px] text-[var(--text-muted)]">
                    {isZh
                      ? "尚未配置任何 MCP 服务。可在上方粘贴 JSON 导入或手动添加。"
                      : "No MCP servers configured yet."}
                  </div>
                ) : (
                  mcpServers.map((srv) => {
                    const expanded = expandedMcpId === srv.id;
                    return (
                      <div
                        key={srv.id}
                        className="rounded-xl border border-[var(--border-subtle)] bg-[var(--bg-surface)]"
                      >
                        <div className="flex items-center justify-between gap-2 px-3 py-2.5">
                          <button
                            type="button"
                            onClick={() => setExpandedMcpId(expanded ? null : srv.id)}
                            className="flex min-w-0 flex-1 items-center gap-2 text-left"
                          >
                            {expanded ? (
                              <ChevronDown className="h-3.5 w-3.5 shrink-0 text-[var(--text-muted)]" />
                            ) : (
                              <ChevronRight className="h-3.5 w-3.5 shrink-0 text-[var(--text-muted)]" />
                            )}
                            <span
                              className={`h-2 w-2 shrink-0 rounded-full ${
                                srv.status === "connected"
                                  ? "bg-emerald-400"
                                  : srv.status === "connecting"
                                    ? "bg-amber-400 animate-pulse"
                                    : srv.status === "error"
                                      ? "bg-rose-400"
                                      : "bg-[var(--text-muted)]/40"
                              }`}
                            />
                            <span className="truncate font-mono text-[12.5px] font-medium text-[var(--text-primary)]">
                              {srv.name}
                            </span>
                            <span className="rounded bg-[var(--bg-hover)] px-1.5 py-0.5 font-mono text-[10px] uppercase text-[var(--text-muted)]">
                              {srv.transport}
                            </span>
                            <span className="text-[11px] text-[var(--text-muted)]">
                              {srv.status === "connected"
                                ? isZh
                                  ? `${srv.toolsCount} 个工具`
                                  : `${srv.toolsCount} tools`
                                : srv.status === "connecting"
                                  ? isZh
                                    ? "连接中..."
                                    : "Connecting..."
                                  : srv.status === "error"
                                    ? isZh
                                      ? "连接失败"
                                      : "Error"
                                    : isZh
                                      ? "未连接"
                                      : "Disconnected"}
                            </span>
                          </button>
                          <div className="flex shrink-0 items-center gap-1">
                            {srv.status === "connected" ? (
                              <button
                                type="button"
                                onClick={() => void disconnectMcpServer(srv.id)}
                                className="rounded-md border border-[var(--border-subtle)] px-2 py-1 text-[11px] text-[var(--text-secondary)] hover:bg-[var(--bg-hover)]"
                              >
                                {isZh ? "断开" : "Disconnect"}
                              </button>
                            ) : (
                              <button
                                type="button"
                                disabled={mcpBusy === srv.id}
                                onClick={async () => {
                                  setMcpBusy(srv.id);
                                  setMcpStatusMsg(null);
                                  try {
                                    await connectMcpServer(srv.id);
                                  } catch (err) {
                                    setMcpStatusMsg({
                                      ok: false,
                                      msg: err instanceof Error ? err.message : String(err),
                                    });
                                  } finally {
                                    setMcpBusy(null);
                                  }
                                }}
                                className="inline-flex items-center gap-1 rounded-md border border-[var(--border-strong)] px-2 py-1 text-[11px] text-[var(--text-primary)] hover:bg-[var(--bg-hover)]"
                              >
                                {mcpBusy === srv.id && (
                                  <Loader2 className="h-3 w-3 animate-spin" />
                                )}
                                <span>{isZh ? "连接" : "Connect"}</span>
                              </button>
                            )}
                            <button
                              type="button"
                              onClick={() => void removeMcpServer(srv.id)}
                              className="rounded-md p-1 text-[var(--text-muted)] hover:bg-rose-500/10 hover:text-rose-400"
                              title={isZh ? "移除" : "Remove"}
                            >
                              <Trash2 className="h-3.5 w-3.5" />
                            </button>
                          </div>
                        </div>

                        {srv.description && (
                          <div className="border-t border-[var(--border-subtle)]/60 px-3 py-1 text-[11px] text-[var(--text-muted)]">
                            {srv.description}
                          </div>
                        )}

                        {srv.error && (
                          <div className="border-t border-[var(--border-subtle)] px-3 py-1.5 font-mono text-[11px] text-rose-400">
                            {srv.error}
                          </div>
                        )}

                        {expanded && (
                          <div className="border-t border-[var(--border-subtle)] bg-[var(--bg-app)] px-3 py-2.5 text-[11.5px]">
                            <div className="mb-2 font-mono text-[11px] text-[var(--text-muted)]">
                              {srv.transport === "stdio"
                                ? `${srv.command} ${(srv.args || []).join(" ")}`
                                : srv.url}
                            </div>
                            {srv.tools.length > 0 ? (
                              <div className="grid grid-cols-2 gap-1.5">
                                {srv.tools.map((tool) => (
                                  <div
                                    key={tool.name}
                                    className="rounded-lg border border-[var(--border-subtle)] bg-[var(--bg-surface)] px-2 py-1.5"
                                  >
                                    <div className="font-mono text-[11px] font-medium text-[var(--text-primary)]">
                                      {tool.name}
                                    </div>
                                    {tool.description && (
                                      <div className="mt-0.5 line-clamp-2 text-[10.5px] text-[var(--text-muted)]">
                                        {tool.description}
                                      </div>
                                    )}
                                  </div>
                                ))}
                              </div>
                            ) : (
                              <div className="text-[11px] text-[var(--text-muted)]">
                                {isZh ? "连接后自动拉取工具列表。" : "Connect to discover tools."}
                              </div>
                            )}
                          </div>
                        )}
                      </div>
                    );
                  })
                )}
              </div>
            </div>
          )}

          {/* TAB: Billing, Traffic & Usage Statistics */}
          {tab === "usage" && <UsageBillingPanel />}

          {/* TAB 4: General, Appearance & Core Tools Inventory */}
          {tab === "general" && (
            <div className="flex-1 space-y-5 overflow-y-auto p-5 text-[13px]">
              <div className="flex items-center justify-between gap-3 rounded-xl border border-[var(--border-subtle)] bg-[var(--bg-app)] px-3.5 py-2.5">
                <div className="min-w-0">
                  <div className="text-[12.5px] font-medium text-[var(--text-primary)]">
                    {t.settings.runtime.hostEnv}
                  </div>
                  <div className="text-[11.5px] text-[var(--text-muted)]">
                    {inDesktop
                      ? t.settings.runtime.hostDesktop
                      : t.settings.runtime.hostWeb}
                  </div>
                </div>
                <span
                  className={`shrink-0 whitespace-nowrap rounded-full px-2.5 py-0.5 text-[11px] font-medium ${
                    inDesktop
                      ? "bg-emerald-500/15 text-emerald-700 dark:text-emerald-400"
                      : "bg-amber-500/15 text-amber-700 dark:text-amber-400"
                  }`}
                >
                  {inDesktop
                    ? t.settings.runtime.badgeDesktop
                    : t.settings.runtime.badgeWeb}
                </span>
              </div>

              <div className="grid grid-cols-2 gap-4">
                <div>
                  <div className="mb-2 text-[12px] font-semibold text-[var(--text-secondary)]">
                    {t.settings.general.language}
                  </div>
                  <div className="grid grid-cols-2 gap-2">
                    {[
                      { id: "zh-CN" as const, label: "简体中文" },
                      { id: "en-US" as const, label: "English" },
                    ].map((opt) => (
                      <button
                        key={opt.id}
                        type="button"
                        onClick={() => setLocale(opt.id)}
                        className={`flex items-center justify-center gap-1.5 rounded-xl border py-2 text-[12px] transition ${
                          locale === opt.id
                            ? "border-[var(--border-focus)] bg-[var(--bg-active)] font-medium text-[var(--text-primary)]"
                            : "border-[var(--border-subtle)] bg-[var(--bg-surface)] text-[var(--text-secondary)]"
                        }`}
                      >
                        <Languages className="h-3.5 w-3.5 text-[var(--text-muted)]" />
                        <span>{opt.label}</span>
                      </button>
                    ))}
                  </div>
                </div>

                <div>
                  <div className="mb-2 text-[12px] font-semibold text-[var(--text-secondary)]">
                    {t.settings.general.theme}
                  </div>
                  <div className="grid grid-cols-2 gap-2">
                    {[
                      { id: "dark" as const, label: t.settings.general.darkLabel, icon: Moon },
                      { id: "light" as const, label: t.settings.general.lightLabel, icon: Sun },
                    ].map((opt) => {
                      const Icon = opt.icon;
                      return (
                        <button
                          key={opt.id}
                          type="button"
                          onClick={() => setTheme(opt.id)}
                          className={`flex items-center justify-center gap-1.5 rounded-xl border py-2 text-[12px] transition ${
                            theme === opt.id
                              ? "border-[var(--border-focus)] bg-[var(--bg-active)] font-medium text-[var(--text-primary)]"
                              : "border-[var(--border-subtle)] bg-[var(--bg-surface)] text-[var(--text-secondary)]"
                          }`}
                        >
                          <Icon className="h-3.5 w-3.5 text-[var(--text-muted)]" />
                          <span>{opt.label}</span>
                        </button>
                      );
                    })}
                  </div>
                </div>
              </div>

              <div>
                <div className="mb-2 text-[12px] font-semibold text-[var(--text-secondary)]">
                  {t.settings.general.density}
                </div>
                <div className="grid grid-cols-2 gap-2">
                  {[
                    { id: "comfortable" as const, label: t.settings.general.comfortable },
                    { id: "compact" as const, label: t.settings.general.compact },
                  ].map((d) => (
                    <button
                      key={d.id}
                      type="button"
                      onClick={() => setDensity(d.id)}
                      className={`rounded-xl border px-3 py-2 text-left text-[12px] transition ${
                        density === d.id
                          ? "border-[var(--border-focus)] bg-[var(--bg-active)] font-medium text-[var(--text-primary)]"
                          : "border-[var(--border-subtle)] bg-[var(--bg-surface)] text-[var(--text-secondary)]"
                      }`}
                    >
                      {d.label}
                    </button>
                  ))}
                </div>
              </div>

              <div>
                <div className="mb-2 flex items-center gap-1.5 text-[12px] font-semibold text-[var(--text-secondary)]">
                  <Wrench className="h-3.5 w-3.5 text-[var(--text-muted)]" />
                  <span>
                    {isZh
                      ? `内置核心 Tools（${coreTools.length} 个）`
                      : `Built-in Core Tools (${coreTools.length})`}
                  </span>
                </div>
                <div className="grid grid-cols-2 gap-1.5">
                  {coreTools.map((tool) => (
                    <div
                      key={tool.name}
                      className="rounded-lg border border-[var(--border-subtle)] bg-[var(--bg-surface)] px-2.5 py-2"
                    >
                      <div className="font-mono text-[11.5px] font-medium text-[var(--text-primary)]">
                        {tool.name}
                      </div>
                      <div className="mt-0.5 line-clamp-2 text-[11px] text-[var(--text-muted)]">
                        {tool.description}
                      </div>
                    </div>
                  ))}
                </div>
              </div>
            </div>
          )}
        </div>
      </div>
    </div>
  );
};
