/**
 * Media in the desktop app: the IPC channels of the media tools (capabilities, workspace files of a result card,
 * cancelling a server job) and of the Studio screen (every generator call goes from main: the API key never
 * enters the renderer), plus the pure helpers the composer chip row and the transcript cards share.
 *
 * The channels are spread into the contract in `api.ts`; their handlers live in `main/media.ts` and
 * `main/studio.ts`.
 */
import { z } from 'zod';
import type { SweepCreated, SweepSummary, SweepTidyResult, SweepView, TranslateOptions, TranslatePreview } from '@moonpie/shared';
import { SWEEP_KINDS, SWEEP_MAX_AXES, SWEEP_MAX_VALUES, SWEEP_PARAMS } from '@moonpie/shared';
import type { AvatarState, BuiltinVoice, CapabilitiesResponse, CapabilityEntry, CapabilityKind, DecisionsResponse, DecisionsStatus, EngineList, JobCreated, JobList, JobView, MediaProgressData, MediaResultMeta, MusicEngineList, MusicLyrics, SpeechParamSpec, VoiceCreated, VoiceEngineInfo, VoiceLibraryEntry, VoiceLimits } from '@moonpie/shared';
import type { MusicMixView, VoiceGuideStep, VoiceModelInfo, VoiceProfile, VoiceProfileLimits, VoiceSample } from '@moonpie/shared';
import { ASCII_COLUMNS, ASCII_CONTRAST, ASCII_PALETTES, MIX_LIMITS, MIX_STEM_NAMES } from '@moonpie/shared';
import type { BulkDeleteResult, BulkDownloadResult, BulkResult } from './gallery.js';
import { EMOTION_PRESETS, INDEXTTS_EMOTIONS, MEDIA_TOOL_NAMES, SPEECH_PARAMS, SPEECH_SAMPLE_RATES, VOICE_ENGINES } from '@moonpie/shared';

export type { CapabilitiesResponse, CapabilityEntry, EngineList, JobList, JobView, MediaProgressData, MediaResultMeta, MusicEngineList, MusicLyrics };

/* ---------------------------------------------------------------- IPC */

/** The trim and fade editor's request (the server's `POST /v1/jobs/{id}/clip` body and limits). */
export const StudioClipSchema = z.object({
  start: z.number().finite().min(0).max(86_400),
  end: z.number().finite().gt(0).max(86_400),
  mode: z.enum(['keep', 'remove']).optional(),
  fade_in: z.number().finite().min(0).max(10).optional(),
  fade_out: z.number().finite().min(0).max(10).optional(),
  gain_db: z.number().finite().min(-30).max(30).optional(),
  name: z.string().max(80).optional(),
}).strict();

interface ChannelDef<S extends z.ZodType, R> {
  schema: S;
  readonly __res?: R;
}
function ch<R>() {
  return <S extends z.ZodType>(schema: S): ChannelDef<S, R> => ({ schema });
}

const id = z.string().min(1).max(200);
const jobId = z.string().regex(/^[A-Za-z0-9_-]{1,80}$/, 'not a job id');
const sweepId = z.string().regex(/^swp_[A-Za-z0-9]{8,40}$/, 'not a grid id');
/** A workspace-relative path: forward slashes, no `..`, not absolute. */
export const RelPathSchema = z
  .string()
  .min(1)
  .max(1024)
  .refine((p) => !p.startsWith('/') && !/^[A-Za-z]:/.test(p) && !p.includes('\\') && !p.split('/').some((s) => s === '..' || s === '') && !p.includes('\0'), 'must be a path inside the workspace');

export const STUDIO_CREATE_KINDS = ['image', 'cutout', '3d', 'sound', 'music', 'video', 'music-edit', 'narration'] as const;
export type StudioCreateKind = (typeof STUDIO_CREATE_KINDS)[number];

/** What `studio.rerun` answers: the new job(s), or why the form has to be used instead. */
export type StudioRerun = (JobCreated & { fallback?: undefined }) | { fallback: 'form'; message: string };

/** Files of a job the Studio can ask for. `file` needs `name`. */
export const JOB_FILE_WHICH = ['result', 'thumb', 'glb', 'audio', 'video', 'poster', 'last', 'file', 'cover'] as const;
export type JobFileWhich = (typeof JOB_FILE_WHICH)[number];

/** What a mass delete did: deleted, still running (left alone), or not reachable (gone, or somebody else's). */
export interface BulkRemoveResult {
  deleted: string[];
  busy: string[];
  notFound: string[];
  freedBytes: number;
}

/** Bytes of one file, as sent from main (structured clone keeps the Uint8Array). */
export interface MediaBytes {
  mime: string;
  data: Uint8Array;
  name: string;
}

/** What the composer chip row and the Studio know about the generators of a server. */
export interface MediaCapsView {
  /** A server is set up and its key could be read. */
  connected: boolean;
  serverId: string | null;
  caps: CapabilitiesResponse | null;
  /** Why `caps` is null (no generator scope, the server has no route, unreachable). */
  error: string | null;
  /** `no_scope`, `no_route`, `unreachable`, `no_server`, or null. */
  reason: 'no_scope' | 'no_route' | 'unreachable' | 'no_server' | 'bad_key' | null;
  fetchedAt: number;
}

export interface VoiceOption {
  id: string;
  name: string;
  language?: string;
  gender?: string;
  library?: boolean;
}

/* ---- the Voice studio (`POST /v1/audio/speech`, `/v1/audio/voices`) */

export const SPEECH_FORMATS = ['mp3', 'opus', 'aac', 'flac', 'wav', 'pcm'] as const;
const ENGINE_IDS = VOICE_ENGINES.map((e) => e.id) as [VoiceEngineInfo['id'], ...VoiceEngineInfo['id'][]];
const PRESET_IDS = EMOTION_PRESETS.map((p) => p.id) as [string, ...string[]];

/** The widest range a studio parameter has on any engine (the server checks the engine's own range). */
export function paramBounds(id: SpeechParamSpec['id']): { min: number; max: number } {
  const spec = SPEECH_PARAMS.find((p) => p.id === id);
  if (!spec) throw new Error(`unknown speech parameter ${id}`);
  const ranges = [spec, ...Object.values(spec.per_engine ?? {})];
  return { min: Math.min(...ranges.map((r) => r.min)), max: Math.max(...ranges.map((r) => r.max)) };
}
const param = (id: SpeechParamSpec['id']) => {
  const b = paramBounds(id);
  return z.number().min(b.min).max(b.max);
};
const libraryVoiceId = z.string().regex(/^[vb][0-9a-f]{8}$/, 'not a voice of the library');

