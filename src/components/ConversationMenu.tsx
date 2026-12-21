import { useLayoutEffect, useRef, type KeyboardEvent } from "react";
import { GitBranch, Loader2, Pencil, Pin, PinOff, Trash2 } from "lucide-react";
import { useAppStore, useI18n } from "../store/useAppStore";

export interface ConversationMenuAnchor {
  id: string;
  x: number;
  y: number;
  row: HTMLElement;
}

interface Props {
  anchor: ConversationMenuAnchor;
  pinned: boolean;
  forking: boolean;
  dismiss: () => void;
  onFork: () => void;
  onPin: () => void;
  onRename: () => void;
  onDelete: () => void;
}

export function ConversationMenu({ anchor, pinned, forking, dismiss, onFork, onPin, onRename, onDelete }: Props) {
  const t = useI18n();
  const zh = useAppStore(s => s.locale === "zh-CN");
  const fullBrowser = useAppStore(s => s.browserFullView);
  const menu = useRef<HTMLDivElement>(null);

  useLayoutEffect(() => {
    const el = menu.current!;
    const { width, height } = el.getBoundingClientRect();
    // A full-view native browser sits on top of the renderer outside the sidebar.
    const right = fullBrowser ? anchor.row.closest("aside")?.getBoundingClientRect().right : undefined;
    const left = Math.min(anchor.x, (right ?? window.innerWidth) - width - 8);
    const top = anchor.y + height + 8 > window.innerHeight ? anchor.y - height : anchor.y;
    el.style.left = Math.max(8, left) + "px";
    el.style.top = Math.max(8, top) + "px";
    el.querySelector<HTMLButtonElement>("button:not(:disabled)")?.focus({ preventScroll: true });

    const outside = (event: PointerEvent) => {
      if (!el.contains(event.target as Node)) dismiss();
    };
    document.addEventListener("pointerdown", outside, true);
    window.addEventListener("blur", dismiss);
    window.addEventListener("resize", dismiss);
    return () => {
      document.removeEventListener("pointerdown", outside, true);
      window.removeEventListener("blur", dismiss);
      window.removeEventListener("resize", dismiss);
    };
  }, [anchor, fullBrowser, dismiss]);

  const handleKeys = (event: KeyboardEvent<HTMLDivElement>) => {
    if (event.key === "Escape" || event.key === "Tab") {
      event.stopPropagation();
      if (event.key === "Escape") event.preventDefault();
      dismiss();
      anchor.row.focus({ preventScroll: true });
      return;
    }
    if (event.metaKey || event.ctrlKey) {
      dismiss();
      return;
    }
    const buttons = Array.from(event.currentTarget.querySelectorAll<HTMLButtonElement>("button:not(:disabled)"));
    const index = buttons.indexOf(event.target as HTMLButtonElement);
    let next: number;
    switch (event.key) {
      case "ArrowDown": next = (index + 1) % buttons.length; break;
      case "ArrowUp": next = (index + buttons.length - 1) % buttons.length; break;
      case "Home": next = 0; break;
      case "End": next = buttons.length - 1; break;
      default: return;
    }
    event.preventDefault();
    buttons[next]?.focus({ preventScroll: true });
  };

  const actions = [
    { label: zh ? "创建分支" : "Fork conversation", icon: forking ? Loader2 : GitBranch, run: onFork, busy: forking },
    { label: pinned ? t.sidebar.unpin : t.sidebar.pin, icon: pinned ? PinOff : Pin, run: onPin },
    { label: t.sidebar.rename, icon: Pencil, run: onRename },
    { label: t.sidebar.delete, icon: Trash2, run: onDelete, danger: true },
  ];

  return (
    <div
      ref={menu}
      role="menu"
      aria-label={zh ? "会话操作" : "Conversation actions"}
      onContextMenu={event => event.preventDefault()}
      onKeyDown={handleKeys}
      style={{ boxShadow: "var(--shadow-popover)" }}
      className="no-drag fixed z-40 w-48 rounded-xl border border-[var(--border-strong)] bg-[var(--bg-elevated)] p-1 text-[12.5px]"
    >
      {actions.map(({ label, icon: Icon, run, danger, busy }) => (
        <div role="none" key={label} className={danger ? "mt-1 border-t border-[var(--border-subtle)] pt-1" : undefined}>
          <button
            type="button"
            role="menuitem"
            tabIndex={-1}
            disabled={busy}
            onClick={() => {
              dismiss();
              run();
            }}
            className={`flex w-full items-center gap-2.5 rounded-lg px-2.5 py-2 text-left outline-none disabled:opacity-50 ${
              danger
                ? "text-rose-600 hover:bg-rose-500/10 focus-visible:bg-rose-500/10 dark:text-rose-400"
                : "text-[var(--text-primary)] hover:bg-[var(--bg-hover)] focus-visible:bg-[var(--bg-hover)]"
            }`}
          >
            <Icon aria-hidden className={`h-3.5 w-3.5 ${busy ? "animate-spin" : ""}`} />
            {label}
          </button>
        </div>
      ))}
    </div>
  );
}
