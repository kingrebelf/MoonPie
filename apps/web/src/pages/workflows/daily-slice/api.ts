/** Daily Slice's calls (`/api/daily-slice/*`, docs/API.md) and the small pure pieces of its page. */
import type { SliceEdition, SliceInfo, SliceLine, SliceSettings } from '@moonpie/shared';
import { request } from '../../../api';

export type SlicePatch = Partial<Omit<SliceSettings, 'sections'>> & { sections?: Partial<SliceSettings['sections']> };
export interface SlicePreview { lines: SliceLine[]; headline: string; script: string; window_from: number; window_to: number }

export const sliceApi = {
  info: (signal?: AbortSignal) => request<SliceInfo>('GET', '/api/daily-slice/info', { signal }),
  save: (body: SlicePatch) => request<{ settings: SliceSettings; next_at: number | null }>('PATCH', '/api/daily-slice/settings', { body }),
  preview: (signal?: AbortSignal) => request<SlicePreview>('GET', '/api/daily-slice/preview', { signal }),
  run: (send: boolean) => request<SliceEdition>('POST', '/api/daily-slice/run', { body: { send } }),
  editions: (signal?: AbortSignal) => request<{ editions: SliceEdition[] }>('GET', '/api/daily-slice/editions', { signal }).then((answer) => answer.editions),
  remove: (id: string) => request<{ deleted: boolean }>('DELETE', `/api/daily-slice/editions/${id}`),
};

export const DAY_LABELS = ['Sun', 'Mon', 'Tue', 'Wed', 'Thu', 'Fri', 'Sat'] as const;
/** Monday first, as the day buttons are drawn. */
export const DAY_ORDER = [1, 2, 3, 4, 5, 6, 0] as const;

/** "weekdays", "every day", "weekends", or the day names. */
export function daysWords(days: readonly number[]): string {
  const set = [...new Set(days)].sort((a, b) => a - b);
  const key = set.join(',');
  if (key === '0,1,2,3,4,5,6') return 'every day';
  if (key === '1,2,3,4,5') return 'weekdays';
  if (key === '0,6') return 'weekends';
  if (set.length === 0) return 'no day';
  return DAY_ORDER.filter((day) => set.includes(day)).map((day) => DAY_LABELS[day]).join(', ');
}

/** "Wed 2 Dec, 07:30" for an epoch-seconds time, in `timeZone` (the browser's when empty). */
export function whenText(atS: number, timeZone?: string): string {
  try {
    return new Intl.DateTimeFormat('en-GB', { weekday: 'short', day: 'numeric', month: 'short', hour: '2-digit', minute: '2-digit', hour12: false, ...(timeZone ? { timeZone } : {}) }).format(new Date(atS * 1000));
  } catch {
    return new Date(atS * 1000).toISOString().slice(0, 16).replace('T', ' ');
  }
}

/** What happened to an edition, in a few words, with a tone for its badge. */
export function editionStatus(edition: Pick<SliceEdition, 'status' | 'delivered_at' | 'delivery' | 'video_state' | 'format'>): { label: string; tone: 'ok' | 'warn' | 'danger' | 'neutral' | 'accent' } {
  if (edition.status === 'preparing') return { label: 'being made', tone: 'accent' };
  if (edition.status === 'failed') return { label: 'failed', tone: 'danger' };
  if (edition.format === 'video' && edition.video_state === 'rendering') return { label: 'video rendering', tone: 'accent' };
  const results = Object.values(edition.delivery);
  if (edition.delivered_at === null) return { label: 'on this page only', tone: 'neutral' };
  if (results.some((result) => result === 'sent')) return { label: 'sent', tone: 'ok' };
  if (results.some((result) => result.startsWith('failed'))) return { label: 'not delivered', tone: 'danger' };
  return { label: 'not sent', tone: 'warn' };
}
