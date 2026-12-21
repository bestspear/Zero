import {
  BookOpen, FileDiff, FileText, Globe, Hourglass, Layers, ListChecks, Monitor, Network,
  Plug, Search, SquareTerminal, type LucideIcon,
} from "lucide-react";
import type { ToolCallBlock, ToolCategory } from "../../types/agent";

const fallback: Record<ToolCategory, LucideIcon> = {
  file: FileText, edit: FileDiff, search: Search, terminal: SquareTerminal, mcp: Plug, web: Globe,
};

function symbol({ name, category }: Pick<ToolCallBlock, "name" | "category">) {
  // Several internal operations use the broad "mcp" category in older sessions.
  switch (name) {
    case "context_compact": return Layers;
    case "plan": return ListChecks;
    case "skill": return BookOpen;
    case "computer": return Monitor;
    case "exec":
    case "exec_callback": return SquareTerminal;
    case "subagent":
    case "subagent_callback": return Network;
    case "wait": return Hourglass;
    default: return fallback[category] ?? Plug;
  }
}

export function ToolIcon({ block }: { block: ToolCallBlock }) {
  const Icon = symbol(block);
  const tone = Icon === SquareTerminal
    ? "bg-teal-500/10 text-teal-700 dark:text-teal-300"
    : Icon === Layers || Icon === Network
      ? "bg-violet-500/10 text-violet-700 dark:text-violet-300"
      : "bg-[var(--bg-subtle)] text-[var(--text-secondary)]";
  return (
    <span aria-hidden="true" className={`grid size-[22px] shrink-0 place-items-center rounded-md ${tone}`}>
      <Icon className="size-[15px]" strokeWidth={1.8} />
    </span>
  );
}
