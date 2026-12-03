/**
 * Translate (docs/TRANSLATE.md): a finished speech clip or song made again in another language, as a NEW job and
 * library item linked to the original by `parent_id`. The original is never changed.
 *
 *  - Speech: the clip's text (or a faster-whisper transcript when it has none) is translated by a language model of
 *    the pool, then spoken in the target language with the same voice. A cloned voice is spoken cross-lingually by an
 *    engine that clones in that language (Chatterbox Multilingual, CosyVoice 3, IndexTTS-2).
 *  - Songs: the lyrics are translated as singable lyrics (close syllable counts, section tags kept, rhyme where it
 *    can), with the literal meaning beside each line, then the song is made again with the same style, tempo, key,
 *    seed and singer: an ACE-Step cover of the original (keeps structure and melody as far as the model allows) or a
 *    fresh generation. A cloned singer voice is put back on afterwards (Seed-VC).
 *
 * Language lists are each model's own, not a wish list: where a model cannot sing or speak a language, the plan
 * names the go-between that can (another engine of the same studio) and says so.
 */
import { CHATTERBOX_MTL_LANGUAGES, COSYVOICE_LANGUAGES, engineInfo, type VoiceEngine } from './voice.js';

/** English names of every language any model below supports (ISO 639-1, plus `yue` Cantonese). */
export const LANGUAGE_NAMES: Record<string, string> = {
  ar: 'Arabic', az: 'Azerbaijani', bg: 'Bulgarian', bn: 'Bengali', ca: 'Catalan', cs: 'Czech', da: 'Danish', de: 'German',
  el: 'Greek', en: 'English', es: 'Spanish', fa: 'Persian', fi: 'Finnish', fr: 'French', he: 'Hebrew', hi: 'Hindi',
  hr: 'Croatian', ht: 'Haitian Creole', hu: 'Hungarian', id: 'Indonesian', is: 'Icelandic', it: 'Italian', ja: 'Japanese',
  ko: 'Korean', la: 'Latin', lt: 'Lithuanian', ms: 'Malay', ne: 'Nepali', nl: 'Dutch', no: 'Norwegian', pa: 'Punjabi',
  pl: 'Polish', pt: 'Portuguese', ro: 'Romanian', ru: 'Russian', sa: 'Sanskrit', sk: 'Slovak', sr: 'Serbian', sv: 'Swedish',
  sw: 'Swahili', ta: 'Tamil', te: 'Telugu', th: 'Thai', tl: 'Tagalog', tr: 'Turkish', uk: 'Ukrainian', ur: 'Urdu',
  vi: 'Vietnamese', yue: 'Cantonese', zh: 'Chinese',
};

export const languageName = (code: string): string => LANGUAGE_NAMES[code] ?? code;

/** ACE-Step 1.5 lyric languages (`acestep/constants.py` `VALID_LANGUAGES` at the pinned revision, `unknown` left out). */
export const ACE_STEP_LANGUAGES = [
  'ar', 'az', 'bg', 'bn', 'ca', 'cs', 'da', 'de', 'el', 'en', 'es', 'fa', 'fi', 'fr', 'he', 'hi', 'hr', 'ht', 'hu', 'id',
  'is', 'it', 'ja', 'ko', 'la', 'lt', 'ms', 'ne', 'nl', 'no', 'pa', 'pl', 'pt', 'ro', 'ru', 'sa', 'sk', 'sr', 'sv', 'sw',
  'ta', 'te', 'th', 'tl', 'tr', 'uk', 'ur', 'vi', 'yue', 'zh',
] as const;

/**
 * LeVo 2 (SongGeneration v2 large) lyric languages: the model table of the upstream README lists "zh, en, es, ja, etc.";
 * only the four it names are offered.
 */
export const LEVO_LANGUAGES = ['zh', 'en', 'es', 'ja'] as const;

