/** The Library page's filters and how they become a `GET /v1/library` query (plain functions, tested on their own). */
import type { JobKind, LibraryQuery, OwnerView } from '../../api';

export const PAGE_SIZE = 60;
/** Kinds in the order the chips show them. */
export const LIBRARY_KINDS = ['image', 'cutout', '3d', 'sound', 'music', 'video', 'avatar', 'voice'] as const satisfies readonly JobKind[];

export const DATE_PRESETS = [
  { value: 'any', label: 'Any time' },
  { value: 'today', label: 'Today' },
  { value: 'week', label: 'Last 7 days' },
  { value: 'month', label: 'Last 30 days' },
  { value: 'year', label: 'Last 12 months' },
  { value: 'older-month', label: 'Older than 30 days' },
  { value: 'older-year', label: 'Older than a year' },
] as const;
export type DatePreset = (typeof DATE_PRESETS)[number]['value'];

export interface LibraryFilters {
  kinds: JobKind[];
  q: string;
  date: DatePreset;
  state: 'any' | 'succeeded' | 'failed' | 'active';
  sort: 'newest' | 'oldest' | 'name' | 'size';
  favorites: boolean;
  collection: string | null;
  tag: string | null;
  /** Whose generations ("Only mine" / "Everyone"): remembered per account, not kept in the address. */
  owner: OwnerView;
}

const DAY = 86_400;

/** The time window of a date preset, in epoch seconds (`after` inclusive, `before` exclusive). */
export function dateRange(preset: DatePreset, nowMs = Date.now()): { after?: number; before?: number } {
  const now = Math.floor(nowMs / 1000);
  switch (preset) {
    case 'today': {
      const start = new Date(nowMs);
      start.setHours(0, 0, 0, 0);
      return { after: Math.floor(start.getTime() / 1000) };
    }
    case 'week':
      return { after: now - 7 * DAY };
    case 'month':
      return { after: now - 30 * DAY };
    case 'year':
      return { after: now - 365 * DAY };
    case 'older-month':
      return { before: now - 30 * DAY };
    case 'older-year':
      return { before: now - 365 * DAY };
    default:
      return {};
  }
}

/** The query of a set of filters. Times are rounded to the minute so the query (and its cache key) stays put. */
export function queryFor(f: LibraryFilters, nowMs = Date.now()): LibraryQuery {
  const minute = Math.floor(nowMs / 60_000) * 60_000;
  const q: LibraryQuery = { sort: f.sort, ...dateRange(f.date, minute) };
  if (f.kinds.length) q.kind = f.kinds.join(',');
  if (f.q.trim()) q.q = f.q.trim();
  if (f.state !== 'any') q.state = f.state;
  if (f.favorites) q.favorites = true;
  if (f.collection) q.collection = f.collection;
  if (f.tag) q.tag = f.tag;
  q.owner = f.owner;
  return q;
}
