/**
 * Cast (docs/CAST.md): a character made once (a look, a voice, a short bio) and used in every studio. A character is
 * a thin record that points at things that already exist: finished picture jobs, a voice of the voice library with
 * its engine and usual mood. The Cast picker only fills in fields the studios already have.
 */

/** The pictures of a character sheet, in the order they are drawn. The first is the reference for the others. */
export const CAST_SLOTS = ['portrait', 'side', 'back', 'full'] as const;
export type CastSlot = (typeof CAST_SLOTS)[number];

export const CAST_SLOT_LABELS: Record<CastSlot, string> = { portrait: 'Portrait', side: 'Side', back: 'Back', full: 'Full body' };

/** What each picture of the sheet asks the image model for, after the character's own look and style. */
export const CAST_SLOT_PROMPTS: Record<CastSlot, string> = {
  portrait: 'Character portrait, head and shoulders, facing the camera, neutral expression, plain light background, soft even light.',
  side: 'The same character seen from the side, profile view, head and shoulders, plain light background, soft even light.',
  back: 'The same character seen from behind, back view, full body, standing, plain light background, soft even light.',
  full: 'The same character, full body, standing, facing the camera, relaxed pose, plain light background, soft even light.',
};

export const CAST_LIMITS = { name: 60, description: 600, bio: 1200, look: 1200, style: 200, trait: 40, traits: 8, line: 300 } as const;

/** The voice a character speaks with: a voice of `GET /v1/audio/voices` plus its usual engine, mood and pace. */
export interface CastVoice {
  /** A built-in voice name (`bm_george`), or a clone / blend id of the voice library. */
  voice: string;
  /** `auto` or absent: the engine the voice picks by itself. */
  engine?: string | null;
  /** The usual mood: an emotion preset of the Voice studio (`calm`, `excited`...). */
  preset?: string | null;
  speed?: number | null;
}

export interface CastVoiceView extends CastVoice {
  name: string | null;
  type: 'builtin' | 'clone' | 'blend' | null;
  /** False when the caller cannot speak with it (a shared character whose cloned voice belongs to somebody else). */
  usable: boolean;
  reason: string | null;
}

export interface CastPictureView {
  slot: CastSlot;
  /** The picture job. Null for a caller who may see the character but not the job behind it. */
  job_id: string | null;
  /** `drawing`: a picture is being made for this slot (the old one, if any, is still shown). */
  state: 'ready' | 'drawing' | 'failed' | 'empty';
  /** The picture through the cast routes (works for shared characters too). Null until one is ready. */
  url: string | null;
  error: string | null;
}

export interface CastCharacter {
  id: string;
  object: 'cast.character';
  name: string;
  /** The sentence the user wrote ("a grumpy tin robot who runs a bakery on the moon"). */
  description: string;
  /** A short bio: who they are, how they talk. */
  bio: string;
  traits: string[];
  /** How they look, in words: the core of every picture prompt. */
  look: string;
  /** The picture style ("gouache storybook", "3D render"). */
  style: string;
  /** A line they would say: the audition text. */
  line: string;
  voice: CastVoiceView | null;
  pictures: CastPictureView[];
  /** This is a real person (or a cloned voice): the owner confirmed the right to use the likeness. */
  real_person: boolean;
  consent: { given: boolean; at: number; by: string | null } | null;
  /** Everyone on this server may use the character (they cannot change it). */
  shared: boolean;
  owner: 'you' | 'shared' | 'other';
  created_at: number;
  updated_at: number;
}

export interface CastDraft {
  name: string;
  bio: string;
  traits: string[];
  look: string;
  style: string;
  line: string;
  voice: CastVoice | null;
  /** `model`: written by the language model; `plain`: made from the sentence without one. */
  source: 'model' | 'plain';
  note: string | null;
}

export interface CastCreateRequest {
  name: string;
  description?: string;
  bio?: string;
  traits?: string[];
  look?: string;
  style?: string;
  line?: string;
  voice?: CastVoice | null;
  real_person?: boolean;
  consent?: boolean;
  shared?: boolean;
  /** Start drawing: `sheet` the portrait and then the other views, `portrait` only the portrait. */
  draw?: 'sheet' | 'portrait' | false;
}

export type CastUpdateRequest = Partial<Omit<CastCreateRequest, 'draw'>> & {
  /** Use a finished image of your library for a slot (or null to clear it). */
  pictures?: Partial<Record<CastSlot, string | null>>;
};

export interface CastList {
  object: 'list';
  data: CastCharacter[];
  limit: number;
}

/** Clean a list of traits: trimmed, no doubles, at most eight of at most 40 characters. */
export function cleanTraits(raw: unknown): string[] {
  if (!Array.isArray(raw)) return [];
  const out: string[] = [];
  for (const entry of raw) {
    if (typeof entry !== 'string') continue;
    const trait = entry.replace(/\s+/g, ' ').trim().slice(0, CAST_LIMITS.trait);
    if (trait && !out.some((kept) => kept.toLowerCase() === trait.toLowerCase())) out.push(trait);
    if (out.length >= CAST_LIMITS.traits) break;
  }
  return out;
}

/** The picture prompt of one slot of a character sheet. */
export function castPicturePrompt(character: { name: string; look: string; description: string; style: string }, slot: CastSlot): string {
  const subject = (character.look || character.description || character.name).trim().replace(/[.\s]+$/, '');
  const style = character.style.trim().replace(/[.\s]+$/, '');
  return `${subject}. ${style ? `${style}. ` : ''}${CAST_SLOT_PROMPTS[slot]}`.slice(0, 4000);
}

/** A name from a describing sentence when no model wrote one: the words before the first comma, or the first three. */
export function castNameFrom(description: string): string {
  const text = description.replace(/\s+/g, ' ').trim();
  const head = (text.split(/[,.;:(\n]/)[0] ?? '').trim();
  const words = head.split(' ').filter(Boolean);
  const starts = words.length && /^(a|an|the)$/i.test(words[0] as string) ? words.slice(1) : words;
  const name = (words.length <= 4 && !/^(a|an|the)$/i.test(words[0] ?? '') ? words : starts.slice(0, 3)).join(' ');
  const cleaned = name.replace(/["“”]/g, '').slice(0, CAST_LIMITS.name).trim();
  return cleaned ? cleaned.charAt(0).toUpperCase() + cleaned.slice(1) : 'New character';
}

/** A character drafted without a language model: the sentence itself becomes the look and the bio. */
export function plainCastDraft(description: string, style = ''): CastDraft {
  const text = description.replace(/\s+/g, ' ').trim();
  const female = /\b(she|her|woman|girl|queen|mother|aunt|grandma|grandmother|lady|witch|princess|sister|daughter)\b/i.test(text);
  const male = /\b(he|his|him|man|boy|king|father|uncle|grandpa|grandad|grandfather|captain|wizard|prince|brother|son)\b/i.test(text);
  return {
    name: castNameFrom(text),
    bio: text.slice(0, CAST_LIMITS.bio),
    traits: [],
    look: text.slice(0, CAST_LIMITS.look),
    style: style.slice(0, CAST_LIMITS.style),
    line: '',
    voice: { voice: female && !male ? 'af_heart' : male ? 'bm_george' : 'af_heart' },
    source: 'plain',
    note: null,
  };
}