/**
 * `POST /v1/audio/speech` with the Moon-Pie extras (`SpeechRequest` in packages/shared: engine, preset, emotion and
 * sampling, Kokoro accent and blends, output). Unknown fields are refused; the server checks each engine's ranges.
 */
export const SpeechRequestSchema = z
  .object({
    input: z.string().trim().min(1).max(4096),
    voice: z.string().min(1).max(200),
    model: z.string().min(1).max(200).optional(),
    response_format: z.enum(SPEECH_FORMATS).optional(),
    /** OpenAI's range; the studio keeps it at 0.5 to 2. */
    speed: z.number().min(0.25).max(4).optional(),
    instructions: z.string().max(2000).optional(),
    engine: z.enum([...ENGINE_IDS, 'auto']).optional(),
    preset: z.enum(PRESET_IDS).optional(),
    instruct: z.string().max(300).optional(),
    emotion: z.partialRecord(z.enum(INDEXTTS_EMOTIONS), z.number().min(0).max(1)).optional(),
    emotion_text: z.string().max(300).optional(),
    emotion_voice: libraryVoiceId.optional(),
    emotion_alpha: param('emotion_alpha').optional(),
    emotion_random: z.boolean().optional(),
    top_k: z.number().int().min(1).max(100).optional(),
    num_beams: z.number().int().min(1).max(5).optional(),
    exaggeration: param('exaggeration').optional(),
    cfg_weight: param('cfg_weight').optional(),
    temperature: param('temperature').optional(),
    top_p: param('top_p').optional(),
    min_p: param('min_p').optional(),
    repetition_penalty: param('repetition_penalty').optional(),
    seed: z.number().int().min(0).max(2 ** 31 - 1).nullable().optional(),
    language: z.string().min(1).max(16).optional(),
    mix: z.array(z.object({ voice: z.string().min(1).max(100), weight: z.number().gt(0).max(100) }).strict()).min(2).max(3).optional(),
    pitch: param('pitch').optional(),
    tone: param('tone').optional(),
    gain: param('gain').optional(),
    sample_rate: z.literal([...SPEECH_SAMPLE_RATES]).optional(),
    normalize: z.boolean().optional(),
    loudness_lufs: z.number().min(-30).max(-10).optional(),
    trim_silence: z.boolean().optional(),
    pad_ms: z.number().int().min(0).max(1500).optional(),
    markup: z.boolean().optional(),
  })
  .strict();
export type SpeechRequestInput = z.input<typeof SpeechRequestSchema>;

/** Largest clone sample the desktop sends (the web studio's limit; the server may allow less, see `limits`). */
export const CLONE_MAX_BYTES = 40 * 1024 * 1024;

/** `POST /v1/audio/voices` from a file: the fields of `VoiceCloneRequest`, the audio as bytes (sent as multipart). */
export const VoiceCreateSchema = z
  .object({
    name: z.string().trim().min(1).max(60),
    description: z.string().max(280).optional(),
    language: z.string().max(40).optional(),
    tags: z.array(z.string().trim().min(1).max(40)).max(12).optional(),
    /** "I have the right to use this voice": the server refuses a clone without it. */
    consent: z.literal(true),
    source: z.enum(['upload', 'recording']).optional(),
    audio: z
      .object({
        data: z.custom<Uint8Array>((v) => v instanceof Uint8Array, 'the recording must be bytes').refine((d) => d.byteLength > 0, 'the recording is empty').refine((d) => d.byteLength <= CLONE_MAX_BYTES, `the recording is larger than ${CLONE_MAX_BYTES / 1024 / 1024} MB`),
        mime: z.string().max(120).regex(/^[\w.+-]+\/[\w.+-]+(;.*)?$|^$/, 'not a media type'),
        name: z.string().trim().min(1).max(200).refine((n) => !/[/\\\0]/.test(n), 'a file name, not a path'),
      })
      .strict(),
  })
  .strict();
export type VoiceCreateInput = z.input<typeof VoiceCreateSchema>;

/** A built-in Kokoro voice id (`af_heart`), the only kind a blend can mix (the server's rule). */
const kokoroVoiceId = z.string().regex(/^[a-z]{2}_[a-z0-9_]{1,40}$/, 'not a built-in Kokoro voice');
/** 2 or 3 different Kokoro voices with a weight above 0 (the server normalises the weights to add up to 1). */
const VoiceMixSchema = z
  .array(z.object({ voice: kokoroVoiceId, weight: z.number().gt(0).max(100) }).strict())
  .min(2)
  .max(3)
  .refine((parts) => new Set(parts.map((p) => p.voice)).size === parts.length, 'blend different voices');
/** Tags as the server keeps them: at most 8 (it lower-cases and cuts each to 24 characters). */
const voiceTags = z.array(z.string().trim().min(1).max(40)).max(8);
/** A Kokoro accent letter (`a`, `b`, …), or empty for the first voice's own. */
const kokoroLetter = z.string().regex(/^[a-z]?$/, 'not a Kokoro language letter');

/** `POST /v1/audio/voices/blends` (`VoiceBlendRequest`): a named mix of 2 or 3 Kokoro voices. */
export const VoiceBlendSchema = z
  .object({
    name: z.string().trim().min(1).max(60),
    description: z.string().max(280).optional(),
    tags: voiceTags.optional(),
    mix: VoiceMixSchema,
    language: kokoroLetter.optional(),
  })
  .strict();
export type VoiceBlendInput = z.input<typeof VoiceBlendSchema>;

/**
 * `PATCH /v1/audio/voices/{id}` (`VoicePatch`): rename a library voice, change its description, language and tags,
 * and (a blend only) its mix. The server checks the owner: a non-admin can change only their own voices.
 */
export const VoiceUpdateSchema = z
  .object({
    id: libraryVoiceId,
    name: z.string().trim().min(1).max(60).optional(),
    description: z.string().max(280).optional(),
    language: z.string().max(40).optional(),
    tags: voiceTags.optional(),
    mix: VoiceMixSchema.optional(),
  })
  .strict()
  .refine((v) => v.mix === undefined || v.id.startsWith('b'), { message: 'only a blend has a mix', path: ['mix'] })
  .refine((v) => !v.id.startsWith('b') || v.language === undefined || /^[a-z]?$/.test(v.language), { message: 'a blend takes a Kokoro language letter', path: ['language'] });
export type VoiceUpdateInput = z.input<typeof VoiceUpdateSchema>;

