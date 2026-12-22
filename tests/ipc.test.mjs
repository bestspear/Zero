import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { createRequire } from "node:module";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { after, test } from "node:test";
import { build } from "esbuild";

// Keep native dialogs and shell actions isolated. The actual IPC handlers
// and filesystem resolution run unchanged against a temporary workspace.
const dir = realpathSync(mkdtempSync(join(tmpdir(), "zero-ipc-")));
after(() => rmSync(dir, { recursive: true, force: true }));
const outfile = join(dir, "ipc.cjs");
const electron = join(dir, "electron.cjs");
writeFileSync(electron, "module.exports = { app: {}, ipcMain: {}, dialog: {}, shell: {} };");
await build({
  entryPoints: ["electron/ipc/index.ts"],
  alias: { electron },
  bundle: true,
  platform: "node",
  // Keep the mock as a shared object that tests can exercise.
  external: [electron],
  outfile,
});
const require = createRequire(import.meta.url);
const { registerIpcHandlers } = require(outfile);
const { app, ipcMain, dialog, shell } = require(electron);

function setup() {
  const handlers = new Map();
  const services = {
    mainWindow: null,
    browserEngine: null,
    agentBridge: null,
    selectedPreviewFiles: new Set(),
  };
  app.getPath = () => dir;
  ipcMain.handle = ipcMain.on = (channel, callback) => {
    assert.ok(!handlers.has(channel), "duplicate channel " + channel);
    handlers.set(channel, callback);
  };
  registerIpcHandlers(services);
  return { handlers, services, invoke: (channel, ...args) => handlers.get(channel)({}, ...args) };
}

test("one IPC registration follows the live agent and browser across window recreation", () => {
  const { services, invoke } = setup();
  for (const id of ["original", "reopened"]) {
    assert.deepEqual(invoke("agent:attachRenderer"), { activeRuns: [], events: [] });
    assert.equal(invoke("agent:getConfig"), null);
    assert.equal(invoke("agent:forkSession", "A", "B", "Fork"), null);
    assert.equal(invoke("browser:getState"), null);
    services.agentBridge = {
      getConfig: () => ({ id }),
      getContextSnapshot: (session) => ({ id, session }),
      compactSession: (session) => ({ id, session }),
      forkSession: (...args) => ({ id, args }),
    };
    services.browserEngine = { getSnapshot: () => ({ id }) };
    assert.deepEqual(invoke("agent:getConfig"), { id });
    assert.deepEqual(invoke("agent:getContextSnapshot", "A"), { id, session: "A" });
    assert.deepEqual(invoke("agent:compactSession", "B"), { id, session: "B" });
    assert.deepEqual(invoke("agent:forkSession", "A", "B", "Fork"), { id, args: ["A", "B", "Fork"] });
    assert.deepEqual(invoke("browser:getState"), { id });
    services.agentBridge = services.browserEngine = null;
  }
});

test("a dialog belonging to a previous window cannot confirm deletion or grant file access", async () => {
  const { services, invoke } = setup();
  const original = { isDestroyed: () => false };
  services.mainWindow = original;
  dialog.showMessageBox = async () => ({ response: 1 });
  dialog.showOpenDialog = async () => ({ canceled: false, filePaths: [outfile] });
  const confirmation = invoke("workspace:confirmRemoval", "Delete", "Details", false);
  const selection = invoke("workspace:pickFiles");
  services.mainWindow = { isDestroyed: () => false };
  assert.equal(await confirmation, false);
  await selection;
  assert.equal(services.selectedPreviewFiles.size, 0);
});

