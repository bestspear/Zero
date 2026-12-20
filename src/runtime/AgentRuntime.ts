import type { AgentEvent, AgentRunRequest, RuntimeAdapterId } from "../types/agent";

/**
 * Decoupled Agent Loop Runtime Contract.
 *
 * The UI subscribes purely to structured `AgentEvent` emissions coming from
 * the Electron main-process AgentLoopEngine (`electron/agent/agentLoop.ts`).
 */
export interface AgentRuntime {
  readonly id: RuntimeAdapterId;
  readonly name: string;
  readonly description: string;
  startRun(request: AgentRunRequest, emit: (event: AgentEvent) => void): Promise<void>;
  cancelRun(runId: string, conversationId?: string): Promise<void>;
  resolveApproval(
    runId: string,
    conversationId: string,
    approvalId: string,
    decision: "approved" | "rejected"
  ): Promise<void>;
}
