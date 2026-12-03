/** Pie Radio's calls (`/api/radio/*`, docs/API.md) and the small pure pieces of its player. */
import type { RadioInfo, RadioItem, RadioQueue, RadioStation, RadioStationInput } from '@moonpie/shared';
import { request } from '../../../api';

type StationPatch = Partial<Omit<RadioStationInput, 'host'>> & { host?: Partial<RadioStationInput['host']> };

export const radioApi = {
  info: (signal?: AbortSignal) => request<RadioInfo>('GET', '/api/radio/info', { signal }),
  stations: (signal?: AbortSignal) => request<{ stations: RadioStation[] }>('GET', '/api/radio/stations', { signal }).then((answer) => answer.stations),
  create: (body: StationPatch & { name: string; style: string }) => request<RadioStation>('POST', '/api/radio/stations', { body }),
  update: (id: string, body: StationPatch) => request<RadioStation>('PATCH', `/api/radio/stations/${id}`, { body }),
  remove: (id: string) => request<{ deleted: boolean }>('DELETE', `/api/radio/stations/${id}`),
  queue: (id: string, listening: boolean, signal?: AbortSignal) => request<RadioQueue>('GET', `/api/radio/stations/${id}/queue`, { query: listening ? { listening: 1 } : {}, signal }),
  next: (id: string, itemId: string, reason: 'ended' | 'skip') => request<RadioQueue>('POST', `/api/radio/stations/${id}/next`, { body: { item_id: itemId, reason } }),
  vote: (id: string, jobId: string, vote: 'up' | 'down' | null) => request<RadioQueue>('POST', `/api/radio/stations/${id}/vote`, { body: { job_id: jobId, vote } }),
  request: (id: string, text: string) => request<RadioQueue>('POST', `/api/radio/stations/${id}/request`, { body: { text } }),
};

/** What the player plays for one queue item, in order: a host break starts with the station jingle when there is one. */
export function sourcesOf(item: Pick<RadioItem, 'type' | 'audio_url' | 'jingle_url'> | null): string[] {
  if (!item?.audio_url) return [];
  return item.type === 'break' && item.jingle_url ? [item.jingle_url, item.audio_url] : [item.audio_url];
}

/** `2:40` for a number of seconds; an empty string when unknown. */
export function clock(seconds: number | null | undefined): string {
  if (seconds === null || seconds === undefined || !Number.isFinite(seconds) || seconds < 0) return '';
  const whole = Math.floor(seconds);
  return `${Math.floor(whole / 60)}:${String(whole % 60).padStart(2, '0')}`;
}

/** "half new, half liked" and friends: the share of new music in words. */
export function shareWords(share: number): string {
  if (share <= 0) return 'Library only';
  if (share < 0.35) return 'mostly Library, some new';
  if (share <= 0.65) return 'half new, half Library';
  if (share < 1) return 'mostly new music';
  return 'new music first';
}

/** A station's style as chips: its comma-separated parts, trimmed, at most `max`. */
export function styleChips(style: string, max = 6): string[] {
  return style.split(/[,;\n]+/).map((part) => part.trim()).filter(Boolean).slice(0, max);
}
