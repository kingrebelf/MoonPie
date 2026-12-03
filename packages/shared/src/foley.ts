/**
 * Foley: "Add sound" on a video (docs/FOLEY.md). The vision model reads a few frames and proposes a cue sheet; each
 * cue the user keeps is made by a sound engine, and the cues are mixed under the clip into a NEW video next to the
 * original. A sounded clip keeps its cue sheet and every cue's sound, so one cue can be made again, or the levels
 * changed, without making the others again.
 *
 * Shared by the server (checks, the ffmpeg mix), the web dialog and its mock.
 */
import type { JobView } from './generators.js';
import { MIX_LIMITS } from './music-mix.js';

/** `moss`: MOSS-SoundEffect, long ambience beds. `sa3`: Stable Audio 3 Small, short hits. `ace`: ACE-Step, a short score. */
export const FOLEY_ENGINE_IDS = ['moss', 'sa3', 'ace'] as const;
export type FoleyEngine = (typeof FOLEY_ENGINE_IDS)[number];

export interface FoleyEngineInfo {
  id: FoleyEngine;
  label: string;
  /** What the cue sheet calls it. */
  short: string;
  role: 'ambience' | 'hit' | 'score';
  /** Longest sound one cue of this engine may be. */
  max_seconds: number;
  /** Shortest sound the engine makes (a shorter cue is cut from it). */
  min_seconds: number;
  hint: string;
}

export const FOLEY_ENGINES: Record<FoleyEngine, FoleyEngineInfo> = {
  moss: { id: 'moss', label: 'MOSS-SoundEffect', short: 'MOSS', role: 'ambience', max_seconds: 30, min_seconds: 1, hint: 'Long beds: rain, wind, a crowd, a room' },
  sa3: { id: 'sa3', label: 'Stable Audio 3 Small', short: 'Stable Audio', role: 'hit', max_seconds: 47, min_seconds: 1, hint: 'Short sounds: a door, a step, a splash' },
  ace: { id: 'ace', label: 'ACE-Step', short: 'ACE-Step', role: 'score', max_seconds: 120, min_seconds: 10, hint: 'A short instrumental score' },
};

export const FOLEY_LIMITS = {
  /** Cues one sounded clip may have (the server setting `generators.foley.max_cues` may lower it). */
  cues: 12,
  description: 300,
  /** Shortest cue, seconds. */
  min_seconds: 0.2,
  gain_db: MIX_LIMITS.gain_db,
  master_db: MIX_LIMITS.master_db,
  /** Longest clip that can be given sound. */
  max_video_seconds: 600,
} as const;

/** How loud the proposer thinks a cue is; turned into a starting level. */
export type FoleyLoudness = 'soft' | 'normal' | 'loud';
export const FOLEY_LOUDNESS_DB: Record<FoleyLoudness, number> = { soft: -12, normal: -6, loud: -2 };

export interface FoleyCue {
  /** Stable inside one cue sheet (`c1`, `c2`, ...): the sound file of a sounded clip is `cue-<id>.wav`. */
  id: string;
  /** Seconds from the start of the clip. */
  start: number;
  end: number;
  description: string;
  engine: FoleyEngine;
  /** Level in the mix, dB. */
  gain_db: number;
  /** Ticked: it is made and mixed in. */
  enabled: boolean;
}

/** A cue as sent to `POST /v1/jobs/{id}/foley`. */
export interface FoleyCueRequest extends Partial<Omit<FoleyCue, 'description' | 'start' | 'end'>> {
  start: number;
  end: number;
  description: string;
  /** On a sounded clip: make this cue's sound again even though nothing about it changed. */
  redo?: boolean;
  seed?: number | null;
}

/** A cue of a sounded clip (`params.foley.cues`). */
export interface FoleyTakeCue extends FoleyCue {
  /** `made`: generated for this clip. `reused`: the sound of the clip it was made from. `waiting`: not made yet. */
  sound: 'made' | 'reused' | 'waiting';
  seed?: number | null;
}

