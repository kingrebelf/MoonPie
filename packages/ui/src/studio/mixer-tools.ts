/**
 * The stem mixer's working tools (UI-F08), pure: undo and redo of mix changes, a looped region of the song, and
 * named snapshots of a mix kept in this browser.
 */
import type { MusicMix } from '@moonpie/shared';

// ---------------------------------------------------------------- undo / redo

export interface MixHistory {
  past: MusicMix[];
  present: MusicMix;
  future: MusicMix[];
  /** The control of the last change and when it was made: a slider drag is one step, not a hundred. */
  lastKey: string | null;
  lastAt: number;
}

/** Steps kept to undo. */
export const HISTORY_LIMIT = 100;
/** Changes of the same control closer together than this are one step. */
export const COALESCE_MS = 700;

export const startHistory = (mix: MusicMix): MixHistory => ({ past: [], present: mix, future: [], lastKey: null, lastAt: 0 });

/** A change. `key` names the control (`vocals:gain_db`); unnamed changes (toggles, presets, snapshots) are always a step. */
export function pushMix(h: MixHistory, next: MusicMix, key: string | null = null, now = Date.now()): MixHistory {
  if (next === h.present) return h;
  if (key !== null && key === h.lastKey && now - h.lastAt < COALESCE_MS) return { ...h, present: next, future: [], lastAt: now };
  return { past: [...h.past, h.present].slice(-HISTORY_LIMIT), present: next, future: [], lastKey: key, lastAt: now };
}

export const canUndo = (h: MixHistory): boolean => h.past.length > 0;
export const canRedo = (h: MixHistory): boolean => h.future.length > 0;

export function undoMix(h: MixHistory): MixHistory {
  const prev = h.past[h.past.length - 1];
  if (!prev) return h;
  return { past: h.past.slice(0, -1), present: prev, future: [h.present, ...h.future], lastKey: null, lastAt: 0 };
}

export function redoMix(h: MixHistory): MixHistory {
  const next = h.future[0];
  if (!next) return h;
  return { past: [...h.past, h.present], present: next, future: h.future.slice(1), lastKey: null, lastAt: 0 };
}

// ---------------------------------------------------------------- loop

export interface LoopRegion {
  start: number;
  end: number;
}

/** Shortest loop, seconds. */
export const MIN_LOOP = 0.5;

/** A region inside the song, start before end and at least MIN_LOOP long; null when it cannot be one. */
export function normaliseLoop(start: number, end: number, duration: number): LoopRegion | null {
  const a = Math.max(0, Math.min(start, end));
  const b = Math.min(duration, Math.max(start, end));
  return b - a >= MIN_LOOP ? { start: a, end: b } : null;
}

/** Where the playhead is after `elapsed` seconds of playing from `offset`, with the loop (if any) wrapping it. */
export function loopPosition(offset: number, elapsed: number, loop: LoopRegion | null): number {
  const t = offset + Math.max(0, elapsed);
  if (!loop || offset >= loop.end || t < loop.end) return t;
  const len = loop.end - loop.start;
  return loop.start + ((t - loop.start) % len);
}

/** Where playing starts with a loop on: inside the loop, or at its start. */
export function loopStart(from: number, loop: LoopRegion | null): number {
  if (!loop) return from;
  return from >= loop.start && from < loop.end ? from : loop.start;
}

// ---------------------------------------------------------------- snapshots

export interface MixSnapshot {
  name: string;
  mix: MusicMix;
  at: number;
}

/** Snapshots kept per song. */
export const SNAPSHOT_LIMIT = 20;

type StorageLike = Pick<Storage, 'getItem' | 'setItem' | 'removeItem'>;
const key = (jobId: string): string => `moonpie.mixer.snapshots.${jobId}`;
const store = (): StorageLike | null => {
  try {
    return globalThis.localStorage ?? null;
  } catch {
    return null;
  }
};

export function loadSnapshots(jobId: string, storage: StorageLike | null = store()): MixSnapshot[] {
  try {
    const raw = storage?.getItem(key(jobId));
    const list: unknown = raw ? JSON.parse(raw) : [];
    return Array.isArray(list) ? list.filter((s): s is MixSnapshot => !!s && typeof s.name === 'string' && typeof s.mix === 'object' && s.mix !== null) : [];
  } catch {
    return [];
  }
}

function saveAll(jobId: string, list: MixSnapshot[], storage: StorageLike | null): void {
  try {
    if (list.length) storage?.setItem(key(jobId), JSON.stringify(list));
    else storage?.removeItem(key(jobId));
  } catch {
    /* storage full or unavailable: the snapshots last for this dialog */
  }
}

/** Save the mix under a name (a snapshot of the same name is replaced); newest first, at most SNAPSHOT_LIMIT. */
export function addSnapshot(jobId: string, name: string, mix: MusicMix, storage: StorageLike | null = store(), now = Date.now()): MixSnapshot[] {
  const clean = name.trim().slice(0, 60);
  if (!clean) return loadSnapshots(jobId, storage);
  const list = [{ name: clean, mix, at: now }, ...loadSnapshots(jobId, storage).filter((s) => s.name !== clean)].slice(0, SNAPSHOT_LIMIT);
  saveAll(jobId, list, storage);
  return list;
}

export function removeSnapshot(jobId: string, name: string, storage: StorageLike | null = store()): MixSnapshot[] {
  const list = loadSnapshots(jobId, storage).filter((s) => s.name !== name);
  saveAll(jobId, list, storage);
  return list;
}

/** A name for the next snapshot: "Mix 1", "Mix 2", … */
export function nextSnapshotName(list: readonly MixSnapshot[]): string {
  for (let i = 1; ; i += 1) if (!list.some((s) => s.name === `Mix ${i}`)) return `Mix ${i}`;
}
