import type { AssistantBlock, HistoryPageRef, TimelineMessage } from "../types/agent";

const PREVIEW_CHARS = 160;

// Limit work before processing Markdown and detach small previews from their
// parent strings. A sliced string can otherwise retain a multi-MB transcript.
function historyPreview(text: string, markdown = false): string {
  let sample = text.trimStart().slice(0, 1024);
  if (markdown) {
    sample = sample
      .replace(/```[\s\S]*?(?:```|$)/g, " [code] ")
      .replace(/`([^`]+)`/g, "$1")
      .replace(/!\[[^\]]*\]\([^)]+\)/g, "")
      .replace(/\[([^\]]+)\]\([^)]+\)/g, "$1")
      .replace(/^#{1,6}\s+/gm, "")
      .replace(/[*_~>]+/g, "");
  }
  sample = sample.replace(/\s+/g, " ").trim();
  if (sample.length > PREVIEW_CHARS) {
    sample = sample.slice(0, PREVIEW_CHARS - 1).replace(/[\ud800-\udbff]$/, "") + "…";
  }
  return Array.from(sample).join("");
}

// Initial estimate for the default 760 px column, corrected when rendered.
// Count wide glyphs and explicit line breaks without allocating a lines array.
function textLines(text: string, columns: number) {
  let lines = 1, width = 0;
  for (let i = 0; i < text.length; i++) {
    const code = text.charCodeAt(i);
    if (code === 10) {
      lines++;
      width = 0;
    } else {
      const glyph = code >= 0x2e80 && (code < 0xd800 || code > 0xdfff) ? 2 : 1;
      if (width + glyph > columns) {
        lines++;
        width = 0;
      }
      width += glyph;
    }
  }
  return lines;
}

export function estimateBlockHeight(block: AssistantBlock) {
  if (block.kind === "text" && /\S/.test(block.content)) return 10 + 24 * textLines(block.content, 106);
  if (block.kind === "tool_call" && block.name !== "plan") return 46;
  if (block.kind === "thinking") return 32;
  if (block.kind === "approval") return 44;
  if (block.kind === "artifact_ref") return 78;
  return 0;
}

export function buildHistoryIndex(messages: TimelineMessage[]): Required<Pick<HistoryPageRef, "navigation" | "estimatedHeight">> {
  const navigation: NonNullable<HistoryPageRef["navigation"]> = [];
  let estimatedHeight = 0;
  for (const message of messages) {
    if (message.role === "user") {
      const { id, content, createdAt, attachments } = message;
      navigation.push({ id, prompt: historyPreview(content), createdAt });
      const images = attachments.filter(a => a.kind === "image").length;
      const files = attachments.length - images;
      estimatedHeight += 34 + (message.interjected ? 22 : 0) +
        (content.trim() ? 26 + 22 * textLines(content, 86) : 0) +
        (images === 1 ? 165 : 120 * Math.ceil(images / 5)) + 32 * Math.ceil(files / 3);
      continue;
    }

    // Continuations and callbacks never create new markers. Only visible
    // response text can populate a preview, never raw tool output or thoughts.
    const turn = navigation.at(-1);
    let height = 0;
    let hasText = false;
    for (const block of message.blocks) {
      const estimate = estimateBlockHeight(block);
      if (block.kind === "text" && estimate) {
        if (turn && !turn.responsePreview) turn.responsePreview = historyPreview(block.content, true);
        hasText = true;
      }
      height += block.kind === "text" && estimate && !height ? estimate - 10 : estimate;
    }
    if (message.status === "error") height += 60;
    else if (message.status === "cancelled") height += 28;
    else if (message.status === "done" && hasText) height += 30;
    if (height) estimatedHeight += height + 24;
  }
  return { navigation, estimatedHeight: Math.max(1, estimatedHeight) };
}
