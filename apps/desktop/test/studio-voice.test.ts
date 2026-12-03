import { createServer, type Server } from 'node:http';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { EMOTION_PRESETS, VOICE_ENGINES } from '@moonpie/shared';
import type { VoiceLibraryEntry } from '@moonpie/shared';
import { api, isChannel } from '../src/shared/api';
import { CLONE_MAX_BYTES, SpeechRequestSchema, VoiceCreateSchema, paramBounds } from '../src/shared/media';
import { MediaService } from '../src/main/media';
import { StudioService, cloneForm, voicesView } from '../src/main/studio';
import {
  FALLBACK_ENGINES,
  applyPreset,
  buildSpeechRequest,
  defaultControls,
  displayText,
  effectiveEngine,
  parseSeed,
  parseTags,
  requestProblem,
  setEmotion,
  switchEngine,
  validateClone,
  voiceForEngine,
  type VoicePick,
} from '@moonpie/ui/studio';

const builtin: VoicePick = { kind: 'builtin', id: 'af_heart', label: 'Heart' };
const clone: VoicePick = { kind: 'clone', id: 'v0123abcd', label: 'Me' };
const blend: VoicePick = { kind: 'blend', id: 'b0123abcd', label: 'Mix' };

describe('studio voice channels', () => {
  it('declares the voice channels', () => {
    for (const ch of ['studio.speech', 'studio.voices', 'studio.voiceCreate', 'studio.voiceRemove', 'studio.voicePreview']) expect(isChannel(ch), ch).toBe(true);
  });

  it('keeps the old speech request working', () => {
    expect(api['studio.speech'].schema.safeParse({ input: 'Hi', voice: 'af_heart', response_format: 'mp3', speed: 1 }).success).toBe(true);
    expect(SpeechRequestSchema.safeParse({ input: 'Hi', voice: 'af_heart', response_format: 'mp3', speed: 1, instructions: 'calm' }).success).toBe(true);
    expect(SpeechRequestSchema.safeParse({ input: '   ', voice: 'af_heart' }).success).toBe(false);
    expect(SpeechRequestSchema.safeParse({ input: 'x'.repeat(4097), voice: 'af_heart' }).success).toBe(false);
  });

  it('takes every request the form builds, on every engine and preset', () => {
    for (const engine of VOICE_ENGINES) {
      for (const preset of EMOTION_PRESETS) {
        for (const voice of [builtin, clone, blend]) {
          let c = switchEngine(defaultControls(), engine.id, 'kokoro', effectiveEngine(engine.id, voice.kind));
          c = applyPreset(c, preset.id, effectiveEngine(engine.id, voice.kind));
          c = { ...c, seed: 42, normalize: true, trim: true, padMs: 300, sampleRate: 48000, markup: false, emotionText: 'nervous', instruct: c.instruct };
          const req = buildSpeechRequest('Hello [pause 300ms] there.', voice, c, c.seed);
          const parsed = SpeechRequestSchema.safeParse(req);
          expect(parsed.success, `${engine.id}/${preset.id}/${voice.kind}: ${parsed.error?.message}`).toBe(true);
        }
      }
    }
  });

  it('refuses unknown fields and values outside every engine range', () => {
    const ok = { input: 'Hi', voice: 'af_heart' };
    expect(SpeechRequestSchema.safeParse({ ...ok, api_key: 'x' }).success).toBe(false);
    expect(SpeechRequestSchema.safeParse({ ...ok, engine: 'piper' }).success).toBe(false);
    expect(SpeechRequestSchema.safeParse({ ...ok, preset: 'angry' }).success).toBe(false);
    expect(SpeechRequestSchema.safeParse({ ...ok, exaggeration: 1.6 }).success).toBe(false);
    expect(SpeechRequestSchema.safeParse({ ...ok, repetition_penalty: 20 }).success).toBe(true); // IndexTTS-2's range
    expect(SpeechRequestSchema.safeParse({ ...ok, repetition_penalty: 21 }).success).toBe(false);
    expect(SpeechRequestSchema.safeParse({ ...ok, sample_rate: 44100 }).success).toBe(true);
    expect(SpeechRequestSchema.safeParse({ ...ok, sample_rate: 11025 }).success).toBe(false);
    expect(SpeechRequestSchema.safeParse({ ...ok, seed: 2 ** 31 }).success).toBe(false);
    expect(SpeechRequestSchema.safeParse({ ...ok, seed: 1.5 }).success).toBe(false);
    expect(SpeechRequestSchema.safeParse({ ...ok, emotion: { happy: 0.5 } }).success).toBe(true);
    expect(SpeechRequestSchema.safeParse({ ...ok, emotion: { joyful: 0.5 } }).success).toBe(false);
    expect(SpeechRequestSchema.safeParse({ ...ok, emotion: { happy: 1.2 } }).success).toBe(false);
    expect(SpeechRequestSchema.safeParse({ ...ok, emotion_voice: '../x' }).success).toBe(false);
    expect(SpeechRequestSchema.safeParse({ ...ok, instruct: 'x'.repeat(301) }).success).toBe(false);
    expect(SpeechRequestSchema.safeParse({ ...ok, mix: [{ voice: 'af_heart', weight: 1 }] }).success).toBe(false);
    expect(paramBounds('repetition_penalty')).toEqual({ min: 1, max: 20 });
    expect(paramBounds('temperature')).toEqual({ min: 0.05, max: 1.5 });
  });

  it('checks a clone upload: consent, bytes, size and a plain file name', () => {
    const good = { name: 'Me', consent: true as const, audio: { data: new Uint8Array([1, 2, 3]), mime: 'audio/wav', name: 'me.wav' } };
    expect(VoiceCreateSchema.safeParse(good).success).toBe(true);
    expect(VoiceCreateSchema.safeParse({ ...good, tags: ['warm'], source: 'upload', language: 'English', description: 'x' }).success).toBe(true);
    expect(VoiceCreateSchema.safeParse({ ...good, consent: false }).success).toBe(false);
    expect(VoiceCreateSchema.safeParse({ ...good, name: '  ' }).success).toBe(false);
    expect(VoiceCreateSchema.safeParse({ ...good, audio: { ...good.audio, data: new Uint8Array() } }).success).toBe(false);
    expect(VoiceCreateSchema.safeParse({ ...good, audio: { ...good.audio, data: [1, 2, 3] } }).success).toBe(false);
    expect(VoiceCreateSchema.safeParse({ ...good, audio: { ...good.audio, data: 'AAAA' } }).success).toBe(false);
    expect(VoiceCreateSchema.safeParse({ ...good, audio: { ...good.audio, data: new Uint8Array(CLONE_MAX_BYTES + 1) } }).success).toBe(false);
    expect(VoiceCreateSchema.safeParse({ ...good, audio: { ...good.audio, name: '../../etc/passwd' } }).success).toBe(false);
    expect(VoiceCreateSchema.safeParse({ ...good, audio: { ...good.audio, mime: 'not a type' } }).success).toBe(false);
    expect(VoiceCreateSchema.safeParse({ ...good, from_job: { job_id: 'x' } }).success).toBe(false);
    expect(api['studio.voiceRemove'].schema.safeParse({ id: 'v0123abcd' }).success).toBe(true);
    expect(api['studio.voiceRemove'].schema.safeParse({ id: 'af_heart' }).success).toBe(false);
    expect(api['studio.voicePreview'].schema.safeParse({ id: 'af_heart' }).success).toBe(true);
    expect(api['studio.voicePreview'].schema.safeParse({ id: '../x' }).success).toBe(false);
  });
});

