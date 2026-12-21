import { useEffect, useState } from "react";
import { Clock3, Loader2, RotateCw, WifiOff } from "lucide-react";
import type { ModelRetryState } from "../../types/agent";
import { agentDesktopBridge } from "../../services/desktopBridge";
import { useAppStore } from "../../store/useAppStore";

const reasons = {
  network: ["无法连接模型", "Cannot reach the model"],
  timeout: ["模型响应超时", "Model timed out"],
  interrupted: ["模型回复中断", "Response interrupted"],
  busy: ["模型服务繁忙", "Model service busy"],
  rate_limit: ["已触发限流", "Rate limit reached"],
};

export function InterruptedText({ text }: { text: string }) {
  const zh = useAppStore(s => s.locale === "zh-CN");
  return (
    <details className="my-2 rounded-lg bg-[var(--bg-subtle)] px-3 py-2 text-[12px] text-[var(--text-secondary)]">
      <summary className="cursor-pointer">{zh ? "查看断线前的未完成回复" : "View incomplete reply before disconnect"}</summary>
      <div className="mt-2 max-h-64 overflow-y-auto whitespace-pre-wrap [overflow-wrap:anywhere]">{text}</div>
    </details>
  );
}

export function ModelRetryNotice({ retry }: { retry: ModelRetryState }) {
  const zh = useAppStore(s => s.locale === "zh-CN");
  const [now, setNow] = useState(Date.now);
  const [clicked, setClicked] = useState<string>();
  const { id, attempt, maxRetries, kind, retryAt, canRetryNow } = retry;
  useEffect(() => {
    if (!retryAt) return;
    setNow(Date.now());
    const timer = window.setInterval(() => {
      const time = Date.now();
      setNow(time);
      if (time >= retryAt) window.clearInterval(timer);
    }, 500);
    return () => window.clearInterval(timer);
  }, [retryAt]);

  const seconds = Math.max(0, Math.ceil((retryAt - now) / 1000));
  const waiting = seconds > 0 && clicked !== id;
  const Icon = !waiting ? Loader2 : kind === "network" ? WifiOff : Clock3;
  const reconnect = async () => {
    setClicked(id);
    try {
      if (await agentDesktopBridge.retryModelNow(id)) return;
    } catch {
      // The main process still owns the timer if IPC was interrupted.
    }
    setClicked(undefined);
  };

  return (
    <div data-testid="model-retry" className="my-2 flex flex-wrap items-center gap-x-3 gap-y-2 rounded-xl border border-[var(--border-subtle)] bg-[var(--bg-subtle)] px-3 py-2.5 text-[12px] text-[var(--text-secondary)]">
      <div className="flex min-w-0 flex-1 items-center gap-2">
        <Icon aria-hidden size={15} className={waiting ? "shrink-0 text-amber-600 dark:text-amber-400" : "shrink-0 animate-spin"} />
        <div className="min-w-[8rem]">
          <div role="status" className="font-medium text-[var(--text-primary)]">
            {waiting ? reasons[kind][zh ? 0 : 1] : zh ? "正在重连模型…" : "Reconnecting…"}
          </div>
          <div className="text-[11.5px] tabular-nums">
            {waiting && (zh ? `${seconds} 秒后自动重连 · ` : `Retry in ${seconds}s · `)}
            {zh ? `第 ${attempt}/${maxRetries} 次` : `Attempt ${attempt}/${maxRetries}`}
          </div>
        </div>
      </div>
      {waiting && canRetryNow && (
        <button type="button" onClick={reconnect} className="inline-flex shrink-0 items-center gap-1.5 rounded-lg border border-[var(--border-subtle)] bg-[var(--bg-app)] px-2.5 py-1.5 font-medium text-[var(--text-primary)] hover:bg-[var(--bg-hover)]">
          <RotateCw aria-hidden size={12} />
          {zh ? "立即重连" : "Reconnect now"}
        </button>
      )}
    </div>
  );
}
