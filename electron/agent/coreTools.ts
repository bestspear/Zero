import { execFile, spawn } from "node:child_process";
import { randomUUID } from "node:crypto";
import fs from "node:fs";
import fsp from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { StringDecoder } from "node:string_decoder";
import { promisify } from "node:util";
import type { BrowserEngine } from "../browserEngine";
import {
  listWorkspaceDir,
  readWorkspaceFile,
  searchWorkspaceFiles,
} from "../workspaceService";
import type { McpManager, NativeMcpToolRef } from "./mcpManager";
import { killProcessTree } from "./processTree";
import { taskExcerpt } from "./subagentFailure";
import type { SessionStore } from "./sessionStore";
import type { SkillStore } from "./skillStore";
import {
  DEFAULT_CHECKPOINT_INTERVAL_MS,
  type TaskManager,
} from "./taskManager";
import type {
  AgentSessionRecord,
  CoreToolSchema,
  PinnedCoreOverrides,
  PlanStep,
  ToolCallItem,
} from "./types";

const execFileAsync = promisify(execFile);
const ARTIFACT_KINDS = ["plan", "report", "walkthrough", "code"] as const;
// The workspace cache shares a finite quota across conversations. Reject
// oversized writes explicitly instead of publishing a truncated document.
const MAX_ARTIFACT_BYTES = 512 * 1024;
const MAX_ARTIFACT_METADATA = 1024;

// Only artifact_upserted needs the body. Bound the replay even when a call
// fails validation, keeping unknown payloads out of the timeline and history.
export function toolArgsForHistory(call: ToolCallItem): Record<string, unknown> {
  if (call.name !== "artifact") return call.args;
  const args: Record<string, unknown> = {};
  for (const key of ["action", "id", "title", "kind", "summary"]) {
    const value = call.args[key];
    if (typeof value === "string" && value.length <= MAX_ARTIFACT_METADATA) args[key] = value;
  }
  if ("content" in call.args) args.content = "[document body omitted]";
  return args;
}

/** Core tool definitions are included in every unrestricted model request. */
export const CORE_TOOL_SCHEMAS: CoreToolSchema[] = [
  {
    name: "browser",
    description:
      "Control built-in Chromium (shared cookies/cache across right-pane webview & headless). Actions: navigate, snapshot, click, type, press_key, scroll, wait, evaluate, screenshot, tabs, new_tab, close_tab, switch_tab, cookies, set_cookie, console, network, session.",
    parameters: {
      type: "object",
      properties: {
        action: { type: "string" },
        mode: { type: "string", enum: ["webview", "headless"] },
        tabId: { type: "string" },
        url: { type: "string" },
        ref: { type: "string" },
        selector: { type: "string" },
        text: { type: "string" },
        key: { type: "string" },
        expression: { type: "string" },
        direction: { type: "string", enum: ["down", "up", "left", "right"] },
        amount: { type: "number" },
        clear: { type: "boolean" },
        pressEnter: { type: "boolean" },
        cookie: { type: "object" },
      },
      required: ["action"],
    },
  },
  {
    name: "fs",
    description:
      "Workspace file ops. Actions: list, read, write, edit(target->replacement), search, mkdir, delete.",
    parameters: {
      type: "object",
      properties: {
        action: {
          type: "string",
          enum: ["list", "read", "write", "edit", "search", "mkdir", "delete"],
        },
        path: { type: "string" },
        content: { type: "string" },
        target: { type: "string" },
        replacement: { type: "string" },
        query: { type: "string" },
        startLine: { type: "number" },
        endLine: { type: "number" },
      },
      required: ["action"],
    },
  },
  {
    name: "computer",
    description:
      "Local OS ops. Actions: info, clipboard_read, clipboard_write, active_app, open_app, notify, screenshot, keystroke.",
    parameters: {
      type: "object",
      properties: {
        action: {
          type: "string",
          enum: [
            "info",
            "clipboard_read",
            "clipboard_write",
            "active_app",
            "open_app",
            "notify",
            "screenshot",
            "keystroke",
          ],
        },
        target: { type: "string" },
        text: { type: "string" },
      },
      required: ["action"],
    },
  },
  {
    name: "skill",
    description:
      "Progressive 3-layer Skill tool. Actions: list(domain?), read(id), begin_create(loads authoring protocol into this session), save(id,domain,summary,content), delete(id).",
    parameters: {
      type: "object",
      properties: {
        action: {
          type: "string",
          enum: ["list", "read", "begin_create", "save", "delete"],
        },
        id: { type: "string" },
        domain: { type: "string" },
        summary: { type: "string" },
        content: { type: "string" },
      },
      required: ["action"],
    },
  },
  {
    name: "exec",
    description:
      "Run a workspace shell command (tracked by taskId with 20-min checkpoint & re-attach). Default waits up to 20 min (or timeoutMs); if still running, keeps alive and returns live stdoutTail/idleMs so you can re-attach via `wait` or `kill`. Set background=true for async callbacks (20-min checkpoint + completion). Actions: run, status, kill.",
    parameters: {
      type: "object",
      properties: {
        command: { type: "string" },
        cwd: { type: "string" },
        timeoutMs: { type: "number" },
        checkpointMs: { type: "number" },
        killOnTimeout: { type: "boolean" },
        background: { type: "boolean" },
        autoCallback: { type: "boolean" },
        taskId: { type: "string" },
        action: { type: "string", enum: ["run", "status", "kill"] },
      },
    },
  },
  {
    name: "session",
    description:
      "Inspect other primary/subagent sessions. Actions: list, read(sessionId), search(query).",
    parameters: {
      type: "object",
      properties: {
        action: { type: "string", enum: ["list", "read", "search"] },
        sessionId: { type: "string" },
        query: { type: "string" },
        limit: { type: "number" },
      },
      required: ["action"],
    },
  },
  {
    name: "artifact",
    description:
      "Publish a standalone document requested by the user to this conversation's Artifacts panel. Keep ordinary replies in chat. Use fs for files on disk. Omit id to create or reuse the returned id to replace a document in full.",
    parameters: {
      type: "object",
      properties: {
        action: { type: "string", enum: ["write"] },
        title: { type: "string" },
        content: { type: "string", description: "Complete Markdown or source code." },
        kind: { type: "string", enum: ARTIFACT_KINDS },
        summary: { type: "string" },
        id: { type: "string" },
      },
      required: ["action", "title", "content"],
    },
  },
  {
    name: "plan",
    description:
      "Dynamically manage the pinned current execution plan. Actions: set(steps), update(stepId,status?,title? OR updates:[{stepId,status?,title?}]), add(title,afterStepId?,status?), remove(stepId), clear.",
    parameters: {
      type: "object",
      properties: {
        action: {
          type: "string",
          enum: ["set", "update", "add", "remove", "clear"],
        },
        steps: {
          type: "array",
          items: {
            type: "object",
            properties: {
              id: { type: "string" },
              title: { type: "string" },
              status: {
                type: "string",
                enum: ["pending", "in_progress", "done", "skipped", "failed"],
              },
            },
            required: ["id", "title", "status"],
          },
        },
        updates: {
          type: "array",
          description: "Batch update multiple steps in one call.",
          items: {
            type: "object",
            properties: {
              stepId: { type: "string" },
              title: { type: "string" },
              status: {
                type: "string",
                enum: ["pending", "in_progress", "done", "skipped", "failed"],
              },
            },
            required: ["stepId"],
          },
        },
        stepId: { type: "string" },
        title: { type: "string" },
        status: {
          type: "string",
          enum: ["pending", "in_progress", "done", "skipped", "failed"],
        },
        afterStepId: { type: "string" },
      },
    },
  },
  {
    name: "subagent",
    description:
      "Spawn/manage scoped child agents by configuring their pinned core modules (task, hardConstraints, initialPlan, allowedTools, skillDomains, mcpServers). Supports blocking=true or async background execution with automatic non-disruptive callback to this session. Actions: spawn, status(taskId|subagentSessionId), list, cancel(taskId|subagentSessionId).",
    parameters: {
      type: "object",
      properties: {
        action: { type: "string", enum: ["spawn", "status", "list", "cancel"] },
        title: { type: "string" },
        task: { type: "string", description: "Subagent Module 1: original task/request." },
        hardConstraints: {
          type: "array",
          items: { type: "string" },
          description: "Subagent Module 2: explicit hard constraints.",
        },
        initialPlan: {
          type: "array",
          items: {
            type: "object",
            properties: {
              id: { type: "string" },
              title: { type: "string" },
              status: { type: "string" },
            },
          },
          description: "Subagent Module 3: initial plan steps.",
        },
        allowedTools: {
          type: "array",
          items: { type: "string" },
          description: "Subagent Module 4: subset of core tool names.",
        },
        skillDomains: {
          type: "array",
          items: { type: "string" },
          description: "Subagent Module 5: optional Layer-1 skill domain filter.",
        },
        mcpServers: {
          type: "array",
          items: { type: "string" },
          description: "Subagent Module 6: optional MCP server ID/name scope filter.",
        },
        blocking: { type: "boolean", description: "true = wait until done; false = background with callback." },
        autoCallback: { type: "boolean", description: "Send success and checkpoint callbacks when not waited on. Worker failures always reach the parent." },
        taskId: { type: "string" },
        subagentSessionId: { type: "string" },
      },
      required: ["action"],
    },
  },
  {
    name: "wait",
    description:
      "Blockingly attach/wait for one or more running commands, MCP tasks, or subagents (default 20-min window). A subagent failure returns early even in all mode. Reattach to stillRunning IDs as needed. If still running at checkpoint, keeps tasks alive and returns live output/idleMs so you can re-attach or kill.",
    parameters: {
      type: "object",
      properties: {
        taskIds: { type: "array", items: { type: "string" } },
        mode: { type: "string", enum: ["all", "any"] },
        timeoutMs: { type: "number" },
      },
    },
  },
  {
    name: "mcp",
    description:
      "Manage MCP servers (Streamable HTTP, SSE, Stdio). Connected servers auto-mount native `mcp__<server>__<tool>` tools; use this tool to import `{mcpServers:{...}}` JSON, connect, list, or call/cancel. Actions: servers, import_json(configJson), add(name,description?,transport?,url?,headers?,command?,args?), connect(server), list_tools(server?), call(server,tool,arguments?,background?,timeoutMs?), cancel(taskId), remove(server).",
    parameters: {
      type: "object",
      properties: {
        action: {
          type: "string",
          enum: ["servers", "import_json", "add", "connect", "list_tools", "call", "cancel", "remove"],
        },
        server: { type: "string" },
        name: { type: "string" },
        description: { type: "string" },
        transport: { type: "string", enum: ["http", "sse", "stdio"] },
        url: { type: "string" },
        headers: { type: "object" },
        command: { type: "string" },
        args: { type: "array", items: { type: "string" } },
        env: { type: "object" },
        configJson: { type: "string" },
        tool: { type: "string" },
        arguments: { type: "object" },
        background: { type: "boolean" },
        timeoutMs: { type: "number" },
        checkpointMs: { type: "number" },
        taskId: { type: "string" },
      },
      required: ["action"],
    },
  },
];

export interface SpawnSubagentParams {
  title: string;
  task: string;
  initialPlan: PlanStep[];
  pinnedOverrides: PinnedCoreOverrides;
  blocking: boolean;
  autoCallback: boolean;
}