describe('voice model (desktop port)', () => {
  it('picks the engine from the choice and the voice', () => {
    expect(effectiveEngine('auto', 'builtin')).toBe('kokoro');
    expect(effectiveEngine('auto', 'clone')).toBe('chatterbox');
    expect(effectiveEngine('kokoro', 'clone')).toBe('chatterbox');
    expect(effectiveEngine('cosyvoice', 'blend')).toBe('kokoro');
    expect(requestProblem(builtin, { ...defaultControls(), engine: 'indextts' })).toMatch(/cloned voices/);
    expect(requestProblem(clone, { ...defaultControls(), engine: 'indextts' })).toBeNull();
    const rows = FALLBACK_ENGINES.map((r) => (r.id === 'cosyvoice' ? { ...r, available: false, reason: 'not installed on this server' } : r));
    expect(requestProblem(builtin, { ...defaultControls(), engine: 'cosyvoice' }, rows)).toBe('CosyVoice 3: not installed on this server');
    const mine = [{ id: 'v0123abcd', name: 'Me', type: 'clone' } as VoiceLibraryEntry];
    expect(voiceForEngine('indextts', builtin, mine)).toEqual({ kind: 'clone', id: 'v0123abcd', label: 'Me' });
    expect(voiceForEngine('kokoro', clone, mine)).toEqual({ kind: 'builtin', id: 'af_heart', label: 'Heart' });
  });

  it('sends only what the engine uses', () => {
    const kokoro = buildSpeechRequest('Hi', builtin, defaultControls(), null);
    expect(kokoro).toEqual({ input: 'Hi', voice: 'af_heart', response_format: 'mp3', preset: 'neutral', speed: 1, pitch: 0, tone: 0, gain: 1 });

    const cb = buildSpeechRequest('Hi', clone, applyPreset(defaultControls(), 'dramatic', 'chatterbox'), 7);
    expect(cb).toMatchObject({ voice: 'v0123abcd', preset: 'dramatic', exaggeration: 1.3, cfg_weight: 0.3, seed: 7 });
    expect(cb.engine).toBeUndefined();

    const cosy = switchEngine(defaultControls(), 'cosyvoice', 'kokoro', 'cosyvoice');
    const cosyReq = buildSpeechRequest('Hi', clone, applyPreset(cosy, 'calm', 'cosyvoice'), null);
    expect(cosyReq).toMatchObject({ engine: 'cosyvoice', instruct: 'Please speak calmly and slowly.' });
    expect(cosyReq.exaggeration).toBeUndefined();

    let idx = switchEngine(defaultControls(), 'indextts', 'kokoro', 'indextts');
    expect(idx.values.repetition_penalty).toBe(10);
    idx = setEmotion({ ...idx, emotionText: 'sad' }, 'angry', 0.6);
    const idxReq = buildSpeechRequest('Hi', clone, idx, 1);
    expect(idxReq).toMatchObject({ engine: 'indextts', emotion: { angry: 0.6 }, repetition_penalty: 10, top_k: 30 });
    expect(idxReq.emotion_text).toBeUndefined();
    expect(idx.preset).toBeNull();

    const mtl = buildSpeechRequest('Hallo', clone, { ...switchEngine(defaultControls(), 'chatterbox_mtl', 'kokoro', 'chatterbox_mtl'), mtlLanguage: 'de' }, null);
    expect(mtl).toMatchObject({ engine: 'chatterbox_mtl', language: 'de', repetition_penalty: 2 });

    expect(buildSpeechRequest('Hi', blend, { ...defaultControls(), engine: 'chatterbox', language: 'b' }, null)).not.toHaveProperty('engine');
  });

  it('shows takes without markup, and parses seeds, tags and clone drafts', () => {
    expect(displayText('Hello [pause 300ms] *there* [speed 1.2] <strong>friend</strong> [breath] now')).toBe('Hello there friend now');
    expect(parseSeed('')).toBeNull();
    expect(parseSeed('abc')).toBeNull();
    expect(parseSeed('12.7')).toBe(12);
    expect(parseSeed('99999999999')).toBe(2 ** 31 - 1);
    expect(parseSeed('-3')).toBe(0);
    expect(parseTags('warm, narration, warm,, ')).toEqual(['warm', 'narration']);
    const draft = { name: 'Me', description: '', language: '', tags: '', consent: true, file: { size: 1000 } };
    expect(validateClone(draft, 5, 2000)).toEqual({});
    expect(validateClone({ ...draft, file: { size: 3000 } }, 5, 2000).file).toMatch(/larger/);
    expect(validateClone({ ...draft, file: null, consent: false, name: '' }, 5, 2000)).toEqual({ name: expect.any(String), file: expect.any(String), consent: expect.any(String) });
  });
});

