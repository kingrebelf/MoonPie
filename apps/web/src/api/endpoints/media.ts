/**
 * The media library (`/v1/library*`, `/v1/collections*`) and the bulk job actions (`/v1/jobs/bulk-*`) of
 * apps/server/src/generators/library.ts (docs/LIBRARY.md). Every path starts with `/v1/`, so the focused studio entry
 * reaches its own copy of the bulk routes under `/api/studio` (collections and the listing live on the main API only).
 */
import type { JobKind, JobView, OwnerView, OwnerViewInfo } from '@moonpie/shared';
import { requestRaw } from '../http';
import { get, del, patch, path, post, sig } from './core';
import type { CallOptions } from './core';

/** A job object as the library lists it: the caller's tags and the ids of the caller's collections that hold it. */
export type LibraryJob = JobView & { tags?: string[]; collections?: string[] };

export interface LibraryQuery {
  /** One kind or several, comma separated. */
  kind?: string;
  state?: 'succeeded' | 'failed' | 'cancelled' | 'active';
  q?: string;
  favorites?: boolean;
  tag?: string;
  collection?: string;
  /** Epoch seconds. */
  after?: number;
  before?: number;
  sort?: 'newest' | 'oldest' | 'name' | 'size';
  /** Whose jobs (docs/API.md): `me` (the server's default for a session) or, for the owner and admins, `all`. */
  owner?: OwnerView;
  /** Older spelling of `owner=me`. */
  mine?: boolean;
  limit?: number;
  offset?: number;
}

export interface LibraryPage extends Partial<OwnerViewInfo> {
  total: number;
  jobs: LibraryJob[];
}

export interface LibrarySummary extends Partial<OwnerViewInfo> {
  total: number;
  kinds: Partial<Record<JobKind, number>>;
  favorites: number;
  failed: number;
  bytes: number;
  tags: { tag: string; count: number }[];
  collections: number;
}

export const COLLECTION_COLORS = ['violet', 'blue', 'teal', 'green', 'amber', 'orange', 'rose', 'slate'] as const;
export const COLLECTION_ICONS = ['folder', 'star', 'heart', 'sparkles', 'image', 'music', 'box', 'film', 'mic', 'palette', 'camera', 'bookmark'] as const;
export type CollectionColor = (typeof COLLECTION_COLORS)[number];
export type CollectionIcon = (typeof COLLECTION_ICONS)[number];

export interface Collection {
  id: string;
  object: 'collection';
  name: string;
  color: CollectionColor;
  icon: CollectionIcon;
  count: number;
  /** A finished generation in it, for the cover picture. */
  cover_id: string | null;
  created_at: number;
  updated_at: number;
}

export interface BulkDeleteResult {
  deleted: string[];
  not_found: string[];
  /** Still queued or running (send `cancel_active` to cancel them first). */
  busy: string[];
  failed: { id: string; message: string }[];
  freed_bytes: number;
}

export interface BulkUpdate {
  ids: string[];
  favorite?: boolean;
  add_tags?: string[];
  remove_tags?: string[];
}

const flag = (on?: boolean): 1 | undefined => (on ? 1 : undefined);
/** The server takes at most this many ids in one bulk call (`BULK_MAX` in library.ts). */
export const BULK_MAX = 500;
const chunks = (ids: readonly string[]): string[][] => {
  const out: string[][] = [];
  for (let i = 0; i < ids.length; i += BULK_MAX) out.push(ids.slice(i, i + BULK_MAX));
  return out;
};

export const media = {
  list: (q: LibraryQuery = {}, o?: CallOptions) =>
    get<LibraryPage>('/v1/library', o, { ...q, favorites: flag(q.favorites), mine: flag(q.mine) }),
  summary: (q: { owner?: OwnerView; mine?: boolean } = {}, o?: CallOptions) => get<LibrarySummary>('/v1/library/summary', o, { owner: q.owner, mine: flag(q.mine) }),
  /** Delete many jobs of any kind at once; ids the caller cannot reach come back in `not_found`. */
  bulkDelete: (ids: string[], options: { cancelActive?: boolean } = {}, o?: CallOptions) =>
    post<BulkDeleteResult>('/v1/jobs/bulk-delete', { ids, ...(options.cancelActive ? { cancel_active: true } : {}) }, o),
  /** Star or tag many jobs; more than the server's 500 per call go in several calls and come back as one answer. */
  async bulkUpdate(body: BulkUpdate, o?: CallOptions): Promise<{ updated: string[]; not_found: string[]; jobs: LibraryJob[] }> {
    const out = { updated: [] as string[], not_found: [] as string[], jobs: [] as LibraryJob[] };
    for (const ids of chunks(body.ids)) {
      const r = await post<{ updated: string[]; not_found: string[]; jobs: LibraryJob[] }>('/v1/jobs/bulk-update', { ...body, ids }, o);
      out.updated.push(...r.updated);
      out.not_found.push(...r.not_found);
      out.jobs.push(...r.jobs);
    }
    return out;
  },
  /** Many results as one zip (with a `manifest.json`); the file name the server chose comes back too. */
  async bulkDownload(ids: string[], o?: CallOptions): Promise<{ blob: Blob; name: string }> {
    const res = await requestRaw('POST', '/v1/jobs/bulk-download', { ...sig(o), body: { ids }, headers: { Accept: 'application/zip, application/json' } });
    const disposition = res.headers.get('Content-Disposition') ?? '';
    const name = /filename="([^"]+)"/.exec(disposition)?.[1] ?? `moonpie-${ids.length}-results.zip`;
    return { blob: await res.blob(), name };
  },
  collections: {
    list: (o?: CallOptions) => get<{ collections: Collection[] }>('/v1/collections', o),
    create: (body: { name: string; color?: CollectionColor; icon?: CollectionIcon; ids?: string[] }) => post<Collection & { added: string[] }>('/v1/collections', body),
    update: (id: string, body: { name?: string; color?: CollectionColor; icon?: CollectionIcon }) => patch<Collection>(path('/v1/collections/:id', { id }), body),
    remove: (id: string) => del<{ id: string; deleted: boolean }>(path('/v1/collections/:id', { id })),
    async add(id: string, ids: string[]): Promise<{ id: string; added: string[]; not_found: string[] }> {
      const out = { id, added: [] as string[], not_found: [] as string[] };
      for (const part of chunks(ids)) {
        const r = await post<{ id: string; added: string[]; not_found: string[] }>(path('/v1/collections/:id/items', { id }), { ids: part });
        out.added.push(...r.added);
        out.not_found.push(...r.not_found);
      }
      return out;
    },
    async take(id: string, ids: string[]): Promise<{ id: string; removed: number }> {
      let removed = 0;
      for (const part of chunks(ids)) removed += (await post<{ id: string; removed: number }>(path('/v1/collections/:id/items/remove', { id }), { ids: part })).removed;
      return { id, removed };
    },
  },
};
