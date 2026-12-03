import http from 'node:http';
import nodePath from 'node:path';
import type { AddressInfo } from 'node:net';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { LocalEnvironment } from '../src/env/local.js';
import { toolParameters } from '../src/tools/args.js';
import type { Tool } from '../src/tools/types.js';
import {
  createMediaTools,
  describeVoices,
  HttpMediaProvider,
  MEDIA_RESULT_KIND,
  resolveVoice,
  VoiceDirectory,
  type CapabilitiesResponse,
  type CapabilityEntry,
  type MediaBytes,
  type MediaJob,
  type MediaJobKind,
  type MediaMusicVoiceRequest,
  type MediaProvider,
  type MediaResultMeta,
  type MediaVoiceListing,
} from '../src/tools/media/index.js';
import { exists, tmpDir } from './helpers/tmp.js';

/**
 * Agents get the music and voice features of the Studio: `list_voices`, `generate_speech` with a voice of the user's
 * library (by id or name), `generate_music` sung in a cloned voice, and `voice_swap` (`POST /v1/music/voice`).
 */

function entry(kind: CapabilityEntry['kind'], extra: Partial<CapabilityEntry> = {}): CapabilityEntry {
  return { kind, title: kind, scope: kind, allowed: true, model: kind, state: 'ready', wait_s: 0, detail: 'ready', gpus: 1, run_s: 10, job_schema: {}, defaults: {}, limits: {}, ...extra };
}
const caps = (entries: CapabilityEntry[]): CapabilitiesResponse => ({ object: 'capabilities', scopes: [], generators: entries, version: 'test' });
const engine = (id: string, extra: Record<string, unknown> = {}) => ({ id, label: id === 'ace' ? 'ACE-Step 1.5 XL' : 'LeVo 2', model: `music-${id}`, state: 'ready' as const, wait_s: 0, ...extra });

/** A server with songs (and the voice-swap model: `singer_voice` in the schema) and speech. */
const SINGING = caps([
  entry('music', {
    scope: 'sound',
    job_schema: { type: 'object', properties: { prompt: {}, singer_voice: { type: 'string' } } },
    limits: { seconds: [10, 600], formats: ['wav', 'mp3'] },
    engines: [
      engine('ace', { licence: 'MIT', commercial_use: true, license_note: 'MIT licence.', limits: { max_seconds: 600 } }),
      engine('levo', { licence: 'Tencent', commercial_use: false, license_note: 'Personal use only.', limits: { max_seconds: 270, lyrics_required: true } }),
    ],
  }),
  entry('voice', { voices: ['af_heart', 'am_echo'], limits: { formats: ['mp3', 'wav'] } }),
]);
/** The same server without the voice-swap model. */
const NO_SWAP = caps([{ ...SINGING.generators[0]!, job_schema: { type: 'object', properties: { prompt: {} } } }, SINGING.generators[1]!]);

const LISTING: MediaVoiceListing = {
  data: [
    { id: 'af_heart', name: 'Heart', language: 'English (US)', gender: 'female' },
    { id: 'bm_george', name: 'George', language: 'English (UK)', gender: 'male' },
    { id: 'ff_siwis', name: 'Siwis', language: 'French', gender: 'female' },
    { id: 'alloy', name: 'Alloy', alias_of: 'af_alloy' },
  ],
  default: 'af_heart',
  library: [
    { id: 'v0000aaaa', type: 'clone', engine: 'chatterbox', name: 'Grandad', language: 'English', tags: ['warm'], owner: 'you', seconds: 14.2 },
    { id: 'b0000bbbb', type: 'blend', engine: 'kokoro', name: 'Narrator mix', owner: 'you' },
  ],
  engines: [
    { id: 'kokoro', label: 'Kokoro', available: true },
    { id: 'chatterbox', label: 'Chatterbox', clones: true, available: true },
    { id: 'indextts', label: 'IndexTTS-2', clones: true, available: false, reason: 'not installed on this server', commercial_use: 'no' },
  ],
};

