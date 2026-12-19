import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { CapabilitiesResponse, JobView, MediaProgressData } from '@moonpie/shared';
import { mockCapabilities } from '../../src/api/mock/routes-capabilities';
import { buildMediaTools, fetchCapabilities, filesOfJob, isMediaTool, rangeOf, runMediaTool, usableGenerators } from '../../src/pages/chat/lib/media-tools';
import { DEFAULT_SAMPLING, buildChatRequest } from '../../src/pages/chat/lib/request';
import { mediaAccess, chatFollowUp } from '../../src/pages/chat/ChatMedia';

const ALL = mockCapabilities(['images', '3d', 'sound', 'video', 'voice', 'avatar']);
const names = (caps: CapabilitiesResponse | null): string[] => buildMediaTools(caps).map((t) => t.function.name);
const props = (caps: CapabilitiesResponse, tool: string): Record<string, Record<string, unknown>> =>
  (buildMediaTools(caps).find((t) => t.function.name === tool)?.function.parameters as { properties: Record<string, Record<string, unknown>> }).properties;

function job(id: string, extra: Partial<JobView> = {}): JobView {
  return {
    id, kind: 'image', model: 'flux', state: 'succeeded', class: 'interactive', key_id: null, progress: 1, message: null, params: {}, outputs: [], error: null, created_at: 1, started_at: 1, finished_at: 2,
    op: 'generate', files: [{ name: 'image.png', kind: 'png', bytes: 1000, mime: 'image/png' }], metadata: { width: 1024, height: 768, seed: 7 }, name: null, favorite: false, has_thumb: true, parent_id: null,
    gpu: 0, replica: null, attempts: 1, queue_position: null, waiting_reason: null, status_url: `/v1/jobs/${id}`, events_url: `/v1/jobs/${id}/events`, result_url: `/v1/jobs/${id}/result`, thumb_url: `/v1/images/${id}/thumb`,
    ...extra,
  } as JobView;
}

// ---------------------------------------------------------------- a tiny fetch mock

type Route = (url: URL, init: RequestInit) => Response | Promise<Response>;
let routes: [string, RegExp, Route][] = [];
let calls: { method: string; path: string; body: unknown }[] = [];
const on = (method: string, path: RegExp, fn: Route): void => { routes.push([method, path, fn]); };
const json = (data: unknown, status = 200): Response => new Response(JSON.stringify(data), { status, headers: { 'Content-Type': 'application/json' } });
const sse = (events: { event: string; data: unknown }[]): Response => new Response(events.map((e) => `event: ${e.event}\ndata: ${JSON.stringify(e.data)}\n\n`).join(''), { headers: { 'Content-Type': 'text/event-stream' } });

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
});
afterEach(() => vi.unstubAllGlobals());

const ctx = (caps: CapabilitiesResponse = ALL, onProgress?: (p: MediaProgressData) => void) => ({ caps, signal: new AbortController().signal, pollMs: 1, ...(onProgress ? { onProgress } : {}) });

