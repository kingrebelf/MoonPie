/**
 * Render (docs/RENDER.md): a Blender scene rendered by Cycles on the GPUs, split over up to `gpus` cards.
 *
 * `POST /v1/renders` stores the scene (a `.blend` file and/or a Python script that builds it) and answers with one
 * `render` job. That job is prepared on the server (a preparer, like Recast: generators/recast.ts), which runs the work
 * as hidden jobs of the pool model `render` (workers/render, one GPU per worker) and joins what they make:
 *
 *   1. op `scene`, once: Blender opens the scene (runs the script), packs it into `scene.blend` and says what it has
 *      (frame range, size, samples) in `scene.json`;
 *   2. op `render`, once per piece: an animation is cut into runs of frames, a still into horizontal strips
 *      (`planRenderFrames`, `planRenderStrips` in @moonpie/shared). At most `gpus` pieces are queued at a time, so the
 *      pool's ordinary scale-out puts up to that many `render` workers on free or idle cards. A render never drains or
 *      evicts busy work to get more cards: it starts on what it can get;
 *   3. ffmpeg: the strips stacked into one picture, or the frames joined into an MP4 (and zipped).
 *
 * Every piece is kept off GPU 0 (a per-job GPU constraint) unless `generators.render.allow_gpu0` is on, so the chat
 * model that lives there is never asked to make room. Blender runs in the bubblewrap sandbox (the worker does it).
 */
