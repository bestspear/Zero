import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { createRequire } from "node:module";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { after, test } from "node:test";
import { build } from "esbuild";

const root = mkdtempSync(join(tmpdir(), "zero-activity-"));
after(() => rmSync(root, { recursive: true, force: true }));
const outfile = join(root, "ui.cjs");
await build({
  stdin: {
    resolveDir: process.cwd(),
    contents: `
      export * from "./src/store/conversationActivity";
      export { formatTaskDuration } from "./src/utils/taskDuration";
      export { callbackBlock, normalizeCallbackTiming } from "./src/store/subagentOutcomes";
      export { buildTurnNavItems } from "./src/components/TurnNavigator";
      import { createElement } from "react";
      import { renderToStaticMarkup } from "react-dom/server";
      import { useAppStore } from "./src/store/useAppStore";
      import { CurrentSessionFiles, useSessionFiles } from "./src/store/useSessionFiles";
      import { TopBar } from "./src/components/TopBar";
      import { RightActivityCard } from "./src/components/RightActivityCard";
      import { SidePane } from "./src/components/SidePane";
      import { PinnedGoalDock } from "./src/components/PinnedGoalDock";
      import { AssistantTurn } from "./src/components/timeline/MessageTurns";
      function WithFiles({ component }) {
        const files = useSessionFiles();
        return createElement(CurrentSessionFiles.Provider, { value: files },
          createElement(component, { sessionFiles: files }));
      }
      const components = { TopBar, RightActivityCard, SidePane, PinnedGoalDock, AssistantTurn };
      // Zustand reads its initial snapshot during server rendering.
      const initial = { ...useAppStore.getInitialState() };
      export function render(name, state, props) {
        Object.assign(useAppStore.getInitialState(), initial, state);
        const component = components[name];
        return renderToStaticMarkup(name === "RightActivityCard" || name === "SidePane"
          ? createElement(WithFiles, { component })
          : createElement(component, props));
      }
    `,
  },
  platform: "node",
  bundle: true,
  define: { "process.env.NODE_ENV": '"production"' },
  outfile,
});
const {
  render, buildTurnNavItems, conversationSubagents, commandHistory, resolveRootConversationId,
  formatTaskDuration, callbackBlock, normalizeCallbackTiming,
} = createRequire(import.meta.url)(outfile);

test("tool durations roll over to minutes and hours while short commands keep millisecond precision", () => {
  for (const [ms, expected] of [
    [10, "10ms"], [999, "999ms"], [1000, "1.0s"], [30_100, "30.1s"],
    [59_900, "59.9s"], [59_999, "1m"], [60_000, "1m"], [692_036, "11m 32s"],
    [3_599_999, "59m 59s"], [3_600_000, "1h"], [3_723_456, "1h 2m 3s"], [90_000_000, "25h"],
  ]) assert.equal(formatTaskDuration(ms), expected);
  assert.equal(formatTaskDuration(10, "subagent"), "<0.1s");
  assert.equal(formatTaskDuration(412, "subagent"), "0.4s");
  assert.equal(formatTaskDuration(3_723_456, "live"), "1h 2m 3s");
  assert.equal(formatTaskDuration(-100, "live"), "0s");
});

test("callback titles and timings stay separate for live, saved and truncated results", () => {
  const summary = "子 Agent「样本 (20ms)」已完成";
  const cb = {
    id: "a", kind: "subagent", status: "completed", summary: summary + " (692036ms)",
    payload: { durationMs: 692_036 },
  };
  const block = callbackBlock(cb);
  assert.equal(block.summary, summary);
  assert.equal(block.durationMs, 692_036);
  assert.deepEqual(JSON.parse(block.output), cb.payload);
  assert.equal(callbackBlock({ ...cb, summary }).durationMs, 692_036);
  for (const name of ["subagent_callback", "exec_callback", "mcp_callback"]) {
    const old = { name, summary: cb.summary, status: "success", output: "..." };
    const restored = normalizeCallbackTiming(old);
    assert.equal(restored.summary, summary);
    assert.equal(restored.durationMs, 692_036);
    assert.deepEqual(normalizeCallbackTiming(restored), restored);
  }
  const command = { name: "exec", summary: cb.summary, status: "success" };
  assert.equal(normalizeCallbackTiming(command), command);
});

function sub(id, parentConversationId, startedAt, status = "running") {
  return {
    id,
    title: id,
    task: id + " task",
    parentConversationId,
    startedAt,
    updatedAt: startedAt,
    status,
    plan: [],
    messages: [],
  };
}
const state = {
  activeConversationId: "one",
  conversations: [
    { id: "one", status: "idle" },
    { id: "two", status: "idle" },
  ],
  locale: "zh-CN",
  subagentsById: {
    first: sub("first", "one", 1),
    nested: sub("nested", "first", 2),
    other: sub("other", "two", 3),
  },
  runningTasks: [
    {
      id: "t1",
      kind: "command",
      status: "running",
      callbackSessionId: "nested",
      label: "nested cmd",
      startedAt: 1,
    },
    {
      id: "t2",
      kind: "mcp",
      status: "running",
      callbackSessionId: "two",
      label: "other MCP",
      startedAt: 2,
    },
    {
      id: "t3",
      kind: "command",
      status: "cancelled",
      callbackSessionId: "one",
      label: "stopped cmd",
      startedAt: 3,
    },
  ],
};

