import { Check, GitBranch, Loader2, Pencil, Pin, PinOff } from "lucide-react";
import { SidebarMenu, type SidebarMenuAnchor } from "./SidebarMenu";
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

interface Props {
  anchor: SidebarMenuAnchor;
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
    <SidebarMenu
      anchor={anchor}
      label={zh ? "会话操作" : "Conversation actions"}
      actions={actions}
      deleteLabel={t.sidebar.delete}
      onDelete={onDelete}
      dismiss={dismiss}
    >
      <div role="group" aria-label={t.sidebar.conversationLabel} className="my-1 border-y border-[var(--border-subtle)] px-1.5 py-1.5">
        <div className="flex items-center justify-between pl-1 text-[11.5px] text-[var(--text-secondary)]">
          <span>{t.sidebar.conversationLabel}</span>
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
    </SidebarMenu>
  );
}
