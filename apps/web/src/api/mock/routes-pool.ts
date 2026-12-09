/**
 * Mock pool routes (ARCHITECTURE section 8), answering as `apps/server/src/pool/index.ts` does: the snapshot, the
 * switch log, the live event feed, and the admin actions (which move the simulation). Who may call what is decided in
 * `index.ts` (`monitor:read` to look, `admin` to act), exactly as on the real server.
 */
import type { HardwareView, PoolModelPatch } from '../endpoints/pool';
import { A, N, err, json, notFound, sse } from './router';
import type { Ctx, Router } from './router';
import { recordAudit } from './state';
import type { World } from './world';

const PATCH_NUMBERS = ['vram_mb', 'host_ram_mb', 'min_replicas', 'max_replicas', 'idle_ttl_s', 'priority', 'capacity'] as const;
const PATCH_KEYS = new Set<string>([...PATCH_NUMBERS, 'enabled', 'home', 'eligible', 'park']);

export function registerPool(router: Router, world: World): void {
  /** A model the scheduler knows: a generator model or an LLM. 404 otherwise, like the real `knownModel`. */
  const knownModel = (ctx: Ctx): string | Response => {
    const id = ctx.params['id'] ?? '';
    const m = world.model(id);
    return m && !m.external ? id : notFound(`no model named ${id}`);
  };
  const gpuIndex = (ctx: Ctx): number | Response => {
    const n = Number(ctx.params['n']);
    return Number.isInteger(n) && world.gpus[n] ? n : notFound(`there is no GPU ${ctx.params['n'] ?? ''}`);
  };

  router.get('/api/pool', () => json(world.poolSnapshot()));

  router.get('/api/pool/switches', (ctx) => json({ switches: world.switchRows(Math.max(1, N(ctx.query.get('limit'), 100) || 100)) }));

  // Live feed: the snapshot first, then every switch, replica state change and change of the waiting reasons.
  router.get('/api/pool/events', (ctx) =>
    sse(ctx, (sink, onClose) => {
      const first = world.poolSnapshot();
      sink.send(first, 'snapshot');
      let lastSwitch = first.switches?.[0]?.id ?? 0;
      const states = new Map(first.replicas.map((r) => [r.id, r.state]));
      let decisions = JSON.stringify(first.decisions ?? []);
      onClose(
        world.onTick(() => {
          const s = world.poolSnapshot();
          for (const sw of [...(s.switches ?? [])].reverse()) {
            if (sw.id <= lastSwitch) continue;
            lastSwitch = sw.id;
            sink.send(sw, 'switch');
          }
          const seen = new Set<string>();
          for (const r of s.replicas) {
            seen.add(r.id);
            if (states.get(r.id) !== r.state) {
              states.set(r.id, r.state);
              sink.send(r, 'replica');
            }
          }
          for (const id of [...states.keys()]) if (!seen.has(id)) states.delete(id);
          const d = JSON.stringify(s.decisions ?? []);
          if (d !== decisions) {
            decisions = d;
            sink.send(s.decisions ?? [], 'decisions');
          }
        }),
      );
    }),
  );

  router.post('/api/pool/models/:id/load', (ctx) => {
    const id = knownModel(ctx);
    if (typeof id !== 'string') return id;
    world.pinned.add(id);
    world.loadModel(id);
    recordAudit('pool.model.load', id);
    return json({ ok: true, model: id, pinned: true });
  });

  router.post('/api/pool/models/:id/unload', (ctx) => {
    const id = knownModel(ctx);
    if (typeof id !== 'string') return id;
    const replicas = world.replicas.filter((r) => r.model.id === id && r.state !== 'draining').map((r) => r.id);
    world.pinned.delete(id);
    world.unloadModel(id);
    recordAudit('pool.model.unload', id, { replicas });
    return json({ ok: true, model: id, pinned: false, unloading: replicas });
  });

  for (const action of ['drain', 'resume'] as const) {
    router.post(`/api/pool/gpus/:n/${action}`, (ctx) => {
      const n = gpuIndex(ctx);
      if (typeof n !== 'number') return n;
      world.setGpuDraining(n, action === 'drain');
      recordAudit(`pool.gpu.${action}`, String(n));
      return json({ ok: true, gpu: n, draining: action === 'drain' });
    });
  }

  // Settings → Hardware: the demo machine's cards are NVIDIA V100s, everything runs; "Enable anyway" is remembered.
  const forced = new Set<string>();
  const hardwareView = (): HardwareView => ({
    scanned: true,
    scanned_at: new Date().toISOString(),
    auto_disable: true,
    llm_backend: 'cuda',
    ninfer_flavor: null,
    tools: { nvidia_smi: true, nvidia_driver: '580.95.05', rocm: false, vulkan: true },
    gpus: world.gpus.map((gpu) => ({
      index: gpu.index, vendor: 'nvidia', name: gpu.spec.name, vram_mb: gpu.spec.vram_mb, integrated: false, compute_capability: '7.0', gfx: null, family: 'Volta',
      runs: 'chat models: llama.cpp (CUDA); image / video / 3D / voice workers: yes; NInfer: NInfer for V100 (ninfer-volta)',
    })),
    models: world.models.filter((m) => !m.external).map((m) => ({ id: m.id, kind: m.kind, engine: m.kind === 'llm' ? 'llama.cpp' : 'worker', status: forced.has(m.id) ? 'forced' : 'on', reason: null, forced: forced.has(m.id) })),
    errors: [],
    rebuild: null,
  });
  router.get('/api/hardware', () => json(hardwareView()));
  router.post('/api/hardware/rescan', () => {
    recordAudit('hardware.rescan', `${world.gpus.length} GPU(s)`);
    return json({ ...hardwareView(), switched_off: [], switched_on: [] });
  });
  router.post('/api/hardware/models/:id/force', (ctx) => {
    const id = knownModel(ctx);
    if (typeof id !== 'string') return id;
    if (typeof ctx.body.enabled !== 'boolean') return err(400, 'invalid_request', 'enabled must be true or false', undefined, 'enabled');
    if (ctx.body.enabled) forced.add(id);
    else forced.delete(id);
    recordAudit(ctx.body.enabled ? 'hardware.force_enable' : 'hardware.force_clear', id);
    return json(hardwareView());
  });

  router.patch('/api/pool/models/:id', (ctx) => {
    const id = knownModel(ctx);
    if (typeof id !== 'string') return id;
    const b = ctx.body;
    for (const k of Object.keys(b)) if (!PATCH_KEYS.has(k)) return err(400, 'invalid_request', `unknown field: ${k}`, undefined, k);
    const patch: PoolModelPatch = {};
    for (const list of ['home', 'eligible'] as const) {
      if (b[list] === undefined) continue;
      if (!Array.isArray(b[list])) return err(400, 'invalid_request', `${list} must be a list of GPU numbers`, undefined, list);
      patch[list] = A<unknown>(b[list]).filter((g): g is number => typeof g === 'number' && Number.isInteger(g) && g >= 0 && g < world.gpus.length);
    }
    for (const k of PATCH_NUMBERS) {
      if (b[k] === undefined) continue;
      const v = Number(b[k]);
      if (typeof b[k] !== 'number' || !Number.isFinite(v) || v < 0) return err(400, 'invalid_request', `${k} must be a number of 0 or more`, undefined, k);
      patch[k] = Math.round(v);
    }
    for (const k of ['enabled', 'park'] as const) {
      if (b[k] === undefined) continue;
      if (typeof b[k] !== 'boolean') return err(400, 'invalid_request', `${k} must be true or false`, undefined, k);
      patch[k] = b[k];
    }
    if (patch.capacity !== undefined && patch.capacity < 1) return err(400, 'invalid_request', 'capacity must be at least 1', undefined, 'capacity');
    if (patch.max_replicas !== undefined && patch.max_replicas < 1) return err(400, 'invalid_request', 'max_replicas must be at least 1', undefined, 'max_replicas');
    world.patchModel(id, patch);
    recordAudit('pool.model.update', id, { fields: Object.keys(b) });
    // LLM models are not in `models` of the pool snapshot (they belong to the core): the real server answers null for them too.
    return json({ ok: true, model: world.poolSnapshot().models?.find((m) => m.id === id) ?? null });
  });

  router.patch('/api/pool', (ctx) => {
    const current = world.tunables();
    const patch: Record<string, unknown> = {};
    const num = (k: string, v: unknown): Response | null => (typeof v !== 'number' || !Number.isFinite(v) || v < 0 ? err(400, 'invalid_request', `${k} must be a number of 0 or more`, undefined, k) : null);
    for (const [k, v] of Object.entries(ctx.body)) {
      if (!(k in current)) return err(400, 'invalid_request', `unknown field: ${k}`, undefined, k);
      if (k === 'load_retry') {
        if (typeof v !== 'object' || v === null || Array.isArray(v)) return err(400, 'invalid_request', 'load_retry must be an object', undefined, k);
        for (const [rk, rv] of Object.entries(v)) {
          if (!(rk in current.load_retry)) return err(400, 'invalid_request', `unknown field: load_retry.${rk}`, undefined, `load_retry.${rk}`);
          const bad = num(`load_retry.${rk}`, rv);
          if (bad) return bad;
        }
        patch[k] = v;
      } else if (typeof current[k as keyof typeof current] === 'boolean') {
        if (typeof v !== 'boolean') return err(400, 'invalid_request', `${k} must be true or false`, undefined, k);
        patch[k] = v;
      } else {
        const bad = num(k, v);
        if (bad) return bad;
        patch[k] = v;
      }
    }
    world.patchTunables(patch);
    recordAudit('pool.update', null, { fields: Object.keys(patch) });
    return json({ ok: true, tunables: world.tunables() });
  });
}
