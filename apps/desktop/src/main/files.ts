/** Small crash-safe file helpers used for everything the app persists itself. */
import { promises as fs } from 'node:fs';
import nodePath from 'node:path';

/** Write through a temporary file and rename, so a crash never leaves a half-written file behind. */
export async function writeFileAtomic(file: string, data: string | Uint8Array, mode = 0o600): Promise<void> {
  await fs.mkdir(nodePath.dirname(file), { recursive: true });
  const tmp = `${file}.${process.pid}.${Date.now().toString(36)}.tmp`;
  const handle = await fs.open(tmp, 'w', mode);
  try {
    await handle.writeFile(data);
    await handle.sync().catch(() => {});
  } finally {
    await handle.close();
  }
  try {
    await fs.rename(tmp, file);
  } catch (err) {
    await fs.rm(tmp, { force: true });
    throw err;
  }
}

export async function readJson<T = unknown>(file: string): Promise<T | null> {
  let raw: string;
  try {
    raw = await fs.readFile(file, 'utf8');
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code === 'ENOENT') return null;
    throw err;
  }
  try {
    return JSON.parse(raw) as T;
  } catch {
    // Keep the unreadable file for inspection instead of silently overwriting it.
    await fs.rename(file, `${file}.corrupt-${Date.now()}`).catch(() => {});
    return null;
  }
}

export async function writeJson(file: string, value: unknown): Promise<void> {
  await writeFileAtomic(file, `${JSON.stringify(value, null, 2)}\n`);
}

/** Append-only JSON-lines writer. Writes are queued so lines never interleave. */
export class JsonlWriter {
  private queue: Promise<void> = Promise.resolve();
  private ready = false;
  constructor(readonly file: string) {}

  append(record: unknown): void {
    const line = `${JSON.stringify(record)}\n`;
    this.queue = this.queue
      .then(async () => {
        if (!this.ready) {
          await fs.mkdir(nodePath.dirname(this.file), { recursive: true });
          this.ready = true;
        }
        await fs.appendFile(this.file, line, { mode: 0o600 });
      })
      .catch(() => {});
  }

  flush(): Promise<void> {
    return this.queue;
  }
}

/** Read a JSON-lines file, skipping lines cut short by a crash. */
export async function readJsonl<T>(file: string, limit?: number): Promise<T[]> {
  let raw: string;
  try {
    raw = await fs.readFile(file, 'utf8');
  } catch {
    return [];
  }
  const out: T[] = [];
  for (const line of raw.split('\n')) {
    if (!line) continue;
    try {
      out.push(JSON.parse(line) as T);
    } catch {
      /* torn line */
    }
  }
  return limit && out.length > limit ? out.slice(out.length - limit) : out;
}

/** Serialise async jobs that touch the same file. */
export class Debounced {
  private timer: NodeJS.Timeout | null = null;
  private pending: Promise<void> = Promise.resolve();
  constructor(
    private readonly job: () => Promise<void>,
    private readonly delayMs = 150,
  ) {}
  schedule(): void {
    if (this.timer) return;
    this.timer = setTimeout(() => {
      this.timer = null;
      this.pending = this.pending.then(this.job).catch(() => {});
    }, this.delayMs);
  }
  async flush(): Promise<void> {
    if (this.timer) {
      clearTimeout(this.timer);
      this.timer = null;
      this.pending = this.pending.then(this.job).catch(() => {});
    }
    await this.pending;
  }
}

export function safeFileName(name: string): string {
  return name.replace(/[^A-Za-z0-9._-]+/g, '_').replace(/^\.+/, '_').slice(0, 120) || '_';
}