/** `params.foley` of a sounded clip. */
export interface FoleyInfo {
  /** The clip that was given sound (also the `parent_id`). */
  source_job_id: string;
  /** The sounded clip this one was changed from (a redo or new levels), if any. */
  from_take?: string | null;
  cues: FoleyTakeCue[];
  master_db: number;
  /** Level of the sound the clip already had; null when it was silent or its sound was left out. */
  original_db: number | null;
  /** What the vision model saw, when the cue sheet came from it. */
  saw?: string | null;
}

/** `POST /v1/jobs/{id}/foley/cues`: what the model saw and the cue sheet it proposes. Nothing is made. */
export interface FoleyProposal {
  job_id: string;
  /** Length of the clip, seconds. */
  duration: number;
  saw: string;
  cues: FoleyCue[];
  /** `vision`: frames were read. `prompt`: no vision model, so the clip's own prompt was read instead. */
  basis: 'vision' | 'prompt';
  frames: number;
  model: string | null;
  /** How long the model took, seconds. */
  seconds: number;
  /** True when this is the proposal kept from an earlier call. */
  cached: boolean;
}

/** `GET /v1/jobs/{id}/foley`: what can be done with this clip. */
export interface FoleyOptions {
  job_id: string;
  /** The silent original (this clip, or the clip a sounded one was made from). */
  source_job_id: string;
  duration: number;
  /** False with `reason` when the clip cannot be given sound. */
  available: boolean;
  reason: string | null;
  engines: (FoleyEngineInfo & { installed: boolean })[];
  /** Whether frames can be read (a chat model with a vision projector), and by which model. */
  vision: { available: boolean; model: string | null };
  /** The clip's own sound track, if it has one (kept under the new sounds unless turned off). */
  has_audio: boolean;
  /** Set when this clip is a sounded one: its cue sheet, ready to change. */
  take: FoleyInfo | null;
  /** The proposal kept from an earlier look at the silent clip. */
  proposal: FoleyProposal | null;
  /** Sounded versions of the silent original, newest first. */
  takes: { job_id: string; name: string | null; state: string; created_at: number }[];
  limits: { cues: number; description: number; gain_db: readonly [number, number]; master_db: readonly [number, number] };
  /** Cue files of a sounded clip, for the level preview: `{ cue id: url }`. */
  cue_urls: Record<string, string>;
}

export interface FoleyRequest {
  cues: FoleyCueRequest[];
  name?: string | null;
  master_db?: number;
  /** Level of the clip's own sound; null leaves it out. Default 0 when the clip has sound. */
  original_db?: number | null;
  /** Kept with the clip: what the vision model saw. */
  saw?: string | null;
}

export type FoleyJob = JobView;

export class FoleyError extends Error {
  constructor(message: string, readonly param?: string) {
    super(message);
    this.name = 'FoleyError';
  }
}

const round = (value: number, digits = 2): number => Math.round(value * 10 ** digits) / 10 ** digits;
const clamp = (value: number, min: number, max: number): number => Math.min(max, Math.max(min, value));

/** The engine a cue gets when nobody chose: a bed that covers most of the clip is ambience, the rest are hits. */
export function defaultFoleyEngine(start: number, end: number, duration: number): FoleyEngine {
  const length = end - start;
  if (length > FOLEY_ENGINES.sa3.max_seconds) return 'moss';
  return length >= Math.max(4, duration * 0.6) ? 'moss' : 'sa3';
}

/** Seconds of sound the engine is asked for: the cue's length, inside what the engine can make. */
export function foleySoundSeconds(cue: Pick<FoleyCue, 'start' | 'end' | 'engine'>): number {
  const info = FOLEY_ENGINES[cue.engine];
  return round(clamp(cue.end - cue.start, info.min_seconds, info.max_seconds), 1);
}

