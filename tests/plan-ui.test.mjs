import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { createRequire } from "node:module";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { after, test } from "node:test";
import { build } from "esbuild";

const root = mkdtempSync(join(tmpdir(), "zero-plan-ui-"));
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
      import { PinnedGoalDock } from "./src/components/PinnedGoalDock";
      import { AssistantBlockRenderer } from "./src/components/TimelineBlocks";
      export { useAppStore as store } from "./src/store/useAppStore";
      export function render(steps, isRunning = true) {
        return [
          renderToStaticMarkup(createElement(PinnedGoalDock, { steps, isZh: true, isRunning })),
          renderToStaticMarkup(createElement(AssistantBlockRenderer, {
            block: { kind: "steps", id: "test", steps }, isRunning: true, conversationId: "main",
          })),
          renderToStaticMarkup(createElement(AssistantBlockRenderer, {
            block: { kind: "tool_call", id: "old", name: "plan", args: {}, status: "done" },
            isRunning: false, conversationId: "main",
          })),
        ];
      }
    `,
  },
  platform: "node", bundle: true, define: { "process.env.NODE_ENV": '"production"' }, outfile,
});

const cached = [{ id: "one", title: "Read reports", status: "in_progress", anchor: "Earlier sample" }];
const revised = [
  { id: "check", title: "Verify totals", status: "done" },
  { id: "one", title: "Use index", status: "in_progress", anchor: "Revenue < costs" },
  { id: "slow", title: "Manual count", status: "skipped" },
];
const reply = runId => ({
  id: runId, role: "assistant", runId, status: "streaming",
  blocks: ["steered", "other"].includes(runId) ? [{ kind: "steps", id: runId + "-plan", steps: cached }] : [],
});
const workspace = {
  conversations: ["main", "other", "steered"].map(id => ({
    id, currentPlan: id === "main" ? [{ ...cached[0], status: "completed" }] : cached, messages: [reply(id)],
  })),
};
global.window = {
  addEventListener() {},
  localStorage: { getItem: key => key === "zero.workspaceState.v2" ? JSON.stringify(workspace) : null, setItem() {} },
};
const { store, render } = createRequire(import.meta.url)(outfile);

test("a cached completed step does not reappear as a pending goal before reconnect", () => {
  const plan = store.getState().conversations[0].currentPlan;
  assert.deepEqual(plan, [{ ...cached[0], status: "done" }]);
  assert.deepEqual(render(plan, false), ["", "", ""]);
});

test("only the dock shows current steps, escaping evidence and counting verified work", () => {
  const [dock, timeline, tool] = render(revised);
  assert.match(dock, /data-plan-dock/);
  assert.equal(timeline, "");
  assert.equal(tool, "");
  assert.match(dock, /Revenue &lt; costs/);
  assert.match(dock, /1 跳过/);
  assert.match(dock, /1\/3/);
  assert.match(dock, /width:33%/);
  assert.equal(dock.match(/data-plan-anchor/g).length, 1);
  assert.deepEqual(render([]), ["", "", ""]);
  assert.deepEqual(render([revised[0], revised[2]], false), ["", "", ""]);
});

test("a failed goal remains available when idle without suggesting it is complete", () => {
  const [dock, timeline, tool] = render([{ ...cached[0], status: "failed" }], false);
  assert.match(dock, /data-plan-dock/);
  assert.match(dock, /1 失败/);
  assert.match(dock, /Earlier sample/);
  assert.match(dock, /0\/1/);
  assert.doesNotMatch(dock, /已暂停|animate-spin/);
  assert.equal(timeline, "");
  assert.equal(tool, "");
});

test("reattach resolves stale cached plans for live replies and workers without altering other chats", async () => {
  const subscribe = () => () => {};
  const childSteps = [{ id: "one", title: "Sample", status: "in_progress", anchor: "Sheet B" }];
  const child = { id: "worker", parentConversationId: "main", status: "running", plan: cached, messages: [reply("worker")] };
  global.window.sessionStorage = { getItem: () => JSON.stringify([child]), removeItem() {} };
  global.window.zeroDesktop = { agent: {
    getConfig: async () => ({ providers: [] }),
    getSkills: async () => ({}),
    listCoreTools: async () => [],
    listMcpServers: async () => [],
    listTasks: async () => [],
    listSubagentSessions: async () => [{
      id: child.id, parentSessionId: "main", originalUserRequest: "Sample", status: "running", currentPlan: childSteps,
    }],
    listSessions: async () => ["main", "steered"].map(id => ({ id, role: "primary", currentPlan: revised })),
    attachRenderer: async () => ({
      activeRuns: ["main", "worker", "steered"].map(id => ({ conversationId: id, runId: id })),
      events: [
        { type: "interjection_absorbed", conversationId: "steered", runId: "steered", interjectionId: "i",
          prompt: "Use the index", continuationRunId: "next", timestamp: 1 },
        { type: "steps_updated", conversationId: "steered", runId: "next", blockId: "next-plan", timestamp: 2, steps: revised },
      ],
    }),
    triggerAutoResume: async () => ({ autoResumedIds: [], resumable: [] }),
    onEvent: subscribe, onTasksChanged: subscribe, onResumableChanged: subscribe,
    onSkillsChanged: subscribe, onMcpChanged: subscribe,
  } };
  const state = store.getState;
  const main = () => state().conversations[0];
  const blocks = (chat) => chat.messages.flatMap(m => (m.blocks ?? []).filter(
    b => b.kind === "steps" || (b.kind === "tool_call" && b.name === "plan")
  ));
  assert.deepEqual(blocks(main()), []);
  const dispose = await state().initAgent();
  try {
    const steered = state().conversations[2];
    assert.deepEqual(blocks(steered)[0].steps, cached);
    assert.deepEqual(steered.messages.at(-1).blocks, []);
    assert.deepEqual(steered.currentPlan, revised);
    const worker = () => state().subagentsById.worker;
    assert.deepEqual(main().currentPlan, revised);
    assert.deepEqual(blocks(main()), []);
    assert.deepEqual(worker().plan, childSteps);
    assert.deepEqual(blocks(worker()), []);
    const update = (steps, fields) => state().applyAgentEvent({
      type: "steps_updated", steps, timestamp: 5, runId: "main", conversationId: "main", blockId: "new", ...fields,
    });
    state().applyAgentEvent({
      type: "tool_started", name: "plan", toolCallId: "plan-call", args: { action: "update" },
      timestamp: 4, runId: "main", conversationId: "main",
    });
    update([revised[1], revised[0]]);
    update([], { runId: "old" });
    update([], { isSubagentEvent: true, runId: "worker", conversationId: "worker", parentConversationId: "main" });
    assert.deepEqual(blocks(main()), []);
    assert.deepEqual(main().currentPlan, [revised[1], revised[0]]);
    assert.deepEqual(blocks(worker()), []);
    assert.deepEqual(worker().plan, []);
    update([]);
    assert.deepEqual(main().currentPlan, []);
    assert.deepEqual(blocks(main()), []);
    assert.deepEqual(state().conversations[1].currentPlan, cached);
    assert.deepEqual(blocks(state().conversations[1])[0].steps, cached);
  } finally {
    dispose();
  }
});