/** Kokoro's pipeline letter for a language (Kokoro has voices of its own per language and cannot clone). */
export const KOKORO_LETTER: Record<string, string> = { en: 'a', es: 'e', fr: 'f', hi: 'h', it: 'i', pt: 'p' };
/** A built-in Kokoro voice per pipeline letter and gender, for a clip spoken by a Kokoro voice of another language. */
export const KOKORO_VOICE_FOR: Record<string, { f: string; m: string }> = {
  a: { f: 'af_heart', m: 'am_adam' }, b: { f: 'bf_emma', m: 'bm_george' }, e: { f: 'ef_dora', m: 'em_alex' },
  f: { f: 'ff_siwis', m: 'ff_siwis' }, h: { f: 'hf_alpha', m: 'hm_omega' }, i: { f: 'if_sara', m: 'im_nicola' },
  p: { f: 'pf_dora', m: 'pm_alex' },
};

/** `video`: a talking-head avatar video (its script spoken again and lip-synced; the avatar studio's own routes). */
export type TranslateKind = 'speech' | 'song' | 'video';
export type SongTranslateMode = 'cover' | 'fresh';
export type MusicTranslateEngine = 'ace' | 'levo';

/** One model's languages for translation, with where the list comes from. */
export interface TranslateModel {
  id: VoiceEngine | MusicTranslateEngine;
  kind: TranslateKind;
  label: string;
  languages: string[];
  /** Speaks a cloned voice in each of its languages. */
  clones: boolean;
  source: string;
}

export const TRANSLATE_MODELS: TranslateModel[] = [
  { id: 'kokoro', kind: 'speech', label: 'Kokoro', languages: Object.keys(KOKORO_LETTER), clones: false, source: 'Kokoro pipelines installed with the voice worker; built-in voices of each language' },
  { id: 'chatterbox', kind: 'speech', label: 'Chatterbox', languages: ['en'], clones: true, source: 'English-only model' },
  { id: 'chatterbox_mtl', kind: 'speech', label: 'Chatterbox Multilingual', languages: Object.keys(CHATTERBOX_MTL_LANGUAGES), clones: true, source: 'chatterbox-tts 0.1.4 mtl_tts.SUPPORTED_LANGUAGES' },
  { id: 'cosyvoice', kind: 'speech', label: 'CosyVoice 3', languages: Object.keys(COSYVOICE_LANGUAGES), clones: true, source: 'Fun-CosyVoice 3 model card (cross-lingual cloning)' },
  { id: 'indextts', kind: 'speech', label: 'IndexTTS-2', languages: ['zh', 'en'], clones: true, source: 'IndexTTS-2 model card (Chinese and English)' },
  { id: 'ace', kind: 'song', label: 'ACE-Step 1.5 XL', languages: [...ACE_STEP_LANGUAGES], clones: false, source: 'acestep/constants.py VALID_LANGUAGES' },
  { id: 'levo', kind: 'song', label: 'LeVo 2', languages: [...LEVO_LANGUAGES], clones: false, source: 'SongGeneration README model table (v2 large: zh, en, es, ja)' },
];

export function translateModel(id: string): TranslateModel | null {
  return TRANSLATE_MODELS.find((model) => model.id === id) ?? null;
}

/** The languages one model speaks or sings (codes), from `TRANSLATE_MODELS`; empty for an unknown id. */
export function modelLanguages(id: string): string[] {
  return translateModel(id)?.languages ?? [];
}

/** What speaks: the engine of the original and whether its voice is built in, a library clone or a Kokoro blend. */
export interface VoiceTranslateSource {
  engine: VoiceEngine;
  voiceType: 'builtin' | 'clone' | 'blend';
}

const CLONE_ORDER: VoiceEngine[] = ['chatterbox_mtl', 'cosyvoice', 'indextts'];
const voiceFamily = (engine: string): string => (engine === 'chatterbox_mtl' ? 'chatterbox' : engine);

