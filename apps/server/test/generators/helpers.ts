import { rmSync, writeFileSync } from 'node:fs';
import { createServer } from 'node:net';
import { join } from 'node:path';
import { crc32, deflateSync } from 'node:zlib';
import { fileURLToPath } from 'node:url';
import type { ApiKey, ApiKeyCreate, ConfigInput } from '@moonpie/shared';
import { createApp, type App } from '../../src/app.js';
import type { ServerExtension } from '../../src/context.js';
import { createGenerators, type GeneratorsExtension } from '../../src/generators/index.js';
import type { DatasetHubHooks } from '../../src/generators/training/library/hub.js';
import { FakeGpuProbe, createPool, type Pool } from '../../src/pool/index.js';
import { rawRequest, tempHome, type CallOptions, type TestResponse } from '../helpers.js';

export const REPO = fileURLToPath(new URL('../../../../', import.meta.url));
export const FAKE_WORKER_MANIFEST = join(REPO, 'workers/dev/fake_manifest.json');
export const WORKER_PYTHON = join(REPO, 'workers/.venv/bin/python');
export const FAKE_LLAMA = fileURLToPath(new URL('../fake-llama.mjs', import.meta.url));

function portFree(port: number): Promise<boolean> {
  return new Promise((resolve) => {
    const probe = createServer();
    probe.once('error', () => resolve(false));
    probe.listen(port, '127.0.0.1', () => probe.close(() => resolve(true)));
  });
}

/** Free loopback ports for test servers: 7750-7779 (7780+ is left to fake llama-server replicas). */
export async function serverPorts(count: number): Promise<number[]> {
  const ports: number[] = [];
  for (let port = 7750; port < 7780 && ports.length < count; port += 1) if (await portFree(port)) ports.push(port);
  if (ports.length < count) throw new Error('not enough free ports in 7750-7779');
  return ports;
}

/**
 * A pool model backed by `workers/dev/fake_worker.py`. `files` are the outputs it writes (named like the real
 * worker's, so result routes find them); `spec` and `args` tune the stand-in.
 */
export function fakeModel(options: {
  kind: string;
  home?: number[];
  eligible?: number[];
  vram_mb: number;
  files: { name: string; bytes?: number; kind?: string }[];
  duration_s?: number;
  steps?: number;
  args?: string[];
  extra?: Record<string, unknown>;
}): Record<string, unknown> {
  return {
    manifest: FAKE_WORKER_MANIFEST,
    kind: options.kind,
    home: options.home ?? [],
    eligible: options.eligible,
    vram_mb: options.vram_mb,
    host_ram_mb: 0,
    gpus_per_replica: 1,
    idle_ttl_s: 0,
    spawn: { cmd: WORKER_PYTHON, args: ['--load-seconds', '0.2', ...(options.args ?? [])] },
    dev_spec: { duration_s: options.duration_s ?? 0.3, steps: options.steps ?? 3, stages: ['preparing', 'generating', 'saving'], files: options.files.map((file) => ({ name: file.name, bytes: file.bytes ?? 2048, ...(file.kind ? { kind: file.kind } : {}) })) },
    ...options.extra,
  };
}

/** The generator models of the real machine, all played by the fake worker, on a simulated 4 x 32 GB machine. */
export function machineModels(overrides: Record<string, Record<string, unknown>> = {}): Record<string, unknown> {
  const models: Record<string, Record<string, unknown>> = {
    image: fakeModel({ kind: 'image', home: [2], eligible: [2, 1, 3, 0], vram_mb: 22500, files: [{ name: 'image.png', bytes: 4096 }] }),
    cutout: fakeModel({ kind: 'cutout', home: [2], eligible: [2, 1, 3, 0], vram_mb: 2000, files: [{ name: 'image.png' }], duration_s: 0.1 }),
    '3d': fakeModel({ kind: '3d', home: [1], eligible: [1, 2, 3, 0], vram_mb: 30000, files: [{ name: 'mesh.npz', bytes: 8192 }, { name: 'voxels.t2vox.pt' }, { name: 'in0.png' }], duration_s: 0.5, extra: { vram_mb_by_gpu: { '1': 24000, '3': 22000 } } }),
    '3d-post': fakeModel({ kind: '3d', vram_mb: 0, files: [{ name: 'export.glb' }], extra: { gpus_per_replica: 0 } }),
    sound: fakeModel({ kind: 'sound', home: [3], eligible: [3, 1, 2, 0], vram_mb: 15500, files: [{ name: 'audio.wav', bytes: 9600 }] }),
    'sound-sa3': fakeModel({ kind: 'sound', home: [3], eligible: [3, 1, 2, 0], vram_mb: 3000, files: [{ name: 'audio.wav', bytes: 9600 }], duration_s: 0.2 }),
    'sound-post': fakeModel({ kind: 'sound', vram_mb: 0, files: [{ name: 'audio.wav', bytes: 9600 }], duration_s: 0.05, extra: { gpus_per_replica: 0 } }),
    video: fakeModel({ kind: 'video', eligible: [2, 1], vram_mb: 30000, files: [{ name: 'video.mp4', bytes: 65536 }, { name: 'poster.jpg' }, { name: 'last.png' }], duration_s: 0.6, extra: { gpus_per_replica: 2, pairs: [[2, 1]], solo_after_s: 3, vram_mb_by_gpu: { '1': 24000 }, idle_ttl_s: 2, max_replicas: 1 } }),
    voice: fakeModel({ kind: 'voice', eligible: [1, 2], vram_mb: 8000, files: [{ name: 'speech.mp3', bytes: 3000 }], duration_s: 0.1, extra: { idle_ttl_s: 3 } }),
    avatar: fakeModel({ kind: 'avatar', eligible: [1, 2], vram_mb: 14000, files: [{ name: 'speak.mp4' }], duration_s: 0.15, extra: { idle_ttl_s: 3, capacity: 2, dev_spec: { duration_s: 0.15, steps: 3, preview: true, files: [{ name: 'speak.mp4', bytes: 512 }] } } }),
  };
  for (const [id, patch] of Object.entries(overrides)) models[id] = { ...models[id], ...patch };
  return models;
}

