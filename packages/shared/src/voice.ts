import type { VoiceProfileSummary } from './voice-profile.js';
/**
 * Voice studio contract: the expressive controls of `POST /v1/audio/speech`, the emotion presets, the speech markup
 * ("SSML-lite") and the voice library under `/v1/audio/voices` (scope `voice`; shared with the avatar).
 *
 * Every control here maps to a real parameter of the engine that runs it (workers/voice/README.md):
 *  - Kokoro (`kokoro`, fast): speed, accent (pipeline language), voice blending (weighted mean of style vectors);
 *  - Chatterbox (`chatterbox`, expressive, cloning): `exaggeration`, `cfg_weight`, `temperature`, `top_p`, `min_p`,
 *    `repetition_penalty`, `seed`, and a cloned voice's reference audio;
 *  - both, applied after the engine: pitch, tone, gain, sample rate, loudness normalisation, silence trim.
 */

export type VoiceEngine = 'kokoro' | 'chatterbox' | 'chatterbox_mtl' | 'cosyvoice' | 'indextts';

/** Chatterbox Multilingual languages (chatterbox-tts 0.1.4 `mtl_tts.SUPPORTED_LANGUAGES`). */
export const CHATTERBOX_MTL_LANGUAGES: Record<string, string> = {
  ar: 'Arabic', da: 'Danish', de: 'German', el: 'Greek', en: 'English', es: 'Spanish', fi: 'Finnish', fr: 'French', he: 'Hebrew',
  hi: 'Hindi', it: 'Italian', ja: 'Japanese', ko: 'Korean', ms: 'Malay', nl: 'Dutch', no: 'Norwegian', pl: 'Polish', pt: 'Portuguese',
  ru: 'Russian', sv: 'Swedish', sw: 'Swahili', tr: 'Turkish', zh: 'Chinese',
};
/** Languages Fun-CosyVoice 3 is trained on (it reads the language from the text; Chinese dialects by instruction). */
export const COSYVOICE_LANGUAGES: Record<string, string> = { zh: 'Chinese', en: 'English', ja: 'Japanese', ko: 'Korean', de: 'German', es: 'Spanish', fr: 'French', it: 'Italian', ru: 'Russian' };
/** Inline vocal tags CosyVoice 3 has as tokens; the markup passes them through for that engine only. */
export const COSYVOICE_TAGS = ['[breath]', '[quick_breath]', '[laughter]', '[cough]', '[sigh]', '[noise]', '[lipsmack]', '<laughter>', '</laughter>', '<strong>', '</strong>'] as const;
/** IndexTTS-2's emotion vector, in its order. */
export const INDEXTTS_EMOTIONS = ['happy', 'angry', 'sad', 'afraid', 'disgusted', 'melancholic', 'surprised', 'calm'] as const;
export type IndexTtsEmotion = (typeof INDEXTTS_EMOTIONS)[number];


/** Kokoro pipeline languages installed with the voice worker (letter = first letter of a Kokoro voice id). */
export const KOKORO_LANGUAGES: Record<string, string> = {
  a: 'English (US)',
  b: 'English (UK)',
  e: 'Spanish',
  f: 'French',
  h: 'Hindi',
  i: 'Italian',
  p: 'Portuguese (BR)',
};
export type KokoroLanguage = 'a' | 'b' | 'e' | 'f' | 'h' | 'i' | 'p';

/** One speech engine: what it can do, honestly, and its licence. */
export interface VoiceEngineInfo {
  id: VoiceEngine;
  label: string;
  /** One or two plain sentences. */
  summary: string;
  /** The pool model that runs it by default (`generators.voice_engines` can change it). */
  model: string;
  /** Speaks with a cloned voice from the library. */
  clones: boolean;
  /** Has voices of its own (built-in list or a default voice). */
  builtin_voices: boolean;
  /** How emotion is controlled: none (only speed/pitch/tone/gain), an intensity dial, an emotion vector, or an instruction. */
  emotion: 'none' | 'intensity' | 'vector' | 'instruct';
  /** Language codes it speaks; `language` picks one where `pick_language` is true. */
  languages: Record<string, string>;
  pick_language: boolean;
  /** Inline tags it understands besides the common markup. */
  tags: readonly string[];
  licence: string;
  commercial_use: 'yes' | 'restricted' | 'no';
  /** Shown before first use when the licence has conditions. */
  licence_note: string | null;
}