/* ---- voice profiles (`/v1/audio/voices/{id}/samples|profile|train`): many recordings per cloned voice */

/** A cloned voice's id (`v` + 8 hex digits): only clones have recordings. */
const cloneVoiceId = z.string().regex(/^v[0-9a-f]{8}$/, 'not a cloned voice');
/** A recording of a voice profile (`s` + 8 hex digits). */
const sampleId = z.string().regex(/^s[0-9a-f]{8}$/, 'not a recording of a voice');
const sampleKind = z.enum(['speech', 'singing']);
/** What the person was asked to do (`legacy` is the server's own label for a voice's first clip, never sent). */
const sampleTask = z.enum(['read', 'free', 'scale', 'sustain', 'verse', 'upload']);
const audioBytes = z
  .object({
    data: z.custom<Uint8Array>((v) => v instanceof Uint8Array, 'the recording must be bytes').refine((d) => d.byteLength > 0, 'the recording is empty').refine((d) => d.byteLength <= CLONE_MAX_BYTES, `the recording is larger than ${CLONE_MAX_BYTES / 1024 / 1024} MB`),
    mime: z.string().max(120).regex(/^[\w.+-]+\/[\w.+-]+(;.*)?$|^$/, 'not a media type'),
    name: z.string().trim().min(1).max(200).refine((n) => !/[/\\\0]/.test(n), 'a file name, not a path'),
  })
  .strict();

/** `POST /v1/audio/voices/profiles`: an empty voice profile (name and consent first, recordings after). */
export const VoiceProfileCreateSchema = z
  .object({
    name: z.string().trim().min(1).max(60),
    description: z.string().max(280).optional(),
    language: z.string().max(40).optional(),
    tags: voiceTags.optional(),
    consent: z.literal(true),
  })
  .strict();
export type VoiceProfileCreateInput = z.input<typeof VoiceProfileCreateSchema>;

/** `POST /v1/audio/voices/{id}/samples`: one recording, sent as multipart (field `file`). */
export const VoiceSampleAddSchema = z
  .object({
    id: cloneVoiceId,
    kind: sampleKind,
    task: sampleTask.optional(),
    /** The sentence that was read (guided session): the server checks the transcript against it. */
    expected_text: z.string().trim().max(2000).optional(),
    source: z.enum(['upload', 'recording']).optional(),
    denoise: z.enum(['auto', 'on', 'off']).optional(),
    audio: audioBytes,
  })
  .strict();
export type VoiceSampleAddInput = z.input<typeof VoiceSampleAddSchema>;

/** `PATCH /v1/audio/voices/{id}/samples/{sid}`: keep or drop it, or correct its kind or task. */
export const VoiceSamplePatchSchema = z
  .object({ id: cloneVoiceId, sample: sampleId, keep: z.boolean().optional(), kind: sampleKind.optional(), task: sampleTask.optional() })
  .strict()
  .refine((v) => v.keep !== undefined || v.kind !== undefined || v.task !== undefined, 'nothing to change');
export type VoiceSamplePatchInput = z.input<typeof VoiceSamplePatchSchema>;

/** One recording of a voice (delete, play). */
export const VoiceSampleRefSchema = z.object({ id: cloneVoiceId, sample: sampleId }).strict();

/** `POST /v1/audio/voices/{id}/train`: a voice model fine-tuned on the kept recordings (used for singing). */
export const VoiceTrainSchema = z
  .object({ id: cloneVoiceId, steps: z.union([z.literal('auto'), z.number().int().min(50).max(5000)]).optional(), use: z.enum(['all', 'singing', 'speech']).optional() })
  .strict();
export type VoiceTrainInput = z.input<typeof VoiceTrainSchema>;

/* ---- the stem mixer of a song (`/v1/music/{id}/mix`) */

const db = (range: readonly [number, number]) => z.number().finite().min(range[0]).max(range[1]);
const MixStemSchema = z
  .object({
    gain_db: db(MIX_LIMITS.gain_db),
    mute: z.boolean(),
    solo: z.boolean(),
    pan: db(MIX_LIMITS.pan),
    eq: z.object({ low_db: db(MIX_LIMITS.eq_db), mid_db: db(MIX_LIMITS.eq_db), high_db: db(MIX_LIMITS.eq_db) }).strict(),
  })
  .strict();
/** A mix as the server stores it (`MusicMix`): only known stems, every value in the server's ranges. */
export const MusicMixSchema = z
  .object({
    stems: z.partialRecord(z.enum(MIX_STEM_NAMES), MixStemSchema),
    master_db: db(MIX_LIMITS.master_db),
    limiter: z.boolean(),
  })
  .strict();
/** `PUT /v1/music/{id}/mix`: keep these settings with the song. */
export const MusicMixSaveSchema = z.object({ id: jobId, mix: MusicMixSchema }).strict();
/** `POST /v1/music/{id}/mix/render`: render (and save) a mix as a new take. */
export const MusicMixRenderSchema = z.object({ id: jobId, mix: MusicMixSchema.optional(), name: z.string().trim().min(1).max(80).optional() }).strict();
export type MusicMixRenderInput = z.input<typeof MusicMixRenderSchema>;

/** An engine as `GET /v1/audio/voices` lists it: its facts plus whether this server can run it now. */
export type VoiceEngineRow = VoiceEngineInfo & { available: boolean; reason: string | null };

/** What the Voice tab gets from `GET /v1/audio/voices`. */
export interface StudioVoices {
  /** Built-in voices and the library's, flat (the older shape, kept for simple pickers). */
  voices: VoiceOption[];
  default: string;
  formats: string[];
  /** Built-in voices (OpenAI aliases left out). */
  builtins: BuiltinVoice[];
  /** The caller's clones and blends, and shared ones. */
  library: VoiceLibraryEntry[];
  /** Null when the server does not list its engines (an older server). */
  engines: VoiceEngineRow[] | null;
  limits: VoiceLimits | null;
  /** Kokoro accent letters. */
  languages: Record<string, string>;
  sampleRates: number[];
}

/* ---- the Music studio (`POST /v1/music`, `/v1/music/engines`, `/v1/music/lyrics`) */

/** `POST /v1/music/lyrics` (`MusicLyricsRequest`): the server's language model writes or finishes lyrics. */
export const MusicLyricsRequestSchema = z
  .object({
    idea: z.string().max(1000).optional(),
    style: z.string().max(1000).optional(),
    draft: z.string().max(8000).optional(),
    language: z.string().max(40).optional(),
    length: z.enum(['short', 'normal', 'long']).optional(),
  })
  .strict();

