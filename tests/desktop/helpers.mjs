import { _electron } from "playwright-core";
import assert from "node:assert/strict";
import { realpathSync, mkdtempSync, mkdirSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import electron from "electron";

export async function desktop(test) {
  const root = mkdtempSync(path.join(realpathSync(tmpdir()), "zero-e2e-"));
  let workspace = path.join(root, "workspace");
  mkdirSync(path.join(root, "Zero"));
  mkdirSync(workspace);
  writeFileSync(path.join(root, ".test-profile"), "");
  writeFileSync(path.join(workspace, "sample.txt"), "Local test token 7419");
  const errors = [];
  let app;
  async function launch() {
    const env = { ...process.env, ZERO_E2E_ROOT: root, ZERO_E2E_WORKSPACE: path.basename(workspace), HOME: root };
    delete env.ELECTRON_RUN_AS_NODE;
    delete env.VITE_DEV_SERVER_URL;
    app = await _electron.launch({
      executablePath: electron,
      args: [fileURLToPath(new URL("./launch.cjs", import.meta.url))],
      env,
      cwd: workspace,
      timeout: 15000,
    });
    const page = await app.firstWindow();
    page.setDefaultTimeout(6500);
    page.on("pageerror", (e) => errors.push(String(e)));
    page.on("console", (m) => {
      if (m.type() === "error") errors.push(m.text());
    });
    await page.locator("textarea").first().waitFor();
    const dataPath = await app.evaluate(({ app }) => app.getPath("userData"));
    assert.equal(dataPath, path.join(root, "Zero"));
    const dir = await page.evaluate(() => window.zeroDesktop.workspace.getDefault());
    assert.equal(dir.path, workspace);
    return { app, page, workspace };
  }
  try {
    await test(await launch(), async ({ changeWorkspace = false } = {}) => {
      await app.close();
      if (changeWorkspace) {
        workspace = path.join(root, "workspace-next");
        mkdirSync(workspace);
      }
      return launch();
    });
    assert.deepEqual(errors, []);
  } catch (err) {
    console.error(
      "UI",
      await app
        ?.windows()[0]
        ?.locator("body")
        .innerText({ timeout: 1500 })
        .catch(() => ""),
      errors
    );
    throw err;
  } finally {
    await app?.close();
    rmSync(root, { recursive: true, force: true });
  }
}
export const button = (p, name) => p.getByRole("button", { name, exact: true });
export const composerStop = (p) => button(p.getByTestId("composer-toolbar"), /^(停止|Stop)$/);
export const draft = (p) => p.locator("main textarea").first();
export const shortcut = process.platform === "darwin" ? "Meta" : "Control";

export const sessionTitle = (p) => p.locator("header [data-session-title]");
export const activeSessionRow = (p) => p.locator('aside [data-conversation-id][aria-current="true"]');

export async function renameActiveSession(p, name) {
  const row = activeSessionRow(p);
  await row.click({ button: "right" });
  await p.getByRole("menuitem", { name: /^(重命名|Rename)$/ }).click();
  const input = row.getByRole("textbox");
  await input.fill(name);
  await input.press("Enter");
  await row.getByText(name, { exact: true }).waitFor();
  assert.equal(await sessionTitle(p).innerText(), name);
}

export const dashboardButton = (p) => button(p.locator("header"), "会话仪表盘");

export async function hoverDashboard(p, threshold) {
  const panel = p.getByRole("region", { name: "会话仪表盘", exact: true });
  await dashboardButton(p).hover();
  await panel.waitFor();
  if (threshold !== undefined) {
    const tokens = (threshold / 1_000).toLocaleString("en-US", { maximumFractionDigits: 3 });
    const trigger = panel.getByText("自动压缩触发", { exact: true }).locator("..");
    await trigger.getByText(new RegExp("^" + tokens.replace(".", "\\.") + "K(?:\\s|$)")).waitFor();
  }
  return panel;
}

export async function openContextTrace(p, threshold) {
  const panel = await hoverDashboard(p, threshold);
  await button(panel, "上下文详情").click();
  await panel.waitFor({ state: "hidden" });
}

// Match OpenAI's terminal streamed usage frame, separate from the final token.
export function finishStream(req, promptTokens, delta) {
  const frame = (body) => req.res.write("data: " + JSON.stringify(body) + "\n\n");
  frame({ choices: [{ delta, finish_reason: delta.tool_calls ? "tool_calls" : "stop" }] });
  frame({
    choices: [],
    usage: { prompt_tokens: promptTokens, completion_tokens: 24, total_tokens: promptTokens + 24 },
  });
  req.res.end("data: [DONE]\n\n");
}

// Exercise the real IPC and dialog options while keeping the OS prompt unattended.
export async function answerRemoval(app, action, accept) {
  await app.evaluate(({ dialog }, accept) => {
    const original = dialog.showMessageBox;
    globalThis.removal = null;
    dialog.showMessageBox = async (owner, options) => {
      dialog.showMessageBox = original;
      globalThis.removal = options;
      return { response: accept ? 1 : options.cancelId };
    };
  }, accept);
  await action();
  const options = await app.evaluate(() => globalThis.removal);
  assert.equal(options?.type, "warning", "missing deletion confirmation");
  assert.equal(options.cancelId, 0);
  assert.equal(options.defaultId, 0);
  return options;
}

export async function send(p, prompt, key = "Enter") {
  await draft(p).fill(prompt);
  await draft(p).press(key);
}
export async function untilIdle(p, timeout = 30000) {
  await p.waitForFunction(async () => {
    // Stop can remain available for background commands after the composer returns to Send or Resume.
    const toolbar = document.querySelector('[data-testid="composer-toolbar"]');
    const idleControl = toolbar?.querySelector('[data-composer-control="send"], [data-composer-control="resume"]');
    return Boolean(idleControl) && (await window.zeroDesktop.agent.listActiveRuns()).length === 0;
  }, undefined, { polling: 50, timeout });
}
export async function configure(p, url, model) {
  await p.keyboard.press(shortcut + "+,");
  await button(p, "添加供应商").click();
  await p.getByText("自定义 OpenAI 兼容", { exact: true }).click();
  await p.getByText("供应商名称", { exact: true }).locator("..").locator("input").fill("qwenwork");
  assert.equal(await p.locator("select").first().inputValue(), "openai");
  await p.getByPlaceholder("https://api.openai.com/v1").fill(url);
  await p.getByPlaceholder("sk-...").fill("sk-local");
  await p.getByLabel("启用该供应商").check();
  await button(p, "拉取模型").click();
  await p.getByText(/已拉取 \d+ 个模型/).waitFor({ timeout: 15000 });
  const row = p.getByText(model, { exact: true }).locator("../..");
  await row.getByRole("checkbox").check();
  if (!(await row.getByText("默认模型").count())) await button(row, "设为默认").click();
  await row.getByText("默认模型").waitFor();
  await p.keyboard.press("Escape");
  await p.keyboard.press(shortcut + "+n");
  await p.getByText(model, { exact: true }).waitFor();
  const info = await p.evaluate(() => window.zeroDesktop.agent.getRuntimeInfo());
  assert.equal(info.providerName, "qwenwork");
  assert.equal(info.model, model);
  console.log("PASS", info.providerName, info.provider, info.model, url);
}
