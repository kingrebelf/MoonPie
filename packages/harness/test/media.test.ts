import http from 'node:http';
import nodePath from 'node:path';
import nodeFs from 'node:fs/promises';
import type { AddressInfo } from 'node:net';
import { deflateSync } from 'node:zlib';
import { afterEach, beforeEach, describe, expect, expectTypeOf, it } from 'vitest';
import type * as Shared from '@moonpie/shared';
import { Agent } from '../src/agent/agent.js';
import { LocalEnvironment } from '../src/env/local.js';
import type { HarnessEvent } from '../src/events.js';
import { toolParameters } from '../src/tools/args.js';
import {
  createMediaTools,
  HttpMediaProvider,
  imageSize,
  loadMediaTools,
  pngInfo,
  type CapabilitiesResponse,
  type CapabilityEntry,
  type MediaBytes,
  type MediaJob,
  type MediaJobKind,
  type MediaProgressData,
  type MediaProvider,
  type MediaResultMeta,
} from '../src/tools/media/index.js';
import { FakeLlmServer, toolResults } from './helpers/fake-llm.js';
import { exists, tmpDir } from './helpers/tmp.js';

/* ------------------------------------------------------------- fixtures */

function crc32(buf: Buffer): number {
  let c = ~0;
  for (const b of buf) {
    c ^= b;
    for (let k = 0; k < 8; k++) c = (c >>> 1) ^ (0xedb88320 & -(c & 1));
  }
  return ~c >>> 0;
}
function chunk(type: string, data: Buffer): Buffer {
  const len = Buffer.alloc(4);
  len.writeUInt32BE(data.length);
  const td = Buffer.concat([Buffer.from(type), data]);
  const crc = Buffer.alloc(4);
  crc.writeUInt32BE(crc32(td));
  return Buffer.concat([len, td, crc]);
}
/** A real w x h PNG, RGB or RGBA. */
function png(w: number, h: number, alpha: boolean): Uint8Array {
  const ihdr = Buffer.alloc(13);
  ihdr.writeUInt32BE(w, 0);
  ihdr.writeUInt32BE(h, 4);
  ihdr[8] = 8;
  ihdr[9] = alpha ? 6 : 2;
  const bpp = alpha ? 4 : 3;
  const raw = Buffer.alloc((w * bpp + 1) * h, 0x80);
  for (let y = 0; y < h; y++) raw[y * (w * bpp + 1)] = 0;
  return new Uint8Array(Buffer.concat([Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]), chunk('IHDR', ihdr), chunk('IDAT', deflateSync(raw)), chunk('IEND', Buffer.alloc(0))]));
}

function entry(kind: CapabilityEntry['kind'], extra: Partial<CapabilityEntry> = {}): CapabilityEntry {
  return { kind, title: kind, scope: kind, allowed: true, model: kind, state: 'ready', wait_s: 0, detail: 'ready', gpus: 1, run_s: 10, job_schema: {}, defaults: {}, limits: {}, ...extra };
}

function caps(entries: CapabilityEntry[]): CapabilitiesResponse {
  return { object: 'capabilities', scopes: [], generators: entries, version: 'test' };
}

const ALL = caps([
  entry('image', { limits: { max_references: 4, variations: [1, 4], steps: [1, 12] } }),
  entry('cutout'),
  entry('3d', { limits: { export_formats: ['glb', 'obj', 'stl'] }, engines: [{ id: 'trellis2', label: 'TRELLIS.2', model: '3d', state: 'ready', wait_s: 0 }, { id: 'pixal3d', label: 'Pixal3D', model: '3d', state: 'ready', wait_s: 0 }] }),
  entry('sound', { limits: { seconds: [0.5, 30], formats: ['wav', 'mp3'] }, engines: [{ id: 'moss', label: 'MOSS', model: 'sound', state: 'ready', wait_s: 0 }] }),
  entry('voice', { voices: ['af_heart', 'am_echo'], limits: { formats: ['mp3', 'wav'] } }),
  entry('video', { state: 'cold', wait_s: 240, gpus: 2, run_s: 240, detail: 'loads on first use on 2 GPUs, ~4 min', limits: { seconds: [1, 5], resolutions: ['480p', '720p'] } }),
]);

