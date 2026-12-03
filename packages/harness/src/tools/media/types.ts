/**
 * Media tools contract. Structural copies of `packages/shared/src/media.ts` (the harness does not depend on
 * `@moonpie/shared`); `test/media.test.ts` checks the two stay in step.
 */

/** A generator family the media tools know. `cutout` and `3d` share the image upload rules; `voice` is speech; `music` is songs. */
export type CapabilityKind = 'image' | 'cutout' | 'upscale' | '3d' | 'sound' | 'music' | 'video' | 'voice' | 'avatar' | 'render' | 'decisions';

/** Readiness of a generator model right now. `cold`: installed, not loaded; the first job loads it (see `wait_s`). */
export type CapabilityState = 'ready' | 'loading' | 'cold' | 'failed';

/** One engine of a kind that has several (sound: `moss`, `sa3`; music: `ace`, `levo`; 3D: `trellis2`, `pixal3d`). */
export interface CapabilityEngine {
  id: string;
  label: string;
  /** The pool model that runs it. */
  model: string;
  state: CapabilityState;
  /** Rough seconds before a job can start (0 when ready). */
  wait_s: number;
  licence?: string;
  /** Whether the licence lets people use what it makes commercially (music engines). */
  commercial_use?: boolean;
  /** One sentence on what the licence allows, to show next to the engine and with its results (music engines). */
  license_note?: string;
  /** Engine-specific limits (e.g. `max_seconds`, `channels`, `sample_rate`). */
  limits?: Record<string, unknown>;
}

/** One installed generator kind. */
export interface CapabilityEntry {
  kind: CapabilityKind;
  /** Human title of the model ("FLUX.2 Klein 4B"). */
  title: string;
  /** The scope a key needs for it. */
  scope: string;
  /** Whether this credential holds the scope. Kinds it may not use are still listed so a client can explain. */
  allowed: boolean;
  /** The pool model id (for kinds with engines: the default engine's model). */
  model: string;
  state: CapabilityState;
  /** Rough seconds before a job can start: 0 when ready, the load estimate when cold. */
  wait_s: number;
  /** One sentence for a client: "loads on first use, ~4 min on 2 GPUs". */
  detail: string;
  /** GPUs one replica takes. */
  gpus: number;
  /** Rough seconds one default job runs once the model is loaded. */
  run_s: number;
  /** The create request's JSON schema (the fields the unified route accepts, with defaults and limits). */
  job_schema: Record<string, unknown>;
  /** Defaults of the create request, flat. */
  defaults: Record<string, unknown>;
  /** Limits worth telling a model or a user ("seconds": [0.5, 30], "max_references": 4, ...). */
  limits: Record<string, unknown>;
  engines?: CapabilityEngine[];
  /** Presets with a name and the request fields they set (3D: Fast / Standard / High). */
  presets?: Record<string, Record<string, unknown>>;
  /** Voice: the voice ids (a short list; `GET /v1/audio/voices` has them all). */
  voices?: string[];
  licence?: string;
}

/** `GET /v1/capabilities`. Any credential holding at least one generator scope. */
export interface CapabilitiesResponse {
  object: 'capabilities';
  /** The credential's scopes. */
  scopes: string[];
  /** Installed generators, in a stable order: image, cutout, 3d, sound, music, video, voice, avatar. */
  generators: CapabilityEntry[];
  /** Server version, for clients that cache. */
  version: string;
}

/** The media tools. */
export const MEDIA_TOOL_NAMES = [
  'list_media_capabilities',
  'generate_image',
  'edit_image',
  'remove_background',
  /** A picture made 2x-8x bigger by the upscaler (`POST /v1/images/upscale`, Real-ESRGAN). */
  'upscale_image',
  'image_to_3d',
  'generate_sound',
  'generate_music',
  'generate_speech',
  'generate_video',
  /** The voices `generate_speech` and a sung `voice_swap` can use: built-in ones and the caller's voice library. */
  'list_voices',
  /** A finished song sung again in a cloned voice of the caller's voice library (`POST /v1/music/voice`). */
  'voice_swap',
  /** Foley: sounds proposed for a finished video, made and mixed into a new clip (`POST /v1/jobs/{id}/foley`). */
  'add_sound_to_video',
  /** A Blender scene (a bpy script and/or a .blend) rendered by Cycles on up to N GPUs (`POST /v1/renders`). */
  'render_scene',
] as const;
export type MediaToolName = (typeof MEDIA_TOOL_NAMES)[number];