/** In-memory generator server with a voice library. Jobs finish on the second poll. */
class VoiceProvider implements MediaProvider {
  jobs = new Map<string, MediaJob & { polls: number }>();
  created: { kind: MediaJobKind; body: Record<string, unknown> }[] = [];
  swaps: MediaMusicVoiceRequest[] = [];
  speechCalls: Record<string, unknown>[] = [];
  listings = 0;
  failSwap: string | null = null;
  private n = 0;
  constructor(public listing: MediaVoiceListing | null = LISTING) {}
  async capabilities(): Promise<CapabilitiesResponse | null> {
    return SINGING;
  }
  private add(prefix: string, kind: string, params: Record<string, unknown> = {}): MediaJob {
    const id = `${prefix}_${String(++this.n).padStart(20, '0')}`;
    this.jobs.set(id, { id, kind, state: 'queued', polls: 0, params });
    return { id, kind, state: 'queued' };
  }
  async create(kind: MediaJobKind, body: Record<string, unknown>): Promise<MediaJob[]> {
    this.created.push({ kind, body });
    const count = typeof body.variations === 'number' ? body.variations : 1;
    return Array.from({ length: count }, () => this.add('mus', 'music', { prompt: body.prompt, commercial_use: body.engine !== 'levo' }));
  }
  async musicVoice(body: MediaMusicVoiceRequest): Promise<MediaJob[]> {
    this.swaps.push(body);
    if (this.failSwap) throw new Error(this.failSwap);
    const song = this.jobs.get(body.job_id);
    return [this.add('mus', 'music', { engine: 'voice', source_job_id: body.job_id, prompt: song?.params?.prompt ?? 'ballad', license: 'Tencent', commercial_use: song ? song.params?.commercial_use : false })];
  }
  async voices(): Promise<MediaVoiceListing> {
    this.listings += 1;
    if (!this.listing) throw Object.assign(new Error('forbidden'), { status: 403 });
    return this.listing;
  }
  async job(id: string): Promise<MediaJob> {
    const job = this.jobs.get(id)!;
    job.polls += 1;
    if (job.polls >= 2) Object.assign(job, { state: 'succeeded', progress: 1, metadata: { duration: 30 } });
    return { ...job };
  }
  async cancel(): Promise<void> {}
  async file(): Promise<MediaBytes> {
    return { bytes: new Uint8Array(Buffer.from('RIFF0000WAVE')), mime: 'audio/wav' };
  }
  async export3d(): Promise<MediaBytes> {
    throw new Error('no 3D');
  }
  async speech(body: Record<string, unknown>): Promise<MediaBytes> {
    this.speechCalls.push(body);
    return { bytes: new Uint8Array([0x49, 0x44, 0x33]), mime: 'audio/mpeg' };
  }
}

const envs: LocalEnvironment[] = [];
afterEach(async () => {
  for (const e of envs.splice(0)) await e.dispose();
});
async function ctxFor() {
  const dir = await tmpDir('mp-voices-');
  const env = new LocalEnvironment({ cwd: dir });
  envs.push(env);
  return { dir, ctx: { env, cwd: dir, signal: new AbortController().signal, toolCallId: 't', agentId: 'a', progress: () => undefined, maxOutputChars: 20000, services: { todos: { get: () => [], set: () => undefined } }, state: new Map() } as any }; // eslint-disable-line @typescript-eslint/no-explicit-any
}
const toolsOf = (provider: MediaProvider, c = SINGING): Tool[] => createMediaTools({ provider, capabilities: c, pollMs: 1 });
const tool = (tools: Tool[], name: string): Tool => tools.find((t) => t.name === name)!;
const run = async (t: Tool, args: Record<string, unknown>, ctx: unknown) => t.execute(t.schema!.parse(args), ctx as never);

describe('voice tools: which exist', () => {
  it('offers list_voices and voice_swap when the server has a voice library and the voice-swap model', () => {
    expect(toolsOf(new VoiceProvider()).map((t) => t.name)).toEqual(['list_media_capabilities', 'generate_music', 'voice_swap', 'generate_speech', 'list_voices']);
    // No voice-swap model: songs cannot be sung in a library voice.
    const names = toolsOf(new VoiceProvider(), NO_SWAP).map((t) => t.name);
    expect(names).not.toContain('voice_swap');
    expect((toolParameters(tool(toolsOf(new VoiceProvider(), NO_SWAP), 'generate_music')) as any).properties.singer_voice).toBeUndefined(); // eslint-disable-line @typescript-eslint/no-explicit-any
    expect(names).toContain('list_voices');
  });

  it('leaves them out for a provider that cannot list voices or swap them', () => {
    const bare = new VoiceProvider();
    Object.defineProperty(bare, 'voices', { value: undefined });
    Object.defineProperty(bare, 'musicVoice', { value: undefined });
    const names = toolsOf(bare as MediaProvider).map((t) => t.name);
    expect(names).toEqual(['list_media_capabilities', 'generate_music', 'generate_speech']);
  });

  it('puts the singer controls into the generate_music schema', () => {
    const p: any = toolParameters(tool(toolsOf(new VoiceProvider()), 'generate_music')); // eslint-disable-line @typescript-eslint/no-explicit-any
    expect(p.properties.singer_voice.type).toBe('string');
    expect(p.properties.voice_similarity).toMatchObject({ minimum: 0, maximum: 1 });
    expect(p.properties.voice_quality.enum).toEqual(['fast', 'high']);
    expect(JSON.stringify(p.properties.voice_pitch)).toMatch(/auto/);
    expect(MEDIA_RESULT_KIND.voice_swap).toBe('music');
  });
});