/** In-memory generator server. Jobs finish after `steps` polls unless `hold` keeps them running. */
class FakeProvider implements MediaProvider {
  jobs = new Map<string, MediaJob & { polls: number; kindName: MediaJobKind; body: Record<string, unknown> }>();
  created: { kind: MediaJobKind; body: Record<string, unknown> }[] = [];
  cancelled: string[] = [];
  hold = false;
  speechCalls: Record<string, unknown>[] = [];
  private n = 0;
  constructor(public caps: CapabilitiesResponse | null = ALL) {}
  async capabilities(): Promise<CapabilitiesResponse | null> {
    return this.caps;
  }
  async create(kind: MediaJobKind, body: Record<string, unknown>): Promise<MediaJob[]> {
    this.created.push({ kind, body });
    const count = typeof body.variations === 'number' ? body.variations : 1;
    const prefix = { image: 'img', cutout: 'img', upscale: 'img', '3d': 'a3d', sound: 'snd', music: 'mus', video: 'vid', render: 'rnd' }[kind];
    const out: MediaJob[] = [];
    for (let i = 0; i < count; i++) {
      const id = `${prefix}_${String(++this.n).padStart(20, '0')}`;
      const job = { id, kind, state: 'queued' as const, queue_position: 2, polls: 0, kindName: kind, body };
      this.jobs.set(id, job);
      out.push({ id, kind, state: 'queued' });
    }
    return out;
  }
  async job(id: string): Promise<MediaJob> {
    const job = this.jobs.get(id)!;
    job.polls += 1;
    if (job.state !== 'cancelled' && !this.hold) {
      if (job.polls === 2) Object.assign(job, { state: 'loading', queue_position: 1 });
      if (job.polls === 3) Object.assign(job, { state: 'running', progress: 0.5, message: 'Sampling' });
      if (job.polls >= 4) Object.assign(job, { state: 'succeeded', progress: 1, metadata: { seed: 42, duration: 1.5 } });
    }
    return { ...job };
  }
  async cancel(id: string): Promise<void> {
    this.cancelled.push(id);
    const job = this.jobs.get(id);
    if (job) job.state = 'cancelled';
  }
  async file(id: string, which: unknown): Promise<MediaBytes> {
    const job = this.jobs.get(id)!;
    if (job.kindName === 'image') return { bytes: png(64, 64, false), mime: 'image/png' };
    if (job.kindName === 'cutout') return { bytes: png(64, 64, true), mime: 'image/png' };
    if (job.kindName === 'upscale') return { bytes: png(256, 256, false), mime: 'image/png' };
    if (job.kindName === 'video') return which === 'poster' ? { bytes: new Uint8Array([0xff, 0xd8, 1]), mime: 'image/jpeg' } : { bytes: new Uint8Array([0, 0, 0, 0x18, 0x66, 0x74, 0x79, 0x70]), mime: 'video/mp4' };
    return { bytes: new Uint8Array(Buffer.from('RIFF0000WAVE')), mime: 'audio/wav' };
  }
  async export3d(_id: string, format: string): Promise<MediaBytes> {
    return { bytes: new Uint8Array(Buffer.from(format === 'glb' ? 'glTF0000' : `${format} data`)), mime: format === 'glb' ? 'model/gltf-binary' : 'application/octet-stream' };
  }
  async speech(body: Record<string, unknown>): Promise<MediaBytes> {
    this.speechCalls.push(body);
    return { bytes: new Uint8Array([0x49, 0x44, 0x33]), mime: 'audio/mpeg' };
  }
}

const names = (c: CapabilitiesResponse): string[] => createMediaTools({ provider: new FakeProvider(c), capabilities: c, pollMs: 1 }).map((t) => t.name);

/* ---------------------------------------------------------------- tests */

describe('media tools: contract', () => {
  it('keeps the harness copy of the contract in step with @moonpie/shared', () => {
    expectTypeOf<CapabilitiesResponse>().toEqualTypeOf<Shared.CapabilitiesResponse>();
    expectTypeOf<MediaResultMeta>().toEqualTypeOf<Shared.MediaResultMeta>();
    expectTypeOf<MediaProgressData>().toEqualTypeOf<Shared.MediaProgressData>();
  });
});

