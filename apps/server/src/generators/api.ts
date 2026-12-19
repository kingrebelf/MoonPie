import { createHash } from 'node:crypto';
import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { ASCII_COLUMNS, ASCII_CONTRAST, ASCII_PALETTES, asciiSize, FACE_PRESETS_3D, TEXTURE_SIZES_3D, VOICE_ENGINES, type JobKind, type JobState, type Scope } from '@moonpie/shared';
import { principalActor, principalAllows, type Principal } from '../auth/principal.js';
import { ownerViewOf } from './owner-view.js';
import type { AppContext } from '../context.js';
import { ApiError, toApiError } from '../http/errors.js';
import { modelLoadingError, typicalLoadSeconds } from '../http/model-loading.js';
import type { RouteContext } from '../http/registry.js';
import type { PoolScheduler } from '../pool/scheduler.js';
import { errorMessage, isRecord, nowS, sleep } from '../util/misc.js';
import { randomId } from '../util/crypto.js';
import { clipName, clipRecord, clipSpec, parseClipRequest } from './audio-clip.js';
import type { AvatarService } from './avatar.js';
import { minAlpha } from './media.js';
import { sseEvent } from '../util/sse.js';
import { mimeFor, safeStem, sendFile, type GeneratorsConfig } from './files.js';
import { TERMINAL, type JobRecord, type JobService } from './jobs.js';
import { ENGINES_3D, IMAGE_ENGINES, KOKORO_FALLBACK, OPENAI_VOICES, PARAMS_3D, SOUND_ENGINES, UPSCALE_MODEL, VIDEO_FPS, VIDEO_QUALITY, VIDEO_SIZES, voiceSwapOptions, type Caller, type Generators, type VoiceSwapOptions, type VoiceSwapVoice } from './kinds.js';
import { lyricsMessages, parseLyrics, type LyricsAsk } from './music.js';
import { sniff } from './uploads.js';
import { EXPORT_FORMATS_3D, callerBuildOptions, callerSegmentOptions, listedExportFormats } from './build-options.js';
import { musicVoiceFromUpload } from './music-voice-upload.js';
import { catalog, engineModel, type ResolvedVoice, type VoiceLibrary } from './voices.js';
import type { TranslateService } from './translate.js';
import { singerHints, type VoiceProfiles } from './voice-profiles.js';
import { MusicMixer } from './music-mix.js';
import type { SpeechPro } from './speech-pro.js';
import type { MusicCovers } from './covers.js';

export type Studio = 'images' | '3d' | 'sound' | 'video';
export const KIND_SCOPE: Record<JobKind, Scope> = { image: 'images', cutout: 'images', '3d': '3d', sound: 'sound', music: 'sound', video: 'video', avatar: 'avatar', voice: 'voice', train: 'training', render: 'render' };
export const STUDIO_KINDS: Record<Studio, JobKind[]> = { images: ['image', 'cutout'], '3d': ['3d'], sound: ['sound'], video: ['video'] };
export const STUDIO_SCOPE: Record<Studio, Scope> = { images: 'images', '3d': '3d', sound: 'sound', video: 'video' };
const GENERATOR_SCOPES: Scope[] = ['images', '3d', 'sound', 'video', 'avatar', 'voice', 'render'];
const FORMATS_3D: readonly string[] = EXPORT_FORMATS_3D;
/**
 * Face counts a PBR bake is made at: the workbench presets, the legacy Studio's 100k, and 500k for "Full" (the legacy
 * default when no target is sent).
 */
export const PBR_BAKE_FACES: readonly number[] = [...new Set([...FACE_PRESETS_3D.map((preset) => preset.faces ?? 500_000), 100_000, 500_000])].sort((a, b) => a - b);
/** PBR bakes one key may have queued or running at once. */
export const PBR_BAKES_PER_KEY = 2;

const q = (rc: RouteContext, name: string): string | undefined => {
  const value = (rc.req.query as Record<string, string | string[] | undefined>)[name];
  return Array.isArray(value) ? value[0] : value;
};
const p = (rc: RouteContext, name: string): string => (rc.req.params as Record<string, string | undefined>)[name] ?? '';
const flag = (value: string | undefined, fallback: boolean): boolean => (value === undefined ? fallback : ['1', 'true', 'yes', 'on'].includes(value.toLowerCase()));
const clampInt = (value: string | undefined, fallback: number, min: number, max: number): number => {
  const parsed = Number(value);
  return value === undefined || !Number.isFinite(parsed) ? fallback : Math.max(min, Math.min(max, Math.trunc(parsed)));
};
const round = (value: number, digits = 2): number => Math.round(value * 10 ** digits) / 10 ** digits;
const body = (rc: RouteContext): Record<string, unknown> => (isRecord(rc.req.body) ? rc.req.body : {});

/**
 * Every generator operation, once. `flavor` picks the answer shapes: the unified Moon-Pie job objects, or the exact
 * objects of one legacy service (apps/server/test/generators/CONFORMANCE.md) for its `studio:<kind>` listener.
 */
export class Api {
  constructor(
    readonly ctx: AppContext,
    readonly pool: PoolScheduler,
    readonly jobs: JobService,
    readonly gen: Generators,
    readonly config: () => GeneratorsConfig,
  ) {}

  // ---- auth -----------------------------------------------------------------------------------------------

  caller(rc: RouteContext, principal: Principal): Caller {
    return { principal, cls: this.jobs.classFor(principal, rc.req.headers['x-moonpie-priority']), incognito: rc.incognito ?? null };
  }

  /** A job the caller may see, of one of `kinds` and of a kind the caller's scopes cover. */
  job(principal: Principal, id: string, kinds?: JobKind[], message = 'Unknown job id'): JobRecord {
    const record = this.jobs.require(principal, id, kinds, message);
    if (!principalAllows(principal, KIND_SCOPE[record.kind])) throw new ApiError(404, 'not_found', message);
    return record;
  }

  private kindsFor(principal: Principal, wanted?: JobKind[]): JobKind[] {
    return (wanted ?? (Object.keys(KIND_SCOPE) as JobKind[])).filter((kind) => principalAllows(principal, KIND_SCOPE[kind]));
  }

  // ---- job objects ----------------------------------------------------------------------------------------

  private urls(record: JobRecord): Record<string, string> {
    const base = `/v1/jobs/${record.id}`;
    const out: Record<string, string> = { status_url: base, events_url: `${base}/events` };
    if (record.state !== 'succeeded') return out;
    out.result_url = `${base}/result`;
    if (record.kind === '3d' && record.params.meta.hidden !== true) Object.assign(out, { glb_url: `${base}/glb`, geometry_url: `${base}/geometry` });
    if (record.kind === 'sound' || record.kind === 'music') Object.assign(out, { audio_url: `${base}/audio`, peaks_url: `${base}/peaks` });
    if (record.kind === 'video') Object.assign(out, { video_url: `${base}/video`, poster_url: `${base}/poster`, last_frame_url: `${base}/last-frame` });
    if (record.kind === 'avatar' && record.params.meta.logical_op === 'render') Object.assign(out, { video_url: `/v1/avatars/videos/${record.id}/video`, poster_url: `/v1/avatars/videos/${record.id}/poster` });
    // One thumbnail address for every kind that can have one (`GET /v1/jobs/{id}/thumb` serves them all). Images keep
    // the address they always had; both work.
    if (this.hasThumb(record)) out.thumb_url = record.kind === 'image' || record.kind === 'cutout' ? `/v1/images/${record.id}/thumb` : `${base}/thumb`;
    return out;
  }

  /**
   * Whether a small picture of the result can be fetched now: an image or cutout (a 512 px JPEG, made on demand), a 3D
   * asset whose render was saved (`PUT …/thumb`, or written by the worker), a video with its poster frame, a sound
   * (its waveform, drawn from the peaks). Utility jobs (exports, conversions) and the other kinds have none.
   */
  hasThumb(record: JobRecord): boolean {
    if (record.state !== 'succeeded' || record.params.meta.hidden === true) return false;
    switch (record.kind) {
      case 'image':
      case 'cutout':
        return record.outputs.length > 0;
      case '3d':
        return this.gen.has(record, 'thumb.jpg');
      case 'video':
        return this.gen.has(record, 'poster.jpg');
      case 'avatar':
        return record.params.meta.logical_op === 'render' && this.gen.has(record, 'poster.jpg');
      case 'sound':
      case 'music':
        return this.gen.has(record, 'audio.wav');
      default:
        return false;
    }
  }

  /** The unified job object. */
  view(record: JobRecord): Record<string, unknown> {
    const cover = record.kind === 'music' && this.covers ? this.covers.view(record) : null;
    return { ...this.jobs.view(record), has_thumb: this.hasThumb(record), ...this.urls(record), ...(cover ? { cover } : {}) };
  }

  /**
   * The status word and stage text of the legacy service that owned this kind. Status words are the legacy four
   * (`queued`, `running`, `succeeded`, `failed`): a cancelled job is `failed` with stage `cancelled` and error
   * `Cancelled`, exactly as `video_api.cancel_job` left it, because the legacy pages and clients poll "until
   * succeeded or failed". (The unified job object says `cancelled`.)
   */
  private legacyState(record: JobRecord): { status: string; stage: string } {
    const video = record.kind === 'video';
    switch (record.state) {
      case 'queued': {
        if (!video) return { status: 'queued', stage: 'Waiting for a GPU to become available' };
        // The legacy pool refused a video worker without enough host RAM with this sentence (as the job's error);
        // here the job waits for the RAM instead and says why.
        const ram = /host RAM: only (\d+) MiB available; \S+ needs (\d+) MiB/.exec(this.pool.waitingReason(record.model) ?? '');
        if (ram) return { status: 'queued', stage: `Host RAM: only ${ram[1]} MiB available; the video worker needs ${ram[2]} MiB` };
        const position = this.jobs.queuePosition(record.id);
        return { status: 'queued', stage: position ? `Waiting for a GPU · position ${position}` : 'Waiting for a GPU' };
      }
      case 'loading': {
        if (!video) return { status: 'queued', stage: 'Waiting for a GPU to become available' };
        const gpus = this.pool.loadingReplica(record.model)?.gpus ?? [];
        const where = gpus.length > 1 ? `GPUs ${gpus.join(' + ')}` : `GPU ${gpus[0] ?? '?'}`;
        return { status: 'queued', stage: `Loading the video model on ${where} (first job after idle: ~1-2 min)` };
      }
      case 'running': {
        const message = record.message ?? '';
        // Before the worker's first stage the job row says where it starts.
        if (/^Starting/.test(message)) return { status: 'running', stage: video ? 'Starting' : record.kind === '3d' ? message.replace(/ \+ \d+$/, '') : 'generating' };
        return { status: 'running', stage: message || 'generating' };
      }
      case 'succeeded':
        return { status: 'succeeded', stage: 'complete' };
      case 'cancelled':
        return { status: 'failed', stage: 'cancelled' };
      default:
        return { status: 'failed', stage: 'failed' };
    }
  }

  private elapsed(record: JobRecord): number | null {
    if (typeof record.params.result.elapsed_seconds === 'number') return record.params.result.elapsed_seconds;
    return record.startedAt !== null && record.finishedAt !== null ? round(record.finishedAt - record.startedAt) : null;
  }

