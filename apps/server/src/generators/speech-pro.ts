import { spawn, type ChildProcessWithoutNullStreams } from 'node:child_process';
import { closeSync, openSync, readFileSync, renameSync, rmSync, statSync, writeSync } from 'node:fs';
import { join } from 'node:path';
import {
  DEFAULT_LINE_GAP_MS,
  MAX_CAST,
  MAX_LINE_GAP_MS,
  MAX_NARRATION_CHARS,
  MAX_NARRATION_PARTS,
  NARRATOR,
  castEntryFor,
  cleanSpeaker,
  narrationLines,
  parseSpeechScript,
  planNarration,
  type NarrationPart,
  type NarrationProgress,
  type SpeechCastEntry,
  type VoiceEngine,
} from '@moonpie/shared';
import { principalActor, type Principal } from '../auth/principal.js';
import { ApiError } from '../http/errors.js';
import { API_PROFILES, type RouteContext, type RouteDef } from '../http/registry.js';
import { errorMessage, isRecord } from '../util/misc.js';
import { sseEvent } from '../util/sse.js';
import type { Api } from './api.js';
import { PREPARED_RESULT, type JobRecord } from './jobs.js';
import { SPEECH_FORMATS, type Caller } from './kinds.js';
import { ffmpeg, ffmpegBinary, guardInputs } from './media.js';
import { SPEECH_MIME, SPEECH_RATE, decodeWav, encoderArgs, outputRate, pcmBytes, resample, soundBounds, wavHeader, type Pcm } from './speech-audio.js';
import { engineModel, speechSpec, type ResolvedVoice, type VoiceLibrary } from './voices.js';

/**
 * Long speech (docs/VOICE-STUDIO.md "Scripts, long narration and live playback"):
 *
 * - `POST /v1/audio/speech` with `stream_format: "sse"`: the speech job runs with `stream_pcm`, so the worker sends
 *   each part as soon as it is spoken; the parts are encoded into the asked format on the fly (one ffmpeg process per
 *   answer, so the deltas join into one valid file) and sent as OpenAI's `speech.audio.delta` events.
 * - `POST /v1/audio/narrations`: a long text, or a script whose lines switch voices, as one background job. The job
 *   is cut into parts (`planNarration`), each spoken by an ordinary speech job (hidden, derived from it; long Chatterbox
 *   parts still share their sentences across replicas, `voice_split_helpers`), then joined here into one file. The
 *   parent job never reaches a worker: its preparer does the work and finishes it (`PREPARED_RESULT`).
 */

const PREPARE_TYPE = 'speech_narration';
/** Parts in flight at once: one speaking, the next queued so a free replica can take it. */
const PART_WINDOW = 2;
/** Longest wait for one part (a 3,500-character Chatterbox part on a busy GPU). */
const PART_TIMEOUT_MS = 2 * 3_600_000;
/** How much of a narration's text the job object shows. */
const PUBLIC_INPUT_CHARS = 4000;
/** Largest delta of a whole file sent at the end (engines whose answer was not streamed). */
const DELTA_BYTES = 256 * 1024;
/** Fields of the request that belong to the narration, not to the speech of each part. */
const NARRATION_FIELDS = ['input', 'script', 'cast', 'gap_ms', 'name', 'response_format', 'stream_format', 'sample_rate', 'normalize', 'loudness_lufs', 'trim_silence'];
/** Fields a cast entry may not set (they belong to the whole recording). */
const CAST_FORBIDDEN = ['input', 'response_format', 'stream_format', 'sample_rate', 'normalize', 'loudness_lufs', 'trim_silence', 'cast', 'script'];

interface SpeakerVoice {
  /** The speech request of this speaker, without `input`. */
  body: Record<string, unknown>;
  voice: ResolvedVoice | null;
  emotionVoice: ResolvedVoice | null;
}

/** What a narration job keeps in its spec (never shown: it holds sample paths). */
interface NarrationSpec {
  parts: { speaker: string | null; text: string; pause_after_ms: number }[];
  voices: Record<string, SpeakerVoice>;
  response_format: string;
  sample_rate: number;
  normalize: boolean;
  loudness_lufs: number;
  trim_silence: boolean;
}

