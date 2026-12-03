import type { AppContext, ServerExtension } from '../context.js';
import { MonitorConfigSchema } from './config.js';
import { monitorHooks } from './hooks.js';
import { monitorRoutes } from './routes.js';
import { MonitorService, type MonitorDeps } from './service.js';

const services = new WeakMap<AppContext, MonitorService>();

/** The running monitor of a server, or undefined when the extension is not installed. */
export function monitorService(ctx: AppContext): MonitorService | undefined {
  return services.get(ctx);
}

/**
 * The monitor extension (ARCHITECTURE section 10): sampler, storage and rollups, alerts, `/api/monitor/*` and
 * `/metrics`. `deps` replaces the collectors in tests.
 */
export function createMonitorExtension(deps: MonitorDeps = {}): ServerExtension {
  return {
    name: 'monitor',
    configSchema: { section: 'monitor', schema: MonitorConfigSchema },
    register(ctx) {
      const service = new MonitorService(ctx, monitorHooks(ctx), deps);
      services.set(ctx, service);
      ctx.routes.addAll(monitorRoutes(ctx, service));
    },
    start(ctx) {
      const service = services.get(ctx);
      if (!service) return;
      // By now every extension has registered its routes, whatever the order in `extensions()`.
      service.instrument();
      service.start();
    },
    async stop(ctx) {
      await services.get(ctx)?.stop();
      services.delete(ctx);
    },
  };
}

export { monitorHooks } from './hooks.js';
export type { AgentsProvider, MetricPoint, MetricSource, MonitorHooks, PoolProvider } from './hooks.js';
export { importLegacyLifetime, lifetimeReport } from './lifetime.js';
export type { LegacyImportOptions } from './lifetime.js';
export { MonitorService } from './service.js';
export type { MonitorDeps } from './service.js';
export { MonitorConfigSchema } from './config.js';
export type { MonitorConfig } from './config.js';