export interface SpawnSubagentResult {
  taskId: string;
  subagentSessionId: string;
  status: "running" | "completed" | "failed" | "cancelled";
  detachedByInterjection?: boolean;
  detachedByFailure?: string;
  finalOutput?: string;
  partialOutput?: string;
  lastAction?: string;
  finalPlan?: PlanStep[];
  durationMs?: number;
  error?: string;
}

export interface ToolExecutionContext {
  session: AgentSessionRecord;
  workspacePath: string;
  mode: string;
  autoApprove?: boolean;
  fullAccess?: boolean;
  signal: AbortSignal;
  browserEngine: BrowserEngine;
  skillStore: SkillStore;
  sessionStore: SessionStore;
  taskManager: TaskManager;
  mcpManager?: McpManager;
  spawnSubagent: (params: SpawnSubagentParams) => Promise<SpawnSubagentResult>;
  requestApproval: (info: {
    title: string;
    description: string;
    command?: string;
    risk: "low" | "medium" | "high";
  }) => Promise<"approved" | "rejected">;
  onPlanUpdated: (steps: PlanStep[]) => void;
  onSkillsChanged: () => void;
  onOutputDelta?: (liveOutput: string) => void;
}

export interface ToolExecutionOutput {
  ok: boolean;
  subagentFailed?: boolean;
  output: string;
  category: "file" | "search" | "terminal" | "edit" | "mcp" | "web";
  summary: string;
  /** Delivered to the UI separately from the model's tool result. */
  artifact?: {
    id: string;
    title: string;
    kind: (typeof ARTIFACT_KINDS)[number];
    summary: string;
    content: string;
  };
  diff?: {
    filePath: string;
    additions: number;
    deletions: number;
    patch: string;
  };
}

const BROWSER_ACTION_MAP: Record<string, string> = {
  navigate: "browser_navigate",
  snapshot: "browser_snapshot",
  click: "browser_click",
  type: "browser_type",
  press_key: "browser_press_key",
  scroll: "browser_scroll",
  wait: "browser_wait",
  evaluate: "browser_evaluate",
  screenshot: "browser_screenshot",
  tabs: "browser_list_tabs",
  list_tabs: "browser_list_tabs",
  new_tab: "browser_new_tab",
  close_tab: "browser_close_tab",
  switch_tab: "browser_switch_tab",
  back: "browser_back",
  forward: "browser_forward",
  reload: "browser_reload",
  cookies: "browser_get_cookies",
  get_cookies: "browser_get_cookies",
  set_cookie: "browser_set_cookie",
  clear_cookies: "browser_clear_cookies",
  console: "browser_get_console_logs",
  network: "browser_get_network_logs",
  session: "browser_get_session_info",
};

function expandTilde(p: string): string {
  if (p === "~") return os.homedir();
  if (p.startsWith("~/")) return path.join(os.homedir(), p.slice(2));
  return p;
}

async function resolveSafeWritePath(
  root: string,
  relPath: string,
  fullAccess = false
): Promise<string> {
  const rootCanon = await fsp.realpath(root);
  const rootResolved = path.resolve(root);
  const trimmed = expandTilde(relPath.trim());
  if (!trimmed) throw new Error("path is required");

  let candidate: string;
  if (path.isAbsolute(trimmed)) {
    const absResolved = path.resolve(trimmed);
    const rawPrefix = rootResolved.endsWith(path.sep) ? rootResolved : rootResolved + path.sep;
    if (absResolved === rootResolved) {
      candidate = rootCanon;
    } else if (absResolved.startsWith(rawPrefix)) {
      candidate = path.join(rootCanon, absResolved.slice(rawPrefix.length));
    } else {
      candidate = absResolved;
    }
  } else {
    candidate = path.resolve(rootCanon, trimmed);
  }

  if (!fullAccess) {
    const prefix = rootCanon.endsWith(path.sep) ? rootCanon : rootCanon + path.sep;
    if (candidate !== rootCanon && !candidate.startsWith(prefix)) {
      throw new Error("Path escapes workspace root");
    }
    // Walk up to nearest existing ancestor and verify realpath containment (blocks symlink & dangling symlink escapes)
    let probe = candidate;
    let symlinkDepth = 0;
    while (true) {
      let realProbe: string | null = null;
      try {
        realProbe = await fsp.realpath(probe);
      } catch (err) {
        const code = (err as NodeJS.ErrnoException)?.code;
        if (code !== "ENOENT" && code !== "ENOTDIR") {
          throw err;
        }
        // Check whether `probe` itself is a dangling symlink pointing outside the workspace
        try {
          const lst = await fsp.lstat(probe);
          if (lst.isSymbolicLink()) {
            symlinkDepth += 1;
            if (symlinkDepth > 10) {
              throw new Error("Path escapes workspace root via symlink loop");
            }
            const linkTarget = await fsp.readlink(probe);
            const resolvedTarget = path.resolve(path.dirname(probe), linkTarget);
            if (resolvedTarget !== rootCanon && !resolvedTarget.startsWith(prefix)) {
              throw new Error("Path escapes workspace root via dangling symlink");
            }
            probe = resolvedTarget;
            continue;
          }
        } catch (lstatErr) {
          const lCode = (lstatErr as NodeJS.ErrnoException)?.code;
          if (lCode !== "ENOENT" && lCode !== "ENOTDIR") {
            throw lstatErr;
          }
        }
        const parent = path.dirname(probe);
        if (parent === probe) break;
        probe = parent;
        continue;
      }
      if (realProbe !== rootCanon && !realProbe.startsWith(prefix)) {
        throw new Error("Path escapes workspace root via symlink");
      }
      break;
    }
  }
  return candidate;
}

async function resolveSafeCwd(
  workspacePath: string,
  cwdArg?: string,
  fullAccess = false
): Promise<string> {
  const rootCanon = await fsp.realpath(workspacePath);
  const trimmed = typeof cwdArg === "string" ? expandTilde(cwdArg.trim()) : "";
  let targetDir = rootCanon;
  if (trimmed && trimmed !== "." && trimmed !== "./") {
    targetDir = await resolveSafeWritePath(workspacePath, trimmed, fullAccess);
  }
  let stat;
  try {
    stat = await fsp.stat(targetDir);
  } catch {
    throw new Error(`Working directory does not exist: ${targetDir}`);
  }
  if (!stat.isDirectory()) {
    throw new Error(`Working directory is not a directory: ${targetDir}`);
  }
  const realTarget = await fsp.realpath(targetDir);
  if (!fullAccess) {
    const prefix = rootCanon.endsWith(path.sep) ? rootCanon : rootCanon + path.sep;
    if (realTarget !== rootCanon && !realTarget.startsWith(prefix)) {
      throw new Error("Working directory escapes workspace root");
    }
  }
  return realTarget;
}

function buildExecEnv(): NodeJS.ProcessEnv {
  const env: NodeJS.ProcessEnv = { ...process.env };
  if (process.platform !== "win32") {
    const home = os.homedir();
    const preferred: string[] = [
      "/opt/homebrew/bin",
      "/opt/homebrew/sbin",
      "/usr/local/bin",
      path.join(home, ".local/bin"),
      path.join(home, ".volta/bin"),
      path.join(home, ".bun/bin"),
      path.join(home, ".cargo/bin"),
      path.join(home, "go/bin"),
    ];
    try {
      const nvmDir = path.join(home, ".nvm/versions/node");
      if (fs.existsSync(nvmDir)) {
        const vers = fs.readdirSync(nvmDir).filter((d) => d.startsWith("v")).sort().reverse();
        if (vers[0]) {
          const bin = path.join(nvmDir, vers[0], "bin");
          if (fs.existsSync(bin)) preferred.unshift(bin);
        }
      }
    } catch {
      // ignore
    }
    const existing = (env.PATH || "").split(":").filter(Boolean);
    const merged: string[] = [];
    const seen = new Set<string>();
    const add = (p: string) => {
      if (p && !seen.has(p)) {
        seen.add(p);
        merged.push(p);
      }
    };
    for (const p of existing) {
      if (p !== "/usr/bin" && p !== "/bin" && p !== "/usr/sbin" && p !== "/sbin") add(p);
    }
    for (const p of preferred) {
      if (fs.existsSync(p)) add(p);
    }
    for (const p of ["/usr/bin", "/bin", "/usr/sbin", "/sbin"]) add(p);
    env.PATH = merged.join(":");
  }
  return env;
}

const POSIX_SHELL_BASENAMES = new Set(["zsh", "bash", "sh", "dash", "ksh"]);

function resolveShellOption(): string | boolean {
  if (process.platform === "win32") return true;
  const userShell =
    process.env.SHELL &&
    path.isAbsolute(process.env.SHELL) &&
    POSIX_SHELL_BASENAMES.has(path.basename(process.env.SHELL))
      ? process.env.SHELL
      : null;
  const candidates = [userShell, "/bin/zsh", "/bin/bash", "/bin/sh"].filter((p): p is string =>
    Boolean(p)
  );
  for (const sh of candidates) {
    if (fs.existsSync(sh)) return sh;
  }
  return true;
}

function parseObjectOrJsonString(val: unknown): Record<string, unknown> | undefined {
  if (val && typeof val === "object" && !Array.isArray(val)) {
    return val as Record<string, unknown>;
  }
  if (typeof val === "string" && val.trim().startsWith("{")) {
    try {
      const parsed = JSON.parse(val);
      if (parsed && typeof parsed === "object" && !Array.isArray(parsed)) {
        return parsed as Record<string, unknown>;
      }
    } catch {
      // ignore
    }
  }
  return undefined;
}

function appendRollingBuffer(current: string, chunk: string, maxChars = 24 * 1024): string {
  const next = current + chunk;
  if (next.length <= maxChars) return next;
  return next.slice(next.length - maxChars);
}

function makeSimpleDiff(
  filePath: string,
  before: string,
  after: string
): { filePath: string; additions: number; deletions: number; patch: string } {
  const oldLines = before ? before.split("\n") : [];
  const newLines = after ? after.split("\n") : [];
  const maxShow = 60;
  const delPart = oldLines.slice(0, maxShow).map((l) => `-${l}`);
  const addPart = newLines.slice(0, maxShow).map((l) => `+${l}`);
  return {
    filePath,
    additions: newLines.length,
    deletions: oldLines.length,
    patch: [`@@ -1,${oldLines.length} +1,${newLines.length} @@`, ...delPart, ...addPart].join("\n"),
  };
}

function truncateText(text: string, maxChars = 12000): string {
  if (text.length <= maxChars) return text;
  return `${text.slice(0, maxChars)}\n... [truncated ${text.length - maxChars} chars]`;
}

