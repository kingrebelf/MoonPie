import { createServer, type Server } from 'node:http';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { api, isChannel } from '../src/shared/api';
import { DICTATION_MAX_BYTES, ReadAloudRequestSchema, TranscribeRequestSchema, clock, insertDictation, speakableText, speechChunks, transcriptOf } from '../src/shared/voice-io';
import { VoiceIoService, friendlyError, transcriptionForm } from '../src/main/voice-io';
import { GenHttpError } from '../src/main/media';
import { ReadAloudPlayer, type ReadAloudState } from '../src/renderer/lib/read-aloud';
import { HEADER_INCOGNITO } from '@moonpie/shared';

const audio = { data: new Uint8Array([26, 69, 223, 163]), mime: 'audio/webm;codecs=opus', name: 'recording.webm' };

describe('voice channels', () => {
  it('declares both channels', () => {
    expect(isChannel('voice.transcribe')).toBe(true);
    expect(isChannel('voice.readAloud')).toBe(true);
  });

  it('checks a transcription request', () => {
    const ok = (v: unknown) => api['voice.transcribe'].schema.safeParse(v).success;
    expect(ok({ audio })).toBe(true);
    expect(ok({ audio, language: 'en', prompt: 'Moon-Pie, ComfyUI', sessionId: 's1' })).toBe(true);
    expect(ok({ audio, language: 'pt-BR', studio: true })).toBe(true);
    expect(ok({ audio: { ...audio, data: new Uint8Array() } })).toBe(false);
    expect(ok({ audio: { ...audio, data: new Uint8Array(DICTATION_MAX_BYTES + 1) } })).toBe(false);
    expect(ok({ audio: { ...audio, name: '../x.webm' } })).toBe(false);
    expect(ok({ audio: { ...audio, data: [1, 2] } })).toBe(false);
    expect(ok({ audio, language: 'English' })).toBe(false);
    expect(ok({ audio, extra: 1 })).toBe(false);
    expect(TranscribeRequestSchema.safeParse({ audio, prompt: 'x'.repeat(1001) }).success).toBe(false);
  });

  it('checks a read-aloud request', () => {
    const ok = (v: unknown) => ReadAloudRequestSchema.safeParse(v).success;
    expect(ok({ text: 'Hello there.' })).toBe(true);
    expect(ok({ text: 'Hi', voice: 'af_heart', speed: 1.2, serverId: 's1' })).toBe(true);
    expect(ok({ text: '   ' })).toBe(false);
    expect(ok({ text: 'x'.repeat(4097) })).toBe(false);
    expect(ok({ text: 'Hi', voice: '../etc' })).toBe(false);
    expect(ok({ text: 'Hi', speed: 3 })).toBe(false);
  });
});

