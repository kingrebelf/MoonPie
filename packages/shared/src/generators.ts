/**
 * Section 9, the generator surface as the server really speaks it (apps/server/src/generators): the unified job
 * object, the create requests of each kind, and the small answers around them. Types only; the limits in the
 * comments are the ones `generators/kinds.ts` enforces (a violation is a 422 with one sentence).
 */
import type { SpeechControls } from './voice.js';
import type { Job, JobKind, JobState } from './contracts.js';

/** One output file of a job (`GET /v1/jobs/{id}/files/{name}`). */
export interface JobFile {
  name: string;
  /** The extension without the dot, e.g. `png`, `wav`, `mp4`, `npz`. */
  kind: string;
  bytes: number;
  mime: string;
}

/**
 * The unified job object: `GET /v1/jobs/{id}`, the rows of `GET /v1/jobs` and `GET /v1/images`, the answers of
 * create, cancel and `PATCH`. The `*_url` fields beyond `status_url` and `events_url` exist once the job succeeded.
 * Times are epoch seconds.
 */
export interface JobView extends Job {
  /** The worker operation, e.g. `generate`, `cutout`, `speech`, `clip`. */
  op: string;
  /** A recast (docs/RECAST.md): where it is (reading, movement, part n of m, voice). */
  recast?: import('./recast.js').RecastProgress;
  /** An incognito job (docs/INCOGNITO.md): not in the library, deleted when its session ends or at `expires_at`. */
  incognito?: boolean;
  /** When an incognito job is deleted at the latest (epoch seconds). Absent on ordinary jobs. */
  expires_at?: number | null;
  files: JobFile[];
  /** What the worker reported about the result (`width`, `height`, `duration`, `sample_rate`, `faces`, `seed`...). */
  metadata: Record<string, unknown>;
  name: string | null;
  /** Starred in the library. Set with `PATCH /v1/jobs/{id}` `{favorite}`; `GET /v1/jobs?favorites=1` lists only these. */
  favorite: boolean;
  /** Whether `thumb_url` can be fetched now (an image, a 3D asset with a saved render, a video's poster, a sound's waveform). */
  has_thumb: boolean;
  /** The job this one was made from (a cutout or edit of an image, a clip of a sound). */
  parent_id: string | null;
  gpu: number | null;
  replica: string | null;
  attempts: number;
  /** 1-based place in the model's queue while `queued` or `loading` (0 in the answer of create, before the queue has placed it), else null. */
  queue_position: number | null;
  /** The scheduler's sentence for why the job waits, e.g. "waiting for GPU 2: image busy (2 jobs)". */
  waiting_reason: string | null;
  status_url: string;
  events_url: string;
  result_url?: string;
  /**
   * Present when `has_thumb`: a small picture of the result, whatever the kind. Images and cutouts: a 512 px JPEG; 3D:
   * the saved render (JPEG); video: the poster frame (JPEG); sound: the waveform (SVG).
   */
  thumb_url?: string;
  /** 3D: the GLB with default options (made on demand, may take a moment) and the raw mesh (npz). */
  glb_url?: string;
  geometry_url?: string;
  /** Sound: `?format=wav|flac|mp3|ogg`. */
  audio_url?: string;
  /** Sound: the waveform as numbers (`?points=`). */
  peaks_url?: string;
  video_url?: string;
  poster_url?: string;
  last_frame_url?: string;
}

/** `202` of every create route: the first job, plus all of them when `variations` asked for several. */
export type JobCreated = JobView & { ids: string[]; jobs: JobView[] };

/** `GET /v1/jobs?kind=&state=&q=&limit=&offset=` (newest first; `kind` may list several, comma separated). */
export interface JobList {
  total: number;
  jobs: JobView[];
  /** `owner=me|all`: whose jobs these are (docs/API.md). Absent on servers before the filter. */
  owner?: 'me' | 'all';
  /** Whether the caller may ask for `owner=all` (the owner and admins). */
  can_see_all?: boolean;
}