import { createWriteStream, copyFileSync, existsSync, mkdirSync, readFileSync, readdirSync, renameSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { createReadStream } from 'node:fs';
import { pipeline } from 'node:stream/promises';
import { join } from 'node:path';
import {
  RENDER_ANIMATION_FORMATS, RENDER_LIMITS, RENDER_MODES, RENDER_PREVIEW, RENDER_STILL_FORMATS, planRenderFrames, planRenderStrips, renderFrameList,
  type PriorityClass, type RenderDevice, type RenderFormat, type RenderFrames, type RenderMode, type RenderPiece, type RenderProgress, type RenderSceneInfo, type RenderStripPiece,
} from '@moonpie/shared';
import { zipStream } from '../agents/zip.js';
import { type Principal } from '../auth/principal.js';
import { ApiError } from '../http/errors.js';
import { API_PROFILES, type ProfileSelector, type RouteContext, type RouteDef } from '../http/registry.js';
import { refuseInIncognito } from '../incognito.js';
import { isRecord, nowS } from '../util/misc.js';
import type { Api } from './api.js';
import { PREPARED_RESULT, type JobFile, type JobRecord } from './jobs.js';
import type { Caller } from './kinds.js';
import { ffmpeg } from './media.js';
import { bodyObject, decodeBlob } from './uploads.js';

export const RENDER_PREPARER = 'render';
export const RENDER_MODEL = 'render';
const MIB = 1024 * 1024;
const WAIT_MS = 48 * 60 * 60 * 1000;
const BLEND_MAGIC = Buffer.from('BLENDER');
const IMAGE_EXT: Record<string, string> = { png: 'png', jpg: 'jpg', exr: 'exr', mp4: 'png' };

const unprocessable = (message: string, param?: string): ApiError => new ApiError(422, 'invalid_request', message, param ? { param } : undefined);

export interface RenderSettings {
  enabled: boolean;
  max_gpus: number;
  default_gpus: number;
  allow_gpu0: boolean;
  queue_class: PriorityClass;
  sandbox: 'required' | 'off';
  allow_scripts: boolean;
  piece_timeout_s: number;
  max_frames: number;
  device: RenderDevice;
}

/** What the preparer works from (the job's private spec; nothing of it is echoed to clients). */
export interface RenderSpec {
  blend: string | null;
  script: string | null;
  mode: RenderMode;
  format: RenderFormat;
  /** What the request asked for; null = the scene's own value. */
  frame: number | null;
  frames: Partial<RenderFrames>;
  width: number | null;
  height: number | null;
  samples: number | null;
  fps: number | null;
  denoise: boolean;
  seed: number | null;
  transparent: boolean;
  gpus: number;
  preview: boolean;
  device: RenderDevice;
  sandbox: boolean;
  timeout_s: number;
  queue_class: PriorityClass;
  exclude_gpus: number[];
}

/** The private spec / op mapping of Generators (manifest schema validation, dev stand-ins), used as is. */
interface GeneratorInternals {
  spec(model: string, op: string, spec: Record<string, unknown>, body: Record<string, unknown>): Record<string, unknown>;
  op(model: string, op: string): string;
}

/** The values a render uses once the scene has said what it has: the request wins, then the scene, then defaults. */
export interface ResolvedRender {
  width: number;
  height: number;
  samples: number;
  fps: number;
  frames: RenderFrames;
  frame: number;
}

const clampInt = (value: number, low: number, high: number): number => Math.max(low, Math.min(high, Math.round(value)));
const finite = (value: unknown): number | null => (typeof value === 'number' && Number.isFinite(value) ? value : null);

/** `scene.json` of the scene step, tolerant: a field that is missing or not a number is left out. */
export function parseSceneInfo(text: string | null): RenderSceneInfo {
  if (!text) return {};
  let raw: unknown;
  try {
    raw = JSON.parse(text);
  } catch {
    return {};
  }
  if (!isRecord(raw)) return {};
  const out: RenderSceneInfo = {};
  for (const key of ['frame_start', 'frame_end', 'frame_current', 'frame_step', 'fps', 'width', 'height', 'samples', 'objects'] as const) {
    const value = finite(raw[key]);
    if (value !== null) out[key] = value;
  }
  if (typeof raw.camera === 'boolean') out.camera = raw.camera;
  if (typeof raw.engine === 'string') out.engine = raw.engine.slice(0, 40);
  if (typeof raw.blender === 'string') out.blender = raw.blender.slice(0, 40);
  return out;
}

/** Request values over scene values over defaults, within the limits. A preview is half size at a few samples. */
export function resolveRender(spec: Pick<RenderSpec, 'frame' | 'frames' | 'width' | 'height' | 'samples' | 'fps' | 'preview'>, scene: RenderSceneInfo): ResolvedRender {
  const side = (asked: number | null, own: number | undefined, fallback: number): number => clampInt(asked ?? own ?? fallback, RENDER_LIMITS.min_side, RENDER_LIMITS.max_side);
  let width = side(spec.width, scene.width, 1920);
  let height = side(spec.height, scene.height, 1080);
  let samples = clampInt(spec.samples ?? scene.samples ?? 128, RENDER_LIMITS.samples[0], RENDER_LIMITS.samples[1]);
  if (spec.preview) {
    width = Math.max(RENDER_LIMITS.min_side, Math.round(width * RENDER_PREVIEW.scale));
    height = Math.max(RENDER_LIMITS.min_side, Math.round(height * RENDER_PREVIEW.scale));
    samples = Math.min(samples, RENDER_PREVIEW.samples);
  }
  const frameNumber = (value: number): number => clampInt(value, 0, RENDER_LIMITS.max_frame_number);
  const start = frameNumber(spec.frames.start ?? scene.frame_start ?? 1);
  const end = Math.max(start, frameNumber(spec.frames.end ?? scene.frame_end ?? start));
  const step = clampInt(spec.frames.step ?? scene.frame_step ?? 1, 1, 1000);
  const fps = clampInt(spec.fps ?? scene.fps ?? 24, RENDER_LIMITS.fps[0], RENDER_LIMITS.fps[1]);
  return { width, height, samples, fps, frames: { start, end, step }, frame: frameNumber(spec.frame ?? scene.frame_current ?? start) };
}

/** The `render` worker's spec for one piece. */
export function pieceSpec(spec: RenderSpec, scene: string, resolved: ResolvedRender, piece: RenderPiece): Record<string, unknown> {
  const format = spec.format === 'mp4' ? 'png' : spec.format;
  return {
    scene,
    frames: piece.kind === 'frames' ? { start: piece.start, end: piece.end, step: piece.step } : { start: resolved.frame, end: resolved.frame, step: 1 },
    width: resolved.width,
    height: resolved.height,
    samples: resolved.samples,
    denoise: spec.denoise,
    seed: spec.seed,
    transparent: spec.transparent,
    border: piece.kind === 'strip' && (piece.border_min_y > 0 || piece.border_max_y < 1) ? { min_y: piece.border_min_y, max_y: piece.border_max_y } : null,
    format,
    device: spec.device,
    sandbox: spec.sandbox,
    timeout_s: spec.timeout_s,
  };
}

/** The `render` worker's spec for the scene step. */
export function prepareSpec(spec: RenderSpec): Record<string, unknown> {
  return { blend: spec.blend, script: spec.script, sandbox: spec.sandbox, timeout_s: Math.min(spec.timeout_s, 3600) };
}

/**
 * ffmpeg arguments that crop each strip to the rows it owns and stack them top to bottom into one picture. Strips are
 * listed top first; each strip image holds rows `render_top..render_bottom` of the picture.
 */
export function stackArgs(files: string[], strips: RenderStripPiece[], width: number, out: string): string[] {
  const inputs = files.flatMap((file) => ['-i', file]);
  const crops = strips.map((strip, n) => `[${n}:v]crop=${width}:${strip.bottom - strip.top}:0:${strip.top - strip.render_top}[s${n}]`);
  const stack = `${strips.map((_strip, n) => `[s${n}]`).join('')}vstack=inputs=${strips.length}[out]`;
  return ['-y', '-v', 'error', '-nostdin', ...inputs, '-filter_complex', `${crops.join(';')};${stack}`, '-map', '[out]', '-frames:v', '1', out];
}

/** ffmpeg arguments that make an H.264 MP4 from numbered PNG frames (`frame-00000.png` ...). */
export function videoArgs(pattern: string, fps: number, out: string): string[] {
  return [
    '-y', '-v', 'error', '-nostdin', '-framerate', String(fps), '-f', 'image2', '-start_number', '0', '-i', pattern,
    // Even sides for yuv420p; the picture is not scaled otherwise.
    '-vf', 'pad=ceil(iw/2)*2:ceil(ih/2)*2', '-c:v', 'libx264', '-preset', 'medium', '-crf', '18', '-pix_fmt', 'yuv420p',
    '-movflags', '+faststart', '-metadata', 'software=Moon-Pie Render (Blender Cycles)', '-threads', '4', out,
  ];
}

/** Images a finished piece wrote, in name order (frames are numbered, so this is frame order). */
function pieceImages(record: JobRecord, dir: string, ext: string): string[] {
  const names = record.params.files.map((file) => file.name).filter((name) => !name.includes('/') && name.toLowerCase().endsWith(`.${ext}`));
  return [...new Set(names)].sort().map((name) => join(dir, name)).filter((path) => existsSync(path));
}

export class RenderService {
  constructor(private readonly api: Api) {}

  private get jobs() {
    return this.api.jobs;
  }

  settings(): RenderSettings {
    return this.api.config().render as RenderSettings;
  }

  private internals(): GeneratorInternals {
    return this.api.gen as unknown as GeneratorInternals;
  }

  /** The most GPUs a render may ask for here: the setting, the GPUs the pool model may use, and GPU 0's rule. */
  maxGpus(): number {
    const settings = this.settings();
    const model = this.api.pool.model(RENDER_MODEL);
    if (!model) return 0;
    const usable = model.eligible.filter((gpu) => settings.allow_gpu0 || gpu !== 0);
    return Math.max(0, Math.min(settings.max_gpus, model.maxReplicas, usable.length));
  }

  /** What the form and the agents' tool need to know before anything is uploaded. */
  info(): Record<string, unknown> {
    const settings = this.settings();
    const installed = this.api.pool.hasGenerator(RENDER_MODEL);
    const unhealthy = installed ? this.api.pool.unhealthyReason(RENDER_MODEL) : null;
    const max = this.maxGpus();
    return {
      enabled: settings.enabled,
      available: settings.enabled && installed && !unhealthy && max > 0,
      reason: !settings.enabled ? 'Rendering is turned off on this server (generators.render.enabled)' : !installed ? 'The render worker is not installed on this server' : unhealthy ?? (max === 0 ? 'No GPU may run renders (pool.models.render.eligible, generators.render.allow_gpu0)' : null),
      max_gpus: max,
      default_gpus: Math.max(1, Math.min(settings.default_gpus, max || 1)),
      gpu0: settings.allow_gpu0,
      scripts: settings.allow_scripts,
      sandbox: settings.sandbox,
      device: settings.device,
      modes: RENDER_MODES,
      formats: { still: RENDER_STILL_FORMATS, animation: RENDER_ANIMATION_FORMATS },
      limits: { ...RENDER_LIMITS, max_frames: Math.min(settings.max_frames, RENDER_LIMITS.max_frames) },
      preview: RENDER_PREVIEW,
    };
  }

  // ---- the request ------------------------------------------------------------------------------------------

  async create(rc: RouteContext, principal: Principal): Promise<JobRecord> {
    refuseInIncognito(rc, 'A render');
    return this.submit(principal, this.api.caller(rc, principal), bodyObject(rc.req.body, rc.req.headers['content-type']));
  }

  /** A render for `principal` from a request body (the route, and the agents' in-process media tools). */
  submit(principal: Principal, caller: Caller, body: Record<string, unknown>): JobRecord {
    const settings = this.settings();
    if (!settings.enabled) throw new ApiError(403, 'forbidden', 'Rendering is turned off on this server (settings: generators.render.enabled)');
    if (!this.api.pool.hasGenerator(RENDER_MODEL)) throw new ApiError(503, 'model_unavailable', 'Rendering is not available: the render worker (Blender) is not installed on this server');
    const unhealthy = this.api.pool.unhealthyReason(RENDER_MODEL);
    if (unhealthy) throw new ApiError(503, 'model_unavailable', `Rendering is not available: ${unhealthy}`);
    const maxGpus = this.maxGpus();
    if (maxGpus < 1) throw new ApiError(503, 'model_unavailable', 'Rendering is not available: no GPU may run renders on this server');
    const request = this.parse(body, settings, maxGpus);

    // The scene: a .blend (checked by its header), and / or a script.
    const hasBlend = body.blend !== undefined && body.blend !== null && body.blend !== '';
    const script = typeof body.script === 'string' ? body.script : body.script === undefined || body.script === null ? '' : null;
    if (script === null) throw unprocessable('script must be the text of a Python script', 'script');
    if (script.length > RENDER_LIMITS.script_chars) throw unprocessable(`script is longer than ${RENDER_LIMITS.script_chars} characters`, 'script');
    if (script.trim() && !settings.allow_scripts) throw new ApiError(403, 'forbidden', 'Scene scripts are turned off on this server (settings: generators.render.allow_scripts); send a .blend file');
    if (!hasBlend && !script.trim()) throw unprocessable('Send the scene: a .blend file as `blend`, and / or a Python script that builds it as `script`', 'blend');
    const blend = hasBlend ? decodeBlob(body.blend, { label: 'blend', maxBytes: RENDER_LIMITS.blend_mb * MIB, raw: true }) : null;
    if (blend && !blend.bytes.subarray(0, BLEND_MAGIC.length).equals(BLEND_MAGIC)) {
      const compressed = blend.bytes[0] === 0x28 && blend.bytes[1] === 0xb5 ? ' (a compressed .blend: save it with File > Save As without Compress)' : blend.bytes[0] === 0x1f && blend.bytes[1] === 0x8b ? ' (a gzip-compressed .blend: save it without Compress)' : '';
      throw unprocessable(`blend is not a Blender file${compressed}`, 'blend');
    }

    this.jobs.admit(principal, 'render', RENDER_MODEL, 1);
    const id = this.jobs.newId('render');
    const dir = this.jobs.dir('render', id);
    const inputs = join(dir, 'inputs');
    try {
      mkdirSync(inputs, { recursive: true });
      let blendPath: string | null = null;
      let scriptPath: string | null = null;
      if (blend) {
        blendPath = join(inputs, 'scene-in.blend');
        writeFileSync(blendPath, blend.bytes, { mode: 0o640 });
      }
      if (script.trim()) {
        scriptPath = join(inputs, 'scene.py');
        writeFileSync(scriptPath, script, { mode: 0o640 });
      }
      const spec: RenderSpec = {
        ...request,
        blend: blendPath, script: scriptPath, device: settings.device, sandbox: settings.sandbox !== 'off',
        timeout_s: settings.piece_timeout_s, queue_class: settings.queue_class, exclude_gpus: settings.allow_gpu0 ? [] : [0],
      };
      const progress: RenderProgress = { stage: 'waiting', mode: spec.mode, pieces: 0, done: 0, running: 0, gpus: spec.gpus, gpus_used: [], frames: 0, width: null, height: null };
      const name = typeof body.name === 'string' ? body.name.trim().slice(0, 80) : '';
      const record = this.jobs.submit({
        id, kind: 'render', model: RENDER_MODEL, op: 'render',
        spec: spec as unknown as Record<string, unknown>,
        public: {
          mode: spec.mode, format: spec.format, gpus: spec.gpus, preview: spec.preview, scene: blend && scriptPath ? 'blend+script' : blend ? 'blend' : 'script',
          frame: spec.frame, frame_start: spec.frames.start ?? null, frame_end: spec.frames.end ?? null, frame_step: spec.frames.step ?? null,
          width: spec.width, height: spec.height, samples: spec.samples, fps: spec.fps, denoise: spec.denoise, seed: spec.seed, transparent: spec.transparent,
          device: spec.device,
        },
        meta: { prepare: { type: RENDER_PREPARER }, logical_op: 'render', render: progress, favorite: false, name: name || null },
        principal: caller.principal,
        cls: caller.cls,
        lease: false,
        incognito: null,
      });
      try {
        this.api.ctx.audit.record({ action: 'render.create', actor: principal, target: record.id, detail: { mode: spec.mode, gpus: spec.gpus, script: scriptPath !== null, blend_bytes: blend?.bytes.length ?? 0 } });
      } catch {
        // the audit log is closed (shutdown); the job itself was accepted
      }
      return record;
    } catch (error) {
      if (!this.jobs.get(id)) rmSync(dir, { recursive: true, force: true });
      throw error;
    }
  }

  /** The request's settings, checked (the scene itself is checked by the caller). */
  parse(body: Record<string, unknown>, settings: RenderSettings, maxGpus: number): Pick<RenderSpec, 'mode' | 'format' | 'frame' | 'frames' | 'width' | 'height' | 'samples' | 'fps' | 'denoise' | 'seed' | 'transparent' | 'gpus' | 'preview'> {
    const given = (value: unknown): boolean => value !== undefined && value !== null && value !== '';
    const int = (name: string, low: number, high: number): number | null => {
      const value = body[name];
      if (!given(value)) return null;
      const n = Number(value);
      if (!Number.isInteger(n) || n < low || n > high) throw unprocessable(`${name} must be a whole number from ${low} to ${high}`, name);
      return n;
    };
    const bool = (name: string, fallback: boolean): boolean => {
      const value = body[name];
      if (!given(value)) return fallback;
      if (value === true || value === 'true') return true;
      if (value === false || value === 'false') return false;
      throw unprocessable(`${name} must be true or false`, name);
    };
    const preview = bool('preview', false);
    const modeRaw = given(body.mode) ? String(body.mode) : 'still';
    if (!(RENDER_MODES as readonly string[]).includes(modeRaw)) throw unprocessable(`mode must be one of: ${RENDER_MODES.join(', ')}`, 'mode');
    // A preview is one still picture whatever else was asked.
    const mode = preview ? 'still' : (modeRaw as RenderMode);
    const formats: readonly string[] = mode === 'still' ? RENDER_STILL_FORMATS : RENDER_ANIMATION_FORMATS;
    const formatRaw = given(body.format) ? String(body.format).toLowerCase() : (formats[0] as string);
    if (!formats.includes(formatRaw)) throw unprocessable(`format of a ${mode} must be one of: ${formats.join(', ')}`, 'format');
    const format = formatRaw as RenderFormat;
    const frame = int('frame', 0, RENDER_LIMITS.max_frame_number);
    const frames = { start: int('frame_start', 0, RENDER_LIMITS.max_frame_number) ?? undefined, end: int('frame_end', 0, RENDER_LIMITS.max_frame_number) ?? undefined, step: int('frame_step', 1, 1000) ?? undefined };
    if (frames.start !== undefined && frames.end !== undefined && frames.end < frames.start) throw unprocessable('frame_end must not be before frame_start', 'frame_end');
    if (mode === 'animation' && frames.start !== undefined && frames.end !== undefined) {
      const count = renderFrameList({ start: frames.start, end: frames.end, step: frames.step ?? 1 }).length;
      const most = Math.min(settings.max_frames, RENDER_LIMITS.max_frames);
      if (count > most) throw unprocessable(`An animation may have at most ${most} frames; this one has ${count}`, 'frame_end');
    }
    const width = int('width', RENDER_LIMITS.min_side, RENDER_LIMITS.max_side);
    const height = int('height', RENDER_LIMITS.min_side, RENDER_LIMITS.max_side);
    const samples = int('samples', RENDER_LIMITS.samples[0], RENDER_LIMITS.samples[1]);
    const fps = int('fps', RENDER_LIMITS.fps[0], RENDER_LIMITS.fps[1]);
    const seed = int('seed', 0, 2 ** 31 - 1);
    const gpusAsked = int('gpus', 1, 64);
    if (gpusAsked !== null && gpusAsked > maxGpus) throw unprocessable(`gpus must be from 1 to ${maxGpus} on this server`, 'gpus');
    // A preview is one GPU; an EXR still is never split (strips are joined as 8-bit pictures).
    const fallback = mode === 'animation' ? Math.min(settings.default_gpus, maxGpus) : 1;
    let gpus = preview ? 1 : (gpusAsked ?? fallback);
    if (mode === 'still' && format === 'exr') gpus = 1;
    return {
      mode, format, frame, frames, width, height, samples, fps, seed, preview, gpus: Math.max(1, gpus),
      denoise: bool('denoise', true), transparent: bool('transparent', false),
    };
  }

  // ---- the preparer ---------------------------------------------------------------------------------------

  private callerOf(record: JobRecord, cls: PriorityClass): Caller {
    let principal: Principal | null = null;
    if (record.keyId) {
      const key = this.api.ctx.keys.get(record.keyId);
      // The render counted once against the key's daily quota; its pieces do not count again.
      if (key) principal = { kind: 'key', key: { ...this.api.ctx.keys.cap(key), daily_job_quota: 0 } };
    } else if (record.userId) {
      const user = this.api.ctx.users.get(record.userId);
      if (user && !user.disabled) principal = { kind: 'session', user, sessionHash: '', csrf: '', expiresAt: 0 };
    }
    return { principal, cls: this.jobs.classFor(principal, cls), incognito: null };
  }

  private child(record: JobRecord, caller: Caller, spec: RenderSpec, op: 'scene' | 'render', workerSpec: Record<string, unknown>, step: string): JobRecord {
    const internals = this.internals();
    return this.jobs.submit({
      id: this.jobs.newId('render'), kind: 'render', model: RENDER_MODEL, op: internals.op(RENDER_MODEL, op), spec: internals.spec(RENDER_MODEL, op, workerSpec, {}),
      public: { for: 'render', step },
      meta: { hidden: true, parent_id: record.id, logical_op: op, render_step: step, ...(spec.exclude_gpus.length ? { gpu: { exclude_gpus: spec.exclude_gpus } } : {}) },
      principal: caller.principal, owner: { keyId: record.keyId, userId: record.userId }, cls: caller.cls, incognito: null,
    });
  }

  private drop(id: string | undefined): void {
    try {
      const job = id ? this.jobs.get(id) : null;
      if (job && !this.jobs.isActive(job.id)) this.jobs.remove(job);
    } catch {
      // a step that cannot be removed now stays hidden
    }
  }

  private async cancelAll(ids: Iterable<string>): Promise<void> {
    await Promise.all([...ids].map((id) => (this.jobs.isActive(id) ? this.jobs.cancel(id).catch(() => undefined) : undefined)));
  }

  async prepare(record: JobRecord): Promise<Record<string, unknown>> {
    const started = Date.now();
    const spec = record.params.spec as unknown as RenderSpec;
    const progress = structuredClone(record.params.meta.render as RenderProgress);
    const steps = structuredClone((record.params.meta.render_steps as { prepare?: string; pieces?: Record<string, string> } | undefined) ?? {});
    steps.pieces ??= {};
    const save = (): void => {
      this.jobs.patchMeta(record, { render: progress, render_steps: steps });
    };
    const caller = this.callerOf(record, spec.queue_class);
    const dir = this.jobs.dirOf(record);
    const work = join(dir, 'work');
    mkdirSync(work, { recursive: true });
    const cancelled = (): boolean => this.jobs.cancelRequested(record.id);
    const run = async (args: string[], what: string, timeoutMs = 30 * 60_000): Promise<void> => {
      const result = await ffmpeg(args, { timeoutMs });
      if (result.code === null) throw new ApiError(503, 'model_unavailable', 'Rendering needs ffmpeg to join the pieces, and it is not installed on this server');
      if (result.code !== 0) throw new ApiError(500, 'upstream_error', `${what} failed${result.stderr ? `: ${result.stderr.trim().split('\n').pop()}` : ''}`);
    };

    // 1. The scene, once: a restart finds scene.blend in the work folder.
    const sceneBlend = join(work, 'scene.blend');
    const sceneJson = join(work, 'scene.json');
    if (!existsSync(sceneBlend)) {
      progress.stage = 'scene';
      save();
      this.jobs.progress(record.id, 0.01, 'Opening the scene');
      let job = steps.prepare ? this.jobs.get(steps.prepare) : null;
      if (!job || job.state === 'failed' || job.state === 'cancelled') {
        job = this.child(record, caller, spec, 'scene', prepareSpec(spec), 'scene');
        steps.prepare = job.id;
        save();
      }
      const done = await this.waitOne(record, job.id, 'Opening the scene', 0.01, 0.05);
      const blendOut = this.jobs.file(done, 'scene.blend');
      if (!blendOut) throw new ApiError(502, 'upstream_error', 'The scene step made no scene.blend');
      copyFileSync(blendOut, sceneBlend);
      const info = this.jobs.file(done, 'scene.json');
      writeFileSync(sceneJson, info ? readFileSync(info, 'utf8') : '{}');
      this.drop(done.id);
      delete steps.prepare;
      save();
    }
    const scene = parseSceneInfo(existsSync(sceneJson) ? readFileSync(sceneJson, 'utf8') : null);
    if (scene.camera === false) throw new ApiError(422, 'invalid_request', 'The scene has no camera: add one (bpy.ops.object.camera_add) and make it the scene camera (scene.camera = ...)');
    const resolved = resolveRender(spec, scene);
    const frameCount = spec.mode === 'animation' ? renderFrameList(resolved.frames).length : 1;
    const most = Math.min(this.settings().max_frames, RENDER_LIMITS.max_frames);
    if (frameCount > most) throw new ApiError(422, 'invalid_request', `An animation may have at most ${most} frames; the scene's range ${resolved.frames.start}-${resolved.frames.end} has ${frameCount}. Send frame_start and frame_end`);
    if (cancelled()) throw new ApiError(409, 'conflict', 'cancelled');

    // 2. The pieces, at most `gpus` queued at a time.
    const pieces: RenderPiece[] = spec.mode === 'animation' ? planRenderFrames(resolved.frames, spec.gpus) : planRenderStrips(resolved.height, spec.gpus);
    Object.assign(progress, { stage: 'rendering', pieces: pieces.length, frames: frameCount, width: resolved.width, height: resolved.height });
    const ext = IMAGE_EXT[spec.format] ?? 'png';
    const pieceDir = (n: number): string => join(work, `piece-${String(n).padStart(4, '0')}`);
    const finished = (n: number): boolean => existsSync(join(pieceDir(n), '.done'));
    progress.done = pieces.filter((piece) => finished(piece.index)).length;
    save();
    const used = new Set<number>(progress.gpus_used);
    const running = new Map<number, string>();
    const pieceProgress = new Map<number, number>();
    const report = (): void => {
      const partial = [...pieceProgress.values()].reduce((sum, value) => sum + value, 0);
      const fraction = 0.05 + 0.85 * ((progress.done + partial) / Math.max(1, pieces.length));
      const what = spec.mode === 'animation' ? `${frameCount} frames` : `${resolved.width}x${resolved.height}`;
      const waiting = [...running.keys()].filter((n) => this.jobs.get(running.get(n) as string)?.state !== 'running').length;
      const message = `Rendering ${what}: ${progress.done} of ${pieces.length} pieces done, ${running.size - waiting} running${waiting ? `, ${waiting} waiting for a GPU` : ''}${used.size ? ` (GPUs ${[...used].sort((a, b) => a - b).join(', ')})` : ''}`;
      this.jobs.progress(record.id, Math.min(0.9, fraction), message);
    };
    const collect = (n: number, done: JobRecord): void => {
      const piece = pieces[n] as RenderPiece;
      const images = pieceImages(done, this.jobs.dirOf(done), ext);
      const expected = piece.kind === 'frames' ? piece.count : 1;
      if (images.length !== expected) throw new ApiError(502, 'upstream_error', `Piece ${n + 1} made ${images.length} picture${images.length === 1 ? '' : 's'}, ${expected} expected`);
      const target = pieceDir(n);
      rmSync(target, { recursive: true, force: true });
      mkdirSync(target, { recursive: true });
      images.forEach((file, index) => copyFileSync(file, join(target, `${String(index).padStart(5, '0')}.${ext}`)));
      writeFileSync(join(target, '.done'), '');
      if (done.gpu !== null) used.add(done.gpu);
      progress.gpus_used = [...used].sort((a, b) => a - b);
    };
    const todo = pieces.map((piece) => piece.index).filter((n) => !finished(n));
    try {
      while (todo.length || running.size) {
        if (cancelled()) throw new ApiError(409, 'conflict', 'cancelled');
        while (todo.length && running.size < spec.gpus) {
          const n = todo.shift() as number;
          let job = steps.pieces[String(n)] ? this.jobs.get(steps.pieces[String(n)] as string) : null;
          if (!job || job.state === 'failed' || job.state === 'cancelled') {
            job = this.child(record, caller, spec, 'render', pieceSpec(spec, sceneBlend, resolved, pieces[n] as RenderPiece), `piece ${n + 1}`);
            steps.pieces[String(n)] = job.id;
          }
          running.set(n, job.id);
        }
        progress.running = running.size;
        save();
        report();
        // Wait a second on the oldest; look at all of them each round.
        const [first] = running.values();
        try {
          await this.jobs.wait(first as string, 1000);
        } catch (error) {
          if (!(error instanceof ApiError) || error.status !== 504) throw error;
        }
        if (Date.now() - started > WAIT_MS) throw new ApiError(504, 'upstream_error', 'The render took too long');
        for (const [n, id] of [...running]) {
          const live = this.jobs.get(id);
          if (!live) throw new ApiError(502, 'upstream_error', `Piece ${n + 1} went away`);
          if (live.gpu !== null) used.add(live.gpu);
          if (live.state === 'running') pieceProgress.set(n, live.progress);
          if (live.state === 'succeeded') {
            collect(n, live);
            running.delete(n);
            pieceProgress.delete(n);
            this.drop(id);
            delete steps.pieces[String(n)];
            progress.done += 1;
          } else if (live.state === 'failed' || live.state === 'cancelled') {
            throw new ApiError(502, 'upstream_error', `Piece ${n + 1} of ${pieces.length} ${live.state}: ${live.error?.message ?? live.state}`);
          }
        }
        progress.gpus_used = [...used].sort((a, b) => a - b);
      }
    } catch (error) {
      await this.cancelAll(running.values());
      throw error;
    }
    progress.running = 0;
    save();

    // 3. Join.
    progress.stage = 'joining';
    save();
    this.jobs.progress(record.id, 0.92, 'Joining the pieces');
    const files: JobFile[] = [];
    const entry = (name: string, kind: string, mime: string): JobFile => ({ name, kind, bytes: statSync(join(dir, name)).size, mime });
    const mime: Record<string, string> = { png: 'image/png', jpg: 'image/jpeg', exr: 'image/x-exr' };
    if (spec.mode === 'still') {
      const out = join(dir, `image.${ext}`);
      const strips = pieces as RenderStripPiece[];
      const images = strips.map((strip) => join(pieceDir(strip.index), `00000.${ext}`));
      if (strips.length === 1) copyFileSync(images[0] as string, out);
      else {
        const tmp = join(work, `stacked.${ext}`);
        await run(stackArgs(images, strips, resolved.width, tmp), 'Joining the strips');
        renameSync(tmp, out);
      }
      files.push(entry(`image.${ext}`, 'image', mime[ext] ?? 'application/octet-stream'));
      if (ext !== 'exr') {
        await run(['-y', '-v', 'error', '-nostdin', '-i', out, '-vf', 'scale=min(1280\\,iw):-2', '-frames:v', '1', '-q:v', '3', join(dir, 'poster.jpg')], 'Writing the poster', 120_000);
        if (existsSync(join(dir, 'poster.jpg'))) files.push(entry('poster.jpg', 'poster', 'image/jpeg'));
      }
    } else {
      // Every frame in order, numbered from 0, for ffmpeg and the zip.
      const framesDir = join(work, 'frames');
      rmSync(framesDir, { recursive: true, force: true });
      mkdirSync(framesDir, { recursive: true });
      const list = renderFrameList(resolved.frames);
      for (const piece of pieces) {
        if (piece.kind !== 'frames') continue;
        for (let k = 0; k < piece.count; k += 1) {
          copyFileSync(join(pieceDir(piece.index), `${String(k).padStart(5, '0')}.${ext}`), join(framesDir, `${String(piece.offset + k).padStart(5, '0')}.${ext}`));
        }
      }
      if (spec.format === 'mp4') {
        this.jobs.progress(record.id, 0.94, 'Writing the video');
        await run(videoArgs(join(framesDir, '%05d.png'), resolved.fps, join(dir, 'video.mp4')), 'Writing the video', 60 * 60_000);
        files.push(entry('video.mp4', 'video', 'video/mp4'));
      }
      this.jobs.progress(record.id, 0.97, 'Zipping the frames');
      const zipName = 'frames.zip';
      const names = readdirSync(framesDir).filter((name) => name.endsWith(`.${ext}`)).sort();
      await pipeline(
        zipStream(names.map((name, index) => ({ path: `frame-${String(list[index] ?? index).padStart(5, '0')}.${ext}`, data: async () => createReadStream(join(framesDir, name)) }))),
        createWriteStream(join(dir, zipName)),
      );
      files.push(entry(zipName, 'frames', 'application/zip'));
      if (ext !== 'exr') {
        const first = join(framesDir, names[0] as string);
        await run(['-y', '-v', 'error', '-nostdin', '-f', 'image2', '-i', first, '-vf', 'scale=min(1280\\,iw):-2', '-frames:v', '1', '-q:v', '3', join(dir, 'poster.jpg')], 'Writing the poster', 120_000);
        if (existsSync(join(dir, 'poster.jpg'))) files.push(entry('poster.jpg', 'poster', 'image/jpeg'));
      }
    }
    copyFileSync(sceneJson, join(dir, 'scene.json'));
    files.push(entry('scene.json', 'data', 'application/json'));
    rmSync(work, { recursive: true, force: true });
    progress.stage = 'done';
    this.jobs.patchMeta(record, { render: progress, render_steps: null });
    const elapsed = Math.round((Date.now() - started) / 100) / 10;
    return {
      [PREPARED_RESULT]: {
        files,
        metadata: {
          mode: spec.mode, format: spec.format, width: resolved.width, height: resolved.height, samples: resolved.samples,
          ...(spec.mode === 'animation' ? { frame_start: resolved.frames.start, frame_end: resolved.frames.end, frame_step: resolved.frames.step, frames: frameCount, fps: resolved.fps, duration: Math.round((frameCount / resolved.fps) * 100) / 100 } : { frame: resolved.frame }),
          pieces: pieces.length, gpus: spec.gpus, gpus_used: progress.gpus_used, preview: spec.preview, denoise: spec.denoise, seed: spec.seed,
          device: spec.device, engine: 'CYCLES', blender: scene.blender ?? null, elapsed_seconds: elapsed, finished_at: nowS(),
        },
      },
    };
  }

  /** Wait for one step, passing its progress on, and stop it when the render is cancelled. */
  private async waitOne(record: JobRecord, id: string, what: string, from: number, to: number): Promise<JobRecord> {
    const deadline = Date.now() + WAIT_MS;
    for (;;) {
      if (this.jobs.cancelRequested(record.id)) {
        await this.cancelAll([id]);
        throw new ApiError(409, 'conflict', 'cancelled');
      }
      try {
        const done = await this.jobs.wait(id, 1000);
        if (done.state !== 'succeeded') throw new ApiError(done.error?.code === 'invalid_request' ? 422 : 502, done.error?.code === 'invalid_request' ? 'invalid_request' : 'upstream_error', `${what} failed: ${done.error?.message ?? done.state}`);
        return done;
      } catch (error) {
        if (!(error instanceof ApiError) || error.status !== 504) throw error;
        if (Date.now() > deadline) throw new ApiError(504, 'upstream_error', `${what} took too long`);
        const live = this.jobs.get(id);
        if (live) {
          const waiting = live.state !== 'running';
          this.jobs.progress(record.id, from + (to - from) * (waiting ? 0 : live.progress), waiting ? `${what}: waiting for a GPU` : what);
        }
      }
    }
  }
}

export function renderRoutes(api: Api, service: RenderService): RouteDef[] {
  const routes: RouteDef[] = [];
  const surfaces: { prefix: string; profiles: readonly ProfileSelector[] }[] = [{ prefix: '', profiles: API_PROFILES }];
  for (const { prefix, profiles } of surfaces) {
    routes.push({ method: 'GET', path: `${prefix}/v1/renders`, profiles, auth: { scope: 'render' }, dialect: 'moonpie', handler: () => service.info() });
    routes.push({
      method: 'POST', path: `${prefix}/v1/renders`, profiles, auth: { scope: 'render' }, dialect: 'moonpie', generation: true,
      // base64 in JSON is a third larger than the file
      bodyLimit: Math.ceil((RENDER_LIMITS.blend_mb + 2) * MIB * 1.4) + RENDER_LIMITS.script_chars * 4,
      handler: async (rc) => api.created(rc, null, [await service.create(rc, rc.principal as Principal)]),
    });
  }
  return routes;
}

export const isRenderJob = (record: JobRecord): boolean => record.kind === 'render' && record.params.meta.logical_op === 'render' && isRecord(record.params.meta.render);
