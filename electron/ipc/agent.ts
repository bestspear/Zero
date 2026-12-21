import { ipcMain } from "electron";
import type { AgentBridge, AgentRunRequest } from "../agentBridge";
import type { IpcServices } from "./services";

export function registerAgentIpc(services: Pick<IpcServices, "agentBridge">) {
  ipcMain.handle("agent:getContextSnapshot", (_e, conversationId: string) =>
    services.agentBridge?.getContextSnapshot(conversationId) ?? null
  );
  ipcMain.handle("agent:compactSession", (_e, conversationId: string) =>
    services.agentBridge?.compactSession(conversationId) ?? null
  );
  ipcMain.handle("agent:listSessions", (_e, limit?: number) =>
    services.agentBridge?.listSessions(limit) ?? []
  );
  ipcMain.handle("agent:listSubagentSessions", (_e, parentConversationId?: string) =>
    services.agentBridge?.listSubagentSessions(parentConversationId) ?? []
  );
  ipcMain.handle("agent:forkSession", (_e, sourceId: string, targetId: string, title: string) =>
    services.agentBridge?.forkSession(sourceId, targetId, title) ?? null
  );
  ipcMain.handle("agent:renameSession", (_e, id: string, title: string) =>
    services.agentBridge?.renameSession(id, title)
  );
  ipcMain.handle("agent:deleteSession", (_e, conversationId: string) =>
    services.agentBridge?.deleteSession(conversationId) ?? { deletedIds: [] }
  );
  ipcMain.handle("agent:attachRenderer", () =>
    services.agentBridge?.attachRenderer() ?? { activeRuns: [], events: [] }
  );
  ipcMain.handle("agent:listActiveRuns", () => services.agentBridge?.listActiveRuns() ?? []);

  ipcMain.handle("agent:startRun", (_e, request: AgentRunRequest) =>
    services.agentBridge?.startRun(request)
  );
  ipcMain.handle(
    "agent:interjectSession",
    (
      _e,
      conversationId: string,
      payload: Parameters<AgentBridge["interjectSession"]>[1]
    ) => services.agentBridge?.interjectSession(conversationId, payload) ?? { ok: false, mode: "run_now" }
  );
  ipcMain.handle(
    "agent:cancelInterjection",
    (_e, conversationId: string, interjectionId: string) =>
      services.agentBridge?.cancelInterjection(conversationId, interjectionId) ?? {
        ok: false,
        removed: false,
      }
  );
  ipcMain.handle("agent:cancelRun", (_e, runId: string, conversationId?: string) =>
    services.agentBridge?.cancelRun(runId, conversationId)
  );
  ipcMain.handle("agent:cancelSession", (_e, conversationId: string, runId?: string) =>
    services.agentBridge?.cancelSession(conversationId, runId)
  );
  ipcMain.handle("agent:listTasks", (_e, conversationId?: string) =>
    services.agentBridge?.listRunningTasks(conversationId) ?? []
  );
  ipcMain.handle("agent:retryModelNow", (_e, id: string) =>
    services.agentBridge?.retryModelNow(id) ?? false
  );
  ipcMain.handle("agent:networkRestored", () => services.agentBridge?.networkRestored());
  ipcMain.handle("agent:cancelTask", (_e, taskId: string) =>
    services.agentBridge?.cancelTask(taskId) ?? false
  );
  ipcMain.handle("agent:listResumableSessions", () =>
    services.agentBridge?.listResumableSessions() ?? []
  );
  ipcMain.handle("agent:triggerAutoResume", () =>
    services.agentBridge?.triggerAutoResume() ?? { autoResumedIds: [], resumable: [] }
  );
  ipcMain.handle(
    "agent:resumeSession",
    (
      _e,
      conversationId: string,
      overrides?: Parameters<AgentBridge["resumeSession"]>[2]
    ) => services.agentBridge?.resumeSession(conversationId, "user_resume", overrides) ?? { started: false }
  );
  ipcMain.handle(
    "agent:resolveApproval",
    (
      _e,
      payload: {
        runId: string;
        conversationId: string;
        approvalId: string;
        decision: "approved" | "rejected";
      }
    ) =>
      services.agentBridge?.resolveApproval(
        payload.runId,
        payload.conversationId,
        payload.approvalId,
        payload.decision
      )
  );
}
