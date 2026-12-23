import { useEffect, useState } from "react";
import { Bell, Check, Volume2, X } from "lucide-react";
import { create } from "zustand";
import { watchTaskCompletions, type CompletedTask } from "../store/taskCompletions";
import { useAppStore } from "../store/useAppStore";

type Preference = "banner" | "sound";
const key = (name: Preference) => `zero.completion.${name}`;
function enabled(name: Preference) {
  try {
    return localStorage.getItem(key(name)) !== "off";
  } catch {
    return true;
  }
}
const usePreferences = create(() => ({ banner: enabled("banner"), sound: enabled("sound") }));

function toggle(name: Preference) {
  const next = !usePreferences.getState()[name];
  usePreferences.setState({ [name]: next });
  try {
    localStorage.setItem(key(name), next ? "on" : "off");
  } catch {
    // Still respect the user's choice for this window.
  }
}

let chime: HTMLAudioElement | undefined;
async function playChime() {
  try {
    chime ??= new Audio(new URL("../assets/task-complete.mp3", import.meta.url).href);
    if (!chime.paused) return;
    chime.volume = 0.6;
    await chime.play();
  } catch {
    // A missing audio device or a playback restriction must not interrupt the notification.
  }
}

function openConversation(id: string) {
  const state = useAppStore.getState();
  if (!state.conversations.some(c => c.id === id)) return;
  state.selectConversation(id);
  requestAnimationFrame(() => {
    if (useAppStore.getState().activeConversationId !== id) return;
    const turns = document.querySelectorAll("main [data-assistant-turn]");
    turns[turns.length - 1]?.scrollIntoView({ block: "end" });
  });
}

export function CompletionNotifications() {
  const [notices, setNotices] = useState<CompletedTask[]>([]);
  const current = notices[0];
  const title = useAppStore(s => current && s.conversations.find(c =>
    c.id === current.conversationId && c.status === "idle")?.title);
  const covered = useAppStore(s => s.settingsOpen || s.commandPaletteOpen || s.addProjectModalOpen || !!s.filePreviewTarget);
  const zh = useAppStore(s => s.locale === "zh-CN");
  const banner = usePreferences(s => s.banner);
  const [paused, setPaused] = useState(false);

  useEffect(() => {
    const shell = window.zeroDesktop?.shell;
    const unsubscribe = shell?.onTaskCompletionClick?.(openConversation);
    let disposed = false;
    const stop = watchTaskCompletions(async task => {
      const prefs = usePreferences.getState();
      if (prefs.sound) void playChime();
      if (!prefs.banner) return;
      const native = await shell?.notifyTaskCompletion?.(
        task.conversationId, useAppStore.getState().locale === "zh-CN"
      ).catch(() => false);
      if (disposed || native || !usePreferences.getState().banner) return;
      setNotices(previous => [...previous.filter(n => n.conversationId !== task.conversationId), task]);
    });
    return () => {
      disposed = true;
      stop();
      unsubscribe?.();
    };
  }, []);

  const dismiss = () => {
    setPaused(false);
    setNotices(previous => previous.slice(1));
  };
  useEffect(() => {
    if (!current) return;
    if (!banner) { setPaused(false); setNotices([]); return; }
    if (!title) { dismiss(); return; }
    // Don't spend the banner's lifetime behind a modal or interrupt a settings edit.
    if (covered) { setPaused(false); return; }
    if (paused) return;
    const timer = setTimeout(dismiss, 5000);
    return () => clearTimeout(timer);
  }, [current, banner, title, paused, covered]);

  if (!current || !title || !banner || covered) return null;
  const heading = zh ? "任务已完成" : "Task completed";
  const close = zh ? "关闭通知" : "Dismiss notification";
  return (
    <div
      key={current.runId}
      role="status"
      aria-live="polite"
      className="completion-notice no-drag z-40 mt-2 mr-3 flex w-72 shrink-0 items-center gap-1 self-end rounded-xl border border-[var(--border-strong)] bg-[var(--bg-elevated)] pr-2 shadow-[var(--shadow-popover)]"
      onMouseEnter={() => setPaused(true)}
      onMouseLeave={() => setPaused(false)}
      onFocus={() => setPaused(true)}
      onBlur={() => setPaused(false)}
      onKeyDown={e => {
        if (e.key === "Escape") { e.stopPropagation(); dismiss(); }
      }}
    >
      <button
        type="button"
        aria-label={zh ? `查看已完成的会话 ${title}` : `View completed conversation ${title}`}
        onClick={() => { openConversation(current.conversationId); dismiss(); }}
        className="flex min-w-0 flex-1 items-center gap-2.5 rounded-xl px-3 py-2.5 text-left hover:bg-[var(--bg-hover)]"
      >
        <span className="flex size-7 shrink-0 items-center justify-center rounded-full bg-emerald-500/10 text-emerald-700 dark:text-emerald-400">
          <Check aria-hidden className="size-4" strokeWidth={2.5} />
        </span>
        <span className="min-w-0">
          <span className="block text-[13px] font-semibold leading-5">{heading}</span>
          <span className="block truncate text-[12px] leading-4 text-[var(--text-secondary)]">{title}</span>
        </span>
      </button>
      <button
        type="button" aria-label={close} title={close} onClick={dismiss}
        className="flex size-7 shrink-0 items-center justify-center rounded-lg text-[var(--text-secondary)] hover:bg-[var(--bg-hover)]"
      >
        <X aria-hidden className="size-3.5" />
      </button>
    </div>
  );
}

export function CompletionSettings() {
  const zh = useAppStore(s => s.locale === "zh-CN");
  const prefs = usePreferences();
  const choices = [
    { name: "banner", label: zh ? "任务完成通知" : "Completion notifications", Icon: Bell },
    { name: "sound", label: zh ? "任务完成提示音" : "Completion sound", Icon: Volume2 },
  ] as const;
  return (
    <div className="space-y-2">
      <div className="flex items-center justify-between text-[12px] font-semibold text-[var(--text-secondary)]">
        {zh ? "任务提醒" : "Task alerts"}
        <button type="button" onClick={() => void playChime()} className="font-normal text-[var(--link)] hover:underline">
          {zh ? "试听提示音" : "Preview sound"}
        </button>
      </div>
      <div className="grid grid-cols-2 gap-4">
        {choices.map(({ name, label, Icon }) => (
          <button key={name} type="button" role="switch" aria-checked={prefs[name]} onClick={() => toggle(name)}
            className="flex items-center gap-2 rounded-xl border border-[var(--border-subtle)] bg-[var(--bg-surface)] px-3 py-2 text-[12px] hover:bg-[var(--bg-hover)]">
            <Icon aria-hidden className="size-3.5 text-[var(--text-secondary)]" />
            {label}
            <span className={`ml-auto flex h-4 w-7 shrink-0 rounded-full p-0.5 ${prefs[name] ? "justify-end bg-emerald-600" : "bg-zinc-400 dark:bg-zinc-600"}`}>
              <span className="size-3 rounded-full bg-white shadow-sm" />
            </span>
          </button>
        ))}
      </div>
    </div>
  );
}
