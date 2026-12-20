import { app, BrowserWindow, dialog, ipcMain, Menu, nativeImage, shell } from "electron";
import fs from "node:fs";
import path from "node:path";
import { AgentBridge, type AgentRunRequest } from "./agentBridge";
import type {
  AgentConfig,
  ConfiguredModel,
  LlmProvider,
  ProviderConfig,
} from "./agent/types";
import {
  BrowserEngine,
  type BrowserBounds,
  type BrowserTabMode,
} from "./browserEngine";
import {
  getDefaultWorkspace,
  listWorkspaceDir,
  readWorkspaceFile,
  searchWorkspaceFiles,
} from "./workspaceService";

let mainWindow: BrowserWindow | null = null;
let browserEngine: BrowserEngine | null = null;
let agentBridge: AgentBridge | null = null;

// Official app identity & atomic one-time migration from legacy `zero-agent` userData directory
app.setName("Zero");
(function ensureZeroUserDataDir() {
  try {
    const appDataDir = app.getPath("appData");
    const legacyDir = path.join(appDataDir, "zero-agent");
    const targetDir = path.join(appDataDir, "Zero");
    const tempDir = path.join(appDataDir, `Zero.migrating.${process.pid}`);
    if (fs.existsSync(legacyDir) && !fs.existsSync(targetDir)) {
      try {
        fs.cpSync(legacyDir, tempDir, {
          recursive: true,
          filter: (src) => {
            const base = path.basename(src);
            return !base.startsWith("Singleton") && base !== "lockfile";
          },
        });
        fs.renameSync(tempDir, targetDir);
      } catch (copyErr) {
        try {
          if (fs.existsSync(tempDir)) fs.rmSync(tempDir, { recursive: true, force: true });
        } catch {
          // ignore cleanup failure
        }
        throw copyErr;
      }
    }
    if (fs.existsSync(targetDir) || !fs.existsSync(legacyDir)) {
      app.setPath("userData", targetDir);
    } else {
      app.setPath("userData", legacyDir);
    }
  } catch (err) {
    console.warn("[Zero Main] userData migration skipped:", err);
  }
})();

function resolveAppIconPath(): string | undefined {
  const candidates = [
    path.join(__dirname, "../build/icons/icon.png"),
    path.join(process.resourcesPath || "", "build/icons/icon.png"),
    path.join(process.resourcesPath || "", "app.asar.unpacked/build/icons/icon.png"),
  ];
  for (const p of candidates) {
    if (p && fs.existsSync(p)) return p;
  }
  return undefined;
}

function loadAppIcon() {
  const iconPath = resolveAppIconPath();
  if (!iconPath) return undefined;
  const img = nativeImage.createFromPath(iconPath);
  return img.isEmpty() ? undefined : img;
}

function setupApplicationMenu() {
  const isMac = process.platform === "darwin";
  const template: Electron.MenuItemConstructorOptions[] = [
    ...(isMac
      ? [
          {
            label: "Zero",
            submenu: [
              { role: "about" as const, label: "About Zero" },
              { type: "separator" as const },
              { role: "services" as const },
              { type: "separator" as const },
              { role: "hide" as const, label: "Hide Zero" },
              { role: "hideOthers" as const },
              { role: "unhide" as const },
              { type: "separator" as const },
              { role: "quit" as const, label: "Quit Zero" },
            ],
          },
        ]
      : []),
    {
      label: "Edit",
      submenu: [
        { role: "undo" },
        { role: "redo" },
        { type: "separator" },
        { role: "cut" },
        { role: "copy" },
        { role: "paste" },
        { role: "selectAll" },
      ],
    },
    {
      label: "View",
      submenu: [
        { role: "reload" },
        { role: "forceReload" },
        { role: "toggleDevTools" },
        { type: "separator" },
        { role: "resetZoom" },
        { role: "zoomIn" },
        { role: "zoomOut" },
        { type: "separator" },
        { role: "togglefullscreen" },
      ],
    },
    {
      label: "Window",
      submenu: [
        { role: "minimize" },
        { role: "zoom" },
        ...(isMac
          ? [{ type: "separator" as const }, { role: "front" as const }]
          : [{ role: "close" as const }]),
      ],
    },
    {
      label: "Help",
      submenu: [
        {
          label: "Zero on GitHub",
          click: () => {
            void shell.openExternal("https://github.com/bestspear/Zero");
          },
        },
      ],
    },
  ];
  Menu.setApplicationMenu(Menu.buildFromTemplate(template));
}