/** `GET /v1/images?q=&favorites=&kind=&limit=&offset=`: the image library (images and cutouts, newest first). */
export interface ImageLibrary {
  total: number;
  images: JobView[];
  owner?: 'me' | 'all';
  can_see_all?: boolean;
}

/** `PATCH /v1/jobs/{id}` (and `PATCH /v1/images/{id}`). */
export interface JobPatch {
  /** At most 80 characters; null or blank clears it. */
  name?: string | null;
  favorite?: boolean;
}

/** `DELETE /v1/jobs/{id}` (409 while the job is queued, loading or running: cancel it first). */
export interface JobDeleted {
  deleted: string;
}

/** `GET /v1/jobs/{id}/events` (SSE; the event name equals `type`). The stream ends after `done`. */
export type JobStreamEvent =
  | { type: 'state'; state: JobState; time: number }
  | { type: 'progress'; progress: number; message?: string; time: number }
  | { type: 'done'; job: JobView };

/** An upload inside JSON: plain base64 or a `data:` URL. The server sniffs the type. */
export type Base64Upload = string;

/** `POST /v1/images/generations`. */
export interface ImageRequest {
  /** 1 to 8000 characters, not blank. */
  prompt: string;
  /** 256 to 1536, a multiple of 16. Default 1024. */
  width?: number;
  height?: number;
  /** 0 and up. Omitted: 42. `null`: a random seed. Variation `n` uses `seed + n`. */
  seed?: number | null;
  /** Picture model: `klein` (FLUX.2 Klein 4B, default) or `zimage` (Z-Image-Turbo, optional: text only, no references). */
  engine?: 'klein' | 'zimage';
  /** 1 to 12. Default 4 (Klein), 8 (Z-Image-Turbo). */
  steps?: number;
  /** 1 to 4 jobs. Default 1. */
  variations?: number;
  /** Up to 4 pictures in total with `reference_image_ids`, 16 MiB each. */
  reference_images_base64?: Base64Upload[];
  /** Ids of finished images or cutouts of the library. */
  reference_image_ids?: string[];
  /** Up to 3 image LoRAs trained in the Training studio (`GET /v1/images/loras`): id, scale -2 to 2 (default 1), optional checkpoint step. */
  loras?: { id: string; scale?: number; step?: number }[];
  /** At most 80 characters. */
  name?: string | null;
  parent_id?: string | null;
}

/** `POST /v1/images/cutout`: background removal of an upload or of a library image. */
export interface CutoutRequest {
  image?: Base64Upload;
  image_id?: string;
  name?: string;
}

/**
 * `POST /v1/images/upscale`: a new library image, `scale` times bigger (Real-ESRGAN, optional worker `image-upscale`).
 * The long side of the result is capped at 8192 px (a bigger ask is shrunk to fit); sources up to 4096 px.
 */
export interface UpscaleRequest {
  /** A finished image or cutout. One of `image_id` and `image`. */
  image_id?: string;
  /** Or an uploaded picture (base64 or a data URL, up to 64 MiB): a new library image with no parent. */
  image?: string;
  /** More than 1, at most 8. Default 4. 2: 1024 -> 2048, 4: -> 4096, 8: -> 8192. */
  scale?: number;
  /** Default: "<source name> (<scale>x)" when the source has a name. */
  name?: string;
}

export type AssetEngineId = 'trellis2' | 'pixal3d';

/** `POST /v1/assets`. */
export interface AssetRequest {
  /** One picture, or up to 8 views of one object (engines with `features.multiview`). 16 MiB each, 32 to 4096 px. */
  image_base64?: Base64Upload;
  images_base64?: Base64Upload[];
  /** Default `trellis2`. */
  engine?: AssetEngineId;
  /** Default `stochastic`. */
  mode?: 'stochastic' | 'multidiffusion';
  /** Default 42. */
  seed?: number;
  /** 1 to 4. */
  variations?: number;
  /** One of the engine's `resolutions`; omitted: its default. */
  resolution?: string | null;
  /** Keys and ranges from `GET /v1/engines` (`params`). */
  params?: Record<string, number>;
  gaussian?: boolean;
  smooth_shading?: boolean;
  name?: string | null;
}

