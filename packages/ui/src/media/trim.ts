/**
 * The model of the trim and fade editor (`TrimEditor`): where the handles are, how long the new clip is, the volume
 * envelope the preview plays and the waveform draws, and the `POST /v1/jobs/{id}/clip` body it saves with.
 *
 * Times are seconds of the source. Pure functions, so the editor and its tests agree on every rule.
 */

export type TrimMode = 'keep' | 'remove';

export interface TrimSettings {
  /** keep: the new clip is start..end; remove: start..end is cut out and the rest joined. */
  mode: TrimMode;
  start: number;
  end: number;
  /** Seconds of fade at the start and end of the new clip. */
  fadeIn: number;
  fadeOut: number;
  /** Volume change in dB. */
  gainDb: number;
}

/** What the server accepts (apps/server/src/generators/audio-clip.ts and the sound worker's `clip` op). */
export const TRIM_LIMITS = {
  /** The worker refuses a selection or a remainder under 20 ms; the editor keeps a little more. */
  minLength: 0.05,
  maxFade: 10,
  minGain: -30,
  maxGain: 30,
} as const;

/** The server's default fade-out of a plain cut (a 10 ms ramp hides the click at the cut). */
export const DEFAULT_FADE_OUT = 0.01;

export interface TrimRequest {
  mode: TrimMode;
  start: number;
  end: number;
  fade_in: number;
  fade_out: number;
  gain_db: number;
  name?: string;
}

const clamp = (value: number, lo: number, hi: number): number => Math.min(hi, Math.max(lo, Number.isFinite(value) ? value : lo));
const round = (value: number, places = 3): number => Math.round(value * 10 ** places) / 10 ** places;

/** The whole sound selected, no fades, no gain. */
export function initialTrim(duration: number): TrimSettings {
  return { mode: 'keep', start: 0, end: Math.max(0, duration), fadeIn: 0, fadeOut: 0, gainDb: 0 };
}

/** Length in seconds of the clip the settings make. */
export function keptLength(t: TrimSettings, duration: number): number {
  const picked = Math.max(0, t.end - t.start);
  return Math.max(0, t.mode === 'keep' ? picked : duration - picked);
}

/**
 * Settings the server will accept: handles inside the sound and in order, a selection (and, when removing, a
 * remainder) of at least `minLength`, fades that fit in the new clip (together at most its length) and a gain in range.
 */
export function clampTrim(t: TrimSettings, duration: number): TrimSettings {
  const total = Math.max(0, duration);
  const min = Math.min(TRIM_LIMITS.minLength, total);
  let start = clamp(Math.min(t.start, t.end), 0, total);
  let end = clamp(Math.max(t.start, t.end), 0, total);
  if (end - start < min) {
    end = Math.min(total, start + min);
    start = Math.max(0, end - min);
  }
  // Removing must leave something.
  if (t.mode === 'remove' && end - start > total - min) end = start + Math.max(min, total - min);
  end = Math.min(end, total);
  const length = keptLength({ ...t, start, end }, total);
  const fadeIn = clamp(t.fadeIn, 0, Math.min(TRIM_LIMITS.maxFade, length));
  const fadeOut = clamp(t.fadeOut, 0, Math.min(TRIM_LIMITS.maxFade, Math.max(0, length - fadeIn)));
  return { mode: t.mode, start, end, fadeIn, fadeOut, gainDb: clamp(t.gainDb, TRIM_LIMITS.minGain, TRIM_LIMITS.maxGain) };
}

/** Drag one handle to `seconds`; it stops `minLength` before the other one. */
export function moveHandle(t: TrimSettings, which: 'start' | 'end', seconds: number, duration: number): TrimSettings {
  const min = Math.min(TRIM_LIMITS.minLength, duration);
  const next = which === 'start'
    ? { ...t, start: clamp(seconds, 0, Math.max(0, t.end - min)) }
    : { ...t, end: clamp(seconds, Math.min(duration, t.start + min), duration) };
  return clampTrim(next, duration);
}

/** True when saving would make an unchanged copy. */
export function isUntouched(t: TrimSettings, duration: number): boolean {
  const eps = 0.0005;
  return t.mode === 'keep' && t.start <= eps && t.end >= duration - eps && t.fadeIn <= eps && t.fadeOut <= eps && Math.abs(t.gainDb) <= eps;
}