/** The image editor's save (`studio.derive`): the body of `POST /v1/images/{id}/derive`, plus an optional download. */
export const StudioDeriveSchema = z.object({
  jobId,
  crop: z.tuple([z.number().int().min(0), z.number().int().min(0), z.number().int().min(8), z.number().int().min(8)]).nullable().optional(),
  rotate: z.number().int().refine((v) => v % 90 === 0, 'rotate must be a multiple of 90').optional(),
  flip_x: z.boolean().optional(),
  flip_y: z.boolean().optional(),
  width: z.number().int().min(16).max(8192).nullable().optional(),
  height: z.number().int().min(16).max(8192).nullable().optional(),
  name: z.string().max(80).nullable().optional(),
  download: z.object({ format: z.enum(['png', 'jpg', 'webp']), quality: z.number().int().min(40).max(100) }).optional(),
});

/** "ASCII art" (`studio.ascii`): the body of `POST /v1/images/{id}/ascii` (ranges: @moonpie/shared ascii-art). */
export const StudioAsciiSchema = z.object({
  jobId,
  columns: z.number().int().min(ASCII_COLUMNS.min).max(ASCII_COLUMNS.max).optional(),
  palette: z.enum(ASCII_PALETTES).optional(),
  contrast: z.number().min(ASCII_CONTRAST.min).max(ASCII_CONTRAST.max).optional(),
  name: z.string().max(80).nullable().optional(),
});

/**
 * `POST /v1/music/stems` (`MusicStemsRequest`): split a finished song (`job_id`) or an uploaded recording (`audio`,
 * a data URL of up to 96 MB) into vocals and backing track. Exactly one of the two.
 */
export const MusicStemsRequestSchema = z
  .object({
    job_id: z.string().regex(/^[A-Za-z0-9_-]{1,80}$/, 'not a job id').optional(),
    audio: z.string().min(1).max(130_000_000).optional(),
    filename: z.string().max(200).optional(),
    quality: z.enum(['fast', 'high']).optional(),
  })
  .strict()
  .refine((r) => (r.job_id === undefined) !== (r.audio === undefined), 'send either job_id or audio');

/** `POST /v1/jobs/{id}/translate/preview` (docs/TRANSLATE.md). */
export const TranslatePreviewSchema = z
  .object({
    jobId,
    language: z.string().regex(/^[a-z]{2,3}$/, 'not a language code'),
    engine: z.string().max(40).optional(),
    mode: z.enum(['cover', 'fresh']).optional(),
  })
  .strict();

/** `POST /v1/jobs/{id}/translate`: with `text`, the reviewed translation is made as it is. */
export const TranslateSchema = TranslatePreviewSchema.extend({
  text: z.string().min(1).max(8000).optional(),
  strength: z.number().min(0).max(1).optional(),
  name: z.string().max(80).optional(),
}).strict();

