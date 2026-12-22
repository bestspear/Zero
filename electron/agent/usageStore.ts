import fs from "node:fs";
import fsp from "node:fs/promises";
import path from "node:path";
import type {
  BillingSettings,
  ConversationUsageRow,
  DailyUsagePoint,
  LlmProvider,
  ModelPricingRule,
  ModelUsageRow,
  PricingSource,
  SessionUsageTotal,
  UsageAggregateBucket,
  UsageRecord,
  UsageRole,
  UsageSnapshot,
  UsageTimeRange,
} from "./types";

const MAX_RETAINED_RECORDS = 10_000;
const PERSIST_DEBOUNCE_MS = 350;
const CURRENT_USAGE_SCHEMA_VERSION = 1;

/**
 * Curated built-in pricing table (USD per 1M tokens) ordered from most specific to general
 * so narrower variants (e.g. `gpt-4o-mini`, `claude-3-5-haiku`, `gemini-2.5-flash`) always
 * match before broader family prefixes. Users can override any model in BillingSettings.
 */
export const BUILTIN_MODEL_PRICING: ModelPricingRule[] = [
  // OpenAI
  { modelPattern: "gpt-5-nano", inputPerMillionUsd: 0.05, cachedInputPerMillionUsd: 0.005, outputPerMillionUsd: 0.4, label: "OpenAI GPT-5 Nano" },
  { modelPattern: "gpt-5-mini", inputPerMillionUsd: 0.25, cachedInputPerMillionUsd: 0.025, outputPerMillionUsd: 2.0, label: "OpenAI GPT-5 Mini" },
  { modelPattern: "gpt-5", inputPerMillionUsd: 1.25, cachedInputPerMillionUsd: 0.125, outputPerMillionUsd: 10.0, label: "OpenAI GPT-5" },
  { modelPattern: "gpt-4.1-nano", inputPerMillionUsd: 0.1, cachedInputPerMillionUsd: 0.025, outputPerMillionUsd: 0.4, label: "OpenAI GPT-4.1 Nano" },
  { modelPattern: "gpt-4.1-mini", inputPerMillionUsd: 0.4, cachedInputPerMillionUsd: 0.1, outputPerMillionUsd: 1.6, label: "OpenAI GPT-4.1 Mini" },
  { modelPattern: "gpt-4.1", inputPerMillionUsd: 2.0, cachedInputPerMillionUsd: 0.5, outputPerMillionUsd: 8.0, label: "OpenAI GPT-4.1" },
  { modelPattern: "gpt-4o-mini", inputPerMillionUsd: 0.15, cachedInputPerMillionUsd: 0.075, outputPerMillionUsd: 0.6, label: "OpenAI GPT-4o Mini" },
  { modelPattern: "gpt-4o", inputPerMillionUsd: 2.5, cachedInputPerMillionUsd: 1.25, outputPerMillionUsd: 10.0, label: "OpenAI GPT-4o" },
  { modelPattern: "o4-mini", inputPerMillionUsd: 1.1, cachedInputPerMillionUsd: 0.275, outputPerMillionUsd: 4.4, label: "OpenAI o4-mini" },
  { modelPattern: "o3-mini", inputPerMillionUsd: 1.1, cachedInputPerMillionUsd: 0.55, outputPerMillionUsd: 4.4, label: "OpenAI o3-mini" },
  { modelPattern: "o3", inputPerMillionUsd: 2.0, cachedInputPerMillionUsd: 0.5, outputPerMillionUsd: 8.0, label: "OpenAI o3" },
  { modelPattern: "o1-mini", inputPerMillionUsd: 1.1, cachedInputPerMillionUsd: 0.55, outputPerMillionUsd: 4.4, label: "OpenAI o1-mini" },
  { modelPattern: "o1", inputPerMillionUsd: 15.0, cachedInputPerMillionUsd: 7.5, outputPerMillionUsd: 60.0, label: "OpenAI o1" },

  // Anthropic Claude
  { modelPattern: "claude-opus-4", inputPerMillionUsd: 15.0, cachedInputPerMillionUsd: 1.5, outputPerMillionUsd: 75.0, label: "Claude Opus 4" },
  { modelPattern: "claude-3-opus", inputPerMillionUsd: 15.0, cachedInputPerMillionUsd: 1.5, outputPerMillionUsd: 75.0, label: "Claude 3 Opus" },
  { modelPattern: "claude-sonnet-4", inputPerMillionUsd: 3.0, cachedInputPerMillionUsd: 0.3, outputPerMillionUsd: 15.0, label: "Claude Sonnet 4" },
  { modelPattern: "claude-3-7-sonnet", inputPerMillionUsd: 3.0, cachedInputPerMillionUsd: 0.3, outputPerMillionUsd: 15.0, label: "Claude 3.7 Sonnet" },
  { modelPattern: "claude-3.7-sonnet", inputPerMillionUsd: 3.0, cachedInputPerMillionUsd: 0.3, outputPerMillionUsd: 15.0, label: "Claude 3.7 Sonnet" },
  { modelPattern: "claude-3-5-sonnet", inputPerMillionUsd: 3.0, cachedInputPerMillionUsd: 0.3, outputPerMillionUsd: 15.0, label: "Claude 3.5 Sonnet" },
  { modelPattern: "claude-3.5-sonnet", inputPerMillionUsd: 3.0, cachedInputPerMillionUsd: 0.3, outputPerMillionUsd: 15.0, label: "Claude 3.5 Sonnet" },
  { modelPattern: "claude-haiku-4", inputPerMillionUsd: 1.0, cachedInputPerMillionUsd: 0.1, outputPerMillionUsd: 5.0, label: "Claude Haiku 4" },
  { modelPattern: "claude-3-5-haiku", inputPerMillionUsd: 0.8, cachedInputPerMillionUsd: 0.08, outputPerMillionUsd: 4.0, label: "Claude 3.5 Haiku" },
  { modelPattern: "claude-3.5-haiku", inputPerMillionUsd: 0.8, cachedInputPerMillionUsd: 0.08, outputPerMillionUsd: 4.0, label: "Claude 3.5 Haiku" },
  { modelPattern: "claude-3-haiku", inputPerMillionUsd: 0.25, cachedInputPerMillionUsd: 0.03, outputPerMillionUsd: 1.25, label: "Claude 3 Haiku" },

  // Google Gemini
  { modelPattern: "gemini-3-pro", inputPerMillionUsd: 2.0, cachedInputPerMillionUsd: 0.2, outputPerMillionUsd: 12.0, label: "Gemini 3 Pro" },
  { modelPattern: "gemini-3-flash", inputPerMillionUsd: 0.3, cachedInputPerMillionUsd: 0.03, outputPerMillionUsd: 2.5, label: "Gemini 3 Flash" },
  { modelPattern: "gemini-2.5-pro", inputPerMillionUsd: 1.25, cachedInputPerMillionUsd: 0.31, outputPerMillionUsd: 10.0, label: "Gemini 2.5 Pro" },
  { modelPattern: "gemini-2.5-flash-lite", inputPerMillionUsd: 0.1, cachedInputPerMillionUsd: 0.025, outputPerMillionUsd: 0.4, label: "Gemini 2.5 Flash Lite" },
  { modelPattern: "gemini-2.5-flash", inputPerMillionUsd: 0.3, cachedInputPerMillionUsd: 0.075, outputPerMillionUsd: 2.5, label: "Gemini 2.5 Flash" },
  { modelPattern: "gemini-2.0-flash-lite", inputPerMillionUsd: 0.075, cachedInputPerMillionUsd: 0.02, outputPerMillionUsd: 0.3, label: "Gemini 2.0 Flash Lite" },
  { modelPattern: "gemini-2.0-flash", inputPerMillionUsd: 0.1, cachedInputPerMillionUsd: 0.025, outputPerMillionUsd: 0.4, label: "Gemini 2.0 Flash" },

  // DeepSeek
  { modelPattern: "deepseek-reasoner", inputPerMillionUsd: 0.55, cachedInputPerMillionUsd: 0.14, outputPerMillionUsd: 2.19, label: "DeepSeek Reasoner (R1)" },
  { modelPattern: "deepseek-r1", inputPerMillionUsd: 0.55, cachedInputPerMillionUsd: 0.14, outputPerMillionUsd: 2.19, label: "DeepSeek R1" },
  { modelPattern: "deepseek-chat", inputPerMillionUsd: 0.27, cachedInputPerMillionUsd: 0.07, outputPerMillionUsd: 1.1, label: "DeepSeek Chat (V3)" },
  { modelPattern: "deepseek-v3", inputPerMillionUsd: 0.27, cachedInputPerMillionUsd: 0.07, outputPerMillionUsd: 1.1, label: "DeepSeek V3" },

  // Qwen / DashScope
  { modelPattern: "qwen3-coder", inputPerMillionUsd: 0.8, cachedInputPerMillionUsd: 0.2, outputPerMillionUsd: 3.2, label: "Qwen3 Coder" },
  { modelPattern: "qwen3-max", inputPerMillionUsd: 1.6, cachedInputPerMillionUsd: 0.4, outputPerMillionUsd: 6.4, label: "Qwen3 Max" },
  { modelPattern: "qwen-max", inputPerMillionUsd: 1.6, cachedInputPerMillionUsd: 0.4, outputPerMillionUsd: 6.4, label: "Qwen Max" },
  { modelPattern: "qwen-plus", inputPerMillionUsd: 0.4, cachedInputPerMillionUsd: 0.1, outputPerMillionUsd: 1.2, label: "Qwen Plus" },
  { modelPattern: "qwen-turbo", inputPerMillionUsd: 0.05, cachedInputPerMillionUsd: 0.015, outputPerMillionUsd: 0.2, label: "Qwen Turbo" },
  { modelPattern: "qwen3.8-flash", inputPerMillionUsd: 0.08, cachedInputPerMillionUsd: 0.02, outputPerMillionUsd: 0.32, label: "Qwen3.8 Flash" },
  { modelPattern: "qwen-flash", inputPerMillionUsd: 0.05, cachedInputPerMillionUsd: 0.015, outputPerMillionUsd: 0.2, label: "Qwen Flash" },
  { modelPattern: "qwen3", inputPerMillionUsd: 0.35, cachedInputPerMillionUsd: 0.09, outputPerMillionUsd: 1.4, label: "Qwen3" },
  { modelPattern: "qwq", inputPerMillionUsd: 0.4, cachedInputPerMillionUsd: 0.1, outputPerMillionUsd: 1.2, label: "QwQ" },

  // Moonshot / Kimi
  { modelPattern: "kimi-k2", inputPerMillionUsd: 0.6, cachedInputPerMillionUsd: 0.15, outputPerMillionUsd: 2.5, label: "Kimi K2" },
  { modelPattern: "moonshot", inputPerMillionUsd: 0.6, cachedInputPerMillionUsd: 0.15, outputPerMillionUsd: 2.0, label: "Moonshot" },

  // Zhipu GLM
  { modelPattern: "glm-5", inputPerMillionUsd: 0.8, cachedInputPerMillionUsd: 0.2, outputPerMillionUsd: 3.0, label: "GLM-5" },
  { modelPattern: "glm-4.5", inputPerMillionUsd: 0.6, cachedInputPerMillionUsd: 0.15, outputPerMillionUsd: 2.2, label: "GLM-4.5" },
  { modelPattern: "glm-4-flash", inputPerMillionUsd: 0.02, cachedInputPerMillionUsd: 0.005, outputPerMillionUsd: 0.06, label: "GLM-4 Flash" },
  { modelPattern: "glm-4", inputPerMillionUsd: 0.5, cachedInputPerMillionUsd: 0.125, outputPerMillionUsd: 1.8, label: "GLM-4" },

  // MiniMax
  { modelPattern: "minimax-m4", inputPerMillionUsd: 0.4, cachedInputPerMillionUsd: 0.1, outputPerMillionUsd: 1.6, label: "MiniMax M4" },
  { modelPattern: "minimax-m2", inputPerMillionUsd: 0.3, cachedInputPerMillionUsd: 0.075, outputPerMillionUsd: 1.2, label: "MiniMax M2" },
  { modelPattern: "minimax", inputPerMillionUsd: 0.35, cachedInputPerMillionUsd: 0.09, outputPerMillionUsd: 1.4, label: "MiniMax" },

  // ByteDance Doubao / Seed
  { modelPattern: "doubao", inputPerMillionUsd: 0.3, cachedInputPerMillionUsd: 0.075, outputPerMillionUsd: 1.2, label: "Doubao" },
  { modelPattern: "seed-thinking", inputPerMillionUsd: 0.4, cachedInputPerMillionUsd: 0.1, outputPerMillionUsd: 1.6, label: "Seed Thinking" },
];

