/**
 * The Voice tab's library as plain functions (unit-tested in test/studio-voice-library.test.ts): blending 2 or 3
 * Kokoro voices, editing a library voice, and the facts its details dialog shows. Ported from the web studio
 * (@moonpie/ui/studio voice-model, the web BlendDialog.tsx, EditVoiceDialog.tsx); the requests go through main
 * (`studio.voiceBlend`, `studio.voiceUpdate`, `studio.voice`).
 */
import { VOICE_ENGINES } from '@moonpie/shared';
import type { BuiltinVoice, VoiceLibraryEntry, VoiceMixPart } from '@moonpie/shared';
import type { VoiceBlendInput, VoiceUpdateInput } from '../../../shared/media';

/** The server keeps at most 8 tags per voice. */
export const MAX_TAGS = 8;
export const MAX_NAME = 60;
export const MAX_DESCRIPTION = 280;

/** "warm, Narration, warm" → ['warm', 'Narration'] (no duplicates, at most 8). */
export function parseVoiceTags(text: string): string[] {
  return [...new Set(text.split(',').map((t) => t.trim().slice(0, 40)).filter(Boolean))].slice(0, MAX_TAGS);
}

/* ---------------------------------------------------------------- blending */

/** Weights as shares that add up to 1 (rounded to 2 decimals; the last part takes the rounding). */
export function normaliseMix(parts: readonly VoiceMixPart[]): VoiceMixPart[] {
  const kept = parts.filter((p) => p.voice && p.weight > 0);
  const total = kept.reduce((s, p) => s + p.weight, 0);
  if (!kept.length || total <= 0) return [];
  const out = kept.map((p) => ({ voice: p.voice, weight: Math.round((p.weight / total) * 100) / 100 }));
  const drift = Math.round((1 - out.reduce((s, p) => s + p.weight, 0)) * 100) / 100;
  const last = out[out.length - 1];
  if (last) last.weight = Math.round((last.weight + drift) * 100) / 100;
  return out;
}

/** What is wrong with a blend before it is sent, in plain words; null when it is fine. */
export function validateBlend(name: string, parts: readonly VoiceMixPart[]): string | null {
  if (!name.trim()) return 'Give the blend a name.';
  if (name.trim().length > MAX_NAME) return `Keep the name under ${MAX_NAME} characters.`;
  const voices = parts.filter((p) => p.voice).map((p) => p.voice);
  if (voices.length < 2) return 'Pick at least two voices.';
  if (voices.length > 3) return 'Blend at most three voices.';
  if (new Set(voices).size !== voices.length) return 'Pick different voices.';
  if (parts.some((p) => !(p.weight > 0))) return 'Every voice needs some weight.';
  return null;
}

/** Built-in voices a blend can use: Kokoro's own (OpenAI aliases left out). */
export function blendableVoices(builtins: readonly BuiltinVoice[]): BuiltinVoice[] {
  return builtins.filter((v) => !v.alias_of && (v.engine === undefined || v.engine === 'kokoro') && /^[a-z]{2}_[a-z0-9_]{1,40}$/.test(v.id));
}

/** The mix a new blend starts with: a female and a male voice at half each (or the editing blend's own mix). */
export function startingMix(own: readonly BuiltinVoice[], editing?: Pick<VoiceLibraryEntry, 'mix'> | null): VoiceMixPart[] {
  if (editing?.mix?.length) return editing.mix.map((m) => ({ ...m }));
  const first = own[0]?.id ?? 'af_heart';
  const second = own.find((v) => v.id !== first && v.id[1] === 'm')?.id ?? own.find((v) => v.id !== first)?.id ?? 'am_michael';
  return [
    { voice: first, weight: 0.5 },
    { voice: second, weight: 0.5 },
  ];
}

/** A voice for the third slot: the first one not in the mix yet. */
export function nextBlendVoice(own: readonly BuiltinVoice[], parts: readonly VoiceMixPart[]): string {
  const used = new Set(parts.map((p) => p.voice));
  return own.find((v) => !used.has(v.id))?.id ?? 'bf_emma';
}