export const mediaApi = {
  /** Generators of a server (default: the active one), cached for a minute. `refresh` asks the server now. */
  'media.capabilities': ch<MediaCapsView>()(z.object({ serverId: id.nullable().optional(), refresh: z.boolean().optional() }).optional()),
  /** A file a media tool saved, read from the session's workspace (or a local folder of a fleet task). */
  'media.readFile': ch<MediaBytes>()(z.object({ sessionId: id.optional(), cwd: z.string().min(1).max(4096).optional(), path: RelPathSchema })),
  /** Open a media file with the system viewer / show it in its folder. Local workspaces only. */
  'media.open': ch<boolean>()(z.object({ sessionId: id.optional(), cwd: z.string().min(1).max(4096).optional(), path: RelPathSchema, reveal: z.boolean().optional() })),
  /** Cancel a server job a media tool is waiting for (the tool then reports it cancelled). */
  'media.cancelJob': ch<boolean>()(z.object({ serverId: id.nullable().optional(), jobId })),

  /* Studio: always the active server. */
  'studio.create': ch<JobCreated>()(z.object({ kind: z.enum(STUDIO_CREATE_KINDS), body: z.record(z.string(), z.unknown()).refine((b) => JSON.stringify(b).length <= 160_000_000, 'the request is too large') })),
  /** Speech straight back (one take): every field of `SpeechRequest`. */
  'studio.speech': ch<MediaBytes & { jobId: string | null; seed: string | null }>()(SpeechRequestSchema),
  /** The voice list: built-in voices, the library (clones, blends), engines, limits. */
  'studio.voices': ch<StudioVoices>()(z.undefined().or(z.null()).optional()),
  /** Clone a voice from a recording (multipart upload to `POST /v1/audio/voices`). */
  'studio.voiceCreate': ch<VoiceCreated>()(VoiceCreateSchema),
  /** Delete one of the caller's library voices. */
  'studio.voiceRemove': ch<{ id: string; deleted: boolean }>()(z.object({ id: libraryVoiceId })),
  /** Save a blend of 2 or 3 Kokoro voices as a named library voice. */
  'studio.voiceBlend': ch<VoiceLibraryEntry>()(VoiceBlendSchema),
  /** Rename or edit a library voice (name, description, language, tags; a blend's mix). */
  'studio.voiceUpdate': ch<VoiceLibraryEntry>()(VoiceUpdateSchema),
  /** One library voice, fresh from the server (engine, consent, owner, source, mix). */
  'studio.voice': ch<VoiceLibraryEntry>()(z.object({ id: libraryVoiceId })),
  /** A short sample of a voice (a clone's reference recording; a spoken sentence for built-ins and blends). */
  'studio.voicePreview': ch<MediaBytes>()(z.object({ id: z.string().regex(/^[A-Za-z0-9_.-]{1,100}$/, 'not a voice id') })),
  /** The guided recording session (sentences to read, a scale, held notes, a verse) and the profile limits. */
  'studio.voiceGuide': ch<{ steps: VoiceGuideStep[]; limits: VoiceProfileLimits }>()(z.undefined().or(z.null()).optional()),
  /** A new, empty voice profile (recordings are added after). */
  'studio.voiceProfileCreate': ch<VoiceProfile>()(VoiceProfileCreateSchema),
  /** A cloned voice's recordings, references, singing range, voice model and readiness. */
  'studio.voiceProfile': ch<VoiceProfile>()(z.object({ id: cloneVoiceId })),
  /** Add one recording (checked, trimmed and cleaned on the server; it answers with the checks). */
  'studio.voiceSampleAdd': ch<VoiceSample & { warnings: string[] }>()(VoiceSampleAddSchema),
  'studio.voiceSampleUpdate': ch<VoiceSample>()(VoiceSamplePatchSchema),
  'studio.voiceSampleRemove': ch<{ id: string; deleted: boolean }>()(VoiceSampleRefSchema),
  /** A recording's cleaned audio (WAV), to play it. */
  'studio.voiceSampleAudio': ch<MediaBytes>()(VoiceSampleRefSchema),
  /** Train a voice model on the kept recordings: a background job on the server. */
  'studio.voiceTrain': ch<{ job_id: string; status: string; voice: string; model: VoiceModelInfo }>()(VoiceTrainSchema),
  /** Forget the trained voice model (songs are sung without it again). */
  'studio.voiceModelRemove': ch<{ id: string; deleted: boolean }>()(z.object({ id: cloneVoiceId })),
  /** A song's stems, saved mix settings and rendered takes (the stem mixer). */
  'studio.musicMix': ch<MusicMixView>()(z.object({ id: jobId })),
  /** Keep mix settings with the song (nothing is rendered). */
  'studio.musicMixSave': ch<MusicMixView>()(MusicMixSaveSchema),
  /** Back to the original balance (rendered takes stay). */
  'studio.musicMixReset': ch<MusicMixView>()(z.object({ id: jobId })),
  /** Render a mix into a new take next to the song (the server does it, no GPU). */
  'studio.musicMixRender': ch<JobCreated>()(MusicMixRenderSchema),
  'studio.engines': ch<EngineList>()(z.undefined().or(z.null()).optional()),
  /** The song engines (ACE-Step, LeVo) with their state, length limit and what their licence allows. */
  'studio.musicEngines': ch<MusicEngineList>()(z.undefined().or(z.null()).optional()),
  /** Lyrics with section tags, a title and a style line from the server's language model. */
  'studio.musicLyrics': ch<MusicLyrics>()(MusicLyricsRequestSchema),
  /** What a finished clip or song can be translated into (languages, engines, go-betweens). */
  'studio.translateOptions': ch<TranslateOptions>()(z.object({ jobId })),
  /** The translation to read and edit first: nothing is made. */
  'studio.translatePreview': ch<TranslatePreview>()(TranslatePreviewSchema),
  /** A new clip or song in another language, linked to the original. */
  'studio.translate': ch<JobCreated>()(TranslateSchema),
  /** A bigger copy of a finished picture (2x to 8x, long side up to 8192 px): a new image job. */
  'studio.upscale': ch<JobCreated>()(z.object({ job_id: jobId, scale: z.number().gt(1).max(8) })),
  /** The picture redrawn as photorealistic ASCII art (`POST /v1/images/{id}/ascii`): a new image, already finished. */
  'studio.ascii': ch<JobView>()(StudioAsciiSchema),
  /** Split a song or a recording into vocals and backing track: a new song job with both stems. */
  'studio.musicStems': ch<JobCreated>()(MusicStemsRequestSchema),
  /** Upgrade a song's cover, or paint a new one (docs/MUSIC.md "Cover art"; the web Studio has the full cover studio). */
  'studio.musicCover': ch<{ cover: unknown; job: unknown }>()(z.object({ job_id: jobId, action: z.enum(['upgrade', 'new']) })),
  'studio.jobs': ch<JobList>()(
    z.object({
      kind: z.string().regex(/^[a-z0-9,]{0,80}$/).optional(),
      q: z.string().max(200).optional(),
      state: z.string().regex(/^[a-z,]{0,80}$/).optional(),
      favorites: z.boolean().optional(),
      limit: z.number().int().min(1).max(200).optional(),
      offset: z.number().int().min(0).max(1_000_000).optional(),
      /** "Only mine" (`me`) or "Everyone" (`all`, the owner's and admins' keys); docs/API.md. */
      owner: z.enum(['me', 'all']).optional(),
    }),
  ),
  'studio.job': ch<JobView>()(z.object({ jobId })),
  /** Follow these running jobs' event streams; updates arrive as `studio.job` app events. */
  'studio.follow': ch<{ following: string[] }>()(z.object({ jobIds: z.array(jobId).max(64) })),
  'studio.cancel': ch<JobView | null>()(z.object({ jobId })),
  'studio.favorite': ch<JobView>()(z.object({ jobId, favorite: z.boolean() })),
  'studio.remove': ch<boolean>()(z.object({ jobId })),
  /* Gallery bulk actions and extras (main/studio-gallery.ts, shared/gallery.ts). */
  /** Delete many jobs: the server's bulk route when it has one, else one by one. */
  'studio.removeMany': ch<BulkDeleteResult>()(z.object({ jobIds: z.array(jobId).min(1).max(200) })),
  /** Star or unstar many jobs. */
  'studio.favoriteMany': ch<BulkResult>()(z.object({ jobIds: z.array(jobId).min(1).max(200), favorite: z.boolean() })),
  /** Save many jobs' main files into one folder the user picks (incognito: the temporary folder). */
  'studio.downloadMany': ch<BulkDownloadResult>()(z.object({ jobIds: z.array(jobId).min(1).max(200) })),
  /** Rename a job (an empty name clears it and the title falls back to the prompt). */
  'studio.rename': ch<JobView>()(z.object({ jobId, name: z.string().max(200) })),
  /** "Sing in a library voice": a finished song sung again in a cloned voice (`POST /v1/music/voice`). */
  'studio.musicVoice': ch<JobCreated>()(
    z.object({
      job_id: jobId,
      voice: z.string().regex(/^[A-Za-z0-9_.-]{1,100}$/, 'not a voice id'),
      similarity: z.number().min(0).max(1).optional(),
      pitch: z.union([z.literal('auto'), z.number().int().min(-12).max(12)]).optional(),
      quality: z.enum(['fast', 'high']).optional(),
    }),
  ),
  /**
   * The image editor: a new library image from one of the caller's (`POST /v1/images/{id}/derive`: crop, rotate,
   * flip, resize). With `download`, the new image is then saved to a file the user picks, in that format.
   */
  'studio.derive': ch<{ job: JobView; path: string | null }>()(StudioDeriveSchema),
  /** Save a trimmed / faded copy of a finished sound or song as a new job (`POST /v1/jobs/{id}/clip`). */
  'studio.clip': ch<JobView>()(StudioClipSchema.extend({ jobId })),
  /** "Extend this clip": new clips that start where this video ends (`POST /v1/jobs/{id}/extend`). */
  'studio.videoExtend': ch<JobCreated>()(z.object({
    jobId,
    mode: z.enum(['last_frame', 'smooth']).optional(),
    overlap: z.number().int().min(2).max(5).optional(),
    prompt: z.string().max(2000).optional(),
    seconds: z.number().min(1).max(5).optional(),
    quality: z.enum(['fast', 'quality']).optional(),
  })),
  /** Join 2 to 12 finished clips, in order, into one new video (`POST /v1/videos/join`). */
  'studio.videoJoin': ch<JobView>()(z.object({ jobIds: z.array(jobId).min(2).max(12), trimOverlap: z.boolean().optional(), name: z.string().max(80).optional() })),
  /**
   * The same job again with the inputs the server kept (`POST /v1/jobs/{id}/rerun`); `seed: "random"` for a new take.
   * `{fallback: "form"}` when the server cannot repeat it (voice, inputs gone) or predates the route: load the form.
   */
  'studio.rerun': ch<StudioRerun>()(z.object({ jobId, seed: z.union([z.number().int().min(0).max(2_147_483_647), z.literal('random')]).optional() })),
  /** Delete many jobs at once (`POST /v1/jobs/bulk-delete`; one DELETE each on a server that predates it). */
  'studio.bulkRemove': ch<BulkRemoveResult>()(z.object({ jobIds: z.array(jobId).min(1).max(500), cancelActive: z.boolean().optional() })),
  /** Star or unstar many jobs at once (`POST /v1/jobs/bulk-update`; one PATCH each on an older server). */
  'studio.bulkFavorite': ch<{ updated: string[] }>()(z.object({ jobIds: z.array(jobId).min(1).max(500), favorite: z.boolean() })),
  'studio.file': ch<MediaBytes>()(z.object({ jobId, which: z.enum(JOB_FILE_WHICH), name: z.string().regex(/^[A-Za-z0-9._-]{1,200}$/).optional() })),
  /** Save a job's file (or a 3D export in `format`) to a folder the user picks. */
  'studio.download': ch<{ path: string | null }>()(z.object({ jobId, which: z.enum(JOB_FILE_WHICH).optional(), format: z.string().regex(/^[a-z0-9]{1,12}$/).optional(), name: z.string().regex(/^[A-Za-z0-9._-]{1,200}$/).optional() })),
  /** Copy a job's main file into a session's workspace under `media/<kind>/`. */
  'studio.sendToSession': ch<{ path: string; absPath: string }>()(z.object({ jobId, sessionId: id })),
  'studio.avatar': ch<AvatarState | null>()(z.object({ action: z.enum(['state', 'on', 'off']) })),
  /** One decision (`POST /v1/decisions`, OpenJev): the answer, OpenJev's time and the round trip measured in main. */
  'studio.decide': ch<StudioDecision>()(z.object({ state: z.string().min(1).max(200_000), questions: z.record(z.string(), z.record(z.string(), z.unknown())) }).refine((b) => JSON.stringify(b).length <= 1_000_000, 'the request is too large')),
  /** OpenJev's status on the active server, with that server's address (for the snippets). */
  'studio.decisionsStatus': ch<StudioDecisionsStatus>()(z.object({ fresh: z.boolean().optional() }).optional()),
  /**
   * The Studio's incognito switch (docs/INCOGNITO.md). Without `on`: its state. `on: true` starts an incognito
   * studio session (every request carries its header, the gallery shows only its jobs, downloads go to a temporary
   * folder); `on: false` ends it: the server deletes its media and the temporary folder is removed.
   */
  'studio.incognito': ch<StudioIncognito>()(z.object({ on: z.boolean().optional() }).optional()),
  /**
   * Compare grids (`/v1/sweeps`): one to two axes of seeds, prompts, steps or guidance, one job per cell. `request` is
   * the create body of `kind` (gallery pictures as `moonpie-job:<id>`, as for `studio.create`).
   */
  'studio.sweepCreate': ch<SweepCreated>()(
    z.object({
      kind: z.enum(SWEEP_KINDS),
      request: z.record(z.string(), z.unknown()).refine((b) => JSON.stringify(b).length <= 160_000_000, 'the request is too large'),
      axes: z.array(z.object({ param: z.enum(SWEEP_PARAMS), values: z.array(z.union([z.number(), z.string().max(8000)])).min(1).max(SWEEP_MAX_VALUES) })).min(1).max(SWEEP_MAX_AXES),
    }),
  ),
  /** The caller's recent grids of one kind. */
  'studio.sweeps': ch<{ sweeps: SweepSummary[] }>()(z.object({ kind: z.enum(SWEEP_KINDS).optional() })),
  'studio.sweep': ch<SweepView>()(z.object({ id: sweepId })),
  /** Keep these cells and delete the rest of the grid (unfinished cells are cancelled first); `keep: []` deletes it all. */
  'studio.sweepKeep': ch<SweepTidyResult>()(z.object({ id: sweepId, keep: z.array(jobId).max(16) })),
  /** Stop every request that waits for a cold model (`503 model_loading`); answers how many were stopped. */
  'studio.stopWaiting': ch<{ stopped: number }>()(z.undefined().or(z.null()).optional()),
} as const;