  /** The job object of the legacy service that owned this kind (spec Parts 1 and 2). */
  legacy(record: JobRecord): Record<string, unknown> {
    const pub = record.params.public;
    const meta = record.params.meta;
    const result = record.params.result;
    const { status, stage } = this.legacyState(record);
    const done = record.state === 'succeeded';
    const error = record.state === 'cancelled' ? 'Cancelled' : record.error ? record.error.message : null;
    const common = { id: record.id, status, stage, progress: round(record.progress, 4), created_at: record.createdAt };
    const timing = { assigned_gpu: record.gpu, started_at: record.startedAt, finished_at: record.finishedAt, elapsed_seconds: this.elapsed(record) };
    if (record.kind === 'image' || record.kind === 'cutout') {
      return {
        ...common,
        model: this.pool.worker(record.kind === 'image' ? record.model : 'image')?.manifest.model_id ?? (record.model === 'image-zimage' ? 'Tongyi-MAI/Z-Image-Turbo' : 'black-forest-labs/FLUX.2-klein-4B'),
        engine: record.model === UPSCALE_MODEL ? 'upscale' : (pub.engine ?? 'klein'),
        ...(record.model === UPSCALE_MODEL ? { scale: pub.scale ?? null, source_id: pub.source_id ?? null } : {}),
        prompt: pub.prompt ?? null,
        width: result.width ?? pub.width ?? null,
        height: result.height ?? pub.height ?? null,
        seed: pub.seed ?? result.seed ?? null,
        steps: pub.steps ?? null,
        kind: meta.kind ?? 'generate',
        name: meta.name ?? null,
        favorite: meta.favorite === true,
        parent_id: meta.parent_id ?? null,
        references: pub.references ?? 0,
        reference_ids: pub.reference_ids ?? [],
        ...(meta.has_alpha !== undefined || result.has_alpha !== undefined ? { has_alpha: (result.has_alpha ?? meta.has_alpha) === true } : {}),
        ...timing,
        peak_allocated_gib: result.peak_allocated_gib ?? null,
        error: error?.slice(0, 1000) ?? null,
        ...(done ? { result_url: `/v1/jobs/${record.id}/result`, thumb_url: `/v1/images/${record.id}/thumb` } : {}),
      };
    }
    if (record.kind === '3d') {
      return {
        ...common,
        engine: pub.engine ?? 'trellis2',
        seed: pub.seed ?? null,
        mode: pub.mode ?? 'stochastic',
        params: pub.params ?? {},
        gaussian: pub.gaussian === true,
        resolution: result.resolution ?? pub.resolution ?? null,
        smooth_shading: pub.smooth_shading === true,
        name: meta.name ?? null,
        inputs: pub.inputs ?? 1,
        preparation: result.preparation ?? meta.preparation ?? [],
        assigned_gpu: record.gpu,
        faces: result.faces ?? null,
        peak_allocated_gib: result.peak_allocated_gib ?? null,
        elapsed_seconds: this.elapsed(record),
        finished_at: record.finishedAt,
        error,
        ...(meta.legacy === true ? { legacy: true } : {}),
        ...(done ? { glb_url: `/v1/jobs/${record.id}/glb`, geometry_url: `/v1/jobs/${record.id}/geometry`, has_parts: Array.isArray(meta.parts) || this.gen.has(record, 'parts.npz'), has_thumb: this.gen.has(record, 'thumb.jpg'), has_gaussian: this.gen.has(record, 'gaussian.ply') } : {}),
      };
    }
    if (record.kind === 'sound') {
      const clip = isRecord(meta.clip) ? { clip_of: meta.parent_id, clip: meta.clip } : {};
      return {
        ...common,
        ...(done ? { stage: undefined, progress: undefined } : {}),
        prompt: pub.prompt ?? null,
        engine: pub.engine ?? 'moss',
        seconds: result.duration !== undefined && isRecord(meta.clip) ? result.duration : (pub.seconds ?? null),
        seed: pub.seed ?? result.seed ?? null,
        steps: pub.steps ?? null,
        cfg_scale: pub.cfg_scale ?? null,
        negative_prompt: pub.negative_prompt ?? '',
        normalize: pub.normalize ?? true,
        name: meta.name ?? null,
        window_seconds: pub.window_seconds ?? null,
        ...timing,
        sample_rate: result.sample_rate ?? null,
        duration: result.duration ?? null,
        ...(result.channels !== undefined ? { channels: result.channels } : {}),
        error: error?.slice(0, 400) ?? null,
        ...clip,
        ...(done ? { audio_url: `/v1/jobs/${record.id}/audio` } : {}),
      };
    }
    // video
    const inputs = Array.isArray(pub.inputs) ? (pub.inputs as { kind: string; frame?: number; name: string }[]) : [];
    return {
      ...common,
      prompt: pub.prompt ?? null,
      negative_prompt: pub.negative_prompt ?? '',
      mode: pub.mode ?? 'text',
      width: pub.width ?? null,
      height: pub.height ?? null,
      aspect: pub.aspect ?? null,
      resolution: pub.resolution ?? null,
      num_frames: pub.num_frames ?? null,
      fps: VIDEO_FPS,
      seconds: pub.seconds ?? null,
      quality: pub.quality ?? null,
      steps: pub.steps ?? null,
      guidance: pub.guidance ?? null,
      conditioning_scale: pub.conditioning_scale ?? null,
      seed: pub.seed ?? result.seed ?? null,
      name: meta.name ?? null,
      model: 'Wan 2.2 VACE-Fun A14B',
      assigned_gpu: record.gpu,
      started_at: record.startedAt,
      frames: result.frames ?? null,
      duration: result.duration ?? null,
      elapsed_seconds: this.elapsed(record),
      peak_vram_mib: result.peak_vram_mib ?? null,
      finished_at: record.finishedAt,
      total_seconds: record.finishedAt !== null ? round(record.finishedAt - record.createdAt) : null,
      error,
      inputs: inputs.map((input) => ({ kind: input.kind, ...(input.frame !== undefined ? { frame: input.frame } : {}), url: `/v1/jobs/${record.id}/inputs/${input.name}` })),
      ...(done ? { video_url: `/v1/jobs/${record.id}/video`, poster_url: `/v1/jobs/${record.id}/poster`, last_frame_url: `/v1/jobs/${record.id}/last-frame` } : {}),
    };
  }

  render(studio: Studio | null, record: JobRecord): Record<string, unknown> {
    return studio ? this.legacy(record) : this.view(record);
  }

  /** The 202 answer of a create route. */
  created(rc: RouteContext, studio: Studio | null, records: JobRecord[], extra: Record<string, unknown> = {}): Record<string, unknown> {
    const first = records[0] as JobRecord;
    void rc.reply.code(202);
    void rc.reply.header('Location', `/v1/jobs/${first.id}`);
    const ids = records.map((record) => record.id);
    if (studio) return { id: first.id, ids, status: 'queued', status_url: `/v1/jobs/${first.id}`, ...extra };
    return { ...this.view(first), ids, jobs: records.map((record) => this.view(record)) };
  }

  // ---- shared job routes ----------------------------------------------------------------------------------

  list(rc: RouteContext, principal: Principal, studio: Studio | null, only?: JobKind[]): Record<string, unknown> {
    const kindParam = q(rc, 'kind');
    const state = q(rc, 'state') as JobState | undefined;
    if (state && !['queued', 'loading', 'running', 'succeeded', 'failed', 'cancelled'].includes(state)) throw new ApiError(400, 'invalid_request', 'unknown state');
    const asked = kindParam ? (kindParam.split(',').filter((kind) => kind in KIND_SCOPE) as JobKind[]) : undefined;
    // `only`: the kinds this surface serves at all (a studio page lists its own kind, whatever the key could see elsewhere).
    const wanted = studio ? STUDIO_KINDS[studio] : only ? (asked ? asked.filter((kind) => only.includes(kind)) : only) : asked;
    const kinds = this.kindsFor(principal, wanted);
    const view = ownerViewOf(rc, principal);
    // The legacy studio services answer exactly as they did (test/generators/CONFORMANCE.md): no extra fields.
    const info = studio ? {} : view;
    if (kinds.length === 0) return { total: 0, jobs: [], ...info };
    const page = this.jobs.list({
      principal,
      kinds,
      owner: view.owner,
      state,
      q: q(rc, 'q') || undefined,
      favorites: !studio && flag(q(rc, 'favorites'), false),
      includeHidden: !studio && flag(q(rc, 'include_derived'), false),
      limit: clampInt(q(rc, 'limit'), studio === '3d' ? 40 : 60, 1, 200),
      offset: clampInt(q(rc, 'offset'), 0, 0, 1_000_000_000),
      // An incognito caller lists the jobs of its incognito session, never the library.
      incognito: rc.incognito ?? null,
    });
    return { total: page.total, jobs: page.jobs.map((record) => this.render(studio, record)), ...info };
  }

  patch(rc: RouteContext, principal: Principal, studio: Studio | null, kinds?: JobKind[]): Record<string, unknown> {
    const record = this.job(principal, p(rc, 'id'), kinds, studio === 'images' ? 'Unknown image id' : 'Unknown job id');
    const input = body(rc);
    const patch: Record<string, unknown> = {};
    // The legacy rename routes of the 3D, sound and video services took `{"name": "<= 80 characters"}`, required.
    const rename = studio !== null && studio !== 'images';
    if (rename && typeof input.name !== 'string') throw new ApiError(422, 'invalid_request', 'name is required: a string of at most 80 characters');
    if (rename && record.params.meta.legacy === true) throw new ApiError(409, 'conflict', 'This asset has no Studio record to rename');
    if ('name' in input) {
      if (input.name !== null && (typeof input.name !== 'string' || input.name.length > 80)) throw new ApiError(422, 'invalid_request', 'name must be a string of at most 80 characters');
      // Legacy: a null name leaves it alone; an empty one clears it.
      if (typeof input.name === 'string') patch.name = input.name.trim() || null;
      else if (!studio) patch.name = null;
    }
    if ('favorite' in input && !rename) {
      if (input.favorite !== null && typeof input.favorite !== 'boolean') throw new ApiError(422, 'invalid_request', 'favorite must be true or false');
      if (typeof input.favorite === 'boolean') patch.favorite = input.favorite;
    }
    return this.render(studio, this.jobs.patchMeta(record, patch));
  }

  async cancel(rc: RouteContext, principal: Principal, studio: Studio | null, kinds?: JobKind[]): Promise<Record<string, unknown>> {
    const record = this.job(principal, p(rc, 'id'), kinds);
    return this.render(studio, await this.jobs.cancel(record.id));
  }

  remove(rc: RouteContext, principal: Principal, kinds?: JobKind[], busyMessage?: string): Record<string, unknown> {
    const record = this.job(principal, p(rc, 'id'), kinds);
    if (this.jobs.isActive(record.id)) throw new ApiError(409, 'conflict', busyMessage ?? 'Wait for the job to finish (or cancel it) before deleting it');
    this.jobs.remove(record);
    return { deleted: record.id };
  }

  /** `GET /v1/jobs/{id}/events`: server-sent `state`, `progress` and `done` events (`JobEvent`). */
  events(rc: RouteContext, principal: Principal, kinds?: JobKind[]): void {
    const record = this.job(principal, p(rc, 'id'), kinds);
    rc.reply.hijack();
    const res = rc.reply.raw;
    res.writeHead(200, { 'Content-Type': 'text/event-stream', 'Cache-Control': 'no-cache, no-transform', 'X-Accel-Buffering': 'no', Connection: 'keep-alive' });
    res.write(sseEvent({ type: 'state', state: record.state, time: nowS() }, 'state'));
    res.write(sseEvent({ type: 'progress', progress: record.progress, message: record.message ?? undefined, time: nowS() }, 'progress'));
    if (TERMINAL.includes(record.state)) {
      res.end(sseEvent({ type: 'done', job: this.view(record) }, 'done'));
      return;
    }
    const beat = setInterval(() => res.write(': keep-alive\n\n'), 15_000);
    const unsubscribe = this.jobs.subscribe(record.id, (event) => {
      if (event.type === 'done') {
        res.end(sseEvent({ type: 'done', job: this.view(this.jobs.get(record.id) ?? record) }, 'done'));
        cleanup();
      } else res.write(sseEvent(event, event.type));
    });
    const cleanup = (): void => {
      clearInterval(beat);
      unsubscribe();
    };
    res.on('close', cleanup);
  }

  /** Serve one output file of a finished job. */
  private output(rc: RouteContext, record: JobRecord, names: string[], notReady: string, options: Parameters<typeof sendFile>[2] = {}, missing?: string): void {
    if (record.state !== 'succeeded') throw new ApiError(record.state === 'failed' || record.state === 'cancelled' ? 404 : 409, record.state === 'failed' || record.state === 'cancelled' ? 'not_found' : 'conflict', notReady);
    for (const name of names) {
      const file = this.jobs.file(record, name);
      if (file) return sendFile(rc, file, { mime: mimeFor(name), ...options });
    }
    throw new ApiError(404, 'not_found', missing ?? notReady);
  }

  /** Names of the primary output per kind, most specific first; a development stand-in may only have its own file. */
  private primary(record: JobRecord): string[] {
    const fixed: Record<JobKind, string[]> = { image: ['image.png'], cutout: ['image.png'], '3d': ['mesh.npz'], sound: ['audio.wav'], music: ['audio.wav'], video: ['video.mp4'], avatar: ['speak.mp4'], voice: [], train: [], render: ['video.mp4', 'image.png', 'image.jpg', 'image.exr', 'frames.zip'] };
    return [...fixed[record.kind], ...record.outputs];
  }

  result(rc: RouteContext, principal: Principal, kinds?: JobKind[]): void {
    const record = this.job(principal, p(rc, 'id'), kinds);
    const stem = safeStem(record.params.meta.name, `${record.kind}-${record.id.slice(4, 12)}`);
    const names = this.primary(record);
    const first = names.find((name) => this.jobs.file(record, name));
    this.output(rc, record, names, 'Result is not ready', first ? { filename: record.kind === 'image' || record.kind === 'cutout' ? `${record.id}.png` : `${stem}${first.includes('.') ? first.slice(first.lastIndexOf('.')) : ''}`, inline: true } : {});
  }

  namedFile(rc: RouteContext, principal: Principal, kinds?: JobKind[]): void {
    const record = this.job(principal, p(rc, 'id'), kinds);
    const name = (rc.req.params as Record<string, string>)['*'] ?? '';
    if (!record.outputs.includes(name)) throw new ApiError(404, 'not_found', 'this job has no such output');
    this.output(rc, record, [name], 'Result is not ready', { filename: name.split('/').pop(), inline: true });
  }

  /** Run a derived (CPU) job and wait for it; throws what it failed with. */
  private async derive(caller: Caller, parent: JobRecord, model: string, op: string, spec: Record<string, unknown>, options: Parameters<Generators['utility']>[5], timeoutMs: number): Promise<JobRecord> {
    const job = await this.jobs.wait(this.gen.utility(caller, parent, model, op, spec, options).id, timeoutMs);
    if (job.state !== 'succeeded') {
      const status = typeof job.params.result.http_status === 'number' ? job.params.result.http_status : job.error?.code === 'invalid_spec' ? 422 : job.error?.code === 'model_unavailable' ? 503 : 500;
      throw new ApiError(status, status === 404 ? 'not_found' : status >= 500 ? 'upstream_error' : 'invalid_request', job.error?.message ?? 'the operation failed');
    }
    return job;
  }

