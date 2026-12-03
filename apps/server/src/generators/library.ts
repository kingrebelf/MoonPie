import { statSync } from 'node:fs';
import { open, type FileHandle } from 'node:fs/promises';
import type { Readable } from 'node:stream';
import type { JobKind, OwnerView, Scope } from '@moonpie/shared';
import { ArchiveSlots, handleSource, zipStream, type ZipStreamEntry } from '../agents/zip.js';
import { isAdmin, principalActor, principalAllows, type Principal } from '../auth/principal.js';
import type { AppContext } from '../context.js';
import { ApiError } from '../http/errors.js';
import { API_PROFILES, type ProfileSelector, type RouteContext, type RouteDef } from '../http/registry.js';
import { randomId } from '../util/crypto.js';
import { isRecord, nowS } from '../util/misc.js';
import { KIND_SCOPE, STUDIO_KINDS, STUDIO_SCOPE, type Api, type Studio } from './api.js';
import { safeStem } from './files.js';
import { mineSql, type JobRecord } from './jobs.js';
import { ownerViewOf } from './owner-view.js';

/**
 * The media library (docs/LIBRARY.md): one place for every generation of every kind, with mass actions.
 *
 *  - bulk delete, bulk favourite / tag and a zip download of many results at once, for any kind;
 *  - collections (named groups a person keeps) and free tags on a generation, stored in `media_collections`,
 *    `media_collection_items` and `media_tags` (migration 8);
 *  - a cross-kind listing with filters by kind, date, favourite, collection, tag and text.
 *
 * Who may act on what follows the job routes: a person (or key) acts on their own jobs, an admin on every job, and a
 * kind is only reached with its scope. Somebody else's job is, to the caller, a job that does not exist.
 */

const JOB_ID = /^[a-z0-9]{3}_[A-Za-z0-9]{8,40}$/;
const COLLECTION_ID = /^col_[A-Za-z0-9]{8,40}$/;
/** The most ids one bulk call takes. */
export const BULK_MAX = 500;
/** A zip download holds at most this many results and this many bytes of files (it is built in memory). */
export const ZIP_MAX_JOBS = 300;
export const ZIP_MAX_BYTES = 512 * 1024 * 1024;
export const COLLECTIONS_MAX = 200;
export const TAGS_PER_CALL = 20;
export const COLLECTION_COLORS = ['violet', 'blue', 'teal', 'green', 'amber', 'orange', 'rose', 'slate'] as const;
export const COLLECTION_ICONS = ['folder', 'star', 'heart', 'sparkles', 'image', 'music', 'box', 'film', 'mic', 'palette', 'camera', 'bookmark'] as const;
/** Media kinds: training runs live in the Training studio (`/v1/training/runs`), not in the media library. */
const ALL_KINDS = (Object.keys(KIND_SCOPE) as JobKind[]).filter((kind) => kind !== 'train');
/** One bulk download at a time per caller, across the `/v1` and studio routes. */
const zipSlots = new ArchiveSlots();

/** A result file opened for the archive, at most `planned` bytes (its size when the request was checked); null when it went away. */
async function openPlanned(path: string, planned: number): Promise<Readable | null> {
  let handle: FileHandle;
  try {
    handle = await open(path, 'r');
  } catch {
    return null;
  }
  const size = Math.min((await handle.stat()).size, planned);
  return handleSource(handle, size);
}

const ZIP_FOLDER: Record<JobKind, string> = { image: 'images', cutout: 'cutouts', '3d': '3d', sound: 'sound', music: 'music', video: 'video', avatar: 'avatar', voice: 'voice', train: 'training', render: 'renders' };

interface CollectionRow {
  id: string;
  owner: string;
  name: string;
  color: string;
  icon: string;
  created_at: number;
  updated_at: number;
  [key: string]: unknown;
}

const q = (rc: RouteContext, name: string): string | undefined => {
  const value = (rc.req.query as Record<string, string | string[] | undefined>)[name];
  return Array.isArray(value) ? value[0] : value;
};
const flag = (value: string | undefined): boolean => value !== undefined && ['1', 'true', 'yes', 'on'].includes(value.toLowerCase());
const body = (rc: RouteContext): Record<string, unknown> => (isRecord(rc.req.body) ? rc.req.body : {});
const clampInt = (value: string | undefined, fallback: number, min: number, max: number): number => {
  const parsed = Number(value);
  return value === undefined || value === '' || !Number.isFinite(parsed) ? fallback : Math.max(min, Math.min(max, Math.trunc(parsed)));
};
const placeholders = (count: number): string => Array.from({ length: count }, () => '?').join(',');