/* ------------------------------------------------ against a fake server */

interface Seen {
  method: string;
  url: string;
  type: string;
  body: Buffer;
}
let server: Server;
let base = '';
const seen: Seen[] = [];
const LIBRARY = [{ id: 'v0123abcd', type: 'clone', engine: 'chatterbox', name: 'Me', description: '', language: 'English', tags: [], owner: 'you', created_at: 1, updated_at: 1, preview_url: '/v1/audio/voices/v0123abcd/preview' }];

beforeAll(async () => {
  server = createServer(async (req, res) => {
    const chunks: Buffer[] = [];
    for await (const c of req) chunks.push(c as Buffer);
    const body = Buffer.concat(chunks);
    seen.push({ method: req.method ?? '', url: req.url ?? '', type: req.headers['content-type'] ?? '', body });
    const json = (status: number, v: unknown) => res.writeHead(status, { 'content-type': 'application/json' }).end(JSON.stringify(v));
    const url = req.url ?? '';
    if (url === '/v1/audio/speech') return res.writeHead(200, { 'content-type': 'audio/mpeg', 'x-moonpie-job': 'voc_1', 'x-moonpie-seed': '42' }).end(Buffer.from('ID3'));
    if (url === '/v1/audio/voices' && req.method === 'GET') {
      return json(200, {
        object: 'list',
        data: [
          { object: 'voice', id: 'af_heart', name: 'Heart', language: 'English (US)', gender: 'female', type: 'builtin', engine: 'kokoro' },
          { object: 'voice', id: 'alloy', alias_of: 'af_heart' },
          { object: 'voice', id: 'v0123abcd', name: 'Me', type: 'clone', engine: 'chatterbox' },
        ],
        default: 'af_heart',
        openai: {},
        response_formats: ['mp3', 'wav', 'pcm'],
        source: 'x',
        library: LIBRARY,
        limits: { max_voices: 20, creates_per_hour: 10, min_seconds: 5, max_seconds: 20, max_upload_bytes: 41943040, accepted: ['wav'] },
        presets: [],
        params: [],
        languages: { a: 'English (US)' },
        sample_rates: [24000, 48000],
        engines: [{ ...VOICE_ENGINES[0], available: true, reason: null }],
      });
    }
    if (url === '/v1/audio/voices' && req.method === 'POST') return json(201, { ...LIBRARY[0], id: 'v99999999', warnings: ['Short sample'] });
    if (url === '/v1/audio/voices/v0123abcd' && req.method === 'DELETE') return json(200, { id: 'v0123abcd', object: 'voice', deleted: true });
    if (url === '/v1/audio/voices/v0123abcd/preview') return res.writeHead(200, { 'content-type': 'audio/wav' }).end(Buffer.from('RIFF'));
    json(404, { error: { code: 'not_found', message: url } });
  });
  await new Promise<void>((r) => server.listen(0, '127.0.0.1', r));
  const a = server.address();
  base = `http://127.0.0.1:${typeof a === 'object' && a ? a.port : 0}`;
});
afterAll(() => new Promise<void>((r) => server.close(() => r())));

