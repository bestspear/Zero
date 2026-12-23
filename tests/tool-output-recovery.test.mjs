import assert from "node:assert/strict";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { createRequire } from "node:module";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { after, test } from "node:test";
import { build } from "esbuild";

const dir = mkdtempSync(join(tmpdir(), "zero-output-recovery-"));
after(() => rmSync(dir, { recursive: true, force: true }));
const outfile = join(dir, "bridge.cjs");
const electron = join(dir, "electron.cjs");
writeFileSync(electron, "module.exports = { app: {} };");
await build({
  entryPoints: ["electron/agentBridge.ts"], alias: { electron },
  bundle: true, platform: "node", outfile,
});
const { AgentBridge } = createRequire(import.meta.url)(outfile);

const marker = "\n... [trimmed in local cache]";
const call = "provider-id-tc-32-call_001";
const block = "run-res-1199-int-3-tc-123456789-" + call;
const result = "完整输出🙂\n".repeat(2000) + "final result";
const trimmed = length => result.slice(0, length) + marker;
const tool = { role: "tool", toolName: "exec", toolCallId: call, content: result };
function recover(messages, { role = "primary", id = "chat", blockId = block, output = trimmed(8000) } = {}) {
  const session = Object.freeze({
    id, role, middleMessages: Object.freeze(messages.map(message => Object.freeze(message))),
  });
  const sessionStore = {
    get(requested) {
      assert.equal(requested, "chat");
      return session;
    },
  };
  return AgentBridge.prototype.recoverToolOutput.call({ sessionStore }, "chat", blockId, "exec", output);
}

test("all legacy cache sizes recover the exact original, preserving multi-digit steps and the complete provider ID", () => {
  for (const length of [8000, 1200, 200]) {
    assert.equal(recover([tool], { output: trimmed(length) }), result);
    // The legacy marker is longer than a one-character missing suffix.
    const original = result.slice(0, length + 1);
    assert.equal(recover([{ ...tool, content: original }], { output: trimmed(length) }), original);
  }
  assert.equal(recover([tool], { blockId: "run-x-tc-0-" + call }), result);
  const other = { ...tool, content: "different prefix" + result };
  assert.equal(recover([other, tool]), result);
});

test("recovery rejects unrelated, ambiguous, missing or still incomplete records", () => {
  assert.equal(recover([tool], { role: "subagent" }), null);
  assert.equal(recover([tool], { id: "other" }), null);
  assert.equal(recover([]), null);
  for (const changed of [
    { role: "assistant" }, { role: "user" }, { toolName: "fs" },
    { toolCallId: "call_001" }, { toolCallId: "other-" + call },
    { content: " " + result }, { content: result.slice(0, 8000) }, { content: result + marker },
  ]) {
    assert.equal(recover([{ ...tool, ...changed }]), null);
  }
  assert.equal(recover([tool, { ...tool, content: result + " second result" }]), null);
  assert.equal(recover([tool, tool]), null);
});

test("arbitrary prefix probes, nonstandard markers and malformed UI IDs cannot recover output", () => {
  for (const output of [trimmed(0), trimmed(199), trimmed(8001), result.slice(0, 8000), trimmed(200) + " "]) {
    assert.equal(recover([tool], { output }), null);
  }
  for (const blockId of [call, "-tc-2-" + call, "run-tc-abc-" + call, "run-tc-23-", "run-tc-1-" + call + "-extra"]) {
    assert.equal(recover([tool], { blockId }), null);
  }
});