describe('voice tools: finding a voice', () => {
  it('resolves ids, names in any case, a unique part of a library name, and refuses unknown voices', () => {
    expect(resolveVoice(LISTING, 'v0000aaaa')).toEqual({ id: 'v0000aaaa', name: 'Grandad', type: 'clone' });
    expect(resolveVoice(LISTING, 'grandad')).toEqual({ id: 'v0000aaaa', name: 'Grandad', type: 'clone' });
    expect(resolveVoice(LISTING, 'narrator')).toEqual({ id: 'b0000bbbb', name: 'Narrator mix', type: 'blend' });
    expect(resolveVoice(LISTING, 'George')).toEqual({ id: 'bm_george', name: 'George', type: 'builtin' });
    expect(resolveVoice(LISTING, 'am_unlisted')).toMatchObject({ id: 'am_unlisted', type: 'builtin' });
    expect(() => resolveVoice(LISTING, 'v0000cccc')).toThrow(/no voice v0000cccc in your voice library/);
    expect(() => resolveVoice(LISTING, 'Somebody')).toThrow(/No voice called "Somebody".*Grandad/);
    const twins = { ...LISTING, library: [...LISTING.library!, { ...LISTING.library![0]!, id: 'v0000dddd' }] };
    expect(() => resolveVoice(twins, 'Grandad')).toThrow(/Several voices.*v0000aaaa, v0000dddd/);
  });

  it('passes ids straight through when the listing is not available (no voice scope)', async () => {
    const dir = new VoiceDirectory(new VoiceProvider(null));
    expect(await dir.resolve('v0000aaaa')).toEqual({ id: 'v0000aaaa', name: 'v0000aaaa', type: 'clone' });
    expect(await dir.resolve('af_heart')).toEqual({ id: 'af_heart', name: 'af_heart', type: 'builtin' });
  });

  it('caches the listing for a while', async () => {
    const provider = new VoiceProvider();
    const dir = new VoiceDirectory(provider);
    await dir.resolve('Grandad');
    await dir.resolve('George');
    expect(provider.listings).toBe(1);
    await dir.list(undefined, true);
    expect(provider.listings).toBe(2);
  });

  it('describes the library, the built-in voices by language and the engines', () => {
    const text = describeVoices(LISTING, { canSing: true });
    expect(text).toMatch(/Your voice library \(2\):/);
    expect(text).toMatch(/- v0000aaaa "Grandad": cloned voice, chatterbox; English; 14 s sample; tags: warm; can sing songs/);
    expect(text).toMatch(/- English \(UK\): bm_george \(m\)/);
    expect(text).toMatch(/OpenAI voice names also work: alloy/);
    expect(text).toMatch(/indextts \(not installed on this server, speaks cloned voices, NON-COMMERCIAL\)/);
    expect(describeVoices(LISTING, { show: 'builtin', language: 'french' })).not.toMatch(/Grandad|George/);
    expect(describeVoices({ ...LISTING, library: [] }, { show: 'library' })).toMatch(/library is empty/);
  });
});

