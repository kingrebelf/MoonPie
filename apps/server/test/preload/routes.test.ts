import { chmodSync, existsSync, mkdtempSync, readFileSync, rmSync, statfsSync, writeFileSync } from 'node:fs';
import { createServer } from 'node:net';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import type { ConfigInput } from '@moonpie/shared';
import { createApp, type App } from '../../src/app.js';
import { FakeGpuProbe, createPool } from '../../src/pool/index.js';
import { createPreloadExtension } from '../../src/preload/index.js';
import { rawRequest, tempHome, waitFor, type CallOptions, type TestResponse } from '../helpers.js';

const FAKE_LLAMA = fileURLToPath(new URL('../fake-llama.mjs', import.meta.url));
const TMPFS = 0x01021994;
const shmIsTmpfs = ((): boolean => {
  try {
    return statfsSync('/dev/shm').type === TMPFS;
  } catch {
    return false;
  }
})();

function portFree(port: number): Promise<boolean> {
  return new Promise((resolve) => {
    const probe = createServer();
    probe.once('error', () => resolve(false));
    probe.listen(port, '127.0.0.1', () => probe.close(() => resolve(true)));
  });
}

/**
 * The preloader in a real server: pool on a simulated one-GPU machine, an LLM whose "llama-server" records its command
 * line, a pin directory on the real /dev/shm tmpfs (a private temporary one), small fake model files.
 */
