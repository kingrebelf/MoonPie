import { join } from 'node:path';
import type { Principal } from '../auth/principal.js';
import { ApiError } from '../http/errors.js';
import type { RouteContext } from '../http/registry.js';
import { isRecord } from '../util/misc.js';
import type { Api } from './api.js';
import type { JobRecord } from './jobs.js';
import type { Caller, Generators } from './kinds.js';
import { decodeBlob, storeBlob, type Blob } from './uploads.js';

/**
 * Vocals / backing track separation (`POST /v1/music/stems`, and `stems: true` on an ACE song): the voice-swap worker's
 * `separate` op (htdemucs_ft vocals model) splits a finished song or an uploaded recording into `vocals.wav` and
 * `instrumental.wav`. The result is a new `music` job (engine `stems`) whose `audio.wav` is the song itself, so it
 * plays, exports and shows a waveform like any other song; its parent is the source song.
 */

/** The worker that separates (the same process as the voice swap: it already holds the separator). */
export const STEMS_MODEL = 'music-voice'; // = kinds.ts VOICE_SWAP_MODEL (not imported: kinds.ts imports this file)
export const STEMS_OP = 'separate';
/** Largest upload: a 10-minute WAV at 48 kHz / 24-bit stereo is ~165 MB; most uploads are MP3/FLAC. */
export const STEMS_UPLOAD_MAX = 96 * 1024 * 1024;
export const STEMS_QUALITY = ['fast', 'high'] as const;
export type StemsQuality = (typeof STEMS_QUALITY)[number];

export interface StemsOptions {
  quality: StemsQuality;
  normalize: boolean;
  name: string | null;
}

export type StemsSource = { record: JobRecord } | { upload: Blob; filename: string | null };

const unprocessable = (message: string): ApiError => new ApiError(422, 'invalid_request', message);

/** `quality`, `normalize`, `name` of a stems request. */
export function stemsOptions(body: Record<string, unknown>): StemsOptions {
  const quality = body.quality === undefined || body.quality === null ? 'high' : String(body.quality);
  if (!(STEMS_QUALITY as readonly string[]).includes(quality)) throw unprocessable('quality must be fast or high');
  if (body.normalize !== undefined && body.normalize !== null && typeof body.normalize !== 'boolean') throw unprocessable('normalize must be true or false');
  const name = body.name;
  if (name !== undefined && name !== null && (typeof name !== 'string' || name.length > 80)) throw unprocessable('name must be a string of at most 80 characters');
  return { quality: quality as StemsQuality, normalize: body.normalize === true, name: typeof name === 'string' && name.trim() ? name.trim() : null };
}

/** The job's files that are already a vocals / backing pair (LeVo with stems, a voice swap, an earlier split). */
export function hasStems(api: Pick<Api, 'jobs'>, record: JobRecord): boolean {
  return Boolean(api.jobs.file(record, 'vocals.wav') && api.jobs.file(record, 'instrumental.wav'));
}

/** The private spec / op mapping of Generators (manifest schema validation, dev stand-ins), used as is. */
interface GeneratorInternals {
  spec(model: string, op: string, spec: Record<string, unknown>, body: Record<string, unknown>): Record<string, unknown>;
  op(model: string, op: string): string;
}

const short = (text: string, max: number): string => (text.length > max ? `${text.slice(0, max - 1).trimEnd()}…` : text);

/** A clean display name from an uploaded file name ("my song.mp3" -> "my song"). */
export function uploadTitle(filename: string | null): string {
  const base = (filename ?? '').replace(/^.*[\\/]/, '').replace(/\.[A-Za-z0-9]{1,5}$/, '').replace(/[\u0000-\u001f]/g, '').trim();
  return base || 'Uploaded audio';
}

/**
 * Submit a separation job. `owner` is set when the server chains it by itself (an ACE song asked for stems); then no
 * admission check runs (the song was admitted) and the job belongs to the song's owner.
 */
