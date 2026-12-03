/**
 * Narrations started in this visit (script mode): each is a background job on the server (`POST
 * /v1/audio/narrations`), followed here until it ends. With "play as it generates" its parts play in order as soon
 * as each is spoken, while the later ones are still being made.
 */
import { useSyncExternalStore } from 'react';
import type { JobView, NarrationProgress, NarrationRequest } from '@moonpie/shared';
import { ApiError, api, getActiveIncognito } from '../../../api';
import { errorText } from '../util';

export interface Narration {
  id: string;
  title: string;
  /** Speakers in order (the narrator first when it reads anything), for the colours of the parts. */
  speakers: string[];
  job: JobView | null;
  progress: NarrationProgress | null;
  /** The finished file. */
  audio: Blob | null;
  /** The job finished but its file could not be fetched (the card offers "Try again"). */
  audioError: string | null;
  error: string | null;
  live: boolean;
  /** Part playing now (live), or null. */
  playing: number | null;
  incognito: string | null;
  at: number;
}

interface State {
  items: Narration[];
}

let state: State = { items: [] };
const listeners = new Set<() => void>();
const set = (items: Narration[]): void => {
  state = { items };
  for (const fn of listeners) fn();
};
const patch = (id: string, change: Partial<Narration>): void => set(state.items.map((n) => (n.id === id ? { ...n, ...change } : n)));
const find = (id: string): Narration | undefined => state.items.find((n) => n.id === id);

export function useNarrations(): Narration[] {
  return useSyncExternalStore((fn) => {
    listeners.add(fn);
    return () => listeners.delete(fn);
  }, () => state.items, () => state.items);
}

export const progressOf = (job: JobView | null): NarrationProgress | null => ((job as unknown as { narration?: NarrationProgress } | null)?.narration ?? null);
const TERMINAL = ['succeeded', 'failed', 'cancelled'];
export const isFinished = (n: Narration): boolean => !!n.job && TERMINAL.includes(n.job.state);

// ---- live playback of the parts ----------------------------------------------------------------------------------

interface Live {
  next: number;
  /** Parts fetched and waiting to play, by number. */
  ready: Map<number, Blob>;
  fetching: Set<number>;
  audio: HTMLAudioElement | null;
  url: string | null;
  stopped: boolean;
}
const lives = new Map<string, Live>();

function playNext(id: string): void {
  const live = lives.get(id);
  if (!live || live.stopped || live.audio) return;
  const blob = live.ready.get(live.next);
  if (!blob) {
    const total = find(id)?.progress?.parts.length ?? 0;
    if (live.next >= total && total > 0) stopLive(id);
    return;
  }
  live.ready.delete(live.next);
  const part = live.next;
  live.next += 1;
  try {
    const url = URL.createObjectURL(blob);
    const audio = new Audio(url);
    live.audio = audio;
    live.url = url;
    patch(id, { playing: part });
    const done = (): void => {
      if (live.url) URL.revokeObjectURL(live.url);
      live.audio = null;
      live.url = null;
      patch(id, { playing: null });
      playNext(id);
    };
    audio.onended = done;
    audio.onerror = done;
    void audio.play().catch(done);
  } catch {
    live.audio = null;
    playNext(id);
  }
}

/** Fetch the parts that are spoken and not fetched yet (the next few only), and play when the next one is in. */
function feedLive(id: string, progress: NarrationProgress): void {
  const live = lives.get(id);
  if (!live || live.stopped) return;
  const incognito = find(id)?.incognito ?? null;
  for (const part of progress.parts) {
    if (part.n < live.next || part.n > live.next + 2 || live.ready.has(part.n) || live.fetching.has(part.n)) continue;
    if (part.state !== 'succeeded' || !part.job_id) continue;
    live.fetching.add(part.n);
    void api.jobs.blob(api.jobs.urls.result(part.job_id), { incognito }).then((blob) => {
      live.fetching.delete(part.n);
      live.ready.set(part.n, blob);
      playNext(id);
    }).catch(() => {
      // Gone already (the narration finished and tidied its parts): the whole file plays instead.
      live.fetching.delete(part.n);
      stopLive(id);
    });
  }
}

/** Stop playing a narration's parts. */
export function stopLive(id?: string): void {
  for (const [key, live] of lives) {
    if (id !== undefined && key !== id) continue;
    live.stopped = true;
    live.audio?.pause();
    if (live.url) URL.revokeObjectURL(live.url);
    lives.delete(key);
    if (find(key)) patch(key, { playing: null, live: false });
  }
}

