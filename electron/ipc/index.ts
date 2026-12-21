import { ipcMain } from "electron";
import { setContextMenuLocale } from "../contextMenu";
import { registerAgentIpc } from "./agent";
import { registerBrowserIpc } from "./browser";
import type { IpcServices } from "./services";
import { registerSettingsIpc } from "./settings";
import { registerWorkspaceIpc } from "./workspace";

export function registerIpcHandlers(services: IpcServices) {
  ipcMain.on("app:setLocale", (_e, locale: unknown) => {
    if (locale === "zh-CN" || locale === "en-US") {
      setContextMenuLocale(locale);
    }
  });

  registerWorkspaceIpc(services);
  registerSettingsIpc(services);
  registerAgentIpc(services);
  registerBrowserIpc(services);
}