describe('voice tools: running them', () => {
  it('list_voices answers from a fresh listing', async () => {
    const provider = new VoiceProvider();
    const { ctx } = await ctxFor();
    const r = await run(tool(toolsOf(provider), 'list_voices'), { show: 'library' }, ctx);
    expect(r.isError).toBeFalsy();
    expect(r.content).toMatch(/Grandad/);
    expect(r.content).not.toMatch(/Built-in voices/);
  });

  it('generate_speech speaks a library voice given by name, letting the server pick the cloning engine', async () => {
    const provider = new VoiceProvider();
    const { dir, ctx } = await ctxFor();
    const speech = tool(toolsOf(provider), 'generate_speech');
    const r = await run(speech, { text: 'Happy birthday', voice: 'Grandad' }, ctx);
    expect(r.isError, r.content).toBeFalsy();
    expect(provider.speechCalls[0]).toEqual({ input: 'Happy birthday', voice: 'v0000aaaa', response_format: 'mp3' });
    const meta = (r.meta as { media: MediaResultMeta }).media;
    expect(meta.settings).toMatchObject({ voice: 'v0000aaaa', voice_name: 'Grandad', voice_type: 'clone', engine: 'chatterbox' });
    expect(r.content).toMatch(/voice Grandad/);
    expect(await exists(nodePath.join(dir, 'media/speech/happy-birthday.mp3'))).toBe(true);
    // Engines that cannot speak the voice are refused before anything is sent.
    expect(await run(speech, { text: 'x', voice: 'Grandad', engine: 'kokoro' }, ctx)).toMatchObject({ isError: true, content: expect.stringMatching(/Kokoro cannot speak it/) });
    expect(await run(speech, { text: 'x', voice: 'af_heart', engine: 'indextts' }, ctx)).toMatchObject({ isError: true });
    expect(await run(speech, { text: 'x', voice: 'Narrator mix', engine: 'chatterbox' }, ctx)).toMatchObject({ isError: true });
    expect(await run(speech, { text: 'x', voice: 'nobody here' }, ctx)).toMatchObject({ isError: true, content: expect.stringMatching(/list_voices/) });
    expect(provider.speechCalls).toHaveLength(1);
  });

  it('generate_music with singer_voice makes the song, then sings each take in the voice', async () => {
    const provider = new VoiceProvider();
    const { dir, ctx } = await ctxFor();
    const music = tool(toolsOf(provider), 'generate_music');
    expect(music.summarize({ prompt: 'folk', lyrics: '[Verse]\nla', singer_voice: 'Grandad' }, { cwd: '/' })).toMatch(/then sing it as Grandad/);
    const r = await run(music, { prompt: 'folk', lyrics: '[Verse]\nla', name: 'Lullaby', singer_voice: 'grandad', voice_pitch: -12, voice_quality: 'fast', variations: 2 }, ctx);
    expect(r.isError, r.content).toBeFalsy();
    // The song request carries no singer_voice: the tool sings each take itself so it can save the result.
    expect(provider.created[0]!.body).not.toHaveProperty('singer_voice');
    expect(provider.swaps).toEqual([
      { job_id: 'mus_00000000000000000001', voice: 'v0000aaaa', pitch: -12, quality: 'fast' },
      { job_id: 'mus_00000000000000000002', voice: 'v0000aaaa', pitch: -12, quality: 'fast' },
    ]);
    const meta = (r.meta as { media: MediaResultMeta }).media;
    expect(meta.files.map((f) => f.path)).toEqual(['media/music/lullaby-grandad.wav', 'media/music/lullaby-grandad-2.wav', 'media/music/lullaby.wav', 'media/music/lullaby-2.wav']);
    expect(meta.job_ids).toHaveLength(4);
    expect(meta.settings).toMatchObject({ singer_voice: 'v0000aaaa', singer_voice_name: 'Grandad', voice_pitch: -12, voice_quality: 'fast' });
    expect(r.content).toMatch(/Sung again by Grandad/);
    expect(r.content).toMatch(/right to use/);
    expect(await exists(nodePath.join(dir, 'media/music/lullaby-grandad.wav'))).toBe(true);
  });

  it('generate_music refuses a singer that is not a cloned voice, and an instrumental with a singer, before making anything', async () => {
    const provider = new VoiceProvider();
    const { ctx } = await ctxFor();
    const music = tool(toolsOf(provider), 'generate_music');
    expect(await run(music, { prompt: 'folk', lyrics: 'la la', singer_voice: 'af_heart' }, ctx)).toMatchObject({ isError: true, content: expect.stringMatching(/built-in voice.*cloned voice/) });
    expect(await run(music, { prompt: 'folk', lyrics: 'la la', singer_voice: 'Narrator mix' }, ctx)).toMatchObject({ isError: true, content: expect.stringMatching(/blend/) });
    expect(await run(music, { prompt: 'lo-fi', instrumental: true, singer_voice: 'Grandad' }, ctx)).toMatchObject({ isError: true, content: expect.stringMatching(/instrumental/) });
    expect(provider.created).toEqual([]);
  });

  it('keeps the song when singing it in the voice fails, and says so', async () => {
    const provider = new VoiceProvider();
    provider.failSwap = 'the voice-swap model is not installed on this server';
    const { ctx } = await ctxFor();
    const r = await run(tool(toolsOf(provider), 'generate_music'), { prompt: 'folk', lyrics: 'la la', singer_voice: 'Grandad', name: 'Song' }, ctx);
    expect(r.isError).toBeFalsy();
    expect(r.content).toMatch(/Could not sing it in Grandad: .*not installed.*voice_swap can try again/);
    expect((r.meta as { media: MediaResultMeta }).media.files.map((f) => f.path)).toEqual(['media/music/song.wav']);
  });

  it('voice_swap sings a finished song in a library voice and keeps its licence', async () => {
    const provider = new VoiceProvider();
    const { dir, ctx } = await ctxFor();
    const [song] = await provider.create('music', { prompt: 'ballad', engine: 'levo' });
    const swap = tool(toolsOf(provider), 'voice_swap');
    expect(swap.summarize({ song: song!.id, voice: 'Grandad' }, { cwd: '/' })).toMatch(/^Sing mus_0+1 again as Grandad/);
    const r = await run(swap, { song: song!.id, voice: 'Grandad', similarity: 0.5, name: 'Ballad by Grandad' }, ctx);
    expect(r.isError, r.content).toBeFalsy();
    expect(provider.swaps).toEqual([{ job_id: song!.id, voice: 'v0000aaaa', similarity: 0.5 }]);
    const meta = (r.meta as { media: MediaResultMeta }).media;
    expect(meta).toMatchObject({ kind: 'music', tool: 'voice_swap', prompt: 'ballad, sung by Grandad', license: { engine: 'voice', name: 'Tencent', commercial_use: false } });
    expect(r.content).toMatch(/NOT for commercial use.*Tell the user this/);
    expect(await exists(nodePath.join(dir, 'media/music/ballad-by-grandad.wav'))).toBe(true);
  });

  it('voice_swap wants a song job id and a cloned voice', async () => {
    const provider = new VoiceProvider();
    const { ctx } = await ctxFor();
    const swap = tool(toolsOf(provider), 'voice_swap');
    expect(await run(swap, { song: 'media/music/x.wav', voice: 'Grandad' }, ctx)).toMatchObject({ isError: true, content: expect.stringMatching(/job id of a finished song/) });
    expect(await run(swap, { song: 'mus_00000000000000000009', voice: 'George' }, ctx)).toMatchObject({ isError: true, content: expect.stringMatching(/built-in voice/) });
    // Aliases a model is likely to use.
    expect(swap.schema!.parse({ song: 'mus_00000000000000000009', voice: 'x' })).toBeTruthy();
    expect(provider.swaps).toEqual([]);
  });
});