export const VOICE_ENGINES: VoiceEngineInfo[] = [
  { id: 'kokoro', label: 'Kokoro', summary: 'Fast and steady, 50-odd built-in voices in 7 languages, blends. No emotion parameters.', model: 'voice', clones: false, builtin_voices: true, emotion: 'none', languages: KOKORO_LANGUAGES, pick_language: true, tags: [], licence: 'Apache-2.0', commercial_use: 'yes', licence_note: null },
  { id: 'chatterbox', label: 'Chatterbox', summary: 'Expressive English with an emotion-intensity dial; clones a voice from 10 to 20 s of speech.', model: 'voice', clones: true, builtin_voices: true, emotion: 'intensity', languages: { en: 'English' }, pick_language: false, tags: [], licence: 'MIT (output watermarked)', commercial_use: 'yes', licence_note: null },
  { id: 'chatterbox_mtl', label: 'Chatterbox Multilingual', summary: 'The same dials and cloning in 23 languages; a cloned voice keeps its timbre in every language. The emotion dial does less than in the English model.', model: 'voice', clones: true, builtin_voices: true, emotion: 'intensity', languages: CHATTERBOX_MTL_LANGUAGES, pick_language: true, tags: [], licence: 'MIT (output watermarked)', commercial_use: 'yes', licence_note: null },
  { id: 'cosyvoice', label: 'CosyVoice 3', summary: 'Emotion and style by a written instruction ("speak very happily"), vocal tags such as [breath] and [laughter], cloning, 9 languages and Chinese dialects.', model: 'voice-cosyvoice', clones: true, builtin_voices: true, emotion: 'instruct', languages: COSYVOICE_LANGUAGES, pick_language: false, tags: COSYVOICE_TAGS, licence: 'Apache-2.0', commercial_use: 'yes', licence_note: null },
  { id: 'indextts', label: 'IndexTTS-2', summary: 'Explicit emotions: eight sliders (happy, angry, sad, afraid, disgusted, melancholic, surprised, calm), a described emotion, or the emotion of another clip. Cloned voices only; Chinese and English.', model: 'voice-indextts', clones: true, builtin_voices: false, emotion: 'vector', languages: { zh: 'Chinese', en: 'English' }, pick_language: false, tags: [], licence: 'bilibili Model Use License + CC-BY-NC-4.0 (MaskGCT codec)', commercial_use: 'no', licence_note: 'Non-commercial use only. IndexTTS-2 needs the MaskGCT semantic codec, licensed CC-BY-NC-4.0; the bilibili licence also forbids using its output to improve other AI models (except non-commercial ones) and excludes high-risk uses.' },
];

export function engineInfo(id: string): VoiceEngineInfo | null {
  return VOICE_ENGINES.find((engine) => engine.id === id) ?? null;
}

/** Output sample rates `sample_rate` accepts (the engines speak at 24 kHz; others are resampled by ffmpeg). */
export const SPEECH_SAMPLE_RATES = [8000, 16000, 22050, 24000, 32000, 44100, 48000] as const;

export interface VoiceMixPart {
  /** A Kokoro voice id (`af_heart`). */
  voice: string;
  /** Relative weight (> 0); the weights are normalised to sum to 1. */
  weight: number;
}

