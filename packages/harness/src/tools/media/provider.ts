import type { CapabilitiesResponse, MediaAddSoundRequest, MediaMusicVoiceRequest, MediaVoiceListing } from './types.js';

/** The generator kinds a job can be created for. */
export type MediaJobKind = 'image' | 'cutout' | 'upscale' | '3d' | 'sound' | 'music' | 'video' | 'render';

/** The parts of the server's job object (`JobView`) the tools use. */
export interface MediaJob {
  id: string;
  kind: string;
  state: 'queued' | 'loading' | 'running' | 'succeeded' | 'failed' | 'cancelled';
  progress?: number;
  message?: string | null;
  queue_position?: number | null;
  waiting_reason?: string | null;
  error?: { code: string; message: string } | null;
  outputs?: string[];
  files?: { name: string; kind?: string; bytes?: number; mime?: string }[];
  metadata?: Record<string, unknown>;
  params?: Record<string, unknown>;
  created_at?: number;
  finished_at?: number | null;
}

/** A file fetched from the server. */
export interface MediaBytes {
  bytes: Uint8Array;
  mime: string;
  /** A file name the server suggested, if any. */
  name?: string;
}

/** Which output of a job to fetch. */
export type MediaFileRef = 'result' | 'glb' | 'poster' | { audio: string } | { name: string };

export const TERMINAL_STATES = ['succeeded', 'failed', 'cancelled'] as const;
export const isTerminal = (state: string): boolean => (TERMINAL_STATES as readonly string[]).includes(state);

/**
 * How the media tools reach the generators. `HttpMediaProvider` speaks the Moon-Pie HTTP API with an API key (desktop,
 * CLI); the server implements it in process for its own agent sessions, with the session owner's principal.
 */
export interface MediaProvider {
  /** What is installed and allowed for this credential; null when the server has no capabilities route or the key no generator scope. */
  capabilities(signal?: AbortSignal): Promise<CapabilitiesResponse | null>;
  /** Create one or more jobs (several with `variations`). */
  create(kind: MediaJobKind, body: Record<string, unknown>, signal?: AbortSignal): Promise<MediaJob[]>;
  job(id: string, signal?: AbortSignal): Promise<MediaJob>;
  /**
   * Follow a job until it ends, calling `onUpdate` on every change. Optional: without it the tools poll `job()`.
   * Must resolve with the final job, and reject with an AbortError when `signal` aborts.
   */
  follow?(id: string, onUpdate: (job: MediaJob) => void, signal: AbortSignal): Promise<MediaJob>;
  cancel(id: string): Promise<void>;
  /** An output of a finished job. */
  file(id: string, which: MediaFileRef, signal?: AbortSignal): Promise<MediaBytes>;
  /** Export a finished 3D job (glb, obj, fbx, stl, ...). May take minutes (`onUpdate` reports progress). */
  export3d(id: string, format: string, signal?: AbortSignal, onUpdate?: (message: string) => void): Promise<MediaBytes>;
  /** Text to speech; answers the audio directly. */
  speech(body: Record<string, unknown>, signal?: AbortSignal): Promise<MediaBytes>;
  /**
   * Typed questions about a text, answered by the server's OpenJev encoder (`POST /v1/decisions`, the Jev `systemone`
   * contract). Optional: without it there is no `decide` tool.
   */
  decide?(body: { state: unknown; questions: Record<string, unknown> }, signal?: AbortSignal): Promise<DecisionsAnswer>;
  /**
   * The voices speech can use (`GET /v1/audio/voices`): built-in ones and the caller's voice library. Optional: without
   * it there is no `list_voices` tool, and voices go to the server by id only.
   */
  voices?(signal?: AbortSignal): Promise<MediaVoiceListing>;
  /**
   * Sing a finished song again in a cloned voice of the caller's library (`POST /v1/music/voice`): one new song job.
   * Optional: without it there is no `voice_swap` tool and `generate_music` has no `singer_voice`.
   */
  musicVoice?(body: MediaMusicVoiceRequest, signal?: AbortSignal): Promise<MediaJob[]>;
  /**
   * Foley (`POST /v1/jobs/{id}/foley`): give a finished video sound, as one new video job next to it. Without `cues`
   * the server looks at the clip and uses the cues it proposes. Optional: without it there is no `add_sound_to_video` tool.
   */
  addSound?(body: MediaAddSoundRequest, signal?: AbortSignal): Promise<MediaJob[]>;
}

/** `POST /v1/decisions`'s answer (structural copy of `DecisionsResponse` in `@moonpie/shared`). */
export interface DecisionsAnswer {
  model: string;
  answers: Record<string, { type: 'noul'; noul: number } | { type: 'choice'; choice: string; probabilities: Record<string, number>; confidence: number } | { type: 'score'; score: number; legend: Record<string, unknown>; probabilities: Record<string, number>; confidence: number }>;
  usage: { input_tokens: number; output_tokens: number };
}

export class MediaError extends Error {
  constructor(
    message: string,
    readonly status = 0,
    readonly code = 'error',
  ) {
    super(message);
    this.name = 'MediaError';
  }
}
