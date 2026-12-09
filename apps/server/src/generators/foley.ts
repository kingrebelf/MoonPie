/**
 * Foley: "Add sound" on a video (docs/FOLEY.md, shared contract packages/shared/src/foley.ts).
 *
 *  - `GET  /v1/jobs/{id}/foley`       what can be done with this clip: engines, the cue sheet of a sounded clip;
 *  - `POST /v1/jobs/{id}/foley/cues`  the vision model reads a few frames and proposes a cue sheet; nothing is made;
 *  - `POST /v1/jobs/{id}/foley`       make it: answered at once with a NEW video job (`parent_id` the silent clip).
 *
 * The new job is a `video` job the server finishes itself (the preparer `foley`): every ticked cue is a hidden child
 * job of a sound engine (MOSS-SoundEffect for beds, Stable Audio 3 Small for hits, ACE-Step for a score), all asked
 * for at the same time; when they are done their sounds are kept in the new job's folder as `cue-<id>.wav`, mixed
 * with ffmpeg and put under the clip's own picture (copied, never encoded again). The original is never touched.
 *
 * Posting to a sounded clip changes it into another new clip: cues whose words, engine and length are unchanged
 * keep their sound (only the cue marked `redo`, or a changed one, is made again), so "redo one cue" costs one sound
 * and new levels cost none.
 */