export interface AssetEngine {
  id: AssetEngineId | string;
  name: string;
  features: { multiview: boolean; gaussian: boolean; pbr: boolean; resolution: boolean };
  resolutions: string[];
  default_resolution: string;
  /** Preset label to resolution. */
  presets: Record<string, string>;
  params: Record<string, { label: string; min: number; max: number; default: number; step: number }>;
  available: boolean;
  queued: number;
  /** Why it is not available, in one sentence. */
  reason: string | null;
  eligible_gpus: number[];
}

/** `GET /v1/engines`. */
export interface EngineList {
  engines: AssetEngine[];
  /** Export formats of `POST /v1/jobs/{id}/export/{fmt}`. */
  formats: string[];
}

export type SoundEngineId = 'moss' | 'sa3';

/** `POST /v1/sounds`. */
export interface SoundRequest {
  /** 2 to 600 characters. */
  prompt: string;
  /** Default `moss` (MOSS-SoundEffect, up to 30 s). `sa3` is Stable Audio 3. */
  engine?: SoundEngineId;
  /** 0.5 to 30. Default 5. */
  seconds?: number;
  /** 0 to 2^31-1. Omitted or null: random. */
  seed?: number | null;
  /** 1 to 150. Omitted: the engine's default (moss 40, sa3 8). */
  steps?: number;
  /** 1 to 12. Omitted: the engine's default (moss 4, sa3 1). */
  cfg_scale?: number;
  /** At most 300 characters. */
  negative_prompt?: string;
  variations?: number;
  /** Default true. */
  normalize?: boolean;
  /** 2 to 30. */
  window_seconds?: number | null;
  name?: string | null;
}

export type MusicEngineId = 'ace' | 'levo';

/**
 * Singer controls of `POST /v1/music`. Every one has an `auto` (or empty) choice that leaves it to the model. They
 * become words of the style text both engines read (ACE's caption, LeVo's tag description): steering, not a clone.
 */
export const MUSIC_VOICE_RANGES = ['auto', 'soprano', 'alto', 'tenor', 'baritone', 'bass'] as const;
export const MUSIC_VOICE_TONES = ['warm', 'bright', 'breathy', 'raspy', 'smooth', 'powerful', 'airy', 'husky', 'deep', 'gritty'] as const;
export const MUSIC_DELIVERIES = ['auto', 'belting', 'soft', 'crooning', 'rap', 'falsetto', 'operatic', 'spoken word'] as const;
export const MUSIC_HARMONIES = ['auto', 'solo', 'harmonies', 'choir'] as const;
export type MusicVoiceRange = (typeof MUSIC_VOICE_RANGES)[number];
export type MusicVoiceTone = (typeof MUSIC_VOICE_TONES)[number];
export type MusicDelivery = (typeof MUSIC_DELIVERIES)[number];
export type MusicHarmony = (typeof MUSIC_HARMONIES)[number];

