import { createHash, randomUUID } from "node:crypto";
import fs from "node:fs/promises";
import path from "node:path";

function failure(code: string) {
  return Object.assign(new Error(code), { code });
}

function checkKey(key: unknown): asserts key is string {
  if (typeof key !== "string" || !/^[0-9a-f]{64}$/.test(key)) throw failure("EINVAL");
}

function digest(bytes: Buffer) {
  return createHash("sha256").update(bytes).digest("hex");
}

function isMissing(error: unknown) {
  return (error as NodeJS.ErrnoException | null)?.code === "ENOENT";
}

/** Immutable UI history pages shared by all conversations in one profile. */
export class HistoryArchive {
  private readonly pending = new Map<string, Promise<unknown>>();
  private sweep?: { keep: Set<string>; done: Promise<void> };

  constructor(private readonly directory: string) {}

  // Serialize competing accesses only to the same page. A startup sweep works
  // from an older index, so it must also protect pages touched while it runs.
  private async onPage<T>(key: string, action: () => Promise<T>): Promise<T> {
    this.sweep?.keep.add(key);
    const previous = this.pending.get(key) ?? Promise.resolve();
    const next = previous.then(action, action);
    this.pending.set(key, next);
    try {
      return await next;
    } finally {
      if (this.pending.get(key) === next) this.pending.delete(key);
    }
  }

  private async checkDirectory() {
    if (!(await fs.lstat(this.directory)).isDirectory()) throw failure("ENOTDIR");
  }

  private async pageBytes(file: string) {
    if (!(await fs.lstat(file)).isFile()) throw failure("EINVAL");
    return fs.readFile(file);
  }

  async write(data: unknown): Promise<string> {
    if (typeof data !== "string") throw failure("EINVAL");
    try { JSON.parse(data); } catch { throw failure("EINVAL"); }
    const bytes = Buffer.from(data, "utf8");
    const key = digest(bytes);
    return this.onPage(key, async () => {
      await fs.mkdir(this.directory, { recursive: true, mode: 0o700 });
      await this.checkDirectory();
      const file = path.join(this.directory, key + ".json");
      try {
        // Leave valid shared pages untouched. A new copy of the exact original
        // content can also restore a damaged file under its original key.
        if ((await this.pageBytes(file)).equals(bytes)) return key;
      } catch (error) {
        if (!isMissing(error)) throw error;
      }
      const temp = `${file}.${randomUUID()}.tmp`;
      const handle = await fs.open(temp, "wx", 0o600);
      try {
        try {
          await handle.writeFile(bytes);
          await handle.sync();
        } finally {
          await handle.close();
        }
        await fs.rename(temp, file);
      } catch (error) {
        await fs.unlink(temp).catch(() => {});
        throw error;
      }
      return key;
    });
  }

  async read(key: unknown): Promise<string> {
    checkKey(key);
    return this.onPage(key, async () => {
      await this.checkDirectory();
      const bytes = await this.pageBytes(path.join(this.directory, key + ".json"));
      if (digest(bytes) !== key) throw failure("EBADMSG");
      return bytes.toString("utf8");
    });
  }

  async prune(retained: unknown): Promise<void> {
    if (!Array.isArray(retained)) throw failure("EINVAL");
    for (const key of retained) checkKey(key);
    if (this.sweep) {
      for (const key of retained) this.sweep.keep.add(key);
      return this.sweep.done;
    }
    const keep = new Set([...retained, ...this.pending.keys()]);
    const done = this.removeUnreferenced(keep);
    this.sweep = { keep, done };
    try {
      await done;
    } finally {
      this.sweep = undefined;
    }
  }

  private async removeUnreferenced(keep: Set<string>) {
    try {
      await this.checkDirectory();
      const entries = await fs.readdir(this.directory, { withFileTypes: true });
      for (const entry of entries) {
        const key = /^([0-9a-f]{64})\.json$/.exec(entry.name)?.[1];
        if (!entry.isFile() || !key || keep.has(key)) continue;
        await this.onPage(key, () => fs.unlink(path.join(this.directory, entry.name)));
      }
    } catch (error) {
      if (!isMissing(error)) throw error;
    }
  }
}