/**
 * `machineModels()` whose image and cutout workers write real pictures (the image a plain one, the cutout one with a
 * transparent background), for flows that look at pixels: the 3D input rules and the image studio's "make 3D".
 */
export function pictureModels(overrides: Record<string, Record<string, unknown>> = {}): Record<string, unknown> {
  return machineModels({
    image: fakeModel({ kind: 'image', home: [2], eligible: [2, 1, 3, 0], vram_mb: 22500, files: [{ name: 'image.png', bytes: 4096 }], args: ['--valid-media'] }),
    cutout: fakeModel({ kind: 'cutout', home: [2], eligible: [2, 1, 3, 0], vram_mb: 2000, files: [{ name: 'image.png', kind: 'cutout' }], duration_s: 0.1, args: ['--valid-media'] }),
    ...overrides,
  });
}

export interface GenServer {
  app: App;
  home: string;
  port: number;
  publicPort: number;
  studio: Record<'images' | '3d' | 'sound' | 'video', number>;
  pool: Pool;
  probe: FakeGpuProbe;
  generators: GeneratorsExtension;
  call(path: string, options?: CallOptions): Promise<TestResponse>;
  createKey(input: Partial<ApiKeyCreate>): { key: string; api_key: ApiKey };
  /** Stop the server (workers too) but keep the data directory. */
  stopApp(): Promise<void>;
  restartApp(): Promise<void>;
  close(): Promise<void>;
}

export interface GenServerOptions {
  /** `config.pool.models`. Default: `machineModels()`. */
  models?: Record<string, unknown>;
  pool?: Record<string, unknown>;
  generators?: Record<string, unknown>;
  llm?: ConfigInput['models'];
  settings?: ConfigInput['settings'];
  gpus?: number;
  workerPortBase?: number;
  /** Test hooks of the Dataset Library's Hub client (a local fake hub). */
  datasetHubHooks?: DatasetHubHooks;
  /** Extensions registered after the generators (Cast, Showrunner, share links, Prop Shop); called again on every `restartApp`. */
  extensions?: (generators: GeneratorsExtension) => ServerExtension[];
  /** `config.web` (a folder with the built pages, for routes that serve one). */
  web?: ConfigInput['web'];
}

