import type { BillingSettings, SessionUsageTotal } from "../types/agent";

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

export function formatUsageCost(
  usage: Pick<SessionUsageTotal, "costUsd" | "requests" | "unpricedRequests"> | undefined,
  billing: BillingSettings | undefined,
  isZh: boolean,
): string {
  const amount = formatCost(usage?.costUsd ?? 0, billing);
  if (!usage?.unpricedRequests) return amount;
  if (usage.unpricedRequests === usage.requests) return isZh ? "未设置单价" : "Pricing needed";
  return isZh ? `${amount} + 未定价` : `${amount} + unpriced`;
}