function createMainWindow() {
  const isMac = process.platform === "darwin";
  const appIcon = loadAppIcon();

  mainWindow = new BrowserWindow({
    width: 1400,
    height: 880,
    minWidth: 960,
    minHeight: 640,
    backgroundColor: "#151516",
    title: "Zero",
    ...(appIcon ? { icon: appIcon } : {}),
    ...(isMac
      ? {
          titleBarStyle: "hiddenInset" as const,
          trafficLightPosition: { x: 14, y: 14 },
        }
      : {}),
    webPreferences: {
      preload: path.join(__dirname, "preload.cjs"),
      contextIsolation: true,
      nodeIntegration: false,
      sandbox: false,
    },
  });

  browserEngine = new BrowserEngine(mainWindow);
  agentBridge = new AgentBridge(mainWindow, browserEngine);

  browserEngine.onStateChange((snapshot) => {
    if (mainWindow && !mainWindow.isDestroyed()) {
      mainWindow.webContents.send("browser://state", snapshot);
    }
  });

  // Harden main window against untrusted popups or accidental external navigation
  mainWindow.webContents.setWindowOpenHandler(({ url }) => {
    if (/^https?:\/\//i.test(url)) {
      void shell.openExternal(url);
    }
    return { action: "deny" };
  });
  const devUrl = process.env.VITE_DEV_SERVER_URL;
  mainWindow.webContents.on("will-navigate", (event, url) => {
    const allowed = devUrl
      ? url.startsWith(devUrl)
      : url.startsWith("file://");
    if (!allowed) {
      event.preventDefault();
      if (/^https?:\/\//i.test(url)) {
        void shell.openExternal(url);
      }
    }
  });

  if (devUrl) {
    void mainWindow.loadURL(devUrl);
  } else {
    void mainWindow.loadFile(path.join(__dirname, "../dist/index.html"));
  }

  mainWindow.on("closed", () => {
    // Dispose agentBridge FIRST so in-flight browser tool calls abort cleanly before browserEngine tears down
    agentBridge?.dispose();
    browserEngine?.dispose();
    agentBridge = null;
    browserEngine = null;
    mainWindow = null;
  });
}

