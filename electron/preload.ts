import { contextBridge, ipcRenderer, webUtils } from "electron";

const desktopApi = {
  platform: process.platform,
  setLocale: (locale: "zh-CN" | "en-US") => ipcRenderer.send("app:setLocale", locale),
  workspace: {
    getDroppedFilePath: (file: File) => webUtils.getPathForFile(file),
    getDefault: () => ipcRenderer.invoke("workspace:getDefault"),
    resolveFolder: (folder: string) => ipcRenderer.invoke("workspace:resolveFolder", folder),
    confirmRemoval: (message: string, detail: string, zh: boolean) =>
      ipcRenderer.invoke("workspace:confirmRemoval", message, detail, zh),
    pickFolder: (defaultPath?: string, title?: string) =>
      ipcRenderer.invoke("workspace:pickFolder", defaultPath, title),
    pickFiles: (defaultPath?: string, title?: string) =>
      ipcRenderer.invoke("workspace:pickFiles", defaultPath, title),
    listDir: (root: string, relPath?: string | null) =>
      ipcRenderer.invoke("workspace:listDir", root, relPath),
    readFile: (root: string, relPath: string) =>
      ipcRenderer.invoke("workspace:readFile", root, relPath),
    checkFiles: (root: string, paths: string[]) =>
      ipcRenderer.invoke("workspace:checkFiles", root, paths),
    findByName: (root: string, name: string) =>
      ipcRenderer.invoke("workspace:findByName", root, name),
    previewFile: (
      root: string,
      targetPath: string,
      options?: { line?: number; endLine?: number }
    ) => ipcRenderer.invoke("workspace:previewFile", root, targetPath, options),
    savePastedImage: (payload: {
      dataBase64: string;
      mimeType?: string;
      suggestedName?: string;
    }) => ipcRenderer.invoke("workspace:savePastedImage", payload),
    searchFiles: (root: string, query: string, limit?: number) =>
      ipcRenderer.invoke("workspace:searchFiles", root, query, limit),
  },
  agent: {
    getRuntimeInfo: () => ipcRenderer.invoke("agent:getRuntimeInfo"),
    getConfig: () => ipcRenderer.invoke("agent:getConfig"),
    updateConfig: (patch: Record<string, unknown>) =>
      ipcRenderer.invoke("agent:updateConfig", patch),
    upsertProvider: (provider: Record<string, unknown>) =>
      ipcRenderer.invoke("agent:upsertProvider", provider),
    deleteProvider: (providerId: string) =>
      ipcRenderer.invoke("agent:deleteProvider", providerId),
    setActiveModel: (providerId: string, modelId: string) =>
      ipcRenderer.invoke("agent:setActiveModel", providerId, modelId),
    setSessionModel: (conversationId: string, providerId: string, modelId: string) =>
      ipcRenderer.invoke("agent:setSessionModel", conversationId, providerId, modelId),
    fetchProviderModels: (params: Record<string, unknown>) =>
      ipcRenderer.invoke("agent:fetchProviderModels", params),
    listCoreTools: () => ipcRenderer.invoke("agent:listCoreTools"),
    getSkills: () => ipcRenderer.invoke("agent:getSkills"),
    deleteSkill: (id: string) => ipcRenderer.invoke("agent:deleteSkill", id),
    getContextSnapshot: (conversationId: string) =>
      ipcRenderer.invoke("agent:getContextSnapshot", conversationId),
    compactSession: (conversationId: string) =>
      ipcRenderer.invoke("agent:compactSession", conversationId),
    listSessions: (limit?: number) => ipcRenderer.invoke("agent:listSessions", limit),
    listSubagentSessions: (parentConversationId?: string) =>
      ipcRenderer.invoke("agent:listSubagentSessions", parentConversationId),
    renameSession: (id: string, title: string) => ipcRenderer.invoke("agent:renameSession", id, title),
    deleteSession: (conversationId: string) =>
      ipcRenderer.invoke("agent:deleteSession", conversationId),
    attachRenderer: () => ipcRenderer.invoke("agent:attachRenderer"),
    listActiveRuns: () => ipcRenderer.invoke("agent:listActiveRuns"),
    listMcpServers: () => ipcRenderer.invoke("agent:listMcpServers"),
    upsertMcpServer: (server: Record<string, unknown>) =>
      ipcRenderer.invoke("agent:upsertMcpServer", server),
    importMcpJson: (rawJson: string) => ipcRenderer.invoke("agent:importMcpJson", rawJson),
    connectMcpServer: (idOrName: string) => ipcRenderer.invoke("agent:connectMcpServer", idOrName),
    disconnectMcpServer: (idOrName: string) =>
      ipcRenderer.invoke("agent:disconnectMcpServer", idOrName),
    removeMcpServer: (idOrName: string) => ipcRenderer.invoke("agent:removeMcpServer", idOrName),
    startRun: (request: unknown) => ipcRenderer.invoke("agent:startRun", request),
    interjectSession: (
      conversationId: string,
      payload: {
        id: string;
        prompt: string;
        mode?: "planning" | "auto" | "fast";
        attachments?: Array<{ id?: string; name: string; path: string; kind: string; mimeType?: string }>;
      }
    ) => ipcRenderer.invoke("agent:interjectSession", conversationId, payload),
    cancelInterjection: (conversationId: string, interjectionId: string) =>
      ipcRenderer.invoke("agent:cancelInterjection", conversationId, interjectionId),
    cancelRun: (runId: string, conversationId?: string) =>
      ipcRenderer.invoke("agent:cancelRun", runId, conversationId),
    cancelSession: (conversationId: string, runId?: string) =>
      ipcRenderer.invoke("agent:cancelSession", conversationId, runId),
    listTasks: (conversationId?: string) => ipcRenderer.invoke("agent:listTasks", conversationId),
    cancelTask: (taskId: string) => ipcRenderer.invoke("agent:cancelTask", taskId),
    listResumableSessions: () => ipcRenderer.invoke("agent:listResumableSessions"),
    getUsageSnapshot: (range?: "today" | "7d" | "30d" | "all") =>
      ipcRenderer.invoke("agent:getUsageSnapshot", range),
    updateBillingSettings: (patch: Record<string, unknown>) =>
      ipcRenderer.invoke("agent:updateBillingSettings", patch),
    upsertModelPricing: (rule: Record<string, unknown>) =>
      ipcRenderer.invoke("agent:upsertModelPricing", rule),
    deleteModelPricing: (modelPattern: string) =>
      ipcRenderer.invoke("agent:deleteModelPricing", modelPattern),
    clearUsage: (conversationId?: string) =>
      ipcRenderer.invoke("agent:clearUsage", conversationId),
    exportUsage: (format: "json" | "csv", range?: "today" | "7d" | "30d" | "all") =>
      ipcRenderer.invoke("agent:exportUsage", format, range),
    triggerAutoResume: () => ipcRenderer.invoke("agent:triggerAutoResume"),
    resumeSession: (conversationId: string, overrides?: Record<string, unknown>) =>
      ipcRenderer.invoke("agent:resumeSession", conversationId, overrides),
    resolveApproval: (payload: {
      runId: string;
      conversationId: string;
      approvalId: string;
      decision: "approved" | "rejected";
    }) => ipcRenderer.invoke("agent:resolveApproval", payload),
    onEvent: (listener: (event: unknown) => void) => {
      const handler = (_e: Electron.IpcRendererEvent, data: unknown) => listener(data);
      ipcRenderer.on("agent://event", handler);
      return () => ipcRenderer.removeListener("agent://event", handler);
    },
    onSkillsChanged: (listener: (snapshot: unknown) => void) => {
      const handler = (_e: Electron.IpcRendererEvent, data: unknown) => listener(data);
      ipcRenderer.on("agent://skills-changed", handler);
      return () => ipcRenderer.removeListener("agent://skills-changed", handler);
    },
    onMcpChanged: (listener: (servers: unknown) => void) => {
      const handler = (_e: Electron.IpcRendererEvent, data: unknown) => listener(data);
      ipcRenderer.on("agent://mcp-changed", handler);
      return () => ipcRenderer.removeListener("agent://mcp-changed", handler);
    },
    onTasksChanged: (listener: (tasks: unknown) => void) => {
      const handler = (_e: Electron.IpcRendererEvent, data: unknown) => listener(data);
      ipcRenderer.on("agent://tasks-changed", handler);
      return () => ipcRenderer.removeListener("agent://tasks-changed", handler);
    },
    onResumableChanged: (listener: (sessions: unknown) => void) => {
      const handler = (_e: Electron.IpcRendererEvent, data: unknown) => listener(data);
      ipcRenderer.on("agent://resumable-changed", handler);
      return () => ipcRenderer.removeListener("agent://resumable-changed", handler);
    },
    onUsageChanged: (listener: (snapshot: unknown) => void) => {
      const handler = (_e: Electron.IpcRendererEvent, data: unknown) => listener(data);
      ipcRenderer.on("agent://usage-changed", handler);
      return () => ipcRenderer.removeListener("agent://usage-changed", handler);
    },
  },
  browser: {
    getState: () => ipcRenderer.invoke("browser:getState"),
    getSessionInfo: () => ipcRenderer.invoke("browser:getSessionInfo"),
    listTools: () => ipcRenderer.invoke("browser:listTools"),
    attachView: (bounds: { x: number; y: number; width: number; height: number }) =>
      ipcRenderer.invoke("browser:attachView", bounds),
    setBounds: (bounds: { x: number; y: number; width: number; height: number }) =>
      ipcRenderer.invoke("browser:setBounds", bounds),
    detachView: () => ipcRenderer.invoke("browser:detachView"),
    createTab: (mode: "webview" | "headless", url?: string) =>
      ipcRenderer.invoke("browser:createTab", mode, url),
    closeTab: (tabId: string) => ipcRenderer.invoke("browser:closeTab", tabId),
    switchTab: (tabId: string) => ipcRenderer.invoke("browser:switchTab", tabId),
    navigate: (url: string, tabId?: string, mode?: "webview" | "headless") =>
      ipcRenderer.invoke("browser:navigate", url, tabId, mode),
    goBack: (tabId?: string) => ipcRenderer.invoke("browser:goBack", tabId),
    goForward: (tabId?: string) => ipcRenderer.invoke("browser:goForward", tabId),
    reload: (tabId?: string) => ipcRenderer.invoke("browser:reload", tabId),
    toggleDevTools: (tabId?: string) => ipcRenderer.invoke("browser:toggleDevTools", tabId),
    executeTool: (name: string, args?: Record<string, unknown>) =>
      ipcRenderer.invoke("browser:executeTool", name, args ?? {}),
    clearSession: (options: { cookies?: boolean; cache?: boolean }) =>
      ipcRenderer.invoke("browser:clearSession", options),
    onStateChange: (listener: (state: unknown) => void) => {
      const handler = (_e: Electron.IpcRendererEvent, data: unknown) => listener(data);
      ipcRenderer.on("browser://state", handler);
      return () => ipcRenderer.removeListener("browser://state", handler);
    },
  },
  shell: {
    openExternal: (url: string) => ipcRenderer.invoke("shell:openExternal", url),
    openPath: (root: string, targetPath: string) =>
      ipcRenderer.invoke("shell:openPath", root, targetPath),
    showItemInFolder: (root: string, targetPath: string) =>
      ipcRenderer.invoke("shell:showItemInFolder", root, targetPath),
  },
};

contextBridge.exposeInMainWorld("zeroDesktop", desktopApi);
