/**
 * Interpreter (docs/INTERPRETER.md): a mode of the live avatar. You say a sentence in your language; it is heard
 * (faster-whisper), translated by the pool's language model with Translate's spoken-length prompt, and your avatar
 * says it in the other language, lips moving, in your cloned voice or a built-in one. In conversation mode the other
 * person answers in their language and you read (and hear) it in yours.
 *
 * Everything runs on the avatar's own GPU unit (its voice process and its face), so the language lists below are the
 * ones of the engines that process has: Kokoro (built-in voices, fast) and Chatterbox / Chatterbox Multilingual
 * (cloned voices). CosyVoice 3 is a worker of its own and is not used live.
 */
import { KOKORO_LETTER, KOKORO_VOICE_FOR, languageName } from './translate.js';
import { CHATTERBOX_MTL_LANGUAGES } from './voice.js';

/** Who said the sentence: `me` (speaks `from`), `them` (speaks `to`), or `auto` (the listening model decides). */
export type InterpretSpeaker = 'me' | 'them' | 'auto';
/** `mine`: the cloned voice sample of the avatar's settings (slower); `builtin`: a built-in voice (fast). */
export type InterpretVoice = 'mine' | 'builtin';

/** The `interpret` field of `POST /v1/avatars/turn`. */
export interface InterpretRequest {
  /** The language you speak (code, `en`). */
  from: string;
  /** The language the other person speaks (`es`). */
  to: string;
  /** Default `builtin`. */
  voice?: InterpretVoice;
  /** Default `me`. */
  speaker?: InterpretSpeaker;
  /** Speak each sentence as soon as it is translated (default true); false waits for the whole translation. */
  sentences?: boolean;
  /** Also say the other person's words aloud in your language (default true); false shows captions only. */
  speak_back?: boolean;
}

/** A checked request, every field decided. */
export interface InterpretPlan {
  from: string;
  to: string;
  voice: InterpretVoice;
  speaker: InterpretSpeaker;
  sentences: boolean;
  speak_back: boolean;
}

/** How one sentence is spoken: the fields laid over the avatar's own speech settings. */
export interface InterpretSpeech {
  engine: 'kokoro' | 'chatterbox' | 'chatterbox_mtl';
  /** Kokoro voice id (Kokoro only). */
  voice?: string;
  /** Chatterbox Multilingual: the language of the text. */
  language_id?: string;
  /** The cloned sample is used (`mine`). */
  cloned: boolean;
  /** Words for the page: "your cloned voice · Chatterbox Multilingual". */
  label: string;
}

/** Languages a built-in voice can speak: Kokoro's, then Chatterbox Multilingual's default voice. */
export const INTERPRET_BUILTIN_LANGUAGES: readonly string[] = [...new Set([...Object.keys(KOKORO_LETTER), ...Object.keys(CHATTERBOX_MTL_LANGUAGES)])].sort();
/** Languages a cloned voice can speak (Chatterbox for English, Chatterbox Multilingual for the rest). */
export const INTERPRET_CLONE_LANGUAGES: readonly string[] = Object.keys(CHATTERBOX_MTL_LANGUAGES).sort();
/** Every language the Interpreter offers on either side. */
export const INTERPRET_LANGUAGES: readonly string[] = INTERPRET_BUILTIN_LANGUAGES;

export class InterpretError extends Error {
  constructor(message: string, readonly param: string) {
    super(message);
  }
}

const CODE = /^[a-z]{2,3}$/;

/** Check the `interpret` field of a turn. Null when the turn is an ordinary conversation. Throws `InterpretError`. */
export function checkInterpret(raw: unknown): InterpretPlan | null {
  if (raw === undefined || raw === null) return null;
  if (typeof raw !== 'object' || Array.isArray(raw)) throw new InterpretError('interpret must be an object: {from, to, voice, speaker}', 'interpret');
  const r = raw as Record<string, unknown>;
  const lang = (key: 'from' | 'to'): string => {
    const value = typeof r[key] === 'string' ? (r[key] as string).trim().toLowerCase() : '';
    if (!CODE.test(value) || !INTERPRET_LANGUAGES.includes(value)) throw new InterpretError(`interpret.${key} must be one of ${INTERPRET_LANGUAGES.join(', ')}`, `interpret.${key}`);
    return value;
  };
  const from = lang('from');
  const to = lang('to');
  if (from === to) throw new InterpretError('interpret.from and interpret.to must be two different languages', 'interpret.to');
  const voice = r.voice ?? 'builtin';
  if (voice !== 'mine' && voice !== 'builtin') throw new InterpretError('interpret.voice must be mine or builtin', 'interpret.voice');
  const speaker = r.speaker ?? 'me';
  if (speaker !== 'me' && speaker !== 'them' && speaker !== 'auto') throw new InterpretError('interpret.speaker must be me, them or auto', 'interpret.speaker');
  for (const key of ['sentences', 'speak_back'] as const) if (r[key] !== undefined && typeof r[key] !== 'boolean') throw new InterpretError(`interpret.${key} must be true or false`, `interpret.${key}`);
  if (voice === 'mine' && !INTERPRET_CLONE_LANGUAGES.includes(to)) throw new InterpretError(`A cloned voice cannot speak ${languageName(to)}; use a built-in voice`, 'interpret.voice');
  return { from, to, voice, speaker, sentences: r.sentences !== false, speak_back: r.speak_back !== false };
}

