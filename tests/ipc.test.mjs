import assert from "node:assert/strict";
import { EventEmitter } from "node:events";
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

test("workspace checkpoints belong to the main window and never take filesystem paths", async () => {
  const { handlers, services } = setup();
  const webContents = { mainFrame: {} };
  services.mainWindow = { webContents, isDestroyed: () => false };
  const event = { sender: webContents, senderFrame: webContents.mainFrame };
  const child = { sender: webContents, senderFrame: {} };
  const read = handlers.get("workspace:readSnapshot");
  const commit = handlers.get("workspace:commitSnapshot");
  const save = handlers.get("workspace:saveSnapshot");
  read(event);
  assert.deepEqual(event.returnValue, { data: null });
  commit(child, "child");
  assert.equal(child.returnValue, "EACCES");
  commit(event, { path: "other" });
  assert.equal(event.returnValue, "EINVAL");
  commit(event, "source");
  assert.equal(event.returnValue, null);
  read(child);
  assert.equal(child.returnValue.error, "EACCES");
  assert.equal(await save({}, "other"), "EACCES");
  read(event);
  assert.equal(event.returnValue.data, "source");
  assert.equal(await save(event, "updated"), null);
  read(event);
  assert.equal(event.returnValue.data, "updated");
});

test("history pages are profile-scoped and accessible only to the live main frame", async () => {
  const { handlers, services } = setup();
  const sender = { mainFrame: {} };
  services.mainWindow = { webContents: sender, isDestroyed: () => false };
  const owner = { sender, senderFrame: sender.mainFrame };
  const write = handlers.get("workspace:writeHistoryPage");
  const read = handlers.get("workspace:readHistoryPage");
  const prune = handlers.get("workspace:pruneHistoryPages");
  const raw = JSON.stringify([{ role: "user", content: "original" }]);
  const key = await write(owner, raw);
  assert.match(key, /^[a-f0-9]{64}$/);
  for (const event of [{ ...owner, sender: {} }, { ...owner, senderFrame: {} }]) {
    await assert.rejects(write(event, "[]"), /EACCES/);
    await assert.rejects(read(event, key), /EACCES/);
    await assert.rejects(prune(event, []), /EACCES/);
  }
  await assert.rejects(write(owner, { path: outfile }), /EINVAL/);
  await assert.rejects(read(owner, outfile), /EINVAL/);
  await assert.rejects(prune(owner, [outfile]), /EINVAL/);
  await prune(owner, [key, key]);
  assert.equal(await read(owner, key), raw);
  services.mainWindow = { webContents: { mainFrame: {} }, isDestroyed: () => false };
  await assert.rejects(prune(owner, []), /EACCES/);
  const next = services.mainWindow.webContents;
  const reopened = { sender: next, senderFrame: next.mainFrame };
  assert.equal(await read(reopened, key), raw);
  await prune(reopened, []);
  await assert.rejects(read(reopened, key), { code: "ENOENT" });
});

test("legacy tool output recovery can only be invoked by the current main frame", async () => {
  const { handlers, services } = setup();
  const sender = { mainFrame: {} };
  services.mainWindow = { webContents: sender, isDestroyed: () => false };
  const owner = { sender, senderFrame: sender.mainFrame };
  const recover = handlers.get("workspace:recoverToolOutput");
  const args = ["session", "run-a-tc-56-call-a", "exec", "x".repeat(200) + "\n... [trimmed in local cache]"];
  assert.equal(await recover(owner, ...args), null);
  const calls = [];
  services.agentBridge = { recoverToolOutput: (...args) => { calls.push(args); return "restored"; } };
  for (const event of [{ ...owner, sender: {} }, { ...owner, senderFrame: {} }]) {
    await assert.rejects(recover(event, ...args), /EACCES/);
  }
  for (const i of args.keys()) assert.equal(await recover(owner, ...args.with(i, {})), null);
  assert.equal(await recover(owner, ...args), "restored");
  services.mainWindow.isDestroyed = () => true;
  await assert.rejects(recover(owner, ...args), /EACCES/);
  assert.deepEqual(calls, [args]);
});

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

test("completion notifications are silent, private and restricted to a background window's main frame", () => {
  const { handlers, services } = setup();
  const notify = handlers.get("shell:notifyTaskCompletion");
  const shown = [];
  const actions = [];
  let focused = true, minimized = false, destroyed = false;
  const sender = {
    mainFrame: {}, isDestroyed: () => false,
    send: (...args) => actions.push(args),
  };
  const event = { sender, senderFrame: sender.mainFrame };
  const owner = {
    webContents: sender, isDestroyed: () => destroyed,
    isFocused: () => focused, isMinimized: () => minimized,
    restore: () => actions.push("restore"), show: () => actions.push("show"), focus: () => actions.push("focus"),
  };
  const ipc = require(electron);
  ipc.Notification = class extends EventEmitter {
    static isSupported() { return true; }
    constructor(options) { super(); this.options = options; }
    show() { shown.push(this); }
  };
  assert.equal(notify(event, "private-id", true), false);
  services.mainWindow = owner;
  assert.equal(notify(event, "private-id", true), false);
  minimized = true;
  assert.equal(notify({ ...event, senderFrame: {} }, "private-id", true), false);
  assert.equal(notify({ ...event, sender: {} }, "private-id", true), false);
  assert.equal(notify(event, " ", true), false);
  assert.equal(shown.length, 0);
  assert.equal(notify(event, "private-id", true), true);
  assert.deepEqual(shown[0].options, { title: "任务已完成", body: "点击查看会话", silent: true });
  shown[0].emit("click");
  shown[0].emit("click");
  assert.deepEqual(actions, ["restore", "show", "focus", ["shell://task-completion-click", "private-id"]]);

  focused = minimized = false;
  actions.length = 0;
  assert.equal(notify(event, "other", false), true);
  assert.equal(shown[1].options.title, "Task completed");
  services.mainWindow = { ...owner };
  shown[1].emit("click");
  services.mainWindow = owner;
  assert.equal(notify(event, "other", false), true);
  destroyed = true;
  shown[2].emit("click");
  assert.deepEqual(actions, []);
  destroyed = false;
  ipc.Notification.isSupported = () => false;
  assert.equal(notify(event, "other", false), false);
  assert.equal(shown.length, 3);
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
    sendSync(channel, ...args) {
      assert.ok(["workspace:readSnapshot", "workspace:commitSnapshot"].includes(channel));
      channels.add(channel);
      return { channel, args };
    },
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
    onTaskCompletionClick: "shell://task-completion-click",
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
      const args = method === "readSnapshot" ? [] : method === "commitSnapshot" ? ["example"] : ["example", { id: 1 }];
      assert.deepEqual(await request(...args), { channel: domain + ":" + method, args });
    }
  }
  assert.deepEqual(topics, {});
  assert.deepEqual(channels, new Set(handlers.keys()));
});