export interface StudioDecision {
  body: DecisionsResponse;
  serverMs: number | null;
  ms: number;
}
export type StudioDecisionsStatus = DecisionsStatus & { baseUrl: string };

/** The Studio's incognito state (`studio.incognito`). */
export interface StudioIncognito {
  on: boolean;
  /** When it was turned on (ms), or null. */
  since: number | null;
  /** The temporary folder its downloads go to, once one was made. */
  folder: string | null;
  /** Files saved into that folder so far. */
  files: number;
}

/** What the Studio refuses while incognito, and why (the server answers 409 `incognito_unavailable` too). */
export const STUDIO_INCOGNITO_OFF_TEXT = 'Saved voices are kept on the server, so cloning, blending, editing and deleting voices are turned off while the Studio is incognito.';

export type MediaChannel = keyof typeof mediaApi;

/* ------------------------------------------------------------ helpers */

export const MEDIA_TOOLS: ReadonlySet<string> = new Set(MEDIA_TOOL_NAMES);
/** Tools whose finished card is a media card (the capability and voice listings are ordinary tool cards). */
export const MEDIA_RESULT_TOOLS: ReadonlySet<string> = new Set(MEDIA_TOOL_NAMES.filter((n) => n !== 'list_media_capabilities' && n !== 'list_voices'));

function isRecord(v: unknown): v is Record<string, unknown> {
  return !!v && typeof v === 'object' && !Array.isArray(v);
}

