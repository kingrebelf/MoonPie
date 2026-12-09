import { z } from 'zod';
import { audit, param, parseBody, query } from '../admin/helpers.js';
import type { AppContext, ServerExtension } from '../context.js';
import { ApiError } from '../http/errors.js';
import { ADMIN_PROFILES, type RouteContext, type RouteDef } from '../http/registry.js';
import { monitorHooks } from '../monitor/hooks.js';
import { sseEvent } from '../util/sse.js';
import { parsePoolConfig, PoolConfigSchema, PoolModelConfigSchema } from './config.js';
import { rescanHardware, writeHardwareState } from './hardware.js';
import { gpuPathSummary } from '@moonpie/shared';
import { PoolScheduler, type PoolOptions } from './scheduler.js';

export { PoolScheduler } from './scheduler.js';
export type { PoolOptions, WorkerLease, PoolEvents } from './scheduler.js';
export { FakeGpuProbe, NvidiaSmiProbe } from './probe.js';
export type { GpuProbe, GpuReading } from './probe.js';
export { constraintRefusal, decide, describeConstraint, mergeConstraints, replicaId } from './decide.js';
export * from './types.js';
export { OpGpuSchema, PoolConfigSchema, PoolModelConfigSchema } from './config.js';
export type { OpGpu, PoolConfig, PoolModelConfig, WorkerManifest } from './config.js';

/** Fields of an LLM model that `PATCH /api/pool/models/{id}` may change (they live in `models.llm[]`). */
const LlmPatchSchema = z
  .object({
    home: z.array(z.number().int().min(0)),
    vram_mb: z.number().int().min(0),
    host_ram_mb: z.number().int().min(0),
    min_replicas: z.number().int().min(0),
    max_replicas: z.number().int().min(1),
    idle_ttl_s: z.number().int().min(0),
    eligible: z.array(z.number().int().min(0)),
    priority: z.number(),
  })
  .partial()
  .strict();

/** Scheduler tunables that `PATCH /api/pool` may change. */
const TunablesPatchSchema = PoolConfigSchema.pick({
  tick_ms: true,
  min_residency_s: true,
  max_service_s: true,
  host_ram_reserve_mb: true,
  scale_in_idle_s: true,
  scale_out_wait_s: true,
  min_yield_idle_s: true,
  min_return_idle_s: true,
  warm_start_delay_s: true,
  idle_ttl_follows_use: true,
  idle_follow_ram_floor_mb: true,
  wait_free_s: true,
  vram_slack_mb: true,
  park_ttl_s: true,
  load_retry: true,
  externals: true,
})
  .partial()
  .strict();

/** `GET /api/hardware`: the cards, what each runs, and which models the scan switched off (Settings → Hardware). */
function hardwareBody(ctx: AppContext, pool: PoolScheduler, wanted?: { backend: string; reason: string } | null) {
  const { state, autoDisabled } = pool.hardwareView();
  const cfg = parsePoolConfig(ctx.config.value.pool);
  const forced = new Set(cfg.hardware.force_enabled);
  const llm = state?.llm_backend ?? null;
  const models = [
    ...ctx.config.value.models.llm.filter((model) => model.enabled).map((model) => ({ id: model.id, kind: 'llm', engine: model.type === 'llama-server' ? (model.engine ?? 'llama.cpp') : model.type })),
    ...Object.entries(cfg.models).filter(([, entry]) => entry.enabled).map(([id, entry]) => ({ id, kind: entry.kind ?? 'worker', engine: 'worker' })),
  ].map((model) => ({
    ...model,
    status: autoDisabled[model.id] ? 'off' : forced.has(model.id) ? 'forced' : 'on',
    reason: autoDisabled[model.id] ?? null,
    forced: forced.has(model.id),
  }));
  return {
    scanned: state !== null,
    scanned_at: state?.scanned_at ?? null,
    auto_disable: cfg.hardware.auto_disable,
    llm_backend: llm,
    ninfer_flavor: state?.ninfer_flavor ?? null,
    tools: state?.tools ?? null,
    gpus: (state?.gpus ?? []).map((gpu) => ({ ...gpu, runs: gpuPathSummary(gpu, llm) })),
    models,
    errors: state?.errors ?? [],
    /** Set when the cards found need another llama.cpp build than the one installed: run the installer again. */
    rebuild: wanted && llm && wanted.backend !== 'cpu' && wanted.backend !== llm && !(llm === 'vulkan') ? `these cards want llama.cpp built for ${wanted.backend}, the installed one is ${llm}: ${wanted.reason}. Run ./install.sh again.` : null,
  };
}

