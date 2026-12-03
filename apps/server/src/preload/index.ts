import { z } from 'zod';
import { PRELOAD_MODES, PreloadConfigSchema, type PreloadModeSetting } from '@moonpie/shared';
import { audit, param, parseBody } from '../admin/helpers.js';
import type { AppContext, ServerExtension } from '../context.js';
import { ApiError } from '../http/errors.js';
import { ADMIN_PROFILES, type RouteDef } from '../http/registry.js';
import { monitorHooks } from '../monitor/hooks.js';
import type { PoolScheduler } from '../pool/scheduler.js';
import { preloadModels, type GeneratorInfo } from './models.js';
import { PreloadService, preloadStateFile, type PreloadHost } from './service.js';

export { PreloadService, effectiveMode, readPreloadConfig } from './service.js';
export type { PreloadHost, PreloadDeps } from './service.js';
export { preloadedPath, PinStore, setActivePinStore } from './pins.js';

const SettingSchema = z.enum(['default', ...PRELOAD_MODES]);

/** The pool scheduler as the preloader's host. */
export function poolHost(ctx: AppContext, scheduler: PoolScheduler): PreloadHost {
  return {
    config: () => ctx.config.value,
    models: (cfg) => {
      const snapshot = scheduler.snapshot();
      const generators: GeneratorInfo[] = [];
      for (const model of snapshot.models ?? []) {
        if (model.kind === 'llm' || model.external) continue;
        const worker = scheduler.worker(model.id);
        if (!worker) continue;
        generators.push({ id: model.id, kind: model.kind, title: worker.manifest.title, home: model.home.length > 0, manifest: worker.manifest as never });
      }
      return preloadModels(ctx.config.value, cfg, generators);
    },
    spec: (id) => scheduler.model(id),
    replicas: () =>
      scheduler.snapshot().replicas.map((replica) => ({
        id: replica.id,
        model: replica.model,
        state: replica.state,
        pid: replica.pid ?? null,
        lastUsedAt: replica.last_used_at ?? null,
      })),
    waitingForRam: () => (scheduler.snapshot().decisions ?? []).filter((decision) => decision.reason.startsWith('host RAM')).map((decision) => decision.model),
    reserveMb: () => scheduler.config.host_ram_reserve_mb,
    schedule: () => scheduler.schedule(),
    patchConfig: (patch) => void ctx.config.patch({ preload: patch }),
    audit: (action, target, detail = {}) => ctx.audit.record({ action, actor: 'system', target, ip: null, detail }),
    log: ctx.log,
  };
}

