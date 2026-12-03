import { EventEmitter } from 'node:events';
import { existsSync } from 'node:fs';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { ApiError } from '../../src/http/errors.js';
import { TRANSCRIPTION_MAX_BYTES, parseTranscription, transcribe, transcriptionBody } from '../../src/generators/transcriptions.js';
import { WORKER_PYTHON, fakeModel, machineModels, startGenServer, type GenServer } from './helpers.js';

/**
 * `POST /v1/audio/transcriptions` (OpenAI speech to text) on the voice worker's `stt` op. The fake worker answers a
 * clip that starts with `FAKE-STT:` + JSON + NUL with that text; anything else is silence.
 */

/** A WebM's first bytes (EBML magic and the "webm" doc type): uploads are typed by them, never by name. */
const webm = (rest: string | Buffer = ''): Buffer =>
  Buffer.concat([Buffer.from([0x1a, 0x45, 0xdf, 0xa3, 0x9f, 0x42, 0x86, 0x81, 0x01, 0x42, 0x82, 0x84]), Buffer.from('webm'), Buffer.isBuffer(rest) ? rest : Buffer.from(rest)]);
const said = (text: string, extra: Record<string, unknown> = {}): Buffer =>
  webm(Buffer.concat([Buffer.from(`FAKE-STT:${JSON.stringify({ text, ...extra })}`), Buffer.from([0]), Buffer.from('webm opus bytes')]));

function multipart(fields: Record<string, string>, file: { name: string; bytes: Buffer } | null): { body: Buffer; headers: Record<string, string> } {
  const boundary = '----stt-test';
  const parts = Object.entries(fields).map(([name, value]) => Buffer.from(`--${boundary}\r\nContent-Disposition: form-data; name="${name}"\r\n\r\n${value}\r\n`));
  if (file) parts.push(Buffer.concat([Buffer.from(`--${boundary}\r\nContent-Disposition: form-data; name="file"; filename="${file.name}"\r\nContent-Type: audio/webm\r\n\r\n`), file.bytes, Buffer.from('\r\n')]));
  parts.push(Buffer.from(`--${boundary}--\r\n`));
  return { body: Buffer.concat(parts), headers: { 'content-type': `multipart/form-data; boundary=${boundary}` } };
}

const refusal = (fn: () => unknown): ApiError => {
  try {
    fn();
  } catch (error) {
    if (error instanceof ApiError) return error;
    throw error;
  }
  throw new Error('expected a refusal');
};

describe('transcription requests', () => {
  it('reads the OpenAI fields, with defaults', () => {
    const audio = webm('some audio');
    expect(parseTranscription({ file: audio })).toEqual({ audio, language: '', format: 'json', model: null });
    expect(parseTranscription({ file: audio, model: 'whisper-1', language: ' EN ', response_format: 'verbose_json', temperature: 0, prompt: 'x' }))
      .toEqual({ audio, language: 'en', format: 'verbose_json', model: 'whisper-1' });
    // JSON callers may send base64 or a data: URL.
    expect(parseTranscription({ file: `data:audio/webm;base64,${audio.toString('base64')}` }).audio.equals(audio)).toBe(true);
  });

  it('refuses what it cannot do, naming the field', () => {
    expect(refusal(() => parseTranscription({})).param).toBe('file');
    expect(refusal(() => parseTranscription({ file: [Buffer.from('a'), Buffer.from('b')] })).param).toBe('file');
    expect(refusal(() => parseTranscription({ file: 'not base64 at all!' })).param).toBe('file');
    expect(refusal(() => parseTranscription({ file: webm('a'), language: 'english; rm -rf' })).param).toBe('language');
    expect(refusal(() => parseTranscription({ file: webm('a'), response_format: 'srt' })).param).toBe('response_format');
    expect(refusal(() => parseTranscription({ file: webm('a'), model: 5 })).param).toBe('model');
    const big = refusal(() => parseTranscription({ file: Buffer.alloc(TRANSCRIPTION_MAX_BYTES + 1) }));
    // Typed by the first bytes: a DASH manifest (alone or behind an ID3 tag) never reaches ffmpeg.
    const mpd = Buffer.from('<?xml version="1.0"?><MPD xmlns="urn:mpeg:dash:schema:mpd:2011"><Period><AdaptationSet><Representation><BaseURL>http://127.0.0.1:9/x</BaseURL></Representation></AdaptationSet></Period></MPD>');
    for (const file of [mpd, Buffer.concat([Buffer.from('ID3\x04\0\0\0\0\0\0', 'latin1'), mpd]), Buffer.from('plain text, not audio at all')]) {
      const refused = refusal(() => parseTranscription({ file }));
      expect([refused.status, refused.param]).toEqual([400, 'file']);
    }
    expect([big.status, big.param]).toEqual([413, 'file']);
  });

  it('answers in the shape asked for', () => {
    const done = { id: 'voice_1', params: { result: { text: ' Hello there. ', language: 'en', seconds: 0.4, tone: { seconds: 2.5, loud_db: -20 } } } } as never;
    expect(transcriptionBody(done, 'json')).toEqual({ text: 'Hello there.' });
    expect(transcriptionBody(done, 'text')).toBe('Hello there.');
    expect(transcriptionBody(done, 'verbose_json')).toMatchObject({ task: 'transcribe', language: 'en', duration: 2.5, text: 'Hello there.', segments: [{ id: 0, start: 0, end: 2.5, text: 'Hello there.' }] });
  });
});

