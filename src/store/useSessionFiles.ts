import { createContext, useCallback, useContext, useEffect, useMemo, useState } from "react";
import { getFileCategory } from "../utils/filePathDetector";
import type { FileCheck } from "../types/agent";
import {
  collectSessionArtifacts,
  normalizeArtifactPath,
  type SessionArtifactItem,
} from "./sessionArtifacts";
import { useAppStore } from "./useAppStore";
import { checkHistoryFiles, type HistoryFile, type ReferenceDocument } from "./historyReferences";

export type SessionFile = SessionArtifactItem & { attachment?: boolean };
export type UnavailableFile = SessionFile & { reason: FileCheck["status"]; matchingPaths?: string[] };

// A whole message history shares one set of checks. Avoid an IPC call for each
// rendered Markdown link, and keep files in a separately opened document scoped
// to that document's directory.
export const HistoryFileChecks = createContext<{
  root: string;
  files?: ReadonlyMap<string, HistoryFile>;
  resolve: (path: string) => Promise<HistoryFile | undefined>;
  zh: boolean;
} | null>(null);

export function useHistoryFileIssue(path?: string) {
  const context = useContext(HistoryFileChecks);
  if (!context || !path) return;
  const file = context.files?.get(normalizeArtifactPath(path, context.root));
  if (!file || file.status === "ready") return;
  if (file.choices) return { reason: "choices", label: context.zh ? "选择同名文件" : "Choose matching file" };
  return { reason: file.status, label: fileIssueLabel(file.status, context.zh) };
}

export function refreshSessionFiles() {
  window.dispatchEvent(new Event("zero:recheck-session-files"));
}

export function fileIssue(error: unknown): FileCheck["status"] {
  const message = String(error);
  if (/\bEWORKSPACE\b/.test(message)) return "workspace";
  if (/\bEOUTSIDE\b|outside workspace root/i.test(message)) return "outside";
  if (/\b(EACCES|EPERM)\b/.test(message)) return "denied";
  if (/\b(EBROKENLINK|ELOOP)\b/.test(message)) return "broken";
  if (/\b(EISDIR)\b/.test(message)) return "directory";
  if (/\b(ENOENT|ENOTDIR)\b/.test(message)) return "missing";
  if (/\b(EINVAL|ENAMETOOLONG)\b/.test(message)) return "invalid";
  return "error";
}

export function fileIssueLabel(reason: FileCheck["status"], zh: boolean) {
  switch (reason) {
    case "missing":
      return zh ? "找不到文件" : "File not found";
    case "directory":
      return zh ? "这是一个文件夹" : "This is a folder";
    case "denied":
      return zh ? "没有读取权限" : "Permission denied";
    case "outside":
      return zh ? "文件在项目范围外" : "Outside the project";
    case "broken":
      return zh ? "文件链接已失效" : "Broken file link";
    case "workspace":
      return zh ? "项目目录不可用" : "Project unavailable";
    case "invalid":
      return zh ? "无效的文件路径" : "Invalid file path";
    default:
      return zh ? "无法读取文件" : "Unable to read file";
  }
}

