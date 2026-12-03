/**
 * Media files in the renderer: main reads them (a workspace file, a job's result) and sends the bytes; they become
 * `blob:` URLs here, which is all the page's CSP lets `<img>`, `<audio>`, `<video>` and the GLB loader use.
 * URLs are cached by key and revoked when they fall out of a small LRU.
 */
import type { MediaFile } from '@moonpie/ui/media';
import type { JobFileWhich, MediaBytes } from '../../../shared/media';
import { call } from '../../lib/ipc';

const MAX = 120;
const cache = new Map<string, Promise<string>>();

function remember(key: string, make: () => Promise<MediaBytes>): Promise<string> {
  const hit = cache.get(key);
  if (hit) {
    cache.delete(key);
    cache.set(key, hit);
    return hit;
  }
  const p = make().then((b) => URL.createObjectURL(new Blob([b.data as BlobPart], { type: b.mime })));
  // A failure is not cached: the next render may try again (the file may appear, the server may be back).
  p.catch(() => cache.delete(key));
  cache.set(key, p);
  while (cache.size > MAX) {
    const [oldKey, old] = cache.entries().next().value as [string, Promise<string>];
    cache.delete(oldKey);
    void old.then((u) => URL.revokeObjectURL(u), () => {});
  }
  return p;
}

/** Forget a cached file (after it changed). */
export function forgetBlob(prefix: string): void {
  for (const [k, p] of cache) {
    if (!k.startsWith(prefix)) continue;
    cache.delete(k);
    void p.then((u) => URL.revokeObjectURL(u), () => {});
  }
}

/** Where the files of a transcript live: a session (any environment) or a local folder (fleet tasks). */
export type WorkspaceRef = { sessionId: string } | { cwd: string };

/** A resolver for `MediaResultCard`: workspace files of a session through IPC. */
export function workspaceResolver(where: WorkspaceRef): (file: MediaFile) => Promise<string> {
  return (file) => {
    const scope = 'sessionId' in where ? `s:${where.sessionId}` : `c:${where.cwd}`;
    return remember(`${scope}|${file.path}|${file.bytes}`, () => call('media.readFile', { ...where, path: file.path }));
  };
}

/** A job's file from the active server. */
export function jobFileUrl(jobId: string, which: JobFileWhich, name?: string): Promise<string> {
  return remember(`j:${jobId}|${which}|${name ?? ''}`, () => call('studio.file', { jobId, which, ...(name ? { name } : {}) }));
}

/** Bytes the renderer already has (speech answers). */
export function bytesUrl(key: string, bytes: MediaBytes): Promise<string> {
  return remember(key, () => Promise.resolve(bytes));
}