export const DEFAULT_BILLING_SETTINGS: BillingSettings = {
  currency: "CNY",
  usdToCnyRate: 7.25,
  monthlyBudgetUsd: null,
  dailyBudgetUsd: null,
  customPricing: [],
};

export interface ResolvedModelPricing {
  inputPerMillionUsd: number;
  cachedInputPerMillionUsd: number;
  outputPerMillionUsd: number;
  source: PricingSource;
}

export function resolveModelPricing(
  provider: LlmProvider,
  model: string,
  customPricing: ModelPricingRule[] = []
): ResolvedModelPricing {
  if (provider === "ollama") {
    return {
      inputPerMillionUsd: 0,
      cachedInputPerMillionUsd: 0,
      outputPerMillionUsd: 0,
      source: "local_free",
    };
  }

  const rawLower = (model || "").trim().toLowerCase();
  const shortLower = rawLower.includes("/") ? rawLower.split("/").pop() || rawLower : rawLower;

  // Prefer the exact configured ID, then the unqualified ID, then the longest substring match.
  const customRules = customPricing
    .filter((rule) => rule && typeof rule.modelPattern === "string")
    .map((rule) => ({ rule, pattern: rule.modelPattern.trim().toLowerCase() }))
    .filter(({ pattern }) => pattern.length > 0);
  const customMatch = customRules.find(({ pattern }) => pattern === rawLower)
    ?? customRules.find(({ pattern }) => pattern === shortLower)
    ?? customRules.sort((a, b) => b.pattern.length - a.pattern.length)
      .find(({ pattern }) => rawLower.includes(pattern));
  if (customMatch) {
    const rule = customMatch.rule;
    const input = Math.max(0, Number(rule.inputPerMillionUsd) || 0);
    const cached =
      rule.cachedInputPerMillionUsd !== undefined && Number.isFinite(Number(rule.cachedInputPerMillionUsd))
        ? Math.max(0, Number(rule.cachedInputPerMillionUsd))
        : Number((input * 0.25).toFixed(6));
    return {
      inputPerMillionUsd: input,
      cachedInputPerMillionUsd: cached,
      outputPerMillionUsd: Math.max(0, Number(rule.outputPerMillionUsd) || 0),
      source: "custom",
    };
  }

  // 2. Check built-in pricing table
  for (const rule of BUILTIN_MODEL_PRICING) {
    const pat = rule.modelPattern.toLowerCase();
    if (rawLower === pat || shortLower === pat || rawLower.includes(pat) || shortLower.includes(pat)) {
      const inp = rule.inputPerMillionUsd;
      const cached = rule.cachedInputPerMillionUsd ?? Number((inp * 0.25).toFixed(6));
      return {
        inputPerMillionUsd: inp,
        cachedInputPerMillionUsd: cached,
        outputPerMillionUsd: rule.outputPerMillionUsd,
        source: "builtin",
      };
    }
  }

  return {
    inputPerMillionUsd: 0,
    cachedInputPerMillionUsd: 0,
    outputPerMillionUsd: 0,
    source: "unknown",
  };
}

