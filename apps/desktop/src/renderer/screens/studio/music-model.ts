/**
 * The pure part of the Studio's Music tab (./music.tsx): the engines shown before the server's list arrives, the
 * style-tag and section helpers, and the request body built from the form (`POST /v1/music`, `MusicRequest`).
 */
import type { MusicDelivery, MusicEngineId, MusicHarmony, MusicVoiceRange, MusicVoiceTone } from '@moonpie/shared';

export const METERS = ['', '4/4', '3/4', '6/8', '2/4'] as const;
export type Meter = (typeof METERS)[number];

/** Shown until the server's engine list arrives (and on a server that predates it). */
export const MUSIC_FALLBACK: Record<MusicEngineId, { label: string; sub: string; commercial: boolean; max: number }> = {
  ace: { label: 'ACE-Step 1.5 XL', sub: 'Up to 10 min · any language', commercial: true, max: 600 },
  levo: { label: 'LeVo 2', sub: 'Best vocals · up to 4:30', commercial: false, max: 270 },
};

/** Add a tag to a comma-separated style line, or take it out when it is there already. */
export function toggleTag(style: string, tag: string): string {
  const parts = style
    .split(',')
    .map((s) => s.trim())
    .filter(Boolean);
  if (parts.some((p) => p.toLowerCase() === tag.toLowerCase())) return parts.filter((p) => p.toLowerCase() !== tag.toLowerCase()).join(', ');
  return [...parts, tag].join(', ');
}

/** Insert `[Section]` on its own line at the caret (or at the end). */
export function insertSection(text: string, at: number | null, name: string): { text: string; caret: number } {
  const pos = at ?? text.length;
  const before = text.slice(0, pos);
  const after = text.slice(pos);
  const lead = before === '' || before.endsWith('\n\n') ? '' : before.endsWith('\n') ? '\n' : '\n\n';
  const tag = `${lead}[${name}]\n`;
  return { text: `${before}${tag}${after}`, caret: before.length + tag.length };
}

/** The request body of the form's state (pure, so the rules are testable). */
export interface MusicFormState {
  engine: MusicEngineId;
  style: string;
  lyrics: string;
  instrumental: boolean;
  vocal: 'auto' | 'female' | 'male';
  /** Singer controls; 'auto' / [] leave them to the model. */
  range: MusicVoiceRange;
  tones: MusicVoiceTone[];
  delivery: MusicDelivery;
  harmony: MusicHarmony;
  /** A cloned voice of the library to sing each finished take again in (null: the model's singer). */
  swap?: { voice: string; similarity: number; pitch: 'auto' | -12 | 0 | 12; quality: 'fast' | 'high' } | null;
  seconds: number | null;
  variations: number;
  quality: 'fast' | 'high';
  weirdness: number;
  influence: number;
  exclude: string;
  bpm: string;
  key: string;
  meter: Meter;
  seed: string;
  stems: boolean;
  /** The server has the vocal separator: an ACE song asks for stems too (the server splits each take). */
  canSplit?: boolean;
  normalize: boolean;
  name: string;
  referenceJobId: string | null;
  referenceAudio: string | null;
}
export function musicBody(f: MusicFormState): Record<string, unknown> {
  return {
    engine: f.engine,
    prompt: f.style.trim(),
    instrumental: f.instrumental,
    variations: f.variations,
    quality: f.quality,
    style_strength: f.influence,
    weirdness: f.weirdness,
    ...(f.instrumental ? {} : { lyrics: f.lyrics, vocal: f.vocal }),
    ...(f.instrumental || f.range === 'auto' ? {} : { voice_range: f.range }),
    ...(f.instrumental || !f.tones.length ? {} : { voice_tone: f.tones.slice(0, 3) }),
    ...(f.instrumental || f.delivery === 'auto' ? {} : { delivery: f.delivery }),
    ...(f.instrumental || f.harmony === 'auto' ? {} : { harmony: f.harmony }),
    ...(f.instrumental || !f.swap?.voice ? {} : { singer_voice: f.swap.voice, voice_similarity: f.swap.similarity, voice_pitch: f.swap.pitch, voice_quality: f.swap.quality }),
    ...(f.seconds === null ? {} : { seconds: f.seconds }),
    ...(f.exclude.trim() ? { negative_prompt: f.exclude.trim() } : {}),
    ...(f.bpm ? { bpm: Number(f.bpm) } : {}),
    ...(f.key ? { key: f.key } : {}),
    ...(f.meter ? { time_signature: f.meter } : {}),
    ...(f.seed ? { seed: Number(f.seed) } : {}),
    ...(f.stems && (f.engine === 'levo' || f.canSplit === true) && !f.instrumental ? { stems: true } : {}),
    ...(f.normalize ? {} : { normalize: false }),
    ...(f.name.trim() ? { name: f.name.trim() } : {}),
    ...(f.referenceJobId ? { reference_job_id: f.referenceJobId } : f.referenceAudio ? { reference_audio: f.referenceAudio } : {}),
  };
}

