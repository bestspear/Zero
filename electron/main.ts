import { app, BrowserWindow, dialog, ipcMain, Menu, nativeImage, shell } from "electron";
import { execFileSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { pathToFileURL } from "node:url";
import { AgentBridge, type AgentRunRequest } from "./agentBridge";
import type {
  AgentConfig,
  BillingSettings,
  ConfiguredModel,
  LlmProvider,
  ModelPricingRule,
  ProviderConfig,
  UsageTimeRange,
} from "./agent/types";
import {
  BrowserEngine,
  type BrowserBounds,
  type BrowserTabMode,
} from "./browserEngine";
import { attachContextMenu, setContextMenuLocale } from "./contextMenu";
import {
  checkWorkspaceFiles,
  previewWorkspaceFile,
  resolvePreviewFilePath,
  savePastedImageToDir,
} from "./filePreviewService";
import {
  findWorkspaceFilesByName,
  getDefaultWorkspace,
  listWorkspaceDir,
  resolveProjectFolder,
  readWorkspaceFile,
  searchWorkspaceFiles,
} from "./workspaceService";

let mainWindow: BrowserWindow | null = null;
let browserEngine: BrowserEngine | null = null;
let agentBridge: AgentBridge | null = null;
// Only the exact files the user picked in a native dialog. These grants
// don't extend to Agent tools, sibling files, or a subsequent window.
const selectedPreviewFiles = new Set<string>();

// Hydrate PATH from user's login shell on macOS/Linux so Finder/Dock-launched Zero.app
// can locate Homebrew, nvm, volta, bun, uvx/uv, cargo, go, and user-installed Node/Python tools.
(function hydrateDesktopPath() {
  if (process.platform === "win32") return;
  try {
    const userShell = process.env.SHELL && fs.existsSync(process.env.SHELL) ? process.env.SHELL : "/bin/zsh";
    const shellPath = execFileSync(userShell, ["-ilc", "printf '%s' \"$PATH\""], {
      encoding: "utf8",
      timeout: 2500,
      stdio: ["ignore", "pipe", "ignore"],
    }).trim();
    const parts = new Set<string>();
    const addPath = (p: string) => {
      const trimmed = p.trim();
      if (trimmed && fs.existsSync(trimmed)) parts.add(trimmed);
    };
    const home = os.homedir();
    for (const p of shellPath.split(":")) addPath(p);
    // Prepend/include common developer toolchains ahead of /usr/bin
    for (const p of [
      "/opt/homebrew/bin",
      "/opt/homebrew/sbin",
      "/usr/local/bin",
      path.join(home, ".local/bin"),
      path.join(home, ".volta/bin"),
      path.join(home, ".bun/bin"),
      path.join(home, ".cargo/bin"),
      path.join(home, "go/bin"),
    ]) {
      addPath(p);
    }
    for (const p of (process.env.PATH || "").split(":")) {
      if (p.trim()) parts.add(p.trim());
    }
    if (parts.size > 0) {
      process.env.PATH = Array.from(parts).join(":");
    }
  } catch {
    // Non-fatal: individual tool runners also enrich PATH
  }
})();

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
  // Check unpacked extraResources FIRST when packaged (macOS NSImage cannot read inside app.asar)
  const candidates = app.isPackaged
    ? [
        path.join(process.resourcesPath || "", "build/icons/icon.png"),
        path.join(process.resourcesPath || "", "app.asar.unpacked/build/icons/icon.png"),
        path.join(__dirname, "../build/icons/icon.png"),
      ]
    : [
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
      spellcheck: true,
    },
  });

  attachContextMenu(mainWindow.webContents, () => mainWindow);

  browserEngine = new BrowserEngine(mainWindow);
  agentBridge = new AgentBridge(mainWindow, browserEngine, selectedPreviewFiles);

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
  const prodIndexUrl = pathToFileURL(path.join(__dirname, "../dist/index.html")).href;
  const allowedDevOrigin = (() => {
    if (!devUrl) return null;
    try {
      return new URL(devUrl).origin;
    } catch {
      return null;
    }
  })();

  mainWindow.webContents.on("will-navigate", (event, url) => {
    let allowed = false;
    try {
      const parsed = new URL(url);
      if (allowedDevOrigin) {
        allowed = parsed.origin === allowedDevOrigin;
      } else {
        const cleanUrl = `${parsed.protocol}//${parsed.host}${parsed.pathname}`;
        allowed = cleanUrl === prodIndexUrl;
      }
    } catch {
      allowed = false;
    }
    if (!allowed) {
      event.preventDefault();
      if (/^(https?:|mailto:)/i.test(url)) {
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
    selectedPreviewFiles.clear();
    // Dispose agentBridge FIRST so in-flight browser tool calls abort cleanly before browserEngine tears down
    agentBridge?.dispose();
    browserEngine?.dispose();
    agentBridge = null;
    browserEngine = null;
    mainWindow = null;
  });
}

function registerIpcHandlers() {
  ipcMain.on("app:setLocale", (_e, locale: unknown) => {
    if (locale === "zh-CN" || locale === "en-US") {
      setContextMenuLocale(locale);
    }
  });

  // Workspace
  ipcMain.handle("workspace:getDefault", () => getDefaultWorkspace());
  ipcMain.handle("workspace:resolveFolder", (_e, folder: string) => resolveProjectFolder(folder));
  ipcMain.handle("workspace:confirmRemoval", async (_e, message: string, detail: string, zh: boolean) => {
    const owner = mainWindow;
    if (!owner || owner.isDestroyed()) return false;
    const result = await dialog.showMessageBox(owner, {
      type: "warning",
      buttons: zh ? ["取消", "确认删除"] : ["Cancel", "Delete"],
      defaultId: 0,
      cancelId: 0,
      message,
      detail,
    });
    return owner === mainWindow && !owner.isDestroyed() && result.response === 1;
  });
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
    const owner = mainWindow;
    const result = await dialog.showOpenDialog(owner, {
      title: title || "选择文件",
      defaultPath,
      properties: ["openFile", "multiSelections"],
    });
    if (result.canceled) return [];
    await Promise.all(result.filePaths.map(async (file) => {
      const canonical = await fs.promises.realpath(file).catch(() => null);
      if (canonical && owner === mainWindow && !owner.isDestroyed()) selectedPreviewFiles.add(canonical);
    }));
    return result.filePaths;
  });
  ipcMain.handle("workspace:listDir", (_e, root: string, relPath?: string | null) =>
    listWorkspaceDir(root, relPath)
  );
  ipcMain.handle("workspace:readFile", (_e, root: string, relPath: string) =>
    readWorkspaceFile(root, relPath, Boolean(agentBridge?.getConfig()?.fullAccess))
  );
  const pastedImagesDir = path.join(app.getPath("userData"), "zero-agent-data", "pasted-images");
  const previewAccess = () => ({
    allowOutsideRoot: Boolean(agentBridge?.getConfig()?.fullAccess),
    allowedExtraDirs: [pastedImagesDir],
    selectedFiles: selectedPreviewFiles,
  });
  ipcMain.handle("workspace:checkFiles", (_e, root: string, paths: string[]) =>
    checkWorkspaceFiles(root, paths, previewAccess())
  );
  ipcMain.handle("workspace:findByName", (_e, root: string, name: string) =>
    findWorkspaceFilesByName(root, name)
  );
  ipcMain.handle(
    "workspace:previewFile",
    (_e, root: string, targetPath: string, options?: { line?: number; endLine?: number }) =>
      previewWorkspaceFile(root, targetPath, {
        ...previewAccess(),
        line: options?.line,
        endLine: options?.endLine,
      })
  );
  ipcMain.handle(
    "workspace:savePastedImage",
    (_e, payload: { dataBase64: string; mimeType?: string; suggestedName?: string }) =>
      savePastedImageToDir(path.join(app.getPath("userData"), "zero-agent-data"), payload)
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
  ipcMain.handle("agent:renameSession", (_e, id: string, title: string) =>
    agentBridge?.renameSession(id, title)
  );
  ipcMain.handle("agent:deleteSession", (_e, conversationId: string) =>
    agentBridge?.deleteSession(conversationId) ?? { deletedIds: [] }
  );
  ipcMain.handle("agent:attachRenderer", () =>
    agentBridge?.attachRenderer() ?? { activeRuns: [], events: [] }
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
        mode?: "planning" | "auto" | "fast";
        attachments?: Array<{ id?: string; name: string; path: string; kind: string; mimeType?: string }>;
      }
    ) => agentBridge?.interjectSession(conversationId, payload) ?? { ok: false, mode: "run_now" }
  );
  ipcMain.handle(
    "agent:cancelInterjection",
    (_e, conversationId: string, interjectionId: string) =>
      agentBridge?.cancelInterjection(conversationId, interjectionId) ?? {
        ok: false,
        removed: false,
      }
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
  // Billing, Traffic & Usage Statistics
  ipcMain.handle("agent:getUsageSnapshot", (_e, range?: UsageTimeRange) =>
    agentBridge?.getUsageSnapshot(range) ?? null
  );
  ipcMain.handle("agent:updateBillingSettings", (_e, patch: Partial<BillingSettings>) =>
    agentBridge?.updateBillingSettings(patch) ?? null
  );
  ipcMain.handle("agent:upsertModelPricing", (_e, rule: ModelPricingRule) =>
    agentBridge?.upsertModelPricing(rule) ?? null
  );
  ipcMain.handle("agent:deleteModelPricing", (_e, modelPattern: string) =>
    agentBridge?.deleteModelPricing(modelPattern) ?? null
  );
  ipcMain.handle("agent:clearUsage", (_e, conversationId?: string) =>
    agentBridge?.clearUsage(conversationId) ?? null
  );
  ipcMain.handle("agent:exportUsage", (_e, format: "json" | "csv", range?: UsageTimeRange) =>
    agentBridge?.exportUsage(format, range) ?? ""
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

  // External links & local file reveal/open
  ipcMain.handle("shell:openExternal", (_e, url: string) => {
    if (/^(https?:|mailto:)/i.test(url)) {
      return shell.openExternal(url);
    }
    return Promise.resolve();
  });
  const resolveShellTarget = (root: string, targetPath: string) => {
    const { allowOutsideRoot, allowedExtraDirs, selectedFiles } = previewAccess();
    return resolvePreviewFilePath(root, targetPath, allowOutsideRoot, allowedExtraDirs, selectedFiles);
  };
  ipcMain.handle("shell:openPath", async (_e, root: string, targetPath: string) => {
    const { targetCanon } = await resolveShellTarget(root, targetPath);
    const errMsg = await shell.openPath(targetCanon);
    return { ok: !errMsg, error: errMsg || undefined };
  });
  ipcMain.handle("shell:showItemInFolder", async (_e, root: string, targetPath: string) => {
    const { targetCanon } = await resolveShellTarget(root, targetPath);
    shell.showItemInFolder(targetCanon);
    return { ok: true };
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