export interface BlendDraft {
  name: string;
  description: string;
  tags: string;
  /** Kokoro accent letter, or '' for the first voice's own. */
  language: string;
  parts: VoiceMixPart[];
}

/** `studio.voiceBlend` for a new blend. */
export function blendRequest(d: BlendDraft): VoiceBlendInput {
  return {
    name: d.name.trim(),
    ...(d.description.trim() ? { description: d.description.trim() } : {}),
    tags: parseVoiceTags(d.tags),
    mix: normaliseMix(d.parts),
    language: d.language,
  };
}

/* ---------------------------------------------------------------- editing */

export interface EditDraft {
  name: string;
  description: string;
  language: string;
  tags: string;
}

export function editDraftOf(entry: Pick<VoiceLibraryEntry, 'name' | 'description' | 'language' | 'tags'>): EditDraft {
  return { name: entry.name, description: entry.description ?? '', language: entry.language ?? '', tags: (entry.tags ?? []).join(', ') };
}

export function validateEdit(d: Pick<EditDraft, 'name' | 'description'>): string | null {
  if (!d.name.trim()) return 'Give the voice a name.';
  if (d.name.trim().length > MAX_NAME) return `Keep the name under ${MAX_NAME} characters.`;
  if (d.description.length > MAX_DESCRIPTION) return `Keep the description under ${MAX_DESCRIPTION} characters.`;
  return null;
}

const sameTags = (a: readonly string[], b: readonly string[]) => a.length === b.length && a.every((t, i) => t.toLowerCase() === b[i]?.toLowerCase());
/** Same voices and shares, both rounded the same way (the server keeps 3 decimals, `normaliseMix` 2: 0.333 × 3 is 0.33/0.33/0.34). */
const sameMix = (mix: readonly VoiceMixPart[], saved: readonly VoiceMixPart[] = []) => {
  const b = normaliseMix(saved);
  return mix.length === b.length && mix.every((p, i) => p.voice === b[i]?.voice && Math.abs(p.weight - (b[i]?.weight ?? 0)) < 0.006);
};

/**
 * `studio.voiceUpdate` with only what changed (a blend's mix too), or null when nothing did. A blend's language is a
 * Kokoro letter; a clone's is free text.
 */
export function updateRequest(entry: VoiceLibraryEntry, d: EditDraft, parts?: readonly VoiceMixPart[]): VoiceUpdateInput | null {
  const out: VoiceUpdateInput = { id: entry.id };
  const name = d.name.trim();
  const description = d.description.trim();
  const language = d.language.trim();
  const tags = parseVoiceTags(d.tags);
  if (name !== entry.name) out.name = name;
  if (description !== (entry.description ?? '')) out.description = description;
  if (language !== (entry.language ?? '')) out.language = language;
  if (!sameTags(tags, entry.tags ?? [])) out.tags = tags;
  if (entry.type === 'blend' && parts) {
    const mix = normaliseMix(parts);
    if (!sameMix(mix, entry.mix)) out.mix = mix;
  }
  return Object.keys(out).length > 1 ? out : null;
}

/** Whether this desktop offers to edit or delete the voice: the caller's own, or (for an admin) somebody else's. */
export function canChange(entry: Pick<VoiceLibraryEntry, 'owner'>): boolean {
  return entry.owner === 'you' || entry.owner === 'other';
}

/* ---------------------------------------------------------------- details */

export type FactIcon = 'type' | 'engine' | 'owner' | 'consent' | 'source' | 'language' | 'length' | 'created' | 'updated';

export interface VoiceFact {
  icon: FactIcon;
  label: string;
  value: string;
  /** ok = green, warn = amber, neutral. */
  tone?: 'ok' | 'warn' | 'neutral';
}

export function ownerText(owner: VoiceLibraryEntry['owner']): string {
  return owner === 'you' ? 'You' : owner === 'shared' ? 'Shared with everyone on this server' : 'Another user (you see it as an admin)';
}

export function engineLabel(engine: string): string {
  return VOICE_ENGINES.find((e) => e.id === engine)?.label ?? engine;
}

