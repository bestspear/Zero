import { shallow } from "zustand/vanilla/shallow";
import type { Conversation, Project, SubagentViewState, TrackedTaskSnapshot } from "../types/agent";
import { backgroundActivity } from "./conversationActivity";
import { getConversationUserOrderTime } from "./useAppStore";

// Keep the composer and window chrome independent of streaming message bodies.
export function activeSessionInfo(state: { conversations: Conversation[]; activeConversationId: string }) {
  const c = state.conversations.find(item => item.id === state.activeConversationId);
  if (!c) return undefined;
  const { id, status, title, currentPlan, workspacePath, providerId, modelId, liveFocus, liveRetry, loopRound } = c;
  return {
    id, status, title, currentPlan, workspacePath, providerId, modelId, liveFocus, liveRetry, loopRound,
    hasMessages: Boolean(c.messages?.length),
  };
}

export type SidebarSession = Pick<Conversation,
  "id" | "title" | "titleColor" | "unreadCompletion" | "projectId" | "pinned" | "status" | "createdAt"
> & { lastUserInputAt: number };

type BackgroundActivity = ReturnType<typeof backgroundActivity>;

export function sidebarActivity(row: SidebarSession, activity: BackgroundActivity) {
  if (row.status === "waiting_approval" || activity.waitingApproval.has(row.id)) return "waiting_approval";
  if (row.status === "running" || activity.running.has(row.id)) return "running";
  return "idle";
}

// Input is already sorted by user activity. Live sessions never consume a recent slot.
export function visibleProjectSessions(rows: SidebarSession[], project: Project, activity: BackgroundActivity) {
  if (project.collapsed) return [];
  if (!project.compactSessions) return project.sessionLimit ? rows.slice(0, project.sessionLimit) : rows;
  let recent = 0;
  return rows.filter(row => sidebarActivity(row, activity) !== "idle" || recent++ < 2);
}

export function createSidebarSelector() {
  let previous: Conversation[] | undefined;
  let rows: SidebarSession[] = [];
  return ({ conversations }: { conversations: Conversation[] }) => {
    if (conversations === previous) return rows;
    const next = conversations.map((conversation, index) => {
      if (conversation === previous?.[index]) return rows[index];
      const { id, title, titleColor, unreadCompletion, projectId, pinned, status, createdAt } = conversation;
      const row = {
        id, title, titleColor, unreadCompletion, projectId, pinned, status, createdAt,
        lastUserInputAt: getConversationUserOrderTime(conversation),
      };
      return shallow(rows[index], row) ? rows[index] : row;
    });
    previous = conversations;
    if (!shallow(next, rows)) rows = next;
    return rows;
  };
}

type ActivityState = {
  runningTasks: TrackedTaskSnapshot[];
  subagentsById: Record<string, SubagentViewState>;
};

// Share a single walk of the subagent tree across the sidebar, header and composer.
let lastTasks: ActivityState["runningTasks"] | undefined;
let lastAgents: ActivityState["subagentsById"] | undefined;
let activity = backgroundActivity([], {});
export function selectBackgroundActivity({ runningTasks, subagentsById }: ActivityState) {
  if (runningTasks !== lastTasks || subagentsById !== lastAgents) {
    lastTasks = runningTasks;
    lastAgents = subagentsById;
    const next = backgroundActivity(runningTasks, subagentsById);
    if (!shallow(next.running, activity.running) || !shallow(next.waitingApproval, activity.waitingApproval)) {
      activity = next;
    }
  }
  return activity;
}
