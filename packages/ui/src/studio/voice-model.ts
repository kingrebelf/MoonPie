/**
 * The Voice studio's state and the request it sends, as plain functions, shared by the web studio and the desktop's
 * Voice tab (unit-tested in apps/web/test/voice and apps/desktop/test/studio-voice*). Every control
 * maps to a field of `POST /v1/audio/speech` (packages/shared/src/voice.ts); a control that does nothing on the
 * engine in use is not sent.
 */
import { COSYVOICE_TAGS, EMOTION_PRESETS, INDEXTTS_EMOTIONS, SPEECH_PARAMS, VOICE_ENGINES, parseSpeechMarkup, presetValues } from '@moonpie/shared';
import type { EmotionPresetId, IndexTtsEmotion, KokoroLanguage, SpeechFormat, SpeechParamSpec, SpeechRequest, VoiceEngine, VoiceEngineInfo, VoiceLibraryEntry, VoiceMixPart } from '@moonpie/shared';

export type { SpeechFormat };
export type ParamId = SpeechParamSpec['id'];
export type EngineChoice = VoiceEngine | 'auto';
export type VoiceKind = 'builtin' | 'clone' | 'blend';
export type EmotionVector = Record<IndexTtsEmotion, number>;
/** An engine as `GET /v1/audio/voices` lists it: its facts plus whether this server can run it now. */
export type EngineRow = VoiceEngineInfo & { available: boolean; reason: string | null };

export const MAX_CHARS = 4096;
export const MAX_TAKES = 4;
export const MAX_INSTRUCT = 300;
export const DEFAULT_VOICE = 'af_heart';
export const DEFAULT_PAD_MS = 160;
export const DEFAULT_RATE = 24000;
export const DEFAULT_LUFS = -16;
export const DEFAULT_MTL_LANGUAGE = 'en';

export interface VoicePick {
  kind: VoiceKind;
  id: string;
  /** Shown in the take header. */
  label: string;
}

export interface VoiceControls {
  engine: EngineChoice;
  /** The preset last applied; null once a control moved away from it. */
  preset: EmotionPresetId | null;
  values: Record<ParamId, number>;
  /** A fixed seed for a single take; null = a new random seed each time. */
  seed: number | null;
  /** Kokoro accent letter ('' = the voice's own). */
  language: KokoroLanguage | '';
  /** Chatterbox Multilingual language code. */
  mtlLanguage: string;
  /** CosyVoice: the written instruction. */
  instruct: string;
  /** IndexTTS-2: the emotion sliders, and the other ways to give an emotion. */
  emotion: EmotionVector;
  emotionText: string;
  emotionVoice: string;
  emotionRandom: boolean;
  format: SpeechFormat;
  sampleRate: number;
  normalize: boolean;
  loudness: number;
  trim: boolean;
  padMs: number;
  markup: boolean;
}

/** The official CosyVoice 3 instructions (cosyvoice/utils/common.py), sent without the system prefix. */
export const COSYVOICE_INSTRUCTIONS: { id: string; label: string; text: string }[] = [
  { id: 'happy', label: 'Very happy', text: '请非常开心地说一句话。' },
  { id: 'sad', label: 'Very sad', text: '请非常伤心地说一句话。' },
  { id: 'angry', label: 'Very angry', text: '请非常生气地说一句话。' },
  { id: 'loud', label: 'As loudly as possible', text: 'Please say a sentence as loudly as possible.' },
  { id: 'soft', label: 'Very soft voice', text: 'Please say a sentence in a very soft voice.' },
  { id: 'slow', label: 'As slowly as possible', text: '请用尽可能慢地语速说一句话。' },
  { id: 'fast', label: 'As fast as possible', text: '请用尽可能快地语速说一句话。' },
  { id: 'cantonese', label: 'Cantonese', text: '请用广东话表达。' },
  { id: 'sichuanese', label: 'Sichuanese', text: '请用四川话表达。' },
];
/** The vocal tags the studio offers as insert buttons on CosyVoice. */
export const COSYVOICE_INSERT_TAGS = ['[breath]', '[laughter]', '[sigh]', '[cough]'] as const;

