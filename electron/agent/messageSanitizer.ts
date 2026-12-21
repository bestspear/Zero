import type { MiddleMessage, ToolCallItem } from "./types";

export interface SanitizeOptions {
  /** Synthetic tool result text inserted for tool calls interrupted before completion */
  interruptedToolNote?: string;
}

export interface SanitizeResult {
  messages: MiddleMessage[];
  repaired: boolean;
  fixes: string[];
}

const DEFAULT_INTERRUPTED_TOOL_NOTE =
  "[Stopped before tool completed; inspect current state and continue or re-run if still needed.]";

/**
 * Repairs and normalizes an entire conversation `MiddleMessage[]` sequence so it
 * strictly satisfies the wire-protocol invariants of ALL supported LLM providers
 * (OpenAI, DeepSeek, MiniMax, Anthropic, Gemini, Ollama):
 *
 * 1. Every `assistant` message with `toolCalls` is immediately followed by one
 *    matching `role: "tool"` message for EVERY `tc.id` (inserting synthetic
 *    interrupted-tool responses for any missing IDs — anywhere in history, not just tail).
 * 2. Orphan `role: "tool"` messages (no matching preceding `assistant.toolCalls` or
 *    duplicate `toolCallId`) are removed cleanly.
 * 3. Trailing empty `assistant` stubs (no content, no toolCalls) are dropped;
 *    mid-history empty `assistant` turns (e.g. thinking truncated at max_tokens)
 *    receive a non-empty continuation marker so `tool -> assistant -> user` stays valid.
 * 4. Whenever a `role: "tool"` message is followed directly by a `role: "user"`
 *    message (e.g. user stopped after a tool turn and sent a new message, mid-run
 *    interjection, or async callback), inserts a concise `assistant` bridge so
 *    strict alternating-role gateways (MiniMax, DeepSeek, Qwen, Anthropic, Gemini)
 *    never reject `tool -> user` transitions with HTTP 400.
 * 5. Consecutive `role: "user"` messages are merged with `\n\n` (preventing HTTP 400
 *    on strict alternating-role gateways after retries, errors, or compacted summaries).
 * 6. Consecutive `role: "assistant"` messages are merged safely.
 * 7. Every `user` and `tool` message carries non-empty string `content`.
 * 8. History never starts with an orphan `tool` or dangling `assistant` message.
 */