const bad = (message: string, param?: string): ApiError => new ApiError(400, 'invalid_request', message, param ? { param } : {});
const voiceKey = (speaker: string | null): string => (speaker === null ? '' : speaker.toLowerCase());
const given = (value: unknown): boolean => value !== undefined && value !== null;

export class SpeechPro {
  /** The caller of each narration this process started (incognito and priority included); rebuilt after a restart. */
  private readonly callers = new Map<string, Caller>();

  constructor(
    private readonly api: Api,
    private readonly voices: () => VoiceLibrary | null,
    private readonly companion: () => string | null,
  ) {}

  private get jobs() {
    return this.api.jobs;
  }

  private config() {
    return this.api.config();
  }

  // ---- streamed speech --------------------------------------------------------------------------------------

  /**
   * `POST /v1/audio/speech` with `stream_format: "sse"`. Errors in the request are answered as usual (before the
   * stream opens); once it is open, a failure is an `error` event. Closing the connection cancels the job.
   */
  async stream(rc: RouteContext, principal: Principal, input: Record<string, unknown>): Promise<void> {
    const voice = this.voices()?.resolve(principal, input.voice) ?? null;
    const emotionVoice = this.emotionVoice(principal, input.emotion_voice);
    // A stream slot first (429 before any work starts), as the routes declared `stream` get one.
    const release = this.api.ctx.streams.acquire(principalActor(principal), rc.client.ip);
    let job: JobRecord;
    try {
      job = this.api.gen.speech(this.api.caller(rc, principal), input, this.config().voice_model, this.companion(), voice, {
        emotionVoice,
        engineModels: this.config().voice_engines,
        splitHelpers: 0,
        streamPcm: true,
      });
    } catch (error) {
      release();
      throw error;
    }
    const format = String(job.params.public.response_format ?? 'mp3');
    const rate = typeof input.sample_rate === 'number' ? input.sample_rate : SPEECH_RATE;
    const raw = rc.reply.raw;
    rc.reply.hijack();
    raw.writeHead(200, { 'Content-Type': 'text/event-stream', 'Cache-Control': 'no-cache, no-transform', 'X-Accel-Buffering': 'no', Connection: 'keep-alive', 'X-MoonPie-Job': job.id });
    let open = true;
    const write = (event: Record<string, unknown>): void => {
      if (open && !raw.writableEnded) raw.write(sseEvent(event, String(event.type)));
    };
    const delta = (bytes: Buffer, extra: Record<string, unknown> = {}): void => {
      if (bytes.length) write({ type: 'speech.audio.delta', audio: bytes.toString('base64'), format, sample_rate: outputRate(format, rate), ...extra });
    };
    const encoder = new StreamEncoder(format, rate, (bytes) => delta(bytes));
    let streamed = false;
    const untap = this.jobs.tap(job.id, (event) => {
      if (event.type !== 'preview' || event.kind !== 'audio' || typeof event.data !== 'string') return;
      streamed = true;
      encoder.write(Buffer.from(event.data, 'base64'), { part: event.part, parts: event.parts });
    });
    const beat = setInterval(() => open && raw.write(': waiting\n\n'), 10_000);
    beat.unref();
    const onClose = (): void => {
      open = false;
      release();
      if (this.jobs.isActive(job.id)) void this.jobs.cancel(job.id).catch(() => undefined);
    };
    raw.once('close', onClose);
    try {
      const done = await this.jobs.wait(job.id, 900_000);
      untap();
      if (done.state !== 'succeeded') {
        encoder.abort();
        write({ type: 'error', error: { message: done.error?.message ?? 'speech synthesis failed', type: done.error?.code === 'invalid_spec' ? 'invalid_request_error' : 'server_error', code: done.error?.code ?? null } });
        return;
      }
      const usedStream = streamed && (await encoder.end());
      if (!usedStream) {
        // Nothing came as it was made (or it could not be encoded here): the finished file, in pieces.
        encoder.abort();
        const file = this.jobs.file(done, `speech.${format}`) ?? (done.outputs[0] ? this.jobs.file(done, done.outputs[0]) : null);
        if (file) {
          const bytes = readFileSync(file);
          for (let start = 0; start < bytes.length; start += DELTA_BYTES) delta(bytes.subarray(start, start + DELTA_BYTES));
        }
      }
      const seed = done.params.public.seed ?? done.params.result.seed;
      const chars = typeof input.input === 'string' ? input.input.length : 0;
      const tokens = Math.ceil(chars / 4);
      write({
        type: 'speech.audio.done',
        job_id: done.id,
        seed: typeof seed === 'number' ? seed : null,
        duration_s: typeof done.params.result.duration_s === 'number' ? done.params.result.duration_s : null,
        streamed: usedStream,
        usage: { input_tokens: tokens, output_tokens: 0, total_tokens: tokens },
      });
    } catch (error) {
      encoder.abort();
      write({ type: 'error', error: { message: errorMessage(error), type: 'server_error', code: error instanceof ApiError ? error.code : null } });
    } finally {
      untap();
      clearInterval(beat);
      raw.off('close', onClose);
      open = false;
      release();
      if (!raw.writableEnded) raw.end();
    }
  }

