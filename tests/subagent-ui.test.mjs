import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { createRequire } from "node:module";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { after, beforeEach, test } from "node:test";
import { build } from "esbuild";

const root = mkdtempSync(join(tmpdir(), "zero-subagent-ui-"));
after(() => {
  delete global.window;
  rmSync(root, { recursive: true, force: true });
});
const outfile = join(root, "ui.cjs");
await build({
  stdin: {
    resolveDir: process.cwd(),
    contents: `
      import { createElement } from "react";
      import { renderToStaticMarkup } from "react-dom/server";
      import { AssistantBlockRenderer } from "./src/components/TimelineBlocks";
      export { useAppStore as store } from "./src/store/useAppStore";
      export { compactFailureOutput } from "./src/store/subagentOutcomes";
      export function render(block, isRunning = false) {
        return renderToStaticMarkup(createElement(AssistantBlockRenderer, {
          block, isRunning, conversationId: "main"
        }));
      }
    `,
  },
  platform: "node",
  bundle: true,
  define: { "process.env.NODE_ENV": '"production"' },
  outfile,
});
const { store, render, compactFailureOutput } = createRequire(import.meta.url)(outfile);
const state = store.getState;
const primary = () => state().conversations[0];
const child = () => state().subagentsById.child;
const message = () => primary().messages.at(-1);
const event = (type, fields = {}) =>
  state().applyAgentEvent({ type, runId: "run", conversationId: "main", timestamp: 10, ...fields });
const childEvent = (type, fields = {}) =>
  event(type, { runId: "child-run", conversationId: "child", parentConversationId: "main", isSubagentEvent: true, ...fields });
const spawn = () => childEvent("subagent_spawned", { title: "tester", task: "try", taskId: "job" });
const result = {
  taskId: "job", subagentSessionId: "child", status: "failed",
  error: "lost stream", lastAction: "fs.read", partialOutput: "saved a draft",
};
const snapshot = {
  id: "job", kind: "subagent", label: "tester", status: "failed",
  subagentSessionId: "child", result, error: result.error,
};
const callback = (id, status = "failed", taskId = "job") =>
  event("callback_received", {
    runId: "cb-ev-" + id,
    callback: {
      id, status, taskId, kind: "subagent", sourceSessionId: "child",
      targetSessionId: "main", label: "tester", summary: "notice", payload: { result },
    },
  });
const record = {
  id: "child", title: "tester", parentSessionId: "main", status: "failed",
  currentPlan: [], originalUserRequest: "try", createdAt: 1, updatedAt: 11,
};
let records;
beforeEach(() => {
  records = [];
  global.window = {
    zeroDesktop: { agent: { listSubagentSessions: async () => records } },
    localStorage: { setItem() {} },
  };
  store.setState({
    ...store.getInitialState(),
    activeConversationId: "main",
    conversations: [{ id: "main", messages: [], status: "idle" }],
  }, true);
});

test("active callback replay is idempotent by task, preserves progress checkpoints and leaves the parent streaming", () => {
  event("run_started");
  callback("a", "checkpoint");
  callback("b", "checkpoint");
  callback("c");
  callback("c");
  callback("new-delivery");
  callback("late-checkpoint", "checkpoint");
  event("text_delta", { blockId: "response", delta: "taking over" });
  assert.equal(primary().status, "running");
  assert.equal(message().blocks.length, 4);
  assert.equal(message().blocks.at(-1).content, "taking over");
  const html = render(message().blocks[2], true);
  for (const token of ["lost stream", "fs.read", "saved a draft", 'role="status"']) assert.ok(html.includes(token));
  assert.doesNotMatch(html, /lucide-check/);
  event("run_completed");
  assert.doesNotMatch(render(message().blocks[2]), /role="status"/);
});

test("an idle failure note joins only its matching callback wakeup and remains single after delivery replay", () => {
  callback("failure");
  event("run_started", { runId: "run-cb-42-failure" });
  callback("redelivery");
  assert.equal(primary().messages.length, 1);
  assert.equal(message().status, "streaming");
  assert.equal(message().blocks.length, 1);
  event("run_completed", { runId: "run-cb-42-failure" });
  callback("another", "checkpoint", "other");
  event("run_started", { runId: "run-cb-42-unrelated" });
  assert.equal(primary().messages.length, 3);
  assert.deepEqual(message().blocks, []);
});