/**
 * The voice engine that speaks `language` for a voice of `source`: its own engine when it can, else a stand-in of the
 * same kind (a cloned voice stays cloned: Chatterbox Multilingual, then CosyVoice 3, then IndexTTS-2). `installed`
 * says which engines this server has. `requested` is a caller's pick (null when it cannot). Null: nothing installed
 * can. Throws `Error` for an engine id that does not exist. Used by speech translation and the avatar's.
 */
export function voiceEngineForLanguage(source: VoiceTranslateSource, language: string, installed: (engine: VoiceEngine) => boolean, requested?: string): TranslateTarget | null {
  const can = (engine: VoiceEngine): boolean => installed(engine) && modelLanguages(engine).includes(language) && (source.voiceType !== 'clone' || engineInfo(engine)?.clones === true) && !(engine === 'indextts' && source.voiceType !== 'clone') && !(source.voiceType === 'blend' && engine !== 'kokoro');
  let order: VoiceEngine[];
  if (source.voiceType === 'clone') order = [source.engine, ...CLONE_ORDER];
  else if (source.voiceType === 'blend') order = ['kokoro'];
  else order = [source.engine, 'chatterbox_mtl', 'kokoro', 'cosyvoice'];
  if (requested !== undefined) {
    const speech = TRANSLATE_MODELS.filter((m) => m.kind === 'speech').map((m) => m.id);
    if (!speech.includes(requested as VoiceEngine)) throw new Error(`engine must be one of ${speech.join(', ')}`);
    order = [requested as VoiceEngine];
  }
  const engine = order.find(can);
  if (!engine) return null;
  const label = engineInfo(engine)?.label ?? engine;
  const name = languageName(language);
  const goBetween = engine !== source.engine;
  let note: string | null = null;
  if (goBetween) {
    const own = engineInfo(source.engine)?.label ?? source.engine;
    note = source.voiceType === 'clone' ? `${own} cannot speak ${name}: ${label} speaks it in the same cloned voice.` : `${own} cannot speak ${name}: ${label} speaks it with its own voice.`;
    if (voiceFamily(engine) !== voiceFamily(source.engine)) note += ' Emotion settings of the original engine are left out.';
  } else if (engine === 'kokoro') note = `Kokoro's ${name} pipeline, same voice (for a native accent pick a ${name} voice).`;
  return { language, name, engine, engine_label: label, go_between: goBetween, note };
}

/** Every language a voice of `source` can be spoken in (`from`, its own language, left out), by name. */
export function voiceTranslateTargets(source: VoiceTranslateSource, installed: (engine: VoiceEngine) => boolean, from: string | null): TranslateTarget[] {
  const codes = new Set(TRANSLATE_MODELS.filter((m) => m.kind === 'speech').flatMap((m) => m.languages));
  const out: TranslateTarget[] = [];
  for (const code of codes) {
    if (code === from) continue;
    const target = voiceEngineForLanguage(source, code, installed);
    if (target) out.push(target);
  }
  return out.sort((a, b) => a.name.localeCompare(b.name));
}

/** A stretch of speech with its timing (seconds), as a script, a transcript or an avatar's lines carry it. */
export interface TimedSegment {
  start: number;
  end: number;
  text: string;
  /** Who says it (scripts with several voices); passed through unchanged. */
  speaker?: string;
  /** Each word's own time, when the listener was asked for them (lyric videos). */
  words?: { start: number; end: number; text: string }[];
}

/** One language a clip or song can be translated into, and how. */
export interface TranslateTarget {
  language: string;
  name: string;
  /** The engine that will speak or sing it. */
  engine: string;
  engine_label: string;
  /** Song only: cover (ACE-Step, keeps the melody) or fresh (generated again). */
  mode?: SongTranslateMode;
  /** True when the original engine cannot do this language and another one stands in. */
  go_between: boolean;
  /** Plain words about what changes (another engine, another built-in voice, a licence). */
  note: string | null;
}