describe('tools from the capabilities', () => {
  it('offers only installed generators this credential may use', () => {
    expect(names(ALL)).toEqual(['list_media_capabilities', 'generate_image', 'edit_image', 'remove_background', 'image_to_3d', 'generate_sound', 'generate_speech', 'list_voices', 'generate_video', 'add_sound_to_video']);
    expect(names(mockCapabilities(['sound']))).toEqual(['list_media_capabilities', 'generate_sound']);
    expect(names(mockCapabilities(['images'], 'image'))).toEqual(['list_media_capabilities', 'generate_image', 'edit_image']);
    expect(names(mockCapabilities(['llm']))).toEqual([]);
    expect(names(null)).toEqual([]);
    const failed = { ...ALL, generators: ALL.generators.map((g) => (g.kind === 'video' ? { ...g, state: 'failed' as const } : g)) };
    expect(names(failed)).not.toContain('generate_video');
  });

  it('takes enums and ranges from limits, defaults, presets and voices', () => {
    expect(props(ALL, 'generate_image')['width']).toMatchObject({ type: 'integer', minimum: 256, maximum: 1536, default: 1024 });
    expect(props(ALL, 'generate_image')['reference_job_ids']).toMatchObject({ maxItems: 4 });
    expect(props(ALL, 'image_to_3d')['preset']).toMatchObject({ enum: ['Fast', 'Standard', 'High'], default: 'Standard' });
    expect(props(ALL, 'generate_sound')['seconds']).toMatchObject({ minimum: 0.5, maximum: 47, default: 5 });
    expect(props(ALL, 'generate_sound')['engine']).toMatchObject({ enum: ['moss', 'sa3'], default: 'moss' });
    expect(props(ALL, 'generate_speech')['voice']).toMatchObject({ type: 'string', default: 'af_heart', description: expect.stringMatching(/af_heart.*list_voices/) });
    expect(props(ALL, 'generate_video')['resolution']).toMatchObject({ enum: ['480p', '720p'] });
    for (const t of buildMediaTools(ALL)) expect((t.function.description ?? '').length).toBeLessThan(120);
  });

  it('reads ranges in several spellings', () => {
    expect(rangeOf({ a: [1, 2] }, 'a')).toEqual([1, 2]);
    expect(rangeOf({ a: { min: 3 } }, 'a')).toEqual([3, undefined]);
    expect(rangeOf({ b: 9 }, 'a', 'b')).toEqual([undefined, 9]);
    expect(rangeOf({}, 'a')).toBeNull();
  });

  it('access: off when nothing is usable, with the reason', () => {
    expect(mediaAccess(ALL, false)).toMatchObject({ available: true, reason: null, kinds: ['image', 'cutout', '3d', 'sound', 'video', 'voice'] });
    expect(mediaAccess(mockCapabilities(['llm']), false)).toMatchObject({ available: false, reason: expect.stringContaining('No media generator') });
    expect(mediaAccess(null, true).available).toBe(false);
    expect(usableGenerators(mockCapabilities(['images'])).map((g) => g.kind)).toEqual(['image', 'cutout']);
    expect(isMediaTool('generate_video')).toBe(true);
    expect(isMediaTool('web_search')).toBe(false);
  });

  it('the request offers web and media tools together and replays past calls', () => {
    const tools = buildMediaTools(mockCapabilities(['sound']));
    const req = buildChatRequest({ model: 'm', vision: false, sampling: DEFAULT_SAMPLING, messages: [{ id: 'u', role: 'user', content: 'hi', createdAt: 1 }], extraTools: tools });
    expect(req.tools?.map((t) => t.function.name)).toEqual(['list_media_capabilities', 'generate_sound']);
    expect(req.tool_choice).toBe('auto');
    const both = buildChatRequest({ model: 'm', vision: false, sampling: DEFAULT_SAMPLING, messages: [], tools: true, extraTools: tools });
    expect(both.tools?.map((t) => t.function.name)).toEqual(['web_search', 'web_fetch', 'list_media_capabilities', 'generate_sound']);
  });

  it('fetches /v1/capabilities', async () => {
    on('GET', /^\/v1\/capabilities$/, () => json(ALL));
    // The six media generators of the mock plus OpenJev (`decisions`), which has no media tool.
    expect((await fetchCapabilities()).generators).toHaveLength(7);
  });
});