describe('voice helpers', () => {
  it('reads the text out of every transcription answer shape', () => {
    expect(transcriptOf({ text: ' Hello  world ' })).toEqual({ text: 'Hello world', language: null, durationS: null });
    expect(transcriptOf({ text: 'Hola', language: 'es', duration: 1.5 })).toEqual({ text: 'Hola', language: 'es', durationS: 1.5 });
    expect(transcriptOf({ segments: [{ text: 'One.' }, { text: 'Two.' }] }).text).toBe('One. Two.');
    expect(transcriptOf('plain text\n').text).toBe('plain text');
    expect(transcriptOf(null).text).toBe('');
  });

  it('adds dictated words after what is in the box', () => {
    expect(insertDictation('', ' hello ')).toBe('hello');
    expect(insertDictation('Fix the', 'login bug')).toBe('Fix the login bug');
    expect(insertDictation('Fix the   ', 'bug')).toBe('Fix the bug');
    expect(insertDictation('Line one\n', 'line two')).toBe('Line one\nline two');
    expect(insertDictation('keep', '   ')).toBe('keep');
  });

  it('turns Markdown into words to say', () => {
    const md = [
      '## Summary',
      'I fixed **two** bugs in `server.ts`, see [the PR](https://example.com/pr/1).',
      '',
      '```ts',
      'const secret = 1;',
      '```',
      '',
      '- first item',
      '1. second item',
      '> a quote',
      '',
      '| Name | Size |',
      '| --- | ---: |',
      '| a.png | 2 MB |',
      '',
      'Visit https://moonpie.invalid now. <b>bold</b> and _soft_ text.',
    ].join('\n');
    const out = speakableText(md);
    expect(out).toContain('Summary.');
    expect(out).toContain('I fixed two bugs in server.ts, see the PR.');
    expect(out).toContain('(code block skipped)');
    expect(out).not.toContain('const secret');
    expect(out).not.toMatch(/[`*#|]/);
    expect(out).toContain('first item');
    expect(out).toContain('second item');
    expect(out).toContain('a quote');
    expect(out).toContain('Name, Size.');
    expect(out).toContain('a.png, 2 MB.');
    expect(out).toContain('Visit a link now.');
    expect(out).toContain('bold and soft text.');
    expect(out).not.toContain('example.com');
    // An unclosed fence (still streaming) is skipped to the end.
    expect(speakableText('Here:\n```py\nprint(1)\n')).toBe('Here:\n\n(code block skipped)');
    // Underscores inside names stay.
    expect(speakableText('Run snake_case_name today.')).toBe('Run snake_case_name today.');
  });

  it('cuts long text at sentence ends', () => {
    const text = Array.from({ length: 30 }, (_, i) => `Sentence number ${i} is here.`).join(' ');
    const { chunks, truncated } = speechChunks(text, 100);
    expect(truncated).toBe(false);
    for (const c of chunks) expect(c.length).toBeLessThanOrEqual(100);
    for (const c of chunks) expect(c).toMatch(/\.$/);
    expect(chunks.join(' ')).toBe(text);
    // A sentence longer than a chunk is cut at a space.
    const long = speechChunks(`${'word '.repeat(60)}end.`, 50);
    for (const c of long.chunks) expect(c.length).toBeLessThanOrEqual(50);
    expect(long.chunks.join(' ').replace(/\s+/g, ' ')).toBe(`${'word '.repeat(60)}end.`);
    // Too many pieces: only the start is read.
    const many = speechChunks(text, 40, 3);
    expect(many.chunks).toHaveLength(3);
    expect(many.truncated).toBe(true);
    expect(speechChunks('')).toEqual({ chunks: [], truncated: false });
  });

  it('shows a timer', () => {
    expect(clock(0)).toBe('0:00');
    expect(clock(7.9)).toBe('0:07');
    expect(clock(102)).toBe('1:42');
  });

  it('builds the OpenAI-style multipart body', async () => {
    const form = transcriptionForm({ audio, language: 'en', prompt: '  Moon-Pie ' });
    expect(form.get('model')).toBe('whisper-1');
    expect(form.get('response_format')).toBe('json');
    expect(form.get('language')).toBe('en');
    expect(form.get('prompt')).toBe('Moon-Pie');
    const file = form.get('file') as File;
    expect(file.name).toBe('recording.webm');
    expect(file.type).toBe('audio/webm;codecs=opus');
    expect(new Uint8Array(await file.arrayBuffer())).toEqual(audio.data);
    const bare = transcriptionForm({ audio });
    expect(bare.has('language')).toBe(false);
    expect(bare.has('prompt')).toBe(false);
  });

  it('explains a missing route or scope in plain words', () => {
    expect((friendlyError(new GenHttpError(404, 'not_found', 'x'), 'transcribe') as Error).message).toMatch(/cannot turn speech into text/);
    expect((friendlyError(new GenHttpError(403, 'forbidden', 'x'), 'speak') as Error).message).toMatch(/may not make speech/);
    const other = new GenHttpError(500, 'boom', 'x');
    expect(friendlyError(other, 'speak')).toBe(other);
  });
});

/* ------------------------------------------------- against a fake server */

interface Seen {
  method: string;
  url: string;
  type: string;
  auth: string;
  incognito: string;
  body: Buffer;
}
let server: Server;
let base = '';
const seen: Seen[] = [];
let transcribeAnswer: { status: number; type: string; body: string } = { status: 200, type: 'application/json', body: JSON.stringify({ text: 'Make the button blue.' }) };

beforeAll(async () => {
  server = createServer(async (req, res) => {
    const chunks: Buffer[] = [];
    for await (const c of req) chunks.push(c as Buffer);
    seen.push({ method: req.method ?? '', url: req.url ?? '', type: req.headers['content-type'] ?? '', auth: String(req.headers.authorization ?? ''), incognito: String(req.headers[HEADER_INCOGNITO] ?? ''), body: Buffer.concat(chunks) });
    const url = req.url ?? '';
    if (url === '/v1/audio/transcriptions') return res.writeHead(transcribeAnswer.status, { 'content-type': transcribeAnswer.type }).end(transcribeAnswer.body);
    if (url === '/v1/audio/voices') return res.writeHead(200, { 'content-type': 'application/json' }).end(JSON.stringify({ object: 'list', data: [{ object: 'voice', id: 'bf_emma' }], default: 'bf_emma' }));
    if (url === '/v1/audio/speech') return res.writeHead(200, { 'content-type': 'audio/mpeg' }).end(Buffer.from('ID3'));
    res.writeHead(404, { 'content-type': 'application/json' }).end(JSON.stringify({ error: { code: 'not_found', message: url } }));
  });
  await new Promise<void>((r) => server.listen(0, '127.0.0.1', r));
  const a = server.address();
  base = `http://127.0.0.1:${typeof a === 'object' && a ? a.port : 0}`;
});
afterAll(() => new Promise<void>((r) => server.close(() => r())));

function service(): { svc: VoiceIoService; asked: string[] } {
  const asked: string[] = [];
  const svc = new VoiceIoService({
    serverAuth: (id) => (asked.push(`server:${id}`), { url: base, apiKey: 'mp_test_secret' }),
    sessionAuth: (id) => (asked.push(`session:${id}`), { url: base, apiKey: 'mp_test_secret', headers: { [HEADER_INCOGNITO]: 'inc_abc' } }),
    studioAuth: () => (asked.push('studio'), { url: base, apiKey: 'mp_test_secret' }),
  });
  return { svc, asked };
}

describe('VoiceIoService', () => {
  it('posts the recording as multipart and answers with the text', async () => {
    seen.length = 0;
    const { svc, asked } = service();
    const res = await svc.transcribe(TranscribeRequestSchema.parse({ audio, language: 'en', serverId: 's2' }));
    expect(res.text).toBe('Make the button blue.');
    expect(res.ms).toBeGreaterThanOrEqual(0);
    expect(asked).toEqual(['server:s2']);
    const post = seen[0]!;
    expect(post.method).toBe('POST');
    expect(post.url).toBe('/v1/audio/transcriptions');
    expect(post.auth).toBe('Bearer mp_test_secret');
    expect(post.type).toMatch(/^multipart\/form-data; boundary=/);
    const form = await new Response(new Uint8Array(post.body), { headers: { 'content-type': post.type } }).formData();
    expect(form.get('language')).toBe('en');
    expect(form.get('model')).toBe('whisper-1');
    expect(new Uint8Array(await (form.get('file') as File).arrayBuffer())).toEqual(audio.data);
  });

  it("uses a session's server with its incognito header, and the Studio's", async () => {
    seen.length = 0;
    const { svc, asked } = service();
    await svc.transcribe(TranscribeRequestSchema.parse({ audio, sessionId: 'sess1' }));
    await svc.transcribe(TranscribeRequestSchema.parse({ audio, studio: true }));
    await svc.transcribe(TranscribeRequestSchema.parse({ audio }));
    expect(asked).toEqual(['session:sess1', 'studio', 'server:null']);
    expect(seen[0]!.incognito).toBe('inc_abc');
    expect(seen[1]!.incognito).toBe('');
  });

  it('accepts a plain-text answer and explains a server without the route', async () => {
    const { svc } = service();
    transcribeAnswer = { status: 200, type: 'text/plain', body: 'just words\n' };
    expect((await svc.transcribe(TranscribeRequestSchema.parse({ audio }))).text).toBe('just words');
    transcribeAnswer = { status: 404, type: 'application/json', body: JSON.stringify({ error: { code: 'not_found', message: 'no' } }) };
    await expect(svc.transcribe(TranscribeRequestSchema.parse({ audio }))).rejects.toThrow(/cannot turn speech into text/);
    transcribeAnswer = { status: 200, type: 'application/json', body: JSON.stringify({ text: 'Make the button blue.' }) };
  });

  it("reads aloud in the server's default voice, with markup off", async () => {
    seen.length = 0;
    const { svc } = service();
    const res = await svc.readAloud(ReadAloudRequestSchema.parse({ text: 'Hello [pause 1s] there.' }));
    expect(res).toMatchObject({ mime: 'audio/mpeg', name: 'speech.mp3', voice: 'bf_emma' });
    expect(Buffer.from(res.data).toString()).toBe('ID3');
    const speech = seen.find((s) => s.url === '/v1/audio/speech')!;
    expect(JSON.parse(speech.body.toString())).toEqual({ input: 'Hello [pause 1s] there.', voice: 'bf_emma', response_format: 'mp3', markup: false });
    // The default voice is remembered: the second read asks only for speech.
    seen.length = 0;
    await svc.readAloud(ReadAloudRequestSchema.parse({ text: 'Again.', speed: 1.25, voice: 'af_heart' }));
    expect(seen.map((s) => s.url)).toEqual(['/v1/audio/speech']);
    expect(JSON.parse(seen[0]!.body.toString())).toMatchObject({ voice: 'af_heart', speed: 1.25 });
  });
});

/* ------------------------------------------------------ the read-aloud player */

function fakePlayer(opts: { failAt?: number } = {}) {
  const fetched: string[] = [];
  const played: string[] = [];
  const revoked: string[] = [];
  const pending: { url: string; done: () => void }[] = [];
  const player = new ReadAloudPlayer({
    fetchPart: async (text) => {
      fetched.push(text);
      if (opts.failAt === fetched.length - 1) throw new Error('server said no');
      return `blob:${fetched.length - 1}`;
    },
    play: (url, signal) =>
      new Promise<void>((resolve) => {
        played.push(url);
        const done = () => resolve();
        signal.addEventListener('abort', done);
        pending.push({ url, done });
      }),
    revoke: (url) => revoked.push(url),
  });
  const states: ReadAloudState[] = [];
  player.subscribe(() => states.push(player.get()));
  return { player, fetched, played, revoked, pending, states };
}
const tick = () => new Promise((r) => setTimeout(r, 0));

describe('ReadAloudPlayer', () => {
  const long = Array.from({ length: 5 }, (_, i) => `This is sentence ${i} of a long answer that goes on for a while to fill the piece.`).join(' ').repeat(12);

  it('plays piece after piece, fetching the next while one plays', async () => {
    const f = fakePlayer();
    const run = f.player.read('m1', long);
    await tick();
    expect(f.player.get()).toMatchObject({ id: 'm1', phase: 'playing', part: 0 });
    const parts = f.player.get().parts;
    expect(parts).toBeGreaterThan(2);
    expect(f.fetched).toHaveLength(2);
    for (let i = 0; i < parts; i++) {
      await tick();
      f.pending.shift()!.done();
      await tick();
    }
    await run;
    expect(f.played).toEqual(Array.from({ length: parts }, (_, i) => `blob:${i}`));
    expect(new Set(f.revoked)).toEqual(new Set(f.played));
    expect(f.player.get().phase).toBe('idle');
  });

  it('stops when pressed again, and one message at a time', async () => {
    const f = fakePlayer();
    const first = f.player.toggle('m1', long);
    await tick();
    expect(f.player.get().id).toBe('m1');
    const second = f.player.toggle('m2', 'Short answer.');
    await first;
    await tick();
    expect(f.player.get()).toMatchObject({ id: 'm2', phase: 'playing', parts: 1 });
    await f.player.toggle('m2', 'Short answer.');
    await second;
    expect(f.player.get().phase).toBe('idle');
    await tick();
    // Everything fetched was given back, played or not.
    expect(new Set(f.revoked)).toEqual(new Set(f.fetched.map((_, i) => `blob:${i}`)));
  });

  it('reports a failure and goes back to idle', async () => {
    const f = fakePlayer({ failAt: 0 });
    await expect(f.player.read('m1', 'Hello.')).rejects.toThrow('server said no');
    expect(f.player.get().phase).toBe('idle');
  });

  it('does nothing for an answer with no words', async () => {
    const f = fakePlayer();
    await f.player.read('m2', '   ');
    expect(f.fetched).toHaveLength(0);
    expect(f.player.get()).toMatchObject({ id: null, phase: 'idle' });
  });
});