/**
 * A request's cues, checked: times inside the clip, a description, a known engine, levels in range. Throws a
 * {@link FoleyError} naming the field. Ids are kept when they are valid and unique, else numbered.
 */
export function cleanFoleyCues(input: unknown, duration: number, options: { maxCues?: number; installed?: (engine: FoleyEngine) => boolean } = {}): (FoleyCue & { redo: boolean; seed: number | null })[] {
  if (!Array.isArray(input)) throw new FoleyError('cues must be a list of {start, end, description}', 'cues');
  const max = Math.min(options.maxCues ?? FOLEY_LIMITS.cues, FOLEY_LIMITS.cues);
  if (input.length === 0) throw new FoleyError('Add at least one cue', 'cues');
  if (input.length > max) throw new FoleyError(`At most ${max} cues`, 'cues');
  const seen = new Set<string>();
  const out: (FoleyCue & { redo: boolean; seed: number | null })[] = [];
  input.forEach((raw, index) => {
    const at = `cues[${index}]`;
    if (!raw || typeof raw !== 'object' || Array.isArray(raw)) throw new FoleyError('Each cue must be an object', at);
    const cue = raw as Record<string, unknown>;
    const description = typeof cue.description === 'string' ? cue.description.replace(/\s+/g, ' ').trim() : '';
    if (description.length < 2) throw new FoleyError('Describe the sound of each cue', `${at}.description`);
    if (description.length > FOLEY_LIMITS.description) throw new FoleyError(`A cue description is at most ${FOLEY_LIMITS.description} characters`, `${at}.description`);
    const start = cue.start;
    const end = cue.end;
    if (typeof start !== 'number' || !Number.isFinite(start) || start < 0) throw new FoleyError('start must be a time in seconds, 0 or later', `${at}.start`);
    if (start >= duration) throw new FoleyError(`start is past the end of the clip (${round(duration)} s)`, `${at}.start`);
    if (typeof end !== 'number' || !Number.isFinite(end)) throw new FoleyError('end must be a time in seconds', `${at}.end`);
    const stop = Math.min(end, duration);
    if (stop - start < FOLEY_LIMITS.min_seconds - 1e-6) throw new FoleyError(`A cue is at least ${FOLEY_LIMITS.min_seconds} s long`, `${at}.end`);
    let engine: FoleyEngine;
    if (cue.engine === undefined || cue.engine === null || cue.engine === '') engine = defaultFoleyEngine(start, stop, duration);
    else if ((FOLEY_ENGINE_IDS as readonly unknown[]).includes(cue.engine)) engine = cue.engine as FoleyEngine;
    else throw new FoleyError(`engine must be one of ${FOLEY_ENGINE_IDS.join(', ')}`, `${at}.engine`);
    const info = FOLEY_ENGINES[engine];
    if (stop - start > info.max_seconds + 1e-6) throw new FoleyError(`${info.label} makes at most ${info.max_seconds} s: shorten this cue or split it in two`, `${at}.end`);
    const enabled = cue.enabled === undefined ? true : cue.enabled === true;
    if (enabled && options.installed && !options.installed(engine)) throw new FoleyError(`${info.label} is not installed on this server: pick another engine for this cue`, `${at}.engine`);
    const gainRaw = cue.gain_db ?? FOLEY_LOUDNESS_DB.normal;
    if (typeof gainRaw !== 'number' || !Number.isFinite(gainRaw) || gainRaw < FOLEY_LIMITS.gain_db[0] || gainRaw > FOLEY_LIMITS.gain_db[1]) throw new FoleyError(`gain_db must be a number from ${FOLEY_LIMITS.gain_db[0]} to ${FOLEY_LIMITS.gain_db[1]}`, `${at}.gain_db`);
    if (cue.seed !== undefined && cue.seed !== null && (typeof cue.seed !== 'number' || !Number.isInteger(cue.seed) || cue.seed < 0 || cue.seed > 2 ** 31 - 1)) throw new FoleyError('seed must be a whole number from 0 to 2147483647', `${at}.seed`);
    let id = typeof cue.id === 'string' && /^[a-z0-9]{1,12}$/.test(cue.id) && !seen.has(cue.id) ? cue.id : '';
    if (!id) {
      let n = index + 1;
      while (seen.has(`c${n}`) || input.some((other, j) => j !== index && other && typeof other === 'object' && (other as { id?: unknown }).id === `c${n}`)) n += 1;
      id = `c${n}`;
    }
    seen.add(id);
    out.push({ id, start: round(start), end: round(stop), description, engine, gain_db: round(gainRaw, 1), enabled, redo: cue.redo === true, seed: typeof cue.seed === 'number' ? cue.seed : null });
  });
  if (!out.some((cue) => cue.enabled)) throw new FoleyError('Tick at least one cue', 'cues');
  if (out.filter((cue) => cue.enabled && cue.engine === 'ace').length > 1) throw new FoleyError('One score per clip: untick the other score cues', 'cues');
  return out;
}