  private outputPath(record: JobRecord, preferred: string[]): string {
    for (const name of [...preferred, ...record.outputs]) {
      const file = this.jobs.file(record, name);
      if (file) return file;
    }
    throw new ApiError(500, 'upstream_error', 'the worker reported success but wrote no file');
  }

  // ---- images ---------------------------------------------------------------------------------------------

  private image(principal: Principal, id: string, message = 'Unknown image id'): JobRecord {
    return this.job(principal, id, ['image', 'cutout'], message);
  }

  private imageFile(record: JobRecord): string {
    const file = this.jobs.file(record, 'image.png') ?? (record.state === 'succeeded' && record.outputs[0] ? this.jobs.file(record, record.outputs[0]) : null);
    if (!file) throw new ApiError(404, 'not_found', 'Result is not ready');
    return file;
  }

  imageLibrary(rc: RouteContext, principal: Principal, studio: Studio | null): Record<string, unknown> {
    const kind = q(rc, 'kind') || undefined;
    const view = ownerViewOf(rc, principal);
    const info = studio ? {} : view;
    const page = this.jobs.list({
      principal,
      owner: view.owner,
      kinds: this.kindsFor(principal, ['image', 'cutout']),
      q: q(rc, 'q') || undefined,
      favorites: flag(q(rc, 'favorites'), false),
      metaKind: kind,
      limit: clampInt(q(rc, 'limit'), 60, 1, 200),
      offset: clampInt(q(rc, 'offset'), 0, 0, 1_000_000_000),
      incognito: rc.incognito ?? null,
    });
    return { total: page.total, images: page.jobs.map((record) => this.render(studio, record)), ...info };
  }

  /** Legacy `_delete_images`: ids are deduplicated; unknown ids are `already_deleted`; active ones refuse the batch. */
  private deleteImages(principal: Principal, ids: unknown[]): { deleted: string[]; already_deleted: string[] } {
    if (ids.some((id) => typeof id !== 'string' || !/^[a-z0-9]{3}_[A-Za-z0-9]{8,40}$/.test(id))) throw new ApiError(422, 'invalid_request', 'Image ids must be job ids');
    const unique = [...new Set(ids as string[])];
    const records = unique.map((id) => {
      const record = this.jobs.get(id);
      return { id, record: record && this.jobs.visible(principal, record) && (record.kind === 'image' || record.kind === 'cutout') && record.params.meta.hidden !== true ? record : null };
    });
    const active = records.filter((entry) => entry.record && this.jobs.isActive(entry.record.id));
    if (active.length) throw new ApiError(409, 'conflict', `Wait for ${active.length} selected image(s) to finish before deleting`);
    const deleted: string[] = [];
    const already: string[] = [];
    for (const entry of records) {
      if (entry.record) {
        this.jobs.remove(entry.record);
        deleted.push(entry.id);
      } else already.push(entry.id);
    }
    return { deleted, already_deleted: already };
  }

  imagesDelete(rc: RouteContext, principal: Principal): Record<string, unknown> {
    const ids = body(rc).ids;
    if (!Array.isArray(ids) || ids.length < 1 || ids.length > 200) throw new ApiError(422, 'invalid_request', 'ids must be a list of 1 to 200 image ids');
    return this.deleteImages(principal, ids);
  }

  imageDelete(rc: RouteContext, principal: Principal): Record<string, unknown> {
    const id = p(rc, 'id');
    const result = this.deleteImages(principal, [id]);
    return { deleted: id, already_deleted: result.already_deleted.includes(id) };
  }

  async imageThumb(rc: RouteContext, principal: Principal): Promise<void> {
    const record = this.image(principal, p(rc, 'id'));
    const source = this.imageFile(record);
    const thumb = await this.derive(this.caller(rc, principal), record, 'image', 'thumb', { source: { path: source } }, { cacheKey: 'thumb', kind: 'image' }, 60_000);
    sendFile(rc, this.outputPath(thumb, ['thumb.jpg']), { mime: 'image/jpeg', cacheControl: 'private, max-age=86400' });
  }

  async imageFileRoute(rc: RouteContext, principal: Principal): Promise<void> {
    const format = q(rc, 'format') ?? 'png';
    if (!['png', 'jpg', 'webp'].includes(format)) throw new ApiError(422, 'invalid_request', 'format must be png, jpg or webp');
    const record = this.image(principal, p(rc, 'id'));
    const source = this.imageFile(record);
    const whole = (name: string): number | null => {
      const raw = q(rc, name);
      if (raw === undefined || raw === '') return null;
      if (!/^-?\d+$/.test(raw)) throw new ApiError(422, 'invalid_request', `${name} must be a whole number`);
      return Number(raw);
    };
    const quality = Math.max(40, Math.min(100, whole('quality') ?? 92));
    // Legacy `if width or height`: 0 counts as "not given".
    const width = whole('width') || null;
    const height = whole('height') || null;
    if (width !== null || height !== null) {
      // The missing side follows the picture's proportions; both must end up inside 16..8192.
      const own = { width: Number(record.params.result.width ?? record.params.public.width) || 0, height: Number(record.params.result.height ?? record.params.public.height) || 0 };
      const w = width ?? (own.height ? Math.round((own.width * (height as number)) / own.height) : (height as number));
      const h = height ?? (own.width ? Math.round((own.height * (width as number)) / own.width) : (width as number));
      if (!(w >= 16 && w <= 8192 && h >= 16 && h <= 8192)) throw new ApiError(422, 'invalid_request', 'Size must be between 16 and 8192 pixels');
    }
    const stem = safeStem(q(rc, 'filename'), safeStem(record.params.meta.name, `image-${record.id.slice(4, 12)}`));
    const inline = !flag(q(rc, 'download'), true);
    if (format === 'png' && width === null && height === null) return sendFile(rc, source, { mime: 'image/png', filename: `${stem}.png`, inline });
    const converted = await this.derive(this.caller(rc, principal), record, 'image', 'convert', { source: { path: source }, format, quality, width, height }, { cacheKey: `convert-${format}-${quality}-${width}-${height}`, kind: 'image' }, 60_000);
    sendFile(rc, this.outputPath(converted, [`image.${format}`]), { mime: mimeFor(`x.${format}`), filename: `${stem}.${format}`, inline });
  }

  /** New library image from an existing one: background removal. Waits for it like the legacy route did. */
  async imageCutout(rc: RouteContext, principal: Principal, studio: Studio | null): Promise<Record<string, unknown>> {
    const record = this.image(principal, p(rc, 'id'));
    const cutout = this.gen.cutout(this.caller(rc, principal), { record });
    const done = await this.jobs.wait(cutout.id, 180_000).catch(() => cutout);
    if (done.state === 'failed') throw new ApiError(503, 'upstream_error', `Background removal is unavailable right now: ${done.error?.message ?? 'it failed'}`);
    void rc.reply.code(201);
    return this.render(studio, done);
  }

  async imageDerive(rc: RouteContext, principal: Principal, studio: Studio | null): Promise<Record<string, unknown>> {
    const record = this.image(principal, p(rc, 'id'));
    const source = this.imageFile(record);
    const input = body(rc);
    const rotate = input.rotate ?? 0;
    if (typeof rotate !== 'number' || rotate % 90 !== 0) throw new ApiError(422, 'invalid_request', 'rotate must be a multiple of 90');
    const spec = { source: { path: source }, crop: input.crop ?? null, rotate, flip_x: input.flip_x === true, flip_y: input.flip_y === true, width: input.width ?? null, height: input.height ?? null };
    if (input.name !== undefined && input.name !== null && (typeof input.name !== 'string' || input.name.length > 80)) throw new ApiError(422, 'invalid_request', 'name must be a string of at most 80 characters');
    for (const side of ['width', 'height'] as const) {
      const value = input[side];
      if (value !== undefined && value !== null && (typeof value !== 'number' || !Number.isInteger(value) || value < 16 || value > 8192)) throw new ApiError(422, 'invalid_request', `${side} must be a whole number from 16 to 8192`);
    }
    if (input.crop !== undefined && input.crop !== null && (!Array.isArray(input.crop) || input.crop.length !== 4 || input.crop.some((value) => typeof value !== 'number' || !Number.isInteger(value)))) throw new ApiError(422, 'invalid_request', 'crop must be four whole numbers: x, y, width, height');
    // Legacy: the given name, else "<source name> (edited)" when the source has one.
    const parentName = record.params.meta.name;
    const name = typeof input.name === 'string' && input.name ? input.name : typeof parentName === 'string' && parentName ? `${parentName} (edited)`.slice(0, 80) : null;
    const derived = await this.derive(this.caller(rc, principal), record, 'image', 'derive', spec, { hidden: false, kind: 'image', public: { ...record.params.public }, meta: { name, favorite: false, kind: 'edit-tool' } }, 120_000);
    void rc.reply.code(201);
    return this.render(studio, derived);
  }

  /**
   * `POST /v1/images/{id}/ascii`: a new library image, the picture redrawn as photorealistic ASCII art (the image
   * worker's CPU op `ascii`), with its characters as `ascii.txt`. Waits for it, like derive.
   */
  async imageAscii(rc: RouteContext, principal: Principal, studio: Studio | null): Promise<Record<string, unknown>> {
    const record = this.image(principal, p(rc, 'id'));
    const source = this.imageFile(record);
    const input = body(rc);
    const columns = input.columns ?? ASCII_COLUMNS.default;
    if (typeof columns !== 'number' || !Number.isInteger(columns) || columns < ASCII_COLUMNS.min || columns > ASCII_COLUMNS.max) throw new ApiError(422, 'invalid_request', `columns must be a whole number from ${ASCII_COLUMNS.min} to ${ASCII_COLUMNS.max}`);
    const palette = input.palette ?? 'cyan';
    if (typeof palette !== 'string' || !(ASCII_PALETTES as readonly string[]).includes(palette)) throw new ApiError(422, 'invalid_request', `palette must be one of ${ASCII_PALETTES.join(', ')}`);
    const contrast = input.contrast ?? ASCII_CONTRAST.default;
    if (typeof contrast !== 'number' || !Number.isFinite(contrast) || contrast < ASCII_CONTRAST.min || contrast > ASCII_CONTRAST.max) throw new ApiError(422, 'invalid_request', `contrast must be a number from ${ASCII_CONTRAST.min} to ${ASCII_CONTRAST.max}`);
    if (input.name !== undefined && input.name !== null && (typeof input.name !== 'string' || input.name.length > 80)) throw new ApiError(422, 'invalid_request', 'name must be a string of at most 80 characters');
    const parentName = record.params.meta.name;
    const name = typeof input.name === 'string' && input.name ? input.name : typeof parentName === 'string' && parentName ? `${parentName} (ASCII)`.slice(0, 80) : null;
    const own = { width: Number(record.params.result.width ?? record.params.public.width) || 0, height: Number(record.params.result.height ?? record.params.public.height) || 0 };
    const size = asciiSize(own.width, own.height, columns);
    const pub = record.params.public;
    const publicParams = { ...(typeof pub.prompt === 'string' ? { prompt: pub.prompt } : {}), columns, palette, contrast, source_id: record.id, ...(size ? { width: size.width, height: size.height } : {}) };
    const spec = { source: { path: source }, columns, palette, contrast };
    const made = await this.derive(this.caller(rc, principal), record, 'image', 'ascii', spec, { hidden: false, kind: 'image', public: publicParams, meta: { name, favorite: false, kind: 'ascii' } }, 120_000);
    void rc.reply.code(201);
    return this.render(studio, made);
  }

