/**
 * Zod mirrors of the monitor and pool contracts (`packages/shared/src/monitor.ts`, the pool part of `contracts.ts`),
 * each tied to its shared interface with `mirror`, so a field added, removed or retyped there stops this file from
 * compiling. Strict objects: an extra field in a mock answer fails too. The same schemas check a real server (live).
 */
import { z } from 'zod';
import { AuditEntrySchema, PriorityClassSchema, QueueSnapshotSchema, ReplicaSnapshotSchema, ReplicaStateSchema, SERVICE_STATES, STORAGE_KINDS, USAGE_RANGES } from '@moonpie/shared';
import type {
  MetricDef, MonitorAlert, MonitorAlertEvent, MonitorAlertRule, MonitorAlertsResponse, MonitorAuditResponse, MonitorAuth, MonitorCatalogue, MonitorCollectorHealth, MonitorDisk, MonitorErrors,
  MonitorFleet, MonitorFrame, MonitorGenerators, MonitorGpu, MonitorGpuProcess, MonitorHost, MonitorLifetime, MonitorLlm, MonitorLlmReplica, MonitorLlmSlot, MonitorPool, MonitorPower, MonitorPrices,
  MonitorProcessGroup, MonitorQueue, MonitorRequestRow, MonitorRequestsResponse, MonitorSeriesLine, MonitorSeriesResponse, MonitorService, MonitorSnapshot, MonitorSwitchRow, MonitorSwitchStats,
  MonitorStorage, MonitorSwitchesResponse, MonitorTunnel, MonitorUsageBucket, MonitorUsageCounts, MonitorUsageResponse, MonitorUsageRow, PoolDecision, PoolGpu, PoolLease, PoolModelStatus, PoolQueue, PoolReplica,
  PoolSnapshot, PoolSwitch, PoolTunables, StorageNode, StorageUsage,
} from '@moonpie/shared';
import { mirror } from '../harness';

const num = z.number();
const nn = z.number().nullable();
const str = z.string();
const sn = z.string().nullable();
/** Epoch SECONDS: a time in milliseconds (13 digits) fails here, which is the unit mistake the interim mock made. */
const time = z.number().min(1e9).max(1e11);
const timeN = time.nullable();
const pct = z.number().min(0).max(100);
const ratio = z.number().min(0).max(1);
const count = z.number().int().nonnegative();
const classCounts = z.strictObject({ interactive: count, standard: count, batch: count });
const KINDS = ['llm', 'image', 'cutout', '3d', 'sound', 'music', 'video', 'avatar', 'voice', 'train', 'render', 'decisions', 'external'] as const;

// ---- pool ---------------------------------------------------------------------------------------------------

export const PoolGpuSchema = mirror<PoolGpu>()(
  z.strictObject({
    index: count, name: str, vram_total_mb: num, vram_used_mb: num, vram_reserved_mb: num, draining: z.boolean(), residents: z.array(str),
    vram_free_mb: num.optional(), vram_foreign_mb: num.optional(),
    reservations: z.array(z.strictObject({ replica: str, model: str, vram_mb: num, external: z.boolean(), holding: z.boolean().optional() })).optional(),
    avoid: z.record(str, num).optional(),
  }),
);

export const PoolReplicaSchema = mirror<PoolReplica>()(
  z.strictObject({
    id: str, model: str, kind: z.enum(KINDS), gpus: z.array(count), state: z.enum(['loading', 'ready', 'draining', 'unloading', 'failed']), borrowed: z.boolean(), capacity: count, busy: count,
    loaded_at: timeN, last_used_at: timeN, since: time.optional(), jobs: z.array(str).optional(), drain_for: sn.optional(), waiting_for: z.array(str).optional(), cause: str.optional(),
    port: nn.optional(), pid: nn.optional(),
  }),
);

export const PoolSwitchSchema = mirror<PoolSwitch>()(
  z.strictObject({
    id: count, time, model: str, gpu: nn, action: z.enum(['load', 'unload', 'evict']), cause: str, duration_ms: nn, ok: z.boolean(), replica: sn.optional(), detail: z.record(str, z.unknown()).optional(),
  }),
);
export const MonitorSwitchRowSchema = mirror<MonitorSwitchRow>()(PoolSwitchSchema.extend({ replica: sn }));

export const PoolDecisionSchema = mirror<PoolDecision>()(z.strictObject({ time, model: str, gpu: nn, reason: str.min(1) }));

