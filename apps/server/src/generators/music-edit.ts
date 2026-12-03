/**
 * Song editing (`POST /v1/music/edit`): a finished song of the caller's is repainted (one stretch made again),
 * covered (same structure, new style or lyrics) or extended (new music after the end or before the start) by
 * ACE-Step's own audio-to-audio tasks, op `edit` of the music-ace worker (workers/music-ace/README.md, "Op edit").
 *
 * Pure request handling: what the caller asked for, with the source song's own style, lyrics and tempo as the
 * defaults, checked against the song's length. `Generators.musicEdit` (kinds.ts) turns it into jobs.
 */
import { MUSIC_EDIT_MAX_SECONDS, MUSIC_EDIT_MIN_REGION, MUSIC_EDIT_MODES, type MusicEditMode } from '@moonpie/shared';
import { ApiError } from '../http/errors.js';
import type { JobRecord } from './jobs.js';

export const MUSIC_EXTEND_DEFAULT = 30;
/** The words a job's name gets after the song's own name. */
export const MUSIC_EDIT_SUFFIX: Record<MusicEditMode, string> = { repaint: 'repainted', cover: 'cover', extend: 'extended' };

const unprocessable = (message: string): ApiError => new ApiError(422, 'invalid_request', message);

export interface MusicEditPlan {
  mode: MusicEditMode;
  /** The worker spec without `seed` and `source_audio` (the caller adds both per take). */
  spec: Record<string, unknown>;
  /** What the job shows (no paths). */
  public: Record<string, unknown>;
  seed: number | null;
  variations: number;
  name: string;
  /** The song's length in seconds, when its result says it. */
  sourceSeconds: number | null;
}

const has = (body: Record<string, unknown>, field: string): boolean => body[field] !== undefined && body[field] !== null;

function numberField(body: Record<string, unknown>, field: string, fallback: number | null, min: number, max: number): number | null {
  if (!has(body, field)) return fallback;
  const value = body[field];
  if (typeof value !== 'number' || !Number.isFinite(value) || value < min || value > max) throw unprocessable(`${field} must be a number from ${min} to ${max}`);
  return value;
}

function intField(body: Record<string, unknown>, field: string, fallback: number | null, min: number, max: number): number | null {
  const value = numberField(body, field, fallback, min, max);
  if (value !== null && !Number.isInteger(value)) throw unprocessable(`${field} must be a whole number from ${min} to ${max}`);
  return value;
}

function textField(body: Record<string, unknown>, field: string, fallback: string, max: number): string {
  if (!has(body, field)) return fallback;
  if (typeof body[field] !== 'string') throw unprocessable(`${field} must be a string`);
  const value = (body[field] as string).replace(/\r\n?/g, '\n').trim();
  if (value.length > max) throw unprocessable(`${field} must be at most ${max} characters`);
  return value;
}

const str = (value: unknown): string => (typeof value === 'string' ? value : '');
const numOrNull = (value: unknown): number | null => (typeof value === 'number' && Number.isFinite(value) ? value : null);

/** The source song's length: what its worker measured, else what was asked for. */
export function songSeconds(song: JobRecord): number | null {
  const result = song.params.result ?? {};
  return numOrNull(result.duration) ?? numOrNull(result.seconds) ?? numOrNull(song.params.public.seconds);
}

