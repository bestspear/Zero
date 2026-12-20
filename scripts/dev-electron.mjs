import { spawn } from "node:child_process";
import http from "node:http";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { buildElectron } from "./build-electron.mjs";

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const DEV_URL = "http://localhost:1420";

function checkServer(url) {
  return new Promise((resolve) => {
    const req = http.get(url, () => {
      req.destroy();
      resolve(true);
    });
    req.on("error", () => resolve(false));
    req.setTimeout(1000, () => {
      req.destroy();
      resolve(false);
    });
  });
}

async function waitForServer(url, timeoutMs = 20000) {
  const start = Date.now();
  while (Date.now() - start < timeoutMs) {
    if (await checkServer(url)) return;
    await new Promise((r) => setTimeout(r, 250));
  }
  throw new Error(`Timed out waiting for Vite server at ${url}`);
}

async function main() {
  await buildElectron();

  let viteProc = null;
  const alreadyUp = await checkServer(DEV_URL);
  const isWin = process.platform === "win32";
  if (!alreadyUp) {
    viteProc = spawn(
      isWin ? "npx.cmd" : "npx",
      ["vite"],
      { cwd: root, stdio: "inherit", shell: isWin }
    );
    try {
      await waitForServer(DEV_URL);
    } catch (err) {
      if (viteProc && !viteProc.killed) viteProc.kill();
      throw err;
    }
  }

  const electronBin = path.join(
    root,
    "node_modules",
    ".bin",
    isWin ? "electron.cmd" : "electron"
  );

  const env = { ...process.env, VITE_DEV_SERVER_URL: DEV_URL };
  delete env.ELECTRON_RUN_AS_NODE;

  const electronProc = spawn(electronBin, ["."], {
    cwd: root,
    stdio: "inherit",
    env,
    shell: isWin,
  });

  const cleanup = () => {
    if (viteProc && !viteProc.killed) viteProc.kill();
    if (!electronProc.killed) electronProc.kill();
  };

  process.on("SIGINT", cleanup);
  process.on("SIGTERM", cleanup);

  electronProc.on("exit", (code) => {
    if (viteProc && !viteProc.killed) viteProc.kill();
    process.exit(code ?? 0);
  });
}

main().catch((err) => {
  console.error(err);
  process.exit(1);
});
