/**
 * The `thermal` extension: GPU thermal governor profiles, quiet hours, the batch hold, GPU-pool temperature hints,
 * thermal alerts and the BIOS fan profile (docs/OPERATIONS.md, "Thermals, fans and quiet hours"; docs/API.md,
 * "Thermals"). The governor itself runs in the root helper `moonpie-thermal` (sensors/moonpie-thermal.py).
 */
import { z } from 'zod';
import { BIOS_THERMAL_VALUES, THERMAL_PROFILES, THERMAL_REBOOT_PHRASE, THERMAL_ROUTES, ThermalConfigSchema } from '@moonpie/shared';
import { audit, parseBody } from '../admin/helpers.js';
import { principalActor } from '../auth/principal.js';
import type { AppContext, ServerExtension } from '../context.js';
import { ApiError } from '../http/errors.js';
import { ADMIN_PROFILES, type RouteDef } from '../http/registry.js';
import { monitorHooks } from '../monitor/hooks.js';
import type { PoolScheduler } from '../pool/scheduler.js';
import { thermalAlertRules } from './alerts.js';
import { ThermalService, type ThermalDeps } from './service.js';

export { ThermalService, thermalConfig, helperProfile, clampProfile, parseSensors } from './service.js';
export { readHelperState, untrustedReason, socketTransport } from './helper.js';
export type { ThermalDeps, HoldTarget } from './service.js';

const OverrideBody = z.object({ profile: z.enum(THERMAL_PROFILES).nullable(), minutes: z.number().min(1).max(10080).nullable().optional() }).strict();
const StageBody = z.object({ value: z.enum(BIOS_THERMAL_VALUES), acknowledge: z.literal(true) }).strict();
const RebootBody = z.object({ confirm: z.string().max(200) }).strict();

function unavailable(error: unknown): ApiError {
  return new ApiError(503, 'upstream_error', `the thermal helper did not do it: ${error instanceof Error ? error.message : String(error)}`, { retryAfterS: 10 });
}

export function thermalRoutes(ctx: AppContext, service: () => ThermalService): RouteDef[] {
  const admin = { scope: 'admin' } as const;
  return [
    { method: 'GET', path: THERMAL_ROUTES.status, profiles: ADMIN_PROFILES, auth: { scope: 'monitor:read' }, handler: () => service().status() },
    {
      method: 'PUT',
      path: THERMAL_ROUTES.override,
      profiles: ADMIN_PROFILES,
      auth: admin,
      handler: async (rc) => {
        const body = parseBody(OverrideBody, rc.req.body);
        await service().setOverride(body.profile, body.minutes ?? null, principalActor(rc.principal ?? null));
        audit(ctx, rc, 'thermal.override', body.profile, { minutes: body.minutes ?? null });
        return service().status();
      },
    },
    {
      method: 'POST',
      path: THERMAL_ROUTES.biosRefresh,
      profiles: ADMIN_PROFILES,
      auth: admin,
      handler: async () => {
        try {
          await service().ask({ op: 'bios_read' });
        } catch (error) {
          throw unavailable(error);
        }
        return service().status();
      },
    },
    {
      method: 'POST',
      path: THERMAL_ROUTES.biosStage,
      profiles: ADMIN_PROFILES,
      auth: admin,
      handler: async (rc) => {
        const body = parseBody(StageBody, rc.req.body);
        try {
          await service().ask({ op: 'bios_stage', value: body.value });
        } catch (error) {
          throw unavailable(error);
        }
        audit(ctx, rc, 'thermal.bios.stage', 'ThermalConfig', { value: body.value });
        rc.reply.status(202);
        return service().status();
      },
    },
    {
      method: 'DELETE',
      path: THERMAL_ROUTES.biosStage,
      profiles: ADMIN_PROFILES,
      auth: admin,
      handler: async (rc) => {
        try {
          await service().ask({ op: 'bios_unstage' });
        } catch (error) {
          throw unavailable(error);
        }
        audit(ctx, rc, 'thermal.bios.unstage', 'ThermalConfig');
        rc.reply.status(202);
        return service().status();
      },
    },
    {
      method: 'POST',
      path: THERMAL_ROUTES.reboot,
      profiles: ADMIN_PROFILES,
      auth: admin,
      handler: async (rc) => {
        const body = parseBody(RebootBody, rc.req.body);
        const svc = service();
        if (body.confirm.trim().toLowerCase() !== THERMAL_REBOOT_PHRASE) {
          audit(ctx, rc, 'thermal.reboot.refused', null, { reason: 'confirmation phrase did not match' });
          throw new ApiError(400, 'invalid_request', `type "${THERMAL_REBOOT_PHRASE}" to confirm`, { param: 'confirm' });
        }
        if (!svc.cfg().bios.allow_reboot) {
          audit(ctx, rc, 'thermal.reboot.refused', null, { reason: 'thermal.bios.allow_reboot is off' });
          throw new ApiError(403, 'forbidden', 'rebooting from the app is off (thermal.bios.allow_reboot)');
        }
        const state = svc.helperState();
        if (!state?.limits.allow_reboot) {
          audit(ctx, rc, 'thermal.reboot.refused', null, { reason: 'the helper was not started with --allow-reboot' });
          throw new ApiError(403, 'forbidden', 'the thermal helper was not started with --allow-reboot');
        }
        if (!state.bios.pending) throw new ApiError(409, 'conflict', 'no BIOS fan profile change is pending; a reboot would change nothing here');
        // Audited before the request: if it works, the server goes down with the machine.
        audit(ctx, rc, 'thermal.reboot', 'ThermalConfig', { pending: state.bios.pending });
        try {
          await svc.ask({ op: 'reboot', confirm: 'reboot' });
        } catch (error) {
          throw unavailable(error);
        }
        rc.reply.status(202);
        return { accepted: true, pending: state.bios.pending };
      },
    },
  ];
}