export function computeRecordCostUsd(
  tokens: {
    promptTokens: number;
    cachedPromptTokens: number;
    cacheWriteTokens?: number;
    completionTokens: number;
  },
  pricing: ResolvedModelPricing
): number {
  const prompt = Math.max(0, tokens.promptTokens || 0);
  const cached = Math.min(prompt, Math.max(0, tokens.cachedPromptTokens || 0));
  // The provider adapters already include cache reads and writes in promptTokens.
  const cacheWrite = Math.min(prompt - cached, Math.max(0, tokens.cacheWriteTokens || 0));
  const uncachedPrompt = prompt - cached - cacheWrite;
  const completion = Math.max(0, tokens.completionTokens || 0);

  // Anthropic cache creation is billed at 1.25x base input rate when explicitly reported
  const cost =
    (uncachedPrompt * pricing.inputPerMillionUsd +
      cached * pricing.cachedInputPerMillionUsd +
      cacheWrite * (pricing.inputPerMillionUsd * 1.25) +
      completion * pricing.outputPerMillionUsd) /
    1_000_000;

  return Number(cost.toFixed(8));
}

function emptyBucket(): UsageAggregateBucket {
  return {
    requests: 0,
    unpricedRequests: 0,
    successRequests: 0,
    errorRequests: 0,
    abortedRequests: 0,
    retries: 0,
    promptTokens: 0,
    cachedPromptTokens: 0,
    cacheWriteTokens: 0,
    completionTokens: 0,
    totalTokens: 0,
    requestBytes: 0,
    responseBytes: 0,
    totalBytes: 0,
    totalLatencyMs: 0,
    avgLatencyMs: 0,
    costUsd: 0,
    cacheHitRatio: 0,
  };
}