/** Moon-Pie extras of `POST /v1/audio/speech` (OpenAI clients leave them out). */
export interface SpeechControls {
  /** `auto` (default): `chatterbox` for a cloned voice, `kokoro` otherwise. */
  engine?: VoiceEngine | 'auto';
  /** An emotion preset: its values are the defaults of the fields not sent (see EMOTION_PRESETS). */
  preset?: EmotionPresetId;
  /** CosyVoice: a written instruction for emotion, style, speed, volume or dialect (at most 300 characters). */
  instruct?: string;
  /** IndexTTS-2: emotion vector, 0..1 per label. */
  emotion?: Partial<Record<IndexTtsEmotion, number>>;
  /** IndexTTS-2: a described emotion, turned into a vector by its emotion model (used when `emotion` is not sent). */
  emotion_text?: string;
  /** IndexTTS-2: a cloned voice (`v…`) whose recording sets the emotion. */
  emotion_voice?: string;
  /** IndexTTS-2: strength of the emotion, 0 to 1. Default 1. */
  emotion_alpha?: number;
  /** IndexTTS-2: pick emotion prototypes at random (more variety). */
  emotion_random?: boolean;
  /** IndexTTS-2 sampling: top-k (1..100, 30) and beams (1..5, 3). */
  top_k?: number;
  num_beams?: number;
  /** Chatterbox: emotion intensity, 0 (flat) to 1.5 (very expressive). Default 0.5. */
  exaggeration?: number;
  /** Chatterbox: classifier-free guidance weight, 0 to 1. Lower = slower, looser delivery. Default 0.5. `cfg` is the old name. */
  cfg_weight?: number;
  /** Chatterbox: sampling temperature, 0.05 to 1.5. Default 0.8. */
  temperature?: number;
  /** Chatterbox: nucleus sampling, 0.1 to 1. Default 1 (off). */
  top_p?: number;
  /** Chatterbox: min-p filter, 0 to 0.5. Default 0.05. */
  min_p?: number;
  /** Chatterbox: repetition penalty, 1 to 2. Default 1.2. */
  repetition_penalty?: number;
  /** Seed of the take (0 to 2^31-1). Same seed + same settings = the same take on Chatterbox. Default random. */
  seed?: number | null;
  /** Kokoro: pipeline language (accent) letter; Chatterbox Multilingual: language code (`de`, `ja`...). */
  language?: string;
  /** Kokoro: 2 or 3 voices blended by weight (instead of `voice`). */
  mix?: VoiceMixPart[];
  /** Semitones, -8 to 8 (Rubber Band, formants kept). */
  pitch?: number;
  /** -1 (dark) to 1 (bright): a high-shelf tilt at about 1.5 kHz. */
  tone?: number;
  /** Volume factor 0.2 to 2 (peaks limited). */
  gain?: number;
  /** Output sample rate; default 24000. */
  sample_rate?: (typeof SPEECH_SAMPLE_RATES)[number];
  /** Loudness normalisation (ffmpeg loudnorm, one pass) to `loudness_lufs`. Default false. */
  normalize?: boolean;
  /** Target integrated loudness, -30 to -10 LUFS. Default -16. */
  loudness_lufs?: number;
  /** Cut silence from the start and end (below -45 dBFS, 60 ms kept). Default false. */
  trim_silence?: boolean;
  /** Pause between the parts the text is cut into, 0 to 1500 ms. Default 160. */
  pad_ms?: number;
  /** Read the speech markup (`[pause 500ms]`, `[speed 1.2]`, `*emphasis*`, `[word](/fəˈnɛtɪks/)`). Default true. */
  markup?: boolean;
}

/** A control as the studio shows it: plain-English label, help, range, which engines it does anything on. */
export interface SpeechParamSpec {
  id: 'exaggeration' | 'cfg_weight' | 'temperature' | 'top_p' | 'min_p' | 'repetition_penalty' | 'top_k' | 'num_beams' | 'emotion_alpha' | 'speed' | 'pitch' | 'tone' | 'gain';
  label: string;
  help: string;
  min: number;
  max: number;
  step: number;
  default: number;
  engines: VoiceEngine[];
  /** `emotion`: the main sliders; `sampling`: advanced; `sound`: after the engine. */
  group: 'emotion' | 'sampling' | 'sound';
  unit?: string;
  /** Another range or default on some engines (IndexTTS-2's sampling). */
  per_engine?: Partial<Record<VoiceEngine, { min: number; max: number; step: number; default: number }>>;
}

const CB: VoiceEngine[] = ['chatterbox', 'chatterbox_mtl'];
const ALL: VoiceEngine[] = ['kokoro', 'chatterbox', 'chatterbox_mtl', 'cosyvoice', 'indextts'];

