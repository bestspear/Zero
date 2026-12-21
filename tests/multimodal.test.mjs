import assert from "node:assert/strict";
import { mkdtempSync, readFileSync, realpathSync, rmSync, truncateSync, writeFileSync } from "node:fs";
import { createServer } from "node:http";
import { createRequire } from "node:module";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { after, test } from "node:test";
import { build } from "esbuild";

const bundleDir = mkdtempSync(join(tmpdir(), "zero-multimodal-test-"));
const outfile = join(bundleDir, "multimodal.cjs");
after(() => rmSync(bundleDir, { recursive: true, force: true }));

await build({
  stdin: {
    contents: `
      export * from "../filePreviewService.ts";
      export * from "./messageSanitizer.ts";
      export * from "./sessionStore.ts";
      export { AgentBridge } from "../agentBridge.ts";
      export { restoreInputs, restorePrompt } from "../../src/store/conversationInput.ts";
      export { app } from "electron";
    `,
    resolveDir: resolve("electron/agent"),
  },
  bundle: true,
  platform: "node",
  outfile,
  plugins: [
    {
      name: "mock-electron",
      setup(b) {
        b.onResolve({ filter: /^electron$/ }, () => ({ path: "electron", namespace: "mock" }));
        b.onLoad({ filter: /.*/, namespace: "mock" }, () => ({ contents: "export const app = {}" }));
      },
    },
  ],
});

const {
  AgentBridge,
  SessionStore,
  app,
  detectImageMimeType,
  hydrateMultimodalMessages,
  restoreInputs,
  restorePrompt,
  sanitizeMiddleMessages,
  savePastedImageToDir,
} = createRequire(import.meta.url)(outfile);

// 1x1 PNG
const TINY_PNG_BASE64 =
  "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg==";
const TINY_PNG_DATA_URL = `data:image/png;base64,${TINY_PNG_BASE64}`;