function firstJson(text: string): unknown {
  const fenced = /```(?:json)?\s*([\s\S]*?)```/i.exec(text);
  const body = fenced ? (fenced[1] as string) : text;
  const start = body.indexOf('{');
  if (start < 0) return null;
  // The first balanced object (a model may add words after it).
  let depth = 0;
  let inString = false;
  let escaped = false;
  for (let i = start; i < body.length; i += 1) {
    const ch = body[i] as string;
    if (inString) {
      if (escaped) escaped = false;
      else if (ch === '\\') escaped = true;
      else if (ch === '"') inString = false;
      continue;
    }
    if (ch === '"') inString = true;
    else if (ch === '{') depth += 1;
    else if (ch === '}') {
      depth -= 1;
      if (depth === 0) {
        try {
          return JSON.parse(body.slice(start, i + 1));
        } catch {
          return null;
        }
      }
    }
  }
  return null;
}

/**
 * The cue sheet out of a model's answer (`{"saw": "...", "cues": [{"description", "start", "length" | "end",
 * "kind", "loudness"}]}`), forgiving about what models get wrong: times past the end are pulled in, unknown kinds
 * are guessed from the length, extra cues are dropped. Null when there is no usable answer.
 */
export function parseCueSheet(text: string, duration: number, options: { maxCues?: number; score?: boolean } = {}): { saw: string; cues: FoleyCue[] } | null {
  const parsed = firstJson(text);
  if (!parsed || typeof parsed !== 'object') return null;
  const body = parsed as Record<string, unknown>;
  const saw = typeof body.saw === 'string' ? body.saw.replace(/\s+/g, ' ').trim().slice(0, 600) : '';
  const list = Array.isArray(body.cues) ? body.cues : [];
  const max = Math.min(options.maxCues ?? 6, FOLEY_LIMITS.cues);
  const cues: FoleyCue[] = [];
  let scores = 0;
  for (const raw of list) {
    if (cues.length >= max) break;
    if (!raw || typeof raw !== 'object') continue;
    const item = raw as Record<string, unknown>;
    const description = typeof item.description === 'string' ? item.description.replace(/\s+/g, ' ').trim().slice(0, FOLEY_LIMITS.description) : '';
    if (description.length < 2) continue;
    const num = (value: unknown): number | null => (typeof value === 'number' && Number.isFinite(value) ? value : typeof value === 'string' && value.trim() !== '' && Number.isFinite(Number(value)) ? Number(value) : null);
    const kind = typeof item.kind === 'string' ? item.kind.toLowerCase() : '';
    const isScore = kind === 'score' || kind === 'music';
    if (isScore && (options.score === false || scores >= 1)) continue;
    let start = clamp(num(item.start) ?? 0, 0, Math.max(0, duration - FOLEY_LIMITS.min_seconds));
    const length = num(item.length) ?? num(item.seconds) ?? num(item.duration);
    let end = num(item.end) ?? (length !== null ? start + length : kind === 'hit' ? start + 1.5 : duration);
    if (isScore || kind === 'ambience' || kind === 'bed') {
      // Beds and scores run under the whole clip unless the model was specific.
      if (num(item.end) === null && length === null) {
        start = 0;
        end = duration;
      }
    }
    end = clamp(end, start + FOLEY_LIMITS.min_seconds, duration);
    let engine: FoleyEngine = isScore ? 'ace' : kind === 'ambience' || kind === 'bed' ? 'moss' : kind === 'hit' ? 'sa3' : defaultFoleyEngine(start, end, duration);
    if (end - start > FOLEY_ENGINES[engine].max_seconds) {
      if (engine === 'sa3') engine = 'moss';
      end = start + FOLEY_ENGINES[engine].max_seconds;
    }
    const loud = typeof item.loudness === 'string' ? item.loudness.toLowerCase() : typeof item.loud === 'string' ? item.loud.toLowerCase() : item.loud === true ? 'loud' : item.loud === false ? 'soft' : 'normal';
    const loudness: FoleyLoudness = loud === 'soft' || loud === 'quiet' ? 'soft' : loud === 'loud' ? 'loud' : 'normal';
    if (isScore) scores += 1;
    cues.push({
      id: `c${cues.length + 1}`, start: round(start), end: round(end), description, engine,
      gain_db: isScore ? FOLEY_LOUDNESS_DB.soft : FOLEY_LOUDNESS_DB[loudness],
      // Nothing is made until it is ticked: beds and hits start ticked, the optional score does not.
      enabled: !isScore,
    });
  }
  if (!cues.length) return null;
  return { saw, cues };
}

