import { useLayoutEffect, useRef, type KeyboardEvent } from "react";
import { Check, GitBranch, Loader2, Pencil, Pin, PinOff, Trash2 } from "lucide-react";
import { CONVERSATION_TITLE_COLORS, type ConversationTitleColor } from "../../shared/contracts/agent";
import { useAppStore, useI18n } from "../store/useAppStore";

// The swatches use the same foreground as the title on each theme.
export const titleColorClasses: Record<ConversationTitleColor, string> = {
  red: "text-[#b91c31] dark:text-[#ff8585]",
  orange: "text-[#a14b00] dark:text-[#ffb469]",
  green: "text-[#237034] dark:text-[#7ad894]",
  teal: "text-[#066972] dark:text-[#54d4ce]",
  blue: "text-[#1d55b4] dark:text-[#83baff]",
  violet: "text-[#7040b8] dark:text-[#b9a0ff]",
  pink: "text-[#ad2265] dark:text-[#f694c8]",
};

export interface ConversationMenuAnchor {
  id: string;
  x: number;
  y: number;
  row: HTMLElement;
}

interface Props {
  anchor: ConversationMenuAnchor;
  pinned: boolean;
  titleColor?: ConversationTitleColor;
  onTitleColor: (color: ConversationTitleColor | undefined) => void;
  forking: boolean;
  dismiss: () => void;
  onFork: () => void;
  onPin: () => void;
  onRename: () => void;
  onDelete: () => void;
}

export function ConversationMenu({
  anchor, pinned, titleColor, onTitleColor, forking, dismiss, onFork, onPin, onRename, onDelete,
}: Props) {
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

  const chooseColor = (color?: ConversationTitleColor) => {
    onTitleColor(color);
    dismiss();
    anchor.row.focus({ preventScroll: true });
  };

  const actions = [
    { label: zh ? "创建分支" : "Fork conversation", icon: forking ? Loader2 : GitBranch, run: onFork, busy: forking },
    { label: pinned ? t.sidebar.unpin : t.sidebar.pin, icon: pinned ? PinOff : Pin, run: onPin },
    { label: t.sidebar.rename, icon: Pencil, run: onRename },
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
      {actions.map(({ label, icon: Icon, run, busy }) => (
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
          <Icon aria-hidden className={`h-3.5 w-3.5 ${busy ? "animate-spin" : ""}`} />
          {label}
        </button>
      ))}
      <div role="group" aria-label={t.sidebar.fontColor} className="my-1 border-y border-[var(--border-subtle)] px-1.5 py-1.5">
        <div className="flex items-center justify-between pl-1 text-[11.5px] text-[var(--text-secondary)]">
          <span>{t.sidebar.fontColor}</span>
          <button
            type="button"
            role="menuitemradio"
            aria-checked={!titleColor}
            tabIndex={-1}
            onClick={() => chooseColor()}
            className="flex h-6 items-center gap-1 rounded-md px-1.5 outline-none hover:bg-[var(--bg-hover)] hover:text-[var(--text-primary)] focus-visible:bg-[var(--bg-hover)]"
          >
            {!titleColor && <Check aria-hidden className="size-3" />}
            {t.sidebar.titleColors.default}
          </button>
        </div>
        <div className="flex justify-between">
          {CONVERSATION_TITLE_COLORS.map(color => (
            <button
              key={color}
              type="button"
              role="menuitemradio"
              aria-checked={titleColor === color}
              aria-label={t.sidebar.titleColors[color]}
              title={t.sidebar.titleColors[color]}
              tabIndex={-1}
              onClick={() => chooseColor(color)}
              className={`flex size-6 items-center justify-center rounded-md outline-none hover:bg-[var(--bg-hover)] focus-visible:ring-1 ${titleColorClasses[color]}`}
            >
              <span className="grid size-4 place-items-center rounded-full bg-current">
                {titleColor === color && <Check aria-hidden strokeWidth={3} className="size-3 text-[var(--bg-elevated)]" />}
              </span>
            </button>
          ))}
        </div>
      </div>
      <button
        type="button"
        role="menuitem"
        tabIndex={-1}
        onClick={() => {
          dismiss();
          onDelete();
        }}
        className="flex w-full items-center gap-2.5 rounded-lg px-2.5 py-2 text-left text-rose-600 outline-none hover:bg-rose-500/10 focus-visible:bg-rose-500/10 dark:text-rose-400"
      >
        <Trash2 aria-hidden className="size-3.5" />
        {t.sidebar.delete}
      </button>
    </div>
  );
}
