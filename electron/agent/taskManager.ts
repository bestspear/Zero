import type { CallbackEnvelope } from "./types";

export const DEFAULT_CHECKPOINT_INTERVAL_MS = 20 * 60 * 1000; // 20 minutes

export type TrackedTaskKind = "subagent" | "command" | "mcp";
export type TrackedTaskStatus = "running" | "completed" | "failed" | "cancelled";

export interface TrackedTaskSnapshot {
  id: string;
  kind: TrackedTaskKind;
  label: string;
  callbackSessionId: string;
  subagentSessionId?: string;
  status: TrackedTaskStatus;
  startedAt: number;
  finishedAt?: number;
  durationMs: number;
  checkpointCount: number;
  liveState?: Record<string, unknown>;
  result?: Record<string, unknown>;
  error?: string;
}

const MAX_FINISHED_TASKS_RETAINED = 100;

interface InternalTask {
  id: string;
  kind: TrackedTaskKind;
  label: string;
  callbackSessionId: string;
  subagentSessionId?: string;
  status: TrackedTaskStatus;
  startedAt: number;
  finishedAt?: number;
  checkpointCount: number;
  checkpointIntervalMs: number;
  checkpointTimer?: ReturnType<typeof setTimeout>;
  getLiveState?: () => Record<string, unknown>;
  result?: Record<string, unknown>;
  error?: string;
  autoCallback: boolean;
  callbackConsumed: boolean;
  activeWaiters: number;
  cancelFn: () => void;
  donePromise: Promise<TrackedTaskSnapshot>;
  resolveDone: (snap: TrackedTaskSnapshot) => void;
}

export type UnconsumedCallbackHandler = (envelope: CallbackEnvelope) => void;

/**
 * Manages foreground/background commands, long-running MCP calls, and subagents with:
 * - Blocking `wait()` for one or many task IDs (mode: "all" | "any") up to 20 min default
 * - Recurring 20-minute watchdog checkpoint callbacks when a task is still running
 *   so the model can inspect live output/idleMs and either re-attach via `wait()` or kill it
 * - Guaranteed-once completion callback routing back to the exact `callbackSessionId`
 *   whenever a task finishes without being synchronously consumed by `wait()`.
 */
export class TaskManager {
  private tasks = new Map<string, InternalTask>();
  private onUnconsumedCallback: UnconsumedCallbackHandler;
  private changeListeners = new Set<() => void>();
  private sessionWakeups = new Map<string, Set<() => void>>();

  constructor(onUnconsumedCallback: UnconsumedCallbackHandler) {
    this.onUnconsumedCallback = onUnconsumedCallback;
  }

  /**
   * Wakes any active `waitForTasks` call belonging to `sessionId` so mid-run user
   * interjections detach immediately WITHOUT killing running background tasks.
   */
  notifySessionInterjection(sessionId: string) {
    const listeners = this.sessionWakeups.get(sessionId);
    if (!listeners || listeners.size === 0) return;
    for (const wake of Array.from(listeners)) {
      try {
        wake();
      } catch {
        // ignore
      }
    }
  }

  onChange(listener: () => void): () => void {
    this.changeListeners.add(listener);
    return () => this.changeListeners.delete(listener);
  }

  private notifyChanged() {
    for (const fn of this.changeListeners) {
      try {
        fn();
      } catch {
        // ignore
      }
    }
  }

  private toSnapshot(t: InternalTask): TrackedTaskSnapshot {
    const end = t.finishedAt ?? Date.now();
    return {
      id: t.id,
      kind: t.kind,
      label: t.label,
      callbackSessionId: t.callbackSessionId,
      subagentSessionId: t.subagentSessionId,
      status: t.status,
      startedAt: t.startedAt,
      finishedAt: t.finishedAt,
      durationMs: Math.max(0, end - t.startedAt),
      checkpointCount: t.checkpointCount,
      liveState: t.status === "running" && t.getLiveState ? t.getLiveState() : undefined,
      result: t.result,
      error: t.error,
    };
  }