export function submitStems(gen: Generators, caller: Caller, source: StemsSource, opts: StemsOptions, owner?: { keyId: string | null; userId: string | null }): JobRecord {
  const pool = gen.pool;
  const jobs = gen.jobs;
  let songPath: string;
  let publicParams: Record<string, unknown>;
  let meta: Record<string, unknown>;
  const id = jobs.newId('music');
  if ('record' in source) {
    const song = source.record;
    if (song.kind !== 'music' && song.kind !== 'sound') throw unprocessable('Only a song or a sound can be split into vocals and backing track');
    if (song.state !== 'succeeded') throw new ApiError(409, 'conflict', 'The song is not finished yet');
    const pub = song.params.public;
    if (song.kind === 'music' && pub.instrumental === true) throw unprocessable('This song is an instrumental: there are no vocals to separate');
    const audio = jobs.file(song, 'audio.wav');
    if (!audio) throw new ApiError(409, 'conflict', 'The song has no audio file');
    if (jobs.file(song, 'vocals.wav') && jobs.file(song, 'instrumental.wav')) throw new ApiError(409, 'conflict', 'This song already has its vocals and backing track as files: download them from its menu');
    songPath = audio;
    const commercial = song.params.meta.commercial_use === true || pub.commercial_use === true;
    const songName = typeof song.params.meta.name === 'string' && song.params.meta.name ? song.params.meta.name : typeof pub.prompt === 'string' && pub.prompt ? short(pub.prompt, 50) : song.kind === 'sound' ? 'Sound' : 'Song';
    publicParams = {
      engine: 'stems', source: 'job', source_job_id: song.id, quality: opts.quality, normalize: opts.normalize,
      prompt: typeof pub.prompt === 'string' ? pub.prompt : '', lyrics: typeof pub.lyrics === 'string' ? pub.lyrics : '', instrumental: false,
      source_engine: pub.engine ?? null, license: pub.license ?? null, commercial_use: commercial,
    };
    meta = { name: short(opts.name ?? `${songName} (vocals + backing)`, 80), favorite: false, parent_id: song.id, commercial_use: commercial, stems_of: song.id };
  } else {
    const title = uploadTitle(source.filename);
    songPath = storeBlob(join(jobs.dir('music', id), 'inputs'), 'song', source.upload).path;
    // Nothing is known about the rights in somebody's upload: it is not marked as free for commercial use.
    publicParams = { engine: 'stems', source: 'upload', source_job_id: null, upload_name: title, quality: opts.quality, normalize: opts.normalize, prompt: '', lyrics: '', instrumental: false, source_engine: null, license: null, commercial_use: false };
    meta = { name: short(opts.name ?? `${title} (vocals + backing)`, 80), favorite: false, parent_id: null, commercial_use: false };
  }
  const internals = gen as unknown as GeneratorInternals;
  const spec = internals.spec(STEMS_MODEL, STEMS_OP, { song_path: songPath, quality: opts.quality, seed: null, normalize: opts.normalize }, {});
  return jobs.submit({ id, kind: 'music', model: STEMS_MODEL, op: internals.op(STEMS_MODEL, STEMS_OP), spec, public: publicParams, meta: { ...meta, logical_op: 'stems' }, principal: caller.principal, owner, cls: caller.cls, incognito: caller.incognito ?? null });
}

/** 503 when the separator is not installed or not healthy. */
export function requireSeparator(gen: Generators): void {
  if (!gen.pool.hasGenerator(STEMS_MODEL)) throw new ApiError(503, 'model_unavailable', 'Splitting vocals and backing track is not available: the voice-swap model (which holds the separator) is not installed on this server');
  const unhealthy = gen.pool.unhealthyReason(STEMS_MODEL);
  if (unhealthy) throw new ApiError(503, 'model_unavailable', `The vocal separator is not available: ${unhealthy}`);
}

/**
 * `POST /v1/music/stems`: `job_id` of a finished song or sound of yours, or `audio` (base64 / data: URL, or a
 * multipart file part; `filename` optionally names it), plus `quality` (fast | high), `normalize`, `name`.
 */
export function musicStems(api: Api, rc: RouteContext, principal: Principal): JobRecord[] {
  const input = isRecord(rc.req.body) ? rc.req.body : {};
  const opts = stemsOptions(input);
  const hasJob = input.job_id !== undefined && input.job_id !== null;
  const rawAudio = input.audio ?? input.file;
  const hasAudio = rawAudio !== undefined && rawAudio !== null && rawAudio !== '';
  if (hasJob === hasAudio) throw unprocessable('Send either job_id (a finished song of yours) or audio (an uploaded recording)');
  let source: StemsSource;
  if (hasJob) {
    if (typeof input.job_id !== 'string') throw unprocessable('job_id must be the id of a finished song');
    source = { record: api.job(principal, input.job_id, ['music', 'sound'], 'Unknown song id') };
  } else {
    const upload = decodeBlob(rawAudio, { label: 'audio', maxBytes: STEMS_UPLOAD_MAX, families: ['audio'] });
    const filename = typeof input.filename === 'string' ? input.filename.slice(0, 200) : null;
    source = { upload, filename };
  }
  requireSeparator(api.gen);
  const caller = api.caller(rc, principal);
  api.jobs.admit(caller.principal, 'music', STEMS_MODEL, 1);
  return [submitStems(api.gen, caller, source, opts)];
}

/** Does this song ask the server to split it once it is done (`stems: true` on an engine without its own stems)? */
export function wantsStems(engine: string, body: Record<string, unknown>, instrumental: boolean, gen: Pick<Generators, 'pool'>): boolean {
  return engine === 'ace' && body.stems === true && !instrumental && gen.pool.hasGenerator(STEMS_MODEL);
}

/**
 * A song that asked for stems (`meta.stems_split`) has finished: start its separation, once, as the song's owner.
 * Called when the song's job is done, and at start-up for songs that finished while the server was down.
 */
export function chainStems(api: Api, song: JobRecord): void {
  if (!song.params.meta.stems_split || song.params.meta.stems_job || song.state !== 'succeeded') return;
  try {
    if (hasStems(api, song)) {
      api.jobs.patchMeta(song, { stems_job: 'own' });
      return;
    }
    requireSeparator(api.gen);
    const quality: StemsQuality = song.params.public.quality === 'fast' ? 'fast' : 'high';
    const job = submitStems(api.gen, { principal: null, cls: song.cls }, { record: song }, { quality, normalize: false, name: null }, { keyId: song.keyId, userId: song.userId });
    api.jobs.patchMeta(song, { stems_job: job.id });
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    api.jobs.patchMeta(song, { stems_job: 'failed', stems_error: message });
    api.ctx.log.warn({ job: song.id, err: message }, 'could not start splitting the song into vocals and backing track');
  }
}
