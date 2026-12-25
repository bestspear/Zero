import assert from "node:assert/strict";
import { createServer } from "node:http";
import { setTimeout as delay } from "node:timers/promises";
import { activeSessionRow, button, configure, desktop, send, shortcut, untilIdle } from "./helpers.mjs";

// Hold selected responses open so edits occur strictly between request and reply.
let pending;
let retryCalls = 0;
const server = createServer((req, res) => {
  if (req.headers.authorization !== "Bearer sk-local") return res.writeHead(401).end("Unauthorized");
  const respond = (ids) => {
    res.writeHead(200, { "Content-Type": "application/json" });
    res.end(JSON.stringify({ data: ids.map((id) => ({ id })) }));
  };
  if (req.url === "/v1/models") respond(["pro", "qwen3.8-flash", "qwen3.8-max"]);
  else if (req.url === "/slow/v1/models") pending = () => respond(["old-route-model"]);
  else if (req.url === "/retry/v1/models") {
    if (++retryCalls === 1) res.writeHead(503).end("Temporarily unavailable");
    else respond(["retry-model"]);
  }
  else res.writeHead(404).end("Not found");
});
await new Promise((done) => server.listen(0, "127.0.0.1", done));
const origin = `http://127.0.0.1:${server.address().port}`;
const url = origin + "/v1";
const delayed = origin + "/slow/v1";

try {
  await desktop(async ({ page: p }, restart) => {
    const open = () => p.keyboard.press(shortcut + "+,");
    const base = () => p.getByLabel("API Base URL");
    const key = () => p.getByLabel("API Key", { exact: true });
    const config = () => p.evaluate(() => window.zeroDesktop.agent.getConfig());
    const saved = () => p.getByText("已保存", { exact: true }).first().waitFor();
    const fetchModels = () => button(p, "拉取模型").click();
    const beginSlowFetch = async () => {
      pending = null;
      await base().fill(delayed);
      await fetchModels();
      for (let i = 0; i < 200 && !pending; i++) await delay(10);
      assert.ok(pending, "model discovery did not start");
    };

    await configure(p, url, "qwen3.8-flash");
    await open();
    assert.equal(await base().inputValue(), url);
    assert.equal(await key().getAttribute("type"), "password");
    await button(p, "显示 API Key").click();
    assert.equal(await key().getAttribute("type"), "text");
    await button(p, "隐藏 API Key").click();

    await p.getByPlaceholder(/手动添加模型 ID/).fill("manual-test");
    await p.getByPlaceholder("上下文(可选)").fill("128000");
    await p.getByPlaceholder(/手动添加模型 ID/).press("Enter");
    await p.getByText("manual-test", { exact: true }).waitFor();
    await fetchModels();
    await p.getByText(/已拉取 4 个模型/).waitFor();
    const manual = (await config()).providers[0].models.find((m) => m.id === "manual-test");
    assert.equal(manual.contextWindowTokens, 128000);
    await button(p, "移除模型 manual-test").click();
    await p.getByText("manual-test", { exact: true }).waitFor({ state: "hidden" });
    console.log("PASS model discovery, API key visibility and manual model retention");

    await beginSlowFetch();
    await base().fill(url);
    await key().fill("changed-key");
    await button(p, "保存配置").click();
    await saved();
    pending();
    await delay(100);
    const result = (await config()).providers[0];
    assert.equal(result.baseUrl, url);
    assert.equal(result.apiKey, "changed-key");
    assert.ok(!result.models.some((m) => m.id === "old-route-model"));
    assert.equal(await p.getByText("old-route-model").count(), 0);
    await fetchModels();
    await p.getByText(/401.*Unauthorized/).waitFor();
    assert.deepEqual((await config()).providers[0].models, result.models);
    console.log("PASS endpoint change during discovery and failed refresh preserve settings");

    await key().fill("sk-local");
    await beginSlowFetch();
    const filter = p.getByPlaceholder("筛选模型...");
    await filter.fill("qwen");
    await p.getByLabel("取消全选").uncheck();
    await saved();
    pending();
    await delay(100);
    const current = await config();
    assert.equal(current.activeModelId, "pro");
    assert.deepEqual(
      current.providers[0].models.filter((m) => m.enabled).map((m) => m.id),
      ["pro"]
    );
    assert.equal(await p.getByText("old-route-model").count(), 0);
    await p.getByLabel("全选", { exact: true }).check();
    await filter.fill("");
    await saved();
    assert.ok((await config()).providers[0].models.every((m) => m.enabled));
    console.log("PASS filtered model enable/disable, default fallback and stale response");

    await beginSlowFetch();
    await base().fill("https://");
    await button(p, "保存配置").click();
    await p.getByText(/请检查接口地址和端口/).waitFor();
    assert.equal((await config()).providers[0].baseUrl, delayed);
    await fetchModels();
    await p.getByText(/请检查接口地址和端口/).waitFor();
    assert.equal((await config()).providers[0].baseUrl, delayed);
    await base().fill(origin + "/retry/v1");
    await fetchModels();
    await p.getByRole("dialog").getByText("retry-model", { exact: true }).waitFor();
    assert.equal(retryCalls, 2);
    pending();
    await delay(100);
    assert.equal(await p.getByText("old-route-model").count(), 0);
    assert.ok(!(await config()).providers[0].models.some((m) => m.id === "old-route-model"));
    console.log("PASS invalid URL, immediate endpoint correction and retry after 503");

    await beginSlowFetch();
    await p.keyboard.press("Escape");
    await open();
    await base().waitFor();
    await p.getByText(/正在拉取模型/).waitFor();
    assert.ok(await button(p, "拉取模型").isDisabled());
    pending();
    await p.getByRole("dialog").getByText("old-route-model", { exact: true }).waitFor();
    console.log("PASS model discovery survives closing and reopening settings");

    await beginSlowFetch();
    await button(p, "删除").click();
    await p.getByText("尚未选择模型供应商").waitFor();
    pending();
    await delay(100);
    assert.deepEqual((await config()).providers, []);
    ({ page: p } = await restart());
    assert.deepEqual((await config()).providers, []);
    console.log("PASS deleted provider stays deleted after late response and restart");
  });
} finally {
  server.closeAllConnections();
  server.close();
}

