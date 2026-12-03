/**
 * The cue sheet as the Foley dialog edits it: rows, moving and stretching them on the timeline, which rows keep the
 * sound a sounded clip already has (the server's own rule), and what is sent. Pure, so it is tested without a browser.
 */
import {
  FOLEY_ENGINES, FOLEY_LIMITS, FOLEY_LOUDNESS_DB, FoleyError, cleanFoleyCues, defaultFoleyEngine, estimateFoleySeconds,
  type FoleyCue, type FoleyCueRequest, type FoleyEngine, type FoleyInfo, type FoleyRequest, type FoleyTakeCue,
} from '@moonpie/shared';

export interface CueRow extends FoleyCue {
  /** Make this cue's sound again even though nothing about it changed. */
  redo: boolean;
}

const round = (value: number): number => Math.round(value * 100) / 100;
const clamp = (value: number, min: number, max: number): number => Math.min(max, Math.max(min, value));

export function rowsFromCues(cues: readonly FoleyCue[]): CueRow[] {
  return cues.map((cue) => ({ id: cue.id, start: cue.start, end: cue.end, description: cue.description, engine: cue.engine, gain_db: cue.gain_db, enabled: cue.enabled, redo: false }));
}

/** A free id (`c1`, `c2`, ...) for a new row. */
export function nextCueId(rows: readonly Pick<CueRow, 'id'>[]): string {
  let n = rows.length + 1;
  while (rows.some((row) => row.id === `c${n}`)) n += 1;
  return `c${n}`;
}

/** A new row of the user's own: a one second hit in the middle of the clip, ready to be described. */
export function addRow(rows: readonly CueRow[], duration: number): CueRow[] {
  const length = Math.min(1, Math.max(FOLEY_LIMITS.min_seconds, duration));
  const start = round(clamp(duration / 2 - length / 2, 0, Math.max(0, duration - length)));
  return [...rows, { id: nextCueId(rows), start, end: round(start + length), description: '', engine: 'sa3', gain_db: FOLEY_LOUDNESS_DB.normal, enabled: true, redo: false }];
}

/** Move a cue by `delta` seconds, keeping its length and staying inside the clip. */
export function moveCue<T extends Pick<CueRow, 'start' | 'end'>>(row: T, delta: number, duration: number): T {
  const length = row.end - row.start;
  const start = round(clamp(row.start + delta, 0, Math.max(0, duration - length)));
  return { ...row, start, end: round(start + length) };
}

/** Drag a cue's right edge: its end moves, at least the shortest cue long, at most to the end of the clip or what its engine makes. */
export function stretchCue<T extends Pick<CueRow, 'start' | 'end' | 'engine'>>(row: T, delta: number, duration: number): T {
  const longest = Math.min(duration, row.start + FOLEY_ENGINES[row.engine].max_seconds);
  return { ...row, end: round(clamp(row.end + delta, row.start + FOLEY_LIMITS.min_seconds, longest)) };
}

/** Typed times: kept in order and inside the clip. */
export function setCueTimes<T extends Pick<CueRow, 'start' | 'end'>>(row: T, start: number, end: number, duration: number): T {
  const from = round(clamp(Number.isFinite(start) ? start : row.start, 0, Math.max(0, duration - FOLEY_LIMITS.min_seconds)));
  const to = round(clamp(Number.isFinite(end) ? end : row.end, from + FOLEY_LIMITS.min_seconds, duration));
  return { ...row, start: from, end: to };
}

/** The engine a cue should move to when its length no longer fits the one it has. */
export function engineFor(row: Pick<CueRow, 'start' | 'end' | 'engine'>, duration: number): FoleyEngine {
  return row.end - row.start <= FOLEY_ENGINES[row.engine].max_seconds ? row.engine : defaultFoleyEngine(row.start, row.end, duration);
}

