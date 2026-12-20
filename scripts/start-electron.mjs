import { spawn } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const useRaw = process.argv.includes("--raw");

const env = { ...process.env };
delete env.ELECTRON_RUN_AS_NODE;

function newestBuildMtimeMs() {
  const files = [
    path.join(root, "dist-electron", "main.cjs"),
    path.join(root, "dist", "index.html"),
  ];
  let max = 0;
  for (const f of files) {
    if (fs.existsSync(f)) {
      max = Math.max(max, fs.statSync(f).mtimeMs);
    }
  }
  return max;
}

function findFreshPackagedMacBinary() {
  if (process.platform !== "darwin" || useRaw) return null;
  const appDirs = [
    path.join(root, "release", "mac-arm64", "Zero.app"),
    path.join(root, "release", "mac", "Zero.app"),
    path.join(root, "release", "mac-universal", "Zero.app"),
  ];
  const latestSrcMs = newestBuildMtimeMs();
  for (const appDir of appDirs) {
    const bin = path.join(appDir, "Contents", "MacOS", "Zero");
    const asar = path.join(appDir, "Contents", "Resources", "app.asar");
    if (fs.existsSync(bin) && fs.existsSync(asar)) {
      if (fs.statSync(asar).mtimeMs >= latestSrcMs - 1000) {
        return bin;
      }
    }
  }
  return null;
}

const packagedMacBin = findFreshPackagedMacBinary();
const electronBin = path.join(
  root,
  "node_modules",
  ".bin",
  process.platform === "win32" ? "electron.cmd" : "electron"
);

const isWin = process.platform === "win32";
const child = packagedMacBin
  ? spawn(packagedMacBin, [], { cwd: root, stdio: "inherit", env })
  : spawn(electronBin, ["."], { cwd: root, stdio: "inherit", env, shell: isWin });

child.on("exit", (code) => {
  process.exit(code ?? 0);
});
