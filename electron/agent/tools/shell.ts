import fs from "node:fs";
import os from "node:os";
import path from "node:path";

export function buildExecEnv(): NodeJS.ProcessEnv {
  const env: NodeJS.ProcessEnv = { ...process.env };
  if (process.platform !== "win32") {
    const home = os.homedir();
    const preferred: string[] = [
      "/opt/homebrew/bin",
      "/opt/homebrew/sbin",
      "/usr/local/bin",
      path.join(home, ".local/bin"),
      path.join(home, ".volta/bin"),
      path.join(home, ".bun/bin"),
      path.join(home, ".cargo/bin"),
      path.join(home, "go/bin"),
    ];
    try {
      const nvmDir = path.join(home, ".nvm/versions/node");
      if (fs.existsSync(nvmDir)) {
        const vers = fs.readdirSync(nvmDir).filter((d) => d.startsWith("v")).sort().reverse();
        if (vers[0]) {
          const bin = path.join(nvmDir, vers[0], "bin");
          if (fs.existsSync(bin)) preferred.unshift(bin);
        }
      }
    } catch {
      // ignore
    }
    const existing = (env.PATH || "").split(":").filter(Boolean);
    const merged: string[] = [];
    const seen = new Set<string>();
    const add = (p: string) => {
      if (p && !seen.has(p)) {
        seen.add(p);
        merged.push(p);
      }
    };
    for (const p of existing) {
      if (p !== "/usr/bin" && p !== "/bin" && p !== "/usr/sbin" && p !== "/sbin") add(p);
    }
    for (const p of preferred) {
      if (fs.existsSync(p)) add(p);
    }
    for (const p of ["/usr/bin", "/bin", "/usr/sbin", "/sbin"]) add(p);
    env.PATH = merged.join(":");
  }
  return env;
}

const POSIX_SHELL_BASENAMES = new Set(["zsh", "bash", "sh", "dash", "ksh"]);

export function resolveShellOption(): string | boolean {
  if (process.platform === "win32") return true;
  const userShell =
    process.env.SHELL &&
    path.isAbsolute(process.env.SHELL) &&
    POSIX_SHELL_BASENAMES.has(path.basename(process.env.SHELL))
      ? process.env.SHELL
      : null;
  const candidates = [userShell, "/bin/zsh", "/bin/bash", "/bin/sh"].filter((p): p is string =>
    Boolean(p)
  );
  for (const sh of candidates) {
    if (fs.existsSync(sh)) return sh;
  }
  return true;
}