/** Kind of a media result card. */
export type MediaResultKind = 'image' | 'cutout' | '3d' | 'sound' | 'music' | 'speech' | 'video' | 'render';

/** One file a media tool saved into the workspace. */
export interface MediaFile {
  /** Workspace-relative path, forward slashes (`media/image/moon-pie.png`). */
  path: string;
  /** Absolute path in the agent's environment (for "open" / "reveal" on the desktop). */
  abs_path: string;
  mime: string;
  bytes: number;
  /** `main` (the result), `glb`, `poster`, `thumb`, `export`. */
  role: 'main' | 'glb' | 'poster' | 'thumb' | 'export' | 'extra';
  width?: number;
  height?: number;
  /** Seconds (sound, music, speech, video). */
  duration?: number;
  /** Server job that produced it, when there is one (speech has none). */
  job_id?: string;
}

/** `tool_call_finished.meta.media` of a media tool. */
export interface MediaResultMeta {
  kind: MediaResultKind;
  tool: MediaToolName;
  prompt?: string;
  /** The settings the tool sent (after defaults), for "higher quality" / "variations" follow-ups. */
  settings: Record<string, unknown>;
  job_ids: string[];
  files: MediaFile[];
  /** What the worker reported (seed, faces, duration, ...), merged across variations. */
  metadata?: Record<string, unknown>;
  /** Seconds from submit to done. */
  elapsed_s?: number;
  /** What the engine's licence allows for these files (music: LeVo 2 songs are not for commercial use). */
  license?: MediaLicense;
}

/** The licence terms of a result, as the engine states them. */
export interface MediaLicense {
  engine: string;
  /** The licence's name ("MIT", "Tencent SongGeneration licence (non-commercial)"). */
  name: string;
  commercial_use: boolean;
  /** One sentence for people: "Personal, research and education use only. ..." */
  note: string;
}

/** `tool_call_progress.data` of a media tool (the `chunk` carries the same as one human sentence). */
export interface MediaProgressData {
  type: 'media_progress';
  tool: MediaToolName;
  /** The server job (absent before submit). */
  job_id?: string;
  /** `submitting`, `queued`, `loading`, `running`, `downloading`, `exporting`, `done`. */
  stage: string;
  /** 0..1, when known. */
  progress?: number;
  queue_position?: number | null;
  /** The sentence shown ("Loading the video model, ~4 min"). */
  message: string;
  /** Seconds the client estimates remain, when it can. */
  eta_s?: number;
  /** Index / count when several jobs run for one call (variations). */
  index?: number;
  count?: number;
}

/**
 * The parts of `GET /v1/audio/voices` (`VoiceList` in `@moonpie/shared`) the voice tools read: the built-in voices,
 * the caller's voice library (clones and blends; the server lists only the caller's own and shared ones) and which
 * speech engines this server can run now.
 */
export interface MediaVoiceListing {
  data: { id: string; name?: string; language?: string; gender?: string; alias_of?: string }[];
  default?: string;
  library?: MediaLibraryVoice[];
  engines?: { id: string; label: string; clones?: boolean; available: boolean; reason?: string | null; commercial_use?: string }[];
}

/** One voice of the caller's voice library, as `GET /v1/audio/voices` lists it. */
export interface MediaLibraryVoice {
  /** `v` + 8 hex digits for a clone, `b` + 8 hex digits for a blend. */
  id: string;
  type: 'clone' | 'blend';
  engine: string;
  name: string;
  description?: string;
  language?: string;
  tags?: string[];
  owner?: 'you' | 'shared' | 'other';
  /** Clone: seconds of clean speech kept. */
  seconds?: number;
}

/** `POST /v1/music/voice`: a finished song of the caller's sung again in a cloned voice of their library. */
/** What `add_sound_to_video` sends: a finished video and, optionally, the cues (else the server proposes them). */
export interface MediaAddSoundRequest {
  video: string;
  cues?: { description: string; start: number; end: number; engine?: 'moss' | 'sa3' | 'ace'; gain_db?: number }[];
  name?: string;
}

export interface MediaMusicVoiceRequest {
  job_id: string;
  voice: string;
  similarity?: number;
  pitch?: 'auto' | number;
  quality?: 'fast' | 'high';
}