describe('running a media call', () => {
  it('generate_image: creates the job, follows its events, answers with job ids and shows the files', async () => {
    on('POST', /^\/v1\/images\/generations$/, () => json({ ...job('img_1', { state: 'queued' }), ids: ['img_1', 'img_2'], jobs: [] }, 202));
    on('GET', /^\/v1\/jobs\/img_[12]\/events$/, (url) => {
      const id = url.pathname.split('/')[3] as string;
      return sse([{ event: 'state', data: { type: 'state', state: 'running', time: 1 } }, { event: 'progress', data: { type: 'progress', progress: 0.5, message: 'Step 2 of 4', time: 2 } }, { event: 'done', data: { type: 'done', job: job(id) } }]);
    });
    const seen: MediaProgressData[] = [];
    const out = await runMediaTool({ name: 'generate_image', arguments: JSON.stringify({ prompt: 'a moon pie', width: 1000, variations: 2 }) }, ctx(ALL, (p) => seen.push(p)));
    expect(out.error).toBeUndefined();
    expect(calls.find((c) => c.path === '/v1/images/generations')?.body).toEqual({ prompt: 'a moon pie', width: 1008, variations: 2 });
    expect(JSON.parse(out.result)).toMatchObject({ ok: true, kind: 'image', results: [{ job_id: 'img_1', width: 1024, height: 768, seed: 7 }, { job_id: 'img_2' }] });
    expect(out.media).toMatchObject({ kind: 'image', tool: 'generate_image', prompt: 'a moon pie', job_ids: ['img_1', 'img_2'] });
    expect(out.media?.files.filter((f) => f.role === 'main').map((f) => f.abs_path)).toEqual(['/v1/jobs/img_1/result', '/v1/jobs/img_2/result']);
    expect(out.media?.files.find((f) => f.role === 'thumb')?.abs_path).toBe('/v1/images/img_1/thumb');
    expect(seen[0]).toMatchObject({ stage: 'submitting' });
    expect(seen).toContainEqual(expect.objectContaining({ stage: 'running', progress: 0.5, message: 'Step 2 of 4', job_id: 'img_1', index: 0, count: 2 }));
    expect(seen.at(-1)).toMatchObject({ stage: 'done' });
  });

  it('falls back to polling when the event stream fails, and reports a cancel', async () => {
    on('POST', /^\/v1\/sounds$/, () => json({ ...job('snd_1', { kind: 'sound', state: 'queued' }), ids: ['snd_1'], jobs: [] }, 202));
    on('GET', /^\/v1\/jobs\/snd_1\/events$/, () => json({ error: { code: 'oops', message: 'no stream' } }, 500));
    let polls = 0;
    on('GET', /^\/v1\/jobs\/snd_1$/, () => json(job('snd_1', { kind: 'sound', state: ++polls < 3 ? 'queued' : 'cancelled', queue_position: 2 })));
    const seen: MediaProgressData[] = [];
    const out = await runMediaTool({ name: 'generate_sound', arguments: '{"prompt":"rain on a tin roof","seconds":99}' }, ctx(ALL, (p) => seen.push(p)));
    expect(calls.find((c) => c.path === '/v1/sounds')?.body).toEqual({ prompt: 'rain on a tin roof', seconds: 30 });
    expect(seen).toContainEqual(expect.objectContaining({ stage: 'queued', queue_position: 2 }));
    expect(out.error).toBe('The user cancelled it.');
    expect(out.media).toBeUndefined();
  });

  it('generate_sound: the length is capped by the chosen engine (Stable Audio 3 to 47 s)', async () => {
    on('POST', /^\/v1\/sounds$/, () => json({ ...job('snd_2', { kind: 'sound', state: 'queued' }), ids: ['snd_2'], jobs: [] }, 202));
    on('GET', /^\/v1\/jobs\/snd_2\/events$/, () => sse([{ event: 'done', data: { type: 'done', job: job('snd_2', { kind: 'sound' }) } }]));
    await runMediaTool({ name: 'generate_sound', arguments: '{"prompt":"long thunder roll","seconds":99,"engine":"sa3"}' }, ctx(ALL));
    expect(calls.find((c) => c.path === '/v1/sounds')?.body).toEqual({ prompt: 'long thunder roll', seconds: 47, engine: 'sa3' });
    expect(String(props(ALL, 'generate_sound')['engine']?.['description'])).toContain('up to 47 s');
  });

  it('image_to_3d: preset to resolution, the source picture as poster', async () => {
    on('POST', /^\/v1\/images\/img_9\/to-3d$/, () => json({ job_id: 'a3d_1', cutout_id: null, studio_url: null }, 202));
    on('GET', /^\/v1\/jobs\/a3d_1\/events$/, () => sse([{ event: 'done', data: { type: 'done', job: job('a3d_1', { kind: '3d', has_thumb: false, glb_url: '/v1/jobs/a3d_1/glb' }) } }]));
    const out = await runMediaTool({ name: 'image_to_3d', arguments: '{"image_job_id":"img_9","preset":"High"}' }, ctx());
    expect(calls.find((c) => c.path.endsWith('/to-3d'))?.body).toEqual({ resolution: '1536' });
    expect(out.media?.files.map((f) => [f.role, f.abs_path])).toEqual([['glb', '/v1/jobs/a3d_1/glb'], ['poster', '/v1/jobs/img_9/result']]);
  });

  it('upscale_image: offered with the upscaler, posts /v1/images/upscale with the scale', async () => {
    const image = ALL.generators.find((g) => g.kind === 'image')!;
    const withUp: CapabilitiesResponse = { ...ALL, generators: [...ALL.generators, { ...image, kind: 'upscale', title: 'Upscaler (Real-ESRGAN)', model: 'image-upscale', limits: { scale: [1, 8], max_side: 8192, max_source_side: 4096 } }] };
    expect(names(ALL)).not.toContain('upscale_image');
    expect(names(withUp)).toContain('upscale_image');
    expect(props(withUp, 'upscale_image')['scale']).toMatchObject({ enum: [2, 4, 8] });
    on('POST', /^\/v1\/images\/upscale$/, () => json(job('img_up', { state: 'queued', model: 'image-upscale' }), 202));
    on('GET', /^\/v1\/jobs\/img_up\/events$/, () => sse([{ event: 'done', data: { type: 'done', job: job('img_up', { model: 'image-upscale' }) } }]));
    const out = await runMediaTool({ name: 'upscale_image', arguments: '{"image_job_id":"img_9","scale":8}' }, ctx(withUp));
    expect(calls.find((c) => c.path === '/v1/images/upscale')?.body).toEqual({ image_id: 'img_9', scale: 8 });
    expect(out.media?.tool).toBe('upscale_image');
    expect(out.media?.kind).toBe('image');
  });

  it('image_to_3d: the engine can be chosen; a preset resolution the engine lacks is dropped', async () => {
    expect(props(ALL, 'image_to_3d')['engine']).toMatchObject({ enum: ['trellis2', 'pixal3d'] });
    on('POST', /^\/v1\/images\/img_9\/to-3d$/, () => json({ job_id: 'a3d_2', cutout_id: null, studio_url: null }, 202));
    on('GET', /^\/v1\/jobs\/a3d_2\/events$/, () => sse([{ event: 'done', data: { type: 'done', job: job('a3d_2', { kind: '3d', has_thumb: false, glb_url: '/v1/jobs/a3d_2/glb' }) } }]));
    await runMediaTool({ name: 'image_to_3d', arguments: '{"image_job_id":"img_9","preset":"High","engine":"pixal3d"}' }, ctx());
    expect(calls.find((c) => c.path.endsWith('/to-3d'))?.body).toEqual({ engine: 'pixal3d' });
    calls.length = 0;
    await runMediaTool({ name: 'image_to_3d', arguments: '{"image_job_id":"img_9","engine":"made-up"}' }, ctx());
    expect(calls.find((c) => c.path.endsWith('/to-3d'))?.body).toEqual({});
  });

  it('refuses what is not offered and bad arguments, without throwing', async () => {
    expect((await runMediaTool({ name: 'generate_video', arguments: '{"prompt":"x y"}' }, ctx(mockCapabilities(['images'])))).error).toContain('not available');
    expect((await runMediaTool({ name: 'generate_image', arguments: '{' }, ctx())).error).toContain('not valid JSON');
    expect((await runMediaTool({ name: 'edit_image', arguments: '{"prompt":"x"}' }, ctx())).error).toContain('image_job_id');
    on('POST', /^\/v1\/images\/generations$/, () => json({ error: { code: 'rate_limited', message: 'the image queue is full' } }, 429));
    expect((await runMediaTool({ name: 'generate_image', arguments: '{"prompt":"x"}' }, ctx())).error).toBe('the image queue is full');
  });

  it('list_media_capabilities answers from the capabilities', async () => {
    const out = JSON.parse((await runMediaTool({ name: 'list_media_capabilities', arguments: '' }, ctx(mockCapabilities(['sound'])))).result) as { generators: { kind: string }[] };
    expect(out.generators.map((g) => g.kind)).toEqual(['sound']);
  });

  it('files of a video job carry the poster; chips name the job', () => {
    const files = filesOfJob('video', job('vid_1', { kind: 'video', metadata: { width: 832, height: 480, duration: 5 } }));
    expect(files.map((f) => f.role)).toEqual(['main', 'poster']);
    expect(files[0]).toMatchObject({ width: 832, height: 480, duration: 5, job_id: 'vid_1' });
    const meta = { kind: 'image' as const, tool: 'generate_image' as const, settings: {}, job_ids: ['img_1'], files: filesOfJob('image', job('img_1')) };
    expect(chatFollowUp('make_3d', meta, meta.files[0])).toBe('Turn the image with job_id img_1 into a 3D model.');
  });
});