  /**
   * Legacy `to-3d` (`flux_api.send_to_3d`): cut the object out unless the picture already has transparency (an alpha
   * channel whose lowest value is under 250), then queue it in the 3D Studio, which applies its own input rules.
   * The caller needs the `3d` scope too (the old service looked up a 3D key by its label).
   */
  async imageTo3d(rc: RouteContext, principal: Principal, studio: Studio | null = null): Promise<Record<string, unknown>> {
    const record = this.image(principal, p(rc, 'id'));
    const input = body(rc);
    // `engine` (optional, as on `/v1/assets`): which 3D engine makes the model. Unset keeps the legacy default
    // (TRELLIS.2 at 1536 cascade); a named engine defaults to its own resolution.
    const engine = input.engine === undefined || input.engine === null ? null : String(input.engine);
    if (engine !== null && !Object.hasOwn(ENGINES_3D, engine)) throw new ApiError(422, 'invalid_request', `engine must be one of ${Object.keys(ENGINES_3D).join(', ')}`);
    const resolution = input.resolution === undefined || input.resolution === null
      ? (engine ? ENGINES_3D[engine as keyof typeof ENGINES_3D].default_resolution : '1536_cascade')
      : String(input.resolution);
    if (input.seed !== undefined && input.seed !== null && (typeof input.seed !== 'number' || !Number.isInteger(input.seed) || input.seed < 0)) throw new ApiError(422, 'invalid_request', 'seed must be a whole number, 0 or more');
    if (input.name !== undefined && input.name !== null && (typeof input.name !== 'string' || input.name.length > 80)) throw new ApiError(422, 'invalid_request', 'name must be a string of at most 80 characters');
    if (!principalAllows(principal, '3d')) throw new ApiError(403, 'scope_denied', 'this API key does not have the 3d scope, which making a 3D model needs');
    let source = record;
    let cutoutId: string | null = null;
    const lowest = await minAlpha(this.imageFile(record));
    // (Without ffmpeg the alpha channel cannot be read: what the job said about itself stands in.)
    const hasAlpha = lowest !== null ? lowest < 250 : record.params.meta.has_alpha === true || record.params.result.has_alpha === true;
    if (input.remove_background !== false && !hasAlpha) {
      const cutout = await this.jobs.wait(this.gen.cutout(this.caller(rc, principal), { record }).id, 180_000);
      if (cutout.state !== 'succeeded') throw new ApiError(503, 'upstream_error', `Background removal is unavailable right now: ${cutout.error?.message ?? 'it did not finish'}`);
      source = cutout;
      cutoutId = cutout.id;
    }
    const name = (typeof input.name === 'string' && input.name) || (record.params.meta.name as string | null | undefined) || (String(record.params.public.prompt ?? '') || 'Image').slice(0, 60);
    let jobs: JobRecord[];
    try {
      // The picture is one of this server's own outputs: it is handed over by path, not decoded again.
      jobs = await this.gen.assets(this.caller(rc, principal), { resolution, seed: input.seed ?? 42, name, ...(engine ? { engine } : {}) }, [this.imageFile(source)]);
    } catch (error) {
      const failure = toApiError(error);
      // What the image service answered when the 3D Studio said no, or could not be reached.
      if (failure.status >= 500) throw new ApiError(503, 'upstream_error', `3D Studio is unavailable: ${failure.message}`);
      // The unified route says it plainly, as the client error it is. The legacy route keeps the image service's
      // answer byte for byte: 502 and the 3D service's raw JSON body after the prefix (`flux_api.send_to_3d`).
      if (!studio) throw new ApiError(422, 'image_rejected', `This picture cannot be made into a 3D model: ${failure.message.replace(/^Image 1: /, '')}`);
      throw new ApiError(502, 'upstream_error', `3D Studio refused the image: ${JSON.stringify({ detail: failure.message }).slice(0, 200)}`);
    }
    void rc.reply.code(202);
    return { job_id: (jobs[0] as JobRecord).id, cutout_id: cutoutId, studio_url: this.config().studio_3d_url };
  }

  /** `POST /v1/assets`: the legacy 202 answer says whether a black background was removed from the first picture. */
  async assetsCreate(rc: RouteContext, principal: Principal, studio: Studio | null): Promise<Record<string, unknown>> {
    const made = await this.gen.assets(this.caller(rc, principal), body(rc));
    const preparation = (made[0]?.params.meta.preparation ?? []) as { background_method?: string }[];
    const removed = preparation[0]?.background_method === 'pure_black_border';
    const answer = this.created(rc, studio, made, { background_removed: removed });
    return studio ? answer : { ...answer, background_removed: removed };
  }

  // ---- 3D -------------------------------------------------------------------------------------------------

  private mesh(principal: Principal, id: string): JobRecord {
    const record = this.job(principal, id, ['3d']);
    if (record.params.meta.hidden === true) throw new ApiError(404, 'not_found', 'Unknown job id');
    if (record.state !== 'succeeded' || record.outputs.length === 0) throw new ApiError(409, 'conflict', 'This job has no mesh yet');
    return record;
  }

  engines(): Record<string, unknown> {
    const available = this.pool.hasGenerator('3d') && this.pool.unhealthyReason('3d') === null;
    const reason = available ? null : (this.pool.unhealthyReason('3d') ?? 'the 3D model is not installed on this server');
    const queue = this.pool.queue.demand('3d');
    const state = { available, queued: queue.waiting, reason, eligible_gpus: this.pool.model('3d')?.eligible ?? [] };
    const blender = this.pool.hasGenerator('3d-post');
    return {
      engines: Object.entries(ENGINES_3D).map(([id, spec]) => ({ id, ...spec, params: PARAMS_3D, ...state })),
      formats: listedExportFormats(blender),
    };
  }

  /** BuildOptions (spec Part 1, 4.3) plus where the mesh and its parts live. */
  private buildOptions(record: JobRecord, input: Record<string, unknown>): Record<string, unknown> {
    // The paths are the server's own: a caller's `source_dir`, `parts_dir` or `pbr_glb` is dropped (build-options.ts).
    return { ...callerBuildOptions(input), source_dir: this.jobs.dirOf(record), parts_dir: typeof record.params.meta.parts_dir === 'string' ? record.params.meta.parts_dir : null };
  }

  /**
   * The bake a PBR preview or export needs. Only the sizes the workbench offers are baked: the face count goes up to
   * the next of PBR_BAKE_FACES (10k, 50k, 100k, 200k, or 500k for "Full" and anything above), the texture to the next of
   * 512 / 1024 / 2048 / 4096 within `maxSize`. So one model has at most a handful of bakes, not one per face count.
   */
  bakeRequest(input: Record<string, unknown>, maxSize: number): { faces: number; size: number; key: string } {
    const asked = typeof input.target_faces === 'number' && Number.isFinite(input.target_faces) ? input.target_faces : PBR_BAKE_FACES[PBR_BAKE_FACES.length - 1] as number;
    const faces = PBR_BAKE_FACES.find((bucket) => asked <= bucket) ?? (PBR_BAKE_FACES[PBR_BAKE_FACES.length - 1] as number);
    const wanted = typeof input.texture_size === 'number' && Number.isFinite(input.texture_size) ? input.texture_size : 2048;
    const sizes = TEXTURE_SIZES_3D.filter((size) => size <= maxSize);
    const size = sizes.find((candidate) => wanted <= candidate) ?? (sizes[sizes.length - 1] as number);
    return { faces, size, key: `pbr-${faces}-${size}-1` };
  }

  /**
   * Limits on PBR bakes, which run on a GPU but are hidden jobs: one at a time per model, PBR_BAKES_PER_KEY at a
   * time per key, and each counts against the key's daily quota and the 3D queue limit (`jobs.admit`).
   */
  private admitBake(caller: Caller, record: JobRecord): void {
    const isBake = (job: JobRecord): boolean => job.params.meta.logical_op === 'bake' && job.params.meta.hidden === true;
    if (this.jobs.activeCount((job) => isBake(job) && job.params.meta.parent_id === record.id) > 0) {
      throw new ApiError(429, 'rate_limited', 'A PBR bake of this model is already running; wait for it to finish', { retryAfterS: 10 });
    }
    const principal = caller.principal;
    if (principal?.kind === 'key' && this.jobs.activeCount((job) => isBake(job) && job.keyId === principal.key.id) >= PBR_BAKES_PER_KEY) {
      throw new ApiError(429, 'rate_limited', `At most ${PBR_BAKES_PER_KEY} PBR bakes run at once per key; wait for one to finish`, { retryAfterS: 10 });
    }
    this.jobs.admit(principal, '3d', '3d', 1, 'The 3D queue is full; wait for a job to finish');
  }

  /**
   * The legacy pool's `gpu_allowed_for_job`: a PBR bake has a cost, `faces * (size / 4096)^2`, and the pool's rule for
   * the `bake` op (the 3D worker manifest's `gpu3_pbr_budget`, 125000) keeps a bake over the budget off the GPU that
   * holds other models resident (GPU 3). The job carries the cost; the pool turns it into the constraint.
   */
  bakeCost(faces: number, size: number): number {
    return faces * (size / 4096) ** 2;
  }

  private bake(caller: Caller, record: JobRecord, request: { faces: number; size: number; key: string }): JobRecord {
    const cached = this.jobs.derived(record.id, request.key);
    if (cached) return cached;
    this.admitBake(caller, record);
    return this.gen.utility(caller, record, '3d', 'bake', { source_dir: this.jobs.dirOf(record), target_faces: request.faces, texture_size: request.size, remesh: true, snap: true }, { cacheKey: request.key, lease: true, kind: '3d', meta: { gpu_cost: this.bakeCost(request.faces, request.size) } });
  }

  /** The baked PBR GLB of a job, if that bake is finished. */
  private bakedGlb(record: JobRecord, key: string): string | null {
    const bake = this.jobs.derived(record.id, key);
    return bake?.state === 'succeeded' ? this.outputPath(bake, bake.outputs) : null;
  }

  /**
   * Preparer of PBR exports: bake on the GPU worker (cached per faces and texture size), retrying a bake that ran out
   * of GPU memory up to 3 times, 20 s apart, as the legacy Studio did. Returns the `pbr_glb` for the export op.
   */
  async preparePbr(exportJob: JobRecord): Promise<Record<string, unknown>> {
    const prepare = exportJob.params.meta.prepare as { parent: string; faces: number; size: number };
    const parent = this.jobs.get(prepare.parent);
    if (!parent) throw new ApiError(404, 'not_found', 'the generation this export belongs to was deleted');
    const key = `pbr-${prepare.faces}-${prepare.size}-1`;
    const principal = exportJob.keyId ? this.ctx.keys.get(exportJob.keyId) : null;
    const caller: Caller = { principal: principal ? { kind: 'key', key: this.ctx.keys.cap(principal) } : null, cls: exportJob.cls };
    for (let attempt = 1; ; attempt += 1) {
      this.jobs.note(exportJob.id, 'Preparing the PBR bake');
      let started: JobRecord | null = null;
      for (let waited = 0; !started; waited += 3) {
        try {
          started = this.bake(caller, parent, { faces: prepare.faces, size: prepare.size, key });
        } catch (error) {
          // Another bake of this model (or of this key) is running: wait for a turn, as long as a bake may take.
          if (!(error instanceof ApiError) || error.code !== 'rate_limited' || waited >= 3600 || !this.jobs.isActive(exportJob.id)) throw error;
          await sleep(3_000);
        }
      }
      const bake = await this.jobs.wait(started.id, 3_600_000);
      // (A development stand-in for the CPU worker has no `pbr_glb` field.)
      if (bake.state === 'succeeded') return this.pool.worker(exportJob.model)?.devSpec ? {} : { pbr_glb: this.outputPath(bake, bake.outputs) };
      if (bake.error?.code !== 'out_of_memory' || attempt >= 3) throw new ApiError(bake.error?.code === 'out_of_memory' ? 507 : 500, 'upstream_error', bake.error?.message ?? 'the PBR bake failed');
      await sleep(20_000);
    }
  }

  private bakeMessage(bake: JobRecord): string {
    const position = this.jobs.queuePosition(bake.id);
    if (bake.state === 'loading') return `GPU ${bake.gpu ?? this.pool.loadingReplica('3d')?.gpus[0] ?? '?'} is switching to TRELLIS for this export`;
    if (bake.state === 'running') return `GPU ${bake.gpu ?? '?'} is baking PBR textures`;
    if (bake.state === 'queued') return `Waiting for a GPU to become available${position ? ` (queue position ${position})` : ''}`;
    return 'Preparing the PBR bake';
  }

  async assetGlb(rc: RouteContext, principal: Principal): Promise<void> {
    const record = this.mesh(principal, p(rc, 'id'));
    const spec = { ...this.buildOptions(record, { texture: 'vertex', smooth: record.params.public.smooth_shading === true }), fmt: 'glb' };
    const exported = await this.derive(this.caller(rc, principal), record, '3d-post', 'export', spec, { cacheKey: 'glb-default', kind: '3d' }, 95_000);
    sendFile(rc, this.outputPath(exported, exported.outputs), { mime: 'model/gltf-binary', filename: `${record.id}.glb` });
  }

  assetGeometry(rc: RouteContext, principal: Principal): void {
    const record = this.mesh(principal, p(rc, 'id'));
    sendFile(rc, this.outputPath(record, ['mesh.npz']), { mime: 'application/x-npz', filename: `${record.id}.npz` });
  }

  async assetPreview(rc: RouteContext, principal: Principal): Promise<unknown> {
    const record = this.mesh(principal, p(rc, 'id'));
    const input = body(rc);
    const caller = this.caller(rc, principal);
    const spec = this.buildOptions(record, input);
    if (input.texture === 'pbr') {
      const request = this.bakeRequest(input, 2048);
      const glb = this.bakedGlb(record, request.key);
      if (!glb) {
        // Never block on a bake: the tunnel cuts requests at 100 s. Start it and tell the page what it waits for.
        const bake = this.bake(caller, record, request);
        void rc.reply.code(202);
        return { status: 'baking', elapsed_seconds: Math.round(nowS() - bake.createdAt), message: this.bakeMessage(bake) };
      }
      spec.pbr_glb = glb;
    }
    const key = `preview-${createHash('sha256').update(JSON.stringify(spec)).digest('hex').slice(0, 24)}`;
    const preview = await this.derive(caller, record, '3d-post', 'preview', spec, { cacheKey: key, kind: '3d' }, 95_000);
    const meta = preview.params.result;
    sendFile(rc, this.outputPath(preview, ['preview.glb']), {
      mime: 'model/gltf-binary',
      headers: {
        'X-Mesh-Faces': String(meta.faces ?? ''),
        'X-Mesh-Vertices': String(meta.vertices ?? ''),
        'X-Mesh-Parts': String(meta.parts ?? ''),
        'X-Mesh-Source-Faces': String(meta.source_faces ?? ''),
        'Access-Control-Expose-Headers': 'X-Mesh-Faces, X-Mesh-Vertices, X-Mesh-Parts, X-Mesh-Source-Faces',
      },
    });
    return undefined;
  }

