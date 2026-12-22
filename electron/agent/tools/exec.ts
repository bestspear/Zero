import { spawn } from "node:child_process";
import { StringDecoder } from "node:string_decoder";
import { killProcessTree } from "../processTree";
import { DEFAULT_CHECKPOINT_INTERVAL_MS, type TrackedTaskSnapshot } from "../taskManager";
import type { CoreTool, ToolExecutionContext, ToolExecutionOutput } from "./contracts";
import { buildExecEnv, resolveShellOption } from "./shell";
import { summarizeTaskSnapshotForTool } from "./taskResults";
import { truncateText } from "./values";
import { resolveSafeCwd } from "./workspacePaths";

const MAX_PARALLEL_SUBCOMMANDS = 16;

function appendRollingBuffer(current: string, chunk: string, maxChars = 24 * 1024): string {
  const next = current + chunk;
  if (next.length <= maxChars) return next;
  return next.slice(next.length - maxChars);
}

interface SubCommandSpec {
  command: string;
  cwd?: string;
  label?: string;
}

interface ResolvedSubCommandSpec {
  command: string;
  cwd: string;
  label: string;
}

interface SpawnedTrackedCommand {
  taskId: string;
  command: string;
  cwd: string;
  label: string;
  pid: number | null;
  handle: ReturnType<ToolExecutionContext["taskManager"]["registerTask"]>;
  getStdout: () => string;
  getStderr: () => string;
  disableLiveDelta: () => void;
  spawnError?: string;
}

function normalizeSubCommandSpecs(raw: unknown): SubCommandSpec[] {
  if (!Array.isArray(raw)) return [];
  const specs: SubCommandSpec[] = [];
  for (const item of raw) {
    if (typeof item === "string") {
      const cmd = item.trim();
      if (cmd) specs.push({ command: cmd });
      continue;
    }
    if (item && typeof item === "object") {
      const rec = item as Record<string, unknown>;
      const cmd = String(rec.command || "").trim();
      if (!cmd) continue;
      specs.push({
        command: cmd,
        cwd: typeof rec.cwd === "string" && rec.cwd.trim() ? rec.cwd.trim() : undefined,
        label: typeof rec.label === "string" && rec.label.trim() ? rec.label.trim() : undefined,
      });
    }
  }
  return specs;
}

function formatSnapOutput(
  doneSnap: TrackedTaskSnapshot,
  stdoutCap = 8000,
  stderrCap = 4000
): {
  exitCode: number;
  stdout: string;
  stderr: string;
  spawnError?: string;
  combined: string;
} {
  const r = (doneSnap.result || {}) as {
    exitCode?: number;
    stdout?: string;
    stderr?: string;
    spawnError?: string;
  };
  const rawStdout = r.stdout || "";
  const rawStderr = r.stderr || "";
  const stdoutPart = rawStdout
    ? rawStdout.length > stdoutCap
      ? `--- stdout (tail ${stdoutCap}/${rawStdout.length} chars) ---\n${rawStdout.slice(-stdoutCap)}`
      : `--- stdout ---\n${rawStdout}`
    : "";
  const stderrPart = rawStderr
    ? rawStderr.length > stderrCap
      ? `--- stderr (tail ${stderrCap}/${rawStderr.length} chars) ---\n${rawStderr.slice(-stderrCap)}`
      : `--- stderr ---\n${rawStderr}`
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
    exitCode: r.exitCode ?? -1,
    stdout: rawStdout.length > stdoutCap ? rawStdout.slice(-stdoutCap) : rawStdout,
    stderr: rawStderr.length > stderrCap ? rawStderr.slice(-stderrCap) : rawStderr,
    spawnError: r.spawnError,
    combined,
  };
}

