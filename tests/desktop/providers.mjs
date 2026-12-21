import assert from "node:assert/strict";
import { createServer } from "node:http";
import { setTimeout as delay } from "node:timers/promises";
import { button, configure, desktop, shortcut } from "./helpers.mjs";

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
    await p.getByText("retry-model", { exact: true }).waitFor();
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
    await p.getByText("old-route-model", { exact: true }).waitFor();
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
