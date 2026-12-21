import React, { useEffect, useMemo, useState } from "react";
import {
  BarChart3,
  Folder,
  Gauge,
  Loader2,
  PanelLeftOpen,
  PanelRightClose,
  PanelRightOpen,
  PauseCircle,
  Plus,
  Square,
} from "lucide-react";
import { isMacDesktop } from "../services/desktopBridge";
import { backgroundActivity } from "../store/conversationActivity";
import { useAppStore, useI18n } from "../store/useAppStore";
import { formatBytesCompact, formatCost, formatTokensCompact } from "./UsageBillingPanel";

export const TopBar: React.FC = () => {
  const t = useI18n();
  const sidebarOpen = useAppStore((s) => s.sidebarOpen);
  const toggleSidebar = useAppStore((s) => s.toggleSidebar);
  const sidePaneOpen = useAppStore((s) => s.sidePaneOpen);
  const toggleSidePane = useAppStore((s) => s.toggleSidePane);
  const setSidePaneTab = useAppStore((s) => s.setSidePaneTab);
  const createConversation = useAppStore((s) => s.createConversation);
  const renameConversation = useAppStore((s) => s.renameConversation);
  const cancelActiveRun = useAppStore((s) => s.cancelActiveRun);
  const locale = useAppStore((s) => s.locale);
  const workspace = useAppStore((s) => s.workspace);
  const conversations = useAppStore((s) => s.conversations);
  const activeConversationId = useAppStore((s) => s.activeConversationId);
  const runningTasks = useAppStore((s) => s.runningTasks);
  const subagents = useAppStore((s) => s.subagentsById);
  const openSubagentInSidePane = useAppStore((s) => s.openSubagentInSidePane);
  const usageSnapshot = useAppStore((s) => s.usageSnapshot);
  const openSettingsTab = useAppStore((s) => s.openSettingsTab);

  const activeConv = conversations.find((c) => c.id === activeConversationId);
  const sessionUsage = usageSnapshot?.sessionTotals?.[activeConversationId];
  const context = useAppStore((s) => s.contextByConversation[activeConversationId]);
  const restoreContext = useAppStore((s) => s.restoreContextSnapshot);
  const needsContext = !context && activeConv?.status === "idle" && Boolean(activeConv.messages?.length);
  useEffect(() => {
    if (needsContext) void restoreContext(activeConversationId);
  }, [activeConversationId, needsContext, restoreContext]);
  const budgetExceeded = Boolean(
    (usageSnapshot?.billing.dailyBudgetUsd &&
      usageSnapshot.todaySummary.costUsd >= usageSnapshot.billing.dailyBudgetUsd) ||
      (usageSnapshot?.billing.monthlyBudgetUsd &&
        usageSnapshot.monthSummary.costUsd >= usageSnapshot.billing.monthlyBudgetUsd)
  );
  const activity = useMemo(() => backgroundActivity(runningTasks, subagents), [runningTasks, subagents]);
  const waitingSubagentId = activity.waitingApproval.get(activeConversationId);
  const primaryWaiting = activeConv?.status === "waiting_approval";
  const hasActivity = activeConv && (activeConv.status !== "idle" || activity.running.has(activeConv.id));
  const isZh = locale === "zh-CN";
  const showApproval = () => {
    const sessionId = primaryWaiting ? activeConversationId : waitingSubagentId;
    if (!sessionId) return;
    if (!primaryWaiting) openSubagentInSidePane(sessionId);
    requestAnimationFrame(() => {
      document.querySelector(`[data-pending-approval="${CSS.escape(sessionId)}"]`)
        ?.scrollIntoView({ block: "center" });
    });
  };
  const [editingTitle, setEditingTitle] = useState(false);
  const [draft, setDraft] = useState("");

  useEffect(() => {
    setEditingTitle(false);
  }, [activeConversationId]);

  const beginEdit = () => {
    if (!activeConv) return;
    setDraft(activeConv.title);
    setEditingTitle(true);
  };

  const commitEdit = () => {
    if (activeConv && draft.trim()) {
      renameConversation(activeConv.id, draft);
    }
    setEditingTitle(false);
  };

  return (
    <header
      data-tauri-drag-region
      className={`@container flex h-11 shrink-0 items-center justify-between gap-2 border-b border-[var(--border-subtle)] bg-[var(--bg-surface)] pr-3 ${
        sidebarOpen ? "pl-3.5" : isMacDesktop() ? "pl-[76px]" : "pl-3"
      }`}
    >
      {/* Left: Collapsed sidebar controls + Editable Title + Workspace chip */}
      <div className="flex min-w-0 flex-1 items-center gap-2 overflow-hidden">
        {!sidebarOpen && (
          <div className="flex shrink-0 items-center gap-1">
            <button
              type="button"
              onClick={toggleSidebar}
              title={t.topBar.expandSidebar}
              className="flex h-7 w-7 items-center justify-center rounded-lg text-[var(--text-secondary)] transition hover:bg-[var(--bg-hover)] hover:text-[var(--text-primary)]"
            >
              <PanelLeftOpen className="h-4 w-4" />
            </button>
            <button
              type="button"
              onClick={() => createConversation()}
              title={t.topBar.newConversation}
              className="flex h-7 w-7 items-center justify-center rounded-lg text-[var(--text-secondary)] transition hover:bg-[var(--bg-hover)] hover:text-[var(--text-primary)]"
            >
              <Plus className="h-4 w-4" />
            </button>
            <div className="mx-1 h-4 w-[1px] bg-[var(--border-subtle)]" />
          </div>
        )}

        {editingTitle ? (
          <input
            autoFocus
            value={draft}
            onChange={(e) => setDraft(e.target.value)}
            onBlur={commitEdit}
            onKeyDown={(e) => {
              if (e.nativeEvent.isComposing || e.keyCode === 229) return;
              if (e.key === "Enter") commitEdit();
              if (e.key === "Escape") setEditingTitle(false);
            }}
            className="w-56 max-w-full rounded-md bg-[var(--bg-subtle)] px-2 py-0.5 text-[13px] font-medium text-[var(--text-primary)] outline-none ring-1 ring-[var(--border-focus)]"
          />
        ) : (
          <button
            type="button"
            onClick={beginEdit}
            title={t.topBar.renameHint}
            className="min-w-0 truncate rounded-md px-1.5 py-0.5 text-left text-[13px] font-medium text-[var(--text-primary)] transition hover:bg-[var(--bg-hover)]"
          >
            {activeConv?.title ?? "Zero"}
          </button>
        )}

        <button
          type="button"
          onClick={() => setSidePaneTab("files")}
          className="hidden shrink-0 items-center gap-1 rounded-md px-1.5 py-0.5 text-[12px] text-[var(--text-muted)] transition hover:bg-[var(--bg-hover)] hover:text-[var(--text-primary)] @[680px]:inline-flex"
        >
          <Folder className="h-3 w-3" />
          <span className="max-w-[120px] truncate">{workspace.name}</span>
        </button>
      </div>

      {/* Background commands can outlive the foreground turn. Always keep Stop reachable. */}
      {hasActivity && (
        <div className="no-drag flex max-w-[min(340px,64%)] shrink-0 items-center gap-2 rounded-full border border-[var(--border-subtle)] bg-[var(--bg-subtle)] py-0.5 pr-1 pl-2.5 text-[11.5px] text-[var(--text-secondary)]">
          {primaryWaiting || waitingSubagentId ? (
            <button
              type="button"
              onClick={showApproval}
              className="inline-flex min-w-0 items-center gap-1.5 text-amber-700 hover:underline dark:text-amber-400"
            >
              <PauseCircle className="h-3 w-3 shrink-0" />
              <span className="truncate">
                {primaryWaiting
                  ? isZh ? "查看待审批操作" : "Review approval"
                  : isZh ? "子 Agent 待审批" : "Review subagent approval"}
              </span>
            </button>
          ) : (
            <>
              <Loader2 className="h-3 w-3 shrink-0 animate-spin text-[var(--text-muted)]" />
              <span className="truncate" title={activeConv.liveFocus}>
                {activeConv.status === "idle"
                  ? isZh ? "后台任务运行中" : "Background tasks running"
                  : activeConv.liveFocus || (isZh ? "任务执行中..." : "Running...")}
              </span>
            </>
          )}
          <button
            key={activeConv.id}
            type="button"
            onClick={() => void cancelActiveRun()}
            title={t.composer.stopRun}
            aria-label={t.composer.stopRun}
            className="no-drag flex h-6 w-6 shrink-0 items-center justify-center rounded-full bg-[var(--bg-elevated)] text-[var(--text-primary)] transition hover:bg-rose-500/20 hover:text-rose-400"
          >
            <Square className="h-2.5 w-2.5 fill-current" />
          </button>
        </div>
      )}

      {/* Current prompt occupancy and the cumulative usage ledger are separate. */}
      <div className="flex shrink-0 items-center gap-1">
        {context?.compactionTriggerTokens && (
          <button
            type="button"
            onClick={() => setSidePaneTab("trace")}
            title={
              (isZh ? "上下文占用 " : "Context ") + context.totalTokens.toLocaleString() +
              " / " + context.contextWindowTokens.toLocaleString() +
              (isZh ? " · 自动压缩触发 " : " · Auto-compact at ") +
              context.compactionTriggerTokens.toLocaleString() + " tokens"
            }
            className="no-drag hidden h-7 items-center gap-1 rounded-lg px-1.5 text-[11px] tabular-nums text-[var(--text-muted)] hover:bg-[var(--bg-hover)] hover:text-[var(--text-primary)] @[800px]:inline-flex"
          >
            <Gauge size={14} />
            {isZh ? "上下文" : "Context"} {Math.floor(context.totalTokens * 100 / context.contextWindowTokens)}%
          </button>
        )}
        <button
          type="button"
          onClick={() => openSettingsTab("usage")}
          title={
            sessionUsage && usageSnapshot
              ? isZh
                ? `本会话累计 ${formatCost(sessionUsage.costUsd, usageSnapshot.billing)} · ${formatTokensCompact(sessionUsage.totalTokens)} tokens · ${formatBytesCompact(sessionUsage.totalBytes)} 流量 · ${sessionUsage.requests} 次调用（点击查看计费与流量统计）`
                : `Session total ${formatCost(sessionUsage.costUsd, usageSnapshot.billing)} · ${formatTokensCompact(sessionUsage.totalTokens)} tokens · ${formatBytesCompact(sessionUsage.totalBytes)} traffic · ${sessionUsage.requests} calls (click for Usage & Billing)`
              : isZh
                ? "计费与流量统计"
                : "Usage & Billing"
          }
          className={`no-drag hidden h-7 items-center gap-1.5 rounded-lg border px-2 font-mono text-[11px] transition @[560px]:inline-flex ${
            budgetExceeded
              ? "border-rose-500/40 bg-rose-500/10 text-rose-400 hover:bg-rose-500/20"
              : "border-transparent text-[var(--text-muted)] hover:border-[var(--border-subtle)] hover:bg-[var(--bg-hover)] hover:text-[var(--text-primary)]"
          }`}
        >
          <BarChart3 className="h-3.5 w-3.5 shrink-0" />
          {sessionUsage && usageSnapshot ? (
            <>
              <span>{formatCost(sessionUsage.costUsd, usageSnapshot.billing)}</span>
              <span className="opacity-35">·</span>
              <span>{isZh ? "累计" : "Total"} {formatTokensCompact(sessionUsage.totalTokens)}</span>
            </>
          ) : (
            <span className="font-sans text-[11.5px]">{isZh ? "统计" : "Usage"}</span>
          )}
        </button>

        <button
          type="button"
          onClick={toggleSidePane}
          title={t.topBar.toggleSidePane}
          className={`flex h-7 w-7 items-center justify-center rounded-lg transition ${
            sidePaneOpen
              ? "bg-[var(--bg-active)] text-[var(--text-primary)]"
              : "text-[var(--text-muted)] hover:bg-[var(--bg-hover)] hover:text-[var(--text-primary)]"
          }`}
        >
          {sidePaneOpen ? (
            <PanelRightClose className="h-4 w-4" />
          ) : (
            <PanelRightOpen className="h-4 w-4" />
          )}
        </button>
      </div>
    </header>
  );
};