export const EMOTION_LABELS: Record<IndexTtsEmotion, string> = {
  happy: 'Happy', angry: 'Angry', sad: 'Sad', afraid: 'Afraid', disgusted: 'Disgusted', melancholic: 'Melancholic', surprised: 'Surprised', calm: 'Calm',
};

/** Facts of every engine, available, for when the server's list has none. */
export const FALLBACK_ENGINES: EngineRow[] = VOICE_ENGINES.map((e) => ({ ...e, available: true, reason: null }));

export function engineFacts(id: VoiceEngine, rows: readonly EngineRow[] = FALLBACK_ENGINES): EngineRow {
  return rows.find((r) => r.id === id) ?? FALLBACK_ENGINES.find((r) => r.id === id) ?? (FALLBACK_ENGINES[0] as EngineRow);
}

export const PARAM: Record<ParamId, SpeechParamSpec> = Object.fromEntries(SPEECH_PARAMS.map((p) => [p.id, p])) as Record<ParamId, SpeechParamSpec>;

/** A parameter's range and default on one engine (IndexTTS-2 and Chatterbox Multilingual differ in places). */
export function specFor(id: ParamId, engine: VoiceEngine): SpeechParamSpec {
  const spec = PARAM[id];
  const own = spec.per_engine?.[engine];
  return own ? { ...spec, ...own } : spec;
}

export function defaultValues(engine: VoiceEngine = 'kokoro'): Record<ParamId, number> {
  return Object.fromEntries(SPEECH_PARAMS.map((p) => [p.id, specFor(p.id, engine).default])) as Record<ParamId, number>;
}

export const zeroEmotion = (): EmotionVector => Object.fromEntries(INDEXTTS_EMOTIONS.map((e) => [e, 0])) as EmotionVector;

export function defaultControls(): VoiceControls {
  return {
    engine: 'auto', preset: 'neutral', values: defaultValues(), seed: null, language: '', mtlLanguage: DEFAULT_MTL_LANGUAGE, instruct: '', emotion: zeroEmotion(), emotionText: '', emotionVoice: '', emotionRandom: false,
    format: 'mp3', sampleRate: DEFAULT_RATE, normalize: false, loudness: DEFAULT_LUFS, trim: false, padMs: DEFAULT_PAD_MS, markup: true,
  };
}

/**
 * The engine that will speak. `auto` picks Chatterbox for a clone and Kokoro otherwise; a clone never speaks with
 * Kokoro, a blend only with Kokoro. A built-in voice with an engine that needs a clone stays that engine (the form
 * then asks for a clone).
 */
/** The engine that speaks: `cloneAuto` is what the server picks for this clone on auto (a voice profile: CosyVoice). */
export function effectiveEngine(choice: EngineChoice, kind: VoiceKind, cloneAuto: VoiceEngine = 'chatterbox'): VoiceEngine {
  if (kind === 'blend') return 'kokoro';
  if (kind === 'clone') return choice === 'auto' || choice === 'kokoro' ? cloneAuto : choice;
  return choice === 'auto' ? 'kokoro' : choice;
}

/** Does this engine need one of the caller's cloned voices? */
export const needsClone = (engine: VoiceEngine, rows?: readonly EngineRow[]): boolean => !engineFacts(engine, rows).builtin_voices;

/** Can this engine speak this kind of voice? */
export function engineFits(engine: VoiceEngine, kind: VoiceKind, rows?: readonly EngineRow[]): boolean {
  if (kind === 'blend') return engine === 'kokoro';
  if (kind === 'clone') return engine !== 'kokoro' && engineFacts(engine, rows).clones;
  return engineFacts(engine, rows).builtin_voices;
}