export function dbToGain(db: number): number {
  return 10 ** (db / 20);
}

/**
 * Volume factor (gain times the fades) at `time` seconds into the NEW clip. 1 is unchanged. The worker applies a
 * linear ramp over the first `fadeIn` and the last `fadeOut` seconds, after the gain.
 */
export function envelopeAt(t: TrimSettings, length: number, time: number): number {
  const g = dbToGain(t.gainDb);
  if (time < 0 || time > length) return 0;
  let f = 1;
  if (t.fadeIn > 0 && time < t.fadeIn) f = Math.min(f, time / t.fadeIn);
  if (t.fadeOut > 0 && time > length - t.fadeOut) f = Math.min(f, (length - time) / t.fadeOut);
  return g * Math.max(0, f);
}

/** Where `time` of the new clip is in the source (remove mode jumps over the cut). */
export function sourceTimeAt(t: TrimSettings, time: number): number {
  if (t.mode === 'keep') return t.start + time;
  return time < t.start ? time : time + (t.end - t.start);
}

/**
 * Where a point of the source lands in the new clip, or null when it is cut away. Used to draw the envelope over
 * the source waveform.
 */
export function outputTimeAt(t: TrimSettings, sourceTime: number): number | null {
  if (t.mode === 'keep') return sourceTime < t.start || sourceTime > t.end ? null : sourceTime - t.start;
  if (sourceTime > t.start && sourceTime < t.end) return null;
  return sourceTime <= t.start ? sourceTime : sourceTime - (t.end - t.start);
}

/** The pieces of the source the preview plays, in order: [from, to] in source seconds. */
export function playSegments(t: TrimSettings, duration: number): [number, number][] {
  if (t.mode === 'keep') return [[t.start, t.end]];
  return ([[0, t.start], [t.end, duration]] as [number, number][]).filter(([a, b]) => b - a > 0.001);
}

/** The request body for `POST /v1/jobs/{id}/clip`, rounded to the millisecond. */
export function trimRequest(t: TrimSettings, duration: number, name?: string): TrimRequest {
  const c = clampTrim(t, duration);
  const label = name?.trim().slice(0, 80);
  return {
    mode: c.mode,
    start: round(c.start),
    end: round(c.end),
    fade_in: round(c.fadeIn),
    // A cut with no fade-out chosen still gets the server's 10 ms anti-click ramp.
    fade_out: round(Math.max(c.fadeOut, Math.min(DEFAULT_FADE_OUT, keptLength(c, duration)))),
    gain_db: round(c.gainDb, 1),
    ...(label ? { name: label } : {}),
  };
}

/** `1:02.35`: minutes, seconds and hundredths, for handles and times. */
export function formatTrimTime(seconds: number): string {
  const s = Math.max(0, Number.isFinite(seconds) ? seconds : 0);
  const whole = Math.floor(s);
  const hundredths = Math.min(99, Math.round((s - whole) * 100));
  return `${Math.floor(whole / 60)}:${String(whole % 60).padStart(2, '0')}.${String(hundredths).padStart(2, '0')}`;
}

/** `+3.5 dB`, `−6 dB`, `0 dB`. */
export function formatGain(db: number): string {
  const v = Math.round(db * 10) / 10;
  if (v === 0) return '0 dB';
  return `${v > 0 ? '+' : '−'}${Math.abs(v)} dB`;
}

/** One line for the summary: "New clip 1.25 s · fade in 0.3 s · fade out 0.5 s · −6 dB". */
export function describeTrim(t: TrimSettings, duration: number): string {
  const parts = [`New clip ${keptLength(t, duration).toFixed(2)} s`];
  if (t.mode === 'remove') parts.push(`${(t.end - t.start).toFixed(2)} s cut out`);
  if (t.fadeIn > 0) parts.push(`fade in ${t.fadeIn.toFixed(2)} s`);
  if (t.fadeOut > 0) parts.push(`fade out ${t.fadeOut.toFixed(2)} s`);
  if (t.gainDb !== 0) parts.push(formatGain(t.gainDb));
  return parts.join(' · ');
}
