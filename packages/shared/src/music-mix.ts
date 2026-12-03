/**
 * The stem mixer of a song (`/v1/music/{id}/mix`): per stem a level, mute and solo, a balance and a 3-band EQ, a master
 * level, and a limiter. The browser previews the same settings with Web Audio and the server renders them with
 * ffmpeg into a new take, so both sides use the numbers below (docs/MUSIC-MIXER.md).
 */

/** Stem files a song may have, in mixer order. */
export const MIX_STEM_NAMES = ['vocals', 'instrumental', 'drums', 'bass', 'other', 'piano', 'guitar'] as const;
export type MixStemName = (typeof MIX_STEM_NAMES)[number];

export const MIX_STEM_LABELS: Record<MixStemName, string> = { vocals: 'Vocals', instrumental: 'Backing', drums: 'Drums', bass: 'Bass', other: 'Other', piano: 'Piano', guitar: 'Guitar' };

/** The three EQ bands: a low shelf, a bell in the middle, a high shelf (the same in Web Audio and ffmpeg). */
export const MIX_BANDS = {
  low: { type: 'lowshelf', frequency: 200 },
  mid: { type: 'peaking', frequency: 1500, q: 0.9 },
  high: { type: 'highshelf', frequency: 6000 },
} as const;

export const MIX_LIMITS = { gain_db: [-30, 12], eq_db: [-12, 12], pan: [-1, 1], master_db: [-24, 6] } as const;

export interface MixEq {
  low_db: number;
  mid_db: number;
  high_db: number;
}

export interface MixStemSettings {
  gain_db: number;
  mute: boolean;
  solo: boolean;
  /** Balance: -1 left only, 0 centre, 1 right only (the other side is turned down, never panned across). */
  pan: number;
  eq: MixEq;
}

export interface MusicMix {
  stems: Partial<Record<MixStemName, MixStemSettings>>;
  master_db: number;
  /** A gentle limiter on the master (ceiling -1 dBFS), on by default. */
  limiter: boolean;
}

export interface MixPreset {
  id: string;
  label: string;
  description: string;
  eq: MixEq;
}

/** EQ starting points, mostly for vocals. Applying one sets the three bands (they stay editable). */
export const MIX_PRESETS: MixPreset[] = [
  { id: 'flat', label: 'Flat', description: 'No EQ', eq: { low_db: 0, mid_db: 0, high_db: 0 } },
  { id: 'presence', label: 'Vocal presence', description: 'Brings a voice forward: more middle, a little more top', eq: { low_db: -1, mid_db: 3, high_db: 1.5 } },
  { id: 'demud', label: 'De-mud', description: 'Less boom and boxiness in the lows', eq: { low_db: -4, mid_db: -1, high_db: 0 } },
  { id: 'air', label: 'Air', description: 'Opens up the top: breath and shine', eq: { low_db: 0, mid_db: 0, high_db: 4 } },
  { id: 'warm', label: 'Warm', description: 'Rounder and softer: more low, less top', eq: { low_db: 2, mid_db: 0, high_db: -2 } },
];

export const FLAT_EQ: MixEq = { low_db: 0, mid_db: 0, high_db: 0 };

export function defaultStem(): MixStemSettings {
  return { gain_db: 0, mute: false, solo: false, pan: 0, eq: { ...FLAT_EQ } };
}

export function defaultMix(stems: readonly MixStemName[]): MusicMix {
  return { stems: Object.fromEntries(stems.map((name) => [name, defaultStem()])), master_db: 0, limiter: true };
}

/** Left and right gains of a balance (-1..1): the far side is turned down linearly, the near side stays at 1. */
export function panGains(pan: number): [number, number] {
  const p = Math.max(-1, Math.min(1, pan));
  return p >= 0 ? [1 - p, 1] : [1, 1 + p];
}

/** Which stems sound: muted ones never; when any stem is soloed, only the soloed ones. */
export function audibleStems(mix: MusicMix): MixStemName[] {
  const entries = Object.entries(mix.stems) as [MixStemName, MixStemSettings][];
  const solo = entries.some(([, s]) => s.solo && !s.mute);
  return entries.filter(([, s]) => !s.mute && (!solo || s.solo)).map(([name]) => name);
}

export function dbToGain(db: number): number {
  return 10 ** (db / 20);
}