/** The voice to switch to when the chosen engine cannot speak the current one (null = keep it). */
export function voiceForEngine(engine: VoiceEngine, current: VoicePick, clones: readonly VoiceLibraryEntry[], rows?: readonly EngineRow[]): VoicePick | null {
  if (engineFits(engine, current.kind, rows)) return null;
  if (needsClone(engine, rows)) {
    const first = clones[0];
    return first ? { kind: 'clone', id: first.id, label: first.name } : null;
  }
  return { kind: 'builtin', id: DEFAULT_VOICE, label: 'Heart' };
}

/** Why an engine cannot be picked right now, or null. */
export function engineBlocked(row: EngineRow): string | null {
  if (row.available) return null;
  const reason = row.reason?.trim();
  if (!reason) return `${row.label} is not available on this server.`;
  // The server's reason may or may not name the engine ("not installed on this server").
  return reason.toLowerCase().includes(row.label.toLowerCase()) ? reason : `${row.label}: ${reason}`;
}

export const LICENCE_ACK_KEY = 'moonpie.voice.licence-ack';

/** Has the user accepted this engine's licence conditions (stored per engine; storage may be missing or throw)? */
export function licenceAccepted(engine: VoiceEngine, storage: Pick<Storage, 'getItem'> | null = safeStorage()): boolean {
  if (!engineFacts(engine).licence_note && engineFacts(engine).commercial_use === 'yes') return true;
  try {
    const raw = storage?.getItem(LICENCE_ACK_KEY);
    const list = raw ? (JSON.parse(raw) as unknown) : [];
    return Array.isArray(list) && list.includes(engine);
  } catch {
    return false;
  }
}

export function acceptLicence(engine: VoiceEngine, storage: Pick<Storage, 'getItem' | 'setItem'> | null = safeStorage()): void {
  try {
    const raw = storage?.getItem(LICENCE_ACK_KEY);
    const list = raw ? (JSON.parse(raw) as unknown) : [];
    const next = Array.isArray(list) ? [...new Set([...list, engine])] : [engine];
    storage?.setItem(LICENCE_ACK_KEY, JSON.stringify(next));
  } catch {
    // Private window or blocked storage: the dialog simply shows again next time.
  }
}

function safeStorage(): Storage | null {
  try {
    return typeof localStorage === 'undefined' ? null : localStorage;
  } catch {
    return null;
  }
}

/** Does this control change anything on this engine? */
export function paramApplies(id: ParamId, engine: VoiceEngine): boolean {
  return PARAM[id].engines.includes(engine);
}

/**
 * Apply a preset for an engine: the values `presetValues` lists for it (every dial on the Chatterbox engines; speed,
 * pitch, brightness and volume elsewhere; the instruction on CosyVoice; the emotion vector on IndexTTS-2).
 */
export function applyPreset(controls: VoiceControls, id: EmotionPresetId, engine: VoiceEngine = 'chatterbox'): VoiceControls {
  const given = presetValues(id, engine);
  if (!given) return controls;
  const preset = EMOTION_PRESETS.find((p) => p.id === id);
  const values = { ...defaultValues(engine), ...controls.values };
  // The dials a preset does not set on this engine go back to the engine's defaults, so the preset is the whole sound.
  for (const spec of SPEECH_PARAMS) if (spec.group !== 'sampling' && spec.engines.includes(engine)) values[spec.id] = specFor(spec.id, engine).default;
  for (const [key, value] of Object.entries(given)) if (typeof value === 'number' && key in values) values[key as ParamId] = value;
  return {
    ...controls,
    preset: id,
    values,
    instruct: engine === 'cosyvoice' ? (preset?.instruct ?? '') : controls.instruct,
    emotion: engine === 'indextts' ? { ...zeroEmotion(), ...(preset?.emotion ?? {}) } : controls.emotion,
  };
}

