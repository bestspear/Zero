import { useEffect, useId, useRef, useState } from "react";
import { ChevronRight, Gauge } from "lucide-react";
import { compactionPercent, computeCompactionTriggerTokens, formatContextTokens } from "../../shared/compaction";
import { resolveConversationModel, useAppStore } from "../store/useAppStore";
import type { Conversation } from "../types/agent";
import { formatBytesCompact, formatUsageCost } from "../utils/usageFormatting";

type OpenMode = "hover" | "keyboard" | "pinned" | null;
interface Props {
  conversation: Pick<Conversation, "id" | "status" | "liveRetry" | "loopRound" | "modelId" | "providerId"> & { hasMessages: boolean };
  background: Conversation["status"];
}

export function SessionDashboard({ conversation, background }: Props) {
  const zh = useAppStore(s => s.locale === "zh-CN");
  const budgetExceeded = useAppStore(s => {
    const usage = s.usageSnapshot;
    return Boolean(
      (usage?.billing.dailyBudgetUsd && usage.todaySummary.costUsd >= usage.billing.dailyBudgetUsd) ||
      (usage?.billing.monthlyBudgetUsd && usage.monthSummary.costUsd >= usage.billing.monthlyBudgetUsd)
    );
  });
  const hasContext = useAppStore(s => Boolean(s.contextByConversation[conversation.id]));
  const showContext = useAppStore(s => s.setSidePaneTab);
  const showSettings = useAppStore(s => s.openSettingsTab);
  const restoreContext = useAppStore(s => s.restoreContextSnapshot);
  const [mode, setMode] = useState<OpenMode>(null);
  const root = useRef<HTMLDivElement>(null);
  const trigger = useRef<HTMLButtonElement>(null);
  const leaveTimer = useRef<number | undefined>(undefined);
  const panelId = useId();
  const label = zh ? "会话仪表盘" : "Session dashboard";
  const needsContext = !hasContext && conversation.status === "idle" && conversation.hasMessages;
  const open = mode !== null;
  const pinned = mode === "pinned";

  useEffect(() => {
    if (needsContext) void restoreContext(conversation.id);
  }, [conversation.id, needsContext, restoreContext]);

  useEffect(() => {
    if (!open) return;
    const close = () => setMode(null);
    const outside = (e: PointerEvent) => {
      if (!root.current?.contains(e.target as Node)) close();
    };
    const key = (e: KeyboardEvent) => {
      if (e.key === "Escape") {
        e.stopPropagation();
        if (root.current?.contains(document.activeElement)) trigger.current?.focus();
        close();
      } else if (e.metaKey || e.ctrlKey) close();
    };
    document.addEventListener("pointerdown", outside, true);
    document.addEventListener("keydown", key, true);
    window.addEventListener("blur", close);
    return () => {
      window.clearTimeout(leaveTimer.current);
      document.removeEventListener("pointerdown", outside, true);
      document.removeEventListener("keydown", key, true);
      window.removeEventListener("blur", close);
    };
  }, [open]);

  const actionClass = "flex flex-1 items-center justify-center gap-1 rounded-lg px-2 py-1.5 text-[var(--text-secondary)] hover:bg-[var(--bg-hover)] hover:text-[var(--text-primary)]";

  return (
    <div
      ref={root}
      className="no-drag relative"
      onMouseEnter={() => {
        window.clearTimeout(leaveTimer.current);
        setMode(previous => previous ?? "hover");
      }}
      onMouseLeave={() => {
        if (mode === "hover") leaveTimer.current = window.setTimeout(() =>
          setMode(previous => previous === "hover" ? null : previous), 150);
      }}
      onFocus={event => {
        if (event.target.matches(":focus-visible")) setMode(previous => previous === "pinned" ? previous : "keyboard");
      }}
      onBlur={event => {
        if (event.relatedTarget && !event.currentTarget.contains(event.relatedTarget)) setMode(null);
      }}
    >
      <button
        ref={trigger}
        type="button"
        aria-label={label}
        aria-expanded={open}
        aria-controls={open ? panelId : undefined}
        aria-pressed={pinned}
        onClick={() => setMode(pinned ? null : "pinned")}
        className={`relative grid size-7 place-items-center rounded-lg transition hover:bg-[var(--bg-hover)] hover:text-[var(--text-primary)] ${open
          ? "bg-[var(--bg-active)] text-[var(--text-primary)]"
          : "text-[var(--text-secondary)]"}`}
      >
        <Gauge aria-hidden size={17} />
        {budgetExceeded && <span className="absolute top-0.5 right-0.5 size-1.5 rounded-full bg-rose-500" />}
      </button>
      {open && (
        <div className="absolute top-full -right-8 z-40 w-[302px] pt-2.5">
          <section
            id={panelId}
            aria-label={label}
            className="no-drag overflow-hidden rounded-xl border border-[var(--border-strong)] bg-[var(--bg-elevated)] text-[12px] text-[var(--text-primary)] tabular-nums shadow-[var(--shadow-popover)]"
          >
            <div className="space-y-3 px-4 py-3.5">
              <div className="flex items-center justify-between">
                <h2 className="text-[13px] font-semibold">{label}</h2>
                <ActivityStatus conversation={conversation} background={background} />
              </div>
              <SessionMetrics conversation={conversation} />
              {budgetExceeded && <p className="text-rose-600 dark:text-rose-400">{zh ? "已达到每日或每月预算" : "Daily or monthly budget reached"}</p>}
            </div>
            <div className="flex gap-1 border-t border-[var(--border-subtle)] p-1.5">
              <button type="button" className={actionClass} onClick={() => { setMode(null); showContext("trace"); }}>
                {zh ? "上下文详情" : "Context details"} <ChevronRight aria-hidden size={13} />
              </button>
              <button type="button" className={actionClass} onClick={() => { setMode(null); showSettings("usage"); }}>
                {zh ? "计费与流量" : "Usage & billing"} <ChevronRight aria-hidden size={13} />
              </button>
            </div>
          </section>
        </div>
      )}
    </div>
  );
}