import { copyFileSync, existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, statSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import {
  FOLEY_ENGINES, FOLEY_ENGINE_IDS, FOLEY_LIMITS, FoleyError, cleanFoleyCues, foleyInfoOf, foleySoundSeconds, parseCueSheet,
  type FoleyCue, type FoleyEngine, type FoleyInfo, type FoleyOptions, type FoleyProposal, type FoleyTakeCue, type LlmModel,
  llmSeesPictures,
} from '@moonpie/shared';
import { principalAllows, type Principal } from '../auth/principal.js';
import { ApiError } from '../http/errors.js';
import { API_PROFILES, type RouteContext, type RouteDef } from '../http/registry.js';
import { refuseInIncognito } from '../incognito.js';
import { randomId } from '../util/crypto.js';
import { errorMessage, isRecord, nowS } from '../util/misc.js';
import type { Api } from './api.js';
import { ffmpegReason, probeMedia, renderFfmpeg } from './ffmpeg-run.js';
import { PREPARED_RESULT, type JobFile, type JobRecord } from './jobs.js';
import { MUSIC_ENGINES, SOUND_ENGINES, type Caller } from './kinds.js';
import { ffmpeg } from './media.js';

export const FOLEY_PREPARER = 'foley';
/** How long the cues of one clip may take, queue and model loading included. */
const CUES_TIMEOUT_MS = 30 * 60_000;
const LLM_TIMEOUT_MS = 180_000;
/** Frames are sent this wide at most: enough to see what happens, small enough to read eight quickly. */
const FRAME_WIDTH = 512;
const MIX_RATE = 48000;

const unprocessable = (message: string, param?: string): ApiError => new ApiError(422, 'invalid_request', message, param ? { param } : {});
const body = (rc: RouteContext): Record<string, unknown> => (isRecord(rc.req.body) ? rc.req.body : {});
const param = (rc: RouteContext): string => (rc.req.params as Record<string, string | undefined>).id ?? '';
const round = (value: number): number => Math.round(value * 100) / 100;

const ENGINE_MODEL: Record<FoleyEngine, string> = { moss: SOUND_ENGINES.moss.model, sa3: SOUND_ENGINES.sa3.model, ace: MUSIC_ENGINES.ace.model };

/** `count` times spread over a clip, each in the middle of its share (never the very first or last frame). */
export function frameTimes(duration: number, count: number): number[] {
  const n = Math.max(1, Math.floor(count));
  return Array.from({ length: n }, (_unused, index) => round((duration * (index + 0.5)) / n));
}

/** What the vision model is asked: the frames with their times, and the JSON to answer with. */
export function cueSheetMessages(input: { duration: number; frames: { time: number; url: string }[]; prompt: string; score: boolean; maxCues: number }): { role: 'system' | 'user'; content: unknown }[] {
  const seen = input.frames.length > 0;
  const system = [
    'You are a film sound designer (a foley artist). The clip you are given is silent; you decide which sounds it needs.',
    seen
      ? `You are shown ${input.frames.length} frames of a ${input.duration} second clip, in order, each with its time.`
      : `You cannot see the clip. You are given the text prompt that made it (${input.duration} seconds long); go by that.`,
    'Answer with one JSON object and nothing else:',
    '{"saw": "two or three short sentences: what happens in the clip and when", "cues": [{"description": "...", "start": 0.0, "length": 5.0, "kind": "ambience", "loudness": "normal"}]}',
    'Rules for the cues:',
    `- First one "ambience" cue for the whole clip (start 0, length ${input.duration}): the background of the place.`,
    '- Then up to three "hit" cues for things that visibly happen (a door, a step, a splash), each at the moment it happens, with its own short length.',
    '- A second ambience is allowed when the place clearly has two layers (rain and distant thunder).',
    input.score ? '- Last, optionally, one "score" cue: a few words for a short piece of instrumental music that fits the mood.' : '- No music.',
    '- "description" is the sound itself in plain concrete words, as you would ask a sound effects library: what makes it, the material, near or far. No "sound of", no camera words, nothing that cannot be heard.',
    '- Only sounds whose source is in the picture or clearly implied by it. Do not invent events.',
    `- "start" and "length" are seconds inside 0 to ${input.duration}. "loudness" is soft, normal or loud. At most ${input.maxCues} cues.`,
  ].join('\n');
  const parts: unknown[] = [{ type: 'text', text: `Clip length: ${input.duration} s.${input.prompt ? ` The prompt that made it: "${input.prompt.slice(0, 600)}"` : ''}` }];
  for (const frame of input.frames) {
    parts.push({ type: 'text', text: `Frame at ${frame.time} s:` });
    parts.push({ type: 'image_url', image_url: { url: frame.url } });
  }
  return [{ role: 'system', content: system }, { role: 'user', content: seen ? parts : (parts[0] as { text: string }).text }];
}

export interface MixCue {
  file: string;
  start: number;
  end: number;
  gain_db: number;
}

/**
 * The ffmpeg arguments of the mix: every cue cut to its length, faded at both ends, set to its level and moved to
 * its moment; the clip's own sound under them when kept; a master level and limiter; cut to the clip's length. The
 * picture is copied as it is. Writes the video and, beside it, the soundtrack alone.
 */
export function foleyMixArgs(input: { video: string; cues: MixCue[]; original_db: number | null; master_db: number; duration: number; out: string; soundtrack: string }): string[] {
  const args = ['-y', '-v', 'error', '-nostdin', '-i', input.video];
  const parts: string[] = [];
  const labels: string[] = [];
  if (input.original_db !== null) {
    parts.push(`[0:a]aformat=sample_fmts=fltp:sample_rates=${MIX_RATE}:channel_layouts=stereo,volume=${input.original_db}dB[orig]`);
    labels.push('[orig]');
  }
  input.cues.forEach((cue, index) => {
    args.push('-i', cue.file);
    const length = Math.max(0.05, round(cue.end - cue.start));
    const fadeIn = round(Math.min(0.05, length / 4));
    const fadeOut = round(Math.min(0.3, length / 3));
    const delay = Math.round(cue.start * 1000);
    parts.push([
      `[${index + 1}:a]aformat=sample_fmts=fltp:sample_rates=${MIX_RATE}:channel_layouts=stereo`,
      `atrim=0:${length}`,
      `afade=t=in:st=0:d=${fadeIn}`,
      `afade=t=out:st=${round(length - fadeOut)}:d=${fadeOut}`,
      `volume=${cue.gain_db}dB`,
      `adelay=${delay}:all=1[c${index}]`,
    ].join(','));
    labels.push(`[c${index}]`);
  });
  const sum = labels.length === 1 ? `${labels[0]}anull` : `${labels.join('')}amix=inputs=${labels.length}:normalize=0:dropout_transition=0`;
  parts.push(`${sum},volume=${input.master_db}dB,alimiter=limit=0.891:attack=5:release=150:level=false,apad,atrim=0:${round(input.duration)},asplit=2[mx][st]`);
  args.push(
    '-filter_complex', parts.join(';'),
    '-map', '0:v:0', '-c:v', 'copy', '-map', '[mx]', '-c:a', 'aac', '-b:a', '192k', '-movflags', '+faststart', '-t', String(round(input.duration)), input.out,
    '-map', '[st]', '-c:a', 'pcm_s16le', '-ar', String(MIX_RATE), input.soundtrack,
  );
  return args;
}

/** Whether a cue of a new request can keep the sound a sounded clip already has for it. */
export function keepsSound(cue: FoleyCue & { redo: boolean }, previous: FoleyTakeCue | undefined): boolean {
  if (!previous || cue.redo || previous.sound === 'waiting') return false;
  if (previous.description !== cue.description || previous.engine !== cue.engine) return false;
  // A cue may be moved freely; a longer or shorter one needs a sound of the new length.
  return Math.abs(previous.end - previous.start - (cue.end - cue.start)) < 0.06;
}

interface FoleyMeta {
  /** The clip whose picture is used (the silent original, or the sounded clip when the original is gone). */
  video_from: string;
  /** Child jobs by cue id, so a restart waits for them instead of making them twice. */
  children: Record<string, string>;
}

export class FoleyService {
  constructor(private readonly api: Api) {}

  private get jobs() {
    return this.api.jobs;
  }

  private settings() {
    return this.api.config().foley;
  }

  private installed(engine: FoleyEngine): boolean {
    const model = ENGINE_MODEL[engine];
    return this.api.pool.hasGenerator(model) && !this.api.pool.unhealthyReason(model);
  }

  /** The finished video the caller may see, with the silent clip it came from when it is a sounded one. */
  private clip(principal: Principal, id: string): { record: JobRecord; take: FoleyInfo | null; source: JobRecord | null } {
    const record = this.api.job(principal, id, ['video'], 'Unknown video id');
    if (record.params.meta.hidden === true) throw new ApiError(404, 'not_found', 'Unknown video id');
    const take = foleyInfoOf(record.params.public);
    let source: JobRecord | null = null;
    if (take) {
      const found = this.jobs.get(take.source_job_id);
      if (found && found.kind === 'video' && found.state === 'succeeded' && this.jobs.visible(principal, found) && this.jobs.file(found, 'video.mp4')) source = found;
    }
    return { record, take, source };
  }

  private async durationOf(record: JobRecord): Promise<{ duration: number; hasAudio: boolean }> {
    const file = this.jobs.file(record, 'video.mp4');
    if (!file) throw new ApiError(404, 'not_found', 'This clip has no video file');
    const probe = await probeMedia(file);
    if (!probe) throw new ApiError(503, 'model_unavailable', 'ffmpeg is not installed on this server, so sound cannot be added to clips');
    const told = record.params.result.duration ?? record.params.public.seconds;
    const duration = probe.duration ?? (typeof told === 'number' ? told : 0);
    if (!(duration > 0)) throw unprocessable('The length of this clip could not be read');
    return { duration: round(duration), hasAudio: probe.hasAudio };
  }

  /** The chat model that reads the frames for this caller: the configured one, else the default when it sees, else the first that does. */
  visionModel(principal: Principal): LlmModel | null {
    const models = this.api.ctx.models;
    const sees = (model: LlmModel | undefined): model is LlmModel => !!model && model.type === 'llama-server' && llmSeesPictures(model) && !model.embeddings;
    const allowed = (model: LlmModel): boolean => {
      try {
        this.api.ctx.llm.admit(principal, model.id, 'interactive');
        return true;
      } catch {
        return false;
      }
    };
    const configured = this.settings().vision_model;
    const candidates = configured ? [models.resolve(configured)] : [models.defaultModel(), ...models.list()];
    for (const model of candidates) if (sees(model) && allowed(model)) return model;
    return null;
  }

  private takesOf(principal: Principal, sourceId: string): FoleyOptions['takes'] {
    const rows = this.api.ctx.db.all<{ id: string }>("SELECT id FROM jobs WHERE kind = 'video' AND json_extract(params, '$.public.foley.source_job_id') = ? ORDER BY created_at DESC LIMIT 30", sourceId);
    return rows
      .map((row) => this.jobs.get(row.id))
      .filter((job): job is JobRecord => !!job && this.jobs.visible(principal, job))
      .map((job) => ({ job_id: job.id, name: (job.params.meta.name as string | null | undefined) ?? null, state: job.state, created_at: job.createdAt }));
  }

  /** `GET /v1/jobs/{id}/foley`. */
  async options(principal: Principal, id: string): Promise<FoleyOptions> {
    const { record, take, source } = this.clip(principal, id);
    const base = source ?? record;
    const engines = FOLEY_ENGINE_IDS.map((engine) => ({ ...FOLEY_ENGINES[engine], installed: this.installed(engine) }));
    const limits = { cues: this.settings().max_cues, description: FOLEY_LIMITS.description, gain_db: FOLEY_LIMITS.gain_db, master_db: FOLEY_LIMITS.master_db };
    const vision = this.visionModel(principal);
    const answer: FoleyOptions = {
      job_id: record.id, source_job_id: base.id, duration: 0, available: true, reason: null, engines,
      vision: { available: vision !== null, model: vision?.id ?? null }, has_audio: false, take, proposal: null,
      takes: this.takesOf(principal, base.id), limits, cue_urls: {},
    };
    const refuse = (reason: string): FoleyOptions => ({ ...answer, available: false, reason });
    if (record.state !== 'succeeded') return refuse('This clip is not finished yet.');
    if (!principalAllows(principal, 'sound')) return refuse('Adding sound uses the sound engines: your key or account needs the sound scope as well.');
    if (!engines.some((engine) => engine.installed)) return refuse('No sound engine is installed on this server (MOSS-SoundEffect, Stable Audio 3 or ACE-Step).');
    let measured: { duration: number; hasAudio: boolean };
    try {
      measured = await this.durationOf(base);
    } catch (error) {
      return refuse(errorMessage(error));
    }
    answer.duration = measured.duration;
    // A sounded clip's own sound is what is being replaced; only a clip that came with sound keeps it under the cues.
    answer.has_audio = measured.hasAudio && !foleyInfoOf(base.params.public);
    if (measured.duration > FOLEY_LIMITS.max_video_seconds) return refuse(`This clip is longer than ${FOLEY_LIMITS.max_video_seconds / 60} minutes.`);
    if (take) {
      for (const cue of take.cues) if (this.jobs.file(record, `cue-${cue.id}.wav`)) answer.cue_urls[cue.id] = `/v1/jobs/${record.id}/files/cue-${cue.id}.wav`;
    }
    const kept = base.params.meta.foley_proposal;
    if (isRecord(kept) && Array.isArray(kept.cues)) answer.proposal = { ...(kept as unknown as FoleyProposal), job_id: base.id, cached: true };
    return answer;
  }

  /** `count` frames of a clip as small JPEG data URLs with their times. */
  async frames(video: string, duration: number, count: number): Promise<{ time: number; url: string }[]> {
    const dir = mkdtempSync(join(tmpdir(), 'moonpie-foley-'));
    try {
      const times = frameTimes(duration, count);
      const shots = await Promise.all(times.map(async (time, index) => {
        const out = join(dir, `f${String(index).padStart(2, '0')}.jpg`);
        const result = await ffmpeg(['-y', '-v', 'error', '-nostdin', '-ss', String(time), '-i', video, '-frames:v', '1', '-vf', `scale='min(${FRAME_WIDTH},iw)':-2`, '-q:v', '5', out], { timeoutMs: 60_000 });
        if (result.code === null) throw new ApiError(503, 'model_unavailable', 'ffmpeg is not installed on this server, so the clip cannot be looked at');
        return result.code === 0 && existsSync(out) ? { time, url: `data:image/jpeg;base64,${readFileSync(out).toString('base64')}` } : null;
      }));
      return shots.filter((shot): shot is { time: number; url: string } => shot !== null);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  }

  /** One chat completion as `principal` (queued and accounted like a chat request). Tests replace this. */
  async ask(principal: Principal, model: string | undefined, messages: { role: string; content: unknown }[], incognito: boolean, signal: AbortSignal): Promise<{ text: string; model: string }> {
    const admission = this.api.ctx.llm.admit(principal, model, 'interactive');
    const result = await this.api.ctx.llm.runJson({
      admission, requestId: `req_fol${randomId(17)}`, route: '/v1/jobs/foley/cues', kind: 'chat',
      body: { model: admission.model.id, messages, max_tokens: 900, temperature: 0.4, chat_template_kwargs: { enable_thinking: false } },
      clientIp: null, incognito, signal,
    });
    const content = (result.body as { choices?: { message?: { content?: unknown } }[] }).choices?.[0]?.message?.content;
    return { text: typeof content === 'string' ? content : '', model: admission.model.id };
  }

  /** `POST /v1/jobs/{id}/foley/cues`: look at the clip and propose its cue sheet. Kept with the clip until asked again. */
  async propose(principal: Principal, id: string, input: Record<string, unknown>, options: { incognito: boolean; signal: AbortSignal }): Promise<FoleyProposal> {
    const { record, source } = this.clip(principal, id);
    const base = source ?? record;
    if (base.state !== 'succeeded') throw new ApiError(409, 'conflict', 'This clip is not finished yet');
    const kept = base.params.meta.foley_proposal;
    if (input.refresh !== true && isRecord(kept) && Array.isArray(kept.cues)) return { ...(kept as unknown as FoleyProposal), job_id: base.id, cached: true };
    const { duration } = await this.durationOf(base);
    const settings = this.settings();
    const vision = this.visionModel(principal);
    const prompt = typeof base.params.public.prompt === 'string' ? base.params.public.prompt : '';
    const started = Date.now();
    const frames = vision ? await this.frames(this.jobs.file(base, 'video.mp4') as string, duration, settings.frames) : [];
    if (!frames.length && !prompt.trim()) throw new ApiError(503, 'model_unavailable', 'No chat model on this server can read pictures, and this clip has no prompt to go by: write the cues yourself, or add a vision model (a model with an mmproj file)');
    const maxCues = Math.min(6, settings.max_cues);
    const messages = cueSheetMessages({ duration, frames, prompt, score: settings.propose_score && this.installed('ace'), maxCues });
    const answer = await this.ask(principal, frames.length ? vision?.id : undefined, messages, options.incognito, options.signal);
    const sheet = parseCueSheet(answer.text, duration, { maxCues, score: settings.propose_score && this.installed('ace') });
    if (!sheet) throw new ApiError(502, 'upstream_error', 'The model did not answer with a cue sheet; try again, or write the cues yourself');
    // A cue whose engine is missing here goes to the other sound engine; a score without ACE-Step is dropped.
    const cues = sheet.cues.flatMap((cue): FoleyCue[] => {
      if (this.installed(cue.engine)) return [cue];
      if (cue.engine === 'ace') return [];
      const other: FoleyEngine = cue.engine === 'moss' ? 'sa3' : 'moss';
      return this.installed(other) && cue.end - cue.start <= FOLEY_ENGINES[other].max_seconds ? [{ ...cue, engine: other }] : [cue];
    });
    const proposal: FoleyProposal = {
      job_id: base.id, duration, saw: sheet.saw, cues, basis: frames.length ? 'vision' : 'prompt', frames: frames.length,
      model: answer.model, seconds: Math.round((Date.now() - started) / 100) / 10, cached: false,
    };
    if (!this.jobs.isIncognito(base.id)) this.jobs.patchMeta(base, { foley_proposal: proposal });
    return proposal;
  }

  /** `POST /v1/jobs/{id}/foley`: the new, sounded clip (queued; its cues are made by the preparer). */
  async make(caller: Caller, principal: Principal, id: string, input: Record<string, unknown>): Promise<JobRecord> {
    const { record, take, source } = this.clip(principal, id);
    if (!principalAllows(principal, 'sound')) throw new ApiError(403, 'forbidden', 'Adding sound uses the sound engines: this needs the sound scope as well');
    if (record.state !== 'succeeded') throw new ApiError(409, 'conflict', 'This clip is not finished yet');
    if (this.jobs.isIncognito(record.id)) throw new ApiError(409, 'incognito_unavailable', 'Sound cannot be added to an incognito clip');
    const base = source ?? record;
    const measured = await this.durationOf(base);
    if (measured.duration > FOLEY_LIMITS.max_video_seconds) throw unprocessable(`This clip is longer than ${FOLEY_LIMITS.max_video_seconds / 60} minutes`);
    const settings = this.settings();
    let cues: ReturnType<typeof cleanFoleyCues>;
    try {
      cues = cleanFoleyCues(input.cues, measured.duration, { maxCues: settings.max_cues });
    } catch (error) {
      if (error instanceof FoleyError) throw unprocessable(error.message, error.param);
      throw error;
    }
    const num = (field: string, fallback: number, range: readonly [number, number]): number => {
      const value = input[field];
      if (value === undefined || value === null) return fallback;
      if (typeof value !== 'number' || !Number.isFinite(value) || value < range[0] || value > range[1]) throw unprocessable(`${field} must be a number from ${range[0]} to ${range[1]}`, field);
      return Math.round(value * 10) / 10;
    };
    const master = num('master_db', take?.master_db ?? 0, FOLEY_LIMITS.master_db);
    // The clip's own sound: only a clip that came with sound has any (a sounded clip's sound is what is replaced).
    const ownSound = measured.hasAudio && !foleyInfoOf(base.params.public);
    const original = !ownSound || input.original_db === null ? null : num('original_db', take?.original_db ?? 0, FOLEY_LIMITS.gain_db);
    if (input.name !== undefined && input.name !== null && (typeof input.name !== 'string' || input.name.length > 80)) throw unprocessable('name must be a string of at most 80 characters', 'name');
    if (input.saw !== undefined && input.saw !== null && (typeof input.saw !== 'string' || input.saw.length > 2000)) throw unprocessable('saw must be a string of at most 2000 characters', 'saw');

    // Which cues keep the sound the sounded clip already has, and which are made.
    const reuse = new Map<string, string>();
    for (const cue of cues) {
      if (!take || !cue.enabled) continue;
      const file = this.jobs.file(record, `cue-${cue.id}.wav`);
      if (file && keepsSound(cue, take.cues.find((old) => old.id === cue.id))) reuse.set(cue.id, file);
    }
    const toMake = cues.filter((cue) => cue.enabled && !reuse.has(cue.id));
    for (const engine of new Set(toMake.map((cue) => cue.engine))) {
      const model = ENGINE_MODEL[engine];
      if (!this.api.pool.hasGenerator(model)) throw new ApiError(503, 'model_unavailable', `${FOLEY_ENGINES[engine].label} is not installed on this server: pick another engine for those cues`);
      const unhealthy = this.api.pool.unhealthyReason(model);
      if (unhealthy) throw new ApiError(503, 'model_unavailable', `${FOLEY_ENGINES[engine].label} is not available: ${unhealthy}`);
    }
    // The new clip is a job like any other for the daily quota and the video queue limit (its sounds are counted as they are made).
    this.jobs.admit(principal, 'video', record.model, 1, undefined, { model: false });

    const jobId = this.jobs.newId('video');
    const dir = this.jobs.dir('video', jobId);
    mkdirSync(dir, { recursive: true });
    for (const [cueId, file] of reuse) copyFileSync(file, join(dir, `cue-${cueId}.wav`));
    const previous = new Map((take?.cues ?? []).map((cue) => [cue.id, cue]));
    const takeCues: FoleyTakeCue[] = cues.map((cue) => ({
      id: cue.id, start: cue.start, end: cue.end, description: cue.description, engine: cue.engine, gain_db: cue.gain_db, enabled: cue.enabled,
      sound: reuse.has(cue.id) ? 'reused' : 'waiting',
      // A redo sent back with the old take's own seed would make the same sound again, so that seed is dropped.
      seed: reuse.has(cue.id) ? (previous.get(cue.id)?.seed ?? null)
        : cue.redo && cue.seed != null && cue.seed === previous.get(cue.id)?.seed ? null : cue.seed,
    }));
    const saw = typeof input.saw === 'string' && input.saw.trim() ? input.saw.trim() : (take?.saw ?? null);
    const info: FoleyInfo = { source_job_id: base.id, from_take: take ? record.id : null, cues: takeCues, master_db: master, original_db: original, saw };
    const pub = base.params.public;
    const baseName = String((base.params.meta.name as string | null | undefined) || pub.prompt || 'Clip').replace(/ \(sound(?: \d+)?\)$/, '').slice(0, 68);
    const count = this.takesOf(principal, base.id).length;
    const name = typeof input.name === 'string' && input.name.trim() ? input.name.trim().slice(0, 80) : `${baseName} (sound${count ? ` ${count + 1}` : ''})`;
    const meta: FoleyMeta = { video_from: base.id, children: {} };
    try {
      return this.jobs.submit({
        id: jobId, kind: 'video', model: record.model, op: 'foley',
        spec: { source_job_id: base.id },
        public: {
          prompt: pub.prompt ?? '', mode: 'foley', width: pub.width ?? null, height: pub.height ?? null, aspect: pub.aspect ?? null, resolution: pub.resolution ?? null,
          fps: pub.fps ?? null, num_frames: pub.num_frames ?? base.params.result.frames ?? null, seconds: measured.duration, foley: info,
        },
        meta: { prepare: { type: FOLEY_PREPARER }, logical_op: 'foley', name, favorite: false, parent_id: base.id, foley: meta },
        principal: caller.principal, cls: caller.cls, lease: false, incognito: null,
      });
    } catch (error) {
      rmSync(dir, { recursive: true, force: true });
      throw error;
    }
  }

  private callerOf(record: JobRecord): Caller {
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

  /** One cue's sound: a hidden child job of its engine. */
  private startCue(caller: Caller, record: JobRecord, cue: FoleyTakeCue): JobRecord {
    const seconds = foleySoundSeconds(cue);
    const label = `${String(record.params.meta.name ?? 'Clip').slice(0, 50)} · ${cue.description}`.slice(0, 80);
    let made: JobRecord;
    if (cue.engine === 'ace') {
      // The score is cut to the cue's length in the mix; ACE-Step makes at least ten seconds.
      made = this.api.gen.music(caller, { prompt: cue.description, instrumental: true, seconds, quality: 'fast', stems: false, name: label, ...(typeof cue.seed === 'number' ? { seed: cue.seed } : {}) }, { engine: 'ace', variations: 1 })[0] as JobRecord;
    } else {
      made = this.api.gen.sounds(caller, { prompt: cue.description, engine: cue.engine, seconds, name: label, ...(typeof cue.seed === 'number' ? { seed: cue.seed } : {}) })[0] as JobRecord;
    }
    // Hidden: it is a part of the sounded clip, not a library item of its own (it goes with the clip, or after a day).
    this.jobs.patchMeta(made, { hidden: true, parent_id: record.id, foley_cue: cue.id });
    return made;
  }

  /** The preparer: make the waiting cues (all at once), keep their sounds, mix them under the picture. */
  async prepare(record: JobRecord): Promise<Record<string, unknown>> {
    const jobs = this.jobs;
    const info = foleyInfoOf(record.params.public);
    const meta = structuredClone((record.params.meta.foley ?? {}) as Partial<FoleyMeta>);
    if (!info || typeof meta.video_from !== 'string') throw new ApiError(500, 'internal_error', 'this job has no cue sheet');
    const from = jobs.get(meta.video_from);
    const video = from ? jobs.file(from, 'video.mp4') : null;
    if (!from || !video) throw new ApiError(409, 'conflict', 'The clip to add sound to is gone');
    const caller = this.callerOf(record);
    if (!caller.principal) throw new ApiError(401, 'unauthorized', 'the account that asked for this clip no longer exists');
    const dir = jobs.dirOf(record);
    mkdirSync(dir, { recursive: true });
    const stopped = (): boolean => jobs.cancelRequested(record.id);
    const children: Record<string, string> = { ...(meta.children ?? {}) };
    const save = (): void => {
      jobs.patchMeta(record, { foley: { video_from: meta.video_from, children } });
    };

    const waiting = info.cues.filter((cue) => cue.enabled && (cue.sound === 'waiting' || !existsSync(join(dir, `cue-${cue.id}.wav`))));
    if (waiting.length) {
      jobs.progress(record.id, 0.05, waiting.length === 1 ? 'making 1 sound' : `making ${waiting.length} sounds`);
      const running: { cue: FoleyTakeCue; id: string }[] = [];
      try {
        for (const cue of waiting) {
          // After a restart: the child asked for before is waited for, not made twice.
          const known = children[cue.id] ? jobs.get(children[cue.id] as string) : null;
          const child = known && known.state !== 'failed' && known.state !== 'cancelled' ? known : this.startCue(caller, record, cue);
          children[cue.id] = child.id;
          running.push({ cue, id: child.id });
        }
      } catch (error) {
        for (const entry of running) if (jobs.isActive(entry.id)) void jobs.cancel(entry.id).catch(() => undefined);
        throw error;
      }
      save();
      const tick = setInterval(() => {
        if (!stopped()) return;
        for (const entry of running) if (jobs.isActive(entry.id)) void jobs.cancel(entry.id).catch(() => undefined);
      }, 1000);
      let finished = 0;
      let results: JobRecord[];
      try {
        results = await Promise.all(running.map(async (entry) => {
          const done = await jobs.wait(entry.id, CUES_TIMEOUT_MS);
          finished += 1;
          if (!stopped()) jobs.progress(record.id, 0.05 + (0.75 * finished) / running.length, `${finished} of ${running.length} sounds made`);
          return done;
        }));
      } finally {
        clearInterval(tick);
      }
      if (stopped()) throw new ApiError(409, 'conflict', 'cancelled');
      const failed = results.findIndex((done) => done.state !== 'succeeded' || !jobs.file(done, 'audio.wav'));
      if (failed >= 0) {
        const cue = (running[failed] as { cue: FoleyTakeCue }).cue;
        const done = results[failed] as JobRecord;
        throw new ApiError(502, 'upstream_error', `The sound for "${cue.description.slice(0, 80)}" could not be made: ${done.error?.message ?? done.state}`);
      }
      results.forEach((done, index) => {
        const cue = (running[index] as { cue: FoleyTakeCue }).cue;
        copyFileSync(jobs.file(done, 'audio.wav') as string, join(dir, `cue-${cue.id}.wav`));
        cue.sound = 'made';
        const seed = done.params.public.seed;
        cue.seed = typeof seed === 'number' ? seed : null;
      });
      // The sounds are kept with the clip: their own jobs are not needed any more.
      for (const done of results) {
        try {
          if (!jobs.isActive(done.id)) jobs.remove(done);
        } catch {
          // it goes with the next sweep of utility jobs
        }
      }
      record.params.public.foley = info;
    }

    jobs.progress(record.id, 0.85, 'mixing the sound');
    const mixCues: MixCue[] = info.cues.filter((cue) => cue.enabled).map((cue) => ({ file: join(dir, `cue-${cue.id}.wav`), start: cue.start, end: cue.end, gain_db: cue.gain_db }));
    const probe = await probeMedia(video);
    const told = record.params.public.seconds;
    const duration = probe?.duration ?? (typeof told === 'number' ? told : 0);
    if (!(duration > 0)) throw new ApiError(500, 'internal_error', 'The length of the clip could not be read');
    // The picture of a sounded clip that stands in for a deleted original has that clip's sound: never mixed back in.
    const original = info.original_db !== null && probe?.hasAudio && !foleyInfoOf(from.params.public) ? info.original_db : null;
    const out = join(dir, 'video.mp4');
    const soundtrack = join(dir, 'soundtrack.wav');
    const mixed = await renderFfmpeg(foleyMixArgs({ video, cues: mixCues, original_db: original, master_db: info.master_db, duration, out, soundtrack }), { timeoutMs: 600_000, cancelled: stopped });
    if (mixed.cancelled) throw new ApiError(409, 'conflict', 'cancelled');
    if (mixed.code === null) throw new ApiError(503, 'model_unavailable', 'ffmpeg is not installed on this server, so the sound cannot be mixed');
    if (mixed.code !== 0) throw new ApiError(500, 'internal_error', `The sound could not be mixed: ${ffmpegReason(mixed.stderr)}`);
    for (const name of ['poster.jpg', 'last.png']) {
      const file = jobs.file(from, name);
      if (file) copyFileSync(file, join(dir, name));
    }
    if (!existsSync(join(dir, 'poster.jpg'))) await ffmpeg(['-y', '-v', 'error', '-nostdin', '-i', out, '-frames:v', '1', '-q:v', '3', join(dir, 'poster.jpg')], { timeoutMs: 60_000 });
    if (!existsSync(join(dir, 'last.png'))) await ffmpeg(['-y', '-v', 'error', '-nostdin', '-sseof', '-1', '-i', out, '-update', '1', join(dir, 'last.png')], { timeoutMs: 60_000 });

    const kinds: Record<string, { kind: string; mime: string }> = {
      'video.mp4': { kind: 'video', mime: 'video/mp4' }, 'poster.jpg': { kind: 'poster', mime: 'image/jpeg' }, 'last.png': { kind: 'last_frame', mime: 'image/png' },
      'soundtrack.wav': { kind: 'soundtrack', mime: 'audio/wav' },
    };
    const files: JobFile[] = readdirSync(dir)
      .filter((name) => name in kinds || /^cue-[a-z0-9]{1,12}\.wav$/.test(name))
      // Sounds of cues that are no longer in the sheet are not part of this clip.
      .filter((name) => name in kinds || info.cues.some((cue) => `cue-${cue.id}.wav` === name))
      .sort((a, b) => (a === 'video.mp4' ? -1 : b === 'video.mp4' ? 1 : a.localeCompare(b)))
      .map((name) => ({ name, kind: kinds[name]?.kind ?? 'cue', mime: kinds[name]?.mime ?? 'audio/wav', bytes: statSync(join(dir, name)).size }));
    const source = from.params.result;
    const pub = record.params.public;
    return {
      [PREPARED_RESULT]: {
        files,
        metadata: {
          width: source.width ?? pub.width ?? probe?.width ?? null, height: source.height ?? pub.height ?? probe?.height ?? null, fps: source.fps ?? pub.fps ?? probe?.fps ?? null,
          ...(typeof source.frames === 'number' ? { frames: source.frames } : {}), duration: round(duration), audio: true, sounds: mixCues.length, finished_at: nowS(),
        },
      },
    };
  }
}

/** The routes: scope `video` (the handlers also ask for `sound`, whose engines make the cues). */
export function foleyRoutes(api: Api, service: FoleyService): RouteDef[] {
  const auth = { scope: 'video' as const };
  return [
    { method: 'GET', path: '/v1/jobs/:id/foley', profiles: API_PROFILES, auth, dialect: 'moonpie', handler: (rc) => service.options(rc.principal as Principal, param(rc)) },
    {
      method: 'POST', path: '/v1/jobs/:id/foley/cues', profiles: API_PROFILES, auth, dialect: 'moonpie', generation: true,
      handler: (rc) => {
        const abort = new AbortController();
        const raw = rc.reply.raw;
        const onClose = (): void => {
          if (!raw.writableFinished) abort.abort();
        };
        raw.once('close', onClose);
        const timer = setTimeout(() => abort.abort(), LLM_TIMEOUT_MS);
        return service.propose(rc.principal as Principal, param(rc), body(rc), { incognito: rc.incognito !== null && rc.incognito !== undefined, signal: abort.signal }).finally(() => {
          clearTimeout(timer);
          raw.off('close', onClose);
        });
      },
    },
    {
      method: 'POST', path: '/v1/jobs/:id/foley', profiles: API_PROFILES, auth, dialect: 'moonpie', generation: true,
      handler: async (rc) => {
        refuseInIncognito(rc, 'A clip with sound');
        const principal = rc.principal as Principal;
        return api.created(rc, null, [await service.make(api.caller(rc, principal), principal, param(rc), body(rc))]);
      },
    },
  ];
}
