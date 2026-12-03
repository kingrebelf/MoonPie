/**
 * Translate a finished speech clip or song into another language (docs/TRANSLATE.md, shared contract
 * packages/shared/src/translate.ts). The result is a NEW job linked to the original by `parent_id`; the original is
 * never touched.
 *
 * Routes (scope `voice` for speech, `sound` for songs; the language model is used on the caller's behalf, queued and
 * accounted like a chat request):
 *  - `GET  /v1/translate/languages`       every model's languages, and which are installed;
 *  - `GET  /v1/jobs/{id}/translate`       what this clip or song can become (languages, engines, go-betweens);
 *  - `POST /v1/jobs/{id}/translate/preview` the translation to read and edit, nothing made;
 *  - `POST /v1/jobs/{id}/translate`       make it: answered at once with the new job, which is first "prepared"
 *    (transcribed when there is no text, then translated by the LLM) and then spoken or sung by its worker.
 *
 * The new job is built at once by the studio's own builders (speech, song, cover) with the source text standing in,
 * so every check (engine installed, voice allowed, quota) answers the request; the preparer `translate` only swaps
 * the text for its translation. A restart picks a waiting translation up again (preparers are kept by name).
 */
import {
  ACE_STEP_LANGUAGES, KOKORO_LETTER, parseSpeechMarkup, LEVO_LANGUAGES, TRANSLATE_MODELS, countSyllables, engineInfo, languageName,
  type SongTranslateMode, type TranslateKind, type TranslateOptions, type TranslatePreview, type TranslateTarget,
  type TranslatedLine, type VoiceEngine, type VoiceTranslateSource, type TimedSegment, voiceEngineForLanguage, voiceTranslateTargets,
} from '@moonpie/shared';
import { randomId } from '../util/crypto.js';
import { principalAllows, type Principal } from '../auth/principal.js';
import { ApiError } from '../http/errors.js';
import type { RouteContext, RouteDef } from '../http/registry.js';
import { API_PROFILES } from '../http/registry.js';
import { isRecord } from '../util/misc.js';
import type { Api } from './api.js';
import type { JobRecord } from './jobs.js';
import { MUSIC_ENGINES, VOICE_SWAP_MODEL, type Caller, type VoiceSwapVoice } from './kinds.js';
import { engineModel, type ResolvedVoice } from './voices.js';

export const TRANSLATE_PREPARER = 'translate';
/** Longest text a speech job speaks (as `POST /v1/audio/speech`). */
const SPEECH_MAX = 4096;
const LYRICS_MAX = 8000;
const LLM_TIMEOUT_MS = 300_000;
const STT_TIMEOUT_MS = 600_000;
/** Speech controls kept when the engine changes (they mean the same on every engine). */
const COMMON_SPEECH = ['speed', 'pitch', 'tone', 'gain', 'sample_rate', 'normalize', 'loudness_lufs', 'trim_silence', 'pad_ms', 'seed'];
/** Speech controls of one engine family, kept only while the clip stays on that family. */
const FAMILY_SPEECH: Record<string, string[]> = {
  chatterbox: ['preset', 'exaggeration', 'cfg_weight', 'temperature', 'top_p', 'min_p', 'repetition_penalty'],
  cosyvoice: ['instruct'],
  indextts: ['emotion', 'emotion_text', 'emotion_alpha', 'emotion_random', 'top_k', 'num_beams'],
  kokoro: ['preset'],
};
const family = (engine: string): string => (engine === 'chatterbox_mtl' ? 'chatterbox' : engine);

const unprocessable = (message: string, param?: string): ApiError => new ApiError(422, 'invalid_request', message, param ? { param } : {});
const str = (value: unknown): string => (typeof value === 'string' ? value : '');

// ---- planning (pure) --------------------------------------------------------------------------------------------

export type SpeechSource = VoiceTranslateSource;

/** `voiceEngineForLanguage` (shared) with a bad engine answered as 422 `param: "engine"`. */
export function speechEngineFor(source: SpeechSource, language: string, installed: (engine: VoiceEngine) => boolean, requested?: string): TranslateTarget | null {
  try {
    return voiceEngineForLanguage(source, language, installed, requested);
  } catch (error) {
    throw unprocessable((error as Error).message, 'engine');
  }
}

export const speechTargets = voiceTranslateTargets;

export interface SongSource {
  /** The engine that made the song (`upload`: a song the caller brought, only covers can remake it). */
  engine: 'ace' | 'levo' | 'upload';
  hasAudio: boolean;
}

/** The engine and mode that sing `language` (cover by ACE-Step when it can; LeVo stays LeVo when it can). */
export function songPlanFor(source: SongSource, language: string, installed: (engine: 'ace' | 'levo') => boolean, requested?: { mode?: SongTranslateMode; engine?: string }): TranslateTarget | null {
  const ace = installed('ace') && (ACE_STEP_LANGUAGES as readonly string[]).includes(language);
  const levo = installed('levo') && (LEVO_LANGUAGES as readonly string[]).includes(language);
  const name = languageName(language);
  const make = (engine: 'ace' | 'levo', mode: SongTranslateMode): TranslateTarget => {
    const goBetween = source.engine !== 'upload' && engine !== source.engine;
    let note: string | null = null;
    if (goBetween) note = `${MUSIC_ENGINES[source.engine as 'ace' | 'levo'].label} cannot ${mode === 'cover' ? 'cover a song' : `sing ${name}`}: ${MUSIC_ENGINES[engine].label} ${mode === 'cover' ? 'covers it' : 'makes it again'} (style, tempo, key and seed kept${source.engine === 'levo' ? '; the song stays personal use only' : ''}).`;
    else if (mode === 'cover') note = 'A cover of the original: same structure and, as far as the model allows, the same melody.';
    else note = 'Made again with the same style, tempo, key and seed: a new melody.';
    return { language, name, engine, engine_label: MUSIC_ENGINES[engine].label, mode, go_between: goBetween, note };
  };
  const wantMode = requested?.mode;
  const wantEngine = requested?.engine;
  if (wantEngine !== undefined && wantEngine !== 'ace' && wantEngine !== 'levo') throw unprocessable('engine must be ace or levo', 'engine');
  if (wantMode !== undefined && wantMode !== 'cover' && wantMode !== 'fresh') throw unprocessable('mode must be cover or fresh', 'mode');
  if (wantMode === 'cover' || wantEngine === 'ace' && wantMode !== 'fresh' && source.hasAudio) {
    if (wantEngine === 'levo') throw unprocessable('Only ACE-Step makes covers', 'engine');
    return ace && source.hasAudio ? make('ace', 'cover') : null;
  }
  if (wantMode === 'fresh' || wantEngine !== undefined) {
    if (source.engine === 'upload') return null; // nothing to make a song from but its audio
    const engine = wantEngine ?? (source.engine === 'levo' && levo ? 'levo' : 'ace');
    if (engine === 'levo') return levo ? make('levo', 'fresh') : null;
    return ace ? make('ace', 'fresh') : null;
  }
  // Defaults: an ACE song is covered (keeps its melody); a LeVo song is made again by LeVo when it sings the language.
  if (source.engine === 'levo' && levo) return make('levo', 'fresh');
  if (ace && source.hasAudio) return make('ace', 'cover');
  if (source.engine !== 'upload' && ace) return make('ace', 'fresh');
  return null;
}

