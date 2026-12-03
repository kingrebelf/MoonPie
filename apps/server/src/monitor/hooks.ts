import type { MetricDef, MonitorAlert, MonitorFleet, MonitorSchedules, MonitorService, PoolSnapshot } from '@moonpie/shared';
import type { AppContext } from '../context.js';
import type { AlertEngine, AlertRule } from './alerts.js';
import type { MonitorConfig } from './config.js';

/** One stored value. `labels` must use the label names the metric declares in the catalogue. */
export interface MetricPoint {
  metric: string;
  labels?: Record<string, string | number>;
  value: number;
}

/**
 * How another module publishes metrics: declare them once, and return current values when asked.
 * `collect` runs on the monitor's slow tick (about every 10 s); it must be quick and must not throw (a throw is
 * caught, logged once and shown in `snapshot.health`).
 */
export interface MetricSource {
  name: string;
  metrics: MetricDef[];
  collect(now: number): MetricPoint[] | Promise<MetricPoint[]>;
}

/** The pool extension's live snapshot (`PoolSnapshot` of packages/shared), or null while it is not ready. */
export type PoolProvider = () => PoolSnapshot | null;

/** What the agents module will implement (ARCHITECTURE section 11): counts of its sessions and tokens. */
export type AgentsProvider = () => Omit<MonitorFleet, 'available' | 'tokens_per_s'>;

/** The schedules module's panel (`MonitorFleet.schedules`). */
export type SchedulesProvider = () => MonitorSchedules;

/** Services that are not child processes (chat connectors): shown in the services list beside the children. */
export type ServicesProvider = () => MonitorService[];

export interface MonitorHooks {
  pool: PoolProvider | null;
  agents: AgentsProvider | null;
  schedules: SchedulesProvider | null;
  sources: MetricSource[];
  services: Map<string, ServicesProvider>;
  /** Add (or, with null, remove) a named provider of extra services. */
  setServicesProvider(name: string, provider: ServicesProvider | null): void;
  setPoolProvider(provider: PoolProvider | null): void;
  setAgentsProvider(provider: AgentsProvider | null): void;
  setSchedulesProvider(provider: SchedulesProvider | null): void;
  /** Register a metric source. Registering the same name again replaces it. */
  registerSource(source: MetricSource): void;
  /** Alert rules of other modules (thermals), evaluated with the built-in ones on every tick. */
  alertRules: AlertRule[];
  /** Add an alert rule; the same id again replaces it. Overrides in `monitor.alerts.rules` apply to it by id. */
  registerAlertRule(rule: AlertRule): void;
  removeAlertRule(id: string): void;
  /** Called on every alert transition (firing, resolved), after the monitor's own handling. */
  alertListeners: Set<(alert: MonitorAlert) => void>;
  /** Listen to alert transitions; returns the function that stops listening. */
  onAlert(listener: (alert: MonitorAlert) => void): () => void;
  /** The running monitor's alert engine and settings, set by the monitor when it starts; null without one. */
  monitor: { engine: AlertEngine; alertsConfig: () => MonitorConfig['alerts']; tick: () => Promise<void>; snapshot: () => import('@moonpie/shared').MonitorSnapshot | null } | null;
}

const registry = new WeakMap<AppContext, MonitorHooks>();

/**
 * The monitor's plug-in points for one server. Safe to call from any extension's `register` or `start`, in any
 * order, whether or not the monitor extension is installed: what is registered here is read on every tick.
 */
export function monitorHooks(ctx: AppContext): MonitorHooks {
  let hooks = registry.get(ctx);
  if (!hooks) {
    const created: MonitorHooks = {
      pool: null,
      agents: null,
      schedules: null,
      sources: [],
      alertRules: [],
      services: new Map(),
      alertListeners: new Set(),
      monitor: null,
      onAlert(listener) {
        created.alertListeners.add(listener);
        return () => created.alertListeners.delete(listener);
      },
      setServicesProvider(name, provider) {
        if (provider) created.services.set(name, provider);
        else created.services.delete(name);
      },
      setPoolProvider(provider) {
        created.pool = provider;
      },
      setAgentsProvider(provider) {
        created.agents = provider;
      },
      setSchedulesProvider(provider) {
        created.schedules = provider;
      },
      registerSource(source) {
        created.sources = [...created.sources.filter((existing) => existing.name !== source.name), source];
      },
      registerAlertRule(rule) {
        created.alertRules = [...created.alertRules.filter((existing) => existing.id !== rule.id), rule];
      },
      removeAlertRule(id) {
        created.alertRules = created.alertRules.filter((existing) => existing.id !== id);
      },
    };
    hooks = created;
    registry.set(ctx, hooks);
  }
  return hooks;
}