test("savePastedImageToDir writes pasted images under pasted-images/ and extracts PNG dimensions", async () => {
  const dir = mkdtempSync(join(tmpdir(), "zero-paste-img-"));
  try {
    const saved = await savePastedImageToDir(dir, {
      dataBase64: TINY_PNG_DATA_URL,
      suggestedName: "截屏 2026.png",
    });
    assert.ok(saved.path.startsWith(join(dir, "pasted-images")));
    assert.equal(saved.mimeType, "image/png");
    assert.deepEqual(saved.dimensions, { width: 1, height: 1 });
    assert.equal(readFileSync(saved.path).toString("base64"), TINY_PNG_BASE64);

    // Also supports bare base64 with explicit mimeType
    const saved2 = await savePastedImageToDir(dir, {
      dataBase64: TINY_PNG_BASE64,
      mimeType: "image/png",
      suggestedName: "clip.png",
    });
    assert.equal(saved2.mimeType, "image/png");
    assert.ok(saved2.name.endsWith(".png"));

    await assert.rejects(
      () => savePastedImageToDir(dir, { dataBase64: "", mimeType: "image/png" }),
      /为空/
    );
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("clipboard MIME is inferred from actual bytes, rejecting empty, unsupported and damaged input", async () => {
  const saved = await savePastedImageToDir(bundleDir, {
    dataBase64: "data:application/octet-stream;base64," + TINY_PNG_BASE64,
    mimeType: "image/jpeg",
    suggestedName: "unknown.jpg",
  });
  assert.equal(saved.mimeType, "image/png");
  assert.match(saved.name, /\.png$/);
  assert.equal(readFileSync(saved.path).toString("base64"), TINY_PNG_BASE64);
  for (const dataBase64 of [
    "data:image/png;base64,",
    "data:image/png;base64,!!!",
    "data:image/png;base64," + TINY_PNG_BASE64.slice(0, 48),
    "data:image/svg+xml;base64," + Buffer.from("<svg />").toString("base64"),
  ]) {
    await assert.rejects(savePastedImageToDir(bundleDir, { dataBase64 }), /为空|无效|不支持/);
  }
  await assert.rejects(
    savePastedImageToDir(bundleDir, { dataBase64: Buffer.alloc(10 * 1024 * 1024 + 1).toString("base64") }),
    /10 MB/
  );
});

test("current image errors are explicit and broken historical photos do not block a new turn", async () => {
  const dir = mkdtempSync(join(bundleDir, "images-"));
  const good = await savePastedImageToDir(dir, { dataBase64: TINY_PNG_DATA_URL });
  const messages = [
    { role: "user", content: "past", images: [{ name: "old.png", path: "old.png" }] },
    { role: "assistant", content: "ok" },
    { role: "user", content: "now", images: [good] },
  ];
  const send = (paths) =>
    hydrateMultimodalMessages(messages, dir, false, [], { requiredPaths: new Set(paths) });
  const hydrated = await send([good.path]);
  assert.equal(hydrated[0].images, undefined);
  assert.equal(hydrated[2].images[0].base64, TINY_PNG_BASE64);
  await assert.rejects(send(["not-in-request.png"]), /缺少图片/);
  await assert.rejects(send(Array.from({ length: 9 }, (_, i) => i + ".png")), /最多发送 8 张/);
  writeFileSync(good.path, "not really a PNG");
  await assert.rejects(send([good.path]), /损坏|格式/);
  truncateSync(good.path, 10 * 1024 * 1024 + 1);
  await assert.rejects(send([good.path]), /10 MB/);
  rmSync(good.path);
  await assert.rejects(send([good.path]), /不存在或无法读取/);
});

test("hydrateMultimodalMessages hydrates allowedExtraDirs without mutating originals and caps at 8 images", async () => {
  const storageDir = mkdtempSync(join(tmpdir(), "zero-hydrate-storage-"));
  const workspaceDir = mkdtempSync(join(tmpdir(), "zero-hydrate-ws-"));
  try {
    const savedPaths = [];
    for (let i = 0; i < 10; i++) {
      const saved = await savePastedImageToDir(storageDir, {
        dataBase64: TINY_PNG_BASE64,
        mimeType: "image/png",
        suggestedName: `shot-${i}.png`,
      });
      savedPaths.push(saved);
    }

    const originalMessages = [
      {
        role: "user",
        content: "earlier turns",
        images: savedPaths.slice(0, 4).map((s) => ({ path: s.path, name: s.name, mimeType: s.mimeType })),
        timestamp: 1,
      },
      { role: "assistant", content: "ok", timestamp: 2 },
      {
        role: "user",
        content: "missing file + 6 more",
        images: [
          {
            path: join(storageDir, "pasted-images", "does-not-exist.png"),
            name: "missing.png",
            mimeType: "image/png",
          },
          ...savedPaths.slice(4).map((s) => ({ path: s.path, name: s.name, mimeType: s.mimeType })),
        ],
        timestamp: 3,
      },
    ];

    // allowOutsideRoot = false, but storageDir/pasted-images is explicitly in allowedExtraDirs!
    const hydrated = await hydrateMultimodalMessages(originalMessages, workspaceDir, false, [
      join(storageDir, "pasted-images"),
    ]);

    // Originals must NEVER be mutated with base64
    for (const img of originalMessages[0].images) assert.equal(img.base64, undefined);
    for (const img of originalMessages[2].images) assert.equal(img.base64, undefined);

    // Total slots = 4 + 7 = 11 -> last 8 slots kept (1 from msg0, 7 from msg2 where 1 is missing => 1 + 6 = 7 hydrated)
    assert.equal(hydrated[0].images.length, 1);
    assert.equal(hydrated[0].images[0].base64, TINY_PNG_BASE64);
    assert.equal(hydrated[2].images.length, 6);
    assert.ok(hydrated[2].images.every((img) => img.base64 === TINY_PNG_BASE64));

    // When allowedExtraDirs is omitted and allowOutsideRoot is false, outside images are safely skipped
    const blocked = await hydrateMultimodalMessages(originalMessages, workspaceDir, false, []);
    assert.equal(blocked[0].images, undefined);
    assert.equal(blocked[2].images, undefined);
  } finally {
    rmSync(storageDir, { recursive: true, force: true });
    rmSync(workspaceDir, { recursive: true, force: true });
  }
});

test("sanitizeMiddleMessages preserves and merges images across consecutive user turns; SessionStore strips base64", () => {
  const dir = mkdtempSync(join(tmpdir(), "zero-sess-img-"));
  try {
    const res = sanitizeMiddleMessages([
      {
        role: "user",
        content: "first",
        images: [{ path: "/tmp/a.png", name: "a.png", mimeType: "image/png" }],
        timestamp: 1,
      },
      {
        role: "user",
        content: "second",
        images: [
          { path: "/tmp/a.png", name: "a.png", mimeType: "image/png" },
          { path: "/tmp/b.png", name: "b.png", mimeType: "image/png" },
        ],
        timestamp: 2,
      },
    ]);
    assert.equal(res.messages.length, 1);
    assert.equal(res.messages[0].images.length, 2);
    assert.deepEqual(
      res.messages[0].images.map((i) => i.path),
      ["/tmp/a.png", "/tmp/b.png"]
    );

    const store = new SessionStore(dir);
    const sess = store.getOrCreate({
      id: "conv-mm-1",
      workspacePath: dir,
      firstUserPrompt: "check image",
    });
    sess.middleMessages.push({
      role: "user",
      content: "check image",
      images: [
        {
          path: "/tmp/a.png",
          name: "a.png",
          mimeType: "image/png",
          base64: TINY_PNG_BASE64,
        },
      ],
      timestamp: Date.now(),
    });
    store.update(sess);
    store.flushSync();

    const rawOnDisk = readFileSync(join(dir, "sessions.json"), "utf8");
    assert.equal(rawOnDisk.includes(TINY_PNG_BASE64), false, "sessions.json must never store raw base64");

    const reloaded = new SessionStore(dir).get("conv-mm-1");
    assert.equal(reloaded.middleMessages[0].images.length, 1);
    assert.equal(reloaded.middleMessages[0].images[0].path, "/tmp/a.png");
    assert.equal(reloaded.middleMessages[0].images[0].base64, undefined);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("restoreInputs and restorePrompt support image-only queued messages without dropping them", () => {
  const ids = new Set(["c1"]);
  const { queuedMessagesByConversation } = restoreInputs(
    ids,
    undefined,
    {
      c1: [
        {
          id: "q-img-only",
          prompt: "",
          attachments: [
            { id: "a1", name: "shot.png", path: "/tmp/shot.png", kind: "image", mimeType: "image/png" },
          ],
          createdAt: 100,
          mode: "planning",
        },
        {
          id: "q-truly-empty",
          prompt: "   ",
          attachments: [],
          createdAt: 101,
          mode: "planning",
        },
      ],
    },
    (raw) => (Array.isArray(raw) ? raw : [])
  );
  assert.equal(queuedMessagesByConversation.c1.length, 1);
  assert.equal(queuedMessagesByConversation.c1[0].id, "q-img-only");

  const restored = restorePrompt(
    {
      activeConversationId: "c1",
      draftsByConversation: { c1: { text: "existing note", attachments: [], mode: "planning" } },
    },
    "c1",
    queuedMessagesByConversation.c1[0]
  );
  assert.equal(restored.draftsByConversation.c1.text, "existing note");
  assert.equal(restored.draftsByConversation.c1.attachments.length, 1);
});

async function runBridgeWithMockProtocol({
  protocol,
  model,
  prompt,
  responseBody,
  responseContentType = "application/json",
  externalFile = false,
  grantFile = false,
  steer = false,
  priorImages = 0,
  expected = "run_completed",
}) {
  const userDataDir = mkdtempSync(join(tmpdir(), `zero-mm-${protocol}-`));
  const workspaceDir = mkdtempSync(join(tmpdir(), `zero-mm-ws-${protocol}-`));
  const capturedBodies = [];
  let interruptFirst;

  const srv = createServer((req, res) => {
    const chunks = [];
    req.on("data", (c) => chunks.push(c));
    req.on("end", () => {
      const text = Buffer.concat(chunks).toString("utf8");
      try {
        capturedBodies.push({ url: req.url, body: JSON.parse(text) });
      } catch {
        capturedBodies.push({ url: req.url, body: text });
      }
      if (capturedBodies.length === 1 && interruptFirst) {
        interruptFirst();
        return;
      }
      res.writeHead(200, { "Content-Type": responseContentType });
      res.end(responseBody);
    });
  });

  await new Promise((r) => srv.listen(0, "127.0.0.1", r));
  const port = srv.address().port;

  try {
    app.getPath = () => userDataDir;
    const storageDir = join(userDataDir, "zero-agent-data");
    const savedImg = await savePastedImageToDir(storageDir, {
      dataBase64: TINY_PNG_DATA_URL,
      suggestedName: "diagram.png",
    });

    const events = [];
    let resolveDone;
    const donePromise = new Promise((r) => {
      resolveDone = r;
    });

    const mockWin = {
      isDestroyed: () => false,
      webContents: {
        on: () => {},
        once: () => {},
        removeListener: () => {},
        send: (_channel, payload) => {
          events.push(payload);
          if (payload?.type === "run_completed" || payload?.type === "run_error") {
            resolveDone(payload);
          }
        },
      },
    };
    const mockBrowser = {
      getToolDefinitions: () => [],
      executeTool: async () => ({ ok: false, error: "unused" }),
    };

    const selectedFiles = new Set();
    const bridge = new AgentBridge(mockWin, mockBrowser, selectedFiles);
    try {
      bridge.upsertProvider({
        id: `prov-${protocol}`,
        name: protocol,
        protocol,
        baseUrl: `http://127.0.0.1:${port}`,
        apiKey: "test-key",
        enabled: true,
        models: [{ id: model, name: model, enabled: true }],
      });
      bridge.setActiveModel(`prov-${protocol}`, model);
      // Explicitly test with fullAccess: false to prove pasted-images/ hydrates safely!
      bridge.updateConfig({ fullAccess: false, autoApprove: true, thinkingEnabled: false });

      const image = {
        id: "att-img-1",
        name: savedImg.name,
        path: savedImg.path,
        kind: "image",
        mimeType: savedImg.mimeType,
      };
      if (externalFile) {
        image.path = join(userDataDir, "selection.jpg");
        writeFileSync(image.path, Buffer.from(TINY_PNG_BASE64, "base64"));
        if (grantFile) selectedFiles.add(realpathSync(image.path));
      }
      const attachments = steer ? [] : [image];
      if (steer) {
        for (let i = 0; i < priorImages; i++) {
          const path = join(workspaceDir, i + ".gif");
          writeFileSync(path, Buffer.from("R0lGODlhAQABAIAAAAAAAP///ywAAAAAAQABAAACAUwAOw==", "base64"));
          attachments.push({ ...image, id: "prior-" + i, path, mimeType: "image/gif" });
        }
        interruptFirst = () =>
          bridge.interjectSession("conv-" + protocol, {
            id: "new-image",
            prompt: "",
            attachments: [image],
          });
      }
      await bridge.startRun({
        runId: `run-${protocol}`,
        conversationId: `conv-${protocol}`,
        workspacePath: workspaceDir,
        prompt,
        mode: "fast",
        providerId: `prov-${protocol}`,
        model,
        attachments,
        locale: "zh-CN",
      });

      let timeout;
      const terminal = await Promise.race([
        donePromise,
        new Promise((_, rej) => {
          timeout = setTimeout(() => rej(new Error("timeout waiting for run")), 8000);
        }),
      ]).finally(() => clearTimeout(timeout));
      assert.equal(terminal.type, expected, `unexpected terminal event: ${JSON.stringify(terminal)}`);

      bridge.dispose();
      const sessionsRaw = readFileSync(join(storageDir, "sessions.json"), "utf8");
      assert.equal(
        sessionsRaw.includes(TINY_PNG_BASE64),
        false,
        `sessions.json leaked raw base64 for ${protocol}`
      );
      return { capturedBodies, events, savedImg };
    } finally {
      bridge.dispose();
    }
  } finally {
    await new Promise((r) => srv.close(r));
    rmSync(userDataDir, { recursive: true, force: true });
    rmSync(workspaceDir, { recursive: true, force: true });
  }
}

test("End-to-end OpenAI-compatible multimodal request sends image_url data URI (including image-only prompt)", async () => {
  const sseBody =
    `data: ${JSON.stringify({
      choices: [{ delta: { content: "I see a 1x1 red pixel." }, finish_reason: null }],
    })}\n\n` +
    `data: ${JSON.stringify({
      choices: [{ delta: {}, finish_reason: "stop" }],
      usage: { prompt_tokens: 1200, completion_tokens: 8, total_tokens: 1208 },
    })}\n\n` +
    "data: [DONE]\n\n";

  const { capturedBodies } = await runBridgeWithMockProtocol({
    protocol: "openai-compatible",
    model: "gpt-4o",
    prompt: "", // Image-only prompt!
    responseBody: sseBody,
    responseContentType: "text/event-stream",
  });

  assert.equal(capturedBodies.length, 1);
  const userMsg = capturedBodies[0].body.messages.find((m) => m.role === "user");
  assert.ok(Array.isArray(userMsg.content), "OpenAI user message content should be multipart array");
  const textPart = userMsg.content.find((p) => p.type === "text");
  const imgPart = userMsg.content.find((p) => p.type === "image_url");
  assert.ok(textPart && textPart.text.includes("请查看并分析附带的图片"));
  assert.equal(imgPart?.image_url?.url, TINY_PNG_DATA_URL);
});

test("manually picked external images are transmitted in restricted mode with their real MIME", async () => {
  const params = {
    protocol: "openai",
    model: "test-model",
    prompt: "check",
    externalFile: true,
    responseBody: JSON.stringify({ choices: [{ message: { content: "ok" } }] }),
  };
  const blocked = await runBridgeWithMockProtocol({ ...params, expected: "run_error" });
  assert.equal(blocked.capturedBodies.length, 0);
  assert.match(blocked.events.find((e) => e.type === "run_error").message, /权限/);
  const sent = await runBridgeWithMockProtocol({ ...params, grantFile: true });
  const user = sent.capturedBodies[0].body.messages.find((m) => m.role === "user");
  assert.equal(user.content.find((p) => p.type === "image_url").image_url.url, TINY_PNG_DATA_URL);
});

test("an image-only interjection reaches the replacement request even after a full image batch", async () => {
  const { events, capturedBodies } = await runBridgeWithMockProtocol({
    protocol: "openai",
    model: "test-model",
    prompt: "first",
    steer: true,
    priorImages: 8,
    responseBody: JSON.stringify({ choices: [{ message: { content: "ok" } }] }),
  });
  assert.equal(capturedBodies.length, 2);
  assert.equal(events.filter((e) => e.type === "interjection_absorbed").length, 1);
  const user = capturedBodies[1].body.messages.find((m) => m.role === "user");
  const images = user.content.filter((p) => p.type === "image_url");
  assert.equal(images.length, 8);
  assert.equal(images.at(-1).image_url.url, TINY_PNG_DATA_URL);
  assert.ok(images.slice(0, -1).every((p) => p.image_url.url.startsWith("data:image/gif;")));
});

test("End-to-end Anthropic multimodal request sends native base64 image block", async () => {
  const sseBody =
    `event: message_start\ndata: ${JSON.stringify({
      type: "message_start",
      message: { usage: { input_tokens: 1100, output_tokens: 1 } },
    })}\n\n` +
    `event: content_block_start\ndata: ${JSON.stringify({
      type: "content_block_start",
      index: 0,
      content_block: { type: "text", text: "" },
    })}\n\n` +
    `event: content_block_delta\ndata: ${JSON.stringify({
      type: "content_block_delta",
      index: 0,
      delta: { type: "text_delta", text: "Anthropic saw the PNG." },
    })}\n\n` +
    `event: message_delta\ndata: ${JSON.stringify({
      type: "message_delta",
      delta: { stop_reason: "end_turn" },
      usage: { output_tokens: 6 },
    })}\n\n` +
    `event: message_stop\ndata: ${JSON.stringify({ type: "message_stop" })}\n\n`;

  const { capturedBodies } = await runBridgeWithMockProtocol({
    protocol: "anthropic",
    model: "claude-sonnet-4-5",
    prompt: "描述这张截图",
    responseBody: sseBody,
    responseContentType: "text/event-stream",
  });

  assert.equal(capturedBodies.length, 1);
  const userMsg = capturedBodies[0].body.messages.find((m) => m.role === "user");
  assert.ok(Array.isArray(userMsg.content), "Anthropic user message content should be block array");
  const imgBlock = userMsg.content.find((b) => b.type === "image");
  assert.deepEqual(imgBlock, {
    type: "image",
    source: {
      type: "base64",
      media_type: "image/png",
      data: TINY_PNG_BASE64,
    },
  });
  const textBlock = userMsg.content.find((b) => b.type === "text");
  assert.ok(textBlock?.text.includes("描述这张截图"));
});

test("End-to-end Gemini multimodal request sends native inlineData part", async () => {
  const jsonBody = JSON.stringify({
    candidates: [
      {
        content: { role: "model", parts: [{ text: "Gemini inspected the image." }] },
        finishReason: "STOP",
      },
    ],
    usageMetadata: { promptTokenCount: 950, candidatesTokenCount: 5, totalTokenCount: 955 },
  });

  const { capturedBodies } = await runBridgeWithMockProtocol({
    protocol: "gemini",
    model: "gemini-2.5-pro",
    prompt: "Explain this image",
    responseBody: jsonBody,
    responseContentType: "application/json",
  });

  assert.equal(capturedBodies.length, 1);
  const userContent = capturedBodies[0].body.contents.find((c) => c.role === "user");
  assert.ok(Array.isArray(userContent.parts));
  const inlinePart = userContent.parts.find((p) => p.inlineData);
  assert.deepEqual(inlinePart, {
    inlineData: {
      mimeType: "image/png",
      data: TINY_PNG_BASE64,
    },
  });
  const textPart = userContent.parts.find((p) => typeof p.text === "string");
  assert.ok(textPart?.text.includes("Explain this image"));
});

test("detectImageMimeType normalizes jpg and detects common image formats", () => {
  assert.equal(detectImageMimeType("photo.JPG"), "image/jpeg");
  assert.equal(detectImageMimeType("banner.webp"), "image/webp");
  assert.equal(detectImageMimeType("icon.png", "image/jpg"), "image/jpeg");
  assert.equal(detectImageMimeType("notes.md"), null);
});