export const SPEECH_PARAMS: SpeechParamSpec[] = [
  { id: 'exaggeration', label: 'Emotion intensity', help: 'How strongly the voice acts. Low is flat and steady, around 0.5 is natural, above 1 is theatrical and can get unstable. Higher values also tend to speed speech up.', min: 0, max: 1.5, step: 0.05, default: 0.5, engines: CB, group: 'emotion' },
  { id: 'cfg_weight', label: 'Pace and grip', help: 'How tightly the voice follows the text and the reference voice (classifier-free guidance). Lower gives slower, looser, more deliberate delivery; pair a low value with high emotion for drama. 0 turns guidance off.', min: 0, max: 1, step: 0.05, default: 0.5, engines: CB, group: 'emotion' },
  { id: 'temperature', label: 'Variation', help: 'How much each take differs. Low is careful and repeatable, high is livelier but may stumble.', min: 0.05, max: 1.5, step: 0.05, default: 0.8, engines: [...CB, 'indextts'], group: 'emotion', per_engine: { indextts: { min: 0.1, max: 1.5, step: 0.05, default: 0.8 } } },
  { id: 'speed', label: 'Speed', help: 'Kokoro speaks faster or slower itself; the other engines are time-stretched afterwards (pitch kept).', min: 0.5, max: 2, step: 0.05, default: 1, engines: ALL, group: 'emotion', unit: '×' },
  { id: 'top_p', label: 'Top-p', help: 'Sampling: only the most likely speech tokens that together make up this share are considered. 1 = off.', min: 0.1, max: 1, step: 0.05, default: 1, engines: [...CB, 'indextts'], group: 'sampling', per_engine: { indextts: { min: 0.1, max: 1, step: 0.05, default: 0.8 } } },
  { id: 'min_p', label: 'Min-p', help: 'Sampling: tokens far less likely than the best one are dropped. Higher = safer, plainer.', min: 0, max: 0.5, step: 0.01, default: 0.05, engines: CB, group: 'sampling' },
  { id: 'repetition_penalty', label: 'Repetition penalty', help: 'Discourages repeating the same speech tokens (stutters, loops). Raise it if a take repeats itself.', min: 1, max: 2.5, step: 0.05, default: 1.2, engines: [...CB, 'indextts'], group: 'sampling', per_engine: { chatterbox_mtl: { min: 1, max: 2.5, step: 0.05, default: 2 }, indextts: { min: 1, max: 20, step: 0.5, default: 10 } } },
  { id: 'top_k', label: 'Top-k', help: 'Sampling: only the k most likely speech tokens are considered.', min: 1, max: 100, step: 1, default: 30, engines: ['indextts'], group: 'sampling' },
  { id: 'num_beams', label: 'Beams', help: 'Beam search width: more is steadier and slower.', min: 1, max: 5, step: 1, default: 3, engines: ['indextts'], group: 'sampling' },
  { id: 'emotion_alpha', label: 'Emotion strength', help: 'How strongly the chosen emotion (sliders, description or clip) is applied. 1 = as given.', min: 0, max: 1, step: 0.05, default: 1, engines: ['indextts'], group: 'emotion' },
  { id: 'pitch', label: 'Pitch', help: 'Shifts the voice up or down in semitones after it is made (Rubber Band, formants kept so it still sounds like the same person).', min: -8, max: 8, step: 0.5, default: 0, engines: ALL, group: 'sound', unit: 'st' },
  { id: 'tone', label: 'Brightness', help: 'Tilts the sound darker (warmer, softer) or brighter (crisper, more present).', min: -1, max: 1, step: 0.05, default: 0, engines: ALL, group: 'sound' },
  { id: 'gain', label: 'Volume', help: 'Louder or quieter; peaks are limited so it never clips.', min: 0.2, max: 2, step: 0.05, default: 1, engines: ALL, group: 'sound', unit: '×' },
];

export type EmotionPresetId = 'neutral' | 'warm' | 'calm' | 'excited' | 'serious' | 'whisper' | 'dramatic';

