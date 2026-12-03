import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { request as httpRequest } from 'node:http';
import { join } from 'node:path';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { AVATAR_UI_CALLS, DEFAULTS, ExpressionTag, SCHEMA, Sentences, buildPrompt, cleanSettings, speakable, tlv } from '../../src/generators/avatar.js';
import { PRESETS, ttsParams } from '../../src/generators/avatar-settings.js';
import { startFakeLlama, type FakeLlama } from '../fake-llama.mjs';
import { waitFor } from '../helpers.js';
import { machineModels, png, startGenServer, type GenServer } from './helpers.js';

interface Frame {
  kind: string;
  json?: Record<string, any>; // eslint-disable-line @typescript-eslint/no-explicit-any
  segment?: number;
  index?: number;
  bytes?: number;
}

/** Decode the binary TLV stream of a turn: kind byte, uint32 big-endian length, payload. */
function decode(body: Buffer): Frame[] {
  const frames: Frame[] = [];
  let offset = 0;
  while (offset + 5 <= body.length) {
    const kind = String.fromCharCode(body[offset] as number);
    const length = body.readUInt32BE(offset + 1);
    const payload = body.subarray(offset + 5, offset + 5 + length);
    offset += 5 + length;
    if (kind === 'J') frames.push({ kind, json: JSON.parse(payload.toString('utf8')) });
    else if (kind === 'A') frames.push({ kind, segment: payload.readUInt32BE(0), bytes: payload.length - 4 });
    else frames.push({ kind, segment: payload.readUInt32BE(0), index: payload.readUInt32BE(4), bytes: payload.length - 8 });
  }
  expect(offset).toBe(body.length);
  return frames;
}
const label = (frame: Frame): string => (frame.kind === 'J' ? `J:${frame.json!.type}` : `${frame.kind}${frame.segment}`);

function multipart(fields: Record<string, string>, file: { name: string; bytes: Buffer }): { body: Buffer; headers: Record<string, string> } {
  const boundary = '----avatar-test';
  const parts = Object.entries(fields).map(([name, value]) => Buffer.from(`--${boundary}\r\nContent-Disposition: form-data; name="${name}"\r\n\r\n${value}\r\n`));
  parts.push(Buffer.concat([Buffer.from(`--${boundary}\r\nContent-Disposition: form-data; name="file"; filename="${file.name}"\r\n\r\n`), file.bytes, Buffer.from(`\r\n--${boundary}--\r\n`)]));
  return { body: Buffer.concat(parts), headers: { 'content-type': `multipart/form-data; boundary=${boundary}` } };
}

/** Mono 16-bit PCM of a wobbling tone (speech-like enough for the silence and loudness filters). */
function tone(seconds: number, rate: number): Buffer {
  const out = Buffer.alloc(Math.floor(seconds * rate) * 2);
  for (let n = 0; n < out.length / 2; n += 1) out.writeInt16LE(Math.round(9000 * Math.sin((2 * Math.PI * (180 + 60 * Math.sin(n / 2000)) * n) / rate)), n * 2);
  return out;
}
function wav(pcm: Buffer, rate: number): Buffer {
  const header = Buffer.alloc(44);
  header.write('RIFF', 0, 'latin1');
  header.writeUInt32LE(36 + pcm.length, 4);
  header.write('WAVEfmt ', 8, 'latin1');
  header.writeUInt32LE(16, 16);
  header.writeUInt16LE(1, 20);
  header.writeUInt16LE(1, 22);
  header.writeUInt32LE(rate, 24);
  header.writeUInt32LE(rate * 2, 28);
  header.writeUInt16LE(2, 32);
  header.writeUInt16LE(16, 34);
  header.write('data', 36, 'latin1');
  header.writeUInt32LE(pcm.length, 40);
  return Buffer.concat([header, pcm]);
}
/** What the microphone sent, for the stand-in voice worker: the words it will "hear", then real sound. */
function spoken(text: string, toneOfVoice: Record<string, number> = {}, seconds = 3.5): string {
  const head = Buffer.from(`FAKE-STT:${JSON.stringify({ text, tone: toneOfVoice })}\0`);
  return Buffer.concat([head, Buffer.alloc(head.length % 2), tone(seconds, 16000)]).toString('base64');
}

