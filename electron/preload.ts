import { contextBridge, ipcRenderer, webUtils } from "electron";
import type { ZeroDesktopAPI } from "../shared/contracts/desktop";
import {
  AGENT_EVENT_CHANNEL,
  BROWSER_STATE_CHANNEL,
  MCP_CHANGED_CHANNEL,
  RESUMABLE_CHANGED_CHANNEL,
  SKILLS_CHANGED_CHANNEL,
  TASK_COMPLETION_CLICK_CHANNEL,
  TASKS_CHANGED_CHANNEL,
  USAGE_CHANGED_CHANNEL,
} from "../shared/desktopEvents";

// Older renderers can feature-detect optional methods. This build must supply them all.
type Domain = Exclude<keyof ZeroDesktopAPI, "platform" | "setLocale">;
type Desktop = Required<Pick<ZeroDesktopAPI, "platform" | "setLocale">> & {
  [K in Domain]: Required<ZeroDesktopAPI[K]>;
};
type Request<D extends Domain> = {
  [K in keyof Desktop[D]]: Desktop[D][K] extends (...args: never[]) => Promise<unknown> ? K : never
}[keyof Desktop[D]] & string;

// Only these fixed closures cross the bridge. Channel names never come from a page.
function requests<D extends Domain, K extends Request<D>>(domain: D, keys: K[]) {
  return Object.fromEntries(keys.map(key => [
    key, (...args: unknown[]) => ipcRenderer.invoke(`${domain}:${key}`, ...args),
  ])) as Pick<Desktop[D], K>;
}

function subscribe<T>(channel: string, listener: (data: T) => void) {
  const handler = (_event: Electron.IpcRendererEvent, data: T) => listener(data);
  ipcRenderer.on(channel, handler);
  return () => { ipcRenderer.removeListener(channel, handler); };
}

const desktopApi: Desktop = {
  platform: process.platform,
  setLocale: locale => ipcRenderer.send("app:setLocale", locale),
  workspace: {
    // Initial hydration and explicit checkpoints must finish before returning.
    // Ordinary saves use invoke so large histories don't block typing.
    readSnapshot: () => ipcRenderer.sendSync("workspace:readSnapshot"),
    commitSnapshot: data => ipcRenderer.sendSync("workspace:commitSnapshot", data),
    ...requests("workspace", [
      "saveSnapshot", "writeHistoryPage", "readHistoryPage", "pruneHistoryPages", "recoverToolOutput",
      "getDefault", "resolveFolder", "confirmRemoval", "pickFolder", "pickFiles", "listDir",
      "readFile", "checkFiles", "findByName", "findHistoryFiles", "previewFile", "savePastedImage", "searchFiles",
    ]),
    getDroppedFilePath: file => {
      // Only native files supplied by a drop or paste have a path. Never
      // expose a method that accepts arbitrary path strings for preview access.
      const path = webUtils.getPathForFile(file);
      if (path) ipcRenderer.send("workspace:fileTransferred", path);
      return path;
    },
  },
  agent: {
    ...requests("agent", [
      "getRuntimeInfo", "getConfig", "updateConfig", "upsertProvider", "deleteProvider",
      "setActiveModel", "setSessionModel", "fetchProviderModels", "listCoreTools",
      "getSkills", "deleteSkill", "getContextSnapshot", "compactSession", "listSessions",
      "listSubagentSessions", "forkSession", "renameSession", "deleteSession", "attachRenderer", "listActiveRuns",
      "listMcpServers", "upsertMcpServer", "importMcpJson", "connectMcpServer",
      "disconnectMcpServer", "removeMcpServer", "startRun", "interjectSession",
      "cancelInterjection", "cancelRun", "cancelSession", "listTasks", "cancelTask",
      "retryModelNow", "networkRestored",
      "listResumableSessions", "triggerAutoResume", "resumeSession", "resolveApproval",
      "getUsageSnapshot", "updateBillingSettings", "upsertModelPricing", "deleteModelPricing",
      "clearUsage", "exportUsage",
    ]),
    onEvent: listener => subscribe(AGENT_EVENT_CHANNEL, listener),
    onSkillsChanged: listener => subscribe(SKILLS_CHANGED_CHANNEL, listener),
    onMcpChanged: listener => subscribe(MCP_CHANGED_CHANNEL, listener),
    onTasksChanged: listener => subscribe(TASKS_CHANGED_CHANNEL, listener),
    onResumableChanged: listener => subscribe(RESUMABLE_CHANGED_CHANNEL, listener),
    onUsageChanged: listener => subscribe(USAGE_CHANGED_CHANNEL, listener),
  },
  browser: {
    ...requests("browser", [
      "getState", "getSessionInfo", "listTools", "setActiveConversation", "attachView", "setBounds", "detachView",
      "createTab", "closeTab", "switchTab", "navigate", "goBack", "goForward", "reload",
      "toggleDevTools", "clearSession",
    ]),
    executeTool: (name, args) => ipcRenderer.invoke("browser:executeTool", name, args ?? {}),
    onStateChange: listener => subscribe(BROWSER_STATE_CHANNEL, listener),
  },
  shell: {
    ...requests("shell", ["openExternal", "openPath", "showItemInFolder", "notifyTaskCompletion"]),
    onTaskCompletionClick: listener => subscribe(TASK_COMPLETION_CLICK_CHANNEL, listener),
  },
};

contextBridge.exposeInMainWorld("zeroDesktop", desktopApi);
