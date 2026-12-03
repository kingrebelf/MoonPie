import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { CapabilitiesResponse, CapabilityEntry, JobView, VoiceList } from '@moonpie/shared';
import { mockCapabilities } from '../../src/api/mock/routes-capabilities';
import { buildMediaTools, isMediaTool, runMediaTool } from '../../src/pages/chat/lib/media-tools';
import { canSing, engineProblem, resolveChatVoice, singOptions, swapLicense, voicesAnswer } from '../../src/pages/chat/lib/voice-tools';

/**
 * Chat gets the music and voice features: list_voices, speech in a library voice (by id or name), songs sung in a
 * cloned voice (generate_music singer_voice) and voice_swap (POST /v1/music/voice).
 */

const LIST = {
  object: 'list',
  data: [
    { object: 'voice', id: 'af_heart', name: 'Heart', language: 'English (US)', gender: 'female' },
    { object: 'voice', id: 'bm_george', name: 'George', language: 'English (UK)', gender: 'male' },
    { object: 'voice', id: 'alloy', name: 'Alloy', alias_of: 'af_alloy' },
  ],
  default: 'af_heart',
  openai: {},
  response_formats: ['mp3'],
  source: 'builtin',
  library: [
    { id: 'v0000aaaa', type: 'clone', engine: 'chatterbox', name: 'Grandad', description: '', language: 'English', tags: ['warm'], owner: 'you', created_at: 1, updated_at: 1, preview_url: '' },
    { id: 'b0000bbbb', type: 'blend', engine: 'kokoro', name: 'Narrator mix', description: '', language: 'a', tags: [], owner: 'you', created_at: 1, updated_at: 1, preview_url: '' },
  ],
  limits: {},
  presets: [],
  params: [],
  languages: {},
  sample_rates: [],
  engines: [{ id: 'indextts', label: 'IndexTTS-2', clones: true, available: false, reason: 'not installed', commercial_use: 'no' }],
} as unknown as VoiceList;

const VOICE = mockCapabilities(['voice']).generators.find((g) => g.kind === 'voice')!;
const MUSIC: CapabilityEntry = {
  kind: 'music', title: 'ACE-Step 1.5 XL', scope: 'sound', allowed: true, model: 'music-ace', state: 'ready', wait_s: 0, detail: 'ready', gpus: 1, run_s: 120,
  job_schema: { type: 'object', properties: { prompt: {}, singer_voice: { type: 'string' } } }, defaults: {}, limits: { seconds: [10, 600] },
  engines: [{ id: 'ace', label: 'ACE-Step 1.5 XL', model: 'music-ace', state: 'ready', wait_s: 0, licence: 'MIT', commercial_use: true, license_note: 'MIT licence.', limits: { max_seconds: 600 } }],
};
const CAPS: CapabilitiesResponse = { object: 'capabilities', scopes: ['sound', 'voice'], version: 't', generators: [MUSIC, VOICE] };
const NO_SWAP: CapabilitiesResponse = { ...CAPS, generators: [{ ...MUSIC, job_schema: { type: 'object', properties: {} } }, VOICE] };

function song(id: string, extra: Partial<JobView> = {}): JobView {
  return {
    id, kind: 'music', model: 'music-ace', state: 'succeeded', class: 'interactive', key_id: null, progress: 1, message: null, params: { commercial_use: true }, outputs: [], error: null, created_at: 1, started_at: 1, finished_at: 2,
    op: 'generate', files: [{ name: 'audio.wav', kind: 'wav', bytes: 9600, mime: 'audio/wav' }], metadata: { duration: 30 }, name: null, favorite: false, has_thumb: false, parent_id: null,
    gpu: 0, replica: null, attempts: 1, queue_position: null, waiting_reason: null, status_url: `/v1/jobs/${id}`, events_url: `/v1/jobs/${id}/events`, result_url: `/v1/jobs/${id}/result`, audio_url: `/v1/jobs/${id}/audio`,
    ...extra,
  } as JobView;
}

type Route = (url: URL, init: RequestInit) => Response | Promise<Response>;
let routes: [string, RegExp, Route][] = [];
let calls: { method: string; path: string; body: unknown }[] = [];
const on = (method: string, path: RegExp, fn: Route): void => { routes.push([method, path, fn]); };
const json = (data: unknown, status = 200): Response => new Response(JSON.stringify(data), { status, headers: { 'Content-Type': 'application/json' } });
const done = (job: JobView): Response => new Response(`event: done\ndata: ${JSON.stringify({ type: 'done', job })}\n\n`, { headers: { 'Content-Type': 'text/event-stream' } });