export function sanitizeMiddleMessages(
  input: MiddleMessage[],
  options?: SanitizeOptions
): SanitizeResult {
  const interruptedNote = options?.interruptedToolNote || DEFAULT_INTERRUPTED_TOOL_NOTE;
  const fixes: string[] = [];
  let repaired = false;

  // Pass 1: Normalize tool_call <-> tool pairing across the entire history
  const paired: MiddleMessage[] = [];
  let i = 0;

  while (i < input.length) {
    const m = input[i];

    if (m.role === "tool") {
      // Orphan tool message not immediately preceded by an assistant declaring its toolCallId
      repaired = true;
      fixes.push(`Dropped orphan tool message (${m.toolName}:${m.toolCallId})`);
      i += 1;
      continue;
    }

    if (m.role === "user") {
      const content = typeof m.content === "string" && m.content.trim() ? m.content : "(empty)";
      if (content !== m.content) {
        repaired = true;
        fixes.push("Normalized empty user message content");
      }
      paired.push({ ...m, content });
      i += 1;
      continue;
    }

    // m.role === "assistant"
    const validToolCalls: ToolCallItem[] = (m.toolCalls || []).filter(
      (tc): tc is ToolCallItem => Boolean(tc && typeof tc.id === "string" && tc.id.trim() && tc.name)
    );
    if ((m.toolCalls?.length ?? 0) !== validToolCalls.length) {
      repaired = true;
      fixes.push("Removed malformed toolCall entry lacking id/name");
    }

    if (validToolCalls.length === 0) {
      paired.push({
        role: "assistant",
        content: typeof m.content === "string" ? m.content : "",
        thinking: m.thinking,
        ...(m.anthropicThinkingBlocks ? { anthropicThinkingBlocks: m.anthropicThinkingBlocks } : {}),
        ...(m.geminiThoughtSignature ? { geminiThoughtSignature: m.geminiThoughtSignature } : {}),
        timestamp: m.timestamp,
      });
      i += 1;
      continue;
    }

    // Deduplicate tool call IDs within the same assistant turn if a gateway ever emitted duplicates
    const uniqueToolCalls: ToolCallItem[] = [];
    const declaredIds = new Set<string>();
    for (const tc of validToolCalls) {
      if (declaredIds.has(tc.id)) {
        repaired = true;
        fixes.push(`Deduplicated duplicate toolCall id ${tc.id}`);
        continue;
      }
      declaredIds.add(tc.id);
      uniqueToolCalls.push(tc);
    }

    paired.push({
      role: "assistant",
      content: typeof m.content === "string" ? m.content : "",
      thinking: m.thinking,
      ...(m.anthropicThinkingBlocks ? { anthropicThinkingBlocks: m.anthropicThinkingBlocks } : {}),
      ...(m.geminiThoughtSignature ? { geminiThoughtSignature: m.geminiThoughtSignature } : {}),
      toolCalls: uniqueToolCalls,
      timestamp: m.timestamp,
    });
    i += 1;

    // Consume all immediately following tool messages and match them to declaredIds
    const matchedTools = new Map<string, Extract<MiddleMessage, { role: "tool" }>>();
    while (i < input.length && input[i].role === "tool") {
      const tm = input[i] as Extract<MiddleMessage, { role: "tool" }>;
      if (declaredIds.has(tm.toolCallId) && !matchedTools.has(tm.toolCallId)) {
        const content =
          typeof tm.content === "string" && tm.content.length > 0 ? tm.content : "(empty output)";
        if (content !== tm.content) {
          repaired = true;
          fixes.push(`Normalized empty tool output for ${tm.toolCallId}`);
        }
        matchedTools.set(tm.toolCallId, { ...tm, content });
      } else {
        repaired = true;
        fixes.push(`Dropped unmatched/duplicate tool response (${tm.toolName}:${tm.toolCallId})`);
      }
      i += 1;
    }

    // Emit tool messages in the exact order declared by assistant.toolCalls,
    // synthesizing interrupted responses for any unanswered tool call IDs
    for (const tc of uniqueToolCalls) {
      const found = matchedTools.get(tc.id);
      if (found) {
        paired.push(found);
      } else {
        repaired = true;
        fixes.push(`Synthesized interrupted tool result for ${tc.name} (${tc.id})`);
        paired.push({
          role: "tool",
          toolCallId: tc.id,
          toolName: tc.name,
          status: "error",
          content: interruptedNote,
          timestamp: m.timestamp || Date.now(),
        });
      }
    }
  }

  // Pass 2: Drop empty trailing assistant stubs (e.g. aborted mid-thinking before text/tool_calls)
  while (paired.length > 0) {
    const tail = paired[paired.length - 1];
    if (
      tail.role === "assistant" &&
      !tail.content.trim() &&
      (!tail.toolCalls || tail.toolCalls.length === 0)
    ) {
      paired.pop();
      repaired = true;
      fixes.push("Dropped trailing empty assistant stub");
    } else {
      break;
    }
  }

  // Pass 3: Normalize empty mid-history assistant turns & merge consecutive user/assistant roles
  const merged: MiddleMessage[] = [];
  for (const m of paired) {
    const prev = merged[merged.length - 1];

    if (m.role === "assistant") {
      const hasTools = Boolean(m.toolCalls && m.toolCalls.length > 0);
      const normalizedAssistant: Extract<MiddleMessage, { role: "assistant" }> = {
        ...m,
        content: !hasTools && !m.content.trim() ? "(continued)" : m.content,
      };
      if (!hasTools && !m.content.trim()) {
        repaired = true;
        fixes.push("Filled empty mid-history assistant message with placeholder");
      }

      if (prev && prev.role === "assistant" && (!prev.toolCalls || prev.toolCalls.length === 0)) {
        // Merge consecutive assistant messages (safe because prev had no toolCalls)
        repaired = true;
        fixes.push("Merged consecutive assistant messages");
        const combinedText = [prev.content.trim(), normalizedAssistant.content.trim()]
          .filter(Boolean)
          .join("\n\n");
        const combinedThinking = [prev.thinking?.trim(), normalizedAssistant.thinking?.trim()]
          .filter(Boolean)
          .join("\n\n");
        const combinedThinkingBlocks =
          prev.anthropicThinkingBlocks || normalizedAssistant.anthropicThinkingBlocks
            ? [
                ...(prev.anthropicThinkingBlocks || []),
                ...(normalizedAssistant.anthropicThinkingBlocks || []),
              ]
            : undefined;
        const combinedGeminiSig =
          normalizedAssistant.geminiThoughtSignature || prev.geminiThoughtSignature;
        merged[merged.length - 1] = {
          role: "assistant",
          content: combinedText || (hasTools ? "" : "(continued)"),
          thinking: combinedThinking || undefined,
          ...(combinedThinkingBlocks ? { anthropicThinkingBlocks: combinedThinkingBlocks } : {}),
          ...(combinedGeminiSig ? { geminiThoughtSignature: combinedGeminiSig } : {}),
          toolCalls: normalizedAssistant.toolCalls,
          timestamp: normalizedAssistant.timestamp,
        };
      } else {
        merged.push(normalizedAssistant);
      }
      continue;
    }

    if (m.role === "user") {
      if (prev && prev.role === "tool") {
        // Strict gateways (e.g. MiniMax, vLLM/Qwen templates) reject `tool -> user` with no
        // closing assistant turn in between. Insert a concise neutral bridge!
        repaired = true;
        fixes.push("Inserted assistant bridge between tool response and next user turn");
        merged.push({
          role: "assistant",
          content: "[Tool outputs recorded.]",
          timestamp: prev.timestamp || m.timestamp,
        });
        merged.push(m);
      } else if (prev && prev.role === "user") {
        repaired = true;
        fixes.push("Merged consecutive user messages");
        let combinedImages: NonNullable<Extract<MiddleMessage, { role: "user" }>["images"]> | undefined;
        if ((prev.images && prev.images.length > 0) || (m.images && m.images.length > 0)) {
          const seenPaths = new Set<string>();
          combinedImages = [];
          for (const img of [...(prev.images || []), ...(m.images || [])]) {
            if (!img?.path || seenPaths.has(img.path)) continue;
            seenPaths.add(img.path);
            combinedImages.push(img);
          }
        }
        merged[merged.length - 1] = {
          role: "user",
          content: `${prev.content}\n\n${m.content}`,
          ...(combinedImages ? { images: combinedImages } : {}),
          ...(prev.synthetic && m.synthetic ? { synthetic: true } : {}),
          timestamp: m.timestamp,
        };
      } else {
        merged.push(m);
      }
      continue;
    }

    // m.role === "tool" (already strictly paired after its assistant message from Pass 1)
    merged.push(m);
  }

  // Pass 4: Ensure non-empty history never begins on an assistant turn (required by Anthropic/Gemini/MiniMax)
  if (merged.length > 0 && merged[0].role !== "user") {
    repaired = true;
    fixes.push("Prepended synthetic user anchor before leading assistant message");
    merged.unshift({
      role: "user",
      content: "[Session Context Continued]",
      timestamp: merged[0].timestamp || Date.now(),
    });
  }

  return { messages: merged, repaired, fixes };
}

