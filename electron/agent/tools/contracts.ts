import type { BrowserEngine } from "../../browserEngine";
import type { BrowserReveal } from "../../../shared/contracts/browser";
import type { McpManager } from "../mcpManager";
import type { SessionStore } from "../sessionStore";
import type { SkillStore } from "../skillStore";
import type { TaskManager } from "../taskManager";
import type { AgentSessionRecord, CoreToolSchema, ImageAttachmentRef, PinnedCoreOverrides, PlanStep } from "../types";

export const ARTIFACT_KINDS = ["plan", "report", "walkthrough", "code"] as const;

export interface SpawnSubagentParams {
  title: string;
  task: string;
  initialPlan: PlanStep[];
  pinnedOverrides: PinnedCoreOverrides;
  blocking: boolean;
  autoCallback: boolean;
}

export interface SpawnSubagentResult {
  taskId: string;
  subagentSessionId: string;
  status: "running" | "completed" | "failed" | "cancelled";
  detachedByInterjection?: boolean;
  detachedByFailure?: string;
  finalOutput?: string;
  partialOutput?: string;
  lastAction?: string;
  finalPlan?: PlanStep[];
  durationMs?: number;
  error?: string;
}

export interface ToolExecutionContext {
  session: AgentSessionRecord;
  workspacePath: string;
  mode: string;
  autoApprove?: boolean;
  fullAccess?: boolean;
  signal: AbortSignal;
  /** Check the shared per-turn limit before parallel reads allocate image buffers. */
  reserveImageSlot?: () => void;
  browserEngine: BrowserEngine;
  browserOwner?: BrowserReveal;
  skillStore: SkillStore;
  sessionStore: SessionStore;
  taskManager: TaskManager;
  mcpManager?: McpManager;
  spawnSubagent: (params: SpawnSubagentParams) => Promise<SpawnSubagentResult>;
  requestApproval: (info: {
    title: string;
    description: string;
    command?: string;
    risk: "low" | "medium" | "high";
  }) => Promise<"approved" | "rejected">;
  onPlanUpdated: (steps: PlanStep[]) => void;
  onSkillsChanged: () => void;
  onOutputDelta?: (liveOutput: string) => void;
}

export interface ToolExecutionOutput {
  ok: boolean;
  /** Validated pixels for the next model call only. Never store in tool text or UI events. */
  image?: ImageAttachmentRef;
  subagentFailed?: boolean;
  output: string;
  category: "file" | "search" | "terminal" | "edit" | "mcp" | "web";
  summary: string;
  /** Delivered to the UI separately from the model's tool result. */
  artifact?: {
    id: string;
    title: string;
    kind: (typeof ARTIFACT_KINDS)[number];
    summary: string;
    content: string;
  };
  diff?: {
    filePath: string;
    additions: number;
    deletions: number;
    patch: string;
  };
}

/** Keep the model-facing schema beside the implementation that handles it. */
export interface CoreTool {
  readonly schema: CoreToolSchema;
  execute(
    args: Record<string, unknown>,
    ctx: ToolExecutionContext,
    ensureCurrent: () => void
  ): Promise<ToolExecutionOutput>;
}