function ActivityStatus({ conversation, background }: Props) {
  const zh = useAppStore(s => s.locale === "zh-CN");
  const waiting = conversation.status === "waiting_approval" || background === "waiting_approval";
  const running = conversation.status !== "idle" || background !== "idle";
  const dot = waiting || conversation.liveRetry ? "bg-amber-500" : running ? "bg-emerald-500" : "bg-[var(--text-muted)]";
  let label = zh ? "空闲" : "Idle";
  if (waiting) label = zh ? "待审批" : "Approval needed";
  else if (conversation.liveRetry) label = zh ? "等待重连" : "Reconnecting";
  else if (conversation.status === "running") label = zh ? "运行中" : "Running";
  else if (background === "running") label = zh ? "后台运行中" : "In background";

  return (
    <span className="flex items-center gap-1.5 text-[11.5px] text-[var(--text-secondary)]">
      <span className={`size-1.5 rounded-full ${dot}`} />
      {label}
    </span>
  );
}

function SessionMetrics({ conversation }: Pick<Props, "conversation">) {
  const zh = useAppStore(s => s.locale === "zh-CN");
  const snapshot = useAppStore(s => s.usageSnapshot);
  const context = useAppStore(s => s.contextByConversation[conversation.id]);
  const config = useAppStore(s => s.agentConfig);
  const usage = snapshot?.sessionTotals[conversation.id];
  const active = conversation.status !== "idle";

  // Empty chats have a configured window but no prompt measurement yet.
  const capacity = context?.contextWindowTokens ??
    resolveConversationModel(conversation, config)?.effectiveContextWindowTokens ?? config?.contextWindowTokens;
  const used = context?.totalTokens ?? (conversation.hasMessages ? undefined : 0);
  const percent = capacity && used !== undefined ? used * 100 / capacity : undefined;
  const threshold = context?.compactionThreshold ?? config?.compactionThreshold;
  const limit = context?.compactionTriggerTokens ??
    (capacity && threshold !== undefined ? computeCompactionTriggerTokens(capacity, threshold) : undefined);
  const round = conversation.loopRound;
  const roundText = round
    ? (zh ? `第 ${round} 轮` : `Round ${round}`)
    : active ? (zh ? "准备中" : "Starting") : (zh ? "0 轮" : "0 rounds");
  const locale = zh ? "zh-CN" : "en-US";
  const number = (n: number) => n.toLocaleString(locale);
  const tokenFormatter = new Intl.NumberFormat(locale, { minimumFractionDigits: 2, maximumFractionDigits: 6 });
  const tokenMillions = (n: number) => `${tokenFormatter.format(n / 1_000_000)}M`;

  return (
    <>
      <div>
        <div className="flex items-center justify-between">
          <span>{zh ? "上下文占用" : "Context"}</span>
          <span
            className="text-[var(--text-secondary)]"
            title={used !== undefined && capacity ? `${number(used)} / ${number(capacity)} tokens` : undefined}
          >
            {used === undefined ? "—" : formatContextTokens(used)} / {capacity ? formatContextTokens(capacity) : "—"}
            <strong className="ml-2 font-medium text-[var(--text-primary)]">
              {percent === undefined ? "—" : `${Number(percent.toFixed(1))}%`}
            </strong>
          </span>
        </div>
        <div className="relative my-2 h-1.5 rounded-full bg-[var(--bg-active)]" aria-hidden>
          <div
            className={`h-full rounded-full transition-[width] ${limit && used !== undefined && used >= limit ? "bg-amber-500" : "bg-teal-600 dark:bg-teal-400"}`}
            style={{ width: `${Math.min(100, percent ?? 0)}%` }}
          />
          {threshold !== undefined && (
            <div className="absolute -top-0.5 h-2.5 w-px bg-[var(--text-secondary)]" style={{ left: `${threshold * 100}%` }} />
          )}
        </div>
        <div className="flex items-center justify-between text-[11.5px] text-[var(--text-secondary)]">
          <span>{zh ? "自动压缩触发" : "Auto-compact at"}</span>
          <span title={limit ? `${number(limit)} tokens` : undefined}>
            {limit ? formatContextTokens(limit) : "—"}
            {threshold !== undefined && ` · ${compactionPercent(threshold)}%`}
          </span>
        </div>
      </div>
      <dl className="grid grid-cols-[1fr_auto] gap-x-2 gap-y-2 border-t border-[var(--border-subtle)] pt-3 [&>dt]:text-[var(--text-secondary)] [&>dd]:text-right">
        <dt>Agent Loop</dt>
        <dd>{!active && round && <span className="text-[var(--text-secondary)]">{zh ? "上次 · " : "Last run · "}</span>}{roundText}</dd>
        <dt>{zh ? "累计用量" : "Total usage"}</dt>
        <dd title={snapshot ? `${number(usage?.totalTokens ?? 0)} tokens` : undefined}>
          {snapshot ? tokenMillions(usage?.totalTokens ?? 0) : "—"}
        </dd>
        <dt>{zh ? "调用与流量" : "Calls & traffic"}</dt>
        <dd>{snapshot ? `${number(usage?.requests ?? 0)}${zh ? " 次" : ""} · ${formatBytesCompact(usage?.totalBytes ?? 0)}` : "—"}</dd>
        <dt>{zh ? "预估费用" : "Estimated cost"}</dt>
        <dd>{snapshot ? formatUsageCost(usage, snapshot.billing, zh) : "—"}</dd>
      </dl>
    </>
  );
}
