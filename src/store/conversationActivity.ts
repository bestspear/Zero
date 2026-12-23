import type { Conversation, SubagentViewState, TimelineMessage, ToolCallBlock, TrackedTaskSnapshot } from "../types/agent";

type Subagents = Record<string, SubagentViewState>;

export function resolveRootConversationId(id: string, subagents: Subagents): string {
  if (!subagents[id]) return id;
  const visited = new Set<string>();
  while (id && subagents[id]) {
    if (visited.has(id)) return "";
    visited.add(id);
    id = subagents[id].parentConversationId;
  }
  return id;
}

export function isSubagentWaitingApproval(sub: SubagentViewState): boolean {
  return (
    sub.status === "running" &&
    sub.messages.some(
      (message) =>
        message.status === "waiting_approval" ||
        message.blocks.some((block) => block.kind === "approval" && block.status === "pending")
    )
  );
}

export function conversationSubagents(conversationId: string, subagents: Subagents) {
  return Object.values(subagents)
    .filter((sub) => resolveRootConversationId(sub.id, subagents) === conversationId)
    .sort((a, b) => {
      // Streaming deltas change updatedAt constantly. Keep live stop buttons in place.
      if (a.status === "running" && b.status === "running") return a.startedAt - b.startedAt;
      if (a.status === "running") return -1;
      if (b.status === "running") return 1;
      return b.updatedAt - a.updatedAt;
    });
}

export function conversationCommands(
  conversationId: string,
  tasks: TrackedTaskSnapshot[],
  subagents: Subagents
) {
  return tasks.filter(
    (task) =>
      task.status === "running" &&
      (task.kind === "command" || task.kind === "mcp") &&
      resolveRootConversationId(task.callbackSessionId, subagents) === conversationId
  );
}

function* recentCommands(messages: TimelineMessage[]) {
  for (let i = messages.length - 1; i >= 0; i--) {
    const message = messages[i];
    if (message?.role !== "assistant" || !Array.isArray(message.blocks)) continue;
    for (let j = message.blocks.length - 1; j >= 0; j--) {
      const block = message.blocks[j];
      // Plan, skill and subagent events also carry the generic MCP icon.
      // Only the task manager can confirm whether a command is still running.
      if (block?.kind !== "tool_call" || block.status === "running" || typeof block.name !== "string") continue;
      const isCommand = block.name === "exec" || block.name === "exec_callback";
      const isMcp =
        block.name === "mcp" ||
        block.name === "mcp_callback" ||
        (block.category === "mcp" && (block.name.includes("/") || block.name.startsWith("mcp__")));
      if (isCommand || isMcp) yield block;
    }
  }
}

function dispatchedTaskId(block: ToolCallBlock): string | undefined {
  if (!block.input?.background) return;
  try {
    // Archived entries keep just the task ID from the dispatch result.
    const id = block.output ? JSON.parse(block.output)?.taskId : block.input.taskId;
    return typeof id === "string" ? id : undefined;
  } catch {
    // Plain-text failures still belong in the history.
    return;
  }
}

const shortLabel = (text: string) => text.length > 256 ? text.slice(0, 255) + "…" : text;

// Keep the recent-command list usable without retaining tool logs, patches,
// arbitrary MCP inputs or large embedded scripts in the workspace snapshot.
export function indexHistoryCommands(messages: TimelineMessage[]): ToolCallBlock[] {
  const commands: ToolCallBlock[] = [];
  for (const block of recentCommands(messages)) {
    const input: ToolCallBlock["input"] = {};
    if (typeof block.input?.command === "string") input.command = shortLabel(block.input.command);
    const taskId = dispatchedTaskId(block);
    if (taskId) {
      input.background = true;
      input.taskId = taskId;
    }
    commands.push({
      kind: "tool_call", id: block.id, name: block.name, category: block.category,
      summary: shortLabel(block.summary || block.name), status: block.status, input,
      archivedDetail: block.archivedDetail, inherited: block.inherited,
      startedAt: block.startedAt, durationMs: block.durationMs,
    });
    if (commands.length === 30) break;
  }
  return commands;
}

export function commandHistory(conversation: Conversation | undefined, active: TrackedTaskSnapshot[]) {
  const liveIds = new Set(active.map((task) => task.id));
  const history = Array.from(recentCommands(conversation?.messages ?? []));
  const pages = conversation?.historyPages ?? [];
  for (let i = pages.length - 1; i >= 0; i--) {
    const commands = pages[i]?.commands;
    if (!Array.isArray(commands)) continue;
    for (const block of commands) {
      if (block?.kind === "tool_call" && block.status !== "running") history.push(block);
    }
  }
  if (!liveIds.size) return history;
  return history.filter(block => {
    const taskId = dispatchedTaskId(block);
    return !taskId || !liveIds.has(taskId);
  });
}

export function backgroundActivity(tasks: TrackedTaskSnapshot[], subagents: Subagents) {
  const running = new Set<string>();
  const waitingApproval = new Map<string, string>();
  for (const task of tasks) {
    if (task.status === "running") {
      running.add(resolveRootConversationId(task.callbackSessionId, subagents));
    }
  }
  for (const sub of Object.values(subagents)) {
    if (sub.status !== "running") continue;
    const root = resolveRootConversationId(sub.id, subagents);
    running.add(root);
    if (isSubagentWaitingApproval(sub) && !waitingApproval.has(root)) {
      waitingApproval.set(root, sub.id);
    }
  }
  return { running, waitingApproval };
}