function routes(ctx: AppContext, service: () => PreloadService): RouteDef[] {
  const admin = { scope: 'admin' } as const;
  const known = async (id: string) => {
    const status = await service().status();
    const model = status.models.find((entry) => entry.id === id);
    if (!model) throw new ApiError(404, 'model_not_found', `no model named ${id} can be preloaded`);
    return model;
  };
  const modelStatus = async (id: string) => (await service().status()).models.find((entry) => entry.id === id) ?? null;
  return [
    { method: 'GET', path: '/api/preload', profiles: ADMIN_PROFILES, auth: { scope: 'monitor:read' }, handler: () => service().status() },
    { method: 'POST', path: '/api/preload/plan', profiles: ADMIN_PROFILES, auth: admin, handler: () => service().plan() },
    {
      method: 'POST',
      path: '/api/preload/apply',
      profiles: ADMIN_PROFILES,
      auth: admin,
      handler: async (rc) => {
        const body = parseBody(z.object({ modes: z.record(z.string(), SettingSchema), default_mode: z.enum(PRELOAD_MODES).optional(), run: z.boolean().default(true) }).strict(), rc.req.body);
        const status = await service().status();
        for (const id of Object.keys(body.modes)) if (!status.models.some((model) => model.id === id)) throw new ApiError(404, 'model_not_found', `no model named ${id} can be preloaded`);
        service().setModes(body.modes, body.default_mode);
        audit(ctx, rc, 'preload.apply', null, { modes: body.modes, default_mode: body.default_mode ?? null });
        if (body.run) await service().reconcile('applied from Settings');
        return service().status();
      },
    },
    {
      method: 'PATCH',
      path: '/api/preload/models/:id',
      profiles: ADMIN_PROFILES,
      auth: admin,
      handler: async (rc) => {
        const id = param(rc, 'id');
        await known(id);
        const body = parseBody(z.object({ mode: SettingSchema }).strict(), rc.req.body);
        service().setModes({ [id]: body.mode as PreloadModeSetting });
        audit(ctx, rc, 'preload.model.mode', id, { mode: body.mode });
        await service().reconcile(`mode set to ${body.mode}`);
        return modelStatus(id);
      },
    },
    {
      method: 'POST',
      path: '/api/preload/models/:id/run',
      profiles: ADMIN_PROFILES,
      auth: admin,
      handler: async (rc) => {
        const id = param(rc, 'id');
        // A model set to Off can still be warmed once on demand.
        await known(id);
        service().run(id, 'on demand');
        audit(ctx, rc, 'preload.model.run', id);
        rc.reply.status(202);
        return modelStatus(id);
      },
    },
    {
      method: 'POST',
      path: '/api/preload/models/:id/cancel',
      profiles: ADMIN_PROFILES,
      auth: admin,
      handler: async (rc) => {
        const id = param(rc, 'id');
        await known(id);
        service().cancel(id);
        audit(ctx, rc, 'preload.model.cancel', id);
        return modelStatus(id);
      },
    },
    {
      method: 'POST',
      path: '/api/preload/cancel',
      profiles: ADMIN_PROFILES,
      auth: admin,
      handler: async (rc) => {
        const count = service().cancelAll();
        audit(ctx, rc, 'preload.cancel', null, { jobs: count });
        return service().status();
      },
    },
  ];
}

/**
 * The `preload` extension: model memory and preloading (docs/OPERATIONS.md, "Model memory and preloading").
 * Runs beside the pool scheduler it is given; registered after the pool in `src/extensions.ts`.
 */
export function createPreloadExtension(scheduler: PoolScheduler): ServerExtension & { service(): PreloadService | null } {
  let service: PreloadService | null = null;
  let listener: (() => void) | null = null;
  const need = (): PreloadService => {
    if (!service) throw new ApiError(503, 'internal_error', 'the preloader is not running');
    return service;
  };
  return {
    name: 'preload',
    configSchema: { section: 'preload', schema: PreloadConfigSchema },
    service: () => service,
    register(ctx) {
      service = new PreloadService(poolHost(ctx, scheduler), { stateFile: preloadStateFile(ctx.paths.state) });
      ctx.routes.addAll(routes(ctx, need));
      const svc = service;
      scheduler.on('replica', (replica) => svc.onReplica(replica));
      listener = () => svc.onConfigChange();
      ctx.config.on('change', listener);
      monitorHooks(ctx).registerSource({
        name: 'preload',
        metrics: [
          { name: 'preload.pinned_mb', unit: 'MiB', description: 'Model files pinned in RAM (tmpfs copies)', labels: [], type: 'gauge', cadence: 'slow', source: 'preload' },
          { name: 'preload.model_cache_mb', unit: 'MiB', description: 'Model files in the page cache', labels: [], type: 'gauge', cadence: 'slow', source: 'preload' },
          { name: 'preload.cached_pct', unit: '%', description: 'Share of a model\'s files in RAM', labels: ['model'], type: 'gauge', cadence: 'slow', source: 'preload' },
        ],
        collect: async () => {
          const status = await svc.status();
          return [
            { metric: 'preload.pinned_mb', value: status.ram.pinned_mb },
            { metric: 'preload.model_cache_mb', value: status.ram.model_cache_mb },
            ...status.models.filter((model) => model.cached_pct !== null).map((model) => ({ metric: 'preload.cached_pct', labels: { model: model.id }, value: model.cached_pct as number })),
          ];
        },
      });
    },
    start() {
      service?.start();
    },
    async stop(ctx) {
      if (listener) ctx.config.off('change', listener);
      await service?.stop();
    },
  };
}
