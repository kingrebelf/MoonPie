import { createWriteStream, existsSync, mkdirSync, readFileSync, readdirSync, renameSync, rmSync, writeFileSync } from 'node:fs';
import { Readable } from 'node:stream';
import { pipeline } from 'node:stream/promises';
import { join } from 'node:path';
import {
  AVATAR_ASPECTS, AVATAR_BACKGROUNDS, AVATAR_EMOTIONS, AVATAR_FPS, AVATAR_FRAMINGS, AVATAR_QUALITIES, AVATAR_RANGES,
  AVATAR_RENDER_DEFAULTS, AVATAR_RESOLUTIONS, AVATAR_STEP_IDS, AVATAR_TRAIN_LIMITS, AVATAR_VIDEO_LIMITS,
  type AvatarCheck, type AvatarClipView, type AvatarProfileView, type AvatarReadiness, type AvatarRecordingStep,
  type AvatarRenderSettings, type AvatarTrainingView,
} from '@moonpie/shared';
import { isAdmin, principalActor, type Principal } from '../auth/principal.js';
import { ApiError } from '../http/errors.js';
import { API_PROFILES, type RouteContext, type RouteDef } from '../http/registry.js';
import { refuseInIncognito } from '../incognito.js';
import { randomId } from '../util/crypto.js';
import { errorMessage, isRecord, nowS, writeFileAtomic } from '../util/misc.js';
import type { Api } from './api.js';
import { sendFile } from './files.js';
import type { JobRecord } from './jobs.js';
import { ownerViewOf } from './owner-view.js';
import { fileHead } from './media.js';
import { decodeBlob, imageSize, parseMultipart, sniff, storeBlob } from './uploads.js';

/**
 * The Avatar studio (docs/AVATAR-STUDIO.md): profiles of people made from their own footage, quality checks of that
 * footage, per-person lip-sync training, and talking videos from a script or an audio file.
 *
 * Storage: `outputs/avatar/profiles/<id>/` holds `profile.json`, the uploads (`clips/<clip>.<ext>`) and what the
 * `prepare` op writes (`prepared/`). Jobs (kind `avatar`):
 *   analyze  (avatar-prep, CPU, hidden)  one upload's quality checks; the result is copied into profile.json
 *   prepare_profile (avatar-prep, CPU, hidden)  the footage made ready to drive videos (started on demand)
 *   train    (avatar-video, GPU)         LatentSync fine-tuned on the profile; waits for its prepare job
 *   render   (avatar-video, GPU)         the video; waits for its prepare job and for the speech (a narration job)
 * The waits are the jobs' preparers (`avatar_wait`, `avatar_render`), so a render queues at once and the GPU is only
 * taken when the speech is ready.
 *
 * Ownership is the voice library's rule: a profile is its maker's (key or user); admins see every profile.
 */

export const AVATAR_VIDEO_MODEL = 'avatar-video';
export const AVATAR_PREP_MODEL = 'avatar-prep';
export const AVATAR_RENDER_PREPARER = 'avatar_render';
export const AVATAR_WAIT_PREPARER = 'avatar_wait';

/** The largest side of a picture the studio takes (portraits, backgrounds, still clips); its header is read first. */
export const MAX_PICTURE_SIDE = 8192;

/** A request body stream into memory (multipart, which is parsed whole); the route's body limit bounds it. */
async function collect(stream: Readable): Promise<Buffer> {
  const chunks: Buffer[] = [];
  for await (const chunk of stream) chunks.push(chunk as Buffer);
  return Buffer.concat(chunks);
}

/** A request body stream onto disk; the route's body limit bounds it. Returns the bytes written. */
async function toFile(stream: Readable, path: string): Promise<number> {
  const out = createWriteStream(path, { mode: 0o640 });
  await pipeline(stream, out);
  return out.bytesWritten;
}

const PROFILE_ID = /^p[0-9a-z]{10}$/;
const CLIP_ID = /^c[0-9a-z]{10}$/;
const MIB = 1024 * 1024;
const WAIT_MS = 6 * 3_600_000;
const unprocessable = (message: string, param?: string): ApiError => new ApiError(422, 'invalid_request', message, param ? { param } : {});
const notFound = (): ApiError => new ApiError(404, 'not_found', 'Unknown avatar profile');

interface ClipEntry {
  id: string;
  name: string;
  step: AvatarRecordingStep | null;
  file: string; // name inside clips/
  bytes: number;
  mime: string;
  still: boolean;
  uploaded_at: number;
  seconds: number | null;
  analysis: { job_id: string | null; state: 'queued' | 'running' | 'done' | 'failed'; verdict: 'good' | 'ok' | 'bad' | null; checks: AvatarCheck[]; error: string | null };
}

interface TrainingEntry {
  job_id: string;
  created_at: number;
  steps: number;
}

interface ProfileFile {
  v: 1;
  id: string;
  name: string;
  owner: string | null;
  consent_at: number;
  framing: 'head' | 'half_body';
  voice: string | null;
  settings: Partial<AvatarRenderSettings>;
  created_at: number;
  updated_at: number;
  clips: ClipEntry[];
  /** The last prepare job and the footage it was made from (clip ids, sorted, joined). */
  prepare: { job_id: string; clips: string } | null;
  trainings: TrainingEntry[];
  active_training: string | null;
  /** Looks of the live avatar made from this profile: `{source: look id}`, `source` idle or portrait. */
  live_looks?: Record<string, string>;
}

/** Usable footage and what it allows (the same rule as workers/avatar-video/av_lib/quality.py profile_readiness). */
export function readiness(clips: Pick<ClipEntry, 'seconds' | 'still' | 'step' | 'analysis'>[]): AvatarReadiness {
  const usable = clips.filter((clip) => !clip.still && clip.analysis.state === 'done' && clip.analysis.verdict !== 'bad');
  const total = usable.reduce((sum, clip) => sum + (clip.seconds ?? 0), 0);
  const byStep: Record<string, number> = {};
  for (const clip of usable) byStep[clip.step ?? 'talk'] = (byStep[clip.step ?? 'talk'] ?? 0) + (clip.seconds ?? 0);
  const wanted: Record<string, number> = { talk: 120, gestures: 60, turns: 20, expressions: 30, idle: 20 };
  return {
    usable_seconds: Math.round(total * 10) / 10,
    by_step: Object.fromEntries(Object.entries(byStep).map(([key, value]) => [key, Math.round(value * 10) / 10])),
    instant_ready: total >= 10,
    train_ready: total >= 120,
    train_recommended: total >= 300,
    missing_steps: Object.entries(wanted).filter(([step, seconds]) => (byStep[step] ?? 0) < seconds * 0.5).map(([step]) => step),
  };
}

