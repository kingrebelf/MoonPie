/** Pure helpers of the Health tab: what state a worker card shows, the summary counts, and the grouping. */
import type { InstallHealthReport, InstallHealthWorker } from '../../api';

/** What one worker card says, most urgent first. */
export type HealthStatus = 'running' | 'pass' | 'fail' | 'timeout' | 'error' | 'missing' | 'unchecked';

export function healthStatus(worker: InstallHealthWorker): HealthStatus {
  if (worker.running) return 'running';
  if (worker.last) return worker.last.outcome;
  return worker.install.installed ? 'unchecked' : 'missing';
}

export const STATUS_LABEL: Record<HealthStatus, string> = {
  running: 'Checking…',
  pass: 'Passed',
  fail: 'Failed',
  timeout: 'Timed out',
  error: 'Could not run',
  missing: 'Not installed',
  unchecked: 'Not checked yet',
};

export const STATUS_TONE: Record<HealthStatus, 'ok' | 'danger' | 'warn' | 'info' | 'neutral'> = {
  running: 'info',
  pass: 'ok',
  fail: 'danger',
  timeout: 'warn',
  error: 'danger',
  missing: 'neutral',
  unchecked: 'neutral',
};

export interface HealthSummary {
  total: number;
  installed: number;
  passed: number;
  failed: number;
  running: number;
  unchecked: number;
}

/** Counts over the workers that are in use (configured), so optional extras do not make a healthy server look bad. */
export function summarise(report: InstallHealthReport | undefined): HealthSummary {
  const inUse = (report?.workers ?? []).filter((w) => w.configured && w.enabled);
  const status = inUse.map(healthStatus);
  return {
    total: inUse.length,
    installed: inUse.filter((w) => w.install.installed).length,
    passed: status.filter((s) => s === 'pass').length,
    failed: status.filter((s) => s === 'fail' || s === 'timeout' || s === 'error').length,
    running: (report?.workers ?? []).filter((w) => w.running).length,
    unchecked: status.filter((s) => s === 'unchecked' || s === 'missing').length,
  };
}

export interface HealthGroups {
  /** Configured and enabled in the pool. */
  inUse: InstallHealthWorker[];
  /** Optional extras that are not in use yet. */
  optional: InstallHealthWorker[];
  /** Everything else (a worker not configured, or disabled). */
  other: InstallHealthWorker[];
}

export function groupWorkers(workers: readonly InstallHealthWorker[]): HealthGroups {
  const groups: HealthGroups = { inUse: [], optional: [], other: [] };
  for (const w of workers) {
    if (w.configured && w.enabled) groups.inUse.push(w);
    else if (w.optional) groups.optional.push(w);
    else groups.other.push(w);
  }
  return groups;
}

/** Failed required checks first, then failed optional ones, then the passed ones. */
export function orderedChecks(worker: InstallHealthWorker): NonNullable<InstallHealthWorker['last']>['checks'] {
  const rank = (c: { ok: boolean; required: boolean }): number => (c.ok ? 2 : c.required ? 0 : 1);
  return [...(worker.last?.checks ?? [])].sort((a, b) => rank(a) - rank(b));
}

/** A model kind the kind badge knows; anything else shows as `external`. */
const KINDS = ['llm', 'image', 'cutout', '3d', 'sound', 'music', 'video', 'avatar', 'voice', 'decisions', 'external'] as const;
export type BadgeKind = (typeof KINDS)[number];
export function badgeKind(kind: string): BadgeKind {
  return (KINDS as readonly string[]).includes(kind) ? (kind as BadgeKind) : 'external';
}