  /** Legacy `_public_export`: status `queued | running | succeeded | failed` and the messages the Studio page shows. */
  private exportView(job: JobRecord): Record<string, unknown> {
    const info = (job.params.meta.export ?? {}) as { format?: string };
    const prepare = job.params.meta.prepare as { key?: string; done?: boolean } | undefined;
    const waitingForBake = Boolean(prepare?.key) && prepare?.done !== true && !TERMINAL.includes(job.state);
    // An export that waits for its PBR bake is `running` ("Preparing export"), as the legacy export thread was.
    const status = job.state === 'succeeded' ? 'succeeded' : job.state === 'failed' || job.state === 'cancelled' ? 'failed' : job.state === 'running' || waitingForBake ? 'running' : 'queued';
    const bake = waitingForBake && job.params.meta.parent_id ? this.jobs.derived(String(job.params.meta.parent_id), String(prepare?.key)) : null;
    const queue = bake && !TERMINAL.includes(bake.state) ? { request_id: bake.id, state: bake.state === 'loading' ? 'switching' : bake.state, gpu: bake.gpu ?? (bake.state === 'loading' ? (this.pool.loadingReplica('3d')?.gpus[0] ?? null) : null), queue_position: this.jobs.queuePosition(bake.id), message: this.bakeMessage(bake) } : null;
    const message = queue ? queue.message : status === 'succeeded' ? 'Export ready to download' : status === 'failed' ? 'Export failed' : status === 'running' ? 'Preparing export' : 'Export queued';
    return {
      id: job.id,
      job_id: job.params.meta.parent_id,
      format: info.format,
      status,
      message,
      status_url: `/v1/exports/${job.id}`,
      download_url: status === 'succeeded' ? `/v1/exports/${job.id}/download` : null,
      created_at: job.createdAt,
      updated_at: job.finishedAt ?? job.startedAt ?? job.createdAt,
      ...(queue ? { queue } : {}),
      ...(status === 'failed' ? { error: (job.state === 'cancelled' ? 'Cancelled' : (job.error?.message ?? 'Export failed')).slice(0, 500) } : {}),
    };
  }

  private exportName(parent: JobRecord, job: JobRecord): string {
    const file = this.outputPath(job, job.outputs);
    const ext = file.slice(file.lastIndexOf('.'));
    const requested = (job.params.meta.export as { filename?: string } | undefined)?.filename;
    return `${safeStem(requested, `trellis-${parent.id.slice(4, 12)}`)}${ext}`;
  }

  /** Legacy export: a file at once when it is quick, else 202 and an export id to poll (spec Part 1, 4.6). */
  async assetExport(rc: RouteContext, principal: Principal): Promise<unknown> {
    const record = this.mesh(principal, p(rc, 'id'));
    const fmt = p(rc, 'fmt');
    if (!FORMATS_3D.includes(fmt)) throw new ApiError(422, 'invalid_request', 'Unknown export format');
    const input = body(rc);
    const filename = q(rc, 'filename');
    const caller = this.caller(rc, principal);
    if (fmt === 'npz') return sendFile(rc, this.outputPath(record, ['mesh.npz']), { mime: 'application/x-npz', filename: `${safeStem(filename, `trellis-${record.id.slice(4, 12)}`)}.npz` });
    if (fmt === 'gaussian') {
      const file = this.jobs.file(record, 'gaussian.ply');
      if (!file) throw new ApiError(404, 'not_found', 'This job was generated without a Gaussian splat');
      return sendFile(rc, file, { filename: `${safeStem(filename, `trellis-${record.id.slice(4, 12)}`)}-gaussian.ply` });
    }
    const spec: Record<string, unknown> = { ...this.buildOptions(record, input), fmt };
    const meta: Record<string, unknown> = { export: { format: fmt, filename: filename ?? null } };
    let asynchronous = false;
    if (input.texture === 'pbr') {
      const request = this.bakeRequest(input, 4096);
      const glb = this.bakedGlb(record, request.key);
      const partState = isRecord(input.part_state) ? Object.values(input.part_state) : [];
      const edited = (Array.isArray(input.boxes) && input.boxes.length > 0) || (typeof input.height === 'number' && input.height > 0) || (input.pivot !== undefined && input.pivot !== 'keep') || partState.some((part) => isRecord(part) && (part.visible === false || (part.color !== undefined && part.color !== null)));
      asynchronous = fmt !== 'glb' || !glb || edited;
      if (glb) spec.pbr_glb = glb;
      else meta.prepare = { type: 'pbr_bake', parent: record.id, faces: request.faces, size: request.size, key: request.key };
    }
    const job = this.gen.utility(caller, record, '3d-post', 'export', spec, { kind: '3d', meta });
    if (!asynchronous) {
      const done = await this.jobs.wait(job.id, 90_000).catch(() => null);
      if (done?.state === 'succeeded') return sendFile(rc, this.outputPath(done, done.outputs), { filename: this.exportName(record, done) });
      if (done) throw new ApiError(typeof done.params.result.http_status === 'number' ? done.params.result.http_status : 500, 'upstream_error', done.error?.message ?? 'the export failed');
      // Slower than a request may take: it becomes an export to poll.
    }
    void rc.reply.code(202);
    void rc.reply.header('Location', `/v1/exports/${job.id}`);
    void rc.reply.header('Retry-After', '2');
    // The answer to the request itself is always "queued" (legacy `_create_export`).
    return { ...this.exportView(this.jobs.get(job.id) ?? job), status: 'queued', message: 'Export queued', queue: undefined };
  }

  private exportJob(principal: Principal, id: string): JobRecord {
    const job = this.job(principal, id, ['3d'], 'Unknown export');
    if (!isRecord(job.params.meta.export)) throw new ApiError(404, 'not_found', 'Unknown export');
    return job;
  }

  exportStatus(rc: RouteContext, principal: Principal): Record<string, unknown> {
    return this.exportView(this.exportJob(principal, p(rc, 'id')));
  }

  exportDownload(rc: RouteContext, principal: Principal): void {
    const job = this.exportJob(principal, p(rc, 'id'));
    if (job.state !== 'succeeded') throw new ApiError(409, 'conflict', 'Export is not ready for download');
    const parent = this.jobs.get(String(job.params.meta.parent_id));
    let file: string;
    try {
      file = this.outputPath(job, job.outputs);
    } catch {
      throw new ApiError(404, 'not_found', 'Export file is no longer available');
    }
    sendFile(rc, file, { filename: this.exportName(parent ?? job, job) });
  }

  async assetSegment(rc: RouteContext, principal: Principal): Promise<Record<string, unknown>> {
    const record = this.mesh(principal, p(rc, 'id'));
    const segment = await this.derive(this.caller(rc, principal), record, '3d-post', 'segment', { ...callerSegmentOptions(body(rc)), source_dir: this.jobs.dirOf(record) }, { kind: '3d' }, 95_000);
    const parts = Array.isArray(segment.params.result.parts) ? segment.params.result.parts : null;
    // The parts file lives with the segment job; the generation remembers where (BuildOptions take it as `parts_dir`).
    this.jobs.patchMeta(record, { parts, parts_dir: this.jobs.dirOf(segment), parts_job: segment.id, parts_cleared: false });
    this.jobs.patchMeta(segment, { keep: true, hidden: true, expires: null });
    return { parts };
  }

  async assetParts(rc: RouteContext, principal: Principal): Promise<Record<string, unknown>> {
    const record = this.mesh(principal, p(rc, 'id'));
    if (Array.isArray(record.params.meta.parts)) return { parts: record.params.meta.parts };
    // A parts file that came with the asset (an imported legacy job): ask the post worker what is in it, once.
    if (!this.gen.has(record, 'parts.npz') || record.params.meta.parts_cleared === true) return { parts: null };
    const listed = await this.derive(this.caller(rc, principal), record, '3d-post', 'parts', { source_dir: this.jobs.dirOf(record), parts_dir: null }, { kind: '3d' }, 95_000);
    const parts = Array.isArray(listed.params.result.parts) ? listed.params.result.parts : null;
    this.jobs.patchMeta(record, { parts });
    return { parts };
  }

  assetPartsDelete(rc: RouteContext, principal: Principal): Record<string, unknown> {
    const record = this.mesh(principal, p(rc, 'id'));
    const segment = typeof record.params.meta.parts_job === 'string' ? this.jobs.get(record.params.meta.parts_job) : null;
    if (segment && !this.jobs.isActive(segment.id)) this.jobs.remove(segment);
    // (`parts_cleared`: a parts file that came with an imported asset is left on disk but no longer applied.)
    this.jobs.patchMeta(record, { parts: null, parts_dir: null, parts_job: null, parts_cleared: true });
    return { cleared: true };
  }

  /**
   * `GET /v1/jobs/{id}/thumb` on the unified surface: the thumbnail of a job of any kind that has one (`has_thumb`), so
   * a gallery needs one address. An image answers its 512 px JPEG, a 3D asset its saved render, a video its poster
   * frame, a sound an SVG of its waveform. 404 when there is none (yet).
   */
  async thumb(rc: RouteContext, principal: Principal, kinds?: JobKind[]): Promise<void> {
    const record = this.job(principal, p(rc, 'id'), kinds);
    if (record.kind === 'image' || record.kind === 'cutout') return this.imageThumb(rc, principal);
    if (record.kind === '3d') return this.assetThumb(rc, principal);
    if (record.kind === 'video') return this.videoPoster(rc, principal);
    if (record.kind === 'avatar' && this.hasThumb(record)) return sendFile(rc, this.jobs.file(record, 'poster.jpg') as string, { mime: 'image/jpeg', cacheControl: 'private, max-age=3600' });
    if ((record.kind !== 'sound' && record.kind !== 'music') || !this.hasThumb(record)) throw new ApiError(404, 'not_found', 'No thumbnail yet');
    const { peaks } = await this.soundPeaks(rc, principal, 120);
    void rc.reply.header('Cache-Control', 'private, max-age=86400').type('image/svg+xml').send(waveformSvg(peaks as unknown[]));
  }

  assetThumb(rc: RouteContext, principal: Principal): void {
    const record = this.job(principal, p(rc, 'id'), ['3d']);
    const file = this.jobs.file(record, 'thumb.jpg');
    if (!file) throw new ApiError(404, 'not_found', 'No thumbnail yet');
    sendFile(rc, file, { mime: 'image/jpeg', cacheControl: 'private, max-age=3600' });
  }

  assetThumbPut(rc: RouteContext, principal: Principal): Record<string, unknown> {
    const record = this.mesh(principal, p(rc, 'id'));
    const raw = rc.req.body;
    if (!Buffer.isBuffer(raw) || raw.length === 0 || raw.length > 400_000) throw new ApiError(413, 'payload_too_large', 'Thumbnail must be a JPEG under 400 KB');
    if (sniff(raw)?.family !== 'image') throw new ApiError(422, 'invalid_request', 'Thumbnail is not a valid image');
    mkdirSync(this.jobs.dirOf(record), { recursive: true });
    writeFileSync(join(this.jobs.dirOf(record), 'thumb.jpg'), raw, { mode: 0o640 });
    return { saved: true };
  }

  assetInput(rc: RouteContext, principal: Principal): void {
    const record = this.job(principal, p(rc, 'id'), ['3d']);
    const index = p(rc, 'index');
    if (!/^\d{1,2}$/.test(index)) throw new ApiError(404, 'not_found', 'No saved input image');
    // The worker saves the prepared pictures (`in<i>.png`); until it has, the stored upload stands in.
    const file = this.jobs.file(record, `in${Number(index)}.png`) ?? ['png', 'jpg', 'webp', 'gif', 'bmp', 'tiff'].map((ext) => this.jobs.file(record, `inputs/image-${Number(index)}.${ext}`)).find((candidate) => candidate !== null);
    if (!file) throw new ApiError(404, 'not_found', 'No saved input image');
    sendFile(rc, file, { cacheControl: 'private, no-store' });
  }

  /** Legacy pre-bake: after a generation, bake the two texture sizes the viewer asks for first, at the lowest class. */
  prebake(record: JobRecord, combos: [number, number][]): void {
    if (record.kind !== '3d' || record.state !== 'succeeded' || record.params.meta.hidden === true || this.pool.worker('3d')?.devSpec) return;
    const key = record.keyId ? this.ctx.keys.get(record.keyId) : null;
    for (const [faces, size] of combos) {
      try {
        this.bake({ principal: key ? { kind: 'key', key: this.ctx.keys.cap(key) } : null, cls: 'batch' }, record, { faces, size, key: `pbr-${faces}-${size}-1` });
      } catch (error) {
        this.ctx.log.warn({ job: record.id, error: errorMessage(error) }, 'could not queue the PBR pre-bake');
      }
    }
  }

  // ---- sound ----------------------------------------------------------------------------------------------