export const PoolQueueSchema = mirror<PoolQueue>()(
  z.strictObject({ model: str, waiting: count, running: count, oldest_wait_s: num, waiting_by_class: classCounts.optional(), capacity: num.optional(), free_slots: num.optional(), waiting_reason: sn.optional() }),
);

export const PoolLeaseSchema = mirror<PoolLease>()(z.strictObject({ id: str, job_id: str, model: str, replica: str, class: PriorityClassSchema, since: time }));

export const PoolModelStatusSchema = mirror<PoolModelStatus>()(
  z.strictObject({
    id: str, kind: z.enum(KINDS), home: z.array(count), vram_mb: num, host_ram_mb: num, gpus_per_replica: z.union([z.literal(1), z.literal(2)]), min_replicas: count, max_replicas: count, idle_ttl_s: num,
    priority: num, capacity: count,
    spawn: z.strictObject({ cmd: str, args: z.array(str), env: z.record(str, str), health_path: str, port_base: num }).optional(),
    external: z.literal(true).optional(),
    eligible: z.array(count), vram_mb_by_gpu: z.record(str, num), pinned: z.boolean(), healthy: z.boolean(), failures: count, reason: sn, retry_at: nn,
  }),
);

export const PoolTunablesSchema = mirror<PoolTunables>()(
  z.strictObject({
    tick_ms: num, min_residency_s: num, max_service_s: num, host_ram_reserve_mb: num, scale_in_idle_s: num, scale_out_wait_s: num, min_yield_idle_s: num, min_return_idle_s: num, warm_start_delay_s: num, idle_ttl_follows_use: z.boolean(), idle_follow_ram_floor_mb: num, wait_free_s: num, vram_slack_mb: num, park_ttl_s: num,
    load_retry: z.strictObject({ max_failures: num, backoff_s: num, avoid_gpu_s: num, unhealthy_retry_s: num }),
  }),
);

export const PoolSnapshotSchema = mirror<PoolSnapshot>()(
  z.strictObject({
    time, gpus: z.array(PoolGpuSchema), replicas: z.array(PoolReplicaSchema), llm_replicas: z.array(ReplicaSnapshotSchema.strict()), queues: z.array(PoolQueueSchema),
    llm_queues: z.array(QueueSnapshotSchema.strict()), leases: z.array(PoolLeaseSchema), models: z.array(PoolModelStatusSchema).optional(), switches: z.array(PoolSwitchSchema).optional(),
    decisions: z.array(PoolDecisionSchema).optional(), decision_log: z.array(PoolDecisionSchema).optional(), host: z.strictObject({ ram_available_mb: nn, ram_reserve_mb: num }).optional(),
    problems: z.array(z.strictObject({ model: str, reason: str })).optional(), tunables: PoolTunablesSchema.optional(),
  }),
);

/** Answers of the admin actions of `/api/pool/*`. */
export const PoolLoadSchema = z.strictObject({ ok: z.literal(true), model: str, pinned: z.literal(true) });
export const PoolUnloadSchema = z.strictObject({ ok: z.literal(true), model: str, pinned: z.literal(false), unloading: z.array(str) });
export const PoolGpuActionSchema = z.strictObject({ ok: z.literal(true), gpu: count, draining: z.boolean() });
export const PoolModelPatchedSchema = z.strictObject({ ok: z.literal(true), model: PoolModelStatusSchema.nullable() });
export const PoolTunablesPatchedSchema = z.strictObject({ ok: z.literal(true), tunables: PoolTunablesSchema });

// ---- snapshot sections --------------------------------------------------------------------------------------

export const MonitorGpuProcessSchema = mirror<MonitorGpuProcess>()(z.strictObject({ pid: count, name: str, vram_mb: num, owner: z.enum(['moonpie', 'foreign']), service: sn, model: sn }));

export const MonitorGpuSchema = mirror<MonitorGpu>()(
  z.strictObject({
    index: count, uuid: str, name: str, util_pct: pct.nullable(), vram_used_mb: nn, vram_total_mb: nn, temp_c: nn, temp_slowdown_c: nn, power_w: nn, power_limit_w: nn, fan_pct: pct.nullable(),
    throttled: z.boolean(), throttle_reasons: z.array(str), ecc_uncorrected: nn, ecc_corrected: nn, pcie: z.strictObject({ gen: nn, gen_max: nn, width: nn }),
    processes: z.array(MonitorGpuProcessSchema), foreign_vram_mb: num, resident_models: z.array(str), sampled_at: time,
  }),
);

