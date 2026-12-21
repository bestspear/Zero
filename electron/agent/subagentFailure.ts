import type { AgentSessionRecord, CallbackEnvelope } from "./types";

// Retain the initial finding and the most recent progress before a crash.
export function taskExcerpt(text: string, maxChars: number): string {
  if (text.length <= maxChars) return text;
  const marker = "\n... [truncated] ...\n";
  const head = Math.floor((maxChars - marker.length) / 2);
  return text.slice(0, head) + marker + text.slice(head + marker.length - maxChars);
}

// Include visible text and action names only. Never forward private thinking
// or raw tool arguments from a worker to the main conversation.
export function subagentProgress(session: AgentSessionRecord) {
  let partialOutput = "";
  let lastAction = "";
  for (let i = session.middleMessages.length - 1; i >= 0; --i) {
    const message = session.middleMessages[i];
    if (message.role !== "assistant") continue;
    if (!partialOutput) partialOutput = message.content.trim();
    if (!lastAction && message.toolCalls?.length) {
      lastAction = message.toolCalls
        .map(tc => tc.name + (tc.args?.action ? "." + String(tc.args.action) : ""))
        .join(", ");
    }
    if (partialOutput && lastAction) break;
  }
  return { partialOutput: partialOutput || session.lastOutput?.trim(), lastAction };
}

// TaskManager does not survive a process restart. Queue a durable, idempotent
// failure notice on the root, the only session that can resume after restart.
export function interruptedWorkerCallback(
  worker: AgentSessionRecord,
  root: AgentSessionRecord
): CallbackEnvelope {
  const { partialOutput, lastAction } = subagentProgress(worker);
  const taskId = worker.taskId || worker.id;
  const error = root.lastRunConfig?.locale === "en-US"
    ? "The desktop process interrupted this worker. It is no longer running. Inspect saved work before retrying."
    : "应用退出时子 Agent 执行中断，当前已停止。请先核对已有进度，再决定是否重试。";
  const durationMs = Math.max(0, Date.now() - worker.createdAt);
  return {
    id: "cb-interrupted-" + worker.id,
    taskId,
    sourceSessionId: worker.id,
    targetSessionId: root.id,
    kind: "subagent",
    label: worker.title,
    status: "failed",
    summary: worker.title + " · " + error,
    createdAt: Date.now(),
    payload: {
      taskId, kind: "subagent", subagentSessionId: worker.id,
      status: "failed", error, durationMs,
      result: {
        taskId, subagentSessionId: worker.id, status: "failed", error, durationMs,
        ...(partialOutput ? { partialOutput: taskExcerpt(partialOutput, 3000) } : {}),
        ...(lastAction ? { lastAction: taskExcerpt(lastAction, 400) } : {}),
        finalPlan: worker.currentPlan,
      },
    },
  };
}
