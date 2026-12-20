import assert from "node:assert/strict";
import { existsSync, readFileSync } from "node:fs";
import path from "node:path";
import { desktop, configure, topStop, button, send, draft, shortcut, untilIdle } from "./helpers.mjs";
import { withRelay, eventually, tools } from "./relay.mjs";

await withRelay(async ({ url, received, request, script }) => {
  await desktop(async ({ page: p, app, workspace }, restart) => {
    const text = (name) => p.getByText(name, { exact: true });
    const visible = (name) => text(name).last().waitFor();
    const fresh = () => p.keyboard.press(shortcut + "+n");
    const active = () => p.evaluate(() => window.zeroDesktop.agent.listActiveRuns());
    const tasks = () => p.evaluate(() => window.zeroDesktop.agent.listTasks());
    const newStream = async (prompt) => {
      const n = received.length + 1;
      await send(p, prompt);
      await topStop(p).waitFor();
      const stream = await request(n);
      await visible("stream" + n);
      return stream;
    };
    const finished = async (name) => {
      await visible(name);
      await untilIdle(p);
    };
    const width = async (width, height) => {
      await app.evaluate(
        ({ BrowserWindow }, [w, h]) =>
          BrowserWindow.getAllWindows()
            .find((win) => win.getTitle().includes("Zero"))
            .setSize(w, h),
        [width, height]
      );
      await p.waitForFunction((w) => innerWidth === w, width);
    };
    const clickable = async (locator) => {
      await locator.waitFor();
      assert.ok(
        await locator.evaluate((e) => {
          const { x, y, width, height } = e.getBoundingClientRect();
          return e.contains(document.elementFromPoint(x + width / 2, y + height / 2));
        }),
        "button is covered or off-screen"
      );
    };

    await send(p, "draft needs a provider");
    await button(p, "添加供应商").waitFor();
    await p.keyboard.press("Escape");
    assert.equal(await draft(p).inputValue(), "draft needs a provider");
    await configure(p, url + "/v1", "fixture");
    assert.equal(await draft(p).inputValue(), "");
    await draft(p).fill("中文");
    await draft(p).dispatchEvent("keydown", { key: "Enter", isComposing: true });
    await draft(p).press("Shift+Enter");
    assert.equal(await draft(p).inputValue(), "中文\n");
    assert.equal(received.length, 0);
    const first = await newStream("queue-test");
    await send(p, "discard");
    await send(p, "edit-me");
    await send(p, "third");
    await p.getByTitle("移出队列").first().click();
    await p.getByTitle("放回输入框编辑").first().click();
    assert.equal(await draft(p).inputValue(), "edit-me");
    await draft(p).fill("edited @sample");
    await text("sample.txt").first().click();
    await button(p, "排队").click();
    await visible("排队待发 (2)");
    await draft(p).fill("retained draft");
    assert.equal(received.length, 1);
    script.push("third-done", "edited-done");
    first.finish(" done");
    await finished("edited-done");
    assert.equal(received.length, 3);
    assert.match(JSON.stringify(received[1].body), /third/);
    assert.doesNotMatch(JSON.stringify(received[1].body), /discard|edit-me|edited/);
    assert.match(JSON.stringify(received[2].body), /Attached files: sample.txt/);
    assert.equal(await draft(p).inputValue(), "retained draft");
    await fresh();
    assert.equal(await draft(p).inputValue(), "");
    await button(p, "fixture").click();
    await button(p, "model-b").click();
    const other = await newStream("other-session");
    assert.equal(other.body.model, "model-b");
    await text("queue-test").first().click();
    assert.equal(await draft(p).inputValue(), "retained draft");
    const here = await newStream("second active run");
    assert.equal(here.body.model, "fixture");
    assert.equal((await active()).length, 2);
    await topStop(p).click();
    await eventually(() => here.closed, "Stream did not close");
    assert.equal(other.closed, false);
    assert.equal((await active()).length, 1);
    await button(p, "继续执行").waitFor();
    other.finish(" finished elsewhere");
    await eventually(async () => !(await active()).length, "other run didn't finish");
    console.log("PASS IME, drafts, attachments, FIFO edit/delete, isolated models and concurrent Stop");

    const n = received.length;
    script.push("resumed");
    await button(p, "继续执行").click();
    await untilIdle(p);
    await eventually(() => received.length === n + 1, "resume did not start");
    assert.match(JSON.stringify(received.at(-1).body), /Snapshot Resume/);
    await p
      .locator("main")
      .getByText(/resumed/)
      .last()
      .waitFor();
    assert.equal(await p.locator("main").getByText("second active run", { exact: true }).count(), 1);
    const steer = await newStream("steer");
    await send(p, "after-steer");
    await send(p, "promote-this");
    await button(p, "插队").last().click();
    await eventually(() => steer.closed, "steering did not release initial request");
    const mid = await request(n + 3);
    assert.match(JSON.stringify(mid.body), /promote-this/);
    await send(p, "change-again", shortcut + "+Enter");
    const mid2 = await request(n + 4);
    assert.match(JSON.stringify(mid2.body), /change-again/);
    assert.match((await active())[0].runId, /-int-2$/);
    script.push("after-steer-done");
    mid2.finish(" steer-done");
    await finished("after-steer-done");
    assert.equal(received.length, n + 5);
    console.log("PASS immediate resume, promote, consecutive steering and queue drain");

    await fresh();
    const stream = await newStream("reload-stream");
    await send(p, "after-reload");
    await draft(p).fill("saved!");
    await p.reload();
    await visible("排队待发 (1)");
    await topStop(p).waitFor();
    assert.equal(await draft(p).inputValue(), "saved!");
    script.push({ error: "deliberate failure" });
    await send(p, "after-error");
    stream.finish(" before failure");
    await p
      .locator("main")
      .getByText(/deliberate failure/)
      .last()
      .waitFor();
    await button(p, "发送下一条").waitFor();
    assert.equal(await text("after-error").count(), 1);
    script.push("retried");
    await button(p, "发送下一条").click();
    await finished("retried");
    console.log("PASS live reload, queue pauses on HTTP error, manual continuation");

    await fresh();
    const emptyIndex = received.length + 1;
    script.push({ silent: true });
    await send(p, "empty model response");
    const empty = await request(emptyIndex);
    await send(p, "wait for review");
    await visible("排队待发 (1)");
    script.push({ content: "" });
    empty.res.end("data: [DONE]\n\n");
    await p
      .getByText(/模型本次未返回正文输出/)
      .last()
      .waitFor();
    await button(p, "发送下一条").waitFor();
    await untilIdle(p);
    assert.doesNotMatch(JSON.stringify(received.at(-1).body), /wait for review/);
    script.push("manual-after-empty");
    await button(p, "发送下一条").click();
    await finished("manual-after-empty");
    console.log("PASS repeated empty answers trigger an error and hold the queue");

    const write = (file) => tools(["fs", { action: "write", path: file, content: "approved!" }]);
    await fresh();
    await p.getByTitle("执行权限与审批策略").click();
    await p
      .getByRole("button", { name: /手动审批/ })
      .last()
      .click();
    script.push(write("denied.txt"), "refused");
    await send(p, "need-rejection");
    await button(p, "拒绝").click();
    await finished("refused");
    assert.equal(existsSync(path.join(workspace, "denied.txt")), false);
    script.push(write("allowed.txt"), "wrote-file");
    await send(p, "need-approval");
    await button(p, "继续").click();
    await finished("wrote-file");
    assert.equal(readFileSync(path.join(workspace, "allowed.txt"), "utf8"), "approved!");
    script.push(write("stop.txt"));
    await send(p, "stop-before-approval");
    await button(p, "拒绝").waitFor();
    await send(p, "approve-queue");
    await topStop(p).click();
    await untilIdle(p);
    assert.equal(await button(p, "继续").count(), 0);
    assert.equal(existsSync(path.join(workspace, "stop.txt")), false);
    await button(p, "发送下一条").waitFor();
    console.log("PASS approval, rejection, Stop during approval, file contents and pending queue");

    await fresh();
    await width(960, 640);
    await p.keyboard.press(shortcut + "+\\");
    const narrow = await newStream("narrow-window");
    for (let i = 0; i < 15; i++) await send(p, "queued item " + i);
    await draft(p).fill("long line\n".repeat(30));
    await visible("排队待发 (15)");
    await clickable(topStop(p));
    await clickable(p.locator("main button[aria-label='停止']").last());
    await clickable(button(p, "排队"));
    await topStop(p).click();
    await eventually(() => narrow.closed, "narrow Stop didn't release request");
    await button(p, "发送下一条").waitFor();
    await p.keyboard.press(shortcut + "+\\");
    await width(1260, 800);
    await fresh();
    const stopped = await newStream("composer-stop");
    await p.locator("main button[aria-label='停止']").last().click();
    await eventually(() => stopped.closed, "bottom stop didn't release request");
    script.push("after-rapid-stop");
    await send(p, "send immediately");
    await finished("after-rapid-stop");
    console.log("PASS both Stop buttons, min-size viewport, 15 queued items, long draft and rapid resend");

    await fresh();
    const beforeDoubleClick = received.length;
    await draft(p).fill("one deliberate send");
    await button(p, "发送").dblclick({ delay: 60 });
    await visible("stream" + (beforeDoubleClick + 1));
    await draft(p).fill("unsent draft");
    await button(p.locator("main"), "停止").last().dblclick({ delay: 60 });
    await button(p, "继续执行").waitFor();
    await untilIdle(p);
    assert.equal(await draft(p).inputValue(), "unsent draft");
    assert.equal(received.length, beforeDoubleClick + 1);
    await fresh();
    await newStream("no automatic resume");
    await button(p.locator("main"), "停止").last().dblclick({ delay: 60 });
    await button(p, "继续执行").waitFor();
    await untilIdle(p);
    assert.equal(received.length, beforeDoubleClick + 2);
    console.log("PASS double click cannot stop a new request, submit a draft or restart a paused run");

    await fresh();
    await newStream("pause then compact");
    await send(p, "deliberately held");
    await topStop(p).click();
    await button(p, "发送下一条").waitFor();
    await p.reload();
    await button(p, "继续执行").waitFor();
    const beforeCompact = received.length;
    script.push("compressed");
    await send(p, "/compact");
    await p
      .getByText(/已完成中间上下文压缩/)
      .last()
      .waitFor();
    await button(p, "发送下一条").waitFor();
    await button(p, "继续执行").waitFor();
    await untilIdle(p);
    assert.equal(received.length, beforeCompact + 1);
    assert.doesNotMatch(JSON.stringify(received.at(-1).body), /deliberately held/);
    script.push("resumed-after-compact", "released-on-resume");
    await button(p, "继续执行").click();
    await finished("released-on-resume");
    await visible("resumed-after-compact");
    assert.equal(received.length, beforeCompact + 3);
    assert.match(JSON.stringify(received.at(-1).body), /deliberately held/);
    console.log("PASS explicit pause survives reload and compaction until user resumes the queue");

    await fresh();
    const interrupted = await newStream("process-shutdown");
    await send(p, "after-startup");
    script.push("recovered", "startup-queue-done");
    ({ page: p, app } = await restart());
    await finished("startup-queue-done");
    assert.ok(interrupted.closed);
    assert.match(JSON.stringify(received.at(-2).body), /Snapshot Resume/);
    assert.match(JSON.stringify(received.at(-1).body), /after-startup/);
    await send(p, "/clear");
    await visible("今天想做点什么？");
    console.log("PASS shutdown recovery resumes only interrupted work and drains the correct queue");
  });
});