/** Which controls a preset really changes on this engine, as labels (for the honest summary under the chips). */
export function presetChanges(id: EmotionPresetId, engine: VoiceEngine): string[] {
  const given = presetValues(id, engine) ?? {};
  const out: string[] = [];
  for (const [key, value] of Object.entries(given)) {
    if (key === 'instruct') out.push('the style instruction');
    else if (key === 'emotion') out.push('the emotion sliders');
    else if (key in PARAM && value !== specFor(key as ParamId, engine).default) out.push(PARAM[key as ParamId].label.toLowerCase());
  }
  return out;
}

export function setValue(controls: VoiceControls, id: ParamId, value: number, engine: VoiceEngine = 'chatterbox'): VoiceControls {
  const spec = specFor(id, engine);
  const clamped = Math.min(spec.max, Math.max(spec.min, value));
  const next = { ...controls, values: { ...controls.values, [id]: clamped } };
  next.preset = matchingPreset(next, engine);
  return next;
}

export function resetValue(controls: VoiceControls, id: ParamId, engine: VoiceEngine = 'chatterbox'): VoiceControls {
  return setValue(controls, id, specFor(id, engine).default, engine);
}

export function setEmotion(controls: VoiceControls, key: IndexTtsEmotion, value: number): VoiceControls {
  const next = { ...controls, emotion: { ...controls.emotion, [key]: Math.min(1, Math.max(0, value)) } };
  next.preset = matchingPreset(next, 'indextts');
  return next;
}

export function setInstruct(controls: VoiceControls, instruct: string): VoiceControls {
  const next = { ...controls, instruct: instruct.slice(0, MAX_INSTRUCT) };
  next.preset = matchingPreset(next, 'cosyvoice');
  return next;
}

/** Every dial back to the engine's defaults (the Neutral preset); output settings are kept. */
export function resetAll(controls: VoiceControls, engine: VoiceEngine = 'chatterbox'): VoiceControls {
  return { ...controls, preset: 'neutral', values: defaultValues(engine), seed: null, instruct: '', emotion: zeroEmotion(), emotionText: '', emotionVoice: '', emotionRandom: false };
}

/**
 * Switch engine: a dial still at the old engine's default moves to the new one's (IndexTTS-2's repetition penalty
 * is 10, not 1.2), every dial is kept inside the new range, and a preset in use is applied again for the new engine.
 */
export function switchEngine(controls: VoiceControls, choice: EngineChoice, from: VoiceEngine, to: VoiceEngine): VoiceControls {
  const values = { ...controls.values };
  for (const spec of SPEECH_PARAMS) {
    const before = specFor(spec.id, from);
    const after = specFor(spec.id, to);
    if (Math.abs(values[spec.id] - before.default) < 1e-9) values[spec.id] = after.default;
    values[spec.id] = Math.min(after.max, Math.max(after.min, values[spec.id]));
  }
  const next = { ...controls, engine: choice, values };
  return controls.preset ? applyPreset(next, controls.preset, to) : next;
}

const near = (a: number, b: number): boolean => Math.abs(a - b) < 1e-6;

/** The preset these controls are exactly, on this engine, if any. */
export function matchingPreset(controls: Pick<VoiceControls, 'values' | 'instruct' | 'emotion'>, engine: VoiceEngine = 'chatterbox'): EmotionPresetId | null {
  for (const preset of EMOTION_PRESETS) {
    const given = presetValues(preset.id, engine) ?? {};
    const numbers = SPEECH_PARAMS.filter((p) => p.group !== 'sampling' && p.engines.includes(engine));
    const ok = numbers.every((p) => near(controls.values[p.id], typeof given[p.id] === 'number' ? (given[p.id] as number) : specFor(p.id, engine).default));
    if (!ok) continue;
    if (engine === 'cosyvoice' && controls.instruct.trim() !== (preset.instruct ?? '')) continue;
    if (engine === 'indextts' && !INDEXTTS_EMOTIONS.every((e) => near(controls.emotion[e], preset.emotion[e] ?? 0))) continue;
    return preset.id;
  }
  return null;
}

