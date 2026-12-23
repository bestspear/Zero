import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { createRequire } from "node:module";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { after, test } from "node:test";
import { build } from "esbuild";

const dir = mkdtempSync(join(tmpdir(), "zero-turns-"));
after(() => rmSync(dir, { recursive: true, force: true }));
const outfile = join(dir, "navigation.cjs");
await build({
  stdin: {
    resolveDir: process.cwd(),
    contents: `
      import { TurnNavigator } from "./src/components/TurnNavigator";
      import { createElement } from "react";
      import { renderToStaticMarkup } from "react-dom/server";
      export { buildTurnNavItems, buildArchivedTurnNavItems } from "./src/components/TurnNavigator";
      export const render = (turns, activeTurnId) => renderToStaticMarkup(
        createElement(TurnNavigator, { turns, activeTurnId, conversationId: "chat", onSelectTurn() {} })
      );
    `,
  },
  platform: "node",
  bundle: true,
  define: { "process.env.NODE_ENV": '"production"' },
  outfile,
});
const { buildArchivedTurnNavItems, buildTurnNavItems, render } = createRequire(import.meta.url)(outfile);
const user = (id, content) => ({ id, role: "user", content, createdAt: 25, attachments: [] });
const answer = (id, content) => ({
  id, role: "assistant", blocks: [{ kind: "text", content }], status: "done", createdAt: 26,
});

test("a leading callback never becomes a question; every user message has one marker", () => {
  const callback = answer("callback", "callback");
  assert.deepEqual(buildTurnNavItems([callback], true), []);
  const turns = buildTurnNavItems([
    callback, user("u0", "Same"), { ...user("u1", "Same"), interjected: true },
    answer("a1", "first answer"), answer("a2", "second answer"),
    { ...user("u2", ""), attachments: [{ kind: "image" }] },
  ], true);
  assert.deepEqual(turns.map(t => t.anchorMessageId), ["u0", "u1", "u2"]);
  assert.equal(turns[1].responsePreview, "first answer second answer");
  assert.equal(turns[2].prompt, "（附件消息）");
  assert.match(render(turns.slice(0, 1), "u0"), /aria-label="Turn 1: Same"/);
});

test("the entire rail keeps its order, prompt IDs and selected marker across disk page boundaries", () => {
  const pages = Array.from({ length: 10 }, (_, n) => ({
    key: "page" + n,
    navigation: Array.from({ length: 8 }, (_, i) => ({
      id: "u" + (n * 8 + i), prompt: "Repeated", createdAt: 80 - n * 8 - i,
      responsePreview: "R" + (n * 8 + i),
    })),
  }));
  const archived = buildArchivedTurnNavItems(pages, false);
  const rebuilt = buildArchivedTurnNavItems([{}, ...pages], false);
  assert.equal(rebuilt[42], archived[42]);
  assert.equal(rebuilt[42].responsePreview, "R42");
  const live = buildTurnNavItems([answer("callback", "background"), user("u80", "latest")], false);
  const turns = [...archived, ...live];
  assert.deepEqual(turns.map(item => item.id), Array.from({ length: 81 }, (_, n) => "u" + n));
  const html = render(turns, "u42");
  assert.equal(html.match(/data-turn-id=/g).length, 81);
  assert.equal(html.match(/aria-current=/g).length, 1);
  assert.match(html, /data-turn-id="u42" aria-current="step" aria-label="Turn 43: Repeated"/);
  assert.match(html, /aria-label="Turn 81: latest"/);
});

test("a legacy page getting its index does not replace or duplicate later previews", () => {
  const first = { key: "before" };
  const last = { key: "after", navigation: [{ id: "u2", prompt: "", createdAt: 10 }] };
  const [cached] = buildArchivedTurnNavItems([first, last], true);
  assert.equal(cached.prompt, "（附件消息）");
  const indexed = { ...first, navigation: [{ id: "u1", prompt: "Earlier", createdAt: 20 }] };
  const restored = buildArchivedTurnNavItems([indexed, last], true);
  assert.equal(restored[1], cached);
  assert.deepEqual(restored.map(item => item.anchorMessageId), ["u1", "u2"]);
  assert.equal(buildArchivedTurnNavItems([last], false)[0].prompt, "(Attachment)");
});