beforeEach(() => {
  routes = [];
  calls = [];
  vi.stubGlobal('fetch', async (input: string | URL, init: RequestInit = {}) => {
    const url = new URL(String(input), 'http://test');
    const method = (init.method ?? 'GET').toUpperCase();
    calls.push({ method, path: url.pathname, body: typeof init.body === 'string' ? JSON.parse(init.body) : undefined });
    for (const [m, re, fn] of routes) if (m === method && re.test(url.pathname)) return fn(url, init);
    return json({ error: { code: 'not_found', message: `no mock for ${method} ${url.pathname}` } }, 404);
  });
  on('GET', /^\/v1\/audio\/voices$/, () => json(LIST));
});
afterEach(() => vi.unstubAllGlobals());

const ctx = (caps: CapabilitiesResponse = CAPS) => ({ caps, signal: new AbortController().signal, pollMs: 1 });
const names = (caps: CapabilitiesResponse): string[] => buildMediaTools(caps).map((t) => t.function.name);
const props = (caps: CapabilitiesResponse, tool: string): Record<string, Record<string, unknown>> =>
  (buildMediaTools(caps).find((t) => t.function.name === tool)?.function.parameters as { properties: Record<string, Record<string, unknown>> }).properties;

describe('voice tools in chat: what is offered', () => {
  it('offers voice_swap and singer_voice only with the voice-swap model, and list_voices with speech', () => {
    expect(names(CAPS)).toEqual(['list_media_capabilities', 'generate_music', 'voice_swap', 'generate_speech', 'list_voices']);
    expect(props(CAPS, 'generate_music')['singer_voice']).toMatchObject({ type: 'string' });
    expect(props(CAPS, 'generate_music')['voice_quality']).toMatchObject({ enum: ['fast', 'high'] });
    expect(names(NO_SWAP)).not.toContain('voice_swap');
    expect(props(NO_SWAP, 'generate_music')['singer_voice']).toBeUndefined();
    expect(isMediaTool('voice_swap') && isMediaTool('list_voices')).toBe(true);
    for (const t of buildMediaTools(CAPS).filter((x) => ['voice_swap', 'list_voices', 'generate_speech'].includes(x.function.name))) expect((t.function.description ?? '').length).toBeLessThan(120);
  });

  it('reads the helpers right', () => {
    expect(canSing(MUSIC)).toBe(true);
    expect(resolveChatVoice(LIST, 'grandad')).toEqual({ id: 'v0000aaaa', name: 'Grandad', type: 'clone' });
    expect(resolveChatVoice(LIST, 'George')).toEqual({ id: 'bm_george', name: 'George', type: 'builtin' });
    expect(resolveChatVoice(null, 'v0000cccc')).toEqual({ id: 'v0000cccc', name: 'v0000cccc', type: 'clone' });
    expect(() => resolveChatVoice(LIST, 'v0000cccc')).toThrow(/no voice v0000cccc/);
    expect(() => resolveChatVoice(LIST, 'Somebody Else')).toThrow(/list_voices/);
    expect(engineProblem({ id: 'v0000aaaa', name: 'Grandad', type: 'clone' }, 'kokoro')).toMatch(/Kokoro cannot/);
    expect(engineProblem({ id: 'af_heart', name: 'Heart', type: 'builtin' }, undefined)).toBeNull();
    expect(singOptions({ voice_similarity: 0.4, voice_pitch: '-3', voice_quality: 'ultra' }, 'voice_')).toEqual({ similarity: 0.4, pitch: -3 });
    expect(singOptions({ pitch: 40 }, '')).toEqual({});
    expect(swapLicense({ commercial_use: false, license: 'Tencent' })).toMatchObject({ engine: 'voice', name: 'Tencent', commercial_use: false });
    const answer = voicesAnswer(LIST, { canSing: true });
    expect(answer['library']).toEqual([expect.objectContaining({ id: 'v0000aaaa', can_sing: true }), expect.not.objectContaining({ can_sing: true })]);
    expect(answer['builtin']).toEqual({ 'English (US)': ['af_heart'], 'English (UK)': ['bm_george'] });
  });
});