// Both endpoints stay online so a stale provider, key or model is observable on the wire.
const calls = [];
const catalogs = {
  a: [{ id: "old" }, { id: "old-extra" }, { id: "shared", name: "Shared A" }],
  b: [{ id: "new" }, { id: "shared", name: "Shared B" }],
};
let releaseCatalog;
const replacement = createServer(async (req, res) => {
  const reply = (status, data) =>
    res.writeHead(status, { "Content-Type": "application/json" }).end(JSON.stringify(data));
  const route = req.url.match(/^\/(a|b)\/v1\/(models|chat\/completions)$/);
  if (!route) return res.writeHead(404).end();
  const catalog = catalogs[route[1]];
  const key = route[1] === "a" ? "Bearer sk-local" : "Bearer sk-local-b";
  const unauthorized = () => reply(401, { error: { message: "Unauthorized" } });
  if (route[2] === "models") {
    if (req.headers.authorization !== key) return unauthorized();
    if (route[1] === "b" && !releaseCatalog) {
      await new Promise(resolve => { releaseCatalog = resolve; });
    }
    return reply(200, { data: catalog });
  }
  let body = "";
  for await (const chunk of req) body += chunk;
  const requested = JSON.parse(body).model;
  calls.push([req.url, req.headers.authorization, requested]);
  if (req.headers.authorization !== key) return unauthorized();
  if (!catalog.some((model) => model.id === requested)) {
    return reply(404, { error: { message: `Model ${requested} not found or not available` } });
  }
  reply(200, { choices: [{ message: { content: "Hello " + calls.length } }] });
});
await new Promise((done) => replacement.listen(0, "127.0.0.1", done));
try {
  await desktop(async ({ page: p }, restart) => {
    const host = `http://127.0.0.1:${replacement.address().port}`;
    const chat = () => p.getByRole("region", { name: "对话记录" });
    const currentSession = () => activeSessionRow(p).getAttribute("data-conversation-id");
    const config = () => p.evaluate(() => window.zeroDesktop.agent.getConfig());
    const assertCatalogB = async () => {
      const { activeModelId, providers } = await config();
      assert.equal(activeModelId, "new");
      assert.equal(providers[0].baseUrl, host + "/b/v1");
      assert.deepEqual(providers[0].models.map((m) => m.id), ["new", "shared"]);
      assert.equal(providers[0].models[1].name, "Shared B");

      await p.keyboard.press(shortcut + "+,");
      const dialog = p.getByRole("dialog");
      for (const { id } of catalogs.b) await button(dialog, `移除模型 ${id}`).waitFor();
      // Count disabled rows too. The composer menu only shows enabled models.
      assert.equal(await dialog.getByRole("button", { name: /^移除模型 / }).count(), catalogs.b.length);
      await p.keyboard.press("Escape");
      await dialog.waitFor({ state: "hidden" });
    };
    const greet = async (expected) => {
      const next = calls.length + 1;
      await send(p, "你好");
      await chat().getByText("Hello " + next, { exact: true }).waitFor();
      await untilIdle(p);
      assert.equal(calls.length, next);
      assert.deepEqual(calls.at(-1), expected);
    };
    const expectedB = ["/b/v1/chat/completions", "Bearer sk-local-b", "new"];
    await configure(p, host + "/a/v1", "old");
    await greet(["/a/v1/chat/completions", "Bearer sk-local", "old"]);
    const original = await currentSession();

    // Both an alias and a customized catalog model should stay local to A.
    await button(p, "old").click();
    const context = button(p, "设置 old-extra 上下文大小");
    await context.click();
    await button(p, "400K").click();
    await context.filter({ hasText: "400K" }).waitFor();
    await button(p, "管理供应商与加载模型").click();
    const dialog = p.getByRole("dialog");
    const alias = dialog.getByPlaceholder(/手动添加模型 ID/);
    await alias.fill("old-alias");
    await alias.press("Enter");
    await dialog.getByText("已保存", { exact: true }).waitFor();
    const modelsA = (await config()).providers[0].models;
    assert.equal(modelsA.find((m) => m.id === "old-alias").source, "manual");
    assert.equal(modelsA.find((m) => m.id === "old-extra").contextWindowTokens, 400_000);
    assert.equal(modelsA.find((m) => m.id === "shared").name, "Shared A");

    await dialog.getByLabel("API Base URL").fill(host + "/b/v1");
    await dialog.getByLabel("API Key", { exact: true }).fill("sk-local-b");
    await button(dialog, "保存配置").click();
    await dialog.getByText("已保存", { exact: true }).waitFor();
    await p.keyboard.press("Escape");
    // Enter while the new catalog is still on the wire. Sending A's old
    // model ID to B, even briefly, would produce a terminal 404.
    await send(p, "你好");
    await p.waitForFunction(async () => (await window.zeroDesktop.agent.listActiveRuns()).length === 1);
    assert.equal(calls.length, 1);
    releaseCatalog();
    await button(p, "new").waitFor();
    await chat().getByText("Hello 2", { exact: true }).waitFor();
    await untilIdle(p);
    assert.deepEqual(calls[1], expectedB);
    assert.equal(await currentSession(), original);
    await assertCatalogB();
    ({ page: p } = await restart());
    await button(p, "new").waitFor();
    assert.equal(await currentSession(), original);
    await assertCatalogB();
    await greet(expectedB);
    await p.keyboard.press(shortcut + "+n");
    await greet(expectedB);
    assert.notEqual(await currentSession(), original);
    assert.equal(calls.length, 4);
    console.log("PASS replacing provider URL and key moves existing, restored and new chats to the refreshed model");

    // Explicitly select a manual model absent from B's catalog to exercise a real 404.
    await p.keyboard.press(shortcut + "+,");
    const manual = p.getByPlaceholder(/手动添加模型 ID/);
    await manual.fill("old");
    await manual.press("Enter");
    await p.getByText("已保存", { exact: true }).waitFor();
    await p.keyboard.press("Escape");
    await button(p, "new").click();
    await button(p, "old").click();
    await button(p, "管理供应商与加载模型").waitFor({ state: "hidden" });
    await button(p, "old").waitFor();
    const count = calls.length;
    await send(p, "你好");
    await chat().getByText(/模型.*重新选择/).waitFor();
    await untilIdle(p);
    assert.deepEqual(calls.slice(count), [["/b/v1/chat/completions", "Bearer sk-local-b", "old"]]);
    console.log("PASS an unavailable model reports a selection hint without retrying");
  });
} finally {
  replacement.closeAllConnections();
  replacement.close();
}
