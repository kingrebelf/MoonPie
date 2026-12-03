import type { Principal } from '../auth/principal.js';
import { ApiError, badRequest } from '../http/errors.js';
import type { RouteContext } from '../http/registry.js';
import { isRecord } from '../util/misc.js';
import type { Api } from './api.js';
import type { JobRecord } from './jobs.js';
import { decodeBlob } from './uploads.js';

/** OpenAI's own upload limit for `/v1/audio/transcriptions`. */
export const TRANSCRIPTION_MAX_BYTES = 25 * 1024 * 1024;
/** How long one transcription may take, queue included (the voice worker may have to load first). */
const TRANSCRIPTION_TIMEOUT_MS = 300_000;
export const TRANSCRIPTION_FORMATS = ['json', 'text', 'verbose_json'] as const;
export type TranscriptionFormat = (typeof TRANSCRIPTION_FORMATS)[number];

export interface TranscriptionRequest {
  audio: Buffer;
  /** Whisper language code, lower case; empty = detect. */
  language: string;
  format: TranscriptionFormat;
  /** What the client asked for (`whisper-1`, …); echoed, never used to pick a worker. */
  model: string | null;
}

/**
 * Read a `POST /v1/audio/transcriptions` body (OpenAI multipart: `file`, `model`, `language`, `response_format`; JSON
 * with `file` as base64 or a data: URL works too). Fields OpenAI has that this server cannot honour (`prompt`,
 * `temperature`, `timestamp_granularities`) are accepted and ignored; `srt` and `vtt` are refused because the voice
 * worker gives no timings per segment.
 */
export function parseTranscription(body: unknown): TranscriptionRequest {
  const input = isRecord(body) ? body : {};
  const file = input.file ?? input.audio;
  if (file === undefined || file === null || file === '') throw badRequest('file is required: the audio to transcribe (multipart field "file")', 'file');
  if (Array.isArray(file)) throw badRequest('send one file', 'file');
  let audio: Buffer;
  try {
    // Typed by the first bytes: only audio and video files go on to ffmpeg (a playlist would make it fetch URLs).
    audio = decodeBlob(file, { label: 'file', maxBytes: TRANSCRIPTION_MAX_BYTES, families: ['audio', 'video'] }).bytes;
  } catch (error) {
    if (error instanceof ApiError) throw new ApiError(error.status === 413 ? 413 : 400, error.status === 413 ? 'payload_too_large' : 'invalid_request', error.message, { param: 'file' });
    throw error;
  }
  const rawLanguage = input.language ?? '';
  if (typeof rawLanguage !== 'string' || !/^[A-Za-z-]{0,8}$/.test(rawLanguage.trim())) throw badRequest('language must be a language code such as "en" (up to 8 letters), or left out to detect it', 'language');
  const rawFormat = input.response_format ?? 'json';
  if (typeof rawFormat !== 'string' || !(TRANSCRIPTION_FORMATS as readonly string[]).includes(rawFormat)) {
    throw badRequest(`response_format must be one of ${TRANSCRIPTION_FORMATS.join(', ')} (srt and vtt are not supported)`, 'response_format');
  }
  const model = input.model;
  if (model !== undefined && model !== null && (typeof model !== 'string' || model.length > 200)) throw badRequest('model must be a string', 'model');
  return { audio, language: rawLanguage.trim().toLowerCase(), format: rawFormat as TranscriptionFormat, model: typeof model === 'string' && model ? model : null };
}

/** The body of a finished transcription, in the shape `response_format` asks for. */
export function transcriptionBody(done: Pick<JobRecord, 'id' | 'params'>, format: TranscriptionFormat): string | Record<string, unknown> {
  const result = done.params.result;
  const text = typeof result.text === 'string' ? result.text.trim() : '';
  if (format === 'text') return text;
  if (format === 'json') return { text };
  const tone = isRecord(result.tone) ? result.tone : {};
  const duration = typeof tone.seconds === 'number' ? tone.seconds : null;
  return {
    task: 'transcribe',
    language: typeof result.language === 'string' ? result.language : '',
    duration,
    text,
    // The worker reads the whole clip as one piece: one segment, no word timings.
    segments: text ? [{ id: 0, start: 0, end: duration ?? 0, text }] : [],
    moonpie: { seconds: typeof result.seconds === 'number' ? result.seconds : null, tone },
  };
}

/**
 * `POST /v1/audio/transcriptions` (OpenAI): one hidden `stt` job on the voice worker (faster-whisper), awaited, then
 * deleted with its upload, so no recording is kept. A client that goes away cancels the job.
 */
export async function transcribe(api: Api, rc: RouteContext, principal: Principal): Promise<unknown> {
  const request = parseTranscription(rc.req.body);
  const model = api.config().voice_model;
  if (!api.pool.hasGenerator(model)) throw new ApiError(503, 'model_unavailable', 'speech to text needs the voice worker, which is not installed on this server');
  const caller = api.caller(rc, principal);
  const job = api.jobs.submit({
    id: api.jobs.newId('voice'),
    kind: 'voice',
    model,
    op: 'stt',
    spec: { audio: { base64: request.audio.toString('base64') }, format: 'auto', ...(request.language ? { language: request.language } : {}) },
    public: { op: 'transcription', language: request.language || null, response_format: request.format, ...(request.model ? { model: request.model } : {}), bytes: request.audio.length },
    meta: { hidden: true, logical_op: 'stt' },
    principal,
    cls: caller.cls,
    incognito: caller.incognito,
  });
  const raw = rc.reply.raw;
  const onClose = (): void => {
    if (!raw.writableFinished && api.jobs.isActive(job.id)) void api.jobs.cancel(job.id).catch(() => undefined);
  };
  raw.once('close', onClose);
  let done: JobRecord;
  try {
    done = await api.jobs.wait(job.id, TRANSCRIPTION_TIMEOUT_MS);
  } catch (error) {
    // Out of time: the job is hidden, so nobody could poll it. Stop it and drop it with its recording.
    const stopped = api.jobs.isActive(job.id) ? await api.jobs.cancel(job.id).catch(() => null) : api.jobs.get(job.id);
    if (stopped && !api.jobs.isActive(stopped.id)) {
      try {
        api.jobs.remove(stopped);
      } catch {
        // already gone
      }
    }
    if (error instanceof ApiError && error.status === 504) throw new ApiError(504, 'upstream_error', 'the transcription did not finish in time; try a shorter recording or try again later');
    throw error;
  } finally {
    raw.off('close', onClose);
  }
  try {
    if (done.state !== 'succeeded') {
      const invalid = done.error?.code === 'invalid_spec';
      const field = typeof done.params.result.field === 'string' ? done.params.result.field : undefined;
      throw new ApiError(invalid ? 400 : done.error?.code === 'model_unavailable' ? 503 : 502, invalid ? 'invalid_request' : 'upstream_error', done.error?.message ?? 'transcription failed', invalid && field ? { param: field === 'audio' ? 'file' : field } : {});
    }
    const answer = transcriptionBody(done, request.format);
    if (typeof answer === 'string') return rc.reply.type('text/plain; charset=utf-8').send(answer);
    return answer;
  } finally {
    // Nothing of the recording stays on the server.
    if (!api.jobs.isActive(done.id)) {
      try {
        api.jobs.remove(done);
      } catch {
        // already gone
      }
    }
  }
}