export const MonitorProcessGroupSchema = mirror<MonitorProcessGroup>()(
  z.strictObject({ key: str, kind: z.enum(['server', 'llm', 'worker', 'tunnel', 'other']), services: z.array(str), processes: count, rss_mb: num, pinned_mb: num, cpu_pct: nn, gpus: z.array(count) }),
);
export const MonitorDiskSchema = mirror<MonitorDisk>()(
  z.strictObject({ mount: str, device: str, fs: str, holds: z.array(str), total_gb: num, used_gb: num, free_gb: num, used_pct: pct, read_bps: nn, write_bps: nn }),
);
export const MonitorHostSchema = mirror<MonitorHost>()(
  z.strictObject({
    hostname: str, uptime_s: nn,
    cpu: z.strictObject({
      model: str, cores: count, threads: count, util_pct: pct.nullable(), iowait_pct: pct.nullable(), sockets: z.array(z.strictObject({ socket: count, threads: count, util_pct: pct.nullable(), temp_c: nn })),
      load: z.tuple([num, num, num]).nullable(),
    }),
    ram: z.strictObject({
      total_mb: nn, used_mb: nn, free_mb: nn, available_mb: nn, page_cache_mb: nn, shared_mb: nn, pinned_mb: nn, swap_total_mb: nn, swap_used_mb: nn, moonpie_mb: num, other_mb: nn,
    }),
    processes: z.array(MonitorProcessGroupSchema), disks: z.array(MonitorDiskSchema), io: z.strictObject({ read_bps: nn, write_bps: nn }),
    net: z.strictObject({ rx_bps: nn, tx_bps: nn, interfaces: z.array(z.strictObject({ name: str, rx_bps: num, tx_bps: num })) }),
    temps: z.array(z.strictObject({ chip: str, label: str, temp_c: num, crit_c: nn })),
  }),
);

const storageKind = z.enum(STORAGE_KINDS);
const driveType = z.enum(['nvme', 'ssd', 'hdd', 'virtual', 'unknown']);
export const StorageNodeSchema: z.ZodType<StorageNode> = z.lazy(() =>
  z.strictObject({ name: str, bytes: num, files: count, kind: storageKind, file: z.boolean().optional(), children: z.array(StorageNodeSchema).optional() }),
);
export const StorageUsageSchema = mirror<StorageUsage>()(
  z.strictObject({
    scanned_at: time, duration_s: num, complete: z.boolean(), bytes: num, files: count, folders: count, denied: count,
    kinds: z.array(z.strictObject({ kind: storageKind, bytes: num, files: count })), areas: z.array(z.strictObject({ label: str, bytes: num, files: count })),
    tree: StorageNodeSchema.nullable(), largest: z.array(z.strictObject({ path: str, bytes: num, modified_at: num, kind: storageKind })).nullable(),
  }),
);
export const MonitorStorageSchema = mirror<MonitorStorage>()(
  z.strictObject({
    time,
    filesystems: z.array(z.strictObject({
      mount: str, device: str, fs: str, label: sn, read_only: z.boolean(), network: z.boolean(), drives: z.array(str), type: z.enum(['nvme', 'ssd', 'hdd', 'virtual', 'unknown', 'network']),
      raid: z.strictObject({ level: str, degraded: z.boolean() }).nullable(), total_bytes: num, used_bytes: num, free_bytes: num, reserved_bytes: num, used_pct: pct,
      inodes: z.strictObject({ total: num, used: num, used_pct: pct }).nullable(), holds: z.array(str),
      trend: z.strictObject({ days: num, bytes_per_day: num, full_in_days: nn }).nullable(), usage: StorageUsageSchema.nullable(),
    })),
    drives: z.array(z.strictObject({ name: str, model: sn, type: driveType, size_bytes: num, removable: z.boolean(), temp_c: nn, busy_pct: pct.nullable(), read_bps: nn, write_bps: nn, mounts: z.array(str) })),
    scan: z.strictObject({ running: z.boolean(), mount: sn, files: count, started_at: nn, finished_at: nn, error: sn, every_hours: num }),
  }),
);

