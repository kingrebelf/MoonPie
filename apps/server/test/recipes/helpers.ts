import { rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import type { ApiKey, ApiKeyCreate, ConfigInput } from '@moonpie/shared';
import { createApp, type App } from '../../src/app.js';
import { agentsExtension, type AgentsExtension } from '../../src/agents/index.js';
import { createGenerators, type GeneratorsExtension } from '../../src/generators/index.js';
import { moonlightExtension, type MoonlightExtension } from '../../src/moonlight/index.js';
import { FakeGpuProbe, createPool, type Pool } from '../../src/pool/index.js';
import { recipesExtension, type RecipesExtension } from '../../src/recipes/index.js';
import { schedulesExtension, type SchedulesExtension } from '../../src/schedules/index.js';
import { webhooksExtension, type WebhooksExtension } from '../../src/webhooks/index.js';
import { startFakeLlama, type FakeLlama } from '../fake-llama.mjs';
import { pictureModels, serverPorts } from '../generators/helpers.js';
import { rawRequest, tempHome, type CallOptions, type TestResponse } from '../helpers.js';

export interface WorkServer {
  app: App;
  home: string;
  port: number;
  pool: Pool;
  generators: GeneratorsExtension;
  recipes: RecipesExtension;
  moonlight: MoonlightExtension;
  agents: AgentsExtension;
  webhooks: WebhooksExtension;
  schedules: SchedulesExtension;
  llm: FakeLlama;
  /** The simulated clock of the Moonlight runner (epoch ms); tests move it. */
  clock: { now: number };
  call(path: string, options?: CallOptions): Promise<TestResponse>;
  createKey(input?: Partial<ApiKeyCreate>): { key: string; api_key: ApiKey };
  stopApp(): Promise<void>;
  restartApp(): Promise<void>;
  close(): Promise<void>;
}

export interface WorkServerOptions {
  models?: Record<string, unknown>;
  generators?: Record<string, unknown>;
  moonlight?: Record<string, unknown>;
  thermal?: Record<string, unknown>;
  webhooks?: Record<string, unknown>;
  /** Fake workers listen from here (keep suites apart: the generator suites use 9500). */
  workerPortBase?: number;
  /** Start of the simulated clock (epoch ms). Default: now. */
  now?: number;
}

/**
 * A real server with the pool, generators (fake workers on a simulated 4 x 32 GB machine), a fake language model,
 * agents, schedules, webhooks, recipes and Moonlight Shift (its runner on a clock the test moves, no timer).
 */
export async function startWorkServer(options: WorkServerOptions = {}): Promise<WorkServer> {
  // Other suites on this machine take ports of the same range at the same moment: start from a random one, and try the next when the bind loses the race.
  let port = ((await serverPorts(30).catch(() => serverPorts(1))) as number[]).sort(() => Math.random() - 0.5)[0] as number;
  const home = tempHome();
  const llm = await startFakeLlama({ slots: 8 });
  const probe = new FakeGpuProbe(Array.from({ length: 4 }, (_, index) => ({ index, totalMb: 32768, name: 'Fake V100' })));
  probe.hostRamMb = 200000;
  const clock = { now: options.now ?? Date.now() };
  const config = {
    listeners: [{ name: 'main', host: '127.0.0.1', port, profile: 'full' }],
    models: { llm: [{ id: 'test-model', type: 'external', url: llm.url.replace(/\/v1\/?$/, ''), slots: 8, upstream_model: 'fake-model' }] },
    pool: {
      gpus: Array.from({ length: 4 }, (_, index) => ({ index, vram_mb: 32768 })),
      tick_ms: 100, probe_ttl_ms: 0, min_residency_s: 0, wait_free_s: 5, worker_port_base: options.workerPortBase ?? 9640,
      load_retry: { max_failures: 3, backoff_s: 0.2, avoid_gpu_s: 1, unhealthy_retry_s: 0 },
      models: options.models ?? pictureModels(),
    },
    generators: options.generators ?? {},
    moonlight: options.moonlight ?? {},
    thermal: options.thermal ?? {},
    webhooks: { enabled: true, ...options.webhooks },
    agents: { projects: { quota_check_interval_s: 1 } },
    settings: { limits: { ip_auth_failures_per_min: 100_000, ip_rpm: 0 }, llm: { port_base: 7780 }, network: { trusted_proxies: ['127.0.0.1', '::1'] } },
  } as unknown as ConfigInput;
  writeFileSync(join(home, 'config.json'), JSON.stringify(config, null, 2));

  const server = { clock } as WorkServer;
  const boot = async (): Promise<void> => {
    const pool = createPool({ probe });
    const generators = createGenerators(pool.scheduler);
    const agents = agentsExtension({ generators });
    const schedules = schedulesExtension({ agents });
    const webhooks = webhooksExtension({ agents, generators });
    const recipes = recipesExtension({ generators, test: { retryMs: 150 } });
    const moonlight = moonlightExtension({ generators, test: { now: () => clock.now, tickMs: 0 } });
    const app = await createApp({ home, log: { destination: 'silent' }, extensions: [pool.extension, generators, agents, schedules, webhooks, recipes, moonlight], schedulerPolicy: pool.scheduler });
    app.ctx.setup.complete();
    await app.start();
    Object.assign(server, { app, pool, generators, agents, schedules, webhooks, recipes, moonlight });
  };
  for (let attempt = 0; ; attempt += 1) {
    try {
      await boot();
      break;
    } catch (error) {
      if (attempt >= 6 || !/EADDRINUSE/.test(String(error))) throw error;
      port = ((await serverPorts(1)) as number[])[0] as number;
      (config.listeners as { port: number }[])[0]!.port = port;
      writeFileSync(join(home, 'config.json'), JSON.stringify(config, null, 2));
    }
  }
  Object.assign(server, {
    home,
    get port() {
      return port;
    },
    llm,
    call: (path: string, callOptions: CallOptions = {}) => rawRequest(callOptions.port ?? server.port, path, callOptions),
    createKey: (input: Partial<ApiKeyCreate> = {}) => server.app.ctx.keys.create({ name: 'work-test', scopes: ['images', '3d', 'sound', 'video', 'voice', 'llm', 'agents', 'projects'], ...input } as ApiKeyCreate, 'system'),
    stopApp: () => server.app.stop(),
    restartApp: boot,
    close: async () => {
      await server.app.stop();
      await llm.close();
      rmSync(home, { recursive: true, force: true });
    },
  });
  return server;
}

/** Poll until `check` answers something truthy. */
export async function until<T>(check: () => T | Promise<T>, what = 'condition', timeoutMs = 30_000): Promise<NonNullable<T>> {
  const deadline = Date.now() + timeoutMs;
  for (;;) {
    const value = await check();
    if (value) return value as NonNullable<T>;
    if (Date.now() > deadline) throw new Error(`timed out waiting for ${what}`);
    await new Promise((resolve) => setTimeout(resolve, 50));
  }
}