// Never turn a path from prose into an existing deliverable until the main
// process has checked it using the same policy as the preview reader.
export function useSessionFiles(includeAttachments = false) {
  const conversation = useAppStore((s) => s.conversations.find((c) => c.id === s.activeConversationId));
  const workspace = useAppStore((s) => s.workspace.path);
  const root = conversation?.workspacePath || workspace;
  const diffs = useAppStore((s) => s.diffsByConversation[s.activeConversationId]);
  const artifacts = useAppStore((s) => s.artifacts);
  const subagentsById = useAppStore((s) => s.subagentsById);
  const fullAccess = useAppStore((s) => s.agentConfig?.fullAccess);
  const zh = useAppStore((s) => s.locale === "zh-CN");
  const [sequence, setSequence] = useState(0);
  const refresh = useCallback(() => setSequence((n) => n + 1), []);
  const candidates = useMemo(() => {
    if (!conversation) return [];
    const items: SessionFile[] = collectSessionArtifacts({
      conversation,
      diffs: diffs ?? [],
      subagentsById,
      artifacts,
      workspacePath: root,
    });
    if (includeAttachments) {
      const seen = new Map(items.map((item) => [item.filePath, item]));
      for (const message of [...(conversation.messages ?? [])].reverse()) {
        if (message.role !== "user") continue;
        for (const att of message.attachments ?? []) {
          if (att.kind === "folder" || !att.path) continue;
          const known = seen.get(att.path);
          if (known) {
            known.inferredNameOnly = false;
            known.attachment = true;
            continue;
          }
          const item: SessionFile = {
            id: "attachment:" + att.path,
            filePath: att.path,
            name: att.name || att.path,
            attachment: true,
            source: "output",
            updatedAt: message.createdAt,
            category: getFileCategory(att.path.split(".").pop() || ""),
          };
          seen.set(att.path, item);
          items.push(item);
        }
      }
    }
    return items;
  }, [conversation, diffs, subagentsById, artifacts, root, includeAttachments]);

  // A new token changes the conversation object on every update. Only check
  // the filesystem if the candidate paths, access, or run state changed.
  const pathsKey = JSON.stringify(candidates.flatMap(item =>
    item.filePath ? [[item.filePath, item.source === "output" && !item.attachment && !item.exactPathOnly]] : []));
  const docsKey = JSON.stringify(candidates.flatMap(item =>
    item.artifactId ? [{ name: item.name, artifactId: item.artifactId }] : []));
  const scope = JSON.stringify([root, conversation?.id, fullAccess]);
  const request = JSON.stringify([scope, pathsKey, docsKey, sequence, conversation?.status]);
  const [result, setResult] = useState<{ scope: string; request: string; files: Map<string, HistoryFile> }>();
  // A click just after restoring a chat can arrive before the debounced batch.
  // Share that work with the click instead of trying only the workspace root.
  const lookup = useMemo(() => {
    const items: [string, boolean][] = JSON.parse(pathsKey);
    const docs: ReferenceDocument[] = JSON.parse(docsKey);
    const references = new Set(items.filter(([, ref]) => ref).map(([path]) => path));
    let pending: Promise<Map<string, HistoryFile>> | undefined;
    return () => {
      const workspace = window.zeroDesktop?.workspace;
      if (!workspace) return Promise.resolve(new Map<string, HistoryFile>());
      return pending ??= checkHistoryFiles(root, items.map(([path]) => path), references, docs, workspace);
    };
  }, [root, pathsKey, docsKey, request]);
  useEffect(() => {
    if (pathsKey === "[]") return;
    window.addEventListener("focus", refresh);
    window.addEventListener("zero:recheck-session-files", refresh);
    return () => {
      window.removeEventListener("focus", refresh);
      window.removeEventListener("zero:recheck-session-files", refresh);
    };
  }, [pathsKey, refresh]);

  useEffect(() => {
    if (pathsKey === "[]") {
      setResult(undefined);
      return;
    }
    let cancelled = false;
    const run = async () => {
      const files = await lookup();
      if (!cancelled) setResult({ scope, request, files });
    };
    const timer = setTimeout(() => void run(), 60);
    return () => {
      cancelled = true;
      clearTimeout(timer);
    };
  }, [scope, pathsKey, lookup, request]);

  const checking = pathsKey !== "[]" && result?.request !== request;
  const files = result?.scope === scope ? result.files : undefined;
  const history = useMemo(() => ({
    root, files, zh,
    resolve: async (path: string) => {
      const key = normalizeArtifactPath(path, root);
      const file = (await lookup()).get(key);
      if (!file?.resolvedPath && !file?.artifactId && !file?.choices) return file;
      // The user or agent may have created the literal file after the batch
      // finished. Never let an earlier short-name match override it.
      const paths = [key, ...(file.choices ?? (file.resolvedPath ? [file.resolvedPath] : []))];
      const checked = await window.zeroDesktop?.workspace.checkFiles(root, paths).catch(() => []);
      if (checked?.[0]?.status !== "missing" || checked.slice(1).some(item => item.status !== "ready")) {
        refreshSessionFiles();
        return checked?.[0];
      }
      return file;
    },
  }), [root, files, zh, lookup]);
  const ready: SessionFile[] = [];
  const unavailable: UnavailableFile[] = [];
  const seen = new Set<string>();
  for (const item of candidates) {
    if (!item.filePath) {
      ready.push(item);
      continue;
    }
    const check = files?.get(item.filePath);
    if (!check && checking) continue;
    if (check?.status !== "ready") {
      if (check?.status === "missing" && item.inferredNameOnly && !check.choices) continue;
      unavailable.push({ ...item, reason: check?.status ?? "error", matchingPaths: check?.choices });
      continue;
    }
    if (check.artifactId) continue; // The session document has its own row.
    const key = check.absolutePath || item.filePath;
    if (seen.has(key)) continue;
    seen.add(key);
    ready.push(check.resolvedPath ? { ...item, filePath: check.resolvedPath } : item);
  }
  return { root, ready, unavailable, checking, refresh: refreshSessionFiles, history };
}

// The card, artifact detail, launcher and toolbar must agree on availability
// even while a new batch of filesystem checks is pending.
export const CurrentSessionFiles = createContext<ReturnType<typeof useSessionFiles> | null>(null);

export function useCurrentSessionFiles() {
  const files = useContext(CurrentSessionFiles);
  if (!files) throw new Error("CurrentSessionFiles provider missing");
  return files;
}