  /** A finished sound or song: both are a WAV master the `sound` worker's CPU ops export, clip and measure. */
  private sound(principal: Principal, id: string): JobRecord {
    const record = this.job(principal, id, ['sound', 'music']);
    if (record.state !== 'succeeded') throw new ApiError(409, 'conflict', 'This sound is not ready yet');
    return record;
  }

  /**
   * The worker for the CPU audio ops (export, clip, peaks): `sound-post` when it is set up (no model, runs at once),
   * else `sound`, which loads its 15 GB GPU model first.
   */
  private audioWorker(): string {
    return this.pool.hasGenerator('sound-post') ? 'sound-post' : 'sound';
  }

  async soundAudio(rc: RouteContext, principal: Principal): Promise<void> {
    const record = this.sound(principal, p(rc, 'id'));
    const source = this.outputPath(record, ['audio.wav']);
    const format = q(rc, 'format') ?? 'wav';
    // M4A (AAC) is for songs: the worker exports a WAV and the cover step encodes it with its artwork.
    if (!['wav', 'flac', 'mp3', 'ogg', ...(record.kind === 'music' ? ['m4a'] : [])].includes(format)) throw new ApiError(422, 'invalid_request', `Format must be wav, flac, mp3${record.kind === 'music' ? ', m4a' : ''} or ogg`);
    const number = (name: string, min: number, max: number): number | undefined => {
      const raw = q(rc, name);
      if (raw === undefined || raw === '') return undefined;
      const value = Number(raw);
      if (!Number.isFinite(value) || value < min || value > max) throw new ApiError(422, 'invalid_request', `${name} must be a number from ${min} to ${max}`);
      return value;
    };
    const options: Record<string, unknown> = {
      sample_rate: number('sample_rate', 1000, 384000) ?? null,
      stereo: flag(q(rc, 'stereo'), false),
      channels: q(rc, 'channels') ?? 'auto',
      normalize: flag(q(rc, 'normalize'), false),
      gain_db: number('gain_db', -30, 30) ?? 0,
      fade_in: number('fade_in', 0, 10) ?? 0,
      fade_out: number('fade_out', 0, 10) ?? 0,
      trim_start: number('trim_start', 0, 86400) ?? 0,
      trim_end: number('trim_end', 0, 86400) ?? null,
    };
    const stem = safeStem(q(rc, 'filename'), safeStem(record.params.meta.name, `${record.kind}-${record.id.slice(4, 12)}`));
    const inline = !flag(q(rc, 'download'), true);
    // Songs carry their cover (and title / album tags) in MP3, FLAC and M4A downloads, unless `cover=0`.
    const tag = record.kind === 'music' && this.covers !== null && flag(q(rc, 'cover'), true) && ['mp3', 'flac', 'm4a'].includes(format);
    const untouched = format === 'wav' && options.sample_rate === null && !options.stereo && options.channels === 'auto' && !options.normalize && options.gain_db === 0 && options.fade_in === 0 && options.fade_out === 0 && options.trim_start === 0 && options.trim_end === null;
    if (untouched) return sendFile(rc, source, { mime: 'audio/wav', filename: `${stem}.wav`, inline });
    const worker = format === 'm4a' ? 'wav' : format;
    const key = `export-${createHash('sha256').update(JSON.stringify({ format: worker, ...options })).digest('hex').slice(0, 24)}`;
    const exported = format === 'm4a' && untouchedOptions(options) ? null : await this.derive(this.caller(rc, principal), record, this.audioWorker(), 'export', { source: { path: source }, format: worker, ...options }, { cacheKey: key, kind: record.kind }, 150_000);
    const file = exported ? this.outputPath(exported, [`audio.${worker}`]) : source;
    if (format === 'm4a' || tag) {
      const tagged = await (this.covers as MusicCovers).embed(record, file, format, exported ? null : this.jobs.dirOf(record));
      if (format === 'm4a' && tagged === file) throw new ApiError(500, 'upstream_error', 'The M4A file could not be made');
      return sendFile(rc, tagged, { mime: format === 'm4a' ? 'audio/mp4' : mimeFor(`x.${format}`), filename: `${stem}.${format}`, inline });
    }
    sendFile(rc, file, { mime: mimeFor(`x.${format}`), filename: `${stem}.${format}`, inline });
  }

  async soundClip(rc: RouteContext, principal: Principal, studio: Studio | null): Promise<Record<string, unknown>> {
    const record = this.sound(principal, p(rc, 'id'));
    const request = parseClipRequest(body(rc));
    const name = clipName(request, record.params.meta.name, record.params.public.prompt);
    const clip = await this.derive(this.caller(rc, principal), record, this.audioWorker(), 'clip', clipSpec(request, this.outputPath(record, ['audio.wav'])), { hidden: false, kind: record.kind, public: { ...record.params.public }, meta: { name, clip: clipRecord(request) } }, 120_000);
    void rc.reply.code(201);
    return this.render(studio, clip);
  }

  async soundPeaks(rc: RouteContext, principal: Principal, fixedPoints?: number): Promise<Record<string, unknown>> {
    const record = this.sound(principal, p(rc, 'id'));
    const points = fixedPoints ?? clampInt(q(rc, 'points'), 600, 50, 2000);
    const peaks = await this.derive(this.caller(rc, principal), record, this.audioWorker(), 'peaks', { source: { path: this.outputPath(record, ['audio.wav']) }, points }, { cacheKey: `peaks-${points}`, kind: record.kind }, 60_000);
    return { duration: peaks.params.result.duration ?? record.params.result.duration ?? 0, peaks: Array.isArray(peaks.params.result.peaks) ? peaks.params.result.peaks : [] };
  }

  // ---- music ----------------------------------------------------------------------------------------------

  /** `POST /v1/music`: the engine and the number of takes default to the generator settings. */
  music(rc: RouteContext, principal: Principal): JobRecord[] {
    const config = this.config();
    const input = body(rc);
    const wanted = input.singer_voice;
    const voiceSwap = wanted === undefined || wanted === null || wanted === '' ? null : { voice: this.swapVoice(principal, wanted), options: voiceSwapOptions(input) };
    // A voice with a measured range: the song is written for that kind of voice (the engine's singer words), so the
    // swap afterwards has less to move.
    const range = voiceSwap?.voice.range;
    const hinted = range && !range.estimated ? singerHints(input, range.voice_type ?? null) : input;
    const caller = this.caller(rc, principal);
    const songs = this.gen.music(caller, hinted, { engine: config.music_engine, variations: config.music_variations, voiceSwap });
    // A draft cover for the takes (covers.ts): shared by them, at batch priority, never failing the request.
    this.covers?.afterSongs(caller, songs, input);
    return songs;
  }

  /**
   * A voice of the caller's library that a song can be sung in: a cloned voice (it has a sample to copy). Public for
   * the agents' in-process media provider (`agents/media.ts`), which makes the same checks as the route.
   */
  swapVoice(principal: Principal | null, id: unknown): VoiceSwapVoice {
    if (typeof id !== 'string') throw new ApiError(422, 'invalid_request', 'singer_voice must be the id of a voice in your voice library');
    if (this.voiceProfiles && /^v[0-9a-f]{8}$/.test(id)) return this.voiceProfiles.singer(principal, id);
    const voice = this.voices?.resolve(principal, id) ?? null;
    if (!voice || voice.type !== 'clone' || !voice.samplePath) throw new ApiError(422, 'invalid_request', 'singer_voice must be a cloned voice of your voice library (one made from a recording, not a blend or a built-in voice)');
    return { id: voice.id, name: voice.name ?? voice.id, samplePath: voice.samplePath };
  }

  /** `POST /v1/music/voice`: sing a finished song of yours again in a voice of your library. */
  musicVoice(rc: RouteContext, principal: Principal): JobRecord[] {
    const input = body(rc);
    const sent = input.song ?? input.file;
    if (sent !== undefined && sent !== null && sent !== '') {
      // An uploaded song instead of one of yours: the same voice rules (your own cloned voices only).
      if (input.job_id !== undefined && input.job_id !== null && input.job_id !== '') throw new ApiError(422, 'invalid_request', 'Send either job_id or song, not both');
      return [musicVoiceFromUpload(this.gen, this.caller(rc, principal), input, sent, this.swapVoice(principal, input.voice ?? input.singer_voice))];
    }
    if (typeof input.job_id !== 'string') throw new ApiError(422, 'invalid_request', 'job_id must be the id of a finished song, or send the song itself as song (multipart file or base64)');
    const song = this.jobs.require(principal, input.job_id, ['music'], 'Unknown song id');
    const voice = this.swapVoice(principal, input.voice ?? input.singer_voice);
    return [this.gen.musicVoice(this.caller(rc, principal), song, voice, voiceSwapOptions(input, ''))];
  }

  /** `POST /v1/music/edit`: repaint, cover or extend a finished song of yours (ACE-Step). */
  musicEdit(rc: RouteContext, principal: Principal): JobRecord[] {
    const input = body(rc);
    if (typeof input.job_id !== 'string') throw new ApiError(422, 'invalid_request', 'job_id must be the id of a finished song');
    const song = this.jobs.require(principal, input.job_id, ['music'], 'Unknown song id');
    return this.gen.musicEdit(this.caller(rc, principal), song, input);
  }