function addToBucket(bucket: UsageAggregateBucket, rec: UsageRecord) {
  bucket.requests += 1;
  if (rec.pricingSource === "unknown") bucket.unpricedRequests += 1;
  if (rec.status === "ok") bucket.successRequests += 1;
  else if (rec.status === "error") bucket.errorRequests += 1;
  else bucket.abortedRequests += 1;
  bucket.retries += Math.max(0, rec.retryCount || 0);
  bucket.promptTokens += Math.max(0, rec.promptTokens || 0);
  bucket.cachedPromptTokens += Math.max(0, rec.cachedPromptTokens || 0);
  bucket.cacheWriteTokens += Math.max(0, rec.cacheWriteTokens || 0);
  bucket.completionTokens += Math.max(0, rec.completionTokens || 0);
  bucket.totalTokens += Math.max(0, rec.totalTokens || 0);
  bucket.requestBytes += Math.max(0, rec.requestBytes || 0);
  bucket.responseBytes += Math.max(0, rec.responseBytes || 0);
  bucket.totalBytes += Math.max(0, rec.totalBytes || 0);
  bucket.totalLatencyMs += Math.max(0, rec.latencyMs || 0);
  bucket.costUsd += rec.costUsd;
}

function finalizeBucket(bucket: UsageAggregateBucket): UsageAggregateBucket {
  bucket.avgLatencyMs = bucket.requests > 0 ? Math.round(bucket.totalLatencyMs / bucket.requests) : 0;
  bucket.costUsd = Number(bucket.costUsd.toFixed(6));
  bucket.cacheHitRatio =
    bucket.promptTokens > 0
      ? Number(Math.min(1, bucket.cachedPromptTokens / bucket.promptTokens).toFixed(4))
      : 0;
  return bucket;
}

function formatLocalDateKey(ts: number): string {
  const d = new Date(ts);
  const y = d.getFullYear();
  const m = String(d.getMonth() + 1).padStart(2, "0");
  const day = String(d.getDate()).padStart(2, "0");
  return `${y}-${m}-${day}`;
}

function startOfLocalDay(now: number, daysAgo = 0): number {
  const d = new Date(now);
  d.setDate(d.getDate() - daysAgo);
  d.setHours(0, 0, 0, 0);
  return d.getTime();
}

function startOfLocalMonth(now: number): number {
  const d = new Date(now);
  d.setDate(1);
  d.setHours(0, 0, 0, 0);
  return d.getTime();
}

function cutoffForRange(range: UsageTimeRange, now: number): number {
  if (range === "today") return startOfLocalDay(now);
  if (range === "7d") return startOfLocalDay(now, 6);
  if (range === "30d") return startOfLocalDay(now, 29);
  return 0;
}