describe('media tools: capability-driven exposure', () => {
  it('offers a tool per installed and allowed generator', () => {
    expect(names(ALL)).toEqual(['list_media_capabilities', 'generate_image', 'edit_image', 'remove_background', 'image_to_3d', 'generate_sound', 'generate_speech', 'generate_video']);
  });

  it('leaves out what is not installed, not allowed or failed', () => {
    const c = caps([entry('image'), entry('cutout', { allowed: false }), entry('3d', { state: 'failed' }), entry('sound')]);
    expect(names(c)).toEqual(['list_media_capabilities', 'generate_image', 'edit_image', 'generate_sound']);
  });

  it('loadMediaTools gives nothing without capabilities or usable generators', async () => {
    expect(await loadMediaTools(new FakeProvider(null))).toEqual({ tools: [], capabilities: null });
    const onlyForbidden = caps([entry('image', { allowed: false })]);
    expect((await loadMediaTools(new FakeProvider(onlyForbidden))).tools).toEqual([]);
    expect((await loadMediaTools(new FakeProvider(ALL))).tools).toHaveLength(8);
  });
});

describe('media tools: schema derivation', () => {
  const tools = createMediaTools({ provider: new FakeProvider(), capabilities: ALL });
  const params = (name: string): any => toolParameters(tools.find((t) => t.name === name)!);

  it('takes ranges and choices from the capabilities', () => {
    const sound = params('generate_sound');
    expect(sound.properties.seconds).toMatchObject({ minimum: 0.5, maximum: 30 });
    expect(sound.properties.format.enum).toEqual(['wav', 'mp3']);
    // One engine: no engine argument to choose.
    expect(sound.properties.engine).toBeUndefined();
    const threeD = params('image_to_3d');
    expect(threeD.properties.engine.enum).toEqual(['trellis2', 'pixal3d']);
    expect(threeD.properties.formats.items.enum).toEqual(['obj', 'stl']);
    expect(params('generate_video').properties.resolution.enum).toEqual(['480p', '720p']);
    expect(params('generate_image').properties.references.maxItems).toBe(4);
    expect(params('generate_image').required).toEqual(['prompt']);
  });

  it('describes slow models and summarises calls with a time estimate', () => {
    const video = tools.find((t) => t.name === 'generate_video')!;
    expect(video.description).toMatch(/cold: loads on first use/);
    expect(video.summarize({ prompt: 'a moon pie rolling down a hill at sunset', seconds: 5, resolution: '480p' }, { cwd: '/' })).toBe("Generate a 5 s 480p video: 'a moon pie rolling down a hill at sunset' (~8 min on 2 GPUs, model loads first)");
  });

  it('sizes images by aspect and size class in multiples of 16', () => {
    expect(imageSize('1:1', 'medium')).toEqual({ width: 1024, height: 1024 });
    expect(imageSize('16:9', 'large')).toEqual({ width: 1536, height: 864 });
    expect(imageSize('9:16', 'small')).toEqual({ width: 432, height: 768 });
    expect(pngInfo(png(40, 30, true))).toEqual({ width: 40, height: 30, alpha: true });
  });
});

