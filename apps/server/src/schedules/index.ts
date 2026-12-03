import { SchedulesConfigSchema, type ExecutionContext, type ExecutionOutcome, type RunnerClock, type SchedulesConfig } from '@moonpie/shared';
import type { AgentsExtension } from '../agents/index.js';
import { agentsConfig } from '../agents/config.js';
import { agentScheduleHooks } from '../agents/notify-schedule.js';
import type { AppContext, ServerExtension } from '../context.js';
import { ADMIN_PROFILES, API_PROFILES } from '../http/registry.js';
import { monitorHooks } from '../monitor/hooks.js';
import type { Resolver } from '../util/ssrf.js';
import { scheduleRoutes } from './routes.js';
import { ScheduleService } from './service.js';
import { ScheduleStore } from './store.js';

export interface SchedulesExtensionOptions {
  /** The agents extension whose sessions run the tasks. */
  agents: AgentsExtension;
  /** Test hooks. Never derived from request data. */
  test?: {
    clock?: RunnerClock;
    execute?: (context: ExecutionContext) => Promise<ExecutionOutcome>;
    webhook?: { allowAddresses?: readonly string[]; resolver?: Resolver };
    standbyRetryS?: number;
    /** How often an open event stream re-checks its credential (ms). */
    revalidateMs?: number;
  };
}

export interface SchedulesExtension extends ServerExtension {
  /** Null until `register` ran, and when `schedules.enabled` is false at start. */
  service: ScheduleService | null;
}

let warned: unknown = null;

/** The validated `config.schedules` section; an invalid edit keeps the defaults. */
export function schedulesConfig(ctx: Pick<AppContext, 'config' | 'log'>): SchedulesConfig {
  const raw: unknown = (ctx.config.value as Record<string, unknown>).schedules;
  const parsed = SchedulesConfigSchema.safeParse(raw ?? {});
  if (parsed.success) return parsed.data;
  if (warned !== raw) {
    warned = raw;
    ctx.log.error({ issues: parsed.error.issues.slice(0, 5) }, 'config.schedules is invalid; using the defaults');
  }
  return SchedulesConfigSchema.parse({});
}

/**
 * Scheduled agent tasks (docs/SCHEDULES.md): definitions in SQLite, one runner per data directory (a lock file),
 * runs executed through the agents module's sessions, notifications in app, by email and by webhook.
 */
export function schedulesExtension(options: SchedulesExtensionOptions): SchedulesExtension {
  let http: ReturnType<typeof scheduleRoutes> | null = null;
  const extension: SchedulesExtension = {
    name: 'schedules',
    configSchema: { section: 'schedules', schema: SchedulesConfigSchema },
    service: null,

    register(ctx: AppContext) {
      const config = (): SchedulesConfig => schedulesConfig(ctx);
      const store = new ScheduleStore(ctx.db);
      extension.service = new ScheduleService({
        ctx,
        store,
        config,
        agents: () => options.agents.services,
        clock: options.test?.clock,
        execute: options.test?.execute,
        webhook: options.test?.webhook,
        standbyRetryS: options.test?.standbyRetryS,
      });
      // The agents' schedule_task tool creates schedules through the same service, checks and quota.
      agentScheduleHooks(ctx).attach({
        enabled: () => config().enabled && extension.service !== null,
        create: (principal, body) => {
          const service = extension.service;
          if (!service) throw new Error('scheduled tasks are turned off on this server');
          return service.create(principal, body);
        },
      });
      const profiles = agentsConfig(ctx).expose_public_api ? API_PROFILES : ADMIN_PROFILES;
      http = scheduleRoutes(ctx, () => extension.service, () => config().enabled, profiles, options.test?.revalidateMs);
      ctx.routes.addAll(http.routes);
      monitorHooks(ctx).setSchedulesProvider(() => {
        const service = extension.service;
        if (!service || !config().enabled) return { available: false, runner: 'off', total: 0, active: 0, paused: 0, queued: 0, running: [], upcoming: [], failures: [], failing: [] };
        return service.monitor();
      });
    },

    start(ctx: AppContext) {
      if (!schedulesConfig(ctx).enabled) {
        ctx.log.info('scheduled tasks are turned off (schedules.enabled = false)');
        return;
      }
      extension.service?.start();
    },

    async stop(ctx: AppContext) {
      monitorHooks(ctx).setSchedulesProvider(null);
      agentScheduleHooks(ctx).attach(null);
      http?.stop();
      await extension.service?.stop();
    },
  };
  return extension;
}

export { ScheduleService } from './service.js';
export { ScheduleStore } from './store.js';
