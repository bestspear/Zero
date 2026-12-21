import assert from "node:assert/strict";
import { button, configure, desktop, send, shortcut, untilIdle } from "./helpers.mjs";
import { withRelay } from "./relay.mjs";

// Keep the user's real relay running. Only close the disposable endpoint,
// then repair the test profile's provider while the original turn is waiting.
await withRelay(async ({ url, disconnect }) => {
  await desktop(async ({ page: p }) => {
    const relay = "http://127.0.0.1:8787/v1";
    await configure(p, relay, "qwen3.8-flash");
    const changeEndpoint = async base => {
      await p.keyboard.press(shortcut + "+,");
      await p.getByLabel("API Base URL").fill(base);
      await button(p, "保存配置").click();
      await p.getByText("已保存", { exact: true }).first().waitFor();
      await p.keyboard.press("Escape");
    };
    await disconnect();
    await changeEndpoint(url + "/v1");
    const prompt = "请勿使用工具或制定计划，只回复字符串 ONLINE_67132";
    await send(p, prompt);
    const notice = p.getByTestId("model-retry");
    await notice.getByText("无法连接模型").waitFor();
    await changeEndpoint(relay);
    // Let the engine's own timer fire, as with a relay returning on a LAN.
    await untilIdle(p, 90000);
    await notice.waitFor({ state: "hidden" });
    const chat = p.getByRole("region", { name: "对话记录" });
    await chat.getByText("ONLINE_67132", { exact: true }).waitFor();
    assert.equal(await chat.getByText(prompt, { exact: true }).count(), 1);
    assert.equal(await chat.locator('[data-assistant-turn="done"]').count(), 1);
    console.log("PASS real Qwen recovers the same turn after correcting the unreachable Base URL during automatic retry");
  });
});