export function isDefault(controls: VoiceControls, id: ParamId, engine: VoiceEngine = 'chatterbox'): boolean {
  return near(controls.values[id], specFor(id, engine).default);
}

export const randomSeed = (): number => Math.floor(Math.random() * 2 ** 31);

/** The largest seed the server takes. */
export const MAX_SEED = 2 ** 31 - 1;

/** A seed typed in a box: null when empty or not a number, else a whole number in range. */
export function parseSeed(text: string): number | null {
  if (text.trim() === '') return null;
  const n = Number(text);
  return Number.isFinite(n) ? Math.max(0, Math.min(MAX_SEED, Math.trunc(n))) : null;
}

/** `n` distinct seeds starting at `base` (wrapping below 2^31). */
export function seedsFor(n: number, base: number = randomSeed()): number[] {
  const count = Math.max(1, Math.min(MAX_TAKES, Math.trunc(n)));
  return Array.from({ length: count }, (_, i) => (base + i * 7919) % 2 ** 31);
}

/** The IndexTTS-2 emotion vector to send: only the sliders above 0, or null when all are 0. */
export function emotionVector(emotion: EmotionVector): Partial<EmotionVector> | null {
  const out: Partial<EmotionVector> = {};
  for (const e of INDEXTTS_EMOTIONS) if (emotion[e] > 0) out[e] = Math.round(emotion[e] * 100) / 100;
  return Object.keys(out).length ? out : null;
}

/** Why this request cannot be sent as it is (shown under the button), or null. */
export function requestProblem(voice: VoicePick, controls: VoiceControls, rows?: readonly EngineRow[]): string | null {
  const engine = effectiveEngine(controls.engine, voice.kind);
  const facts = engineFacts(engine, rows);
  const blocked = engineBlocked(facts);
  if (blocked) return blocked;
  if (needsClone(engine, rows) && voice.kind !== 'clone') return `${facts.label} speaks only with one of your cloned voices: pick one under My voices, or clone one.`;
  return null;
}

/** The request for one take. Only fields that do something on the engine in use are sent. */
export function buildSpeechRequest(text: string, voice: VoicePick, controls: VoiceControls, seed: number | null, format: SpeechFormat = controls.format): SpeechRequest & { voice: string } {
  const engine = effectiveEngine(controls.engine, voice.kind);
  const body: SpeechRequest & { voice: string } = { input: text, voice: voice.id, response_format: format };
  if (controls.engine !== 'auto' && voice.kind !== 'blend') body.engine = engine;
  if (controls.preset) body.preset = controls.preset;
  for (const spec of SPEECH_PARAMS) {
    if (!spec.engines.includes(engine)) continue;
    (body as unknown as Record<string, unknown>)[spec.id] = controls.values[spec.id];
  }
  if (seed !== null) body.seed = seed;
  if (engine === 'kokoro' && controls.language && voice.kind !== 'blend') body.language = controls.language;
  if (engine === 'chatterbox_mtl') body.language = controls.mtlLanguage || DEFAULT_MTL_LANGUAGE;
  if (engine === 'cosyvoice' && controls.instruct.trim()) body.instruct = controls.instruct.trim().slice(0, MAX_INSTRUCT);
  if (engine === 'indextts') {
    // One source of emotion: the sliders win when any is above 0, then the description, then another clip.
    const vector = emotionVector(controls.emotion);
    if (vector) body.emotion = vector;
    else if (controls.emotionText.trim()) body.emotion_text = controls.emotionText.trim();
    else if (controls.emotionVoice) body.emotion_voice = controls.emotionVoice;
    if (controls.emotionRandom) body.emotion_random = true;
  }
  if (controls.sampleRate !== DEFAULT_RATE) body.sample_rate = controls.sampleRate as SpeechRequest['sample_rate'];
  if (controls.normalize) {
    body.normalize = true;
    body.loudness_lufs = controls.loudness;
  }
  if (controls.trim) body.trim_silence = true;
  if (controls.padMs !== DEFAULT_PAD_MS) body.pad_ms = controls.padMs;
  if (!controls.markup) body.markup = false;
  return body;
}

