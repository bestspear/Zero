import { execFile, type ChildProcess } from "node:child_process";

/** Both local commands and stdio MCP servers use detached process groups on POSIX. */
export function killProcessTree(child: ChildProcess): void {
  const pid = child.pid;
  if (!pid) return;
  if (process.platform === "win32") {
    execFile("taskkill", ["/PID", String(pid), "/T", "/F"], { windowsHide: true }, (err) => {
      if (err && child.exitCode === null && child.signalCode === null) child.kill();
    });
    return;
  }

  try {
    process.kill(-pid, "SIGTERM");
  } catch {
    child.kill("SIGTERM");
    return;
  }
  const hardKill = setTimeout(() => {
    try {
      process.kill(-pid, "SIGKILL");
    } catch {
      // The group may have finished during the grace period.
    }
  }, 1500);
  hardKill.unref();
  // The shell can exit on SIGTERM while a descendant ignores it. Only clear
  // escalation when the whole group has exited, avoiding a recycled PID.
  child.once("exit", () => {
    try {
      process.kill(-pid, 0);
    } catch (err) {
      if ((err as NodeJS.ErrnoException).code === "ESRCH") clearTimeout(hardKill);
    }
  });
}