export function songTargets(source: SongSource, installed: (engine: 'ace' | 'levo') => boolean, from: string | null): TranslateTarget[] {
  const codes = new Set<string>([...ACE_STEP_LANGUAGES, ...LEVO_LANGUAGES]);
  const out: TranslateTarget[] = [];
  for (const code of codes) {
    if (code === from) continue;
    const plan = songPlanFor(source, code, installed);
    if (plan) out.push(plan);
  }
  return out.sort((a, b) => a.name.localeCompare(b.name));
}

// ---- the language model -----------------------------------------------------------------------------------------

/** Messages that translate spoken text. */
export function speechMessages(text: string, language: string, from: string | null): { role: 'system' | 'user'; content: string }[] {
  const target = languageName(language);
  return [
    {
      role: 'system',
      content: [
        `You translate scripts for voice-over into ${target}. Write natural, spoken ${target} that a native speaker would say aloud.`,
        'Keep the meaning, tone, register and every fact; keep names, brands and numbers (write numbers the way they are said when that reads better).',
        'Keep about the same length, so it takes about as long to say. Keep paragraph breaks.',
        `Answer with the ${target} text only: no notes, no quotes, no title, nothing in another language.`,
      ].join(' '),
    },
    { role: 'user', content: `${from ? `Source language: ${languageName(from)}.\n` : ''}Translate into ${target}:\n\n${text}` },
  ];
}

const TAG_LINE = /^\s*\[[^\]\n]{1,40}\]\s*$/;

/** The lyrics as numbered lines with their syllable counts (tags kept as they are), for the prompt. */
export function lyricLines(lyrics: string, language?: string | null): { tag?: string; text?: string; syllables?: number }[] {
  const out: { tag?: string; text?: string; syllables?: number }[] = [];
  for (const raw of lyrics.replace(/\r\n?/g, '\n').split('\n')) {
    const line = raw.trim();
    if (!line) continue;
    if (TAG_LINE.test(line)) out.push({ tag: line });
    else out.push({ text: line, syllables: countSyllables(line, language) });
  }
  return out;
}

/** Messages that translate lyrics as lyrics: singable, close in syllables, tags kept, literal meaning beside. */
export function lyricsTranslateMessages(lyrics: string, language: string, from: string | null, style: string): { role: 'system' | 'user'; content: string }[] {
  const target = languageName(language);
  const source = from ? languageName(from) : 'the original language';
  let n = 0;
  const numbered = lyricLines(lyrics, from).map((l) => (l.tag ? l.tag : `${(n += 1)}. (${l.syllables} syllables) ${l.text}`)).join('\n');
  return [
    {
      role: 'system',
      content: [
        `You are a professional lyricist who adapts songs into ${target} so they can be SUNG to the same melody.`,
        'This is a singable adaptation, not a literal translation: keep the meaning and the images of each line, but choose words that fit the music.',
        'Rules: one sung line for every numbered line, in the same order. Keep each sung line within about 1-2 syllables of the original count,',
        'with stressed syllables on similar beats. Rhyme where the original rhymes, if it does not cost the sense. Keep repeated lines (choruses) repeated identically.',
        `Section tags such as [Verse] or [Chorus] stay exactly as they are, in English. Write the sung lines in ${target} only.`,
        `For each line also give "literal": a plain, literal translation of YOUR sung line back into ${source}, so the singer knows what it means.`,
        'Answer with JSON only: {"lines": [{"tag": "[Verse]"}, {"n": 1, "sung": "...", "literal": "..."}, ...]} with every tag and every numbered line.',
      ].join(' '),
    },
    { role: 'user', content: `${style ? `Style of the song: ${style}\n` : ''}Adapt these lyrics into singable ${target}:\n\n${numbered}` },
  ];
}

/** The text of a chat answer, without a thinking block. */
export function answerText(body: unknown): string {
  const content = (body as { choices?: { message?: { content?: unknown } }[] })?.choices?.[0]?.message?.content;
  let text = typeof content === 'string' ? content : '';
  text = text.replace(/<think>[\s\S]*?<\/think>/g, '').replace(/^\s*<\/think>/, '');
  return text.trim();
}