function oneOf<T extends string | number>(value: unknown, allowed: readonly T[], field: string): T | undefined {
  if (value === undefined || value === null) return undefined;
  if (!allowed.includes(value as T)) throw unprocessable(`${field} must be one of ${allowed.join(', ')}`, field);
  return value as T;
}

function ranged(value: unknown, field: keyof typeof AVATAR_RANGES): number | undefined {
  if (value === undefined || value === null) return undefined;
  const range = AVATAR_RANGES[field];
  if (typeof value !== 'number' || !Number.isFinite(value) || value < range.min || value > range.max) throw unprocessable(`${field} must be a number from ${range.min} to ${range.max}`, field);
  return value;
}

function flag(value: unknown, field: string): boolean | undefined {
  if (value === undefined || value === null) return undefined;
  if (typeof value !== 'boolean') throw unprocessable(`${field} must be true or false`, field);
  return value;
}

/** The render settings of a request (or a profile's defaults): checked, unknown fields ignored, missing ones left out. */
export function cleanSettings(input: Record<string, unknown>): Partial<AvatarRenderSettings> {
  const out: Partial<AvatarRenderSettings> = {};
  const set = <K extends keyof AvatarRenderSettings>(key: K, value: AvatarRenderSettings[K] | undefined): void => {
    if (value !== undefined) out[key] = value;
  };
  set('engine', oneOf(input.engine, ['lipsync', 'talk'] as const, 'engine'));
  set('source', oneOf(input.source, ['footage', 'portrait'] as const, 'source'));
  set('framing', oneOf(input.framing, AVATAR_FRAMINGS, 'framing'));
  set('aspect', oneOf(input.aspect, AVATAR_ASPECTS, 'aspect'));
  set('resolution', oneOf(input.resolution, AVATAR_RESOLUTIONS, 'resolution'));
  set('fps', oneOf(input.fps, AVATAR_FPS, 'fps'));
  set('gesture', ranged(input.gesture, 'gesture'));
  set('head_motion', ranged(input.head_motion, 'head_motion'));
  set('eye_contact', flag(input.eye_contact, 'eye_contact'));
  set('emotion', oneOf(input.emotion, AVATAR_EMOTIONS, 'emotion'));
  set('background', oneOf(input.background, AVATAR_BACKGROUNDS, 'background'));
  if (input.background_color !== undefined && input.background_color !== null) {
    if (typeof input.background_color !== 'string' || !/^#[0-9a-fA-F]{6}$/.test(input.background_color)) throw unprocessable('background_color must be #RRGGBB', 'background_color');
    out.background_color = input.background_color;
  }
  set('face_restore', flag(input.face_restore, 'face_restore'));
  set('face_strength', ranged(input.face_strength, 'face_strength'));
  set('upscale', flag(input.upscale, 'upscale'));
  set('quality', oneOf(input.quality, AVATAR_QUALITIES, 'quality'));
  set('lip_sync_strength', ranged(input.lip_sync_strength, 'lip_sync_strength'));
  if (input.prompt !== undefined && input.prompt !== null) {
    if (typeof input.prompt !== 'string' || input.prompt.length > 600) throw unprocessable('prompt must be text of at most 600 characters', 'prompt');
    out.prompt = input.prompt.trim();
  }
  set('use_trained', flag(input.use_trained, 'use_trained'));
  if (input.seed !== undefined && input.seed !== null) {
    if (typeof input.seed !== 'number' || !Number.isInteger(input.seed) || input.seed < 0 || input.seed > 4294967295) throw unprocessable('seed must be a whole number from 0 to 4294967295', 'seed');
    out.seed = input.seed;
  }
  return out;
}

/**
 * The live avatar's voice settings for a voice id: a library voice (`v…`, cloned; voice profiles keep this id) is the
 * Expressive engine (Chatterbox) with that sample; a built-in name is the Fast engine (Kokoro); none leaves them alone.
 */
export function liveVoiceSettings(voice: string | null): Record<string, unknown> {
  if (!voice) return {};
  if (/^v[0-9a-f]{8}$/.test(voice)) return { engine: 'chatterbox', sample: voice };
  if (/^[a-z]{2}_[a-z0-9_]+$/.test(voice)) return { engine: 'kokoro', voice };
  return {};
}

/** The worker's render spec for settings (everything but the inputs). */
export function renderSpec(settings: AvatarRenderSettings): Record<string, unknown> {
  return {
    engine: settings.engine, source: settings.source, framing: settings.framing, aspect: settings.aspect, resolution: settings.resolution,
    fps: settings.fps, gesture: settings.gesture, head_motion: settings.head_motion, eye_contact: settings.eye_contact, emotion: settings.emotion,
    prompt: settings.prompt, background: settings.background, background_color: settings.background_color, face_restore: settings.face_restore,
    face_strength: settings.face_strength, upscale: settings.upscale, quality: settings.quality, lip_sync_strength: settings.lip_sync_strength,
    seed: settings.seed,
  };
}

export class AvatarStudio {
  constructor(private readonly api: Api) {}

  get dir(): string {
    return join(this.api.ctx.paths.outputs, 'avatar', 'profiles');
  }

  private get jobs() {
    return this.api.jobs;
  }

  // ---- storage ------------------------------------------------------------------------------------------

  private file(id: string): string {
    return join(this.dir, id, 'profile.json');
  }

  private read(id: string): ProfileFile | null {
    if (!PROFILE_ID.test(id)) return null;
    try {
      const data = JSON.parse(readFileSync(this.file(id), 'utf8')) as ProfileFile;
      return data && data.v === 1 ? data : null;
    } catch {
      return null;
    }
  }

  private write(profile: ProfileFile): void {
    profile.updated_at = nowS();
    mkdirSync(join(this.dir, profile.id), { recursive: true });
    writeFileAtomic(this.file(profile.id), JSON.stringify(profile, null, 1), 0o640);
  }

  private mine(principal: Principal, profile: ProfileFile): boolean {
    return isAdmin(principal) || profile.owner === principalActor(principal);
  }

  /** A profile the caller may use, with its finished jobs folded in. */
  profile(principal: Principal, id: string): ProfileFile {
    const profile = this.read(id);
    if (!profile || !this.mine(principal, profile)) throw notFound();
    if (this.sync(profile)) this.write(profile);
    return profile;
  }

  private all(): ProfileFile[] {
    if (!existsSync(this.dir)) return [];
    const out: ProfileFile[] = [];
    for (const name of readdirSync(this.dir)) {
      const profile = this.read(name);
      if (profile) out.push(profile);
    }
    return out.sort((a, b) => b.updated_at - a.updated_at);
  }

  /** Copy finished analyze jobs into the clips. Returns whether anything changed. */
  private sync(profile: ProfileFile): boolean {
    let changed = false;
    for (const clip of profile.clips) {
      const a = clip.analysis;
      if (!a.job_id || a.state === 'done' || a.state === 'failed') continue;
      const job = this.jobs.get(a.job_id);
      if (!job) {
        Object.assign(a, { state: 'failed', error: 'The check was lost; upload the clip again' });
        changed = true;
        continue;
      }
      if (job.state === 'running' && a.state !== 'running') {
        a.state = 'running';
        changed = true;
      }
      if (job.state === 'succeeded') {
        const result = job.params.result;
        const checks = Array.isArray(result.checks) ? (result.checks as AvatarCheck[]) : [];
        const verdict = result.verdict === 'good' || result.verdict === 'ok' || result.verdict === 'bad' ? result.verdict : null;
        const stats = isRecord(result.stats) ? result.stats : {};
        Object.assign(a, { state: 'done', verdict, checks, error: null });
        clip.seconds = typeof stats.seconds === 'number' ? Math.round(stats.seconds * 10) / 10 : clip.seconds;
        changed = true;
      } else if (job.state === 'failed' || job.state === 'cancelled') {
        Object.assign(a, { state: 'failed', error: job.error?.message ?? job.state });
        changed = true;
      }
    }
    return changed;
  }

  private clipsKey(profile: ProfileFile): string {
    return profile.clips.filter((clip) => !clip.still && clip.analysis.verdict !== 'bad').map((clip) => clip.id).sort().join(',');
  }

  private prepareState(profile: ProfileFile): AvatarProfileView['prepare'] {
    if (!profile.prepare) return { state: 'none', job_id: null, error: null, segments: null, kinds: null };
    const job = this.jobs.get(profile.prepare.job_id);
    const stale = profile.prepare.clips !== this.clipsKey(profile);
    if (!job) return { state: stale ? 'stale' : 'none', job_id: null, error: null, segments: null, kinds: null };
    const result = job.params.result;
    const state = job.state === 'succeeded' ? (stale ? 'stale' : 'done') : job.state === 'failed' || job.state === 'cancelled' ? 'failed' : job.state === 'running' ? 'running' : 'queued';
    return {
      state, job_id: job.id, error: job.error?.message ?? null,
      segments: typeof result.segments === 'number' ? result.segments : null,
      kinds: isRecord(result.kinds) ? (result.kinds as Record<string, number>) : null,
    };
  }

  view(principal: Principal, profile: ProfileFile): AvatarProfileView {
    const base = `/v1/avatars/profiles/${profile.id}`;
    const prepared = join(this.dir, profile.id, 'prepared');
    const trainings: AvatarTrainingView[] = profile.trainings.map((entry) => {
      const job = this.jobs.get(entry.job_id);
      const result = job?.state === 'succeeded' ? job.params.result : null;
      return {
        job_id: entry.job_id, state: job?.state ?? 'failed', created_at: entry.created_at, steps: entry.steps, progress: job?.progress ?? 0,
        message: job?.message ?? null, result: result as AvatarTrainingView['result'], error: job ? (job.error?.message ?? null) : 'This training run was deleted',
        active: profile.active_training === entry.job_id,
      };
    });
    return {
      id: profile.id, name: profile.name, owner: profile.owner === principalActor(principal) ? 'you' : 'other',
      created_at: profile.created_at, updated_at: profile.updated_at, framing: profile.framing, voice: profile.voice, settings: profile.settings,
      clips: profile.clips.map((clip): AvatarClipView => ({
        id: clip.id, name: clip.name, step: clip.step, still: clip.still, bytes: clip.bytes, mime: clip.mime, uploaded_at: clip.uploaded_at,
        seconds: clip.seconds, analysis: { ...clip.analysis }, file_url: `${base}/clips/${clip.id}/file`,
      })),
      readiness: readiness(profile.clips),
      prepare: this.prepareState(profile),
      trainings,
      active_training: profile.active_training,
      poster_url: existsSync(join(prepared, 'poster.jpg')) ? `${base}/poster` : null,
      idle_url: existsSync(join(prepared, 'idle.mp4')) ? `${base}/idle` : null,
      portrait_url: existsSync(join(prepared, 'portrait.png')) ? `${base}/portrait` : null,
      live_looks: { ...(profile.live_looks ?? {}) },
    };
  }

  // ---- profiles -----------------------------------------------------------------------------------------

  list(principal: Principal): AvatarProfileView[] {
    return this.all().filter((profile) => this.mine(principal, profile)).map((profile) => {
      if (this.sync(profile)) this.write(profile);
      return this.view(principal, profile);
    });
  }

  create(principal: Principal, body: Record<string, unknown>): ProfileFile {
    if (body.consent !== true) throw unprocessable('consent must be true: confirm this is you, or that the person agreed to have videos made of them', 'consent');
    const name = typeof body.name === 'string' ? body.name.trim() : '';
    if (!name || name.length > 60) throw unprocessable('name is required (at most 60 characters)', 'name');
    const owner = principalActor(principal);
    const count = this.all().filter((profile) => profile.owner === owner).length;
    if (count >= AVATAR_VIDEO_LIMITS.profiles_per_owner) throw new ApiError(409, 'conflict', `You have ${count} avatar profiles, the most one account may keep. Delete one first.`);
    const framing = oneOf(body.framing, ['head', 'half_body'] as const, 'framing') ?? 'half_body';
    const voice = this.cleanVoice(body.voice);
    const settings = isRecord(body.settings) ? cleanSettings(body.settings) : {};
    const now = nowS();
    const profile: ProfileFile = {
      v: 1, id: `p${randomId(10).toLowerCase().replace(/[^0-9a-z]/g, '0')}`, name, owner, consent_at: now, framing, voice, settings,
      created_at: now, updated_at: now, clips: [], prepare: null, trainings: [], active_training: null,
    };
    this.write(profile);
    return profile;
  }

  private cleanVoice(value: unknown): string | null {
    if (value === undefined || value === null || value === '') return null;
    if (typeof value !== 'string' || value.length > 100 || !/^[\w.:-]+$/.test(value)) throw unprocessable('voice must be a voice id', 'voice');
    return value;
  }

  update(principal: Principal, id: string, body: Record<string, unknown>): ProfileFile {
    const profile = this.profile(principal, id);
    if (body.name !== undefined) {
      const name = typeof body.name === 'string' ? body.name.trim() : '';
      if (!name || name.length > 60) throw unprocessable('name must be 1 to 60 characters', 'name');
      profile.name = name;
    }
    if (body.framing !== undefined) profile.framing = oneOf(body.framing, ['head', 'half_body'] as const, 'framing') ?? profile.framing;
    if (body.voice !== undefined) profile.voice = this.cleanVoice(body.voice);
    if (body.settings !== undefined) {
      if (!isRecord(body.settings)) throw unprocessable('settings must be an object', 'settings');
      profile.settings = cleanSettings(body.settings);
    }
    if (body.active_training !== undefined) {
      if (body.active_training === null) profile.active_training = null;
      else {
        const entry = profile.trainings.find((t) => t.job_id === body.active_training);
        const job = entry ? this.jobs.get(entry.job_id) : null;
        if (!job || job.state !== 'succeeded') throw unprocessable('active_training must be a finished training run of this profile', 'active_training');
        profile.active_training = entry!.job_id;
      }
    }
    this.write(profile);
    return profile;
  }

  async remove(principal: Principal, id: string): Promise<void> {
    const profile = this.profile(principal, id);
    for (const clip of profile.clips) if (clip.analysis.job_id && this.jobs.isActive(clip.analysis.job_id)) await this.jobs.cancel(clip.analysis.job_id).catch(() => undefined);
    if (profile.prepare && this.jobs.isActive(profile.prepare.job_id)) await this.jobs.cancel(profile.prepare.job_id).catch(() => undefined);
    rmSync(join(this.dir, profile.id), { recursive: true, force: true });
  }

  // ---- clips --------------------------------------------------------------------------------------------

  /**
   * `POST /v1/avatars/profiles/{id}/clips`: raw body (video/* or image/*) or multipart field `file`. A raw body is
   * written to disk as it arrives (clips may be hundreds of MB), typed by its first bytes once it is there.
   */
  async addClip(rc: RouteContext, principal: Principal): Promise<AvatarClipView> {
    let profile = this.profile(principal, param(rc, 'id'));
    if (profile.clips.length >= AVATAR_VIDEO_LIMITS.clips_per_profile) throw new ApiError(409, 'conflict', `A profile holds at most ${AVATAR_VIDEO_LIMITS.clips_per_profile} clips; delete some first`);
    const type = String(rc.req.headers['content-type'] ?? '');
    const query = (rc.req.query ?? {}) as Record<string, string | undefined>;
    let fields: Record<string, string | undefined> = query;
    let filename = query.filename ?? '';
    const id = `c${randomId(10).toLowerCase().replace(/[^0-9a-z]/g, '0')}`;
    const dir = join(this.dir, profile.id, 'clips');
    mkdirSync(dir, { recursive: true });
    const partial = join(dir, `${id}.upload`);
    let body: unknown = rc.req.body;
    let size: number;
    try {
      if (body instanceof Readable && /^multipart\/form-data/i.test(type)) body = await collect(body);
      if (/^multipart\/form-data/i.test(type)) {
        if (!Buffer.isBuffer(body)) throw unprocessable('Send the clip as multipart field "file"');
        const parts = parseMultipart(body, type);
        const file = parts.files.find((part) => part.field === 'file');
        if (!file) throw unprocessable('Send the clip as multipart field "file"');
        writeFileSync(partial, file.bytes, { mode: 0o640 });
        size = file.bytes.length;
        filename = file.filename;
        fields = { ...query, ...parts.fields };
      } else if (body instanceof Readable) {
        size = await toFile(body, partial);
      } else if (Buffer.isBuffer(body)) {
        writeFileSync(partial, body, { mode: 0o640 });
        size = body.length;
      } else {
        throw unprocessable('Send the clip as the request body (Content-Type video/mp4, video/webm, video/quicktime, image/jpeg, image/png) or as multipart field "file"');
      }
      if (size === 0) throw unprocessable('The clip is empty');
    } catch (error) {
      rmSync(partial, { force: true });
      throw error;
    }
    let step: ClipEntry['step'];
    try {
      step = fields.step ? oneOf(fields.step, AVATAR_STEP_IDS, 'step') ?? null : null;
    } catch (error) {
      rmSync(partial, { force: true });
      throw error;
    }
    const sniffed = sniff(fileHead(partial, 64 * 1024));
    if (!sniffed || (sniffed.family !== 'video' && sniffed.family !== 'image')) {
      rmSync(partial, { force: true });
      throw new ApiError(415, 'invalid_request', 'Upload a video (MP4, MOV, WebM, MKV) or a picture (JPEG, PNG, WebP)');
    }
    if (sniffed.family === 'image') {
      // A picture's header may declare any size: refuse what cannot be read or is beyond the studio's largest side.
      const dims = imageSize(fileHead(partial, 256 * 1024));
      const problem = !dims ? 'The size of this picture could not be read' : Math.max(dims.width, dims.height) > MAX_PICTURE_SIDE ? `The picture is larger than ${MAX_PICTURE_SIDE} px on a side` : null;
      if (problem) {
        rmSync(partial, { force: true });
        throw unprocessable(problem);
      }
    }
    const file = `${id}.${sniffed.ext}`;
    renameSync(partial, join(dir, file));
    // Read again: another upload to this profile may have finished while this one was arriving.
    profile = this.profile(principal, profile.id);
    if (profile.clips.length >= AVATAR_VIDEO_LIMITS.clips_per_profile) {
      rmSync(join(dir, file), { force: true });
      throw new ApiError(409, 'conflict', `A profile holds at most ${AVATAR_VIDEO_LIMITS.clips_per_profile} clips; delete some first`);
    }
    const still = sniffed.family === 'image';
    const name = (fields.name || filename || (step ? `Recording: ${step}` : 'Clip')).slice(0, 80);
    const clip: ClipEntry = {
      id, name, step, file, bytes: size, mime: sniffed.mime, still, uploaded_at: nowS(), seconds: still ? 0 : null,
      analysis: { job_id: null, state: 'queued', verdict: null, checks: [], error: null },
    };
    try {
      const job = this.api.gen.avatarStudio(this.api.caller(rc, principal), this.jobs.newId('avatar'), AVATAR_PREP_MODEL, 'analyze',
        { file: { path: join(dir, file) }, still, step, framing: profile.framing },
        { profile_id: profile.id, clip_id: id }, { hidden: true, profile_id: profile.id, clip_id: id }, false);
      clip.analysis.job_id = job.id;
    } catch (error) {
      clip.analysis = { job_id: null, state: 'failed', verdict: null, checks: [], error: errorMessage(error) };
    }
    profile.clips.push(clip);
    this.write(profile);
    return this.view(principal, profile).clips.find((c) => c.id === id) as AvatarClipView;
  }

  async removeClip(principal: Principal, id: string, clipId: string): Promise<void> {
    const profile = this.profile(principal, id);
    const clip = profile.clips.find((c) => c.id === clipId);
    if (!clip || !CLIP_ID.test(clipId)) throw new ApiError(404, 'not_found', 'Unknown clip');
    if (clip.analysis.job_id && this.jobs.isActive(clip.analysis.job_id)) await this.jobs.cancel(clip.analysis.job_id).catch(() => undefined);
    rmSync(join(this.dir, profile.id, 'clips', clip.file), { force: true });
    rmSync(join(this.dir, profile.id, 'prepared', 'clips', `${clip.id}.mp4`), { force: true });
    profile.clips = profile.clips.filter((c) => c.id !== clipId);
    this.write(profile);
  }

  clipFile(rc: RouteContext, principal: Principal): void {
    const profile = this.profile(principal, param(rc, 'id'));
    const clip = profile.clips.find((c) => c.id === param(rc, 'clip'));
    if (!clip) throw new ApiError(404, 'not_found', 'Unknown clip');
    sendFile(rc, join(this.dir, profile.id, 'clips', clip.file), { mime: clip.mime, cacheControl: 'private, max-age=3600' });
  }

  /** A picture of a profile the caller owns, for features that need the person's look (a recast's reference). */
  referencePicture(principal: Principal, id: string): string {
    const profile = this.profile(principal, id);
    for (const name of ['portrait.png', 'poster.jpg']) {
      const file = join(this.dir, profile.id, 'prepared', name);
      if (existsSync(file)) return file;
    }
    throw new ApiError(409, 'conflict', 'Prepare this avatar profile first: its picture is made from the prepared footage');
  }

  preparedFile(rc: RouteContext, principal: Principal, name: 'poster.jpg' | 'idle.mp4' | 'portrait.png'): void {
    const profile = this.profile(principal, param(rc, 'id'));
    const file = join(this.dir, profile.id, 'prepared', name);
    if (!existsSync(file)) throw new ApiError(404, 'not_found', 'This profile is not prepared yet');
    const mime = name.endsWith('.jpg') ? 'image/jpeg' : name.endsWith('.png') ? 'image/png' : 'video/mp4';
    sendFile(rc, file, { mime, cacheControl: 'private, max-age=60' });
  }

  // ---- prepare --------------------------------------------------------------------------------------------

  /** The prepare job of the current footage: the existing one when still current, otherwise a new one. */
  ensurePrepared(rc: RouteContext, principal: Principal, profile: ProfileFile, force = false): JobRecord {
    const key = this.clipsKey(profile);
    if (!force && profile.prepare && profile.prepare.clips === key) {
      const job = this.jobs.get(profile.prepare.job_id);
      if (job && job.state !== 'failed' && job.state !== 'cancelled') return job;
    }
    const pending = profile.clips.filter((clip) => clip.analysis.state === 'queued' || clip.analysis.state === 'running');
    const usable = profile.clips.filter((clip) => !clip.still && clip.analysis.verdict !== 'bad' && clip.analysis.state !== 'failed');
    if (!usable.length) throw new ApiError(409, 'conflict', pending.length ? 'The clips are still being checked: try again in a moment' : 'This profile has no usable video clip yet: record or upload one');
    const dir = join(this.dir, profile.id);
    const job = this.api.gen.avatarStudio(this.api.caller(rc, principal), this.jobs.newId('avatar'), AVATAR_PREP_MODEL, 'prepare_profile',
      { profile_dir: dir, clips: usable.map((clip) => ({ id: clip.id, path: join(dir, 'clips', clip.file), step: clip.step, still: clip.still })), force },
      { profile_id: profile.id }, { hidden: true, profile_id: profile.id }, false);
    profile.prepare = { job_id: job.id, clips: key };
    this.write(profile);
    return job;
  }

  // ---- training -------------------------------------------------------------------------------------------

  train(rc: RouteContext, principal: Principal): JobRecord {
    refuseInIncognito(rc, 'An avatar training run');
    const profile = this.profile(principal, param(rc, 'id'));
    const body = isRecord(rc.req.body) ? rc.req.body : {};
    const ready = readiness(profile.clips);
    if (!ready.train_ready) throw new ApiError(409, 'conflict', `Training needs at least 2 minutes of good footage with sound; this profile has ${Math.round(ready.usable_seconds)} s`);
    const limits = AVATAR_TRAIN_LIMITS;
    const steps = body.steps ?? limits.steps.default;
    if (typeof steps !== 'number' || !Number.isInteger(steps) || steps < limits.steps.min || steps > limits.steps.max) throw unprocessable(`steps must be a whole number from ${limits.steps.min} to ${limits.steps.max}`, 'steps');
    const lr = body.lr ?? limits.lr.default;
    if (typeof lr !== 'number' || !(lr >= limits.lr.min && lr <= limits.lr.max)) throw unprocessable(`lr must be from ${limits.lr.min} to ${limits.lr.max}`, 'lr');
    const pixelLoss = body.pixel_loss === undefined ? true : flag(body.pixel_loss, 'pixel_loss');
    this.jobs.admit(principal, 'avatar', AVATAR_VIDEO_MODEL, 1);
    const prepare = this.ensurePrepared(rc, principal, profile);
    const job = this.api.gen.avatarStudio(this.api.caller(rc, principal), this.jobs.newId('avatar'), AVATAR_VIDEO_MODEL, 'train',
      { profile_dir: join(this.dir, profile.id), steps, lr, pixel_loss: pixelLoss },
      { profile_id: profile.id, profile_name: profile.name, steps, lr },
      { profile_id: profile.id, name: `${profile.name}: lip-sync training`, wait_forever: true, prepare: { type: AVATAR_WAIT_PREPARER }, prepare_job: prepare.id, favorite: false });
    profile.trainings.unshift({ job_id: job.id, created_at: nowS(), steps });
    this.write(profile);
    return job;
  }

  /** When a training run finishes, its profile uses it (unless the owner picked another since). */
  onTrained(job: JobRecord): void {
    const id = job.params.meta.profile_id;
    if (typeof id !== 'string') return;
    const profile = this.read(id);
    if (!profile || !profile.trainings.some((t) => t.job_id === job.id)) return;
    const newest = profile.trainings.find((t) => this.jobs.get(t.job_id)?.state === 'succeeded');
    if (newest?.job_id === job.id) {
      profile.active_training = job.id;
      this.write(profile);
    }
  }

  // ---- the live tier --------------------------------------------------------------------------------------

  /**
   * `POST /v1/avatars/profiles/{id}/live-look`: the profile as a look of the live avatar (MuseTalk, real time), made
   * from its prepared idle loop (`source: "idle"`, the person's own calm movement; one expression) or its portrait
   * (`"portrait"`, animated with LivePortrait; five expressions). Made once per source and reused. Also answers the
   * live avatar's voice settings for the profile's voice: a cloned voice (`v…`, a voice profile) is the Expressive
   * engine with that sample; a built-in voice is the Fast engine.
   */
  async liveLook(rc: RouteContext, principal: Principal): Promise<Record<string, unknown>> {
    refuseInIncognito(rc, 'An avatar look');
    const avatar = this.api.avatar;
    if (!avatar) throw new ApiError(503, 'model_unavailable', 'The live avatar is not available on this server');
    const profile = this.profile(principal, param(rc, 'id'));
    const body = isRecord(rc.req.body) ? rc.req.body : {};
    const source = oneOf(body.source, ['idle', 'portrait'] as const, 'source') ?? 'idle';
    const file = join(this.dir, profile.id, 'prepared', source === 'idle' ? 'idle.mp4' : 'portrait.png');
    if (!existsSync(file)) throw new ApiError(409, 'conflict', 'Prepare this profile first: the live look is made from its prepared footage');
    const known = profile.live_looks?.[source];
    let look = known && existsSync(join(avatar.looksDir, known)) && body.force !== true ? known : null;
    if (!look) {
      const made = await avatar.addLook(principal, readFileSync(file), source === 'idle' ? 'idle.mp4' : 'portrait.png', `${profile.name}${source === 'portrait' ? ' (photo)' : ''}`);
      look = made.id;
      profile.live_looks = { ...(profile.live_looks ?? {}), [source]: look };
      this.write(profile);
    }
    return { look, source, settings: { look, ...liveVoiceSettings(profile.voice) } };
  }

  // ---- videos ---------------------------------------------------------------------------------------------

  /** `POST /v1/avatars/videos`. */
  createVideo(rc: RouteContext, principal: Principal): JobRecord {
    refuseInIncognito(rc, 'An avatar video');
    const body = isRecord(rc.req.body) ? rc.req.body : {};
    const caller = this.api.caller(rc, principal);
    const profile = typeof body.profile === 'string' && body.profile ? this.profile(principal, body.profile) : null;
    const settings: AvatarRenderSettings = { ...AVATAR_RENDER_DEFAULTS, ...(profile?.settings ?? {}), ...cleanSettings(body) };
    if (!profile && settings.engine === 'lipsync') throw unprocessable('The instant engine needs a profile with footage (profile)', 'profile');
    if (!profile && body.portrait === undefined) throw unprocessable('Send profile, or portrait (a picture) for the generative engine', 'profile');
    const sources = ['script', 'audio', 'audio_job'].filter((field) => body[field] !== undefined && body[field] !== null && body[field] !== '');
    if (sources.length !== 1) throw unprocessable('Send exactly one of script, audio or audio_job', 'script');
    if (body.name !== undefined && (typeof body.name !== 'string' || body.name.length > 80)) throw unprocessable('name must be text of at most 80 characters', 'name');
    this.jobs.admit(principal, 'avatar', AVATAR_VIDEO_MODEL, 1);
    const id = this.jobs.newId('avatar');
    const inputs = join(this.jobs.dir('avatar', id), 'inputs');
    const spec: Record<string, unknown> = { ...renderSpec(settings), profile_dir: profile ? join(this.dir, profile.id) : null, audio: { pending: true } };
    const meta: Record<string, unknown> = { profile_id: profile?.id ?? null, favorite: false, prepare: { type: AVATAR_RENDER_PREPARER } };
    let speechJob: string | null = null;
    let excerpt = '';
    if (typeof body.script === 'string') {
      const script = body.script.trim();
      if (!script) throw unprocessable('script must not be blank', 'script');
      if (script.length > AVATAR_VIDEO_LIMITS.script_chars) throw unprocessable(`script must be at most ${AVATAR_VIDEO_LIMITS.script_chars} characters`, 'script');
      const voice = typeof body.voice === 'string' && body.voice ? body.voice : (profile?.voice ?? 'af_heart');
      const extras = isRecord(body.speech) ? body.speech : {};
      const speechBody: Record<string, unknown> = { ...extras, input: script, voice, response_format: 'wav', normalize: true, trim_silence: false, name: `${(body.name as string | undefined) || profile?.name || 'Avatar'}: speech` };
      if (!this.api.speechPro) throw new ApiError(503, 'model_unavailable', 'Speech is not available on this server');
      const speechRc = { ...rc, req: Object.create(rc.req, { body: { value: speechBody } }) } as RouteContext;
      const narration = this.api.speechPro.createNarration(speechRc, principal);
      speechJob = narration.id;
      excerpt = script.length > 300 ? `${script.slice(0, 300)}…` : script;
    } else if (body.audio !== undefined) {
      const blob = decodeBlob(body.audio, { label: 'audio', maxBytes: 200 * MIB, families: ['audio', 'video'] });
      spec.audio = storeBlob(inputs, 'speech', blob);
      meta.audio_file = (spec.audio as { path: string }).path;
    } else {
      const done = this.api.job(principal, String(body.audio_job), ['voice', 'sound', 'music'], 'Unknown audio job');
      speechJob = done.id;
    }
    if (body.portrait !== undefined && body.portrait !== null) {
      const blob = decodeBlob(body.portrait, { label: 'portrait', maxBytes: 30 * MIB, families: ['image'], maxSide: MAX_PICTURE_SIDE });
      spec.portrait = storeBlob(inputs, 'portrait', blob);
      if (!profile) spec.source = 'portrait';
    }
    if (body.background_image !== undefined && body.background_image !== null) {
      const blob = decodeBlob(body.background_image, { label: 'background_image', maxBytes: 30 * MIB, families: ['image'], maxSide: MAX_PICTURE_SIDE });
      spec.background_image = storeBlob(inputs, 'background', blob);
      spec.background = 'replace';
    }
    if (profile) {
      const prepare = this.ensurePrepared(rc, principal, profile);
      meta.prepare_job = prepare.id;
      if (settings.use_trained && settings.engine === 'lipsync' && profile.active_training) {
        const trained = this.jobs.get(profile.active_training);
        const weights = trained && trained.state === 'succeeded' ? this.jobs.file(trained, 'lipsync.safetensors') : null;
        if (weights) {
          spec.lipsync_weights = { path: weights };
          meta.trained_with = trained!.id;
        }
      }
    }
    meta.speech_job = speechJob;
    meta.name = (typeof body.name === 'string' && body.name.trim()) || `${profile?.name ?? 'Avatar'}: ${excerpt ? excerpt.slice(0, 40) : 'video'}`;
    const publicParams: Record<string, unknown> = {
      ...settings, profile_id: profile?.id ?? null, profile_name: profile?.name ?? null, script: excerpt || null,
      voice: typeof body.voice === 'string' ? body.voice : (profile?.voice ?? null), speech_job: speechJob, trained_with: meta.trained_with ?? null,
    };
    return this.api.gen.avatarStudio(caller, id, AVATAR_VIDEO_MODEL, 'render', spec, publicParams, meta);
  }

  // ---- translated videos (avatar-translate.ts) ------------------------------------------------------------

  /**
   * The job of a translated video: `relipsync` lip-syncs the original video again (its own frames drive, nothing else
   * changes), `rerender` makes the profile's video again with the original's settings. The audio comes from the
   * translate preparer (`audio_parts`).
   */
  translatedVideo(rc: RouteContext, principal: Principal, original: JobRecord, mode: 'relipsync' | 'rerender', name: string, meta: Record<string, unknown>, publicExtra: Record<string, unknown>): JobRecord {
    this.jobs.admit(principal, 'avatar', AVATAR_VIDEO_MODEL, 1);
    const pub = original.params.public;
    const kept: Record<string, unknown> = {};
    for (const [key, value] of Object.entries(pub)) if (key in AVATAR_RENDER_DEFAULTS) kept[key] = value;
    let settings: AvatarRenderSettings = { ...AVATAR_RENDER_DEFAULTS, ...cleanSettings(kept) };
    const id = this.jobs.newId('avatar');
    const spec: Record<string, unknown> = { audio: { pending: true } };
    const jobMeta: Record<string, unknown> = { ...meta, name, favorite: false, parent_id: original.id, profile_id: original.params.meta.profile_id ?? null };
    if (mode === 'relipsync') {
      const result = original.params.result;
      const short = Math.min(Number(result.width) || 1080, Number(result.height) || 1080);
      const resolution = [...AVATAR_RESOLUTIONS].reverse().find((r) => r <= short) ?? 480;
      settings = { ...settings, engine: 'lipsync', framing: 'auto', aspect: 'source', background: 'keep', face_restore: false, upscale: false, resolution, fps: settings.fps };
      Object.assign(spec, renderSpec(settings), { profile_dir: null, driving_video: { path: this.jobs.file(original, 'video.mp4') } });
    } else {
      const profile = this.profile(principal, String(original.params.meta.profile_id));
      Object.assign(spec, renderSpec(settings), { profile_dir: join(this.dir, profile.id) });
      jobMeta.prepare_job = this.ensurePrepared(rc, principal, profile).id;
      if (settings.use_trained && settings.engine === 'lipsync' && profile.active_training) {
        const trained = this.jobs.get(profile.active_training);
        const weights = trained && trained.state === 'succeeded' ? this.jobs.file(trained, 'lipsync.safetensors') : null;
        if (weights) {
          spec.lipsync_weights = { path: weights };
          jobMeta.trained_with = trained!.id;
        }
      }
    }
    const publicParams = { ...settings, profile_id: original.params.meta.profile_id ?? null, profile_name: pub.profile_name ?? null, script: null, voice: (meta.translate as { voice?: string } | undefined)?.voice ?? null, trained_with: jobMeta.trained_with ?? null, ...publicExtra };
    return this.api.gen.avatarStudio(this.api.caller(rc, principal), id, AVATAR_VIDEO_MODEL, 'render', spec, publicParams, jobMeta);
  }

  /** Who a job runs for (a chained step after a restart). */
  callerOf(record: JobRecord): { principal: Principal | null; cls: JobRecord['cls']; incognito: null } {
    let principal: Principal | null = null;
    if (record.keyId) {
      const key = this.api.ctx.keys.get(record.keyId);
      if (key) principal = { kind: 'key', key: this.api.ctx.keys.cap(key) };
    } else if (record.userId) {
      const user = this.api.ctx.users.get(record.userId);
      if (user && !user.disabled) principal = { kind: 'session', user, sessionHash: '', csrf: '', expiresAt: 0 };
    }
    return { principal, cls: record.cls, incognito: null };
  }

  /** Wait for a job's profile preparation, when it has one. */
  async waitPrepare(record: JobRecord): Promise<void> {
    const prepare = record.params.meta.prepare_job;
    if (typeof prepare === 'string' && prepare) await this.waitFor(record, prepare, 'Preparing the footage');
  }

  // ---- preparers ------------------------------------------------------------------------------------------

  private async waitFor(record: JobRecord, id: string, what: string): Promise<JobRecord> {
    const deadline = Date.now() + WAIT_MS;
    for (;;) {
      if (this.jobs.cancelRequested(record.id)) throw new ApiError(409, 'conflict', 'cancelled');
      try {
        const done = await this.jobs.wait(id, 1000);
        if (done.state !== 'succeeded') throw new ApiError(502, 'upstream_error', `${what} failed: ${done.error?.message ?? done.state}`);
        return done;
      } catch (error) {
        if (!(error instanceof ApiError) || error.status !== 504) throw error;
        if (Date.now() > deadline) throw new ApiError(504, 'upstream_error', `${what} took too long`);
        const live = this.jobs.get(id);
        if (live) this.jobs.progress(record.id, 0, live.state === 'running' ? `Waiting for ${what.toLowerCase()} (${Math.round(live.progress * 100)}%)` : `Waiting for ${what.toLowerCase()}`);
      }
    }
  }

  /** `avatar_wait`: a training run waits for its profile's prepare job. */
  async prepareWait(record: JobRecord): Promise<Record<string, unknown>> {
    const prepare = record.params.meta.prepare_job;
    if (typeof prepare === 'string' && prepare) await this.waitFor(record, prepare, 'Preparing the footage');
    return {};
  }

  /** `avatar_render`: a video waits for its prepare job and its speech, then takes the speech file. */
  async prepareRender(record: JobRecord): Promise<Record<string, unknown>> {
    const patch = await this.speechFor(record);
    // A development stand-in (workers/dev/fake_worker.py) runs its own spec: it gets nothing added.
    return this.api.pool.worker(record.model)?.devSpec ? {} : patch;
  }

  private async speechFor(record: JobRecord): Promise<Record<string, unknown>> {
    const prepare = record.params.meta.prepare_job;
    if (typeof prepare === 'string' && prepare) await this.waitFor(record, prepare, 'Preparing the footage');
    const speech = record.params.meta.speech_job;
    if (typeof speech !== 'string' || !speech) {
      const file = record.params.meta.audio_file;
      if (typeof file === 'string' && file) return { audio: { path: file } };
      throw new ApiError(422, 'invalid_request', 'The video has no speech');
    }
    const done = await this.waitFor(record, speech, 'The speech');
    const name = done.outputs.find((file) => /\.(wav|mp3|flac|ogg|opus|aac|m4a|mp4)$/i.test(file));
    const file = name ? this.jobs.file(done, name) : null;
    if (!file) throw new ApiError(502, 'upstream_error', 'The speech job has no audio file');
    this.jobs.progress(record.id, 0, 'Speech ready');
    return { audio: { path: file } };
  }
}

const param = (rc: RouteContext, name: string): string => (rc.req.params as Record<string, string | undefined>)[name] ?? '';

/** Routes under `/v1/avatars/profiles` and `/v1/avatars/videos` (scope `avatar`). */
export function avatarStudioRoutes(api: Api, studio: AvatarStudio): RouteDef[] {
  const routes: RouteDef[] = [];
  const body = (rc: RouteContext): Record<string, unknown> => (isRecord(rc.req.body) ? rc.req.body : {});
  const add = (method: RouteDef['method'], path: string, handler: (rc: RouteContext, principal: Principal) => unknown, options: { bodyLimit?: number; generation?: boolean; streamBody?: boolean } = {}): void => {
    routes.push({ method, path, profiles: API_PROFILES, auth: { scope: 'avatar' }, bodyLimit: options.bodyLimit, generation: options.generation, ...(options.streamBody ? { streamBody: true } : {}), handler: (rc) => handler(rc, rc.principal as Principal) });
  };
  const videoJob = (rc: RouteContext, who: Principal): JobRecord => {
    const record = api.job(who, param(rc, 'id'), ['avatar'], 'Unknown avatar video');
    if (record.params.meta.logical_op !== 'render') throw new ApiError(404, 'not_found', 'Unknown avatar video');
    return record;
  };
  add('GET', '/v1/avatars/profiles', (_rc, who) => ({ profiles: studio.list(who) }));
  add('POST', '/v1/avatars/profiles', (rc, who) => {
    refuseInIncognito(rc, 'An avatar profile');
    void rc.reply.code(201);
    return studio.view(who, studio.create(who, body(rc)));
  });
  add('GET', '/v1/avatars/profiles/:id', (rc, who) => studio.view(who, studio.profile(who, param(rc, 'id'))));
  add('PATCH', '/v1/avatars/profiles/:id', (rc, who) => studio.view(who, studio.update(who, param(rc, 'id'), body(rc))));
  add('DELETE', '/v1/avatars/profiles/:id', async (rc, who) => {
    await studio.remove(who, param(rc, 'id'));
    return { deleted: true };
  });
  add('POST', '/v1/avatars/profiles/:id/clips', async (rc, who) => {
    const clip = await studio.addClip(rc, who);
    void rc.reply.code(201);
    return clip;
  }, { bodyLimit: AVATAR_VIDEO_LIMITS.upload_mb * MIB, streamBody: true });
  add('DELETE', '/v1/avatars/profiles/:id/clips/:clip', async (rc, who) => {
    await studio.removeClip(who, param(rc, 'id'), param(rc, 'clip'));
    return { deleted: true };
  });
  add('GET', '/v1/avatars/profiles/:id/clips/:clip/file', (rc, who) => studio.clipFile(rc, who));
  add('POST', '/v1/avatars/profiles/:id/prepare', (rc, who) => {
    const profile = studio.profile(who, param(rc, 'id'));
    const job = studio.ensurePrepared(rc, who, profile, body(rc).force === true);
    void rc.reply.code(202);
    return { job_id: job.id, profile: studio.view(who, studio.profile(who, profile.id)) };
  });
  add('POST', '/v1/avatars/profiles/:id/train', (rc, who) => api.created(rc, null, [studio.train(rc, who)]), { generation: true });
  add('POST', '/v1/avatars/profiles/:id/live-look', (rc, who) => studio.liveLook(rc, who));
  add('GET', '/v1/avatars/profiles/:id/poster', (rc, who) => studio.preparedFile(rc, who, 'poster.jpg'));
  add('GET', '/v1/avatars/profiles/:id/idle', (rc, who) => studio.preparedFile(rc, who, 'idle.mp4'));
  add('GET', '/v1/avatars/profiles/:id/portrait', (rc, who) => studio.preparedFile(rc, who, 'portrait.png'));
  add('POST', '/v1/avatars/videos', (rc, who) => api.created(rc, null, [studio.createVideo(rc, who)]), { bodyLimit: 260 * MIB, generation: true });
  add('GET', '/v1/avatars/videos', (rc, who) => {
    const query = (rc.req.query ?? {}) as Record<string, string | undefined>;
    const limit = Math.max(1, Math.min(200, Number(query.limit ?? 50) || 50));
    const offset = Math.max(0, Number(query.offset ?? 0) || 0);
    const view = ownerViewOf(rc, who);
    const listed = api.jobs.list({ principal: who, kinds: ['avatar'], owner: view.owner, limit: 1000, offset: 0 });
    const videos = listed.jobs.filter((job) => job.params.meta.logical_op === 'render' && (!query.profile || job.params.meta.profile_id === query.profile));
    return { total: videos.length, videos: videos.slice(offset, offset + limit).map((job) => api.view(job)), ...view };
  });
  add('GET', '/v1/avatars/videos/:id', (rc, who) => api.view(videoJob(rc, who)));
  add('GET', '/v1/avatars/videos/:id/video', (rc, who) => {
    const record = videoJob(rc, who);
    const file = api.jobs.file(record, 'video.mp4');
    if (!file) throw new ApiError(404, 'not_found', 'This video is not ready yet');
    const download = ((rc.req.query ?? {}) as Record<string, string | undefined>).download;
    const stem = String(record.params.meta.name ?? 'avatar-video').replace(/[^\w .-]+/g, '').trim().slice(0, 60) || 'avatar-video';
    sendFile(rc, file, { mime: 'video/mp4', filename: `${stem}.mp4`, inline: !(download === '1' || download === 'true') });
  });
  add('GET', '/v1/avatars/videos/:id/poster', (rc, who) => {
    const file = api.jobs.file(videoJob(rc, who), 'poster.jpg');
    if (!file) throw new ApiError(404, 'not_found', 'No poster');
    sendFile(rc, file, { mime: 'image/jpeg', cacheControl: 'private, max-age=3600' });
  });
  return routes;
}