  private clearCheckpointTimer(task: InternalTask) {
    if (task.checkpointTimer) {
      clearTimeout(task.checkpointTimer);
      task.checkpointTimer = undefined;
    }
  }

  /**
   * Schedules a resettable one-shot watchdog timer so:
   * - While a blocking `wait()` is attached, no duplicate async checkpoint fires.
   * - As soon as `wait()` detaches (e.g. timed out or aborted), a fresh full
   *   checkpoint window starts instead of firing immediately or getting swallowed.
   */
  private scheduleCheckpoint(task: InternalTask) {
    this.clearCheckpointTimer(task);
    if (
      task.status !== "running" ||
      task.checkpointIntervalMs <= 0 ||
      task.activeWaiters > 0 ||
      !task.autoCallback
    ) {
      return;
    }

    task.checkpointTimer = setTimeout(() => {
      task.checkpointTimer = undefined;
      if (task.status !== "running") return;
      if (task.activeWaiters > 0 || !task.autoCallback) return;

      task.checkpointCount += 1;
      const snap = this.toSnapshot(task);
      const mins = Math.max(1, Math.round(snap.durationMs / 60000));
      const kindLabel =
        task.kind === "subagent" ? "子 Agent" : task.kind === "mcp" ? "MCP 任务" : "命令";

      try {
        this.onUnconsumedCallback({
          id: `cb-chk-${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 6)}`,
          taskId: task.id,
          kind: task.kind,
          targetSessionId: task.callbackSessionId,
          sourceSessionId: task.subagentSessionId,
          label: task.label,
          status: "checkpoint",
          summary: `${kindLabel}「${task.label}」已运行约 ${mins} 分钟（第 ${task.checkpointCount} 次巡检）尚未结束，请检查是否继续挂载等待或终止。`,
          payload: {
            taskId: task.id,
            kind: task.kind,
            status: "running",
            checkpointCount: task.checkpointCount,
            durationMs: snap.durationMs,
            liveState: snap.liveState,
            hint:
              'Call `wait({ taskIds: [taskId] })` to re-attach and wait for completion / next checkpoint, or ' +
              (task.kind === "command"
                ? '`exec({ action: "kill", taskId })` if stuck.'
                : `\`${task.kind}({ action: "cancel", taskId })\` if stuck.`),
          },
          createdAt: Date.now(),
        });
      } catch {
        // ignore callback handler error
      }

      // Schedule next recurring checkpoint window while task remains running
      this.scheduleCheckpoint(task);
    }, task.checkpointIntervalMs);
    task.checkpointTimer.unref?.();
  }

  private pruneFinishedTasks() {
    const finished = Array.from(this.tasks.values())
      .filter((t) => t.status !== "running")
      .sort((a, b) => (b.finishedAt ?? b.startedAt) - (a.finishedAt ?? a.startedAt));
    if (finished.length <= MAX_FINISHED_TASKS_RETAINED) return;
    // A completed child can leave an active background command. Keep the
    // ancestor links needed by Stop even if the history limit is exceeded.
    const parents = new Map<string, string>();
    for (const task of this.tasks.values()) {
      if (task.subagentSessionId) parents.set(task.subagentSessionId, task.callbackSessionId);
    }
    const activeSessions = new Set<string>();
    for (const task of this.tasks.values()) {
      if (task.status !== "running") continue;
      let id: string | undefined = task.callbackSessionId;
      while (id && !activeSessions.has(id)) {
        activeSessions.add(id);
        id = parents.get(id);
      }
    }
    for (const stale of finished.slice(MAX_FINISHED_TASKS_RETAINED)) {
      if (!stale.subagentSessionId || !activeSessions.has(stale.subagentSessionId)) {
        this.tasks.delete(stale.id);
      }
    }
  }