export const MonitorPowerSchema = mirror<MonitorPower>()(
  z.strictObject({
    total_w: nn, basis: z.enum(['wall', 'components', 'gpus', 'none']), wall_w: nn, wall_avg_w: nn, wall_min_w: nn, wall_max_w: nn, wall_period_s: nn, gpus_w: nn, cpu_w: nn, dram_w: nn, other_w: nn,
    cpu_packages_w: z.record(str, num), dram_sockets_w: z.record(str, num), gpu_power_limit_w: nn, psus: z.array(z.strictObject({ psu: num, output_w: num, status: str })),
    fans: z.array(z.strictObject({ name: str, pct: nn, rpm: nn })), bmc_temps: z.array(z.strictObject({ name: str, temp_c: num })).optional(), sources: z.strictObject({ wall: sn, cpu: sn, dram: sn, gpu: sn }),
    sensors: z.strictObject({ file: str, present: z.boolean(), age_s: nn, stale: z.boolean() }), price_per_kwh: num, currency: str, cost_per_hour: nn, energy_kwh: num, energy_since: time, energy_today_kwh: num,
  }),
);

export const MonitorLlmSlotSchema = mirror<MonitorLlmSlot>()(z.strictObject({ id: count, state: z.enum(['idle', 'reading', 'generating']), ctx_used: count, ctx_max: count }));
export const MonitorLlmReplicaSchema = mirror<MonitorLlmReplica>()(
  z.strictObject({
    id: str, model: str, gpu: nn, state: ReplicaStateSchema, healthy: z.boolean(), slots_busy: count, slots_total: count, tokens_in_per_s: nn, tokens_out_per_s: nn, slots: z.array(MonitorLlmSlotSchema).nullable(),
    load_s: nn, restarts: count,
  }),
);
export const MonitorLlmSchema = mirror<MonitorLlm>()(
  z.strictObject({
    state: z.enum(['unloaded', 'idle', 'reading', 'generating', 'queued']), tokens_in_per_s: num.nonnegative(), tokens_out_per_s: num.nonnegative(), ttft_ms_p50: nn, ttft_ms_p95: nn, slots_busy: count,
    slots_total: count, context_fill: ratio.nullable(), context_fill_max: ratio.nullable(), cache_hit_ratio: ratio.nullable(), prompt_uncached_tokens_p90: nn, requests_per_min: num, errors_per_min: num, queued: count,
    rate_source: z.enum(['upstream', 'requests']), replicas: z.array(MonitorLlmReplicaSchema),
  }),
);

export const MonitorQueueSchema = mirror<MonitorQueue>()(
  z.strictObject({ model: str, kind: str, waiting: count, running: count, waiting_by_class: classCounts, capacity: nn, free_slots: nn, oldest_wait_s: num, wait_ms_p50: nn, wait_ms_p95: nn, waiting_reason: sn }),
);

export const MonitorPoolSchema = mirror<MonitorPool>()(
  z.strictObject({
    available: z.boolean(), gpus: z.array(PoolGpuSchema), replicas: z.array(PoolReplicaSchema), resident: z.record(str, z.array(str)), recent_switches: z.array(PoolSwitchSchema), switches_last_hour: count,
    failed_switches_last_hour: count, decisions: z.array(PoolDecisionSchema), unhealthy_models: z.array(z.strictObject({ model: str, reason: sn, failures: count })), problems: z.array(z.strictObject({ model: str, reason: str })),
  }),
);

export const MonitorGeneratorsSchema = mirror<MonitorGenerators>()(
  z.strictObject({
    by_kind: z.array(z.strictObject({ kind: str, queued: count, loading: count, running: count, succeeded_24h: count, failed_24h: count, cancelled_24h: count, duration_s_p50: nn, duration_s_p95: nn, queue_wait_s_p50: nn.optional(), queue_wait_s_p95: nn.optional() })),
    active: count,
  }),
);

export const MonitorServiceSchema = mirror<MonitorService>()(
  z.strictObject({
    id: str, kind: str, state: z.enum(SERVICE_STATES), healthy: z.boolean(), pid: nn, started_at: timeN, restarts: count,
    last_exit: z.strictObject({ code: nn, signal: sn, at: time }).nullable(), uptime_s: nn, rss_mb: nn, model: sn,
  }),
);

export const MonitorTunnelSchema = mirror<MonitorTunnel>()(
  z.strictObject({
    enabled: z.boolean(), running: z.boolean(), connections: nn, restarts: count, uptime_s: nn,
    hostnames: z.array(z.strictObject({ hostname: str, service: sn, reachable: z.boolean().nullable(), status: nn, checked_at: timeN })),
  }),
);