// ---- text helpers ----------------------------------------------------------------------------------------------

export type Snippet = 'pause' | 'speed' | 'emphasis' | 'strong' | 'tag';

/**
 * Insert a markup helper at the selection: a pause at the caret; `[speed 1.2]…[speed 1]` and `*…*` around the
 * selection (or around a placeholder word that comes back selected).
 */
export function insertSnippet(text: string, start: number, end: number, kind: Snippet, tag = '[breath]'): { text: string; start: number; end: number } {
  const a = Math.max(0, Math.min(start, text.length));
  const b = Math.max(a, Math.min(end, text.length));
  const before = text.slice(0, a);
  const picked = text.slice(a, b);
  const after = text.slice(b);
  if (kind === 'pause' || kind === 'tag') {
    const lead = before && !/\s$/.test(before) ? ' ' : '';
    const tail = after && !/^\s/.test(after) ? ' ' : '';
    const inserted = `${lead}${kind === 'pause' ? '[pause 500ms]' : tag}${tail}`;
    return { text: before + inserted + after, start: a + inserted.length, end: a + inserted.length };
  }
  const word = picked || (kind === 'speed' ? 'these words' : 'word');
  const [open, close] = kind === 'speed' ? ['[speed 1.2]', '[speed 1]'] : kind === 'strong' ? ['<strong>', '</strong>'] : ['*', '*'];
  const sep = kind === 'speed' ? ' ' : '';
  const inner = `${open}${sep}${word}${sep}${close}`;
  const at = a + open.length + sep.length;
  return { text: before + inner + after, start: at, end: at + word.length };
}

/** A line as people read it: the speech markup (pauses, speed, emphasis, vocal tags, `<strong>`) taken out. */
export function displayText(text: string): string {
  return parseSpeechMarkup(text.replace(/<\/?(strong|laughter)>/gi, ''), 'strip', []).plain.replace(/[ \t]{2,}/g, ' ').trim();
}

