import { spawn } from 'node:child_process';
import { createServer } from 'node:http';
import type { AddressInfo } from 'node:net';
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { parseGpuCsv } from '../../src/pool/probe.js';
import { buildRegistry, defaultWorkersDir } from '../../src/pool/registry.js';
import { cleanupOrphans, cleanupShm, processStartTime } from '../../src/pool/scheduler.js';
import { parsePoolConfig } from '../../src/pool/config.js';
import { ConfigSchema } from '@moonpie/shared';
import { FAKE_LLAMA, WORKER_PYTHON, fakeModel, machineModels, png, startGenServer, waitJob, type GenServer } from '../generators/helpers.js';
import { CHAT, waitFor } from '../helpers.js';

const alive = (pid: number): boolean => existsSync(`/proc/${pid}`);
const managedLlm = (id: string, extra: { min_replicas?: number; max_replicas?: number; idle_ttl_s?: number } = {}) => ({ id, type: 'llama-server' as const, binary: FAKE_LLAMA, gguf: `/models/${id}.gguf`, parallel: 2, ctx_per_slot: 4096, home: [0], vram_mb: 30000, ...extra });

describe('GPU probe and registry', () => {
  it('parses nvidia-smi output and attributes processes to GPUs', () => {
    const gpus = '0, Tesla V100-PCIE-32GB, GPU-aaa, 32768, 30701\n1, Tesla V100-PCIE-32GB, GPU-bbb, 32768, 20099\n';
    const apps = 'GPU-aaa, 3251, 1430\nGPU-aaa, 3484, 28858\nGPU-bbb, 1381641, 19672\n';
    expect(parseGpuCsv(gpus, apps)).toEqual([
      { index: 0, name: 'Tesla V100-PCIE-32GB', totalMb: 32768, usedMb: 30701, processes: [{ pid: 3251, usedMb: 1430 }, { pid: 3484, usedMb: 28858 }] },
      { index: 1, name: 'Tesla V100-PCIE-32GB', totalMb: 32768, usedMb: 20099, processes: [{ pid: 1381641, usedMb: 19672 }] },
    ]);
    expect(parseGpuCsv(gpus, null)[0]!.processes).toBeNull();
    expect(parseGpuCsv('garbage\n', '')).toEqual([]);
  });

  it('builds the registry of this machine from the real worker manifests', () => {
    const pool = parsePoolConfig({
      externals: [{ id: 'openjev', gpu: 3, vram_mb: 4600 }],
      llm: { 'qwen3.8-27b': { eligible: [0, 1, 2] } },
      models: { image: {}, cutout: {}, '3d': {}, '3d-post': {}, sound: {}, 'sound-sa3': {}, video: { pairs: [[2, 1]] }, avatar: {}, voice: {}, missing: {} },
    });
    const config = ConfigSchema.parse({ models: { llm: [{ id: 'qwen3.8-27b', type: 'llama-server', gguf: '/x.gguf', home: [0], vram_mb: 30000, parallel: 4, min_replicas: 1, max_replicas: 3 }, { id: 'qwen3.8-27b-uncensored', type: 'llama-server', gguf: '/y.gguf', home: [0], vram_mb: 30000 }] } });
    const registry = buildRegistry(config, pool, { gpus: [0, 1, 2, 3], activated: new Set() });
    expect(registry.problems.map((problem) => problem.model)).toEqual(['missing']);
    const m = registry.models;
    expect(m['qwen3.8-27b']).toMatchObject({ kind: 'llm', home: [0], eligible: [0, 1, 2], minReplicas: 1, maxReplicas: 3, capacity: 4, vramMb: 30000 });
    // Only the default model keeps a minimum; the other LLM loads on demand.
    expect(m['qwen3.8-27b-uncensored']).toMatchObject({ minReplicas: 0, maxReplicas: 1, eligible: [0, 1, 2, 3] });
    expect(m['3d']).toMatchObject({ kind: '3d', home: [1], eligible: [1, 2, 3, 0], vramMb: 30000, vramByGpu: { 1: 24000, 3: 22000 }, priority: 100, idleTtlS: 0 });
    expect(m['3d-post']).toMatchObject({ gpusPerReplica: 0, eligible: [], maxReplicas: 1 });
    expect(m.image).toMatchObject({ home: [2], vramMb: 22500, priority: 90 });
    expect(m.cutout).toMatchObject({ home: [2], vramMb: 3000 });
    expect(m.sound).toMatchObject({ home: [3], vramMb: 15500 });
    expect(m['sound-sa3']).toMatchObject({ home: [3], vramMb: 3000 });
    expect(m.video).toMatchObject({ home: [], eligible: [2, 1], gpusPerReplica: 2, pairs: [[2, 1]], soloAfterS: 180, hostRamMb: 62000, idleTtlS: 1800, maxReplicas: 1, vramByGpu: { 1: 24000 } });
    // On-demand models have no home (their manifest's home GPU is only the first choice), as in the legacy pool.
    expect(m.avatar).toMatchObject({ home: [], eligible: [1, 2], vramMb: 14000, idleTtlS: 180, maxReplicas: 1 });
    // Voice scales out to three replicas, one job each (its `pool_capacity`), so a backlog queues and spreads.
    expect(m.voice).toMatchObject({ home: [], eligible: [1, 2, 3], vramMb: 10000, idleTtlS: 180, maxReplicas: 3, capacity: 1 });
    expect(m['3d']!.hostRamMb).toBe(30000);
    expect(m.openjev).toMatchObject({ external: true, home: [3], vramMb: 4600 });
    // The avatar brings its voice worker along on the same GPU; the 3D post worker is its own (CPU) model.
    expect(registry.workers.avatar!.companions).toEqual(['voice']);
    expect(registry.workers['3d']!.companions).toEqual([]);
    expect(registry.workers.video!.unloadExits).toBe(true);
    expect(registry.workers.image!.args[0]).toBe(join(defaultWorkersDir(), 'image/worker.py'));
    expect(registry.workers.voice!.env.LD_LIBRARY_PATH).not.toContain('${ENV}');
    // On a machine with two GPUs the models that cannot live there are reported, not half-registered.
    const small = buildRegistry(config, pool, { gpus: [0, 1], activated: new Set() });
    expect(small.models.image).toMatchObject({ home: [], eligible: [1, 0] });
    expect(small.models.openjev).toBeUndefined();
  });
});

