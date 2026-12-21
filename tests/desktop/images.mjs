import assert from "node:assert/strict";
import { writeFileSync } from "node:fs";
import { join } from "node:path";
import { button, configure, desktop, draft, send, shortcut, untilIdle } from "./helpers.mjs";
import { eventually, withRelay } from "./relay.mjs";

// Keep the OS clipboard untouched. Generate two distinguishable, decodable PNGs.
async function picture(page, color, name) {
  const url = await page.evaluate((fill) => {
    const canvas = document.createElement("canvas");
    canvas.width = 160;
    canvas.height = 96;
    const ctx = canvas.getContext("2d");
    ctx.fillStyle = fill;
    ctx.fillRect(0, 0, canvas.width, canvas.height);
    return canvas.toDataURL("image/png");
  }, color);
  return { name, url };
}

async function paste(target, files, text = "", options = {}) {
  await target.evaluate(
    (element, input) => {
      element.focus();
      const data = new DataTransfer();
      for (const { name, url, oversize } of input.files) {
        const bytes = Uint8Array.from(atob(url.split(",")[1]), (c) => c.charCodeAt(0));
        const parts = oversize ? [bytes, new Uint8Array(10 * 1024 * 1024)] : [bytes];
        data.items.add(new File(parts, name, { type: "image/png" }));
      }
      if (input.text) data.setData("text/plain", input.text);
      if (input.html) data.setData("text/html", input.html);
      const event = new ClipboardEvent("paste", { bubbles: true, cancelable: true, clipboardData: data });
      // A synthetic paste has no native text insertion. Reproduce the default
      // edit only when the app leaves it to Chromium.
      if (element.dispatchEvent(event) && input.text) document.execCommand("insertText", false, input.text);
      if (input.enter) {
        element.dispatchEvent(
          new KeyboardEvent("keydown", { bubbles: true, cancelable: true, key: "Enter" })
        );
      }
      if (input.edit) document.execCommand("insertText", false, input.edit);
      if (input.switchChat) {
        element.dispatchEvent(
          new KeyboardEvent("keydown", { bubbles: true, cancelable: true, key: "n", ctrlKey: true })
        );
      }
    },
    { files, text, ...options }
  );
}

function checkRequest(request, expected, prompt) {
  const content = request.body.messages.findLast((message) => message.role === "user")?.content;
  assert.ok(Array.isArray(content), "The model received plain text instead of a multimodal message");
  const urls = content.filter((part) => part.type === "image_url").map((part) => part.image_url.url);
  assert.deepEqual(
    urls,
    expected.map((item) => item.url),
    "The submitted images or their order changed"
  );
  if (prompt) {
    const text = content
      .filter((part) => part.type === "text")
      .map((part) => part.text)
      .join("");
    assert.ok(text.includes(prompt), "Prompt was lost");
  }
}

