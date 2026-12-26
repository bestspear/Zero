import { useLayoutEffect, useRef, type KeyboardEvent, type ReactNode } from "react";
import { Trash2, type LucideIcon } from "lucide-react";
import { useAppStore } from "../store/useAppStore";

export interface SidebarMenuAnchor {
  id: string;
  x: number;
  y: number;
  row: HTMLElement;
}

interface Props {
  anchor: SidebarMenuAnchor;
  label: string;
  actions?: { label: string; icon: LucideIcon; run: () => void; busy?: boolean }[];
  children?: ReactNode;
  deleteLabel?: string;
  onDelete?: () => void;
  dismiss: () => void;
}

export function SidebarMenu({ anchor, label, actions, children, deleteLabel, onDelete, dismiss }: Props) {
  const fullBrowser = useAppStore(s => s.browserFullView);
  const menu = useRef<HTMLDivElement>(null);

  useLayoutEffect(() => {
    const el = menu.current!;
    // A full-view native browser sits on top of the renderer outside the sidebar.
    const trigger = anchor.row instanceof HTMLButtonElement ? anchor.row : null;
    const sidebar = fullBrowser || trigger ? anchor.row.closest("aside")?.getBoundingClientRect() : undefined;
    const right = sidebar?.right ?? window.innerWidth;
    el.style.maxWidth = (sidebar?.width ?? window.innerWidth) - 16 + "px";
    const { width, height } = el.getBoundingClientRect();
    const left = Math.min(trigger ? anchor.x - width / 2 : anchor.x, right - width - 8);
    const above = trigger ? trigger.getBoundingClientRect().top - 4 : anchor.y;
    const top = anchor.y + height + 8 > window.innerHeight ? above - height : anchor.y;
    el.style.left = Math.max(8, left) + "px";
    el.style.top = Math.max(8, top) + "px";
    const selected = trigger && el.querySelector<HTMLButtonElement>('button[aria-checked="true"]');
    (selected || el.querySelector<HTMLButtonElement>("button:not(:disabled)"))?.focus({ preventScroll: true });

    const outside = (event: PointerEvent) => {
      if (trigger?.contains(event.target as Node)) return; // The button toggles its own menu.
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
    const horizontal = event.key === "ArrowLeft" || event.key === "ArrowRight";
    const selector = horizontal ? '[role="menuitemradio"]' : "button:not(:disabled)";
    const buttons = Array.from(event.currentTarget.querySelectorAll<HTMLButtonElement>(selector));
    const index = buttons.indexOf(event.target as HTMLButtonElement);
    if (index < 0) return;
    let next: number;
    switch (event.key) {
      case "ArrowRight":
      case "ArrowDown": next = (index + 1) % buttons.length; break;
      case "ArrowLeft":
      case "ArrowUp": next = (index + buttons.length - 1) % buttons.length; break;
      case "Home": next = 0; break;
      case "End": next = buttons.length - 1; break;
      default: return;
    }
    event.preventDefault();
    buttons[next]?.focus({ preventScroll: true });
  };

  return (
    <div
      ref={menu}
      role="menu"
      aria-label={label}
      onContextMenu={event => event.preventDefault()}
      onKeyDown={handleKeys}
      style={{ boxShadow: "var(--shadow-popover)" }}
      className="no-drag fixed z-40 w-max min-w-48 rounded-xl border border-[var(--border-strong)] bg-[var(--bg-elevated)] p-1 text-[12.5px]"
    >
      {actions?.map(({ label, icon: Icon, run, busy }) => (
        <button
          key={label}
          type="button"
          role="menuitem"
          tabIndex={-1}
          disabled={busy}
          onClick={() => {
            dismiss();
            run();
          }}
          className="flex w-full items-center gap-2.5 rounded-lg px-2.5 py-2 text-left text-[var(--text-primary)] outline-none hover:bg-[var(--bg-hover)] focus-visible:bg-[var(--bg-hover)] disabled:opacity-50"
        >
          <Icon aria-hidden className={`size-3.5 shrink-0 ${busy ? "animate-spin" : ""}`} />
          {label}
        </button>
      ))}
      {children ?? (onDelete && <div className="my-1 border-t border-[var(--border-subtle)]" />)}
      {onDelete && <button
        type="button"
        role="menuitem"
        tabIndex={-1}
        onClick={() => {
          dismiss();
          onDelete();
        }}
        className="flex w-full items-center gap-2.5 rounded-lg px-2.5 py-2 text-left text-rose-600 outline-none hover:bg-rose-500/10 focus-visible:bg-rose-500/10 dark:text-rose-400"
      >
        <Trash2 aria-hidden className="size-3.5 shrink-0" />
        {deleteLabel}
      </button>}
    </div>
  );
}
