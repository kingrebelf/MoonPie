/**
 * The Studio gallery's bulk actions in main (delete, star and save many jobs at once), plus rename and "Sing in a
 * library voice". `StudioService` calls these with its own authenticated fetchers, so the key stays in main.
 *
 * Bulk delete: the server's `POST /v1/jobs/bulk-delete` `{ids}` (one request, an answer of
 * `{deleted, not_found, busy, failed}`; docs/LIBRARY.md). Already gone counts as deleted, still running as failed.
 * Older servers do not: a 404, 405 or 501 there makes this fall back to one `DELETE /v1/jobs/{id}` per job (four at a
 * time) and remember, per server address, not to try the bulk route again this run.
 */
import { promises as fs } from 'node:fs';
import nodePath from 'node:path';
import type { JobCreated, JobView } from '@moonpie/shared';
import { eachLimited, type BulkDeleteResult, type BulkDownloadResult, type BulkResult } from '../shared/gallery.js';
import { AppError } from './context.js';
import { GenHttpError } from './media.js';

export const BULK_DELETE_ROUTE = '/v1/jobs/bulk-delete';
/** Jobs one bulk call may name (the IPC schema enforces the same). */
export const BULK_MAX = 200;
const PER_ITEM_CONCURRENCY = 4;

/** Server addresses known to lack the bulk delete route (forgotten on restart: a server may be upgraded). */
const noBulkRoute = new Set<string>();
export function forgetBulkSupport(): void {
  noBulkRoute.clear();
}

export interface GalleryIo {
  /** The active server's address (the key of the bulk-route memory). */
  baseUrl: string;
  /** A JSON request to the active server with the key; throws `GenHttpError` on an error status. */
  json<T>(path: string, init?: { method?: string; json?: unknown; timeoutMs?: number }): Promise<T>;
}

/** Unique ids, in order, at most `BULK_MAX`. */
export function cleanIds(ids: readonly string[]): string[] {
  const out = [...new Set(ids)];
  if (out.length > BULK_MAX) throw new AppError('invalid_request', `At most ${BULK_MAX} items at a time.`);
  return out;
}

const routeMissing = (e: unknown): boolean => e instanceof GenHttpError && (e.status === 404 || e.status === 405 || e.status === 501);

/** Delete many jobs: the bulk route when the server has it, else one by one. Never throws for a single failure. */
export async function removeMany(io: GalleryIo, ids: readonly string[]): Promise<BulkDeleteResult> {
  const list = cleanIds(ids);
  if (!list.length) return { done: [], failed: [], bulk: false };
  if (!noBulkRoute.has(io.baseUrl)) {
    try {
      const res = await io.json<{ deleted?: unknown; failed?: unknown; not_found?: unknown; busy?: unknown }>(BULK_DELETE_ROUTE, { method: 'POST', json: { ids: list }, timeoutMs: 120_000 });
      const strings = (v: unknown): string[] => (Array.isArray(v) ? v.filter((x): x is string => typeof x === 'string') : []);
      // Already gone (`not_found`) counts as deleted; still running (`busy`) is a failure the user can act on.
      const deleted = [...strings(res.deleted), ...strings(res.not_found)];
      const busy = strings(res.busy).map((id) => ({ id, error: 'Still running: cancel it first' }));
      const failed = Array.isArray(res.failed)
        ? res.failed.flatMap((f) => {
            if (typeof f === 'string') return [{ id: f, error: 'Not deleted' }];
            if (f && typeof f === 'object' && typeof (f as { id?: unknown }).id === 'string') {
              const err = (f as { error?: unknown; message?: unknown }).error ?? (f as { message?: unknown }).message;
              const text = typeof err === 'string' ? err : err && typeof err === 'object' && typeof (err as { message?: unknown }).message === 'string' ? (err as { message: string }).message : 'Not deleted';
              return [{ id: (f as { id: string }).id, error: text }];
            }
            return [];
          })
        : [];
      failed.push(...busy);
      // A server that answered without listing anything: take it as done for every id not reported as failed.
      const failedIds = new Set(failed.map((f) => f.id));
      const done = Array.isArray(res.deleted) ? list.filter((id) => deleted.includes(id)) : list.filter((id) => !failedIds.has(id));
      return { done, failed, bulk: true };
    } catch (e) {
      if (!routeMissing(e)) throw e;
      noBulkRoute.add(io.baseUrl);
    }
  }
  const r = await eachLimited(list, PER_ITEM_CONCURRENCY, (id) => io.json(`/v1/jobs/${encodeURIComponent(id)}`, { method: 'DELETE' }).catch((e: unknown) => {
    // Already gone counts as deleted.
    if (e instanceof GenHttpError && e.status === 404) return null;
    throw e;
  }));
  return { ...r, bulk: false };
}