await withRelay(async ({ url, script, received, request }) => {
  await desktop(async ({ page: p, app, workspace }, restart) => {
    await configure(p, url + "/v1", "fixture");
    const green = await picture(p, "#269963", "绿图.png");
    const orange = await picture(p, "#df7731", "orange.png");
    const history = () => p.getByRole("region", { name: "对话记录" });
    const remove = () => button(p, "移除图片");
    const strip = () => p.getByRole("region", { name: "待发送图片", exact: true });
    const thumbnails = () => strip().locator("img");
    const fresh = () => p.keyboard.press(shortcut + "+n");
    const reply = async (text) => {
      await history().getByText(text, { exact: true }).waitFor();
      await untilIdle(p);
    };
    const loaded = async (images, count) => {
      await eventually(
        () =>
          images.evaluateAll(
            (nodes, n) => nodes.length === n && nodes.every((img) => img.complete && img.naturalWidth > 0),
            count
          ),
        "Expected " + count + " decoded images"
      );
    };
    const aboveDraft = async (count) => {
      // Pending object URLs are replaced with persisted thumbnails after decoding.
      await strip().getByText("点击图片预览", { exact: true }).waitFor();
      await loaded(thumbnails(), count);
      assert.equal(await remove().count(), count);
      const area = await draft(p).boundingBox();
      for (const image of await thumbnails().all()) {
        const box = await image.boundingBox();
        assert.ok(box && box.width > 0 && box.height > 0 && box.y >= 0, "Image is not visible");
        assert.ok(box.y + box.height <= area.y + 1, "Image is not above the input");
      }
    };

    await p.keyboard.press(shortcut + "+k");
    const search = p.getByPlaceholder("搜索对话、项目或命令...");
    await paste(search, [orange]);
    await search.press("Escape");
    await paste(p.locator("body"), [green]);
    await aboveDraft(1);
    assert.ok(await draft(p).evaluate((el) => el === document.activeElement));
    await remove().click();
    assert.equal(await thumbnails().count(), 0);
    console.log("PASS global paste focuses the composer without collecting images from a search field");

    await paste(draft(p), [], "普通文本");
    assert.equal(await draft(p).inputValue(), "普通文本");
    await draft(p).fill("前后");
    await draft(p).evaluate((el) => el.setSelectionRange(1, 1));
    await paste(draft(p), [green, orange], "混合文字", { html: '<img src="' + green.url + '">' });
    await aboveDraft(2);
    assert.equal(await draft(p).inputValue(), "前混合文字后");
    await thumbnails().first().click();
    const preview = p.getByRole("region", { name: "文件预览内容" });
    await loaded(preview.locator("img"), 1);
    await p.getByRole("tab", { selected: true }).getByTitle("关闭标签页").click();
    await remove().first().click();
    await aboveDraft(1);
    script.push("mixed-received");
    await draft(p).press("Enter");
    await reply("mixed-received");
    checkRequest(await request(1), [orange], "前混合文字后");
    assert.equal(await thumbnails().count(), 0);
    await loaded(history().locator("img"), 1);
    console.log(
      "PASS text and multi-image paste, placement above input, preview, removal and image_url bytes"
    );

    await fresh();
    const choosing = p.waitForEvent("filechooser");
    await button(p, "添加图片").click();
    const chooser = await choosing;
    await chooser.setFiles({
      name: green.name,
      mimeType: "image/png",
      buffer: Buffer.from(green.url.split(",")[1], "base64"),
    });
    await aboveDraft(1);
    assert.equal(await draft(p).inputValue(), "");
    script.push("image-only-received");
    await button(p, "发送").click();
    await reply("image-only-received");
    checkRequest(await request(2), [green]);
    ({ page: p, app } = await restart());
    await reply("image-only-received");
    await loaded(history().locator("img"), 1);
    assert.equal(await thumbnails().count(), 0);
    console.log("PASS image-only upload through file picker and persisted history thumbnails");

    await fresh();
    await send(p, "image-queue-owner");
    const stream = await request(3);
    await paste(draft(p), [orange], orange.name);
    await aboveDraft(1);
    assert.equal(await draft(p).inputValue(), "", "A copied filename leaked into the prompt");
    await draft(p).press("Enter");
    await p.getByText("排队待发 (1)").waitFor();
    await p.getByTitle("放回输入框编辑").click();
    await aboveDraft(1);
    await button(p, "排队").click();
    await p.getByText("排队待发 (1)").waitFor();
    await paste(draft(p), [green]);
    await aboveDraft(1);
    await fresh();
    assert.equal(await thumbnails().count(), 0);
    assert.equal(await p.getByText("排队待发 (1)").count(), 0);
    await p.locator("aside").first().getByText("image-queue-owner", { exact: true }).click();
    await aboveDraft(1);
    await p.reload();
    await p.getByText("排队待发 (1)").waitFor();
    await aboveDraft(1);
    assert.equal(received.length, 3);
    script.push("queued-image-received");
    stream.finish(" queue-ready");
    await reply("queued-image-received");
    checkRequest(await request(4), [orange]);
    await aboveDraft(1);
    script.push("draft-preserved");
    await draft(p).press("Enter");
    await reply("draft-preserved");
    checkRequest(await request(5), [green]);
    console.log("PASS image-only queue, editing, draft isolation, reload and FIFO without image leakage");

    await fresh();
    await send(p, "image-steer");
    const beforeSteer = await request(6);
    await paste(draft(p), [green]);
    await aboveDraft(1);
    script.push("steered-with-image");
    await draft(p).press(shortcut + "+Enter");
    await eventually(() => beforeSteer.closed, "Image interjection did not release the first response");
    await reply("steered-with-image");
    checkRequest(await request(7), [green]);
    console.log("PASS image-only steering replaces a streaming request without losing the attachment");

    await fresh();
    await draft(p).fill("quick-paste");
    script.push("quick-received");
    await paste(draft(p), [orange, green], "", { enter: true });
    await reply("quick-received");
    checkRequest(await request(8), [orange, green], "quick-paste");
    assert.equal(received.length, 8);
    assert.equal(await thumbnails().count(), 0);
    console.log("PASS immediate Enter after paste sends one complete message with both images");

    await paste(draft(p), [], "", { html: '<p><img src="' + green.url + '"></p>' });
    await aboveDraft(1);
    script.push("html-paste-received");
    await draft(p).press("Enter");
    await reply("html-paste-received");
    checkRequest(await request(9), [green]);
    console.log("PASS HTML-only clipboard image reaches the model as an image_url");

    await draft(p).fill("edit");
    await paste(draft(p), [green], "", { enter: true, edit: "-after-Enter" });
    await aboveDraft(1);
    assert.equal(await draft(p).inputValue(), "edit-after-Enter");
    await remove().click();
    await draft(p).fill("keep-here");
    await paste(draft(p), [orange], "", { enter: true, switchChat: true });
    assert.equal(await draft(p).inputValue(), "");
    assert.equal(await thumbnails().count(), 0);
    await p.locator("aside").first().getByText("quick-paste", { exact: true }).click();
    await aboveDraft(1);
    assert.equal(await draft(p).inputValue(), "keep-here");
    await remove().click();
    assert.equal(received.length, 9, "A changed or inactive draft was sent");
    console.log("PASS editing or switching chats cancels a pending send and keeps the correct draft");

    // Hold completion of one native decode to exercise the provisional thumbnail
    // and remove button independently of machine speed and IPC latency.
    await p.evaluate(() => {
      const decode = HTMLImageElement.prototype.decode;
      const gate = new Promise((resume) => {
        window.finishImage = resume;
      });
      HTMLImageElement.prototype.decode = async function () {
        HTMLImageElement.prototype.decode = decode;
        await decode.call(this);
        await gate;
      };
    });
    await paste(draft(p), [green], "", { enter: true });
    await strip().getByText("图片处理完成后发送").waitFor();
    await loaded(thumbnails(), 1);
    await remove().click();
    await p.evaluate(() => window.finishImage());
    await strip().waitFor({ state: "hidden" });
    assert.equal(await draft(p).inputValue(), "keep-here");
    assert.equal(received.length, 9);
    console.log("PASS thumbnail appears before preparation completes and removal cancels a pending send");

    const broken = { name: "bad.png", url: "data:image/png;base64,YmFk" };
    for (const image of [broken, { ...green, oversize: true }]) {
      await fresh();
      await draft(p).fill("do-not-send-alone");
      await paste(draft(p), [image], "", { enter: true });
      await p
        .getByRole("alert")
        .filter({ hasText: image.oversize ? /10\s*MB/i : /图片/ })
        .waitFor();
      assert.equal(await draft(p).inputValue(), "do-not-send-alone");
      assert.equal(await thumbnails().count(), 0);
      await untilIdle(p);
      assert.equal(received.length, 9, "An invalid attachment became a text-only submission");
    }
    console.log("PASS broken and oversized images leave text editable and do not send incomplete requests");

    await fresh();
    const eight = Array.from({ length: 8 }, (_, i) => ({ ...(i % 2 ? orange : green), name: i + ".png" }));
    await paste(draft(p), eight);
    await aboveDraft(8);
    await paste(draft(p), [orange], "", { enter: true });
    await p.getByRole("alert").filter({ hasText: /8 张/ }).waitFor();
    assert.equal(await thumbnails().count(), 8);
    assert.equal(received.length, 9);
    await button(p, "关闭图片提示").click();
    script.push("eight-images-received");
    await draft(p).press("Enter");
    await reply("eight-images-received");
    checkRequest(await request(10), eight);
    assert.equal(received.length, 10);
    console.log("PASS ninth image rejected while all eight accepted images remain in order and send once");

    await fresh();
    await draft(p).evaluate((element) => {
      const svg = '<svg xmlns="http://www.w3.org/2000/svg" width="48" height="36"><rect width="48" height="36" fill="green"/></svg>';
      const data = new DataTransfer();
      data.items.add(new File([svg], "图形.svg", { type: "image/svg+xml" }));
      element.dispatchEvent(new DragEvent("drop", { bubbles: true, cancelable: true, dataTransfer: data }));
    });
    await aboveDraft(1);
    script.push("raster-received");
    await draft(p).press("Enter");
    await reply("raster-received");
    const parts = (await request(11)).body.messages.findLast((m) => m.role === "user").content;
    assert.match(parts.find((part) => part.type === "image_url").image_url.url, /^data:image\/png;base64,iVBOR/);
    console.log("PASS dropping SVG displays an image and sends a PNG to the model");

    await fresh();
    const outside = join(workspace, "..", "outside.png");
    writeFileSync(outside, Buffer.from(orange.url.split(",")[1], "base64"));
    await p.evaluate(() => window.zeroDesktop.agent.updateConfig({ fullAccess: false }));
    await app.evaluate(({ dialog }, path) => {
      dialog.showOpenDialog = async () => ({ canceled: false, filePaths: [path] });
    }, outside);
    await p.getByTitle("附加文件或 @ 引用").click();
    await aboveDraft(1);
    script.push("selected-image-received");
    await draft(p).press("Enter");
    await reply("selected-image-received");
    checkRequest(await request(12), [orange]);
    console.log("PASS explicitly selected external image submitted in manual approval mode");
  });
});