describe('media tools: generate_music', () => {
  const engine = (id: string, extra: Record<string, unknown> = {}) => ({ id, label: id === 'ace' ? 'ACE-Step 1.5 XL' : 'LeVo 2', model: `music-${id}`, state: 'ready' as const, wait_s: 0, ...extra });
  const SONGS = caps([
    entry('music', {
      scope: 'sound',
      limits: { seconds: [10, 600], formats: ['wav', 'mp3'] },
      engines: [
        engine('ace', { licence: 'MIT', commercial_use: true, license_note: 'MIT licence. Songs you make may be used commercially.', limits: { max_seconds: 600 } }),
        engine('levo', { licence: 'Tencent', commercial_use: false, license_note: 'Personal, research and education use only.', limits: { max_seconds: 270, lyrics_required: true } }),
      ],
    }),
  ]);
  const ctxFor = async () => {
    const dir = await tmpDir('mp-music-');
    const env = new LocalEnvironment({ cwd: dir });
    envs.push(env);
    return { dir, ctx: { env, cwd: dir, signal: new AbortController().signal, toolCallId: 't', agentId: 'a', progress: () => undefined, maxOutputChars: 20000, services: { todos: { get: () => [], set: () => undefined } }, state: new Map() } as any };
  };

  it('is offered for a music generator, with the engines, their licences and limits in the schema', () => {
    expect(names(SONGS)).toEqual(['list_media_capabilities', 'generate_music']);
    const tool = createMediaTools({ provider: new FakeProvider(SONGS), capabilities: SONGS })[1]!;
    const p: any = toolParameters(tool);
    expect(p.properties.engine.enum).toEqual(['ace', 'levo']);
    expect(p.properties.seconds).toMatchObject({ minimum: 10, maximum: 600 });
    expect(p.properties.format.enum).toEqual(['wav', 'mp3']);
    expect(tool.description).toMatch(/levo: LeVo 2, up to 270 s, NON-COMMERCIAL/);
    expect(tool.summarize({ prompt: 'synth-pop' }, { cwd: '/' })).toBe("Generate a song with ace: 'synth-pop' (~10 s)");
  });

  it('defaults to ace, saves the song and states the licence; LeVo results say non-commercial', async () => {
    const provider = new FakeProvider(SONGS);
    const tool = createMediaTools({ provider, capabilities: SONGS, pollMs: 1 })[1]!;
    const { dir, ctx } = await ctxFor();
    const ace = await tool.execute(tool.schema!.parse({ prompt: 'synth-pop', lyrics: '[Verse]\nhi', name: 'Hi' }), ctx);
    expect(ace.isError, ace.content).toBeFalsy();
    expect(provider.created[0]).toMatchObject({ kind: 'music', body: { engine: 'ace', prompt: 'synth-pop', lyrics: '[Verse]\nhi', variations: 1, vocal: 'auto' } });
    const meta = (ace.meta as any).media as MediaResultMeta;
    expect(meta).toMatchObject({ kind: 'music', tool: 'generate_music', license: { engine: 'ace', commercial_use: true } });
    expect(meta.files[0]!.path).toBe('media/music/hi.wav');
    expect(await exists(nodePath.join(dir, 'media/music/hi.wav'))).toBe(true);
    expect(ace.content).toMatch(/may be used commercially/);
    const levo = await tool.execute(tool.schema!.parse({ engine: 'levo', prompt: 'ballad', lyrics: '[Verse]\nla' }), ctx);
    expect(((levo.meta as any).media as MediaResultMeta).license).toMatchObject({ engine: 'levo', commercial_use: false });
    expect(levo.content).toMatch(/NOT for commercial use\. Personal, research and education use only\. Tell the user this\./);
  });

  it('passes the singer choices on, but not for an instrumental or when left on auto', async () => {
    const provider = new FakeProvider(SONGS);
    const tool = createMediaTools({ provider, capabilities: SONGS, pollMs: 1 })[1]!;
    const { ctx } = await ctxFor();
    await tool.execute(tool.schema!.parse({ prompt: 'soul', lyrics: '[Verse]\nla', voice_range: 'alto', voice_tone: ['husky'], delivery: 'soft', harmony: 'auto' }), ctx);
    expect(provider.created[0]!.body).toMatchObject({ voice_range: 'alto', voice_tone: ['husky'], delivery: 'soft' });
    expect(provider.created[0]!.body).not.toHaveProperty('harmony');
    await tool.execute(tool.schema!.parse({ prompt: 'lo-fi', instrumental: true, voice_range: 'bass' }), ctx);
    expect(provider.created[1]!.body).not.toHaveProperty('voice_range');
    expect(() => tool.schema!.parse({ prompt: 'x', voice_tone: ['warm', 'bright', 'airy', 'deep'] })).toThrow();
  });

  it('refuses LeVo without lyrics and lengths past the engine before creating a job', async () => {
    const provider = new FakeProvider(SONGS);
    const tool = createMediaTools({ provider, capabilities: SONGS, pollMs: 1 })[1]!;
    const { ctx } = await ctxFor();
    expect(await tool.execute(tool.schema!.parse({ engine: 'levo', prompt: 'ballad' }), ctx)).toMatchObject({ isError: true });
    expect(await tool.execute(tool.schema!.parse({ engine: 'levo', prompt: 'x', lyrics: 'la la', seconds: 300 }), ctx)).toMatchObject({ isError: true });
    expect(provider.created).toEqual([]);
  });

  it('falls back to the known licence terms when a server sends none', async () => {
    const bare = caps([entry('music', { engines: [engine('levo', { limits: { max_seconds: 270 } })] })]);
    const tool = createMediaTools({ provider: new FakeProvider(bare), capabilities: bare, pollMs: 1 })[1]!;
    const { ctx } = await ctxFor();
    const r = await tool.execute(tool.schema!.parse({ prompt: 'ballad', lyrics: '[Verse]\nla' }), ctx);
    expect(((r.meta as any).media as MediaResultMeta).license).toMatchObject({ engine: 'levo', commercial_use: false, note: expect.stringMatching(/Personal, research and education/) });
  });
});