/**
 * Which way a heard sentence goes. `me` and `them` are taken at their word; `auto` follows the language the listening
 * model detected: the other person's language means `them`, anything else means `me`.
 */
export function interpretDirection(plan: Pick<InterpretPlan, 'from' | 'to' | 'speaker'>, detected: string | null | undefined): 'me' | 'them' {
  if (plan.speaker !== 'auto') return plan.speaker;
  const code = (detected ?? '').trim().toLowerCase().slice(0, 3).replace(/[^a-z]/g, '');
  return code === plan.to ? 'them' : 'me';
}

/** A Kokoro voice of `language` of the same gender as `like` (a Kokoro voice id, `af_heart`), or null. */
export function kokoroVoiceFor(language: string, like: string): string | null {
  const letter = KOKORO_LETTER[language];
  if (!letter) return null;
  if (like[0] === letter && /^[a-z][fm]_/.test(like)) return like;
  const pair = KOKORO_VOICE_FOR[letter];
  if (!pair) return null;
  return like[1] === 'm' ? pair.m : pair.f;
}

/**
 * How a sentence in `language` is spoken. `voice` `mine` needs `hasSample` (a cloned sample chosen in the avatar's
 * voice settings); `kokoroVoice` is the avatar's own built-in voice, kept when it already speaks the language.
 * Null: nothing on the avatar unit speaks it that way.
 */
export function interpretSpeech(language: string, voice: InterpretVoice, hasSample: boolean, kokoroVoice = 'af_heart'): InterpretSpeech | null {
  if (voice === 'mine') {
    if (!hasSample || !INTERPRET_CLONE_LANGUAGES.includes(language)) return null;
    if (language === 'en') return { engine: 'chatterbox', cloned: true, label: 'your cloned voice · Chatterbox' };
    return { engine: 'chatterbox_mtl', language_id: language, cloned: true, label: 'your cloned voice · Chatterbox Multilingual' };
  }
  const kokoro = kokoroVoiceFor(language, kokoroVoice);
  if (kokoro) return { engine: 'kokoro', voice: kokoro, cloned: false, label: `built-in voice · Kokoro ${kokoro}` };
  if (language in CHATTERBOX_MTL_LANGUAGES) return { engine: 'chatterbox_mtl', language_id: language, cloned: false, label: 'built-in voice · Chatterbox Multilingual' };
  return null;
}

/** `GET /v1/avatars/interpret`: what the Interpreter can do on this server. */
export interface InterpretOptions {
  languages: { code: string; name: string; builtin: boolean; clone: boolean; fast: boolean }[];
  /** Measured or estimated seconds per stage, for "where the seconds go" before the first sentence. */
  estimate: { listen: number; translate: number; speak_mine: number; speak_builtin: number; lips: number };
}

export function interpretOptions(): InterpretOptions {
  return {
    languages: INTERPRET_LANGUAGES.map((code) => ({ code, name: languageName(code), builtin: true, clone: INTERPRET_CLONE_LANGUAGES.includes(code), fast: code in KOKORO_LETTER })).sort((a, b) => a.name.localeCompare(b.name)),
    // docs/INTERPRETER.md: speech and lips measured on this hardware; listen and translate are estimates.
    estimate: { listen: 0.6, translate: 0.9, speak_mine: 3.0, speak_builtin: 0.2, lips: 0.16 },
  };
}

/** Seconds each stage took, from a turn's `done` timings (cumulative seconds since the request). */
export function interpretStages(t: Partial<Record<'heard' | 'asked' | 'thought' | 'voiced' | 'seen' | 'done', number>> | null | undefined): { listen: number | null; translate: number | null; speak: number | null; lips: number | null; total: number | null } {
  const n = (key: 'heard' | 'asked' | 'thought' | 'voiced' | 'seen' | 'done'): number | null => (t && typeof t[key] === 'number' ? (t[key] as number) : null);
  const round = (value: number | null): number | null => (value === null ? null : Math.max(0, Math.round(value * 100) / 100));
  const heard = n('heard');
  const thought = n('thought');
  const voiced = n('voiced');
  const seen = n('seen');
  return {
    listen: round(heard),
    translate: round(thought === null ? null : thought - (heard ?? 0)),
    speak: round(voiced === null || thought === null ? null : voiced - thought),
    lips: round(seen === null || voiced === null ? null : seen - voiced),
    total: round(seen ?? voiced),
  };
}
