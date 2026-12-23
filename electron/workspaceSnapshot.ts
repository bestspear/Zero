import { randomUUID } from "node:crypto";
import fs from "node:fs";
import fsp from "node:fs/promises";
import path from "node:path";

function errorCode(error: unknown): string {
  const code = (error as NodeJS.ErrnoException | null)?.code;
  return typeof code === "string" && code ? code : "EIO";
}

// Bound UTF-8 conversion work per write. Splitting a surrogate pair would
// otherwise turn a single character into two replacement characters on disk.
function* chunks(data: string) {
  let start = 0;
  while (start < data.length) {
    let end = Math.min(start + 256 * 1024, data.length);
    const last = data.charCodeAt(end - 1);
    if (end < data.length && last >= 0xd800 && last <= 0xdbff) end--;
    yield data.slice(start, end);
    start = end;
  }
}

/** One owner per workspace directory. The renderer owns the JSON schema. */
export class WorkspaceSnapshot {
  private readonly file: string;
  private issued = 0;
  private committed = 0;

  constructor(private readonly directory: string) {
    this.file = path.join(directory, "workspace-state.json");
  }

  read(): { data: string | null; error?: string } {
    try {
      return { data: fs.readFileSync(this.file, "utf8") };
    } catch (error) {
      const code = errorCode(error);
      return code === "ENOENT" ? { data: null } : { data: null, error: code };
    }
  }

  writeSync(data: string): string | null {
    if (typeof data !== "string" || !data.length) return "EINVAL";
    const temp = `${this.file}.${randomUUID()}.tmp`;
    let owned = false;
    try {
      fs.mkdirSync(this.directory, { recursive: true, mode: 0o700 });
      const fd = fs.openSync(temp, "wx", 0o600);
      owned = true;
      try {
        for (const chunk of chunks(data)) fs.writeFileSync(fd, chunk);
        fs.fsyncSync(fd);
      } finally {
        fs.closeSync(fd);
      }
      fs.renameSync(temp, this.file);
      this.committed = ++this.issued;
      return null;
    } catch (error) {
      if (owned) {
        try { fs.unlinkSync(temp); } catch { /* Keep the original error. */ }
      }
      return errorCode(error);
    }
  }

  async write(data: string): Promise<string | null> {
    if (typeof data !== "string" || !data.length) return "EINVAL";
    const ticket = ++this.issued;
    const temp = `${this.file}.${randomUUID()}.tmp`;
    let owned = false;
    try {
      await fsp.mkdir(this.directory, { recursive: true, mode: 0o700 });
      if (ticket < this.committed) return null;
      const handle = await fsp.open(temp, "wx", 0o600);
      owned = true;
      try {
        await handle.writeFile(chunks(data));
        await handle.sync();
      } finally {
        await handle.close();
      }
      // Keep the check and rename in the same turn so a newer synchronous
      // checkpoint cannot land between them. Failed writes do not advance it.
      if (ticket > this.committed) {
        fs.renameSync(temp, this.file);
        this.committed = ticket;
        owned = false;
      }
      return null;
    } catch (error) {
      return errorCode(error);
    } finally {
      if (owned) await fsp.unlink(temp).catch(() => {});
    }
  }
}