/** `POST /v1/music`: a song (or an instrumental) from a style description and lyrics. */
export interface MusicRequest {
  /** Omitted: the server's `generators.music_engine` (default `ace`). */
  engine?: MusicEngineId;
  /** Style: genre, mood, instruments, vocal. At most 1000 characters; this or `lyrics` must be given. */
  prompt?: string;
  /** Lyrics with section tags ([Verse], [Chorus], [Bridge], …). At most 8000 characters. Ignored when instrumental. */
  lyrics?: string;
  instrumental?: boolean;
  /** "Exclude styles". At most 300 characters. */
  negative_prompt?: string;
  vocal?: 'auto' | 'female' | 'male';
  /** Singer's range; `auto` (default) leaves it to the model. */
  voice_range?: MusicVoiceRange;
  /** Up to 3 tone words (breathy, raspy, …); empty (default) leaves it to the model. */
  voice_tone?: MusicVoiceTone[];
  /** How the lead sings (belting, soft, rap, …); `auto` (default) leaves it to the model. */
  delivery?: MusicDelivery;
  /** Backing vocals: solo lead, harmonies or a choir; `auto` (default) leaves it to the model. */
  harmony?: MusicHarmony;
  /** 10 to the engine's maximum (ace 600, levo 270). Omitted or null: the model decides from the lyrics. */
  seconds?: number | null;
  seed?: number | null;
  bpm?: number | null;
  /** "C major", "F# minor". */
  key?: string | null;
  time_signature?: '2/4' | '3/4' | '4/4' | '6/8' | null;
  /** `fast` drafts, `high` (default) finished takes. */
  quality?: 'fast' | 'high';
  /** 0 to 1, default 0.5: how closely the song follows the style text. */
  style_strength?: number;
  /** 0 to 1, default 0.5: how adventurous the composition is. */
  weirdness?: number;
  /** A style reference: base64 or a data: URL of WAV, FLAC, MP3, OGG or M4A (24 MiB at most). */
  reference_audio?: Base64Upload | null;
  /** A finished sound or song of yours as the style reference. */
  reference_job_id?: string | null;
  /** Also keep the vocals and the backing track as separate files. */
  stems?: boolean;
  normalize?: boolean;
  /** 1 to 4 takes; omitted: `generators.music_variations` (default 2). */
  variations?: number;
  /** The song title. */
  name?: string | null;
  /**
   * A cloned voice of your voice library: when each take is done, the server sings it again in that voice (a second
   * job, derived from the take). `voice_similarity`, `voice_pitch`, `voice_quality` as in `MusicVoiceRequest`.
   */
  singer_voice?: string | null;
  voice_similarity?: number;
  voice_pitch?: 'auto' | number;
  voice_quality?: 'fast' | 'high';
  /**
   * Cover art (docs/MUSIC.md): omitted = a draft cover when the server's `generators.music_covers.auto` is on (and the
   * caller has the `images` scope); false = none; true = a draft even when auto covers are off.
   */
  cover?: boolean;
  /** Quality of that draft: tiny, fast or better (default `generators.music_covers.draft_quality`). */
  cover_quality?: 'tiny' | 'fast' | 'better';
  /** A draft made from the form (`POST /v1/music/covers`) for the takes to use instead of painting another. */
  cover_job_id?: string | null;
}

/** `POST /v1/music/lyrics`. */
export interface MusicLyricsRequest {
  idea?: string;
  style?: string;
  draft?: string;
  language?: string;
  length?: 'short' | 'normal' | 'long';
}

export interface MusicLyrics {
  title: string;
  style: string;
  lyrics: string;
  model: string;
}

/** One entry of `GET /v1/music/engines`. */
export interface MusicEngineInfo {
  id: MusicEngineId;
  label: string;
  model: string;
  state: 'ready' | 'loading' | 'cold' | 'failed';
  wait_s: number;
  run_s: number;
  detail: string;
  license: string;
  /** What the licence allows for the songs: false = personal, research and education use only. */
  commercial_use: boolean;
  license_note: string;
  max_seconds: number;
  sample_rate: number | null;
  channels: number;
}

export interface MusicEngineList {
  engines: MusicEngineInfo[];
  default: MusicEngineId | null;
  /** Singing songs again in a library voice (`singer_voice`, `POST /v1/music/voice`); null when not installed. */
  voice_swap?: { state: string; license_note: string } | null;
}

/** `POST /v1/music/voice`: a finished song of yours sung again in a cloned voice of your voice library. */
export interface MusicVoiceRequest {
  job_id: string;
  /** A clone id of your voice library (`v` + 8 hex digits). */
  voice: string;
  /** 0 to 1, default 0.7: how strongly it is pulled towards the voice. */
  similarity?: number;
  /** `auto` (default: whole octaves only, stays in key) or -12 to 12 semitones. */
  pitch?: 'auto' | number;
  /** `fast` or `high` (default). */
  quality?: 'fast' | 'high';
  /**
   * With pitch `auto` and a voice profile with a singing range: `auto` (default) whole octaves when the line then fits
   * the range, else the whole song is moved (backing track transposed too); `octave`; `song`; `off`.
   */
  key_match?: 'auto' | 'octave' | 'song' | 'off';
}

export type VideoAspect = 'auto' | '16:9' | '9:16' | '1:1' | '4:3' | '3:4';