// A sliced JSON string is unusable to both the renderer and tools. On
// oversized results, shrink the payload while preserving task IDs and status.
function taskResultJson(payload: Record<string, unknown>): string {
  const formatted = JSON.stringify(payload, null, 2);
  if (formatted.length <= 12000) return formatted;
  const summary = { ...payload, truncated: true };
  for (const limit of [10000, 3000, 600, 160, 64]) {
    const compact = JSON.stringify(summary, (key, value) => {
      if (key === "finalPlan" && Array.isArray(value) && value.length > 8) {
        return [...value].sort((a, b) => Number(b?.status === "failed") - Number(a?.status === "failed")).slice(0, 8);
      }
      if (key === "completed" && Array.isArray(value) && value === payload.completed) {
        // The failure details are already present in failed[].
        return value.map(item => item.status === "failed" ? { id: item.id, status: item.status } : item);
      }
      if (typeof value === "string") {
        return taskExcerpt(value, key === "hint" || key === "recoveryHint" ? 800 : limit);
      }
      return value;
    });
    if (compact.length <= 12000) return compact;
  }

  // Large waits can exceed the budget on metadata alone. Prioritize the
  // failed tasks over repeated results and unbounded live tool output.
  return JSON.stringify({
    truncated: true,
    failedCount: payload.failedCount,
    failed: Array.isArray(payload.failed) ? payload.failed.slice(0, 10).map(s => ({
      id: s.id, kind: s.kind, status: s.status, subagentSessionId: s.subagentSessionId,
      error: taskExcerpt(s.error || "Task failed", 120),
    })) : undefined,
    stillRunning: Array.isArray(payload.stillRunning)
      ? payload.stillRunning.slice(0, 20).map(s => ({ id: s.id, status: s.status }))
      : undefined,
    hint: "Large task list. Check the failed tasks before continuing. Query status or wait on fewer IDs for details.",
  });
}

function normalizeSteps(raw: unknown): PlanStep[] {
  if (!Array.isArray(raw)) return [];
  const usedIds = new Set<string>();
  return raw
    .filter((s): s is Record<string, unknown> => Boolean(s && typeof s === "object"))
    .map((s, idx) => {
      let id = String(s.id || `s-${idx + 1}`).trim() || `s-${idx + 1}`;
      if (usedIds.has(id)) {
        let suffix = 2;
        while (usedIds.has(`${id}-${suffix}`)) suffix += 1;
        id = `${id}-${suffix}`;
      }
      usedIds.add(id);
      return {
        id,
        title: String(s.title || `Step ${idx + 1}`),
        status: (
          ["pending", "in_progress", "done", "skipped", "failed"].includes(String(s.status))
            ? String(s.status)
            : "pending"
        ) as PlanStep["status"],
      };
    });
}

function summarizeTaskSnapshotForTool(
  snap: Record<string, unknown>,
  maxFieldLen = 2000
): Record<string, unknown> {
  const out: Record<string, unknown> = { ...snap };
  const cap = Math.max(300, maxFieldLen);
  if (out.result && typeof out.result === "object") {
    const r = { ...(out.result as Record<string, unknown>) };
    if (typeof r.stdout === "string" && r.stdout.length > cap) {
      r.stdout = `... [trimmed] ...\n${r.stdout.slice(-cap)}`;
    }
    if (typeof r.stderr === "string" && r.stderr.length > Math.min(1500, cap)) {
      const errCap = Math.min(1500, cap);
      r.stderr = `... [trimmed] ...\n${r.stderr.slice(-errCap)}`;
    }
    if (typeof r.partialOutput === "string") r.partialOutput = taskExcerpt(r.partialOutput, cap);
    if (typeof r.finalOutput === "string" && r.finalOutput.length > cap) {
      r.finalOutput = `${r.finalOutput.slice(0, cap)}\n... [truncated]`;
    }
    if (r.result !== undefined) {
      const str = typeof r.result === "string" ? r.result : JSON.stringify(r.result);
      if (str.length > cap) {
        r.result = `${str.slice(0, cap)}... [truncated]`;
      }
    }
    out.result = r;
  }
  if (out.liveState && typeof out.liveState === "object") {
    const lv = { ...(out.liveState as Record<string, unknown>) };
    if (typeof lv.stdoutTail === "string" && lv.stdoutTail.length > Math.min(1000, cap)) {
      lv.stdoutTail = lv.stdoutTail.slice(-Math.min(1000, cap));
    }
    if (typeof lv.stderrTail === "string" && lv.stderrTail.length > Math.min(600, cap)) {
      lv.stderrTail = lv.stderrTail.slice(-Math.min(600, cap));
    }
    out.liveState = lv;
  }
  return out;
}

async function executeTrackedMcpToolCall(
  params: {
    server: string;
    tool: string;
    callArgs: Record<string, unknown>;
    background?: boolean;
    waitBudgetMs?: number;
    checkpointIntervalMs?: number;
  },
  ctx: ToolExecutionContext
): Promise<ToolExecutionOutput> {
  const mcpMgr = ctx.mcpManager;
  if (!mcpMgr) {
    return {
      ok: false,
      category: "mcp",
      summary: `MCP ${params.server}/${params.tool}`,
      output: "McpManager is not available in this runtime.",
    };
  }

  if (ctx.signal.aborted) {
    return {
      ok: false,
      category: "mcp",
      summary: `已取消 MCP ${params.server}/${params.tool}`,
      output: "Cancelled before MCP call started.",
    };
  }
  const waitBudgetMs = params.waitBudgetMs ?? DEFAULT_CHECKPOINT_INTERVAL_MS;
  const checkpointIntervalMs = params.checkpointIntervalMs ?? DEFAULT_CHECKPOINT_INTERVAL_MS;
  const taskId = `mcp-${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 6)}`;
  const callCtrl = new AbortController();
  const startedAt = Date.now();

  const handle = ctx.taskManager.registerTask({
    id: taskId,
    kind: "mcp",
    label: `${params.server}/${params.tool}`,
    callbackSessionId: ctx.session.id,
    autoCallback: true,
    checkpointIntervalMs,
    getLiveState: () => ({
      server: params.server,
      tool: params.tool,
      elapsedMs: Date.now() - startedAt,
    }),
    cancelFn: () => {
      callCtrl.abort();
      handle.complete("cancelled", { server: params.server, tool: params.tool }, "Cancelled by user or agent");
    },
  });

  void (async () => {
    try {
      const rpcResult = await mcpMgr.callTool({
        server: params.server,
        tool: params.tool,
        arguments: params.callArgs,
        timeoutMs: Math.max(waitBudgetMs, 60 * 60 * 1000),
        signal: callCtrl.signal,
      });
      handle.complete("completed", { server: params.server, tool: params.tool, result: rpcResult });
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err);
      handle.complete("failed", { server: params.server, tool: params.tool }, msg);
    }
  })();

  if (params.background) {
    return {
      ok: true,
      category: "mcp",
      summary: `后台调用 MCP ${params.server}/${params.tool}`,
      output: JSON.stringify(
        {
          taskId,
          status: "running",
          server: params.server,
          tool: params.tool,
          checkpointIntervalMs,
          hint: "Call `wait({ taskIds: [taskId] })` to attach/wait, or let 20-min checkpoint & completion callbacks wake this session.",
        },
        null,
        2
      ),
    };
  }

  const waitRes = await ctx.taskManager.waitForTasks({
    taskIds: [taskId],
    callbackSessionId: ctx.session.id,
    mode: "all",
    timeoutMs: waitBudgetMs,
    signal: ctx.signal,
  });

  if (waitRes.aborted) {
    ctx.taskManager.cancelTask(taskId);
    return {
      ok: false,
      category: "mcp",
      summary: `已中止 MCP ${params.server}/${params.tool}`,
      output: "Aborted by user stop signal.",
    };
  }

  const doneSnap = waitRes.completed[0];
  if (doneSnap) {
    if (doneSnap.status === "completed") {
      const rawRes = doneSnap.result?.result;
      const formatted =
        typeof rawRes === "string" ? rawRes : JSON.stringify(rawRes, null, 2);
      return {
        ok: true,
        category: "mcp",
        summary: `MCP ${params.server}/${params.tool}`,
        output: truncateText(formatted || "(empty result)", 16000),
      };
    }
    return {
      ok: false,
      category: "mcp",
      summary: `MCP ${params.server}/${params.tool} 失败`,
      output: doneSnap.error || "MCP call failed",
    };
  }

  const liveSnap = waitRes.stillRunning[0] || handle.snapshot();
  return {
    ok: true,
    category: "mcp",
    summary: waitRes.interjected || waitRes.interruptedByFailure ? "MCP 调用已转入后台" : `MCP ${params.server}/${params.tool} 仍在运行（巡检 ${taskId}）`,
    output: JSON.stringify(
      {
        status: waitRes.interjected || waitRes.interruptedByFailure ? "running" : "running_checkpoint",
        interjected: waitRes.interjected,
        interruptedByFailure: waitRes.interruptedByFailure,
        taskId,
        server: params.server,
        tool: params.tool,
        elapsedMs: liveSnap.durationMs,
        liveState: liveSnap.liveState,
        nextActions: [
          `Re-attach and keep waiting: call wait({ taskIds: ["${taskId}"] })`,
          `Cancel if hung: call mcp({ action: "cancel", taskId: "${taskId}" })`,
        ],
      },
      null,
      2
    ),
  };
}