  registerTask(params: {
    id: string;
    kind: TrackedTaskKind;
    label: string;
    callbackSessionId: string;
    subagentSessionId?: string;
    autoCallback?: boolean;
    /** Interval for still-running watchdog checkpoint callbacks (default 20 min; 0 disables) */
    checkpointIntervalMs?: number;
    getLiveState?: () => Record<string, unknown>;
    cancelFn: () => void;
  }): {
    complete: (
      status: "completed" | "failed" | "cancelled",
      result?: Record<string, unknown>,
      error?: string
    ) => void;
    snapshot: () => TrackedTaskSnapshot;
  } {
    let resolveDone!: (snap: TrackedTaskSnapshot) => void;
    const donePromise = new Promise<TrackedTaskSnapshot>((resolve) => {
      resolveDone = resolve;
    });

    const checkpointMs =
      params.checkpointIntervalMs !== undefined
        ? params.checkpointIntervalMs
        : DEFAULT_CHECKPOINT_INTERVAL_MS;

    const task: InternalTask = {
      id: params.id,
      kind: params.kind,
      label: params.label,
      callbackSessionId: params.callbackSessionId,
      subagentSessionId: params.subagentSessionId,
      status: "running",
      startedAt: Date.now(),
      checkpointCount: 0,
      checkpointIntervalMs: Math.max(0, checkpointMs),
      getLiveState: params.getLiveState,
      autoCallback: params.autoCallback !== false,
      callbackConsumed: false,
      activeWaiters: 0,
      cancelFn: params.cancelFn,
      donePromise,
      resolveDone,
    };

    this.tasks.set(task.id, task);
    this.scheduleCheckpoint(task);
    this.notifyChanged();

    const complete = (
      status: "completed" | "failed" | "cancelled",
      result?: Record<string, unknown>,
      error?: string
    ) => {
      if (task.status !== "running") return;
      this.clearCheckpointTimer(task);
      task.status = status;
      task.finishedAt = Date.now();
      task.result = result;
      task.error = error;

      const snap = this.toSnapshot(task);
      // If a blocking `wait()` is already awaiting this task, mark consumed synchronously
      // so no duplicate async callback fires.
      if (task.activeWaiters > 0) {
        task.callbackConsumed = true;
      }
      task.resolveDone(snap);
      this.pruneFinishedTasks();
      this.notifyChanged();

      // Deliver callback to callbackSessionId ONLY if no blocking waiter consumed it
      queueMicrotask(() => {
        if (task.callbackConsumed || task.activeWaiters > 0 || !task.autoCallback) return;
        task.callbackConsumed = true;
        const kindLabel =
          task.kind === "subagent" ? "子 Agent" : task.kind === "mcp" ? "MCP 任务" : "后台命令";
        const summary =
          status === "completed"
            ? `${kindLabel}「${task.label}」已完成 (${snap.durationMs}ms)`
            : `${kindLabel}「${task.label}」${status}: ${error || ""}`;

        try {
          this.onUnconsumedCallback({
            id: `cb-${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 6)}`,
            taskId: task.id,
            kind: task.kind,
            targetSessionId: task.callbackSessionId,
            sourceSessionId: task.subagentSessionId,
            label: task.label,
            status,
            summary,
            payload: {
              taskId: task.id,
              kind: task.kind,
              subagentSessionId: task.subagentSessionId,
              status,
              durationMs: snap.durationMs,
              result: task.result,
              error: task.error,
            },
            createdAt: Date.now(),
          });
        } catch {
          // ignore callback handler error
        }
      });
    };

    return {
      complete,
      snapshot: () => this.toSnapshot(task),
    };
  }

  getTask(taskId: string): TrackedTaskSnapshot | null {
    const t = this.tasks.get(taskId);
    return t ? this.toSnapshot(t) : null;
  }

  listTasks(callbackSessionId?: string, kind?: TrackedTaskKind): TrackedTaskSnapshot[] {
    return Array.from(this.tasks.values())
      .filter(
        (t) =>
          (!callbackSessionId || t.callbackSessionId === callbackSessionId) &&
          (!kind || t.kind === kind)
      )
      .sort((a, b) => b.startedAt - a.startedAt)
      .map((t) => this.toSnapshot(t));
  }

