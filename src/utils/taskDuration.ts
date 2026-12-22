import type { SubagentViewState } from "../types/agent";

/** Completed commands retain millisecond precision. Live timers tick once a second. */
export function formatTaskDuration(ms: number, mode: "tool" | "subagent" | "live" = "tool"): string {
  if (!Number.isFinite(ms)) return "—";
  const elapsed = Math.max(0, ms);
  if (mode === "tool" && elapsed < 1000) return `${Math.floor(elapsed)}ms`;
  if (mode === "subagent" && elapsed > 0 && elapsed < 100) return "<0.1s";

  if (mode !== "live" && elapsed < 60_000) {
    const tenths = Math.round(elapsed / 100);
    if (tenths < 600) return `${(tenths / 10).toFixed(1)}s`;
    return "1m";
  }

  const total = Math.floor(elapsed / 1000);
  const hours = Math.floor(total / 3600);
  const minutes = Math.floor(total / 60) % 60;
  const seconds = total % 60;
  const parts = [];
  if (hours) parts.push(`${hours}h`);
  if (minutes) parts.push(`${minutes}m`);
  if (seconds || !parts.length) parts.push(`${seconds}s`);
  return parts.join(" ");
}

export function formatSubagentDuration(sub: SubagentViewState, now: number): string {
  return sub.status === "running"
    ? formatTaskDuration(now - sub.startedAt, "live")
    : formatTaskDuration(sub.updatedAt - sub.startedAt, "subagent");
}