/** `POST /v1/videos`. */
export interface VideoRequest {
  /** 2 to 2000 characters. */
  prompt: string;
  /** At most 600 characters. */
  negative_prompt?: string;
  /** Default `480p`. */
  resolution?: '480p' | '720p';
  /** Default `auto`: the ratio nearest to the first picture, else 16:9. */
  aspect?: VideoAspect;
  /** 1 to 5. Default 5 (16 fps). */
  seconds?: number;
  /** Default `quality` (8 steps); `fast` is 4. */
  quality?: 'fast' | 'quality';
  /** 2 to 30; omitted: from `quality`. */
  steps?: number;
  /** 1 to 8. Default 1. */
  guidance?: number;
  /** 0 to 2. Default 1. */
  conditioning_scale?: number;
  /** 0 to 2^31-1. Omitted or null: random. */
  seed?: number | null;
  variations?: number;
  /** The first frame. 12 MiB at most, at least 64 px. */
  image?: Base64Upload;
  /** Up to 5 frames the clip passes through; `position` is `start`, `middle`, `end` or 0 to 1 (default start). */
  keyframes?: { image: Base64Upload; position?: number | 'start' | 'middle' | 'end' }[];
  /** Up to 3 pictures that steer without fixing a frame. Default role `subject`. */
  references?: { image: Base64Upload; role?: 'subject' | 'object' | 'scene' }[];
  name?: string | null;
}

export type SpeechFormat = 'mp3' | 'opus' | 'aac' | 'flac' | 'wav' | 'pcm';

/**
 * `POST /v1/audio/speech` (the OpenAI call): the answer is the audio itself; `X-MoonPie-Job` names the job and
 * `X-MoonPie-Seed` the seed of the take. The Moon-Pie extras (engine, emotion, blending, output) are in `voice.ts`.
 */
export interface SpeechRequest extends SpeechControls {
  /** 1 to 4096 characters. */
  input: string;
  model?: string;
  /** Default `af_heart`. A built-in id, an OpenAI name, or a library voice (`v…` clone, `b…` blend). */
  voice?: string;
  /** Default `mp3`. */
  response_format?: SpeechFormat;
  /** Default 1. */
  speed?: number;
  instructions?: string;
}

/** `GET /v1/jobs/{id}/peaks?points=` (sound jobs; 50 to 2000 points, default 600). */
export interface SoundPeaks {
  duration: number;
  /** 0..1. */
  peaks: number[];
}

/** Which kinds a studio shows, and the scope it needs. */
export type StudioId = 'images' | '3d' | 'sound' | 'video';
export const STUDIO_JOB_KINDS: Record<StudioId, JobKind[]> = { images: ['image', 'cutout'], '3d': ['3d'], sound: ['sound'], video: ['video'] };

/** `GET /api/studio/info` on a `studio:<kind>` listener (public). */
export interface StudioInfo {
  kind: StudioId;
  title: string;
  version: string;
}

// ---- avatar (`/v1/avatars/*`, scope `avatar`; errors use the legacy `{"detail": "..."}` body) ------------------

export interface AvatarPower {
  state: 'off' | 'starting' | 'on' | string;
  message: string;
  gpu: number | null;
  since: number;
  /** Seconds until it switches itself off, while on. */
  idle_off_in: number | null;
  workers: { face: unknown; voice: unknown };
}

/** `GET /v1/avatars/state`. */
export interface AvatarState {
  power: AvatarPower;
  looks: { id: string; name?: string; [key: string]: unknown }[];
  preparing: { look: string | null; variant: string | null; error: string | null; error_look: string | null };
  llm: { name: string | null; label: string; healthy: boolean; loaded: boolean };
  rate: number;
}

export interface AvatarPreset {
  id: string;
  name: string;
  settings: Record<string, unknown>;
  builtin?: boolean;
}

/** `GET /v1/avatars/voices`. */
export interface AvatarVoices {
  kokoro: { id: string; name: string; language: string; gender: string }[];
  samples: { id: string; name?: string; [key: string]: unknown }[];
}