function registerIpcHandlers() {
  // Workspace
  ipcMain.handle("workspace:getDefault", () => getDefaultWorkspace());
  ipcMain.handle("workspace:pickFolder", async (_e, defaultPath?: string, title?: string) => {
    if (!mainWindow || mainWindow.isDestroyed()) return null;
    const result = await dialog.showOpenDialog(mainWindow, {
      title: title || "选择文件夹",
      defaultPath,
      properties: ["openDirectory", "createDirectory"],
    });
    if (result.canceled || result.filePaths.length === 0) return null;
    const selected = result.filePaths[0];
    return {
      path: selected,
      name: path.basename(selected) || selected,
    };
  });
  ipcMain.handle("workspace:pickFiles", async (_e, defaultPath?: string, title?: string) => {
    if (!mainWindow || mainWindow.isDestroyed()) return [];
    const result = await dialog.showOpenDialog(mainWindow, {
      title: title || "选择文件",
      defaultPath,
      properties: ["openFile", "multiSelections"],
    });
    return result.canceled ? [] : result.filePaths;
  });
  ipcMain.handle("workspace:listDir", (_e, root: string, relPath?: string | null) =>
    listWorkspaceDir(root, relPath)
  );
  ipcMain.handle("workspace:readFile", (_e, root: string, relPath: string) =>
    readWorkspaceFile(root, relPath)
  );
  ipcMain.handle(
    "workspace:searchFiles",
    (_e, root: string, query: string, limit?: number) =>
      searchWorkspaceFiles(root, query, limit)
  );

  // Agent Bridge & Context/Skill Management
  ipcMain.handle("agent:getRuntimeInfo", () => agentBridge?.getRuntimeInfo() ?? null);
  ipcMain.handle("agent:getConfig", () => agentBridge?.getConfig() ?? null);
  ipcMain.handle("agent:updateConfig", (_e, patch: Partial<AgentConfig>) =>
    agentBridge?.updateConfig(patch) ?? null
  );
  ipcMain.handle("agent:upsertProvider", (_e, provider: ProviderConfig) =>
    agentBridge?.upsertProvider(provider) ?? null
  );
  ipcMain.handle("agent:deleteProvider", (_e, providerId: string) =>
    agentBridge?.deleteProvider(providerId) ?? null
  );
  ipcMain.handle(
    "agent:setActiveModel",
    (_e, providerId: string, modelId: string) =>
      agentBridge?.setActiveModel(providerId, modelId) ?? null
  );
  ipcMain.handle(
    "agent:setSessionModel",
    (_e, conversationId: string, providerId: string, modelId: string) =>
      agentBridge?.setSessionModel(conversationId, providerId, modelId) ?? false
  );
  ipcMain.handle(
    "agent:fetchProviderModels",
    (
      _e,
      params: {
        providerId?: string;
        protocol: LlmProvider;
        baseUrl: string;
        apiKey: string;
        existingModels?: ConfiguredModel[];
      }
    ) => agentBridge?.fetchModelsForProvider(params) ?? null
  );
  ipcMain.handle("agent:listCoreTools", () => agentBridge?.listCoreTools() ?? []);
  ipcMain.handle("agent:getSkills", () => agentBridge?.getSkillsSnapshot() ?? null);
  ipcMain.handle("agent:deleteSkill", (_e, id: string) =>
    agentBridge?.deleteSkill(id) ?? false
  );
  ipcMain.handle("agent:getContextSnapshot", (_e, conversationId: string) =>
    agentBridge?.getContextSnapshot(conversationId) ?? null
  );
  ipcMain.handle("agent:compactSession", (_e, conversationId: string) =>
    agentBridge?.compactSession(conversationId) ?? null
  );
  ipcMain.handle("agent:listSessions", (_e, limit?: number) =>
    agentBridge?.listSessions(limit) ?? []
  );
  ipcMain.handle("agent:listSubagentSessions", (_e, parentConversationId?: string) =>
    agentBridge?.listSubagentSessions(parentConversationId) ?? []
  );
  ipcMain.handle("agent:deleteSession", (_e, conversationId: string) =>
    agentBridge?.deleteSession(conversationId) ?? { deletedIds: [] }
  );
  ipcMain.handle("agent:listActiveRuns", () => agentBridge?.listActiveRuns() ?? []);
  // MCP Server Management
  ipcMain.handle("agent:listMcpServers", () => agentBridge?.listMcpServers() ?? []);
  ipcMain.handle(
    "agent:upsertMcpServer",
    (_e, server: Record<string, unknown>) =>
      agentBridge?.upsertMcpServer(server as Parameters<NonNullable<typeof agentBridge>["upsertMcpServer"]>[0]) ?? []
  );
  ipcMain.handle("agent:importMcpJson", (_e, rawJson: string) =>
    agentBridge
      ? agentBridge.importMcpJson(rawJson)
      : { servers: [], imported: [], errors: [{ id: "bridge", error: "AgentBridge unavailable" }] }
  );
  ipcMain.handle("agent:connectMcpServer", (_e, idOrName: string) => {
    if (!agentBridge) throw new Error("AgentBridge unavailable");
    return agentBridge.connectMcpServer(idOrName);
  });
  ipcMain.handle("agent:disconnectMcpServer", (_e, idOrName: string) =>
    agentBridge?.disconnectMcpServer(idOrName) ?? []
  );
  ipcMain.handle("agent:removeMcpServer", (_e, idOrName: string) =>
    agentBridge?.removeMcpServer(idOrName) ?? []
  );
  ipcMain.handle("agent:startRun", (_e, request: AgentRunRequest) =>
    agentBridge?.startRun(request)
  );
  ipcMain.handle(
    "agent:interjectSession",
    (
      _e,
      conversationId: string,
      payload: {
        id: string;
        prompt: string;
        attachments?: Array<{ id?: string; name: string; path: string; kind: string }>;
      }
    ) => agentBridge?.interjectSession(conversationId, payload) ?? { ok: false, mode: "run_now" }
  );
  ipcMain.handle("agent:cancelRun", (_e, runId: string, conversationId?: string) =>
    agentBridge?.cancelRun(runId, conversationId)
  );
  ipcMain.handle("agent:cancelSession", (_e, conversationId: string, runId?: string) =>
    agentBridge?.cancelSession(conversationId, runId)
  );
  ipcMain.handle("agent:listTasks", (_e, conversationId?: string) =>
    agentBridge?.listRunningTasks(conversationId) ?? []
  );
  ipcMain.handle("agent:cancelTask", (_e, taskId: string) =>
    agentBridge?.cancelTask(taskId) ?? false
  );
  ipcMain.handle("agent:listResumableSessions", () =>
    agentBridge?.listResumableSessions() ?? []
  );
  ipcMain.handle("agent:triggerAutoResume", () =>
    agentBridge?.triggerAutoResume() ?? { autoResumedIds: [], resumable: [] }
  );
  ipcMain.handle(
    "agent:resumeSession",
    (
      _e,
      conversationId: string,
      overrides?: {
        mode?: string;
        providerId?: string;
        model?: string;
        locale?: "zh-CN" | "en-US";
      }
    ) => agentBridge?.resumeSession(conversationId, "user_resume", overrides) ?? { started: false }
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
      agentBridge?.resolveApproval(
        payload.runId,
        payload.conversationId,
        payload.approvalId,
        payload.decision
      )
  );

  // Shared-Session Browser Engine (Visible WebView + Built-in Headless + CDP Tools)
  ipcMain.handle("browser:getState", () => browserEngine?.getSnapshot() ?? null);
  ipcMain.handle("browser:getSessionInfo", () => browserEngine?.getSessionInfo() ?? null);
  ipcMain.handle("browser:listTools", () => browserEngine?.getToolDefinitions() ?? []);
  ipcMain.handle("browser:attachView", (_e, bounds: BrowserBounds) => {
    browserEngine?.attachView(bounds);
  });
  ipcMain.handle("browser:setBounds", (_e, bounds: BrowserBounds) => {
    browserEngine?.setBounds(bounds);
  });
  ipcMain.handle("browser:detachView", () => {
    browserEngine?.detachView();
  });
  ipcMain.handle("browser:createTab", (_e, mode: BrowserTabMode, url?: string) => {
    const tab = browserEngine?.createTab(mode, url);
    return tab ? { id: tab.id, mode: tab.mode, url: tab.url, title: tab.title } : null;
  });
  ipcMain.handle("browser:closeTab", (_e, tabId: string) =>
    browserEngine?.closeTab(tabId) ?? false
  );
  ipcMain.handle("browser:switchTab", (_e, tabId: string) =>
    browserEngine?.switchTab(tabId) ?? false
  );
  ipcMain.handle(
    "browser:navigate",
    (_e, url: string, tabId?: string, mode?: BrowserTabMode) =>
      browserEngine ? browserEngine.navigateTab(url, tabId, mode) : null
  );
  ipcMain.handle("browser:goBack", (_e, tabId?: string) =>
    browserEngine
      ? browserEngine.executeTool("browser_back", tabId ? { tabId } : {})
      : { ok: false, tool: "browser_back", error: "BrowserEngine unavailable", durationMs: 0 }
  );
  ipcMain.handle("browser:goForward", (_e, tabId?: string) =>
    browserEngine
      ? browserEngine.executeTool("browser_forward", tabId ? { tabId } : {})
      : { ok: false, tool: "browser_forward", error: "BrowserEngine unavailable", durationMs: 0 }
  );
  ipcMain.handle("browser:reload", (_e, tabId?: string) =>
    browserEngine
      ? browserEngine.executeTool("browser_reload", tabId ? { tabId } : {})
      : { ok: false, tool: "browser_reload", error: "BrowserEngine unavailable", durationMs: 0 }
  );
  ipcMain.handle("browser:toggleDevTools", (_e, tabId?: string) => {
    browserEngine?.toggleDevTools(tabId);
  });
  ipcMain.handle(
    "browser:executeTool",
    (_e, name: string, args: Record<string, unknown>) =>
      browserEngine
        ? browserEngine.executeTool(name, args)
        : { ok: false, tool: name, error: "BrowserEngine unavailable", durationMs: 0 }
  );
  ipcMain.handle(
    "browser:clearSession",
    (_e, options: { cookies?: boolean; cache?: boolean }) =>
      browserEngine ? browserEngine.clearSharedSessionData(options) : null
  );

  // External links
  ipcMain.handle("shell:openExternal", (_e, url: string) => {
    if (/^https?:\/\//i.test(url)) {
      return shell.openExternal(url);
    }
    return Promise.resolve();
  });
}

