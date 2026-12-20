import type { Conversation, SubagentViewState, ToolCallBlock, TrackedTaskSnapshot } from "../types/agent";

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

export function commandHistory(conversation: Conversation | undefined, active: TrackedTaskSnapshot[]) {
  const liveIds = new Set(active.map((task) => task.id));
  const history: ToolCallBlock[] = [];
  for (const message of conversation?.messages ?? []) {
    if (message.role !== "assistant") continue;
    for (const block of message.blocks) {
      // Plan, skill and subagent events also carry the generic MCP icon.
      // Only the task manager can confirm whether a command is still running.
      if (block.kind !== "tool_call" || block.status === "running") continue;
      const isCommand = block.name === "exec" || block.name === "exec_callback";
      const isMcp =
        block.name === "mcp" ||
        block.name === "mcp_callback" ||
        (block.category === "mcp" && (block.name.includes("/") || block.name.startsWith("mcp__")));
      if (!isCommand && !isMcp) continue;
      if (liveIds.size && block.input.background && block.output) {
        try {
          if (liveIds.has(JSON.parse(block.output)?.taskId)) continue;
        } catch {
          // Plain-text failures still belong in the history.
        }
      }
      history.push(block);
    }
  }
  return history.reverse();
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
