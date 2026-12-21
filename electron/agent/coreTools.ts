import type { NativeMcpToolRef } from "./mcpManager";
import type { CoreToolSchema } from "./types";
import type { CoreTool, ToolExecutionContext, ToolExecutionOutput } from "./tools/contracts";
import { executeTrackedMcpToolCall } from "./tools/mcpCall";
import { artifactTool } from "./tools/artifact";
import { browserTool } from "./tools/browser";
import { computerTool } from "./tools/computer";
import { execTool } from "./tools/exec";
import { fsTool } from "./tools/fs";
import { mcpTool } from "./tools/mcp";
import { planTool } from "./tools/plan";
import { sessionTool } from "./tools/session";
import { skillTool } from "./tools/skill";
import { subagentTool } from "./tools/subagent";
import { waitTool } from "./tools/wait";

export type {
  SpawnSubagentParams,
  SpawnSubagentResult,
  ToolExecutionContext,
  ToolExecutionOutput,
} from "./tools/contracts";
export { toolArgsForHistory } from "./tools/artifact";

// Registration order is part of the serialized tool list sent to the model.
const tools = new Map<string, CoreTool>();
for (const tool of [
  browserTool,
  fsTool,
  computerTool,
  skillTool,
  execTool,
  sessionTool,
  artifactTool,
  planTool,
  subagentTool,
  waitTool,
  mcpTool,
]) {
  const { name } = tool.schema;
  if (tools.has(name)) throw new Error("Duplicate core tool: " + name);
  tools.set(name, tool);
}

/** Core tool definitions are included in every unrestricted model request. */
export const CORE_TOOL_SCHEMAS: CoreToolSchema[] = Array.from(tools.values(), tool => tool.schema);

export async function executeCoreTool(
  name: string,
  args: Record<string, unknown>,
  ctx: ToolExecutionContext
): Promise<ToolExecutionOutput> {
  try {
    const ensureCurrent = () => {
      ctx.signal.throwIfAborted();
      if (ctx.session.role === "primary" && ctx.session.pendingInterjections?.length) {
        throw new Error("Skipped because the user sent a new instruction.");
      }
    };
    ensureCurrent();
    // Native MCP tool dispatch (`mcp__<server>__<tool>`)
    const nativeMcpRef: NativeMcpToolRef | null = ctx.mcpManager?.resolveNativeTool(name) ?? null;
    if (nativeMcpRef) {
      return await executeTrackedMcpToolCall(
        {
          server: nativeMcpRef.serverId,
          tool: nativeMcpRef.toolName,
          callArgs: args || {},
        },
        ctx
      );
    }

    const tool = tools.get(name);
    if (tool) return await tool.execute(args, ctx, ensureCurrent);
    return {
      ok: false,
      category: "mcp",
      summary: `${name}`,
      output: `Unknown core tool: ${name}`,
    };
  } catch (error) {
    return {
      ok: false,
      category: "mcp",
      summary: `${name}`,
      output: error instanceof Error ? error.message : String(error),
    };
  }
}