/** Validates a `POST /v1/music/edit` body for `song` (already checked: a finished song the caller may see). */
export function musicEditRequest(body: Record<string, unknown>, song: JobRecord): MusicEditPlan {
  const mode = body.mode;
  if (typeof mode !== 'string' || !(MUSIC_EDIT_MODES as readonly string[]).includes(mode)) throw unprocessable(`mode must be one of: ${MUSIC_EDIT_MODES.join(', ')}`);
  const editMode = mode as MusicEditMode;
  const pub = song.params.public;
  const result = song.params.result ?? {};
  const seconds = songSeconds(song);

  const prompt = textField(body, 'prompt', str(pub.prompt).trim(), 1000);
  const instrumental = has(body, 'instrumental') ? body.instrumental === true : pub.instrumental === true || result.instrumental === true;
  // The lyrics as sung (an LM-written song keeps them in its result), changed by the caller where the new part differs.
  const lyrics = instrumental ? '' : textField(body, 'lyrics', str(result.lyrics) || str(pub.lyrics), 8000);
  if (editMode === 'cover' && prompt.length < 2 && lyrics.length < 2) throw unprocessable('Describe the new style of the cover, or give it new lyrics');
  const vocal = has(body, 'vocal') ? String(body.vocal) : (['female', 'male'].includes(str(pub.vocal)) ? str(pub.vocal) : 'auto');
  if (!['auto', 'female', 'male'].includes(vocal)) throw unprocessable('vocal must be auto, female or male');

  const bpm = intField(body, 'bpm', numOrNull(result.bpm) ?? numOrNull(pub.bpm), 40, 220);
  const key = textField(body, 'key', str(result.key) || str(pub.key), 24) || null;
  if (key !== null && !/^[A-G](#|b|♯|♭)?\s*(major|minor|maj|min|m)?$/i.test(key)) throw unprocessable('key must look like "C major", "F# minor" or "Bb"');
  const meter = textField(body, 'time_signature', str(result.time_signature) || str(pub.time_signature), 8) || null;
  if (meter !== null && !['2/4', '3/4', '4/4', '6/8'].includes(meter)) throw unprocessable('time_signature must be 2/4, 3/4, 4/4 or 6/8');

  const quality = has(body, 'quality') ? String(body.quality) : 'high';
  if (quality !== 'fast' && quality !== 'high') throw unprocessable('quality must be fast or high');
  const strength = numberField(body, 'strength', 0.5, 0, 1) as number;
  const styleStrength = numberField(body, 'style_strength', 0.5, 0, 1) as number;
  const seed = intField(body, 'seed', null, 0, 2 ** 31 - 1);
  const variations = intField(body, 'variations', 1, 1, 4) as number;
  const normalize = has(body, 'normalize') ? body.normalize === true : true;

  let region: Record<string, unknown> = {};
  if (editMode === 'repaint') {
    const start = numberField(body, 'start', 0, 0, MUSIC_EDIT_MAX_SECONDS) as number;
    const end = numberField(body, 'end', null, 0, MUSIC_EDIT_MAX_SECONDS);
    if (seconds !== null && start >= seconds) throw unprocessable(`start is past the end of the song (${seconds.toFixed(1)} s)`);
    const stop = end === null ? seconds : seconds !== null ? Math.min(end, seconds) : end;
    if (stop !== null && stop - start < MUSIC_EDIT_MIN_REGION) throw unprocessable(`The stretch to repaint must be at least ${MUSIC_EDIT_MIN_REGION} s long (end after start)`);
    region = { start, end: stop };
  } else if (editMode === 'extend') {
    const extra = numberField(body, 'extend_seconds', MUSIC_EXTEND_DEFAULT, 5, 240) as number;
    const side = has(body, 'extend_side') ? String(body.extend_side) : 'end';
    if (side !== 'end' && side !== 'start') throw unprocessable('extend_side must be end or start');
    if (seconds !== null && seconds + extra > MUSIC_EDIT_MAX_SECONDS + 0.5) {
      throw unprocessable(`The extended song would be ${Math.round(seconds + extra)} s long; the most is ${MUSIC_EDIT_MAX_SECONDS} s (add at most ${Math.max(0, Math.floor(MUSIC_EDIT_MAX_SECONDS - seconds))} s)`);
    }
    region = { extend_seconds: extra, extend_side: side };
  }

  const songName = typeof song.params.meta.name === 'string' && song.params.meta.name ? song.params.meta.name : 'Song';
  const given = has(body, 'name') || has(body, 'title') ? textField(body, has(body, 'name') ? 'name' : 'title', '', 80) : '';
  const name = (given || `${songName} (${MUSIC_EDIT_SUFFIX[editMode]})`).slice(0, 80);
  const settings = { prompt, lyrics, instrumental, vocal, bpm, key, time_signature: meter, quality, strength, style_strength: styleStrength, normalize };
  const spec = { mode: editMode, ...settings, ...region };
  const publicParams = { engine: 'ace', edit: editMode, source_job_id: song.id, source_seconds: seconds, ...settings, ...region };
  return { mode: editMode, spec, public: publicParams, seed, variations, name, sourceSeconds: seconds };
}