/** A clean tag: trimmed, single spaces, 1 to 40 characters, no control characters. */
export function cleanTag(value: unknown): string | null {
  if (typeof value !== 'string') return null;
  // eslint-disable-next-line no-control-regex
  const tag = value.replace(/[\u0000-\u001f\u007f]/g, '').replace(/\s+/g, ' ').trim();
  return tag.length >= 1 && tag.length <= 40 ? tag : null;
}

/** The `ids` of a bulk body: 1 to `BULK_MAX` job ids, deduplicated. */
export function bulkIds(input: Record<string, unknown>, max = BULK_MAX): string[] {
  const ids = input.ids;
  if (!Array.isArray(ids) || ids.length < 1 || ids.length > max) throw new ApiError(422, 'invalid_request', `ids must be a list of 1 to ${max} job ids`);
  if (ids.some((id) => typeof id !== 'string' || !JOB_ID.test(id))) throw new ApiError(422, 'invalid_request', 'ids must be job ids');
  return [...new Set(ids as string[])];
}

function attachment(name: string): string {
  const ascii = name.replace(/[^\x20-\x7e]|["\\]/g, '_');
  return `attachment; filename="${ascii}"; filename*=UTF-8''${encodeURIComponent(name)}`;
}

export interface BulkDeleteResult {
  deleted: string[];
  /** Ids the caller cannot see (or that are gone already). */
  not_found: string[];
  /** Still queued or running (send `cancel_active: true` to cancel them first). */
  busy: string[];
  failed: { id: string; message: string }[];
  /** Bytes of result files removed (as the jobs recorded them). */
  freed_bytes: number;
}

export class MediaLibrary {
  constructor(
    readonly ctx: AppContext,
    readonly api: Api,
  ) {}

  private get jobs() {
    return this.api.jobs;
  }

  kindsFor(principal: Principal, wanted?: readonly JobKind[]): JobKind[] {
    return (wanted ?? ALL_KINDS).filter((kind) => principalAllows(principal, KIND_SCOPE[kind]));
  }

  /** The job behind `id` when the caller may act on it here (visible, kind in scope and in `kinds`, a library item). */
  private reach(principal: Principal, id: string, kinds?: readonly JobKind[]): JobRecord | null {
    const record = this.jobs.get(id);
    if (!record || !this.jobs.visible(principal, record)) return null;
    if (!principalAllows(principal, KIND_SCOPE[record.kind]) || (kinds && !kinds.includes(record.kind)) || record.kind === 'train') return null;
    if (record.params.meta.hidden === true) return null;
    return record;
  }

  private audit(principal: Principal, action: string, target: string | null, detail: Record<string, unknown>): void {
    try {
      this.ctx.audit.record({ action, actor: principal, target, detail });
    } catch {
      // The audit log is closed (shutdown); the action itself went through.
    }
  }

  // ---- bulk actions ---------------------------------------------------------------------------------------

  async bulkDelete(principal: Principal, input: Record<string, unknown>, kinds?: readonly JobKind[]): Promise<BulkDeleteResult> {
    const ids = bulkIds(input);
    const cancelActive = input.cancel_active === true;
    const result: BulkDeleteResult = { deleted: [], not_found: [], busy: [], failed: [], freed_bytes: 0 };
    for (const id of ids) {
      const record = this.reach(principal, id, kinds);
      if (!record) {
        result.not_found.push(id);
        continue;
      }
      if (this.jobs.isActive(record.id)) {
        if (cancelActive) await this.jobs.cancel(record.id).catch(() => undefined);
        if (this.jobs.isActive(record.id)) {
          result.busy.push(id);
          continue;
        }
      }
      try {
        const bytes = record.params.files.reduce((sum, file) => sum + (typeof file.bytes === 'number' ? file.bytes : 0), 0);
        this.jobs.remove(this.jobs.get(record.id) ?? record);
        result.deleted.push(id);
        result.freed_bytes += bytes;
      } catch (error) {
        result.failed.push({ id, message: error instanceof Error ? error.message : String(error) });
      }
    }
    if (result.deleted.length) this.audit(principal, 'jobs.bulk_delete', null, { count: result.deleted.length, ids: result.deleted.slice(0, 50), freed_bytes: result.freed_bytes });
    return result;
  }

  /** Favourite, tag or untag many jobs at once. Tags only stick to library jobs (not incognito ones). */
  bulkUpdate(principal: Principal, input: Record<string, unknown>, kinds?: readonly JobKind[]): Record<string, unknown> {
    const ids = bulkIds(input);
    if ('favorite' in input && typeof input.favorite !== 'boolean') throw new ApiError(422, 'invalid_request', 'favorite must be true or false');
    const addTags = this.tagList(input.add_tags, 'add_tags');
    const removeTags = this.tagList(input.remove_tags, 'remove_tags');
    if (typeof input.favorite !== 'boolean' && !addTags.length && !removeTags.length) throw new ApiError(422, 'invalid_request', 'Say what to change: favorite, add_tags or remove_tags');
    const updated: JobRecord[] = [];
    const notFound: string[] = [];
    this.ctx.db.transaction(() => {
      for (const id of ids) {
        const record = this.reach(principal, id, kinds);
        if (!record) {
          notFound.push(id);
          continue;
        }
        if (typeof input.favorite === 'boolean') this.jobs.patchMeta(record, { favorite: input.favorite });
        if (!this.jobs.isIncognito(record.id)) {
          for (const tag of addTags) this.ctx.db.run('INSERT OR IGNORE INTO media_tags (job_id, tag) VALUES (?, ?)', record.id, tag);
          for (const tag of removeTags) this.ctx.db.run('DELETE FROM media_tags WHERE job_id = ? AND tag = ?', record.id, tag);
        }
        updated.push(record);
      }
    });
    return { updated: updated.map((record) => record.id), not_found: notFound, jobs: this.decorate(principal, updated) };
  }

  private tagList(value: unknown, field: string): string[] {
    if (value === undefined || value === null) return [];
    if (!Array.isArray(value) || value.length > TAGS_PER_CALL) throw new ApiError(422, 'invalid_request', `${field} must be a list of at most ${TAGS_PER_CALL} tags`);
    const tags = value.map(cleanTag);
    if (tags.some((tag) => tag === null)) throw new ApiError(422, 'invalid_request', `${field}: a tag is 1 to 40 characters of text`);
    return [...new Set(tags as string[])];
  }

  /**
   * Many results in one zip: one file per result (or a folder when a result has several files), sorted into a folder
   * per kind, with `manifest.json` listing what each one is. Results that did not succeed are left out and named in
   * the manifest.
   */
  bulkZip(principal: Principal, input: Record<string, unknown>, kinds?: readonly JobKind[]): { name: string; stream: Readable } {
    const ids = bulkIds(input, ZIP_MAX_JOBS);
    const entries: ZipStreamEntry[] = [];
    const used = new Set<string>();
    const unique = (path: string): string => {
      if (!used.has(path)) {
        used.add(path);
        return path;
      }
      const dot = path.lastIndexOf('.');
      const slash = path.lastIndexOf('/');
      const [stem, ext] = dot > slash ? [path.slice(0, dot), path.slice(dot)] : [path, ''];
      for (let n = 2; ; n += 1) {
        const next = `${stem}-${n}${ext}`;
        if (!used.has(next)) {
          used.add(next);
          return next;
        }
      }
    };
    const manifest: Record<string, unknown>[] = [];
    const skipped: { id: string; reason: string }[] = [];
    let total = 0;
    for (const id of ids) {
      const record = this.reach(principal, id, kinds);
      if (!record) {
        skipped.push({ id, reason: 'not found' });
        continue;
      }
      if (record.state !== 'succeeded') {
        skipped.push({ id, reason: record.state });
        continue;
      }
      const files = record.outputs.map((name) => ({ name, path: this.jobs.file(record, name) })).filter((file): file is { name: string; path: string } => file.path !== null);
      if (!files.length) {
        skipped.push({ id, reason: 'no files on the server' });
        continue;
      }
      const stem = safeStem(record.params.meta.name ?? record.params.public.prompt, `${record.kind}-${record.id.slice(4, 12)}`).slice(0, 60);
      const folder = ZIP_FOLDER[record.kind];
      const paths: string[] = [];
      for (const file of files) {
        const size = statSync(file.path).size;
        total += size;
        if (total > ZIP_MAX_BYTES) throw new ApiError(413, 'payload_too_large', `Those results add up to more than ${Math.round(ZIP_MAX_BYTES / 1024 / 1024)} MB. Download fewer at a time.`);
        const ext = file.name.includes('.') ? file.name.slice(file.name.lastIndexOf('.')) : '';
        const path = unique(files.length === 1 ? `${folder}/${stem}${ext}` : `${folder}/${stem}/${file.name}`);
        // Opened when its turn comes and read as a stream, at most the size counted here.
        entries.push({ path, mtimeMs: (record.finishedAt ?? record.createdAt) * 1000, data: () => openPlanned(file.path, size) });
        paths.push(path);
      }
      manifest.push({
        id: record.id,
        kind: record.kind,
        model: record.model,
        name: record.params.meta.name ?? null,
        prompt: typeof record.params.public.prompt === 'string' ? record.params.public.prompt : null,
        created_at: new Date(record.createdAt * 1000).toISOString(),
        files: paths,
      });
    }
    if (!manifest.length) throw new ApiError(404, 'not_found', 'None of those results has a file to download');
    entries.push({ path: 'manifest.json', data: Buffer.from(JSON.stringify({ made_at: new Date().toISOString(), results: manifest, skipped }, null, 2)) });
    const stamp = new Date().toISOString().slice(0, 16).replace(/[:T]/g, '-');
    return { name: `moonpie-${manifest.length}-results-${stamp}.zip`, stream: zipStream(entries) };
  }

  // ---- collections ----------------------------------------------------------------------------------------

  private collectionView(row: CollectionRow, count: number, cover: string | null): Record<string, unknown> {
    return { id: row.id, object: 'collection', name: row.name, color: row.color, icon: row.icon, count, cover_id: cover, created_at: row.created_at, updated_at: row.updated_at };
  }

  /** The caller's own collection, or a 404 (collections are personal, admins included). */
  private collection(principal: Principal, id: string): CollectionRow {
    const row = COLLECTION_ID.test(id) ? this.ctx.db.get<CollectionRow>('SELECT * FROM media_collections WHERE id = ? AND owner = ?', id, principalActor(principal)) : undefined;
    if (!row) throw new ApiError(404, 'not_found', 'Unknown collection');
    return row;
  }

  listCollections(principal: Principal): Record<string, unknown> {
    const owner = principalActor(principal);
    const rows = this.ctx.db.all<CollectionRow>('SELECT * FROM media_collections WHERE owner = ? ORDER BY name COLLATE NOCASE', owner);
    const stats = new Map(
      this.ctx.db
        .all<{ collection_id: string; n: number; cover: string | null }>(
          `SELECT i.collection_id, COUNT(*) AS n,
             (SELECT i2.job_id FROM media_collection_items i2 JOIN jobs j2 ON j2.id = i2.job_id
               WHERE i2.collection_id = i.collection_id AND j2.state = 'succeeded' ORDER BY i2.added_at DESC LIMIT 1) AS cover
           FROM media_collection_items i JOIN media_collections c ON c.id = i.collection_id
           WHERE c.owner = ? GROUP BY i.collection_id`,
          owner,
        )
        .map((row) => [row.collection_id, row] as const),
    );
    return { collections: rows.map((row) => this.collectionView(row, stats.get(row.id)?.n ?? 0, stats.get(row.id)?.cover ?? null)) };
  }

  private collectionFields(input: Record<string, unknown>, creating: boolean): { name?: string; color?: string; icon?: string } {
    const out: { name?: string; color?: string; icon?: string } = {};
    if (creating || 'name' in input) {
      const name = typeof input.name === 'string' ? input.name.replace(/\s+/g, ' ').trim() : '';
      if (name.length < 1 || name.length > 60) throw new ApiError(422, 'invalid_request', 'name must be 1 to 60 characters');
      out.name = name;
    }
    if ('color' in input && input.color !== undefined) {
      if (!(COLLECTION_COLORS as readonly unknown[]).includes(input.color)) throw new ApiError(422, 'invalid_request', `color must be one of ${COLLECTION_COLORS.join(', ')}`);
      out.color = input.color as string;
    }
    if ('icon' in input && input.icon !== undefined) {
      if (!(COLLECTION_ICONS as readonly unknown[]).includes(input.icon)) throw new ApiError(422, 'invalid_request', `icon must be one of ${COLLECTION_ICONS.join(', ')}`);
      out.icon = input.icon as string;
    }
    return out;
  }

  createCollection(principal: Principal, input: Record<string, unknown>): Record<string, unknown> {
    const owner = principalActor(principal);
    const fields = this.collectionFields(input, true);
    const count = this.ctx.db.get<{ n: number }>('SELECT COUNT(*) AS n FROM media_collections WHERE owner = ?', owner)?.n ?? 0;
    if (count >= COLLECTIONS_MAX) throw new ApiError(409, 'conflict', `You have ${count} collections, the most one account may keep. Delete one first.`);
    if (this.ctx.db.get('SELECT 1 AS x FROM media_collections WHERE owner = ? AND name = ? COLLATE NOCASE', owner, fields.name as string)) throw new ApiError(409, 'conflict', 'You already have a collection with that name');
    const now = nowS();
    const id = `col_${randomId(16)}`;
    this.ctx.db.run('INSERT INTO media_collections (id, owner, name, color, icon, created_at, updated_at) VALUES (?,?,?,?,?,?,?)', id, owner, fields.name as string, fields.color ?? 'violet', fields.icon ?? 'folder', now, now);
    const row = this.collection(principal, id);
    let added: string[] = [];
    if (Array.isArray(input.ids) && input.ids.length) added = this.addItems(principal, id, input).added as string[];
    return { ...this.collectionView(row, added.length, null), added };
  }

  updateCollection(principal: Principal, id: string, input: Record<string, unknown>): Record<string, unknown> {
    const row = this.collection(principal, id);
    const fields = this.collectionFields(input, false);
    if (fields.name && fields.name.toLowerCase() !== row.name.toLowerCase() && this.ctx.db.get('SELECT 1 AS x FROM media_collections WHERE owner = ? AND name = ? COLLATE NOCASE AND id != ?', row.owner, fields.name, id)) {
      throw new ApiError(409, 'conflict', 'You already have a collection with that name');
    }
    this.ctx.db.run('UPDATE media_collections SET name = ?, color = ?, icon = ?, updated_at = ? WHERE id = ?', fields.name ?? row.name, fields.color ?? row.color, fields.icon ?? row.icon, nowS(), id);
    const list = this.listCollections(principal).collections as Record<string, unknown>[];
    return list.find((entry) => entry.id === id) ?? {};
  }

  /** Delete a collection. Its generations stay in the library. */
  deleteCollection(principal: Principal, id: string): Record<string, unknown> {
    this.collection(principal, id);
    this.ctx.db.run('DELETE FROM media_collections WHERE id = ?', id);
    return { id, object: 'collection', deleted: true };
  }

  addItems(principal: Principal, id: string, input: Record<string, unknown>): Record<string, unknown> {
    this.collection(principal, id);
    const ids = bulkIds(input);
    const added: string[] = [];
    const notFound: string[] = [];
    const now = nowS();
    this.ctx.db.transaction(() => {
      for (const jobId of ids) {
        const record = this.reach(principal, jobId);
        // Incognito jobs have no row to point at and never join the library.
        if (!record || this.jobs.isIncognito(record.id)) {
          notFound.push(jobId);
          continue;
        }
        this.ctx.db.run('INSERT OR IGNORE INTO media_collection_items (collection_id, job_id, added_at) VALUES (?,?,?)', id, record.id, now);
        added.push(jobId);
      }
      this.ctx.db.run('UPDATE media_collections SET updated_at = ? WHERE id = ?', now, id);
    });
    return { id, added, not_found: notFound };
  }

  removeItems(principal: Principal, id: string, input: Record<string, unknown>): Record<string, unknown> {
    this.collection(principal, id);
    const ids = bulkIds(input);
    let removed = 0;
    this.ctx.db.transaction(() => {
      for (const jobId of ids) removed += this.ctx.db.run('DELETE FROM media_collection_items WHERE collection_id = ? AND job_id = ?', id, jobId).changes;
    });
    return { id, removed };
  }

  // ---- the listing ----------------------------------------------------------------------------------------

  /** `WHERE` parts that keep a query to the jobs the caller may see in the library (`owner`: docs/API.md). */
  scope(principal: Principal, kinds: JobKind[], owner: OwnerView): { where: string[]; args: (string | number)[] } {
    const where: string[] = [`j.kind IN (${placeholders(kinds.length)})`, "COALESCE(json_extract(j.params, '$.meta.hidden'), 0) != 1"];
    const args: (string | number)[] = [...kinds];
    if (!isAdmin(principal)) {
      if (principal.kind === 'key') {
        where.push('j.key_id = ?');
        args.push(principal.key.id);
      } else {
        where.push('j.user_id = ?');
        args.push(principal.user.id);
      }
    } else if (owner === 'me') {
      const mine = mineSql(this.jobs.mineOf(principal), 'j.');
      where.push(mine.sql);
      args.push(...mine.args);
    }
    return { where, args };
  }

  /** Job objects with the caller's tags and collections on each. */
  decorate(principal: Principal, records: JobRecord[]): Record<string, unknown>[] {
    if (!records.length) return [];
    const ids = records.map((record) => record.id);
    const tags = new Map<string, string[]>();
    for (const row of this.ctx.db.all<{ job_id: string; tag: string }>(`SELECT job_id, tag FROM media_tags WHERE job_id IN (${placeholders(ids.length)}) ORDER BY tag COLLATE NOCASE`, ...ids)) {
      tags.set(row.job_id, [...(tags.get(row.job_id) ?? []), row.tag]);
    }
    const collections = new Map<string, string[]>();
    for (const row of this.ctx.db.all<{ job_id: string; collection_id: string }>(
      `SELECT i.job_id, i.collection_id FROM media_collection_items i JOIN media_collections c ON c.id = i.collection_id WHERE c.owner = ? AND i.job_id IN (${placeholders(ids.length)})`,
      principalActor(principal),
      ...ids,
    )) {
      collections.set(row.job_id, [...(collections.get(row.job_id) ?? []), row.collection_id]);
    }
    return records.map((record) => ({ ...this.api.view(record), tags: tags.get(record.id) ?? [], collections: collections.get(record.id) ?? [] }));
  }

  list(rc: RouteContext, principal: Principal): Record<string, unknown> {
    const kindParam = q(rc, 'kind');
    const asked = kindParam ? kindParam.split(',').filter((kind): kind is JobKind => (ALL_KINDS as string[]).includes(kind)) : undefined;
    const kinds = this.kindsFor(principal, asked);
    const limit = clampInt(q(rc, 'limit'), 60, 1, 200);
    const offset = clampInt(q(rc, 'offset'), 0, 0, 1_000_000_000);
    const view = ownerViewOf(rc, principal);
    if (kinds.length === 0) return { total: 0, jobs: [], ...view };
    // An incognito caller lists the jobs of its incognito session, never the library (docs/INCOGNITO.md).
    if (rc.incognito) {
      const page = this.jobs.list({ principal, kinds, q: q(rc, 'q') || undefined, favorites: flag(q(rc, 'favorites')), limit, offset, incognito: rc.incognito });
      return { total: page.total, jobs: page.jobs.map((record) => ({ ...this.api.view(record), tags: [], collections: [] })), ...view };
    }
    const { where, args } = this.scope(principal, kinds, view.owner);
    const state = q(rc, 'state');
    if (state) {
      const states: Record<string, string[]> = { succeeded: ['succeeded'], failed: ['failed', 'cancelled'], cancelled: ['cancelled'], active: ['queued', 'loading', 'running'] };
      const wanted = states[state];
      if (!wanted) throw new ApiError(400, 'invalid_request', 'state must be succeeded, failed, cancelled or active');
      where.push(`j.state IN (${placeholders(wanted.length)})`);
      args.push(...wanted);
    }
    if (flag(q(rc, 'favorites'))) where.push("json_extract(j.params, '$.meta.favorite') = 1");
    const time = (name: string): number | null => {
      const raw = q(rc, name);
      if (raw === undefined || raw === '') return null;
      const value = Number(raw);
      if (!Number.isFinite(value) || value < 0) throw new ApiError(400, 'invalid_request', `${name} must be a time in epoch seconds`);
      return value;
    };
    const after = time('after');
    const before = time('before');
    if (after !== null) {
      where.push('j.created_at >= ?');
      args.push(after);
    }
    if (before !== null) {
      where.push('j.created_at < ?');
      args.push(before);
    }
    const text = q(rc, 'q')?.trim();
    if (text) {
      where.push("(LOWER(COALESCE(json_extract(j.params, '$.public.prompt'), '')) LIKE ? ESCAPE '\\' OR LOWER(COALESCE(json_extract(j.params, '$.meta.name'), '')) LIKE ? ESCAPE '\\' OR EXISTS (SELECT 1 FROM media_tags t WHERE t.job_id = j.id AND LOWER(t.tag) LIKE ? ESCAPE '\\'))");
      const like = `%${text.toLowerCase().replace(/[\\%_]/g, (char) => `\\${char}`)}%`;
      args.push(like, like, like);
    }
    const tag = q(rc, 'tag');
    if (tag) {
      where.push('EXISTS (SELECT 1 FROM media_tags t WHERE t.job_id = j.id AND t.tag = ?)');
      args.push(tag);
    }
    const collection = q(rc, 'collection');
    if (collection) {
      this.collection(principal, collection);
      where.push('EXISTS (SELECT 1 FROM media_collection_items i WHERE i.job_id = j.id AND i.collection_id = ?)');
      args.push(collection);
    }
    const sort = q(rc, 'sort') ?? 'newest';
    const order: Record<string, string> = {
      newest: 'j.created_at DESC, j.id DESC',
      oldest: 'j.created_at ASC, j.id ASC',
      name: "LOWER(COALESCE(json_extract(j.params, '$.meta.name'), json_extract(j.params, '$.public.prompt'), '')) ASC, j.id ASC",
      size: "COALESCE((SELECT SUM(json_extract(f.value, '$.bytes')) FROM json_each(j.params, '$.files') f), 0) DESC, j.id DESC",
    };
    if (!order[sort]) throw new ApiError(400, 'invalid_request', 'sort must be newest, oldest, name or size');
    const clause = `WHERE ${where.join(' AND ')}`;
    const total = this.ctx.db.get<{ n: number }>(`SELECT COUNT(*) AS n FROM jobs j ${clause}`, ...args)?.n ?? 0;
    const rows = this.ctx.db.all<{ id: string }>(`SELECT j.id FROM jobs j ${clause} ORDER BY ${order[sort]} LIMIT ? OFFSET ?`, ...args, limit, offset);
    const records = rows.map((row) => this.jobs.get(row.id)).filter((record): record is JobRecord => record !== null);
    return { total, jobs: this.decorate(principal, records), ...view };
  }

  /** Counts for the filter chips: per kind, favourites, failed, the bytes stored, the caller's tags and collections. */
  summary(rc: RouteContext, principal: Principal): Record<string, unknown> {
    const kinds = this.kindsFor(principal);
    const view = ownerViewOf(rc, principal);
    const empty = { total: 0, kinds: {}, favorites: 0, failed: 0, bytes: 0, tags: [], collections: 0, ...view };
    if (!kinds.length || rc.incognito) return empty;
    const { where, args } = this.scope(principal, kinds, view.owner);
    const clause = `WHERE ${where.join(' AND ')}`;
    const perKind = this.ctx.db.all<{ kind: string; n: number }>(`SELECT j.kind AS kind, COUNT(*) AS n FROM jobs j ${clause} GROUP BY j.kind`, ...args);
    const totals = this.ctx.db.get<{ total: number; favorites: number | null; failed: number | null; bytes: number | null }>(
      `SELECT COUNT(*) AS total,
         SUM(CASE WHEN json_extract(j.params, '$.meta.favorite') = 1 THEN 1 ELSE 0 END) AS favorites,
         SUM(CASE WHEN j.state IN ('failed','cancelled') THEN 1 ELSE 0 END) AS failed,
         SUM(COALESCE((SELECT SUM(json_extract(f.value, '$.bytes')) FROM json_each(j.params, '$.files') f), 0)) AS bytes
       FROM jobs j ${clause}`,
      ...args,
    );
    const tags = this.ctx.db.all<{ tag: string; n: number }>(`SELECT t.tag AS tag, COUNT(*) AS n FROM media_tags t JOIN jobs j ON j.id = t.job_id ${clause} GROUP BY t.tag COLLATE NOCASE ORDER BY n DESC, t.tag LIMIT 100`, ...args);
    const collections = this.ctx.db.get<{ n: number }>('SELECT COUNT(*) AS n FROM media_collections WHERE owner = ?', principalActor(principal))?.n ?? 0;
    return {
      total: totals?.total ?? 0,
      kinds: Object.fromEntries(perKind.map((row) => [row.kind, row.n])),
      favorites: totals?.favorites ?? 0,
      failed: totals?.failed ?? 0,
      bytes: totals?.bytes ?? 0,
      tags: tags.map((row) => ({ tag: row.tag, count: row.n })),
      collections,
      ...view,
    };
  }
}

const GENERATOR_SCOPES: Scope[] = ['images', '3d', 'sound', 'video', 'avatar', 'voice', 'render'];

/**
 * Routes of the media library. On the main API: everything. On a studio page (`only`, under `/api/studio`): the bulk
 * actions only, for that studio's kinds and with its scope, so the focused studio can mass delete and download too.
 */
export function libraryRoutes(library: MediaLibrary, only: Studio | null = null, profiles: readonly ProfileSelector[] = API_PROFILES, prefix = ''): RouteDef[] {
  const routes: RouteDef[] = [];
  const kinds = only ? STUDIO_KINDS[only] : undefined;
  const add = (method: RouteDef['method'], path: string, handler: (rc: RouteContext, who: Principal) => unknown, bodyLimit?: number): void => {
    routes.push({
      method,
      path: `${prefix}${path}`,
      profiles,
      auth: only ? { scope: STUDIO_SCOPE[only] } : { anyScope: GENERATOR_SCOPES },
      dialect: 'moonpie',
      bodyLimit,
      handler: (rc) => handler(rc, rc.principal as Principal),
    });
  };
  const param = (rc: RouteContext): string => (rc.req.params as { id?: string }).id ?? '';
  add('POST', '/v1/jobs/bulk-delete', (rc, who) => library.bulkDelete(who, body(rc), kinds));
  add('POST', '/v1/jobs/bulk-update', (rc, who) => library.bulkUpdate(who, body(rc), kinds));
  add('POST', '/v1/jobs/bulk-download', (rc, who) => {
    const release = zipSlots.take(principalActor(who));
    if (!release) throw new ApiError(429, 'rate_limited', 'a download for this credential is still being made; wait for it to finish', { retryAfterS: 10 });
    let stream: Readable;
    let name: string;
    try {
      ({ name, stream } = library.bulkZip(who, body(rc), kinds));
    } catch (error) {
      release();
      throw error;
    }
    stream.once('close', release);
    void rc.reply.header('Content-Type', 'application/zip').header('Content-Disposition', attachment(name)).header('Cache-Control', 'no-store');
    return rc.reply.send(stream);
  });
  if (only) return routes;
  add('GET', '/v1/library', (rc, who) => library.list(rc, who));
  add('GET', '/v1/library/summary', (rc, who) => library.summary(rc, who));
  add('GET', '/v1/collections', (_rc, who) => library.listCollections(who));
  add('POST', '/v1/collections', (rc, who) => {
    void rc.reply.code(201);
    return library.createCollection(who, body(rc));
  });
  add('PATCH', '/v1/collections/:id', (rc, who) => library.updateCollection(who, param(rc), body(rc)));
  add('DELETE', '/v1/collections/:id', (rc, who) => library.deleteCollection(who, param(rc)));
  add('POST', '/v1/collections/:id/items', (rc, who) => library.addItems(who, param(rc), body(rc)));
  add('POST', '/v1/collections/:id/items/remove', (rc, who) => library.removeItems(who, param(rc), body(rc)));
  return routes;
}

/** The bulk routes of every studio page (`studio:<kind>` listeners, under `/api/studio`). */
export function studioLibraryRoutes(library: MediaLibrary): RouteDef[] {
  const routes: RouteDef[] = [];
  for (const studio of ['images', '3d', 'sound', 'video'] as Studio[]) routes.push(...libraryRoutes(library, studio, [`studio:${studio}`], '/api/studio'));
  return routes;
}
