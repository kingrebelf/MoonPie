/**
 * The monitor (`/api/monitor/*`, `/metrics`). Live data comes through `useMonitor()`, which shares one stream.
 * Every one of these routes, `/metrics` included, exists on `full` listeners only: never on a `public-api` listener.
 */
import type {
  MonitorAlertEvent, MonitorAlertsResponse, MonitorAuditResponse, MonitorCatalogue, MonitorFrame, MonitorLifetime, MonitorRequestsResponse,
  MonitorSeriesResponse, MonitorSnapshot, MonitorStorage, MonitorSwitchesResponse, MonitorUsageGroup, MonitorUsageResponse, UsageRange,
} from '@moonpie/shared';
import { request } from '../http';
import { ROUTES, get, post, sig, sseStream } from './core';
import type { CallOptions } from './core';

export interface SeriesQuery {
  /** One metric name or several, comma separated (`gpu.temp_c,gpu.power_w`). Names are in the catalogue. */
  metric: string;
  /** Label filter, for example `gpu=0`. */
  labels?: string;
  /** Epoch seconds, or relative to now (`-15m`, `-6h`, `-7d`). Default: the last hour. */
  from?: number | string;
  to?: number | string;
  /** Seconds per bucket; the server may raise it to the tier's resolution, and answers with at most 2000 buckets. */
  step?: number;
}

export interface RequestsQuery {
  limit?: number;
  before?: number;
  key_id?: string;
  model?: string;
  route?: string;
  class?: 'interactive' | 'standard' | 'batch';
  status?: 'ok' | 'error';
  /** Stored request and response bodies: needs the `admin` scope and `settings.logging.store_bodies` (403 otherwise). */
  bodies?: 1;
}

/**
 * One message of `GET /api/monitor/stream`: a whole `snapshot` first (and again after this client fell behind), then
 * `fast` frames every tick and `slow` frames every slow tick, each replacing whole sections of the snapshot, and one
 * `alert` per alert that changes state. Fold them with `applyMonitorEvent` (hooks.ts).
 */
export type MonitorStreamEvent =
  | { event: 'snapshot'; data: MonitorSnapshot }
  | { event: 'fast' | 'slow'; data: MonitorFrame }
  | { event: 'alert'; data: MonitorAlertEvent };

export const monitor = {
  snapshot: (o?: CallOptions) => get<MonitorSnapshot>(ROUTES.monitorSnapshot, o),
  /** Prefer `useMonitorValue()` / `useMonitor()`: the whole app shares one subscription. */
  stream: (o?: CallOptions) => sseStream<unknown>(ROUTES.monitorStream, o) as AsyncGenerator<MonitorStreamEvent, void, void>,
  catalogue: (o?: CallOptions) => get<MonitorCatalogue>(ROUTES.monitorCatalogue, o),
  /** Every metric must be in the catalogue: one unknown name fails the whole request with 400. */
  series: (q: SeriesQuery, o?: CallOptions) => get<MonitorSeriesResponse>(ROUTES.monitorSeries, o, { ...q }),
  usage: (q: { range: UsageRange; group: MonitorUsageGroup }, o?: CallOptions) => get<MonitorUsageResponse>(ROUTES.monitorUsage, o, { ...q }),
  requests: (q?: RequestsQuery, o?: CallOptions) => get<MonitorRequestsResponse>(ROUTES.monitorRequests, o, { ...q }),
  switches: (q?: { limit?: number; since?: number }, o?: CallOptions) => get<MonitorSwitchesResponse>(ROUTES.monitorSwitches, o, { ...q }),
  lifetime: (o?: CallOptions) => get<MonitorLifetime>(ROUTES.monitorLifetime, o),
  audit: (q?: { limit?: number; before?: number; action?: string; actor?: string }, o?: CallOptions) => get<MonitorAuditResponse>(ROUTES.monitorAudit, o, { ...q }),
  alerts: (o?: CallOptions) => get<MonitorAlertsResponse>(ROUTES.monitorAlerts, o),
  /** Drives, file systems and the last folder scan. Opening it starts a new scan when the last one is old (`monitor.storage_scan_hours`). */
  storage: (o?: CallOptions) => get<MonitorStorage>(ROUTES.monitorStorage, o),
  /** Start a folder scan now. Admin only. */
  scanStorage: () => post<MonitorStorage>(ROUTES.monitorStorageScan, {}),
  /** Prometheus text exposition (a key with `monitor:read`, or a session). `full` listeners only. */
  prometheus: (o?: CallOptions) => request<string>('GET', ROUTES.prometheus, { ...sig(o), as: 'text', headers: { Accept: 'text/plain' } }),
};
