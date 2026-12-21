import { BROWSER_STATE_CHANNEL } from "../shared/desktopEvents";
import { app, BrowserWindow, Menu, nativeImage, shell } from "electron";
import { execFileSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { pathToFileURL } from "node:url";
import { AgentBridge } from "./agentBridge";
import { BrowserEngine } from "./browserEngine";
import { attachContextMenu } from "./contextMenu";
import { registerIpcHandlers } from "./ipc";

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
      mainWindow.webContents.send(BROWSER_STATE_CHANNEL, snapshot);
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
  registerIpcHandlers({
    get mainWindow() { return mainWindow; },
    get agentBridge() { return agentBridge; },
    get browserEngine() { return browserEngine; },
    selectedPreviewFiles,
  });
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