  private emotionVoice(principal: Principal, id: unknown): ResolvedVoice | null {
    if (typeof id !== 'string' || !id) return null;
    try {
      return this.voices()?.resolve(principal, id) ?? null;
    } catch {
      return null; // refused by the spec with param emotion_voice
    }
  }

  // ---- narrations ---------------------------------------------------------------------------------------------

  /** The 202 answer, as every create route gives it. */
  created(rc: RouteContext, record: JobRecord): Record<string, unknown> {
    return this.api.created(rc, null, [record]);
  }

  /** `POST /v1/audio/narrations`: check everything, then queue the job (202). */
  createNarration(rc: RouteContext, principal: Principal): JobRecord {
    const body = isRecord(rc.req.body) ? rc.req.body : {};
    const caller = this.api.caller(rc, principal);
    if (typeof body.input !== 'string' || !body.input.trim()) throw bad('input is required: the text (or script) to read', 'input');
    if (body.input.length > MAX_NARRATION_CHARS) throw bad(`input must be at most ${MAX_NARRATION_CHARS.toLocaleString('en')} characters`, 'input');
    if (given(body.script) && typeof body.script !== 'boolean') throw bad('script must be true or false', 'script');
    if (given(body.stream_format) && body.stream_format !== 'audio') throw bad('A narration is a background job: follow GET /v1/jobs/{id}/events (or poll the job) instead of stream_format', 'stream_format');
    const format = given(body.response_format) ? String(body.response_format) : 'mp3';
    if (!SPEECH_FORMATS.includes(format)) throw bad('response_format must be mp3, opus, aac, flac, wav or pcm', 'response_format');
    const gap = given(body.gap_ms) ? body.gap_ms : DEFAULT_LINE_GAP_MS;
    if (typeof gap !== 'number' || !Number.isInteger(gap) || gap < 0 || gap > MAX_LINE_GAP_MS) throw bad(`gap_ms must be a whole number from 0 to ${MAX_LINE_GAP_MS}`, 'gap_ms');
    if (given(body.name) && (typeof body.name !== 'string' || body.name.length > 80)) throw bad('name must be text of at most 80 characters', 'name');
    const cast = this.cleanCast(body.cast);
    const script = body.script === true;
    const parsed = script ? parseSpeechScript(body.input) : null;
    const lines = parsed ? parsed.lines : narrationLines(body.input);
    if (!lines.length) throw bad('input has nothing to read', 'input');
    if (parsed && parsed.speakers.length > MAX_CAST) throw bad(`A script can have at most ${MAX_CAST} speakers; this one has ${parsed.speakers.length}`, 'input');
    const pad = given(body.pad_ms) ? body.pad_ms : 160;
    if (typeof pad !== 'number' || !Number.isInteger(pad) || pad < 0 || pad > 1500) throw bad('pad_ms must be a whole number from 0 to 1500', 'pad_ms');
    const chunks = planNarration(lines, { gapMs: gap, partPauseMs: pad });
    if (chunks.length > MAX_NARRATION_PARTS) throw bad(`That would be ${chunks.length} parts; at most ${MAX_NARRATION_PARTS}. Make the text shorter or cut it into several narrations.`, 'input');

    // One speech request per speaker, checked now so a mistake is a 400 and not a failed job later.
    const base: Record<string, unknown> = {};
    for (const [key, value] of Object.entries(body)) if (!NARRATION_FIELDS.includes(key)) base[key] = value;
    const voices: Record<string, SpeakerVoice> = {};
    const speakers: string[] = [];
    for (const chunk of chunks) {
      const key = voiceKey(chunk.speaker);
      if (key in voices) continue;
      speakers.push(chunk.speaker ?? NARRATOR);
      voices[key] = this.speakerVoice(principal, base, chunk.speaker, castEntryFor(cast, chunk.speaker));
    }
    const output = this.outputOptions(body, format);
    const model = this.config().voice_model;
    this.jobs.admit(principal, 'voice', model, 1);
    const id = this.jobs.newId('voice');
    const characters = chunks.reduce((sum, chunk) => sum + chunk.text.length, 0);
    const progress: NarrationProgress = {
      script,
      speakers,
      parts: chunks.map((chunk, n) => ({ n, speaker: chunk.speaker ?? NARRATOR, preview: chunk.text.slice(0, 80), characters: chunk.text.length, state: 'waiting', job_id: null })),
    };
    const spec: NarrationSpec = { parts: chunks, voices, ...output, response_format: format };
    const publicParams: Record<string, unknown> = {
      // Job lists carry this: a long text is shortened here (the whole text is in the job's private spec).
      input: body.input.length > PUBLIC_INPUT_CHARS ? `${body.input.slice(0, PUBLIC_INPUT_CHARS)}…` : body.input,
      ...(body.input.length > PUBLIC_INPUT_CHARS ? { input_characters: body.input.length } : {}),
      narration: true,
      script,
      voice: typeof base.voice === 'string' ? base.voice : 'af_heart',
      response_format: format,
      gap_ms: gap,
      parts: chunks.length,
      characters,
      speakers,
      ...(cast ? { cast: Object.fromEntries(Object.entries(cast).map(([name, entry]) => [name, typeof entry === 'string' ? entry : entry.voice])) } : {}),
      ...(output.sample_rate !== SPEECH_RATE ? { sample_rate: output.sample_rate } : {}),
      ...(output.normalize ? { normalize: true, loudness_lufs: output.loudness_lufs } : {}),
      ...(output.trim_silence ? { trim_silence: true } : {}),
    };
    const record = this.jobs.submit({
      id,
      kind: 'voice',
      model,
      op: 'narration',
      spec: spec as unknown as Record<string, unknown>,
      public: publicParams,
      meta: { prepare: { type: PREPARE_TYPE }, logical_op: 'narration', narration: progress, ...(typeof body.name === 'string' && body.name.trim() ? { name: body.name.trim() } : {}) },
      principal: caller.principal,
      cls: caller.cls,
      lease: false,
      incognito: caller.incognito ?? null,
    });
    this.callers.set(record.id, caller);
    return record;
  }