export const MonitorFleetSchema = mirror<MonitorFleet>()(
  z.strictObject({ available: z.boolean(), sessions_running: count, sessions_waiting: count, sessions_awaiting_permission: count, sessions_total: count, fleets_running: count, tokens_total: num, tokens_per_s: num }),
);
export const MonitorAuthSchema = mirror<MonitorAuth>()(
  z.strictObject({
    failed_logins_5m: count, failed_logins_1h: count, lockouts_1h: count, rejected_credentials_5m: count, rejected_credentials_1h: count, rate_limit_hits_5m: count, rate_limit_hits_total: count, active_sessions: count,
  }),
);
export const MonitorErrorsSchema = mirror<MonitorErrors>()(
  z.strictObject({ by_route: z.array(z.strictObject({ route: str, requests: count, errors_4xx: count, errors_5xx: count })), requests_5m: count, errors_5m: count }),
);

export const MonitorAlertSchema = mirror<MonitorAlert>()(
  z.strictObject({
    id: str, rule: str, severity: z.enum(['info', 'warning', 'critical']), state: z.enum(['firing', 'resolved']), title: str.min(1), message: str, value: nn, threshold: nn, fired_at: time, resolved_at: timeN,
  }),
);
export const MonitorCollectorHealthSchema = mirror<MonitorCollectorHealth>()(z.strictObject({ collector: str, ok: z.boolean(), note: sn, last_ok_at: timeN }));

const sections = {
  gpus: z.array(MonitorGpuSchema), host: MonitorHostSchema, power: MonitorPowerSchema, llm: MonitorLlmSchema, queues: z.array(MonitorQueueSchema), pool: MonitorPoolSchema, generators: MonitorGeneratorsSchema,
  services: z.array(MonitorServiceSchema), tunnel: MonitorTunnelSchema, fleet: MonitorFleetSchema, auth: MonitorAuthSchema, errors: MonitorErrorsSchema, alerts: z.array(MonitorAlertSchema),
  health: z.array(MonitorCollectorHealthSchema),
};

export const MonitorSnapshotSchema = mirror<MonitorSnapshot>()(z.strictObject({ time, seq: count, interval_s: num.positive(), ...sections }));
export const MonitorFrameSchema = mirror<MonitorFrame>()(z.strictObject({ time, seq: count, interval_s: num.positive(), sections: z.strictObject(sections).partial() }));
export const MonitorAlertEventSchema = mirror<MonitorAlertEvent>()(z.strictObject({ time, alert: MonitorAlertSchema }));

// ---- catalogue and series -----------------------------------------------------------------------------------

export const MetricDefSchema = mirror<MetricDef>()(
  z.strictObject({ name: str.regex(/^[a-z0-9_]+(\.[a-z0-9_]+)+$/), unit: str, description: str.min(1), labels: z.array(str), type: z.enum(['gauge', 'counter']), cadence: z.enum(['fast', 'slow']), source: str }),
);
export const MonitorCatalogueSchema = mirror<MonitorCatalogue>()(
  z.strictObject({
    metrics: z.array(MetricDefSchema),
    cadence: z.strictObject({ fast_interval_s: num, idle_interval_s: num, slow_interval_s: num, store_interval_s: num, slow_store_interval_s: num }),
    retention: z.strictObject({ raw_s: num, rollup_1m_s: num, rollup_1h_s: num }),
  }),
);
const points = z.array(nn);
export const MonitorSeriesLineSchema = mirror<MonitorSeriesLine>()(z.strictObject({ metric: str, labels: z.record(str, str), key: str, unit: str, avg: points, min: points, max: points, last: points }));
export const MonitorSeriesResponseSchema = mirror<MonitorSeriesResponse>()(
  z.strictObject({ from: time, to: time, step_s: num.positive(), tier: z.enum(['raw', '1m', '1h']), times: z.array(time), series: z.array(MonitorSeriesLineSchema) }),
);

// ---- usage, requests, switches, lifetime, audit, alerts -------------------------------------------------------

const usageCounts = {
  requests: count, failed: count, input_tokens: count, cached_tokens: count, output_tokens: count, images: count, cutouts: count, assets_3d: count, sounds: count, videos: count, video_seconds: num, speech: count,
  jobs: count, generation_seconds: num,
};
export const MonitorUsageCountsSchema = mirror<MonitorUsageCounts>()(z.strictObject(usageCounts));
export const MonitorUsageBucketSchema = mirror<MonitorUsageBucket>()(z.strictObject({ time, ...usageCounts }));
export const MonitorUsageRowSchema = mirror<MonitorUsageRow>()(
  z.strictObject({
    id: str, label: str, type: z.enum(['api_key', 'session', 'model', 'kind']), active: z.boolean().optional(), legacy: z.boolean().optional(), last_four: str.optional(), totals: MonitorUsageCountsSchema,
    series: z.array(MonitorUsageBucketSchema),
  }),
);
export const MonitorUsageResponseSchema = mirror<MonitorUsageResponse>()(
  z.strictObject({ range: z.enum(USAGE_RANGES), group: z.enum(['key', 'model', 'kind']), since: time, until: time, bucket_seconds: num.positive(), totals: MonitorUsageCountsSchema, rows: z.array(MonitorUsageRowSchema) }),
);

