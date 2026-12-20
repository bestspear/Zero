import { TRANSLATIONS } from "../i18n/translations";
import type { AgentEvent, AgentRunRequest } from "../types/agent";
import type { AgentRuntime } from "./AgentRuntime";

/**
 * Bridges frontend requests to Electron Main's real AgentLoopEngine.
 * Event streaming is subscribed globally once in `useAppStore.initAgent()` so BOTH
 * user-initiated runs AND async callback wakeup runs stream seamlessly without duplicates.
 */
export class ElectronAgentRuntime implements AgentRuntime {
  readonly id = "electron-ipc-bridge" as const;
  readonly name = "Zero Agent Loop (Electron)";
  readonly description =
    "Full Agent Loop with 5 pinned core modules, progressive 3-layer Skills, LLM compaction, 9 core tools, and subagent/command callbacks.";

  async startRun(
    request: AgentRunRequest,
    emit: (event: AgentEvent) => void
  ): Promise<void> {
    const locale = request.locale ?? "zh-CN";
    const t = TRANSLATIONS[locale].store;

    if (!window.zeroDesktop) {
      emit({
        type: "run_started",
        runId: request.runId,
        conversationId: request.conversationId,
        timestamp: Date.now(),
      });
      emit({
        type: "run_error",
        runId: request.runId,
        conversationId: request.conversationId,
        timestamp: Date.now(),
        message: t.desktopRequiredError,
      });
      return;
    }

    try {
      await window.zeroDesktop.agent.startRun(request);
    } catch (error) {
      emit({
        type: "run_error",
        runId: request.runId,
        conversationId: request.conversationId,
        timestamp: Date.now(),
        message: t.failedStartRun(String(error)),
      });
    }
  }

  async cancelRun(runId: string, conversationId?: string): Promise<void> {
    if (!window.zeroDesktop) return;
    await window.zeroDesktop.agent.cancelRun(runId, conversationId);
  }

  async resolveApproval(
    runId: string,
    conversationId: string,
    approvalId: string,
    decision: "approved" | "rejected"
  ): Promise<void> {
    if (!window.zeroDesktop) return;
    await window.zeroDesktop.agent.resolveApproval({
      runId,
      conversationId,
      approvalId,
      decision,
    });
  }
}