test("wait displays failed children individually even for a legacy success result, omitting unrelated failures", () => {
  const failed = [snapshot, { ...snapshot, subagentSessionId: "other", error: "other reason" },
    { kind: "command", status: "failed", error: "command error" }];
  const html = render({
    kind: "tool_call", id: "wait", name: "wait", input: {}, summary: "wait", status: "success",
    output: JSON.stringify({ failed, completed: failed }),
  });
  assert.equal(html.match(/data-subagent-failure=/g).length, 2);
  assert.match(html, /lost stream/);
  assert.match(html, /other reason/);
  assert.doesNotMatch(html, /command error|lucide-check/);
});

test("a user stop remains cancelled through late errors and a replayed spawn", () => {
  spawn();
  childEvent("tool_started", { name: "exec", toolCallId: "tool" });
  childEvent("run_cancelled");
  childEvent("run_error", { message: "abort" });
  spawn();
  assert.equal(child().status, "cancelled");
  assert.equal(child().messages[0].blocks[0].status, "cancelled");
  const html = render({
    kind: "tool_call", id: "stop", name: "subagent", input: {}, summary: "spawn", status: "error",
    output: JSON.stringify({ ...result, status: "cancelled" }),
  });
  assert.match(html, /已停止/);
  assert.doesNotMatch(html, /data-subagent-failure|lucide-x|lucide-check/);
  const wait = render({
    kind: "tool_call", id: "wait", name: "wait", input: {}, summary: "wait", status: "success",
    output: JSON.stringify({ completed: [{ ...snapshot, status: "cancelled" }] }),
  });
  assert.match(wait, /已停止/);
  assert.doesNotMatch(wait, /data-subagent-failure|lucide-x|lucide-check/);
});

test("an explicit empty failure list never turns cancelled workers into a green success", () => {
  for (const count of [1, 2]) {
    const completed = Array.from({ length: count }, (_, i) => ({
      ...snapshot, status: "cancelled", subagentSessionId: "sub-" + i,
    }));
    const html = render({
      kind: "tool_call", id: "wait", name: "wait", input: {}, summary: "wait", status: "success",
      output: JSON.stringify({ failed: [], completed, stillRunning: [] }),
    });
    assert.match(html, /已停止/);
    assert.doesNotMatch(html, /data-subagent-failure|lucide-x|lucide-check/);
  }
});

test("the local history budget keeps a readable error, action, link and both ends of progress", () => {
  const item = { ...result, partialOutput: "beginning " + "x".repeat(14000) + " end" };
  const block = {
    kind: "tool_call", id: "wait", name: "wait", input: {}, summary: "wait", status: "error",
    output: JSON.stringify({ failed: [{ ...snapshot, result: item }] }),
  };
  const output = compactFailureOutput(block, 1200);
  assert.ok(output.length <= 1200);
  const html = render({ ...block, output });
  for (const token of ['data-subagent-failure="child"', "lost stream", "fs.read", "beginning", "end"]) {
    assert.ok(html.includes(token), token);
  }
});

test("reload separates legacy progress from the error and preserves actual tool failures", async () => {
  records = [{
    ...record, lastOutput: "partial\n\n[Failed: timeout]",
    middleMessages: [
      { role: "assistant", content: "partial", toolCalls: [{ id: "call", name: "fs" }] },
      { role: "tool", toolCallId: "call", content: "not found", status: "error" },
    ],
  }];
  await state().loadSubagentsForConversation("main");
  const { blocks, errorMessage } = child().messages[0];
  assert.equal(errorMessage, "timeout");
  assert.equal(blocks[0].status, "error");
  assert.deepEqual(blocks.filter(b => b.kind === "text").map(b => b.content), ["partial"]);
});

test("a newer terminal record repairs a missed failure without losing the live timeline", async () => {
  spawn();
  childEvent("text_delta", { blockId: "a", delta: "first" });
  records = [{ ...record, errorMessage: "timeout", lastOutput: "last", middleMessages: [] }];
  await state().loadSubagentsForConversation("main");
  assert.equal(child().status, "failed");
  assert.equal(child().messages[0].errorMessage, "timeout");
  assert.deepEqual(child().messages[0].blocks.map(b => b.content), ["first", "last"]);
  spawn();
  childEvent("run_completed");
  assert.equal(child().status, "failed");
});