/** What the markup does to this text, for the hint under the editor. */
export function markupSummary(text: string, engine: VoiceEngine, language: string): { pauses: number; speeds: number; emphasis: number; tags: number; warnings: string[]; plainLength: number } {
  const english = language === '' || language === 'a' || language === 'b';
  const mode = engine === 'cosyvoice' ? 'cosyvoice' : engine === 'kokoro' && english ? 'kokoro-en' : 'strip';
  const parsed = parseSpeechMarkup(text, mode, engine === 'cosyvoice' ? COSYVOICE_TAGS : []);
  const pauses = (text.match(/\[(pause|break)\b/gi) ?? []).length;
  const speeds = (text.match(/\[speed\b/gi) ?? []).length;
  const emphasis = (text.match(/\*{1,2}[^*\n]+?\*{1,2}/g) ?? []).length + (text.match(/<strong>/g) ?? []).length;
  const tags = engine === 'cosyvoice' ? COSYVOICE_TAGS.filter((t) => t.startsWith('[')).reduce((n, t) => n + text.split(t).length - 1, 0) : 0;
  const warnings = [...parsed.warnings];
  if (emphasis && mode === 'strip') warnings.push('Emphasis (*word*) works on Kokoro English voices and CosyVoice; here the asterisks are just removed.');
  if (engine !== 'cosyvoice' && /<\/?strong>/.test(text)) warnings.push('<strong> is a CosyVoice tag; other engines read it as text.');
  return { pauses, speeds, emphasis, tags, warnings, plainLength: parsed.plain.length };
}

// ---- cloning -----------------------------------------------------------------------------------------------------

export const CLONE_SCRIPT = [
  'The quick brown fox jumps over the lazy dog, and then it naps in the warm afternoon sun.',
  'I keep my notes in a small blue book, because paper never runs out of battery.',
  'Could you call me back tomorrow morning? I will be at the studio from nine until noon.',
  'What a wonderful surprise! I honestly did not expect to see all of you here tonight.',
];

export const CLONE_ACCEPT = '.wav,.mp3,.m4a,.ogg,.oga,.webm,.flac,audio/*';
export const CLONE_MAX_BYTES = 40 * 1024 * 1024;

export interface CloneDraft {
  name: string;
  description: string;
  language: string;
  tags: string;
  consent: boolean;
  /** A recording (a `Blob` on the web; on the desktop the file main picked, which has a size). */
  file: { size: number } | null;
  /** Seconds of the recording, when known (a recording made here). */
  seconds?: number | null;
}

export function validateClone(d: CloneDraft, minSeconds = 5, maxBytes = CLONE_MAX_BYTES): Partial<Record<'name' | 'consent' | 'file', string>> {
  const errors: Partial<Record<'name' | 'consent' | 'file', string>> = {};
  if (!d.name.trim()) errors.name = 'Give the voice a name.';
  else if (d.name.trim().length > 40) errors.name = 'Keep the name under 40 characters.';
  if (!d.file) errors.file = 'Upload a recording or record one here.';
  else if (d.file.size === 0) errors.file = 'That file is empty.';
  else if (d.file.size > maxBytes) errors.file = `The file is larger than ${Math.round(maxBytes / 1024 / 1024)} MB.`;
  else if (d.seconds != null && d.seconds < minSeconds) errors.file = `Record at least ${minSeconds} seconds of speech (10 to 20 seconds clones best).`;
  if (!d.consent) errors.consent = 'Confirm that you have the right to use this voice.';
  return errors;
}

export function parseTags(text: string): string[] {
  return [...new Set(text.split(',').map((t) => t.trim().slice(0, 40)).filter(Boolean))].slice(0, 12);
}

// ---- blending ----------------------------------------------------------------------------------------------------

/** Weights as shares that add up to 1 (rounded to 2 decimals; the last part takes the rounding). */
export function normaliseMix(parts: VoiceMixPart[]): VoiceMixPart[] {
  const kept = parts.filter((p) => p.voice && p.weight > 0);
  const total = kept.reduce((s, p) => s + p.weight, 0);
  if (!kept.length || total <= 0) return [];
  const out = kept.map((p) => ({ voice: p.voice, weight: Math.round((p.weight / total) * 100) / 100 }));
  const drift = Math.round((1 - out.reduce((s, p) => s + p.weight, 0)) * 100) / 100;
  const last = out[out.length - 1];
  if (last) last.weight = Math.round((last.weight + drift) * 100) / 100;
  return out;
}

export function validateBlend(name: string, parts: VoiceMixPart[]): string | null {
  if (!name.trim()) return 'Give the blend a name.';
  const voices = parts.filter((p) => p.voice).map((p) => p.voice);
  if (voices.length < 2) return 'Pick at least two voices.';
  if (voices.length > 3) return 'Blend at most three voices.';
  if (new Set(voices).size !== voices.length) return 'Pick different voices.';
  if (parts.some((p) => !(p.weight > 0))) return 'Every voice needs some weight.';
  return null;
}

/** The library entry for a pick, when it is one. */
export function pickOf(entry: Pick<VoiceLibraryEntry, 'type' | 'id' | 'name'>): VoicePick {
  return { kind: entry.type, id: entry.id, label: entry.name };
}

export function formatValue(spec: SpeechParamSpec, v: number): string {
  if (spec.unit === '×') return `${v.toFixed(2)}×`;
  if (spec.unit === 'st') return `${v > 0 ? '+' : ''}${v.toFixed(1)} st`;
  return spec.step < 0.05 ? v.toFixed(2) : v.toFixed(2).replace(/0$/, '');
}