export const MonitorRequestRowSchema = mirror<MonitorRequestRow>()(
  z.strictObject({
    id: str, time, key_id: sn, user_id: sn, model: sn, route: str, kind: str, class: PriorityClassSchema.nullable(), status: count, stream: z.boolean(), queue_wait_ms: num, ttft_ms: nn, duration_ms: num,
    prompt_tokens: count, cached_tokens: count, output_tokens: count, tokens_per_s: nn, finish_reason: sn, error: sn, replica: sn, batch_id: sn, key_name: sn, user_name: sn,
    request_body: sn.optional(), response_body: sn.optional(),
  }),
);
export const MonitorRequestsResponseSchema = mirror<MonitorRequestsResponse>()(
  z.strictObject({
    requests: z.array(MonitorRequestRowSchema), next_before: timeN, bodies_logged: z.boolean(),
    totals: z.strictObject({ since: timeN, requests: count, failed: count, input_tokens: count, cached_tokens: count, output_tokens: count }),
  }),
);

export const MonitorSwitchStatsSchema = mirror<MonitorSwitchStats>()(
  z.strictObject({ model: str, count, failed: count, last_at: time, last_gpu: nn, last_cause: str, last_ms: nn, avg_ms: nn, fastest_ms: nn, slowest_ms: nn, unload_avg_ms: nn, load_avg_ms: nn }),
);
export const MonitorSwitchesResponseSchema = mirror<MonitorSwitchesResponse>()(z.strictObject({ since: time, stats: z.array(MonitorSwitchStatsSchema), rows: z.array(MonitorSwitchRowSchema), failed: count }));

export const MonitorPricesSchema = mirror<MonitorPrices>()(
  z.strictObject({
    currency: str, llm_model: str, llm_input_per_m: num, llm_cached_input_per_m: num, llm_output_per_m: num, image_each: num, image_basis: str, asset_3d_each: num, asset_3d_basis: str, sound_each: num,
    sound_basis: str, video_per_second: num, video_basis: str, electricity_per_kwh: num,
  }),
);
export const MonitorLifetimeSchema = mirror<MonitorLifetime>()(
  z.strictObject({
    tokens: z.strictObject({ input_tokens: count, cached_tokens: count, output_tokens: count, total_tokens: count, requests: count, since: time, exact_since: time }),
    generators: z.strictObject({ images: count, cutouts: count, assets_3d: count, sounds: count, videos: count, video_seconds: num, speech: count, jobs: count, failed: count, generation_seconds: num, first: timeN }),
    savings: z.strictObject({ llm: num, images: num, assets_3d: num, sounds: num, video: num, total: num }),
    energy: z.strictObject({ kwh: num, since: time, cost: num }),
    prices: MonitorPricesSchema,
    baseline: z.strictObject({ imported_at: time, source: str, tokens: num, requests: num, energy_kwh: num }).nullable(),
  }),
);

export const MonitorAuditResponseSchema = mirror<MonitorAuditResponse>()(z.strictObject({ entries: z.array(AuditEntrySchema.strict()), next_before: nn }));

export const MonitorAlertRuleSchema = mirror<MonitorAlertRule>()(
  z.strictObject({ id: str, severity: z.enum(['info', 'warning', 'critical']), title: str.min(1), description: str.min(1), enabled: z.boolean(), for_s: num.nonnegative(), threshold: nn, unit: sn }),
);
export const MonitorAlertsResponseSchema = mirror<MonitorAlertsResponse>()(
  z.strictObject({ firing: z.array(MonitorAlertSchema), history: z.array(MonitorAlertSchema), rules: z.array(MonitorAlertRuleSchema), webhook_configured: z.boolean() }),
);

/** `{"error": {"code", "message"}}`: the Moon-Pie error shape of `/api/*`. */
export const ErrorSchema = z.strictObject({ error: z.strictObject({ code: str.min(1), message: str.min(1), param: str.optional() }) });