/** Whether a mix changes nothing (every stem at 0 dB, centred, flat, none muted or soloed, master 0 dB). */
export function isNeutralMix(mix: MusicMix): boolean {
  return mix.master_db === 0 && Object.values(mix.stems).every((s) => !!s && s.gain_db === 0 && s.pan === 0 && !s.mute && !s.solo && s.eq.low_db === 0 && s.eq.mid_db === 0 && s.eq.high_db === 0);
}

export class MixError extends Error {
  constructor(message: string, readonly param: string) {
    super(message);
  }
}

function num(value: unknown, field: string, [min, max]: readonly [number, number], fallback: number): number {
  if (value === undefined || value === null) return fallback;
  if (typeof value !== 'number' || !Number.isFinite(value) || value < min || value > max) throw new MixError(`${field} must be a number from ${min} to ${max}`, field);
  return Math.round(value * 100) / 100;
}

function bool(value: unknown, field: string, fallback: boolean): boolean {
  if (value === undefined || value === null) return fallback;
  if (typeof value !== 'boolean') throw new MixError(`${field} must be true or false`, field);
  return value;
}

/**
 * Validate a mix for a song whose stems are `available`: unknown stems and out-of-range values are refused (the error
 * names the field); stems the request leaves out keep their defaults.
 */
export function cleanMusicMix(input: unknown, available: readonly MixStemName[]): MusicMix {
  if (input === null || typeof input !== 'object' || Array.isArray(input)) throw new MixError('mix must be an object: {stems, master_db, limiter}', 'mix');
  const body = input as Record<string, unknown>;
  const stemsIn = body.stems ?? {};
  if (stemsIn === null || typeof stemsIn !== 'object' || Array.isArray(stemsIn)) throw new MixError('mix.stems must be an object of stem name -> settings', 'mix.stems');
  const out = defaultMix(available);
  for (const [name, raw] of Object.entries(stemsIn as Record<string, unknown>)) {
    if (!(available as readonly string[]).includes(name)) throw new MixError(`mix.stems.${name}: this song has no ${name} stem (it has ${available.join(', ') || 'none'})`, `mix.stems.${name}`);
    if (raw === null || typeof raw !== 'object' || Array.isArray(raw)) throw new MixError(`mix.stems.${name} must be an object`, `mix.stems.${name}`);
    const s = raw as Record<string, unknown>;
    const eq = (s.eq ?? {}) as Record<string, unknown>;
    if (eq === null || typeof eq !== 'object' || Array.isArray(eq)) throw new MixError(`mix.stems.${name}.eq must be an object`, `mix.stems.${name}.eq`);
    const at = `mix.stems.${name}`;
    out.stems[name as MixStemName] = {
      gain_db: num(s.gain_db, `${at}.gain_db`, MIX_LIMITS.gain_db, 0),
      mute: bool(s.mute, `${at}.mute`, false),
      solo: bool(s.solo, `${at}.solo`, false),
      pan: num(s.pan, `${at}.pan`, MIX_LIMITS.pan, 0),
      eq: {
        low_db: num(eq.low_db, `${at}.eq.low_db`, MIX_LIMITS.eq_db, 0),
        mid_db: num(eq.mid_db, `${at}.eq.mid_db`, MIX_LIMITS.eq_db, 0),
        high_db: num(eq.high_db, `${at}.eq.high_db`, MIX_LIMITS.eq_db, 0),
      },
    };
  }
  out.master_db = num(body.master_db, 'mix.master_db', MIX_LIMITS.master_db, 0);
  out.limiter = bool(body.limiter, 'mix.limiter', true);
  return out;
}

/** `GET /v1/music/{id}/mix`. */
export interface MusicMixView {
  job_id: string;
  /** The song whose stems are mixed (a mix of a mix goes back to the original's stems). */
  source_job_id: string;
  stems: { name: MixStemName; label: string; url: string }[];
  /** The original song, for A/B. */
  original_url: string;
  /** The saved settings (defaults when none are saved). */
  mix: MusicMix;
  saved: boolean;
  /** Takes rendered from this song's stems, newest first. */
  renders: { job_id: string; state: string; created_at: number }[];
  presets: MixPreset[];
  bands: typeof MIX_BANDS;
  limits: typeof MIX_LIMITS;
  /** Why the song cannot be mixed yet (no stems: split it first), or null. */
  needs: string | null;
}