describe('HttpMediaProvider: voices and voice swap', () => {
  let server: http.Server;
  let base: string;
  const seen: { method?: string; url?: string; body: string }[] = [];
  beforeEach(async () => {
    seen.length = 0;
    server = http.createServer((req, res) => {
      let body = '';
      req.on('data', (c: Buffer) => (body += c.toString()));
      req.on('end', () => {
        seen.push({ method: req.method, url: req.url, body });
        if (req.url === '/v1/audio/voices') return void res.writeHead(200, { 'content-type': 'application/json' }).end(JSON.stringify({ object: 'list', ...LISTING }));
        if (req.url === '/v1/music/voice') return void res.writeHead(202, { 'content-type': 'application/json' }).end(JSON.stringify({ id: 'mus_bbbbbbbbbbbbbbbbbbbb', kind: 'music', state: 'queued', ids: ['mus_bbbbbbbbbbbbbbbbbbbb'], jobs: [{ id: 'mus_bbbbbbbbbbbbbbbbbbbb', kind: 'music', state: 'queued' }] }));
        res.writeHead(404).end();
      });
    });
    await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
    base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
  });
  afterEach(() => new Promise<void>((resolve) => server.close(() => resolve())));

  it('lists voices and posts a voice swap', async () => {
    const p = new HttpMediaProvider({ baseUrl: base, apiKey: 'mp_test' });
    expect((await p.voices()).library?.[0]?.name).toBe('Grandad');
    const jobs = await p.musicVoice({ job_id: 'mus_aaaaaaaaaaaaaaaaaaaa', voice: 'v0000aaaa', pitch: 'auto' });
    expect(jobs.map((j) => j.id)).toEqual(['mus_bbbbbbbbbbbbbbbbbbbb']);
    expect(seen.map((s) => `${s.method} ${s.url}`)).toEqual(['GET /v1/audio/voices', 'POST /v1/music/voice']);
    expect(JSON.parse(seen[1]!.body)).toEqual({ job_id: 'mus_aaaaaaaaaaaaaaaaaaaa', voice: 'v0000aaaa', pitch: 'auto' });
  });
});
