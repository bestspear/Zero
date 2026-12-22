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
      export function render(steps) {
        return [
          renderToStaticMarkup(createElement(PinnedGoalDock, { steps, isZh: true, isRunning: true })),
          renderToStaticMarkup(createElement(AssistantBlockRenderer, {
            block: { kind: "steps", id: "test", steps }, isRunning: true, conversationId: "main",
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
  blocks: [{ kind: "steps", id: runId + "-plan", steps: cached }],
});
const workspace = {
  conversations: ["main", "other", "steered"].map(id => ({
    id, currentPlan: cached, messages: [reply(id)],
  })),
};
global.window = {
  addEventListener() {},
  localStorage: { getItem: key => key === "zero.workspaceState.v2" ? JSON.stringify(workspace) : null, setItem() {} },
};
const { store, render } = createRequire(import.meta.url)(outfile);

test("the dock and timeline show escaped evidence and count only done steps as completed", () => {
  const [dock, timeline] = render(revised);
  assert.match(dock, /data-plan-dock/);
  assert.match(timeline, /data-plan-timeline/);
  for (const html of [dock, timeline]) {
    assert.match(html, /Revenue &lt; costs/);
    assert.match(html, /1 跳过/);
    assert.match(html, /1\/3/);
    assert.match(html, /width:33%/);
    assert.equal(html.match(/data-plan-anchor/g).length, 1);
  }
  assert.deepEqual(render([]), ["", ""]);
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
  const blocks = (chat) => chat.messages[0].blocks.filter(b => b.kind === "steps");
  assert.deepEqual(blocks(main())[0].steps, cached);
  const dispose = await state().initAgent();
  try {
    const steered = state().conversations[2];
    assert.deepEqual(blocks(steered)[0].steps, cached);
    assert.deepEqual(steered.messages.at(-1).blocks[0].steps, revised);
    assert.deepEqual(steered.currentPlan, revised);
    const worker = () => state().subagentsById.worker;
    assert.deepEqual(main().currentPlan, revised);
    assert.deepEqual(blocks(main())[0].steps, revised);
    assert.deepEqual(worker().plan, childSteps);
    assert.deepEqual(blocks(worker())[0].steps, childSteps);
    const update = (steps, fields) => state().applyAgentEvent({
      type: "steps_updated", steps, timestamp: 5, runId: "main", conversationId: "main", blockId: "new", ...fields,
    });
    update([revised[1], revised[0]]);
    update([], { runId: "old" });
    update([], { isSubagentEvent: true, runId: "worker", conversationId: "worker", parentConversationId: "main" });
    assert.equal(blocks(main()).length, 1);
    assert.deepEqual(blocks(main())[0].steps, [revised[1], revised[0]]);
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