test("TopBar reports background activity for the active conversation without a Stop control", () => {
  const subagentsById = {
    ...state.subagentsById,
    first: sub("first", "one", 1, "completed"),
    nested: sub("nested", "first", 2, "completed"),
  };
  const background = render("TopBar", { ...state, subagentsById });
  assert.match(background, /后台任务运行中/);
  assert.doesNotMatch(background, /title="停止"/);
  assert.match(background, /aria-label="会话仪表盘" aria-expanded="false"/);
  assert.doesNotMatch(background, /上下文占用|累计用量|预估费用|Agent Loop/);
  const idle = render("TopBar", { ...state, subagentsById, runningTasks: state.runningTasks.slice(1) });
  assert.doesNotMatch(idle, /title="停止"/);
});

test("activity card exposes each active nested command and does not reorder live agents on token updates", () => {
  const html = render("RightActivityCard", state);
  assert.match(html, /aria-label="停止 nested cmd"/);
  assert.doesNotMatch(html, /stopped cmd|other MCP|停止 other/);
  const agents = { ...state.subagentsById };
  for (const updatedAt of [2, 999]) {
    agents.nested = { ...agents.nested, updatedAt };
    assert.deepEqual(
      conversationSubagents("one", agents).map((s) => s.id),
      ["first", "nested"]
    );
  }
  assert.equal(resolveRootConversationId("loop", { loop: sub("loop", "loop", 1) }), "");
});

test("the sidebar and subagent details show the same completed duration", () => {
  const worker = { ...sub("worker", "one", 1, "completed"), updatedAt: 3_723_457 };
  const view = { ...state, subagentsById: { worker } };
  assert.match(render("RightActivityCard", view), /1h 2m 3s/);
  assert.match(render("SidePane", {
    ...view, sidePaneOpen: true, activeSidePaneTabId: "tab",
    sidePaneTabs: [{ id: "tab", kind: "subagents", subagentId: worker.id }],
  }), /1h 2m 3s/);
});

test("failed subagents keep their reason in the detail pane and out of the activity card", () => {
  const worker = sub("worker", "one", 1, "failed");
  worker.messages.push({ blocks: [], status: "error", errorMessage: "worker-fault-details" });
  for (const locale of ["zh-CN", "en-US"]) {
    for (const subagentsById of [{ worker }, { worker, first: state.subagentsById.first }]) {
      const card = render("RightActivityCard", { ...state, locale, subagentsById });
      assert.match(card, /title="worker"/);
      assert.equal(card.split(`aria-label="${locale === "zh-CN" ? "失败" : "Failed"}"`).length - 1, 1);
      assert.doesNotMatch(card, /worker-fault-details/);
      assert.doesNotMatch(card.replace(/<[^>]+>/g, ""), /失败|failed/i);
    }
    const detail = render("SidePane", {
      ...state, locale, subagentsById: { worker }, sidePaneOpen: true,
      activeSidePaneTabId: "tab",
      sidePaneTabs: [{ id: "tab", kind: "subagents", subagentId: worker.id }],
    });
    assert.match(detail, /role="alert"[^>]*>worker-fault-details/);
  }
});

test("switching sessions with a pinned subagent tab never exposes the previous session's Stop button", () => {
  const html = render("SidePane", {
    ...state,
    activeConversationId: "two",
    sidePaneOpen: true,
    activeSidePaneTabId: "tab",
    sidePaneTabs: [{ id: "tab", kind: "subagents", subagentId: "first", title: "first agent" }],
  });
  assert.match(html, /other task/);
  assert.match(html, /title="停止 other"/);
  assert.doesNotMatch(html, /first task|first agent|停止 first/);
});

test("command history excludes unrelated tools, stale spinners and duplicate background dispatches", () => {
  const block = (name, props = {}) => ({
    kind: "tool_call",
    name,
    category: "mcp",
    status: "success",
    input: {},
    ...props,
  });
  const blocks = [
    block("plan"),
    block("subagent"),
    block("skill"),
    block("wait"),
    block("exec", { status: "running" }),
    block("exec", { input: { background: true }, output: '{"taskId":"t1"}' }),
    block("mcp", { input: { background: true }, status: "error", output: "server unavailable" }),
    block("server/tool"),
    block("exec_callback"),
  ];
  const history = commandHistory({ messages: [{ role: "assistant", blocks }] }, state.runningTasks);
  assert.deepEqual(
    history.map((b) => b.name),
    ["exec_callback", "server/tool", "mcp"]
  );
});

