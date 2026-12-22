import assert from "node:assert/strict";
import { existsSync, readFileSync } from "node:fs";
import path from "node:path";
import { createServer } from "node:http";
import { once } from "node:events";
import { answerRemoval, desktop, configure, button, draft, send, shortcut, composerStop, untilIdle } from "./helpers.mjs";
import { withRelay, tools, eventually } from "./relay.mjs";

const calls = [];
const mcp = createServer(async (req, res) => {
  let body = "";
  for await (const chunk of req) body += chunk;
  if (!body) return res.writeHead(204).end();
  const { method, id, params } = JSON.parse(body);
  if (id === undefined) return res.writeHead(202).end();
  const results = {
    initialize: {
      protocolVersion: "2024-11-05",
      capabilities: { tools: {} },
      serverInfo: { name: "echo", version: "1" },
    },
    "tools/list": {
      tools: [
        {
          name: "echo",
          description: "return a test string",
          inputSchema: { type: "object", properties: { text: { type: "string" } } },
        },
      ],
    },
    "tools/call": {
      content: [{ type: "text", text: "result_" + params?.arguments?.text }],
      structuredContent: { result: "result_" + params?.arguments?.text, duplicate: true },
    },
  };
  if (method === "tools/call") calls.push(params);
  res
    .writeHead(200, { "content-type": "application/json" })
    .end(JSON.stringify({ jsonrpc: "2.0", id, result: results[method] }));
});
mcp.listen(0, "127.0.0.1");
await once(mcp, "listening");
try {
  await withRelay(async ({ url, script, received, stalledPages }) => {
    await desktop(async ({ page: p, workspace, app }) => {
      const text = (name) => p.getByText(name, { exact: true });
      const settings = async (tab) => {
        await p.keyboard.press(shortcut + "+,");
        await button(p, tab).click();
      };
      const close = () => p.keyboard.press("Escape");
      const finish = async (prompt, label, ...replies) => {
        script.push(...replies, label);
        await send(p, prompt);
        await text(label).last().waitFor();
        await untilIdle(p);
      };
      const outputs = () =>
        received
          .at(-1)
          .body.messages.filter((m) => m.role === "tool")
          .map((m) => m.content)
          .join("\n");
      await configure(p, url + "/v1", "fixture");
      await p.evaluate(() =>
        window.zeroDesktop.agent.updateConfig({ fullAccess: false, autoApprove: true })
      );
      await settings("MCP 服务");
      await button(p, "去对话添加 MCP (/mcp)").click();
      await p.getByRole("dialog").waitFor({ state: "hidden" });
      assert.equal(await draft(p).inputValue(), "/mcp ");
      await finish(
        "/mcp 请帮我接入 loopback 服务",
        "mcp-added",
        tools([
          "mcp",
          {
            action: "import_json",
            configJson: JSON.stringify({
              mcpServers: {
                loopback: {
                  url: "http://127.0.0.1:" + mcp.address().port + "/mcp",
                  domain: "testing",
                  description: "Loopback echo MCP server",
                },
              },
            }),
          },
        ])
      );
      await settings("MCP 服务");
      await p.getByRole("dialog").getByText("L1: testing", { exact: true }).waitFor();
      await button(p, "断开").click();
      await button(p, "连接").click();
      await button(p, "断开").waitFor();
      await close();
      await finish(
        "check progressive mcp",
        "progressive-done",
        tools(
          ["mcp", { action: "servers" }],
          ["mcp", { action: "list_tools", server: "loopback" }],
          ["mcp", { action: "describe_tool", server: "loopback", tool: "echo" }],
          ["mcp", { action: "call", server: "loopback", tool: "echo", arguments: { text: "alpha" } }]
        )
      );
      const sentToolNames = (received.at(-1).body.tools || []).map((t) => t.function?.name);
      assert.ok(!sentToolNames.some((n) => String(n).startsWith("mcp__")), "Token 0 tools stay static without MCP schema bloat");
      assert.deepEqual(calls, [{ name: "echo", arguments: { text: "alpha" } }]);
      const mcpToolOutputs = outputs();
      assert.match(mcpToolOutputs, /result_alpha/);
      assert.doesNotMatch(mcpToolOutputs, /structuredContent/);
      await settings("MCP 服务");
      await p.getByTitle("移除", { exact: true }).click();
      await p.getByText(/尚未接入任何 MCP/).waitFor();
      await close();
      console.log("PASS agent-driven MCP import, 3-layer progressive call, clean result unpacking, disconnect/reconnect and removal");

      const fs = (action, args = {}) => ["fs", { action, path: "note.txt", ...args }];
      const plan = (action, args = {}) => ["plan", { action, ...args }];
      const skill = (action, args = {}) => ["skill", { action, id: "local-test", ...args }];
      await finish(
        "task with plan",
        "plan-done",
        tools(
          plan("set", { steps: [{ id: "a", title: "Create file", status: "in_progress" }] }),
          fs("write", { content: "first" })
        ),
        tools(fs("edit", { target: "first", replacement: "second" })),
        tools(fs("read"), fs("search", { path: ".", query: "note" }), fs("list", { path: "." })),
        tools(plan("update", { stepId: "a", status: "done" }))
      );
      assert.equal(readFileSync(path.join(workspace, "note.txt"), "utf8"), "second");
      assert.match(outputs(), /second/);
      assert.equal(await p.locator('[data-plan-dock], [data-plan-timeline], [data-tool="plan"]').count(), 0);
      assert.equal(
        (await p.evaluate(() => window.zeroDesktop.agent.listSessions()))[0].currentPlan[0].status,
        "done"
      );
      await finish(
        "do more",
        "more-done",
        tools(plan("add", { title: "More work", status: "pending" }), skill("begin_create")),
        tools(skill("save", { domain: "testing", summary: "use a fixture", content: "expect LOCAL_STEP" })),
        tools(
          skill("read"),
          skill("list"),
          ["session", { action: "search", query: "task with plan" }],
          ["computer", { action: "info" }]
        ),
        tools(plan("clear"))
      );
      assert.match(outputs(), /LOCAL_STEP/);
      assert.match(outputs(), /task with plan/);
      assert.equal((await p.evaluate(() => window.zeroDesktop.agent.getSkills())).total, 1);
      await settings("Skills");
      await p
        .getByText(/use a fixture/)
        .first()
        .waitFor();
      await close();
      await finish(
        "clean up",
        "cleaned",
        tools(skill("delete"), fs("delete"), fs("mkdir", { path: "created" }))
      );
      assert.equal(existsSync(path.join(workspace, "note.txt")), false);
      assert.equal(existsSync(path.join(workspace, "created")), true);
      assert.equal((await p.evaluate(() => window.zeroDesktop.agent.getSkills())).total, 0);
      await finish(
        "inspect browser",
        "browser-finished",
        tools(["browser", { action: "new_tab", mode: "headless", url: url + "/page" }]),
        tools(["browser", { action: "snapshot", mode: "headless" }])
      );
      assert.match(outputs(), /Apply/);
      console.log(
        "PASS plan, filesystem, session search, computer info, skill create/read/list/delete and browser from Agent"
      );

      script.push(tools(["browser", { action: "wait", mode: "headless", ms: 2000 }]), "wait-ended");
      await send(p, "hold for edits");
      await p.getByRole("region", { name: "对话记录" }).locator("button .animate-spin").first().waitFor();
      await send(p, "pending_one", shortcut + "+Enter");
      await p.getByTitle("取消插队并放回输入框编辑").click();
      assert.equal(await draft(p).inputValue(), "pending_one");
      await send(p, "pending_two", shortcut + "+Enter");
      await p.getByTitle("取消插队", { exact: true }).click();
      await text("wait-ended").waitFor();
      await untilIdle(p);
      assert.doesNotMatch(JSON.stringify(received.at(-1).body), /pending_one|pending_two/);
      console.log("PASS editing and cancelling pending steering before a tool finishes");

      script.push("summary-content");
      await send(p, "/compact");
      await p
        .getByText(/已完成中间上下文压缩/)
        .last()
        .waitFor();
      await untilIdle(p);
      assert.equal((await p.evaluate(() => window.zeroDesktop.agent.listSessions()))[0].compactionCount, 1);
      await finish("continue after summary", "compact-done");
      assert.match(JSON.stringify(received.at(-1).body), /summary-content/);
      const id = (await p.evaluate(() => window.zeroDesktop.agent.listSessions()))[0].id;
      const row = p.locator(`[data-conversation-id="${id}"]`);
      await row.click({ button: "right" });
      await answerRemoval(app, () => p.getByRole("menuitem", { name: "删除", exact: true }).click(), true);
      await eventually(
        async () =>
          !(await p.evaluate(() => window.zeroDesktop.agent.listSessions())).some((s) => s.id === id),
        "session survived deletion"
      );
      await p.reload();
      await p.locator("main textarea").waitFor();
      assert.equal(await text("check native").count(), 0);
      console.log("PASS compaction, next request reads summary and session deletion persists");

      await p.keyboard.press(shortcut + "+n");
      const count = received.length;
      const otherTab = await p.evaluate(() =>
        window.zeroDesktop.browser.getState().then((s) => s.activeHeadlessTabId)
      );
      assert.ok(otherTab);
      script.push(tools(["browser", { action: "new_tab", mode: "headless", url: url + "/hold" }]));
      await send(p, "long navigation");
      await eventually(() => stalledPages.length === 1, "page request did not arrive", 11000);
      await composerStop(p).click();
      await eventually(() => stalledPages[0].closed, "Stop left the navigation open", 1800);
      await untilIdle(p);
      const previous = await p.evaluate(
        (tabId) => window.zeroDesktop.browser.executeTool("browser_snapshot", { tabId }),
        otherTab
      );
      assert.match(JSON.stringify(previous.data), /Apply/);
      script.push(tools(["browser", { action: "wait", tabId: otherTab, ms: 20000 }]));
      await send(p, "delayed wait");
      await p.getByRole("region", { name: "对话记录" }).locator("button .animate-spin").first().waitFor();
      await composerStop(p).click();
      await untilIdle(p, 2000);
      await finish("send after browser cancellation", "browser-cancelled");
      assert.equal(received.length, count + 3);
      console.log("PASS Stop aborts a stalled page request and a browser wait, leaving other tabs usable");
    });
  });
} finally {
  mcp.closeAllConnections();
  mcp.close();
}