describe('orphan cleanup', () => {
  it('kills process groups left by a previous run, but never a pid that was reused', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'moonpie-orphans-'));
    const file = join(dir, 'pool-children.json');
    const child = spawn(process.execPath, ['-e', 'require("node:child_process").spawn(process.execPath, ["-e", "setInterval(()=>{},1000)"], {stdio:"inherit"}); setInterval(()=>{},1000)'], { detached: true, stdio: 'ignore' });
    child.unref();
    const bystander = spawn(process.execPath, ['-e', 'setInterval(()=>{},1000)'], { detached: true, stdio: 'ignore' });
    bystander.unref();
    try {
      await waitFor(() => processStartTime(child.pid!) !== null && processStartTime(bystander.pid!) !== null);
      writeFileSync(file, JSON.stringify([{ id: 'worker-image-gpu2', pid: child.pid, start: processStartTime(child.pid!) }, { id: 'reused', pid: bystander.pid, start: '12345' }, { id: 'gone', pid: 4_000_000, start: '1' }]));
      expect(await cleanupOrphans(file, 3000)).toEqual(['worker-image-gpu2']);
      await waitFor(() => !alive(child.pid!));
      expect(alive(bystander.pid!)).toBe(true);
      expect(existsSync(file)).toBe(false);
      expect(await cleanupOrphans(file)).toEqual([]);
    } finally {
      try {
        process.kill(-bystander.pid!, 'SIGKILL');
        process.kill(-child.pid!, 'SIGKILL');
      } catch {
        // already gone
      }
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it('removes stale /dev/shm/moonpie-* files only', () => {
    const dir = mkdtempSync(join(tmpdir(), 'moonpie-shm-'));
    writeFileSync(join(dir, 'moonpie-video-123-a.safetensors'), 'x');
    writeFileSync(join(dir, 'someone-else'), 'x');
    expect(cleanupShm(dir)).toEqual(['moonpie-video-123-a.safetensors']);
    expect(existsSync(join(dir, 'someone-else'))).toBe(true);
    rmSync(dir, { recursive: true, force: true });
  });
});

