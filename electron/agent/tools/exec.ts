import { spawn } from "node:child_process";
import { StringDecoder } from "node:string_decoder";
import { killProcessTree } from "../processTree";
import { DEFAULT_CHECKPOINT_INTERVAL_MS } from "../taskManager";
import type { CoreTool } from "./contracts";
import { buildExecEnv, resolveShellOption } from "./shell";
import { summarizeTaskSnapshotForTool } from "./taskResults";
import { truncateText } from "./values";
import { resolveSafeCwd } from "./workspacePaths";

function appendRollingBuffer(current: string, chunk: string, maxChars = 24 * 1024): string {
  const next = current + chunk;
  if (next.length <= maxChars) return next;
  return next.slice(next.length - maxChars);
}

export const execTool: CoreTool = {
  schema: {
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

  async execute(args, ctx) {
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
  },
};
