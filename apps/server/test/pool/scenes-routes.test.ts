/**
 * `/api/pool/scenes*` end to end: a real server and pool scheduler on a simulated one-GPU machine, two language models
 * served by the fake llama-server. No GPU, no real model.
 */
import { chmodSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import type { PoolScene, PoolSceneApplyResult, PoolScenesStatus, PoolSnapshot } from '@moonpie/shared';
import { FakeGpuProbe, createPool } from '../../src/pool/index.js';
import { createPoolScenesExtension } from '../../src/pool/scenes-routes.js';
import { freePort, startTestServer, waitFor, type TestServer } from '../helpers.js';

const FAKE_LLAMA = fileURLToPath(new URL('../fake-llama.mjs', import.meta.url));

describe('pool scene routes', () => {
  let server: TestServer;
  let admin: string;
  let viewer: string;
  let dir: string;
  const snapshot = async (): Promise<PoolSnapshot> => (await server.call('/api/pool', { key: admin })).json as PoolSnapshot;
  const loaded = async (id: string): Promise<boolean> => (await snapshot()).replicas.some((replica) => replica.model === id && replica.state === 'ready');

  beforeAll(async () => {
    const llmPort = await freePort();
    dir = mkdtempSync(join(tmpdir(), 'moonpie-scenes-'));
    const wrapper = join(dir, 'llama-wrapper');
    writeFileSync(wrapper, `#!/bin/sh\nexec "${process.execPath}" "${FAKE_LLAMA}" "$@"\n`);
    chmodSync(wrapper, 0o755);
    const gguf = join(dir, 'tiny.gguf');
    writeFileSync(gguf, Buffer.alloc(1024, 5));
    const probe = new FakeGpuProbe([{ index: 0, totalMb: 32768, name: 'Fake V100' }]);
    probe.hostRamMb = 200000;
    const pool = createPool({ probe });
    const llm = (id: string) => ({ id, type: 'llama-server', binary: wrapper, gguf, home: [0], min_replicas: 0, vram_mb: 1000, cache_ram_mb: 0 });
    server = await startTestServer({
      config: {
        models: { llm: [llm('alpha'), llm('beta')] },
        pool: { gpus: [{ index: 0, vram_mb: 32768 }], tick_ms: 100, probe_ttl_ms: 0, min_residency_s: 0, wait_free_s: 5, models: {} },
        settings: { llm: { port_base: llmPort, autostart: false } },
      } as never,
      app: { extensions: [pool.extension, createPoolScenesExtension(pool.scheduler, { tickMs: 200 })], schedulerPolicy: pool.scheduler },
    });
    admin = server.createKey({ name: 'admin', scopes: ['admin', 'llm', 'monitor:read'] }).key;
    viewer = server.createKey({ name: 'viewer', scopes: ['monitor:read', 'llm'] }).key;
  }, 30_000);

  afterAll(async () => {
    await server?.close();
    if (dir) rmSync(dir, { recursive: true, force: true });
  });

  it('is admin only', async () => {
    expect((await server.call('/api/pool/scenes', { key: viewer })).status).toBe(403);
    expect((await server.call('/api/pool/scenes', { key: viewer, body: { name: 'x' } })).status).toBe(403);
    expect((await server.call('/api/pool/scenes/x/apply', { key: viewer, method: 'POST', body: {} })).status).toBe(403);
    expect((await server.call('/api/pool/scenes')).status).toBe(401);
  });

  it('validates scenes against the live pool', async () => {
    expect((await server.call('/api/pool/scenes', { key: admin, body: { name: 'x', keep_loaded: ['nope'] } })).status).toBe(400);
    expect((await server.call('/api/pool/scenes', { key: admin, body: { name: 'x', prefer_gpus: { alpha: [3] } } })).status).toBe(400);
    expect((await server.call('/api/pool/scenes', { key: admin, body: { name: 'x', timetable: { start: '9am' } } })).status).toBe(400);
    expect((await server.call('/api/pool/scenes/NOPE', { key: admin })).status).toBe(404);
    expect((await server.call('/api/pool/scenes/nope/apply', { key: admin, method: 'POST', body: {} })).status).toBe(404);
  });

  it('creates, previews and applies a scene: pins what it keeps, unloads idle others', async () => {
    const created = await server.call('/api/pool/scenes', { key: admin, body: { name: 'Alpha day', icon: 'bot', keep_loaded: ['alpha'] } });
    expect(created.status).toBe(201);
    const scene = created.json as PoolScene;
    expect(scene).toMatchObject({ id: 'alpha-day', icon: 'bot', keep_loaded: ['alpha'], release_others: true, timetable: null, last_applied_at: null });

    const preview = await server.call('/api/pool/scenes/alpha-day/preview', { key: admin });
    expect(preview.json.steps).toEqual([{ model: 'alpha', action: 'pin' }]);
    expect((await snapshot()).models?.find((model) => model.id === 'alpha')?.pinned).toBe(false);

    const applied = await server.call('/api/pool/scenes/alpha-day/apply', { key: admin, method: 'POST', body: {} });
    expect(applied.status).toBe(200);
    expect((applied.json as PoolSceneApplyResult).source).toBe('manual');
    await waitFor(() => loaded('alpha'), 15_000, 'alpha to load');
    expect((await snapshot()).models?.find((model) => model.id === 'alpha')?.pinned).toBe(true);

    const beta = await server.call('/api/pool/scenes', { key: admin, body: { name: 'Beta day', keep_loaded: ['beta'] } });
    expect(beta.status).toBe(201);
    const result = (await server.call('/api/pool/scenes/beta-day/apply', { key: admin, method: 'POST', body: {} })).json as PoolSceneApplyResult;
    expect(result.steps).toEqual([{ model: 'beta', action: 'pin' }, { model: 'alpha', action: 'release' }, { model: 'alpha', action: 'unload' }]);
    await waitFor(async () => (await loaded('beta')) && !(await loaded('alpha')), 15_000, 'beta in, alpha out');

    const status = (await server.call('/api/pool/scenes', { key: admin })).json as PoolScenesStatus;
    expect(status.active).toMatchObject({ scene: 'beta-day', source: 'manual' });
    expect(status.scenes.map((entry) => entry.id)).toEqual(['alpha-day', 'beta-day']);
    expect(status.pending).toEqual([]);
    expect(server.app.ctx.audit.list({ action: 'pool.scene.apply' }).entries.map((entry) => entry.target)).toEqual(['beta-day', 'alpha-day']);
  }, 40_000);

  it('updates and deletes, and clears the queue', async () => {
    const put = await server.call('/api/pool/scenes/alpha-day', { key: admin, method: 'PUT', body: { name: 'Alpha day', keep_loaded: ['alpha'], timetable: { start: '09:00', end: '17:00', days: [1, 2, 3, 4, 5] } } });
    expect(put.status).toBe(200);
    expect(put.json.timetable).toMatchObject({ start: '09:00', end: '17:00', enabled: true, timezone: null });
    const status = (await server.call('/api/pool/scenes', { key: admin })).json as PoolScenesStatus;
    // The next edge depends on the clock: inside weekday 09:00-17:00 (server local time) it is the end.
    const now = new Date();
    const minutes = now.getHours() * 60 + now.getMinutes();
    const inside = now.getDay() >= 1 && now.getDay() <= 5 && minutes >= 9 * 60 && minutes < 17 * 60;
    expect(status.upcoming[0]).toMatchObject({ scene: 'alpha-day', edge: inside ? 'end' : 'start' });
    expect((await server.call('/api/pool/scenes/pending', { key: admin, method: 'DELETE' })).json).toEqual({ ok: true, cleared: 0 });
    expect((await server.call('/api/pool/scenes/beta-day', { key: admin, method: 'DELETE' })).status).toBe(200);
    expect((await server.call('/api/pool/scenes/beta-day', { key: admin })).status).toBe(404);
  });
});
