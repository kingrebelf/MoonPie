/**
 * Recast (docs/RECAST.md): a video with a person in it comes back with a different-looking character who makes the
 * same movements, optionally speaking in another voice.
 *
 * `POST /v1/videos/recast` stores the upload and answers with one `video` job. That job is prepared on the server
 * (a preparer, like a narration: generators/speech-pro.ts), which runs the steps as hidden jobs of the models that
 * are already here and joins what they make with ffmpeg:
 *
 *   1. ffmpeg: the source as 16 fps frames at one of the video model's sizes, and its sound as a WAV;
 *   2. `cutout` op `video_prep`: per frame, the person's mask and the pose picture (the motion guide);
 *   3. `video` op `recast`, once per piece of at most 81 frames: the last frames of a piece are the first frames of
 *      the next (planRecastPieces), so a long video stays one take;
 *   4. ffmpeg: the pieces joined (carried frames dropped), cut to the source's length;
 *   5. sound: the original, or `music-voice` op `convert` (the dialogue separated from the background, spoken in a
 *      voice of the caller's library with Seed-VC at the same timing, mixed back);
 *   6. ffmpeg: video + sound in one MP4 whose metadata says it is AI-made, plus `provenance.json`.
 *
 * The steps run in the `batch` class (settings: generators.recast.queue_class), so a long recast never holds up
 * people who are waiting for a picture or an answer. A restart picks a waiting recast up again: frames, the prep job
 * and finished pieces are kept in the job's `work/` folder until the end.
 */
