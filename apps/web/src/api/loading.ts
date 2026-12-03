/**
 * Requests waiting for a model to load. The transport (http.ts) retries a `503 model_loading` answer by itself, as
 * the server's `Retry-After` says, for up to 10 minutes; while it does, the wait is listed here so the shell can show
 * "Loading <model>, ~N s" and offer to stop waiting. See `@moonpie/shared` model-loading.ts.
 */
import { useSyncExternalStore } from 'react';

export interface LoadingWait {
  id: number;
  /** The route the request went to (`/v1/audio/speech`). */
  path: string;
  model: string | null;
  /** The server's latest estimate of the seconds left, when it gave one. */
  etaS: number | null;
  message: string;
  /** Epoch ms: when the wait began, when its estimate was made, when the next try goes out. */
  startedAt: number;
  estimatedAt: number;
  nextTryAt: number;
  attempt: number;
  cancel: () => void;
}

let waits: readonly LoadingWait[] = [];
let seq = 0;
const listeners = new Set<() => void>();
const emit = (): void => {
  for (const fn of [...listeners]) fn();
};

export function getLoadingWaits(): readonly LoadingWait[] {
  return waits;
}

export function subscribeLoadingWaits(fn: () => void): () => void {
  listeners.add(fn);
  return () => listeners.delete(fn);
}

export function useLoadingWaits(): readonly LoadingWait[] {
  return useSyncExternalStore(subscribeLoadingWaits, getLoadingWaits, getLoadingWaits);
}

/** Start (or update, with `id`) a wait. Returns its id. */
export function noteLoadingWait(entry: Omit<LoadingWait, 'id'> & { id?: number }): number {
  const id = entry.id ?? ++seq;
  const next: LoadingWait = { ...entry, id };
  waits = waits.some((w) => w.id === id) ? waits.map((w) => (w.id === id ? next : w)) : [...waits, next];
  emit();
  return id;
}

export function endLoadingWait(id: number): void {
  if (!waits.some((w) => w.id === id)) return;
  waits = waits.filter((w) => w.id !== id);
  emit();
}

/** Stop every wait: each request rejects with its last "model loading" error. */
export function cancelLoadingWaits(): void {
  for (const w of waits) w.cancel();
}

/** Seconds left of a wait as shown (counts down between the server's estimates; never below 1 while waiting). */
export function secondsLeft(w: Pick<LoadingWait, 'etaS' | 'estimatedAt'>, now = Date.now()): number | null {
  if (w.etaS === null) return null;
  return Math.max(1, Math.round(w.etaS - (now - w.estimatedAt) / 1000));
}
