import assert from "node:assert/strict";
import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { button, configure, desktop, draft, send, composerStop, untilIdle } from "./helpers.mjs";
import { eventually, tools, withRelay } from "./relay.mjs";

await withRelay(async ({ url, received, script }) => {
  await desktop(async ({ app, page: p, workspace }) => {
    // Let Chromium construct the native edit menu. Capture it instead of
    // opening a system menu or using the user's clipboard.
    await app.evaluate(({ Menu }) => {
      Menu.prototype.popup = function () { globalThis.menu = this; };
    });
    const menu = async () => {
      await app.evaluate(() => globalThis.menu = null);
      await draft(p).click({ button: "right" });
      await eventually(() => app.evaluate(() => Boolean(globalThis.menu)), "context menu not shown");
      return app.evaluate(() => globalThis.menu.items.map(item => item.label));
    };
    await draft(p).fill("menu sample");
    assert.ok((await menu()).includes("全选"));
    await app.evaluate(() => globalThis.menu.items.find(item => item.label === "全选").click());
    await eventually(async () => draft(p).evaluate(e => e.selectionStart === 0 && e.selectionEnd === e.value.length),
      "Select All did not select the draft");
    await p.getByTitle("Switch to English").click();
    assert.ok((await menu()).includes("Paste and Match Style"));
    await p.getByTitle("切换为简体中文").click();
    console.log("PASS native context menu uses the current language and Select All targets the active draft");

    if (process.platform !== "darwin") return;
    // Run only controlled executables. No real pasteboard, other apps, desktop
    // screenshots, notifications, or simulated user input are touched here.
    const bin = join(workspace, "bin");
    mkdirSync(bin);
    for (const name of ["pbpaste", "pbcopy", "osascript", "screencapture", "open"]) {
      const executable = [
        "#!/bin/sh",
        'printf "%s\\n" "' + name + '" >> "$TMPDIR/invocations"',
        name === "pbpaste" ? "echo fixture-clipboard" : "",
        name === "pbcopy" ? '/bin/cat > "$TMPDIR/copied"' : "",
        name === "screencapture" ? 'echo fixture > "$2"' : "",
        name === "osascript" ? 'printf "%s\\n" "$@" >> "$TMPDIR/actions"; echo Zero' : "",
      ].join("\n");
      writeFileSync(join(bin, name), executable + "\n", { mode: 0o755 });
    }
    await app.evaluate((_, [bin, workspace]) => {
      process.env.PATH = bin;
      process.env.TMPDIR = workspace;
    }, [bin, workspace]);
    await configure(p, url + "/v1", "fixture");
    await p.getByTitle("执行权限与审批策略").click();
    await p.getByRole("button", { name: /手动审批/ }).last().click();
    const calls = join(workspace, "invocations");
    const computer = (action, args = {}) => tools(["computer", { action, ...args }]);
    script.push(computer("clipboard_read"), "permission-denied");
    await send(p, "do not read");
    await button(p, "拒绝").click();
    await p.getByText("permission-denied", { exact: true }).waitFor();
    await untilIdle(p);
    assert.ok(!existsSync(calls));
    assert.match(JSON.stringify(received.at(-1).body), /Rejected by user/);
    script.push(computer("screenshot"));
    await send(p, "stop this");
    await button(p, "拒绝").waitFor();
    await composerStop(p).click();
    await untilIdle(p);
    assert.ok(!existsSync(calls));
    console.log("PASS manual rejection and Stop prevent clipboard and screenshot operations");

    for (const action of ["clipboard_read", "clipboard_write", "active_app", "open_app", "notify", "screenshot", "keystroke"]) {
      const reply = "ok-" + action;
      script.push(computer(action, { target: "Sample App", text: "仅测试" }), reply);
      await send(p, "perform " + action);
      await button(p, "继续").click();
      await p.getByText(reply, { exact: true }).waitFor();
      await untilIdle(p);
      if (action === "clipboard_read") assert.match(JSON.stringify(received.at(-1).body), /fixture-clipboard/);
    }
    assert.deepEqual(readFileSync(calls, "utf8").trim().split("\n"),
      ["pbpaste", "pbcopy", "osascript", "open", "osascript", "screencapture", "osascript"]);
    assert.equal(readFileSync(join(workspace, "copied"), "utf8"), "仅测试");
    assert.match(readFileSync(join(workspace, "actions"), "utf8"), /keystroke/);
    console.log("PASS approved desktop actions invoke the expected isolated command exactly once");
  });
});
