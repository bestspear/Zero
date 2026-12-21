import { ipcMain } from "electron";
import type { AgentBridge } from "../agentBridge";
import type {
  AgentConfig,
  BillingSettings,
  ModelPricingRule,
  ProviderConfig,
  UsageTimeRange,
} from "../agent/types";
import type { IpcServices } from "./services";

export function registerSettingsIpc(services: Pick<IpcServices, "agentBridge">) {
  ipcMain.handle("agent:getRuntimeInfo", () => services.agentBridge?.getRuntimeInfo() ?? null);
  ipcMain.handle("agent:getConfig", () => services.agentBridge?.getConfig() ?? null);
  ipcMain.handle("agent:updateConfig", (_e, patch: Partial<AgentConfig>) =>
    services.agentBridge?.updateConfig(patch) ?? null
  );
  ipcMain.handle("agent:upsertProvider", (_e, provider: ProviderConfig) =>
    services.agentBridge?.upsertProvider(provider) ?? null
  );
  ipcMain.handle("agent:deleteProvider", (_e, providerId: string) =>
    services.agentBridge?.deleteProvider(providerId) ?? null
  );
  ipcMain.handle(
    "agent:setActiveModel",
    (_e, providerId: string, modelId: string) =>
      services.agentBridge?.setActiveModel(providerId, modelId) ?? null
  );
  ipcMain.handle(
    "agent:setSessionModel",
    (_e, conversationId: string, providerId: string, modelId: string) =>
      services.agentBridge?.setSessionModel(conversationId, providerId, modelId) ?? false
  );
  ipcMain.handle(
    "agent:fetchProviderModels",
    (_e, params: Parameters<AgentBridge["fetchModelsForProvider"]>[0]) =>
      services.agentBridge?.fetchModelsForProvider(params) ?? null
  );
  ipcMain.handle("agent:listCoreTools", () => services.agentBridge?.listCoreTools() ?? []);
  ipcMain.handle("agent:getSkills", () => services.agentBridge?.getSkillsSnapshot() ?? null);
  ipcMain.handle("agent:deleteSkill", (_e, id: string) =>
    services.agentBridge?.deleteSkill(id) ?? false
  );

  // MCP Server Management
  ipcMain.handle("agent:listMcpServers", () => services.agentBridge?.listMcpServers() ?? []);
  ipcMain.handle(
    "agent:upsertMcpServer",
    (_e, server: Parameters<AgentBridge["upsertMcpServer"]>[0]) =>
      services.agentBridge?.upsertMcpServer(server) ?? []
  );
  ipcMain.handle("agent:importMcpJson", (_e, rawJson: string) =>
    services.agentBridge
      ? services.agentBridge.importMcpJson(rawJson)
      : { servers: [], imported: [], errors: [{ id: "bridge", error: "AgentBridge unavailable" }] }
  );
  ipcMain.handle("agent:connectMcpServer", (_e, idOrName: string) => {
    if (!services.agentBridge) throw new Error("AgentBridge unavailable");
    return services.agentBridge.connectMcpServer(idOrName);
  });
  ipcMain.handle("agent:disconnectMcpServer", (_e, idOrName: string) =>
    services.agentBridge?.disconnectMcpServer(idOrName) ?? []
  );
  ipcMain.handle("agent:removeMcpServer", (_e, idOrName: string) =>
    services.agentBridge?.removeMcpServer(idOrName) ?? []
  );

  // Billing, Traffic & Usage Statistics
  ipcMain.handle("agent:getUsageSnapshot", (_e, range?: UsageTimeRange) =>
    services.agentBridge?.getUsageSnapshot(range) ?? null
  );
  ipcMain.handle("agent:updateBillingSettings", (_e, patch: Partial<BillingSettings>) =>
    services.agentBridge?.updateBillingSettings(patch) ?? null
  );
  ipcMain.handle("agent:upsertModelPricing", (_e, rule: ModelPricingRule) =>
    services.agentBridge?.upsertModelPricing(rule) ?? null
  );
  ipcMain.handle("agent:deleteModelPricing", (_e, modelPattern: string) =>
    services.agentBridge?.deleteModelPricing(modelPattern) ?? null
  );
  ipcMain.handle("agent:clearUsage", (_e, conversationId?: string) =>
    services.agentBridge?.clearUsage(conversationId) ?? null
  );
  ipcMain.handle("agent:exportUsage", (_e, format: "json" | "csv", range?: UsageTimeRange) =>
    services.agentBridge?.exportUsage(format, range) ?? ""
  );
}
