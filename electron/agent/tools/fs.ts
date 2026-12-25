import fsp from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { detectImageMimeType, readVisionImageFile } from "../../filePreviewService";
import {
  listWorkspaceDir,
  readWorkspaceFile,
  resolveWithin,
  searchWorkspaceFiles,
} from "../../workspaceService";
import type { CoreTool } from "./contracts";
import { truncateText } from "./values";
import { resolveSafeCwd, resolveSafeWritePath } from "./workspacePaths";

function makeSimpleDiff(
  filePath: string,
  before: string,
  after: string
): { filePath: string; additions: number; deletions: number; patch: string } {
  const oldLines = before ? before.split("\n") : [];
  const newLines = after ? after.split("\n") : [];
  const maxShow = 60;
  const delPart = oldLines.slice(0, maxShow).map((l) => `-${l}`);
  const addPart = newLines.slice(0, maxShow).map((l) => `+${l}`);
  return {
    filePath,
    additions: newLines.length,
    deletions: oldLines.length,
    patch: [`@@ -1,${oldLines.length} +1,${newLines.length} @@`, ...delPart, ...addPart].join("\n"),
  };
}

export const fsTool: CoreTool = {
  schema: {
    name: "fs",
    description:
      "Workspace file ops. Actions: list, read (text or PNG/JPEG/GIF/WebP pixels), write, edit(target->replacement), search, mkdir, delete.",
    parameters: {
      type: "object",
      properties: {
        action: {
          type: "string",
          enum: ["list", "read", "write", "edit", "search", "mkdir", "delete"],
        },
        path: { type: "string" },
        content: { type: "string" },
        target: { type: "string" },
        replacement: { type: "string" },
        query: { type: "string" },
        startLine: { type: "number" },
        endLine: { type: "number" },
      },
      required: ["action"],
    },
  },

  async execute(args, ctx, ensureCurrent) {
    const action = String(args.action || "");
    const rel = typeof args.path === "string" ? args.path : "";
    if (action === "list") {
      const entries = await listWorkspaceDir(ctx.workspacePath, rel || null, Boolean(ctx.fullAccess));
      const lines = entries.map((e) => `${e.isDir ? "[dir]" : "[file]"} ${e.path}`);
      return {
        ok: true,
        category: "file",
        summary: `列出目录 ${rel || "/"}`,
        output: truncateText(lines.join("\n") || "(empty directory)"),
      };
    }

    if (action === "search") {
      const q = String(args.query || "");
      const wsCanon = await fsp.realpath(ctx.workspacePath);
      const searchRoot = rel
        ? await resolveSafeCwd(ctx.workspacePath, rel, Boolean(ctx.fullAccess))
        : wsCanon;
      const hits = await searchWorkspaceFiles(searchRoot, q, 40);
      const wsPrefix = wsCanon.endsWith(path.sep) ? wsCanon : wsCanon + path.sep;
      const rebased = hits.map((h) => {
        const absHit = path.resolve(searchRoot, h.path);
        if (absHit === wsCanon || absHit.startsWith(wsPrefix)) {
          return path.relative(wsCanon, absHit).split(path.sep).join("/");
        }
        return absHit;
      });
      return {
        ok: true,
        category: "search",
        summary: `检索文件 "${q}"`,
        output: rebased.join("\n") || "(no matching files)",
      };
    }

    if (action === "read") {
      const imageMime = detectImageMimeType(rel);
      if (imageMime && imageMime !== "image/svg+xml") {
        ctx.reserveImageSlot?.();
        const { targetCanon } = await resolveWithin(ctx.workspacePath, rel, Boolean(ctx.fullAccess));
        const image = await readVisionImageFile(targetCanon, ctx.signal);
        return {
          ok: true,
          category: "file",
          summary: `读取图片 ${rel}`,
          output: `Image (${image.mimeType}): ${rel}. Visual data is available for the next reply only.`,
          image: { path: rel, name: path.basename(rel), ...image },
        };
      }
      const file = await readWorkspaceFile(ctx.workspacePath, rel, Boolean(ctx.fullAccess));
      if (file.isBinary) {
        return {
          ok: true,
          category: "file",
          summary: `读取文件 ${rel}`,
          output: `Binary file (${file.size} bytes)`,
        };
      }
      const lines = file.content.split("\n");
      const start = Math.max(1, Number(args.startLine) || 1);
      const end = Math.min(lines.length, Number(args.endLine) || lines.length);
      if (start > lines.length) {
        return {
          ok: true,
          category: "file",
          summary: `读取 ${rel} (${start}-${end})`,
          output: `Requested startLine ${start} exceeds loaded line count (${lines.length} lines${file.truncated ? `, file truncated at preview limit from ${file.size} bytes` : ""}).`,
        };
      }
      const numbered = lines
        .slice(start - 1, end)
        .map((line, i) => `${start + i}: ${line}`)
        .join("\n");
      const truncNotice = file.truncated
        ? `\n... [file truncated at preview byte limit; total file size: ${file.size} bytes]`
        : "";
      return {
        ok: true,
        category: "file",
        summary: `读取 ${rel} (${start}-${end})`,
        output: truncateText(`${numbered}${truncNotice}`, 12000),
      };
    }

    if (action === "write") {
      const full = await resolveSafeWritePath(ctx.workspacePath, rel, Boolean(ctx.fullAccess));
      const content = String(args.content ?? "");
      if (!ctx.autoApprove) {
        const decision = await ctx.requestApproval({
          title: `写入文件 ${rel}`,
          description: `允许 Agent 写入或覆盖文件 ${rel}（${content.length} 字符）？`,
          command: `write ${rel}`,
          risk: "medium",
        });
        if (decision !== "approved") {
          return { ok: false, category: "edit", summary: `写入 ${rel}`, output: "Rejected by user" };
        }
      }
      if (ctx.signal.aborted || ctx.session.pendingInterjections?.length) {
        return { ok: false, category: "edit", summary: `写入 ${rel}`, output: "Cancelled" };
      }
      let before = "";
      try {
        before = await fsp.readFile(full, "utf8");
      } catch {
        // New file
      }
      ensureCurrent();
      await fsp.mkdir(path.dirname(full), { recursive: true });
      ensureCurrent();
      await fsp.writeFile(full, content, "utf8");
      return {
        ok: true,
        category: "edit",
        summary: `写入文件 ${rel}`,
        output: `Wrote ${content.length} chars to ${rel}`,
        diff: makeSimpleDiff(rel, before, content),
      };
    }

    if (action === "edit") {
      const full = await resolveSafeWritePath(ctx.workspacePath, rel, Boolean(ctx.fullAccess));
      const target = String(args.target ?? "");
      const replacement = String(args.replacement ?? "");
      if (!target) throw new Error("target is required for fs.edit");

      // Read and verify target snippet match BEFORE requesting user approval;
      // support CRLF-tolerant matching while preserving the file's original line endings.
      const before = await fsp.readFile(full, "utf8");
      const usesCrlf = before.includes("\r\n");
      let matchedTarget = target;
      let matchedReplacement = replacement;
      if (!before.includes(matchedTarget)) {
        const targetCrlf = target.replace(/\r?\n/g, "\r\n");
        if (usesCrlf && before.includes(targetCrlf)) {
          matchedTarget = targetCrlf;
          matchedReplacement = replacement.replace(/\r?\n/g, "\r\n");
        } else {
          return {
            ok: false,
            category: "edit",
            summary: `编辑文件 ${rel}`,
            output: `Target snippet not found in ${rel}`,
          };
        }
      }

      if (!ctx.autoApprove) {
        const decision = await ctx.requestApproval({
          title: `编辑文件 ${rel}`,
          description: `允许 Agent 修改文件 ${rel}？`,
          command: `edit ${rel}`,
          risk: "medium",
        });
        if (decision !== "approved") {
          return { ok: false, category: "edit", summary: `编辑 ${rel}`, output: "Rejected by user" };
        }
      }
      if (ctx.signal.aborted || ctx.session.pendingInterjections?.length) {
        return { ok: false, category: "edit", summary: `编辑 ${rel}`, output: "Cancelled" };
      }
      // Use replacer function so `$&`, `$$`, `` $` ``, `$'` in replacement are NEVER interpreted specially!
      const after = before.replace(matchedTarget, () => matchedReplacement);
      await fsp.writeFile(full, after, "utf8");
      return {
        ok: true,
        category: "edit",
        summary: `编辑文件 ${rel}`,
        output: `Updated ${rel}`,
        diff: makeSimpleDiff(rel, matchedTarget, matchedReplacement),
      };
    }

    if (action === "mkdir") {
      const full = await resolveSafeWritePath(ctx.workspacePath, rel, Boolean(ctx.fullAccess));
      ensureCurrent();
      await fsp.mkdir(full, { recursive: true });
      return {
        ok: true,
        category: "file",
        summary: `创建目录 ${rel}`,
        output: `Created directory ${rel}`,
      };
    }

    if (action === "delete") {
      const full = await resolveSafeWritePath(ctx.workspacePath, rel, Boolean(ctx.fullAccess));
      const rootCanon = await fsp.realpath(ctx.workspacePath);
      const fsRoot = path.parse(full).root;
      const homeDir = path.resolve(os.homedir());
      if (full === rootCanon || full === fsRoot || full === homeDir) {
        return {
          ok: false,
          category: "edit",
          summary: `拒绝删除 ${rel}`,
          output: `Refusing to delete protected root directory: ${full}`,
        };
      }
      if (!ctx.autoApprove) {
        const decision = await ctx.requestApproval({
          title: `删除路径 ${rel}`,
          description: "删除文件/目录不可逆，请确认是否继续。",
          command: `rm -rf ${rel}`,
          risk: "high",
        });
        if (decision !== "approved") {
          return { ok: false, category: "edit", summary: `删除 ${rel}`, output: "Rejected by user" };
        }
      }
      if (ctx.signal.aborted || ctx.session.pendingInterjections?.length) {
        return { ok: false, category: "edit", summary: `删除 ${rel}`, output: "Cancelled" };
      }
      await fsp.rm(full, { recursive: true, force: true });
      return { ok: true, category: "edit", summary: `删除 ${rel}`, output: `Deleted ${rel}` };
    }

    return { ok: false, category: "file", summary: `fs.${action}`, output: `Unsupported fs action: ${action}` };
  },
};
