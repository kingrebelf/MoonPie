import { createHash } from 'node:crypto';
import { open, rename, rm } from 'node:fs/promises';

/**
 * Disk-aware, throttled sequential I/O for the preloader.
 *
 * `StreamGate` hands out read streams: at most `maxStreams` at once, never two on one physical disk, and a path under
 * an `exclusive` prefix only when nothing else reads (an HPE Smart Array that resets two of its volumes under
 * sustained parallel I/O is the reason). `readThrough` and `copyThrough` read a file front to back in chunks at a
 * capped rate, which is what puts it in the page cache (a `WILLNEED` hint alone may be ignored).
 */

export interface StreamRequest {
  /** Physical disk, or null when unknown (then the path's mount stands in for it). */
  device: string | null;
  path: string;
}

interface Waiter {
  request: StreamRequest;
  resolve: (release: () => void) => void;
  reject: (error: Error) => void;
  signal?: AbortSignal;
}

export interface GateOptions {
  maxStreams: () => number;
  exclusive: () => string[];
}

export class StreamGate {
  private readonly active = new Map<number, StreamRequest>();
  private readonly waiters: Waiter[] = [];
  private seq = 0;

  constructor(private readonly options: GateOptions) {}

  get activeCount(): number {
    return this.active.size;
  }

  isExclusive(path: string): boolean {
    return this.options.exclusive().some((prefix) => prefix && (path === prefix || path.startsWith(prefix.endsWith('/') ? prefix : `${prefix}/`)));
  }

  /** May this request start next to what is running now? */
  canStart(request: StreamRequest): boolean {
    if (this.active.size >= Math.max(1, this.options.maxStreams())) return false;
    if (this.active.size === 0) return true;
    if (this.isExclusive(request.path)) return false;
    for (const running of this.active.values()) {
      if (this.isExclusive(running.path)) return false;
      if (running.device !== null && running.device === request.device) return false;
      if (running.device === null && request.device === null) return false;
    }
    return true;
  }

  /** Wait for a stream; resolves with its release function. */
  acquire(request: StreamRequest, signal?: AbortSignal): Promise<() => void> {
    return new Promise((resolve, reject) => {
      if (signal?.aborted) return reject(new Error('cancelled'));
      const waiter: Waiter = { request, resolve, reject, signal };
      signal?.addEventListener('abort', () => {
        const index = this.waiters.indexOf(waiter);
        if (index >= 0) {
          this.waiters.splice(index, 1);
          reject(new Error('cancelled'));
        }
      }, { once: true });
      this.waiters.push(waiter);
      this.pump();
    });
  }

  private pump(): void {
    // In order, but a waiter blocked by its disk does not hold up one for another disk.
    for (let i = 0; i < this.waiters.length; ) {
      const waiter = this.waiters[i] as Waiter;
      if (!this.canStart(waiter.request)) {
        i++;
        continue;
      }
      this.waiters.splice(i, 1);
      const id = ++this.seq;
      this.active.set(id, waiter.request);
      let released = false;
      waiter.resolve(() => {
        if (released) return;
        released = true;
        this.active.delete(id);
        this.pump();
      });
    }
  }
}

/** Sleep that ends early (and throws) when the signal aborts. */
export function sleep(ms: number, signal?: AbortSignal): Promise<void> {
  return new Promise((resolve, reject) => {
    if (signal?.aborted) return reject(new Error('cancelled'));
    const timer = setTimeout(() => {
      signal?.removeEventListener('abort', onAbort);
      resolve();
    }, ms);
    const onAbort = (): void => {
      clearTimeout(timer);
      reject(new Error('cancelled'));
    };
    signal?.addEventListener('abort', onAbort, { once: true });
  });
}

/** Delay that keeps `bytes` read since `startedAt` at or under `mbPerS`. */
export function throttleDelayMs(bytes: number, startedAt: number, now: number, mbPerS: number): number {
  if (mbPerS <= 0) return 0;
  const due = startedAt + (bytes / (mbPerS * 1e6)) * 1000;
  return Math.max(0, Math.ceil(due - now));
}

export interface StreamOptions {
  chunkBytes: number;
  mbPerS: number;
  signal?: AbortSignal;
  /** Called after every chunk with the bytes done so far. */
  onProgress?: (doneBytes: number) => void;
  /** Checked between chunks; a reason pauses the stream until it returns null (memory floor, pressure). */
  pauseReason?: () => string | null;
  onPause?: (reason: string | null) => void;
  /** Injected clock and sleep, for tests. */
  now?: () => number;
  wait?: (ms: number, signal?: AbortSignal) => Promise<void>;
}

async function stream(file: string, options: StreamOptions, sink?: (chunk: Buffer) => Promise<void>): Promise<{ bytes: number; ms: number }> {
  const now = options.now ?? Date.now;
  const wait = options.wait ?? sleep;
  const handle = await open(file, 'r');
  const buffer = Buffer.allocUnsafe(options.chunkBytes);
  const started = now();
  let paused = 0;
  let done = 0;
  try {
    for (;;) {
      if (options.signal?.aborted) throw new Error('cancelled');
      let reason = options.pauseReason?.() ?? null;
      if (reason) {
        options.onPause?.(reason);
        const pauseStart = now();
        while (reason) {
          await wait(2000, options.signal);
          reason = options.pauseReason?.() ?? null;
        }
        paused += now() - pauseStart;
        options.onPause?.(null);
      }
      const { bytesRead } = await handle.read(buffer, 0, buffer.length, done);
      if (bytesRead === 0) break;
      if (sink) await sink(buffer.subarray(0, bytesRead));
      done += bytesRead;
      options.onProgress?.(done);
      const delay = throttleDelayMs(done, started + paused, now(), options.mbPerS);
      if (delay > 0) await wait(delay, options.signal);
    }
  } finally {
    await handle.close();
  }
  return { bytes: done, ms: Math.max(1, now() - started - paused) };
}

/** Read a file through, front to back, so its pages land in the page cache. */
export function readThrough(file: string, options: StreamOptions): Promise<{ bytes: number; ms: number }> {
  return stream(file, options);
}

/**
 * Copy a file into the pin directory: written to `<dst>.partial`, hashed on the way (sha256), renamed when complete.
 * A cancelled or failed copy leaves nothing behind.
 */
export async function copyThrough(src: string, dst: string, options: StreamOptions): Promise<{ bytes: number; ms: number; sha256: string }> {
  const partial = `${dst}.partial`;
  const hash = createHash('sha256');
  const out = await open(partial, 'w', 0o600);
  let position = 0;
  try {
    const result = await stream(src, options, async (chunk) => {
      hash.update(chunk);
      await out.write(chunk, 0, chunk.length, position);
      position += chunk.length;
    });
    await out.close();
    await rename(partial, dst);
    return { ...result, sha256: hash.digest('hex') };
  } catch (error) {
    await out.close().catch(() => undefined);
    await rm(partial, { force: true });
    throw error;
  }
}

/** sha256 of a file (used to re-verify a pinned copy; it is in RAM, so this is fast). */
export async function sha256File(file: string, signal?: AbortSignal): Promise<string> {
  const hash = createHash('sha256');
  await stream(file, { chunkBytes: 16 * 2 ** 20, mbPerS: 0, signal }, async (chunk) => void hash.update(chunk));
  return hash.digest('hex');
}