  private cleanCast(value: unknown): Record<string, SpeechCastEntry> | undefined {
    if (!given(value)) return undefined;
    if (!isRecord(value)) throw bad('cast must be an object: speaker name -> voice id (or {"voice": id, ...settings})', 'cast');
    const entries = Object.entries(value);
    if (entries.length > MAX_CAST + 1) throw bad(`cast can name at most ${MAX_CAST} speakers (and the narrator)`, 'cast');
    const out: Record<string, SpeechCastEntry> = {};
    for (const [rawName, entry] of entries) {
      const name = cleanSpeaker(rawName);
      if (!name) throw bad('cast: every speaker needs a name', 'cast');
      if (typeof entry === 'string') {
        if (!entry.trim() || entry.length > 80) throw bad(`cast.${name}: the voice id must be 1 to 80 characters`, `cast.${name}`);
        out[name] = entry.trim();
      } else if (isRecord(entry) && typeof entry.voice === 'string' && entry.voice.trim()) {
        for (const key of CAST_FORBIDDEN) if (key in entry) throw bad(`cast.${name}.${key} is set for the whole recording, not per speaker`, `cast.${name}.${key}`);
        out[name] = { ...entry, voice: entry.voice.trim() } as SpeechCastEntry;
      } else throw bad(`cast.${name} must be a voice id or {"voice": id, ...settings}`, `cast.${name}`);
    }
    return out;
  }

