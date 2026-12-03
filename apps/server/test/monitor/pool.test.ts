import { rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import type { ConfigInput, MonitorSnapshot } from '@moonpie/shared';
import { createApp, type App } from '../../src/app.js';
import { FakeGpuCollector, fakeGpu } from '../../src/monitor/collectors/gpu.js';
import { createMonitorExtension, monitorService } from '../../src/monitor/index.js';
import { createPool } from '../../src/pool/index.js';
import { startFakeLlama, type FakeLlama } from '../fake-llama.mjs';
import { rawRequest, tempHome, waitFor } from '../helpers.js';
import { monitorPort } from './helpers.js';

/** The real pool extension (on a simulated two-GPU machine, so nothing touches the real cards) with the monitor. */
describe('monitor with the real pool extension', () => {
  let app: App;
  let fake: FakeLlama;
  let home: string;
  let port: number;
  let key: string;

  beforeAll(async () => {
    port = await monitorPort(new Set());
    fake = await startFakeLlama();
    home = tempHome();
    const config: ConfigInput = {
      listeners: [{ name: 'main', host: '127.0.0.1', port, profile: 'full' }],
      models: { llm: [{ id: 'test-model', type: 'external', url: fake.url, slots: 2, upstream_model: 'fake-model' }] },
      pool: { simulate: true, gpus: [{ index: 0, vram_mb: 32768 }, { index: 1, vram_mb: 32768 }] },
      monitor: { fast_interval_s: 1, idle_interval_s: 1, slow_interval_s: 1 },
      settings: { limits: { ip_rpm: 0 } },
    };
    writeFileSync(join(home, 'config.json'), JSON.stringify(config));
    const gpu = new FakeGpuCollector();
    gpu.gpus = [fakeGpu(0), fakeGpu(1)];
    const pool = createPool();
    // Monitor first on purpose: the hooks must work whatever the registration order.
    app = await createApp({ home, log: { destination: 'silent' }, extensions: [createMonitorExtension({ gpu }), pool.extension], schedulerPolicy: pool.scheduler });
    app.ctx.setup.complete();
    await app.start();
    key = app.ctx.keys.create({ name: 'm', scopes: ['monitor:read'] }, 'system').key;
  });

  afterAll(async () => {
    await app.stop();
    await fake.close();
    rmSync(home, { recursive: true, force: true });
  });

  it('takes GPUs, replicas, queues and decisions from the scheduler snapshot', async () => {
    await waitFor(() => monitorService(app.ctx)?.snapshot()?.pool.available === true, 8000, 'the pool snapshot');
    const snapshot = (await rawRequest(port, '/api/monitor/snapshot', { key })).json as MonitorSnapshot;
    expect(snapshot.pool.available).toBe(true);
    expect(snapshot.pool.gpus.map((gpu) => [gpu.index, gpu.vram_total_mb, gpu.draining])).toEqual([[0, 32768, false], [1, 32768, false]]);
    expect(Array.isArray(snapshot.pool.decisions)).toBe(true);
    expect(snapshot.pool.problems).toEqual([]);
    expect(snapshot.pool.unhealthy_models).toEqual([]);
    expect(snapshot.health.find((entry) => entry.collector === 'pool')).toMatchObject({ ok: true, note: null });
    expect(snapshot.queues.find((queue) => queue.model === 'test-model')).toMatchObject({ kind: 'llm', capacity: 2, waiting_reason: null });
    expect(snapshot.llm.replicas.map((replica) => replica.id)).toEqual(['test-model@external']);
    // the pool's own route and the monitor agree
    const direct = (await rawRequest(port, '/api/pool', { key: app.ctx.keys.create({ name: 'a', scopes: ['admin'] }, 'system').key })).json as { gpus: { index: number }[] };
    expect(direct.gpus.map((gpu) => gpu.index)).toEqual(snapshot.pool.gpus.map((gpu) => gpu.index));
    const metrics = (await rawRequest(port, '/metrics', { key })).text;
    expect(metrics).toContain('moonpie_pool_models_unhealthy 0');
  });
});