describe('avatar: settings, prompt and stream helpers', () => {
  it('cleans settings: known keys only, ranges clamped, options checked, text cut', () => {
    const cleaned = cleanSettings({ zoom: 500, speed: 0.1, engine: 'bogus', feel: 'noir', name: 'x'.repeat(90), expressions: 0, unknown: 1, memory: 7 });
    expect(cleaned).toMatchObject({ zoom: 180, speed: 0.7, engine: 'kokoro', feel: 'noir', expressions: false, memory: 7 });
    expect((cleaned.name as string).length).toBe(40);
    expect(cleaned).not.toHaveProperty('unknown');
    expect(cleanSettings(null)).toEqual(DEFAULTS);
    // The legacy defaults of the settings page.
    expect(DEFAULTS).toMatchObject({ look: 'maya', voice: 'af_heart', engine: 'kokoro', length: 'short', language: 'English', memory: 16, creativity: 60, end_pause: 700, pause_ms: 160, chin: 10, picture_quality: 80, camera_detail: '448', see_user: false, role: 'assistant', mood: 'neutral', style: 'conversational', speak_first: true, hear_tone: true, react: 40 });
    expect(SCHEMA.map((group) => group.id)).toEqual(['look', 'voice', 'personality', 'rules', 'conversation', 'vision']);
    expect(PRESETS.map((preset) => [preset.id, preset.name])).toEqual([
      ['maya-interviewer', 'Maya · job interviewer'],
      ['daniel-tutor', 'Daniel · patient tutor'],
      ['rosa-storyteller', 'Rosa · storyteller'],
      ['kai-hype', 'Kai · hype friend'],
      ['nova-critic', 'Nova · blunt critic'],
    ]);
  });

  it('builds the legacy system prompt and voice parameters from the settings', () => {
    const [system, budget] = buildPrompt(cleanSettings({ name: 'Rosa', role: 'storyteller', length: 'long', humor: 95, never: 'talk about politics', language: 'Spanish' }));
    expect(budget).toBe(480);
    expect(system.split('\n')[0]).toBe('You are Rosa. You are a storyteller. Tell vivid short stories and let the user steer them.');
    expect(system).toContain('This is a live face-to-face video call. Everything you write is spoken aloud in your voice and lip-synced on your face, so write exactly the words you say and nothing else.');
    expect(system).toContain('- Keep each reply to up to seven sentences when the topic needs it, unless the user asks for more.');
    expect(system).toContain('- Always reply in Spanish.');
    expect(system).toContain('- Humour: jokes almost constantly.');
    expect(system).toContain('You must never:\n- talk about politics');
    expect(system).toContain('- Begin every reply with exactly one tag for the expression on your face while you say it: [neutral], [happy], [serious], [surprised] or [sad].');
    expect(system).toContain('You cannot see the user: never describe or imply what they look like or are doing.');
    expect(buildPrompt(cleanSettings({ length: 'brief', expressions: false }))[1]).toBe(70);
    // exaggeration = 0.25 + 0.85 * emotion / 100, cfg = 0.2 + 0.6 * stability / 100, temperature = 0.4 + 0.8 * variation / 100.
    expect(ttsParams(cleanSettings({ emotion: 100, stability: 0, variation: 50, volume: 150, blend: 30, tone: -50, pause_ms: 400 }), 'Hello')).toEqual({ text: 'Hello', engine: 'kokoro', voice: 'af_heart', voice2: '', blend: 0.3, sample: '', speed: 1, pitch: 0, tone: -0.5, gain: 1.5, exaggeration: 1.1, cfg: 0.2, temperature: 0.8, pad_ms: 400 });
  });

  it('cuts a streamed reply into sentences (the first may end at a comma), strips the expression tag, frames as TLV', () => {
    const cut = new Sentences();
    expect(cut.feed('Hello there! How are')).toEqual(['Hello there!']);
    expect(cut.feed(' you doing today? Fi')).toEqual(['How are you doing today?']);
    expect(cut.feed('ne.')).toEqual([]);
    expect(cut.rest()).toBe('Fine.');
    // "Hi!" is too short to stand alone and rides with the next sentence.
    expect(new Sentences().feed('Hi! This is the next sentence. ')).toEqual(['Hi! This is the next sentence.']);
    // Only the first piece of a turn may end at a comma (28 characters in, with more text behind it).
    const early = new Sentences();
    expect(early.feed('Well, that is a truly wonderful thing to hear, my friend')).toEqual(['Well, that is a truly wonderful thing to hear,']);
    expect(early.feed(', and I mean it, every single word of it')).toEqual([]);
    const tag = new ExpressionTag();
    expect([tag.feed('[hap'), tag.feed('py] He'), tag.feed('llo')]).toEqual([null, 'He', 'llo']);
    expect(tag.variant).toBe('happy');
    expect(speakable('**Bold** [aside] ok (a) 😀  done')).toBe('Bold ok done');
    expect([...tlv('V', Buffer.from([1, 2, 3]))]).toEqual([0x56, 0, 0, 0, 3, 1, 2, 3]);
  });
});