  /** A speaker's speech request, its voice resolved for the caller and checked like `/v1/audio/speech` would. */
  private speakerVoice(principal: Principal, base: Record<string, unknown>, speaker: string | null, entry: SpeechCastEntry | undefined): SpeakerVoice {
    const label = speaker ?? NARRATOR;
    const param = entry === undefined ? null : `cast.${label}`;
    const body: Record<string, unknown> = typeof entry === 'string' ? { ...base, voice: entry } : entry ? { ...base, ...entry } : { ...base };
    const rename = (error: unknown): never => {
      if (error instanceof ApiError && param) throw new ApiError(error.status === 404 ? 400 : error.status, error.status === 404 ? 'invalid_request' : error.code, `${label}: ${error.message}`, { param: error.param ? `${param}.${error.param}` : param });
      throw error;
    };
    let voice: ResolvedVoice | null = null;
    try {
      voice = this.voices()?.resolve(principal, body.voice) ?? null;
    } catch (error) {
      rename(error);
    }
    const emotionVoice = this.emotionVoice(principal, body.emotion_voice);
    try {
      // The checks `/v1/audio/speech` makes itself (Generators.speech), then the speech spec's own.
      if (given(body.voice) && typeof body.voice !== 'string') throw bad('voice must be the name of a voice; see GET /v1/audio/voices', 'voice');
      if (given(body.speed) && (typeof body.speed !== 'number' || body.speed < 0.25 || body.speed > 4.0)) throw bad('speed must be a number from 0.25 to 4.0', 'speed');
      if (given(body.seed) && (typeof body.seed !== 'number' || !Number.isInteger(body.seed) || body.seed < 0 || body.seed > 2 ** 31 - 1)) throw bad('seed must be a whole number from 0 to 2147483647', 'seed');
      const built = speechSpec({ ...body, input: 'Check.', response_format: 'wav' }, voice ?? (typeof body.voice === 'string' ? { type: 'builtin', id: body.voice, name: null } : null), 0, { emotionVoice });
      const engine = built.spec.engine as VoiceEngine;
      const own = engineModel(engine, this.config().voice_model, this.config().voice_engines);
      if (!this.api.pool.hasGenerator(own)) throw new ApiError(503, 'model_unavailable', `${label}: the ${engine} engine is not installed on this server`, { param: param ? `${param}.engine` : 'engine' });
    } catch (error) {
      rename(error);
    }
    return { body, voice, emotionVoice };
  }

  private outputOptions(body: Record<string, unknown>, format: string): Omit<NarrationSpec, 'parts' | 'voices' | 'response_format'> {
    const rates = [8000, 16000, 22050, 24000, 32000, 44100, 48000];
    const rate = given(body.sample_rate) ? body.sample_rate : SPEECH_RATE;
    if (typeof rate !== 'number' || !rates.includes(rate)) throw bad(`sample_rate must be one of ${rates.join(', ')}`, 'sample_rate');
    if (given(body.normalize) && typeof body.normalize !== 'boolean') throw bad('normalize must be true or false', 'normalize');
    if (given(body.trim_silence) && typeof body.trim_silence !== 'boolean') throw bad('trim_silence must be true or false', 'trim_silence');
    const lufs = given(body.loudness_lufs) ? body.loudness_lufs : -16;
    if (typeof lufs !== 'number' || lufs < -30 || lufs > -10) throw bad('loudness_lufs must be a number from -30 to -10', 'loudness_lufs');
    if (body.normalize === true && format === 'pcm') throw bad('normalize needs a file format (mp3, opus, aac, flac or wav), not raw pcm', 'normalize');
    return { sample_rate: rate, normalize: body.normalize === true, loudness_lufs: lufs, trim_silence: body.trim_silence === true };
  }

  /** The job's caller: the one that asked, or (after a restart) its owner again. */
  private callerOf(record: JobRecord): Caller {
    const known = this.callers.get(record.id);
    if (known) return known;
    let principal: Principal | null = null;
    if (record.keyId) {
      const key = this.api.ctx.keys.get(record.keyId);
      if (key) principal = { kind: 'key', key: this.api.ctx.keys.cap(key) };
    } else if (record.userId) {
      const user = this.api.ctx.users.get(record.userId);
      if (user && !user.disabled) principal = { kind: 'session', user, sessionHash: '', csrf: '', expiresAt: 0 };
    }
    if (!principal) throw new ApiError(401, 'unauthorized', 'the account that asked for this narration no longer exists');
    return { principal, cls: record.cls, incognito: record.incognito ?? null };
  }

