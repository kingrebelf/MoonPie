import { existsSync, mkdtempSync, mkdirSync, readFileSync, readdirSync, rmSync, statSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import {
  VIDEO_EXTEND_MODES, VIDEO_EXTEND_OVERLAP, VIDEO_JOIN_LIMITS, extendInfoOf, videoFramesFor,
  type VideoExtendInfo, type VideoExtendMode, type VideoJoinInfo,
} from '@moonpie/shared';
import { principalActor, type Principal } from '../auth/principal.js';
import { ApiError } from '../http/errors.js';
import { API_PROFILES, type ProfileSelector, type RouteContext, type RouteDef } from '../http/registry.js';
import { refuseInIncognito } from '../incognito.js';
import { isRecord, nowS } from '../util/misc.js';
import type { Api } from './api.js';
import type { JobRecord } from './jobs.js';
import { VIDEO_FPS } from './kinds.js';
import { ffmpeg } from './media.js';

/**
 * "Extend this clip" and "join clips" (docs/VIDEO-EXTEND.md). Both build on what exists: an extension is an ordinary
 * `POST /v1/videos` job whose opening keyframes are the end of another clip (the video worker keeps keyframe frames
 * as given and generates the rest: workers/video/video_engine.py `build_inputs`), and a join is a finished video job
 * this server writes itself with ffmpeg, without a worker or a GPU.
 */

const unprocessable = (message: string): ApiError => new ApiError(422, 'invalid_request', message);
const body = (rc: RouteContext): Record<string, unknown> => (isRecord(rc.req.body) ? rc.req.body : {});
const param = (rc: RouteContext): string => (rc.req.params as Record<string, string | undefined>).id ?? '';
/** At most this many joins run at once on this server (each is one ffmpeg encode), and one per key or user. */
const MAX_JOINS = 2;
/** ffmpeg threads per join: keeps a join from taking every core of a machine that also serves models. */
const JOIN_THREADS = '4';
/** The callers (`principalActor`) whose join is running. */
const joining = new Set<string>();

/** The finished video job the caller may see, or a 404 / 409. */
function finishedClip(api: Api, principal: Principal, id: string): JobRecord {
  const record = api.job(principal, id, ['video'], 'Unknown video id');
  if (record.state !== 'succeeded') throw new ApiError(409, 'conflict', 'This video is not finished yet');
  return record;
}

function frameCount(record: JobRecord): number | null {
  const value = record.params.result.frames ?? record.params.public.num_frames;
  return typeof value === 'number' && Number.isFinite(value) && value > 0 ? value : null;
}

const dataUrl = (bytes: Buffer): string => `data:image/png;base64,${bytes.toString('base64')}`;

/**
 * The last `count` frames of a clip as PNGs, oldest first. Reads only the final two seconds and turns them around,
 * so it works without knowing how many frames the clip has.
 */
export async function trailingFrames(video: string, count: number): Promise<Buffer[]> {
  const dir = mkdtempSync(join(tmpdir(), 'moonpie-extend-'));
  try {
    const result = await ffmpeg(['-v', 'error', '-nostdin', '-sseof', '-2', '-i', video, '-vf', `reverse,select='lt(n\\,${count})'`, '-fps_mode', 'passthrough', '-frames:v', String(count), join(dir, 'f%02d.png')], { timeoutMs: 60_000 });
    if (result.code === null) throw new ApiError(503, 'model_unavailable', 'ffmpeg is not installed on this server: use mode "last_frame"');
    const files = readdirSync(dir).filter((name) => /^f\d+\.png$/.test(name)).sort();
    if (result.code !== 0 || files.length === 0) throw new ApiError(500, 'upstream_error', `Could not read the last frames of the clip${result.stderr ? `: ${result.stderr.trim().split('\n').pop()}` : ''}`);
    // f01 is the very last frame: put them back in playing order.
    return files.map((name) => readFileSync(join(dir, name))).reverse();
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}

/** `POST /v1/jobs/{id}/extend`: one to four new clips that carry on where this one ends. */
export async function extendClip(api: Api, rc: RouteContext, principal: Principal): Promise<JobRecord[]> {
  const parent = finishedClip(api, principal, param(rc));
  const input = body(rc);
  // A clip kept in incognito must not seed a library clip (its frames would outlive the incognito session).
  if (api.jobs.isIncognito(parent.id) && !rc.incognito) throw new ApiError(409, 'incognito_unavailable', 'This clip is incognito: extend it from the incognito tab');
  const mode = (input.mode === undefined || input.mode === null ? 'last_frame' : String(input.mode)) as VideoExtendMode;
  if (!VIDEO_EXTEND_MODES.includes(mode)) throw unprocessable('mode must be last_frame or smooth');
  let overlap = 1;
  if (mode === 'smooth') {
    const raw = input.overlap ?? VIDEO_EXTEND_OVERLAP.default;
    if (typeof raw !== 'number' || !Number.isInteger(raw) || raw < VIDEO_EXTEND_OVERLAP.min || raw > VIDEO_EXTEND_OVERLAP.max) throw unprocessable(`overlap must be a whole number from ${VIDEO_EXTEND_OVERLAP.min} to ${VIDEO_EXTEND_OVERLAP.max}`);
    overlap = raw;
  }
  for (const field of ['image', 'keyframes'] as const) {
    if (input[field] !== undefined && input[field] !== null) throw unprocessable(`${field} cannot be sent here: the start of the new clip is the end of this one`);
  }
  const pub = parent.params.public;
  const seconds = input.seconds ?? (typeof pub.seconds === 'number' ? Math.max(1, Math.min(5, pub.seconds)) : 5);
  if (typeof seconds !== 'number' || !Number.isFinite(seconds) || seconds < 1 || seconds > 5) throw unprocessable('seconds must be a number from 1 to 5');

  let frames: Buffer[];
  if (mode === 'last_frame') {
    const last = api.jobs.file(parent, 'last.png');
    if (!last) throw new ApiError(404, 'not_found', 'This clip has no final frame to start from');
    frames = [readFileSync(last)];
  } else {
    const video = api.jobs.file(parent, 'video.mp4');
    if (!video) throw new ApiError(404, 'not_found', 'This clip has no video file');
    frames = await trailingFrames(video, overlap);
    overlap = frames.length;
  }
  const total = videoFramesFor(seconds);
  // Keyframe i at frame i exactly: the worker maps position p to round(p * (frames - 1)).
  const keyframes = frames.map((bytes, index) => ({ image: dataUrl(bytes), position: index / (total - 1) }));

  const before = extendInfoOf(pub);
  const info: VideoExtendInfo = { of: parent.id, mode, overlap, sequence_id: before?.sequence_id ?? parent.id, index: (before?.index ?? 0) + 1 };
  const base = String((parent.params.meta.name as string | null | undefined) || pub.prompt || 'Clip').replace(/ · part \d+$/, '').slice(0, 60);
  const pick = (field: string): unknown => (input[field] === undefined ? pub[field] : input[field]);
  const request: Record<string, unknown> = {
    prompt: input.prompt === undefined || input.prompt === null || input.prompt === '' ? pub.prompt : input.prompt,
    negative_prompt: pick('negative_prompt') ?? '',
    keyframes,
    references: [],
    resolution: pub.resolution ?? '480p',
    // The same frame size as the clip it continues, so the two can be joined without scaling.
    aspect: pub.aspect ?? 'auto',
    seconds,
    quality: pick('quality'),
    guidance: pick('guidance'),
    conditioning_scale: pick('conditioning_scale'),
    seed: input.seed ?? null,
    variations: input.variations ?? 1,
    name: input.name === undefined || input.name === null || input.name === '' ? `${base} · part ${info.index + 1}` : input.name,
  };
  if (input.steps !== undefined) request.steps = input.steps;
  const made = api.gen.videos(api.caller(rc, principal), request);
  for (const record of made) {
    record.params.public = { ...record.params.public, mode: 'extend', extend: info };
    api.jobs.patchMeta(record, { parent_id: parent.id, logical_op: 'extend' });
  }
  return made;
}

/** The ffmpeg arguments of a join: every clip trimmed, scaled to the first one's size, then concatenated. */
export function joinArgs(inputs: string[], trims: number[], width: number, height: number, out: string): string[] {
  const chains = inputs.map((_file, index) => {
    const trim = trims[index] ?? 0;
    const cut = trim > 0 ? `trim=start_frame=${trim},setpts=PTS-STARTPTS,` : '';
    return `[${index}:v]${cut}fps=${VIDEO_FPS},scale=${width}:${height}:force_original_aspect_ratio=decrease,pad=${width}:${height}:(ow-iw)/2:(oh-ih)/2,setsar=1,format=yuv420p[v${index}]`;
  });
  const graph = `${chains.join(';')};${inputs.map((_f, index) => `[v${index}]`).join('')}concat=n=${inputs.length}:v=1:a=0[out]`;
  return [
    '-y', '-v', 'error', '-nostdin',
    ...inputs.flatMap((file) => ['-i', file]),
    '-filter_complex', graph, '-map', '[out]', '-an',
    '-c:v', 'libx264', '-preset', 'veryfast', '-crf', '18', '-pix_fmt', 'yuv420p', '-movflags', '+faststart', '-threads', JOIN_THREADS,
    out,
  ];
}

/** `POST /v1/videos/join`: one new finished video made of 2 to 12 finished clips. */
export async function joinClips(api: Api, rc: RouteContext, principal: Principal): Promise<JobRecord> {
  refuseInIncognito(rc, 'A joined video');
  const input = body(rc);
  if (!Array.isArray(input.ids) || input.ids.some((id) => typeof id !== 'string')) throw unprocessable('ids must be a list of video ids');
  const ids = input.ids as string[];
  if (ids.length < VIDEO_JOIN_LIMITS.min || ids.length > VIDEO_JOIN_LIMITS.max) throw unprocessable(`Join ${VIDEO_JOIN_LIMITS.min} to ${VIDEO_JOIN_LIMITS.max} clips`);
  if (input.name !== undefined && input.name !== null && (typeof input.name !== 'string' || input.name.length > 80)) throw unprocessable('name must be a string of at most 80 characters');
  if (input.trim_overlap !== undefined && input.trim_overlap !== null && typeof input.trim_overlap !== 'boolean') throw unprocessable('trim_overlap must be true or false');
  const trimOverlap = input.trim_overlap !== false;
  const clips = ids.map((id) => finishedClip(api, principal, id));
  if (clips.some((clip) => api.jobs.isIncognito(clip.id))) throw new ApiError(409, 'incognito_unavailable', 'Incognito clips cannot be joined');
  const files = clips.map((clip) => {
    const file = api.jobs.file(clip, 'video.mp4');
    if (!file) throw new ApiError(404, 'not_found', `${clip.id} has no video file`);
    return file;
  });
  // A continuation repeats the end of the clip right before it: drop those frames so the motion does not stutter.
  const trims = clips.map((clip, index) => {
    const info = extendInfoOf(clip.params.public);
    return trimOverlap && index > 0 && info && info.of === clips[index - 1]?.id ? info.overlap : 0;
  });
  const first = clips[0] as JobRecord;
  const width = Number(first.params.public.width) || 832;
  const height = Number(first.params.public.height) || 480;

  // A join is a job like any other for the caller's daily quota and the video queue limit (no model is needed).
  api.jobs.admit(principal, 'video', 'video', 1, undefined, { model: false });
  const actor = principalActor(principal);
  if (joining.has(actor)) throw new ApiError(429, 'rate_limited', 'Your other join is still running; try again when it is done', { retryAfterS: 10 });
  if (joining.size >= MAX_JOINS) throw new ApiError(429, 'rate_limited', 'Other joins are running on this server; try again in a moment', { retryAfterS: 10 });
  joining.add(actor);
  const id = api.jobs.newId('video');
  const dir = api.jobs.dir('video', id);
  mkdirSync(dir, { recursive: true });
  const started = nowS();
  try {
    const out = join(dir, 'video.mp4');
    const encoded = await ffmpeg(joinArgs(files, trims, width, height, out), { timeoutMs: 300_000 });
    if (encoded.code === null) throw new ApiError(503, 'model_unavailable', 'ffmpeg is not installed on this server, so clips cannot be joined');
    if (encoded.code !== 0) throw new ApiError(500, 'upstream_error', `Could not join the clips${encoded.stderr ? `: ${encoded.stderr.trim().split('\n').pop()}` : ''}`);
    await ffmpeg(['-y', '-v', 'error', '-nostdin', '-i', out, '-frames:v', '1', '-q:v', '3', join(dir, 'poster.jpg')], { timeoutMs: 60_000 });
    await ffmpeg(['-y', '-v', 'error', '-nostdin', '-sseof', '-1', '-i', out, '-update', '1', join(dir, 'last.png')], { timeoutMs: 60_000 });
  } catch (error) {
    rmSync(dir, { recursive: true, force: true });
    throw error;
  } finally {
    joining.delete(actor);
  }

  const counts = clips.map(frameCount);
  const frames = counts.every((count) => count !== null) ? counts.reduce<number>((sum, count, index) => sum + (count as number) - (trims[index] ?? 0), 0) : null;
  const duration = frames !== null ? Math.round((frames / VIDEO_FPS) * 100) / 100 : null;
  const outputs = [
    { name: 'video.mp4', kind: 'video', mime: 'video/mp4' },
    { name: 'poster.jpg', kind: 'poster', mime: 'image/jpeg' },
    { name: 'last.png', kind: 'last_frame', mime: 'image/png' },
  ].filter((file) => existsSync(join(dir, file.name))).map((file) => ({ ...file, bytes: statSync(join(dir, file.name)).size }));
  const joined: VideoJoinInfo = { ids, trimmed: trims };
  const pub = first.params.public;
  const name = typeof input.name === 'string' && input.name.trim() ? input.name.trim() : `${String((first.params.meta.name as string | null | undefined) || pub.prompt || 'Clips').replace(/ · part \d+$/, '').slice(0, 60)} · joined`;
  const params = {
    op: 'join',
    spec: {},
    public: { prompt: pub.prompt ?? '', mode: 'joined', width, height, aspect: pub.aspect ?? null, resolution: pub.resolution ?? null, fps: VIDEO_FPS, ...(frames !== null ? { num_frames: frames, seconds: duration } : {}), joined },
    meta: { name: name.slice(0, 80), favorite: false, logical_op: 'join' },
    lease: false,
    attempts: 1,
    files: outputs,
    result: { width, height, fps: VIDEO_FPS, ...(frames !== null ? { frames, duration } : {}) },
  };
  const keyId = principal.kind === 'key' ? principal.key.id : null;
  const userId = principal.kind === 'session' ? principal.user.id : null;
  const cls = api.jobs.classFor(principal);
  api.ctx.db.run(
    "INSERT INTO jobs (id, kind, model, state, class, key_id, user_id, progress, message, params, outputs, created_at, started_at, finished_at) VALUES (?, 'video', 'video', 'succeeded', ?, ?, ?, 1, 'complete', ?, ?, ?, ?, ?)",
    id, cls, keyId, userId, JSON.stringify(params), JSON.stringify(outputs.map((file) => file.name)), started, started, nowS(),
  );
  const record = api.jobs.get(id);
  if (!record) throw new ApiError(500, 'internal_error', 'the joined video was not recorded');
  return record;
}

/**
 * `GET /v1/jobs/{id}/sequence`: the run of clips this one belongs to. The chain from the first clip down to this one,
 * then this one's own continuations, every clip one the caller may see.
 */
export function clipSequence(api: Api, principal: Principal, id: string): Record<string, unknown> {
  const record = api.job(principal, id, ['video'], 'Unknown video id');
  const visible = (candidate: string): JobRecord | null => {
    const found = api.jobs.get(candidate);
    return found && found.kind === 'video' && api.jobs.visible(principal, found) ? found : null;
  };
  const up: JobRecord[] = [record];
  const seen = new Set([record.id]);
  for (let info = extendInfoOf(record.params.public); info && up.length < 200;) {
    const parent = seen.has(info.of) ? null : visible(info.of);
    if (!parent) break;
    seen.add(parent.id);
    up.unshift(parent);
    info = extendInfoOf(parent.params.public);
  }
  const sequenceId = extendInfoOf(record.params.public)?.sequence_id ?? record.id;
  // Continuations of this clip (library clips only: incognito clips have no row to search).
  const rows = api.ctx.db.all<{ id: string }>("SELECT id FROM jobs WHERE kind = 'video' AND json_extract(params, '$.public.extend.of') = ? ORDER BY created_at DESC LIMIT 50", record.id);
  const down = rows.map((row) => visible(row.id)).filter((clip): clip is JobRecord => clip !== null && !seen.has(clip.id));
  const clips = [...up, ...down];
  return {
    object: 'video.sequence',
    sequence_id: sequenceId,
    chain: up.map((clip) => clip.id),
    clips: clips.map((clip) => ({ ...api.view(clip), extend: extendInfoOf(clip.params.public) })),
  };
}

/**
 * The routes, on the main API (`/v1/...`) and on the focused Video studio page of a `studio:video` listener
 * (`/api/studio/v1/...`). Each needs the `video` scope; the jobs they read are the caller's own (admins: anyone's).
 */
export function videoExtendRoutes(api: Api): RouteDef[] {
  const routes: RouteDef[] = [];
  const surfaces: { prefix: string; profiles: readonly ProfileSelector[] }[] = [
    { prefix: '', profiles: API_PROFILES },
    { prefix: '/api/studio', profiles: ['studio:video'] },
  ];
  for (const { prefix, profiles } of surfaces) {
    const add = (method: RouteDef['method'], path: string, handler: (rc: RouteContext, principal: Principal) => unknown, options: { generation?: boolean } = {}): void => {
      routes.push({ method, path: `${prefix}${path}`, profiles, auth: { scope: 'video' }, dialect: 'moonpie', generation: options.generation, handler: (rc) => handler(rc, rc.principal as Principal) });
    };
    add('POST', '/v1/jobs/:id/extend', async (rc, who) => api.created(rc, null, await extendClip(api, rc, who)), { generation: true });
    add('POST', '/v1/videos/join', async (rc, who) => {
      const record = await joinClips(api, rc, who);
      void rc.reply.code(201);
      return api.view(record);
    });
    add('GET', '/v1/jobs/:id/sequence', (rc, who) => clipSequence(api, who, param(rc)));
  }
  return routes;
}