  /**
   * A song asked to be sung in a library voice (`meta.voice_swap`) has finished: start that step, once, as the song's
   * owner. Called when the song's job is done, and at start-up for songs that finished while the server was down.
   */
  chainVoiceSwap(song: JobRecord): void {
    const want = song.params.meta.voice_swap as { voice?: string; voice_name?: string; sample_path?: string; similarity?: number; pitch?: 'auto' | number; quality?: 'fast' | 'high'; keyMatch?: string } | undefined;
    if (!want || song.params.meta.voice_swap_job || song.state !== 'succeeded') return;
    try {
      // Looked up again now (a voice model may have been trained, or recordings added, while the song was made);
      // the voice was the caller's when the song was asked for.
      let voice: VoiceSwapVoice = { id: String(want.voice), name: String(want.voice_name ?? want.voice), samplePath: String(want.sample_path) };
      if (this.voiceProfiles) {
        try {
          voice = this.voiceProfiles.singer(null, voice.id, true);
        } catch {
          // deleted meanwhile: the stored sample path decides (and musicVoice reports it gone)
        }
      }
      const keyMatch = typeof want.keyMatch === 'string' && ['auto', 'octave', 'song', 'off'].includes(want.keyMatch) ? (want.keyMatch as VoiceSwapOptions['keyMatch']) : 'auto';
      const opts: VoiceSwapOptions = { similarity: typeof want.similarity === 'number' ? want.similarity : 0.7, pitch: want.pitch ?? 'auto', quality: want.quality === 'fast' ? 'fast' : 'high', keyMatch };
      const job = this.gen.musicVoice({ principal: null, cls: song.cls }, song, voice, opts, { keyId: song.keyId, userId: song.userId });
      this.jobs.patchMeta(song, { voice_swap_job: job.id });
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error);
      this.jobs.patchMeta(song, { voice_swap_job: 'failed', voice_swap_error: message });
      this.ctx.log.warn({ job: song.id, err: message }, 'could not start singing the song in the library voice');
    }
  }

  /**
   * `POST /v1/music/lyrics`: the server's language model writes (or finishes) lyrics with section tags, a title and a
   * style line. Uses the LLM as the caller, so a key needs the `llm` scope as well as `sound`.
   */
  async musicLyrics(rc: RouteContext, principal: Principal): Promise<Record<string, unknown>> {
    if (!principalAllows(principal, 'llm')) throw new ApiError(403, 'forbidden', 'Writing lyrics uses the language model: this needs the llm scope as well');
    const input = body(rc);
    const field = (name: string, max: number): string => {
      const value = input[name];
      if (value === undefined || value === null) return '';
      if (typeof value !== 'string' || value.length > max) throw new ApiError(422, 'invalid_request', `${name} must be a string of at most ${max} characters`);
      return value.trim();
    };
    const length = input.length === undefined || input.length === null ? 'normal' : String(input.length);
    if (length !== 'short' && length !== 'normal' && length !== 'long') throw new ApiError(422, 'invalid_request', 'length must be short, normal or long');
    const ask: LyricsAsk = { idea: field('idea', 1000), style: field('style', 1000), draft: field('draft', 8000), language: field('language', 40), length };
    const admission = this.ctx.llm.admit(principal, this.config().music_lyrics_model ?? undefined, 'interactive');
    const abort = AbortSignal.timeout(240_000);
    const result = await this.ctx.llm.runJson({
      admission,
      requestId: `req_mus${randomId(17)}`,
      route: '/v1/music/lyrics',
      kind: 'chat',
      body: { model: admission.model.id, messages: lyricsMessages(ask), max_tokens: 1800, temperature: 0.9, chat_template_kwargs: { enable_thinking: false } },
      clientIp: null,
      incognito: rc.incognito !== null && rc.incognito !== undefined,
      signal: abort,
    });
    const choice = (result.body as { choices?: { message?: { content?: unknown } }[] }).choices?.[0]?.message?.content;
    const answer = parseLyrics(typeof choice === 'string' ? choice : '');
    if (!answer.lyrics) throw new ApiError(502, 'upstream_error', 'The language model did not write any lyrics; try again');
    return { ...answer, model: admission.model.id };
  }

  // ---- video ----------------------------------------------------------------------------------------------

  videoFile(rc: RouteContext, principal: Principal): void {
    const record = this.job(principal, p(rc, 'id'), ['video']);
    const name = `${safeStem(record.params.meta.name, `video-${record.id.slice(4, 12)}`)}.mp4`;
    this.output(rc, record, ['video.mp4'], 'This video is not ready yet', { mime: 'video/mp4', filename: name, inline: !flag(q(rc, 'download'), false) });
  }

  videoPoster(rc: RouteContext, principal: Principal): void {
    const record = this.job(principal, p(rc, 'id'), ['video']);
    const file = this.jobs.file(record, 'poster.jpg');
    if (!file) throw new ApiError(404, 'not_found', 'No poster frame');
    sendFile(rc, file, { mime: 'image/jpeg', cacheControl: 'private, max-age=3600' });
  }

  videoLastFrame(rc: RouteContext, principal: Principal): void {
    const record = this.job(principal, p(rc, 'id'), ['video']);
    const file = this.jobs.file(record, 'last.png');
    if (!file) throw new ApiError(404, 'not_found', 'No final frame');
    sendFile(rc, file, { mime: 'image/png', filename: `${safeStem(record.params.meta.name, `video-${record.id.slice(4, 12)}`)}-last.png`, inline: true });
  }

  videoInput(rc: RouteContext, principal: Principal): void {
    const record = this.job(principal, p(rc, 'id'), ['video']);
    const name = p(rc, 'name');
    if (!/^(keyframe|reference)-\d+(-[a-z]+)?\.png$/.test(name)) throw new ApiError(404, 'not_found', 'Unknown input');
    // The worker writes the prepared pictures; before it has, the stored upload stands in (same picture, any format).
    const prepared = this.jobs.file(record, `inputs/${name}`);
    const stem = name.replace(/\.png$/, '');
    const upload = prepared ?? ['png', 'jpg', 'webp', 'gif', 'bmp', 'tiff'].map((ext) => this.jobs.file(record, `inputs/${stem}.${ext}`)).find((file) => file !== null);
    if (!upload || !existsSync(upload)) throw new ApiError(404, 'not_found', 'Unknown input');
    sendFile(rc, upload, { cacheControl: 'private, max-age=3600' });
  }

  // ---- voice ----------------------------------------------------------------------------------------------

  /** Set by the extension: scripts, narrations and streamed speech (generators/speech-pro.ts). */
  speechPro: SpeechPro | null = null;
  /** Song cover art (covers.ts); set by the extension. */
  covers: MusicCovers | null = null;

  /**
   * Set by the extension: the translation step (generators/translate.ts). Other studios call
   * `api.translator.translateSource(...)`; languages per engine: `voiceEngineForLanguage` / `modelLanguages` (shared).
   */
  translator: TranslateService | null = null;

  /** Set by the extension: `/v1/audio/speech` uses the avatar's voice process when the avatar is on. */
  avatar: AvatarService | null = null;

  /** The model whose replica already runs a voice process that is not the voice model's own (the avatar), or null. */
  voiceCompanion(): string | null {
    const model = this.config().voice_model;
    if (!this.avatar?.voiceReady()) return null;
    const own = this.pool.snapshot().replicas.some((replica) => replica.model === model && (replica.state === 'ready' || replica.state === 'loading'));
    return own ? null : 'avatar';
  }

  /** Jobs whose request was answered "model loading", by caller and input, so the retry waits on the same job. */
  private readonly loadingRetries = new Map<string, { jobId: string; until: number }>();

  /**
   * Wait for a job on a synchronous route. While its model is still loading after `settings.queue.loading_answer_s`,
   * answer 503 `model_loading` instead of holding the request past what a proxy allows (Cloudflare: 100 s); the job is
   * left running, `onLoading` is told, and the client's retry is served once the model is in.
   */
  private async waitSync(job: JobRecord, timeoutMs: number, onLoading: () => void): Promise<JobRecord> {
    const limitMs = this.ctx.config.settings.queue.loading_answer_s * 1000;
    if (limitMs <= 0 || limitMs >= timeoutMs) return this.jobs.wait(job.id, timeoutMs);
    const started = Date.now();
    try {
      return await this.jobs.wait(job.id, limitMs);
    } catch (error) {
      if (!(error instanceof ApiError) || error.status !== 504) throw error;
    }
    const current = this.jobs.get(job.id);
    const model = current?.model ?? job.model;
    if (current && (current.state === 'queued' || current.state === 'loading') && this.modelState(model).state !== 'ready') {
      for (const [key, entry] of this.loadingRetries) if (entry.until < Date.now()) this.loadingRetries.delete(key);
      onLoading();
      const waitedS = (Date.now() - Math.min(started, current.createdAt * 1000)) / 1000;
      throw modelLoadingError(model, waitedS, typicalLoadSeconds(this.ctx.db, model));
    }
    return this.jobs.wait(job.id, timeoutMs - (Date.now() - started));
  }

  /** The voice library (set by the extension; shared with the avatar). */
  voices: VoiceLibrary | null = null;
  /** Voice profiles: many recordings per cloned voice, a sung reference, a range and a trained model. */
  voiceProfiles: VoiceProfiles | null = null;
  /** The stem mixer of songs (`/v1/music/{id}/mix`). */
  readonly mixer = new MusicMixer(this);

  /**
   * One `/v1/audio/speech` job, run to the end: a library voice (`v…` clone, `b…` blend) is resolved for the caller.
   * A client that goes away cancels the job. Throws the OpenAI-shaped error of a failed job.
   */
  async speak(rc: RouteContext, principal: Principal, input: Record<string, unknown>): Promise<JobRecord> {
    const voice = this.voices?.resolve(principal, input.voice) ?? null;
    let emotionVoice: ResolvedVoice | null = null;
    if (typeof input.emotion_voice === 'string' && input.emotion_voice) {
      try {
        emotionVoice = this.voices?.resolve(principal, input.emotion_voice) ?? null;
      } catch {
        emotionVoice = null; // refused by the spec with param emotion_voice
      }
    }
    // A retry of a request that was told "model loading" waits on the job it already started (same caller, same input).
    const retryKey = createHash('sha256').update(`${principalActor(principal)}\n${rc.incognito ? `incognito:${rc.incognito.session ?? ''}` : ''}\n${JSON.stringify(input)}`).digest('hex');
    const earlier = this.loadingRetries.get(retryKey);
    const reusable = earlier && earlier.until > Date.now() ? this.jobs.get(earlier.jobId) : null;
    const job = reusable && reusable.state !== 'failed' && reusable.state !== 'cancelled'
      ? reusable
      : this.gen.speech(this.caller(rc, principal), input, this.config().voice_model, this.voiceCompanion(), voice, { emotionVoice, engineModels: this.config().voice_engines, splitHelpers: this.config().voice_split_helpers });
    let handedOver = false;
    const onClose = (): void => {
      if (!handedOver && !rc.reply.raw.writableFinished && this.jobs.isActive(job.id)) void this.jobs.cancel(job.id).catch(() => undefined);
    };
    // The response's `close`, as everywhere else: the request's fires as soon as its body has been read (Node 22), which
    // is not the client leaving.
    const raw = rc.reply.raw;
    raw.once('close', onClose);
    const done = await this.waitSync(job, 600_000, () => {
      // Answered "model loading": the job stays (it keeps the model loading) and the retry picks it up.
      handedOver = true;
      this.loadingRetries.set(retryKey, { jobId: job.id, until: Date.now() + 15 * 60_000 });
    }).finally(() => raw.off('close', onClose));
    this.loadingRetries.delete(retryKey);
    if (done.state !== 'succeeded') {
      const invalid = done.error?.code === 'invalid_spec';
      const field = typeof done.params.result.field === 'string' ? done.params.result.field : undefined;
      throw new ApiError(invalid ? 400 : done.error?.code === 'model_unavailable' ? 503 : 502, invalid ? 'invalid_request' : 'upstream_error', done.error?.message ?? 'speech synthesis failed', invalid && field ? { param: field } : {});
    }
    return done;
  }

  /**
   * `POST /v1/audio/speech` (OpenAI): synchronous, so the job is awaited and its audio returned with the media type
   * of `response_format`. `X-MoonPie-Seed` is the seed of the take (send it back to get the same take on Chatterbox).
   */
  async speech(rc: RouteContext, principal: Principal): Promise<void> {
    const input = body(rc);
    // stream_format "sse": the audio as it is made (generators/speech-pro.ts).
    if (input.stream_format === 'sse' && this.speechPro) return this.speechPro.stream(rc, principal, input);
    const done = await this.speak(rc, principal, input);
    const format = String(done.params.public.response_format ?? 'mp3');
    const seed = done.params.public.seed ?? done.params.result.seed;
    sendFile(rc, this.outputPath(done, [`speech.${format}`]), { mime: mimeFor(`x.${format}`), headers: { 'X-MoonPie-Job': done.id, ...(typeof seed === 'number' ? { 'X-MoonPie-Seed': String(seed) } : {}) } });
  }

  /** `GET /v1/audio/voices` for a route. */
  async speechVoices(rc: RouteContext, principal: Principal): Promise<Record<string, unknown>> {
    return this.speechVoicesList(principal, this.caller(rc, principal).cls);
  }

  /**
   * The voices `/v1/audio/speech` accepts. Asked from a running voice process when there is one (the voice model's,
   * or the avatar's); otherwise the last list seen, or the worker's built-in list. Listing voices never loads a model.
   * The caller's library voices and the studio's tables (presets, parameters, limits) come with it.
   */
  async speechVoicesList(principal: Principal, cls?: Caller['cls']): Promise<Record<string, unknown>> {
    const model = this.config().voice_model;
    const cache = join(this.ctx.paths.outputs, 'voice', 'voices.json');
    type VoiceRow = { id: string; name?: string; language?: string; gender?: string };
    let rows: VoiceRow[] | null = null;
    let source = 'builtin';
    const caller: Caller = { principal, cls };
    try {
      let listed: JobRecord | null = null;
      if (this.pool.hasGenerator(model) && this.pool.cpuWorker(model)) {
        const id = this.jobs.newId('voice');
        listed = await this.jobs.wait(this.jobs.submit({ id, kind: 'voice', model, op: 'voices', spec: {}, meta: { hidden: true, logical_op: 'voices' }, principal: caller.principal, cls: caller.cls, lease: false }).id, 10_000);
      } else if (this.voiceCompanion()) {
        const id = this.jobs.newId('voice');
        listed = await this.jobs.wait(this.jobs.submit({ id, kind: 'voice', model: 'avatar', op: 'voices', spec: {}, meta: { hidden: true, logical_op: 'voices', worker: model }, principal: caller.principal, cls: caller.cls }).id, 10_000);
      }
      if (listed?.state === 'succeeded' && Array.isArray(listed.params.result.kokoro)) {
        rows = listed.params.result.kokoro as VoiceRow[];
        source = String(listed.params.result.source ?? 'worker');
        mkdirSync(join(this.ctx.paths.outputs, 'voice'), { recursive: true });
        writeFileSync(cache, JSON.stringify({ source, voices: rows }), { mode: 0o640 });
      }
      if (listed && !this.jobs.isActive(listed.id)) this.jobs.remove(listed);
    } catch (error) {
      this.ctx.log.debug({ error: errorMessage(error) }, 'could not ask the voice worker for its voices');
    }
    if (!rows) {
      try {
        const cached = JSON.parse(readFileSync(cache, 'utf8')) as { source?: string; voices?: VoiceRow[] };
        if (Array.isArray(cached.voices)) {
          rows = cached.voices;
          source = `cached:${cached.source ?? 'worker'}`;
        }
      } catch {
        rows = null;
      }
    }
    if (!rows) {
      const languages: Record<string, string> = { a: 'English (US)', b: 'English (UK)', e: 'Spanish', f: 'French', h: 'Hindi', i: 'Italian', p: 'Portuguese (BR)' };
      rows = KOKORO_FALLBACK.map((id) => ({ id, name: id.slice(3).replace(/_/g, ' ').replace(/\b\w/g, (letter) => letter.toUpperCase()), language: languages[id[0] as string] ?? (id[0] as string), gender: id[1] === 'f' ? 'female' : 'male' }));
    }
    return {
      object: 'list',
      data: [...rows.map((voice) => ({ object: 'voice', ...voice, type: 'builtin', engine: 'kokoro' })), ...Object.entries(OPENAI_VOICES).map(([id, kokoro]) => ({ object: 'voice', id, name: id.charAt(0).toUpperCase() + id.slice(1), alias_of: kokoro, type: 'builtin', engine: 'kokoro' }))],
      default: 'af_heart',
      openai: OPENAI_VOICES,
      response_formats: ['mp3', 'opus', 'aac', 'flac', 'wav', 'pcm'],
      source,
      ...catalog(this.voices, principal),
      // The engines, and whether this server has each one's worker (and whether it is healthy).
      engines: VOICE_ENGINES.map((engine) => {
        const own = engineModel(engine.id, model, this.config().voice_engines);
        const installed = this.pool.hasGenerator(own);
        const problem = installed ? this.pool.unhealthyReason(own) : null;
        return { ...engine, model: own, available: installed && !problem, reason: !installed ? 'not installed on this server' : problem };
      }),
    };
  }

  // ---- in-process callers (the agents' media tools) ---------------------------------------------------------

  /** The main output (`which: 'result'`) or the poster of a finished job the principal may see, as a path on disk. */
  inProcessResult(principal: Principal, id: string, which: 'result' | 'poster' = 'result'): string {
    const record = this.job(principal, id);
    if (record.state !== 'succeeded') throw new ApiError(409, 'conflict', 'Result is not ready');
    return which === 'poster' ? this.outputPath(record, ['poster.jpg']) : this.outputPath(record, this.primary(record));
  }

  /** A 3D export (`glb` with the default options, or another format) made as `GET …/glb` / `POST …/export/{fmt}` make it. */
  async inProcessExport(caller: Caller, principal: Principal, id: string, fmt: string): Promise<string> {
    const record = this.mesh(principal, id);
    if (!FORMATS_3D.includes(fmt) || fmt === 'npz' || fmt === 'gaussian') throw new ApiError(422, 'invalid_request', 'Unknown export format');
    if (fmt === 'glb') {
      const spec = { ...this.buildOptions(record, { texture: 'vertex', smooth: record.params.public.smooth_shading === true }), fmt: 'glb' };
      const exported = await this.derive(caller, record, '3d-post', 'export', spec, { cacheKey: 'glb-default', kind: '3d' }, 600_000);
      return this.outputPath(exported, exported.outputs);
    }
    const spec = { ...this.buildOptions(record, {}), fmt };
    const exported = await this.derive(caller, record, '3d-post', 'export', spec, { kind: '3d', meta: { export: { format: fmt, filename: null } } }, 1_800_000);
    return this.outputPath(exported, exported.outputs);
  }

  /**
   * A workbench export with BuildOptions (face target, pivot, height, texture), waited for: what
   * `POST …/export/{fmt}` makes, for in-process callers (Prop Shop builds its packs with it). `options` go through the
   * same allowlist as a request body; a PBR texture is baked first when no bake of that size exists yet.
   */
  async inProcessExportWith(caller: Caller, principal: Principal, id: string, fmt: string, options: Record<string, unknown>, timeoutMs = 1_800_000): Promise<{ path: string; job: JobRecord }> {
    const record = this.mesh(principal, id);
    if (!FORMATS_3D.includes(fmt) || fmt === 'npz' || fmt === 'gaussian') throw new ApiError(422, 'invalid_request', 'Unknown export format');
    const spec: Record<string, unknown> = { ...this.buildOptions(record, options), fmt };
    const meta: Record<string, unknown> = { export: { format: fmt, filename: null } };
    if (options.texture === 'pbr') {
      const request = this.bakeRequest(options, 4096);
      const glb = this.bakedGlb(record, request.key);
      if (glb) spec.pbr_glb = glb;
      else meta.prepare = { type: 'pbr_bake', parent: record.id, faces: request.faces, size: request.size, key: request.key };
    }
    const job = await this.derive(caller, record, '3d-post', 'export', spec, { kind: '3d', meta }, timeoutMs);
    return { path: this.outputPath(job, job.outputs), job };
  }

  /** A sound in another format (`GET …/audio?format=`). */
  async inProcessAudio(caller: Caller, principal: Principal, id: string, format: string): Promise<string> {
    const record = this.job(principal, id, ['sound', 'music']);
    const source = this.outputPath(record, ['audio.wav']);
    if (format === 'wav') return source;
    if (!['flac', 'mp3', 'ogg'].includes(format)) throw new ApiError(422, 'invalid_request', 'Format must be wav, flac, mp3 or ogg');
    const exported = await this.derive(caller, record, this.audioWorker(), 'export', { source: { path: source }, format }, { cacheKey: `agent-export-${format}`, kind: record.kind }, 150_000);
    return this.outputPath(exported, [`audio.${format}`]);
  }

  /** `POST /v1/audio/speech` for an in-process caller: the job is cancelled when `signal` aborts. */
  async inProcessSpeech(caller: Caller, input: Record<string, unknown>, signal?: AbortSignal): Promise<{ path: string; format: string; jobId: string }> {
    const job = this.gen.speech(caller, input, this.config().voice_model, this.voiceCompanion(), null, { splitHelpers: this.config().voice_split_helpers });
    const onAbort = (): void => void this.jobs.cancel(job.id).catch(() => undefined);
    signal?.addEventListener('abort', onAbort, { once: true });
    const done = await this.jobs.wait(job.id, 600_000).finally(() => signal?.removeEventListener('abort', onAbort));
    if (done.state !== 'succeeded') throw new ApiError(done.error?.code === 'invalid_spec' ? 400 : 502, done.error?.code === 'invalid_spec' ? 'invalid_request' : 'upstream_error', done.error?.message ?? 'speech synthesis failed');
    const format = String(done.params.public.response_format ?? 'mp3');
    return { path: this.outputPath(done, [`speech.${format}`]), format, jobId: done.id };
  }

  // ---- legacy health and model lists ----------------------------------------------------------------------

  private modelState(model: string): { state: 'ready' | 'loading' | 'failed' | 'offline' | 'standby'; gpu: number | null; error: string | null } {
    if (!this.pool.hasGenerator(model)) return { state: 'offline', gpu: null, error: 'not installed on this server' };
    const unhealthy = this.pool.unhealthyReason(model);
    if (unhealthy) return { state: 'failed', gpu: null, error: unhealthy };
    const replicas = this.pool.snapshot().replicas.filter((replica) => replica.model === model);
    const ready = replicas.find((replica) => replica.state === 'ready' || replica.state === 'draining');
    if (ready) return { state: 'ready', gpu: ready.gpus[0] ?? null, error: null };
    const loading = replicas.find((replica) => replica.state === 'loading');
    return loading ? { state: 'loading', gpu: loading.gpus[0] ?? null, error: null } : { state: 'standby', gpu: null, error: null };
  }

  private activeCount(kinds: JobKind[]): number {
    return kinds.reduce((sum, kind) => sum + this.jobs.list({ principal: ADMIN, kinds: [kind], state: 'queued', limit: 1, offset: 0 }).total + this.jobs.list({ principal: ADMIN, kinds: [kind], state: 'running', limit: 1, offset: 0 }).total + this.jobs.list({ principal: ADMIN, kinds: [kind], state: 'loading', limit: 1, offset: 0 }).total, 0);
  }

  /** `GET /health` of a legacy service, in its shape. A model that is in standby is healthy: it loads on demand. */
  health(studio: Studio): Record<string, unknown> {
    if (studio === 'images') {
      const image = this.modelState('image');
      const ok = image.state !== 'failed' && image.state !== 'offline';
      // Each picture engine and its state (`engines`), as for sound; the top-level fields stay Klein's (the default).
      const engines: Record<string, unknown> = {};
      for (const [id, engine] of Object.entries(IMAGE_ENGINES)) {
        if (id !== 'klein' && !this.pool.hasGenerator(engine.model)) continue;
        const state = this.modelState(engine.model);
        engines[id] = { state: state.state === 'standby' ? 'ready' : state.state, error: state.error, label: engine.label, license: engine.license, steps: engine.steps, max_references: engine.max_references, loaded: state.state === 'ready', gpu: state.gpu };
      }
      return { ok, model: this.pool.worker('image')?.manifest.model_id ?? 'black-forest-labs/FLUX.2-klein-4B', visible_gpu: image.gpu === null ? null : (this.pool.snapshot().gpus.find((gpu) => gpu.index === image.gpu)?.name ?? null), gpu: image.gpu, queued: this.activeCount(['image', 'cutout']), model_state: image.state, engines };
    }
    if (studio === '3d') {
      const state = this.engines().engines as { id: string; available: boolean; queued: number; reason: string | null; eligible_gpus: number[] }[];
      const engines = Object.fromEntries(state.map((engine) => [engine.id, { available: engine.available, queued: engine.queued, reason: engine.reason, eligible_gpus: engine.eligible_gpus }]));
      return { ok: state.some((engine) => engine.available), engines, blender: this.pool.hasGenerator('3d-post') };
    }
    if (studio === 'sound') {
      const engines: Record<string, unknown> = {};
      let anyOk = false;
      for (const [id, engine] of Object.entries(SOUND_ENGINES)) {
        const state = this.modelState(engine.model);
        // `ready` here means "accepts jobs": a model in standby is loaded by the first job.
        const legacyState = state.state === 'standby' ? 'ready' : state.state;
        if (legacyState === 'ready' || legacyState === 'loading') anyOk = true;
        engines[id] = { state: legacyState, error: state.error, sample_rate: engine.sample_rate, channels: engine.channels, label: engine.label, license: engine.license, steps: engine.steps, cfg_scale: engine.cfg_scale, max_seconds: engine.max_seconds, loaded: state.state === 'ready', gpu: state.gpu };
      }
      const moss = engines.moss as { state: string; error: string | null };
      return { ok: anyOk, engines, model_state: moss.state, error: moss.error, model: SOUND_ENGINES.moss.label, sample_rate: SOUND_ENGINES.moss.sample_rate, max_seconds: SOUND_ENGINES.moss.max_seconds, dtype: 'fp32', queued: this.activeCount(['sound']) };
    }
    const video = this.modelState('video');
    const installed = video.state !== 'offline';
    const queue = this.pool.queue.demand('video');
    return {
      ok: installed && video.state !== 'failed',
      model: 'Wan 2.2 VACE-Fun A14B',
      model_state: video.state === 'offline' ? 'installing' : video.state,
      install: { installed, files_present: installed ? 1 : 0, files_needed: 1 },
      loaded_on_gpu: video.state === 'ready' ? video.gpu : null,
      worker: null,
      queue_available: true,
      queue: { queued: queue.waiting, running: queue.running, eligible_gpus: this.pool.model('video')?.eligible ?? [] },
      active_jobs: this.activeCount(['video']),
    };
  }

  /** `GET /v1/models` of a legacy service. */
  models(studio: Studio): Record<string, unknown> {
    if (studio === 'images') {
      const extra = Object.entries(IMAGE_ENGINES).filter(([id, engine]) => id !== 'klein' && this.pool.hasGenerator(engine.model))
        .map(([id, engine]) => ({ id: this.pool.worker(engine.model)?.manifest.model_id ?? engine.label, object: 'model', engine: id, name: engine.label, license: engine.license, max_size: 1536, max_references: engine.max_references, default_steps: engine.steps }));
      // Klein's entry keeps the legacy service's shape; other engines follow it with their `engine` id.
      return { data: [{ id: this.pool.worker('image')?.manifest.model_id ?? 'black-forest-labs/FLUX.2-klein-4B', object: 'model', license: 'Apache-2.0', max_size: 1536, max_references: 4 }, ...extra] };
    }
    if (studio === '3d') return { data: (this.engines().engines as { name: string; available: boolean }[]).filter((engine) => engine.available).map((engine) => ({ id: engine.name, object: 'model' })) };
    if (studio === 'sound') {
      return {
        data: Object.entries(SOUND_ENGINES).map(([id, engine]) => {
          const state = this.modelState(engine.model).state;
          return { id, object: 'model', name: engine.label, available: state !== 'failed' && state !== 'offline', max_seconds: engine.max_seconds, sample_rate: engine.sample_rate, channels: engine.channels, license: engine.license, default_steps: engine.steps, default_cfg_scale: engine.cfg_scale };
        }),
      };
    }
    return {
      data: [
        {
          id: 'wan2.2-vace-fun-a14b',
          object: 'model',
          name: 'Wan 2.2 VACE-Fun A14B',
          license: 'Apache-2.0',
          fps: VIDEO_FPS,
          max_seconds: 5,
          resolutions: VIDEO_SIZES,
          quality_steps: VIDEO_QUALITY,
          modes: ['text', 'image', 'keyframes', 'references'],
          notes: 'Lightning 4-step distillation fused in; weights stored fp8, computed fp16 on V100.',
        },
      ],
    };
  }
}