describe('a transcription that runs out of time', () => {
  it('cancels the hidden job and deletes it with its recording', async () => {
    const record = { id: 'voice_t', state: 'running', params: { result: {} } };
    let active = true;
    const removed: unknown[] = [];
    const api = {
      config: () => ({ voice_model: 'voice' }),
      pool: { hasGenerator: () => true },
      caller: () => ({ cls: 'interactive', incognito: null }),
      jobs: {
        newId: () => record.id,
        submit: () => record,
        isActive: () => active,
        get: () => record,
        wait: () => Promise.reject(new ApiError(504, 'upstream_error', 'the job did not finish in time; poll its status')),
        cancel: async () => {
          active = false;
          return { ...record, state: 'cancelled' };
        },
        remove: (r: unknown) => removed.push(r),
      },
    };
    const rc = { req: { body: { file: webm('audio') } }, reply: { raw: Object.assign(new EventEmitter(), { writableFinished: false }) } };
    const error = await transcribe(api as never, rc as never, {} as never).catch((e: unknown) => e);
    expect(error).toBeInstanceOf(ApiError);
    expect((error as ApiError).status).toBe(504);
    expect((error as ApiError).message).not.toMatch(/poll/);
    expect(removed).toHaveLength(1);
  });
});

describe.skipIf(!existsSync(WORKER_PYTHON))('POST /v1/audio/transcriptions', () => {
  let server: GenServer;
  let ann: string;
  let images: string;

  beforeAll(async () => {
    server = await startGenServer({
      models: machineModels({ voice: fakeModel({ kind: 'voice', eligible: [1, 2], vram_mb: 8000, files: [{ name: 'speech.mp3', bytes: 3000 }], duration_s: 0.1, extra: { idle_ttl_s: 3 } }) }),
    });
    ann = server.createKey({ name: 'ann', scopes: ['voice'] }).key;
    images = server.createKey({ name: 'pics', scopes: ['images'] }).key;
  }, 60_000);
  afterAll(async () => {
    await server?.close();
  });

  const voiceJobs = (): number => (server.app.ctx.db.all("SELECT id FROM jobs WHERE kind = 'voice'") as unknown[]).length;

  it('turns an upload into text (json, text, verbose_json) and keeps nothing', async () => {
    const before = voiceJobs();
    const json = await server.call('/v1/audio/transcriptions', { key: ann, ...multipart({ model: 'whisper-1' }, { name: 'note.webm', bytes: said('what is two plus two') }) });
    expect(json.status).toBe(200);
    expect(json.json).toEqual({ text: 'what is two plus two' });

    const text = await server.call('/v1/audio/transcriptions', { key: ann, ...multipart({ response_format: 'text', language: 'en' }, { name: 'note.webm', bytes: said('plain words') }) });
    expect([text.status, text.text]).toEqual([200, 'plain words']);
    expect(text.headers['content-type']).toMatch(/^text\/plain/);

    const verbose = await server.call('/v1/audio/transcriptions', { key: ann, ...multipart({ response_format: 'verbose_json', language: 'fr' }, { name: 'note.webm', bytes: said('bonjour', { tone: { seconds: 1.5 } }) }) });
    expect(verbose.json).toMatchObject({ task: 'transcribe', language: 'fr', duration: 1.5, text: 'bonjour', segments: [{ text: 'bonjour' }] });

    // Silence is an empty text, not an error.
    const quiet = await server.call('/v1/audio/transcriptions', { key: ann, ...multipart({}, { name: 'quiet.webm', bytes: webm('just noise, no words in here') }) });
    expect([quiet.status, quiet.json]).toEqual([200, { text: '' }]);

    // The recordings and their jobs are gone.
    expect(voiceJobs()).toBe(before);
  }, 60_000);

  it('answers OpenAI-shaped errors and needs the voice scope', async () => {
    const missing = await server.call('/v1/audio/transcriptions', { key: ann, ...multipart({ model: 'whisper-1' }, null) });
    expect(missing.status).toBe(400);
    expect(missing.json.error).toMatchObject({ type: 'invalid_request_error', param: 'file' });
    const srt = await server.call('/v1/audio/transcriptions', { key: ann, ...multipart({ response_format: 'srt' }, { name: 'a.webm', bytes: said('x') }) });
    expect([srt.status, srt.json.error.param]).toEqual([400, 'response_format']);
    const json = await server.call('/v1/audio/transcriptions', { key: ann, body: { file: said('sent as base64').toString('base64') } });
    expect(json.json).toEqual({ text: 'sent as base64' });
    expect((await server.call('/v1/audio/transcriptions', { key: images, ...multipart({}, { name: 'a.webm', bytes: said('x') }) })).status).toBe(403);
    expect((await server.call('/v1/audio/transcriptions', { ...multipart({}, { name: 'a.webm', bytes: said('x') }) })).status).toBe(401);
  }, 60_000);
});