describe('media tools: upscale_image', () => {
  const UP = caps([entry('upscale', { title: 'Upscaler (Real-ESRGAN)', scope: 'images', limits: { scale: [1, 8], max_side: 8192, max_source_side: 4096 } })]);
  const ctxFor = async () => {
    const dir = await tmpDir('mp-upscale-');
    const env = new LocalEnvironment({ cwd: dir });
    envs.push(env);
    return { dir, ctx: { env, cwd: dir, signal: new AbortController().signal, toolCallId: 't', agentId: 'a', progress: () => undefined, maxOutputChars: 20000, services: { todos: { get: () => [], set: () => undefined } }, state: new Map() } as any };
  };
  const tool = (provider: FakeProvider) => createMediaTools({ provider, capabilities: UP, pollMs: 1 }).find((t) => t.name === 'upscale_image')!;

  it('is offered when the server has the upscaler, and only then', () => {
    expect(names(UP)).toEqual(['list_media_capabilities', 'upscale_image']);
    expect(names(ALL)).not.toContain('upscale_image');
    const p: any = toolParameters(tool(new FakeProvider(UP)));
    expect(p.properties.scale.anyOf ?? p.properties.scale.enum).toBeDefined();
    expect(tool(new FakeProvider(UP)).description).toMatch(/8192 px.*4096 px/);
  });

  it('uploads a workspace picture, defaults to 4x and saves under media/image/', async () => {
    const provider = new FakeProvider(UP);
    const t = tool(provider);
    const { dir, ctx } = await ctxFor();
    await nodeFs.mkdir(nodePath.join(dir, 'textures'), { recursive: true });
    await nodeFs.writeFile(nodePath.join(dir, 'textures/wall.png'), png(64, 64, false));
    const r = await t.execute(t.schema!.parse({ image: 'textures/wall.png' }), ctx);
    expect(r.isError, r.content).toBeFalsy();
    expect(provider.created[0]!.kind).toBe('upscale');
    expect(provider.created[0]!.body).toMatchObject({ scale: 4, image: expect.stringMatching(/^data:image\/png;base64,/) });
    const meta = (r.meta as any).media as MediaResultMeta;
    expect(meta).toMatchObject({ kind: 'image', tool: 'upscale_image', settings: { scale: 4 } });
    expect(meta.files[0]).toMatchObject({ path: 'media/image/wall-4x.png', width: 256, height: 256 });
    expect(r.content).toMatch(/256 × 256/);
  });

  it('sends a job id as image_id and writes to an output path', async () => {
    const provider = new FakeProvider(UP);
    const t = tool(provider);
    const { dir, ctx } = await ctxFor();
    const r = await t.execute(t.schema!.parse({ image: 'img_00000000000000000042', scale: 8, output: 'out/8k/wall.png' }), ctx);
    expect(r.isError, r.content).toBeFalsy();
    expect(provider.created[0]!.body).toEqual({ scale: 8, image_id: 'img_00000000000000000042' });
    expect(await exists(nodePath.join(dir, 'out/8k/wall.png'))).toBe(true);
    expect(() => t.schema!.parse({ image: 'x.png', scale: 3 })).toThrow();
  });
});

/* ------------------------------------------------------- agent integration */

let llm: FakeLlmServer;
const envs: LocalEnvironment[] = [];
beforeEach(async () => {
  llm = await new FakeLlmServer().start();
});
afterEach(async () => {
  await llm.close();
  for (const e of envs.splice(0)) await e.dispose();
});

async function rig(provider: FakeProvider, mode: 'bypass' | 'auto' | 'ask' = 'auto', onPermission?: ConstructorParameters<typeof Agent>[0]['onPermissionRequest']) {
  const dir = await tmpDir('mp-media-');
  const env = new LocalEnvironment({ cwd: dir });
  envs.push(env);
  const events: HarnessEvent[] = [];
  const agent = new Agent({
    llm: { baseUrl: llm.url, model: 'fake', retry: { maxRetries: 1, baseDelayMs: 5 } },
    env,
    permissionMode: mode,
    memory: false,
    skills: false,
    contextWindow: 64_000,
    extraTools: createMediaTools({ provider, capabilities: provider.caps ?? ALL, pollMs: 1 }),
    onPermissionRequest: onPermission,
  });
  agent.on((e) => events.push(e));
  return { agent, dir, events };
}

