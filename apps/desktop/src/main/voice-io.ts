/**
 * Dictation and read-aloud (shared/voice-io.ts): the requests, made here in main with the key, which never reaches
 * the renderer.
 *
 * - `voice.transcribe` posts the recording as multipart to `POST /v1/audio/transcriptions` (OpenAI-compatible: the
 *   fields `file`, `model`, `language`, `prompt`, `response_format`) and answers with the text.
 * - `voice.readAloud` asks `POST /v1/audio/speech` for one piece of text in the server's default voice (or the one
 *   given) and answers with the bytes.
 *
 * A session's requests go to that session's server with its incognito header; the Studio's with the Studio's.
 */
import type { VoiceList } from '@moonpie/shared';
import type { ReadAloudRequest, ReadAloudResult, TranscribeRequest, TranscribeResult, VoiceIoChannel, VoiceTarget } from '../shared/voice-io.js';
import { transcriptOf } from '../shared/voice-io.js';
import { AppError } from './context.js';
import type { Handlers } from './ipc.js';
import { GenHttpError, genFetch, genJson, mimeOf } from './media.js';
import type { ServerAuth } from './server-api.js';

export const TRANSCRIBE_ROUTE = '/v1/audio/transcriptions';
export const SPEECH_ROUTE = '/v1/audio/speech';
/** The model name sent with a transcription (OpenAI's; the server picks its own speech-to-text model for it). */
export const TRANSCRIBE_MODEL = 'whisper-1';
const VOICE_TTL_MS = 10 * 60_000;
const FALLBACK_VOICE = 'af_heart';

export interface VoiceIoDeps {
  /** A plain server (null: the active one). */
  serverAuth(serverId: string | null): ServerAuth;
  /** A session's server, with its incognito header when it is incognito. */
  sessionAuth(sessionId: string): ServerAuth;
  /** The Studio's server, with its incognito header while the Studio is incognito. */
  studioAuth(): ServerAuth;
}

/** The multipart body of a transcription (pure, for tests). */
export function transcriptionForm(req: Pick<TranscribeRequest, 'audio' | 'language' | 'prompt'>): FormData {
  const form = new FormData();
  form.append('file', new Blob([req.audio.data as BlobPart], { type: req.audio.mime || 'application/octet-stream' }), req.audio.name);
  form.append('model', TRANSCRIBE_MODEL);
  form.append('response_format', 'json');
  if (req.language) form.append('language', req.language);
  if (req.prompt?.trim()) form.append('prompt', req.prompt.trim());
  return form;
}

/** A plain-English message for the failures people will meet (no route yet, no scope, nothing heard). */
export function friendlyError(err: unknown, what: 'transcribe' | 'speak'): unknown {
  if (!(err instanceof GenHttpError)) return err;
  if (err.status === 404 || err.status === 405) {
    return new AppError(
      'not_supported',
      what === 'transcribe' ? 'This server cannot turn speech into text yet (it has no /v1/audio/transcriptions route). Update the server, or type instead.' : 'This server cannot read text aloud (it has no speech route).',
    );
  }
  if (err.status === 401 || err.status === 403) {
    return new AppError('forbidden', what === 'transcribe' ? 'The key of this server may not use speech-to-text. Ask an admin to add the audio scope to it.' : 'The key of this server may not make speech. Ask an admin to add the audio scope to it.');
  }
  return err;
}

export class VoiceIoService {
  private readonly voices = new Map<string, { voice: string; at: number }>();

  constructor(private readonly deps: VoiceIoDeps) {}

  /** The server (and incognito header) a request of this target goes to. */
  authFor(target: VoiceTarget): ServerAuth {
    if (target.sessionId) return this.deps.sessionAuth(target.sessionId);
    if (target.studio) return this.deps.studioAuth();
    return this.deps.serverAuth(target.serverId ?? null);
  }

  async transcribe(req: TranscribeRequest): Promise<TranscribeResult> {
    const auth = this.authFor(req);
    const started = performance.now();
    let res: Response;
    try {
      res = await genFetch(auth, TRANSCRIBE_ROUTE, { method: 'POST', body: transcriptionForm(req), timeoutMs: 180_000 });
    } catch (err) {
      throw friendlyError(err, 'transcribe');
    }
    const type = res.headers.get('content-type') ?? '';
    const raw = await res.text();
    let body: unknown = raw;
    if (type.includes('json')) {
      try {
        body = JSON.parse(raw);
      } catch {
        body = raw;
      }
    }
    const out = transcriptOf(body);
    return { ...out, ms: Math.round(performance.now() - started) };
  }

  /** The server's default voice (`GET /v1/audio/voices`), kept for ten minutes per server. */
  async defaultVoice(auth: ServerAuth): Promise<string> {
    const key = auth.url;
    const hit = this.voices.get(key);
    if (hit && Date.now() - hit.at < VOICE_TTL_MS) return hit.voice;
    let voice = FALLBACK_VOICE;
    try {
      const list = await genJson<Partial<VoiceList>>(auth, '/v1/audio/voices', { timeoutMs: 15_000 });
      voice = list.default || list.data?.[0]?.id || FALLBACK_VOICE;
    } catch {
      /* an older server: its default voice name */
    }
    this.voices.set(key, { voice, at: Date.now() });
    return voice;
  }

  async readAloud(req: ReadAloudRequest): Promise<ReadAloudResult> {
    const auth = this.authFor(req);
    const voice = req.voice ?? (await this.defaultVoice(auth));
    let res: Response;
    try {
      // `markup: false`: a bracket in an answer is read as text, never taken as a pause or a sound tag.
      res = await genFetch(auth, SPEECH_ROUTE, { json: { input: req.text, voice, response_format: 'mp3', markup: false, ...(req.speed ? { speed: req.speed } : {}) }, timeoutMs: 180_000 });
    } catch (err) {
      throw friendlyError(err, 'speak');
    }
    const data = new Uint8Array(await res.arrayBuffer());
    const type = (res.headers.get('content-type') ?? '').split(';')[0]!.trim();
    return { mime: type && type !== 'application/octet-stream' ? type : mimeOf('speech.mp3'), data, name: 'speech.mp3', voice };
  }

  handlers(): Pick<Handlers, VoiceIoChannel> {
    return {
      'voice.transcribe': (req) => this.transcribe(req),
      'voice.readAloud': (req) => this.readAloud(req),
    };
  }
}