const SOURCE_TEXT: Record<NonNullable<VoiceLibraryEntry['source']>, string> = {
  upload: 'An uploaded recording',
  recording: 'Recorded with the microphone',
  call: 'What was said to the avatar on a call',
  job: 'A stretch of a finished speech or sound',
  legacy: 'Imported from an older version',
};

/** "28 Nov 2026, 14:05" from seconds since 1970 (local time), or '' when unknown. */
export function whenText(seconds: number | null | undefined, locale?: string): string {
  if (!seconds || !Number.isFinite(seconds)) return '';
  return new Date(seconds * 1000).toLocaleString(locale ?? 'en-GB', { day: 'numeric', month: 'short', year: 'numeric', hour: '2-digit', minute: '2-digit' });
}

export function consentFact(entry: Pick<VoiceLibraryEntry, 'type' | 'consent'>, locale?: string): VoiceFact {
  if (entry.type === 'blend') return { icon: 'consent', label: 'Consent', value: 'Not needed: a blend mixes built-in voices', tone: 'neutral' };
  const c = entry.consent;
  if (c?.given) {
    const when = whenText(c.at, locale);
    return { icon: 'consent', label: 'Consent', value: `Confirmed${when ? ` on ${when}` : ''}${c.by ? ` by ${c.by}` : ''}`, tone: 'ok' };
  }
  return { icon: 'consent', label: 'Consent', value: 'Not recorded: the voice was made before consent was asked for', tone: 'warn' };
}

/** The rows of the details dialog, in order, leaving out what is unknown. `languages` maps Kokoro letters to names. */
export function voiceFacts(entry: VoiceLibraryEntry, languages: Record<string, string> = {}, locale?: string): VoiceFact[] {
  const facts: VoiceFact[] = [
    { icon: 'type', label: 'Kind', value: entry.type === 'clone' ? 'Cloned voice' : 'Blend of built-in voices' },
    { icon: 'engine', label: 'Engine', value: entry.type === 'blend' ? `${engineLabel(entry.engine)} (blends always speak with Kokoro)` : `${engineLabel(entry.engine)} by default` },
    { icon: 'owner', label: 'Owner', value: ownerText(entry.owner) },
    consentFact(entry, locale),
  ];
  if (entry.source) facts.push({ icon: 'source', label: 'Made from', value: SOURCE_TEXT[entry.source] ?? entry.source });
  const lang = entry.type === 'blend' ? (entry.language ? (languages[entry.language] ?? entry.language) : "The first voice's own") : entry.language;
  if (lang) facts.push({ icon: 'language', label: entry.type === 'blend' ? 'Accent' : 'Language', value: lang });
  if (entry.type === 'clone' && entry.seconds) facts.push({ icon: 'length', label: 'Clean speech kept', value: `${entry.seconds.toFixed(1)} s` });
  const created = whenText(entry.created_at, locale);
  if (created) facts.push({ icon: 'created', label: 'Made', value: created });
  const updated = whenText(entry.updated_at, locale);
  if (updated && entry.updated_at !== entry.created_at) facts.push({ icon: 'updated', label: 'Last changed', value: updated });
  return facts;
}

/** A blend's parts with a readable name and a whole-number percentage, for the share bars. */
export function mixRows(mix: readonly VoiceMixPart[] | undefined, builtins: readonly BuiltinVoice[]): { voice: string; label: string; percent: number }[] {
  return (mix ?? []).map((p) => {
    const b = builtins.find((v) => v.id === p.voice);
    return { voice: p.voice, label: b?.name ?? p.voice, percent: Math.round(p.weight * 100) };
  });
}

/** The library sorted for the list: the caller's own first, then by name. */
export function sortLibrary(library: readonly VoiceLibraryEntry[]): VoiceLibraryEntry[] {
  const rank = (e: VoiceLibraryEntry) => (e.owner === 'you' ? 0 : e.owner === 'other' ? 1 : 2);
  return [...library].sort((a, b) => rank(a) - rank(b) || a.name.localeCompare(b.name));
}