function csvEscape(val: unknown): string {
  const s = val == null ? "" : String(val);
  if (/[",\n\r]/.test(s)) {
    return `"${s.replace(/"/g, '""')}"`;
  }
  return s;
}

interface PersistedUsagePayload {
  schemaVersion: number;
  billing: BillingSettings;
  records: UsageRecord[];
}

export interface RecordUsageInput {
  conversationId: string;
  sessionId: string;
  sessionTitle?: string;
  role: UsageRole;
  providerId: string;
  providerName: string;
  provider: LlmProvider;
  model: string;
  promptTokens: number;
  cachedPromptTokens?: number;
  cacheWriteTokens?: number;
  completionTokens: number;
  totalTokens?: number;
  estimated?: boolean;
  requestBytes: number;
  responseBytes: number;
  latencyMs: number;
  retryCount?: number;
  status: "ok" | "error" | "aborted";
  errorMessage?: string;
  timestamp?: number;
}

/**
 * Durable usage, network traffic, and billing ledger persisted atomically to disk.
 * Tracks every primary, subagent, and compaction LLM request with exact bytes, latency,
 * tokens (including prompt cache hits), custom/built-in pricing, and budget rollups.
 */
export class UsageStore {
  private filePath: string;
  private billing: BillingSettings = { ...DEFAULT_BILLING_SETTINGS, customPricing: [] };
  private records: UsageRecord[] = [];
  private listeners = new Set<() => void>();
  private persistTimer: ReturnType<typeof setTimeout> | null = null;
  private writeInFlight: Promise<void> | null = null;
  private dirty = false;
  private writeVersion = 0;

  constructor(storageDir: string) {
    fs.mkdirSync(storageDir, { recursive: true });
    this.filePath = path.join(storageDir, "usage-ledger.json");
    this.load();
  }

  onChange(listener: () => void): () => void {
    this.listeners.add(listener);
    return () => this.listeners.delete(listener);
  }

  private notify() {
    for (const fn of this.listeners) {
      try {
        fn();
      } catch {
        // ignore listener error
      }
    }
  }

  private sanitizeBilling(raw?: Partial<BillingSettings>): BillingSettings {
    const currency = raw?.currency === "USD" ? "USD" : "CNY";
    const rate =
      typeof raw?.usdToCnyRate === "number" && Number.isFinite(raw.usdToCnyRate) && raw.usdToCnyRate > 0
        ? Number(raw.usdToCnyRate.toFixed(4))
        : DEFAULT_BILLING_SETTINGS.usdToCnyRate;
    const monthlyBudgetUsd =
      typeof raw?.monthlyBudgetUsd === "number" &&
      Number.isFinite(raw.monthlyBudgetUsd) &&
      raw.monthlyBudgetUsd > 0
        ? Number(raw.monthlyBudgetUsd.toFixed(4))
        : null;
    const dailyBudgetUsd =
      typeof raw?.dailyBudgetUsd === "number" &&
      Number.isFinite(raw.dailyBudgetUsd) &&
      raw.dailyBudgetUsd > 0
        ? Number(raw.dailyBudgetUsd.toFixed(4))
        : null;
    const customPricing: ModelPricingRule[] = Array.isArray(raw?.customPricing)
      ? raw.customPricing
          .filter(
            (r): r is ModelPricingRule =>
              Boolean(r && typeof r === "object" && typeof r.modelPattern === "string" && r.modelPattern.trim())
          )
          .map((r) => ({
            modelPattern: r.modelPattern.trim(),
            inputPerMillionUsd: Math.max(0, Number(r.inputPerMillionUsd) || 0),
            ...(r.cachedInputPerMillionUsd !== undefined && Number.isFinite(Number(r.cachedInputPerMillionUsd))
              ? { cachedInputPerMillionUsd: Math.max(0, Number(r.cachedInputPerMillionUsd)) }
              : {}),
            outputPerMillionUsd: Math.max(0, Number(r.outputPerMillionUsd) || 0),
            ...(typeof r.label === "string" && r.label.trim() ? { label: r.label.trim() } : {}),
          }))
      : [];
    return {
      currency,
      usdToCnyRate: rate,
      monthlyBudgetUsd,
      dailyBudgetUsd,
      customPricing,
    };
  }

  private load() {
    try {
      if (!fs.existsSync(this.filePath)) return;
      const parsed = JSON.parse(fs.readFileSync(this.filePath, "utf8")) as Partial<PersistedUsagePayload>;
      if (parsed && typeof parsed === "object") {
        this.billing = this.sanitizeBilling(parsed.billing);
        if (Array.isArray(parsed.records)) {
          this.records = parsed.records
            .filter((r): r is UsageRecord => Boolean(r && typeof r === "object" && typeof r.id === "string"))
            .slice(-MAX_RETAINED_RECORDS);
        }
      }
    } catch {
      // Preserve corrupt ledger rather than losing data silently
      try {
        if (fs.existsSync(this.filePath)) {
          fs.renameSync(this.filePath, `${this.filePath}.corrupt.${Date.now()}`);
        }
      } catch {
        // ignore
      }
    }
  }

  private persist() {
    this.writeVersion += 1;
    this.dirty = true;
    if (this.persistTimer) return;
    this.persistTimer = setTimeout(() => {
      this.persistTimer = null;
      void this.flushAsync();
    }, PERSIST_DEBOUNCE_MS);
    this.persistTimer.unref?.();
  }

  private serialize(): string {
    const payload: PersistedUsagePayload = {
      schemaVersion: CURRENT_USAGE_SCHEMA_VERSION,
      billing: this.billing,
      records: this.records.slice(-MAX_RETAINED_RECORDS),
    };
    return JSON.stringify(payload);
  }

  private async flushAsync(): Promise<void> {
    if (this.writeInFlight) {
      await this.writeInFlight;
      if (!this.dirty) return;
    }
    if (!this.dirty) return;
    this.dirty = false;
    const version = this.writeVersion;
    const payload = this.serialize();
    const tmpPath = `${this.filePath}.tmp.${process.pid}.${Date.now()}`;
    const job = (async () => {
      try {
        await fsp.writeFile(tmpPath, payload, "utf8");
        if (this.writeVersion !== version) {
          await fsp.unlink(tmpPath).catch(() => {});
          return;
        }
        // Commit in the same turn as the version check so an older write cannot undo Clear.
        fs.renameSync(tmpPath, this.filePath);
      } catch {
        if (this.writeVersion === version) this.dirty = true;
        await fsp.unlink(tmpPath).catch(() => {});
      } finally {
        this.writeInFlight = null;
        if (this.dirty && !this.persistTimer) {
          this.persistTimer = setTimeout(() => {
            this.persistTimer = null;
            void this.flushAsync();
          }, PERSIST_DEBOUNCE_MS);
          this.persistTimer.unref?.();
        }
      }
    })();
    this.writeInFlight = job;
    await job;
  }

  flushSync() {
    if (this.persistTimer) {
      clearTimeout(this.persistTimer);
      this.persistTimer = null;
    }
    this.writeVersion += 1;
    this.dirty = false;
    const tmpPath = `${this.filePath}.tmp.sync.${process.pid}`;
    try {
      fs.writeFileSync(tmpPath, this.serialize(), "utf8");
      fs.renameSync(tmpPath, this.filePath);
      return true;
    } catch {
      try {
        if (fs.existsSync(tmpPath)) fs.unlinkSync(tmpPath);
      } catch {
        // ignore
      }
      return false;
    }
  }

  renameSession(conversationId: string, title: string) {
    let changed = false;
    for (const record of this.records) {
      if (record.conversationId !== conversationId) continue;
      record.sessionTitle = title.trim().slice(0, 80);
      changed = true;
    }
    if (changed) {
      this.persist();
      this.notify();
    }
  }

  getBillingSettings(): BillingSettings {
    return {
      ...this.billing,
      customPricing: this.billing.customPricing.map((r) => ({ ...r })),
    };
  }

  updateBillingSettings(patch: Partial<BillingSettings>): BillingSettings {
    const previous = this.billing;
    this.billing = this.sanitizeBilling({
      ...this.billing,
      ...patch,
      customPricing: patch.customPricing !== undefined ? patch.customPricing : this.billing.customPricing,
    });
    if (!this.flushSync()) {
      this.billing = previous;
      this.persist();
      throw new Error("Failed to save billing settings");
    }
    this.notify();
    return this.getBillingSettings();
  }

  upsertModelPricing(rule: ModelPricingRule): BillingSettings {
    const cleanPattern = (rule.modelPattern || "").trim();
    if (!cleanPattern) return this.getBillingSettings();
    const keyLower = cleanPattern.toLowerCase();
    const nextRule: ModelPricingRule = {
      modelPattern: cleanPattern,
      inputPerMillionUsd: Math.max(0, Number(rule.inputPerMillionUsd) || 0),
      ...(rule.cachedInputPerMillionUsd !== undefined && Number.isFinite(Number(rule.cachedInputPerMillionUsd))
        ? { cachedInputPerMillionUsd: Math.max(0, Number(rule.cachedInputPerMillionUsd)) }
        : {}),
      outputPerMillionUsd: Math.max(0, Number(rule.outputPerMillionUsd) || 0),
      ...(rule.label?.trim() ? { label: rule.label.trim() } : {}),
    };
    const filtered = this.billing.customPricing.filter(
      (r) => r.modelPattern.trim().toLowerCase() !== keyLower
    );
    return this.updateBillingSettings({ customPricing: [nextRule, ...filtered] });
  }

  deleteModelPricing(modelPattern: string): BillingSettings {
    const keyLower = (modelPattern || "").trim().toLowerCase();
    return this.updateBillingSettings({
      customPricing: this.billing.customPricing.filter(
        (r) => r.modelPattern.trim().toLowerCase() !== keyLower
      ),
    });
  }

  record(input: RecordUsageInput): UsageRecord {
    const promptTokens = Math.max(0, Math.round(input.promptTokens || 0));
    const cachedPromptTokens = Math.min(promptTokens, Math.max(0, Math.round(input.cachedPromptTokens || 0)));
    const cacheWriteTokens = Math.max(0, Math.round(input.cacheWriteTokens || 0));
    const completionTokens = Math.max(0, Math.round(input.completionTokens || 0));
    const totalTokens = Math.max(
      promptTokens + completionTokens,
      Math.round(input.totalTokens || promptTokens + completionTokens)
    );
    const requestBytes = Math.max(0, Math.round(input.requestBytes || 0));
    const responseBytes = Math.max(0, Math.round(input.responseBytes || 0));
    const pricing = resolveModelPricing(input.provider, input.model, this.billing.customPricing);
    const costUsd = computeRecordCostUsd(
      { promptTokens, cachedPromptTokens, cacheWriteTokens, completionTokens },
      pricing
    );

    const rec: UsageRecord = {
      id: `usg-${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 7)}`,
      timestamp: input.timestamp ?? Date.now(),
      conversationId: input.conversationId,
      sessionId: input.sessionId,
      ...(input.sessionTitle ? { sessionTitle: input.sessionTitle.slice(0, 80) } : {}),
      role: input.role,
      providerId: input.providerId || input.provider,
      providerName: input.providerName || input.provider,
      provider: input.provider,
      model: input.model,
      promptTokens,
      cachedPromptTokens,
      cacheWriteTokens,
      completionTokens,
      totalTokens,
      estimated: Boolean(input.estimated),
      requestBytes,
      responseBytes,
      totalBytes: requestBytes + responseBytes,
      latencyMs: Math.max(0, Math.round(input.latencyMs || 0)),
      retryCount: Math.max(0, Math.round(input.retryCount || 0)),
      costUsd,
      pricingSource: pricing.source,
      status: input.status,
      ...(input.errorMessage ? { errorMessage: input.errorMessage.slice(0, 300) } : {}),
    };

    this.records.push(rec);
    if (this.records.length > MAX_RETAINED_RECORDS) {
      this.records = this.records.slice(-MAX_RETAINED_RECORDS);
    }
    this.persist();
    this.notify();
    return rec;
  }

  clear(conversationId?: string): { removed: number } {
    const previous = this.records;
    if (conversationId) {
      this.records = this.records.filter(
        (r) => r.conversationId !== conversationId && r.sessionId !== conversationId
      );
    } else {
      this.records = [];
    }
    const removed = previous.length - this.records.length;
    if (removed > 0) {
      if (!this.flushSync()) {
        this.records = previous;
        this.persist();
        throw new Error("Failed to clear usage history");
      }
      this.notify();
    }
    return { removed };
  }

  getSnapshot(range: UsageTimeRange = "30d", now = Date.now(), detailLimit = 60): UsageSnapshot {
    const cutoff = cutoffForRange(range, now);
    const todayCutoff = startOfLocalDay(now);
    const monthCutoff = startOfLocalMonth(now);

    const summary = emptyBucket();
    const todaySummary = emptyBucket();
    const monthSummary = emptyBucket();
    const byRole = {
      primary: emptyBucket(),
      subagent: emptyBucket(),
      compaction: emptyBucket(),
    };

    const modelMap = new Map<string, ModelUsageRow>();
    const convMap = new Map<string, ConversationUsageRow>();
    const sessionTotals: Record<string, SessionUsageTotal> = {};

    // Prepare continuous 14-day series buckets (ending today)
    const dayMap = new Map<string, DailyUsagePoint>();
    for (let i = 13; i >= 0; i--) {
      const key = formatLocalDateKey(startOfLocalDay(now, i));
      dayMap.set(key, {
        date: key,
        requests: 0,
        unpricedRequests: 0,
        promptTokens: 0,
        completionTokens: 0,
        totalTokens: 0,
        totalBytes: 0,
        costUsd: 0,
      });
    }

    const inRangeRecords: UsageRecord[] = [];

    for (const rawRec of this.records) {
      // Dynamically evaluate current pricing so adding/editing custom model pricing immediately updates dashboards!
      const livePricing = resolveModelPricing(rawRec.provider, rawRec.model, this.billing.customPricing);
      const liveCostUsd = computeRecordCostUsd(rawRec, livePricing);
      const rec: UsageRecord =
        liveCostUsd !== rawRec.costUsd || livePricing.source !== rawRec.pricingSource
          ? { ...rawRec, costUsd: liveCostUsd, pricingSource: livePricing.source }
          : rawRec;

      // Always roll up per-session lifetime totals (for TopBar session cost/token pill)
      const st = sessionTotals[rec.conversationId] ?? {
        requests: 0,
        unpricedRequests: 0,
        totalTokens: 0,
        totalBytes: 0,
        costUsd: 0,
      };
      st.requests += 1;
      if (rec.pricingSource === "unknown") st.unpricedRequests += 1;
      st.totalTokens += rec.totalTokens;
      st.totalBytes += rec.totalBytes;
      st.costUsd += liveCostUsd;
      sessionTotals[rec.conversationId] = st;

      if (rec.timestamp >= todayCutoff) {
        addToBucket(todaySummary, rec);
      }
      if (rec.timestamp >= monthCutoff) {
        addToBucket(monthSummary, rec);
      }

      const dayKey = formatLocalDateKey(rec.timestamp);
      const dayPt = dayMap.get(dayKey);
      if (dayPt) {
        dayPt.requests += 1;
        if (rec.pricingSource === "unknown") dayPt.unpricedRequests += 1;
        dayPt.promptTokens += rec.promptTokens;
        dayPt.completionTokens += rec.completionTokens;
        dayPt.totalTokens += rec.totalTokens;
        dayPt.totalBytes += rec.totalBytes;
        dayPt.costUsd += liveCostUsd;
      }

      if (rec.timestamp < cutoff) continue;
      inRangeRecords.push(rec);

      addToBucket(summary, rec);
      addToBucket(byRole[rec.role] ?? byRole.primary, rec);

      const mKey = `${rec.providerId}::${rec.model}`;
      let mRow = modelMap.get(mKey);
      if (!mRow) {
        mRow = {
          ...emptyBucket(),
          key: mKey,
          providerId: rec.providerId,
          providerName: rec.providerName,
          provider: rec.provider,
          model: rec.model,
          pricing: livePricing,
        };
        modelMap.set(mKey, mRow);
      }
      addToBucket(mRow, rec);

      let cRow = convMap.get(rec.conversationId);
      if (!cRow) {
        cRow = {
          ...emptyBucket(),
          conversationId: rec.conversationId,
          title: rec.sessionTitle || rec.conversationId,
          primaryRequests: 0,
          subagentRequests: 0,
          compactionRequests: 0,
          lastUsedAt: rec.timestamp,
        };
        convMap.set(rec.conversationId, cRow);
      }
      if (rec.role === "primary" && rec.sessionTitle) {
        cRow.title = rec.sessionTitle;
      }
      if (rec.role === "primary") cRow.primaryRequests += 1;
      else if (rec.role === "subagent") cRow.subagentRequests += 1;
      else cRow.compactionRequests += 1;
      if (rec.timestamp > cRow.lastUsedAt) cRow.lastUsedAt = rec.timestamp;
      addToBucket(cRow, rec);
    }

    for (const k of Object.keys(sessionTotals)) {
      sessionTotals[k].costUsd = Number(sessionTotals[k].costUsd.toFixed(6));
    }

    const byModel = Array.from(modelMap.values())
      .map((r) => finalizeBucket(r) as ModelUsageRow)
      .sort((a, b) => b.costUsd - a.costUsd || b.totalTokens - a.totalTokens);

    const byConversation = Array.from(convMap.values())
      .map((r) => finalizeBucket(r) as ConversationUsageRow)
      .sort((a, b) => b.costUsd - a.costUsd || b.totalTokens - a.totalTokens);

    const dailySeries = Array.from(dayMap.values()).map((pt) => ({
      ...pt,
      costUsd: Number(pt.costUsd.toFixed(6)),
    }));

    return {
      range,
      generatedAt: now,
      billing: this.getBillingSettings(),
      summary: finalizeBucket(summary),
      todaySummary: finalizeBucket(todaySummary),
      monthSummary: finalizeBucket(monthSummary),
      byModel,
      byConversation,
      byRole: {
        primary: finalizeBucket(byRole.primary),
        subagent: finalizeBucket(byRole.subagent),
        compaction: finalizeBucket(byRole.compaction),
      },
      dailySeries,
      recentRecords: inRangeRecords.slice(-detailLimit).reverse(),
      sessionTotals,
      builtinPricingCount: BUILTIN_MODEL_PRICING.length,
    };
  }

  exportReport(format: "json" | "csv", range: UsageTimeRange = "all"): string {
    // Keep live IPC snapshots small, but export the entire selected range in both formats.
    const snap = this.getSnapshot(range, Date.now(), MAX_RETAINED_RECORDS);
    if (format === "json") return JSON.stringify(snap, null, 2);
    const rows = snap.recentRecords.reverse().map((rawRec) => {
      const unpriced = rawRec.pricingSource === "unknown";
      const costUsd = rawRec.costUsd;
      const costCny = Number((costUsd * this.billing.usdToCnyRate).toFixed(6));
      return [
        new Date(rawRec.timestamp).toISOString(),
        rawRec.id,
        rawRec.conversationId,
        rawRec.sessionTitle || "",
        rawRec.role,
        rawRec.providerName,
        rawRec.model,
        rawRec.status,
        rawRec.promptTokens,
        rawRec.cachedPromptTokens,
        rawRec.completionTokens,
        rawRec.totalTokens,
        rawRec.estimated ? "true" : "false",
        rawRec.requestBytes,
        rawRec.responseBytes,
        rawRec.totalBytes,
        rawRec.latencyMs,
        rawRec.retryCount,
        unpriced ? "" : costUsd.toFixed(6),
        unpriced ? "" : costCny.toFixed(6),
        rawRec.pricingSource,
        rawRec.errorMessage || "",
        rawRec.cacheWriteTokens || 0,
      ]
        .map(csvEscape)
        .join(",");
    });

    const header = [
      "timestamp",
      "id",
      "conversationId",
      "sessionTitle",
      "role",
      "provider",
      "model",
      "status",
      "promptTokens",
      "cachedPromptTokens",
      "completionTokens",
      "totalTokens",
      "estimated",
      "requestBytes",
      "responseBytes",
      "totalBytes",
      "latencyMs",
      "retryCount",
      "costUsd",
      "costCny",
      "pricingSource",
      "errorMessage",
      "cacheWriteTokens",
    ].join(",");

    return [header, ...rows].join("\n");
  }
}