// ---- following a job ---------------------------------------------------------------------------------------------

const POLL_MS = 1200;
/** Following stops after this many failed polls in a row (with back-off between them). */
export const MAX_FOLLOW_FAILURES = 5;

/** Stop following after this error? Signed out, no access, or the job is gone never get better by asking again. */
export function shouldStopFollowing(e: unknown, failures: number): boolean {
  const status = e instanceof ApiError ? e.status : 0;
  return status === 401 || status === 403 || status === 404 || failures >= MAX_FOLLOW_FAILURES;
}

/** The wait before the next poll: the normal pace, doubled per failure in a row (at most 15 s). */
export function followDelay(failures: number): number {
  return Math.min(15_000, POLL_MS * 2 ** failures);
}

let sleep = (ms: number): Promise<void> => new Promise((resolve) => setTimeout(resolve, ms));
/** Test hook: replace the wait between polls. */
export function setFollowSleep(fn: (ms: number) => Promise<void>): void {
  sleep = fn;
}

const hidden = (): boolean => typeof document !== 'undefined' && document.hidden;

async function fetchAudio(id: string): Promise<void> {
  const item = find(id);
  if (!item) return;
  patch(id, { audioError: null });
  try {
    const audio = await api.jobs.blob(api.jobs.urls.result(id), { incognito: item.incognito });
    patch(id, { audio });
  } catch (e) {
    patch(id, { audioError: `Could not fetch the recording: ${errorText(e)}` });
  }
}

/** Fetch a finished narration's file again (after "Could not fetch the recording"). */
export function retryAudio(id: string): Promise<void> {
  return fetchAudio(id);
}

async function follow(id: string): Promise<void> {
  let failures = 0;
  for (;;) {
    const item = find(id);
    if (!item) return;
    // A hidden tab does not poll; the loop picks up again when the tab is shown.
    if (!hidden()) {
      try {
        const job = await api.jobs.get(id, { incognito: item.incognito });
        failures = 0;
        const progress = progressOf(job);
        patch(id, { job, progress, error: null });
        if (progress && lives.has(id)) feedLive(id, progress);
        if (TERMINAL.includes(job.state)) {
          if (job.state === 'succeeded') await fetchAudio(id);
          else {
            stopLive(id);
            patch(id, { error: job.error?.message ?? (job.state === 'cancelled' ? 'Cancelled.' : 'The narration failed.') });
          }
          return;
        }
      } catch (e) {
        failures += 1;
        if (shouldStopFollowing(e, failures)) {
          stopLive(id);
          patch(id, { error: `Stopped following it: ${errorText(e)}` });
          return;
        }
        patch(id, { error: errorText(e) });
      }
    }
    await sleep(followDelay(failures));
  }
}

/** Send a narration and follow it. Resolves once the server took it (or throws what it said). */
export async function startNarration(request: NarrationRequest, options: { title: string; speakers: string[]; live: boolean; incognito?: string | null }): Promise<Narration> {
  const incognito = options.incognito === undefined ? getActiveIncognito() : options.incognito;
  const created = await api.studio.narration(request, { incognito });
  const item: Narration = {
    id: created.id,
    title: options.title,
    speakers: options.speakers,
    job: null,
    progress: null,
    audio: null,
    audioError: null,
    error: null,
    live: options.live,
    playing: null,
    incognito,
    at: Date.now(),
  };
  stopLive();
  if (options.live) lives.set(item.id, { next: 0, ready: new Map(), fetching: new Set(), audio: null, url: null, stopped: false });
  set([item, ...state.items].slice(0, 8));
  void follow(item.id);
  return item;
}

export async function cancelNarration(id: string): Promise<void> {
  stopLive(id);
  const item = find(id);
  await api.jobs.cancel(id, { incognito: item?.incognito ?? null });
}

export function dismissNarration(id: string): void {
  stopLive(id);
  set(state.items.filter((n) => n.id !== id));
}

/** Forget the narrations of an incognito session that ended. */
export function dropIncognitoNarrations(session: string): void {
  const kept = state.items.filter((n) => n.incognito !== session);
  if (kept.length !== state.items.length) set(kept);
}

/** Test helper. */
export function resetNarrations(): void {
  stopLive();
  set([]);
}