describe.skipIf(!shmIsTmpfs)('preload routes and pinned loads, end to end', () => {
  let app: App;
  let home: string;
  let pinDir: string;
  let port = 0;
  let argsFile: string;
  let gguf: string;
  let admin: string;
  let viewer: string;
  const call = (path: string, options: CallOptions = {}): Promise<TestResponse> => rawRequest(port, path, options);

  beforeAll(async () => {
    for (let candidate = 7710; candidate < 7720 && !port; candidate += 1) if (await portFree(candidate)) port = candidate;
    if (!port) throw new Error('no free port in 7710-7719');
    home = tempHome();
    pinDir = mkdtempSync('/dev/shm/moonpie-preload-test-');
    gguf = join(home, 'tiny.gguf');
    writeFileSync(gguf, Buffer.alloc(3 * 2 ** 20, 5));
    argsFile = join(home, 'llama-args.txt');
    const wrapper = join(home, 'llama-wrapper');
    writeFileSync(wrapper, `#!/bin/sh\nprintf '%s\\n' "$@" > "${argsFile}"\nexec "${process.execPath}" "${FAKE_LLAMA}" "$@"\n`);
    chmodSync(wrapper, 0o755);
    const config: ConfigInput = {
      listeners: [{ name: 'main', host: '127.0.0.1', port, profile: 'full' }],
      models: { llm: [{ id: 'tiny', type: 'llama-server', binary: wrapper, gguf, home: [0], min_replicas: 0, vram_mb: 1000, cache_ram_mb: 0 }] },
      pool: { gpus: [{ index: 0, vram_mb: 32768 }], tick_ms: 100, probe_ttl_ms: 0, min_residency_s: 0, wait_free_s: 5, models: {} },
      settings: { limits: { ip_auth_failures_per_min: 100_000, ip_rpm: 0 }, llm: { port_base: 7716, autostart: false } },
    };
    (config as Record<string, unknown>).preload = {
      on_start: false,
      models: { tiny: { mode: 'pin' } },
      pin: { dir: pinDir },
      floor: { min_free_mb: 0, min_free_pct: 0 },
      process_headroom_mb: 0,
      throttle: { pause_ms: 0 },
    };
    writeFileSync(join(home, 'config.json'), JSON.stringify(config, null, 2));
    const probe = new FakeGpuProbe([{ index: 0, totalMb: 32768, name: 'Fake V100' }]);
    probe.hostRamMb = 200000;
    const pool = createPool({ probe });
    app = await createApp({ home, log: { destination: 'silent' }, extensions: [pool.extension, createPreloadExtension(pool.scheduler)], schedulerPolicy: pool.scheduler });
    app.ctx.setup.complete();
    await app.start();
    admin = app.ctx.keys.create({ name: 'admin', scopes: ['admin', 'llm', 'monitor:read'] }, 'system').key;
    viewer = app.ctx.keys.create({ name: 'viewer', scopes: ['monitor:read'] }, 'system').key;
  });

  afterAll(async () => {
    await app?.stop();
    rmSync(home, { recursive: true, force: true });
    rmSync(pinDir, { recursive: true, force: true });
  });

  it('reports status to monitor:read and refuses changes without admin', async () => {
    const status = await call('/api/preload', { key: viewer });
    expect(status.status).toBe(200);
    expect(status.json.pin_dir).toBe(pinDir);
    expect(status.json.pin_dir_ok).toBe(true);
    expect(status.json.ram.total_mb).toBeGreaterThan(0);
    const tiny = status.json.models.find((model: { id: string }) => model.id === 'tiny');
    expect(tiny).toMatchObject({ mode: 'pin', setting: 'pin', pin_supported: true, pinned: false, size_bytes: 3 * 2 ** 20, rank: 1 });
    expect((await call('/api/preload/models/tiny/run', { key: viewer, method: 'POST' })).status).toBe(403);
    expect((await call('/api/preload/plan', { key: viewer, method: 'POST', body: {} })).status).toBe(403);
  });

  it('plans without applying', async () => {
    const plan = await call('/api/preload/plan', { key: admin, method: 'POST', body: {} });
    expect(plan.status).toBe(200);
    expect(plan.json.entries).toEqual([expect.objectContaining({ id: 'tiny', proposed: 'pin', current: 'pin' })]);
    expect(plan.json.totals.pin_budget_mb).toBeGreaterThan(0);
  });

  it('pins on demand, and the replica is started from the RAM copy', async () => {
    const run = await call('/api/preload/models/tiny/run', { key: admin, method: 'POST' });
    expect(run.status).toBe(202);
    await waitFor(async () => (await call('/api/preload', { key: admin })).json.models[0].pinned === true, 10_000, 'pinned');
    const status = (await call('/api/preload', { key: admin })).json;
    const copy = status.models[0].files[0].pinned_path as string;
    expect(copy.startsWith(`${pinDir}/tiny/`)).toBe(true);
    expect(readFileSync(copy).equals(readFileSync(gguf))).toBe(true);
    expect(JSON.parse(readFileSync(join(pinDir, 'index.json'), 'utf8')).copies[gguf].sha256).toMatch(/^[0-9a-f]{64}$/);

    const chat = await call('/v1/chat/completions', { key: admin, body: { model: 'tiny', messages: [{ role: 'user', content: 'hi' }], max_tokens: 3 } });
    expect(chat.status).toBe(200);
    const args = readFileSync(argsFile, 'utf8').split('\n');
    expect(args[args.indexOf('-m') + 1]).toBe(copy);
    await waitFor(async () => (await call('/api/preload', { key: admin })).json.load_times.length > 0, 5000, 'load recorded');
    expect((await call('/api/preload', { key: admin })).json.load_times[0]).toMatchObject({ model: 'tiny', source: 'pinned', ok: true });
  });

  it('changing the mode releases the copy; the next start uses the disk path', async () => {
    const patched = await call('/api/preload/models/tiny', { key: admin, method: 'PATCH', body: { mode: 'warm' } });
    expect(patched.status).toBe(200);
    expect(patched.json).toMatchObject({ id: 'tiny', setting: 'warm', mode: 'warm', pinned: false });
    expect(existsSync(join(pinDir, 'tiny'))).toBe(false);
    expect(app.ctx.config.value as unknown).toMatchObject({ preload: { models: { tiny: { mode: 'warm' } } } });
  });

  it('validates the section through PATCH /api/settings and describes it in the schema', async () => {
    const bad = await call('/api/settings', { key: admin, method: 'PATCH', body: { preload: { floor: { min_free_mb: -5 } } } });
    expect(bad.status).toBe(400);
    const schema = await call('/api/settings/schema', { key: admin });
    expect(schema.json.schema.properties.preload.properties.pin.properties.dir.default).toBe('/dev/shm/moonpie-preload');
    expect((await call('/api/preload/models/nope', { key: admin, method: 'PATCH', body: { mode: 'pin' } })).status).toBe(404);
    expect((await call('/api/preload/apply', { key: admin, method: 'POST', body: { modes: { tiny: 'bogus' } } })).status).toBe(400);
  });

  it('applies a plan and cancels', async () => {
    const applied = await call('/api/preload/apply', { key: admin, method: 'POST', body: { modes: { tiny: 'off' }, default_mode: 'off', run: true } });
    expect(applied.status).toBe(200);
    expect(applied.json.models[0]).toMatchObject({ setting: 'off', mode: 'off' });
    expect((await call('/api/preload/cancel', { key: admin, method: 'POST' })).status).toBe(200);
    const actions = app.ctx.audit.list({ limit: 50 }).entries.map((row) => row.action);
    expect(actions).toEqual(expect.arrayContaining(['preload.apply', 'preload.model.mode', 'preload.model.run', 'preload.pin', 'preload.cancel']));
  });
});