function spawnTrackedCommand(params: {
  spec: ResolvedSubCommandSpec;
  ctx: ToolExecutionContext;
  execEnv: NodeJS.ProcessEnv;
  shellOpt: string | boolean;
  checkpointIntervalMs: number;
  background: boolean;
  autoCallback: boolean;
  onLiveDelta?: (stdout: string, stderr: string) => void;
}): SpawnedTrackedCommand {
  const { spec, ctx, execEnv, shellOpt, checkpointIntervalMs, background, autoCallback, onLiveDelta } =
    params;
  const taskId = `cmd-${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 6)}`;
  let child: ReturnType<typeof spawn>;
  try {
    child = spawn(spec.command, {
      cwd: spec.cwd,
      shell: shellOpt,
      env: execEnv,
      detached: process.platform !== "win32",
      stdio: ["ignore", "pipe", "pipe"],
    });
  } catch (err) {
    const msg = err instanceof Error ? err.message : String(err);
    const dummyHandle = ctx.taskManager.registerTask({
      id: taskId,
      kind: "command",
      label: spec.label.slice(0, 64),
      callbackSessionId: ctx.session.id,
      autoCallback: false,
      checkpointIntervalMs: 0,
      cancelFn: () => {},
    });
    dummyHandle.complete(
      "failed",
      { command: spec.command, cwd: spec.cwd, pid: null, exitCode: -1, stdout: "", stderr: msg, spawnError: msg },
      msg
    );
    return {
      taskId,
      command: spec.command,
      cwd: spec.cwd,
      label: spec.label,
      pid: null,
      handle: dummyHandle,
      getStdout: () => "",
      getStderr: () => msg,
      disableLiveDelta: () => {},
      spawnError: msg,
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
    label: spec.label.slice(0, 64),
    callbackSessionId: ctx.session.id,
    autoCallback,
    checkpointIntervalMs,
    getLiveState: () => {
      const now = Date.now();
      return {
        pid: child.pid ?? null,
        command: spec.command,
        cwd: spec.cwd,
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
          { command: spec.command, cwd: spec.cwd, pid: child.pid ?? null, exitCode: -1, stdout, stderr },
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
        command: spec.command,
        cwd: spec.cwd,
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
    if (!outputDeltaActive || !onLiveDelta) return;
    const now = Date.now();
    if (now - lastLiveEmit < 350) return;
    lastLiveEmit = now;
    onLiveDelta(stdout, stderr);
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

  return {
    taskId,
    command: spec.command,
    cwd: spec.cwd,
    label: spec.label,
    pid: child.pid ?? null,
    handle,
    getStdout: () => stdout,
    getStderr: () => stderr,
    disableLiveDelta: () => {
      outputDeltaActive = false;
    },
  };
}

export const execTool: CoreTool = {
  schema: {
    name: "exec",
    description:
      "Run one shell command (`command`) OR multiple independent sub-commands concurrently in ONE call (`commands: [{ command, cwd?, label? }, ...]`). Each command is tracked by its own taskId (with 20-min checkpoint & re-attach). Default waits up to 20 min (or timeoutMs); set background=true to return taskIds immediately for async callbacks or `wait`. Actions: run, status(taskId|taskIds?), kill(taskId|taskIds).",
    parameters: {
      type: "object",
      properties: {
        command: { type: "string" },
        commands: {
          type: "array",
          description:
            "Run multiple independent shell sub-commands in parallel (max 16). Each entry gets its own tracked taskId.",
          items: {
            type: "object",
            properties: {
              command: { type: "string" },
              cwd: { type: "string" },
              label: { type: "string" },
            },
            required: ["command"],
          },
        },
        cwd: { type: "string" },
        timeoutMs: { type: "number" },
        checkpointMs: { type: "number" },
        killOnTimeout: { type: "boolean" },
        background: { type: "boolean" },
        autoCallback: { type: "boolean" },
        taskId: { type: "string" },
        taskIds: {
          type: "array",
          items: { type: "string" },
          description: "Optional list of taskIds for batch status or kill.",
        },
        action: { type: "string", enum: ["run", "status", "kill"] },
      },
    },
  },

  async execute(args, ctx): Promise<ToolExecutionOutput> {
    const execAction = String(args.action || "run");
    const requestedTaskIds = [
      ...(typeof args.taskId === "string" && args.taskId.trim() ? [args.taskId.trim()] : []),
      ...(Array.isArray(args.taskIds)
        ? args.taskIds.map((x) => String(x || "").trim()).filter(Boolean)
        : []),
    ];

    if (execAction === "status") {
      if (requestedTaskIds.length === 1) {
        const tid = requestedTaskIds[0];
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
      if (requestedTaskIds.length > 1) {
        const found: Array<Record<string, unknown>> = [];
        const missing: string[] = [];
        for (const tid of requestedTaskIds) {
          const snap = ctx.taskManager.getTask(tid);
          if (!snap || snap.callbackSessionId !== ctx.session.id || snap.kind !== "command") {
            missing.push(tid);
          } else {
            found.push(summarizeTaskSnapshotForTool(snap as unknown as Record<string, unknown>));
          }
        }
        return {
          ok: missing.length === 0,
          category: "terminal",
          summary: `批量查看 ${requestedTaskIds.length} 个命令状态`,
          output: truncateText(JSON.stringify({ tasks: found, missing }, null, 2), 12000),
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
      if (requestedTaskIds.length <= 1) {
        const tid = requestedTaskIds[0] || "";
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
      const results = requestedTaskIds.map((tid) => {
        const snap = ctx.taskManager.getTask(tid);
        if (!snap || snap.callbackSessionId !== ctx.session.id || snap.kind !== "command") {
          return { taskId: tid, ok: false, error: "not found in this session" };
        }
        const ok = ctx.taskManager.cancelTask(tid);
        return { taskId: tid, ok, status: ok ? "cancelled" : snap.status };
      });
      const killedCount = results.filter((r) => r.ok).length;
      return {
        ok: killedCount > 0,
        category: "terminal",
        summary: `批量终止命令（${killedCount}/${requestedTaskIds.length}）`,
        output: JSON.stringify(results, null, 2),
      };
    }

    const defaultCwd = await resolveSafeCwd(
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

    const batchSpecs = normalizeSubCommandSpecs(args.commands);
    if (batchSpecs.length > 0) {
      if (batchSpecs.length > MAX_PARALLEL_SUBCOMMANDS) {
        return {
          ok: false,
          category: "terminal",
          summary: `并行子命令超限（${batchSpecs.length}）`,
          output: `Maximum ${MAX_PARALLEL_SUBCOMMANDS} concurrent sub-commands per exec call (got ${batchSpecs.length}). Split into smaller batches or delegate to subagents.`,
        };
      }

      // Resolve & validate all working directories BEFORE approval or spawning any process
      const resolvedSpecs: ResolvedSubCommandSpec[] = [];
      for (const spec of batchSpecs) {
        const cwd = spec.cwd
          ? await resolveSafeCwd(ctx.workspacePath, spec.cwd, Boolean(ctx.fullAccess))
          : defaultCwd;
        resolvedSpecs.push({
          command: spec.command,
          cwd,
          label: spec.label || spec.command.slice(0, 64),
        });
      }

      if (!ctx.autoApprove) {
        const highRisk = resolvedSpecs.some((s) => /\b(rm|sudo|mv|chmod|dd|kill)\b/.test(s.command));
        const decision = await ctx.requestApproval({
          title: background
            ? `并行启动 ${resolvedSpecs.length} 条后台命令`
            : `并行执行 ${resolvedSpecs.length} 条终端命令`,
          description: `并行执行以下 ${resolvedSpecs.length} 条子命令：`,
          command: resolvedSpecs.map((s, i) => `${i + 1}. [${s.cwd}] ${s.command}`).join("\n"),
          risk: highRisk ? "high" : "medium",
        });
        if (decision !== "approved") {
          return {
            ok: false,
            category: "terminal",
            summary: `拒绝并行执行 ${resolvedSpecs.length} 条命令`,
            output: "Rejected by user",
          };
        }
      }

      if (ctx.signal.aborted || ctx.session.pendingInterjections?.length) {
        return {
          ok: false,
          category: "terminal",
          summary: `已取消 ${resolvedSpecs.length} 条并行命令`,
          output: "Cancelled before commands started.",
        };
      }

      let lastBatchDelta = 0;
      const spawned: SpawnedTrackedCommand[] = [];
      const emitBatchProgress = () => {
        if (!ctx.onOutputDelta || background) return;
        const now = Date.now();
        if (now - lastBatchDelta < 350) return;
        lastBatchDelta = now;
        const lines = spawned.map((item, idx) => {
          const snap = item.handle.snapshot();
          const tail = (item.getStdout() || item.getStderr()).trim().split("\n").at(-1) || "";
          return `[${idx + 1}/${spawned.length}] ${snap.status} ${item.label.slice(0, 42)}${tail ? ` | ${tail.slice(-100)}` : ""}`;
        });
        ctx.onOutputDelta(lines.join("\n"));
      };

      for (const spec of resolvedSpecs) {
        spawned.push(
          spawnTrackedCommand({
            spec,
            ctx,
            execEnv,
            shellOpt,
            checkpointIntervalMs,
            background,
            autoCallback,
            onLiveDelta: emitBatchProgress,
          })
        );
      }

      const taskIds = spawned.map((s) => s.taskId);

      if (background) {
        return {
          ok: spawned.every((s) => !s.spawnError),
          category: "terminal",
          summary: `后台并行启动 ${spawned.length} 条命令`,
          output: JSON.stringify(
            {
              status: "running",
              count: spawned.length,
              taskIds,
              tasks: spawned.map((s, i) => ({
                index: i,
                taskId: s.taskId,
                label: s.label,
                command: s.command,
                cwd: s.cwd,
                pid: s.pid,
                status: s.spawnError ? "failed" : "running",
                ...(s.spawnError ? { error: s.spawnError } : {}),
              })),
              hint: `Call wait({ taskIds: ${JSON.stringify(taskIds)}, mode: "all" | "any" }) to synchronize, or exec({ action: "kill", taskIds: [...] }) to terminate.`,
            },
            null,
            2
          ),
        };
      }

      let waitRes;
      try {
        waitRes = await ctx.taskManager.waitForTasks({
          taskIds,
          callbackSessionId: ctx.session.id,
          mode: "all",
          timeoutMs: waitBudgetMs,
          signal: ctx.signal,
        });
      } finally {
        for (const s of spawned) s.disableLiveDelta();
      }

      if (waitRes.aborted) {
        for (const tid of taskIds) ctx.taskManager.cancelTask(tid);
        return {
          ok: false,
          category: "terminal",
          summary: `已中止 ${spawned.length} 条并行命令`,
          output: "Aborted by user stop signal.",
        };
      }

      if (killOnTimeout && waitRes.timedOut && waitRes.stillRunning.length > 0) {
        for (const snap of waitRes.stillRunning) ctx.taskManager.cancelTask(snap.id);
      }

      const completedById = new Map(waitRes.completed.map((s) => [s.id, s]));
      const runningById = new Map(waitRes.stillRunning.map((s) => [s.id, s]));
      const perStdoutCap = Math.max(800, Math.floor(10000 / spawned.length));
      const perStderrCap = Math.max(400, Math.floor(4000 / spawned.length));

      let succeeded = 0;
      let failed = 0;
      let stillRunningCount = 0;
      const results = spawned.map((item, idx) => {
        const done = completedById.get(item.taskId);
        if (done) {
          const fmt = formatSnapOutput(done, perStdoutCap, perStderrCap);
          if (done.status === "completed") succeeded += 1;
          else failed += 1;
          return {
            index: idx,
            taskId: item.taskId,
            label: item.label,
            command: item.command,
            status: done.status,
            exitCode: fmt.exitCode,
            durationMs: done.durationMs,
            ...(fmt.stdout ? { stdout: fmt.stdout } : {}),
            ...(fmt.stderr ? { stderr: fmt.stderr } : {}),
            ...(fmt.spawnError ? { spawnError: fmt.spawnError } : {}),
          };
        }
        const live = runningById.get(item.taskId) || item.handle.snapshot();
        if (killOnTimeout && waitRes.timedOut) {
          failed += 1;
          return {
            index: idx,
            taskId: item.taskId,
            label: item.label,
            command: item.command,
            status: "timed_out_killed",
            durationMs: live.durationMs,
            stdoutTail: item.getStdout().slice(-perStdoutCap),
            stderrTail: item.getStderr().slice(-perStderrCap),
          };
        }
        stillRunningCount += 1;
        return {
          index: idx,
          taskId: item.taskId,
          label: item.label,
          command: item.command,
          status: "running",
          durationMs: live.durationMs,
          liveState: live.liveState,
        };
      });

      const stillRunningIds = results
        .filter((r) => r.status === "running")
        .map((r) => r.taskId);

      return {
        ok: failed === 0,
        category: "terminal",
        summary:
          stillRunningCount > 0
            ? `并行命令（完成 ${succeeded}/${spawned.length}，失败 ${failed}，仍在运行 ${stillRunningCount}）`
            : `并行执行 ${spawned.length} 条命令（成功 ${succeeded}，失败 ${failed}）`,
        output: truncateText(
          JSON.stringify(
            {
              count: spawned.length,
              succeeded,
              failed,
              stillRunning: stillRunningCount,
              ...(waitRes.interjected ? { interjected: true } : {}),
              ...(waitRes.interruptedByFailure ? { interruptedByFailure: waitRes.interruptedByFailure } : {}),
              results,
              ...(stillRunningIds.length > 0
                ? {
                    nextActions: [
                      `Re-attach to still-running sub-commands: wait({ taskIds: ${JSON.stringify(stillRunningIds)} })`,
                      `Terminate stuck sub-commands: exec({ action: "kill", taskIds: ${JSON.stringify(stillRunningIds)} })`,
                    ],
                  }
                : {}),
            },
            null,
            2
          ),
          14000
        ),
      };
    }

    // Single command execution path (preserves exact existing contract)
    const command = String(args.command || "").trim();
    if (!command) throw new Error("command (or commands) is required");

    if (!ctx.autoApprove) {
      const decision = await ctx.requestApproval({
        title: background ? "启动后台终端命令" : "执行终端命令",
        description: `在目录 ${defaultCwd} 中执行以下命令：`,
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

    const spawned = spawnTrackedCommand({
      spec: { command, cwd: defaultCwd, label: command.slice(0, 64) },
      ctx,
      execEnv,
      shellOpt,
      checkpointIntervalMs,
      background,
      autoCallback,
      onLiveDelta: ctx.onOutputDelta
        ? (stdout, stderr) => {
            const preview = [
              stdout ? stdout.slice(-4000) : "",
              stderr ? `--- stderr ---\n${stderr.slice(-2000)}` : "",
            ]
              .filter(Boolean)
              .join("\n");
            if (preview && ctx.onOutputDelta) ctx.onOutputDelta(preview);
          }
        : undefined,
    });

    if (spawned.spawnError) {
      return {
        ok: false,
        category: "terminal",
        summary: `启动命令失败 ${command.slice(0, 40)}`,
        output: `SPAWN ERROR: ${spawned.spawnError}`,
      };
    }

    const { taskId, handle } = spawned;

    // Background mode: immediately return taskId; watchdog fires every 20 min + completion callback
    if (background) {
      return {
        ok: true,
        category: "terminal",
        summary: `后台启动命令 ${command.slice(0, 42)}`,
        output: JSON.stringify(
          {
            taskId,
            pid: spawned.pid,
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
      spawned.disableLiveDelta();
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
      const { combined } = formatSnapOutput(doneSnap, 8000, 4000);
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
          `TIMED OUT after ${waitBudgetMs}ms (killed).\n--- stdoutTail ---\n${spawned.getStdout().slice(-4000)}\n--- stderrTail ---\n${spawned.getStderr().slice(-4000)}`,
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
            pid: spawned.pid,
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