describe('avatar: power, looks, voices and the conversation turn', () => {
  let server: GenServer;
  let llama: FakeLlama;
  let key: string;
  let other: string;
  let admin: string;
  let looks: string;
  beforeAll(async () => {
    llama = await startFakeLlama({ slots: 2, delayMs: 60 });
    server = await startGenServer({ models: { avatar: machineModels().avatar, image: machineModels().image }, llm: { llm: [{ id: 'brain', type: 'external', url: llama.url, slots: 2, upstream_model: 'fake-model' }] } });
    key = server.createKey({ name: 'avatar', scopes: ['avatar', 'llm'] }).key;
    other = server.createKey({ name: 'somebody else', scopes: ['avatar', 'llm'] }).key;
    admin = server.createKey({ name: 'admin', scopes: ['avatar', 'llm', 'admin'] }).key;
    // The built-in looks of the legacy install: a folder with `look.json` and `portrait.png`.
    looks = join(server.app.ctx.paths.outputs, 'avatar', 'looks');
    mkdirSync(join(looks, 'maya'), { recursive: true });
    writeFileSync(join(looks, 'maya', 'look.json'), JSON.stringify({ id: 'maya', name: 'Maya', builtin: true }));
    writeFileSync(join(looks, 'maya', 'portrait.png'), png(256, 256));
  });
  afterAll(async () => {
    await server.close();
    await llama.close();
  });
  const api = (path: string, options: Parameters<GenServer['call']>[1] = {}): ReturnType<GenServer['call']> => server.call(`/avatar/api${path}`, { key, ...options });
  const turn = async (body: Record<string, unknown>, as = key): Promise<Frame[]> => {
    const response = await api('/turn', { body, key: as });
    expect(response.status, response.text).toBe(200);
    return decode(response.raw);
  };
  const lastRequest = (): { messages: { role: string; content: any }[]; [key: string]: unknown } => llama.state.requests.at(-1)!.body as never; // eslint-disable-line @typescript-eslint/no-explicit-any

  it('serves every call of the legacy page under /avatar/api on the full listener, with the avatar scope', async () => {
    const registered = server.app.ctx.routes.forProfile('full').map((route) => `${route.method} ${route.path}`);
    for (const [method, path] of AVATAR_UI_CALLS) expect(registered, `${method} ${path}`).toContain(`${method} /avatar/${path}`);
    // The same operations exist under /v1/avatars on the API listeners, with the scope declared on the route.
    for (const [method, path] of AVATAR_UI_CALLS) {
      const route = server.app.ctx.routes.forProfile('public-api').find((entry) => entry.method === method && entry.path === `/v1/avatars/${path.slice(4)}`);
      expect(route?.auth, `${method} ${path}`).toEqual({ scope: 'avatar' });
    }
    expect((await server.call('/avatar/health')).json).toEqual({ ok: true, service: 'avatar', power: 'off', gpu: null });
    expect((await server.call('/avatar/health', { port: server.publicPort })).status).toBe(404);
    expect((await server.call('/avatar/api/state')).status).toBe(401);
    expect((await server.call('/avatar/api/state')).json).toEqual({ detail: 'A valid API key with the avatar scope is required' });
    const llmOnly = server.createKey({ name: 'llm', scopes: ['llm'] }).key;
    expect((await server.call('/avatar/api/state', { key: llmOnly })).status).toBe(403);
    expect((await server.call('/v1/avatars/state', { key: llmOnly, port: server.publicPort })).status).toBe(403);
    expect((await server.call('/v1/avatars/state', { key, port: server.publicPort })).json.power).toEqual({ state: 'off', message: '', gpu: null, since: expect.any(Number), idle_off_in: null, workers: {} });
    const schema = await api('/schema');
    expect(schema.json.defaults).toEqual(DEFAULTS);
    expect(schema.json.groups).toEqual(JSON.parse(JSON.stringify(SCHEMA)));
    expect((await api('/presets')).json.presets).toEqual(JSON.parse(JSON.stringify(PRESETS)));
    const saved = await api('/presets', { body: { name: ' Mine ', settings: { zoom: 999, name: 'Me' } } });
    expect(saved.json).toMatchObject({ name: 'Mine', builtin: false, settings: { zoom: 180, name: 'Me' } });
    expect(saved.json.id).toMatch(/^user-[0-9a-f]{8}$/);
    // A preset somebody saved is theirs: another key neither sees nor deletes it.
    expect((await api('/presets', { key: other })).json.presets).toHaveLength(5);
    await api(`/presets/${saved.json.id}`, { method: 'DELETE', key: other });
    expect((await api('/presets')).json.presets.map((preset: { id: string }) => preset.id)).toContain(saved.json.id);
    // Saving under the same name replaces it (legacy), deleting answers {"ok": true}.
    const again = await api('/presets', { body: { name: 'mine', settings: {} } });
    expect((await api('/presets')).json.presets.filter((preset: { builtin: boolean }) => !preset.builtin).map((preset: { id: string }) => preset.id)).toEqual([again.json.id]);
    expect((await api(`/presets/${again.json.id}`, { method: 'DELETE' })).json).toEqual({ ok: true });
    expect((await api('/presets', { body: { name: '', settings: {} } })).status).toBe(422);
    expect((await api('/power', { body: {} })).status).toBe(422);
    expect((await api('/reset', { body: { session: 'whatever' } })).json).toEqual({ ok: true });
  });

  it('looks: upload with an ffmpeg poster, list (built-in first), poster, idle, delete; uploads are private to their owner', async () => {
    // Typed by the first bytes, never by the name the client gave it.
    const wrong = await api('/looks', multipart({ name: 'Bad' }, { name: 'face.png', bytes: Buffer.from('definitely not a picture or a clip') }));
    expect(wrong.status).toBe(422);
    expect(wrong.json).toEqual({ detail: 'Use a picture (PNG, JPG, WebP) or a short clip (MP4, MOV, WebM)' });
    // A DASH manifest named like a clip (ffmpeg's probe would fetch the URLs inside it) never reaches ffmpeg.
    const mpd = Buffer.from('<?xml version="1.0"?><MPD xmlns="urn:mpeg:dash:schema:mpd:2011" type="static"><Period><AdaptationSet><Representation><BaseURL>http://127.0.0.1:9/x</BaseURL></Representation></AdaptationSet></Period></MPD>');
    expect((await api('/looks', multipart({ name: 'Bad' }, { name: 'clip.mp4', bytes: mpd }))).json).toEqual({ detail: 'Use a picture (PNG, JPG, WebP) or a short clip (MP4, MOV, WebM)' });
    const unreadable = await api('/looks', multipart({ name: 'Bad' }, { name: 'face.png', bytes: Buffer.concat([png(64, 64).subarray(0, 24), Buffer.alloc(64)]) }));
    expect(unreadable.status).toBe(422);
    expect(unreadable.json).toEqual({ detail: 'That file could not be read as a picture or clip' });
    // SEC-35: a header that declares 20000 x 20000 is refused before ffmpeg sees it.
    const huge = Buffer.concat([Buffer.from('89504e470d0a1a0a0000000d49484452', 'hex'), Buffer.from('00004e2000004e20', 'hex'), Buffer.from('0806000000', 'hex'), Buffer.alloc(64)]);
    expect((await api('/looks', multipart({ name: 'Huge' }, { name: 'huge.png', bytes: huge }))).json).toEqual({ detail: 'The picture is larger than 8192 px on a side' });
    const renamed = await api('/looks', multipart({ name: 'Renamed' }, { name: 'face.exe', bytes: png(64, 64) }));
    expect(renamed.status, renamed.text).toBe(200);
    expect(existsSync(join(looks, renamed.json.id, 'source.png'))).toBe(true);
    expect((await api(`/looks/${renamed.json.id}`, { method: 'DELETE' })).json).toEqual({ ok: true });
    const added = await api('/looks', multipart({ name: 'My Face' }, { name: 'me.PNG', bytes: png(640, 480) }));
    expect(added.status, added.text).toBe(200);
    expect(added.json.id).toMatch(/^my-face-[0-9a-f]{6}$/);
    const id = added.json.id as string;
    // The legacy poster: first frame, at most 512 px wide, made with ffmpeg at upload.
    const posterFile = readFileSync(join(looks, id, 'poster.jpg'));
    expect(posterFile.subarray(0, 3).toString('hex')).toBe('ffd8ff');
    expect(existsSync(join(looks, id, 'source.png'))).toBe(true);
    expect(JSON.parse(readFileSync(join(looks, id, 'look.json'), 'utf8'))).toMatchObject({ id, name: 'My Face', builtin: false });
    const state = (await api('/state')).json;
    expect(state.looks).toEqual([
      { id: 'maya', name: 'Maya', builtin: true, prepared: false, chin: null, still: true, variants: [], frames: null, width: null, height: null },
      { id, name: 'My Face', builtin: false, prepared: false, chin: null, still: true, variants: [], frames: null, width: null, height: null },
    ]);
    expect(state.preparing).toEqual({ look: null, variant: null, error: null, error_look: null });
    expect(state.llm).toMatchObject({ name: 'brain', healthy: true });
    expect(state.rate).toBe(25);
    const poster = await api(`/looks/${id}/poster`);
    expect(poster.status).toBe(200);
    expect(poster.headers['content-type']).toBe('image/jpeg');
    expect(poster.headers['cache-control']).toBe('private, max-age=60');
    expect((await api('/looks/maya/poster')).headers['content-type']).toBe('image/png');
    expect((await api('/looks/nope/poster')).json).toEqual({ detail: 'Unknown look' });
    expect((await api(`/looks/${id}/idle?variant=angry`)).json).toEqual({ detail: 'Unknown expression' });
    expect((await api(`/looks/${id}/idle`)).json).toEqual({ detail: 'This look is not prepared yet' });
    // Somebody else's upload does not exist for another key; the built-in looks are shared.
    expect((await api('/state', { key: other })).json.looks.map((look: { id: string }) => look.id)).toEqual(['maya']);
    expect((await api(`/looks/${id}/poster`, { key: other })).status).toBe(404);
    expect((await api(`/looks/${id}`, { method: 'DELETE', key: other })).status).toBe(404);
    const builtin = await api('/looks/maya', { method: 'DELETE', key: admin });
    expect(builtin.status).toBe(403);
    expect(builtin.json).toEqual({ detail: 'Built-in looks cannot be deleted' });
    // A shared look (no owner) may be used by every key, changed only by an admin.
    mkdirSync(join(looks, 'shared'), { recursive: true });
    writeFileSync(join(looks, 'shared', 'look.json'), JSON.stringify({ id: 'shared', name: 'Shared', builtin: false }));
    writeFileSync(join(looks, 'shared', 'portrait.png'), png(256, 256));
    expect((await api('/looks/shared/poster', { key: other })).status).toBe(200);
    const notYours = await api('/looks/shared', { method: 'DELETE', key: other });
    expect(notYours.status).toBe(403);
    expect(notYours.json).toEqual({ detail: 'A shared look can only be changed by an admin' });
    expect(existsSync(join(looks, 'shared'))).toBe(true);
    // A folder without look.json is not a look, for anybody.
    mkdirSync(join(looks, 'half'), { recursive: true });
    writeFileSync(join(looks, 'half', 'portrait.png'), png(256, 256));
    expect((await api('/looks/half/poster')).status).toBe(404);
    expect((await api('/looks/half', { method: 'DELETE' })).status).toBe(404);
    expect(existsSync(join(looks, 'half'))).toBe(true);
    expect((await api('/looks/shared', { method: 'DELETE', key: admin })).json).toEqual({ ok: true });
    // Everything that needs the workers says so while the avatar is off.
    const off = await api(`/looks/${id}/prepare`, { body: {} });
    expect(off.status).toBe(409);
    expect(off.json).toEqual({ detail: 'The avatar is off. Turn it on first.' });
    expect((await api('/turn', { body: { session: 'abcd', say: 'hi' } })).json).toEqual({ detail: 'The avatar is off. Turn it on first.' });
    expect((await api('/observe', { body: { session: 'abcd', settings: { see_user: true }, image: 'x'.repeat(200) } })).json).toEqual({ ok: false });
    expect((await api(`/looks/${id}`, { method: 'DELETE' })).json).toEqual({ ok: true });
    expect(existsSync(join(looks, id))).toBe(false);
  });

  it('voices: the fallback list while off; a sample is made with ffmpeg (also while off); samples are private to their owner', async () => {
    expect((await api('/voices')).json).toEqual({ kokoro: [{ id: 'af_heart', name: 'Heart', language: 'English (US)', gender: 'female' }], samples: [] });
    const short = await api('/voices', multipart({ name: 'Short' }, { name: 'a.wav', bytes: wav(tone(1, 24000), 24000) }));
    expect(short.status).toBe(422);
    expect(short.json).toEqual({ detail: 'That recording could not be read, or holds less than 3 seconds of speech' });
    const made = await api('/voices', multipart({ name: '  My own voice  ' }, { name: 'a.wav', bytes: wav(tone(5, 44100), 44100) }));
    expect(made.status, made.text).toBe(200);
    expect(made.json).toEqual({ id: expect.stringMatching(/^v[0-9a-f]{8}$/), name: 'My own voice' });
    const voices = join(server.app.ctx.paths.outputs, 'avatar', 'voices');
    const sample = readFileSync(join(voices, `${made.json.id}.wav`));
    // Mono, 24 kHz, 16-bit, at least 3 s (the legacy `make_voice` recipe).
    expect(sample.readUInt16LE(22)).toBe(1);
    expect(sample.readUInt32LE(24)).toBe(24000);
    expect(sample.length).toBeGreaterThan(24000 * 2 * 3);
    expect((await api('/voices')).json.samples).toEqual([{ id: made.json.id, name: 'My own voice' }]);
    expect((await api('/voices', { key: other })).json.samples).toEqual([]);
    await api(`/voices/${made.json.id}`, { method: 'DELETE', key: other });
    expect(existsSync(join(voices, `${made.json.id}.wav`))).toBe(true);
    expect((await api('/voices/nope', { method: 'DELETE' })).json).toEqual({ detail: 'Unknown voice' });
    // A shared voice (no owner, e.g. imported from the legacy install) is deleted by an admin only, on this route too.
    writeFileSync(join(voices, 'v0000beef.json'), JSON.stringify({ id: 'v0000beef', name: 'Shared' }));
    writeFileSync(join(voices, 'v0000beef.wav'), sample);
    const sharedVoice = await api('/voices/v0000beef', { method: 'DELETE', key: other });
    expect(sharedVoice.status).toBe(403);
    expect(existsSync(join(voices, 'v0000beef.wav'))).toBe(true);
    expect((await api('/voices/v0000beef', { method: 'DELETE', key: admin })).json).toEqual({ ok: true });
    expect(existsSync(join(voices, 'v0000beef.wav'))).toBe(false);
    // An upload is typed by its first bytes: a DASH manifest (also behind an ID3 tag) is refused before ffmpeg.
    const mpd = Buffer.from('<?xml version="1.0"?><MPD xmlns="urn:mpeg:dash:schema:mpd:2011" type="static"><Period><AdaptationSet><Representation><BaseURL>http://127.0.0.1:9/x</BaseURL></Representation></AdaptationSet></Period></MPD>');
    for (const bytes of [mpd, Buffer.concat([Buffer.from('ID3\x04\0\0\0\0\0\0', 'latin1'), mpd])]) {
      const refused = await api('/voices', multipart({ name: 'Playlist' }, { name: 'a.mp3', bytes }));
      expect(refused.status).toBe(422);
      expect(refused.json).toEqual({ detail: 'That recording could not be read, or holds less than 3 seconds of speech' });
    }
    const fromCall = await api('/voices/from-call', { body: { session: 'sess-none', name: 'Call' } });
    expect(fromCall.status).toBe(422);
    expect(fromCall.json).toEqual({ detail: 'Not enough of your voice yet: say a few more sentences to the avatar (about 10 seconds in all), then try again' });
    expect((await api(`/voices/${made.json.id}`, { method: 'DELETE' })).json).toEqual({ ok: true });
    expect(existsSync(join(voices, `${made.json.id}.wav`))).toBe(false);
  });

  it('caps looks and presets per key, and the conversations remembered (SEC-35)', async () => {
    server.app.ctx.config.patch({ generators: { avatar: { max_looks_per_owner: 1, max_presets_per_owner: 1, max_call_sessions: 3 } } });
    try {
      const first = await api('/looks', { ...multipart({ name: 'One' }, { name: 'a.png', bytes: png(64, 64) }), key: other });
      expect(first.status, first.text).toBe(200);
      const second = await api('/looks', { ...multipart({ name: 'Two' }, { name: 'b.png', bytes: png(64, 64) }), key: other });
      expect(second.status).toBe(409);
      // Another key has its own allowance.
      const admins = await api('/looks', { ...multipart({ name: 'Admin' }, { name: 'c.png', bytes: png(64, 64) }), key: admin });
      expect(admins.status).toBe(200);
      expect((await api('/presets', { key: other, body: { name: 'P1', settings: {} } })).status).toBe(200);
      // Replacing one's own preset by name is always allowed; a second name is not.
      expect((await api('/presets', { key: other, body: { name: 'p1', settings: {} } })).status).toBe(200);
      expect((await api('/presets', { key: other, body: { name: 'P2', settings: {} } })).status).toBe(409);
      // Conversations: one caller keeps at most 8, all callers together max_call_sessions, least recently used first.
      const avatar = server.generators.api!.avatar! as unknown as { session(principal: unknown, id: string): unknown; sessions: Map<string, unknown> };
      const who = (id: string) => ({ kind: 'key', key: { id } });
      for (let i = 0; i < 3; i += 1) avatar.session(who('a'), `s${i}`);
      avatar.session(who('a'), 's0'); // used again: now the most recent
      avatar.session(who('b'), 'x');
      expect([...avatar.sessions.keys()]).toEqual(['key:a\ns2', 'key:a\ns0', 'key:b\nx']);
      server.app.ctx.config.patch({ generators: { avatar: { max_call_sessions: 64 } } });
      for (let i = 0; i < 12; i += 1) avatar.session(who('c'), `c${i}`);
      expect([...avatar.sessions.keys()].filter((k) => k.startsWith('key:c\n'))).toHaveLength(8);
      expect(avatar.sessions.has('key:b\nx')).toBe(true);
      await api(`/looks/${first.json.id}`, { method: 'DELETE', key: other });
      await api(`/looks/${admins.json.id}`, { method: 'DELETE', key: admin });
    } finally {
      server.app.ctx.config.patch({ generators: { avatar: { max_looks_per_owner: 50, max_presets_per_owner: 100, max_call_sessions: 64 } } });
    }
  });

  it('power on takes a GPU through the pool; looks are prepared in the background, neutral first', async () => {
    const on = await api('/power', { body: { on: true } });
    expect(on.json).toMatchObject({ state: 'starting', message: 'Asking for a GPU', gpu: null, idle_off_in: null });
    await waitFor(async () => (await api('/state')).json.power.state === 'on', 15000, 'the avatar to switch on');
    const power = (await api('/state')).json.power;
    expect(power).toMatchObject({ state: 'on', gpu: 1, message: 'Running on GPU 1' });
    expect(power.idle_off_in).toBeGreaterThan(890);
    expect((await server.call('/avatar/health')).json).toMatchObject({ power: 'on', gpu: 1 });
    expect(server.pool.scheduler.snapshot().replicas.find((replica) => replica.model === 'avatar')).toMatchObject({ gpus: [1], state: 'ready' });
    // The voice list comes from the voice worker while on, and is cached for when it is off.
    expect((await api('/voices')).json.kokoro.map((voice: { id: string }) => voice.id)).toEqual(['af_heart', 'am_michael']);

    expect((await api('/turn', { body: { session: 'sess-0', settings: { look: 'maya' }, say: 'hi' } })).json).toEqual({ detail: 'This look is not prepared yet' });
    expect((await api('/looks/nope/prepare', { body: {} })).status).toBe(404);
    const started = await api('/looks/maya/prepare', { body: { chin: 12, expressions: true } });
    expect(started.json).toEqual({ status: 'preparing', look: 'maya' });
    // One preparation at a time for the whole service.
    expect((await api('/looks/maya/prepare', { body: {} })).json).toEqual({ status: 'busy', look: 'maya' });
    await waitFor(async () => (await api('/state')).json.preparing.look === null, 15000, 'the look to be prepared');
    const state = (await api('/state')).json;
    expect(state.preparing).toEqual({ look: null, variant: 'sad', error: null, error_look: null });
    expect(state.looks[0]).toEqual({ id: 'maya', name: 'Maya', builtin: true, prepared: true, chin: 12, still: true, variants: ['neutral', 'happy', 'serious', 'surprised', 'sad'], frames: 150, width: 640, height: 640 });
    const idle = await api('/looks/maya/idle?variant=happy');
    expect(idle.status).toBe(200);
    expect(idle.headers['content-type']).toBe('video/mp4');
    expect(idle.headers['cache-control']).toBe('no-cache');
    expect((await api('/looks/maya/poster')).headers['content-type']).toBe('image/jpeg');

    // A look made from a clip has one expression: the second variant ends the run quietly. A failed neutral is reported.
    mkdirSync(join(looks, 'clip'), { recursive: true });
    writeFileSync(join(looks, 'clip', 'look.json'), JSON.stringify({ id: 'clip', name: 'Clip', builtin: false }));
    writeFileSync(join(looks, 'clip', 'source.mp4'), Buffer.alloc(64));
    await api('/looks/clip/prepare', { body: {} });
    await waitFor(async () => (await api('/state')).json.preparing.look === null, 15000, 'the clip to be prepared');
    const afterClip = (await api('/state')).json;
    expect(afterClip.preparing).toEqual({ look: null, variant: 'happy', error: null, error_look: null });
    expect(afterClip.looks.find((look: { id: string }) => look.id === 'clip')).toMatchObject({ prepared: true, still: false, variants: ['neutral'], chin: 10 });
    mkdirSync(join(looks, 'noface'), { recursive: true });
    writeFileSync(join(looks, 'noface', 'look.json'), JSON.stringify({ id: 'noface', name: 'No face', builtin: false }));
    writeFileSync(join(looks, 'noface', 'source.noface.png'), png(64, 64));
    writeFileSync(join(looks, 'noface', 'source.png'), png(64, 64));
    await api('/looks/noface/prepare', { body: { expressions: false } });
    await waitFor(async () => (await api('/state')).json.preparing.look === null, 15000, 'the failed preparation to end');
    expect((await api('/state')).json.preparing).toEqual({ look: null, variant: 'neutral', error: 'No clear face was found. Use a front-facing picture or clip of one person.', error_look: 'noface' });

    // SEC-17: another chin rebuilds a prepared look for everyone, so on a shared look it needs an admin, like force.
    const prepared = async (look: string, body: Record<string, unknown>, as: string) => {
      const res = await api(`/looks/${look}/prepare`, { body, key: as });
      if (res.status === 200) await waitFor(async () => (await api('/state')).json.preparing.look === null, 15000, `${look} to be prepared`);
      return res;
    };
    const chinOf = async (look: string) => (await api('/state', { key: admin })).json.looks.find((entry: { id: string }) => entry.id === look)?.chin;
    const refused = await prepared('maya', { chin: 20 }, other);
    expect(refused.status).toBe(403);
    expect(refused.json).toEqual({ detail: 'A shared look can only be changed by an admin' });
    expect((await prepared('maya', { force: true }, other)).status).toBe(403);
    // Without a chin (or the same one) it is the look as prepared: allowed, nothing changes.
    expect((await prepared('maya', {}, other)).json).toEqual({ status: 'preparing', look: 'maya' });
    expect((await prepared('maya', { chin: 12 }, other)).status).toBe(200);
    expect(await chinOf('maya')).toBe(12);
    expect((await prepared('maya', { chin: 20, expressions: false }, admin)).status).toBe(200);
    expect(await chinOf('maya')).toBe(20);
    // A look of one's own: its owner rebuilds it at will.
    const own = await api('/looks', { ...multipart({ name: 'Theirs' }, { name: 'me.png', bytes: png(256, 256) }), key: other });
    expect(own.status, own.text).toBe(200);
    expect((await prepared(own.json.id, { chin: 12, expressions: false }, other)).status).toBe(200);
    expect((await prepared(own.json.id, { chin: 16, expressions: false }, other)).status).toBe(200);
    expect((await api('/state', { key: other })).json.looks.find((entry: { id: string }) => entry.id === own.json.id)?.chin).toBe(16);
    await api(`/looks/${own.json.id}`, { method: 'DELETE', key: other });
  });

  it('a turn streams the legacy frames: J seg, A, then its V frames per sentence, and J done; `say` speaks exactly the text', async () => {
    const settings = { look: 'maya', expressions: true };
    const before = llama.state.requests.length;
    const said = await api('/turn', { body: { session: 'sess-1', settings, say: 'Hello there! This is a **second** sentence to speak.', cursor: 10 } });
    expect(said.status).toBe(200);
    expect(said.headers['content-type']).toBe('text/event-stream');
    expect(said.headers['cache-control']).toBe('no-cache, no-transform');
    expect(said.headers['x-accel-buffering']).toBe('no');
    const frames = decode(said.raw);
    const text = 'Hello there! This is a second sentence to speak.';
    const count = Math.round(text.length / 2);
    // One segment (a `say` is not cut): its header, its audio, its frames in order, then done.
    expect(frames.map(label)).toEqual(['J:seg', 'A0', ...Array.from({ length: count }, () => 'V0'), 'J:done']);
    const seg = frames[0]!.json!;
    expect(Object.keys(seg)).toEqual(['type', 'id', 'text', 'frames', 'start', 'cycle', 'sr', 'rate', 'variant']);
    expect(seg).toMatchObject({ type: 'seg', id: 0, text, frames: count, cycle: 150, sr: 24000, variant: 'neutral' });
    // The first frame is composed where the idle loop will be when it reaches the screen: cursor + (elapsed + 0.45 s) * 25.
    expect(seg.start).toBeGreaterThanOrEqual(10 + 11);
    expect(seg.start).toBeLessThan(10 + 11 + 60);
    expect(typeof seg.rate).toBe('number');
    // A = uint32 segment + mono 16-bit 24 kHz PCM; V = uint32 segment + uint32 frame number + one JPEG.
    expect(frames[1]!.bytes).toBe(Math.floor(24000 * 0.02 * text.length) * 2);
    const video = frames.filter((frame) => frame.kind === 'V');
    expect(video.map((frame) => frame.index)).toEqual(Array.from({ length: count }, (_, index) => index));
    expect(video.every((frame) => frame.bytes === 32)).toBe(true);
    const timings = frames.at(-1)!.json!.timings as Record<string, number>;
    expect(Object.keys(timings)).toEqual(['voiced', 'seen', 'done']);
    expect(llama.state.requests.length).toBe(before);
    // The resting expression is used when it is prepared; nothing is remembered of a `say`.
    const rest = decode((await api('/turn', { body: { session: 'sess-1', settings: { ...settings, resting: 'serious' }, say: 'A serious line.' } })).raw);
    expect(rest[0]!.json).toMatchObject({ type: 'seg', variant: 'serious' });
    // The voice could not be made: the turn ends with the worker's words.
    const failed = decode((await api('/turn', { body: { session: 'sess-1', settings, say: 'FAIL-TTS please fail now.' } })).raw);
    expect(failed.map(label)).toEqual(['J:error']);
    expect(failed[0]!.json).toEqual({ type: 'error', message: 'The expressive voice is still loading; try again in a few seconds' });
    // Nothing heard: the turn ends at once. Bad requests are refused before the stream.
    expect((await turn({ session: 'sess-2', settings })).map(label)).toEqual(['J:nothing', 'J:done']);
    expect((await api('/turn', { body: { session: 'x', settings, say: 'hi' } })).status).toBe(422);
    expect((await api('/turn', { body: { session: 'sess-3', settings: { look: 'nope' }, say: 'hi' } })).json).toEqual({ detail: 'This look is not prepared yet' });
    expect((await api('/turn', { body: { session: 'sess-3', settings, images: ['a', 'b', 'c', 'd'] } })).status).toBe(422);
  });

  it('the reply is streamed from the LLM token by token: the tag sets the expression, speech starts at the first clause, the exchange is remembered', async () => {
    const settings = { look: 'maya', name: 'Maya', length: 'short', creativity: 60 };
    llama.state.scripted.push(['[hap', 'py] Well, that is a truly wonder', 'ful thing to hear, my dear old', ' friend! ', 'Tell me more about it, please. ', 'Bye for now.']);
    const frames = await turn({ session: 'talk-1', settings, text: '  What is your name?  ' });
    const events = frames.filter((frame) => frame.kind === 'J').map((frame) => frame.json!);
    expect(events[0]).toEqual({ type: 'user', text: 'What is your name?' });
    // Every piece of the reply as the model streamed it, with the leading tag taken out.
    expect(events.filter((event) => event.type === 'text').map((event) => event.delta)).toEqual(['Well, that is a truly wonder', 'ful thing to hear, my dear old', ' friend! ', 'Tell me more about it, please. ', 'Bye for now.']);
    const segs = events.filter((event) => event.type === 'seg');
    // The first piece ends at the comma (28 characters in), so speech starts before the first sentence is complete.
    expect(segs.map((seg) => seg.text)).toEqual(['Well, that is a truly wonderful thing to hear,', 'my dear old friend!', 'Tell me more about it, please.', 'Bye for now.']);
    expect(segs.map((seg) => seg.id)).toEqual([0, 1, 2, 3]);
    expect(segs.every((seg) => seg.variant === 'happy')).toBe(true);
    // Each segment starts where the previous one ended on the idle loop.
    for (let index = 1; index < segs.length; index += 1) expect(segs[index]!.start).toBe((segs[index - 1]!.start + segs[index - 1]!.frames) % 150);
    const labels = frames.map(label);
    // First speech is on the wire while the model is still writing: the first segment precedes the last text delta.
    expect(labels.indexOf('J:seg')).toBeLessThan(labels.lastIndexOf('J:text'));
    for (const seg of segs) {
      const at = frames.findIndex((frame) => frame.json === seg);
      expect(frames[at + 1]).toMatchObject({ kind: 'A', segment: seg.id });
      const own = frames.filter((frame) => frame.kind === 'V' && frame.segment === seg.id);
      expect(own.map((frame) => frame.index)).toEqual(Array.from({ length: seg.frames }, (_, index) => index));
      expect(frames.findIndex((frame) => frame.kind === 'V' && frame.segment === seg.id)).toBeGreaterThan(at + 1);
    }
    expect(labels.at(-1)).toBe('J:done');
    expect(Object.keys(frames.at(-1)!.json!.timings)).toEqual(['asked', 'thought', 'voiced', 'seen', 'done']);

    // What was asked of the model: the legacy request, through the server's own gateway, streamed, thinking off.
    const sent = lastRequest();
    expect(sent).toMatchObject({ stream: true, max_tokens: 120, temperature: 0.8, top_p: 0.95, chat_template_kwargs: { enable_thinking: false }, model: 'fake-model' });
    expect(sent.messages).toEqual([
      { role: 'system', content: buildPrompt(cleanSettings(settings))[0] },
      { role: 'user', content: 'What is your name?' },
    ]);
    // The exchange is remembered exactly as the model wrote it (tag included), so the next prompt starts the same way.
    llama.state.scripted.push(['[neutral] ', 'I already told you that one.']);
    const second = await turn({ session: 'talk-1', settings, text: 'And again?' });
    expect(second.find((frame) => frame.json?.type === 'seg')!.json).toMatchObject({ variant: 'neutral', text: 'I already told you that one.' });
    expect(lastRequest().messages.slice(1)).toEqual([
      { role: 'user', content: 'What is your name?' },
      { role: 'assistant', content: '[happy] Well, that is a truly wonderful thing to hear, my dear old friend! Tell me more about it, please. Bye for now.' },
      { role: 'user', content: 'And again?' },
    ]);
    // Memory is private to the caller: the same session id under another key starts empty.
    llama.state.scripted.push('Hello stranger, nice to meet you.');
    await turn({ session: 'talk-1', settings, text: 'Hi' }, other);
    expect(lastRequest().messages).toHaveLength(2);
    // The model calls are accounted like any request of the key; the turns are usage events of kind avatar.
    expect(server.app.ctx.db.get<{ n: number }>("SELECT COUNT(*) AS n FROM requests WHERE route = '/avatar/api/turn' AND stream = 1")!.n).toBe(3);
    expect(server.app.ctx.db.get<{ n: number; units: number }>("SELECT COUNT(*) AS n, SUM(units) AS units FROM usage_events WHERE kind = 'avatar' AND jobs = 1 AND failed = 0")!.n).toBeGreaterThanOrEqual(4);
    // Reset forgets; the greeting uses the fixed instruction and expressions off leaves the tag alone.
    expect((await api('/reset', { body: { session: 'talk-1' } })).json).toEqual({ ok: true });
    llama.state.scripted.push('[happy] Welcome to the call, it is good to see you.');
    const greeting = await turn({ session: 'talk-1', settings: { ...settings, expressions: false }, greet: true });
    expect(greeting.some((frame) => frame.json?.type === 'user')).toBe(false);
    expect(greeting.find((frame) => frame.json?.type === 'seg')!.json).toMatchObject({ variant: 'neutral', text: 'Welcome to the call, it is good to see you.' });
    expect(lastRequest().messages).toEqual([
      { role: 'system', content: buildPrompt(cleanSettings({ ...settings, expressions: false }))[0] },
      { role: 'user', content: '(The call has just connected. Greet the user the way your role would and start the conversation.)' },
    ]);
    // A model failure ends the turn with the legacy sentence.
    const broken = await turn({ session: 'talk-9', settings, text: 'FAIL500 please' });
    expect(broken.at(-1)!.json!.type).toBe('error');
    expect(broken.at(-1)!.json!.message).toMatch(/^The language model answered \d{3}: /);
  });

  it('hears the tone of voice, glances at the camera in the background, looks carefully when asked, and makes a voice from the call', async () => {
    const settings = { look: 'maya', see_user: true, hear_tone: true, show_seen: true, look_mode: 'smart' };
    const picture = 'A'.repeat(400);
    // A glance: one picture while the user starts a sentence; a second one is refused while it runs.
    llama.state.scripted.push('[happy] They smile and hold up a red cup.');
    const before = llama.state.requests.length;
    expect((await api('/observe', { body: { session: 'cam-1', settings: { ...settings, see_user: false }, image: picture } })).json).toEqual({ ok: false });
    expect((await api('/observe', { body: { session: 'cam-1', settings, image: picture } })).json).toEqual({ ok: true });
    expect((await api('/observe', { body: { session: 'cam-1', settings, image: picture } })).json).toEqual({ ok: false });
    expect((await api('/observe', { body: { session: 'cam-1', settings, image: 'short' } })).status).toBe(422);
    await waitFor(() => llama.state.requests.length > before, 8000, 'the glance to be asked');
    const glance = llama.state.requests[before]!.body as { messages: { role: string; content: any }[]; [key: string]: unknown }; // eslint-disable-line @typescript-eslint/no-explicit-any
    expect(glance).toMatchObject({ stream: false, max_tokens: 90, temperature: 0.2, chat_template_kwargs: { enable_thinking: false } });
    expect(glance.messages[0]).toEqual({ role: 'system', content: buildPrompt(cleanSettings(settings))[0] });
    const asked = glance.messages.at(-1)!.content as { type: string; text?: string; image_url?: { url: string } }[];
    expect(asked[0]!.text).toMatch(/^\(This is not the user speaking\. It is your own eyes: one picture from their camera, taken just now\. You are the eyes of someone on a video call\./);
    expect(asked[0]!.text).toMatch(/Write only those notes: no expression tag, no reply to the user\.\)$/);
    expect(asked[1]).toEqual({ type: 'image_url', image_url: { url: `data:image/jpeg;base64,${picture}` } });
    await new Promise((resolve) => setTimeout(resolve, 300));

    // The spoken sentence: heard by the voice worker, its tone described, the glance handed to the reply as a note.
    llama.state.scripted.push('[surprised] Oh, what a lovely red cup that is.');
    const fast = { seconds: 1.0, speaking_part: 1.0, loud_db: -20, pitch_hz: 200, pitch_spread: 3, end_rise: 0 };
    const heard = await turn({ session: 'cam-1', settings, audio: spoken('how do you like my new cup', fast) });
    const events = heard.filter((frame) => frame.kind === 'J').map((frame) => frame.json!);
    expect(events.slice(0, 3)).toEqual([
      { type: 'user', text: 'how do you like my new cup' },
      { type: 'noticed', sense: 'heard', text: 'fast' },
      { type: 'noticed', sense: 'saw', text: 'They smile and hold up a red cup.' },
    ]);
    expect(lastRequest().messages.at(-1)).toEqual({ role: 'user', content: '[You see on their camera: They smile and hold up a red cup.]\n[Their voice: fast]\nhow do you like my new cup' });
    expect(Object.keys(heard.at(-1)!.json!.timings)).toEqual(['heard', 'looked', 'asked', 'thought', 'voiced', 'seen', 'done']);
    expect(events.find((event) => event.type === 'seg')).toMatchObject({ variant: 'surprised' });

    // "Look at this": the pictures themselves go to the model (the last `careful_frames` of them).
    llama.state.scripted.push('It is a cup.');
    const careful = await turn({ session: 'cam-1', settings: { ...settings, careful_frames: 2 }, audio: spoken('look at this one here'), images: ['B'.repeat(300), 'C'.repeat(300), 'D'.repeat(300)] });
    expect(careful.filter((frame) => frame.json?.type === 'noticed').map((frame) => frame.json)).toEqual([{ type: 'noticed', sense: 'saw', text: 'looking carefully at the camera' }]);
    const content = lastRequest().messages.at(-1)!.content as { type: string; text?: string; image_url?: { url: string } }[];
    expect(content.map((part) => part.type)).toEqual(['text', 'image_url', 'image_url']);
    expect(content[0]!.text).toBe('[The camera pictures are in time order, taken while they spoke; the last one is now]\nlook at this one here');
    expect(content[2]!.image_url!.url).toBe(`data:image/jpeg;base64,${'D'.repeat(300)}`);

    // "Use this call": the two recordings above (3.5 s each) are enough for a voice sample; it is the caller's.
    expect((await api('/voices/from-call', { body: { session: 'cam-1', name: 'From the call' }, key: other })).status).toBe(422);
    const made = await api('/voices/from-call', { body: { session: 'cam-1', name: 'From the call' } });
    expect(made.status, made.text).toBe(200);
    expect(made.json).toEqual({ id: expect.stringMatching(/^v[0-9a-f]{8}$/), name: 'From the call' });
    // The Expressive engine speaks with it: the voice worker gets the sample's path.
    llama.state.scripted.push('Now I sound like you.');
    await turn({ session: 'cam-2', settings: { look: 'maya', engine: 'chatterbox', sample: made.json.id, emotion: 100 }, text: 'Speak like me' });
    expect((await api(`/voices/${made.json.id}`, { method: 'DELETE' })).json).toEqual({ ok: true });
    expect((await api('/voices')).json.samples).toEqual([]);
  });

  it('a client that goes away cancels the turn; power off gives the GPU back after the idle time', async () => {
    const settings = { look: 'maya' };
    await new Promise<void>((resolve) => {
      const payload = Buffer.from(JSON.stringify({ session: 'sess-4', settings, say: 'One sentence here. '.repeat(40) }));
      const req = httpRequest({ host: '127.0.0.1', port: server.port, path: '/avatar/api/turn', method: 'POST', headers: { authorization: `Bearer ${key}`, 'content-type': 'application/json', 'content-length': payload.length } }, (res) => {
        res.once('data', () => {
          req.destroy();
          resolve();
        });
      });
      req.on('error', () => resolve());
      req.end(payload);
    });
    await waitFor(() => server.pool.scheduler.snapshot().replicas.find((replica) => replica.model === 'avatar')?.busy === 0, 8000, 'the avatar to be idle again');
    // No step job of a turn outlives it.
    await waitFor(() => server.app.ctx.db.get<{ n: number }>("SELECT COUNT(*) AS n FROM jobs WHERE kind = 'avatar' AND state IN ('queued','loading','running')")!.n === 0, 8000, 'the step jobs to end');

    // Turning it off ends everybody's call: admins only.
    const refused = await api('/power', { body: { on: false } });
    expect(refused.status).toBe(403);
    expect((await server.call('/v1/avatars/power', { key, port: server.publicPort, body: { on: false } })).status).toBe(403);
    const off = await api('/power', { body: { on: false }, key: admin });
    expect(off.json).toMatchObject({ state: 'off', message: 'Turned off', gpu: null, idle_off_in: null, workers: {} });
    expect(server.pool.scheduler.snapshot().replicas.some((replica) => replica.model === 'avatar')).toBe(true);
    // The voice list seen while on is served from the cache now.
    expect((await api('/voices')).json.kokoro).toHaveLength(2);
    await waitFor(() => !server.pool.scheduler.snapshot().replicas.some((replica) => replica.model === 'avatar'), 12000, 'the avatar workers to unload');
    expect(server.pool.scheduler.switches()[0]).toMatchObject({ model: 'avatar', action: 'unload', cause: 'idle' });
  });

  it('is switched off when the GPU is needed elsewhere', async () => {
    await api('/power', { body: { on: true } });
    await waitFor(async () => (await api('/state')).json.power.state === 'on', 15000, 'the avatar to switch on');
    const gpu = (await api('/state')).json.power.gpu as number;
    server.pool.scheduler.setDrained(gpu, true);
    server.pool.scheduler.setDrained(gpu === 1 ? 2 : 1, true);
    await waitFor(async () => (await api('/state')).json.power.state === 'off', 30000, 'the avatar to notice');
    expect((await api('/state')).json.power.message).toBe('The GPU was needed elsewhere, so the avatar was turned off');
  });
});
