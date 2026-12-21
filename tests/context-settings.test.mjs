import assert from "node:assert/strict";
import { test } from "node:test";
import { build } from "esbuild";

const { outputFiles } = await build({
  stdin: {
    resolveDir: process.cwd(),
    contents: `
      export * from "./src/components/contextSettings";
      export { computeCompactionTriggerTokens } from "./shared/compaction";
    `,
  },
  bundle: true,
  format: "esm",
  write: false,
});
const { contextInputPatch, triggerBounds, computeCompactionTriggerTokens } = await import(
  "data:text/javascript;base64," + Buffer.from(outputFiles[0].contents).toString("base64")
);

test("exact compaction input uses the effective model window and persists only its ratio", () => {
  const globalWindow = 512_000;
  const modelWindow = 200_000;
  const patch = contextInputPatch("trigger", "135731", modelWindow);
  assert.deepEqual(patch, { compactionThreshold: 135_731 / modelWindow });
  assert.equal(computeCompactionTriggerTokens(modelWindow, patch.compactionThreshold), 135_731);
  assert.equal(
    computeCompactionTriggerTokens(globalWindow, patch.compactionThreshold),
    Math.round((135_731 * globalWindow) / modelWindow)
  );
  assert.deepEqual(contextInputPatch("window", "812000", modelWindow), { contextWindowTokens: 812_000 });
});

test("compaction editor bounds and precise token counts round-trip through the runtime calculation", () => {
  for (const size of [4_096, 8_192, 10_241, 128_000, 200_001, 512_000, 1_000_000]) {
    const { min, max } = triggerBounds(size);
    assert.equal(min, Math.max(1024, Math.round(size * 0.1)));
    assert.equal(max, Math.round(size * 0.98));
    for (const input of [1, min, min + 1, Math.round(size / 3), max - 1, max, size]) {
      const { compactionThreshold: ratio } = contextInputPatch("trigger", String(input), size);
      assert.ok(ratio >= 0.1 && ratio <= 0.98);
      assert.equal(computeCompactionTriggerTokens(size, ratio), Math.min(max, Math.max(min, input)));
    }
  }
});

test("empty edits do not persist fallback settings and unrelated controls never rewrite the trigger", () => {
  for (const field of ["window", "trigger", "ratio", "output"]) {
    for (const value of ["", " ", "NaN", "0", "-5", "Infinity"]) {
      assert.deepEqual(contextInputPatch(field, value, 512_000), {});
    }
  }
  assert.deepEqual(contextInputPatch("window", "100", 512_000), { contextWindowTokens: 4096 });
  assert.deepEqual(contextInputPatch("window", "2000000", 512_000), { contextWindowTokens: 1_000_000 });
  assert.deepEqual(contextInputPatch("output", "10000", 512_000), { maxOutputTokens: 10_000 });
  assert.deepEqual(contextInputPatch("ratio", "0.78", 512_000), { compactionThreshold: 0.78 });
});
