import React, { Suspense } from "react";
import { useAppStore, useI18n } from "../store/useAppStore";

function PanelError({ close }: { close: () => void }) {
  const zh = useAppStore(s => s.locale === "zh-CN");
  const t = useI18n();
  return (
    <div role="alert" className="fixed top-12 left-1/2 z-[100] flex max-w-[85vw] -translate-x-1/2 items-center gap-4 rounded-xl border border-[var(--border-strong)] bg-[var(--bg-elevated)] px-4 py-3 text-[13px] shadow-lg">
      <span>{zh ? "面板加载失败。请关闭面板后重试，若仍失败请重启 Zero。" : "Panel unavailable. Reopen it or restart Zero if this persists."}</span>
      <button type="button" onClick={close} className="shrink-0 rounded-md bg-[var(--accent)] px-3 py-1 text-[var(--accent-fg)]">
        {t.common.close}
      </button>
    </div>
  );
}

// Escape must work from the first frame, including while a dialog chunk is
// loading. Once mounted, the dialog owns Escape and its save-before-close logic.
function PendingDialog({ close }: { close: () => void }) {
  const overlay = React.useRef<HTMLDivElement>(null);
  React.useLayoutEffect(() => {
    // Do not deliver Enter or paste to the composer behind a loading modal.
    overlay.current?.focus({ preventScroll: true });
    const cancel = (event: KeyboardEvent) => {
      if (event.key !== "Escape" || event.isComposing) return;
      event.preventDefault();
      event.stopPropagation();
      close();
    };
    window.addEventListener("keydown", cancel, true);
    return () => window.removeEventListener("keydown", cancel, true);
  }, [close]);

  return <div ref={overlay} tabIndex={-1} aria-busy="true" className="fixed inset-0 z-50 outline-none" />;
}

// A failed inspector or optional dialog must leave the session and composer mounted.
export class PanelBoundary extends React.Component<React.PropsWithChildren<{
  close: () => void;
  dialog?: boolean;
}>> {
  state = { failed: false };

  static getDerivedStateFromError() {
    return { failed: true };
  }

  render() {
    if (this.state.failed) return <PanelError close={this.props.close} />;
    const fallback = this.props.dialog ? <PendingDialog close={this.props.close} /> : null;
    return <Suspense fallback={fallback}>{this.props.children}</Suspense>;
  }
}