  /**
   * The preparer of a narration job: speak the parts (two in flight), then join them. A part that fails fails the
   * job (the others are cancelled); a cancel of the job cancels its parts. After a restart, parts already spoken are
   * used again.
   */
  async prepare(record: JobRecord): Promise<Record<string, unknown>> {
    const started = Date.now();
    const spec = record.params.spec as unknown as NarrationSpec;
    const progress = structuredClone(record.params.meta.narration as NarrationProgress);
    const caller = this.callerOf(record);
    // The narration counted once against the key's daily quota; its parts do not count again.
    const partCaller: Caller = caller.principal?.kind === 'key' ? { ...caller, principal: { kind: 'key', key: { ...caller.principal.key, daily_job_quota: 0 } } } : caller;
    const total = spec.parts.length;
    const children = new Map<number, JobRecord>();
    const save = (): void => {
      this.jobs.patchMeta(record, { narration: progress });
    };
    const setPart = (n: number, change: Partial<NarrationPart>): void => {
      progress.parts[n] = { ...(progress.parts[n] as NarrationPart), ...change };
      save();
    };
    const begin = (n: number): void => {
      if (children.has(n) || n >= total) return;
      const earlier = progress.parts[n]?.job_id ? this.jobs.get(progress.parts[n]?.job_id as string) : null;
      if (earlier && earlier.state !== 'failed' && earlier.state !== 'cancelled') {
        children.set(n, earlier);
        return;
      }
      const part = spec.parts[n] as NarrationSpec['parts'][number];
      const who = spec.voices[voiceKey(part.speaker)] as SpeakerVoice;
      const child = this.api.gen.speech(partCaller, { ...who.body, input: part.text, response_format: 'wav', sample_rate: SPEECH_RATE }, this.config().voice_model, this.companion(), who.voice, {
        emotionVoice: who.emotionVoice,
        engineModels: this.config().voice_engines,
        splitHelpers: this.config().voice_split_helpers,
        meta: { hidden: true, parent_id: record.id, narration_part: n },
      });
      children.set(n, child);
      setPart(n, { state: 'queued', job_id: child.id });
    };
    const cancelAll = (): void => {
      for (const child of children.values()) if (this.jobs.isActive(child.id)) void this.jobs.cancel(child.id).catch(() => undefined);
    };
    const files: string[] = [];
    try {
      for (let n = 0; n < total; n += 1) {
        for (let ahead = n; ahead < Math.min(total, n + PART_WINDOW); ahead += 1) begin(ahead);
        const child = children.get(n) as JobRecord;
        const part = spec.parts[n] as NarrationSpec['parts'][number];
        this.jobs.progress(record.id, n / total, `Speaking part ${n + 1} of ${total} (${part.speaker ?? NARRATOR})`);
        const done = await this.waitPart(record, child.id, () => {
          const live = this.jobs.get(child.id);
          if (live?.state === 'running' && progress.parts[n]?.state !== 'running') setPart(n, { state: 'running' });
        });
        setPart(n, { state: done.state as NarrationPart['state'] });
        if (done.state !== 'succeeded') throw new ApiError(502, 'upstream_error', `Part ${n + 1} of ${total} (${part.speaker ?? NARRATOR}) failed: ${done.error?.message ?? done.state}`);
        const file = this.jobs.file(done, 'speech.wav') ?? (done.outputs[0] ? this.jobs.file(done, done.outputs[0]) : null);
        if (!file) throw new ApiError(502, 'upstream_error', `Part ${n + 1} of ${total} has no audio file`);
        files.push(file);
      }
    } catch (error) {
      cancelAll();
      if (this.jobs.cancelRequested(record.id)) for (const part of progress.parts) if (part.state === 'queued' || part.state === 'running' || part.state === 'waiting') part.state = 'cancelled';
      save();
      this.callers.delete(record.id);
      throw error;
    }
    this.jobs.progress(record.id, 0.99, 'Joining the parts');
    const joined = await this.join(record, files, spec);
    // The parts' own files are no longer needed: the narration holds them all.
    for (const child of children.values()) {
      try {
        if (!this.jobs.isActive(child.id)) this.jobs.remove(this.jobs.get(child.id) ?? child);
      } catch {
        // a part that cannot be removed now is swept with its parent later
      }
    }
    this.callers.delete(record.id);
    const characters = spec.parts.reduce((sum, part) => sum + part.text.length, 0);
    return {
      [PREPARED_RESULT]: {
        files: [{ name: joined.name, kind: 'audio', bytes: joined.bytes, mime: SPEECH_MIME[spec.response_format] }],
        metadata: {
          duration_s: joined.duration,
          sample_rate: outputRate(spec.response_format, spec.sample_rate),
          response_format: spec.response_format,
          parts: total,
          speakers: progress.speakers,
          characters,
          seconds: Math.round((Date.now() - started) / 100) / 10,
          normalized: spec.normalize,
          trimmed: spec.trim_silence,
        },
      },
    };
  }

