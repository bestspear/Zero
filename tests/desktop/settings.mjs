import assert from "node:assert/strict";
import { createServer } from "node:http";
import { mkdirSync, rmdirSync } from "node:fs";
import { dirname, join } from "node:path";
import { button, desktop, draft, send, shortcut, composerStop, untilIdle } from "./helpers.mjs";
import { eventually, tools, withRelay } from "./relay.mjs";

await withRelay(async ({ url, script, received, request }) => {
  await desktop(async ({ page: p, workspace, app }, restart) => {
    const dialog = () => p.getByRole("dialog");
    const config = () => p.evaluate(() => window.zeroDesktop.agent.getConfig());
    const click = (name) => button(p, name).click();
    const open = () => p.keyboard.press(shortcut + "+,");
    const close = async () => {
      await p.keyboard.press("Escape");
      await dialog().waitFor({ state: "hidden" });
    };
    const openedProviders = () => button(p, "添加供应商").waitFor();
    const fresh = () => p.keyboard.press(shortcut + "+n");
    const row = (id) => dialog().getByText(id, { exact: true }).locator("../..");
    const isDefault = (id) => row(id).getByText("默认模型", { exact: true }).waitFor();
    const selectDefault = (id) => button(row(id), "设为默认").click();
    const reply = async (label) => {
      await p.getByRole("region", { name: "对话记录" }).getByText(label, { exact: true }).waitFor();
      await untilIdle(p);
    };

    // Settings remembers its tab. All three model setup links must still open Providers.
    await open();
    await click("Skills");
    await close();
    await click("先添加模型供应商并加载模型");
    await openedProviders();
    await click("Skills");
    await close();
    await click("未加载模型");
    await click("管理供应商与加载模型");
    await openedProviders();
    await click("通用与工具");
    await close();
    await send(p, "first-draft");
    await openedProviders();
    assert.equal(await draft(p).inputValue(), "first-draft");
    assert.equal(received.length, 0);
    console.log("PASS first-use actions open Providers from any settings tab and preserve the draft");

    const lock = join(dirname(workspace), "Zero", "zero-agent-data", "agent-config.json.tmp");
    const add = async () => {
      await click("添加供应商");
      await p.getByText("自定义 OpenAI 兼容", { exact: true }).click();
    };
    const failure = () => dialog().getByText(/供应商配置保存失败/).waitFor();
    mkdirSync(lock);
    try {
      await add();
      await failure();
      assert.equal((await config()).providers.length, 0);
    } finally {
      rmdirSync(lock);
    }
    await add();
    await p.getByLabel("供应商名称").fill("local");
    await p.getByLabel("API Base URL").fill(url + "/v1");
    await p.getByLabel("API Key", { exact: true }).fill("sk-local");
    await click("拉取模型");
    await isDefault("fixture");
    await selectDefault("model-b");
    await isDefault("model-b");
    await close();
    await button(p, "model-b").waitFor();
    script.push("first-reply");
    await draft(p).press("Enter");
    await reply("first-reply");
    assert.equal((await request(1)).body.model, "model-b");
    console.log("PASS initial draft uses the chosen default after a failed provider write and retry");

    await open();
    mkdirSync(lock);
    try {
      await selectDefault("fixture");
      await failure();
      await isDefault("model-b");
      await click("删除");
      await failure();
      assert.equal((await config()).activeModelId, "model-b");
      await close();
      await click("model-b");
      await click("fixture");
      await p.getByText(/模型切换失败/).waitFor();
      assert.equal((await config()).activeModelId, "model-b");
    } finally {
      rmdirSync(lock);
    }
    await draft(p).fill("retry choice");
    script.push("switched");
    // Submit during the model-selection IPC, before the next browser event turn.
    await button(p, "fixture").evaluate((el) => {
      el.click();
      const input = document.querySelector("main textarea");
      input.focus();
      input.dispatchEvent(new KeyboardEvent("keydown", { key: "Enter", bubbles: true, cancelable: true }));
    });
    await button(p, "管理供应商与加载模型").waitFor({ state: "hidden" });
    await reply("switched");
    assert.equal((await request(2)).body.model, "fixture");
    console.log("PASS failed model selection and provider deletion retain the old model until retry");

    await open();
    await row("fixture").getByRole("checkbox").uncheck();
    await isDefault("model-b");
    await row("fixture").getByRole("checkbox").check();
    await button(row("fixture"), "设为默认").waitFor();
    assert.equal((await config()).activeModelId, "model-b");
    await close();
    await button(p, "fixture").waitFor();
    await fresh();
    await button(p, "model-b").waitFor();
    script.push("fresh-default");
    await send(p, "new-draft");
    await reply("fresh-default");
    assert.equal((await request(3)).body.model, "model-b");
    console.log("PASS re-enabling a retired default preserves session pins and new chat default");

    await open();
    const manual = () => p.getByPlaceholder(/手动添加模型 ID/);
    const ctx = () => p.getByPlaceholder("上下文(可选)");
    await manual().fill("model-b");
    await manual().press("Enter");
    await dialog().getByText(/此模型已存在/).waitFor();
    await manual().fill("manual");
    await ctx().fill("128k");
    await ctx().press("Enter");
    await dialog().getByText(/上下文大小需为/).waitFor();
    assert.equal((await config()).providers[0].models.length, 2);
    await ctx().fill("128000");
    await ctx().press("Enter");
    await row("manual").getByText("128K").waitFor();
    await eventually(async () => (await config()).providers[0].models[0].contextWindowTokens === 128000,
      "manual context limit not committed");
    await p.getByLabel("API Key", { exact: true }).fill("");
    await dialog().getByText(/请填写 API Key/).waitFor();
    await p.getByLabel("API Key", { exact: true }).fill("sk-local");
    console.log("PASS duplicate model, invalid manual window and missing key are actionable in Settings");

    await click("上下文与约束");
    await dialog().locator("textarea").fill("ONLY_TEST_RULE");
    await click("保存设置");
    await close();
    script.push("rules-confirmed");
    await send(p, "show rules");
    await reply("rules-confirmed");
    assert.match(JSON.stringify(received.at(-1).body.messages), /ONLY_TEST_RULE/);
    await open();
    await dialog().locator("textarea").fill("");
    await click("保存设置");
    await close();
    ({ page: p, app } = await restart());
    assert.deepEqual((await config()).hardConstraints, []);
    await open();
    await click("上下文与约束");
    assert.equal(await dialog().locator("textarea").inputValue(), "");
    console.log("PASS explicit rules reach the model and an intentionally cleared list survives restart");

    await click("MCP 服务");
    await click("去对话添加 MCP (/mcp)");
    await dialog().waitFor({ state: "hidden" });
    assert.equal(await draft(p).inputValue(), "/mcp ");
    assert.equal(received.length, 4);
    script.push(
      tools([
        "mcp",
        {
          action: "import_json",
          configJson: JSON.stringify({
            mcpServers: {
              dormant: {
                url: url + "/mcp",
                domain: "testing",
                description: "Disabled test MCP server",
                disabled: true,
              },
            },
          }),
        },
      ]),
      "mcp-imported"
    );
    await send(p, "/mcp 导入一个测试服务");
    await reply("mcp-imported");
    await open();
    await click("MCP 服务");
    await dialog().getByText("L1: testing", { exact: true }).waitFor();
    await dialog().getByText("Disabled test MCP server", { exact: true }).waitFor();
    const mcpLock = join(dirname(lock), "mcp-servers.json.tmp." + app.process().pid);
    mkdirSync(mcpLock);
    try {
      await dialog().getByTitle("移除", { exact: true }).click();
      await dialog().getByText(/移除 MCP 服务失败/).waitFor();
      assert.equal((await p.evaluate(() => window.zeroDesktop.agent.listMcpServers())).length, 1);
    } finally {
      rmdirSync(mcpLock);
    }
    await dialog().getByTitle("移除", { exact: true }).click();
    await dialog().getByText(/尚未接入任何 MCP/).waitFor();
    await close();
    console.log("PASS agent-driven MCP onboarding displays L1/L2 metadata and failed removal allows retry");

    script.push(
      tools(["skill", { action: "save", id: "settings-skill", domain: "tests", summary: "settings-check", content: "BODY_FROM_DISK" }]),
      "saved-skill"
    );
    await send(p, "save a skill");
    await reply("saved-skill");
    await open();
    await click("Skills");
    await dialog().getByText("settings-skill", { exact: true }).click();
    await dialog().getByText("BODY_FROM_DISK", { exact: true }).waitFor();
    const skillLock = join(dirname(lock), "skills.json.tmp");
    mkdirSync(skillLock);
    try {
      await dialog().getByTitle("删除 Skill").click();
      await dialog().getByText(/删除 Skill 失败/).waitFor();
      assert.equal((await p.evaluate(() => window.zeroDesktop.agent.getSkills())).total, 1);
    } finally {
      rmdirSync(skillLock);
    }
    await dialog().getByTitle("删除 Skill").click();
    await dialog().getByText(/尚未注册任何 Skill/).waitFor();
    console.log("PASS failed MCP and Skill removal keep existing entries and allow retry");
    await click("通用与工具");
    await click("紧凑");
    await click("浅色");
    await click("English");
    await button(p, "General").waitFor();
    await close();
    ({ page: p } = await restart());
    await p.locator("html[lang='en-US']:not(.dark)").waitFor();
    const firstReply = p.getByRole("region", { name: "Conversation history" }).locator("[data-assistant-turn]").first();
    await firstReply.waitFor();
    const gap = await firstReply.evaluate(el => {
      const row = el.parentElement;
      return row.getBoundingClientRect().top - row.previousElementSibling.getBoundingClientRect().bottom;
    });
    assert.equal(gap, 4, "compact conversation spacing survives restart");
    assert.equal((await p.evaluate(() => window.zeroDesktop.agent.getSkills())).total, 0);
    await open();
    await click("General");
    await click("简体中文");
    await close();
    console.log("PASS skill content and deletion, interface language, theme and density survive restart");

    const pausedIndex = received.length + 1;
    script.push({ silent: true });
    await send(p, "paused run");
    await request(pausedIndex);
    await send(p, "queued draft");
    await composerStop(p).click();
    await button(p, "继续执行").waitFor();
    await open();
    await click("模型供应商");
    await click("删除");
    await dialog().getByText("尚未选择模型供应商").waitFor();
    await click("Skills");
    await close();
    const count = received.length;
    for (const action of ["发送下一条", "继续执行"]) {
      await click(action);
      await openedProviders();
      await click("Skills");
      await close();
      assert.equal(received.length, count);
      await button(p, "继续执行").waitFor();
      await button(p, "发送下一条").waitFor();
    }
    console.log("PASS queued send and resume after provider deletion reopen setup without losing work");
  });
});

