import assert from "node:assert/strict";
import { button, configure, desktop, draft, send, shortcut, composerStop, untilIdle } from "./helpers.mjs";
import { eventually, withRelay } from "./relay.mjs";

await withRelay(async ({ url, received, request, script }) => {
  await desktop(async ({ page: p }, restart) => {
    const toolbar = p.getByTestId("composer-toolbar");
    await button(toolbar, "自动").waitFor();
    await configure(p, url + "/v1", "fixture");
    const history = p.getByRole("region", { name: "对话记录" });
    const chooseMode = async (from, to) => {
      await button(toolbar, from).click();
      await toolbar.getByText(to, { exact: true }).click();
      await button(toolbar, to).waitFor();
    };
    const sent = async (prompt, response) => {
      script.push(response);
      await send(p, prompt);
      await history.getByText(response.split("\n")[0], { exact: true }).last().waitFor();
      await untilIdle(p);
      return JSON.stringify(received.at(-1).body);
    };
    await button(toolbar, "自动").waitFor();
    assert.match(await sent("默认模式", "DEFAULT_AUTO"), /Mode: auto\b/);
    assert.match(await sent("/plan 单次规划", "ONE_OFF_PLAN"), /Mode: planning\b/);
    await button(toolbar, "自动").waitFor();
    assert.match(await sent("回到默认模式", "AUTO_AGAIN"), /Mode: auto\b/);
    await p.keyboard.press(shortcut + "+n");
    await history.waitFor({ state: "detached" });
    console.log("PASS Auto is the initial mode and the model returns to Auto after a single /plan turn");
    await chooseMode("自动", "快速");
    const code = 'const value = "零";';
    const markdown = "COPY_EXAMPLE\n\n" + "\x60\x60\x60js\n" + code + "\n\x60\x60\x60";
    assert.match(await sent("/plan 新计划", markdown), /Planning mode is ON/);
    await button(p, "快速").waitFor();
    console.log("PASS /plan sends a planning turn even in Fast mode without overwriting the selected mode");

    // Test UI feedback and the exact clipboard values without changing the user's pasteboard.
    await p.evaluate(() => {
      window.copies = [];
      Object.defineProperty(navigator, "clipboard", { value: {
        writeText: async (value) => {
          if (window.denyCopy) throw new Error("Denied");
          window.copies.push(value);
        }
      } });
    });
    assert.equal(await button(history, "复制").count(), 3);
    const codeCopy = history.locator("pre").locator("..").getByRole("button");
    await p.evaluate(() => window.denyCopy = true);
    await codeCopy.click();
    await button(history, "复制失败，请重试").waitFor();
    await p.evaluate(() => window.denyCopy = false);
    await codeCopy.click();
    await button(history, "已复制").first().waitFor();
    await button(history, "复制").first().click();
    await button(history, "复制").last().click();
    assert.deepEqual(await p.evaluate(() => window.copies), [code, "/plan 新计划", markdown]);
    console.log("PASS denied clipboard can retry and copies of code, user message and full Markdown stay distinct");

    const active = received.length + 1;
    await send(p, "hold fast");
    const fast = await request(active);
    assert.match(fast.body.messages.at(-1).content, /Mode: fast\b/);
    assert.doesNotMatch(JSON.stringify(fast.body), /Planning mode is ON/);
    await chooseMode("快速", "规划");
    await send(p, "midturn plan", shortcut + "+Enter");
    const steered = await request(active + 1);
    assert.match(JSON.stringify(steered.body), /Planning mode (is )?ON/);
    await chooseMode("规划", "自动");
    await send(p, "automatic queue");
    await p.getByText("排队待发 (1)").waitFor();
    await chooseMode("自动", "规划");
    steered.finish("done-steering");
    const automatic = await request(active + 2);
    assert.match(automatic.body.messages.at(-1).content, /Mode: auto\b/);
    assert.doesNotMatch(JSON.stringify(automatic.body), /Planning mode (is )?ON/);
    automatic.finish("done-automatic");
    await untilIdle(p);
    await button(p, "规划").waitFor();
    console.log("PASS steering uses the selected mode and queued items retain their own mode after a switch");

    assert.match(await sent("/skill 记录复盘", "authoring-ok"), /Skill Authoring Protocol/);
    for (let i = 1; i <= 4; i++) {
      await sent("问题" + i, "回答" + i + "\n\n" + ("long paragraph\n\n".repeat(9)));
    }
    const rail = p.getByRole("button", { name: /^Turn 1: / });
    await rail.hover();
    await rail.click();
    await eventually(async () => await history.evaluate(e => e.scrollTop < 80), "turn navigator did not reach first turn");
    await button(p, "回到底部").click();
    await eventually(async () => await history.evaluate(e => e.scrollHeight - e.clientHeight - e.scrollTop < 20), "jump to latest");
    console.log("PASS /skill enables authoring, turn navigation and jump to latest work in a long chat");

    const total = received.length;
    await send(p, "old chat still running");
    const old = await request(total + 1);
    await send(p, "/clear");
    await composerStop(p).waitFor({ state: "hidden" });
    await history.waitFor({ state: "detached" });
    await button(toolbar, "自动").waitFor();
    assert.equal(await draft(p).inputValue(), "");
    assert.equal(old.closed, false);
    old.finish("return-to-previous");
    await p.keyboard.press(shortcut + "+k");
    await p.getByPlaceholder("搜索对话、项目或命令...").fill("新计划");
    await p.keyboard.press("Enter");
    await history.getByText(/return-to-previous/).waitFor();
    await untilIdle(p);
    assert.equal(received.length, total + 1);
    console.log("PASS /clear leaves active work alone and command search reopens the original completed conversation");
    await button(toolbar, "规划").waitFor();
    const restored = await restart();
    await button(restored.page.getByTestId("composer-toolbar"), "规划").waitFor();
    await restored.page.keyboard.press(shortcut + "+n");
    await button(restored.page.getByTestId("composer-toolbar"), "自动").waitFor();
    console.log("PASS explicit Planning survives restart while a fresh chat starts in Auto");
  });
});
