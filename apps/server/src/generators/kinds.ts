import { randomInt } from 'node:crypto';
import type { IncognitoTag } from '@moonpie/shared';
import { existsSync, mkdirSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import type { JobKind, PriorityClass } from '@moonpie/shared';
import { MUSIC_DELIVERIES, MUSIC_HARMONIES, MUSIC_VOICE_RANGES, MUSIC_VOICE_TONES } from '@moonpie/shared';
import { singerPhrase, withSinger } from './music.js';
import { musicEditRequest } from './music-edit.js';
import { isAdmin, type Principal } from '../auth/principal.js';
import { ApiError } from '../http/errors.js';
import type { WorkerDef } from '../pool/registry.js';
import type { PoolScheduler } from '../pool/scheduler.js';
import { isRecord } from '../util/misc.js';
import type { JobRecord, JobService } from './jobs.js';
import { SchemaError, validate, type JsonSchema } from './schema.js';
import { ImageRuleError, inspect3dImage } from './media.js';
import { decodeBlob, storeBlob, type Blob } from './uploads.js';
import { SONG_UPLOAD_LICENSE, SONG_UPLOAD_LICENSE_NOTE, type SongUpload } from './song-upload.js';
import { engineInfo, type VoiceEngine } from '@moonpie/shared';
import { UPSCALE_MAX_SIDE, UPSCALE_MAX_SOURCE, upscaleSize } from '@moonpie/shared';
import { engineModel, speechSpec, type ResolvedVoice, type SpeechSpecOptions } from './voices.js';
import { wantsStems } from './stems.js';
import { resolveImageLoras } from './training/image-loras.js';

/**
 * Request -> job, per kind. One implementation serves the unified routes and the `studio:*` adapters: the request
 * fields ARE the legacy ones (test/generators/CONFORMANCE.md), so the adapters only reshape answers.
 * Limits come from the worker manifest's `job_schema`; checks the legacy APIs made with their own wording keep it.
 */

const MIB = 1024 * 1024;
const unprocessable = (message: string): ApiError => new ApiError(422, 'invalid_request', message);

export interface Caller {
  principal: Principal | null;
  cls?: PriorityClass;
  /** Incognito (`X-MoonPie-Incognito`, docs/INCOGNITO.md): the jobs are kept in memory and their media apart. */
  incognito?: IncognitoTag | null;
}

/**
 * Picture generators (`POST /v1/images/generations`, `engine`). Klein is the default and the only one that edits
 * (reference pictures); Z-Image-Turbo is an optional, slower text-to-image model with clearer lettering.
 */
export const IMAGE_ENGINES = {
  klein: { model: 'image', label: 'FLUX.2 Klein 4B', steps: 4, max_references: 4, license: 'Apache-2.0' },
  zimage: { model: 'image-zimage', label: 'Z-Image-Turbo', steps: 8, max_references: 0, license: 'Apache-2.0' },
} as const;
export type ImageEngine = keyof typeof IMAGE_ENGINES;

/** The upscaler (`POST /v1/images/upscale`): worker id and the size rules its worker applies too. */
export const UPSCALE_MODEL = 'image-upscale';
export { UPSCALE_MAX_SIDE, UPSCALE_MAX_SOURCE, upscaleSize };

export const SOUND_ENGINES = {
  moss: { model: 'sound', label: 'MOSS-SoundEffect v2.0', steps: 40, cfg_scale: 4.0, max_seconds: 30, sample_rate: 48000, channels: 1, license: 'Apache-2.0' },
  sa3: { model: 'sound-sa3', label: 'Stable Audio 3 Small SFX', steps: 8, cfg_scale: 1.0, max_seconds: 47, sample_rate: 44100, channels: 2, license: 'Stability AI Community License + Gemma Terms' },
} as const;
export type SoundEngine = keyof typeof SOUND_ENGINES;
/** The longest sound any engine makes (`POST /v1/sounds` `seconds` maximum); each engine still checks its own. */
export const SOUND_MAX_SECONDS: number = Math.max(...Object.values(SOUND_ENGINES).map((engine) => engine.max_seconds));

/**
 * Song generators (`POST /v1/music`). `commercial_use` is what the model's licence says about the songs it makes;
 * the Studio shows `license_note` next to the engine, and every job carries both in its parameters.
 */
export const MUSIC_ENGINES = {
  ace: {
    model: 'music-ace', label: 'ACE-Step 1.5 XL', max_seconds: 600, license: 'MIT', commercial_use: true,
    license_note: 'MIT licence. Songs you make may be used commercially.',
  },
  levo: {
    model: 'music-levo', label: 'LeVo 2', max_seconds: 270, license: 'Tencent SongGeneration licence (non-commercial)', commercial_use: false,
    license_note: 'Personal, research and education use only. Not for commercial or production use (Tencent licence).',
  },
} as const;
export type MusicEngine = keyof typeof MUSIC_ENGINES;

/** The worker that sings a finished song again in a voice from the caller's voice library (Seed-VC). */
export const VOICE_SWAP_MODEL = 'music-voice';
export interface VoiceSwapVoice {
  id: string;
  name: string;
  samplePath: string;
  /** Voice profile extras (voice-profiles.ts `singer`): more sung clips, a trained model, the singer's range. */
  stylePaths?: string[];
  checkpointPath?: string | null;
  range?: { lowest_midi: number; highest_midi: number; center_midi: number; voice_type?: string; estimated?: boolean } | null;
  /** What samplePath holds: the person singing, or speaking. */
  from?: 'singing' | 'speech';
}
export const KEY_MATCHES = ['auto', 'octave', 'song', 'off'] as const;
export interface VoiceSwapOptions {
  similarity: number;
  /** 'auto' (octave only, or into the singer's range) or semitones -12..12. */
  pitch: 'auto' | number;
  quality: 'fast' | 'high';
  /** With a singer range: how the song may move into it (`song` also transposes the backing track). */
  keyMatch?: (typeof KEY_MATCHES)[number];
}

/** The convert spec's voice fields for a library voice (a voice profile adds its sung clips, model and range). */
export function swapVoiceSpec(voice: VoiceSwapVoice, opts: VoiceSwapOptions): Record<string, unknown> {
  const out: Record<string, unknown> = { voice_path: voice.samplePath, reference_kind: voice.from ?? 'speech' };
  if (voice.stylePaths?.length) out.style_paths = voice.stylePaths.slice(0, 20);
  if (voice.checkpointPath) out.checkpoint_path = voice.checkpointPath;
  if (voice.range && opts.pitch === 'auto') {
    out.singer_range = { lowest_midi: voice.range.lowest_midi, highest_midi: voice.range.highest_midi, center_midi: voice.range.center_midi };
    out.key_match = opts.keyMatch ?? 'auto';
  }
  return out;
}

/** What a song sung in a library voice records about how the voice was used. */
function swapPublic(voice: VoiceSwapVoice, opts: VoiceSwapOptions): Record<string, unknown> {
  return {
    singer_reference: voice.from ?? 'speech',
    ...(voice.checkpointPath ? { singer_model: true } : {}),
    ...(voice.range && opts.pitch === 'auto' ? { key_match: opts.keyMatch ?? 'auto', singer_range: [voice.range.lowest_midi, voice.range.highest_midi] } : {}),
  };
}

/** `voice_similarity`, `voice_pitch`, `voice_quality`, `voice_key_match` of a request (POST /v1/music and /v1/music/voice). */
export function voiceSwapOptions(body: Record<string, unknown>, prefix = 'voice_'): VoiceSwapOptions {
  const similarity = number(body[`${prefix}similarity`], `${prefix}similarity`, 0.7, 0, 1);
  const rawPitch = body[`${prefix}pitch`];
  const pitch = rawPitch === undefined || rawPitch === null || rawPitch === 'auto' ? 'auto' : integer(rawPitch, `${prefix}pitch`, 0, -12, 12);
  const quality = body[`${prefix}quality`] === undefined || body[`${prefix}quality`] === null ? 'high' : String(body[`${prefix}quality`]);
  if (quality !== 'fast' && quality !== 'high') throw unprocessable(`${prefix}quality must be fast or high`);
  const rawKey = body[`${prefix}key_match`] ?? body.key_match;
  const keyMatch = rawKey === undefined || rawKey === null || rawKey === '' ? 'auto' : String(rawKey);
  if (!(KEY_MATCHES as readonly string[]).includes(keyMatch)) throw unprocessable(`${prefix}key_match must be one of: ${KEY_MATCHES.join(', ')}`);
  return { similarity, pitch, quality, keyMatch: keyMatch as VoiceSwapOptions['keyMatch'] };
}
export const MUSIC_VOCALS = ['auto', 'female', 'male'] as const;
export const MUSIC_QUALITY = ['fast', 'high'] as const;

export const SPEECH_FORMATS = ['mp3', 'opus', 'aac', 'flac', 'wav', 'pcm'];
/** OpenAI voice names the voice worker maps to Kokoro voices (workers/voice/README.md). */
export const OPENAI_VOICES: Record<string, string> = { alloy: 'af_alloy', echo: 'am_echo', fable: 'bm_fable', onyx: 'am_onyx', nova: 'af_nova', shimmer: 'af_sky', ash: 'am_michael', ballad: 'bm_george', coral: 'af_bella', sage: 'af_sarah', verse: 'am_puck', marin: 'af_heart', cedar: 'am_fenrir' };
/** The voice worker's built-in Kokoro list (used when no voice process is up and nothing is cached). */
export const KOKORO_FALLBACK = ['af_heart', 'af_bella', 'af_nicole', 'af_aoede', 'af_kore', 'af_sarah', 'af_nova', 'af_sky', 'af_alloy', 'af_jessica', 'af_river', 'am_michael', 'am_fenrir', 'am_puck', 'am_echo', 'am_eric', 'am_liam', 'am_onyx', 'am_adam', 'bf_emma', 'bf_isabella', 'bf_alice', 'bf_lily', 'bm_george', 'bm_fable', 'bm_lewis', 'bm_daniel', 'ef_dora', 'em_alex', 'ff_siwis', 'hf_alpha', 'hm_omega', 'if_sara', 'im_nicola', 'pf_dora', 'pm_alex'];

export const VIDEO_FPS = 16;
export const VIDEO_QUALITY = { fast: 4, quality: 8 } as const;
export const VIDEO_SIZES: Record<string, Record<string, [number, number]>> = {
  '480p': { '16:9': [832, 480], '9:16': [480, 832], '1:1': [640, 640], '4:3': [720, 544], '3:4': [544, 720] },
  '720p': { '16:9': [1280, 720], '9:16': [720, 1280], '1:1': [960, 960], '4:3': [1088, 816], '3:4': [816, 1088] },
};

/** Nominal ratios the legacy `nearest_aspect` compared with (plain difference, not log). */
export const VIDEO_ASPECTS: Record<string, number> = { '16:9': 16 / 9, '9:16': 9 / 16, '1:1': 1.0, '4:3': 4 / 3, '3:4': 3 / 4 };

export function nearestAspect(width: number, height: number): string {
  const ratio = width / height;
  let best = '16:9';
  let distance = Infinity;
  for (const [label, value] of Object.entries(VIDEO_ASPECTS)) {
    if (Math.abs(value - ratio) < distance) {
      distance = Math.abs(value - ratio);
      best = label;
    }
  }
  return best;
}

/** Python's `round()` to an integer: halves go to the even neighbour. */
export function pyRoundInt(value: number): number {
  const floor = Math.floor(value);
  const diff = value - floor;
  if (diff < 0.5) return floor;
  if (diff > 0.5) return floor + 1;
  return floor % 2 === 0 ? floor : floor + 1;
}

/** Legacy `frame_index`: a keyframe position (`start`, `middle`, `end`, or 0..1) as a frame number. */
export function frameIndex(position: string | number, frames: number): number {
  const named: Record<string, number> = { start: 0.0, first: 0.0, middle: 0.5, mid: 0.5, end: 1.0, last: 1.0 };
  let value: number;
  if (typeof position === 'string') {
    if (position.toLowerCase() in named) value = named[position.toLowerCase()] as number;
    else {
      value = position.trim() === '' ? NaN : Number(position);
      if (Number.isNaN(value)) throw unprocessable('Keyframe position must be start, middle, end or a number 0-1');
    }
  } else value = position;
  if (!(value >= 0 && value <= 1)) throw unprocessable('Keyframe position must be between 0 and 1');
  return pyRoundInt(value * (frames - 1));
}

export const ENGINES_3D = {
  trellis2: {
    name: 'TRELLIS.2 (4B)',
    summary: 'PBR materials (colour, roughness, metallic). Multi-view is experimental.',
    features: { multiview: true, gaussian: false, pbr: true, resolution: true },
    resolutions: ['512', '1024', '1024_cascade', '1536_cascade'],
    default_resolution: '1024_cascade',
    presets: { Fast: { resolution: '512' }, Standard: { resolution: '1024_cascade' }, High: { resolution: '1536_cascade' } },
  },
  pixal3d: {
    name: 'Pixal3D',
    summary: 'Pixel-aligned PBR generation. Single-image, 1024 cascade.',
    features: { multiview: false, gaussian: false, pbr: true, resolution: true },
    resolutions: ['1024_cascade'],
    default_resolution: '1024_cascade',
    presets: { Standard: { resolution: '1024_cascade' } },
  },
} as const;
export const PARAMS_3D: Record<string, { label: string; min: number; max: number; default: number; step: number }> = {
  ss_steps: { label: 'Structure steps', min: 1, max: 50, default: 12, step: 1 },
  ss_cfg: { label: 'Structure guidance', min: 0, max: 20, default: 7.5, step: 0.5 },
  shape_steps: { label: 'Shape steps', min: 1, max: 50, default: 12, step: 1 },
  shape_cfg: { label: 'Shape guidance', min: 0, max: 20, default: 7.5, step: 0.5 },
  tex_steps: { label: 'Texture steps', min: 1, max: 50, default: 12, step: 1 },
  tex_cfg: { label: 'Texture guidance', min: 0, max: 20, default: 1.0, step: 0.5 },
};

function text(value: unknown, field: string, min: number, max: number, options: { optional?: boolean; strip?: boolean } = {}): string {
  if (value === undefined || value === null) {
    if (options.optional) return '';
    throw unprocessable(`${field} is required`);
  }
  if (typeof value !== 'string') throw unprocessable(`${field} must be a string`);
  const cleaned = options.strip === false ? value : value.trim();
  if (cleaned.length < min) throw unprocessable(min <= 1 ? `${field} must not be blank` : `${field} must be at least ${min} characters`);
  if (cleaned.length > max) throw unprocessable(`${field} must be at most ${max} characters`);
  return cleaned;
}

function name80(value: unknown): string | null {
  if (value === undefined || value === null) return null;
  if (typeof value !== 'string' || value.length > 80) throw unprocessable('name must be a string of at most 80 characters');
  return value.trim() || null;
}

function integer(value: unknown, field: string, fallback: number, min: number, max: number): number {
  if (value === undefined || value === null) return fallback;
  if (typeof value !== 'number' || !Number.isInteger(value) || value < min || value > max) throw unprocessable(`${field} must be a whole number from ${min} to ${max}`);
  return value;
}

function number(value: unknown, field: string, fallback: number, min: number, max: number): number {
  if (value === undefined || value === null) return fallback;
  if (typeof value !== 'number' || !Number.isFinite(value) || value < min || value > max) throw unprocessable(`${field} must be a number from ${min} to ${max}`);
  return value;
}

function list(value: unknown, field: string, max: number): unknown[] {
  if (value === undefined || value === null) return [];
  if (!Array.isArray(value)) throw unprocessable(`${field} must be a list`);
  if (value.length > max) throw unprocessable(`${field} takes at most ${max} items`);
  return value;
}

/** Longest text part the voice worker gives Chatterbox (`CHATTERBOX_PART_CHARS` in workers/voice/worker.py). */
const CHATTERBOX_PART_CHARS = 400;

/**
 * About how many parts the voice worker cuts a speech spec into for Chatterbox: each markup piece (or the whole
 * input) in pieces of at most `CHATTERBOX_PART_CHARS`. Only sizes the helper count: the worker makes the real cut.
 */
export function estimateSpeechParts(spec: Record<string, unknown>): number {
  const segments = Array.isArray(spec.segments) && spec.segments.length > 0 ? spec.segments : [{ text: spec.input }];
  let parts = 0;
  for (const segment of segments) {
    const text = isRecord(segment) && typeof segment.text === 'string' ? segment.text : '';
    if (/\w/.test(text)) parts += Math.ceil(text.trim().length / CHATTERBOX_PART_CHARS);
  }
  return parts;
}

/** Legacy "random" seeds: `randrange(2**31)`. */
const randomSeed = (): number => randomInt(0, 2 ** 31);

/** The GPU-free development worker (`workers/dev/fake_worker.py`), whose spec a request may steer with `_dev`. */
export function isFakeWorker(def: Pick<WorkerDef, 'manifest' | 'args'>): boolean {
  return def.manifest.id === 'fake' || (def.args[0] ?? '').replace(/\\/g, '/').endsWith('/workers/dev/fake_worker.py');
}

export class Generators {
  constructor(
    readonly pool: PoolScheduler,
    readonly jobs: JobService,
  ) {}

  /** The spec the worker gets: validated against the manifest schema (defaults applied), or the model's `dev_spec`. */
  private spec(model: string, op: string, spec: Record<string, unknown>, body: Record<string, unknown>, lease = true, principal: Principal | null = null): Record<string, unknown> {
    const def = this.pool.worker(model);
    if (!def) throw new ApiError(503, 'model_unavailable', `${model} is not available on this server`);
    let candidate = spec;
    if (def.devSpec) {
      // Development stand-in (workers/dev/fake_worker.py): its own spec, with the prompt and per-request overrides.
      // A CPU op the stand-in does not have becomes its `cpu` op, which only echoes the op name.
      // `_dev` (per-request overrides: durations, injected failures) only reaches the GPU-free fake worker, or any
      // stand-in when an admin sends it: a client must not steer a configured worker's spec.
      const overrides = isRecord(body._dev) && (isFakeWorker(def) || (principal !== null && isAdmin(principal))) ? body._dev : {};
      if (!lease && !def.manifest.ops?.[op] && def.manifest.ops?.cpu) candidate = { text: op };
      else candidate = { ...def.devSpec, ...(typeof spec.prompt === 'string' && 'prompt' in def.devSpec ? { prompt: spec.prompt.slice(0, 1000) } : {}), ...overrides };
      op = this.op(model, op, lease);
    }
    const schema = (def.manifest.ops?.[op]?.job_schema ?? def.manifest.job_schema) as JsonSchema | undefined;
    if (!schema || '$ref' in schema) return candidate;
    try {
      return validate(schema, candidate) as Record<string, unknown>;
    } catch (error) {
      if (error instanceof SchemaError) throw unprocessable(error.message);
      throw error;
    }
  }

  /** The op name the worker of `model` runs for a logical op (a dev stand-in only has its own ops). */
  private op(model: string, op: string, lease = true): string {
    const manifest = this.pool.worker(model)?.manifest;
    if (manifest?.ops?.[op] || !manifest?.default_op) return op;
    return !lease && manifest.ops?.cpu ? 'cpu' : manifest.default_op;
  }

  private submit(caller: Caller, id: string, kind: JobKind, model: string, op: string, spec: Record<string, unknown>, body: Record<string, unknown>, publicParams: Record<string, unknown>, meta: Record<string, unknown>, lease = true): JobRecord {
    return this.jobs.submit({ id, kind, model, op: this.op(model, op, lease), spec: this.spec(model, op, spec, body, lease, caller.principal), public: publicParams, meta: { ...meta, logical_op: op }, principal: caller.principal, cls: caller.cls, lease, incognito: caller.incognito ?? null });
  }

  private store(kind: JobKind, id: string, name: string, blob: Blob): { path: string } {
    return storeBlob(join(this.jobs.dir(kind, id), 'inputs'), name, blob);
  }

  // ---- images ---------------------------------------------------------------------------------------------

  /** `POST /v1/images/generations` (legacy GenerateRequest, spec 2.1.2). */
  images(caller: Caller, body: Record<string, unknown>): JobRecord[] {
    const prompt = text(body.prompt, 'prompt', 1, 8000, { strip: false });
    if (!prompt.trim()) throw unprocessable('prompt cannot be blank');
    const width = integer(body.width, 'width', 1024, 256, 1536);
    const height = integer(body.height, 'height', 1024, 256, 1536);
    if (width % 16 || height % 16) throw unprocessable('width and height must be multiples of 16');
    // The legacy default seed is 42, not random; an explicit null asks for a random one.
    const seed = body.seed === null ? randomSeed() : integer(body.seed, 'seed', 42, 0, Number.MAX_SAFE_INTEGER);
    const engineName = body.engine === undefined || body.engine === null ? 'klein' : String(body.engine);
    if (!(engineName in IMAGE_ENGINES)) throw unprocessable(`engine must be ${Object.keys(IMAGE_ENGINES).join(' or ')}`);
    const engine = IMAGE_ENGINES[engineName as ImageEngine];
    const steps = integer(body.steps, 'steps', engine.steps, 1, 12);
    const variations = integer(body.variations, 'variations', 1, 1, 4);
    const inline = list(body.reference_images_base64 ?? body.reference_images, 'reference_images_base64', 4);
    const ids = list(body.reference_image_ids, 'reference_image_ids', 4);
    if (inline.length + ids.length > 4) throw unprocessable('At most four reference images are supported');
    const subKind = body.kind === undefined || body.kind === null ? null : text(body.kind, 'kind', 1, 16);
    const parent = body.parent_id === undefined || body.parent_id === null ? null : String(body.parent_id);
    // The legacy service decoded references inside the job; here a bad one is refused at once, with the same sentence.
    const blobs = inline.map((entry) => {
      try {
        return decodeBlob(entry, { label: 'A reference image', maxBytes: 16 * MIB, tooLargeStatus: 422 });
      } catch (error) {
        if (!(error instanceof ApiError)) throw error;
        if (/not valid base64|must be base64/.test(error.message)) throw unprocessable('A reference image is not valid base64');
        if (/is larger than|is empty/.test(error.message)) throw unprocessable('Each reference image must be between 1 byte and 16 MiB');
        throw unprocessable('A reference image could not be decoded');
      }
    });
    const library = ids.map((entry) => {
      const source = typeof entry === 'string' ? this.jobs.get(entry) : null;
      const file = source && this.jobs.visible(caller.principal, source) && (source.kind === 'image' || source.kind === 'cutout') ? this.jobs.file(source, 'image.png') : null;
      if (!file) throw new ApiError(404, 'not_found', `Unknown reference image ${String(entry)}`);
      return { path: file };
    });
    if (engine.max_references === 0 && inline.length + ids.length > 0) throw unprocessable(`${engine.label} cannot edit pictures: use FLUX.2 Klein for reference images`);
    if (engine.model !== 'image') {
      if (!this.pool.hasGenerator(engine.model)) throw new ApiError(503, 'model_unavailable', `${engine.label} is not available: it is not installed on this server`);
      const unhealthy = this.pool.unhealthyReason(engine.model);
      if (unhealthy) throw new ApiError(503, 'model_unavailable', `${engine.label} is not available: ${unhealthy}`);
    }
    // Image LoRAs (docs/TRAINING.md "Image LoRAs"): finished runs the caller may use, merged in by the worker. They are
    // trained for FLUX.2 Klein, so another engine refuses them.
    const loras = resolveImageLoras(this.jobs, caller.principal, body.loras);
    if (loras.specs.length && engine.model !== 'image') throw unprocessable(`${engine.label} cannot use image LoRAs: they are trained for FLUX.2 Klein`);
    this.jobs.admit(caller.principal, 'image', engine.model, variations, 'Generation queue is full; poll an existing job');
    const made: JobRecord[] = [];
    // Variations in one pass (generators/batch.ts): text-to-image only, in groups of `per`; off unless configured.
    const per = blobs.length + library.length === 0 ? this.jobs.batchSize(engine.model, 'generate') : 1;
    let group = '';
    for (let index = 0; index < variations; index += 1) {
      const id = this.jobs.newId('image');
      if (index % per === 0) group = id;
      const size = Math.min(per, variations - (index - (index % per)));
      // Each variation keeps its own copy of the uploads, so deleting one job never breaks another.
      const references = [...blobs.map((blob, n) => this.store('image', id, `reference-${n}`, blob)), ...library];
      const publicParams = { prompt, width, height, seed: seed + index, steps, references: references.length, reference_ids: ids, ...(engineName === 'klein' ? {} : { engine: engineName }), ...(loras.public.length ? { loras: loras.public } : {}) };
      const meta = { name: name80(body.name), favorite: false, parent_id: parent, kind: subKind ?? (references.length ? 'edit' : 'generate'), ...(size > 1 ? { batch: { group, index: index % per, size } } : {}) };
      const spec = engine.max_references === 0 ? { prompt, width, height, seed: seed + index, steps } : { prompt, width, height, seed: seed + index, steps, reference_images: references, ...(loras.specs.length ? { loras: loras.specs } : {}) };
      made.push(this.submit(caller, id, 'image', engine.model, 'generate', spec, body, publicParams, meta));
    }
    return made;
  }

  /**
   * `POST /v1/images/upscale`: a new library image, `scale` times the size of a finished one (Real-ESRGAN, worker
   * `image-upscale`). The long side of the result is capped at UPSCALE_MAX_SIDE; a bigger ask is shrunk to fit.
   */
  upscale(caller: Caller, source: JobRecord | { image: unknown }, body: Record<string, unknown>): JobRecord {
    if (!this.pool.hasGenerator(UPSCALE_MODEL)) throw new ApiError(503, 'model_unavailable', 'The upscaler is not installed on this server');
    const unhealthy = this.pool.unhealthyReason(UPSCALE_MODEL);
    if (unhealthy) throw new ApiError(503, 'model_unavailable', `The upscaler is not available: ${unhealthy}`);
    const raw = body.scale ?? 4;
    if (typeof raw !== 'number' || !Number.isFinite(raw) || raw <= 1 || raw > 8) throw unprocessable('scale must be a number more than 1 and at most 8');
    if (!('id' in source)) return this.upscaleUpload(caller, source.image, raw, body);
    const record = source;
    const file = this.jobs.file(record, 'image.png');
    if (!file || record.state !== 'succeeded') throw new ApiError(409, 'conflict', 'Result is not ready');
    const own = { width: Number(record.params.result.width ?? record.params.public.width) || 0, height: Number(record.params.result.height ?? record.params.public.height) || 0 };
    const size = upscaleSize(own.width, own.height, raw);
    if (size && size.scale <= 1) throw unprocessable(`This picture is already ${own.width} × ${own.height}: the largest upscale is ${UPSCALE_MAX_SIDE} px on the long side`);
    if (Math.max(own.width, own.height) > UPSCALE_MAX_SOURCE) throw unprocessable(`This picture is ${own.width} × ${own.height}: pictures up to ${UPSCALE_MAX_SOURCE} px on the long side can be upscaled`);
    this.jobs.admit(caller.principal, 'image', UPSCALE_MODEL, 1, 'Generation queue is full; poll an existing job');
    const id = this.jobs.newId('image');
    const pub = record.params.public;
    const label = Number.isInteger(raw) ? `${raw}x` : `${raw.toFixed(1)}x`;
    const parentName = record.params.meta.name;
    const name = name80(body.name) ?? (typeof parentName === 'string' && parentName ? `${parentName} (${label})`.slice(0, 80) : null);
    // The source's prompt is kept so the library still says what the picture is; the size is the result's.
    const publicParams = { ...(typeof pub.prompt === 'string' ? { prompt: pub.prompt } : {}), scale: size?.scale ?? raw, source_id: record.id, ...(size ? { width: size.width, height: size.height } : {}) };
    const meta = { name, favorite: false, parent_id: record.id, kind: 'upscale', ...(record.params.meta.has_alpha === true ? { has_alpha: true } : {}) };
    return this.submit(caller, id, 'image', UPSCALE_MODEL, 'upscale', { source: { path: file }, scale: raw }, {}, publicParams, meta);
  }

  /**
   * An upscale of an uploaded picture (an agent's workspace file, not yet in the library): the same size rules,
   * read from the file's header. The result is a library image like any other upscale, with no parent.
   */
  private upscaleUpload(caller: Caller, image: unknown, raw: number, body: Record<string, unknown>): JobRecord {
    const blob = decodeBlob(image, { label: 'image', maxBytes: 64 * MIB, families: ['image'] });
    const own = blob.size;
    if (!own) throw unprocessable('image must be a PNG, JPEG, WebP, BMP, GIF or TIFF picture');
    const size = upscaleSize(own.width, own.height, raw);
    if (size && size.scale <= 1) throw unprocessable(`This picture is already ${own.width} × ${own.height}: the largest upscale is ${UPSCALE_MAX_SIDE} px on the long side`);
    if (Math.max(own.width, own.height) > UPSCALE_MAX_SOURCE) throw unprocessable(`This picture is ${own.width} × ${own.height}: pictures up to ${UPSCALE_MAX_SOURCE} px on the long side can be upscaled`);
    this.jobs.admit(caller.principal, 'image', UPSCALE_MODEL, 1, 'Generation queue is full; poll an existing job');
    const id = this.jobs.newId('image');
    const stored = this.store('image', id, 'source', blob);
    const publicParams = { scale: size?.scale ?? raw, ...(size ? { width: size.width, height: size.height } : {}) };
    const meta = { name: name80(body.name), favorite: false, parent_id: null, kind: 'upscale' };
    return this.submit(caller, id, 'image', UPSCALE_MODEL, 'upscale', { source: stored, scale: raw }, {}, publicParams, meta);
  }

  /** Background removal of an upload or of a library image (`POST /v1/images/cutout`, legacy `/v1/images/{id}/cutout`). */
  cutout(caller: Caller, source: { record: JobRecord } | { image: unknown }, extra: { name?: string | null } = {}): JobRecord {
    this.jobs.admit(caller.principal, 'cutout', 'cutout', 1);
    const id = this.jobs.newId('cutout');
    let image: { path: string };
    let publicParams: Record<string, unknown> = {};
    let parent: string | null = null;
    if ('record' in source) {
      const file = this.jobs.file(source.record, 'image.png');
      if (!file) throw new ApiError(409, 'conflict', 'Result is not ready');
      image = { path: file };
      publicParams = { ...source.record.params.public };
      parent = source.record.id;
      // Legacy `store_derived`: "<name> (cutout)" when the source has a name.
      const parentName = source.record.params.meta.name;
      extra.name ??= typeof parentName === 'string' && parentName ? `${parentName} (cutout)`.slice(0, 80) : null;
    } else {
      image = this.store('cutout', id, 'source', decodeBlob(source.image, { label: 'image', maxBytes: 16 * MIB }));
    }
    return this.submit(caller, id, 'cutout', 'cutout', 'cutout', { image }, {}, publicParams, { name: extra.name ?? null, favorite: false, parent_id: parent, kind: 'cutout', has_alpha: true });
  }

  /**
   * A job of the Avatar studio (generators/avatar-studio.ts): a footage check or profile preparation on the CPU worker
   * (`avatar-prep`, `lease` false), a render or a training run on the GPU worker (`avatar-video`). The spec is checked
   * against the worker's schema here, so a bad request is a 422 now and not a failed job later.
   */
  avatarStudio(caller: Caller, id: string, model: string, op: string, spec: Record<string, unknown>, publicParams: Record<string, unknown>, meta: Record<string, unknown>, lease = true): JobRecord {
    return this.submit(caller, id, 'avatar', model, op, spec, {}, publicParams, meta, lease);
  }

  /** A CPU op on an existing output (thumbnail, format conversion, crop, clip, peaks, export...): a hidden derived job. */
  utility(caller: Caller, parent: JobRecord, model: string, op: string, spec: Record<string, unknown>, options: { cacheKey?: string; hidden?: boolean; lease?: boolean; kind?: JobKind; meta?: Record<string, unknown>; public?: Record<string, unknown> } = {}): JobRecord {
    if (options.cacheKey) {
      const cached = this.jobs.derived(parent.id, options.cacheKey);
      if (cached) return cached;
    }
    const kind = options.kind ?? parent.kind;
    const id = this.jobs.newId(kind);
    const hidden = options.hidden ?? true;
    return this.submit(caller, id, kind, model, op, spec, {}, options.public ?? {}, { parent_id: parent.id, hidden, cache_key: options.cacheKey ?? null, ...options.meta }, options.lease ?? false);
  }

  // ---- 3D -------------------------------------------------------------------------------------------------

  /**
   * `POST /v1/assets` (legacy `studio_api.create_asset`): the checks in the legacy order and wording, the input
   * pictures examined before the request is answered (transparency / black-border rules), 1 to 4 jobs.
   * `ownFiles` are outputs of other jobs of this server (the image studio's "make 3D"), passed by path.
   */
  async assets(caller: Caller, body: Record<string, unknown>, ownFiles: string[] = []): Promise<JobRecord[]> {
    const engine = body.engine === undefined || body.engine === null ? 'trellis2' : String(body.engine);
    if (!(engine in ENGINES_3D)) throw unprocessable('engine must be trellis2 or pixal3d');
    const spec3d = ENGINES_3D[engine as keyof typeof ENGINES_3D];
    const mode = body.mode === undefined || body.mode === null ? 'stochastic' : String(body.mode);
    if (mode !== 'stochastic' && mode !== 'multidiffusion') throw unprocessable('mode must be stochastic or multidiffusion');
    const seed = integer(body.seed, 'seed', 42, 0, 2 ** 62);
    const variations = integer(body.variations, 'variations', 1, 1, 4);
    const resolution = body.resolution === undefined || body.resolution === null ? null : String(body.resolution);
    const many = body.images_base64 ?? body.images;
    const one = body.image_base64 ?? body.image;
    if (many !== undefined && many !== null) list(many, 'images_base64', 8);
    if (engine === 'pixal3d' && resolution !== null && resolution !== '1024_cascade') throw unprocessable('Pixal3D currently supports only 1024 cascade');
    // Legacy: `images_base64 or ([image_base64] if image_base64 else [])`.
    const sources: unknown[] = ownFiles.length ? ownFiles : Array.isArray(many) && many.length ? many : one !== undefined && one !== null && one !== '' ? [one] : [];
    if (sources.length === 0) throw unprocessable('Provide image_base64 or images_base64');
    if (sources.length > 1 && !spec3d.features.multiview) throw unprocessable(`${spec3d.name} does not support multi-view input`);
    if (!this.pool.hasGenerator('3d')) throw new ApiError(503, 'model_unavailable', `${spec3d.name} is not available: the 3D model is not installed on this server`);
    const unhealthy = this.pool.unhealthyReason('3d');
    if (unhealthy) throw new ApiError(503, 'model_unavailable', `${spec3d.name} is not available: ${unhealthy}`);
    const params: Record<string, number> = {};
    if (body.params !== undefined && body.params !== null) {
      if (!isRecord(body.params)) throw unprocessable('params must be an object');
      for (const [key, value] of Object.entries(body.params)) {
        const rule = PARAMS_3D[key];
        if (!rule) throw unprocessable(`Unknown parameter ${key}`);
        if (typeof value !== 'number' || !Number.isFinite(value)) throw unprocessable(`${key} must be a number`);
        if (value < rule.min || value > rule.max) throw unprocessable(`${key} must be between ${rule.min} and ${rule.max}`);
        params[key] = key.endsWith('steps') ? Math.trunc(value) : value;
      }
    }
    const name = name80(body.name);
    // Every picture is decoded and examined now, as the legacy Studio did: a picture the generator cannot use is
    // refused with 422 `Image N: <reason>` instead of failing the job later.
    const blobs: (Blob | null)[] = [];
    const preparation: Record<string, unknown>[] = [];
    for (const [index, source] of sources.entries()) {
      try {
        let bytes: Buffer;
        if (ownFiles.length) bytes = readFileSync(source as string);
        else {
          let blob: Blob;
          try {
            blob = decodeBlob(source, { label: 'Image data', maxBytes: 16 * MIB, tooLargeStatus: 422, raw: true });
          } catch (error) {
            if (!(error instanceof ApiError)) throw error;
            throw new ImageRuleError(/is larger than|is empty/.test(error.message) ? 'Each image must be between 1 byte and 16 MiB' : 'Image data is not valid base64');
          }
          bytes = blob.bytes;
        }
        const info = await inspect3dImage(bytes);
        // (No ffmpeg here: the worker applies the same rules when the job runs.)
        if (info) preparation.push(info);
        blobs.push(ownFiles.length ? null : decodeBlob(bytes, { label: `Image ${index + 1}`, maxBytes: 16 * MIB, tooLargeStatus: 422 }));
      } catch (error) {
        if (error instanceof ImageRuleError) throw unprocessable(`Image ${index + 1}: ${error.message}`);
        if (error instanceof ApiError) throw unprocessable(`Image ${index + 1}: An image could not be decoded. Use a supported PNG, JPEG, WebP, BMP, GIF, or TIFF image.`);
        throw error;
      }
    }
    this.jobs.admit(caller.principal, '3d', '3d', variations, 'The 3D queue is full; wait for a job to finish');
    const made: JobRecord[] = [];
    for (let index = 0; index < variations; index += 1) {
      const id = this.jobs.newId('3d');
      const stored = ownFiles.length ? ownFiles.map((path) => ({ path })) : blobs.map((blob, n) => this.store('3d', id, `image-${n}`, blob as Blob));
      const publicParams = { engine, seed: seed + index, mode, params, gaussian: body.gaussian === true, resolution, smooth_shading: body.smooth_shading === true, inputs: stored.length };
      const base = { images: stored, seed: seed + index, resolution: resolution ?? spec3d.default_resolution, params, mode, gaussian: body.gaussian === true };
      const meta = { name, preparation };
      // Pixal3D is its own op: no model load, but it holds the GPU, so it takes a slot like any generation.
      const record = engine === 'pixal3d' ? this.submit(caller, id, '3d', '3d', 'generate_pixal', base, body, publicParams, meta) : this.submit(caller, id, '3d', '3d', 'generate', { ...base, engine }, body, publicParams, meta);
      made.push(record);
    }
    return made;
  }

  // ---- sound ----------------------------------------------------------------------------------------------

  /** `POST /v1/sounds` (legacy SoundRequest, spec 2.3.2). */
  sounds(caller: Caller, body: Record<string, unknown>): JobRecord[] {
    const prompt = text(body.prompt, 'prompt', 2, 600, { strip: false }).trim();
    const engineName = body.engine === undefined || body.engine === null ? 'moss' : String(body.engine);
    if (engineName !== 'moss' && engineName !== 'sa3') throw unprocessable('engine must be moss or sa3');
    const engine = SOUND_ENGINES[engineName];
    // The legacy API stopped every engine at 30 s; each engine now goes to its own limit (MOSS 30 s, Stable Audio 3 47 s).
    const seconds = number(body.seconds, 'seconds', 5.0, 0.5, SOUND_MAX_SECONDS);
    if (seconds > engine.max_seconds) throw unprocessable(`Maximum length for ${engine.label} is ${engine.max_seconds} seconds`);
    const seed = body.seed === undefined || body.seed === null ? randomSeed() : integer(body.seed, 'seed', 0, 0, 2 ** 31 - 1);
    // The legacy API treated 0 as "unset" for both (`steps or default`).
    const steps = integer(body.steps || null, 'steps', engine.steps, 1, 150);
    const cfg = number(body.cfg_scale || null, 'cfg_scale', engine.cfg_scale, 1.0, 12.0);
    const negative = text(body.negative_prompt, 'negative_prompt', 0, 300, { optional: true });
    const variations = integer(body.variations, 'variations', 1, 1, 4);
    const normalize = body.normalize === undefined || body.normalize === null ? true : body.normalize === true;
    const window = body.window_seconds === undefined || body.window_seconds === null ? null : integer(body.window_seconds, 'window_seconds', 0, 2, 30);
    if (!this.pool.hasGenerator(engine.model)) throw new ApiError(503, 'model_unavailable', `${engine.label} is not available: it is not installed on this server`);
    const unhealthy = this.pool.unhealthyReason(engine.model);
    if (unhealthy) throw new ApiError(503, 'model_unavailable', `${engine.label} is not available: ${unhealthy}`);
    this.jobs.admit(caller.principal, 'sound', engine.model, variations);
    const made: JobRecord[] = [];
    for (let index = 0; index < variations; index += 1) {
      const id = this.jobs.newId('sound');
      const publicParams = { prompt, engine: engineName, seconds, seed: seed + index, steps, cfg_scale: cfg, negative_prompt: negative, normalize, window_seconds: window };
      const spec = { prompt, seconds, seed: seed + index, steps, cfg_scale: cfg, negative_prompt: negative, normalize, window_seconds: window };
      made.push(this.submit(caller, id, 'sound', engine.model, 'generate', spec, body, publicParams, { name: name80(body.name) }));
    }
    return made;
  }

  // ---- music ----------------------------------------------------------------------------------------------

  /**
   * `POST /v1/music`: songs from a style description and lyrics (or instrumentals), 1 to 4 takes with consecutive
   * seeds. `reference_audio` (base64 / data: URL) or `reference_job_id` (a finished sound or song) is a style reference.
   */
  music(caller: Caller, body: Record<string, unknown>, options: { engine?: MusicEngine; variations?: number; voiceSwap?: { voice: VoiceSwapVoice; options: VoiceSwapOptions } | null; meta?: Record<string, unknown> } = {}): JobRecord[] {
    const engineName = body.engine === undefined || body.engine === null ? (options.engine ?? 'ace') : String(body.engine);
    if (!(engineName in MUSIC_ENGINES)) throw unprocessable(`engine must be ${Object.keys(MUSIC_ENGINES).join(' or ')}`);
    const engine = MUSIC_ENGINES[engineName as MusicEngine];
    const prompt = text(body.prompt, 'prompt', 0, 1000, { optional: true });
    const instrumental = body.instrumental === true;
    const lyrics = instrumental ? '' : text(body.lyrics, 'lyrics', 0, 8000, { optional: true, strip: false }).replace(/\r\n?/g, '\n').trim();
    if (prompt.length < 2 && lyrics.length < 2) throw unprocessable('Describe the style of the song or write some lyrics');
    // LeVo sings only what it is given: a song needs lyrics (it reads about 2000 characters of them at most).
    if (engineName === 'levo' && !instrumental && lyrics.length < 2) throw unprocessable('LeVo 2 needs lyrics: write some, or make an instrumental');
    const negative = text(body.negative_prompt, 'negative_prompt', 0, 300, { optional: true });
    const vocal = body.vocal === undefined || body.vocal === null ? 'auto' : String(body.vocal);
    if (!(MUSIC_VOCALS as readonly string[]).includes(vocal)) throw unprocessable('vocal must be auto, female or male');
    const pick = (field: string, choices: readonly string[]): string => {
      const value = body[field] === undefined || body[field] === null || body[field] === '' ? 'auto' : String(body[field]);
      if (!choices.includes(value)) throw unprocessable(`${field} must be one of: ${choices.join(', ')}`);
      return value;
    };
    const voiceRange = pick('voice_range', MUSIC_VOICE_RANGES);
    const delivery = pick('delivery', MUSIC_DELIVERIES);
    const harmony = pick('harmony', MUSIC_HARMONIES);
    let voiceTone: string[] = [];
    if (body.voice_tone !== undefined && body.voice_tone !== null) {
      if (!Array.isArray(body.voice_tone) || body.voice_tone.length > 3) throw unprocessable('voice_tone must be a list of up to 3 tone words');
      voiceTone = [...new Set(body.voice_tone.map(String))];
      const bad = voiceTone.find((tone) => !(MUSIC_VOICE_TONES as readonly string[]).includes(tone));
      if (bad) throw unprocessable(`voice_tone "${bad}" is not one of: ${MUSIC_VOICE_TONES.join(', ')}`);
    }
    // Singer words go to the engine with the style text; an instrumental has no singer.
    const singer = instrumental ? '' : singerPhrase({ range: voiceRange, tones: voiceTone, delivery, harmony }, prompt);
    if (withSinger(prompt, singer).length > 1000) throw unprocessable(`The style text and the singer choices together are longer than 1000 characters: shorten the style by ${withSinger(prompt, singer).length - 1000}`);
    const quality = body.quality === undefined || body.quality === null ? 'high' : String(body.quality);
    if (!(MUSIC_QUALITY as readonly string[]).includes(quality)) throw unprocessable('quality must be fast or high');
    const seconds = body.seconds === undefined || body.seconds === null ? null : number(body.seconds, 'seconds', 0, 10, 600);
    if (seconds !== null && seconds > engine.max_seconds) throw unprocessable(`Maximum length for ${engine.label} is ${engine.max_seconds} seconds`);
    const seed = body.seed === undefined || body.seed === null ? randomSeed() : integer(body.seed, 'seed', 0, 0, 2 ** 31 - 1);
    const bpm = body.bpm === undefined || body.bpm === null ? null : integer(body.bpm, 'bpm', 0, 40, 220);
    const key = text(body.key, 'key', 0, 24, { optional: true }) || null;
    if (key !== null && !/^[A-G](#|b|♯|♭)?\s*(major|minor|maj|min|m)?$/i.test(key)) throw unprocessable('key must look like "C major", "F# minor" or "Bb"');
    const meter = text(body.time_signature, 'time_signature', 0, 8, { optional: true }) || null;
    if (meter !== null && !['2/4', '3/4', '4/4', '6/8'].includes(meter)) throw unprocessable('time_signature must be 2/4, 3/4, 4/4 or 6/8');
    const styleStrength = number(body.style_strength, 'style_strength', 0.5, 0, 1);
    const weirdness = number(body.weirdness, 'weirdness', 0.5, 0, 1);
    const stems = body.stems === true;
    // ACE has no stems of its own: the server splits the finished song with the separator (stems.ts chainStems).
    const splitStems = wantsStems(engineName, body, instrumental, this);
    const normalize = body.normalize === undefined || body.normalize === null ? true : body.normalize === true;
    const variations = integer(body.variations, 'variations', options.variations ?? 2, 1, 4);
    const name = name80(body.name ?? body.title);
    let reference: JobRecord | null = null;
    if (body.reference_job_id !== undefined && body.reference_job_id !== null) {
      if (typeof body.reference_job_id !== 'string') throw unprocessable('reference_job_id must be a job id');
      const found = this.jobs.get(body.reference_job_id);
      if (!found || !this.jobs.visible(caller.principal, found) || (found.kind !== 'music' && found.kind !== 'sound')) throw new ApiError(404, 'not_found', 'Unknown reference job id');
      if (found.state !== 'succeeded' || !this.jobs.file(found, 'audio.wav')) throw new ApiError(409, 'conflict', 'The reference song is not ready yet');
      reference = found;
    }
    const swap = options.voiceSwap ?? null;
    if (swap && instrumental) throw unprocessable('An instrumental has no vocals to sing in another voice: drop singer_voice, or make a song');
    if (swap && !this.pool.hasGenerator(VOICE_SWAP_MODEL)) throw new ApiError(503, 'model_unavailable', 'Singing in a library voice is not available: the voice-swap model is not installed on this server');
    const upload = reference || body.reference_audio === undefined || body.reference_audio === null ? null : decodeBlob(body.reference_audio, { label: 'reference_audio', maxBytes: 24 * MIB, families: ['audio'] });
    if (!this.pool.hasGenerator(engine.model)) throw new ApiError(503, 'model_unavailable', `${engine.label} is not available: it is not installed on this server`);
    const unhealthy = this.pool.unhealthyReason(engine.model);
    if (unhealthy) throw new ApiError(503, 'model_unavailable', `${engine.label} is not available: ${unhealthy}`);
    this.jobs.admit(caller.principal, 'music', engine.model, variations);
    const made: JobRecord[] = [];
    let shared: { path: string } | null = reference ? { path: this.jobs.file(reference, 'audio.wav') as string } : null;
    for (let index = 0; index < variations; index += 1) {
      const id = this.jobs.newId('music');
      // One upload is stored once, with the first take, and the other takes read it from there.
      if (upload && !shared) shared = this.store('music', id, 'reference', upload);
      const settings = { prompt, lyrics, instrumental, negative_prompt: negative, vocal, seconds, seed: seed + index, bpm, key, time_signature: meter, quality, style_strength: styleStrength, weirdness, stems, normalize };
      const singerParams = { voice_range: voiceRange, voice_tone: voiceTone, delivery, harmony, ...(swap ? { singer_voice: swap.voice.id, singer_voice_name: swap.voice.name } : {}) };
      const publicParams = { engine: engineName, ...settings, ...singerParams, reference: reference ? reference.id : upload ? 'upload' : null, license: engine.license, commercial_use: engine.commercial_use };
      // A library voice: when the song is done, the server sings it again in that voice (api.chainVoiceSwap).
      const voiceSwap = swap ? { voice: swap.voice.id, voice_name: swap.voice.name, sample_path: swap.voice.samplePath, ...swap.options } : undefined;
      // The library voice is looked up again when the song is done (api.chainVoiceSwap), so a voice model trained
      // meanwhile is used and nothing but the voice id is copied into the job.
      const meta = { name, favorite: false, parent_id: reference?.id ?? null, commercial_use: engine.commercial_use, ...(voiceSwap ? { voice_swap: voiceSwap } : {}), ...(splitStems ? { stems_split: true } : {}), ...options.meta };
      made.push(this.submit(caller, id, 'music', engine.model, 'generate', { ...settings, prompt: withSinger(prompt, singer), ...(engineName === 'ace' ? { singer } : {}), reference_audio: shared }, body, publicParams, meta));
    }
    return made;
  }

  /**
   * `POST /v1/music/voice`: a finished song sung again in a voice of the caller's library. The vocals are separated
   * (or the song's own stems used), converted with Seed-VC and mixed back over the backing track: a new song job
   * derived from the first, with the first song's licence. `owner` is set when the server chains it by itself.
   */
  musicVoice(caller: Caller, song: JobRecord, voice: VoiceSwapVoice, opts: VoiceSwapOptions, owner?: { keyId: string | null; userId: string | null }): JobRecord {
    if (song.kind !== 'music') throw unprocessable('Only a song can be sung in another voice');
    if (song.state !== 'succeeded') throw new ApiError(409, 'conflict', 'The song is not finished yet');
    const pub = song.params.public;
    if (pub.instrumental === true) throw unprocessable('This song is an instrumental: there are no vocals to sing in another voice');
    const audio = this.jobs.file(song, 'audio.wav');
    if (!audio) throw new ApiError(409, 'conflict', 'The song has no audio file');
    if (!existsSync(voice.samplePath)) throw new ApiError(404, 'not_found', `The voice ${voice.name} has no sample any more`);
    if (!this.pool.hasGenerator(VOICE_SWAP_MODEL)) throw new ApiError(503, 'model_unavailable', 'Singing in a library voice is not available: the voice-swap model is not installed on this server');
    const unhealthy = this.pool.unhealthyReason(VOICE_SWAP_MODEL);
    if (unhealthy) throw new ApiError(503, 'model_unavailable', `The voice-swap model is not available: ${unhealthy}`);
    if (!owner) this.jobs.admit(caller.principal, 'music', VOICE_SWAP_MODEL, 1);
    const vocals = this.jobs.file(song, 'vocals.wav');
    const backing = this.jobs.file(song, 'instrumental.wav');
    const stems = vocals && backing ? { vocals_path: vocals, instrumental_path: backing } : { vocals_path: null, instrumental_path: null };
    const id = this.jobs.newId('music');
    const spec = { song_path: audio, ...swapVoiceSpec(voice, opts), ...stems, pitch: opts.pitch, similarity: opts.similarity, quality: opts.quality, seed: null, normalize: true };
    const commercial = song.params.meta.commercial_use === true || pub.commercial_use === true;
    const publicParams = {
      engine: 'voice', source_job_id: song.id, singer_voice: voice.id, singer_voice_name: voice.name, similarity: opts.similarity, pitch: opts.pitch, quality: opts.quality, ...swapPublic(voice, opts),
      prompt: typeof pub.prompt === 'string' ? pub.prompt : '', lyrics: typeof pub.lyrics === 'string' ? pub.lyrics : '', instrumental: false,
      source_engine: pub.engine ?? null, license: pub.license ?? null, commercial_use: commercial,
    };
    const songName = typeof song.params.meta.name === 'string' && song.params.meta.name ? song.params.meta.name : 'Song';
    const meta = { name: name80(`${songName} (${voice.name})`), favorite: false, parent_id: song.id, commercial_use: commercial, logical_op: 'voice' };
    const record = this.jobs.submit({ id, kind: 'music', model: VOICE_SWAP_MODEL, op: this.op(VOICE_SWAP_MODEL, 'convert'), spec: this.spec(VOICE_SWAP_MODEL, 'convert', spec, {}), public: publicParams, meta, principal: caller.principal, owner, cls: caller.cls, incognito: caller.incognito ?? null });
    return record;
  }

  /**
   * `POST /v1/music/edit`: repaint, cover or extend a finished song (music-edit.ts) with ACE-Step, 1 to 4 takes with
   * consecutive seeds. The song's audio is read in place; the result keeps the song's licence (an edit of a
   * personal-use-only song stays personal use only).
   */
  musicEdit(caller: Caller, song: JobRecord, body: Record<string, unknown>, extraMeta: Record<string, unknown> = {}): JobRecord[] {
    if (song.kind !== 'music') throw unprocessable('Only a song can be edited');
    if (song.state !== 'succeeded') throw new ApiError(409, 'conflict', 'The song is not finished yet');
    const audio = this.jobs.file(song, 'audio.wav');
    if (!audio) throw new ApiError(409, 'conflict', 'The song has no audio file');
    const edit = musicEditRequest(body, song);
    const engine = MUSIC_ENGINES.ace;
    if (!this.pool.hasGenerator(engine.model)) throw new ApiError(503, 'model_unavailable', `Editing songs needs ${engine.label}: it is not installed on this server`);
    const unhealthy = this.pool.unhealthyReason(engine.model);
    if (unhealthy) throw new ApiError(503, 'model_unavailable', `${engine.label} is not available: ${unhealthy}`);
    this.jobs.admit(caller.principal, 'music', engine.model, edit.variations);
    const commercial = song.params.meta.commercial_use !== false && song.params.public.commercial_use !== false;
    const licence = commercial ? { license: engine.license, commercial_use: true } : { license: song.params.public.license ?? null, commercial_use: false };
    const seed = edit.seed ?? randomSeed();
    const made: JobRecord[] = [];
    for (let index = 0; index < edit.variations; index += 1) {
      const id = this.jobs.newId('music');
      const take = seed + index;
      const meta = { name: edit.name, favorite: false, parent_id: song.id, commercial_use: commercial, edit: edit.mode, ...extraMeta };
      made.push(this.submit(caller, id, 'music', engine.model, 'edit', { ...edit.spec, seed: take, source_audio: { path: audio } }, body, { ...edit.public, seed: take, ...licence }, meta));
    }
    return made;
  }

  /**
   * `POST /v1/music/voice` with `song` (an upload) instead of `job_id`: a song the caller brings, sung again in a
   * cloned voice of their library. The upload is stored as the job's input (`inputs/song.<ext>`); the result's
   * licence is "user upload" and it is not for commercial use unless the caller says it may be.
   */
  musicVoiceUpload(caller: Caller, upload: SongUpload, voice: VoiceSwapVoice, opts: VoiceSwapOptions, details: { name: string | null; filename: string | null; commercialUse: boolean }): JobRecord {
    if (!existsSync(voice.samplePath)) throw new ApiError(404, 'not_found', `The voice ${voice.name} has no sample any more`);
    if (!this.pool.hasGenerator(VOICE_SWAP_MODEL)) throw new ApiError(503, 'model_unavailable', 'Singing in a library voice is not available: the voice-swap model is not installed on this server');
    const unhealthy = this.pool.unhealthyReason(VOICE_SWAP_MODEL);
    if (unhealthy) throw new ApiError(503, 'model_unavailable', `The voice-swap model is not available: ${unhealthy}`);
    this.jobs.admit(caller.principal, 'music', VOICE_SWAP_MODEL, 1);
    const id = this.jobs.newId('music');
    const stored = this.store('music', id, 'song', upload.blob);
    const spec = { song_path: stored.path, ...swapVoiceSpec(voice, opts), vocals_path: null, instrumental_path: null, pitch: opts.pitch, similarity: opts.similarity, quality: opts.quality, seed: null, normalize: true };
    const commercial = details.commercialUse;
    const publicParams = {
      engine: 'voice', source: 'upload', source_job_id: null, source_filename: details.filename, source_seconds: upload.seconds,
      singer_voice: voice.id, singer_voice_name: voice.name, similarity: opts.similarity, pitch: opts.pitch, quality: opts.quality, ...swapPublic(voice, opts),
      prompt: '', lyrics: '', instrumental: false, source_engine: null, license: SONG_UPLOAD_LICENSE, license_note: SONG_UPLOAD_LICENSE_NOTE, commercial_use: commercial,
    };
    const base = (details.name ?? (details.filename ? details.filename.replace(/\.[A-Za-z0-9]{1,5}$/, '').trim() : '')).slice(0, 50) || 'My upload';
    const meta = { name: details.name ?? name80(`${base} (${voice.name.slice(0, 25)})`), favorite: false, parent_id: null, commercial_use: commercial, logical_op: 'voice' };
    return this.jobs.submit({ id, kind: 'music', model: VOICE_SWAP_MODEL, op: this.op(VOICE_SWAP_MODEL, 'convert'), spec: this.spec(VOICE_SWAP_MODEL, 'convert', spec, {}), public: publicParams, meta, principal: caller.principal, cls: caller.cls, incognito: caller.incognito ?? null });
  }

  // ---- video ----------------------------------------------------------------------------------------------

  /** `POST /v1/videos` (legacy `video_api.create_video`): same rules, wording, sizes, frame counts and mode names. */
  videos(caller: Caller, body: Record<string, unknown>): JobRecord[] {
    const prompt = text(body.prompt, 'prompt', 2, 2000, { strip: false }).trim();
    const negative = text(body.negative_prompt, 'negative_prompt', 0, 600, { optional: true, strip: false }).trim();
    const resolution = body.resolution === undefined || body.resolution === null ? '480p' : String(body.resolution);
    if (!(resolution in VIDEO_SIZES)) throw unprocessable('resolution must be 480p or 720p');
    const requestedAspect = body.aspect === undefined || body.aspect === null ? 'auto' : String(body.aspect);
    if (requestedAspect !== 'auto' && !(requestedAspect in VIDEO_ASPECTS)) throw unprocessable('aspect must be auto, 16:9, 9:16, 1:1, 4:3 or 3:4');
    const seconds = number(body.seconds, 'seconds', 5.0, 1.0, 5.0);
    const quality = body.quality === undefined || body.quality === null ? 'quality' : String(body.quality);
    if (quality !== 'fast' && quality !== 'quality') throw unprocessable('quality must be fast or quality');
    // Legacy `request.steps or QUALITY[...]`: 0 and null both mean "by quality".
    const steps = body.steps === undefined || body.steps === null ? VIDEO_QUALITY[quality] : integer(body.steps, 'steps', 0, 2, 30);
    const guidance = number(body.guidance, 'guidance', 1.0, 1.0, 8.0);
    const conditioning = number(body.conditioning_scale, 'conditioning_scale', 1.0, 0.0, 2.0);
    const seedGiven = body.seed === undefined || body.seed === null ? null : integer(body.seed, 'seed', 0, 0, 2 ** 31 - 1);
    const variations = integer(body.variations, 'variations', 1, 1, 4);
    const name = name80(body.name);
    const keyframeInputs = list(body.keyframes, 'keyframes', 5).map((entry, index) => {
      if (!isRecord(entry) || typeof entry.image !== 'string') throw unprocessable(`keyframe ${index + 1} must be an object with an image`);
      const position = entry.position === undefined || entry.position === null ? 'start' : entry.position;
      if (typeof position !== 'string' && typeof position !== 'number') throw unprocessable('Keyframe position must be start, middle, end or a number 0-1');
      return { image: entry.image as unknown, position };
    });
    const referenceInputs = list(body.references, 'references', 3).map((entry, index) => {
      if (!isRecord(entry) || typeof entry.image !== 'string') throw unprocessable(`reference ${index + 1} must be an object with an image`);
      const role = entry.role === undefined || entry.role === null ? 'subject' : String(entry.role);
      if (!['subject', 'object', 'scene'].includes(role)) throw unprocessable('reference role must be subject, object or scene');
      return { image: entry.image as unknown, role };
    });
    this.jobs.admit(caller.principal, 'video', 'video', 0);
    // `image` is the first keyframe, at the start.
    if (body.image !== undefined && body.image !== null && body.image !== '') keyframeInputs.unshift({ image: body.image, position: 'start' });

    const picture = (value: unknown, label: string): Blob => {
      try {
        return decodeBlob(value, { label, maxBytes: 12 * MIB });
      } catch (error) {
        if (!(error instanceof ApiError)) throw error;
        if (error.status === 413 || /not valid base64|too small/.test(error.message)) throw error;
        throw unprocessable(`${label} is not a readable image`);
      }
    };
    const small = (blob: Blob, label: string): Blob => {
      if (blob.size && (blob.size.width < 64 || blob.size.height < 64)) throw unprocessable(`${label} is too small (min 64 px)`);
      return blob;
    };
    const images = keyframeInputs.map((entry, index) => ({ blob: small(picture(entry.image, `Keyframe ${index + 1}`), `Keyframe ${index + 1}`), position: entry.position }));
    const refs = referenceInputs.map((entry, index) => ({ blob: small(picture(entry.image, `Reference ${index + 1}`), `Reference ${index + 1}`), role: entry.role }));

    // auto = nearest ratio of the first keyframe, else of the first reference when it is the scene, else 16:9.
    let aspect = requestedAspect;
    if (aspect === 'auto') {
      const first = images[0]?.blob.size ?? (refs[0]?.role === 'scene' ? refs[0].blob.size : null);
      aspect = first && first.height > 0 ? nearestAspect(first.width, first.height) : '16:9';
    }
    const [width, height] = (VIDEO_SIZES[resolution] as Record<string, [number, number]>)[aspect] as [number, number];
    const frames = Math.max(17, Math.min(81, pyRoundInt((seconds * VIDEO_FPS) / 4) * 4 + 1));
    const framed = images.map((entry) => ({ ...entry, frame: frameIndex(entry.position, frames) }));
    const mode = refs.length && framed.length ? 'keyframes+references' : refs.length ? 'references' : framed.length > 1 || (framed.length === 1 && framed[0]?.frame !== 0) ? 'keyframes' : framed.length ? 'image' : 'text';
    const seed = seedGiven ?? randomSeed();
    this.jobs.admit(caller.principal, 'video', 'video', variations);
    const made: JobRecord[] = [];
    for (let index = 0; index < variations; index += 1) {
      const id = this.jobs.newId('video');
      const storedKeyframes = framed.map((entry, n) => ({ image: this.store('video', id, `keyframe-${n}`, entry.blob), position: entry.frame / (frames - 1), frame: entry.frame, n }));
      const storedReferences = refs.map((entry, n) => ({ image: this.store('video', id, `reference-${n}-${entry.role}`, entry.blob), role: entry.role }));
      // Two keyframes on one frame: the later one wins, in the place of the first (the legacy `kf` dict).
      const byFrame = new Map<number, number>();
      for (const entry of storedKeyframes) byFrame.set(entry.frame, entry.n);
      const inputs = [
        ...[...byFrame.entries()].map(([frame, n]) => ({ kind: 'keyframe', frame, name: `keyframe-${n}.png` })),
        ...storedReferences.map((entry, n) => ({ kind: entry.role, name: `reference-${n}-${entry.role}.png` })),
      ];
      const publicParams = { prompt, negative_prompt: negative, mode, width, height, aspect, resolution, num_frames: frames, fps: VIDEO_FPS, seconds: Math.round((frames / VIDEO_FPS) * 100) / 100, quality, steps, guidance, conditioning_scale: conditioning, seed: seed + index, inputs };
      const spec = {
        prompt,
        negative_prompt: negative,
        image: null,
        keyframes: storedKeyframes.map((entry) => ({ image: entry.image, position: entry.position })),
        references: storedReferences,
        aspect,
        resolution,
        seconds,
        quality,
        steps,
        guidance,
        conditioning_scale: conditioning,
        seed: seed + index,
      };
      made.push(this.submit(caller, id, 'video', 'video', 'generate', spec, body, publicParams, { name }));
    }
    return made;
  }

  // ---- voice ----------------------------------------------------------------------------------------------

  /**
   * `POST /v1/audio/speech` (OpenAI shape): one job on the voice worker's `speech` op. `companionOf` names a model
   * whose replica already runs a voice process (the avatar): the job then runs there instead of loading a second copy.
   */
  speech(caller: Caller, body: Record<string, unknown>, model: string, companionOf: string | null = null, voice: ResolvedVoice | null = null, options: SpeechSpecOptions & { engineModels?: Partial<Record<string, string>>; splitHelpers?: number; meta?: Record<string, unknown> } = {}): JobRecord {
    const bad = (message: string, param: string): ApiError => new ApiError(400, 'invalid_request', message, { param });
    if (typeof body.input !== 'string' || body.input.trim().length === 0) throw bad('input is required: the text to speak', 'input');
    if (body.input.length > 4096) throw bad('input must be at most 4096 characters', 'input');
    const input = body.input;
    const format = body.response_format === undefined || body.response_format === null ? 'mp3' : String(body.response_format);
    if (!SPEECH_FORMATS.includes(format)) throw bad('response_format must be mp3, opus, aac, flac, wav or pcm', 'response_format');
    const streamFormat = body.stream_format === undefined || body.stream_format === null ? 'audio' : String(body.stream_format);
    if (streamFormat !== 'audio' && streamFormat !== 'sse') throw bad('stream_format must be audio or sse', 'stream_format');
    // "sse" is served by generators/speech-pro.ts: the worker sends each part as it is spoken (`stream_pcm`).
    if (body.voice !== undefined && body.voice !== null && typeof body.voice !== 'string') throw bad('voice must be the name of a voice; see GET /v1/audio/voices', 'voice');
    if (body.speed !== undefined && body.speed !== null && (typeof body.speed !== 'number' || body.speed < 0.25 || body.speed > 4.0)) throw bad('speed must be a number from 0.25 to 4.0', 'speed');
    // The Moon-Pie extras (engine, preset, emotion and sampling, blends, output, markup): generators/voices.ts.
    const seed = body.seed === undefined || body.seed === null ? randomSeed() : body.seed;
    if (typeof seed !== 'number' || !Number.isInteger(seed) || seed < 0 || seed > 2 ** 31 - 1) throw bad('seed must be a whole number from 0 to 2147483647', 'seed');
    const built = speechSpec({ ...body, input, response_format: format }, voice ?? (typeof body.voice === 'string' ? { type: 'builtin', id: body.voice, name: null } : null), seed, options);
    // CosyVoice and IndexTTS-2 are workers of their own; the others run in the voice worker (or the avatar's copy).
    const engine = built.spec.engine as VoiceEngine;
    const own = engineModel(engine, model, options.engineModels);
    if (own !== model) {
      const label = engineInfo(engine)?.label ?? engine;
      if (!this.pool.hasGenerator(own)) throw new ApiError(503, 'model_unavailable', `${label} is not installed on this server`, { param: 'engine' });
      const unhealthy = this.pool.unhealthyReason(own);
      if (unhealthy) throw new ApiError(503, 'model_unavailable', `${label} is not available: ${unhealthy}`, { param: 'engine' });
    }
    if (own === model) companionOf = engine === 'chatterbox_mtl' ? null : companionOf; // the avatar's copy loads no Multilingual model
    const target = own !== model ? own : (companionOf ?? model);
    // A hidden part of a narration (generators/speech-pro.ts) was admitted with its narration: only check the model.
    this.jobs.admit(caller.principal, 'voice', target, options.meta?.hidden === true ? 0 : 1);
    const id = this.jobs.newId('voice');
    const meta = { ...options.meta, ...(companionOf && target === companionOf ? { worker: model, usage_model: model } : {}), ...(built.warnings.length ? { markup_warnings: built.warnings.slice(0, 10) } : {}) };
    const helpers = target === model ? this.speechHelpers(model, engine, built.spec, options.splitHelpers ?? 0) : 0;
    const job = this.submit(caller, id, 'voice', target, 'speech', helpers > 0 ? { ...built.spec, split: true } : built.spec, body, built.publicParams, meta);
    if (helpers > 0) this.shareSpeech(caller, job, model, built.spec, body, helpers);
    return job;
  }

  /**
   * How many helper jobs a speech request shares its parts with (0: spoken by one replica). Only Chatterbox (the slow
   * engine; Kokoro is done before a helper could load), only with a voice model that may speak more than one part at once (replicas, or copies per replica),
   * only for a text of two parts or more, and only while nothing else waits for the model: a backlog of requests
   * already keeps every replica busy, and helpers would only take turns from it.
   */
  private speechHelpers(model: string, engine: VoiceEngine, spec: Record<string, unknown>, wanted: number): number {
    if (wanted <= 0 || (engine !== 'chatterbox' && engine !== 'chatterbox_mtl')) return 0;
    const voice = this.pool.model(model);
    // English Chatterbox can run several copies per replica (pool.models.<voice>.copies), each speaking a part at once;
    // Chatterbox Multilingual has one copy per replica.
    const slots = (voice?.maxReplicas ?? 1) * (engine === 'chatterbox' ? Math.max(1, voice?.capacity ?? 1) : 1);
    if (slots < 2 || this.jobs.waitingFor(model) > 0) return 0;
    const parts = estimateSpeechParts(spec);
    return Math.max(0, Math.min(wanted, slots - 1, parts - 1));
  }

  /**
   * Helper jobs of a shared speech job: hidden, derived from it (incognito when it is), the same spec with `help_dir`
   * set to its parts folder. The worker hands each part to whichever replica claims it first; the main job waits for
   * the parts helpers took and speaks itself any a helper gives back. When the main job ends the helpers still
   * waiting are cancelled, and every helper's record and files are deleted once it has stopped.
   */
  private shareSpeech(caller: Caller, job: JobRecord, model: string, spec: Record<string, unknown>, body: Record<string, unknown>, count: number): void {
    const dir = join(this.jobs.dirOf(job), 'parts');
    try {
      mkdirSync(dir, { recursive: true });
    } catch {
      return; // the main job speaks every part itself
    }
    const helpers: JobRecord[] = [];
    for (let index = 0; index < count; index += 1) {
      try {
        helpers.push(this.submit(caller, this.jobs.newId('voice'), 'voice', model, 'speech', { ...spec, help_dir: dir }, body, {}, { hidden: true, parent_id: job.id, helper_of: job.id }));
      } catch {
        break; // a helper is an extra: without it the main job does the work
      }
    }
    const tidy = (helper: JobRecord): void => {
      void this.jobs.wait(helper.id, 900_000).then((finished) => {
        if (!this.jobs.isActive(finished.id)) this.jobs.remove(finished);
      }).catch(() => undefined);
    };
    void this.jobs.wait(job.id, 3_600_000).catch(() => null).finally(() => {
      for (const helper of helpers) {
        if (this.jobs.isActive(helper.id)) void this.jobs.cancel(helper.id).catch(() => undefined);
        tidy(helper);
      }
    });
  }

  // ---- training ---------------------------------------------------------------------------------------------

  /**
   * A job of kind `train` for the training worker (docs/TRAINING.md, generators/training/): a run (`train`), or one of
   * its helper ops (`export`, `sample`, `dataset_import`, `dataset_inspect`). The spec is checked against the op's
   * `job_schema` in the worker manifest (defaults filled in), like every other kind. Whether the op needs a GPU slot is
   * the manifest's `requires_model` unless `lease` says.
   */
  trainJob(caller: Caller, input: { id?: string; model: string; op: string; spec: Record<string, unknown>; public?: Record<string, unknown>; meta?: Record<string, unknown>; lease?: boolean; owner?: { keyId: string | null; userId: string | null } }): JobRecord {
    const def = this.pool.worker(input.model);
    if (!def) throw new ApiError(503, 'model_unavailable', `the training worker (${input.model}) is not installed on this server`);
    const lease = input.lease ?? def.manifest.ops?.[input.op]?.requires_model ?? true;
    const id = input.id ?? this.jobs.newId('train');
    return this.jobs.submit({
      id,
      kind: 'train',
      model: input.model,
      op: this.op(input.model, input.op, lease),
      spec: this.spec(input.model, input.op, input.spec, {}, lease, caller.principal),
      public: input.public ?? {},
      meta: { ...input.meta, logical_op: input.op },
      principal: caller.principal,
      ...(input.owner ? { owner: input.owner } : {}),
      cls: caller.cls,
      lease,
      // Training data, runs and their models are stored by design.
      incognito: null,
    });
  }

  /** Does the job have this output on disk? */
  has(record: JobRecord, name: string): boolean {
    return existsSync(join(this.jobs.dirOf(record), name));
  }
}