export interface EmotionPreset {
  id: EmotionPresetId;
  label: string;
  /** One honest sentence: what the preset changes. */
  summary: string;
  /** Chatterbox values (all of them apply there). */
  values: { exaggeration: number; cfg_weight: number; temperature: number; speed: number; pitch: number; tone: number; gain: number };
  /** CosyVoice: the instruction it sends ('' = none). Official ones are the instructions CosyVoice 3 was trained with. */
  instruct: string;
  instruct_official: boolean;
  /** IndexTTS-2: the emotion vector it sends (empty = the voice's own). */
  emotion: Partial<Record<IndexTtsEmotion, number>>;
}

/** The subset of a preset that does anything on Kokoro (it has no emotion parameters). */
export const KOKORO_PRESET_KEYS = ['speed', 'pitch', 'tone', 'gain'] as const;

export const EMOTION_PRESETS: EmotionPreset[] = [
  { id: 'neutral', label: 'Neutral', summary: 'The engine defaults: natural, even delivery.', values: { exaggeration: 0.5, cfg_weight: 0.5, temperature: 0.8, speed: 1, pitch: 0, tone: 0, gain: 1 }, instruct: '', instruct_official: false, emotion: {} },
  { id: 'warm', label: 'Warm', summary: 'A little more feeling, slightly slower, softer highs.', values: { exaggeration: 0.6, cfg_weight: 0.45, temperature: 0.75, speed: 0.97, pitch: 0, tone: -0.3, gain: 1 }, instruct: 'Please speak warmly and gently, with a smile.', instruct_official: false, emotion: { happy: 0.35, calm: 0.4 } },
  { id: 'calm', label: 'Calm', summary: 'Less emotion, steadier sampling, slower, a touch lower and darker.', values: { exaggeration: 0.3, cfg_weight: 0.5, temperature: 0.6, speed: 0.92, pitch: -0.5, tone: -0.15, gain: 0.9 }, instruct: 'Please speak calmly and slowly.', instruct_official: false, emotion: { calm: 0.8 } },
  { id: 'excited', label: 'Excited', summary: 'High emotion, livelier sampling, faster, a little higher and brighter.', values: { exaggeration: 1.0, cfg_weight: 0.35, temperature: 0.9, speed: 1.08, pitch: 1, tone: 0.2, gain: 1.1 }, instruct: '请非常开心地说一句话。', instruct_official: true, emotion: { happy: 0.8, surprised: 0.3 } },
  { id: 'serious', label: 'Serious', summary: 'Low emotion, tight guidance, careful sampling, slightly slower and lower.', values: { exaggeration: 0.35, cfg_weight: 0.6, temperature: 0.55, speed: 0.95, pitch: -1, tone: -0.1, gain: 1 }, instruct: 'Please speak in a serious, steady tone.', instruct_official: false, emotion: { calm: 0.4, melancholic: 0.2 } },
  { id: 'whisper', label: 'Whisper-ish', summary: 'Not a real whisper (neither engine can whisper): very calm, slower, quieter and brighter so it sounds breathy.', values: { exaggeration: 0.25, cfg_weight: 0.5, temperature: 0.6, speed: 0.9, pitch: 0, tone: 0.45, gain: 0.55 }, instruct: 'Please say a sentence in a very soft voice.', instruct_official: true, emotion: { calm: 0.5, afraid: 0.2 } },
  { id: 'dramatic', label: 'Dramatic', summary: 'Very high emotion with low guidance (slower, more acted), as the Chatterbox authors suggest for drama.', values: { exaggeration: 1.3, cfg_weight: 0.3, temperature: 0.9, speed: 0.95, pitch: 0, tone: 0, gain: 1.1 }, instruct: 'Please speak dramatically, with strong emotion.', instruct_official: false, emotion: { angry: 0.4, sad: 0.3, surprised: 0.3 } },
];

/**
 * The fields a preset sets for an engine: every value on the Chatterbox engines; speed, pitch, tone and gain
 * everywhere; CosyVoice also its instruction, IndexTTS-2 its emotion vector.
 */