export async function executeCoreTool(
  name: string,
  args: Record<string, unknown>,
  ctx: ToolExecutionContext
): Promise<ToolExecutionOutput> {
  try {
    const ensureCurrent = () => {
      ctx.signal.throwIfAborted();
      if (ctx.session.role === "primary" && ctx.session.pendingInterjections?.length) {
        throw new Error("Skipped because the user sent a new instruction.");
      }
    };
    ensureCurrent();
    // 1. Native MCP tool dispatch (`mcp__<server>__<tool>`)
    const nativeMcpRef: NativeMcpToolRef | null = ctx.mcpManager?.resolveNativeTool(name) ?? null;
    if (nativeMcpRef) {
      return await executeTrackedMcpToolCall(
        {
          server: nativeMcpRef.serverId,
          tool: nativeMcpRef.toolName,
          callArgs: args || {},
        },
        ctx
      );
    }

    switch (name) {
      case "browser": {
        const action = String(args.action || "").trim();
        const mapped = BROWSER_ACTION_MAP[action] || (action.startsWith("browser_") ? action : "");
        if (!mapped) {
          return {
            ok: false,
            category: "web",
            summary: `browser.${action || "unknown"}`,
            output: `Unknown browser action "${action}". Supported: ${Object.keys(BROWSER_ACTION_MAP).join(", ")}`,
          };
        }
        const toolArgs: Record<string, unknown> = { ...args };
        delete toolArgs.action;
        const parsedCookie = action === "set_cookie" ? parseObjectOrJsonString(args.cookie) : undefined;
        if (parsedCookie) {
          Object.assign(toolArgs, parsedCookie);
          delete toolArgs.cookie;
        }
        if (
          !toolArgs.tabId &&
          !toolArgs.mode &&
          (mapped === "browser_navigate" || mapped === "browser_new_tab")
        ) {
          toolArgs.mode = "headless";
        }

        const res = await ctx.browserEngine.executeTool(mapped, toolArgs, ctx.signal);
        const formatted = JSON.stringify(
          res.ok ? res.data : { error: res.error },
          (k, v) =>
            k === "dataUrl" && typeof v === "string"
              ? `${v.slice(0, 64)}... (${v.length} chars)`
              : v,
          2
        );
        return {
          ok: res.ok,
          category: "web",
          summary: `browser.${action}${args.url ? ` ${String(args.url).slice(0, 48)}` : ""}`,
          output: truncateText(formatted, 10000),
        };
      }

      case "fs": {
        const action = String(args.action || "");
        const rel = typeof args.path === "string" ? args.path : "";
        if (action === "list") {
          const entries = await listWorkspaceDir(ctx.workspacePath, rel || null, Boolean(ctx.fullAccess));
          const lines = entries.map((e) => `${e.isDir ? "[dir]" : "[file]"} ${e.path}`);
          return {
            ok: true,
            category: "file",
            summary: `列出目录 ${rel || "/"}`,
            output: truncateText(lines.join("\n") || "(empty directory)"),
          };
        }

        if (action === "search") {
          const q = String(args.query || "");
          const wsCanon = await fsp.realpath(ctx.workspacePath);
          const searchRoot = rel
            ? await resolveSafeCwd(ctx.workspacePath, rel, Boolean(ctx.fullAccess))
            : wsCanon;
          const hits = await searchWorkspaceFiles(searchRoot, q, 40);
          const wsPrefix = wsCanon.endsWith(path.sep) ? wsCanon : wsCanon + path.sep;
          const rebased = hits.map((h) => {
            const absHit = path.resolve(searchRoot, h.path);
            if (absHit === wsCanon || absHit.startsWith(wsPrefix)) {
              return path.relative(wsCanon, absHit).split(path.sep).join("/");
            }
            return absHit;
          });
          return {
            ok: true,
            category: "search",
            summary: `检索文件 "${q}"`,
            output: rebased.join("\n") || "(no matching files)",
          };
        }

        if (action === "read") {
          const file = await readWorkspaceFile(ctx.workspacePath, rel, Boolean(ctx.fullAccess));
          if (file.isBinary) {
            return {
              ok: true,
              category: "file",
              summary: `读取文件 ${rel}`,
              output: `Binary file (${file.size} bytes)`,
            };
          }
          const lines = file.content.split("\n");
          const start = Math.max(1, Number(args.startLine) || 1);
          const end = Math.min(lines.length, Number(args.endLine) || lines.length);
          if (start > lines.length) {
            return {
              ok: true,
              category: "file",
              summary: `读取 ${rel} (${start}-${end})`,
              output: `Requested startLine ${start} exceeds loaded line count (${lines.length} lines${file.truncated ? `, file truncated at preview limit from ${file.size} bytes` : ""}).`,
            };
          }
          const numbered = lines
            .slice(start - 1, end)
            .map((line, i) => `${start + i}: ${line}`)
            .join("\n");
          const truncNotice = file.truncated
            ? `\n... [file truncated at preview byte limit; total file size: ${file.size} bytes]`
            : "";
          return {
            ok: true,
            category: "file",
            summary: `读取 ${rel} (${start}-${end})`,
            output: truncateText(`${numbered}${truncNotice}`, 12000),
          };
        }

        if (action === "write") {
          const full = await resolveSafeWritePath(ctx.workspacePath, rel, Boolean(ctx.fullAccess));
          const content = String(args.content ?? "");
          if (!ctx.autoApprove) {
            const decision = await ctx.requestApproval({
              title: `写入文件 ${rel}`,
              description: `允许 Agent 写入或覆盖文件 ${rel}（${content.length} 字符）？`,
              command: `write ${rel}`,
              risk: "medium",
            });
            if (decision !== "approved") {
              return { ok: false, category: "edit", summary: `写入 ${rel}`, output: "Rejected by user" };
            }
          }
          if (ctx.signal.aborted || ctx.session.pendingInterjections?.length) {
            return { ok: false, category: "edit", summary: `写入 ${rel}`, output: "Cancelled" };
          }
          let before = "";
          try {
            before = await fsp.readFile(full, "utf8");
          } catch {
            // New file
          }
          ensureCurrent();
          await fsp.mkdir(path.dirname(full), { recursive: true });
          ensureCurrent();
          await fsp.writeFile(full, content, "utf8");
          return {
            ok: true,
            category: "edit",
            summary: `写入文件 ${rel}`,
            output: `Wrote ${content.length} chars to ${rel}`,
            diff: makeSimpleDiff(rel, before, content),
          };
        }

        if (action === "edit") {
          const full = await resolveSafeWritePath(ctx.workspacePath, rel, Boolean(ctx.fullAccess));
          const target = String(args.target ?? "");
          const replacement = String(args.replacement ?? "");
          if (!target) throw new Error("target is required for fs.edit");

          // Read and verify target snippet match BEFORE requesting user approval;
          // support CRLF-tolerant matching while preserving the file's original line endings.
          const before = await fsp.readFile(full, "utf8");
          const usesCrlf = before.includes("\r\n");
          let matchedTarget = target;
          let matchedReplacement = replacement;
          if (!before.includes(matchedTarget)) {
            const targetCrlf = target.replace(/\r?\n/g, "\r\n");
            if (usesCrlf && before.includes(targetCrlf)) {
              matchedTarget = targetCrlf;
              matchedReplacement = replacement.replace(/\r?\n/g, "\r\n");
            } else {
              return {
                ok: false,
                category: "edit",
                summary: `编辑文件 ${rel}`,
                output: `Target snippet not found in ${rel}`,
              };
            }
          }

          if (!ctx.autoApprove) {
            const decision = await ctx.requestApproval({
              title: `编辑文件 ${rel}`,
              description: `允许 Agent 修改文件 ${rel}？`,
              command: `edit ${rel}`,
              risk: "medium",
            });
            if (decision !== "approved") {
              return { ok: false, category: "edit", summary: `编辑 ${rel}`, output: "Rejected by user" };
            }
          }
          if (ctx.signal.aborted || ctx.session.pendingInterjections?.length) {
            return { ok: false, category: "edit", summary: `编辑 ${rel}`, output: "Cancelled" };
          }
          // Use replacer function so `$&`, `$$`, `` $` ``, `$'` in replacement are NEVER interpreted specially!
          const after = before.replace(matchedTarget, () => matchedReplacement);
          await fsp.writeFile(full, after, "utf8");
          return {
            ok: true,
            category: "edit",
            summary: `编辑文件 ${rel}`,
            output: `Updated ${rel}`,
            diff: makeSimpleDiff(rel, matchedTarget, matchedReplacement),
          };
        }

        if (action === "mkdir") {
          const full = await resolveSafeWritePath(ctx.workspacePath, rel, Boolean(ctx.fullAccess));
          ensureCurrent();
          await fsp.mkdir(full, { recursive: true });
          return {
            ok: true,
            category: "file",
            summary: `创建目录 ${rel}`,
            output: `Created directory ${rel}`,
          };
        }

        if (action === "delete") {
          const full = await resolveSafeWritePath(ctx.workspacePath, rel, Boolean(ctx.fullAccess));
          const rootCanon = await fsp.realpath(ctx.workspacePath);
          const fsRoot = path.parse(full).root;
          const homeDir = path.resolve(os.homedir());
          if (full === rootCanon || full === fsRoot || full === homeDir) {
            return {
              ok: false,
              category: "edit",
              summary: `拒绝删除 ${rel}`,
              output: `Refusing to delete protected root directory: ${full}`,
            };
          }
          if (!ctx.autoApprove) {
            const decision = await ctx.requestApproval({
              title: `删除路径 ${rel}`,
              description: "删除文件/目录不可逆，请确认是否继续。",
              command: `rm -rf ${rel}`,
              risk: "high",
            });
            if (decision !== "approved") {
              return { ok: false, category: "edit", summary: `删除 ${rel}`, output: "Rejected by user" };
            }
          }
          if (ctx.signal.aborted || ctx.session.pendingInterjections?.length) {
            return { ok: false, category: "edit", summary: `删除 ${rel}`, output: "Cancelled" };
          }
          await fsp.rm(full, { recursive: true, force: true });
          return { ok: true, category: "edit", summary: `删除 ${rel}`, output: `Deleted ${rel}` };
        }

        return { ok: false, category: "file", summary: `fs.${action}`, output: `Unsupported fs action: ${action}` };
      }

      case "computer": {
        const action = String(args.action || "");
        const isMac = process.platform === "darwin";

        if (action === "info") {
          return {
            ok: true,
            category: "terminal",
            summary: "读取本机系统信息",
            output: JSON.stringify(
              {
                platform: process.platform,
                arch: process.arch,
                release: os.release(),
                hostname: os.hostname(),
                cpus: os.cpus().length,
                freeMemMB: Math.round(os.freemem() / (1024 * 1024)),
                totalMemMB: Math.round(os.totalmem() / (1024 * 1024)),
              },
              null,
              2
            ),
          };
        }

        if (isMac && !ctx.autoApprove) {
          const zh = ctx.session.lastRunConfig?.locale !== "en-US";
          const desktopOperations: Record<string, [string, string]> = {
            clipboard_read: ["读取剪贴板并将文本发送给模型", "Read clipboard text and share it with the model"],
            clipboard_write: ["替换剪贴板内容", "Replace clipboard contents"],
            active_app: ["读取前台应用名称", "Read the frontmost app name"],
            notify: ["发送系统通知", "Display a notification"],
            screenshot: ["截取桌面屏幕", "Capture the desktop"],
          };
          if (Object.hasOwn(desktopOperations, action)) {
            const summary = desktopOperations[action][zh ? 0 : 1];
            const decision = await ctx.requestApproval({
              title: summary,
              description: zh ? "此操作会访问当前项目之外的系统功能。是否允许？"
                : "This action accesses your desktop outside the project. Allow it?",
              command: action === "clipboard_write" || action === "notify"
                ? String(args.text ?? "").slice(0, 240) : undefined,
              risk: action === "screenshot" || action === "clipboard_read" ? "high" : "medium",
            });
            if (decision !== "approved") {
              return { ok: false, category: "terminal", summary, output: "Rejected by user" };
            }
            ensureCurrent();
          }
        }

        if (action === "clipboard_read" && isMac) {
          const { stdout } = await execFileAsync("pbpaste", [], {
            timeout: 5000,
            signal: ctx.signal,
          });
          return { ok: true, category: "terminal", summary: "读取剪贴板", output: truncateText(stdout, 4000) };
        }

        if (action === "clipboard_write" && isMac) {
          const text = String(args.text ?? "");
          await new Promise<void>((resolve, reject) => {
            const p = spawn("pbcopy");
            const timer = setTimeout(() => {
              try {
                p.kill("SIGKILL");
              } catch {
                // ignore
              }
              reject(new Error("pbcopy timed out"));
            }, 5000);
            timer.unref?.();
            const onAbort = () => {
              clearTimeout(timer);
              try {
                p.kill("SIGKILL");
              } catch {
                // ignore
              }
              reject(new Error("Aborted"));
            };
            ctx.signal.addEventListener("abort", onAbort, { once: true });
            const cleanup = () => {
              clearTimeout(timer);
              ctx.signal.removeEventListener("abort", onAbort);
            };
            p.on("error", (err) => {
              cleanup();
              reject(err);
            });
            p.on("close", (code) => {
              cleanup();
              if (code === 0) resolve();
              else reject(new Error(`pbcopy exited with code ${code}`));
            });
            p.stdin.on("error", () => {
              // ignore EPIPE
            });
            p.stdin.end(text);
          });
          return { ok: true, category: "terminal", summary: "写入剪贴板", output: `Copied ${text.length} chars` };
        }

        if (action === "active_app" && isMac) {
          const { stdout } = await execFileAsync(
            "osascript",
            [
              "-e",
              'tell application "System Events" to get name of first application process whose frontmost is true',
            ],
            { timeout: 10_000, signal: ctx.signal }
          );
          return { ok: true, category: "terminal", summary: "获取前台应用", output: stdout.trim() };
        }

        if (action === "notify" && isMac) {
          const text = String(args.text ?? "");
          const title = String(args.target || "Zero");
          await execFileAsync(
            "osascript",
            [
              "-e",
              "on run argv\ndisplay notification (item 1 of argv) with title (item 2 of argv)\nend run",
              "--",
              text,
              title,
            ],
            { timeout: 10_000, signal: ctx.signal }
          );
          return { ok: true, category: "terminal", summary: "发送系统通知", output: "Notification sent" };
        }

        if (action === "open_app" && isMac) {
          const target = String(args.target || "").trim();
          if (!target) throw new Error("target app name is required");
          if (!ctx.autoApprove) {
            const decision = await ctx.requestApproval({
              title: `打开应用：${target}`,
              description: "允许 Agent 打开本机应用程序？",
              command: `open -a "${target}"`,
              risk: "medium",
            });
            if (decision !== "approved") {
              return { ok: false, category: "terminal", summary: `打开 ${target}`, output: "Rejected by user" };
            }
          }
          ensureCurrent();
          await execFileAsync("open", ["-a", target], { timeout: 10_000, signal: ctx.signal });
          return { ok: true, category: "terminal", summary: `打开应用 ${target}`, output: `Opened ${target}` };
        }

        if (action === "screenshot" && isMac) {
          const outPath = path.join(os.tmpdir(), `zero-screen-${Date.now()}.png`);
          await execFileAsync("screencapture", ["-x", outPath], {
            timeout: 10_000,
            signal: ctx.signal,
          });
          const stat = await fsp.stat(outPath);
          return {
            ok: true,
            category: "terminal",
            summary: "截取桌面屏幕",
            output: JSON.stringify({ path: outPath, bytes: stat.size }),
          };
        }

        if (action === "keystroke" && isMac) {
          const text = String(args.text ?? "");
          if (!ctx.autoApprove) {
            const decision = await ctx.requestApproval({
              title: "模拟桌面按键输入",
              description: "该操作将向当前前台应用发送键盘按键。",
              command: `keystroke "${text.slice(0, 80)}"`,
              risk: "high",
            });
            if (decision !== "approved") {
              return { ok: false, category: "terminal", summary: "模拟按键", output: "Rejected by user" };
            }
          }
          ensureCurrent();
          await execFileAsync(
            "osascript",
            [
              "-e",
              'on run argv\ntell application "System Events" to keystroke (item 1 of argv)\nend run',
              "--",
              text,
            ],
            { timeout: 10_000, signal: ctx.signal }
          );
          return { ok: true, category: "terminal", summary: "模拟按键输入", output: `Sent keystroke (${text.length} chars)` };
        }

        return {
          ok: false,
          category: "terminal",
          summary: `computer.${action}`,
          output: `Unsupported computer action "${action}" on ${process.platform}`,
        };
      }

      case "skill": {
        const action = String(args.action || "");
        if (action === "list") {
          const domain = typeof args.domain === "string" ? args.domain : undefined;
          const items = ctx.skillStore.listSummaries(domain);
          return {
            ok: true,
            category: "mcp",
            summary: domain ? `列举领域 ${domain} 的 Skill` : "列举 Skill 摘要",
            output: truncateText(
              JSON.stringify(
                {
                  total: ctx.skillStore.count(),
                  domains: ctx.skillStore.listDomains(),
                  skills: items,
                },
                null,
                2
              ),
              12000
            ),
          };
        }

        if (action === "read") {
          const id = String(args.id || "");
          const skill = ctx.skillStore.getSkill(id);
          if (!skill) {
            return { ok: false, category: "mcp", summary: `读取 Skill ${id}`, output: `Skill "${id}" not found` };
          }
          return {
            ok: true,
            category: "mcp",
            summary: `加载 Skill 第三层正文：${skill.id}`,
            output: truncateText(JSON.stringify(skill, null, 2), 16000),
          };
        }

        if (action === "begin_create") {
          ctx.session.skillAuthoringActive = true;
          ctx.sessionStore.update(ctx.session);
          return {
            ok: true,
            category: "mcp",
            summary: "触发 Skill 创建流程（已加载三层总结规范）",
            output:
              "Skill authoring protocol is now active in this session context. Summarize into Layer 1 (domain), Layer 2 (ultra-short summary), and Layer 3 (full content), then call `skill(action=\"save\", ...)`.",
          };
        }

        if (action === "save") {
          const saved = ctx.skillStore.saveSkill({
            id: typeof args.id === "string" ? args.id : undefined,
            domain: String(args.domain || "general"),
            summary: String(args.summary || ""),
            content: String(args.content || ""),
          });
          ctx.session.skillAuthoringActive = false;
          ctx.sessionStore.update(ctx.session);
          ctx.onSkillsChanged();
          return {
            ok: true,
            category: "mcp",
            summary: `保存 Skill：${saved.id} [${saved.domain}]`,
            output: JSON.stringify(
              {
                saved: {
                  id: saved.id,
                  domain: saved.domain,
                  summary: saved.summary,
                  contentLength: saved.content.length,
                },
                totalSkills: ctx.skillStore.count(),
              },
              null,
              2
            ),
          };
        }

        if (action === "delete") {
          const id = String(args.id || "");
          const deleted = ctx.skillStore.deleteSkill(id);
          if (deleted) ctx.onSkillsChanged();
          return {
            ok: deleted,
            category: "mcp",
            summary: `删除 Skill：${id}`,
            output: deleted ? `Deleted skill "${id}"` : `Skill "${id}" not found`,
          };
        }

        return { ok: false, category: "mcp", summary: `skill.${action}`, output: `Unsupported skill action: ${action}` };
      }

      case "exec": {
        const execAction = String(args.action || "run");
        if (execAction === "status") {
          const tid = String(args.taskId || "").trim();
          if (tid) {
            const snap = ctx.taskManager.getTask(tid);
            if (!snap || snap.callbackSessionId !== ctx.session.id || snap.kind !== "command") {
              return {
                ok: false,
                category: "terminal",
                summary: `查看命令任务 ${tid}`,
                output: `Command task "${tid}" not found in this session`,
              };
            }
            return {
              ok: true,
              category: "terminal",
              summary: `查看命令任务 ${tid}`,
              output: truncateText(
                JSON.stringify(summarizeTaskSnapshotForTool(snap as unknown as Record<string, unknown>), null, 2),
                12000
              ),
            };
          }
          const snaps = ctx.taskManager
            .listTasks(ctx.session.id, "command")
            .slice(0, 20)
            .map((s) => summarizeTaskSnapshotForTool(s as unknown as Record<string, unknown>));
          return {
            ok: true,
            category: "terminal",
            summary: "查看后台命令列表",
            output: truncateText(JSON.stringify(snaps, null, 2), 12000),
          };
        }
        if (execAction === "kill") {
          const tid = String(args.taskId || "").trim();
          const snap = tid ? ctx.taskManager.getTask(tid) : null;
          if (!snap || snap.callbackSessionId !== ctx.session.id || snap.kind !== "command") {
            return {
              ok: false,
              category: "terminal",
              summary: `终止后台命令 ${tid}`,
              output: `Command task "${tid}" not found in this session`,
            };
          }
          const ok = ctx.taskManager.cancelTask(tid);
          return {
            ok,
            category: "terminal",
            summary: `终止后台命令 ${tid}`,
            output: ok ? `Cancelled command task ${tid}` : `Task ${tid} not running`,
          };
        }

        const command = String(args.command || "").trim();
        if (!command) throw new Error("command is required");
        const cwd = await resolveSafeCwd(
          ctx.workspacePath,
          typeof args.cwd === "string" ? args.cwd : undefined,
          Boolean(ctx.fullAccess)
        );
        const execEnv = buildExecEnv();
        const shellOpt = resolveShellOption();
        const waitBudgetMs =
          typeof args.timeoutMs === "number" && Number.isFinite(args.timeoutMs)
            ? Math.min(60 * 60 * 1000, Math.max(200, args.timeoutMs))
            : DEFAULT_CHECKPOINT_INTERVAL_MS;
        const checkpointIntervalMs =
          typeof args.checkpointMs === "number" && Number.isFinite(args.checkpointMs)
            ? Math.max(0, Math.min(60 * 60 * 1000, args.checkpointMs))
            : DEFAULT_CHECKPOINT_INTERVAL_MS;
        const killOnTimeout = Boolean(args.killOnTimeout);
        const background = Boolean(args.background);
        const autoCallback = args.autoCallback !== false;

        if (!ctx.autoApprove) {
          const decision = await ctx.requestApproval({
            title: background ? "启动后台终端命令" : "执行终端命令",
            description: `在目录 ${cwd} 中执行以下命令：`,
            command,
            risk: /\b(rm|sudo|mv|chmod|dd|kill)\b/.test(command) ? "high" : "medium",
          });
          if (decision !== "approved") {
            return { ok: false, category: "terminal", summary: `执行 ${command.slice(0, 42)}`, output: "Rejected by user" };
          }
        }

        if (ctx.signal.aborted || ctx.session.pendingInterjections?.length) {
          return {
            ok: false,
            category: "terminal",
            summary: `已取消 ${command.slice(0, 40)}`,
            output: "Cancelled before command started.",
          };
        }

        // Unified tracked process execution (process-group isolated + stdio ignore on stdin + 20-min watchdog)
        const taskId = `cmd-${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 6)}`;
        let child: ReturnType<typeof spawn>;
        try {
          child = spawn(command, {
            cwd,
            shell: shellOpt,
            env: execEnv,
            detached: process.platform !== "win32",
            stdio: ["ignore", "pipe", "pipe"],
          });
        } catch (err) {
          const msg = err instanceof Error ? err.message : String(err);
          return {
            ok: false,
            category: "terminal",
            summary: `启动命令失败 ${command.slice(0, 40)}`,
            output: `SPAWN ERROR: ${msg}`,
          };
        }

        const startedAt = Date.now();
        let lastOutputAt = startedAt;
        const stdoutDecoder = new StringDecoder("utf8");
        const stderrDecoder = new StringDecoder("utf8");
        let stdout = "";
        let stderr = "";
        let killed = false;
        let finished = false;
        let outputDeltaActive = !background;
        let exitGraceTimer: ReturnType<typeof setTimeout> | undefined;

        const handle = ctx.taskManager.registerTask({
          id: taskId,
          kind: "command",
          label: command.slice(0, 64),
          callbackSessionId: ctx.session.id,
          autoCallback,
          checkpointIntervalMs,
          getLiveState: () => {
            const now = Date.now();
            return {
              pid: child.pid ?? null,
              command,
              cwd,
              elapsedMs: now - startedAt,
              idleMs: now - lastOutputAt,
              stdoutTail: stdout.slice(-4000),
              stderrTail: stderr.slice(-4000),
            };
          },
          cancelFn: () => {
            killed = true;
            outputDeltaActive = false;
            killProcessTree(child);
            if (!finished) {
              finished = true;
              if (exitGraceTimer) clearTimeout(exitGraceTimer);
              stdout = appendRollingBuffer(stdout, stdoutDecoder.end());
              stderr = appendRollingBuffer(stderr, stderrDecoder.end());
              child.stdout?.removeAllListeners("data");
              child.stderr?.removeAllListeners("data");
              handle.complete(
                "cancelled",
                { command, cwd, pid: child.pid ?? null, exitCode: -1, stdout, stderr },
                "Cancelled by user or agent"
              );
            }
          },
        });

        const finalize = (code: number | null, spawnError?: string) => {
          if (finished) return;
          finished = true;
          outputDeltaActive = false;
          if (exitGraceTimer) {
            clearTimeout(exitGraceTimer);
            exitGraceTimer = undefined;
          }
          stdout = appendRollingBuffer(stdout, stdoutDecoder.end());
          stderr = appendRollingBuffer(stderr, stderrDecoder.end());
          child.stdout?.removeAllListeners("data");
          child.stderr?.removeAllListeners("data");
          const ok = code === 0 && !killed && !spawnError;
          handle.complete(
            killed ? "cancelled" : ok ? "completed" : "failed",
            {
              command,
              cwd,
              pid: child.pid ?? null,
              exitCode: code ?? -1,
              stdout,
              stderr: spawnError ? (stderr ? `${stderr}\n${spawnError}` : spawnError) : stderr,
              spawnError,
            },
            ok ? undefined : spawnError || (killed ? "Cancelled" : `Exit code ${code ?? -1}`)
          );
        };

        let lastLiveEmit = 0;
        const emitLiveTail = () => {
          if (!outputDeltaActive || !ctx.onOutputDelta) return;
          const now = Date.now();
          if (now - lastLiveEmit < 350) return;
          lastLiveEmit = now;
          const preview = [
            stdout ? stdout.slice(-4000) : "",
            stderr ? `--- stderr ---\n${stderr.slice(-2000)}` : "",
          ]
            .filter(Boolean)
            .join("\n");
          if (preview) ctx.onOutputDelta(preview);
        };

        child.stdout?.on("data", (chunk: Buffer) => {
          lastOutputAt = Date.now();
          stdout = appendRollingBuffer(stdout, stdoutDecoder.write(chunk));
          emitLiveTail();
        });
        child.stderr?.on("data", (chunk: Buffer) => {
          lastOutputAt = Date.now();
          stderr = appendRollingBuffer(stderr, stderrDecoder.write(chunk));
          emitLiveTail();
        });
        child.on("error", (err) => {
          finalize(-1, err.message);
        });
        // Guard against grandchildren keeping stdout/stderr FDs open after shell exits
        child.on("exit", (code) => {
          if (finished) return;
          exitGraceTimer = setTimeout(() => {
            finalize(code);
          }, 500);
          exitGraceTimer.unref?.();
        });
        child.on("close", (code) => {
          finalize(code);
        });

        // Background mode: immediately return taskId; watchdog fires every 20 min + completion callback
        if (background) {
          return {
            ok: true,
            category: "terminal",
            summary: `后台启动命令 ${command.slice(0, 42)}`,
            output: JSON.stringify(
              {
                taskId,
                pid: child.pid ?? null,
                status: "running",
                callbackSessionId: ctx.session.id,
                autoCallback,
                checkpointIntervalMs,
                hint:
                  'Call `wait({ taskIds: [taskId] })` to attach/block (20-min window), `exec({ action: "status", taskId })` to inspect live output, or finish turn to receive 20-min checkpoint & completion callbacks in this session.',
              },
              null,
              2
            ),
          };
        }

        // Foreground mode: block via TaskManager up to `waitBudgetMs` (default 20 min)
        let waitRes;
        try {
          waitRes = await ctx.taskManager.waitForTasks({
            taskIds: [taskId],
            callbackSessionId: ctx.session.id,
            mode: "all",
            timeoutMs: waitBudgetMs,
            signal: ctx.signal,
          });
        } finally {
          // Stop pushing live deltas to this foreground tool card once it settles or yields to background
          outputDeltaActive = false;
        }

        if (waitRes.aborted) {
          ctx.taskManager.cancelTask(taskId);
          return {
            ok: false,
            category: "terminal",
            summary: `已中止命令 ${command.slice(0, 44)}`,
            output: "Aborted by user stop signal.",
          };
        }

        const doneSnap = waitRes.completed[0];
        if (doneSnap) {
          const r = (doneSnap.result || {}) as {
            exitCode?: number;
            stdout?: string;
            stderr?: string;
            spawnError?: string;
          };
          // Independently cap stdout (8KB tail) and stderr (4KB tail) so noisy stdout NEVER hides stderr errors!
          const stdoutPart = r.stdout
            ? r.stdout.length > 8000
              ? `--- stdout (tail 8000/${r.stdout.length} chars) ---\n${r.stdout.slice(-8000)}`
              : `--- stdout ---\n${r.stdout}`
            : "";
          const stderrPart = r.stderr
            ? r.stderr.length > 4000
              ? `--- stderr (tail 4000/${r.stderr.length} chars) ---\n${r.stderr.slice(-4000)}`
              : `--- stderr ---\n${r.stderr}`
            : "";
          const combined = [
            doneSnap.status === "cancelled"
              ? "Cancelled. Do not restart this command unless the user asks."
              : `exitCode: ${r.exitCode ?? -1}${r.spawnError ? ` (SPAWN ERROR: ${r.spawnError})` : ""}`,
            stdoutPart,
            stderrPart,
          ]
            .filter(Boolean)
            .join("\n");

          return {
            ok: doneSnap.status === "completed",
            category: "terminal",
            summary: `执行命令 ${command.slice(0, 48)}`,
            output: truncateText(combined, 13000),
          };
        }

        // Still running at checkpoint (default 20 min): keep alive unless `killOnTimeout` was requested!
        if (killOnTimeout && waitRes.timedOut) {
          ctx.taskManager.cancelTask(taskId);
          return {
            ok: false,
            category: "terminal",
            summary: `命令超时已终止 ${command.slice(0, 42)}`,
            output: truncateText(
              `TIMED OUT after ${waitBudgetMs}ms (killed).\n--- stdoutTail ---\n${stdout.slice(-4000)}\n--- stderrTail ---\n${stderr.slice(-4000)}`,
              12000
            ),
          };
        }

        const liveSnap = waitRes.stillRunning[0] || handle.snapshot();
        return {
          ok: true,
          category: "terminal",
          summary: waitRes.interjected || waitRes.interruptedByFailure ? "命令已转入后台" : `命令仍在运行（已触发巡检 ${taskId}）`,
          output: truncateText(
            JSON.stringify(
              {
                status: waitRes.interjected || waitRes.interruptedByFailure ? "running" : "running_checkpoint",
                interjected: waitRes.interjected,
                interruptedByFailure: waitRes.interruptedByFailure,
                taskId,
                pid: child.pid ?? null,
                elapsedMs: liveSnap.durationMs,
                checkpointIntervalMs,
                liveState: liveSnap.liveState,
                nextActions: [
                  `Re-attach and keep waiting: call wait({ taskIds: ["${taskId}"] })`,
                  `Keep running in background (auto 20-min checkpoint + completion callback to this session): no kill needed`,
                  `Terminate if stuck/deadlocked: call exec({ action: "kill", taskId: "${taskId}" })`,
                ],
              },
              null,
              2
            ),
            12000
          ),
        };
      }

      case "session": {
        const action = String(args.action || "");
        if (action === "list") {
          const limit = Number(args.limit) || 20;
          return {
            ok: true,
            category: "search",
            summary: "查看会话列表",
            output: truncateText(JSON.stringify(ctx.sessionStore.listSessions(limit), null, 2), 12000),
          };
        }
        if (action === "read") {
          const targetId = String(args.sessionId || "");
          const data = ctx.sessionStore.readSession(targetId, Number(args.limit) || 12);
          if (!data) {
            return {
              ok: false,
              category: "search",
              summary: `查看会话 ${targetId}`,
              output: `Session "${targetId}" not found`,
            };
          }
          return {
            ok: true,
            category: "search",
            summary: `读取会话：${data.title}`,
            output: truncateText(JSON.stringify(data, null, 2), 10000),
          };
        }
        if (action === "search") {
          const q = String(args.query || "");
          const hits = ctx.sessionStore.searchSessions(q, Number(args.limit) || 15);
          return {
            ok: true,
            category: "search",
            summary: `跨会话检索 "${q}"`,
            output: truncateText(JSON.stringify(hits, null, 2), 12000),
          };
        }
        return { ok: false, category: "search", summary: `session.${action}`, output: `Unsupported session action: ${action}` };
      }

      case "artifact": {
        if (args.action !== "write") throw new Error("artifact requires action=write.");
        if (typeof args.title !== "string" || !args.title.trim()) {
          throw new Error("artifact.write requires a non-empty title.");
        }
        if (typeof args.content !== "string" || !args.content.trim()) {
          throw new Error("artifact.write requires non-empty content.");
        }
        if (Buffer.byteLength(args.content) > MAX_ARTIFACT_BYTES) {
          throw new Error("Document exceeds 512 KiB. Split it into smaller artifacts.");
        }
        const kind = ARTIFACT_KINDS.find((k) => k === (args.kind ?? "report"));
        if (!kind) throw new Error(`Invalid artifact kind. Choose from ${ARTIFACT_KINDS.join(", ")}.`);
        if (args.summary !== undefined && typeof args.summary !== "string") {
          throw new Error("artifact summary must be a string.");
        }
        if (args.id !== undefined && (typeof args.id !== "string" || !args.id.trim())) {
          throw new Error("Use a non-empty artifact id or omit id to create a document.");
        }

        // The renderer keeps one document map for all sessions, including subagents.
        // A caller can reuse either a local id or the fully scoped id from a prior write.
        const prefix = `artifact:${encodeURIComponent(ctx.session.id)}:`;
        const key = args.id?.trim() ?? randomUUID();
        const id = key.startsWith(prefix) ? key : prefix + key;
        const title = args.title.trim();
        const summary = args.summary?.trim() ?? "";
        if ([id, title, summary].some((value) => value.length > MAX_ARTIFACT_METADATA)) {
          throw new Error("Shorten the artifact id, title or summary. Put the document body in content.");
        }
        return {
          ok: true,
          category: "file",
          summary: `artifact.write ${title}`,
          output: JSON.stringify({ id, title, kind }),
          artifact: { id, title, kind, summary, content: args.content },
        };
      }

      case "plan": {
        // Supports full replacement (`set`) AND surgical runtime adjustment (`update` / `add` / `remove` / `clear`)
        const action = String(args.action || (Array.isArray(args.steps) ? "set" : "update"));
        let steps = [...ctx.session.currentPlan];

        const nextUniqueStepId = (existing: PlanStep[]): string => {
          const used = new Set(existing.map((s) => s.id));
          let maxNum = 0;
          for (const s of existing) {
            const m = s.id.match(/^s-(\d+)$/);
            if (m) maxNum = Math.max(maxNum, Number(m[1]));
          }
          let n = Math.max(maxNum + 1, existing.length + 1);
          while (used.has(`s-${n}`)) n += 1;
          return `s-${n}`;
        };

        const findStepIndex = (rawId: string): number => {
          const exact = steps.findIndex((s) => s.id === rawId);
          if (exact !== -1) return exact;
          if (/^\d+$/.test(rawId)) {
            const prefixed = steps.findIndex((s) => s.id === `s-${rawId}`);
            if (prefixed !== -1) return prefixed;
          }
          return steps.findIndex((s) => s.title.toLowerCase() === rawId.toLowerCase());
        };

        let missingBatchIds: string[] = [];
        if (action === "set") {
          steps = normalizeSteps(args.steps);
        } else if (action === "clear") {
          steps = [];
        } else if (action === "update") {
          const validStatuses = new Set(["pending", "in_progress", "done", "skipped", "failed"]);
          const applyOne = (item: { stepId?: unknown; id?: unknown; status?: unknown; title?: unknown }) => {
            const sid = String(item.stepId ?? item.id ?? "").trim();
            if (!sid) return { ok: false, sid };
            const idx = findStepIndex(sid);
            if (idx === -1) return { ok: false, sid };
            const validStatus =
              item.status && validStatuses.has(String(item.status))
                ? (String(item.status) as PlanStep["status"])
                : steps[idx].status;
            steps[idx] = {
              ...steps[idx],
              title:
                typeof item.title === "string" && item.title.trim()
                  ? item.title.trim()
                  : steps[idx].title,
              status: validStatus,
            };
            return { ok: true, sid: steps[idx].id };
          };

          if (Array.isArray(args.updates) && args.updates.length > 0) {
            const missing: string[] = [];
            for (const rawItem of args.updates) {
              if (!rawItem || typeof rawItem !== "object") continue;
              const r = applyOne(rawItem as Record<string, unknown>);
              if (!r.ok && r.sid) missing.push(r.sid);
            }
            missingBatchIds = missing;
            if (missing.length > 0 && missing.length === args.updates.length) {
              return {
                ok: false,
                category: "mcp",
                summary: `批量更新步骤失败`,
                output: `Step IDs not found in current plan: ${missing.join(", ")}`,
              };
            }
          } else {
            const r = applyOne(args);
            if (!r.ok) {
              return {
                ok: false,
                category: "mcp",
                summary: `更新步骤 ${r.sid}`,
                output: `Step "${r.sid}" not found in current plan`,
              };
            }
          }
        } else if (action === "add") {
          const title = String(args.title || "").trim();
          if (!title) throw new Error("title is required for plan.add");
          const requestedId =
            typeof args.stepId === "string" && args.stepId.trim() ? args.stepId.trim() : "";
          const stepId =
            requestedId && !steps.some((s) => s.id === requestedId)
              ? requestedId
              : nextUniqueStepId(steps);
          const newStep: PlanStep = {
            id: stepId,
            title,
            status: (
              args.status && ["pending", "in_progress", "done", "skipped", "failed"].includes(String(args.status))
                ? String(args.status)
                : "pending"
            ) as PlanStep["status"],
          };
          const afterId = typeof args.afterStepId === "string" ? args.afterStepId : "";
          const afterIdx = afterId ? findStepIndex(afterId) : -1;
          if (afterIdx >= 0) {
            steps.splice(afterIdx + 1, 0, newStep);
          } else {
            steps.push(newStep);
          }
        } else if (action === "remove") {
          const sid = String(args.stepId || "").trim();
          const idx = findStepIndex(sid);
          if (idx === -1) {
            return {
              ok: false,
              category: "mcp",
              summary: `移除步骤 ${sid}`,
              output: `Step "${sid}" not found in current plan`,
            };
          }
          steps.splice(idx, 1);
        } else {
          return { ok: false, category: "mcp", summary: `plan.${action}`, output: `Unsupported plan action: ${action}` };
        }

        ctx.session.currentPlan = steps;
        ctx.sessionStore.setPlan(ctx.session.id, steps);
        ctx.onPlanUpdated(steps);
        const completedCount = steps.filter((s) => s.status === "done").length;
        const skippedCount = steps.filter((s) => s.status === "skipped").length;
        const failedCount = steps.filter((s) => s.status === "failed").length;
        const inProgressCount = steps.filter((s) => s.status === "in_progress").length;
        const pendingCount = steps.filter((s) => s.status === "pending").length;
        const remainingCount = pendingCount + inProgressCount;
        return {
          ok: true,
          category: "mcp",
          summary:
            steps.length === 0
              ? "已清空执行计划"
              : `调整执行计划（${completedCount}/${steps.length}）`,
          output: JSON.stringify(
            {
              action,
              completedCount,
              skippedCount,
              failedCount,
              inProgressCount,
              pendingCount,
              remainingCount,
              allResolved: remainingCount === 0,
              ...(missingBatchIds.length > 0 ? { missingStepIds: missingBatchIds } : {}),
              steps,
            },
            null,
            2
          ),
        };
      }

      case "subagent": {
        const action = String(args.action || "spawn");
        const findOwnedSubagentTask = () => {
          const tid = String(args.taskId || "").trim();
          const subSid = String(args.subagentSessionId || "").trim();
          if (tid) {
            const snap = ctx.taskManager.getTask(tid);
            if (snap && snap.callbackSessionId === ctx.session.id && snap.kind === "subagent") {
              return snap;
            }
          }
          if (subSid) {
            return (
              ctx.taskManager
                .listTasks(ctx.session.id, "subagent")
                .find((t) => t.subagentSessionId === subSid) ?? null
            );
          }
          return null;
        };

        if (action === "list") {
          const snaps = ctx.taskManager
            .listTasks(ctx.session.id, "subagent")
            .slice(0, 20)
            .map((s) => summarizeTaskSnapshotForTool(s as unknown as Record<string, unknown>));
          return {
            ok: true,
            category: "mcp",
            summary: `查看子 Agent 任务列表（${snaps.length} 项）`,
            output: truncateText(JSON.stringify(snaps, null, 2), 12000),
          };
        }
        if (action === "status") {
          const snap = findOwnedSubagentTask();
          if (!snap) {
            const ref = String(args.taskId || args.subagentSessionId || "").trim();
            return {
              ok: false,
              category: "mcp",
              summary: `查询子 Agent 状态 ${ref}`,
              output: `Subagent "${ref}" not found in this session`,
            };
          }
          const subSess = snap.subagentSessionId
            ? ctx.sessionStore.get(snap.subagentSessionId)
            : null;
          const detail = {
            ...summarizeTaskSnapshotForTool(snap as unknown as Record<string, unknown>, 6000),
            ...(subSess
              ? {
                  sessionStatus: subSess.status,
                  currentPlan: subSess.currentPlan,
                  messageCount: subSess.middleMessages.length,
                  lastOutput: subSess.lastOutput ? truncateText(subSess.lastOutput, 4000) : undefined,
                }
              : {}),
          };
          return {
            ok: true,
            category: "mcp",
            summary: `子 Agent「${snap.label}」状态：${snap.status}`,
            output: truncateText(JSON.stringify(detail, null, 2), 12000),
          };
        }
        if (action === "cancel") {
          const snap = findOwnedSubagentTask();
          const ref = String(args.taskId || args.subagentSessionId || "").trim();
          if (!snap) {
            return {
              ok: false,
              category: "mcp",
              summary: `取消子 Agent ${ref}`,
              output: `Subagent task "${ref}" not found in this session`,
            };
          }
          const ok = ctx.taskManager.cancelTask(snap.id);
          return {
            ok,
            category: "mcp",
            summary: `取消子 Agent ${snap.id}`,
            output: ok
              ? `Cancelled subagent task ${snap.id} (${snap.label})`
              : `Subagent task ${snap.id} is already ${snap.status}`,
          };
        }
        if (action === "spawn") {
          const task = String(args.task || "").trim();
          if (!task) throw new Error("subagent.spawn requires `task` (Module 1: original request)");

          const title = String(args.title || task.slice(0, 36)).trim();
          const initialPlan = normalizeSteps(args.initialPlan);
          const pinnedOverrides: PinnedCoreOverrides = {
            hardConstraints: Array.isArray(args.hardConstraints)
              ? args.hardConstraints.map((x) => String(x).trim()).filter(Boolean)
              : undefined,
            allowedTools: Array.isArray(args.allowedTools)
              ? args.allowedTools.map((x) => String(x).trim()).filter(Boolean)
              : undefined,
            skillDomains: Array.isArray(args.skillDomains)
              ? args.skillDomains.map((x) => String(x).trim()).filter(Boolean)
              : undefined,
            mcpServers: Array.isArray(args.mcpServers)
              ? args.mcpServers.map((x) => String(x).trim()).filter(Boolean)
              : undefined,
          };
          const blocking = args.blocking !== false; // default blocking=true for direct parent wait
          const autoCallback = args.autoCallback !== false;

          const res = await ctx.spawnSubagent({
            title,
            task,
            initialPlan,
            pinnedOverrides,
            blocking,
            autoCallback,
          });

          const outputPayload: Record<string, unknown> = { ...res };
          if (res.status === "running") {
            if (res.detachedByFailure) {
              outputPayload.hint = "A sibling failed. This worker continues in the background. Do not duplicate it. Await its callback or wait on this task ID.";
            } else if (res.detachedByInterjection) {
              outputPayload.hint = "User steering detached this worker into the background. Its result will arrive automatically. Use wait or subagent.status as needed.";
            } else {
              outputPayload.hint = autoCallback
                ? "Worker is running in the background. Continue parallel work, await its callback or call wait to synchronize."
                : "Worker is running. Failure will be reported automatically. Use wait or subagent.status to collect a successful result.";
            }
          } else if (res.status === "failed") {
            outputPayload.failed = true;
            outputPayload.recoveryHint =
              "Subagent FAILED mid-run. Inspect error, lastAction, partialOutput and finalPlan. Read its log via session.read using subagentSessionId. Verify partial work, then retry with a fix, take over the remaining work or report the failure clearly.";
          }

          return {
            ok: res.status === "completed" || res.status === "running",
            subagentFailed: res.status === "failed",
            category: "mcp",
            summary:
              res.status === "running"
                ? res.detachedByInterjection || res.detachedByFailure
                  ? `子 Agent「${title}」已转入后台继续运行`
                  : `已后台派发子 Agent「${title}」`
                : res.status === "completed"
                  ? `子 Agent「${title}」完成`
                  : res.status === "failed"
                    ? `子 Agent「${title}」中途失败`
                    : `子 Agent「${title}」已取消`,
            output: taskResultJson(outputPayload),
          };
        }
        return { ok: false, category: "mcp", summary: `subagent.${action}`, output: `Unsupported subagent action: ${action}` };
      }

      case "wait": {
        const taskIds = Array.isArray(args.taskIds)
          ? args.taskIds.map((x) => String(x).trim()).filter(Boolean)
          : [];
        const mode = args.mode === "any" ? "any" : "all";
        const timeoutMs =
          typeof args.timeoutMs === "number" && Number.isFinite(args.timeoutMs)
            ? args.timeoutMs
            : DEFAULT_CHECKPOINT_INTERVAL_MS;

        const waitRes = await ctx.taskManager.waitForTasks({
          taskIds,
          callbackSessionId: ctx.session.id,
          mode,
          timeoutMs,
          signal: ctx.signal,
        });

        const totalItems = waitRes.completed.length + waitRes.stillRunning.length;
        const perItemBudget = Math.max(400, Math.floor(8500 / Math.max(1, totalItems)));
        // Reattaching to a mixed set of IDs must not report the same child
        // failure as a new incident or suppress subsequent tool batches again.
        const failedSnaps = waitRes.completed.filter(s => s.status === "failed" &&
          (s.kind !== "subagent" || ctx.taskManager.isPendingFailure(s.id)));
        const succeededCount = waitRes.completed.filter((s) => s.status === "completed").length;
        const summarizedWait = {
          timedOut: waitRes.timedOut,
          aborted: waitRes.aborted,
          interjected: waitRes.interjected,
          interruptedByFailure: waitRes.interruptedByFailure,
          failedCount: failedSnaps.length,
          failed: failedSnaps.map(s =>
            summarizeTaskSnapshotForTool(s as unknown as Record<string, unknown>, perItemBudget)
          ),
          completed: waitRes.completed.map((s) =>
            summarizeTaskSnapshotForTool(s as unknown as Record<string, unknown>, perItemBudget)
          ),
          stillRunning: waitRes.stillRunning.map((s) =>
            summarizeTaskSnapshotForTool(s as unknown as Record<string, unknown>, perItemBudget)
          ),
          missing: waitRes.missing,
        };

        const isCheckpoint = waitRes.timedOut && waitRes.stillRunning.length > 0;
        const hints: string[] = [];
        let summary = "阻塞等待任务";
        if (waitRes.interruptedByFailure) {
          summary = "子 Agent 失败，提前结束等待";
          hints.push(`Subagent ${waitRes.interruptedByFailure} failed outside this wait. Inspect its failure report.`);
        } else if (waitRes.interjected) {
          summary = "响应用户插队暂停等待";
          hints.push("Handle the user's new guidance before reattaching to tasks.");
        } else if (isCheckpoint) {
          summary = "巡检回调";
          hints.push("Inspect stillRunning[*].liveState for progress. Cancel only stalled or obsolete tasks.");
        }
        if (failedSnaps.length) {
          hints.push(`WARNING: ${failedSnaps.length} waited task(s) FAILED mid-run. Inspect failed[*].error and result (lastAction, partialOutput, finalPlan). Retry with a fix, take over directly or report the failure to the user.`);
        }
        if (waitRes.stillRunning.length) {
          hints.push("The remaining tasks are still running. Do not duplicate them. Call wait on their IDs to reattach.");
        }
        return {
          ok: !waitRes.aborted && failedSnaps.length === 0,
          subagentFailed: failedSnaps.some(snap => snap.kind === "subagent"),
          category: "mcp",
          summary: `${summary}（成功 ${succeededCount} 项，失败 ${failedSnaps.length} 项，仍在运行 ${waitRes.stillRunning.length} 项）`,
          output: taskResultJson({
            ...summarizedWait,
            ...(isCheckpoint ? { checkpoint: true } : {}),
            ...(hints.length ? { hint: hints.join(" ") } : {}),
          }),
        };
      }

      case "mcp": {
        if (!ctx.mcpManager) {
          return {
            ok: false,
            category: "mcp",
            summary: "MCP 管理器未初始化",
            output: "McpManager is not available in this runtime.",
          };
        }
        const action = String(args.action || "servers");

        if (action === "servers") {
          const list = ctx.mcpManager.listServers().map((s) => ({
            id: s.id,
            name: s.name,
            transport: s.transport,
            url: s.url,
            command: s.command,
            status: s.status,
            toolsCount: s.toolsCount,
            tools: s.tools.map((t) => t.name),
            error: s.error,
          }));
          return {
            ok: true,
            category: "mcp",
            summary: `查看 MCP 服务（${list.length} 个）`,
            output: truncateText(JSON.stringify(list, null, 2), 12000),
          };
        }

        if (action === "import_json") {
          const rawJson =
            typeof args.configJson === "string"
              ? args.configJson
              : args.configJson && typeof args.configJson === "object"
                ? JSON.stringify(args.configJson)
                : args.mcpServers
                  ? JSON.stringify({ mcpServers: args.mcpServers })
                  : "";
          if (!rawJson.trim()) {
            throw new Error("configJson is required for mcp.import_json");
          }
          const added = ctx.mcpManager.importConfigJson(rawJson);
          // Stage the entire batch before awaiting any one approval. A Stop
          // must not leave the rest eligible for startup on the next launch.
          if (!ctx.autoApprove) {
            for (const srv of added) {
              if (srv.enabled && srv.transport === "stdio") {
                ctx.mcpManager.upsertServer({ ...srv, enabled: false });
              }
            }
          }
          const connectedResults: Array<Record<string, unknown>> = [];
          for (const srv of added) {
            ensureCurrent();
            if (!srv.enabled) continue;
            if (srv.transport === "stdio" && !ctx.autoApprove) {
              const decision = await ctx.requestApproval({
                title: `启动本地 Stdio MCP 服务：${srv.name}`,
                description: `允许启动本地命令进程作为 MCP 服务？`,
                command: [srv.command, ...(srv.args || [])].filter(Boolean).join(" "),
                risk: "high",
              });
              if (decision !== "approved") {
                connectedResults.push({
                  id: srv.id,
                  name: srv.name,
                  transport: srv.transport,
                  status: "rejected",
                  error: "Rejected by user",
                });
                continue;
              }
              ensureCurrent();
              ctx.mcpManager.upsertServer(srv);
            }
            try {
              ensureCurrent();
              const st = await ctx.mcpManager.connectServer(srv.id, ctx.signal);
              connectedResults.push({
                id: st.id,
                name: st.name,
                transport: st.transport,
                status: st.status,
                toolsCount: st.toolsCount,
                tools: st.tools,
              });
            } catch (err) {
              connectedResults.push({
                id: srv.id,
                name: srv.name,
                transport: srv.transport,
                status: "error",
                error: err instanceof Error ? err.message : String(err),
              });
            }
          }
          const anyOk = connectedResults.some((r) => r.status === "connected");
          return {
            ok: anyOk,
            category: "mcp",
            summary: `导入并连接 ${added.length} 个 MCP 服务`,
            output: truncateText(JSON.stringify(connectedResults, null, 2), 14000),
          };
        }

        if (action === "add") {
          const name = String(args.name || args.server || "").trim();
          if (!name) throw new Error("name is required for mcp.add");
          const parsedHeaders = parseObjectOrJsonString(args.headers);
          const parsedEnv = parseObjectOrJsonString(args.env);
          const srv = ctx.mcpManager.upsertServer({
            name,
            description: typeof args.description === "string" ? args.description : undefined,
            transport:
              args.transport === "http" || args.transport === "sse" || args.transport === "stdio"
                ? args.transport
                : undefined,
            url: typeof args.url === "string" ? args.url : undefined,
            headers: parsedHeaders
              ? Object.fromEntries(Object.entries(parsedHeaders).map(([k, v]) => [k, String(v)]))
              : undefined,
            command: typeof args.command === "string" ? args.command : undefined,
            args: Array.isArray(args.args) ? args.args.map(String) : undefined,
            env: parsedEnv
              ? Object.fromEntries(Object.entries(parsedEnv).map(([k, v]) => [k, String(v)]))
              : undefined,
            enabled: true,
          });
          if (srv.transport === "stdio" && !ctx.autoApprove) {
            ctx.mcpManager.upsertServer({ ...srv, enabled: false });
            const decision = await ctx.requestApproval({
              title: `启动本地 Stdio MCP 服务：${srv.name}`,
              description: `允许启动本地命令进程作为 MCP 服务？`,
              command: [srv.command, ...(srv.args || [])].filter(Boolean).join(" "),
              risk: "high",
            });
            if (decision !== "approved") {
              return {
                ok: false,
                category: "mcp",
                summary: `拒绝启动 MCP：${srv.name}`,
                output: "Rejected by user",
              };
            }
            ensureCurrent();
            ctx.mcpManager.upsertServer(srv);
          }
          ensureCurrent();
          const status = await ctx.mcpManager.connectServer(srv.id, ctx.signal);
          return {
            ok: status.status === "connected",
            category: "mcp",
            summary: `添加并连接 MCP：${status.name}（${status.toolsCount} 工具）`,
            output: truncateText(JSON.stringify(status, null, 2), 14000),
          };
        }

        if (action === "connect") {
          const target = String(args.server || args.name || "").trim();
          if (!target) throw new Error("server is required for mcp.connect");
          const existingSrv = ctx.mcpManager
            .listServers()
            .find((s) => s.id === target || s.name.toLowerCase() === target.toLowerCase());
          if (existingSrv?.transport === "stdio" && !ctx.autoApprove) {
            const decision = await ctx.requestApproval({
              title: `启动本地 Stdio MCP 服务：${existingSrv.name}`,
              description: `允许启动本地命令进程作为 MCP 服务？`,
              command: [existingSrv.command, ...(existingSrv.args || [])].filter(Boolean).join(" "),
              risk: "high",
            });
            if (decision !== "approved") {
              return {
                ok: false,
                category: "mcp",
                summary: `拒绝连接 MCP：${existingSrv.name}`,
                output: "Rejected by user",
              };
            }
          }
          ensureCurrent();
          const status = await ctx.mcpManager.connectServer(target, ctx.signal);
          return {
            ok: status.status === "connected",
            category: "mcp",
            summary: `连接 MCP：${status.name}（${status.toolsCount} 工具）`,
            output: truncateText(JSON.stringify(status, null, 2), 14000),
          };
        }

        if (action === "list_tools") {
          const target = typeof args.server === "string" ? args.server.trim() : undefined;
          const listed = await ctx.mcpManager.listTools(target || undefined, ctx.signal);
          return {
            ok: true,
            category: "mcp",
            summary: target ? `列出 MCP 工具：${target}` : "列出全部 MCP 工具",
            output: truncateText(JSON.stringify(listed, null, 2), 16000),
          };
        }

        if (action === "cancel") {
          const tid = String(args.taskId || "").trim();
          const snap = tid ? ctx.taskManager.getTask(tid) : null;
          if (!snap || snap.callbackSessionId !== ctx.session.id || snap.kind !== "mcp") {
            return {
              ok: false,
              category: "mcp",
              summary: `取消 MCP 任务 ${tid}`,
              output: `MCP task "${tid}" not found in this session`,
            };
          }
          const ok = ctx.taskManager.cancelTask(tid);
          return {
            ok,
            category: "mcp",
            summary: `取消 MCP 任务 ${tid}`,
            output: ok ? `Cancelled MCP task ${tid}` : `MCP task ${tid} not running`,
          };
        }

        if (action === "remove") {
          const target = String(args.server || args.name || "").trim();
          const ok = ctx.mcpManager.removeServer(target);
          return {
            ok,
            category: "mcp",
            summary: `移除 MCP：${target}`,
            output: ok ? `Removed MCP server "${target}"` : `MCP server "${target}" not found`,
          };
        }

        if (action === "call") {
          const server = String(args.server || args.name || "").trim();
          const tool = String(args.tool || "").trim();
          if (!server || !tool) {
            throw new Error("server and tool are required for mcp.call");
          }
          const callArgs = parseObjectOrJsonString(args.arguments) ?? {};
          const background = Boolean(args.background);
          const waitBudgetMs =
            typeof args.timeoutMs === "number" && Number.isFinite(args.timeoutMs)
              ? Math.min(60 * 60 * 1000, Math.max(500, args.timeoutMs))
              : DEFAULT_CHECKPOINT_INTERVAL_MS;
          const checkpointIntervalMs =
            typeof args.checkpointMs === "number" && Number.isFinite(args.checkpointMs)
              ? Math.max(0, Math.min(60 * 60 * 1000, args.checkpointMs))
              : DEFAULT_CHECKPOINT_INTERVAL_MS;

          return await executeTrackedMcpToolCall(
            {
              server,
              tool,
              callArgs,
              background,
              waitBudgetMs,
              checkpointIntervalMs,
            },
            ctx
          );
        }

        return {
          ok: false,
          category: "mcp",
          summary: `mcp.${action}`,
          output: `Unsupported mcp action: ${action}`,
        };
      }

      default:
        return {
          ok: false,
          category: "mcp",
          summary: `${name}`,
          output: `Unknown core tool: ${name}`,
        };
    }
  } catch (error) {
    return {
      ok: false,
      category: "mcp",
      summary: `${name}`,
      output: error instanceof Error ? error.message : String(error),
    };
  }
}