/**
 * Validates that a `MiddleMessage[]` sequence has ZERO protocol violations.
 * Returns an array of error strings (empty array === 100% protocol valid).
 */
export function validateMessageProtocol(messages: MiddleMessage[]): string[] {
  const errors: string[] = [];
  if (messages.length === 0) return errors;

  if (messages[0].role !== "user") {
    errors.push(`idx=0: history must start with role="user", got "${messages[0].role}"`);
  }

  const pendingToolIds = new Set<string>();
  let prevRole: MiddleMessage["role"] | null = null;

  for (let i = 0; i < messages.length; i++) {
    const m = messages[i];
    if (m.role !== "tool" && pendingToolIds.size > 0) {
      errors.push(
        `idx=${i}: role=${m.role} arrived with unanswered toolCalls: [${Array.from(pendingToolIds).join(",")}]`
      );
      pendingToolIds.clear();
    }
    if (m.role === "user") {
      if (prevRole === "user") errors.push(`idx=${i}: consecutive user messages`);
      if (prevRole === "tool") errors.push(`idx=${i}: user message directly after tool without assistant turn`);
      if (!m.content.trim()) errors.push(`idx=${i}: empty user message`);
    } else if (m.role === "assistant") {
      if (prevRole === "assistant") errors.push(`idx=${i}: consecutive assistant messages`);
      const tcs = m.toolCalls || [];
      if (!m.content.trim() && tcs.length === 0) {
        errors.push(`idx=${i}: empty assistant message with no toolCalls`);
      }
      for (const tc of tcs) {
        if (!tc.id || !tc.name) {
          errors.push(`idx=${i}: malformed toolCall ${JSON.stringify(tc)}`);
        } else {
          pendingToolIds.add(tc.id);
        }
      }
    } else if (m.role === "tool") {
      if (!pendingToolIds.has(m.toolCallId)) {
        errors.push(`idx=${i}: orphan or duplicate tool response (${m.toolCallId})`);
      } else {
        pendingToolIds.delete(m.toolCallId);
      }
      if (!m.content.length) {
        errors.push(`idx=${i}: empty tool output (${m.toolCallId})`);
      }
    }
    prevRole = m.role;
  }

  if (pendingToolIds.size > 0) {
    errors.push(
      `END: unanswered trailing toolCalls: [${Array.from(pendingToolIds).join(",")}]`
    );
  }
  return errors;
}
