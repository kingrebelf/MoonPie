/**
 * Alert rules of the thermal module, evaluated by the monitor with its own rules (`MonitorHooks.registerAlertRule`).
 * They read the thermal service rather than the monitor snapshot: the governor's targets and the fan statuses live here.
 * Owners tune them like any rule, under `monitor.alerts.rules.<id>`.
 */
import type { AlertRule, Finding } from '../monitor/alerts.js';
import type { ThermalService } from './service.js';

export function thermalAlertRules(service: ThermalService): AlertRule[] {
  return [
    {
      id: 'thermal_throttled_despite_governor',
      severity: 'critical',
      title: 'GPU slowing itself down for heat despite the governor',
      description: 'The driver reports a thermal slowdown on a GPU while the thermal governor is running: it could not lower the power limit far enough (lowest limit reached, or the room or the case is too hot).',
      for_s: 20,
      threshold: null,
      unit: null,
      evaluate: () => {
        const state = service.helperState();
        if (!state || state.governor.status === 'off') return [];
        return state.gpus
          .filter((gpu) => gpu.thermal_throttled)
          .map((gpu): Finding => ({ instance: String(gpu.index), value: gpu.temp_c, message: `GPU ${gpu.index} is in thermal slowdown at ${gpu.temp_c ?? '?'} °C with its limit at ${gpu.limit_w ?? '?'} W (${gpu.reasons.join(', ')})` }));
      },
    },
    {
      id: 'thermal_gpu_over_target',
      severity: 'warning',
      title: 'GPU above its target temperature for a while',
      description: 'A GPU has been more than the threshold (°C) above the active profile\'s target for the rule\'s duration (5 minutes by default).',
      for_s: 300,
      threshold: 1,
      unit: '°C over target',
      evaluate: ({ threshold }) => {
        const state = service.helperState();
        const target = state?.profile?.target_c;
        if (!state || target === undefined) return [];
        return state.gpus
          .filter((gpu) => gpu.temp_c !== null && gpu.temp_c > target + threshold)
          .map((gpu) => ({ instance: String(gpu.index), value: gpu.temp_c, message: `GPU ${gpu.index} is at ${gpu.temp_c} °C, target ${target} °C (limit ${gpu.limit_w ?? '?'} W)` }));
      },
    },
    {
      id: 'fan_failed',
      severity: 'critical',
      title: 'A chassis fan has failed',
      description: 'The BMC reports a fan that is not OK, or the fans are no longer redundant (read by moonpie-sensors). The GPUs depend entirely on the chassis fans.',
      for_s: 0,
      threshold: null,
      unit: null,
      evaluate: () => {
        const view = service.sensorsView();
        if (view.status !== 'ok') return [];
        const findings: Finding[] = view.units
          .filter((fan) => (fan.status !== null && fan.status !== 'ok') || fan.pct === 0)
          .map((fan) => ({ instance: fan.name, value: fan.pct, message: `${fan.name}: ${fan.status && fan.status !== 'ok' ? `status ${fan.status}` : 'not turning'}` }));
        if (view.redundancy && !/fully redundant/i.test(view.redundancy)) findings.push({ instance: 'redundancy', message: `Fans: ${view.redundancy}` });
        return findings;
      },
    },
    {
      id: 'thermal_helper_down',
      severity: 'warning',
      title: 'The thermal governor stopped reporting',
      description: 'The moonpie-thermal helper was running since the server started but its state is now missing, old or untrusted. Its exit puts every GPU back to the boot-time cap; nothing guards temperatures until it is back.',
      for_s: 60,
      threshold: null,
      unit: null,
      evaluate: () => {
        const status = service.helperStatus();
        if (status === 'untrusted') return [{ message: 'the thermal helper\'s state file is not owned by root or is writable by others; it is ignored' }];
        if (!service.cfg().enabled || !service.helperWasSeen() || status === 'ok') return [];
        return [{ message: `the thermal helper is ${status === 'missing' ? 'gone' : 'not reporting'}` }];
      },
    },
  ];
}