/** Counts in `/health` are of the whole service, not of one key: they are read with an all-seeing principal. */
const ADMIN: Principal = { kind: 'key', key: { id: 'system', scopes: ['admin'] } as never };

/** A sound's thumbnail: its peaks as mirrored bars. Mid grey, so it reads on a light and on a dark page. */
/** Export options that leave the master as it is. */
function untouchedOptions(options: Record<string, unknown>): boolean {
  return options.sample_rate === null && !options.stereo && options.channels === 'auto' && !options.normalize && options.gain_db === 0 && options.fade_in === 0 && options.fade_out === 0 && options.trim_start === 0 && options.trim_end === null;
}

function waveformSvg(peaks: unknown[]): string {
  const width = 240;
  const height = 80;
  const values = peaks.map((peak) => (Array.isArray(peak) ? Math.max(...peak.map((part) => Math.abs(Number(part)) || 0)) : Math.abs(Number(peak)) || 0));
  const top = Math.max(...values, 1e-6);
  const step = width / Math.max(1, values.length);
  const bars = values.map((value, index) => {
    const bar = Math.max(1, round((value / top) * (height - 8), 1));
    return `<rect x="${round(index * step, 2)}" y="${round((height - bar) / 2, 1)}" width="${round(Math.max(0.6, step * 0.7), 2)}" height="${bar}" rx="0.5"/>`;
  });
  return `<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 ${width} ${height}" width="${width}" height="${height}" fill="#8a8f98">${bars.join('')}</svg>`;
}
