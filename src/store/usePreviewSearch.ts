import { useEffect, useState } from "react";
import { searchWorkspaceFiles } from "../services/desktopBridge";
import type { FileEntry } from "../types/agent";
import { useAppStore } from "./useAppStore";

// The preview index and the new-tab launcher should resolve the same query,
// including files in directories the user has never expanded.
export function usePreviewSearch(root: string, query: string, openMissing = true) {
  const open = useAppStore((s) => s.openFilePreview);
  const [submitted, setSubmitted] = useState("");
  const [search, setSearch] = useState<{ key: string; files: FileEntry[]; failed?: boolean }>();

  const key = JSON.stringify([root, query]);
  const result = search?.key === key ? search : undefined;
  const isPath = /^(?:file:|[~./\\]|[a-z]:[\\/])/i.test(query) || /[\\/]/.test(query);
  const searching = !!query && !isPath && !result;
  const select = (path: string) => open({ path, workspacePath: root });

  useEffect(() => {
    setSubmitted("");
    setSearch(undefined);
    if (!query || isPath) return;
    let cancelled = false;
    const timer = setTimeout(async () => {
      try {
        const files = await searchWorkspaceFiles(root, query, 30);
        if (!cancelled) setSearch({ key, files: files.filter((item) => !item.isDir).slice(0, 12) });
      } catch {
        if (!cancelled) setSearch({ key, files: [], failed: true });
      }
    }, 120);
    return () => {
      cancelled = true;
      clearTimeout(timer);
    };
  }, [root, query, key, isPath]);

  useEffect(() => {
    if (submitted !== key || !query || searching) return;
    setSubmitted("");
    const files = result?.files ?? [];
    const exact = files.find((file) => file.path === query);
    const named = files.filter((file) => file.name === query);
    const match =
      exact ??
      (named.length === 1 ? named[0] : files.length === 1 && !query.includes(".") ? files[0] : undefined);
    // Keep ambiguous search results on screen for an explicit choice.
    if (!match && files.length) return;
    if (!match && !isPath && !openMissing) return;
    open({ path: match?.path ?? query, workspacePath: root });
  }, [submitted, key, query, searching, result, root, open, openMissing, isPath]);

  return { searching, isPath, result, select, submit: () => setSubmitted(key) };
}
