import { createServer, type IncomingMessage, type Server } from 'node:http';
import { mkdtempSync, readFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import nodePath from 'node:path';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import type { CapabilitiesResponse, CapabilityEntry, JobView } from '@moonpie/shared';
import { api, isChannel } from '../src/shared/api';
import { CHIP_LABEL, STUDIO_TAB_KINDS, STUDIO_TAB_SCOPE, deniedKinds, mainExt, mediaChips, mediaDirOf, referenceText, songCommercialUse, songExtraFiles, songLength, songProblem, studioTabs } from '../src/shared/media';
import { MediaService } from '../src/main/media';
import { CREATE_ROUTE, StudioService } from '../src/main/studio';
import { MUSIC_FALLBACK, insertSection, musicBody, toggleTag, type MusicFormState } from '../src/renderer/screens/studio/music-model';

function entry(kind: CapabilityEntry['kind'], patch: Partial<CapabilityEntry> = {}): CapabilityEntry {
  const scope = kind === 'music' ? 'sound' : kind === 'image' ? 'images' : kind;
  return { kind, title: `${kind} model`, scope, allowed: true, model: kind, state: 'ready', wait_s: 0, detail: 'Ready.', gpus: 1, run_s: 5, job_schema: {}, defaults: {}, limits: {}, ...patch };
}
const caps = (generators: CapabilityEntry[]): CapabilitiesResponse => ({ object: 'capabilities', scopes: [], generators, version: 't' });

const form = (patch: Partial<MusicFormState> = {}): MusicFormState => ({
  engine: 'ace',
  style: ' indie pop, warm ',
  lyrics: '[Verse]\nHello',
  instrumental: false,
  vocal: 'female',
  range: 'auto',
  tones: [],
  delivery: 'auto',
  harmony: 'auto',
  seconds: null,
  variations: 2,
  quality: 'high',
  weirdness: 0.5,
  influence: 0.5,
  exclude: '',
  bpm: '',
  key: '',
  meter: '',
  seed: '',
  stems: false,
  normalize: true,
  name: '',
  referenceJobId: null,
  referenceAudio: null,
  ...patch,
});

const song = (patch: Partial<JobView> = {}): JobView => ({ id: 'mus_1', kind: 'music', state: 'succeeded', name: null, params: { prompt: 'indie pop', engine: 'ace', commercial_use: true }, files: [], outputs: [], ...patch }) as unknown as JobView;

describe('music in the desktop contract', () => {
  it('declares the music channels and takes songs on studio.create', () => {
    for (const ch of ['studio.musicEngines', 'studio.musicLyrics']) expect(isChannel(ch), ch).toBe(true);
    expect(CREATE_ROUTE.music).toBe('/v1/music');
    expect(api['studio.create'].schema.safeParse({ kind: 'music', body: { prompt: 'pop' } }).success).toBe(true);
    expect(api['studio.musicLyrics'].schema.safeParse({ idea: 'a road trip', length: 'normal', language: 'English' }).success).toBe(true);
    expect(api['studio.musicLyrics'].schema.safeParse({ length: 'epic' }).success).toBe(false);
    expect(api['studio.musicLyrics'].schema.safeParse({ idea: 'x', model: 'other' }).success).toBe(false);
    expect(api['studio.download'].schema.safeParse({ jobId: 'mus_1', which: 'file', name: 'vocals.wav' }).success).toBe(true);
    expect(api['studio.download'].schema.safeParse({ jobId: 'mus_1', which: 'file', name: '../x.wav' }).success).toBe(false);
  });

  it('gives songs a Studio tab (sound scope) and a composer chip', () => {
    const c = caps([entry('image'), entry('sound'), entry('music', { state: 'cold', wait_s: 120, title: 'ACE-Step 1.5 XL' })]);
    expect(studioTabs(c)).toEqual(['images', 'sound', 'music']);
    expect(STUDIO_TAB_SCOPE.music).toBe('sound');
    expect(STUDIO_TAB_KINDS.music).toEqual(['music']);
    expect(mediaChips(c).map((x) => x.label)).toEqual(['Image', 'Sound', 'Music']);
    expect(mediaChips(c).find((x) => x.kind === 'music')).toMatchObject({ tone: 'cold', tooltip: 'ACE-Step 1.5 XL: loads on first use, ~2 min' });
    expect(CHIP_LABEL.music).toBe('Music');
    // A key without the sound scope: the tab is explained instead.
    expect(deniedKinds(caps([entry('image'), entry('music', { allowed: false })]))).toEqual([{ tab: 'music', scope: 'sound', title: 'music model' }]);
  });

  it('names, files and references songs', () => {
    expect(mainExt({ kind: 'music', files: [], outputs: [] })).toBe('wav');
    expect(mediaDirOf('music')).toBe('music');
    expect(referenceText('media/music/x.wav', 'music')).toBe('Use the song at media/music/x.wav ');
    expect(songLength(185)).toBe('3:05');
    expect(songLength(600)).toBe('10:00');
  });

  it('knows what a song may be used for', () => {
    expect(songCommercialUse(song())).toBe(true);
    expect(songCommercialUse(song({ params: { engine: 'levo', commercial_use: false } }))).toBe(false);
    expect(songCommercialUse(song({ params: { engine: 'levo' } }))).toBe(false);
    expect(songCommercialUse(song({ params: {} }))).toBeNull();
    expect(songCommercialUse({ kind: 'sound', params: { commercial_use: false } })).toBeNull();
  });

  it('offers LeVo stems as extra downloads, not the main mix', () => {
    const files = ['audio.wav', 'vocals.wav', 'instrumental.wav', 'peaks.json', 'lyrics.json'].map((name) => ({ name, kind: 'x', bytes: 1, mime: '' }));
    expect(songExtraFiles(song({ files }))).toEqual([
      { name: 'vocals.wav', label: 'Vocals only' },
      { name: 'instrumental.wav', label: 'Backing track only' },
    ]);
    expect(songExtraFiles(song())).toEqual([]);
    expect(songExtraFiles({ kind: 'sound', files })).toEqual([]);
  });

  it('checks a song request like the server does', () => {
    const ok = { engine: 'ace', prompt: 'indie pop', lyrics: '', instrumental: false, seconds: null, maxSeconds: 600, bpm: '' };
    expect(songProblem(ok)).toBeNull();
    expect(songProblem({ ...ok, prompt: '', lyrics: '[Verse]\nla la' })).toBeNull();
    expect(songProblem({ ...ok, prompt: '' })).toMatch(/lyrics or describe the style/);
    expect(songProblem({ ...ok, engine: 'levo' })).toMatch(/LeVo 2 sings only/);
    expect(songProblem({ ...ok, engine: 'levo', instrumental: true })).toBeNull();
    expect(songProblem({ ...ok, instrumental: true, prompt: '', lyrics: 'words' })).toMatch(/style of the instrumental/);
    expect(songProblem({ ...ok, engine: 'levo', lyrics: 'la la', seconds: 300, maxSeconds: 270 })).toMatch(/10 to 270/);
    expect(songProblem({ ...ok, seconds: 5 })).toMatch(/10 to 600/);
    expect(songProblem({ ...ok, bpm: '300' })).toMatch(/BPM/);
    expect(songProblem({ ...ok, prompt: 'x'.repeat(1001) })).toMatch(/1000/);
    expect(songProblem({ ...ok, lyrics: 'x'.repeat(8001) })).toMatch(/8000/);
  });
});

describe('the Music form', () => {
  it('builds the request body the server takes', () => {
    expect(musicBody(form())).toEqual({ engine: 'ace', prompt: 'indie pop, warm', instrumental: false, variations: 2, quality: 'high', style_strength: 0.5, weirdness: 0.5, lyrics: '[Verse]\nHello', vocal: 'female' });
    const inst = musicBody(form({ instrumental: true, seconds: 90, bpm: '120', key: 'F# minor', meter: '6/8', seed: '7', exclude: ' autotune ', name: ' Night ', normalize: false, referenceJobId: 'mus_0', referenceAudio: 'data:audio/wav;base64,AA' }));
    expect(inst).toMatchObject({ instrumental: true, seconds: 90, bpm: 120, key: 'F# minor', time_signature: '6/8', seed: 7, negative_prompt: 'autotune', name: 'Night', normalize: false, reference_job_id: 'mus_0' });
    expect(inst).not.toHaveProperty('lyrics');
    expect(inst).not.toHaveProperty('vocal');
    expect(inst).not.toHaveProperty('reference_audio');
    expect(musicBody(form({ referenceAudio: 'data:audio/wav;base64,AA' }))).toMatchObject({ reference_audio: 'data:audio/wav;base64,AA' });
  });

  it('asks for stems only where LeVo sings', () => {
    expect(musicBody(form({ stems: true }))).not.toHaveProperty('stems');
    expect(musicBody(form({ engine: 'levo', stems: true }))).toMatchObject({ stems: true });
    expect(musicBody(form({ engine: 'levo', stems: true, instrumental: true }))).not.toHaveProperty('stems');
  });

  it('toggles style tags and inserts sections on their own line', () => {
    expect(toggleTag('', 'pop')).toBe('pop');
    expect(toggleTag('pop, dreamy', 'piano')).toBe('pop, dreamy, piano');
    expect(toggleTag('pop, Dreamy', 'dreamy')).toBe('pop');
    expect(insertSection('', null, 'Verse')).toEqual({ text: '[Verse]\n', caret: 8 });
    expect(insertSection('[Verse]\nla la', null, 'Chorus').text).toBe('[Verse]\nla la\n\n[Chorus]\n');
    expect(insertSection('a\n', 2, 'Bridge').text).toBe('a\n\n[Bridge]\n');
  });

  it('knows both engines before the server answers', () => {
    expect(MUSIC_FALLBACK.ace).toMatchObject({ commercial: true, max: 600 });
    expect(MUSIC_FALLBACK.levo).toMatchObject({ commercial: false, max: 270 });
  });
});

/* ------------------------------------------------ against a fake server */

interface Seen {
  method: string;
  url: string;
  auth: string | undefined;
  body: unknown;
}
let server: Server;
let base = '';
const seen: Seen[] = [];

async function bodyOf(req: IncomingMessage): Promise<unknown> {
  const chunks: Buffer[] = [];
  for await (const c of req) chunks.push(c as Buffer);
  const s = Buffer.concat(chunks).toString('utf8');
  return s ? JSON.parse(s) : null;
}

beforeAll(async () => {
  server = createServer(async (req, res) => {
    const body = await bodyOf(req);
    seen.push({ method: req.method ?? '', url: req.url ?? '', auth: req.headers.authorization, body });
    const json = (status: number, v: unknown) => res.writeHead(status, { 'content-type': 'application/json' }).end(JSON.stringify(v));
    const url = req.url ?? '';
    if (url === '/v1/music' && req.method === 'POST') {
      const b = body as { engine?: string; lyrics?: string };
      if (b.engine === 'levo' && !b.lyrics) return json(422, { error: { code: 'unprocessable', message: 'LeVo 2 needs lyrics: write some, or make an instrumental' } });
      return json(202, { id: 'mus_1', kind: 'music', state: 'queued', ids: ['mus_1', 'mus_2'], jobs: [{ id: 'mus_1', kind: 'music', state: 'queued' }, { id: 'mus_2', kind: 'music', state: 'queued' }] });
    }
    if (url === '/v1/music/engines') return json(200, { engines: [{ id: 'ace', label: 'ACE-Step 1.5 XL', model: 'music-ace', state: 'ready', wait_s: 0, run_s: 60, detail: '', license: 'MIT', commercial_use: true, license_note: 'Commercial use allowed.', max_seconds: 600, sample_rate: 48000, channels: 2 }], default: 'ace' });
    if (url === '/v1/music/lyrics' && req.method === 'POST') return json(200, { title: 'Night Drive', style: 'synthwave', lyrics: '[Verse]\nWindows down', model: 'qwen' });
    if (url === '/v1/jobs/mus_1') return json(200, { id: 'mus_1', kind: 'music', state: 'succeeded', name: 'Night Drive', params: { engine: 'levo', commercial_use: false }, files: [{ name: 'audio.wav' }, { name: 'vocals.wav' }], outputs: ['audio.wav'] });
    if (url === '/v1/jobs/mus_1/result') return res.writeHead(200, { 'content-type': 'audio/wav' }).end(Buffer.from('RIFFmix'));
    if (url === '/v1/jobs/mus_1/files/vocals.wav') return res.writeHead(200, { 'content-type': 'audio/wav' }).end(Buffer.from('RIFFvox'));
    json(404, { error: { code: 'not_found', message: url } });
  });
  await new Promise<void>((r) => server.listen(0, '127.0.0.1', r));
  const a = server.address();
  base = `http://127.0.0.1:${typeof a === 'object' && a ? a.port : 0}`;
});
afterAll(() => new Promise<void>((r) => server.close(() => r())));

function studio(): StudioService {
  const ctx = { settings: { value: { activeServerId: 's1' } }, log: () => undefined, emit: () => undefined } as never;
  const servers = { auth: () => ({ url: base, apiKey: 'mp_test_secret' }) } as never;
  const media = new MediaService({ ctx, servers, envs: {} as never, sessions: () => [] });
  return new StudioService({ ctx, servers, media, window: () => null });
}

describe('StudioService: songs', () => {
  it('creates songs on POST /v1/music with the key and gets every take back', async () => {
    seen.length = 0;
    const made = await studio().create('music', musicBody(form()));
    expect(made.jobs?.map((j) => j.id)).toEqual(['mus_1', 'mus_2']);
    const post = seen.find((s) => s.url === '/v1/music')!;
    expect(post.auth).toBe('Bearer mp_test_secret');
    expect(post.body).toMatchObject({ engine: 'ace', prompt: 'indie pop, warm', lyrics: '[Verse]\nHello' });
  });

  it('passes the server refusal on in one sentence', async () => {
    await expect(studio().create('music', musicBody(form({ engine: 'levo', lyrics: '' })))).rejects.toMatchObject({ status: 422, message: 'LeVo 2 needs lyrics: write some, or make an instrumental' });
  });

  it('lists the song engines and has lyrics written', async () => {
    const s = studio();
    const list = await s.musicEngines();
    expect(list.default).toBe('ace');
    expect(list.engines[0]).toMatchObject({ id: 'ace', commercial_use: true, max_seconds: 600 });
    seen.length = 0;
    const lyrics = await s.musicLyrics({ idea: 'a night drive', length: 'short' });
    expect(lyrics).toMatchObject({ title: 'Night Drive', lyrics: '[Verse]\nWindows down' });
    expect(seen[0]).toMatchObject({ method: 'POST', url: '/v1/music/lyrics', body: { idea: 'a night drive', length: 'short' } });
  });

  it('saves the song and its vocals stem', async () => {
    const dir = mkdtempSync(nodePath.join(tmpdir(), 'mp-song-'));
    process.env.MOONPIE_E2E_SAVE_DIR = dir;
    try {
      const s = studio();
      const mix = await s.download('mus_1');
      expect(mix.path).toBe(nodePath.join(dir, 'night-drive.wav'));
      expect(readFileSync(mix.path!, 'utf8')).toBe('RIFFmix');
      const vox = await s.download('mus_1', 'file', undefined, 'vocals.wav');
      expect(vox.path).toBe(nodePath.join(dir, 'night-drive-vocals.wav'));
      expect(readFileSync(vox.path!, 'utf8')).toBe('RIFFvox');
      await expect(s.download('mus_1', 'file')).rejects.toThrow(/Which file/);
    } finally {
      delete process.env.MOONPIE_E2E_SAVE_DIR;
    }
  });
});

describe('music form singer controls', () => {
  it('send only the singer choices that are not on auto, and none for an instrumental', () => {
    expect(musicBody(form())).not.toHaveProperty('voice_range');
    expect(musicBody(form())).not.toHaveProperty('voice_tone');
    const body = musicBody(form({ range: 'tenor', tones: ['raspy', 'warm'], delivery: 'belting', harmony: 'choir' }));
    expect(body).toMatchObject({ voice_range: 'tenor', voice_tone: ['raspy', 'warm'], delivery: 'belting', harmony: 'choir' });
    const inst = musicBody(form({ instrumental: true, range: 'tenor', tones: ['raspy'], delivery: 'belting', harmony: 'choir' }));
    expect(inst).not.toHaveProperty('voice_range');
    expect(inst).not.toHaveProperty('harmony');
  });
});

describe('music form library voice', () => {
  it('asks for the swap only with a voice, and never for an instrumental', () => {
    const swap = { voice: 'v0000aaaa', similarity: 0.6, pitch: -12 as const, quality: 'fast' as const };
    expect(musicBody(form({ swap }))).toMatchObject({ singer_voice: 'v0000aaaa', voice_similarity: 0.6, voice_pitch: -12, voice_quality: 'fast' });
    expect(musicBody(form({ swap: null }))).not.toHaveProperty('singer_voice');
    expect(musicBody(form({ swap, instrumental: true }))).not.toHaveProperty('singer_voice');
  });
});