export function presetValues(id: EmotionPresetId | string, engine: VoiceEngine): Record<string, unknown> | null {
  const preset = EMOTION_PRESETS.find((entry) => entry.id === id);
  if (!preset) return null;
  if (engine === 'chatterbox' || engine === 'chatterbox_mtl') return { ...preset.values };
  const out: Record<string, unknown> = {};
  for (const key of KOKORO_PRESET_KEYS) out[key] = preset.values[key];
  if (engine === 'cosyvoice' && preset.instruct) out.instruct = preset.instruct;
  if (engine === 'indextts' && Object.keys(preset.emotion).length) out.emotion = { ...preset.emotion };
  return out;
}

// ---- speech markup ("SSML-lite") ----------------------------------------------------------------------------------

/** One piece of text spoken at one speed, followed by a pause. */
export interface SpeechSegment {
  text: string;
  /** Multiplier on the request's speed, 0.5 to 2. */
  speed: number;
  /** Silence after this piece, 0 to 5000 ms. */
  pause_ms: number;
}

export interface ParsedMarkup {
  /** The text with every tag removed: what is shown and counted. */
  plain: string;
  /** In order; null when the text has no markup at all (the engine then reads `plain` as before). */
  segments: SpeechSegment[] | null;
  /** Tags that were not understood (they are read as plain text) or values that were clamped. */
  warnings: string[];
}

export const MARKUP_LIMITS = { pause_ms_max: 5000, pause_default_ms: 500, speed_min: 0.5, speed_max: 2, segments_max: 200 } as const;

/**
 * Emphasis: `kokoro-en` turns `*word*` into a stress mark Kokoro's English phonemiser (misaki) honours
 * (`[word](2)`) and keeps `[word](/phonemes/)` pronunciations; `strip` (Chatterbox, other languages) removes the
 * markers and keeps the words (neither has a stress control).
 */
export type EmphasisMode = 'kokoro-en' | 'cosyvoice' | 'strip';

