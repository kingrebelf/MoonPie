/**
 * The stem mixer's pure parts (music-mixer.tsx): what each Web Audio node is set to for a mix, presets, labels. The
 * numbers are the server's (packages/shared music-mix.ts), so the preview sounds like the rendered take.
 */
import { MIX_PRESETS, audibleStems, dbToGain, panGains } from '@moonpie/shared';
import type { MixEq, MixStemName, MixStemSettings, MusicMix } from '@moonpie/shared';

export interface StemNodeValues {
  /** Linear gain of the stem (0 when muted or another stem is soloed). */
  gain: number;
  low: number;
  mid: number;
  high: number;
  left: number;
  right: number;
}

export function nodeValues(mix: MusicMix, name: MixStemName): StemNodeValues {
  const s = mix.stems[name];
  const audible = audibleStems(mix).includes(name);
  if (!s) return { gain: 0, low: 0, mid: 0, high: 0, left: 1, right: 1 };
  const [left, right] = panGains(s.pan);
  return { gain: audible ? dbToGain(s.gain_db) : 0, low: s.eq.low_db, mid: s.eq.mid_db, high: s.eq.high_db, left, right };
}

export function setStem(mix: MusicMix, name: MixStemName, patch: Partial<Omit<MixStemSettings, 'eq'>> & { eq?: Partial<MixEq> }): MusicMix {
  const current = mix.stems[name];
  if (!current) return mix;
  return { ...mix, stems: { ...mix.stems, [name]: { ...current, ...patch, eq: { ...current.eq, ...(patch.eq ?? {}) } } } };
}

export function applyPreset(mix: MusicMix, name: MixStemName, presetId: string): MusicMix {
  const preset = MIX_PRESETS.find((p) => p.id === presetId);
  return preset ? setStem(mix, name, { eq: { ...preset.eq } }) : mix;
}

/** The preset whose EQ a stem has now, or '' (custom). */
export function presetOf(settings: MixStemSettings | undefined): string {
  if (!settings) return '';
  return MIX_PRESETS.find((p) => p.eq.low_db === settings.eq.low_db && p.eq.mid_db === settings.eq.mid_db && p.eq.high_db === settings.eq.high_db)?.id ?? '';
}

export function formatDb(db: number): string {
  if (db === 0) return '0 dB';
  return `${db > 0 ? '+' : '−'}${Math.abs(db).toFixed(Math.abs(db) < 10 && db % 1 !== 0 ? 1 : 0)} dB`;
}

export function formatPan(pan: number): string {
  if (Math.abs(pan) < 0.005) return 'centre';
  return `${Math.round(Math.abs(pan) * 100)}% ${pan < 0 ? 'left' : 'right'}`;
}

export function formatTime(seconds: number): string {
  const s = Math.max(0, Math.floor(seconds));
  return `${Math.floor(s / 60)}:${String(s % 60).padStart(2, '0')}`;
}

/** Whether two mixes are the same (unsaved changes). */
export function sameMix(a: MusicMix | null, b: MusicMix | null): boolean {
  return JSON.stringify(a) === JSON.stringify(b);
}
