import assert from "node:assert/strict";
import { isBuiltin } from "node:module";
import test from "node:test";
import { build } from "esbuild";

// Check emitted dependencies. An erased type reference does not load a module.
const { metafile } = await build({
  entryPoints: ["src/main.tsx", "electron/main.ts", "electron/preload.ts"],
  platform: "neutral",
  packages: "external",
  bundle: true,
  metafile: true,
  write: false,
  outdir: "dist/architecture-test",
});

function forbid(prefix, blocked) {
  const invalid = [];
  const files = Object.entries(metafile.inputs).filter(([name]) => name.startsWith(prefix));
  assert.ok(files.length, "No modules checked under " + prefix);
  for (const [name, { imports }] of files) {
    for (const dep of imports) {
      if (blocked(dep.path)) invalid.push(name + " -> " + dep.path);
    }
  }
  assert.deepEqual(invalid, []);
}

test("runtime boundaries keep Node and Electron out of the renderer and shared modules", () => {
  forbid("src/", dep => isBuiltin(dep) || dep === "electron" || dep.startsWith("electron/"));
  forbid("shared/", dep => !dep.startsWith("shared/"));
  forbid("electron/", dep => dep.startsWith("src/") || dep === "react" || dep.startsWith("react/"));
  forbid("electron/preload.ts", dep => dep !== "electron" && !dep.startsWith("shared/"));
});

test("the agent loop and tool implementations stay independent of IPC and window lifecycles", () => {
  forbid("electron/agent/", dep => dep === "electron" || dep.startsWith("electron/ipc/") ||
    /^electron\/(main|preload|agentBridge)\.ts$/.test(dep));
  forbid("electron/agent/tools/", dep =>
    /^electron\/agent\/(agentLoop|contextManager|coreTools|llmClient)\.ts$/.test(dep));
});
