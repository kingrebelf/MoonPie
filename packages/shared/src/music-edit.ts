/**
 * Song editing, `POST /v1/music/edit` (docs/API.md, "Edit a song"): a finished song of yours made again in part
 * (repaint), sung in a new style or with new words over the same structure (cover), or made longer (extend), by
 * ACE-Step. Answers like `POST /v1/music`: `{ jobs: [...] }`, each a new song whose `parent_id` is the source.
 */

export const MUSIC_EDIT_MODES = ['repaint', 'cover', 'extend'] as const;
export type MusicEditMode = (typeof MUSIC_EDIT_MODES)[number];

/** The longest song an extension may grow to (ACE-Step's own limit). */
export const MUSIC_EDIT_MAX_SECONDS = 600;
/** The shortest stretch worth repainting, in seconds. */
export const MUSIC_EDIT_MIN_REGION = 1;

export interface MusicEditRequest {
  /** A finished song of yours (`mus_...`). */
  job_id: string;
  mode: MusicEditMode;
  /** Style of the result. Default: the song's own. */
  prompt?: string;
  /** Lyrics of the whole result. Default: the song's lyrics as sung. */
  lyrics?: string;
  /** Default: as the song. */
  instrumental?: boolean;
  vocal?: 'auto' | 'female' | 'male';
  /** repaint: the stretch to make again, in seconds (`end` null or left out: the end of the song). */
  start?: number;
  end?: number | null;
  /** extend: 5 to 240 seconds of new music (default 30), after the end (default) or before the start. */
  extend_seconds?: number;
  extend_side?: 'end' | 'start';
  /** 0 to 1, default 0.5: how far the result may move from the song. */
  strength?: number;
  /** Tempo, key and metre the model is told. Default: the song's own. */
  bpm?: number | null;
  key?: string | null;
  time_signature?: string | null;
  quality?: 'fast' | 'high';
  style_strength?: number;
  seed?: number | null;
  /** 1 to 4 takes with consecutive seeds (default 1). */
  variations?: number;
  name?: string;
  normalize?: boolean;
}

/** Plain-English labels and hints for each mode (shared by the web and desktop Studio). */
export const MUSIC_EDIT_LABELS: Record<MusicEditMode, { label: string; hint: string; strength: string }> = {
  repaint: {
    label: 'Repaint a part',
    hint: 'Pick a stretch on the waveform and make just that part again. The rest of the song stays as it is.',
    strength: 'How much the new part may differ from the old one',
  },
  cover: {
    label: 'Make a cover',
    hint: 'The same song structure in a new style, or with new words.',
    strength: 'How far the cover may move from the original melody',
  },
  extend: {
    label: 'Extend',
    hint: 'Add new music after the end (or before the start) that carries the song on.',
    strength: 'How freely the new music may wander',
  },
};

/** Seconds as m:ss (0:07, 3:25). */
export function clockOf(seconds: number): string {
  const s = Math.max(0, Math.round(seconds));
  return `${Math.floor(s / 60)}:${String(s % 60).padStart(2, '0')}`;
}

/**
 * A repaint region from two positions on a waveform (0..1 of its width, in either order): seconds, rounded to a
 * tenth, at least `MUSIC_EDIT_MIN_REGION` long and inside the song.
 */
export function regionFromFractions(a: number, b: number, duration: number): { start: number; end: number } {
  const clamp = (v: number): number => Math.min(1, Math.max(0, v));
  const lo = Math.min(clamp(a), clamp(b)) * duration;
  const hi = Math.max(clamp(a), clamp(b)) * duration;
  let start = Math.round(lo * 10) / 10;
  let end = Math.round(hi * 10) / 10;
  if (end - start < MUSIC_EDIT_MIN_REGION) {
    end = Math.min(duration, start + MUSIC_EDIT_MIN_REGION);
    start = Math.max(0, Math.min(start, end - MUSIC_EDIT_MIN_REGION));
  }
  return { start: Math.round(start * 10) / 10, end: Math.round(end * 10) / 10 };
}

/** The most an extension may add to a song of `duration` seconds (0 when it is at the limit), capped at 240 s. */
export function maxExtendSeconds(duration: number | null): number {
  if (duration === null || !Number.isFinite(duration)) return 240;
  return Math.max(0, Math.min(240, Math.floor(MUSIC_EDIT_MAX_SECONDS - duration)));
}