  listRunningTasks(callbackSessionId?: string): TrackedTaskSnapshot[] {
    return Array.from(this.tasks.values())
      .filter(
        (t) =>
          t.status === "running" &&
          (!callbackSessionId || t.callbackSessionId === callbackSessionId)
      )
      .sort((a, b) => a.startedAt - b.startedAt)
      .map((t) => this.toSnapshot(t));
  }

  /**
   * Ensures a running task will automatically emit a completion/failure callback
   * when no blocking `wait()` is attached (e.g. after steering detaches a blocking spawn).
   */
  enableAutoCallback(taskId: string): void {
    const t = this.tasks.get(taskId);
    if (!t || t.status !== "running") return;
    t.autoCallback = true;
    if (t.activeWaiters === 0) {
      this.scheduleCheckpoint(t);
    }
  }

  cancelTask(taskId: string): boolean {
    const t = this.tasks.get(taskId);
    if (!t || t.status !== "running") return false;
    this.clearCheckpointTimer(t);
    t.callbackConsumed = true;
    try {
      t.cancelFn();
    } catch {
      // ignore cancelFn error so task state still settles
    }
    // If cancelFn didn't synchronously call complete(), mark cancelled so waiter & UI settle immediately
    if (t.status === "running") {
      t.status = "cancelled";
      t.finishedAt = Date.now();
      t.error = "Cancelled by user";
      t.resolveDone(this.toSnapshot(t));
    }
    this.pruneFinishedTasks();
    this.notifyChanged();
    return true;
  }

  /**
   * Recursively cancels ALL running tasks (commands, MCP calls, subagents,
   * and nested descendant tasks) belonging to a session.
   */
  cancelSessionTasks(sessionId: string): string[] {
    const cancelled: string[] = [];
    const sessionQueue: string[] = [sessionId];
    const visited = new Set<string>([sessionId]);

    while (sessionQueue.length > 0) {
      const sid = sessionQueue.shift()!;
      for (const t of this.tasks.values()) {
        if (t.callbackSessionId !== sid) continue;
        if (t.subagentSessionId && !visited.has(t.subagentSessionId)) {
          visited.add(t.subagentSessionId);
          sessionQueue.push(t.subagentSessionId);
        }
        // Even a finished task can have a completion microtask queued. Stop
        // must suppress it before a subsequent run reuses this conversation.
        t.callbackConsumed = true;
        if (t.status === "running") cancelled.push(t.id);
      }
    }
    // Cancelling a child can itself cancel its descendants. Collect all IDs
    // before invoking handlers so the caller gets an accurate tree snapshot.
    for (const id of cancelled) this.cancelTask(id);
    return cancelled;
  }

  disposeAll() {
    for (const t of this.tasks.values()) {
      this.clearCheckpointTimer(t);
      t.callbackConsumed = true;
      if (t.status === "running") {
        try {
          t.cancelFn();
        } catch {
          // ignore
        }
        if (t.status === "running") {
          t.status = "cancelled";
          t.finishedAt = Date.now();
          t.error = "Disposed";
          t.resolveDone(this.toSnapshot(t));
        }
      }
    }
    this.tasks.clear();
  }