  /** Wait for one part; give up when the narration is cancelled. */
  private async waitPart(record: JobRecord, id: string, tick: () => void): Promise<JobRecord> {
    const deadline = Date.now() + PART_TIMEOUT_MS;
    for (;;) {
      if (this.jobs.cancelRequested(record.id)) throw new ApiError(409, 'conflict', 'cancelled');
      try {
        return await this.jobs.wait(id, 1000);
      } catch (error) {
        if (!(error instanceof ApiError) || error.status !== 504) throw error;
      }
      tick();
      if (Date.now() > deadline) throw new ApiError(504, 'upstream_error', 'a part of the narration took too long');
    }
  }

  /**
   * Join the parts into the job's file: each part (a WAV of any rate) as mono 16-bit 24 kHz, the planned pause after
   * it, silence trimmed at the very start and end when asked; then encoded (ffmpeg) unless WAV or PCM at 24 kHz.
   */
  async join(record: JobRecord, files: string[], spec: Pick<NarrationSpec, 'parts' | 'response_format' | 'sample_rate' | 'normalize' | 'loudness_lufs' | 'trim_silence'>): Promise<{ name: string; bytes: number; duration: number }> {
    const dir = this.jobs.dirOf(record);
    const format = spec.response_format;
    // WAV at 24 kHz is the raw samples behind a header: room for it is left now and it is written at the end.
    const plainWav = format === 'wav' && spec.sample_rate === SPEECH_RATE && !spec.normalize;
    const rawPath = join(dir, 'narration.pcm.part');
    const fd = openSync(rawPath, 'w', 0o640);
    let samples = 0;
    try {
      if (plainWav) writeSync(fd, wavHeader(0));
      for (let index = 0; index < files.length; index += 1) {
        let pcm = await readSpeech(files[index] as string);
        if (spec.trim_silence && (index === 0 || index === files.length - 1)) {
          const bounds = soundBounds(pcm.samples);
          pcm = { rate: pcm.rate, samples: pcm.samples.subarray(index === 0 ? bounds.start : 0, index === files.length - 1 ? bounds.end : pcm.samples.length) };
        }
        writeSync(fd, pcmBytes(pcm.samples));
        samples += pcm.samples.length;
        const pause = Math.round((SPEECH_RATE * (spec.parts[index]?.pause_after_ms ?? 0)) / 1000);
        if (pause > 0 && index < files.length - 1) {
          writeSync(fd, Buffer.alloc(pause * 2));
          samples += pause;
        }
      }
      if (plainWav) writeSync(fd, wavHeader(samples * 2), 0, 44, 0);
    } finally {
      closeSync(fd);
    }
    const name = `speech.${format}`;
    const target = join(dir, name);
    const duration = Math.round((samples / SPEECH_RATE) * 1000) / 1000;
    try {
      if (format === 'pcm' && spec.sample_rate === SPEECH_RATE) {
        renameSync(rawPath, target);
      } else if (plainWav) {
        renameSync(rawPath, target);
      } else {
        const temp = join(dir, `speech.part.${format}`);
        const result = await ffmpeg(['-y', '-v', 'error', '-nostdin', '-f', 's16le', '-ar', String(SPEECH_RATE), '-ac', '1', '-i', rawPath, ...encoderArgs(format, spec.sample_rate, { normalize: spec.normalize, lufs: spec.loudness_lufs }), temp], { timeoutMs: 1_800_000 });
        if (result.code !== 0) {
          rmSync(temp, { force: true });
          throw new ApiError(500, 'upstream_error', result.code === null ? `ffmpeg is needed to make ${format.toUpperCase()} on this server (${result.stderr}); ask for wav instead` : `The narration could not be encoded as ${format}: ${result.stderr.slice(-300)}`);
        }
        renameSync(temp, target);
      }
    } finally {
      rmSync(rawPath, { force: true });
    }
    return { name, bytes: statSync(target).size, duration };
  }
}

