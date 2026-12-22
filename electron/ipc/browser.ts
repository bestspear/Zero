import { ipcMain } from "electron";
import type { BrowserBounds, BrowserTabMode } from "../browserEngine";
import type { IpcServices } from "./services";

export function registerBrowserIpc(services: Pick<IpcServices, "browserEngine">) {
  ipcMain.handle("browser:setActiveConversation", (_e, id: string) => {
    if (typeof id === "string") services.browserEngine?.setActiveConversation(id);
  });
  ipcMain.handle("browser:getState", () => services.browserEngine?.getSnapshot() ?? null);
  ipcMain.handle("browser:getSessionInfo", () => services.browserEngine?.getSessionInfo() ?? null);
  ipcMain.handle("browser:listTools", () => services.browserEngine?.getToolDefinitions() ?? []);
  ipcMain.handle("browser:attachView", (_e, bounds: BrowserBounds) => {
    services.browserEngine?.attachView(bounds);
  });
  ipcMain.handle("browser:setBounds", (_e, bounds: BrowserBounds) => {
    services.browserEngine?.setBounds(bounds);
  });
  ipcMain.handle("browser:detachView", () => {
    services.browserEngine?.detachView();
  });
  ipcMain.handle("browser:createTab", (_e, mode: BrowserTabMode, url?: string) => {
    const tab = services.browserEngine?.createTab(mode, url);
    return tab ? { id: tab.id, mode: tab.mode, url: tab.url, title: tab.title } : null;
  });
  ipcMain.handle("browser:closeTab", (_e, tabId: string) =>
    services.browserEngine?.closeTab(tabId) ?? false
  );
  ipcMain.handle("browser:switchTab", (_e, tabId: string) =>
    services.browserEngine?.switchTab(tabId) ?? false
  );
  ipcMain.handle(
    "browser:navigate",
    (_e, url: string, tabId?: string, mode?: BrowserTabMode) =>
      services.browserEngine ? services.browserEngine.navigateTab(url, tabId, mode) : null
  );
  ipcMain.handle("browser:goBack", (_e, tabId?: string) =>
    services.browserEngine
      ? services.browserEngine.executeTool("browser_back", tabId ? { tabId } : {})
      : { ok: false, tool: "browser_back", error: "BrowserEngine unavailable", durationMs: 0 }
  );
  ipcMain.handle("browser:goForward", (_e, tabId?: string) =>
    services.browserEngine
      ? services.browserEngine.executeTool("browser_forward", tabId ? { tabId } : {})
      : { ok: false, tool: "browser_forward", error: "BrowserEngine unavailable", durationMs: 0 }
  );
  ipcMain.handle("browser:reload", (_e, tabId?: string) =>
    services.browserEngine
      ? services.browserEngine.executeTool("browser_reload", tabId ? { tabId } : {})
      : { ok: false, tool: "browser_reload", error: "BrowserEngine unavailable", durationMs: 0 }
  );
  ipcMain.handle("browser:toggleDevTools", (_e, tabId?: string) => {
    services.browserEngine?.toggleDevTools(tabId);
  });
  ipcMain.handle(
    "browser:executeTool",
    (_e, name: string, args: Record<string, unknown>) =>
      services.browserEngine
        ? services.browserEngine.executeTool(name, args)
        : { ok: false, tool: name, error: "BrowserEngine unavailable", durationMs: 0 }
  );
  ipcMain.handle(
    "browser:clearSession",
    (_e, options: { cookies?: boolean; cache?: boolean }) =>
      services.browserEngine ? services.browserEngine.clearSharedSessionData(options) : null
  );
}