// Real Electron discovery and chat over loopback for all four protocols.
// Identical IDs make routing by model ID alone observable.
const routes = [
  { protocol: "openai", base: "/oa/v1", list: "/oa/v1/models", chat: "/oa/v1/chat/completions",
    entry: { id: "shared", name: { localized: true } } },
  { protocol: "anthropic", base: "/an/v1/messages", list: "/an/v1/models", chat: "/an/v1/messages",
    entry: { id: "shared", display_name: 12 } },
  { protocol: "gemini", base: "/ge/v1/models", list: "/ge/v1/models", chat: "/ge/v1/models/shared:generateContent",
    entry: { name: "models/shared", displayName: 3 } },
  { protocol: "ollama", base: "/ol/v1", list: "/ol/api/tags", chat: "/ol/v1/chat/completions",
    entry: { model: "shared" } },
];
const calls = [];
const server = createServer(async (req, res) => {
  const path = new URL(req.url, "http://127.0.0.1").pathname;
  const route = routes.find((r) => path === r.list || path === r.chat);
  if (!route) return res.writeHead(404).end();
  const reply = (content) => res.writeHead(200, { "Content-Type": "application/json" }).end(JSON.stringify(content));
  const { protocol, entry } = route;
  if (path === route.list) {
    const entries = [null, entry, entry, {}];
    return reply(["openai", "anthropic"].includes(protocol) ? { data: entries } : { models: entries });
  }
  let body = "";
  for await (const chunk of req) body += chunk;
  calls.push([protocol, protocol === "gemini" ? "shared" : JSON.parse(body).model]);
  const text = "reply_" + calls.length + "_" + protocol;
  if (protocol === "anthropic") return reply({ content: [{ type: "text", text }], stop_reason: "end_turn" });
  if (protocol === "gemini") return reply({ candidates: [{ content: { parts: [{ text }] } }] });
  reply({ choices: [{ message: { content: text } }] });
});
await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
try {
  await desktop(async ({ page: p }, restart) => {
    const checkRoute = async (route) => {
      const next = calls.length + 1;
      await send(p, "chat-" + route.protocol);
      await p.getByText("reply_" + next + "_" + route.protocol, { exact: true }).waitFor();
      await untilIdle(p);
      assert.equal(calls.length, next);
      assert.deepEqual(calls.at(-1), [route.protocol, "shared"]);
    };
    for (const route of routes) {
      await p.keyboard.press(shortcut + "+,");
      await button(p, "添加供应商").click();
      await p.getByText("自定义 OpenAI 兼容", { exact: true }).click();
      const dialog = p.getByRole("dialog");
      await dialog.getByLabel("供应商名称").fill("test-" + route.protocol);
      await dialog.getByLabel("接口协议").selectOption(route.protocol);
      await dialog.getByLabel("API Base URL").fill("http://127.0.0.1:" + server.address().port + route.base);
      if (route.protocol !== "ollama") await dialog.getByLabel("API Key", { exact: true }).fill("sk-local");
      await button(p, "拉取模型").click();
      await dialog.getByText(/已拉取 1 个模型/).waitFor();
      const filter = dialog.getByPlaceholder("筛选模型...");
      await filter.fill("nomatch");
      await dialog.getByText("无匹配模型").waitFor();
      await filter.fill("");
      if (await button(dialog, "设为默认").count()) await button(dialog, "设为默认").click();
      await dialog.getByText("默认模型", { exact: true }).waitFor();
      await p.keyboard.press("Escape");
      await p.keyboard.press(shortcut + "+n");
      await checkRoute(route);
      console.log("PASS model search and chat with malformed and duplicate catalog entries for", route.protocol);
    }
    ({ page: p } = await restart());
    for (const route of routes) {
      await p.locator("aside").first().getByText("chat-" + route.protocol, { exact: true }).click();
      await checkRoute(route);
    }
    console.log("PASS sessions sharing one model ID stay on the correct provider and protocol across restart");
  });
} finally {
  server.closeAllConnections();
  server.close();
}