function studio(): StudioService {
  const ctx = { settings: { value: { activeServerId: 's1' } }, log: () => {} } as never;
  const servers = { auth: () => ({ url: base, apiKey: 'mp_test_secret' }) } as never;
  const media = new MediaService({ ctx, servers, envs: {} as never, sessions: () => [] });
  return new StudioService({ ctx, servers, media, window: () => null });
}

describe('StudioService voice', () => {
  it('passes the whole speech request on', async () => {
    seen.length = 0;
    const req = SpeechRequestSchema.parse(buildSpeechRequest('Hi', clone, { ...switchEngine(defaultControls(), 'indextts', 'kokoro', 'indextts'), emotionText: 'calm' }, 9));
    const res = await studio().speech(req);
    expect(res).toMatchObject({ mime: 'audio/mpeg', name: 'speech.mp3', jobId: 'voc_1', seed: '42' });
    expect(JSON.parse(seen[0]!.body.toString('utf8'))).toEqual(req);
  });

  it('lists voices with the library, engines and limits, keeping the old fields', async () => {
    const v = await studio().voices();
    expect(v.default).toBe('af_heart');
    expect(v.voices.map((x) => x.id)).toEqual(['af_heart', 'alloy', 'v0123abcd']);
    expect(v.voices.find((x) => x.id === 'v0123abcd')?.library).toBe(true);
    expect(v.builtins.map((x) => x.id)).toEqual(['af_heart']);
    expect(v.library[0]?.owner).toBe('you');
    expect(v.engines?.[0]?.id).toBe('kokoro');
    expect(v.limits?.min_seconds).toBe(5);
    expect(v.sampleRates).toEqual([24000, 48000]);
    // An older server: no library, no engines.
    expect(voicesView({ data: [{ object: 'voice', id: 'af_heart' }] })).toMatchObject({ default: 'af_heart', library: [], engines: null, limits: null, formats: ['mp3', 'wav', 'opus', 'flac', 'aac'] });
  });

  it('uploads a clone as multipart like the web client', async () => {
    seen.length = 0;
    const input = VoiceCreateSchema.parse({ name: 'Me', consent: true, language: 'English', tags: ['warm', 'calm'], source: 'upload', audio: { data: new Uint8Array([82, 73, 70, 70]), mime: 'audio/wav', name: 'me.wav' } });
    const made = await studio().voiceCreate(input);
    expect(made.id).toBe('v99999999');
    expect(made.warnings).toEqual(['Short sample']);
    const post = seen[0]!;
    expect(post.method).toBe('POST');
    expect(post.type).toMatch(/^multipart\/form-data; boundary=/);
    const form = await new Response(new Uint8Array(post.body), { headers: { 'content-type': post.type } }).formData();
    expect(form.get('name')).toBe('Me');
    expect(form.get('consent')).toBe('true');
    expect(form.get('tags')).toBe('warm,calm');
    expect(form.get('language')).toBe('English');
    expect(form.get('source')).toBe('upload');
    expect(form.get('description')).toBeNull();
    const file = form.get('file') as File;
    expect(file.name).toBe('me.wav');
    expect(file.type).toBe('audio/wav');
    expect(Buffer.from(await file.arrayBuffer()).toString()).toBe('RIFF');
    expect(cloneForm({ ...input, audio: { ...input.audio, mime: '' } }).get('file')).toBeInstanceOf(Blob);
  });

  it('deletes a voice and fetches a preview', async () => {
    seen.length = 0;
    expect(await studio().voiceRemove('v0123abcd')).toEqual({ id: 'v0123abcd', deleted: true });
    expect(seen[0]).toMatchObject({ method: 'DELETE', url: '/v1/audio/voices/v0123abcd' });
    const p = await studio().voicePreview('v0123abcd');
    expect(p.mime).toBe('audio/wav');
    expect(Buffer.from(p.data).toString()).toBe('RIFF');
  });
});
