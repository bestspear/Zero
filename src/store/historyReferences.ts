import type { FileCheck } from "../types/agent";
import type { ZeroDesktopAPI } from "../../shared/contracts/desktop";

export type HistoryFile = FileCheck & {
  resolvedPath?: string;
  artifactId?: string;
  choices?: string[];
};

export type ReferenceDocument = { name: string; artifactId: string };

// A short name can stand for a file below the project. An explicit absolute,
// parent-relative or hidden path must never silently become a different file.
export function canResolveReference(path: string) {
  const relative = path.replace(/\\/g, "/").replace(/^(?:\.\/)+/, "");
  return !!relative && !/^(?:[a-z]:|~|\/)|\0/i.test(relative) &&
    relative.split("/").every(part => part && !part.startsWith("."));
}

function nameOf(path: string) {
  return path.slice(path.lastIndexOf("/") + 1).normalize("NFC");
}

/** Only assistant references are eligible. Attachments and actual tool paths
 * keep their original identity even if they were deleted or moved. */
export async function checkHistoryFiles(
  root: string,
  paths: string[],
  references: ReadonlySet<string>,
  documents: ReferenceDocument[],
  workspace: Pick<ZeroDesktopAPI["workspace"], "checkFiles" | "findHistoryFiles">
) {
  const files = new Map<string, HistoryFile>();
  const check = async (batch: string[]) => {
    for (let i = 0; i < batch.length; i += 64) {
      try {
        const results = await workspace.checkFiles(root, batch.slice(i, i + 64));
        for (const item of results) files.set(item.path, item);
      } catch {
        // Keep independent results when one IPC batch fails.
      }
    }
  };
  await check(paths);
  const missing = [...references].filter(path =>
    files.get(path)?.status === "missing" && canResolveReference(path));
  if (!missing.length) return files;

  const names = [...new Set(missing.map(nameOf))];
  // Keep session evidence even if project search is unavailable or limited.
  const found = await workspace.findHistoryFiles?.(root, names).catch(() => []) ?? [];
  await check(found.filter(path => !files.has(path)));

  const byName = new Map<string, HistoryFile[]>();
  for (const file of files.values()) {
    if (file.status !== "ready" || !file.absolutePath || !canResolveReference(file.path)) continue;
    const name = nameOf(file.path);
    const group = byName.get(name) ?? [];
    group.push(file);
    byName.set(name, group);
  }
  const projectName = root.replace(/\\/g, "/").split("/").filter(Boolean).pop()?.normalize("NFC");
  for (const path of missing) {
    const ref = path.normalize("NFC");
    const docs = documents.filter(doc => doc.name.normalize("NFC") === ref);
    if (docs.length === 1) {
      files.set(path, { path, status: "ready", artifactId: docs[0].artifactId });
      continue;
    }
    const matches = new Map<string, HistoryFile>();
    for (const file of byName.get(nameOf(path)) ?? []) {
      const candidate = file.path.normalize("NFC");
      if (candidate === ref || candidate.endsWith("/" + ref) || projectName + "/" + candidate === ref) {
        matches.set(file.absolutePath!, file);
      }
    }
    if (matches.size === 1) {
      const [file] = matches.values();
      files.set(path, { ...file, path, resolvedPath: file.path });
    } else if (matches.size > 1) {
      files.set(path, { path, status: "missing", choices: [...matches.values()].map(file => file.path) });
    }
  }
  return files;
}
