import React, { useEffect, useMemo, useState } from "react";
import {
  Activity,
  ArrowDown,
  ArrowUp,
  Coins,
  Download,
  Gauge,
  Plus,
  RefreshCw,
  Sliders,
  Trash2,
} from "lucide-react";
import { useAppStore } from "../store/useAppStore";
import type { BillingSettings, UsageTimeRange } from "../types/agent";

type SubView = "models" | "sessions" | "ledger" | "pricing";
type ChartMetric = "cost" | "tokens" | "traffic";

export function formatTokensCompact(n: number): string {
  const v = Math.max(0, Math.round(n || 0));
  if (v >= 1_000_000) return `${(v / 1_000_000).toFixed(v >= 10_000_000 ? 1 : 2)}M`;
  if (v >= 1_000) return `${(v / 1_000).toFixed(v >= 100_000 ? 0 : 1)}K`;
  return String(v);
}

export function formatBytesCompact(bytes: number): string {
  const v = Math.max(0, bytes || 0);
  if (v >= 1024 * 1024 * 1024) return `${(v / (1024 * 1024 * 1024)).toFixed(2)} GB`;
  if (v >= 1024 * 1024) return `${(v / (1024 * 1024)).toFixed(2)} MB`;
  if (v >= 1024) return `${(v / 1024).toFixed(1)} KB`;
  return `${Math.round(v)} B`;
}

export function formatCost(costUsd: number, billing?: BillingSettings | null): string {
  const currency = billing?.currency ?? "CNY";
  const rate = billing?.usdToCnyRate && billing.usdToCnyRate > 0 ? billing.usdToCnyRate : 7.25;
  const val = currency === "CNY" ? costUsd * rate : costUsd;
  const sym = currency === "CNY" ? "¥" : "$";
  if (val === 0) return `${sym}0.00`;
  if (val < 0.0001) return `${sym}<0.0001`;
  if (val < 0.01) return `${sym}${val.toFixed(4)}`;
  if (val < 10) return `${sym}${val.toFixed(3)}`;
  return `${sym}${val.toFixed(2)}`;
}

function formatLatency(ms: number): string {
  if (!ms || ms <= 0) return "0ms";
  if (ms >= 1000) return `${(ms / 1000).toFixed(1)}s`;
  return `${Math.round(ms)}ms`;
}

function formatTimeShort(ts: number): string {
  const d = new Date(ts);
  const mm = String(d.getMonth() + 1).padStart(2, "0");
  const dd = String(d.getDate()).padStart(2, "0");
  const hh = String(d.getHours()).padStart(2, "0");
  const mi = String(d.getMinutes()).padStart(2, "0");
  return `${mm}-${dd} ${hh}:${mi}`;
}

