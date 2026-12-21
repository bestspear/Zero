import { randomUUID } from "node:crypto";
import type { ToolCallItem } from "../types";
import { ARTIFACT_KINDS, type CoreTool } from "./contracts";

// The workspace cache shares a finite quota across conversations. Reject
// oversized writes explicitly instead of publishing a truncated document.
const MAX_ARTIFACT_BYTES = 512 * 1024;
const MAX_ARTIFACT_METADATA = 1024;

// Only artifact_upserted needs the body. Bound the replay even when a call
// fails validation, keeping unknown payloads out of the timeline and history.
export function toolArgsForHistory(call: ToolCallItem): Record<string, unknown> {
  if (call.name !== "artifact") return call.args;
  const args: Record<string, unknown> = {};
  for (const key of ["action", "id", "title", "kind", "summary"]) {
    const value = call.args[key];
    if (typeof value === "string" && value.length <= MAX_ARTIFACT_METADATA) args[key] = value;
  }
  if ("content" in call.args) args.content = "[document body omitted]";
  return args;
}

export const artifactTool: CoreTool = {
  schema: {
    name: "artifact",
    description:
      "Publish a standalone document requested by the user to this conversation's Artifacts panel. Keep ordinary replies in chat. Use fs for files on disk. Omit id to create or reuse the returned id to replace a document in full.",
    parameters: {
      type: "object",
      properties: {
        action: { type: "string", enum: ["write"] },
        title: { type: "string" },
        content: { type: "string", description: "Complete Markdown or source code." },
        kind: { type: "string", enum: ARTIFACT_KINDS },
        summary: { type: "string" },
        id: { type: "string" },
      },
      required: ["action", "title", "content"],
    },
  },

  async execute(args, ctx) {
    if (args.action !== "write") throw new Error("artifact requires action=write.");
    if (typeof args.title !== "string" || !args.title.trim()) {
      throw new Error("artifact.write requires a non-empty title.");
    }
    if (typeof args.content !== "string" || !args.content.trim()) {
      throw new Error("artifact.write requires non-empty content.");
    }
    if (Buffer.byteLength(args.content) > MAX_ARTIFACT_BYTES) {
      throw new Error("Document exceeds 512 KiB. Split it into smaller artifacts.");
    }
    const kind = ARTIFACT_KINDS.find((k) => k === (args.kind ?? "report"));
    if (!kind) throw new Error(`Invalid artifact kind. Choose from ${ARTIFACT_KINDS.join(", ")}.`);
    if (args.summary !== undefined && typeof args.summary !== "string") {
      throw new Error("artifact summary must be a string.");
    }
    if (args.id !== undefined && (typeof args.id !== "string" || !args.id.trim())) {
      throw new Error("Use a non-empty artifact id or omit id to create a document.");
    }

    // The renderer keeps one document map for all sessions, including subagents.
    // A caller can reuse either a local id or the fully scoped id from a prior write.
    const prefix = `artifact:${encodeURIComponent(ctx.session.id)}:`;
    const key = args.id?.trim() ?? randomUUID();
    // A fork keeps the original tool transcripts. Reusing a returned document
    // ID must update the local copy, including when forking a fork.
    const ancestor = ctx.session.forkSources?.find(source =>
      key.startsWith(`artifact:${encodeURIComponent(source)}:`));
    const localKey = ancestor ? key.slice(`artifact:${encodeURIComponent(ancestor)}:`.length) : key;
    const id = key.startsWith(prefix) ? key : prefix + localKey;
    const title = args.title.trim();
    const summary = args.summary?.trim() ?? "";
    if ([id, title, summary].some((value) => value.length > MAX_ARTIFACT_METADATA)) {
      throw new Error("Shorten the artifact id, title or summary. Put the document body in content.");
    }
    return {
      ok: true,
      category: "file",
      summary: `artifact.write ${title}`,
      output: JSON.stringify({ id, title, kind }),
      artifact: { id, title, kind, summary, content: args.content },
    };
  },
};