function poolRoutes(ctx: AppContext, pool: PoolScheduler): RouteDef[] {
  const admin = { scope: 'admin' } as const;
  const knownModel = (rc: RouteContext): string => {
    const id = param(rc, 'id');
    if (!pool.model(id)) throw new ApiError(404, 'model_not_found', `the pool has no model named ${id}`);
    if (pool.model(id)?.external) throw new ApiError(409, 'conflict', `${id} is an external reservation: Moon-Pie never starts or stops it`);
    return id;
  };
  const gpuIndex = (rc: RouteContext): number => {
    const index = Number(param(rc, 'n'));
    if (!Number.isInteger(index) || !pool.snapshot().gpus.some((gpu) => gpu.index === index)) throw new ApiError(404, 'not_found', `there is no GPU ${param(rc, 'n')}`);
    return index;
  };
  return [
    { method: 'GET', path: '/api/pool', profiles: ADMIN_PROFILES, auth: { scope: 'monitor:read' }, handler: () => pool.snapshot() },
    { method: 'GET', path: '/api/hardware', profiles: ADMIN_PROFILES, auth: { scope: 'monitor:read' }, handler: () => hardwareBody(ctx, pool) },
    {
      // Settings → Hardware → Re-scan: read the cards again (read-only probes), save state/hardware.json, re-register
      // the models. A model whose card is gone is switched off; one a new card can run comes back by itself.
      method: 'POST',
      path: '/api/hardware/rescan',
      profiles: ADMIN_PROFILES,
      auth: admin,
      handler: async (rc) => {
        const before = pool.hardwareView();
        const cfg = parsePoolConfig(ctx.config.value.pool);
        const { state, wanted } = await rescanHardware(before.state, { nvidiaSmi: cfg.nvidia_smi, llamaBinary: ctx.config.value.settings.llm.binary });
        writeHardwareState(ctx.paths.home, state);
        pool.reloadHardware();
        const after = pool.hardwareView().autoDisabled;
        const switchedOff = Object.keys(after).filter((id) => !(id in before.autoDisabled));
        const switchedOn = Object.keys(before.autoDisabled).filter((id) => !(id in after));
        audit(ctx, rc, 'hardware.rescan', `${state.gpus.length} GPU(s)`, { off: switchedOff, on: switchedOn });
        return { ...hardwareBody(ctx, pool, wanted), switched_off: switchedOff, switched_on: switchedOn };
      },
    },
    {
      // "Enable anyway": register a switched-off model on every card (a card the rules do not know), or undo that.
      method: 'POST',
      path: '/api/hardware/models/:id/force',
      profiles: ADMIN_PROFILES,
      auth: admin,
      handler: (rc) => {
        const id = param(rc, 'id');
        const body = parseBody(z.object({ enabled: z.boolean() }).strict(), rc.req.body);
        const known = ctx.config.value.models.llm.some((model) => model.id === id) || id in parsePoolConfig(ctx.config.value.pool).models;
        if (!known) throw new ApiError(404, 'model_not_found', `there is no model named ${id}`);
        pool.setForceEnabled(id, body.enabled);
        audit(ctx, rc, body.enabled ? 'hardware.force_enable' : 'hardware.force_clear', id);
        return hardwareBody(ctx, pool);
      },
    },
    {
      method: 'GET',
      path: '/api/pool/switches',
      profiles: ADMIN_PROFILES,
      auth: { scope: 'monitor:read' },
      handler: (rc) => ({ switches: pool.switches(Number(query(rc, 'limit') ?? 100) || 100) }),
    },
    {
      // Live feed for the UI: every switch, replica state change and change of the waiting reasons.
      method: 'GET',
      path: '/api/pool/events',
      profiles: ADMIN_PROFILES,
      auth: { scope: 'monitor:read' },
      stream: true,
      handler: (rc) => {
        rc.reply.hijack();
        const res = rc.reply.raw;
        res.writeHead(200, { 'Content-Type': 'text/event-stream', 'Cache-Control': 'no-cache, no-transform', 'X-Accel-Buffering': 'no' });
        res.write(sseEvent(pool.snapshot(), 'snapshot'));
        const onSwitch = (entry: unknown): void => void res.write(sseEvent(entry, 'switch'));
        const onReplica = (entry: unknown): void => void res.write(sseEvent(entry, 'replica'));
        const onDecisions = (entry: unknown): void => void res.write(sseEvent(entry, 'decisions'));
        pool.on('switch', onSwitch);
        pool.on('replica', onReplica);
        pool.on('decisions', onDecisions);
        const beat = setInterval(() => res.write(': keep-alive\n\n'), 15_000);
        res.on('close', () => {
          clearInterval(beat);
          pool.off('switch', onSwitch);
          pool.off('replica', onReplica);
          pool.off('decisions', onDecisions);
        });
      },
    },
    {
      method: 'POST',
      path: '/api/pool/models/:id/load',
      profiles: ADMIN_PROFILES,
      auth: admin,
      handler: (rc) => {
        const id = knownModel(rc);
        pool.pin(id);
        audit(ctx, rc, 'pool.model.load', id);
        return { ok: true, model: id, pinned: true };
      },
    },
    {
      method: 'POST',
      path: '/api/pool/models/:id/unload',
      profiles: ADMIN_PROFILES,
      auth: admin,
      handler: (rc) => {
        const id = knownModel(rc);
        const replicas = pool.unloadModel(id, 'unloaded by an admin');
        audit(ctx, rc, 'pool.model.unload', id, { replicas });
        return { ok: true, model: id, pinned: false, unloading: replicas };
      },
    },
    {
      method: 'POST',
      path: '/api/pool/gpus/:n/drain',
      profiles: ADMIN_PROFILES,
      auth: admin,
      handler: (rc) => {
        const index = gpuIndex(rc);
        pool.setDrained(index, true);
        audit(ctx, rc, 'pool.gpu.drain', String(index));
        return { ok: true, gpu: index, draining: true };
      },
    },
    {
      method: 'POST',
      path: '/api/pool/gpus/:n/resume',
      profiles: ADMIN_PROFILES,
      auth: admin,
      handler: (rc) => {
        const index = gpuIndex(rc);
        pool.setDrained(index, false);
        audit(ctx, rc, 'pool.gpu.resume', String(index));
        return { ok: true, gpu: index, draining: false };
      },
    },
    {
      method: 'PATCH',
      path: '/api/pool/models/:id',
      profiles: ADMIN_PROFILES,
      auth: admin,
      handler: (rc) => {
        const id = knownModel(rc);
        const config = ctx.config.value;
        const llm = config.models.llm.find((model) => model.id === id);
        if (llm) {
          const patch = parseBody(LlmPatchSchema, rc.req.body);
          const { eligible, priority, ...fields } = patch;
          const next: Record<string, unknown> = {};
          if (Object.keys(fields).length) next.models = { llm: config.models.llm.map((model) => (model.id === id ? { ...model, ...fields } : model)) };
          if (eligible !== undefined || priority !== undefined) next.pool = { llm: { [id]: { ...(eligible !== undefined ? { eligible } : {}), ...(priority !== undefined ? { priority } : {}) } } };
          ctx.config.patch(next);
        } else {
          const patch = parseBody(PoolModelConfigSchema.partial().strict(), rc.req.body);
          ctx.config.patch({ pool: { models: { [id]: patch } } });
        }
        pool.onConfigChange();
        audit(ctx, rc, 'pool.model.update', id, { fields: Object.keys((rc.req.body ?? {}) as object) });
        return { ok: true, model: pool.snapshot().models?.find((model) => model.id === id) ?? null };
      },
    },
    {
      method: 'PATCH',
      path: '/api/pool',
      profiles: ADMIN_PROFILES,
      auth: admin,
      handler: (rc) => {
        const patch = parseBody(TunablesPatchSchema, rc.req.body);
        ctx.config.patch({ pool: patch });
        pool.onConfigChange();
        audit(ctx, rc, 'pool.update', null, { fields: Object.keys(patch) });
        return { ok: true, tunables: pool.snapshot().tunables };
      },
    },
  ];
}

export interface Pool {
  scheduler: PoolScheduler;
  /** Add to `extensions()`: registers `/api/pool/*` and starts the scheduler. */
  extension: ServerExtension;
}

/**
 * Build the pool. The scheduler is both the server's `SchedulerPolicy` (pass `pool.scheduler` as `schedulerPolicy`)
 * and the heart of the `pool` extension; the generators extension takes the same object for its queue and slots.
 */
export function createPool(options: PoolOptions = {}): Pool {
  const scheduler = new PoolScheduler(options);
  return {
    scheduler,
    extension: {
      name: 'pool',
      configSchema: { section: 'pool', schema: PoolConfigSchema },
      register(ctx) {
        scheduler.attach(ctx);
        ctx.routes.addAll(poolRoutes(ctx, scheduler));
        monitorHooks(ctx).setPoolProvider(() => scheduler.snapshot());
      },
      start: () => scheduler.run(),
      stop: () => scheduler.stop(),
    },
  };
}
