import { rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import type { ApiKey, ApiKeyCreate, ConfigInput, Profile } from '@moonpie/shared';
import { createApp, type App } from '../../src/app.js';
import { agentsExtension } from '../../src/agents/index.js';
import { createGenerators, GeneratorsConfigSchema } from '../../src/generators/index.js';
import { FakeGpuCollector, fakeGpu } from '../../src/monitor/collectors/gpu.js';
import { createMonitorExtension } from '../../src/monitor/index.js';
import { webhooksExtension } from '../../src/webhooks/index.js';
import { sharesExtension } from '../../src/shares/index.js';
import { propShopExtension } from '../../src/propshop/index.js';
import { createPool } from '../../src/pool/index.js';
import { FakeGpuProbe } from '../../src/pool/probe.js';
import { freePort, rawRequest, tempHome, type CallOptions, type TestResponse } from '../helpers.js';

export const PROFILES: Profile[] = ['full', 'public-ui', 'public-api', 'studio:images', 'studio:3d', 'studio:sound', 'studio:video'];

export interface FullServer {
  app: App;
  home: string;
  ports: Record<Profile, number>;
  call(profile: Profile, path: string, options?: CallOptions): Promise<TestResponse>;
  createKey(input: Partial<ApiKeyCreate>): { key: string; api_key: ApiKey };
  close(): Promise<void>;
}

/**
 * The server as `moonpie-server start` builds it: every extension (pool, generators, monitor, agents) and one listener
 * per profile, on a simulated one-GPU machine with no model, no worker and no sampler. For tests that must see the
 * whole route registry.
 */
export async function startFullServer(config: ConfigInput = {}): Promise<FullServer> {
  const taken = new Set<number>();
  const ports = {} as Record<Profile, number>;
  for (const profile of PROFILES) ports[profile] = await freePort(taken);
  const home = tempHome();
  const full: ConfigInput = {
    ...config,
    listeners: PROFILES.map((profile) => ({ name: profile.replace(':', '-'), host: '127.0.0.1', port: ports[profile], profile })),
    models: { llm: [] },
    pool: { enabled: false, simulate: true, gpus: [{ index: 0, vram_mb: 32768 }], ...(config.pool as object) },
    monitor: { enabled: false, nvidia_smi: '', ...(config.monitor as object) },
    agents: { expose_public_api: true, ...(config.agents as object) },
    settings: { ...config.settings, limits: { ip_auth_failures_per_min: 1_000_000, ip_rpm: 0, ...config.settings?.limits }, network: { trusted_proxies: ['127.0.0.1', '::1'], ...config.settings?.network } },
  };
  writeFileSync(join(home, 'config.json'), JSON.stringify(full, null, 2));
  const pool = createPool({ probe: new FakeGpuProbe([{ index: 0, totalMb: 32768, name: 'Fake' }]) });
  const generators = createGenerators(pool.scheduler);
  generators.configSchema ??= { section: 'generators', schema: GeneratorsConfigSchema };
  const gpu = new FakeGpuCollector();
  gpu.gpus = [fakeGpu(0)];
  const agents = agentsExtension();
  const app = await createApp({
    home,
    log: { destination: 'silent' },
    extensions: [pool.extension, generators, createMonitorExtension({ gpu }), agents, webhooksExtension({ agents, generators }), sharesExtension({ generators }), propShopExtension({ generators })],
    schedulerPolicy: pool.scheduler,
  });
  app.ctx.setup.complete();
  await app.start();
  return {
    app,
    home,
    ports,
    call: (profile, path, options = {}) => rawRequest(ports[profile], path, options),
    createKey: (input) => app.ctx.keys.create({ name: 'test', scopes: ['llm'], ...input }, 'system'),
    close: async () => {
      await app.stop();
      rmSync(home, { recursive: true, force: true });
    },
  };
}
