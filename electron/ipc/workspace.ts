import { app, dialog, ipcMain, Notification, shell } from "electron";
import fs from "node:fs";
import path from "node:path";
import { TASK_COMPLETION_CLICK_CHANNEL } from "../../shared/desktopEvents";
import {
  checkWorkspaceFiles,
  previewWorkspaceFile,
  resolvePreviewFilePath,
  savePastedImageToDir,
} from "../filePreviewService";
import {
  findHistoryFiles,
  findWorkspaceFilesByName,
  getDefaultWorkspace,
  listWorkspaceDir,
  resolveProjectFolder,
  readWorkspaceFile,
  searchWorkspaceFiles,
} from "../workspaceService";
import type { IpcServices } from "./services";
import { WorkspaceSnapshot } from "../workspaceSnapshot";
import { HistoryArchive } from "../historyArchive";

// Preview and OS open/reveal must resolve paths using the same grants.
export function registerWorkspaceIpc(
  services: Pick<IpcServices, "mainWindow" | "agentBridge" | "selectedPreviewFiles">
) {
  const dataDir = path.join(app.getPath("userData"), "zero-agent-data");
  const snapshot = new WorkspaceSnapshot(dataDir);
  const archive = new HistoryArchive(path.join(dataDir, "history"));
  const isOwner = (event: Electron.IpcMainEvent | Electron.IpcMainInvokeEvent) => {
    const owner = services.mainWindow;
    return owner && !owner.isDestroyed() && event.sender === owner.webContents &&
      event.senderFrame === owner.webContents.mainFrame;
  };
  ipcMain.on("workspace:readSnapshot", event => {
    event.returnValue = isOwner(event) ? snapshot.read() : { data: null, error: "EACCES" };
  });
  ipcMain.on("workspace:commitSnapshot", (event, data: unknown) => {
    event.returnValue = !isOwner(event) ? "EACCES" : typeof data === "string" ? snapshot.writeSync(data) : "EINVAL";
  });
  ipcMain.handle("workspace:saveSnapshot", (event, data: unknown) => {
    if (!isOwner(event)) return "EACCES";
    return typeof data === "string" ? snapshot.write(data) : "EINVAL";
  });
  ipcMain.handle("workspace:writeHistoryPage", async (event, data: unknown) => {
    if (!isOwner(event)) throw new Error("EACCES");
    return archive.write(data);
  });
  ipcMain.handle("workspace:readHistoryPage", async (event, key: unknown) => {
    if (!isOwner(event)) throw new Error("EACCES");
    return archive.read(key);
  });
  ipcMain.handle("workspace:pruneHistoryPages", async (event, retained: unknown) => {
    if (!isOwner(event)) throw new Error("EACCES");
    return archive.prune(retained);
  });
  ipcMain.handle("workspace:recoverToolOutput", async (
    event, conversationId: unknown, blockId: unknown, toolName: unknown, truncated: unknown
  ) => {
    if (!isOwner(event)) throw new Error("EACCES");
    if (typeof conversationId !== "string" || typeof blockId !== "string" ||
        typeof toolName !== "string" || typeof truncated !== "string") return null;
    return services.agentBridge?.recoverToolOutput(conversationId, blockId, toolName, truncated) ?? null;
  });
  ipcMain.handle("workspace:getDefault", () => getDefaultWorkspace());
  ipcMain.handle("workspace:resolveFolder", (_e, folder: string) => resolveProjectFolder(folder));
  ipcMain.handle("workspace:confirmRemoval", async (_e, message: string, detail: string, zh: boolean) => {
    const owner = services.mainWindow;
    if (!owner || owner.isDestroyed()) return false;
    const result = await dialog.showMessageBox(owner, {
      type: "warning",
      buttons: zh ? ["取消", "确认删除"] : ["Cancel", "Delete"],
      defaultId: 0,
      cancelId: 0,
      message,
      detail,
    });
    return owner === services.mainWindow && !owner.isDestroyed() && result.response === 1;
  });
  ipcMain.handle("workspace:pickFolder", async (_e, defaultPath?: string, title?: string) => {
    if (!services.mainWindow || services.mainWindow.isDestroyed()) return null;
    const result = await dialog.showOpenDialog(services.mainWindow, {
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
  async function rememberSelection(owner: NonNullable<IpcServices["mainWindow"]>, file: string) {
    const canonical = await fs.promises.realpath(file).catch(() => null);
    if (!canonical || !(await fs.promises.stat(canonical).catch(() => null))?.isFile()) return;
    if (owner === services.mainWindow && !owner.isDestroyed()) services.selectedPreviewFiles.add(canonical);
  }
  ipcMain.on("workspace:fileTransferred", (event, file: unknown) => {
    const owner = services.mainWindow;
    if (!owner || owner.isDestroyed() || event.sender !== owner.webContents ||
        event.senderFrame !== owner.webContents.mainFrame || typeof file !== "string" || !path.isAbsolute(file)) return;
    void rememberSelection(owner, file);
  });
  ipcMain.handle("workspace:pickFiles", async (_e, defaultPath?: string, title?: string) => {
    if (!services.mainWindow || services.mainWindow.isDestroyed()) return [];
    const owner = services.mainWindow;
    const result = await dialog.showOpenDialog(owner, {
      title: title || "选择文件",
      defaultPath,
      properties: ["openFile", "multiSelections"],
    });
    if (result.canceled) return [];
    await Promise.all(result.filePaths.map(file => rememberSelection(owner, file)));
    return result.filePaths;
  });
  ipcMain.handle("workspace:listDir", (_e, root: string, relPath?: string | null) =>
    listWorkspaceDir(root, relPath)
  );
  ipcMain.handle("workspace:readFile", (_e, root: string, relPath: string) =>
    readWorkspaceFile(root, relPath, Boolean(services.agentBridge?.getConfig()?.fullAccess))
  );
  const pastedImagesDir = path.join(app.getPath("userData"), "zero-agent-data", "pasted-images");
  const previewAccess = () => ({
    allowOutsideRoot: Boolean(services.agentBridge?.getConfig()?.fullAccess),
    allowedExtraDirs: [pastedImagesDir],
    selectedFiles: services.selectedPreviewFiles,
  });
  ipcMain.handle("workspace:checkFiles", (_e, root: string, paths: string[]) =>
    checkWorkspaceFiles(root, paths, previewAccess())
  );
  ipcMain.handle("workspace:findByName", (_e, root: string, name: string) =>
    findWorkspaceFilesByName(root, name)
  );
  ipcMain.handle("workspace:findHistoryFiles", (_e, root: string, names: string[]) =>
    findHistoryFiles(root, names)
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

  ipcMain.handle("shell:notifyTaskCompletion", (event, conversationId: unknown, zh: unknown) => {
    const owner = services.mainWindow;
    const sender = event.sender;
    if (!owner || owner.isDestroyed() || sender !== owner.webContents || sender.isDestroyed() ||
        event.senderFrame !== sender.mainFrame || typeof conversationId !== "string" ||
        !conversationId.trim() || typeof zh !== "boolean") return false;
    if (!owner.isMinimized() && owner.isFocused()) return false;

    try {
      if (!Notification.isSupported()) return false;
      // Keep conversation text off the lock screen. The renderer plays the chosen sound.
      const notification = new Notification({
        title: zh ? "任务已完成" : "Task completed",
        body: zh ? "点击查看会话" : "Click to view the conversation",
        silent: true,
      });
      notification.once("click", () => {
        if (owner !== services.mainWindow || owner.isDestroyed() || sender.isDestroyed()) return;
        if (owner.isMinimized()) owner.restore();
        owner.show();
        owner.focus();
        sender.send(TASK_COMPLETION_CLICK_CHANNEL, conversationId);
      });
      notification.show();
      return true;
    } catch {
      return false;
    }
  });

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