describe('media tools: in an agent', () => {
  it('chains image -> cut-out -> 3D -> sound into workspace files with progress and result cards', async () => {
    const provider = new FakeProvider();
    const r = await rig(provider);
    llm.enqueue(
      { toolCalls: [{ name: 'generate_image', arguments: { prompt: 'a moon pie, one object, centred, plain background', name: 'moon pie' } }] },
      { toolCalls: [{ name: 'remove_background', arguments: { image: 'media/image/moon-pie.png' } }] },
      { toolCalls: [{ name: 'image_to_3d', arguments: { image: 'media/cutout/moon-pie-cutout.png', quality: 'standard' } }] },
      { toolCalls: [{ name: 'generate_sound', arguments: { prompt: 'crunchy bite into a moon pie', seconds: 1.5, name: 'crunchy bite' } }] },
      { content: 'Done.' },
    );
    const result = await r.agent.run('make an image of a moon pie, cut it out, turn it into a 3D model and add a crunchy bite sound');
    expect(result.status).toBe('completed');
    const finished = r.events.filter((e): e is Extract<HarnessEvent, { type: 'tool_call_finished' }> => e.type === 'tool_call_finished');
    expect(finished.map((e) => [e.name, e.outcome])).toEqual([
      ['generate_image', 'ok'],
      ['remove_background', 'ok'],
      ['image_to_3d', 'ok'],
      ['generate_sound', 'ok'],
    ]);
    for (const rel of ['media/image/moon-pie.png', 'media/cutout/moon-pie-cutout.png', 'media/3d/moon-pie.glb', 'media/sound/crunchy-bite.wav']) expect(await exists(nodePath.join(r.dir, rel))).toBe(true);
    const metas = finished.map((e) => e.meta?.media as MediaResultMeta);
    expect(metas.map((m) => m.kind)).toEqual(['image', 'cutout', '3d', 'sound']);
    expect(metas[2]!.files[0]).toMatchObject({ path: 'media/3d/moon-pie.glb', role: 'glb', mime: 'model/gltf-binary' });
    // The cut-out is already transparent: no second cut-out before 3D.
    expect(provider.created.map((c) => c.kind)).toEqual(['image', 'cutout', '3d', 'sound']);
    // The image result reached the model as a picture (one image part after the tool message).
    expect(finished[0]!.imageCount).toBe(1);
    expect(toolResults(llm.requests[1]!)[0]!.content).toContain('media/image/moon-pie.png');
    // Structured progress: queue position, loading, running percentage.
    const progress = r.events.filter((e): e is Extract<HarnessEvent, { type: 'tool_call_progress' }> => e.type === 'tool_call_progress' && !!e.data).map((e) => e.data as unknown as MediaProgressData);
    expect(progress.some((p) => p.stage === 'queued' && p.queue_position === 2)).toBe(true);
    expect(progress.some((p) => p.stage === 'loading')).toBe(true);
    expect(progress.some((p) => p.stage === 'running' && p.progress === 0.5 && /50%/.test(p.message))).toBe(true);
  });

  it('cuts a picture out first when it has no transparency', async () => {
    const provider = new FakeProvider();
    const r = await rig(provider);
    llm.enqueue({ toolCalls: [{ name: 'generate_image', arguments: { prompt: 'a crate' } }] }, { toolCalls: [{ name: 'image_to_3d', arguments: { image: 'media/image/crate.png', formats: ['obj'] } }] }, { content: 'ok' });
    await r.agent.run('3d crate');
    expect(provider.created.map((c) => c.kind)).toEqual(['image', 'cutout', '3d']);
    expect(await exists(nodePath.join(r.dir, 'media/3d/crate.glb'))).toBe(true);
    expect(await exists(nodePath.join(r.dir, 'media/3d/crate.obj'))).toBe(true);
  });

  it('asks before generating in ask mode and writes nothing when denied', async () => {
    const provider = new FakeProvider();
    const asked: string[] = [];
    const r = await rig(provider, 'ask', async (req) => {
      asked.push(req.summary);
      return { decision: 'deny', feedback: 'not now' };
    });
    llm.enqueue({ toolCalls: [{ name: 'generate_video', arguments: { prompt: 'a moon pie spinning', seconds: 5 } }] }, { content: 'ok' });
    await r.agent.run('video');
    expect(asked).toEqual(["Generate a 5 s 480p video: 'a moon pie spinning' (~8 min on 2 GPUs, model loads first)"]);
    expect(provider.created).toEqual([]);
    expect(await exists(nodePath.join(r.dir, 'media'))).toBe(false);
  });

  it('runs once approved in ask mode', async () => {
    const provider = new FakeProvider();
    const r = await rig(provider, 'ask', async () => ({ decision: 'allow_once' }));
    llm.enqueue({ toolCalls: [{ name: 'generate_speech', arguments: { text: 'Hello moon', voice: 'am_echo' } }] }, { content: 'ok' });
    await r.agent.run('say hello');
    expect(provider.speechCalls).toEqual([{ input: 'Hello moon', voice: 'am_echo', response_format: 'mp3' }]);
    expect(await exists(nodePath.join(r.dir, 'media/speech/hello-moon.mp3'))).toBe(true);
  });

  it('cancels the server job when the run is interrupted', async () => {
    const provider = new FakeProvider();
    provider.hold = true;
    const r = await rig(provider);
    llm.enqueue({ toolCalls: [{ name: 'generate_image', arguments: { prompt: 'slow', variations: 2 } }] }, { content: 'never' });
    const run = r.agent.run('slow picture');
    for (let i = 0; i < 200 && provider.created.length === 0; i++) await new Promise((res) => setTimeout(res, 5));
    await new Promise((res) => setTimeout(res, 30));
    r.agent.abort();
    const result = await run;
    expect(result.status).toBe('aborted');
    expect(provider.cancelled.sort()).toEqual([...provider.jobs.keys()].sort());
    expect(await exists(nodePath.join(r.dir, 'media/image'))).toBe(false);
  });

  it('reports a failed job to the model as an error', async () => {
    const provider = new FakeProvider();
    provider.job = async (id) => ({ id, kind: 'sound', state: 'failed', error: { code: 'out_of_memory', message: 'CUDA out of memory' } });
    const r = await rig(provider);
    llm.enqueue({ toolCalls: [{ name: 'generate_sound', arguments: { prompt: 'boom' } }] }, { content: 'ok' });
    await r.agent.run('boom');
    const done = r.events.find((e): e is Extract<HarnessEvent, { type: 'tool_call_finished' }> => e.type === 'tool_call_finished')!;
    expect(done.outcome).toBe('error');
    expect(done.output).toMatch(/did not finish: CUDA out of memory/);
  });

  it('keeps a sound within the chosen engine\'s own length cap (MOSS 30 s, Stable Audio 3 47 s)', async () => {
    const twoEngines = caps([
      entry('sound', {
        limits: { seconds: [0.5, 47], formats: ['wav'] },
        defaults: { engine: 'moss' },
        engines: [
          { id: 'moss', label: 'MOSS', model: 'sound', state: 'ready', wait_s: 0, limits: { max_seconds: 30 } },
          { id: 'sa3', label: 'Stable Audio 3', model: 'sound-sa3', state: 'ready', wait_s: 0, limits: { max_seconds: 47, channels: 2 } },
        ],
      }),
    ]);
    const tool = createMediaTools({ provider: new FakeProvider(twoEngines), capabilities: twoEngines }).find((t) => t.name === 'generate_sound')!;
    const schema = toolParameters(tool) as { properties: Record<string, { maximum?: number; description?: string }> };
    expect(schema.properties.seconds!.maximum).toBe(47);
    expect(schema.properties.engine!.description).toContain('sa3: Stable Audio 3 (stereo), up to 47 s');
    const provider = new FakeProvider(twoEngines);
    const r = await rig(provider);
    llm.enqueue(
      { toolCalls: [{ name: 'generate_sound', arguments: { prompt: 'long rolling thunder', seconds: 40 } }] },
      { toolCalls: [{ name: 'generate_sound', arguments: { prompt: 'long rolling thunder', seconds: 40, engine: 'sa3' } }] },
      { content: 'ok' },
    );
    await r.agent.run('thunder');
    expect(provider.created.map((c) => [c.body.engine ?? 'default', c.body.seconds])).toEqual([['default', 30], ['sa3', 40]]);
  });
});

