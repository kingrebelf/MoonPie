import { createHash } from 'node:crypto';
import { createReadStream, createWriteStream, existsSync, mkdirSync, renameSync, statSync, unlinkSync } from 'node:fs';
import { dirname } from 'node:path';
import { Readable } from 'node:stream';
import { pipeline } from 'node:stream/promises';

export interface DownloadSpec {
  url: string;
  dest: string;
  size_bytes?: number | null;
  sha256?: string | null;
}

export interface DownloadProgress {
  spec: DownloadSpec;
  received: number;
  total: number | null;
  phase: 'downloading' | 'verifying' | 'done' | 'skipped';
}

export interface DownloadOptions {
  /** Bearer token (Hugging Face), sent only to the hosts in `tokenHosts`. */
  token?: string | null;
  tokenHosts?: string[];
  onProgress?: (progress: DownloadProgress) => void;
  signal?: AbortSignal;
  fetchImpl?: typeof fetch;
  retries?: number;
  /** Extra request headers (the GitHub release asset API wants `Accept: application/octet-stream`). */
  headers?: Record<string, string>;
}

export class DownloadError extends Error {
  constructor(
    message: string,
    readonly status?: number,
  ) {
    super(message);
  }
}

export async function sha256File(path: string): Promise<string> {
  const hash = createHash('sha256');
  await pipeline(createReadStream(path), hash);
  return hash.digest('hex');
}

const partOf = (dest: string): string => `${dest}.part`;

/**
 * Fetch one file. Resumable: bytes go to `<dest>.part`, and a rerun continues with a `Range` request. The file is
 * renamed into place only after its size and (when known) sha256 match, so `dest` is never a half file.
 */
export async function downloadFile(spec: DownloadSpec, options: DownloadOptions = {}): Promise<'downloaded' | 'present'> {
  const report = (received: number, total: number | null, phase: DownloadProgress['phase']): void => options.onProgress?.({ spec, received, total, phase });
  if (existsSync(spec.dest)) {
    const size = statSync(spec.dest).size;
    if (spec.size_bytes == null || size === spec.size_bytes) {
      report(size, size, 'skipped');
      return 'present';
    }
    // A complete-looking file of the wrong size is not trusted: fetch again.
    unlinkSync(spec.dest);
  }
  mkdirSync(dirname(spec.dest), { recursive: true });
  const part = partOf(spec.dest);
  const fetchImpl = options.fetchImpl ?? fetch;
  const retries = options.retries ?? 4;
  let lastError: unknown = null;

  for (let attempt = 0; attempt <= retries; attempt += 1) {
    let offset = existsSync(part) ? statSync(part).size : 0;
    if (spec.size_bytes != null && offset > spec.size_bytes) {
      unlinkSync(part);
      offset = 0;
    }
    if (spec.size_bytes != null && offset === spec.size_bytes) break;
    const headers: Record<string, string> = { 'user-agent': 'moonpie-installer', ...options.headers };
    if (offset > 0) headers.range = `bytes=${offset}-`;
    const host = new URL(spec.url).host;
    if (options.token && (options.tokenHosts ?? ['huggingface.co']).includes(host)) headers.authorization = `Bearer ${options.token}`;
    try {
      const response = await fetchImpl(spec.url, { headers, redirect: 'follow', signal: options.signal });
      if (response.status === 401 || response.status === 403) {
        throw new DownloadError(`${spec.url}: access denied (HTTP ${response.status}). The repository is gated: accept its licence on the website and supply a token.`, response.status);
      }
      if (response.status === 416) {
        // The part file is already complete (or longer than the remote file).
        await response.body?.cancel();
        break;
      }
      if (!response.ok || !response.body) throw new DownloadError(`${spec.url}: HTTP ${response.status}`, response.status);
      const resumed = response.status === 206;
      if (offset > 0 && !resumed) offset = 0; // The server ignored the range: start over.
      const length = Number(response.headers.get('content-length') ?? NaN);
      const total = spec.size_bytes ?? (Number.isFinite(length) ? length + offset : null);
      let received = offset;
      const sink = createWriteStream(part, { flags: resumed ? 'a' : 'w' });
      const source = Readable.fromWeb(response.body as import('node:stream/web').ReadableStream<Uint8Array>);
      source.on('data', (chunk: Buffer) => {
        received += chunk.length;
        report(received, total, 'downloading');
      });
      await pipeline(source, sink);
      if (total !== null && received < total) throw new DownloadError(`${spec.url}: the connection closed after ${received} of ${total} bytes`);
      break;
    } catch (error) {
      lastError = error;
      if (options.signal?.aborted) throw error;
      if (error instanceof DownloadError && (error.status === 401 || error.status === 403 || error.status === 404)) throw error;
      if (attempt === retries) throw error instanceof Error ? error : new Error(String(error));
      await new Promise((done) => setTimeout(done, Math.min(500 * 2 ** attempt, 8000)));
    }
  }
  if (!existsSync(part)) throw lastError instanceof Error ? lastError : new DownloadError(`${spec.url}: nothing was downloaded`);

  const size = statSync(part).size;
  if (spec.size_bytes != null && size !== spec.size_bytes) {
    throw new DownloadError(`${spec.dest}: expected ${spec.size_bytes} bytes, got ${size}. The partial file is kept; run again to resume.`);
  }
  if (spec.sha256) {
    report(size, size, 'verifying');
    const actual = await sha256File(part);
    if (actual !== spec.sha256) {
      unlinkSync(part);
      throw new DownloadError(`${spec.dest}: sha256 mismatch (expected ${spec.sha256}, got ${actual}). The file was removed.`);
    }
  }
  renameSync(part, spec.dest);
  report(size, size, 'done');
  return 'downloaded';
}

export interface BatchResult {
  spec: DownloadSpec;
  ok: boolean;
  result?: 'downloaded' | 'present';
  error?: string;
}

/** Fetch many files, at most `concurrency` at a time. One failure does not stop the others. */
export async function downloadAll(specs: DownloadSpec[], concurrency: number, options: DownloadOptions = {}): Promise<BatchResult[]> {
  const results: BatchResult[] = new Array<BatchResult>(specs.length);
  let next = 0;
  const worker = async (): Promise<void> => {
    for (;;) {
      const index = next;
      next += 1;
      const spec = specs[index];
      if (!spec) return;
      try {
        results[index] = { spec, ok: true, result: await downloadFile(spec, options) };
      } catch (error) {
        results[index] = { spec, ok: false, error: error instanceof Error ? error.message : String(error) };
      }
    }
  };
  await Promise.all(Array.from({ length: Math.max(1, Math.min(concurrency, specs.length)) }, worker));
  return results;
}
