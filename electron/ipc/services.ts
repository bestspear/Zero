import type { BrowserWindow } from "electron";
import type { AgentBridge } from "../agentBridge";
import type { BrowserEngine } from "../browserEngine";

// IPC lives for the process, while windows and their services can be
// recreated on macOS. Read these properties at request time.
export interface IpcServices {
  readonly mainWindow: BrowserWindow | null;
  readonly agentBridge: AgentBridge | null;
  readonly browserEngine: BrowserEngine | null;
  readonly selectedPreviewFiles: Set<string>;
}