  /**
   * Blocks until target task(s) complete (all or any), checkpoint timeout expires
   * (defaults to 20 minutes), or signal aborts.
   * - Completed tasks are marked consumed so duplicate async callbacks never fire.
   * - Tasks still running when `timeoutMs` expires stay alive (NOT killed) with liveState
   *   snapshots so the model can inspect them and call `wait()` again to re-attach,
   *   or let background checkpoint/completion callbacks wake the session later.
   */
  async waitForTasks(params: {
    taskIds: string[];
    callbackSessionId: string;
    mode?: "all" | "any";
    timeoutMs?: number;
    signal?: AbortSignal;
  }): Promise<{
    timedOut: boolean;
    aborted: boolean;
    interjected: boolean;
    completed: TrackedTaskSnapshot[];
    stillRunning: TrackedTaskSnapshot[];
    missing: string[];
  }> {
    const mode = params.mode === "any" ? "any" : "all";
    const timeoutMs = Math.min(
      60 * 60 * 1000,
      Math.max(100, params.timeoutMs ?? DEFAULT_CHECKPOINT_INTERVAL_MS)
    );

    const requestedIds = Array.from(
      new Set(
        params.taskIds.length > 0
          ? params.taskIds
          : Array.from(this.tasks.values())
              .filter(
                (t) => t.callbackSessionId === params.callbackSessionId && t.status === "running"
              )
              .map((t) => t.id)
      )
    );

    const missing: string[] = [];
    const matched: InternalTask[] = [];
    for (const id of requestedIds) {
      const task = this.tasks.get(id);
      // Enforce session ownership so one session cannot wait/consume another session's tasks
      if (!task || task.callbackSessionId !== params.callbackSessionId) {
        missing.push(id);
      } else {
        matched.push(task);
      }
    }

    if (matched.length === 0) {
      return {
        timedOut: false,
        aborted: false,
        interjected: false,
        completed: [],
        stillRunning: [],
        missing,
      };
    }

    if (params.signal?.aborted) {
      return {
        timedOut: false,
        aborted: true,
        interjected: false,
        completed: [],
        stillRunning: matched.filter((t) => t.status === "running").map((t) => this.toSnapshot(t)),
        missing,
      };
    }

    const consumeCompleted = () => {
      for (const t of matched) {
        if (t.status !== "running") t.callbackConsumed = true;
      }
    };

    const alreadyDone = matched.filter((t) => t.status !== "running");
    if (
      (mode === "any" && alreadyDone.length > 0) ||
      (mode === "all" && alreadyDone.length === matched.length)
    ) {
      consumeCompleted();
      return {
        timedOut: false,
        aborted: false,
        interjected: false,
        completed: matched.filter((t) => t.status !== "running").map((t) => this.toSnapshot(t)),
        stillRunning: matched.filter((t) => t.status === "running").map((t) => this.toSnapshot(t)),
        missing,
      };
    }

    // Register active waiter synchronously BEFORE awaiting so `complete()` suppresses duplicate async callbacks
    for (const t of matched) {
      t.activeWaiters += 1;
      this.clearCheckpointTimer(t);
    }

    let timedOut = false;
    let aborted = false;
    let interjected = false;

    const waiter =
      mode === "any"
        ? Promise.race(matched.map((t) => t.donePromise)).then(() => {})
        : Promise.all(matched.map((t) => t.donePromise)).then(() => {});

    try {
      await new Promise<void>((resolve) => {
        let settled = false;
        const wakeSet =
          this.sessionWakeups.get(params.callbackSessionId) ?? new Set<() => void>();
        this.sessionWakeups.set(params.callbackSessionId, wakeSet);

        const done = () => {
          if (settled) return;
          settled = true;
          clearTimeout(timer);
          params.signal?.removeEventListener("abort", onAbort);
          wakeSet.delete(onInterject);
          if (wakeSet.size === 0) {
            this.sessionWakeups.delete(params.callbackSessionId);
          }
          resolve();
        };

        const onAbort = () => {
          aborted = true;
          done();
        };

        const onInterject = () => {
          interjected = true;
          done();
        };

        const timer = setTimeout(() => {
          timedOut = true;
          done();
        }, timeoutMs);
        timer.unref?.();

        if (params.signal?.aborted) {
          aborted = true;
          done();
          return;
        }
        wakeSet.add(onInterject);
        params.signal?.addEventListener("abort", onAbort, { once: true });
        void waiter.then(done);
      });
    } finally {
      for (const t of matched) {
        t.activeWaiters = Math.max(0, t.activeWaiters - 1);
        if (t.activeWaiters === 0 && t.status === "running") {
          this.scheduleCheckpoint(t);
        }
      }
      if (!aborted) {
        consumeCompleted();
      }
    }

    return {
      timedOut,
      aborted,
      interjected,
      completed: matched.filter((t) => t.status !== "running").map((t) => this.toSnapshot(t)),
      stillRunning: matched.filter((t) => t.status === "running").map((t) => this.toSnapshot(t)),
      missing,
    };
  }
}