const TAG = /\[(pause|break|speed)(?:\s+([0-9]*\.?[0-9]+)\s*(ms|s|x|×)?)?\s*\]/gi;
const EMPHASIS = /\*{1,2}([^*\n]{1,80}?)\*{1,2}/g;
const PRONOUNCE = /\[([^\][\n]{1,60})\]\(([^()\n]{1,80})\)/g;
/** A bracketed word that is none of the above (`[laughs]`): removed, never read aloud. */
const UNKNOWN = /\[([A-Za-z][A-Za-z ]{0,30})\](?!\()/g;

/**
 * Parse the speech markup:
 *  - `[pause]` (500 ms), `[pause 300ms]`, `[pause 1.5s]` (a number without a unit is milliseconds; at most 5 s);
 *    `[break ...]` is the same;
 *  - `[speed 1.2]` (or `1.2x`): the following text at 1.2 times the request's speed, until the next `[speed ...]`;
 *    `[speed]` or `[speed 1]` goes back (0.5 to 2);
 *  - `*word*` / `**words**`: emphasis (see EmphasisMode);
 *  - `[word](/fəˈnɛtɪks/)` and `[word](+1)`: Kokoro English pronunciation and stress, passed through; elsewhere the word.
 */
export function parseSpeechMarkup(input: string, emphasis: EmphasisMode = 'strip', keepTags: readonly string[] = []): ParsedMarkup {
  const warnings: string[] = [];
  const segments: SpeechSegment[] = [];
  let speed = 1;
  let structured = false;
  let changed = false;
  let last = 0;
  const transform = (raw: string): { spoken: string; plain: string } => {
    let spoken = raw;
    let plain = raw;
    if (EMPHASIS.test(raw)) {
      changed = true;
      EMPHASIS.lastIndex = 0;
      plain = plain.replace(EMPHASIS, (_m, words: string) => words);
      spoken = spoken.replace(EMPHASIS, (_m, words: string) => (emphasis === 'kokoro-en' ? words.split(/\s+/).filter(Boolean).map((word) => `[${word}](2)`).join(' ') : emphasis === 'cosyvoice' ? `<strong>${words}</strong>` : words));
    }
    EMPHASIS.lastIndex = 0;
    if (PRONOUNCE.test(spoken)) {
      changed = true;
      PRONOUNCE.lastIndex = 0;
      plain = plain.replace(PRONOUNCE, (_m, word: string) => word);
      if (emphasis !== 'kokoro-en') spoken = spoken.replace(PRONOUNCE, (_m, word: string) => word);
    }
    PRONOUNCE.lastIndex = 0;
    if (UNKNOWN.test(spoken)) {
      changed = true;
      UNKNOWN.lastIndex = 0;
      const kept = (tag: string): boolean => keepTags.includes(tag.toLowerCase());
      for (const match of spoken.matchAll(UNKNOWN)) if (!kept(match[0])) warnings.push(`${match[0]} is not a tag this engine knows; it was left out`);
      spoken = spoken.replace(UNKNOWN, (tag) => (kept(tag) ? tag : ' '));
      plain = plain.replace(UNKNOWN, ' ');
    }
    UNKNOWN.lastIndex = 0;
    return { spoken, plain };
  };
  const plainParts: string[] = [];
  const push = (raw: string): void => {
    if (!raw) return;
    if (!raw.trim()) {
      // Only spaces between two tags: they belong to the text before (a pause stays one pause).
      plainParts.push(raw);
      const previous = segments[segments.length - 1];
      if (previous) previous.text += raw;
      return;
    }
    const { spoken, plain } = transform(raw);
    plainParts.push(plain);
    const previous = segments[segments.length - 1];
    if (previous && previous.pause_ms === 0 && previous.speed === speed) previous.text += spoken;
    else segments.push({ text: spoken, speed, pause_ms: 0 });
  };
  for (const match of input.matchAll(TAG)) {
    push(input.slice(last, match.index));
    last = match.index + match[0].length;
    structured = true;
    const kind = (match[1] as string).toLowerCase();
    const value = match[2] === undefined ? null : Number(match[2]);
    const unit = (match[3] ?? '').toLowerCase();
    if (kind === 'speed') {
      let next = value ?? 1;
      if (next < MARKUP_LIMITS.speed_min || next > MARKUP_LIMITS.speed_max) {
        warnings.push(`${match[0]}: speed is kept between ${MARKUP_LIMITS.speed_min} and ${MARKUP_LIMITS.speed_max}`);
        next = Math.min(MARKUP_LIMITS.speed_max, Math.max(MARKUP_LIMITS.speed_min, next));
      }
      speed = next;
      continue;
    }
    let ms = value === null ? MARKUP_LIMITS.pause_default_ms : unit === 's' ? value * 1000 : value;
    if (ms > MARKUP_LIMITS.pause_ms_max) {
      warnings.push(`${match[0]}: a pause is at most ${MARKUP_LIMITS.pause_ms_max / 1000} s`);
      ms = MARKUP_LIMITS.pause_ms_max;
    }
    ms = Math.round(ms);
    const previous = segments[segments.length - 1];
    if (previous) previous.pause_ms = Math.min(MARKUP_LIMITS.pause_ms_max, previous.pause_ms + ms);
    else segments.push({ text: '', speed, pause_ms: ms });
  }
  push(input.slice(last));
  const plain = plainParts.join('').replace(/[ \t]{2,}/g, ' ').trim();
  for (const segment of segments) segment.text = segment.text.replace(/[ \t]{2,}/g, ' ').trim();
  const kept = segments.filter((segment) => segment.text || segment.pause_ms);
  if (kept.length > MARKUP_LIMITS.segments_max) {
    warnings.push(`At most ${MARKUP_LIMITS.segments_max} pauses and speed changes are read; the rest of the text keeps the last speed`);
    const tail = kept.splice(MARKUP_LIMITS.segments_max - 1);
    const merged = tail.map((segment) => segment.text).filter(Boolean).join(' ');
    kept.push({ text: merged, speed: tail[0]?.speed ?? 1, pause_ms: tail[tail.length - 1]?.pause_ms ?? 0 });
  }
  return { plain, segments: structured || changed ? kept : null, warnings };
}

// ---- the voice library (`/v1/audio/voices`) -----------------------------------------------------------------------

export type VoiceSource = 'upload' | 'recording' | 'call' | 'job' | 'legacy';

/** A voice of the library: a clone (a cleaned reference sample, Chatterbox) or a blend (Kokoro voices by weight). */
export interface VoiceLibraryEntry {
  /** `v` + 8 hex digits for a clone (the avatar's id format), `b` + 8 hex digits for a blend. */
  id: string;
  type: 'clone' | 'blend';
  engine: VoiceEngine;
  name: string;
  description: string;
  /** Free text for a clone ("English"), a Kokoro language letter for a blend. */
  language: string;
  tags: string[];
  /** `you`: the caller's; `shared`: built-in or imported (no owner); `other`: an admin looking at somebody else's. */
  owner: 'you' | 'shared' | 'other';
  created_at: number | null;
  updated_at: number | null;
  /** Clone: seconds of clean speech kept. */
  seconds?: number;
  source?: VoiceSource;
  /** Clone: the "I have the right to use this voice" confirmation (null for voices made before it existed). */
  consent?: { given: boolean; at: number; by: string | null } | null;
  /** Blend: the parts, weights normalised. */
  mix?: VoiceMixPart[];
  /** Clone: URL of the cleaned reference sample (WAV). */
  sample_url?: string;
  /** URL that plays a short sample of the voice (clone: the reference; built-in and blend: a spoken sentence). */
  preview_url: string;
  /** Clone made of several recordings (a voice profile): counts, range and model state. Full details: `/profile`. */
  profile?: VoiceProfileSummary;
}

/** A built-in voice as `GET /v1/audio/voices` lists it in `data`. */
export interface BuiltinVoice {
  object: 'voice';
  id: string;
  name?: string;
  language?: string;
  gender?: string;
  /** OpenAI voice names: the Kokoro voice they stand for. */
  alias_of?: string;
  type?: 'builtin' | 'clone' | 'blend';
  engine?: VoiceEngine;
}

export interface VoiceLimits {
  max_voices: number;
  creates_per_hour: number;
  min_seconds: number;
  max_seconds: number;
  max_upload_bytes: number;
  accepted: string[];
}

/** `GET /v1/audio/voices`. */
export interface VoiceList {
  object: 'list';
  data: BuiltinVoice[];
  default: string;
  openai: Record<string, string>;
  response_formats: string[];
  source: string;
  /** The caller's clones and blends, and shared ones. */
  library: VoiceLibraryEntry[];
  limits: VoiceLimits;
  presets: EmotionPreset[];
  params: SpeechParamSpec[];
  languages: Record<string, string>;
  sample_rates: number[];
  /** Every engine, with this server's model for it and whether it can be used now. */
  engines?: (VoiceEngineInfo & { available: boolean; reason: string | null })[];
}

/** `POST /v1/audio/voices` (JSON; multipart sends the same fields with the audio as file field `file`). */
export interface VoiceCloneRequest {
  name: string;
  description?: string;
  language?: string;
  tags?: string[];
  /** Must be true: "I have the right to use this voice". */
  consent: boolean;
  /** `upload` (default) or `recording` (made in the browser): only recorded as the voice's source. */
  source?: 'upload' | 'recording';
  /** The audio (base64 or a data URL): wav, mp3, m4a, ogg, webm, flac. */
  audio?: string;
  /** Or a stretch of a finished speech job (or a sound job): seconds from the start. */
  from_job?: { job_id: string; start?: number; end?: number };
  /** Or what the caller said to the avatar during a call (its `session`). */
  from_call?: { session: string };
}

/** `POST /v1/audio/voices/blends`. */
export interface VoiceBlendRequest {
  name: string;
  description?: string;
  tags?: string[];
  /** 2 or 3 Kokoro voices. */
  mix: VoiceMixPart[];
  /** Kokoro language letter; default the first voice's. */
  language?: KokoroLanguage | '';
}

/** `PATCH /v1/audio/voices/{id}`. */
export interface VoicePatch {
  name?: string;
  description?: string;
  language?: string;
  tags?: string[];
  /** Blends only. */
  mix?: VoiceMixPart[];
}

/** Answer of a clone: the entry, plus advice about the sample. */
export interface VoiceCreated extends VoiceLibraryEntry {
  warnings: string[];
}
