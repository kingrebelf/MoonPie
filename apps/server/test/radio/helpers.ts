import { rmSync, writeFileSync } from 'node:fs';
import { createServer } from 'node:net';
import { join } from 'node:path';
import type { ApiKey, ApiKeyCreate, ConfigInput } from '@moonpie/shared';
import { createApp, type App } from '../../src/app.js';
import { createGenerators, type GeneratorsExtension } from '../../src/generators/index.js';
import { FakeGpuProbe, createPool } from '../../src/pool/index.js';
import { radioExtension, type RadioExtension, type RadioExtensionOptions } from '../../src/radio/index.js';
import { sliceExtension, type SliceExtension, type SliceExtensionOptions } from '../../src/slice/index.js';
import { fakeModel, machineModels } from '../generators/helpers.js';
import { rawRequest, tempHome, type CallOptions, type TestResponse } from '../helpers.js';

function portFree(port: number): Promise<boolean> {
  return new Promise((resolve) => {
    const probe = createServer();
    probe.once('error', () => resolve(false));
    probe.listen(port, '127.0.0.1', () => probe.close(() => resolve(true)));
  });
}

/** The radio and Daily Slice suites bind only 7840-7849 on this machine (fake workers from 9340). */
async function workflowPort(): Promise<number> {
  for (let port = 7840; port <= 7849; port += 1) if (await portFree(port)) return port;
  throw new Error('no free port in 7840-7849');
}

export interface WorkflowServer {
  app: App;
  home: string;
  port: number;
  generators: GeneratorsExtension;
  radio: RadioExtension;
  slice: SliceExtension;
  call(path: string, options?: CallOptions): Promise<TestResponse>;
  createKey(input?: Partial<ApiKeyCreate>): { key: string; api_key: ApiKey };
  close(): Promise<void>;
}

export interface WorkflowServerOptions {
  /** Leave models out (by pool id) to test a server that lacks them. */
  without?: string[];
  radio?: Record<string, unknown>;
  slice?: Record<string, unknown>;
  radioTest?: RadioExtensionOptions['test'];
  sliceTest?: SliceExtensionOptions['test'];
  workerPortBase?: number;
}

const song = fakeModel({ kind: 'music', eligible: [1, 2], vram_mb: 20000, files: [{ name: 'audio.wav', bytes: 9600 }], duration_s: 0.2, args: ['--valid-media'] });

/** A real server with the pool, the generators (fake workers), Pie Radio and Daily Slice on a simulated GPU machine. */
export async function startWorkflowServer(options: WorkflowServerOptions = {}): Promise<WorkflowServer> {
  const port = await workflowPort();
  const home = tempHome();
  const probe = new FakeGpuProbe(Array.from({ length: 4 }, (_, index) => ({ index, totalMb: 32768, name: 'Fake V100' })));
  probe.hostRamMb = 200000;
  const models = machineModels({
    'music-ace': song,
    'avatar-prep': fakeModel({ kind: 'avatar', vram_mb: 0, files: [{ name: 'report.json' }], duration_s: 0.1, extra: { gpus_per_replica: 0 } }),
    'avatar-video': fakeModel({ kind: 'avatar', eligible: [3, 2, 1], vram_mb: 30000, files: [{ name: 'video.mp4', bytes: 8192 }, { name: 'poster.jpg' }], duration_s: 0.3 }),
  });
  for (const id of options.without ?? []) delete models[id];
  const config = {
    listeners: [{ name: 'main', host: '127.0.0.1', port, profile: 'full' }],
    models: { llm: [] },
    pool: {
      gpus: Array.from({ length: 4 }, (_, index) => ({ index, vram_mb: 32768 })),
      tick_ms: 100, probe_ttl_ms: 0, min_residency_s: 0, wait_free_s: 5, worker_port_base: options.workerPortBase ?? 9340,
      load_retry: { max_failures: 3, backoff_s: 0.2, avoid_gpu_s: 1, unhealthy_retry_s: 0 },
      models,
    },
    generators: {},
    radio: { ...options.radio },
    daily_slice: { ...options.slice },
    settings: { limits: { ip_auth_failures_per_min: 100_000, ip_rpm: 0 }, llm: { port_base: 7780 } },
  } as unknown as ConfigInput;
  writeFileSync(join(home, 'config.json'), JSON.stringify(config, null, 2));
  const pool = createPool({ probe });
  const generators = createGenerators(pool.scheduler);
  const radio = radioExtension({ generators, test: options.radioTest });
  const slice = sliceExtension({ generators, test: options.sliceTest });
  const app = await createApp({ home, log: { destination: 'silent' }, extensions: [pool.extension, generators, radio, slice], schedulerPolicy: pool.scheduler });
  app.ctx.setup.complete();
  await app.start();
  return {
    app, home, port, generators, radio, slice,
    call: (path, callOptions = {}) => rawRequest(port, path, callOptions),
    createKey: (input = {}) => app.ctx.keys.create({ name: 'listener', scopes: ['sound', 'voice', 'images', 'video', 'avatar'], ...input } as ApiKeyCreate, 'system'),
    close: async () => {
      await app.stop();
      rmSync(home, { recursive: true, force: true });
    },
  };
}

export async function waitFor<T>(check: () => T | null | undefined | false | Promise<T | null | undefined | false>, timeoutMs: number, what: string): Promise<T> {
  const deadline = Date.now() + timeoutMs;
  for (;;) {
    const value = await check();
    if (value) return value;
    if (Date.now() > deadline) throw new Error(`timed out waiting for ${what}`);
    await new Promise((resolve) => setTimeout(resolve, 50));
  }
}