describe('generate_music in chat', () => {
  const SONGS: CapabilitiesResponse = {
    object: 'capabilities', scopes: ['sound'], version: 't',
    generators: [{
      kind: 'music', title: 'ACE-Step 1.5 XL', scope: 'sound', allowed: true, model: 'music-ace', state: 'ready', wait_s: 0, detail: 'ready', gpus: 1, run_s: 120,
      job_schema: {}, defaults: { engine: 'ace' }, limits: { seconds: [10, 600] },
      engines: [
        { id: 'ace', label: 'ACE-Step 1.5 XL', model: 'music-ace', state: 'ready', wait_s: 0, licence: 'MIT', commercial_use: true, license_note: 'MIT licence. Songs you make may be used commercially.', limits: { max_seconds: 600 } },
        { id: 'levo', label: 'LeVo 2', model: 'music-levo', state: 'cold', wait_s: 120, licence: 'Tencent', commercial_use: false, license_note: 'Personal, research and education use only.', limits: { max_seconds: 270, lyrics_required: true } },
      ],
    }],
  };
  const song = (id: string): JobView => job(id, { kind: 'music', files: [{ name: 'audio.wav', kind: 'wav', bytes: 9600, mime: 'audio/wav' }], metadata: { duration: 61, seed: 3 }, audio_url: `/v1/jobs/${id}/audio` } as Partial<JobView>);

  it('is offered with the engines and defaults to ace', () => {
    expect(names(SONGS)).toEqual(['list_media_capabilities', 'generate_music']);
    expect(props(SONGS, 'generate_music')['engine']).toMatchObject({ enum: ['ace', 'levo'], default: 'ace' });
  });

  it('posts /v1/music, shows the song and tells the model the licence', async () => {
    on('POST', /^\/v1\/music$/, () => json({ ...song('mus_1'), state: 'queued', ids: ['mus_1'], jobs: [] }, 202));
    on('GET', /^\/v1\/jobs\/mus_1\/events$/, () => sse([{ event: 'done', data: { type: 'done', job: song('mus_1') } }]));
    const out = await runMediaTool({ name: 'generate_music', arguments: JSON.stringify({ engine: 'levo', prompt: 'ballad', lyrics: '[Verse]\nla' }) }, ctx(SONGS));
    expect(out.error).toBeUndefined();
    expect(calls.find((c) => c.path === '/v1/music')?.body).toEqual({ engine: 'levo', prompt: 'ballad', lyrics: '[Verse]\nla', vocal: 'auto', variations: 1 });
    expect(out.media).toMatchObject({ kind: 'music', tool: 'generate_music', license: { engine: 'levo', commercial_use: false } });
    expect(out.media?.files[0]).toMatchObject({ abs_path: '/v1/jobs/mus_1/audio', mime: 'audio/wav', duration: 61 });
    expect(JSON.parse(out.result)).toMatchObject({ ok: true, kind: 'music', license: { commercial_use: false, tell_the_user: expect.stringMatching(/NOT for commercial use/) } });
  });

  it('refuses LeVo without lyrics', async () => {
    expect((await runMediaTool({ name: 'generate_music', arguments: '{"engine":"levo","prompt":"ballad"}' }, ctx(SONGS))).error).toContain('needs "lyrics"');
    expect(calls).toEqual([]);
  });
});
