import { useEffect, useState } from "react";
import type { Conversation, HistoryDetail, HistoryPageRef, ToolCallBlock } from "../../types/agent";
import { loadHistoryDetail, loadHistoryPage } from "../../store/chatHistory";

const trimmed = "\n... [trimmed in local cache]";
function isLegacyOutput(text: string) {
  return [8000, 1200, 200].includes(text.length - trimmed.length) && text.endsWith(trimmed);
}

// Older UI snapshots may contain only the first part of a tool result.
// Check the original result for this particular call when it is expanded.
function LegacyOutput({ conversationId, block, text, zh }: {
  conversationId: string; block: ToolCallBlock; text: string; zh: boolean;
}) {
  const [result, setResult] = useState<string | null>();
  useEffect(() => {
    let disposed = false;
    setResult(undefined);
    const lookup = window.zeroDesktop?.workspace.recoverToolOutput;
    const request = lookup ? lookup(conversationId, block.id, block.name, text) : Promise.resolve(null);
    void request.catch(() => null).then(value => { if (!disposed) setResult(value); });
    return () => { disposed = true; };
  }, [conversationId, block, text]);
  if (result) return result;
  return <>{text.slice(0, -trimmed.length)}{"\n"}<span className="text-[var(--text-muted)]">
    {result === undefined ? (zh ? "正在查找完整输出…" : "Looking for the original output…") :
      (zh ? "旧版仅保存了部分输出，未找到可核对的完整记录。" : "Only a partial result was saved. No matching original was found.")}
  </span></>;
}

export function CommandOutput({ conversation, conversationId = conversation?.id, block, zh }: {
  conversation?: Conversation; conversationId?: string; block: ToolCallBlock; zh: boolean;
}) {
  const page = !block.archivedDetail ? conversation?.historyPages?.find(p => p.commands.includes(block)) : undefined;
  if (block.archivedDetail || page) {
    return <ArchivedDetail detail={block.archivedDetail} page={page} conversationId={conversationId} block={block} zh={zh} />;
  }
  if (conversationId && block.output && isLegacyOutput(block.output)) {
    return <LegacyOutput conversationId={conversationId} block={block} text={block.output} zh={zh} />;
  }
  return block.output || JSON.stringify(block.input, null, 2);
}

async function readCommand(page: HistoryPageRef, conversationId: string, blockId: string) {
  const messages = await loadHistoryPage(page, conversationId);
  for (const msg of messages) if (msg.role === "assistant") {
    for (const block of msg.blocks) if (block.kind === "tool_call" && block.id === blockId) {
      return block.output || JSON.stringify(block.input, null, 2);
    }
  }
  throw new Error("Missing command");
}

type DetailProps = {
  zh: boolean; detail?: HistoryDetail; page?: HistoryPageRef; conversationId?: string; block?: ToolCallBlock;
};

// This component mounts only inside an expanded command or thought.
export function ArchivedDetail({ detail, page, conversationId, block, zh }: DetailProps) {
  const [text, setText] = useState<string | null>();
  const [retry, setRetry] = useState(0);
  useEffect(() => {
    let disposed = false;
    setText(undefined);
    const load = detail ? loadHistoryDetail(detail) : page && conversationId && block
      ? readCommand(page, conversationId, block.id) : Promise.resolve(null);
    void load.then(value => {
      if (!disposed) setText(value);
    }, () => { if (!disposed) setText(null); });
    return () => { disposed = true; };
  }, [detail, retry, page, conversationId, block]);
  if (text === null) return (
    <button type="button" onClick={() => setRetry(n => n + 1)} className="text-rose-500 hover:underline">
      {zh ? "记录读取失败，点击重试" : "Couldn’t read history. Retry"}
    </button>
  );
  if (block && conversationId && text && isLegacyOutput(text)) {
    return <LegacyOutput conversationId={conversationId} block={block} text={text} zh={zh} />;
  }
  return text ?? (zh ? "正在读取…" : "Loading…");
}