describe('the scheduler driving real processes on a simulated machine', () => {
  let server: GenServer;
  afterEach(async () => {
    await server?.close();
  });

  it('snapshot, admin routes, audit log, and tunables persisted in config.json', async () => {
    server = await startGenServer({ pool: { externals: [{ id: 'openjev', gpu: 3, vram_mb: 4600 }] } });
    const admin = server.createKey({ name: 'admin', scopes: ['admin'] }).key;
    const reader = server.createKey({ name: 'reader', scopes: ['monitor:read'] }).key;
    const user = server.createKey({ name: 'user', scopes: ['images'] }).key;

    const empty = await server.call('/api/pool', { key: reader });
    expect(empty.status).toBe(200);
    expect(empty.json.gpus.map((gpu: { index: number; vram_total_mb: number }) => [gpu.index, gpu.vram_total_mb])).toEqual([[0, 32768], [1, 32768], [2, 32768], [3, 32768]]);
    // The external reservation is on GPU 3 from the start and is never anything but reserved.
    expect(empty.json.gpus[3]).toMatchObject({ vram_reserved_mb: 4600, vram_free_mb: 28168, residents: ['openjev@gpu3'], reservations: [{ model: 'openjev', vram_mb: 4600, external: true }] });
    expect(empty.json.models.find((model: { id: string }) => model.id === 'video')).toMatchObject({ kind: 'video', gpus_per_replica: 2, eligible: [2, 1], healthy: true, pinned: false });
    expect(empty.json.queues.map((queue: { model: string }) => queue.model).sort()).toEqual(['3d', '3d-post', 'avatar', 'cutout', 'image', 'sound', 'sound-post', 'sound-sa3', 'video', 'voice']);
    expect((await server.call('/api/pool', { key: user })).status).toBe(403);
    expect((await server.call('/api/pool')).status).toBe(401);
    for (const path of ['/api/pool/models/image/load', '/api/pool/gpus/1/drain']) expect((await server.call(path, { key: reader, method: 'POST' })).status).toBe(403);

    // load = pin: the model is loaded with no job and kept.
    const load = await server.call('/api/pool/models/image/load', { key: admin, method: 'POST' });
    expect(load.json).toEqual({ ok: true, model: 'image', pinned: true });
    await waitFor(() => server.pool.scheduler.snapshot().replicas.some((replica) => replica.id === 'image@gpu2' && replica.state === 'ready'), 8000, 'image to load');
    const loaded = (await server.call('/api/pool', { key: reader })).json;
    expect(loaded.replicas[0]).toMatchObject({ id: 'image@gpu2', model: 'image', kind: 'image', gpus: [2], state: 'ready', borrowed: false, capacity: 1, busy: 0, cause: 'pinned by an admin', jobs: [] });
    expect(loaded.replicas[0].pid).toBeGreaterThan(1);
    expect(loaded.gpus[2]).toMatchObject({ vram_reserved_mb: 22500, vram_free_mb: 10268, residents: ['image@gpu2'] });
    expect(loaded.switches[0]).toMatchObject({ model: 'image', gpu: 2, action: 'load', cause: 'pinned by an admin', ok: true, replica: 'image@gpu2' });
    expect(loaded.switches[0].detail).toMatchObject({ gpus: [2], from: [], unload_ms: 0 });
    expect(loaded.switches[0].duration_ms).toBeGreaterThan(100);
    expect(loaded.models.find((model: { id: string }) => model.id === 'image').pinned).toBe(true);
    // The children registry on disk names the worker, for cleanup after a crash.
    const children = JSON.parse(readFileSync(join(server.home, 'state', 'pool-children.json'), 'utf8'));
    expect(children).toEqual([{ id: 'worker-image-gpu2', pid: loaded.replicas[0].pid, start: processStartTime(loaded.replicas[0].pid) }]);
    expect((await server.call('/api/services', { key: admin })).json.services.map((service: { id: string; kind: string }) => [service.id, service.kind])).toContainEqual(['worker-image-gpu2', 'worker:image']);

    // drain: the GPU is emptied and nothing is placed there; the pinned model moves to its next eligible GPU.
    expect((await server.call('/api/pool/gpus/2/drain', { key: admin, method: 'POST' })).json).toEqual({ ok: true, gpu: 2, draining: true });
    await waitFor(() => server.pool.scheduler.snapshot().replicas.some((replica) => replica.id === 'image@gpu1' && replica.state === 'ready'), 8000, 'image to move');
    const drained = (await server.call('/api/pool', { key: reader })).json;
    expect(drained.gpus[2]).toMatchObject({ draining: true, residents: [] });
    expect(drained.replicas.find((replica: { id: string }) => replica.id === 'image@gpu1')).toMatchObject({ borrowed: true });
    expect(drained.switches.map((entry: { action: string; cause: string }) => `${entry.action}: ${entry.cause}`)).toContain('unload: GPU 2 is being drained');
    expect((await server.call('/api/pool/gpus/9/drain', { key: admin, method: 'POST' })).status).toBe(404);
    expect((await server.call('/api/pool/gpus/2/resume', { key: admin, method: 'POST' })).json).toEqual({ ok: true, gpu: 2, draining: false });

    // unload = unpin and unload.
    const unload = await server.call('/api/pool/models/image/unload', { key: admin, method: 'POST' });
    expect(unload.json).toMatchObject({ ok: true, pinned: false, unloading: ['image@gpu1'] });
    await waitFor(() => server.pool.scheduler.snapshot().replicas.length === 0, 8000, 'image to unload');
    expect(alive(loaded.replicas[0].pid)).toBe(false);
    expect((await server.call('/api/pool/models/openjev/unload', { key: admin, method: 'POST' })).status).toBe(409);
    expect((await server.call('/api/pool/models/nope/load', { key: admin, method: 'POST' })).status).toBe(404);

    // PATCH a model and the tunables: applied at once and written to config.json.
    const patched = await server.call('/api/pool/models/cutout', { key: admin, method: 'PATCH', body: { min_replicas: 1, vram_mb: 2500 } });
    expect(patched.json.model).toMatchObject({ id: 'cutout', min_replicas: 1, vram_mb: 2500 });
    await waitFor(() => server.pool.scheduler.snapshot().replicas.some((replica) => replica.id === 'cutout@gpu2' && replica.state === 'ready'), 8000, 'cutout min replica');
    expect((await server.call('/api/pool/models/cutout', { key: admin, method: 'PATCH', body: { nonsense: 1 } })).status).toBe(400);
    const tunables = await server.call('/api/pool', { key: admin, method: 'PATCH', body: { max_service_s: 120, min_residency_s: 5, load_retry: { max_failures: 5 } } });
    expect(tunables.json.tunables).toMatchObject({ max_service_s: 120, min_residency_s: 5, load_retry: { max_failures: 5 } });
    // Wire names are those of config.pool: no camelCase key, and what GET reports PATCH accepts back unchanged.
    expect(Object.keys(tunables.json.tunables).every((name) => /^[a-z0-9_]+$/.test(name))).toBe(true);
    expect((await server.call('/api/pool', { key: admin, method: 'PATCH', body: tunables.json.tunables })).status).toBe(200);
    const onDisk = JSON.parse(readFileSync(join(server.home, 'config.json'), 'utf8'));
    expect(onDisk.pool).toMatchObject({ max_service_s: 120, min_residency_s: 5, drained: [], pinned: [], load_retry: { max_failures: 5 } });
    expect(onDisk.pool.models.cutout).toMatchObject({ min_replicas: 1, vram_mb: 2500 });
    expect((await server.call('/api/pool', { key: admin, method: 'PATCH', body: { tick_ms: 1 } })).status).toBe(400);
    const audit = server.app.ctx.db.all<{ action: string; target: string | null }>("SELECT action, target FROM audit_log WHERE action LIKE 'pool.%' ORDER BY id");
    expect(audit.map((row) => `${row.action} ${row.target ?? ''}`.trim())).toEqual(['pool.model.load image', 'pool.gpu.drain 2', 'pool.gpu.resume 2', 'pool.model.unload image', 'pool.model.update cutout', 'pool.update', 'pool.update']);
    expect((await server.call('/api/pool/switches?limit=2', { key: reader })).json.switches).toHaveLength(2);
  });

  it('evicts an idle model for a waiting job, reports why a job waits, and logs every switch with durations', async () => {
    // One GPU: image and 3D cannot be loaded together.
    server = await startGenServer({ gpus: 1, models: { image: fakeModel({ kind: 'image', home: [0], vram_mb: 22500, files: [{ name: 'image.png' }] }), '3d': fakeModel({ kind: '3d', home: [0], vram_mb: 24000, files: [{ name: 'mesh.npz' }], duration_s: 1.5 }) } });
    const { key } = server.createKey({});
    const image = await server.call('/v1/images/generations', { key, body: { prompt: 'first' } });
    await waitJob(server, key, image.json.id);
    const asset = await server.call('/v1/assets', { key, body: { image_base64: png().toString('base64') } });
    expect(asset.status, asset.text).toBe(202);
    await waitJob(server, key, asset.json.id, { until: (job) => job.state === 'running' });
    // While 3D runs, an image job has to wait, and says why.
    const waiting = await server.call('/v1/images/generations', { key, body: { prompt: 'second' } });
    const seen = await waitJob(server, key, waiting.json.id, { until: (job) => job.waiting_reason !== null || job.state === 'succeeded' });
    expect(seen.waiting_reason).toMatch(/^waiting for GPU 0: 3d (busy \(1 job\)|is finishing 1 job)/);
    expect((await server.call('/api/pool', { key: server.createKey({ scopes: ['admin'] }).key })).json.queues.find((queue: { model: string }) => queue.model === 'image')).toMatchObject({ waiting: 1, waiting_reason: seen.waiting_reason });
    expect((await waitJob(server, key, asset.json.id)).state).toBe('succeeded');
    expect((await waitJob(server, key, waiting.json.id)).state).toBe('succeeded');

    const log = server.pool.scheduler.switches().reverse().map((entry) => ({ action: entry.action, model: entry.model, ok: entry.ok, cause: entry.cause, from: entry.detail?.from }));
    expect(log).toEqual([
      { action: 'load', model: 'image', ok: true, cause: 'job waiting', from: [] },
      { action: 'evict', model: 'image', ok: true, cause: 'evict: 3d needs GPU 0', from: undefined },
      { action: 'load', model: '3d', ok: true, cause: 'evict: 3d needs GPU 0 (job waiting); image idle', from: ['image'] },
      { action: 'evict', model: '3d', ok: true, cause: expect.stringMatching(/^(evict: image needs GPU 0|rotation: 3d drained for image)/), from: undefined },
      { action: 'load', model: 'image', ok: true, cause: expect.stringMatching(/image/), from: ['3d'] },
    ]);
    const swap = server.pool.scheduler.switches().find((entry) => entry.model === '3d' && entry.action === 'load')!;
    expect(swap.detail).toMatchObject({ gpus: [0] });
    expect(swap.detail!.unload_ms).toBeGreaterThan(0);
    expect(swap.detail!.load_ms).toBeGreaterThan(100);
    // The 3D job was never cut off: it ran its full time.
    const finished = (await server.call(`/v1/jobs/${asset.json.id}`, { key })).json;
    expect(finished.finished_at - finished.started_at).toBeGreaterThanOrEqual(1.4);
  });

  it('treats VRAM used by other processes as unavailable', async () => {
    server = await startGenServer();
    const { key } = server.createKey({});
    server.probe.foreign = { 2: 20000 };
    const image = await server.call('/v1/images/generations', { key, body: { prompt: 'elsewhere' } });
    const job = await waitJob(server, key, image.json.id);
    expect(job).toMatchObject({ state: 'succeeded', gpu: 1 });
    const snapshot = server.pool.scheduler.snapshot();
    expect(snapshot.gpus[2]).toMatchObject({ vram_foreign_mb: 20000, vram_free_mb: 12768, vram_used_mb: 20000 });
    // With every card taken the job waits and says what is in the way.
    server.probe.foreign = { 0: 30000, 1: 30000, 2: 30000, 3: 30000 };
    const sound = await server.call('/v1/sounds', { key, body: { prompt: 'no room' } });
    const waiting = await waitJob(server, key, sound.json.id, { until: (current) => current.waiting_reason !== null });
    expect(waiting.waiting_reason).toMatch(/GPU 3 has 2768 MiB usable \(30000 MiB used by other processes\); sound needs 15500 MiB/);
    server.probe.foreign = {};
    expect((await waitJob(server, key, sound.json.id)).state).toBe('succeeded');
  });

  it('a failed load: rollback, avoid the GPU, retry elsewhere', async () => {
    // A worker that cannot load on GPU 2 (and only there).
    const dir = mkdtempSync(join(tmpdir(), 'moonpie-wrapper-'));
    const wrapper = join(dir, 'python-fails-on-gpu2');
    writeFileSync(wrapper, `#!/bin/sh\nif [ "$CUDA_VISIBLE_DEVICES" = "2" ]; then exec ${WORKER_PYTHON} "$@" --fail-load "CUDA out of memory (injected)"; else exec ${WORKER_PYTHON} "$@"; fi\n`, { mode: 0o755 });
    const image = fakeModel({ kind: 'image', home: [2], eligible: [2, 1], vram_mb: 22500, files: [{ name: 'image.png' }] });
    (image.spawn as { cmd: string }).cmd = wrapper;
    server = await startGenServer({ models: { image, cutout: machineModels({ cutout: { min_replicas: 1 } }).cutout }, pool: { load_retry: { max_failures: 3, backoff_s: 0.5, avoid_gpu_s: 60, unhealthy_retry_s: 0 } } });
    const { key } = server.createKey({});
    const created = await server.call('/v1/images/generations', { key, body: { prompt: 'second try' } });
    const waiting = await waitJob(server, key, created.json.id, { until: (job) => /retrying image in/.test(job.waiting_reason ?? '') || job.state === 'succeeded' });
    expect(waiting.waiting_reason).toMatch(/retrying image in \d+ s after a failed load \(image failed to load: .*CUDA out of memory \(injected\)/);
    const snapshot = server.pool.scheduler.snapshot();
    expect(snapshot.gpus[2]!.avoid!.image).toBeGreaterThan(Date.now() / 1000 + 30);
    // Rolled back: nothing of the failed load is left on the GPU (the model that lives there is untouched).
    expect(snapshot.gpus[2]!.residents).toEqual(['cutout@gpu2']);
    expect(snapshot.models!.find((model) => model.id === 'image')).toMatchObject({ healthy: true, failures: 1 });
    expect(snapshot.models!.find((model) => model.id === 'image')!.retry_at).toBeGreaterThan(Date.now() / 1000);
    // After the back-off it is loaded on the next eligible GPU, not on the one that just failed.
    const job = await waitJob(server, key, created.json.id, { timeoutMs: 30000 });
    expect(job).toMatchObject({ state: 'succeeded', gpu: 1 });
    const loads = server.pool.scheduler.switches().reverse().filter((entry) => entry.action === 'load' && entry.model === 'image');
    expect(loads.map((entry) => [entry.gpu, entry.ok])).toEqual([[2, false], [1, true]]);
    expect(String(loads[0]!.detail!.error)).toContain('CUDA out of memory (injected)');
    expect(loads[1]!.time - loads[0]!.time).toBeGreaterThanOrEqual(0.5);
    expect(server.pool.scheduler.snapshot().models!.find((model) => model.id === 'image')).toMatchObject({ healthy: true, failures: 0 });
    rmSync(dir, { recursive: true, force: true });
  });

  it('SEC-14: a worker whose port another process answers on is never loaded, and that process never sees the token', async () => {
    const seen: { method: string; path: string; token: boolean }[] = [];
    const squatter = createServer((req, res) => {
      seen.push({ method: req.method ?? '', path: req.url ?? '', token: req.headers['x-moonpie-worker-token'] !== undefined });
      res.writeHead(200, { 'content-type': 'application/json' }).end(JSON.stringify({ ok: true, state: 'ready', load: { status: 'loaded' } }));
    });
    await new Promise<void>((resolve) => squatter.listen(0, '127.0.0.1', resolve));
    const port = (squatter.address() as AddressInfo).port;
    try {
      const image = fakeModel({ kind: 'image', home: [2], eligible: [2], vram_mb: 22500, files: [{ name: 'image.png' }] });
      server = await startGenServer({ models: { image }, pool: { load_retry: { max_failures: 1, backoff_s: 60, avoid_gpu_s: 0, unhealthy_retry_s: 0 } } });
      // The race: the port was free when checked and taken before the worker bound it.
      (server.pool.scheduler as unknown as { allocatePort(): Promise<number> }).allocatePort = async () => port;
      const { key } = server.createKey({});
      const created = await server.call('/v1/images/generations', { key, body: { prompt: 'never here' } });
      expect(created.status, created.text).toBe(202);
      await waitFor(() => server.pool.scheduler.switches().some((entry) => entry.action === 'load' && entry.model === 'image' && !entry.ok), 20_000, 'the failed load');
      expect(server.pool.scheduler.snapshot().gpus[2]!.residents).toEqual([]);
      expect(seen.length).toBeGreaterThan(0);
      expect(seen.some((request) => request.token)).toBe(false);
      expect(seen.every((request) => request.method === 'GET' && request.path.startsWith('/health'))).toBe(true);
      expect(server.app.ctx.supervisor.list().filter((child) => child.kind === 'worker:image').every((child) => child.state !== 'running')).toBe(true);
    } finally {
      await new Promise((resolve) => squatter.close(resolve));
    }
  }, 40_000);

  it('marks a model unhealthy after N failed loads, fails its queue with the reason, and recovers on an admin load', async () => {
    const broken = fakeModel({ kind: 'image', home: [2], eligible: [2], vram_mb: 22500, files: [{ name: 'image.png' }], args: ['--fail-load', 'weights are corrupt'] });
    server = await startGenServer({ models: { image: broken, sound: machineModels().sound }, pool: { load_retry: { max_failures: 2, backoff_s: 0.1, avoid_gpu_s: 0, unhealthy_retry_s: 0 } } });
    const { key } = server.createKey({});
    const admin = server.createKey({ name: 'admin', scopes: ['admin'] }).key;
    const created = await server.call('/v1/images/generations', { key, body: { prompt: 'never loads' } });
    const job = await waitJob(server, key, created.json.id, { timeoutMs: 20000 });
    expect(job).toMatchObject({ state: 'failed', error: { code: 'model_unavailable' } });
    expect(job.error.message).toMatch(/image failed to load 2 times in a row; last error: image failed to load: .*weights are corrupt/);
    const model = (await server.call('/api/pool', { key: admin })).json.models.find((entry: { id: string }) => entry.id === 'image');
    expect(model).toMatchObject({ healthy: false, failures: 2 });
    expect(model.reason).toMatch(/weights are corrupt/);
    expect(server.pool.scheduler.switches().filter((entry) => entry.action === 'load' && !entry.ok)).toHaveLength(2);
    // New jobs are refused at once with the reason, instead of queueing for a model that cannot load.
    const refused = await server.call('/v1/images/generations', { key, body: { prompt: 'x' } });
    expect(refused.status).toBe(503);
    expect(refused.json.error).toMatchObject({ code: 'model_unavailable' });
    expect(refused.json.error.message).toMatch(/image is not available: .*weights are corrupt/);
    expect((await server.call('/health', { port: server.studio.images })).json).toMatchObject({ ok: false, model_state: 'failed' });
    // Other models are unaffected.
    const sound = await server.call('/v1/sounds', { key, body: { prompt: 'still fine' } });
    expect((await waitJob(server, key, sound.json.id)).state).toBe('succeeded');
    // An admin load clears the mark and tries again.
    await server.call('/api/pool/models/image/load', { key: admin, method: 'POST' });
    expect(server.pool.scheduler.snapshot().models!.find((entry) => entry.id === 'image')!.healthy).toBe(true);
    expect((await server.call('/v1/images/generations', { key, body: { prompt: 'x' } })).status).toBe(202);
  });

  it('parks a model that supports it instead of stopping its process, and reloads it in a moment', async () => {
    const models = { image: fakeModel({ kind: 'image', home: [0], vram_mb: 22500, files: [{ name: 'image.png' }], args: ['--load-seconds', '1.5'], extra: { park: true } }), '3d': fakeModel({ kind: '3d', home: [0], vram_mb: 24000, files: [{ name: 'mesh.npz' }] }) };
    server = await startGenServer({ gpus: 1, models });
    const { key } = server.createKey({});
    const first = await waitJob(server, key, (await server.call('/v1/images/generations', { key, body: { prompt: 'cold' } })).json.id, { timeoutMs: 20000 });
    const pid = server.pool.scheduler.snapshot().replicas[0]!.pid!;
    const asset = await server.call('/v1/assets', { key, body: { image_base64: png().toString('base64') } });
    expect((await waitJob(server, key, asset.json.id, { timeoutMs: 20000 })).state).toBe('succeeded');
    // The image worker left the GPU but its process is still there, weights in RAM.
    expect(server.pool.scheduler.snapshot().replicas.map((replica) => replica.id)).toEqual(['3d@gpu0']);
    expect(alive(pid)).toBe(true);
    expect(server.pool.scheduler.switches().find((entry) => entry.action === 'evict' && entry.model === 'image')!.detail).toMatchObject({ parked: true });
    const second = await waitJob(server, key, (await server.call('/v1/images/generations', { key, body: { prompt: 'warm' } })).json.id, { timeoutMs: 20000 });
    expect(second.state).toBe('succeeded');
    expect(server.pool.scheduler.snapshot().replicas.find((replica) => replica.model === 'image')!.pid).toBe(pid);
    const loads = server.pool.scheduler.switches().reverse().filter((entry) => entry.action === 'load' && entry.model === 'image').map((entry) => Number(entry.detail!.load_ms));
    expect(loads[0]).toBeGreaterThan(1400);
    expect(loads[1]).toBeLessThan(900);
    expect(first.state).toBe('succeeded');
    await server.close();
    expect(alive(pid)).toBe(false);
    server = undefined as unknown as GenServer;
  });

  it('ends a parked worker whose leftover VRAM blocks the load that evicted it, instead of failing the load', async () => {
    const models = { image: fakeModel({ kind: 'image', home: [0], vram_mb: 22500, files: [{ name: 'image.png' }], extra: { park: true } }), '3d': fakeModel({ kind: '3d', home: [0], vram_mb: 24000, files: [{ name: 'mesh.npz' }] }) };
    server = await startGenServer({ gpus: 1, models, pool: { wait_free_s: 30 } });
    const { key } = server.createKey({});
    expect((await waitJob(server, key, (await server.call('/v1/images/generations', { key, body: { prompt: 'cold' } })).json.id, { timeoutMs: 20000 })).state).toBe('succeeded');
    const pid = server.pool.scheduler.snapshot().replicas[0]!.pid!;
    // A parked worker keeps its CUDA context and cache on the card: 12 GB here, which leaves 3D short of 24 GB.
    server.probe.ours = { 0: [{ pid, usedMb: 12000 }] };
    const gone = setInterval(() => {
      if (!alive(pid)) server.probe.ours = {};
    }, 20);
    try {
      const started = Date.now();
      const asset = await server.call('/v1/assets', { key, body: { image_base64: png().toString('base64') } });
      expect((await waitJob(server, key, asset.json.id, { timeoutMs: 20000 })).state).toBe('succeeded');
      // No wait for `wait_free_s` and no failed load: the parked process was ended and 3D loaded where it was asked to.
      expect(Date.now() - started).toBeLessThan(15000);
      expect(alive(pid)).toBe(false);
      expect(server.pool.scheduler.switches().filter((entry) => entry.action === 'load' && !entry.ok)).toEqual([]);
      expect(server.pool.scheduler.snapshot().replicas.map((replica) => replica.id)).toEqual(['3d@gpu0']);
    } finally {
      clearInterval(gone);
    }
  });

  it('does not avoid a GPU whose VRAM was not given back in time, so the model does not move to other GPUs', async () => {
    const models = { image: fakeModel({ kind: 'image', home: [0], vram_mb: 22500, files: [{ name: 'image.png' }] }), '3d': fakeModel({ kind: '3d', home: [0], vram_mb: 24000, files: [{ name: 'mesh.npz' }] }) };
    server = await startGenServer({ gpus: 1, models, pool: { wait_free_s: 0.5, load_retry: { max_failures: 5, backoff_s: 0.2, avoid_gpu_s: 600, unhealthy_retry_s: 0 } } });
    const { key } = server.createKey({});
    expect((await waitJob(server, key, (await server.call('/v1/assets', { key, body: { image_base64: png().toString('base64') } })).json.id, { timeoutMs: 20000 })).state).toBe('succeeded');
    // 3D's process is gone after the eviction, but the driver still shows 12 GB of it in use (a late release).
    const pid = server.pool.scheduler.snapshot().replicas[0]!.pid!;
    server.probe.ours = { 0: [{ pid, usedMb: 12000 }] };
    const job = await server.call('/v1/images/generations', { key, body: { prompt: 'x' } });
    const failedLoad = () => server.pool.scheduler.switches().find((entry) => entry.action === 'load' && entry.model === 'image' && !entry.ok);
    await waitFor(() => failedLoad() !== undefined, 10000, 'the failed load');
    expect(failedLoad()!.detail!.error).toMatch(/GPU 0 has only/);
    server.probe.ours = {};
    // Before: GPU 0 was avoided for avoid_gpu_s (600 s here), which on a bigger machine sent the model to another GPU
    // group and evicted whoever lived there. Now it loads on GPU 0 as soon as the memory is back.
    expect((await waitJob(server, key, job.json.id, { timeoutMs: 20000 })).state).toBe('succeeded');
    expect(server.pool.scheduler.switches().find((entry) => entry.action === 'load' && entry.model === 'image' && entry.ok)).toMatchObject({ gpu: 0 });
  });

  it('owns the LLM replicas: minimum at home, scale-out under load, scale-in, and model swap', async () => {
    server = await startGenServer({
      gpus: 2,
      models: {},
      llm: { llm: [managedLlm('main', { min_replicas: 1, max_replicas: 2 }), managedLlm('alt', { idle_ttl_s: 1 })], default_llm: 'main' },
      pool: { scale_in_idle_s: 1, scale_out_wait_s: 0.2, llm: { main: { eligible: [0, 1] }, alt: { eligible: [0, 1] } } },
      settings: { llm: { autostart: true, port_base: 7780 } },
    });
    const llmKey = server.createKey({ name: 'llm', scopes: ['llm'] }).key;
    await waitFor(() => server.app.ctx.replicas.listReplicas().some((replica) => replica.id === 'main@gpu0' && replica.state === 'ready'), 8000, 'the minimum replica');
    expect(server.pool.scheduler.switches()[0]).toMatchObject({ model: 'main', gpu: 0, action: 'load', cause: 'min replicas', ok: true });
    // 10 slow requests on 2 slots: the queue is deeper than the free slots, so a second replica is added on GPU 1.
    const slow = { ...CHAT, max_tokens: 20, fake_delay_ms: 60 };
    const burst = Array.from({ length: 10 }, () => server.call('/v1/chat/completions', { key: llmKey, body: { ...slow, model: 'main' } }));
    await waitFor(() => server.app.ctx.replicas.listReplicas().some((replica) => replica.id === 'main@gpu1' && replica.state === 'ready'), 8000, 'the second replica');
    expect((await Promise.all(burst)).map((response) => response.status)).toEqual(Array(10).fill(200));
    expect(server.pool.scheduler.switches().find((entry) => entry.replica === 'main@gpu1')).toMatchObject({ action: 'load', cause: 'scale out: queue deeper than free slots' });
    const snapshot = server.pool.scheduler.snapshot();
    expect(snapshot.replicas.find((replica) => replica.id === 'main@gpu1')).toMatchObject({ kind: 'llm', borrowed: true, gpus: [1] });
    expect(snapshot.llm_replicas).toHaveLength(2);
    // The queue drained: the extra replica goes back, the home one stays.
    await waitFor(() => server.app.ctx.replicas.listReplicas().length === 1, 8000, 'scale in');
    expect(server.app.ctx.replicas.listReplicas()[0]!.id).toBe('main@gpu0');
    expect(server.pool.scheduler.switches()[0]).toMatchObject({ replica: 'main@gpu1', action: 'unload', cause: 'scale in: queue drained' });

    // The second model: loaded on the idle GPU, not swapped with the first.
    const alt = await server.call('/v1/chat/completions', { key: llmKey, body: { ...CHAT, model: 'alt' } });
    expect(alt.status).toBe(200);
    expect(server.app.ctx.replicas.listReplicas().map((replica) => replica.id).sort()).toEqual(['alt@gpu1', 'main@gpu0']);
    // ...and it leaves after its idle TTL.
    await waitFor(() => server.app.ctx.replicas.listReplicas().length === 1, 8000, 'alt to unload');
    // With GPU 1 drained there is no idle GPU: the models swap on GPU 0, and the default comes back afterwards.
    server.pool.scheduler.setDrained(1, true);
    const swapped = await server.call('/v1/chat/completions', { key: llmKey, body: { ...CHAT, model: 'alt' } });
    expect(swapped.status).toBe(200);
    expect(server.pool.scheduler.switches().find((entry) => entry.replica === 'main@gpu0' && entry.action === 'evict')).toMatchObject({ cause: 'evict: alt needs GPU 0' });
    await waitFor(() => server.app.ctx.replicas.listReplicas().some((replica) => replica.id === 'main@gpu0' && replica.state === 'ready'), 10000, 'the default model to come back');
    expect(server.app.ctx.replicas.listReplicas().map((replica) => replica.id)).toEqual(['main@gpu0']);
    expect((await server.call('/v1/chat/completions', { key: llmKey, body: { ...CHAT, model: 'main' } })).status).toBe(200);
  });
});