/** `meta.media` of a finished tool, when it is a well-formed media result. */
export function mediaMetaOf(meta: Record<string, unknown> | null | undefined): MediaResultMeta | null {
  const m = meta?.media;
  if (!isRecord(m) || typeof m.kind !== 'string' || !Array.isArray(m.files)) return null;
  return m as unknown as MediaResultMeta;
}

/** `tool_call_progress.data` when it is media progress. */
export function mediaProgressOf(data: unknown): MediaProgressData | null {
  return isRecord(data) && data.type === 'media_progress' && typeof data.stage === 'string' ? (data as unknown as MediaProgressData) : null;
}

/** What a tool card shows. `result` once a media tool finished with files; `progress` while it runs. */
export type MediaCardChoice = { kind: 'result'; meta: MediaResultMeta } | { kind: 'progress'; data: MediaProgressData } | null;

export function mediaCardFor(tool: { name: string; state: string; meta: Record<string, unknown> | null; mediaProgress?: MediaProgressData | null; permission?: { decision: string | null } | null }): MediaCardChoice {
  const meta = mediaMetaOf(tool.meta);
  if (meta) return { kind: 'result', meta };
  if (!MEDIA_RESULT_TOOLS.has(tool.name)) return null;
  // An approval still waiting keeps the ordinary card: it carries the prompt.
  if (tool.permission && tool.permission.decision === null) return null;
  if (tool.state === 'running') {
    return { kind: 'progress', data: tool.mediaProgress ?? { type: 'media_progress', tool: tool.name as MediaProgressData['tool'], stage: 'submitting', message: 'Sending the request to the server…' } };
  }
  return null;
}

/* ---- the composer chip row */

export type ChipKind = 'image' | '3d' | 'sound' | 'music' | 'video' | 'voice';
export const CHIP_LABEL: Record<ChipKind, string> = { image: 'Image', '3d': '3D', sound: 'Sound', music: 'Music', video: 'Video', voice: 'Voice' };
const CHIP_OF: Partial<Record<CapabilityKind, ChipKind>> = { image: 'image', cutout: 'image', upscale: 'image', '3d': '3d', sound: 'sound', music: 'music', video: 'video', voice: 'voice' };
const CHIP_ORDER: ChipKind[] = ['image', '3d', 'sound', 'music', 'video', 'voice'];

export interface MediaChip {
  kind: ChipKind;
  label: string;
  /** ready = green, cold = amber (loads on first use), failed = red. */
  tone: 'ready' | 'cold' | 'failed';
  tooltip: string;
}

/** "~4 min", "~40 s". */
export function waitText(seconds: number): string {
  if (!Number.isFinite(seconds) || seconds <= 0) return '';
  return seconds >= 90 ? `~${Math.round(seconds / 60)} min` : `~${Math.max(5, Math.round(seconds / 5) * 5)} s`;
}

function toneOf(e: CapabilityEntry): MediaChip['tone'] {
  return e.state === 'ready' ? 'ready' : e.state === 'failed' ? 'failed' : 'cold';
}

/** The chips: installed and allowed kinds only (cutout folds into Image), in a fixed order. Empty: hide the row. */
export function mediaChips(caps: CapabilitiesResponse | null | undefined): MediaChip[] {
  if (!caps) return [];
  const byChip = new Map<ChipKind, CapabilityEntry>();
  for (const g of caps.generators ?? []) {
    const chip = CHIP_OF[g.kind];
    if (!chip || !g.allowed) continue;
    // Image wins over cutout for the dot: it is the one a prompt usually starts with.
    if (!byChip.has(chip) || g.kind === 'image') byChip.set(chip, g);
  }
  return CHIP_ORDER.filter((k) => byChip.has(k)).map((k) => {
    const e = byChip.get(k)!;
    const tone = toneOf(e);
    const wait = waitText(e.wait_s);
    const tooltip =
      tone === 'ready'
        ? `${e.title}: ready`
        : tone === 'failed'
          ? `${e.title}: failed to load${e.detail ? ` (${e.detail})` : ''}`
          : `${e.title}: loads on first use${wait ? `, ${wait}` : ''}`;
    return { kind: k, label: CHIP_LABEL[k], tone, tooltip };
  });
}

/* ---- the Studio tabs */

export const STUDIO_TABS = ['images', '3d', 'sound', 'music', 'video', 'voice', 'avatar', 'decisions', 'train'] as const;
export type StudioTab = (typeof STUDIO_TABS)[number];
export const STUDIO_TAB_LABEL: Record<StudioTab, string> = { images: 'Images', '3d': '3D', sound: 'Sound', music: 'Music', video: 'Video', voice: 'Voice', avatar: 'Avatar', decisions: 'Decisions', train: 'Train' };
/** The scope each tab needs on the key. */
export const STUDIO_TAB_SCOPE: Record<StudioTab, string> = { images: 'images', '3d': '3d', sound: 'sound', music: 'sound', video: 'video', voice: 'voice', avatar: 'avatar', decisions: 'decisions', train: 'training' };
/** Job kinds listed under each tab. */
export const STUDIO_TAB_KINDS: Record<StudioTab, string[]> = { images: ['image', 'cutout'], '3d': ['3d'], sound: ['sound'], music: ['music'], video: ['video'], voice: ['voice'], avatar: ['avatar'], decisions: [], train: [] };
/** The Studio tab of a generator kind. */
const TAB_OF_CAP: Partial<Record<CapabilityKind, StudioTab>> = { image: 'images', cutout: 'images', upscale: 'images', '3d': '3d', sound: 'sound', music: 'music', video: 'video', voice: 'voice', avatar: 'avatar', decisions: 'decisions' };

/**
 * Tabs for the installed kinds the key may use, in order. Training is not a generator in the capabilities list: the
 * Studio asks `training.info` and passes `training: true` when the server answers it for this key.
 */
export function studioTabs(caps: CapabilitiesResponse | null | undefined, extra: { training?: boolean } = {}): StudioTab[] {
  if (!caps) return [];
  const on = new Set<StudioTab>();
  if (extra.training) on.add('train');
  for (const g of caps.generators ?? []) {
    const tab = TAB_OF_CAP[g.kind];
    if (g.allowed && tab) on.add(tab);
  }
  return STUDIO_TABS.filter((t) => on.has(t));
}