/* ------------------------------------------------------------ HTTP provider */

describe('HttpMediaProvider', () => {
  let server: http.Server;
  let base: string;
  let polls = 0;
  let sse = true;
  let cold = 0;
  const seen: string[] = [];
  beforeEach(async () => {
    polls = 0;
    sse = true;
    seen.length = 0;
    server = http.createServer((req, res) => {
      seen.push(`${req.method} ${req.url} ${req.headers.authorization ?? ''}`);
      const job = (state: string) => ({ id: 'img_aaaaaaaaaaaaaaaaaaaa', kind: 'image', state, queue_position: state === 'queued' ? 1 : null });
      if (req.url === '/v1/capabilities') return void res.writeHead(404, { 'content-type': 'application/json' }).end(JSON.stringify({ error: { code: 'not_found', message: 'no route' } }));
      if (req.url === '/v1/images/generations') return void res.writeHead(202, { 'content-type': 'application/json' }).end(JSON.stringify({ ...job('queued'), ids: ['img_aaaaaaaaaaaaaaaaaaaa'], jobs: [job('queued')] }));
      if (req.url?.endsWith('/events')) {
        if (!sse) return void res.writeHead(503).end();
        res.writeHead(200, { 'content-type': 'text/event-stream' });
        res.write(`event: state\ndata: ${JSON.stringify({ type: 'state', state: 'running', time: 1 })}\n\n`);
        res.write(`event: progress\ndata: ${JSON.stringify({ type: 'progress', progress: 0.4, message: 'step 2', time: 1 })}\n\n`);
        setTimeout(() => res.end(`event: done\ndata: ${JSON.stringify({ type: 'done', job: job('succeeded') })}\n\n`), 10);
        return;
      }
      if (req.url === '/v1/jobs/img_aaaaaaaaaaaaaaaaaaaa') return void res.writeHead(200, { 'content-type': 'application/json' }).end(JSON.stringify(job(++polls < 3 ? 'queued' : 'succeeded')));
      if (req.url?.endsWith('/result')) return void res.writeHead(200, { 'content-type': 'image/png', 'content-disposition': 'inline; filename="image.png"' }).end(Buffer.from(png(4, 4, false)));
      if (req.url?.endsWith('/cancel')) return void res.writeHead(200).end('{}');
      if (req.url === '/v1/audio/speech') {
        if (++cold <= 2) return void res.writeHead(503, { 'content-type': 'application/json', 'retry-after': '1' }).end(JSON.stringify({ error: { code: 'model_loading', message: 'model loading, ~180 s' } }));
        return void res.writeHead(200, { 'content-type': 'audio/mpeg' }).end(Buffer.from('ID3'));
      }
      res.writeHead(404).end();
    });
    await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
    base = `http://127.0.0.1:${(server.address() as AddressInfo).port}/v1/`;
  });
  afterEach(() => new Promise<void>((resolve) => server.close(() => resolve())));

  it('treats a missing capabilities route as no media tools', async () => {
    const p = new HttpMediaProvider({ baseUrl: base, apiKey: 'mp_test' });
    expect(await p.capabilities()).toBeNull();
    expect(seen[0]).toBe('GET /v1/capabilities Bearer mp_test');
  });

  it('follows the events stream to the end', async () => {
    const p = new HttpMediaProvider({ baseUrl: base });
    const [job] = await p.create('image', { prompt: 'x' });
    const updates: string[] = [];
    const done = await p.follow(job!.id, (j) => updates.push(`${j.state}${j.progress ? `:${j.progress}` : ''}`), new AbortController().signal);
    expect(done.state).toBe('succeeded');
    expect(updates).toEqual(['queued', 'running', 'running:0.4', 'succeeded']);
    const file = await p.file(job!.id, 'result');
    expect(file).toMatchObject({ mime: 'image/png', name: 'image.png' });
  });

  it('waits for a cold model (503 model_loading + Retry-After) and sends the request again', async () => {
    cold = 0;
    const p = new HttpMediaProvider({ baseUrl: base });
    const audio = await p.speech({ input: 'hi' });
    expect(cold).toBe(3);
    expect(audio.mime).toBe('audio/mpeg');
    cold = -100;
    const impatient = new HttpMediaProvider({ baseUrl: base });
    impatient.maxLoadingWaitMs = 500;
    await expect(impatient.speech({ input: 'hi' })).rejects.toMatchObject({ status: 503 });
  }, 15_000);

  it('falls back to polling when the stream is unavailable', async () => {
    sse = false;
    const p = new HttpMediaProvider({ baseUrl: base, pollMs: 5 });
    const done = await p.follow('img_aaaaaaaaaaaaaaaaaaaa', () => undefined, new AbortController().signal);
    expect(done.state).toBe('succeeded');
    expect(polls).toBeGreaterThanOrEqual(3);
  });
});
