import { taskExcerpt } from "../subagentFailure";

// A sliced JSON string is unusable to both the renderer and tools. On
// oversized results, shrink the payload while preserving task IDs and status.
export function taskResultJson(payload: Record<string, unknown>): string {
  const formatted = JSON.stringify(payload, null, 2);
  if (formatted.length <= 12000) return formatted;
  const summary = { ...payload, truncated: true };
  for (const limit of [10000, 3000, 600, 160, 64]) {
    const compact = JSON.stringify(summary, (key, value) => {
      if (key === "finalPlan" && Array.isArray(value) && value.length > 8) {
        return [...value].sort((a, b) => Number(b?.status === "failed") - Number(a?.status === "failed")).slice(0, 8);
      }
      if (key === "completed" && Array.isArray(value) && value === payload.completed) {
        // The failure details are already present in failed[].
        return value.map(item => item.status === "failed" ? { id: item.id, status: item.status } : item);
      }
      if (typeof value === "string") {
        return taskExcerpt(value, key === "hint" || key === "recoveryHint" ? 800 : limit);
      }
      return value;
    });
    if (compact.length <= 12000) return compact;
  }

  // Large waits can exceed the budget on metadata alone. Prioritize the
  // failed tasks over repeated results and unbounded live tool output.
  return JSON.stringify({
    truncated: true,
    failedCount: payload.failedCount,
    failed: Array.isArray(payload.failed) ? payload.failed.slice(0, 10).map(s => ({
      id: s.id, kind: s.kind, status: s.status, subagentSessionId: s.subagentSessionId,
      error: taskExcerpt(s.error || "Task failed", 120),
    })) : undefined,
    stillRunning: Array.isArray(payload.stillRunning)
      ? payload.stillRunning.slice(0, 20).map(s => ({ id: s.id, status: s.status }))
      : undefined,
    hint: "Large task list. Check the failed tasks before continuing. Query status or wait on fewer IDs for details.",
  });
}

export function summarizeTaskSnapshotForTool(
  snap: Record<string, unknown>,
  maxFieldLen = 2000
): Record<string, unknown> {
  const out: Record<string, unknown> = { ...snap };
  const cap = Math.max(300, maxFieldLen);
  if (out.result && typeof out.result === "object") {
    const r = { ...(out.result as Record<string, unknown>) };
    if (typeof r.stdout === "string" && r.stdout.length > cap) {
      r.stdout = `... [trimmed] ...\n${r.stdout.slice(-cap)}`;
    }
    if (typeof r.stderr === "string" && r.stderr.length > Math.min(1500, cap)) {
      const errCap = Math.min(1500, cap);
      r.stderr = `... [trimmed] ...\n${r.stderr.slice(-errCap)}`;
    }
    if (typeof r.partialOutput === "string") r.partialOutput = taskExcerpt(r.partialOutput, cap);
    if (typeof r.finalOutput === "string" && r.finalOutput.length > cap) {
      r.finalOutput = `${r.finalOutput.slice(0, cap)}\n... [truncated]`;
    }
    if (r.result !== undefined) {
      const str = typeof r.result === "string" ? r.result : JSON.stringify(r.result);
      if (str.length > cap) {
        r.result = `${str.slice(0, cap)}... [truncated]`;
      }
    }
    out.result = r;
  }
  if (out.liveState && typeof out.liveState === "object") {
    const lv = { ...(out.liveState as Record<string, unknown>) };
    if (typeof lv.stdoutTail === "string" && lv.stdoutTail.length > Math.min(1000, cap)) {
      lv.stdoutTail = lv.stdoutTail.slice(-Math.min(1000, cap));
    }
    if (typeof lv.stderrTail === "string" && lv.stderrTail.length > Math.min(600, cap)) {
      lv.stderrTail = lv.stderrTail.slice(-Math.min(600, cap));
    }
    out.liveState = lv;
  }
  return out;
}