describe('voice tools in chat: running them', () => {
  it('list_voices answers with the library and the built-in voices', async () => {
    const out = await runMediaTool({ name: 'list_voices', arguments: '{"show":"library"}' }, ctx());
    expect(out.error).toBeUndefined();
    const body = JSON.parse(out.result) as { library: { id: string }[]; builtin?: unknown };
    expect(body.library.map((v) => v.id)).toEqual(['v0000aaaa', 'b0000bbbb']);
    expect(body.builtin).toBeUndefined();
  });

  it('generate_speech speaks a library voice given by name', async () => {
    on('POST', /^\/v1\/audio\/speech$/, () => new Response(new Uint8Array([0x49, 0x44, 0x33]), { headers: { 'Content-Type': 'audio/mpeg', 'X-MoonPie-Job': 'tts_1' } }));
    const out = await runMediaTool({ name: 'generate_speech', arguments: '{"input":"Happy birthday","voice":"Grandad"}' }, ctx());
    expect(out.error).toBeUndefined();
    expect(calls.find((c) => c.path === '/v1/audio/speech')?.body).toEqual({ input: 'Happy birthday', voice: 'v0000aaaa' });
    // A listed built-in id does not need the listing.
    calls = [];
    await runMediaTool({ name: 'generate_speech', arguments: '{"input":"hi","voice":"af_heart"}' }, ctx());
    expect(calls.map((c) => c.path)).toEqual(['/v1/audio/speech']);
    // Engines that cannot speak the voice are refused before anything is sent.
    const bad = await runMediaTool({ name: 'generate_speech', arguments: '{"input":"x","voice":"Grandad","engine":"kokoro"}' }, ctx());
    expect(bad.error).toMatch(/Kokoro cannot/);
  });

  it('generate_music with singer_voice: the song, then each take sung in the voice', async () => {
    on('POST', /^\/v1\/music$/, () => json({ ...song('mus_1', { state: 'queued' }), ids: ['mus_1'], jobs: [] }, 202));
    on('GET', /^\/v1\/jobs\/mus_1\/events$/, () => done(song('mus_1')));
    on('POST', /^\/v1\/music\/voice$/, () => json({ ...song('mus_2', { state: 'queued' }), ids: ['mus_2'], jobs: [] }, 202));
    on('GET', /^\/v1\/jobs\/mus_2\/events$/, () => done(song('mus_2', { parent_id: 'mus_1' })));
    const out = await runMediaTool({ name: 'generate_music', arguments: JSON.stringify({ prompt: 'folk', lyrics: '[Verse]\nla', singer_voice: 'Grandad', voice_quality: 'fast' }) }, ctx());
    expect(out.error).toBeUndefined();
    expect(calls.find((c) => c.path === '/v1/music')?.body).not.toHaveProperty('singer_voice');
    expect(calls.find((c) => c.path === '/v1/music/voice')?.body).toEqual({ job_id: 'mus_1', voice: 'v0000aaaa', quality: 'fast' });
    expect(out.media).toMatchObject({ kind: 'music', job_ids: ['mus_2', 'mus_1'], settings: { singer_voice: 'v0000aaaa', singer_voice_name: 'Grandad' } });
    expect(JSON.parse(out.result)).toMatchObject({ ok: true, sung_by: { name: 'Grandad', job_ids: ['mus_2'] } });
  });

  it('generate_music refuses a singer that is not a cloned voice before making anything', async () => {
    const out = await runMediaTool({ name: 'generate_music', arguments: JSON.stringify({ prompt: 'folk', lyrics: 'la', singer_voice: 'Narrator mix' }) }, ctx());
    expect(out.error).toMatch(/blend/);
    expect(calls.some((c) => c.path === '/v1/music')).toBe(false);
  });

  it('voice_swap sings a finished song and keeps its licence', async () => {
    on('POST', /^\/v1\/music\/voice$/, () => json({ ...song('mus_3', { state: 'queued' }), ids: ['mus_3'], jobs: [] }, 202));
    on('GET', /^\/v1\/jobs\/mus_3\/events$/, () => done(song('mus_3', { params: { commercial_use: false, license: 'Tencent' } })));
    const out = await runMediaTool({ name: 'voice_swap', arguments: JSON.stringify({ job_id: 'mus_1', voice: 'v0000aaaa', pitch: 'auto' }) }, ctx());
    expect(out.error).toBeUndefined();
    expect(calls.find((c) => c.path === '/v1/music/voice')?.body).toEqual({ job_id: 'mus_1', voice: 'v0000aaaa', pitch: 'auto' });
    expect(out.media).toMatchObject({ kind: 'music', tool: 'voice_swap', license: { engine: 'voice', commercial_use: false } });
    expect((await runMediaTool({ name: 'voice_swap', arguments: '{"job_id":"img_1","voice":"Grandad"}' }, ctx())).error).toMatch(/mus_/);
  });
});
