import assert from "node:assert/strict";
import { setTimeout as sleep } from "node:timers/promises";
import { button, configure, desktop, draft, hoverDashboard, send, shortcut, composerStop, untilIdle } from "./helpers.mjs";
import { withRelay } from "./relay.mjs";

await withRelay(async ({ url, received, request, script, disconnect, reconnect }) => {
  await desktop(async ({ page: p }) => {
    await configure(p, url + "/v1", "fixture");
    const chat = p.getByRole("region", { name: "对话记录" });
    const visible = (text) => chat.getByText(text, { exact: true }).waitFor();
    const retry = p.getByTestId("model-retry");
    const now = button(p, "立即重连");
    const resume = button(p, "继续执行");
    const network = (type) => p.evaluate((name) => window.dispatchEvent(new Event(name)), type);
    const capture = async name => {
      if (process.env.ZERO_NETWORK_SHOTS) await p.screenshot({ path: process.env.ZERO_NETWORK_SHOTS + "/" + name + ".png" });
    };
    const fresh = () => p.keyboard.press(shortcut + "+n");
    const finished = async (count) => {
      await untilIdle(p);
      await retry.waitFor({ state: "hidden" });
      assert.equal(received.length, count, "Unexpected number of model requests");
    };

    {
      const n = received.length;
      script.push({ silent: true }, { silent: true }, "RECONNECTED_ONLINE");
      await send(p, "NETWORK_GAP");
      const first = await request(n + 1);
      first.delta("DISCARDED_FRAGMENT_A");
      await visible("DISCARDED_FRAGMENT_A");
      first.res.destroy();
      await retry.waitFor();
      // Allow one automatic retry. The next delay is at least 8.5s with jitter.
      const second = await request(n + 2);
      second.delta("DISCARDED_FRAGMENT_B");
      await visible("DISCARDED_FRAGMENT_B");
      await retry.waitFor({ state: "hidden" });
      await network("offline");
      const disconnected = performance.now();
      second.res.destroy();
      await retry.waitFor();
      await network("online");
      const recovered = await request(n + 3);
      assert.ok(performance.now() - disconnected < 2500, "Online event did not wake the retry");
      await visible("RECONNECTED_ONLINE");
      await finished(n + 3);
      assert.doesNotMatch(await chat.innerText(), /DISCARDED_FRAGMENT/);
      assert.doesNotMatch(JSON.stringify(recovered.body), /DISCARDED_FRAGMENT/);
      assert.equal(await chat.getByText("NETWORK_GAP", { exact: true }).count(), 1);
      console.log("PASS a dropped stream retries automatically, then online wakes the next backoff without stale text");
    }

    {
      await fresh();
      const n = received.length;
      script.push({ status: 429, error: "rate limit", retryAfter: 6 }, "AFTER_RATE_LIMIT");
      const started = performance.now();
      await send(p, "RATE_LIMIT");
      await retry.waitFor();
      assert.equal(await now.count(), 0);
      await p.reload();
      await retry.waitFor();
      await composerStop(p).waitFor();
      const dashboard = await hoverDashboard(p);
      await dashboard.getByText("等待重连", { exact: true }).waitFor();
      await dashboard.getByText("第 1 轮", { exact: true }).waitFor();
      assert.equal(await now.count(), 0);
      await network("offline");
      await network("online");
      await request(n + 2);
      assert.ok(performance.now() - started >= 5950, "Reload or online bypassed Retry-After");
      await visible("AFTER_RATE_LIMIT");
      await finished(n + 2);
      await dashboard.getByText(/上次.*第 1 轮/).waitFor();
      await p.keyboard.press("Escape");
      console.log("PASS HTTP 429 survives reload, hides immediate retry and honors Retry-After across online events");
    }

    {
      await fresh();
      const n = received.length;
      script.push({ silent: true });
      await send(p, "STOP_IN_BACKOFF");
      const stream = await request(n + 1);
      stream.delta("PRE_STOP_FRAGMENT");
      await visible("PRE_STOP_FRAGMENT");
      await send(p, "WAIT_UNTIL_RELEASED");
      await p.getByText("排队待发 (1)").waitFor();
      await draft(p).fill("unsent draft");
      stream.res.destroy();
      await retry.waitFor();
      await composerStop(p).click();
      await resume.waitFor();
      await network("online");
      await sleep(6000); // Past the first 5s timer plus its maximum jitter.
      await finished(n + 1);
      await button(p, "发送下一条").waitFor();
      assert.equal(await draft(p).inputValue(), "unsent draft");
      await chat.getByText("查看断线前的未完成回复").click();
      await visible("PRE_STOP_FRAGMENT");
      await capture("cancelled");
      console.log("PASS composer Stop cancels retry and online wakeups while retaining the held queue and draft");
    }

    {
      await fresh();
      await button(p.getByTestId("composer-toolbar"), "自动").click();
      await p.getByRole("button", { name: /^快速/ }).last().click();
      await button(p, "快速").waitFor();
      const n = received.length;
      const prompt = "/plan PLAN_DURING_OUTAGE";
      const unavailable = { status: 503, error: "service unavailable" };
      const retries = 10;
      const exhausted = n + 1 + retries;
      script.push(...Array(1 + retries).fill(unavailable));
      await send(p, prompt);
      await retry.waitFor();
      await send(p, "AFTER_RESUME_FIFO");
      await p.getByText("排队待发 (1)").waitFor();
      for (let attempt = 1; attempt <= retries; attempt++) {
        await retry.getByText(`第 ${attempt}/${retries} 次`).waitFor();
        await now.click();
        await request(n + attempt + 1);
      }
      await resume.waitFor();
      await button(p, "发送下一条").waitFor();
      await finished(exhausted);

      // A resume can fail before producing a token too. Its own terminal
      // event must restore the action and leave the queue held.
      script.push({ status: 401, error: "invalid api key" });
      await resume.click();
      await request(exhausted + 1);
      await resume.waitFor();
      await button(p, "发送下一条").waitFor();
      await finished(exhausted + 1);
      await chat.getByText(/请检查供应商的 API Key/).waitFor();
      await capture("credentials");
      await button(chat, "检查模型设置").click();
      await p.getByPlaceholder("https://api.openai.com/v1").waitFor();
      await p.keyboard.press("Escape");
      script.push("PLAN_RECOVERED", "FIFO_RELEASED");
      await resume.click();
      await visible("FIFO_RELEASED");
      await finished(exhausted + 3);
      for (const { body } of received.slice(n, exhausted + 2)) {
        assert.match(JSON.stringify(body), /Planning mode is ON/);
        assert.doesNotMatch(JSON.stringify(body), /AFTER_RESUME_FIFO/);
      }
      const queued = JSON.stringify(received.at(-1).body);
      assert.match(queued, /PLAN_RECOVERED/);
      assert.match(queued, /AFTER_RESUME_FIFO/);
      assert.doesNotMatch(queued, /Planning mode is ON/);
      assert.equal(await chat.getByText(prompt, { exact: true }).count(), 1);
      await button(p, "快速").waitFor();
      console.log("PASS 503 retry exhaustion and failed resume retain /plan, then release a Fast queue entry once");
    }

    {
      await fresh();
      const n = received.length;
      await disconnect();
      await send(p, "MODEL_OFFLINE");
      await retry.getByText(/第 1\/10 次/).waitFor();
      await now.click();
      await retry.getByText(/第 2\/10 次/).waitFor();
      await capture("offline");
      await button(p, "fixture").click();
      await button(p, "model-b").click();
      await button(p, "model-b").waitFor();
      script.push("RELAY_BACK_UP");
      await reconnect();
      await network("online");
      const result = await request(n + 1);
      assert.equal(result.body.model, "model-b");
      await visible("RELAY_BACK_UP");
      await finished(n + 1);
      assert.equal(await chat.getByText("MODEL_OFFLINE", { exact: true }).count(), 1);
      console.log("PASS actual connection refusal, manual wakeup, switch model and restart the relay without resending the turn");
    }
  });
});
