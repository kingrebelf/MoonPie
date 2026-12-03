/**
 * Interpreter mode of the live avatar (docs/INTERPRETER.md): what the page remembers, and what it adds to a turn.
 * Pure, so the tests drive it with plain values.
 */
import { INTERPRET_CLONE_LANGUAGES, INTERPRET_LANGUAGES, interpretStages, languageName } from '@moonpie/shared';
import type { InterpretOptions, InterpretRequest } from '@moonpie/shared';

export interface InterpreterPrefs {
  on: boolean;
  /** The language you speak, and the one the other person speaks. */
  from: string;
  to: string;
  voice: 'mine' | 'builtin';
  /** Two people take turns on this microphone. */
  conversation: boolean;
  /** Speak each sentence as soon as it is translated. */
  sentences: boolean;
  /** Say the other person's words aloud in your language (else captions only). */
  speak_back: boolean;
}

export const INTERPRETER_DEFAULTS: InterpreterPrefs = { on: false, from: 'en', to: 'es', voice: 'builtin', conversation: false, sentences: true, speak_back: true };

/** Stored preferences made whole and valid (an unknown language falls back; the two sides always differ). */
export function cleanPrefs(raw: unknown): InterpreterPrefs {
  const r = raw && typeof raw === 'object' ? (raw as Record<string, unknown>) : {};
  const lang = (value: unknown, fallback: string): string => (typeof value === 'string' && INTERPRET_LANGUAGES.includes(value) ? value : fallback);
  const from = lang(r['from'], INTERPRETER_DEFAULTS.from);
  let to = lang(r['to'], INTERPRETER_DEFAULTS.to);
  if (to === from) to = from === 'es' ? 'en' : 'es';
  return {
    on: r['on'] === true,
    from,
    to,
    voice: r['voice'] === 'mine' ? 'mine' : 'builtin',
    conversation: r['conversation'] === true,
    sentences: r['sentences'] !== false,
    speak_back: r['speak_back'] !== false,
  };
}

/** Change one side of the pair; picking the other side's language swaps the two. */
export function setLanguage(prefs: InterpreterPrefs, side: 'from' | 'to', code: string): InterpreterPrefs {
  if (!INTERPRET_LANGUAGES.includes(code)) return prefs;
  const other = side === 'from' ? 'to' : 'from';
  if (prefs[other] === code) return { ...prefs, [side]: code, [other]: prefs[side] };
  return { ...prefs, [side]: code };
}

/** Can your own (cloned) voice be used: a sample is chosen and the other language is one it speaks. */
export function ownVoice(prefs: Pick<InterpreterPrefs, 'to'>, hasSample: boolean): { ok: boolean; why: string } {
  if (!INTERPRET_CLONE_LANGUAGES.includes(prefs.to)) return { ok: false, why: `A cloned voice cannot speak ${languageName(prefs.to)} yet.` };
  if (!hasSample) return { ok: false, why: 'Record or pick a voice sample under Voice first (engine "Expressive").' };
  return { ok: true, why: '' };
}

/**
 * What a turn carries in interpreter mode (null: an ordinary conversation). `speaker` is the hold-to-talk button
 * pressed; without it, conversation mode lets the server tell the two languages apart and otherwise it is you.
 */
export function interpretRequest(prefs: InterpreterPrefs, hasSample: boolean, speaker?: 'me' | 'them'): InterpretRequest | null {
  if (!prefs.on) return null;
  return {
    from: prefs.from,
    to: prefs.to,
    voice: prefs.voice === 'mine' && ownVoice(prefs, hasSample).ok ? 'mine' : 'builtin',
    speaker: speaker ?? (prefs.conversation ? 'auto' : 'me'),
    sentences: prefs.sentences,
    speak_back: prefs.speak_back,
  };
}

export interface StageRow {
  key: 'listen' | 'translate' | 'speak' | 'lips';
  label: string;
  what: string;
  seconds: number;
  /** Measured in the last sentence (else the server's estimate). */
  measured: boolean;
}

/** "Where the seconds go": the last sentence's stages where measured, the server's estimates otherwise. */
export function stageRows(timings: Partial<Record<string, number>> | null | undefined, estimate: InterpretOptions['estimate'] | null | undefined, voice: 'mine' | 'builtin', llm: string): { rows: StageRow[]; total: number; measured: boolean } {
  const m = interpretStages(timings as never);
  const e = estimate ?? { listen: 0.6, translate: 0.9, speak_mine: 3, speak_builtin: 0.2, lips: 0.16 };
  const pick = (measured: number | null, fallback: number): [number, boolean] => (measured !== null ? [measured, true] : [fallback, false]);
  const rows: StageRow[] = ([
    ['listen', 'Listen', 'faster-whisper', pick(m.listen, e.listen)],
    ['translate', 'Translate', llm || 'language model', pick(m.translate, e.translate)],
    ['speak', 'Speak', voice === 'mine' ? 'your cloned voice' : 'built-in voice', pick(m.speak, voice === 'mine' ? e.speak_mine : e.speak_builtin)],
    ['lips', 'Lips', 'MuseTalk, first frame', pick(m.lips, e.lips)],
  ] as const).map(([key, label, what, [seconds, measured]]) => ({ key, label, what, seconds, measured }));
  const measured = m.total !== null;
  const total = measured ? (m.total as number) : rows.reduce((sum, row) => sum + row.seconds, 0);
  return { rows, total: Math.round(total * 100) / 100, measured };
}
