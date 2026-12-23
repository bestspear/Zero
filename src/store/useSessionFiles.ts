import { createContext, useCallback, useContext, useEffect, useMemo, useState } from "react";
import { getFileCategory } from "../utils/filePathDetector";
import type { Conversation, FileCheck } from "../types/agent";
import {
  collectSessionArtifacts,
  normalizeArtifactPath,
  sameSessionArtifactInputs,
  sessionAttachments,
  type SessionArtifactInputs,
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

function collectCandidates(inputs: SessionArtifactInputs, includeAttachments: boolean) {
  const { conversation } = inputs;
  if (!conversation) return [];
  const items: SessionFile[] = collectSessionArtifacts(inputs);
  if (includeAttachments) {
    const seen = new Map(items.map((item) => [item.filePath, item]));
    for (const att of sessionAttachments(conversation.messages ?? [], conversation.historyPages)) {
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
        updatedAt: att.createdAt ?? conversation.createdAt,
        category: getFileCategory(att.path.split(".").pop() || ""),
      };
      seen.set(att.path, item);
      items.push(item);
    }
  }
  return items;
}

const emptyDiffs: SessionArtifactInputs["diffs"] = [];

// Cache per mounted selector. Streaming updates in any session should not
// reparse the history, sort all paths or wake every consumer of the provider.
export function createSessionFileSelector(includeAttachments = false) {
  let previous: SessionArtifactInputs | undefined;
  let selection: {
    candidates: SessionFile[];
    conversationId: string;
    root: string;
    status?: Conversation["status"];
  } | undefined;
  return (state: ReturnType<typeof useAppStore.getState>) => {
    const conversationId = state.activeConversationId;
    const conversation = state.conversations.find((c) => c.id === conversationId);
    const root = conversation?.workspacePath || state.workspace.path;
    const inputs = {
      conversation,
      workspacePath: root,
      diffs: state.diffsByConversation[conversationId] ?? emptyDiffs,
      artifacts: state.artifacts,
      subagentsById: state.subagentsById,
    };
    if (!selection || !previous || selection.conversationId !== conversationId || !sameSessionArtifactInputs(previous, inputs)) {
      selection = { candidates: collectCandidates(inputs, includeAttachments), conversationId, root, status: conversation?.status };
    } else if (selection.status !== conversation?.status) {
      selection = { ...selection, status: conversation?.status };
    }
    previous = inputs;
    return selection;
  };
}

// Never turn a path from prose into an existing deliverable until the main
// process has checked it using the same policy as the preview reader.
export function useSessionFiles(includeAttachments = false) {
  const selector = useMemo(() => createSessionFileSelector(includeAttachments), [includeAttachments]);
  const { candidates, conversationId, root, status } = useAppStore(selector);
  const fullAccess = useAppStore((s) => s.agentConfig?.fullAccess);
  const zh = useAppStore((s) => s.locale === "zh-CN");
  const [sequence, setSequence] = useState(0);
  const refresh = useCallback(() => setSequence((n) => n + 1), []);
  // A new token changes the conversation object on every update. Only check
  // the filesystem if the candidate paths, access, or run state changed.
  const { pathsKey, docsKey } = useMemo(() => ({
    pathsKey: JSON.stringify(candidates.flatMap(item =>
      item.filePath ? [[item.filePath, item.source === "output" && !item.attachment && !item.exactPathOnly]] : [])),
    docsKey: JSON.stringify(candidates.flatMap(item =>
      item.artifactId ? [{ name: item.name, artifactId: item.artifactId }] : [])),
  }), [candidates]);
  const scope = JSON.stringify([root, conversationId, fullAccess]);
  const request = useMemo(() => JSON.stringify([scope, pathsKey, docsKey, sequence, status]),
    [scope, pathsKey, docsKey, sequence, status]);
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
  return useMemo(() => {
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
  }, [root, candidates, files, checking, history]);
}

// The card, artifact detail, launcher and toolbar must agree on availability
// even while a new batch of filesystem checks is pending.
export const CurrentSessionFiles = createContext<ReturnType<typeof useSessionFiles> | null>(null);

export function useCurrentSessionFiles() {
  const files = useContext(CurrentSessionFiles);
  if (!files) throw new Error("CurrentSessionFiles provider missing");
  return files;
}