/** Spoken text from an answer: no fences, quotes or "Translation:" label around it. */
export function cleanSpeech(text: string): string {
  let out = text.replace(/^```[a-z]*\n?|```$/g, '').trim();
  out = out.replace(/^(translation|traducción|traduction|übersetzung)\s*:\s*/i, '');
  if (/^["“«].*["”»]$/s.test(out) && !/["“«]/.test(out.slice(1, -1))) out = out.slice(1, -1).trim();
  return out;
}

function firstJson(text: string): Record<string, unknown> | null {
  const start = text.indexOf('{');
  if (start < 0) return null;
  for (let end = text.lastIndexOf('}'); end > start; end = text.lastIndexOf('}', end - 1)) {
    try {
      const parsed: unknown = JSON.parse(text.slice(start, end + 1));
      if (isRecord(parsed)) return parsed;
    } catch {
      // try a shorter span
    }
  }
  return null;
}

/**
 * The adapted lyrics from an answer, aligned to the source: tags from the source where the model dropped them, each
 * sung line with its literal meaning and both syllable counts. Falls back to the answer as plain lyrics.
 */
export function parseLyricsTranslation(text: string, source: string, language?: string | null): { lyrics: string; lines: TranslatedLine[] } {
  const src = lyricLines(source);
  const json = firstJson(text);
  const got = json && Array.isArray(json.lines) ? json.lines.filter(isRecord) : null;
  if (!got || got.length === 0) {
    const plain = cleanSpeech(text);
    const lines: TranslatedLine[] = lyricLines(plain).map((l) => (l.tag ? { tag: l.tag } : { sung: l.text ?? '', syllables: countSyllables(l.text ?? '', language) }));
    return { lyrics: plain, lines };
  }
  const sung = got.filter((l) => typeof l.sung === 'string' && l.sung.trim());
  const lines: TranslatedLine[] = [];
  let i = 0;
  for (const s of src) {
    if (s.tag) {
      lines.push({ tag: s.tag });
      continue;
    }
    const next = sung[i];
    i += 1;
    const line = next ? str(next.sung).trim() : '';
    lines.push({ sung: line, literal: next ? str(next.literal).trim() : '', syllables_source: s.syllables ?? 0, syllables: line ? countSyllables(line, language) : 0 });
  }
  // Lines the model added past the source: kept (some languages need a line split in two).
  for (; i < sung.length; i += 1) {
    const line = str(sung[i]?.sung).trim();
    lines.push({ sung: line, literal: str(sung[i]?.literal).trim(), syllables: countSyllables(line, language) });
  }
  const lyrics = lines.filter((l) => l.tag || l.sung).map((l, n, all) => (l.tag ? `${n > 0 && !all[n - 1]?.tag ? '\n' : ''}${l.tag}` : l.sung)).join('\n').trim();
  return { lyrics, lines };
}

/** Messages that translate timed segments, one by one, each to fit about the time the original takes. */
export function segmentMessages(segments: readonly TimedSegment[], language: string, from: string | null): { role: 'system' | 'user'; content: string }[] {
  const target = languageName(language);
  const numbered = segments.map((seg, i) => `${i + 1}. (${Math.max(0, seg.end - seg.start).toFixed(1)} s) ${seg.text}`).join('\n');
  return [
    {
      role: 'system',
      content: [
        `You translate timed voice-over lines into ${target} for dubbing. Write natural, spoken ${target}.`,
        'Translate every numbered line separately, in the same order, never merging or splitting lines. Each translation must fit in about the time given for its line when spoken at a natural pace: shorten wording rather than run over.',
        'Keep names, brands and numbers.',
        'Answer with JSON only: {"segments": [{"n": 1, "text": "..."}, ...]} with one entry per numbered line.',
      ].join(' '),
    },
    { role: 'user', content: `${from ? `Source language: ${languageName(from)}.\n` : ''}Translate into ${target}:\n\n${numbered}` },
  ];
}

/** The translated segments, with the source's timing (and speaker); null when the answer does not have one per line. */
export function parseSegmentTranslation(text: string, source: readonly TimedSegment[]): TimedSegment[] | null {
  const json = firstJson(text);
  const got = json && Array.isArray(json.segments) ? json.segments.filter(isRecord) : null;
  if (!got || got.length !== source.length) return null;
  const byN = new Map<number, string>();
  got.forEach((entry, i) => byN.set(typeof entry.n === 'number' ? entry.n : i + 1, str(entry.text).trim()));
  const out: TimedSegment[] = [];
  for (let i = 0; i < source.length; i += 1) {
    const seg = source[i] as TimedSegment;
    const line = byN.get(i + 1);
    if (line === undefined || (!line && seg.text.trim())) return null;
    out.push({ ...seg, text: line });
  }
  return out;
}

/** `TranslateService.translateSource` input: one of `text`, `segments` or `job_id`, and the target `language`. */
export interface TranslateSourceInput {
  /** Target language code (`es`). */
  language: string;
  /** Plain text to translate. */
  text?: string;
  /** Timed lines: translated one by one, each keeps its `start`, `end` and `speaker`. */
  segments?: TimedSegment[];
  /** A finished speech clip or song the principal may see: its text (transcribed when it has none). */
  job_id?: string;
  /** Source language when known; detected or left to the model otherwise. */
  from?: string | null;
  /** `speech` (default) and `video` translate spoken text; `song` writes singable lyrics with their literal meaning. */
  kind?: TranslateKind;
  /** Songs: the style line, for the lyricist. */
  style?: string;
  incognito?: boolean;
  signal?: AbortSignal;
}

/** What `translateSource` answers. */
export interface TranslatedSource {
  language: string;
  source_language: string | null;
  source_text: string;
  /** The translation (segments joined by a space when segments were given). */
  text: string;
  segments?: TimedSegment[];
  lines?: TranslatedLine[];
  /** The language model that translated. */
  model: string;
}

/** Segments per language-model call: long scripts go in batches, so each answer stays one entry per line. */
const SEGMENT_BATCH = 40;

// ---- the service ------------------------------------------------------------------------------------------------

interface TranslateMeta {
  from: string;
  kind: TranslateKind;
  language: string;
  source_language: string | null;
  /** The text to translate (null: transcribe `transcribe_path` first). */
  source_text: string | null;
  transcribe_path: string | null;
  /** The translation, given by the caller or written by the preparer. */
  text: string | null;
  lines?: TranslatedLine[];
  engine: string;
  mode?: SongTranslateMode;
  style?: string;
  model?: string | null;
  go_between: boolean;
  note: string | null;
}

interface Plan {
  kind: TranslateKind;
  record: JobRecord;
  /** For songs: the song remade (a voice swap's own source song when there is one). */
  base: JobRecord;
  sourceText: string | null;
  sourceLanguage: string | null;
  transcribePath: string | null;
  speech?: SpeechSource & { voice: ResolvedVoice | null };
  song?: SongSource & { swap: { voice: string; similarity: number; pitch: 'auto' | number; quality: 'fast' | 'high' } | null; style: string };
}

export class TranslateService {
  constructor(private readonly api: Api) {}

  private get jobs() {
    return this.api.jobs;
  }

  // ---- what a job can become ----------------------------------------------------------------------------------

  private installedVoice = (engine: VoiceEngine): boolean => this.api.pool.hasGenerator(engineModel(engine, this.api.config().voice_model, this.api.config().voice_engines));
  private installedMusic = (engine: 'ace' | 'levo'): boolean => this.api.pool.hasGenerator(MUSIC_ENGINES[engine].model);

  /** Reads what is needed to translate `record` (a finished speech clip or song the caller may see). */
  private plan(principal: Principal | null, record: JobRecord): Plan {
    if (record.state !== 'succeeded') throw new ApiError(409, 'conflict', 'Only a finished clip or song can be translated');
    if (record.params.meta.hidden === true) throw unprocessable('This job is a helper of another one; translate that one');
    const pub = record.params.public;
    const result = record.params.result ?? {};
    if (record.kind === 'voice') {
      if ((record.params.meta.logical_op ?? record.params.op) !== 'speech') throw unprocessable('Only speech clips can be translated (narrations: translate the script and speak it again)');
      const engine = (str(pub.engine) || 'kokoro') as VoiceEngine;
      if (!engineInfo(engine)) throw unprocessable(`This clip was spoken by an engine this server does not know (${engine})`);
      let voice: ResolvedVoice | null = null;
      try {
        voice = this.api.voices?.resolve(principal, str(pub.voice) || null) ?? null;
      } catch {
        throw new ApiError(409, 'conflict', `The voice of this clip (${str(pub.voice_name) || str(pub.voice)}) is no longer in your library`);
      }
      const raw = str(pub.input);
      const plain = raw ? parseSpeechMarkup(raw, 'strip', []).plain || raw : '';
      const format = str(pub.response_format) || 'mp3';
      const audio = this.jobs.file(record, `speech.${format}`);
      return {
        kind: 'speech', record, base: record, sourceText: plain.trim() || null, sourceLanguage: this.speechLanguage(pub),
        transcribePath: plain.trim() ? null : audio,
        speech: { engine, voiceType: voice?.type ?? 'builtin', voice },
      };
    }
    if (record.kind !== 'music') throw unprocessable('Only speech clips and songs can be translated');
    // A song sung again in a library voice: its source song is remade and the voice put back on.
    let base = record;
    let swap: NonNullable<Plan['song']>['swap'] = null;
    if (record.model === VOICE_SWAP_MODEL || record.params.meta.logical_op === 'voice') {
      swap = { voice: str(pub.singer_voice), similarity: typeof pub.similarity === 'number' ? pub.similarity : 0.7, pitch: typeof pub.pitch === 'number' ? pub.pitch : 'auto', quality: pub.quality === 'fast' ? 'fast' : 'high' };
      const from = str(pub.source_job_id);
      const parent = from ? this.jobs.get(from) : null;
      if (parent && parent.state === 'succeeded' && this.jobs.visible(principal, parent) && this.jobs.file(parent, 'audio.wav')) base = parent;
    }
    const bpub = base.params.public;
    const bres = base.params.result ?? {};
    if (bpub.instrumental === true || bres.instrumental === true || result.instrumental === true) {
      throw unprocessable('This song is an instrumental: it has no words to translate');
    }
    const lyrics = str(bres.lyrics).trim() || str(bpub.lyrics).trim() || str(result.lyrics).trim() || str(pub.lyrics).trim();
    const engine = base.model === MUSIC_ENGINES.levo.model ? 'levo' : base.model === MUSIC_ENGINES.ace.model ? 'ace' : 'upload';
    const audio = this.jobs.file(base, 'audio.wav');
    const vocals = this.jobs.file(base, 'vocals.wav') ?? this.jobs.file(record, 'vocals.wav');
    const style = str(bpub.prompt).trim();
    const language = str(bres.language) && str(bres.language) !== 'unknown' ? str(bres.language) : null;
    return {
      kind: 'song', record, base, sourceText: lyrics || null, sourceLanguage: language, transcribePath: lyrics ? null : (vocals ?? audio),
      song: { engine, hasAudio: audio !== null, swap, style },
    };
  }

  private speechLanguage(pub: Record<string, unknown>): string | null {
    const lang = str(pub.language);
    if (lang.length === 2 && /^[a-z]+$/.test(lang)) return lang;
    // A Kokoro accent letter.
    const fromLetter = Object.entries(KOKORO_LETTER).find(([, letter]) => letter === lang)?.[0];
    if (fromLetter) return fromLetter;
    if (str(pub.engine) === 'chatterbox') return 'en';
    // A built-in Kokoro voice's first letter is its language (af_heart: American English).
    if ((str(pub.engine) || 'kokoro') === 'kokoro' && /^[a-z][fm]_/.test(str(pub.voice))) {
      const letter = str(pub.voice)[0] === 'b' ? 'a' : str(pub.voice)[0];
      return Object.entries(KOKORO_LETTER).find(([, l]) => l === letter)?.[0] ?? null;
    }
    return null;
  }

  private targets(plan: Plan): TranslateTarget[] {
    if (plan.speech) return speechTargets(plan.speech, this.installedVoice, plan.sourceLanguage);
    return songTargets(plan.song as SongSource, this.installedMusic, plan.sourceLanguage);
  }

  private target(plan: Plan, language: string, input: Record<string, unknown>): TranslateTarget {
    const requestedEngine = typeof input.engine === 'string' && input.engine ? input.engine : undefined;
    const requestedMode = typeof input.mode === 'string' && input.mode ? (input.mode as SongTranslateMode) : undefined;
    const target = plan.speech
      ? speechEngineFor(plan.speech, language, this.installedVoice, requestedEngine)
      : songPlanFor(plan.song as SongSource, language, this.installedMusic, { ...(requestedMode ? { mode: requestedMode } : {}), ...(requestedEngine ? { engine: requestedEngine } : {}) });
    if (!target) {
      const what = plan.kind === 'speech' ? 'speak' : 'sing';
      throw unprocessable(`No engine on this server can ${what} ${languageName(language)}${requestedEngine || requestedMode ? ' that way' : ''} for this ${plan.kind === 'speech' ? 'clip' : 'song'} (see GET /v1/jobs/${plan.record.id}/translate)`, 'language');
    }
    return target;
  }

  options(principal: Principal, id: string): TranslateOptions {
    const record = this.api.job(principal, id, ['voice', 'music'], 'Unknown clip or song id');
    let plan: Plan;
    try {
      plan = this.plan(principal, record);
    } catch (error) {
      if (error instanceof ApiError && error.status === 422 && record.kind === 'music') {
        return { job_id: record.id, kind: 'song', translatable: false, reason: error.message, source_engine: record.model, source_language: null, source_text: null, targets: [] };
      }
      throw error;
    }
    const modes: SongTranslateMode[] = [];
    if (plan.song) {
      if (plan.song.hasAudio && this.installedMusic('ace')) modes.push('cover');
      if (plan.song.engine !== 'upload') modes.push('fresh');
    }
    return {
      job_id: record.id, kind: plan.kind, translatable: true, reason: null,
      source_engine: plan.speech?.engine ?? plan.song?.engine ?? record.model,
      source_language: plan.sourceLanguage, source_text: plan.sourceText, targets: this.targets(plan),
      ...(plan.song ? { modes } : {}),
    };
  }

  // ---- the work itself ----------------------------------------------------------------------------------------

  private language(input: Record<string, unknown>): string {
    const language = typeof input.language === 'string' ? input.language.trim().toLowerCase() : '';
    if (!/^[a-z]{2,3}$/.test(language)) throw unprocessable('language must be a language code such as "es" or "fr"', 'language');
    return language;
  }

  private llmModel(kind: TranslateKind): string | undefined {
    return kind === 'song' ? (this.api.config().music_lyrics_model ?? undefined) : undefined;
  }

  /** Transcribe a file with faster-whisper (a hidden job, deleted afterwards). */
  async transcribe(caller: Caller, parent: JobRecord | null, path: string, signal?: () => boolean): Promise<{ text: string; language: string | null }> {
    const model = this.api.config().voice_model;
    if (!this.api.pool.hasGenerator(model)) throw new ApiError(503, 'model_unavailable', 'This needs a transcription first, and the voice worker (faster-whisper) is not installed on this server');
    const job = this.jobs.submit({
      id: this.jobs.newId('voice'), kind: 'voice', model, op: 'stt',
      spec: { audio: { path }, format: 'auto' },
      public: { op: 'transcription', for: 'translate' },
      meta: { hidden: true, logical_op: 'stt', ...(parent ? { parent_id: parent.id } : {}) },
      principal: caller.principal, cls: caller.cls, incognito: caller.incognito ?? null,
      ...(parent ? { owner: { keyId: parent.keyId, userId: parent.userId } } : {}),
    });
    const tick = setInterval(() => {
      if (signal?.() && this.jobs.isActive(job.id)) void this.jobs.cancel(job.id).catch(() => undefined);
    }, 1000);
    let done: JobRecord;
    try {
      done = await this.jobs.wait(job.id, STT_TIMEOUT_MS);
    } finally {
      clearInterval(tick);
    }
    try {
      if (done.state !== 'succeeded') throw new ApiError(502, 'upstream_error', `The transcription failed: ${done.error?.message ?? done.state}`);
      return { text: str(done.params.result.text).trim(), language: str(done.params.result.language) || null };
    } finally {
      if (!this.jobs.isActive(done.id)) {
        try {
          this.jobs.remove(done);
        } catch {
          // already gone
        }
      }
    }
  }

  /** One chat completion as `principal` (queued and accounted like a chat request). */
  private async chat(principal: Principal, kind: TranslateKind, messages: { role: string; content: string }[], maxTokens: number, incognito: boolean, signal: AbortSignal): Promise<{ text: string; model: string }> {
    const admission = this.api.ctx.llm.admit(principal, this.llmModel(kind), 'interactive');
    const result = await this.api.ctx.llm.runJson({
      admission,
      requestId: `req_trl${randomId(17)}`,
      route: '/v1/jobs/translate',
      kind: 'chat',
      body: { model: admission.model.id, messages, max_tokens: maxTokens, temperature: kind === 'song' ? 0.7 : 0.3, chat_template_kwargs: { enable_thinking: false } },
      clientIp: null,
      incognito,
      signal,
    });
    return { text: answerText(result.body), model: admission.model.id };
  }

  /** Translate `text` (speech, or lyrics as singable lyrics with their literal meaning). */
  async translateText(principal: Principal, kind: TranslateKind, text: string, language: string, from: string | null, style: string, incognito: boolean, signal: AbortSignal): Promise<{ text: string; lines?: TranslatedLine[]; model: string }> {
    if (kind === 'speech') {
      const answer = await this.chat(principal, kind, speechMessages(text, language, from), Math.min(6000, 600 + Math.ceil(text.length * 1.2)), incognito, signal);
      const out = cleanSpeech(answer.text);
      if (!out) throw new ApiError(502, 'upstream_error', 'The language model did not answer with a translation; try again');
      return { text: out, model: answer.model };
    }
    const answer = await this.chat(principal, kind, lyricsTranslateMessages(text, language, from, style), Math.min(8000, 1200 + Math.ceil(text.length * 3)), incognito, signal);
    const parsed = parseLyricsTranslation(answer.text, text, language);
    if (!parsed.lyrics) throw new ApiError(502, 'upstream_error', 'The language model did not write any lyrics; try again');
    return { text: parsed.lyrics, lines: parsed.lines, model: answer.model };
  }

  /**
   * The reusable translation step (stable interface; the avatar studio's translate uses it): text, timed segments or
   * a finished clip or song of the principal's, into `language`, by the pool's language model as the principal
   * (queued and accounted like a chat request). Segments keep their timing. Throws ApiError (422 bad input, 404 a
   * job the principal may not see, 502 the model gave no usable answer).
   */
  async translateSource(principal: Principal, input: TranslateSourceInput): Promise<TranslatedSource> {
    const language = this.language(input as unknown as Record<string, unknown>);
    const kind: TranslateKind = input.kind ?? 'speech';
    const spoken: TranslateKind = kind === 'song' ? 'song' : 'speech';
    const signal = input.signal ?? AbortSignal.timeout(LLM_TIMEOUT_MS);
    const incognito = input.incognito === true;
    let from = input.from ?? null;
    if (input.segments !== undefined) {
      if (!Array.isArray(input.segments) || input.segments.length === 0) throw unprocessable('segments must be a list of {start, end, text}', 'segments');
      for (const seg of input.segments) {
        if (!isRecord(seg) || typeof seg.text !== 'string' || typeof seg.start !== 'number' || typeof seg.end !== 'number' || seg.end < seg.start) throw unprocessable('each segment needs start and end (seconds, end >= start) and text', 'segments');
      }
      const out: TimedSegment[] = [];
      let model = '';
      for (let i = 0; i < input.segments.length; i += SEGMENT_BATCH) {
        const batch = input.segments.slice(i, i + SEGMENT_BATCH);
        const total = batch.reduce((n, seg) => n + seg.text.length, 0);
        let done: TimedSegment[] | null = null;
        for (let attempt = 0; attempt < 2 && !done; attempt += 1) {
          const answer = await this.chat(principal, 'speech', segmentMessages(batch, language, from), Math.min(8000, 400 + Math.ceil(total * 1.5)), incognito, signal);
          model = answer.model;
          done = parseSegmentTranslation(answer.text, batch);
        }
        if (!done) throw new ApiError(502, 'upstream_error', 'The language model did not answer with one translation per segment; try again');
        out.push(...done);
      }
      return { language, source_language: from, source_text: input.segments.map((seg) => seg.text).join(' '), text: out.map((seg) => seg.text).join(' ').trim(), segments: out, model };
    }
    let source = typeof input.text === 'string' ? input.text.trim() : '';
    let style = input.style ?? '';
    if (!source && input.job_id) {
      const record = this.api.job(principal, input.job_id, ['voice', 'music'], 'Unknown clip or song id');
      const plan = this.plan(principal, record);
      from ??= plan.sourceLanguage;
      style ||= plan.song?.style ?? '';
      source = plan.sourceText ?? '';
      if (!source && plan.transcribePath) {
        const heard = await this.transcribe({ principal, incognito: null }, null, plan.transcribePath);
        source = plan.kind === 'song' ? heard.text.replace(/([.!?])\s+/g, '$1\n') : heard.text;
        from = heard.language ?? from;
      }
    }
    if (!source) throw unprocessable('Nothing to translate: send text, segments or the id of a clip or song with words', 'text');
    const done = await this.translateText(principal, spoken, source, language, from, style, incognito, signal);
    return { language, source_language: from, source_text: source, text: done.text, ...(done.lines ? { lines: done.lines } : {}), model: done.model };
  }

  /** `POST /v1/jobs/{id}/translate/preview`: the translation, nothing made. */
  async preview(rc: RouteContext, principal: Principal, id: string): Promise<TranslatePreview> {
    const input = isRecord(rc.req.body) ? rc.req.body : {};
    const record = this.api.job(principal, id, ['voice', 'music'], 'Unknown clip or song id');
    const plan = this.plan(principal, record);
    const language = this.language(input);
    const target = this.target(plan, language, input);
    const caller = this.api.caller(rc, principal);
    let source = plan.sourceText;
    let from = plan.sourceLanguage;
    if (!source) {
      if (!plan.transcribePath) throw unprocessable('This clip has no text and no audio to transcribe');
      const heard = await this.transcribe(caller, record, plan.transcribePath);
      if (!heard.text) throw unprocessable('No words could be heard in it: nothing to translate');
      source = plan.kind === 'song' ? heard.text.replace(/([.!?])\s+/g, '$1\n') : heard.text;
      from = heard.language ?? from;
    }
    const abort = new AbortController();
    const raw = rc.reply.raw;
    const onClose = (): void => {
      if (!raw.writableFinished) abort.abort();
    };
    raw.once('close', onClose);
    const timer = setTimeout(() => abort.abort(), LLM_TIMEOUT_MS);
    try {
      const done = await this.translateText(principal, plan.kind, source, language, from, plan.song?.style ?? '', rc.incognito !== null && rc.incognito !== undefined, abort.signal);
      return { job_id: record.id, kind: plan.kind, language, source_language: from, source_text: source, text: done.text, ...(done.lines ? { lines: done.lines } : {}), target, model: done.model };
    } finally {
      clearTimeout(timer);
      raw.off('close', onClose);
    }
  }

  /** `POST /v1/jobs/{id}/translate`: the new job (prepared, then made). */
  translate(rc: RouteContext, principal: Principal, id: string): JobRecord[] {
    const input = isRecord(rc.req.body) ? rc.req.body : {};
    const record = this.api.job(principal, id, ['voice', 'music'], 'Unknown clip or song id');
    const plan = this.plan(principal, record);
    const language = this.language(input);
    if (language === plan.sourceLanguage && input.text === undefined) throw unprocessable(`This ${plan.kind === 'speech' ? 'clip' : 'song'} is already in ${languageName(language)}`, 'language');
    const target = this.target(plan, language, input);
    let text: string | null = null;
    if (input.text !== undefined && input.text !== null) {
      if (typeof input.text !== 'string') throw unprocessable('text must be the translated text', 'text');
      text = input.text.replace(/\r\n?/g, '\n').trim();
      const max = plan.kind === 'speech' ? SPEECH_MAX : LYRICS_MAX;
      if (text.length < 1) throw unprocessable('text must not be blank', 'text');
      if (text.length > max) throw unprocessable(`text must be at most ${max} characters`, 'text');
    }
    if (!plan.sourceText && !plan.transcribePath && !text) throw unprocessable('This clip has no text and no audio to transcribe');
    const caller = this.api.caller(rc, principal);
    const given = typeof input.name === 'string' && input.name.trim() ? input.name.trim().slice(0, 80) : null;
    const baseName = str(record.params.meta.name) || (plan.sourceText ? plan.sourceText.replace(/\s+/g, ' ').slice(0, 40).trim() : plan.kind === 'speech' ? 'Clip' : 'Song');
    const name = (given ?? `${baseName} (${target.name})`).slice(0, 80);
    const meta: TranslateMeta = {
      from: record.id, kind: plan.kind, language, source_language: plan.sourceLanguage, source_text: plan.sourceText,
      transcribe_path: plan.sourceText ? null : plan.transcribePath, text, engine: target.engine, go_between: target.go_between, note: target.note,
      ...(target.mode ? { mode: target.mode } : {}), ...(plan.song ? { style: plan.song.style } : {}),
    };
    const jobMeta = { name, parent_id: record.id, translated_from: record.id, translation: language, prepare: { type: TRANSLATE_PREPARER }, translate: meta };
    // What stands in for the text until it is translated (the builders check everything else now).
    const standIn = text ?? plan.sourceText ?? '…';
    return plan.kind === 'speech' ? [this.speechJob(caller, plan, target, standIn, jobMeta)] : this.songJobs(caller, plan, target, standIn, input, jobMeta);
  }

  private speechJob(caller: Caller, plan: Plan, target: TranslateTarget, standIn: string, meta: Record<string, unknown>): JobRecord {
    const pub = plan.record.params.public;
    const source = plan.speech as NonNullable<Plan['speech']>;
    const engine = target.engine as VoiceEngine;
    const body: Record<string, unknown> = { engine, input: standIn.slice(0, SPEECH_MAX), markup: false };
    const format = str(pub.response_format) || 'mp3';
    body.response_format = format === 'pcm' ? 'wav' : format;
    const keep = [...COMMON_SPEECH, ...(family(engine) === family(source.engine) ? (FAMILY_SPEECH[family(engine)] ?? []) : [])];
    for (const key of keep) if (pub[key] !== undefined && pub[key] !== null) body[key] = pub[key];
    if (family(engine) === family(source.engine) && engine === 'indextts' && typeof pub.emotion_voice === 'string') body.emotion_voice = pub.emotion_voice;
    if (engine === 'chatterbox_mtl') body.language = target.language;
    if (engine === 'kokoro') body.language = KOKORO_LETTER[target.language];
    let voice = source.voice;
    // A built-in voice of one engine means nothing to another: the stand-in engine's own default voice speaks.
    if (voice?.type === 'builtin' && family(engine) !== family(source.engine)) voice = null;
    if (voice) body.voice = voice.id;
    let emotionVoice: ResolvedVoice | null = null;
    if (typeof body.emotion_voice === 'string') {
      try {
        emotionVoice = this.api.voices?.resolve(caller.principal, body.emotion_voice) ?? null;
      } catch {
        delete body.emotion_voice;
      }
    }
    return this.api.gen.speech(caller, body, this.api.config().voice_model, null, voice, {
      emotionVoice, engineModels: this.api.config().voice_engines, splitHelpers: 0, meta: { ...meta, favorite: false },
    });
  }

  private songJobs(caller: Caller, plan: Plan, target: TranslateTarget, standIn: string, input: Record<string, unknown>, meta: Record<string, unknown>): JobRecord[] {
    const song = plan.song as NonNullable<Plan['song']>;
    const base = plan.base;
    const bpub = base.params.public;
    const bres = base.params.result ?? {};
    let swapMeta: Record<string, unknown> = {};
    let swapVoice: VoiceSwapVoice | null = null;
    if (song.swap?.voice) {
      swapVoice = this.api.swapVoice(caller.principal, song.swap.voice);
      swapMeta = { voice_swap: { voice: swapVoice.id, voice_name: swapVoice.name, sample_path: swapVoice.samplePath, similarity: song.swap.similarity, pitch: song.swap.pitch, quality: song.swap.quality } };
    }
    const lyrics = standIn.length >= 2 ? standIn : '[Verse]\n…';
    const seed = typeof bpub.seed === 'number' ? bpub.seed : typeof bres.seed === 'number' ? bres.seed : null;
    if (target.mode === 'cover') {
      const strength = typeof input.strength === 'number' ? input.strength : 0.5;
      const body: Record<string, unknown> = { mode: 'cover', lyrics, strength, variations: 1, name: meta.name, ...(seed !== null ? { seed } : {}) };
      if (song.engine === 'upload' && !str(bpub.prompt)) body.prompt = '';
      return this.api.gen.musicEdit(caller, base, body, { ...meta, ...swapMeta });
    }
    const keep = ['prompt', 'negative_prompt', 'vocal', 'seconds', 'bpm', 'key', 'time_signature', 'quality', 'style_strength', 'weirdness', 'normalize', 'voice_range', 'voice_tone', 'delivery', 'harmony'];
    const body: Record<string, unknown> = { engine: target.engine, lyrics, instrumental: false, variations: 1, name: meta.name, ...(seed !== null ? { seed } : {}) };
    for (const key of keep) if (bpub[key] !== undefined && bpub[key] !== null) body[key] = bpub[key];
    // What the engine settled on stays (an LM-chosen tempo and key are part of the song).
    for (const key of ['bpm', 'key', 'time_signature'] as const) if ((body[key] === undefined || body[key] === null) && bres[key] !== undefined && bres[key] !== null) body[key] = bres[key];
    if (typeof body.key === 'string' && !/^[A-G](#|b|♯|♭)?\s*(major|minor|maj|min|m)?$/i.test(body.key)) delete body.key;
    if (typeof bpub.reference === 'string' && bpub.reference.startsWith('mus_')) body.reference_job_id = bpub.reference;
    return this.api.gen.music(caller, body, { engine: target.engine as 'ace' | 'levo', variations: 1, voiceSwap: null, meta: { ...meta, ...swapMeta } });
  }

  /** The preparer of a translation: transcribe when needed, translate, then hand the text to the worker. */
  async prepare(record: JobRecord): Promise<Record<string, unknown>> {
    const meta = structuredClone(record.params.meta.translate as TranslateMeta);
    const caller = this.callerOf(record);
    const stopped = (): boolean => this.jobs.cancelRequested(record.id);
    const save = (): void => {
      this.jobs.patchMeta(record, { translate: meta });
    };
    let source = meta.source_text;
    if (!meta.text && !source) {
      if (!meta.transcribe_path) throw unprocessable('Nothing to translate: no text and no audio');
      this.jobs.progress(record.id, 0.03, 'transcribing the original');
      const heard = await this.transcribe(caller, record, meta.transcribe_path, stopped);
      if (!heard.text) throw unprocessable('No words could be heard in the original: nothing to translate');
      source = meta.kind === 'song' ? heard.text.replace(/([.!?])\s+/g, '$1\n') : heard.text;
      meta.source_text = source;
      meta.source_language = heard.language ?? meta.source_language;
      save();
    }
    if (!meta.text) {
      if (!caller.principal) throw new ApiError(401, 'unauthorized', 'the account that asked for this translation no longer exists');
      this.jobs.progress(record.id, 0.08, `translating into ${languageName(meta.language)}`);
      const abort = new AbortController();
      const tick = setInterval(() => {
        if (stopped()) abort.abort();
      }, 1000);
      const timer = setTimeout(() => abort.abort(), LLM_TIMEOUT_MS);
      try {
        const done = await this.translateText(caller.principal, meta.kind, source as string, meta.language, meta.source_language, meta.style ?? '', record.incognito !== undefined && record.incognito !== null, abort.signal);
        meta.text = done.text;
        meta.model = done.model;
        if (done.lines) meta.lines = done.lines;
      } finally {
        clearInterval(tick);
        clearTimeout(timer);
      }
      save();
    }
    const text = meta.text as string;
    const max = meta.kind === 'speech' ? SPEECH_MAX : LYRICS_MAX;
    if (text.length > max) throw unprocessable(`The translation is ${text.length} characters, more than the ${max} one ${meta.kind === 'speech' ? 'clip' : 'song'} can take`);
    this.jobs.note(record.id, 'translated: waiting for the worker');
    // The job shows what is said or sung now.
    record.params.public.translated_from = meta.from;
    record.params.public.translation = { from: meta.from, language: meta.language, source_language: meta.source_language, engine: meta.engine, go_between: meta.go_between, note: meta.note, model: meta.model ?? null, ...(meta.lines ? { lines: meta.lines } : {}) };
    let patch: Record<string, unknown>;
    if (meta.kind === 'speech') {
      record.params.public.input = text;
      patch = { input: text };
    } else {
      record.params.public.lyrics = text;
      record.params.public.language = meta.language;
      // ACE-Step is told the lyric language (its DiT is conditioned on it); LeVo reads it from the text.
      patch = { lyrics: text, language: meta.language };
    }
    // Only fields the worker's spec has (its schema filled them in): a worker without a lyric language gets none.
    return Object.fromEntries(Object.entries(patch).filter(([key]) => key in record.params.spec));
  }

  private callerOf(record: JobRecord): Caller {
    let principal: Principal | null = null;
    if (record.keyId) {
      const key = this.api.ctx.keys.get(record.keyId);
      if (key) principal = { kind: 'key', key: this.api.ctx.keys.cap(key) };
    } else if (record.userId) {
      const user = this.api.ctx.users.get(record.userId);
      if (user && !user.disabled) principal = { kind: 'session', user, sessionHash: '', csrf: '', expiresAt: 0 };
    }
    return { principal, cls: record.cls, incognito: record.incognito ?? null };
  }
}

/** The routes (`voice` for clips, `sound` for songs: either opens them, the handler checks the job's kind). */
export function translateRoutes(api: Api, service: TranslateService): RouteDef[] {
  const scopes = { anyScope: ['voice', 'sound'] as ('voice' | 'sound')[] };
  const id = (rc: RouteContext): string => (rc.req.params as { id: string }).id;
  return [
    {
      method: 'GET', path: '/v1/translate/languages', profiles: API_PROFILES, auth: scopes, dialect: 'moonpie',
      handler: () => ({
        models: TRANSLATE_MODELS.map((m) => ({
          ...m,
          installed: m.kind === 'speech' ? api.pool.hasGenerator(engineModel(m.id as VoiceEngine, api.config().voice_model, api.config().voice_engines)) : api.pool.hasGenerator(MUSIC_ENGINES[m.id as 'ace' | 'levo'].model),
          language_names: Object.fromEntries(m.languages.map((code) => [code, languageName(code)])),
        })),
      }),
    },
    // The translation step alone (text, timed segments or a job's text): the avatar studio's "edit first" uses it.
    {
      method: 'POST', path: '/v1/translate/text', profiles: API_PROFILES, auth: { anyScope: ['voice', 'sound', 'avatar'] }, dialect: 'moonpie', generation: true,
      handler: (rc) => {
        const body = isRecord(rc.req.body) ? rc.req.body : {};
        const kind = body.kind === undefined ? 'speech' : body.kind;
        if (kind !== 'speech' && kind !== 'song' && kind !== 'video') throw unprocessable('kind must be speech, song or video', 'kind');
        if (body.text !== undefined && (typeof body.text !== 'string' || body.text.length > LYRICS_MAX)) throw unprocessable(`text must be a string of at most ${LYRICS_MAX} characters`, 'text');
        if (body.segments !== undefined && (!Array.isArray(body.segments) || body.segments.length > 2000)) throw unprocessable('segments must be a list of at most 2000 {start, end, text}', 'segments');
        if (body.job_id !== undefined && typeof body.job_id !== 'string') throw unprocessable('job_id must be a job id', 'job_id');
        // Text the caller sends is translated by the language model like any prompt: that needs the llm scope, as
        // lyrics and covers do (SEC-35). Translating one of the caller's own jobs stays under the studio scopes.
        if ((body.text !== undefined || body.segments !== undefined) && !principalAllows(rc.principal as Principal, 'llm')) {
          throw new ApiError(403, 'forbidden', 'Translating text you send uses the language model: this needs the llm scope as well');
        }
        const abort = new AbortController();
        const raw = rc.reply.raw;
        const onClose = (): void => { if (!raw.writableFinished) abort.abort(); };
        raw.once('close', onClose);
        const timer = setTimeout(() => abort.abort(), LLM_TIMEOUT_MS);
        return service.translateSource(rc.principal as Principal, {
          language: body.language as string, kind,
          ...(typeof body.text === 'string' ? { text: body.text } : {}),
          ...(Array.isArray(body.segments) ? { segments: body.segments as TimedSegment[] } : {}),
          ...(typeof body.job_id === 'string' ? { job_id: body.job_id } : {}),
          ...(typeof body.from === 'string' ? { from: body.from } : {}),
          ...(typeof body.style === 'string' ? { style: body.style.slice(0, 1000) } : {}),
          incognito: rc.incognito !== null && rc.incognito !== undefined, signal: abort.signal,
        }).finally(() => { clearTimeout(timer); raw.off('close', onClose); });
      },
    },
    { method: 'GET', path: '/v1/jobs/:id/translate', profiles: API_PROFILES, auth: scopes, dialect: 'moonpie', handler: (rc) => service.options(rc.principal as Principal, id(rc)) },
    { method: 'POST', path: '/v1/jobs/:id/translate/preview', profiles: API_PROFILES, auth: scopes, dialect: 'moonpie', generation: true, handler: (rc) => service.preview(rc, rc.principal as Principal, id(rc)) },
    { method: 'POST', path: '/v1/jobs/:id/translate', profiles: API_PROFILES, auth: scopes, dialect: 'moonpie', generation: true, handler: (rc) => api.created(rc, null, service.translate(rc, rc.principal as Principal, id(rc))) },
  ];
}
