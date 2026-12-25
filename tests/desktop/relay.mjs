import { createServer } from "node:http";
import { once } from "node:events";
import { setTimeout as sleep } from "node:timers/promises";
import assert from "node:assert/strict";

export const tools = (...items) => ({
  content: "",
  tool_calls: items.map(([name, args], i) => ({
    id: "call_" + i,
    type: "function",
    function: { name, arguments: JSON.stringify(args) },
  })),
});

export async function eventually(predicate, message, ms = 6000) {
  const deadline = Date.now() + ms;
  while (!(await predicate())) {
    if (Date.now() >= deadline) assert.fail(message);
    await sleep(30);
  }
}

// Use a real socket so cancellation tests can assert that the stream closes.
export async function withRelay(run) {
  const script = [],
    received = [];
  const stalledPages = [];
  const server = createServer(async (req, res) => {
    if (req.url === "/hold") {
      const page = { closed: false };
      stalledPages.push(page);
      res.once("close", () => {
        page.closed = true;
      });
      return;
    }
    if (req.url === "/page" || req.url?.startsWith("/page?")) {
      res.writeHead(200, { "content-type": "text/html" });
      res.end(
        '<title>Zero sample</title><input id="sample"><button onclick="document.title=document.querySelector(\'#sample\').value">Apply</button>'
      );
      return;
    }
    if (req.headers.authorization !== "Bearer sk-local") {
      res.writeHead(401).end();
      return;
    }
    if (req.url === "/v1/models") {
      res.writeHead(200, { "content-type": "application/json" });
      res.end(JSON.stringify({ data: [{ id: "fixture" }, { id: "model-b" }] }));
      return;
    }
    let raw = "";
    for await (const chunk of req) raw += chunk;
    const request = { body: JSON.parse(raw), res, closed: false };
    res.once("close", () => {
      request.closed = true;
    });
    received.push(request);
    const reply = script.shift();
    if (reply === null || reply === undefined || reply.silent) {
      res.writeHead(200, { "content-type": "text/event-stream" });
      request.delta = (data) =>
        res.write("data: " + JSON.stringify({ choices: [{ delta: { content: data } }] }) + "\n\n");
      request.finish = (text) => {
        request.delta(text);
        res.end("data: [DONE]\n\n");
      };
      if (reply?.silent) res.flushHeaders();
      else request.delta("stream" + received.length);
    } else if (reply.error) {
      res
        .writeHead(reply.status ?? 400, {
          "content-type": "application/json",
          ...(reply.retryAfter != null ? { "retry-after": String(reply.retryAfter) } : {}),
        })
        .end(JSON.stringify({ error: { message: reply.error } }));
    } else {
      res.writeHead(200, { "content-type": "application/json" });
      res.end(
        JSON.stringify({ choices: [{ message: typeof reply === "string" ? { content: reply } : reply }] })
      );
    }
  });
  server.listen(0, "127.0.0.1");
  await once(server, "listening");
  try {
    const url = "http://127.0.0.1:" + server.address().port;
    const request = async (index) => {
      // A first automatic retry can take 5.75s with jitter, plus renderer and IPC latency.
      await eventually(() => received.length >= index, "No request " + index, 10_000);
      return received[index - 1];
    };
    const port = server.address().port;
    const disconnect = async () => {
      const closed = once(server, "close");
      server.close();
      server.closeAllConnections();
      await closed;
    };
    const reconnect = async () => {
      server.listen(port, "127.0.0.1");
      await once(server, "listening");
    };
    await run({ url, received, request, script, stalledPages, disconnect, reconnect });
    assert.equal(script.length, 0, "Incomplete script");
  } finally {
    server.closeAllConnections();
    server.close();
  }
}
