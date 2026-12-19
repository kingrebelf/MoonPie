import { chmodSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { createServer } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { afterEach, describe, expect, it } from 'vitest';
import type { ApiKey, ApiKeyCreate, ConfigInput } from '@moonpie/shared';
import { createApp, type App } from '../../src/app.js';
import { FakeGpuProbe, createPool, type Pool } from '../../src/pool/index.js';
import { CHAT, rawRequest, tempHome, waitFor, type CallOptions, type TestResponse } from '../helpers.js';

const FAKE_LLAMA = fileURLToPath(new URL('../fake-llama.mjs', import.meta.url));

interface PoolServer {
  app: App;
  pool: Pool;
  call(path: string, options?: CallOptions): Promise<TestResponse>;
  createKey(input: Partial<ApiKeyCreate>): { key: string; api_key: ApiKey };
  close(): Promise<void>;
}

function portFree(port: number): Promise<boolean> {
  return new Promise((resolve) => {
    const probe = createServer();
    probe.once('error', () => resolve(false));
    probe.listen(port, '127.0.0.1', () => probe.close(() => resolve(true)));
  });
}

/** A real server with the pool as its scheduler on a simulated machine: no generators, LLM replicas only. */
async function startPoolServer(options: { gpus: number; llm: ConfigInput['models']; pool: Record<string, unknown> }): Promise<PoolServer> {
  let port = 0;
  for (let candidate = 7750; candidate < 7780 && !port; candidate += 1) if (await portFree(candidate)) port = candidate;
  if (!port) throw new Error('no free port in 7750-7779');
  const home = tempHome();
  const probe = new FakeGpuProbe(Array.from({ length: options.gpus }, (_, index) => ({ index, totalMb: 32768, name: 'Fake V100' })));
  probe.hostRamMb = 200000;
  const config: ConfigInput = {
    listeners: [{ name: 'main', host: '127.0.0.1', port, profile: 'full' }],
    models: options.llm,
    pool: { gpus: Array.from({ length: options.gpus }, (_, index) => ({ index, vram_mb: 32768 })), tick_ms: 100, probe_ttl_ms: 0, min_residency_s: 0, wait_free_s: 5, models: {}, ...options.pool },
    // On demand (no autostart), so the first load is caused by a request and the request is waiting when it fails.
    settings: { limits: { ip_auth_failures_per_min: 100_000, ip_rpm: 0 }, llm: { port_base: 7780, autostart: false } },
  };
  writeFileSync(join(home, 'config.json'), JSON.stringify(config, null, 2));
  const pool = createPool({ probe });
  const app = await createApp({ home, log: { destination: 'silent' }, extensions: [pool.extension], schedulerPolicy: pool.scheduler });
  app.ctx.setup.complete();
  await app.start();
  return {
    app,
    pool,
    call: (path, callOptions = {}) => rawRequest(port, path, callOptions),
    createKey: (input) => app.ctx.keys.create({ name: 'test', scopes: ['llm'], ...input }, 'system'),
    close: async () => {
      await app.stop();
      rmSync(home, { recursive: true, force: true });
    },
  };
}

/**
 * A llama-server stand-in that cannot start on some GPUs: it exits at once when `CUDA_VISIBLE_DEVICES` is one of
 * `badGpus` (as the real one does when the card has no room), and is the fake llama-server everywhere else.
 */
function flakyLlama(dir: string, badGpus: number[]): string {
  const file = join(dir, 'flaky-llama');
  const test = badGpus.map((gpu) => `[ "$CUDA_VISIBLE_DEVICES" = "${gpu}" ]`).join(' || ') || 'false';
  writeFileSync(file, `#!/bin/sh\nif ${test}; then echo "CUDA error: out of memory" >&2; exit 1; fi\nexec "${process.execPath}" "${FAKE_LLAMA}" "$@"\n`);
  chmodSync(file, 0o755);
  return file;
}

describe('LLM load failures and the request queue', () => {
  let server: PoolServer;
  let dir: string;
  afterEach(async () => {
    await server?.close();
    if (dir) rmSync(dir, { recursive: true, force: true });
  });

  const boot = async (badGpus: number[], pool: Record<string, unknown> = {}): Promise<string> => {
    dir = mkdtempSync(join(tmpdir(), 'moonpie-flaky-'));
    server = await startPoolServer({
      gpus: 2,
      llm: { llm: [{ id: 'main', type: 'llama-server', binary: flakyLlama(dir, badGpus), gguf: '/models/main.gguf', parallel: 2, ctx_per_slot: 4096, home: [0], vram_mb: 30000, min_replicas: 1, max_replicas: 1 }], default_llm: 'main' },
      pool: { llm: { main: { eligible: [0, 1] } }, ...pool },
    });
    return server.createKey({ scopes: ['llm'] }).key;
  };

  it('a request waiting for the first load survives its failure and is served by the retry on another GPU', async () => {
    const key = await boot([0], { load_retry: { max_failures: 3, backoff_s: 0.3, avoid_gpu_s: 60, unhealthy_retry_s: 0 } });
    const response = await server.call('/v1/chat/completions', { key, body: { ...CHAT, model: 'main' } });
    // Before the fix the failed load on GPU 0 answered this request with 503 although GPU 1 was about to be tried.
    expect(response.status).toBe(200);
    expect(response.json.choices[0].message.content).toBeTruthy();
    const switches = server.pool.scheduler.switches(20).filter((entry) => entry.model === 'main' && entry.action === 'load');
    expect(switches.map((entry) => [entry.gpu, entry.ok]).reverse()).toEqual([[0, false], [1, true]]);
    const snapshot = server.pool.scheduler.snapshot();
    expect(snapshot.replicas.find((replica) => replica.id === 'main@gpu1')).toMatchObject({ state: 'ready', borrowed: true });
    expect(snapshot.gpus[0]!.avoid?.main).toBeGreaterThan(Date.now() / 1000);
    expect(snapshot.models?.find((model) => model.id === 'main')).toMatchObject({ healthy: true, failures: 0 });
  });

  it('answers the waiting requests with 503 and the reason once the model is declared unhealthy, and new ones at once', async () => {
    const key = await boot([0, 1], { load_retry: { max_failures: 3, backoff_s: 0.2, avoid_gpu_s: 0.1, unhealthy_retry_s: 0 } });
    const started = Date.now();
    const [first, second] = await Promise.all([
      server.call('/v1/chat/completions', { key, body: { ...CHAT, model: 'main' } }),
      server.call('/v1/chat/completions', { key, body: { ...CHAT, model: 'main' } }),
    ]);
    for (const response of [first, second]) {
      expect(response.status).toBe(503);
      expect(response.json.error.code ?? response.json.error.type).toMatch(/model_unavailable|unavailable|overloaded|server_error/);
      expect(response.json.error.message).toMatch(/main failed to load 3 times in a row/);
    }
    // Three loads were tried (with back-off in between) before the queue was failed: not the first failure.
    const loads = server.pool.scheduler.switches(20).filter((entry) => entry.model === 'main' && entry.action === 'load');
    expect(loads.length).toBe(3);
    expect(loads.every((entry) => !entry.ok)).toBe(true);
    expect(Date.now() - started).toBeGreaterThanOrEqual(600); // 0.2 s + 0.4 s of back-off
    expect(server.pool.scheduler.snapshot().models?.find((model) => model.id === 'main')).toMatchObject({ healthy: false, failures: 3 });

    // A request for an unhealthy model does not sit in the queue until its timeout.
    const begun = Date.now();
    const refused = await server.call('/v1/chat/completions', { key, body: { ...CHAT, model: 'main' } });
    expect(refused.status).toBe(503);
    expect(refused.json.error.message).toMatch(/main is unhealthy/);
    expect(Date.now() - begun).toBeLessThan(3000);
    expect(server.app.ctx.queue.demand('main').waiting).toBe(0);

    // An admin "load" clears the mark: requests queue again instead of being refused.
    const admin = server.createKey({ scopes: ['admin', 'llm'] }).key;
    expect((await server.call('/api/pool/models/main/load', { key: admin, method: 'POST' })).status).toBe(200);
    await waitFor(() => server.pool.scheduler.snapshot().models?.find((model) => model.id === 'main')?.healthy === true, 3000, 'the unhealthy mark to clear');
  });

  it('an admin unload clears the record of a failed replica, which holds no port', async () => {
    // 2026-12-14: unload of a model whose only replica had failed answered `unloading: []`, and the record (with the
    // port another replica had been given since) stayed until the server restarted.
    await boot([0, 1], { load_retry: { max_failures: 1, backoff_s: 60, avoid_gpu_s: 0, unhealthy_retry_s: 0 } });
    const admin = server.createKey({ scopes: ['admin', 'llm'] }).key;
    expect((await server.call('/api/pool/models/main/load', { key: admin, method: 'POST' })).status).toBe(200);
    await waitFor(() => server.app.ctx.replicas.listReplicas().some((replica) => replica.model === 'main' && replica.state === 'failed'), 10_000, 'the pinned load to fail');
    const failed = server.app.ctx.replicas.listReplicas().find((replica) => replica.model === 'main')!;
    expect(failed.port).toBeNull();
    expect(server.pool.scheduler.snapshot().replicas.find((replica) => replica.id === failed.id)).toMatchObject({ state: 'failed', port: null });

    const unloaded = await server.call('/api/pool/models/main/unload', { key: admin, method: 'POST' });
    expect(unloaded.status).toBe(200);
    expect(unloaded.json).toMatchObject({ ok: true, pinned: false, unloading: [failed.id] });
    await waitFor(() => server.app.ctx.replicas.listReplicas().length === 0, 3000, 'the failed record to be cleared');
    expect(server.pool.scheduler.snapshot().replicas.some((replica) => replica.model === 'main')).toBe(false);
  });
});