/** One part's file as mono 16-bit 24 kHz: read directly when it is a WAV, else decoded by ffmpeg. */
async function readSpeech(path: string): Promise<Pcm> {
  const bytes = readFileSync(path);
  const wav = decodeWav(bytes);
  if (wav) return resample(wav, SPEECH_RATE);
  const result = await ffmpeg(['-v', 'error', '-nostdin', '-i', path, '-ac', '1', '-ar', String(SPEECH_RATE), '-f', 's16le', 'pipe:1'], { maxOutput: 512 * 1024 * 1024, timeoutMs: 300_000 });
  if (result.code !== 0) throw new ApiError(502, 'upstream_error', `a part of the narration could not be read: ${result.stderr.slice(-200)}`);
  const samples = new Int16Array(result.stdout.length >> 1);
  for (let index = 0; index < samples.length; index += 1) samples[index] = result.stdout.readInt16LE(index * 2);
  return { rate: SPEECH_RATE, samples };
}

/**
 * Turns the streamed PCM (mono s16le 24 kHz) into the asked format as it arrives. Raw PCM at 24 kHz passes through;
 * everything else goes through one ffmpeg process for the whole answer, so the deltas join into one valid file.
 * Without ffmpeg `end()` answers false and the caller sends the finished file instead.
 */
export class StreamEncoder {
  private child: ChildProcessWithoutNullStreams | null = null;
  private failed = false;
  private closed: Promise<boolean> | null = null;
  private readonly passthrough: boolean;

  constructor(
    format: string,
    rate: number,
    private readonly out: (bytes: Buffer) => void,
  ) {
    this.passthrough = format === 'pcm' && rate === SPEECH_RATE;
    if (this.passthrough) return;
    try {
      const child = spawn(ffmpegBinary(), guardInputs(['-v', 'error', '-nostdin', '-f', 's16le', '-ar', String(SPEECH_RATE), '-ac', '1', '-i', 'pipe:0', ...encoderArgs(format, rate), 'pipe:1']), {
        stdio: ['pipe', 'pipe', 'pipe'],
        env: { PATH: process.env.PATH ?? '/usr/bin:/bin', HOME: process.env.HOME ?? '/tmp' },
      });
      this.child = child;
      child.on('error', () => {
        this.failed = true;
      });
      child.stdin.on('error', () => {
        this.failed = true;
      });
      child.stdout.on('data', (bytes: Buffer) => this.out(bytes));
      child.stderr.on('data', () => undefined);
      this.closed = new Promise((resolve) => child.once('close', (code) => resolve(code === 0 && !this.failed)));
    } catch {
      this.failed = true;
    }
  }

  write(pcm: Buffer, _extra: { part?: unknown; parts?: unknown } = {}): void {
    if (this.passthrough) this.out(pcm);
    else if (this.child && !this.failed) this.child.stdin.write(pcm);
  }

  /** Flush what is left. True when every byte went out encoded. */
  async end(): Promise<boolean> {
    if (this.passthrough) return true;
    if (!this.child || this.failed || !this.closed) return false;
    this.child.stdin.end();
    const timer = setTimeout(() => this.child?.kill('SIGKILL'), 60_000);
    try {
      return await this.closed;
    } finally {
      clearTimeout(timer);
    }
  }

  abort(): void {
    if (this.child && this.child.exitCode === null) this.child.kill('SIGKILL');
    this.failed = true;
  }
}

/** The routes of long speech (scope `voice`). `/v1/audio/speech` with `stream_format: "sse"` is in `Api.speech`. */
export function speechProRoutes(pro: SpeechPro): RouteDef[] {
  return [
    {
      method: 'POST',
      path: '/v1/audio/narrations',
      profiles: API_PROFILES,
      auth: { scope: 'voice' },
      dialect: 'moonpie',
      generation: true,
      handler: (rc) => pro.created(rc, pro.createNarration(rc, rc.principal as Principal)),
    },
  ];
}

/** The preparer type narration jobs are registered under (`JobService.preparers`). */
export const NARRATION_PREPARER = PREPARE_TYPE;