process.on("uncaughtException", (err) => {
  console.error("[Zero Main] Uncaught exception:", err);
});

process.on("unhandledRejection", (reason) => {
  console.error("[Zero Main] Unhandled rejection:", reason);
});

app.whenReady().then(() => {
  if (process.platform === "darwin") {
    const dockIcon = loadAppIcon();
    if (dockIcon) {
      app.dock?.setIcon(dockIcon);
    }
    const iconPath = resolveAppIconPath();
    app.setAboutPanelOptions({
      applicationName: "Zero",
      applicationVersion: app.getVersion(),
      copyright: "MIT License · github.com/bestspear/Zero",
      ...(iconPath ? { iconPath } : {}),
    });
  }
  setupApplicationMenu();
  registerIpcHandlers();
  createMainWindow();

  app.on("activate", () => {
    if (!mainWindow || mainWindow.isDestroyed()) {
      createMainWindow();
    } else {
      mainWindow.show();
    }
  });
});

app.on("before-quit", () => {
  agentBridge?.dispose();
  browserEngine?.dispose();
});

process.on("SIGTERM", () => {
  agentBridge?.dispose();
  browserEngine?.dispose();
  app.quit();
});

process.on("SIGINT", () => {
  agentBridge?.dispose();
  browserEngine?.dispose();
  app.quit();
});

app.on("window-all-closed", () => {
  agentBridge?.prepareShutdown();
  if (process.platform !== "darwin") {
    app.quit();
  }
});