export const UsageBillingPanel: React.FC = () => {
  const locale = useAppStore((s) => s.locale);
  const isZh = locale === "zh-CN";
  const snapshot = useAppStore((s) => s.usageSnapshot);
  const refreshUsageSnapshot = useAppStore((s) => s.refreshUsageSnapshot);
  const updateBillingSettings = useAppStore((s) => s.updateBillingSettings);
  const upsertModelPricing = useAppStore((s) => s.upsertModelPricing);
  const deleteModelPricing = useAppStore((s) => s.deleteModelPricing);
  const clearUsageHistory = useAppStore((s) => s.clearUsageHistory);
  const exportUsageReport = useAppStore((s) => s.exportUsageReport);

  const [range, setRange] = useState<UsageTimeRange>(snapshot?.range ?? "30d");
  const [subView, setSubView] = useState<SubView>("models");
  const [chartMetric, setChartMetric] = useState<ChartMetric>("cost");
  const [hoveredDate, setHoveredDate] = useState<string | null>(null);
  const [confirmClear, setConfirmClear] = useState(false);

  const [error, setError] = useState("");
  const saveChange = async (operation: () => Promise<void>) => {
    setError("");
    try {
      await operation();
      return true;
    } catch {
      setError(isZh ? "保存失败，之前的设置和记录已保留。请检查磁盘空间和写入权限后重试。" :
        "Could not save changes. Previous settings and records were kept. Check free space and write access.");
      return false;
    }
  };

  // Pricing & budget form state
  const [rateDraft, setRateDraft] = useState("7.25");
  const [dailyBudgetDraft, setDailyBudgetDraft] = useState("");
  const [monthlyBudgetDraft, setMonthlyBudgetDraft] = useState("");
  const [budgetSaved, setBudgetSaved] = useState(false);

  const [rulePattern, setRulePattern] = useState("");
  const [ruleInput, setRuleInput] = useState("");
  const [ruleCached, setRuleCached] = useState("");
  const [ruleOutput, setRuleOutput] = useState("");

  useEffect(() => {
    void refreshUsageSnapshot(range);
  }, [range, refreshUsageSnapshot]);

  const billing = snapshot?.billing;
  useEffect(() => {
    if (!billing) return;
    setRateDraft(String(billing.usdToCnyRate));
    const mult = billing.currency === "CNY" ? billing.usdToCnyRate : 1;
    setDailyBudgetDraft(
      billing.dailyBudgetUsd ? String(Number((billing.dailyBudgetUsd * mult).toFixed(2))) : ""
    );
    setMonthlyBudgetDraft(
      billing.monthlyBudgetUsd ? String(Number((billing.monthlyBudgetUsd * mult).toFixed(2))) : ""
    );
  }, [billing?.currency, billing?.usdToCnyRate, billing?.dailyBudgetUsd, billing?.monthlyBudgetUsd]);

  const summary = snapshot?.summary;
  const todaySummary = snapshot?.todaySummary;
  const monthSummary = snapshot?.monthSummary;
  const dailySeries = snapshot?.dailySeries ?? [];

  const maxChartVal = useMemo(() => {
    let max = 0;
    for (const pt of dailySeries) {
      const v =
        chartMetric === "cost" ? pt.costUsd : chartMetric === "tokens" ? pt.totalTokens : pt.totalBytes;
      if (v > max) max = v;
    }
    return max;
  }, [dailySeries, chartMetric]);

  const hoveredPoint = useMemo(
    () => dailySeries.find((d) => d.date === hoveredDate) ?? dailySeries[dailySeries.length - 1] ?? null,
    [dailySeries, hoveredDate]
  );

  const handleExport = async (format: "csv" | "json") => {
    setError("");
    const content = await exportUsageReport(format, range).catch(() => "");
    if (!content) {
      setError(isZh ? "导出失败，请重试。" : "Could not export the report. Try again.");
      return;
    }
    const blob = new Blob([content], {
      type: format === "json" ? "application/json;charset=utf-8" : "text/csv;charset=utf-8",
    });
    const url = URL.createObjectURL(blob);
    const a = document.createElement("a");
    a.href = url;
    a.download = `zero-usage-${range}-${new Date().toISOString().slice(0, 10)}.${format}`;
    document.body.appendChild(a);
    a.click();
    a.remove();
    setTimeout(() => URL.revokeObjectURL(url), 1000);
  };

  const handleSaveBudget = async () => {
    const curCurrency = billing?.currency ?? "CNY";
    setBudgetSaved(false);
    const rate = Number(Number(rateDraft).toFixed(4));
    if (!Number.isFinite(rate) || rate <= 0) {
      setError(isZh ? "请输入有效的正数汇率。" : "Enter a valid positive exchange rate.");
      return;
    }
    const div = curCurrency === "CNY" ? rate : 1;
    const budget = (value: string) => value.trim() ? Number((Number(value) / div).toFixed(4)) : null;
    const dailyBudgetUsd = budget(dailyBudgetDraft);
    const monthlyBudgetUsd = budget(monthlyBudgetDraft);
    if ([dailyBudgetUsd, monthlyBudgetUsd].some(v => v !== null && (!Number.isFinite(v) || v <= 0))) {
      setError(isZh ? "预算须为正数，留空表示不限。" : "Use positive budgets or leave blank for unlimited.");
      return;
    }
    if (!await saveChange(() => updateBillingSettings({ usdToCnyRate: rate, dailyBudgetUsd, monthlyBudgetUsd }))) return;
    setBudgetSaved(true);
    setTimeout(() => setBudgetSaved(false), 1500);
  };

  const handleAddPricingRule = async () => {
    const pat = rulePattern.trim();
    const valid = (v: string) => v.trim() && Number.isFinite(Number(v)) && Number(v) >= 0;
    if (!pat || !valid(ruleInput) || !valid(ruleOutput) || (ruleCached.trim() && !valid(ruleCached))) {
      setError(isZh ? "请填写模型、输入和输出单价。单价不能为负数，缓存单价可留空。" :
        "Enter a model and non-negative input and output rates. The cache rate is optional.");
      return;
    }
    if (!await saveChange(() => upsertModelPricing({
      modelPattern: pat,
      inputPerMillionUsd: Number(ruleInput),
      ...(ruleCached.trim() ? { cachedInputPerMillionUsd: Number(ruleCached) } : {}),
      outputPerMillionUsd: Number(ruleOutput),
    }))) return;
    setRulePattern("");
    setRuleInput("");
    setRuleCached("");
    setRuleOutput("");
  };

  const openQuickEditPrice = (modelId: string, inp: number, cached: number, out: number) => {
    setRulePattern(modelId);
    setRuleInput(String(inp));
    setRuleCached(String(cached));
    setRuleOutput(String(out));
    setSubView("pricing");
  };

  const monthlyBudgetRatio =
    billing?.monthlyBudgetUsd && monthSummary
      ? monthSummary.costUsd / billing.monthlyBudgetUsd
      : null;
  const dailyBudgetRatio =
    billing?.dailyBudgetUsd && todaySummary
      ? todaySummary.costUsd / billing.dailyBudgetUsd
      : null;

  const rangeOptions: Array<{ id: UsageTimeRange; label: string }> = [
    { id: "today", label: isZh ? "今日" : "Today" },
    { id: "7d", label: isZh ? "近 7 天" : "7D" },
    { id: "30d", label: isZh ? "近 30 天" : "30D" },
    { id: "all", label: isZh ? "全部" : "All" },
  ];

  const pricingBadge = (src: string) => {
    if (src === "custom") return isZh ? "自定义" : "Custom";
    if (src === "builtin") return isZh ? "内置" : "Built-in";
    if (src === "local_free") return isZh ? "本地免费" : "Local";
    return isZh ? "未定价" : "Unpriced";
  };

  const roleBadge = (role: string) => {
    if (role === "subagent") return isZh ? "子 Agent" : "Sub";
    if (role === "compaction") return isZh ? "压缩" : "Compact";
    return isZh ? "主会话" : "Main";
  };

  return (
    <div className="flex min-h-0 flex-1 flex-col overflow-y-auto px-5 py-4 space-y-4">
      {error && (
        <div role="alert" className="sticky top-0 z-10 rounded-lg border border-rose-500/40 bg-[var(--bg-elevated)] p-2 text-xs text-rose-500">
          {error}
        </div>
      )}
      {/* Top Action Bar */}
      <div className="flex flex-wrap items-center justify-between gap-2">
        <div className="flex items-center gap-1 rounded-lg border border-[var(--border-subtle)] bg-[var(--bg-surface)] p-0.5">
          {rangeOptions.map((opt) => (
            <button
              key={opt.id}
              type="button"
              onClick={() => setRange(opt.id)}
              className={`rounded-md px-2.5 py-1 text-[11.5px] font-medium transition ${
                range === opt.id
                  ? "bg-[var(--bg-active)] text-[var(--text-primary)]"
                  : "text-[var(--text-muted)] hover:text-[var(--text-primary)]"
              }`}
            >
              {opt.label}
            </button>
          ))}
        </div>

        <div className="flex items-center gap-1.5">
          {/* Currency quick toggle */}
          <div className="flex items-center rounded-lg border border-[var(--border-subtle)] bg-[var(--bg-surface)] p-0.5 text-[11px]">
            {(["CNY", "USD"] as const).map((cur) => (
              <button
                key={cur}
                type="button"
                onClick={() => void saveChange(() => updateBillingSettings({ currency: cur }))}
                className={`rounded-md px-2 py-0.5 font-mono transition ${
                  (billing?.currency ?? "CNY") === cur
                    ? "bg-[var(--bg-active)] font-medium text-[var(--text-primary)]"
                    : "text-[var(--text-muted)] hover:text-[var(--text-primary)]"
                }`}
              >
                {cur === "CNY" ? "¥ CNY" : "$ USD"}
              </button>
            ))}
          </div>

          <button
            type="button"
            onClick={() => void refreshUsageSnapshot(range)}
            title={isZh ? "刷新统计" : "Refresh"}
            className="flex h-7 w-7 items-center justify-center rounded-lg border border-[var(--border-subtle)] bg-[var(--bg-surface)] text-[var(--text-secondary)] transition hover:bg-[var(--bg-hover)] hover:text-[var(--text-primary)]"
          >
            <RefreshCw className="h-3.5 w-3.5" />
          </button>

          <button
            type="button"
            onClick={() => void handleExport("csv")}
            className="inline-flex h-7 items-center gap-1 rounded-lg border border-[var(--border-subtle)] bg-[var(--bg-surface)] px-2 text-[11px] text-[var(--text-secondary)] transition hover:bg-[var(--bg-hover)] hover:text-[var(--text-primary)]"
          >
            <Download className="h-3 w-3" />
            <span>CSV</span>
          </button>
          <button
            type="button"
            onClick={() => void handleExport("json")}
            className="inline-flex h-7 items-center gap-1 rounded-lg border border-[var(--border-subtle)] bg-[var(--bg-surface)] px-2 text-[11px] text-[var(--text-secondary)] transition hover:bg-[var(--bg-hover)] hover:text-[var(--text-primary)]"
          >
            <Download className="h-3 w-3" />
            <span>JSON</span>
          </button>

          {confirmClear ? (
            <div className="flex items-center gap-1">
              <button
                type="button"
                onClick={async () => {
                  if (await saveChange(() => clearUsageHistory())) setConfirmClear(false);
                }}
                className="h-7 rounded-lg bg-rose-500/20 px-2 text-[11px] font-medium text-rose-400 transition hover:bg-rose-500/30"
              >
                {isZh ? "确认清空" : "Confirm"}
              </button>
              <button
                type="button"
                onClick={() => setConfirmClear(false)}
                className="h-7 rounded-lg border border-[var(--border-subtle)] px-2 text-[11px] text-[var(--text-muted)] hover:text-[var(--text-primary)]"
              >
                {isZh ? "取消" : "Cancel"}
              </button>
            </div>
          ) : (
            <button
              type="button"
              onClick={() => setConfirmClear(true)}
              title={isZh ? "清空统计记录" : "Clear usage ledger"}
              className="flex h-7 w-7 items-center justify-center rounded-lg border border-[var(--border-subtle)] bg-[var(--bg-surface)] text-[var(--text-muted)] transition hover:border-rose-500/40 hover:text-rose-400"
            >
              <Trash2 className="h-3.5 w-3.5" />
            </button>
          )}
        </div>
      </div>

      {/* Budget Alert Bars (only shown if daily or monthly budget configured) */}
      {(monthlyBudgetRatio !== null || dailyBudgetRatio !== null) && (
        <div className="grid grid-cols-1 gap-2 sm:grid-cols-2">
          {dailyBudgetRatio !== null && billing?.dailyBudgetUsd && todaySummary && (
            <div className="rounded-xl border border-[var(--border-subtle)] bg-[var(--bg-surface)] px-3 py-2">
              <div className="flex items-center justify-between text-[11px]">
                <span className="text-[var(--text-secondary)]">
                  {isZh ? "今日预算" : "Daily Budget"}
                </span>
                <span
                  className={`font-mono font-medium ${
                    dailyBudgetRatio >= 1
                      ? "text-rose-400"
                      : dailyBudgetRatio >= 0.8
                        ? "text-amber-400"
                        : "text-emerald-400"
                  }`}
                >
                  {formatCost(todaySummary.costUsd, billing)} /{" "}
                  {formatCost(billing.dailyBudgetUsd, billing)} ({Math.round(dailyBudgetRatio * 100)}%)
                </span>
              </div>
              <div className="mt-1.5 h-1.5 w-full overflow-hidden rounded-full bg-[var(--bg-hover)]">
                <div
                  className={`h-full rounded-full transition-all ${
                    dailyBudgetRatio >= 1
                      ? "bg-rose-400"
                      : dailyBudgetRatio >= 0.8
                        ? "bg-amber-400"
                        : "bg-emerald-400"
                  }`}
                  style={{ width: `${Math.min(100, Math.round(dailyBudgetRatio * 100))}%` }}
                />
              </div>
            </div>
          )}
          {monthlyBudgetRatio !== null && billing?.monthlyBudgetUsd && monthSummary && (
            <div className="rounded-xl border border-[var(--border-subtle)] bg-[var(--bg-surface)] px-3 py-2">
              <div className="flex items-center justify-between text-[11px]">
                <span className="text-[var(--text-secondary)]">
                  {isZh ? "本月预算" : "Monthly Budget"}
                </span>
                <span
                  className={`font-mono font-medium ${
                    monthlyBudgetRatio >= 1
                      ? "text-rose-400"
                      : monthlyBudgetRatio >= 0.8
                        ? "text-amber-400"
                        : "text-emerald-400"
                  }`}
                >
                  {formatCost(monthSummary.costUsd, billing)} /{" "}
                  {formatCost(billing.monthlyBudgetUsd, billing)} ({Math.round(monthlyBudgetRatio * 100)}%)
                </span>
              </div>
              <div className="mt-1.5 h-1.5 w-full overflow-hidden rounded-full bg-[var(--bg-hover)]">
                <div
                  className={`h-full rounded-full transition-all ${
                    monthlyBudgetRatio >= 1
                      ? "bg-rose-400"
                      : monthlyBudgetRatio >= 0.8
                        ? "bg-amber-400"
                        : "bg-emerald-400"
                  }`}
                  style={{ width: `${Math.min(100, Math.round(monthlyBudgetRatio * 100))}%` }}
                />
              </div>
            </div>
          )}
        </div>
      )}

      {/* 4 KPI Summary Cards */}
      <div className="grid grid-cols-2 gap-2.5 sm:grid-cols-4">
        <div className="rounded-xl border border-[var(--border-subtle)] bg-[var(--bg-surface)] p-3">
          <div className="flex items-center justify-between text-[11px] text-[var(--text-muted)]">
            <span>{isZh ? "预估费用" : "Estimated Cost"}</span>
            <Coins className="h-3.5 w-3.5 opacity-70" />
          </div>
          <div className="mt-1 font-mono text-[18px] font-semibold text-[var(--text-primary)]">
            {formatCost(summary?.costUsd ?? 0, billing)}
          </div>
          <div className="mt-1 flex items-center justify-between text-[10.5px] text-[var(--text-muted)]">
            <span>
              {isZh ? "今日" : "Today"} {formatCost(todaySummary?.costUsd ?? 0, billing)}
            </span>
            <span>
              {isZh ? "本月" : "Mo"} {formatCost(monthSummary?.costUsd ?? 0, billing)}
            </span>
          </div>
        </div>

        <div className="rounded-xl border border-[var(--border-subtle)] bg-[var(--bg-surface)] p-3">
          <div className="flex items-center justify-between text-[11px] text-[var(--text-muted)]">
            <span>{isZh ? "Token 消耗" : "Tokens"}</span>
            <Gauge className="h-3.5 w-3.5 opacity-70" />
          </div>
          <div className="mt-1 font-mono text-[18px] font-semibold text-[var(--text-primary)]">
            {formatTokensCompact(summary?.totalTokens ?? 0)}
          </div>
          <div className="mt-1 flex items-center justify-between font-mono text-[10.5px] text-[var(--text-muted)]">
            <span>
              In {formatTokensCompact(summary?.promptTokens ?? 0)} · Out{" "}
              {formatTokensCompact(summary?.completionTokens ?? 0)}
            </span>
            {(summary?.cacheHitRatio ?? 0) > 0 && (
              <span className="text-emerald-400">
                {Math.round((summary?.cacheHitRatio ?? 0) * 100)}%
              </span>
            )}
          </div>
        </div>

        <div className="rounded-xl border border-[var(--border-subtle)] bg-[var(--bg-surface)] p-3">
          <div className="flex items-center justify-between text-[11px] text-[var(--text-muted)]">
            <span>{isZh ? "网络流量" : "Traffic"}</span>
            <Activity className="h-3.5 w-3.5 opacity-70" />
          </div>
          <div className="mt-1 font-mono text-[18px] font-semibold text-[var(--text-primary)]">
            {formatBytesCompact(summary?.totalBytes ?? 0)}
          </div>
          <div className="mt-1 flex items-center gap-2 font-mono text-[10.5px] text-[var(--text-muted)]">
            <span className="inline-flex items-center gap-0.5">
              <ArrowUp className="h-2.5 w-2.5" />
              {formatBytesCompact(summary?.requestBytes ?? 0)}
            </span>
            <span className="inline-flex items-center gap-0.5">
              <ArrowDown className="h-2.5 w-2.5" />
              {formatBytesCompact(summary?.responseBytes ?? 0)}
            </span>
          </div>
        </div>

        <div className="rounded-xl border border-[var(--border-subtle)] bg-[var(--bg-surface)] p-3">
          <div className="flex items-center justify-between text-[11px] text-[var(--text-muted)]">
            <span>{isZh ? "调用与延迟" : "Calls & Latency"}</span>
            <Sliders className="h-3.5 w-3.5 opacity-70" />
          </div>
          <div className="mt-1 flex items-baseline gap-1.5">
            <span className="font-mono text-[18px] font-semibold text-[var(--text-primary)]">
              {summary?.requests ?? 0}
            </span>
            <span className="font-mono text-[11px] text-[var(--text-muted)]">
              avg {formatLatency(summary?.avgLatencyMs ?? 0)}
            </span>
          </div>
          <div className="mt-1 flex items-center justify-between text-[10.5px] text-[var(--text-muted)]">
            <span>
              {isZh
                ? `主 ${snapshot?.byRole.primary.requests ?? 0} · 子 ${snapshot?.byRole.subagent.requests ?? 0}`
                : `M ${snapshot?.byRole.primary.requests ?? 0} · S ${snapshot?.byRole.subagent.requests ?? 0}`}
            </span>
            {(summary?.errorRequests ?? 0) > 0 || (summary?.retries ?? 0) > 0 ? (
              <span className="font-mono text-amber-400">
                {isZh
                  ? `重试 ${summary?.retries ?? 0} / 错 ${summary?.errorRequests ?? 0}`
                  : `R ${summary?.retries ?? 0} / E ${summary?.errorRequests ?? 0}`}
              </span>
            ) : (
              <span className="text-emerald-400">100%</span>
            )}
          </div>
        </div>
      </div>

      {/* 14-Day Trend Bar Chart */}
      <div className="rounded-xl border border-[var(--border-subtle)] bg-[var(--bg-surface)] p-3">
        <div className="mb-2 flex flex-wrap items-center justify-between gap-2">
          <div className="flex items-center gap-2">
            <span className="text-[12px] font-medium text-[var(--text-primary)]">
              {isZh ? "近 14 天趋势" : "14-Day Trend"}
            </span>
            {hoveredPoint && (
              <span className="font-mono text-[11px] text-[var(--text-muted)]">
                {hoveredPoint.date} · {hoveredPoint.requests} {isZh ? "次" : "req"} ·{" "}
                {formatCost(hoveredPoint.costUsd, billing)} · {formatTokensCompact(hoveredPoint.totalTokens)} tok ·{" "}
                {formatBytesCompact(hoveredPoint.totalBytes)}
              </span>
            )}
          </div>
          <div className="flex items-center gap-1 rounded-md border border-[var(--border-subtle)] bg-[var(--bg-elevated)] p-0.5 text-[10.5px]">
            {(
              [
                { id: "cost", label: isZh ? "费用" : "Cost" },
                { id: "tokens", label: "Tokens" },
                { id: "traffic", label: isZh ? "流量" : "Traffic" },
              ] as const
            ).map((m) => (
              <button
                key={m.id}
                type="button"
                onClick={() => setChartMetric(m.id)}
                className={`rounded px-2 py-0.5 transition ${
                  chartMetric === m.id
                    ? "bg-[var(--bg-active)] font-medium text-[var(--text-primary)]"
                    : "text-[var(--text-muted)] hover:text-[var(--text-primary)]"
                }`}
              >
                {m.label}
              </button>
            ))}
          </div>
        </div>

        <div className="flex h-20 items-end gap-1.5 pt-2">
          {dailySeries.map((pt) => {
            const val =
              chartMetric === "cost"
                ? pt.costUsd
                : chartMetric === "tokens"
                  ? pt.totalTokens
                  : pt.totalBytes;
            const pct = maxChartVal > 0 ? Math.max(val > 0 ? 6 : 2, Math.round((val / maxChartVal) * 100)) : 2;
            const active = hoveredPoint?.date === pt.date;
            return (
              <div
                key={pt.date}
                onMouseEnter={() => setHoveredDate(pt.date)}
                className="group flex h-full flex-1 flex-col items-center justify-end gap-1"
              >
                <div className="flex w-full flex-1 items-end">
                  <div
                    className={`w-full rounded-t transition-all ${
                      val === 0
                        ? "bg-[var(--bg-hover)]"
                        : active
                          ? "bg-emerald-400"
                          : "bg-emerald-400/55 group-hover:bg-emerald-400/85"
                    }`}
                    style={{ height: `${pct}%` }}
                  />
                </div>
                <span className="font-mono text-[9px] text-[var(--text-muted)]">
                  {pt.date.slice(8)}
                </span>
              </div>
            );
          })}
        </div>
      </div>

      {/* Sub-navigation Tabs */}
      <div className="flex items-center gap-1 border-b border-[var(--border-subtle)] pb-1.5">
        {(
          [
            { id: "models", label: isZh ? `按模型 (${snapshot?.byModel.length ?? 0})` : `Models (${snapshot?.byModel.length ?? 0})` },
            { id: "sessions", label: isZh ? `按会话 (${snapshot?.byConversation.length ?? 0})` : `Sessions (${snapshot?.byConversation.length ?? 0})` },
            { id: "ledger", label: isZh ? `调用明细 (${snapshot?.recentRecords.length ?? 0})` : `Ledger (${snapshot?.recentRecords.length ?? 0})` },
            { id: "pricing", label: isZh ? "计费单价与预算" : "Pricing & Budget" },
          ] as const
        ).map((st) => (
          <button
            key={st.id}
            type="button"
            onClick={() => { setSubView(st.id); setError(""); }}
            className={`rounded-md px-2.5 py-1 text-[11.5px] font-medium transition ${
              subView === st.id
                ? "bg-[var(--bg-active)] text-[var(--text-primary)]"
                : "text-[var(--text-muted)] hover:bg-[var(--bg-hover)] hover:text-[var(--text-primary)]"
            }`}
          >
            {st.label}
          </button>
        ))}
      </div>

      {/* Sub-view 1: By Model */}
      {subView === "models" && (
        <div className="overflow-x-auto rounded-xl border border-[var(--border-subtle)] bg-[var(--bg-surface)]">
          {!snapshot || snapshot.byModel.length === 0 ? (
            <div className="py-8 text-center text-[12px] text-[var(--text-muted)]">
              {isZh ? "该时间段暂无模型调用记录" : "No model calls recorded in this range."}
            </div>
          ) : (
            <table className="w-full text-left text-[11.5px]">
              <thead className="border-b border-[var(--border-subtle)] text-[10.5px] text-[var(--text-muted)]">
                <tr>
                  <th className="px-3 py-2 font-medium">{isZh ? "模型 / 供应商" : "Model / Provider"}</th>
                  <th className="px-2 py-2 text-right font-medium">{isZh ? "调用" : "Calls"}</th>
                  <th className="px-2 py-2 text-right font-medium">Tokens (In/Out)</th>
                  <th className="px-2 py-2 text-right font-medium">{isZh ? "流量" : "Traffic"}</th>
                  <th className="px-2 py-2 text-right font-medium">{isZh ? "均延" : "Avg"}</th>
                  <th className="px-2 py-2 text-right font-medium">{isZh ? "费用" : "Cost"}</th>
                  <th className="px-2 py-2 text-right font-medium">{isZh ? "单价" : "Rate"}</th>
                </tr>
              </thead>
              <tbody className="divide-y divide-[var(--border-subtle)]">
                {snapshot.byModel.map((row) => (
                  <tr key={row.key} className="hover:bg-[var(--bg-hover)]/50">
                    <td className="px-3 py-2">
                      <div className="font-mono font-medium text-[var(--text-primary)]">{row.model}</div>
                      <div className="text-[10px] text-[var(--text-muted)]">{row.providerName}</div>
                    </td>
                    <td className="px-2 py-2 text-right font-mono text-[var(--text-secondary)]">
                      {row.requests}
                      {row.retries > 0 && (
                        <span className="ml-1 text-[10px] text-amber-400">+{row.retries}</span>
                      )}
                    </td>
                    <td className="px-2 py-2 text-right font-mono text-[var(--text-secondary)]">
                      <div>{formatTokensCompact(row.totalTokens)}</div>
                      <div className="text-[10px] text-[var(--text-muted)]">
                        {formatTokensCompact(row.promptTokens)} / {formatTokensCompact(row.completionTokens)}
                        {row.cachedPromptTokens > 0 && (
                          <span className="ml-1 text-emerald-400">
                            ({Math.round(row.cacheHitRatio * 100)}% hit)
                          </span>
                        )}
                      </div>
                    </td>
                    <td className="px-2 py-2 text-right font-mono text-[var(--text-secondary)]">
                      <div>{formatBytesCompact(row.totalBytes)}</div>
                      <div className="text-[10px] text-[var(--text-muted)]">
                        ↑{formatBytesCompact(row.requestBytes)} ↓{formatBytesCompact(row.responseBytes)}
                      </div>
                    </td>
                    <td className="px-2 py-2 text-right font-mono text-[var(--text-muted)]">
                      {formatLatency(row.avgLatencyMs)}
                    </td>
                    <td className="px-2 py-2 text-right font-mono font-medium text-[var(--text-primary)]">
                      {formatCost(row.costUsd, billing)}
                    </td>
                    <td className="px-2 py-2 text-right">
                      <button
                        type="button"
                        onClick={() =>
                          openQuickEditPrice(
                            row.model,
                            row.pricing.inputPerMillionUsd,
                            row.pricing.cachedInputPerMillionUsd,
                            row.pricing.outputPerMillionUsd
                          )
                        }
                        title={
                          isZh
                            ? `$${row.pricing.inputPerMillionUsd}/1M 输入 · $${row.pricing.outputPerMillionUsd}/1M 输出（点击自定义）`
                            : `$${row.pricing.inputPerMillionUsd}/1M in · $${row.pricing.outputPerMillionUsd}/1M out (click to override)`
                        }
                        className="rounded border border-[var(--border-subtle)] px-1.5 py-0.5 text-[10px] text-[var(--text-secondary)] transition hover:border-[var(--border-focus)] hover:text-[var(--text-primary)]"
                      >
                        {pricingBadge(row.pricing.source)}
                      </button>
                    </td>
                  </tr>
                ))}
              </tbody>
            </table>
          )}
        </div>
      )}

      {/* Sub-view 2: By Conversation / Session */}
      {subView === "sessions" && (
        <div className="overflow-x-auto rounded-xl border border-[var(--border-subtle)] bg-[var(--bg-surface)]">
          {!snapshot || snapshot.byConversation.length === 0 ? (
            <div className="py-8 text-center text-[12px] text-[var(--text-muted)]">
              {isZh ? "该时间段暂无会话消耗记录" : "No session usage recorded in this range."}
            </div>
          ) : (
            <table className="w-full text-left text-[11.5px]">
              <thead className="border-b border-[var(--border-subtle)] text-[10.5px] text-[var(--text-muted)]">
                <tr>
                  <th className="px-3 py-2 font-medium">{isZh ? "会话" : "Session"}</th>
                  <th className="px-2 py-2 text-right font-medium">{isZh ? "主/子/压缩" : "M/S/C"}</th>
                  <th className="px-2 py-2 text-right font-medium">Tokens</th>
                  <th className="px-2 py-2 text-right font-medium">{isZh ? "流量" : "Traffic"}</th>
                  <th className="px-2 py-2 text-right font-medium">{isZh ? "费用" : "Cost"}</th>
                  <th className="px-3 py-2 text-right font-medium">{isZh ? "最近活跃" : "Last Active"}</th>
                </tr>
              </thead>
              <tbody className="divide-y divide-[var(--border-subtle)]">
                {snapshot.byConversation.map((row) => (
                  <tr key={row.conversationId} className="hover:bg-[var(--bg-hover)]/50">
                    <td className="max-w-[200px] truncate px-3 py-2 font-medium text-[var(--text-primary)]">
                      {row.title}
                    </td>
                    <td className="px-2 py-2 text-right font-mono text-[var(--text-secondary)]">
                      {row.primaryRequests}/{row.subagentRequests}/{row.compactionRequests}
                    </td>
                    <td className="px-2 py-2 text-right font-mono text-[var(--text-secondary)]">
                      {formatTokensCompact(row.totalTokens)}
                    </td>
                    <td className="px-2 py-2 text-right font-mono text-[var(--text-secondary)]">
                      {formatBytesCompact(row.totalBytes)}
                    </td>
                    <td className="px-2 py-2 text-right font-mono font-medium text-[var(--text-primary)]">
                      {formatCost(row.costUsd, billing)}
                    </td>
                    <td className="px-3 py-2 text-right font-mono text-[10.5px] text-[var(--text-muted)]">
                      {formatTimeShort(row.lastUsedAt)}
                    </td>
                  </tr>
                ))}
              </tbody>
            </table>
          )}
        </div>
      )}

      {/* Sub-view 3: Recent Call Ledger */}
      {subView === "ledger" && (
        <div className="overflow-x-auto rounded-xl border border-[var(--border-subtle)] bg-[var(--bg-surface)]">
          {!snapshot || snapshot.recentRecords.length === 0 ? (
            <div className="py-8 text-center text-[12px] text-[var(--text-muted)]">
              {isZh ? "暂无调用明细" : "No call records yet."}
            </div>
          ) : (
            <table className="w-full text-left text-[11px]">
              <thead className="border-b border-[var(--border-subtle)] text-[10px] text-[var(--text-muted)]">
                <tr>
                  <th className="px-2.5 py-2 font-medium">{isZh ? "时间" : "Time"}</th>
                  <th className="px-2 py-2 font-medium">{isZh ? "角色" : "Role"}</th>
                  <th className="px-2 py-2 font-medium">{isZh ? "模型" : "Model"}</th>
                  <th className="px-2 py-2 text-right font-medium">Tokens</th>
                  <th className="px-2 py-2 text-right font-medium">{isZh ? "流量" : "Traffic"}</th>
                  <th className="px-2 py-2 text-right font-medium">{isZh ? "延迟" : "Latency"}</th>
                  <th className="px-2.5 py-2 text-right font-medium">{isZh ? "费用" : "Cost"}</th>
                </tr>
              </thead>
              <tbody className="divide-y divide-[var(--border-subtle)]">
                {snapshot.recentRecords.map((rec) => (
                  <tr key={rec.id} className="hover:bg-[var(--bg-hover)]/50">
                    <td className="whitespace-nowrap px-2.5 py-1.5 font-mono text-[10.5px] text-[var(--text-muted)]">
                      <span
                        className={`mr-1.5 inline-block h-1.5 w-1.5 rounded-full ${
                          rec.status === "ok"
                            ? "bg-emerald-400"
                            : rec.status === "error"
                              ? "bg-rose-400"
                              : "bg-amber-400"
                        }`}
                      />
                      {formatTimeShort(rec.timestamp)}
                    </td>
                    <td className="px-2 py-1.5">
                      <span className="rounded bg-[var(--bg-hover)] px-1.5 py-0.5 text-[10px] text-[var(--text-secondary)]">
                        {roleBadge(rec.role)}
                      </span>
                    </td>
                    <td className="max-w-[155px] truncate px-2 py-1.5 font-mono text-[var(--text-primary)]" title={rec.errorMessage || rec.model}>
                      {rec.model}
                    </td>
                    <td className="whitespace-nowrap px-2 py-1.5 text-right font-mono text-[var(--text-secondary)]">
                      {formatTokensCompact(rec.totalTokens)}
                      {rec.estimated && (
                        <span className="ml-1 text-[9.5px] text-[var(--text-muted)]">~</span>
                      )}
                    </td>
                    <td className="whitespace-nowrap px-2 py-1.5 text-right font-mono text-[var(--text-muted)]">
                      {formatBytesCompact(rec.totalBytes)}
                    </td>
                    <td className="whitespace-nowrap px-2 py-1.5 text-right font-mono text-[var(--text-muted)]">
                      {formatLatency(rec.latencyMs)}
                      {rec.retryCount > 0 && (
                        <span className="ml-1 text-[10px] text-amber-400">r{rec.retryCount}</span>
                      )}
                    </td>
                    <td className="whitespace-nowrap px-2.5 py-1.5 text-right font-mono font-medium text-[var(--text-primary)]">
                      {formatCost(rec.costUsd, billing)}
                    </td>
                  </tr>
                ))}
              </tbody>
            </table>
          )}
        </div>
      )}

      {/* Sub-view 4: Pricing & Budget Settings */}
      {subView === "pricing" && (
        <div className="space-y-3">
          {/* Exchange Rate & Budgets */}
          <div className="rounded-xl border border-[var(--border-subtle)] bg-[var(--bg-surface)] p-3.5 space-y-3">
            <div className="text-[12px] font-semibold text-[var(--text-primary)]">
              {isZh ? "币种、汇率与预算上限" : "Currency, Exchange Rate & Budgets"}
            </div>
            <div className="grid grid-cols-3 gap-2.5" onChange={() => { setError(""); setBudgetSaved(false); }}>
              <div>
                <label className="mb-1 block text-[11px] text-[var(--text-muted)]">
                  USD → CNY
                </label>
                <input
                  type="text"
                  inputMode="decimal"
                  aria-label="USD → CNY"
                  value={rateDraft}
                  onChange={(e) => setRateDraft(e.target.value)}
                  className="w-full rounded-lg border border-[var(--border-subtle)] bg-[var(--bg-elevated)] px-2.5 py-1.5 font-mono text-[12px] text-[var(--text-primary)] outline-none focus:border-[var(--border-focus)]"
                />
              </div>
              <div>
                <label className="mb-1 block text-[11px] text-[var(--text-muted)]">
                  {isZh
                    ? `每日预算 (${billing?.currency ?? "CNY"})`
                    : `Daily Budget (${billing?.currency ?? "CNY"})`}
                </label>
                <input
                  type="text"
                  inputMode="decimal"
                  placeholder={isZh ? "不限" : "Unlimited"}
                  aria-label={isZh ? "每日预算" : "Daily Budget"}
                  value={dailyBudgetDraft}
                  onChange={(e) => setDailyBudgetDraft(e.target.value)}
                  className="w-full rounded-lg border border-[var(--border-subtle)] bg-[var(--bg-elevated)] px-2.5 py-1.5 font-mono text-[12px] text-[var(--text-primary)] outline-none focus:border-[var(--border-focus)]"
                />
              </div>
              <div>
                <label className="mb-1 block text-[11px] text-[var(--text-muted)]">
                  {isZh
                    ? `每月预算 (${billing?.currency ?? "CNY"})`
                    : `Monthly Budget (${billing?.currency ?? "CNY"})`}
                </label>
                <input
                  type="text"
                  inputMode="decimal"
                  placeholder={isZh ? "不限" : "Unlimited"}
                  aria-label={isZh ? "每月预算" : "Monthly Budget"}
                  value={monthlyBudgetDraft}
                  onChange={(e) => setMonthlyBudgetDraft(e.target.value)}
                  className="w-full rounded-lg border border-[var(--border-subtle)] bg-[var(--bg-elevated)] px-2.5 py-1.5 font-mono text-[12px] text-[var(--text-primary)] outline-none focus:border-[var(--border-focus)]"
                />
              </div>
            </div>
            <div className="flex items-center justify-between">
              <span className="text-[11px] text-[var(--text-muted)]">
                {isZh
                  ? `已内置 ${snapshot?.builtinPricingCount ?? 40}+ 主流模型单价；超预算时顶部状态栏会高亮提醒。`
                  : `${snapshot?.builtinPricingCount ?? 40}+ built-in model rates included; TopBar highlights if budget exceeded.`}
              </span>
              <button
                type="button"
                onClick={() => void handleSaveBudget()}
                className="rounded-lg bg-[var(--bg-active)] px-3 py-1.5 text-[11.5px] font-medium text-[var(--text-primary)] transition hover:opacity-90"
              >
                {budgetSaved ? (isZh ? "已保存" : "Saved") : isZh ? "保存预算" : "Save"}
              </button>
            </div>
          </div>

          {/* Custom Model Pricing Overrides */}
          <div className="rounded-xl border border-[var(--border-subtle)] bg-[var(--bg-surface)] p-3.5 space-y-3">
            <div className="text-[12px] font-semibold text-[var(--text-primary)]">
              {isZh ? "自定义模型单价（USD / 百万 Tokens）" : "Custom Model Pricing (USD / 1M Tokens)"}
            </div>
            <div className="grid grid-cols-12 gap-2">
              <input
                type="text"
                placeholder={isZh ? "模型 ID / 前缀 (如 gpt-4o)" : "Model pattern (e.g. gpt-4o)"}
                value={rulePattern}
                onChange={(e) => setRulePattern(e.target.value)}
                className="col-span-4 rounded-lg border border-[var(--border-subtle)] bg-[var(--bg-elevated)] px-2.5 py-1.5 font-mono text-[11.5px] text-[var(--text-primary)] outline-none focus:border-[var(--border-focus)]"
              />
              <input
                type="text"
                inputMode="decimal"
                placeholder={isZh ? "输入 $/1M" : "Input $/1M"}
                value={ruleInput}
                onChange={(e) => setRuleInput(e.target.value)}
                className="col-span-2 rounded-lg border border-[var(--border-subtle)] bg-[var(--bg-elevated)] px-2 py-1.5 font-mono text-[11.5px] text-[var(--text-primary)] outline-none focus:border-[var(--border-focus)]"
              />
              <input
                type="text"
                inputMode="decimal"
                placeholder={isZh ? "缓存 $/1M" : "Cache $/1M"}
                value={ruleCached}
                onChange={(e) => setRuleCached(e.target.value)}
                className="col-span-2 rounded-lg border border-[var(--border-subtle)] bg-[var(--bg-elevated)] px-2 py-1.5 font-mono text-[11.5px] text-[var(--text-primary)] outline-none focus:border-[var(--border-focus)]"
              />
              <input
                type="text"
                inputMode="decimal"
                placeholder={isZh ? "输出 $/1M" : "Output $/1M"}
                value={ruleOutput}
                onChange={(e) => setRuleOutput(e.target.value)}
                className="col-span-2 rounded-lg border border-[var(--border-subtle)] bg-[var(--bg-elevated)] px-2 py-1.5 font-mono text-[11.5px] text-[var(--text-primary)] outline-none focus:border-[var(--border-focus)]"
              />
              <button
                type="button"
                onClick={() => void handleAddPricingRule()}
                className="col-span-2 inline-flex items-center justify-center gap-1 rounded-lg bg-[var(--bg-active)] px-2 py-1.5 text-[11.5px] font-medium text-[var(--text-primary)] transition hover:opacity-90"
              >
                <Plus className="h-3 w-3" />
                <span>{isZh ? "保存" : "Add"}</span>
              </button>
            </div>

            {billing && billing.customPricing.length > 0 ? (
              <div className="divide-y divide-[var(--border-subtle)] rounded-lg border border-[var(--border-subtle)] bg-[var(--bg-elevated)]">
                {billing.customPricing.map((rule) => (
                  <div
                    key={rule.modelPattern}
                    className="flex items-center justify-between px-3 py-1.5 text-[11.5px]"
                  >
                    <span className="font-mono font-medium text-[var(--text-primary)]">
                      {rule.modelPattern}
                    </span>
                    <div className="flex items-center gap-3 font-mono text-[11px] text-[var(--text-secondary)]">
                      <span>In ${rule.inputPerMillionUsd}</span>
                      <span>
                        Cache ${rule.cachedInputPerMillionUsd ?? Number((rule.inputPerMillionUsd * 0.25).toFixed(4))}
                      </span>
                      <span>Out ${rule.outputPerMillionUsd}</span>
                      <button
                        type="button"
                        onClick={() => void saveChange(() => deleteModelPricing(rule.modelPattern))}
                        className="text-[var(--text-muted)] transition hover:text-rose-400"
                        title={isZh ? "删除自定义单价" : "Delete custom rate"}
                      >
                        <Trash2 className="h-3.5 w-3.5" />
                      </button>
                    </div>
                  </div>
                ))}
              </div>
            ) : (
              <div className="text-[11px] text-[var(--text-muted)]">
                {isZh
                  ? "暂未设置自定义单价。私有部署、自定义中转站或新模型可在此配置精确价格（立即重算历史账单）。"
                  : "No custom overrides yet. Add custom rates for private relays or new models (recalculates history immediately)."}
              </div>
            )}
          </div>
        </div>
      )}
    </div>
  );
};
