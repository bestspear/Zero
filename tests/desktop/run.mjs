import { spawnSync } from "node:child_process";
import { fileURLToPath } from "node:url";

// Live scripts make billable requests. Keep them out of discovery and CI.
const fixtures = [
  "providers", "settings", "organization", "project-sessions", "fork", "fork-storage", "history", "history-long-turn", "plan", "interactions", "composer-layout", "timeline", "desktop-actions",
  "billing", "flows", "queue-reorder", "reload", "shutdown", "activity", "notifications", "network", "subagent-failure", "concurrent",
  "tools", "browser-reveal", "workspace", "preview", "preview-projects", "images", "artifacts", "compaction",
];
const relay = ["live", "network-live", "subagent-live", "concurrent-live", "compaction-live"];
const mode = process.argv[2];
if (mode !== "fixtures" && mode !== "relay") throw new Error("Choose fixtures or relay");
const suites = mode === "fixtures" ? fixtures : relay;
for (const [i, name] of suites.entries()) {
  console.log(`\n[${i + 1}/${suites.length}] ${name}`);
  const script = fileURLToPath(new URL(`./${name}.mjs`, import.meta.url));
  const result = spawnSync(process.execPath, [script], { stdio: "inherit" });
  if (result.error) throw result.error;
  if (result.status !== 0) {
    console.error(`Failed suite ${name} (${result.signal ?? result.status})`);
    process.exit(result.status ?? 1);
  }
}
