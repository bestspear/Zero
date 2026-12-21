import fsp from "node:fs/promises";
import os from "node:os";
import path from "node:path";

function expandTilde(p: string): string {
  if (p === "~") return os.homedir();
  if (p.startsWith("~/")) return path.join(os.homedir(), p.slice(2));
  return p;
}

export async function resolveSafeWritePath(
  root: string,
  relPath: string,
  fullAccess = false
): Promise<string> {
  const rootCanon = await fsp.realpath(root);
  const rootResolved = path.resolve(root);
  const trimmed = expandTilde(relPath.trim());
  if (!trimmed) throw new Error("path is required");

  let candidate: string;
  if (path.isAbsolute(trimmed)) {
    const absResolved = path.resolve(trimmed);
    const rawPrefix = rootResolved.endsWith(path.sep) ? rootResolved : rootResolved + path.sep;
    if (absResolved === rootResolved) {
      candidate = rootCanon;
    } else if (absResolved.startsWith(rawPrefix)) {
      candidate = path.join(rootCanon, absResolved.slice(rawPrefix.length));
    } else {
      candidate = absResolved;
    }
  } else {
    candidate = path.resolve(rootCanon, trimmed);
  }

  if (!fullAccess) {
    const prefix = rootCanon.endsWith(path.sep) ? rootCanon : rootCanon + path.sep;
    if (candidate !== rootCanon && !candidate.startsWith(prefix)) {
      throw new Error("Path escapes workspace root");
    }
    // Walk up to nearest existing ancestor and verify realpath containment (blocks symlink & dangling symlink escapes)
    let probe = candidate;
    let symlinkDepth = 0;
    while (true) {
      let realProbe: string | null = null;
      try {
        realProbe = await fsp.realpath(probe);
      } catch (err) {
        const code = (err as NodeJS.ErrnoException)?.code;
        if (code !== "ENOENT" && code !== "ENOTDIR") {
          throw err;
        }
        // Check whether `probe` itself is a dangling symlink pointing outside the workspace
        try {
          const lst = await fsp.lstat(probe);
          if (lst.isSymbolicLink()) {
            symlinkDepth += 1;
            if (symlinkDepth > 10) {
              throw new Error("Path escapes workspace root via symlink loop");
            }
            const linkTarget = await fsp.readlink(probe);
            const resolvedTarget = path.resolve(path.dirname(probe), linkTarget);
            if (resolvedTarget !== rootCanon && !resolvedTarget.startsWith(prefix)) {
              throw new Error("Path escapes workspace root via dangling symlink");
            }
            probe = resolvedTarget;
            continue;
          }
        } catch (lstatErr) {
          const lCode = (lstatErr as NodeJS.ErrnoException)?.code;
          if (lCode !== "ENOENT" && lCode !== "ENOTDIR") {
            throw lstatErr;
          }
        }
        const parent = path.dirname(probe);
        if (parent === probe) break;
        probe = parent;
        continue;
      }
      if (realProbe !== rootCanon && !realProbe.startsWith(prefix)) {
        throw new Error("Path escapes workspace root via symlink");
      }
      break;
    }
  }
  return candidate;
}

export async function resolveSafeCwd(
  workspacePath: string,
  cwdArg?: string,
  fullAccess = false
): Promise<string> {
  const rootCanon = await fsp.realpath(workspacePath);
  const trimmed = typeof cwdArg === "string" ? expandTilde(cwdArg.trim()) : "";
  let targetDir = rootCanon;
  if (trimmed && trimmed !== "." && trimmed !== "./") {
    targetDir = await resolveSafeWritePath(workspacePath, trimmed, fullAccess);
  }
  let stat;
  try {
    stat = await fsp.stat(targetDir);
  } catch {
    throw new Error(`Working directory does not exist: ${targetDir}`);
  }
  if (!stat.isDirectory()) {
    throw new Error(`Working directory is not a directory: ${targetDir}`);
  }
  const realTarget = await fsp.realpath(targetDir);
  if (!fullAccess) {
    const prefix = rootCanon.endsWith(path.sep) ? rootCanon : rootCanon + path.sep;
    if (realTarget !== rootCanon && !realTarget.startsWith(prefix)) {
      throw new Error("Working directory escapes workspace root");
    }
  }
  return realTarget;
}