/** The server's rule (generators/foley.ts `keepsSound`): the same words, engine and length keep the sound. */
export function keepsSound(row: CueRow, previous: FoleyTakeCue | undefined, hasFile: boolean): boolean {
  if (!previous || !hasFile || row.redo || previous.sound === 'waiting') return false;
  if (previous.description !== row.description.replace(/\s+/g, ' ').trim() || previous.engine !== row.engine) return false;
  return Math.abs(previous.end - previous.start - (row.end - row.start)) < 0.06;
}

/** Indexes of the ticked rows whose sound is kept from the sounded clip. */
export function keptRows(rows: readonly CueRow[], take: FoleyInfo | null, cueUrls: Readonly<Record<string, string>>): Set<number> {
  const kept = new Set<number>();
  if (!take) return kept;
  rows.forEach((row, index) => {
    if (row.enabled && keepsSound(row, take.cues.find((cue) => cue.id === row.id), row.id in cueUrls)) kept.add(index);
  });
  return kept;
}

export interface CueSummary {
  /** Ticked rows. */
  sounds: number;
  /** Ticked rows that will be made (not kept). */
  toMake: number;
  /** Seconds, roughly, with the sound models loaded. */
  seconds: number;
  /** "3 sounds · about 35 s". */
  label: string;
}

export function summarise(rows: readonly CueRow[], kept: ReadonlySet<number>): CueSummary {
  const sounds = rows.filter((row) => row.enabled).length;
  const toMake = rows.filter((row, index) => row.enabled && !kept.has(index)).length;
  const seconds = estimateFoleySeconds(rows, kept);
  const count = `${sounds} sound${sounds === 1 ? '' : 's'}`;
  const label = sounds === 0 ? 'Nothing ticked' : toMake === 0 ? `${count} · new mix only, a few seconds` : toMake < sounds ? `${count}, ${toMake} to make · about ${seconds} s` : `${count} · about ${seconds} s`;
  return { sounds, toMake, seconds, label };
}

/** The first thing wrong with the sheet, in the server's own words, or null. */
export function sheetProblem(rows: readonly CueRow[], duration: number, maxCues: number, installed: (engine: FoleyEngine) => boolean): { message: string; row: number | null } | null {
  try {
    cleanFoleyCues(rows.map((row) => ({ ...row })), duration, { maxCues, installed });
    return null;
  } catch (error) {
    if (!(error instanceof FoleyError)) throw error;
    const index = /^cues\[(\d+)\]/.exec(error.param ?? '');
    return { message: error.message, row: index ? Number(index[1]) : null };
  }
}

/** What `POST /v1/jobs/{id}/foley` is sent. */
export function toRequest(rows: readonly CueRow[], extra: { master_db: number; original_db: number | null | undefined; saw: string | null; name?: string }): FoleyRequest {
  const cues: FoleyCueRequest[] = rows.map((row) => ({
    id: row.id, start: row.start, end: row.end, description: row.description.replace(/\s+/g, ' ').trim(), engine: row.engine, gain_db: row.gain_db, enabled: row.enabled,
    ...(row.redo ? { redo: true } : {}),
  }));
  return {
    cues, master_db: extra.master_db,
    ...(extra.original_db !== undefined ? { original_db: extra.original_db } : {}),
    ...(extra.saw ? { saw: extra.saw } : {}),
    ...(extra.name?.trim() ? { name: extra.name.trim() } : {}),
  };
}

/** Seconds as "1.2" (a moment) for the sheet. */
export function cueTime(seconds: number): string {
  return (Math.round(seconds * 10) / 10).toFixed(1);
}

/** A level in dB as the sheet shows it. */
export function dbLabel(db: number): string {
  return `${db > 0 ? '+' : ''}${Math.round(db * 10) / 10} dB`;
}

/** Tick marks of the timeline: whole seconds for short clips, wider steps for long ones (never more than about ten). */
export function timelineTicks(duration: number): number[] {
  const steps = [1, 2, 5, 10, 15, 30, 60, 120];
  const step = steps.find((s) => duration / s <= 10) ?? 300;
  const ticks: number[] = [];
  for (let t = 0; t <= duration + 1e-6; t += step) ticks.push(t);
  return ticks;
}
