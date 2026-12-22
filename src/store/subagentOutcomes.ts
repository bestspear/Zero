import type { AssistantBlock, CallbackEnvelope, ToolCallBlock } from "../types/agent";

// Live callbacks and older saved blocks can carry the elapsed time in the
// title. Keep it in the same field as other tools, even if output was trimmed.
export function normalizeCallbackTiming(block: ToolCallBlock): ToolCallBlock {
  if (block.status !== "success" ||
      (block.name !== "subagent_callback" && block.name !== "exec_callback" && block.name !== "mcp_callback")) {
    return block;
  }
  const suffix = /」已完成 \((\d+)ms\)$/.exec(block.summary);
  if (!suffix) return block;
  return {
    ...block,
    summary: block.summary.slice(0, suffix.index) + "」已完成",
    durationMs: block.durationMs ?? Number(suffix[1]),
  };
}

export function callbackBlock(cb: CallbackEnvelope): ToolCallBlock {
  return normalizeCallbackTiming({
    kind: "tool_call",
    id: `cb-block-${cb.id}`,
    name: cb.kind === "command" ? "exec_callback" : `${cb.kind}_callback`,
    category: cb.kind === "command" ? "terminal" : "mcp",
    summary: cb.summary,
    input: {
      taskId: cb.taskId,
      targetSessionId: cb.targetSessionId,
      sourceSessionId: cb.sourceSessionId,
      label: cb.label,
      status: cb.status,
    },
    output: JSON.stringify(cb.payload, null, 2),
    ...(cb.status === "completed" && typeof cb.payload?.durationMs === "number"
      ? { durationMs: cb.payload.durationMs } : {}),
    status: cb.status === "failed" ? "error" : cb.status === "cancelled" ? "cancelled" : "success",
  });
}

export function hasCallback(blocks: AssistantBlock[], next: ToolCallBlock) {
  return blocks.some((b) =>
    b.id === next.id ||
    // A delivery after restart can carry a new envelope ID. A task only
    // settles once, but each progress checkpoint is a distinct event.
    (b.kind === "tool_call" && b.name === next.name && next.input.taskId &&
      b.input.taskId === next.input.taskId && b.input.targetSessionId === next.input.targetSessionId &&
      b.input.status !== "checkpoint")
  );
}

function text(value: unknown) {
  return typeof value === "string" ? value.trim() : "";
}

function record(value: unknown): Record<string, unknown> {
  return value && typeof value === "object" && !Array.isArray(value)
    ? value as Record<string, unknown> : {};
}

export function progressExcerpt(value: string, limit = 110) {
  if (value.length <= limit) return value;
  const half = Math.floor((limit - 3) / 2);
  return `${value.slice(0, half)} … ${value.slice(-half)}`;
}

// A blocking spawn returns its result directly. Both a background callback
// and a blocking wait wrap the result in a task snapshot.
export function subagentOutcomes(block: ToolCallBlock) {
  const callback = block.name === "subagent_callback";
  const wait = block.name === "wait";
  if (!callback && !wait && block.name !== "subagent") return [];
  let payload: Record<string, unknown> = {};
  try {
    if (block.output) payload = record(JSON.parse(block.output));
  } catch {
    // A legacy tool output can be truncated by the local history size cap.
    if (!wait && block.output) {
      payload.subagentSessionId = block.output.match(/"subagentSessionId"\s*:\s*"([^"]+)"/)?.[1];
      payload.status = block.output.match(/"status"\s*:\s*"([^"]+)"/)?.[1];
    }
  }
  const completed = Array.isArray(payload.completed) ? payload.completed : [];
  const allCancelled = wait && completed.length > 0 &&
    completed.every(entry => record(entry).status === "cancelled") &&
    (!Array.isArray(payload.stillRunning) || payload.stillRunning.length === 0);
  // New wait results always include failed[], even after a manual stop.
  // Acknowledged old failures remain in completed[] but must not replay.
  const results: unknown[] = !wait ? [payload]
    : allCancelled || !Array.isArray(payload.failed) ? completed : payload.failed;
  return results.flatMap(raw => {
    const snapshot = record(raw);
    const result = record(snapshot.result);
    const status = text(callback ? block.input.status : snapshot.status);
    const id = text(callback && block.input.sourceSessionId) ||
      text(snapshot.subagentSessionId) || text(result.subagentSessionId);
    if (wait && ((!allCancelled && status !== "failed") || (snapshot.kind !== "subagent" && !id))) return [];
    if (!id && status !== "failed" && status !== "cancelled") return [];
    return [{
      id, status,
      taskId: text(snapshot.taskId) || text(snapshot.id) || text(block.input.taskId),
      label: text(snapshot.label) || text(block.input.label) || text(block.input.title),
      error: text(snapshot.error) || text(result.error),
      lastAction: text(snapshot.lastAction) || text(result.lastAction),
      partialOutput: text(snapshot.partialOutput) || text(result.partialOutput),
    }];
  });
}

// Preserve machine-readable failure details if the full tool result exceeds
// the renderer cache budget. The complete transcript stays in the session.
export function compactFailureOutput(block: ToolCallBlock, limit: number) {
  const failures = subagentOutcomes(block).filter(item => item.status === "failed");
  if (!failures.length) return;
  for (const size of [512, 128, 32]) {
    const failed = failures.map(({ id, taskId, status, label, error, lastAction, partialOutput }) => ({
      subagentSessionId: id, taskId, status,
      label: progressExcerpt(label, size),
      error: progressExcerpt(error, size),
      lastAction: progressExcerpt(lastAction, size),
      partialOutput: progressExcerpt(partialOutput, size),
    }));
    const data = JSON.stringify({ ...(block.name === "wait" ? { failed } : failed[0]), truncated: true });
    if (data.length <= limit) return data;
  }
}