test("nested approvals and paused plans have distinct indicators", () => {
  const html = render("TopBar", {
    ...state,
    subagentsById: {
      ...state.subagentsById,
      nested: { ...state.subagentsById.nested, messages: [{ status: "waiting_approval", blocks: [] }] },
    },
  });
  assert.match(html, /子 Agent 待审批/);
  assert.doesNotMatch(html, /title="停止"/);
  const props = { isZh: true, isRunning: false, steps: [{ id: "p", title: "plan", status: "pending" }] };
  assert.match(render("PinnedGoalDock", state, props), /已暂停/);
  assert.match(render("PinnedGoalDock", state, { ...props, waitingApproval: true }), /等待审批/);
});

test("turn previews reflect the latest stop, error, approval or resume before text arrives", () => {
  const user = { id: "q", role: "user", content: "prompt" };
  const answer = { id: "a", role: "assistant", blocks: [] };
  for (const [status, expected] of [
    ["cancelled", "已停止生成"],
    ["error", "执行失败"],
    ["waiting_approval", "等待审批"],
    ["streaming", "正在生成回复…"],
  ]) {
    const turns = buildTurnNavItems(
      [user, { ...answer, status: "cancelled" }, { ...answer, status }],
      true
    );
    assert.equal(turns[0].responsePreview, expected);
  }
});

test("streaming tails reuse unchanged navigation previews without overlooking edits or callbacks", () => {
  const prompt = { role: "user", id: "prompt", content: "Review" };
  const answer = { role: "assistant", id: "answer", status: "done", blocks: [{ kind: "text", content: "**First**" }] };
  const other = { ...prompt, id: "other", content: "" };
  const stream = { ...answer, id: "next", status: "streaming", blocks: [
    { kind: "text", content: "a".repeat(1024) }, { kind: "text", content: "tail" },
  ] };
  const before = buildTurnNavItems([prompt, answer, other, stream], true);
  const delta = { ...stream, blocks: [...stream.blocks, { kind: "text", content: "more" }] };
  const after = buildTurnNavItems([prompt, answer, other, delta], true);
  assert.equal(after[0], before[0]);
  assert.equal(after[1], before[1]);
  assert.equal(after[1].responsePreview, "a".repeat(1024));
  const callback = { ...answer, id: "callback", blocks: [{ kind: "text", content: "callback" }] };
  const withCallback = buildTurnNavItems([prompt, answer, callback, other, delta], false);
  assert.equal(withCallback[0].responsePreview, "First callback");
  assert.equal(withCallback[1].prompt, "(Attachment)");
  const edit = { ...answer, blocks: [{ kind: "text", content: "Changed" }] };
  assert.equal(buildTurnNavItems([prompt, edit, callback], false)[0].responsePreview, "Changed callback");
  assert.equal(buildTurnNavItems([prompt, edit], false)[0].responsePreview, "Changed");
});

test("long live turns keep every tool, link and active thought and only offer reply actions on completion", () => {
  const blocks = Array.from({ length: 100 }, (_, i) => ({
    kind: "tool_call", id: "tool-" + i, name: "exec", status: "success", summary: "Step " + i,
  }));
  blocks.splice(50, 0, { kind: "text", id: "middle", content: "[View report](docs/report.md)" });
  blocks.push({ kind: "thinking", id: "live", streaming: true, content: "Reviewing all steps" });
  const props = {
    locale: "en-US", workspacePath: "/demo", conversationId: "one", conversationRunning: true,
    msg: { id: "answer", role: "assistant", status: "streaming", blocks },
  };
  const live = render("AssistantTurn", state, props);
  assert.equal(live.match(/data-tool="exec"/g)?.length, 100);
  assert.match(live, /href="docs\/report.md"/);
  assert.match(live, /Reviewing all steps/);
  assert.doesNotMatch(live, /Save as artifact/);
  const done = render("AssistantTurn", state, { ...props, msg: { ...props.msg, status: "done" } });
  assert.equal(done.match(/data-tool="exec"/g)?.length, 100);
  assert.doesNotMatch(done, /Reviewing all steps/);
  assert.match(done, /Save as artifact/);
});

test("missing or unrelated artifact IDs do not fall back to the first document in the index", () => {
  for (const activeArtifactId of ["missing", "foreign"]) {
    const html = render("SidePane", {
      ...state,
      sidePaneOpen: true,
      activeSidePaneTabId: "tab",
      sidePaneTabs: [{ id: "tab", kind: "artifacts" }],
      activeArtifactId,
      artifacts: {
        local: {
          id: "local",
          conversationId: "one",
          title: "Local report",
          content: "Local body",
          kind: "report",
        },
        foreign: {
          id: "foreign",
          conversationId: "two",
          title: "Other report",
          content: "Other body",
          kind: "report",
        },
      },
    });
    assert.match(html, /返回产物列表/);
    assert.match(html, /当前会话中找不到这份产物/);
    assert.doesNotMatch(html, /Local body|Other body|Local report|Other report/);
  }
});