/**
 * About how long making these cues takes, in seconds, with the sound models already loaded: each engine works its
 * cues one after the other, the engines side by side, then the mix. A rough figure for the "about 35 s" label.
 */
export function estimateFoleySeconds(cues: readonly Pick<FoleyCue, 'start' | 'end' | 'engine' | 'enabled'>[], reused: ReadonlySet<number> = new Set()): number {
  const perEngine: Record<FoleyEngine, number> = { moss: 0, sa3: 0, ace: 0 };
  cues.forEach((cue, index) => {
    if (!cue.enabled || reused.has(index)) return;
    const seconds = foleySoundSeconds(cue);
    if (cue.engine === 'moss') perEngine.moss += 10 + seconds * 2.4;
    else if (cue.engine === 'sa3') perEngine.sa3 += 4 + seconds * 0.5;
    else perEngine.ace += 20 + seconds * 0.8;
  });
  const longest = Math.max(perEngine.moss, perEngine.sa3, perEngine.ace);
  return Math.round(longest + 4);
}

/** How many cues will be made (ticked and not reused). */
export function foleySoundCount(cues: readonly Pick<FoleyCue, 'enabled'>[]): number {
  return cues.filter((cue) => cue.enabled).length;
}

/** The foley info of a job object, or null when the clip is not a sounded one. */
export function foleyInfoOf(params: Record<string, unknown> | undefined | null): FoleyInfo | null {
  const raw = params?.['foley'];
  if (!raw || typeof raw !== 'object') return null;
  const value = raw as Partial<FoleyInfo>;
  if (typeof value.source_job_id !== 'string' || !Array.isArray(value.cues)) return null;
  return {
    source_job_id: value.source_job_id,
    from_take: typeof value.from_take === 'string' ? value.from_take : null,
    cues: value.cues,
    master_db: typeof value.master_db === 'number' ? value.master_db : 0,
    original_db: typeof value.original_db === 'number' ? value.original_db : null,
    saw: typeof value.saw === 'string' ? value.saw : null,
  };
}