/** Installed kinds the key may NOT use (to explain which scope is missing). */
export function deniedKinds(caps: CapabilitiesResponse | null | undefined): { tab: StudioTab; scope: string; title: string }[] {
  if (!caps) return [];
  const out = new Map<StudioTab, { tab: StudioTab; scope: string; title: string }>();
  for (const g of caps.generators ?? []) {
    const tab = TAB_OF_CAP[g.kind];
    if (!g.allowed && tab) out.set(tab, { tab, scope: g.scope, title: g.title });
  }
  for (const t of studioTabs(caps)) out.delete(t);
  return [...out.values()];
}

export function capOf(caps: CapabilitiesResponse | null | undefined, kind: CapabilityKind): CapabilityEntry | null {
  return caps?.generators.find((g) => g.kind === kind) ?? null;
}

/* ---- jobs */

export const ACTIVE_STATES: ReadonlySet<string> = new Set(['queued', 'loading', 'running']);
export const isActiveJob = (j: Pick<JobView, 'state'>): boolean => ACTIVE_STATES.has(j.state);

/** Extension of a job's main file (from its files, else by kind). */
export function mainExt(job: Pick<JobView, 'kind' | 'files' | 'outputs'>): string {
  const main = job.files?.[0]?.name ?? job.outputs?.[0] ?? '';
  const m = /\.([A-Za-z0-9]{1,8})$/.exec(main);
  if (job.kind === '3d') return 'glb';
  if (m) return m[1]!.toLowerCase();
  return job.kind === 'sound' || job.kind === 'music' ? 'wav' : job.kind === 'video' ? 'mp4' : job.kind === 'voice' ? 'mp3' : 'png';
}

/** A file-system friendly name for a job: its name, else the start of its prompt, else its id. */
export function jobFileStem(job: Pick<JobView, 'id' | 'name' | 'params'>): string {
  const prompt = typeof job.params?.prompt === 'string' ? job.params.prompt : typeof job.params?.input === 'string' ? job.params.input : '';
  const source = job.name || prompt;
  if (!source) return job.id;
  const base = source
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, '-')
    .replace(/^-+|-+$/g, '')
    .slice(0, 48);
  return base || job.id;
}

/** Workspace folder of a job kind (`media/<kind>/`), matching the media tools. */
export function mediaDirOf(kind: string): string {
  return kind === 'voice' ? 'speech' : kind;
}

/** The text the composer gets when a Studio result is sent to a session. */
export function referenceText(path: string, kind: string): string {
  const what = kind === '3d' ? 'the 3D model' : kind === 'sound' ? 'the sound' : kind === 'music' ? 'the song' : kind === 'video' ? 'the clip' : kind === 'voice' ? 'the speech' : 'the picture';
  return `Use ${what} at ${path} `;
}

/** Drag-and-drop type of a Studio gallery item (the job id). */
export const MEDIA_DRAG_TYPE = 'application/x-moonpie-job';

/** A job of the Studio queue with one live update of its event stream applied (pure; `studio.job` app events). */
export function applyJobUpdate(job: JobView, update: { state?: string; progress?: number; message?: string }): JobView {
  return {
    ...job,
    ...(update.state ? { state: update.state as JobView['state'] } : {}),
    ...(typeof update.progress === 'number' ? { progress: Math.max(job.progress ?? 0, Math.min(1, update.progress)) } : {}),
    ...(update.message !== undefined ? { message: update.message } : {}),
  };
}

/* ---- songs */

/** What a song's licence allows (`params.commercial_use`, set by the server from the engine): null when unknown. */
export function songCommercialUse(job: Pick<JobView, 'kind' | 'params'>): boolean | null {
  if (job.kind !== 'music') return null;
  const v = job.params?.commercial_use;
  return typeof v === 'boolean' ? v : job.params?.engine === 'levo' ? false : job.params?.engine === 'ace' ? true : null;
}

/** "3:05" from seconds. */
export function songLength(seconds: number): string {
  const s = Math.max(0, Math.round(seconds));
  return `${Math.floor(s / 60)}:${String(s % 60).padStart(2, '0')}`;
}

/** A finished song with vocals and no vocals + backing pair of its own yet: "Split vocals / backing" applies. */
export function canSplitSong(job: Pick<JobView, 'kind' | 'state' | 'files' | 'params'>): boolean {
  if (job.kind !== 'music' || job.state !== 'succeeded' || job.params?.instrumental === true) return false;
  const names = new Set((job.files ?? []).map((f) => f.name));
  return !(names.has('vocals.wav') && names.has('instrumental.wav'));
}

/**
 * The extra audio files of a song (LeVo's separate vocals and backing track, under `/files/`), as download choices:
 * every audio file other than the main mix, with a readable label.
 */
export function songExtraFiles(job: Pick<JobView, 'kind' | 'files'>): { name: string; label: string }[] {
  if (job.kind !== 'music') return [];
  const out: { name: string; label: string }[] = [];
  for (const f of job.files ?? []) {
    if (!/\.(wav|flac|mp3|ogg|m4a)$/i.test(f.name) || /^audio\.(wav|flac|mp3|ogg)$/i.test(f.name) || /preview/i.test(f.name)) continue;
    const label = /vocal/i.test(f.name) ? 'Vocals only' : /(backing|instrumental|accomp|bgm)/i.test(f.name) ? 'Backing track only' : f.name;
    out.push({ name: f.name, label });
  }
  return out;
}

/** Check a song request before it is sent (the server's own rules, so the form can say it at once). Null: fine. */
export function songProblem(req: { engine: string; prompt: string; lyrics: string; instrumental: boolean; seconds: number | null; maxSeconds: number; bpm: string }): string | null {
  const style = req.prompt.trim();
  const lyrics = req.instrumental ? '' : req.lyrics.trim();
  if (req.instrumental && style.length < 2) return 'Describe the style of the instrumental.';
  if (req.engine === 'levo' && !req.instrumental && lyrics.length < 2) return 'LeVo 2 sings only what you write: add lyrics, or make an instrumental.';
  if (style.length < 2 && lyrics.length < 2) return 'Write some lyrics or describe the style.';
  if (req.prompt.length > 1000) return 'Keep the style under 1000 characters.';
  if (!req.instrumental && req.lyrics.length > 8000) return 'Keep the lyrics under 8000 characters.';
  if (req.seconds !== null && (req.seconds < 10 || req.seconds > req.maxSeconds)) return `The length must be 10 to ${req.maxSeconds} seconds with this model.`;
  if (req.bpm !== '' && (!/^\d+$/.test(req.bpm) || Number(req.bpm) < 40 || Number(req.bpm) > 220)) return 'BPM must be 40 to 220.';
  return null;
}