test("preview and system open/reveal share the current window's exact selected file", async () => {
  const { services, invoke } = setup();
  const workspace = join(dir, "workspace");
  mkdirSync(workspace);
  const selected = join(dir, "selected.txt");
  const other = join(dir, "other.txt");
  writeFileSync(selected, "hello");
  writeFileSync(other, "other");
  services.mainWindow = { isDestroyed: () => false };
  dialog.showOpenDialog = async () => ({ canceled: false, filePaths: [selected] });
  const opened = [];
  shell.openPath = async path => { opened.push(path); return ""; };
  shell.showItemInFolder = path => opened.push(path);
  await invoke("workspace:pickFiles");
  assert.equal((await invoke("workspace:previewFile", workspace, selected)).text, "hello");
  await invoke("shell:openPath", workspace, selected);
  await invoke("shell:showItemInFolder", workspace, selected);
  for (const channel of ["workspace:previewFile", "shell:openPath", "shell:showItemInFolder"]) {
    await assert.rejects(invoke(channel, workspace, other), { code: "EOUTSIDE" });
  }
  assert.deepEqual(opened, [selected, selected]);
});

test("the public preload and main process agree on all requests and event subscriptions", async () => {
  const { handlers } = setup();
  const ipc = require(electron);
  const channels = new Set();
  const subscriptions = new Map();
  let api;
  const chosen = {};
  ipc.webUtils = { getPathForFile: file => file === chosen ? outfile : "" };
  ipc.contextBridge = {
    exposeInMainWorld: (name, value) => {
      assert.equal(name, "zeroDesktop");
      api = value;
    },
  };
  ipc.ipcRenderer = {
    invoke: async (channel, ...args) => {
      assert.ok(!channels.has(channel), "duplicate request " + channel);
      channels.add(channel);
      return { channel, args };
    },
    send(channel, value) {
      if (channel === "workspace:fileTransferred") {
        assert.equal(value, outfile);
      } else {
        assert.equal(channel, "app:setLocale");
        assert.equal(value, "en-US");
      }
      channels.add(channel);
    },
    on(channel, callback) {
      assert.ok(!subscriptions.has(channel));
      subscriptions.set(channel, callback);
    },
    removeListener(channel, callback) {
      assert.equal(subscriptions.get(channel), callback);
      subscriptions.delete(channel);
    },
  };
  const entry = join(dir, "preload.cjs");
  await build({
    entryPoints: ["electron/preload.ts"],
    alias: { electron }, external: [electron], bundle: true, platform: "node", outfile: entry,
  });
  require(entry);
  assert.deepEqual(Object.keys(api).sort(), ["agent", "browser", "platform", "setLocale", "shell", "workspace"]);
  api.setLocale("en-US");
  assert.equal(api.workspace.getDroppedFilePath({ path: outfile }), "");
  assert.equal(channels.has("workspace:fileTransferred"), false);
  assert.equal(api.workspace.getDroppedFilePath(chosen), outfile);
  assert.equal(channels.has("workspace:fileTransferred"), true);
  const topics = {
    onEvent: "agent://event", onSkillsChanged: "agent://skills-changed",
    onMcpChanged: "agent://mcp-changed", onTasksChanged: "agent://tasks-changed",
    onResumableChanged: "agent://resumable-changed", onUsageChanged: "agent://usage-changed",
    onStateChange: "browser://state",
  };
  for (const domain of ["agent", "workspace", "browser", "shell"]) {
    for (const [method, request] of Object.entries(api[domain])) {
      if (method === "getDroppedFilePath") continue;
      const topic = topics[method];
      if (topic) {
        let delivered;
        const unsubscribe = request((...data) => { delivered = data; });
        subscriptions.get(topic)({ sender: "main" }, { sample: 1 });
        assert.deepEqual(delivered, [{ sample: 1 }]);
        unsubscribe();
        assert.equal(subscriptions.size, 0);
        delete topics[method];
        continue;
      }
      const args = ["example", { id: 1 }];
      assert.deepEqual(await request(...args), { channel: domain + ":" + method, args });
    }
  }
  assert.deepEqual(topics, {});
  assert.deepEqual(channels, new Set(handlers.keys()));
});