/** A real server with the pool and generators extensions on a simulated GPU machine, driving fake workers. */
export async function startGenServer(options: GenServerOptions = {}): Promise<GenServer> {
  const [port, publicPort, images, threeD, sound, video] = (await serverPorts(6)) as [number, number, number, number, number, number];
  const home = tempHome();
  const gpuCount = options.gpus ?? 4;
  const probe = new FakeGpuProbe(Array.from({ length: gpuCount }, (_, index) => ({ index, totalMb: 32768, name: 'Fake V100' })));
  probe.hostRamMb = 200000;
  const config: ConfigInput = {
    listeners: [
      { name: 'main', host: '127.0.0.1', port, profile: 'full' },
      { name: 'public', host: '127.0.0.1', port: publicPort, profile: 'public-api' },
      { name: 'images', host: '127.0.0.1', port: images, profile: 'studio:images' },
      { name: '3d', host: '127.0.0.1', port: threeD, profile: 'studio:3d' },
      { name: 'sound', host: '127.0.0.1', port: sound, profile: 'studio:sound' },
      { name: 'video', host: '127.0.0.1', port: video, profile: 'studio:video' },
    ],
    models: options.llm ?? { llm: [] },
    ...(options.web ? { web: options.web } : {}),
    pool: {
      gpus: Array.from({ length: gpuCount }, (_, index) => ({ index, vram_mb: 32768 })),
      tick_ms: 100,
      probe_ttl_ms: 0,
      min_residency_s: 0,
      wait_free_s: 5,
      worker_port_base: options.workerPortBase ?? 9500,
      load_retry: { max_failures: 3, backoff_s: 0.2, avoid_gpu_s: 1, unhealthy_retry_s: 0 },
      models: options.models ?? machineModels(),
      ...options.pool,
    },
    generators: options.generators ?? {},
    settings: { ...options.settings, limits: { ip_auth_failures_per_min: 100_000, ip_rpm: 0, ...options.settings?.limits }, llm: { port_base: 7780, ...options.settings?.llm } },
  };
  writeFileSync(join(home, 'config.json'), JSON.stringify(config, null, 2));

  const server = {} as GenServer;
  const boot = async (): Promise<void> => {
    const pool = createPool({ probe });
    const generators = createGenerators(pool.scheduler);
    const app = await createApp({ home, log: { destination: 'silent' }, extensions: [pool.extension, generators, ...(options.extensions?.(generators) ?? [])], schedulerPolicy: pool.scheduler, ...(options.datasetHubHooks ? { datasetHubHooks: options.datasetHubHooks } : {}) });
    app.ctx.setup.complete();
    await app.start();
    Object.assign(server, { app, pool, generators });
  };
  await boot();
  Object.assign(server, {
    home,
    port,
    publicPort,
    studio: { images, '3d': threeD, sound, video },
    probe,
    call: (path: string, callOptions: CallOptions = {}) => rawRequest(callOptions.port ?? port, path, callOptions),
    createKey: (input: Partial<ApiKeyCreate>) => server.app.ctx.keys.create({ name: 'test', scopes: ['images', '3d', 'sound', 'video', 'avatar', 'voice'], ...input }, 'system'),
    stopApp: () => server.app.stop(),
    restartApp: boot,
    close: async () => {
      await server.app.stop();
      rmSync(home, { recursive: true, force: true });
    },
  });
  return server;
}

/** Poll a job until it reaches a terminal state; returns its last object. */
export async function waitJob(server: GenServer, key: string, id: string, options: { port?: number; timeoutMs?: number; until?: (job: Record<string, any>) => boolean } = {}): Promise<Record<string, any>> { // eslint-disable-line @typescript-eslint/no-explicit-any
  const deadline = Date.now() + (options.timeoutMs ?? 20000);
  for (;;) {
    const response = await server.call(`/v1/jobs/${id}`, { key, port: options.port });
    const job = response.json as Record<string, any>; // eslint-disable-line @typescript-eslint/no-explicit-any
    const state = job?.state ?? job?.status;
    if (options.until ? options.until(job) : ['succeeded', 'failed', 'cancelled'].includes(state)) return job;
    if (Date.now() > deadline) throw new Error(`job ${id} did not finish: ${response.text}`);
    await new Promise((resolve) => setTimeout(resolve, 40));
  }
}

/**
 * A real PNG of the size given (the server decodes 3D inputs with ffmpeg to apply the legacy transparency rules):
 *  - `alpha` (default): an opaque coloured square on a transparent background (a cut-out);
 *  - `black`: the square on a solid black background, no transparency;
 *  - `opaque`: a light picture with no transparency and no black border;
 *  - `invisible`: fully transparent.
 */
export function png(width = 64, height = 64, mode: 'alpha' | 'black' | 'opaque' | 'invisible' = 'alpha'): Buffer {
  const row = 1 + width * 4;
  const raw = Buffer.alloc(row * height);
  for (let y = 0; y < height; y += 1) {
    for (let x = 0; x < width; x += 1) {
      const inside = x >= width / 4 && x < (width * 3) / 4 && y >= height / 4 && y < (height * 3) / 4;
      const offset = y * row + 1 + x * 4;
      if (mode === 'invisible') continue;
      if (inside || mode === 'opaque') raw.set([200, inside ? 90 : 210, 60, 255], offset);
      else if (mode === 'black') raw.set([0, 0, 0, 255], offset);
    }
  }
  const chunk = (type: string, data: Buffer): Buffer => {
    const body = Buffer.concat([Buffer.from(type, 'latin1'), data]);
    const out = Buffer.alloc(8 + data.length + 4);
    out.writeUInt32BE(data.length, 0);
    body.copy(out, 4);
    out.writeUInt32BE(crc32(body) >>> 0, 8 + data.length);
    return out;
  };
  const header = Buffer.alloc(13);
  header.writeUInt32BE(width, 0);
  header.writeUInt32BE(height, 4);
  header.set([8, 6, 0, 0, 0], 8);
  return Buffer.concat([Buffer.from('89504e470d0a1a0a', 'hex'), chunk('IHDR', header), chunk('IDAT', deflateSync(raw)), chunk('IEND', Buffer.alloc(0))]);
}