/** Star or unstar many jobs (`PATCH /v1/jobs/{id}` `{favorite}` each, four at a time). */
export function favoriteMany(io: GalleryIo, ids: readonly string[], favorite: boolean): Promise<BulkResult> {
  return eachLimited(cleanIds(ids), PER_ITEM_CONCURRENCY, (id) => io.json(`/v1/jobs/${encodeURIComponent(id)}`, { method: 'PATCH', json: { favorite } }));
}

/** Rename a job (`PATCH /v1/jobs/{id}` `{name}`): at most 80 characters, an empty name clears it. */
export async function rename(io: GalleryIo, jobId: string, name: string): Promise<JobView> {
  const clean = [...name].map((c) => (c.charCodeAt(0) < 32 || c.charCodeAt(0) === 127 ? ' ' : c)).join('').trim();
  if (clean.length > 80) throw new AppError('invalid_request', 'A name is at most 80 characters.');
  return io.json<JobView>(`/v1/jobs/${encodeURIComponent(jobId)}`, { method: 'PATCH', json: { name: clean } });
}

export interface MusicVoiceInput {
  job_id: string;
  voice: string;
  similarity?: number | undefined;
  pitch?: 'auto' | number | undefined;
  quality?: 'fast' | 'high' | undefined;
}

/** `POST /v1/music/voice`: a finished song sung again in a cloned voice of the library. */
export function musicVoice(io: GalleryIo, req: MusicVoiceInput): Promise<JobCreated> {
  const body: Record<string, unknown> = { job_id: req.job_id, voice: req.voice };
  if (req.similarity !== undefined) body.similarity = req.similarity;
  if (req.pitch !== undefined) body.pitch = req.pitch;
  if (req.quality !== undefined) body.quality = req.quality;
  return io.json<JobCreated>('/v1/music/voice', { method: 'POST', json: body, timeoutMs: 180_000 });
}

/** A file name not taken yet in `folder` (`name`, `name-2`, ...), written exclusively. */
export async function writeUnique(folder: string, name: string, data: Uint8Array, mode = 0o644): Promise<string> {
  const ext = nodePath.extname(name);
  const stem = nodePath.basename(name, ext).replace(/[^\w.-]+/g, '_').replace(/^\.+/, '') || 'file';
  const safeExt = ext.replace(/[^\w.]+/g, '');
  for (let n = 1; n < 1000; n++) {
    const target = nodePath.join(folder, `${stem}${n > 1 ? `-${n}` : ''}${safeExt}`);
    try {
      await fs.writeFile(target, data, { flag: 'wx', mode });
      return target;
    } catch (err) {
      if ((err as NodeJS.ErrnoException).code === 'EEXIST') continue;
      throw err;
    }
  }
  throw new AppError('exists', 'Too many files with that name.');
}

/**
 * Save many jobs' main files into one folder, three at a time. `fetchFile` gives the bytes and the name for a job
 * (the caller picks the GLB of a 3D model, the result of anything else); failed or unfinished jobs are reported.
 */
export async function downloadMany(ids: readonly string[], folder: string | null, fetchFile: (id: string) => Promise<{ name: string; data: Uint8Array }>, write: (name: string, data: Uint8Array) => Promise<string> = (n, d) => writeUnique(folder!, n, d)): Promise<BulkDownloadResult> {
  const list = cleanIds(ids);
  if (!folder) return { folder: null, done: [], failed: [] };
  await fs.mkdir(folder, { recursive: true });
  const r = await eachLimited(list, 3, async (id) => {
    const f = await fetchFile(id);
    await write(f.name, f.data);
  });
  return { folder, ...r };
}