/** The thermal extension. `scheduler` gets the temperature hints and its generator queue the batch hold. */
export function createThermalExtension(scheduler: PoolScheduler | null, deps: ThermalDeps = {}): ServerExtension & { service(): ThermalService | null } {
  let service: ThermalService | null = null;
  const need = (): ThermalService => {
    if (!service) throw new ApiError(503, 'internal_error', 'thermals are not running');
    return service;
  };
  return {
    name: 'thermal',
    configSchema: { section: 'thermal', schema: ThermalConfigSchema },
    service: () => service,
    register(ctx) {
      const svc = new ThermalService(ctx, [ctx.queue, ...(scheduler ? [scheduler.queue] : [])], deps);
      service = svc;
      ctx.routes.addAll(thermalRoutes(ctx, need));
      scheduler?.setThermalSource({ gpu: (index) => svc.gpuThermal(index), marginC: () => svc.poolMarginC() });
      const hooks = monitorHooks(ctx);
      for (const rule of thermalAlertRules(svc)) hooks.registerAlertRule(rule);
      hooks.registerSource({
        name: 'thermal',
        metrics: [
          { name: 'thermal.limit_w', unit: 'W', description: 'GPU power limit set by the thermal governor', labels: ['gpu'], type: 'gauge', cadence: 'fast', source: 'thermal' },
          { name: 'thermal.ceiling_w', unit: 'W', description: 'Most the governor may give the GPU now (profile cap, budget share)', labels: ['gpu'], type: 'gauge', cadence: 'fast', source: 'thermal' },
          { name: 'thermal.capped', unit: 'bool', description: '1 while the governor holds the GPU below its ceiling for heat', labels: ['gpu'], type: 'gauge', cadence: 'fast', source: 'thermal' },
          { name: 'thermal.fan_pct', unit: '%', description: 'Chassis fan duty (BMC)', labels: ['fan'], type: 'gauge', cadence: 'slow', source: 'thermal' },
        ],
        collect: () => {
          const state = svc.helperState();
          const points = (state?.gpus ?? []).flatMap((gpu) => [
            ...(gpu.limit_w !== null ? [{ metric: 'thermal.limit_w', labels: { gpu: gpu.index }, value: gpu.limit_w }] : []),
            ...(gpu.ceiling_w !== null ? [{ metric: 'thermal.ceiling_w', labels: { gpu: gpu.index }, value: gpu.ceiling_w }] : []),
            { metric: 'thermal.capped', labels: { gpu: gpu.index }, value: gpu.capped ? 1 : 0 },
          ]);
          for (const fan of svc.sensorsView().units) if (fan.pct !== null) points.push({ metric: 'thermal.fan_pct', labels: { fan: fan.name } as never, value: fan.pct });
          return points;
        },
      });
    },
    start() {
      service?.start();
    },
    stop(ctx) {
      service?.stop();
      scheduler?.setThermalSource(null);
      const hooks = monitorHooks(ctx);
      for (const rule of ['thermal_throttled_despite_governor', 'thermal_gpu_over_target', 'fan_failed', 'thermal_helper_down']) hooks.removeAlertRule(rule);
    },
  };
}