import { copyFileSync, existsSync, mkdirSync, readdirSync, readFileSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import {
  AI_SOURCE_TYPE, RECAST_AUDIO, RECAST_BACKGROUNDS, RECAST_FPS, RECAST_LIMITS, planRecastPieces,
  type PriorityClass, type RecastAudio, type RecastBackground, type RecastEngine, type RecastPlan, type RecastProgress,
} from '@moonpie/shared';
import { principalActor, type Principal } from '../auth/principal.js';
import { ApiError } from '../http/errors.js';
import { API_PROFILES, type ProfileSelector, type RouteContext, type RouteDef } from '../http/registry.js';
import { refuseInIncognito } from '../incognito.js';
import { isRecord, nowS } from '../util/misc.js';
import type { Api } from './api.js';
import { PREPARED_RESULT, type JobFile, type JobRecord } from './jobs.js';
import { VIDEO_QUALITY, VIDEO_SIZES, nearestAspect, swapVoiceSpec, type Caller, type VoiceSwapVoice } from './kinds.js';
import { ffmpeg, fileHead } from './media.js';
import { bodyObject, decodeBlob, ffmpegInputFormat, imageSize, storeBlob } from './uploads.js';
import { joinArgs, trailingFrames } from './video-extend.js';

export const RECAST_PREPARER = 'recast';
export const RECAST_PREP_MODEL = 'cutout';
export const RECAST_PREP_OP = 'video_prep';
export const RECAST_VOICE_MODEL = 'music-voice';
/** The video model of each engine (`generators.recast.engine`). */
export const RECAST_MODELS: Record<RecastEngine, string> = { vace: 'video', animate: 'video-animate' };
const MIB = 1024 * 1024;
const WAIT_MS = 12 * 60 * 60 * 1000;
const FFMPEG_THREADS = '4';
const DEFAULT_PROMPT = 'The person from the reference picture, same movements, natural lighting, realistic video.';

const unprocessable = (message: string, param?: string): ApiError => new ApiError(422, 'invalid_request', message, param ? { param } : undefined);

export interface RecastSettings {
  enabled: boolean;
  max_seconds: number;
  overlap_frames: number;
  engine: RecastEngine;
  queue_class: PriorityClass;
  mask_grow: number;
}

/** What the preparer works from (the job's private spec; nothing of it is echoed to clients). */
export interface RecastSpec {
  source: string;
  references: string[];
  prompt: string;
  negative_prompt: string;
  background: RecastBackground;
  resolution: '480p' | '720p';
  width: number;
  height: number;
  quality: 'fast' | 'quality';
  seed: number;
  mask_grow: number;
  seconds: number;
  has_audio: boolean;
  audio: RecastAudio;
  voice: (VoiceSwapVoice & { similarity: number; pitch: 'auto' | number }) | null;
  overlap: number;
  engine: RecastEngine;
  queue_class: PriorityClass;
}

/** The private spec / op mapping of Generators (manifest schema validation, dev stand-ins), used as is. */
interface GeneratorInternals {
  spec(model: string, op: string, spec: Record<string, unknown>, body: Record<string, unknown>): Record<string, unknown>;
  op(model: string, op: string): string;
}

export interface SourceInfo {
  seconds: number;
  has_audio: boolean;
  has_video: boolean;
}

/** Length and streams of a media file, read from what `ffmpeg -i` prints (this server has no ffprobe). */
export function parseSourceInfo(stderr: string): SourceInfo {
  const match = /Duration:\s*(\d+):(\d\d):(\d\d(?:\.\d+)?)/.exec(stderr);
  const seconds = match ? Number(match[1]) * 3600 + Number(match[2]) * 60 + Number(match[3]) : 0;
  return { seconds: Number.isFinite(seconds) ? seconds : 0, has_audio: /Stream #\d+:\d+.*: Audio:/.test(stderr), has_video: /Stream #\d+:\d+.*: Video:/.test(stderr) };
}

/** The ffmpeg arguments that turn the source into numbered 16 fps frames, cover-cropped to the model's size. */
export function frameArgs(demuxer: string[], source: string, seconds: number, width: number, height: number, pattern: string): string[] {
  return [
    '-y', '-v', 'error', '-nostdin', ...demuxer, '-i', source, '-t', seconds.toFixed(3), '-an',
    '-vf', `fps=${RECAST_FPS},scale=${width}:${height}:force_original_aspect_ratio=increase,crop=${width}:${height},setsar=1`,
    '-start_number', '0', '-threads', FFMPEG_THREADS, pattern,
  ];
}

/** What marks the result as AI-made inside the file (MP4 keeps unknown keys only with `use_metadata_tags`). */
export function provenanceArgs(title: string, engineLabel: string, voiceChanged: boolean): string[] {
  const comment = `AI-generated video (Moon-Pie Recast, ${engineLabel}). The person shown was replaced by AI${voiceChanged ? ' and the voice was changed by AI' : ''}.`;
  return [
    '-movflags', '+faststart+use_metadata_tags',
    '-metadata', `title=${title}`,
    '-metadata', `comment=${comment}`,
    '-metadata', `description=${comment}`,
    '-metadata', 'ai_generated=true',
    '-metadata', `digital_source_type=${AI_SOURCE_TYPE}`,
    '-metadata', 'software=Moon-Pie Recast',
  ];
}

/** The final mux: the joined pieces cut to the source's frames, with the sound (or none), marked as AI-made. */
export function muxArgs(video: string, audio: string | null, frames: number, out: string, tags: string[]): string[] {
  const seconds = (frames / RECAST_FPS).toFixed(4);
  return [
    '-y', '-v', 'error', '-nostdin', '-i', video, ...(audio ? ['-i', audio] : []),
    '-map', '0:v:0', ...(audio ? ['-map', '1:a:0'] : []),
    '-frames:v', String(frames), '-c:v', 'copy',
    ...(audio ? ['-c:a', 'aac', '-b:a', '160k', '-t', seconds] : ['-an']),
    ...tags, out,
  ];
}

/** The spec of the `cutout` worker's `video_prep` op for a recast. */
export function prepSpec(spec: Pick<RecastSpec, 'background'> & { engine?: RecastEngine }, framesDir: string, count: number): Record<string, unknown> {
  // VACE reads the mouth from the face points of the pose picture; Wan Animate from a clip of the face itself.
  const animate = spec.engine === 'animate';
  return { frames_dir: framesDir, start: 0, count, mask: spec.background === 'keep', pose: true, hands: true, face: !animate, face_crops: animate, person: 'largest' };
}

/** The spec of the `video-animate` worker's `recast` op: the whole video in one job (the pipeline segments it itself). */
export function animateSpec(spec: RecastSpec, dirs: { frames: string; pose: string; mask: string | null; face: string }, count: number): Record<string, unknown> {
  return {
    prompt: spec.prompt || DEFAULT_PROMPT, negative_prompt: spec.negative_prompt,
    frames_dir: dirs.frames, pose_dir: dirs.pose, face_dir: dirs.face, mask_dir: dirs.mask, start: 0, count,
    width: spec.width, height: spec.height, reference: { path: spec.references[0] as string },
    mode: spec.background === 'keep' ? 'replace' : 'animate', mask_grow: spec.mask_grow,
    segment_frames: 77, carry_frames: spec.overlap >= 5 ? 5 : 1, steps: spec.quality === 'fast' ? 12 : 20, guidance: 1.0, seed: spec.seed,
  };
}

/** The spec of the video worker's `recast` op for one piece. `carry` = the last frames of the piece before it. */
export function pieceSpec(spec: RecastSpec, piece: RecastPlan['pieces'][number], dirs: { frames: string; pose: string; mask: string | null }, carry: string[], last: boolean): Record<string, unknown> {
  return {
    prompt: spec.prompt || DEFAULT_PROMPT, negative_prompt: spec.negative_prompt,
    frames_dir: dirs.frames, pose_dir: dirs.pose, mask_dir: dirs.mask,
    start: piece.start, num_frames: piece.frames, width: spec.width, height: spec.height,
    references: spec.references.map((path) => ({ image: { path }, role: 'subject' })),
    // Fewer frames may be carried than planned (a piece whose last frames could not be read): the piece then makes
    // those frames itself; the joined video drops them either way.
    carry: carry.map((path) => ({ path })), tail: last ? 0 : spec.overlap,
    background: spec.background, mask_grow: spec.mask_grow, quality: spec.quality, steps: null,
    guidance: 1.0, conditioning_scale: 1.0, seed: spec.seed,
  };
}

/** The spec of the `music-voice` worker's `convert` op for the dialogue of a video. */
export function voiceSpec(voice: NonNullable<RecastSpec['voice']>, audio: string): Record<string, unknown> {
  const opts = { similarity: voice.similarity, pitch: voice.pitch, quality: 'high' as const, keyMatch: 'off' as const };
  return {
    song_path: audio, ...swapVoiceSpec(voice, opts), source_kind: 'speech', key_match: 'off', vocals_path: null, instrumental_path: null,
    pitch: voice.pitch, similarity: voice.similarity, quality: 'high', seed: null, normalize: false,
  };
}

const ENGINE_LABEL: Record<RecastEngine, string> = { vace: 'Wan 2.2 VACE-Fun A14B', animate: 'Wan 2.2 Animate 14B' };

export class RecastService {
  /** Looks up a picture of an avatar profile the caller owns (set by the generators extension). */
  profilePicture: ((principal: Principal, id: string) => string) | null = null;

  constructor(private readonly api: Api) {}

  private get jobs() {
    return this.api.jobs;
  }

  settings(): RecastSettings {
    return this.api.config().recast as RecastSettings;
  }

  private internals(): GeneratorInternals {
    return this.api.gen as unknown as GeneratorInternals;
  }

  /** What the form needs to know before anything is uploaded. */
  info(): Record<string, unknown> {
    const settings = this.settings();
    const model = RECAST_MODELS[settings.engine];
    const have = (id: string): boolean => this.api.pool.hasGenerator(id);
    const missing = [...(have(model) ? [] : [model]), ...(have(RECAST_PREP_MODEL) ? [] : [RECAST_PREP_MODEL])];
    return {
      enabled: settings.enabled,
      available: settings.enabled && missing.length === 0,
      missing,
      engine: settings.engine,
      max_seconds: settings.max_seconds,
      overlap_frames: settings.overlap_frames,
      voice_swap: have(RECAST_VOICE_MODEL),
      limits: RECAST_LIMITS,
      backgrounds: RECAST_BACKGROUNDS,
      consent_required: true,
    };
  }

  // ---- the request ------------------------------------------------------------------------------------------

  async create(rc: RouteContext, principal: Principal): Promise<JobRecord> {
    const settings = this.settings();
    if (!settings.enabled) throw new ApiError(403, 'forbidden', 'Recast is turned off on this server (settings: generators.recast.enabled)');
    refuseInIncognito(rc, 'A recast');
    const body = bodyObject(rc.req.body, rc.req.headers['content-type']);
    // The same promise the avatar studio asks for, checked before anything is stored.
    if (body.consent !== true && body.consent !== 'true') throw unprocessable('consent must be true: confirm that everyone real in the video and in the reference pictures is you, or agreed to have this video made', 'consent');
    const model = RECAST_MODELS[settings.engine];
    for (const [id, what] of [[model, 'the video model'], [RECAST_PREP_MODEL, 'the pose and mask model (cutout)']] as const) {
      if (!this.api.pool.hasGenerator(id)) throw new ApiError(503, 'model_unavailable', `Recast is not available: ${what} is not installed on this server`);
      const unhealthy = this.api.pool.unhealthyReason(id);
      if (unhealthy) throw new ApiError(503, 'model_unavailable', `Recast is not available: ${unhealthy}`);
    }
    const text = (value: unknown, name: string, max: number): string => {
      if (value === undefined || value === null) return '';
      if (typeof value !== 'string' || value.length > max) throw unprocessable(`${name} must be text of at most ${max} characters`, name);
      return value.trim();
    };
    const oneOf = <T extends string>(value: unknown, allowed: readonly T[], name: string, fallback: T): T => {
      if (value === undefined || value === null || value === '') return fallback;
      if (!allowed.includes(value as T)) throw unprocessable(`${name} must be one of: ${allowed.join(', ')}`, name);
      return value as T;
    };
    const prompt = text(body.prompt, 'prompt', RECAST_LIMITS.prompt);
    const negative = text(body.negative_prompt, 'negative_prompt', 600);
    const background = oneOf(body.background, RECAST_BACKGROUNDS, 'background', 'keep');
    const resolution = oneOf(body.resolution, ['480p', '720p'] as const, 'resolution', '480p');
    const quality = oneOf(body.quality, ['fast', 'quality'] as const, 'quality', 'fast');
    const audioMode = oneOf(body.audio, RECAST_AUDIO, 'audio', 'keep');
    let seed = Math.floor(Math.random() * 2 ** 31);
    if (body.seed !== undefined && body.seed !== null && body.seed !== '') {
      seed = Number(body.seed);
      if (!Number.isInteger(seed) || seed < 0 || seed >= 2 ** 31) throw unprocessable('seed must be a whole number from 0 to 2147483647', 'seed');
    }
    let maskGrow = settings.mask_grow;
    if (body.mask_grow !== undefined && body.mask_grow !== null && body.mask_grow !== '') {
      maskGrow = Number(body.mask_grow);
      if (!Number.isFinite(maskGrow) || maskGrow < 0 || maskGrow > 0.25) throw unprocessable('mask_grow must be between 0 and 0.25', 'mask_grow');
    }
    const name = text(body.name, 'name', 80);

    // The voice: a cloned voice the caller owns (the rule of "sing in a library voice").
    let voice: RecastSpec['voice'] = null;
    if (body.voice !== undefined && body.voice !== null && body.voice !== '') {
      if (!this.api.pool.hasGenerator(RECAST_VOICE_MODEL)) throw new ApiError(503, 'model_unavailable', 'Changing the voice is not available: the voice-swap model is not installed on this server');
      const unhealthy = this.api.pool.unhealthyReason(RECAST_VOICE_MODEL);
      if (unhealthy) throw new ApiError(503, 'model_unavailable', `The voice-swap model is not available: ${unhealthy}`);
      const picked = this.api.swapVoice(principal, body.voice);
      if (!existsSync(picked.samplePath)) throw new ApiError(404, 'not_found', `The voice ${picked.name} has no sample any more`);
      const similarity = body.voice_similarity === undefined || body.voice_similarity === null || body.voice_similarity === '' ? 0.7 : Number(body.voice_similarity);
      if (!Number.isFinite(similarity) || similarity < 0 || similarity > 1) throw unprocessable('voice_similarity must be between 0 and 1', 'voice_similarity');
      let pitch: 'auto' | number = 'auto';
      if (body.voice_pitch !== undefined && body.voice_pitch !== null && body.voice_pitch !== '' && body.voice_pitch !== 'auto') {
        pitch = Number(body.voice_pitch);
        if (!Number.isInteger(pitch) || pitch < -12 || pitch > 12) throw unprocessable('voice_pitch must be "auto" or whole semitones from -12 to 12', 'voice_pitch');
      }
      voice = { ...picked, similarity, pitch };
    }

    // The pictures of the new character: uploads, and / or the portrait of an avatar profile of the caller.
    const sent = body.references === undefined || body.references === null ? [] : Array.isArray(body.references) ? body.references : [body.references];
    const pictures = sent.map((value, n) => decodeBlob(value, { label: `Reference ${n + 1}`, maxBytes: 12 * MIB, minSide: 64 }));
    let profilePath: string | null = null;
    if (typeof body.avatar_profile === 'string' && body.avatar_profile) {
      if (!this.profilePicture) throw new ApiError(503, 'model_unavailable', 'Avatar profiles are not available on this server');
      profilePath = this.profilePicture(principal, body.avatar_profile);
    }
    const count = pictures.length + (profilePath ? 1 : 0);
    if (count < 1) throw unprocessable('Add 1 to 4 pictures of the new character (references), or choose an avatar profile', 'references');
    if (count > RECAST_LIMITS.references) throw unprocessable(`At most ${RECAST_LIMITS.references} reference pictures`, 'references');

    if (body.video === undefined || body.video === null) throw unprocessable('Send the source video as `video` (a file part, base64 or a data: URL)', 'video');
    const source = decodeBlob(body.video, { label: 'video', maxBytes: RECAST_LIMITS.upload_mb * MIB, families: ['video'] });

    this.jobs.admit(principal, 'video', model, 1);
    const id = this.jobs.newId('video');
    const dir = this.jobs.dir('video', id);
    const inputs = join(dir, 'inputs');
    try {
      const sourcePath = storeBlob(inputs, 'source', source).path;
      const references: string[] = [];
      if (profilePath) {
        const bytes = readFileSync(profilePath);
        references.push(storeBlob(inputs, 'reference-0', decodeBlob(bytes, { label: 'The avatar profile picture', maxBytes: 32 * MIB, minSide: 64 })).path);
      }
      for (const picture of pictures) references.push(storeBlob(inputs, `reference-${references.length}`, picture).path);

      const info = await this.probe(sourcePath);
      if (!info.has_video) throw unprocessable('This file has no video in it', 'video');
      if (info.seconds < RECAST_LIMITS.min_seconds) throw unprocessable(`The video is too short (${info.seconds.toFixed(1)} s): at least ${RECAST_LIMITS.min_seconds} s`, 'video');
      const first = await this.firstFrame(sourcePath, join(inputs, 'first.png'));
      const aspect = nearestAspect(first.width, first.height);
      const [width, height] = (VIDEO_SIZES[resolution] as Record<string, [number, number]>)[aspect] as [number, number];
      const seconds = Math.min(info.seconds, settings.max_seconds);
      const plan = planRecastPieces(Math.max(1, Math.round(seconds * RECAST_FPS)), settings.overlap_frames);
      const spec: RecastSpec = {
        source: sourcePath, references, prompt, negative_prompt: negative, background, resolution, width, height, quality, seed,
        mask_grow: maskGrow, seconds, has_audio: info.has_audio, audio: voice ? 'keep' : audioMode, voice,
        overlap: settings.overlap_frames, engine: settings.engine, queue_class: settings.queue_class,
      };
      const progress: RecastProgress = { stage: 'waiting', piece: 0, pieces: plan.pieces.length, seconds: Math.round(seconds * 100) / 100, frames: plan.total, voice: voice?.name ?? null, engine: settings.engine };
      const caller = this.api.caller(rc, principal);
      const consent = { given: true, at: nowS(), by: principalActor(principal) };
      const record = this.jobs.submit({
        id,
        kind: 'video',
        model,
        op: this.internals().op(model, 'recast'),
        spec: spec as unknown as Record<string, unknown>,
        public: {
          mode: 'recast', prompt, negative_prompt: negative, background, resolution, aspect, width, height, quality,
          steps: VIDEO_QUALITY[quality], seed, fps: RECAST_FPS, seconds: progress.seconds, num_frames: plan.total,
          source_seconds: Math.round(info.seconds * 100) / 100, trimmed: info.seconds > settings.max_seconds + 0.05,
          pieces: plan.pieces.length, references: references.length, avatar_profile: profilePath ? body.avatar_profile : null,
          audio: !info.has_audio || spec.audio === 'none' ? 'none' : voice ? 'voice' : 'original',
          voice: voice?.id ?? null, voice_name: voice?.name ?? null, engine: settings.engine, ai_generated: true,
        },
        meta: { prepare: { type: RECAST_PREPARER }, logical_op: 'recast', recast: progress, consent, ai_generated: true, favorite: false, name: name || null },
        principal: caller.principal,
        cls: caller.cls,
        lease: false,
        incognito: null,
      });
      try {
        this.api.ctx.audit.record({ action: 'video.recast', actor: principal, target: record.id, detail: { seconds: progress.seconds, references: references.length, voice: voice?.id ?? null, consent: true } });
      } catch {
        // the audit log is closed (shutdown); the job itself was accepted
      }
      return record;
    } catch (error) {
      if (!this.jobs.get(id)) rmSync(dir, { recursive: true, force: true });
      throw error;
    }
  }

  private demuxer(path: string): string[] {
    const demuxer = ffmpegInputFormat(fileHead(path), ['video']);
    if (!demuxer) throw unprocessable('video is not a readable video (MP4, MOV, WebM or MKV)', 'video');
    return demuxer;
  }

  private async probe(path: string): Promise<SourceInfo> {
    const result = await ffmpeg(['-hide_banner', '-nostdin', ...this.demuxer(path), '-i', path], { timeoutMs: 60_000 });
    if (result.code === null) throw new ApiError(503, 'model_unavailable', 'Recast needs ffmpeg, which is not installed on this server');
    return parseSourceInfo(result.stderr);
  }

  /** The first frame as ffmpeg shows it (rotation applied): its size picks the output's aspect. */
  private async firstFrame(path: string, target: string): Promise<{ width: number; height: number }> {
    const result = await ffmpeg(['-y', '-v', 'error', '-nostdin', ...this.demuxer(path), '-i', path, '-frames:v', '1', target], { timeoutMs: 60_000 });
    const size = result.code === 0 && existsSync(target) ? imageSize(readFileSync(target)) : null;
    if (!size) throw unprocessable(`The video could not be read${result.stderr ? `: ${result.stderr.trim().split('\n').pop()}` : ''}`, 'video');
    return size;
  }

  // ---- the preparer ---------------------------------------------------------------------------------------

  private callerOf(record: JobRecord, cls: PriorityClass): Caller {
    let principal: Principal | null = null;
    if (record.keyId) {
      const key = this.api.ctx.keys.get(record.keyId);
      // The recast counted once against the key's daily quota; its steps do not count again.
      if (key) principal = { kind: 'key', key: { ...this.api.ctx.keys.cap(key), daily_job_quota: 0 } };
    } else if (record.userId) {
      const user = this.api.ctx.users.get(record.userId);
      if (user && !user.disabled) principal = { kind: 'session', user, sessionHash: '', csrf: '', expiresAt: 0 };
    }
    return { principal, cls: this.jobs.classFor(principal, cls), incognito: null };
  }

  private child(record: JobRecord, caller: Caller, kind: 'video' | 'cutout' | 'music', model: string, op: string, spec: Record<string, unknown>, step: string): JobRecord {
    const internals = this.internals();
    return this.jobs.submit({
      id: this.jobs.newId(kind), kind, model, op: internals.op(model, op), spec: internals.spec(model, op, spec, {}),
      public: { for: 'recast', step },
      meta: { hidden: true, parent_id: record.id, logical_op: op, recast_step: step },
      principal: caller.principal, owner: { keyId: record.keyId, userId: record.userId }, cls: caller.cls, incognito: null,
    });
  }

  /** Wait for a step, passing its progress on, and stop it when the recast is cancelled. */
  private async waitFor(record: JobRecord, id: string, what: string, from: number, to: number): Promise<JobRecord> {
    const deadline = Date.now() + WAIT_MS;
    for (;;) {
      if (this.jobs.cancelRequested(record.id)) {
        if (this.jobs.isActive(id)) await this.jobs.cancel(id).catch(() => undefined);
        throw new ApiError(409, 'conflict', 'cancelled');
      }
      try {
        const done = await this.jobs.wait(id, 1000);
        if (done.state !== 'succeeded') throw new ApiError(502, 'upstream_error', `${what} failed: ${done.error?.message ?? done.state}`);
        return done;
      } catch (error) {
        if (!(error instanceof ApiError) || error.status !== 504) throw error;
        if (Date.now() > deadline) throw new ApiError(504, 'upstream_error', `${what} took too long`);
        const live = this.jobs.get(id);
        if (live) {
          const waiting = live.state !== 'running';
          this.jobs.progress(record.id, from + (to - from) * (waiting ? 0 : live.progress), waiting ? `${what}: waiting for a GPU` : `${what}${live.message && live.message !== 'running' ? ` (${live.message})` : ''}`);
        }
      }
    }
  }

  private drop(id: string | undefined): void {
    try {
      const job = id ? this.jobs.get(id) : null;
      if (job && !this.jobs.isActive(job.id)) this.jobs.remove(job);
    } catch {
      // a step that cannot be removed now stays hidden
    }
  }

  async prepare(record: JobRecord): Promise<Record<string, unknown>> {
    const started = Date.now();
    const spec = record.params.spec as unknown as RecastSpec;
    const progress = structuredClone(record.params.meta.recast as RecastProgress);
    const steps = structuredClone((record.params.meta.recast_steps as { prep?: string; pieces?: Record<string, string>; voice?: string } | undefined) ?? {});
    steps.pieces ??= {};
    const save = (): void => {
      this.jobs.patchMeta(record, { recast: progress, recast_steps: steps });
    };
    const stage = (name: RecastProgress['stage'], fraction: number, message: string): void => {
      progress.stage = name;
      save();
      this.jobs.progress(record.id, fraction, message);
    };
    const caller = this.callerOf(record, spec.queue_class);
    const dir = this.jobs.dirOf(record);
    const work = join(dir, 'work');
    const framesDir = join(work, 'frames');
    mkdirSync(framesDir, { recursive: true });
    const run = async (args: string[], what: string, timeoutMs = 30 * 60_000): Promise<void> => {
      const result = await ffmpeg(args, { timeoutMs });
      if (result.code === null) throw new ApiError(503, 'model_unavailable', 'Recast needs ffmpeg, which is not installed on this server');
      if (result.code !== 0) throw new ApiError(500, 'upstream_error', `${what} failed${result.stderr ? `: ${result.stderr.trim().split('\n').pop()}` : ''}`);
    };

    // 1. The source as frames (and its sound). Done once: a restart finds frames.json.
    const marker = join(work, 'frames.json');
    let plan: RecastPlan;
    if (existsSync(marker)) plan = JSON.parse(readFileSync(marker, 'utf8')) as RecastPlan;
    else {
      stage('reading', 0.01, 'Reading the video');
      const demuxer = ffmpegInputFormat(fileHead(spec.source), ['video']);
      if (!demuxer) throw unprocessable('The source video can no longer be read');
      await run(frameArgs(demuxer, spec.source, spec.seconds, spec.width, spec.height, join(framesDir, '%05d.png')), 'Reading the video');
      const total = readdirSync(framesDir).filter((name) => /^\d{5}\.png$/.test(name)).length;
      if (total < 1) throw unprocessable('No frames could be read from the video');
      plan = planRecastPieces(total, spec.overlap);
      // The model takes 4k+1 frames: the last frame is repeated up to the next such length, and cut off again at the end.
      for (let n = total; n < plan.padded; n += 1) copyFileSync(join(framesDir, `${String(total - 1).padStart(5, '0')}.png`), join(framesDir, `${String(n).padStart(5, '0')}.png`));
      if (spec.has_audio && spec.audio !== 'none') {
        await run(['-y', '-v', 'error', '-nostdin', ...demuxer, '-i', spec.source, '-vn', '-t', (total / RECAST_FPS).toFixed(4), '-ac', '2', '-ar', '44100', '-threads', FFMPEG_THREADS, join(work, 'audio.wav')], 'Reading the sound');
      }
      writeFileSync(marker, JSON.stringify(plan));
    }
    progress.pieces = plan.pieces.length;
    progress.frames = plan.total;
    progress.seconds = Math.round((plan.total / RECAST_FPS) * 100) / 100;
    if (this.jobs.cancelRequested(record.id)) throw new ApiError(409, 'conflict', 'cancelled');

    // 2. The movement (pose pictures) and the person's mask of every frame.
    stage('movement', 0.03, 'Reading the movement');
    let prep = steps.prep ? this.jobs.get(steps.prep) : null;
    if (!prep || prep.state === 'failed' || prep.state === 'cancelled') {
      prep = this.child(record, caller, 'cutout', RECAST_PREP_MODEL, RECAST_PREP_OP, prepSpec(spec, framesDir, spec.engine === 'animate' ? plan.total : plan.padded), 'movement');
      steps.prep = prep.id;
      save();
    }
    prep = await this.waitFor(record, prep.id, 'Reading the movement', 0.03, 0.14);
    const prepDir = this.jobs.dirOf(prep);
    const poseDir = join(prepDir, 'pose');
    const maskDir = spec.background === 'keep' ? join(prepDir, 'mask') : null;

    // 3. The pieces, one after the other: each starts from the last frames of the one before.
    const model = RECAST_MODELS[spec.engine];
    const pieceFile = (n: number): string => join(work, `piece-${n}.mp4`);
    const tailDir = (n: number): string => join(work, `tail-${n}`);
    const tailOf = (n: number): string[] => (existsSync(tailDir(n)) ? readdirSync(tailDir(n)).filter((name) => name.endsWith('.png')).sort().map((name) => join(tailDir(n), name)) : []);
    let world: unknown = null;
    const silent = join(work, 'silent.mp4');
    if (spec.engine === 'animate') {
      // Wan Animate cuts the video into segments itself: one job for the whole clip.
      progress.pieces = 1;
      stage('video', 0.15, 'Making the video');
      const key = 'all';
      let job = steps.pieces[key] ? this.jobs.get(steps.pieces[key] as string) : null;
      if (!job || job.state === 'failed' || job.state === 'cancelled') {
        job = this.child(record, caller, 'video', model, 'recast', animateSpec(spec, { frames: framesDir, pose: poseDir, mask: maskDir, face: join(prepDir, 'face') }, plan.total), 'video');
        steps.pieces[key] = job.id;
        save();
      }
      const done = await this.waitFor(record, job.id, 'Making the video', 0.15, 0.85);
      const video = this.jobs.file(done, 'video.mp4');
      if (!video) throw new ApiError(502, 'upstream_error', 'The video step made no video file');
      copyFileSync(video, silent);
      world = done.params.result?.world ?? 1;
      this.drop(done.id);
      progress.piece = 1;
      save();
    }
    for (let n = 0; spec.engine !== 'animate' && n < plan.pieces.length; n += 1) {
      const piece = plan.pieces[n] as RecastPlan['pieces'][number];
      const last = n === plan.pieces.length - 1;
      const from = 0.15 + (0.7 * n) / plan.pieces.length;
      const to = 0.15 + (0.7 * (n + 1)) / plan.pieces.length;
      progress.piece = n;
      stage('video', from, `Making part ${n + 1} of ${plan.pieces.length}`);
      if (existsSync(pieceFile(n)) && (last || tailOf(n).length > 0)) continue; // made before a restart
      let job = steps.pieces[String(n)] ? this.jobs.get(steps.pieces[String(n)] as string) : null;
      if (!job || job.state === 'failed' || job.state === 'cancelled') {
        const carry = n > 0 ? tailOf(n - 1).slice(-piece.carry) : [];
        job = this.child(record, caller, 'video', model, 'recast', pieceSpec(spec, piece, { frames: framesDir, pose: poseDir, mask: maskDir }, carry, last), `piece ${n + 1}`);
        steps.pieces[String(n)] = job.id;
        save();
      }
      const done = await this.waitFor(record, job.id, `Making part ${n + 1} of ${plan.pieces.length}`, from, to);
      const video = this.jobs.file(done, 'video.mp4');
      if (!video) throw new ApiError(502, 'upstream_error', `Part ${n + 1} has no video file`);
      world = done.params.result?.world ?? world;
      if (!last) {
        mkdirSync(tailDir(n), { recursive: true });
        const made = join(this.jobs.dirOf(done), 'tail');
        const names = existsSync(made) ? readdirSync(made).filter((name) => name.endsWith('.png')).sort() : [];
        if (names.length) for (const name of names) copyFileSync(join(made, name), join(tailDir(n), name));
        else {
          // A worker that saved no lossless tail (an older one, or the development stand-in): read it from the MP4.
          const frames = await trailingFrames(video, spec.overlap).catch(() => [] as Buffer[]);
          frames.forEach((bytes, index) => writeFileSync(join(tailDir(n), `${String(index).padStart(2, '0')}.png`), bytes));
        }
      }
      copyFileSync(video, pieceFile(n));
      this.drop(done.id);
      delete steps.pieces[String(n)];
      progress.piece = n + 1;
      save();
    }

    // 4. One video: the carried frames of every later piece are dropped (the piece before already shows them).
    stage('finishing', 0.86, 'Joining the parts');
    if (spec.engine !== 'animate') await run(joinArgs(plan.pieces.map((_piece, n) => pieceFile(n)), plan.pieces.map((piece) => piece.carry), spec.width, spec.height, silent), 'Joining the parts');

    // 5. The sound: the original, or the dialogue in another voice over the original background.
    let audio: string | null = existsSync(join(work, 'audio.wav')) ? join(work, 'audio.wav') : null;
    let voiceChanged = false;
    if (audio && spec.voice) {
      stage('voice', 0.88, `Changing the voice to ${spec.voice.name}`);
      let job = steps.voice ? this.jobs.get(steps.voice) : null;
      if (!job || job.state === 'failed' || job.state === 'cancelled') {
        job = this.child(record, caller, 'music', RECAST_VOICE_MODEL, 'convert', voiceSpec(spec.voice, audio), 'voice');
        steps.voice = job.id;
        save();
      }
      const done = await this.waitFor(record, job.id, `Changing the voice to ${spec.voice.name}`, 0.88, 0.96);
      const converted = this.jobs.file(done, 'audio.wav');
      if (!converted) throw new ApiError(502, 'upstream_error', 'The voice step made no audio file');
      copyFileSync(converted, join(work, 'voice.wav'));
      audio = join(work, 'voice.wav');
      voiceChanged = true;
      this.drop(done.id);
    }

    // 6. The result, marked as AI-made in the file itself and in a sidecar.
    stage('finishing', 0.97, 'Writing the video');
    const title = typeof record.params.meta.name === 'string' && record.params.meta.name ? record.params.meta.name : 'Recast';
    const out = join(dir, 'video.mp4');
    await run(muxArgs(silent, audio, plan.total, out, provenanceArgs(title, ENGINE_LABEL[spec.engine], voiceChanged)), 'Writing the video');
    await run(['-y', '-v', 'error', '-nostdin', '-i', out, '-frames:v', '1', '-q:v', '3', join(dir, 'poster.jpg')], 'Writing the poster', 120_000);
    const lastFrames = await trailingFrames(out, 1).catch(() => [] as Buffer[]);
    if (lastFrames[0]) writeFileSync(join(dir, 'last.png'), lastFrames[0]);
    const consent = record.params.meta.consent as { given?: boolean; at?: number } | undefined;
    const provenance = {
      ai_generated: true,
      digital_source_type: AI_SOURCE_TYPE,
      made_with: 'Moon-Pie Recast',
      engine: spec.engine,
      model: ENGINE_LABEL[spec.engine],
      motion_guide: 'pose (DWPose whole body, OpenPose drawing)',
      person_replaced: true,
      background: spec.background === 'keep' ? 'original' : 'generated',
      voice_changed: voiceChanged,
      voice_model: voiceChanged ? 'Seed-VC' : null,
      audio: audio ? (voiceChanged ? 'dialogue converted, background original' : 'original') : 'none',
      frames: plan.total,
      fps: RECAST_FPS,
      seconds: plan.total / RECAST_FPS,
      pieces: plan.pieces.length,
      seed: spec.seed,
      consent: { given: consent?.given === true, at: consent?.at ?? null },
      created_at: nowS(),
      job: record.id,
    };
    writeFileSync(join(dir, 'provenance.json'), `${JSON.stringify(provenance, null, 2)}\n`);
    this.drop(steps.prep);
    rmSync(work, { recursive: true, force: true });
    progress.stage = 'done';
    progress.piece = plan.pieces.length;
    this.jobs.patchMeta(record, { recast: progress, recast_steps: null });
    const entry = (name: string, kind: string, mime: string): JobFile => ({ name, kind, bytes: statSync(join(dir, name)).size, mime });
    const files: JobFile[] = [entry('video.mp4', 'video', 'video/mp4'), entry('poster.jpg', 'poster', 'image/jpeg')];
    if (existsSync(join(dir, 'last.png'))) files.push(entry('last.png', 'last_frame', 'image/png'));
    files.push(entry('provenance.json', 'data', 'application/json'));
    return {
      [PREPARED_RESULT]: {
        files,
        metadata: {
          mode: 'recast', width: spec.width, height: spec.height, resolution: spec.resolution, fps: RECAST_FPS, num_frames: plan.total, frames: plan.total,
          duration: Math.round((plan.total / RECAST_FPS) * 100) / 100, seconds: Math.round((plan.total / RECAST_FPS) * 100) / 100,
          pieces: plan.pieces.length, quality: spec.quality, steps: VIDEO_QUALITY[spec.quality], seed: spec.seed, background: spec.background,
          prompt: spec.prompt, negative_prompt: spec.negative_prompt, engine: spec.engine, model: ENGINE_LABEL[spec.engine], world,
          audio: provenance.audio, voice_changed: voiceChanged, voice: spec.voice?.id ?? null, ai_generated: true,
          elapsed_seconds: Math.round((Date.now() - started) / 100) / 10,
        },
      },
    };
  }
}

/**
 * The routes, on the main API and on the focused Video studio page of a `studio:video` listener. Scope `video`.
 * `POST /v1/videos/recast` takes JSON (base64 / data: URLs) or multipart (`video` and `references[]` as files).
 */
export function recastRoutes(api: Api, service: RecastService): RouteDef[] {
  const routes: RouteDef[] = [];
  const surfaces: { prefix: string; profiles: readonly ProfileSelector[] }[] = [
    { prefix: '', profiles: API_PROFILES },
    { prefix: '/api/studio', profiles: ['studio:video'] },
  ];
  for (const { prefix, profiles } of surfaces) {
    routes.push({ method: 'GET', path: `${prefix}/v1/videos/recast`, profiles, auth: { scope: 'video' }, dialect: 'moonpie', handler: () => service.info() });
    routes.push({
      method: 'POST', path: `${prefix}/v1/videos/recast`, profiles, auth: { scope: 'video' }, dialect: 'moonpie', generation: true,
      // base64 in JSON is a third larger than the file
      bodyLimit: Math.ceil((RECAST_LIMITS.upload_mb + 4 * 12 + 2) * MIB * 1.4),
      handler: async (rc) => api.created(rc, null, [await service.create(rc, rc.principal as Principal)]),
    });
  }
  return routes;
}

export const isRecastJob = (record: JobRecord): boolean => record.params.meta.logical_op === 'recast' && isRecord(record.params.meta.recast);
