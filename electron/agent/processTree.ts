import { execFile, execFileSync, type ChildProcess } from "node:child_process";

// A task can already have disappeared from the activity card while its children
// are still in the grace period. Electron does not wait for timers on exit.
const pendingTerminations = new Map<ChildProcess, () => void>();

export function finishPendingProcessTerminations() {
  for (const force of pendingTerminations.values()) force();
}

/** Both local commands and stdio MCP servers use detached process groups on POSIX. */
export function killProcessTree(child: ChildProcess): void {
  const pid = child.pid;
  if (!pid || pendingTerminations.has(child)) return;
  if (process.platform === "win32") {
    const args = ["/PID", String(pid), "/T", "/F"];
    pendingTerminations.set(child, () => {
      pendingTerminations.delete(child);
      if (child.exitCode !== null || child.signalCode !== null) return;
      try {
        execFileSync("taskkill", args, { windowsHide: true, timeout: 2000, stdio: "ignore" });
      } catch {
        child.kill();
      }
    });
    execFile("taskkill", args, { windowsHide: true }, (err) => {
      if (!pendingTerminations.delete(child)) return;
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
  const force = () => {
    if (!pendingTerminations.delete(child)) return;
    clearTimeout(hardKill);
    try {
      process.kill(-pid, "SIGKILL");
    } catch {
      // The group may have finished during the grace period.
    }
  };
  const hardKill = setTimeout(force, 1500);
  hardKill.unref();
  pendingTerminations.set(child, force);
  // The shell can exit on SIGTERM while a descendant ignores it. Only clear
  // escalation when the whole group has exited, avoiding a recycled PID.
  child.once("exit", () => {
    try {
      process.kill(-pid, 0);
    } catch (err) {
      if ((err as NodeJS.ErrnoException).code === "ESRCH") {
        pendingTerminations.delete(child);
        clearTimeout(hardKill);
      }
    }
  });
}