/** `GET /v1/jobs/{id}/translate`: what this clip or song can become. */
export interface TranslateOptions {
  job_id: string;
  kind: TranslateKind;
  /** Song: false for an instrumental (`reason` says why nothing can be translated). */
  translatable: boolean;
  reason: string | null;
  source_engine: string;
  /** The language of the source text when known (detected or as recorded). */
  source_language: string | null;
  /** The text that would be translated (null: it is transcribed first). */
  source_text: string | null;
  targets: TranslateTarget[];
  /** Songs: the modes this song allows (cover needs ACE-Step on the server). */
  modes?: SongTranslateMode[];
}

/** One line of translated lyrics with its literal meaning (a section tag has `tag` and no text). */
export interface TranslatedLine {
  tag?: string;
  sung?: string;
  literal?: string;
  /** Syllables of the original and the sung line (counted, approximate). */
  syllables_source?: number;
  syllables?: number;
}

/** `POST /v1/jobs/{id}/translate/preview`: the translation, to read and edit before it is made. */
export interface TranslatePreview {
  job_id: string;
  kind: TranslateKind;
  language: string;
  source_language: string | null;
  source_text: string;
  /** What will be spoken or sung (lyrics with their section tags). */
  text: string;
  /** Songs: line by line, the sung line and its literal meaning. */
  lines?: TranslatedLine[];
  target: TranslateTarget;
  model: string;
}

/** `POST /v1/jobs/{id}/translate`. */
export interface TranslateRequest {
  /** Target language code (`es`, `fr`, ...), from the job's `targets`. */
  language: string;
  /** Another engine of the job's studio that can do the language (default: the plan's pick). */
  engine?: string;
  /** Songs: cover (default where ACE-Step can) or fresh. */
  mode?: SongTranslateMode;
  /** The translated text or lyrics, as reviewed (the "edit first" path). Left out: translated on the server. */
  text?: string;
  /** Songs, cover: 0 (close to the original) to 1, default 0.5. */
  strength?: number;
  /** Name of the new item; default "<name> (<Language>)". */
  name?: string;
}

/** Languages whose sung syllables merge across words (synalepha: "de amor" is sung as 2, not 3). */
const SYNALEPHA = new Set(['es', 'it', 'pt', 'ca']);
const VOWEL_END = /[aeiouáéíóúàèìòùâêîôûäëïöüãõy]$/i;
const VOWEL_START = /^h?[aeiouáéíóúàèìòùâêîôûäëïöüãõ]/i;

/**
 * Syllables of a line, roughly (vowel groups; CJK characters count one each). Used to keep sung lines singable.
 * `language`: Spanish, Italian, Portuguese and Catalan count a vowel that ends a word and one that starts the next as
 * one sung syllable, as singers do.
 */
export function countSyllables(line: string, language?: string | null): number {
  const text = line.toLowerCase().replace(/\[[^\]]*\]/g, ' ');
  let count = 0;
  const merge = language ? SYNALEPHA.has(language) : false;
  let previous = '';
  for (const word of text.split(/[\s\-–—]+/)) {
    const bare = word.replace(/[^\p{L}']/gu, '');
    if (merge && previous && bare && VOWEL_END.test(previous) && VOWEL_START.test(bare)) count -= 1;
    if (bare) previous = bare;
    if (!word) continue;
    const cjk = word.match(/[぀-ヿ㐀-鿿가-힯]/g);
    if (cjk) {
      count += cjk.length;
      continue;
    }
    const letters = word.replace(/[^\p{L}']/gu, '');
    if (!letters) continue;
    const groups = letters.match(/[aeiouyáéíóúàèìòùâêîôûäëïöüãõåæøœіїєыэюяаеиоуё]+/giu);
    let n = groups ? groups.length : 1;
    // English silent final e ("make"), but not "-le" ("little").
    if (n > 1 && /[^aeiouy]e$/.test(letters) && !/le$/.test(letters)) n -= 1;
    count += Math.max(1, n);
  }
  return count;
}
