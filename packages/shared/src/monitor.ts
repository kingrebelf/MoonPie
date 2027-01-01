/**
 * Monitor contract (ARCHITECTURE section 10): the exact JSON of `/api/monitor/*`. Implemented by
 * `apps/server/src/monitor`. A value a sensor could not read is `null`, never 0: the UI shows "n/a" for it.
 *
 * Units are in the field names: `_mb` is MiB, `_bps` is bytes per second, `_w` is watts, `_s` seconds, `_ms`
 * milliseconds, `_pct` is 0 to 100, a `_ratio`/`_fill` is 0 to 1. Times are epoch seconds.
 */
import type { PriorityClass } from './auth.js';
import type { PoolDecision, PoolGpu, PoolReplica, PoolSwitch } from './contracts.js';
import type { ReplicaSnapshot } from './queue.js';
import type { AuditEntry, ServiceStatus } from './system.js';
import type { RequestRecord, UsageRange } from './usage.js';

// ---- snapshot sections ----------------------------------------------------------------------------------------

export interface MonitorGpuProcess {
  pid: number;
  /** Executable path as nvidia-smi reports it. */
  name: string;
  vram_mb: number;
  /** `moonpie` when the process is the server or a descendant of a supervised child, else `foreign`. */
  owner: 'moonpie' | 'foreign';
  /** Supervised child id (`<model>@gpu0`, a worker id), when owned. */
  service: string | null;
  model: string | null;
}

export interface MonitorGpu {
  index: number;
  uuid: string;
  name: string;
  util_pct: number | null;
  vram_used_mb: number | null;
  vram_total_mb: number | null;
  temp_c: number | null;
  /** Temperature at which the driver slows the card down, when it reports one. */
  temp_slowdown_c: number | null;
  power_w: number | null;
  power_limit_w: number | null;
  fan_pct: number | null;
  /** A thermal or hardware slowdown is active (not the ordinary software power cap). */
  throttled: boolean;
  /** Decoded `clocks_throttle_reasons.active`: `sw_power_cap`, `hw_slowdown`, `sw_thermal_slowdown`, `hw_thermal_slowdown`, `hw_power_brake_slowdown`, ... */
  throttle_reasons: string[];
  ecc_uncorrected: number | null;
  ecc_corrected: number | null;
  pcie: { gen: number | null; gen_max: number | null; width: number | null };
  processes: MonitorGpuProcess[];
  /** VRAM held by processes that are not Moon-Pie's. */
  foreign_vram_mb: number;
  /** Model ids resident on this card (LLM replicas and pool replicas). */
  resident_models: string[];
  /** Epoch seconds of the reading. */
  sampled_at: number;
}

export interface MonitorProcessGroup {
  /** Model id, or `moonpie-server`, or a service id that has no model. */
  key: string;
  kind: 'server' | 'llm' | 'worker' | 'tunnel' | 'other';
  services: string[];
  processes: number;
  /** Anonymous memory of every process plus the largest file/shm mapping (shared pages counted once). */
  rss_mb: number;
  /** Locked or pinned pages (`VmLck` + `VmPin`). */
  pinned_mb: number;
  cpu_pct: number | null;
  gpus: number[];
}

export interface MonitorDisk {
  mount: string;
  device: string;
  fs: string;
  /** Config paths that live on this mount (`home`, `models`, `outputs`, ...). */
  holds: string[];
  total_gb: number;
  used_gb: number;
  free_gb: number;
  used_pct: number;
  read_bps: number | null;
  write_bps: number | null;
}

export interface MonitorHost {
  hostname: string;
  uptime_s: number | null;
  cpu: {
    model: string;
    cores: number;
    threads: number;
    util_pct: number | null;
    iowait_pct: number | null;
    /** One entry per socket. */
    sockets: { socket: number; threads: number; util_pct: number | null; temp_c: number | null }[];
    load: [number, number, number] | null;
  };
  ram: {
    total_mb: number | null;
    /** total - available. */
    used_mb: number | null;
    free_mb: number | null;
    available_mb: number | null;
    /** Cached + Buffers - Shmem. */
    page_cache_mb: number | null;
    shared_mb: number | null;
    /** Mlocked + unevictable pages. */
    pinned_mb: number | null;
    swap_total_mb: number | null;
    swap_used_mb: number | null;
    /** Sum of `processes[].rss_mb`. */
    moonpie_mb: number;
    /** used - moonpie. */
    other_mb: number | null;
  };
  /** Moon-Pie's own processes, grouped by model, largest first. */
  processes: MonitorProcessGroup[];
  disks: MonitorDisk[];
  io: { read_bps: number | null; write_bps: number | null };
  net: { rx_bps: number | null; tx_bps: number | null; interfaces: { name: string; rx_bps: number; tx_bps: number }[] };
  /** Hottest hwmon sensors, hottest first. */
  temps: { chip: string; label: string; temp_c: number; crit_c: number | null }[];
}

export type MonitorPowerSource = 'wall' | 'components' | 'gpus' | 'none';

export interface MonitorPower {
  /** Best available total: wall meter, else GPUs + CPU + DRAM, else GPUs only. */
  total_w: number | null;
  /** What `total_w` is made of, so the UI can say "GPUs only" honestly. */
  basis: MonitorPowerSource;
  wall_w: number | null;
  wall_avg_w: number | null;
  wall_min_w: number | null;
  wall_max_w: number | null;
  wall_period_s: number | null;
  gpus_w: number | null;
  cpu_w: number | null;
  dram_w: number | null;
  /** wall - GPUs - CPU - DRAM: fans, disks, board, PSU losses. Null without a wall reading. */
  other_w: number | null;
  cpu_packages_w: Record<string, number>;
  dram_sockets_w: Record<string, number>;
  gpu_power_limit_w: number | null;
  psus: { psu: number; output_w: number; status: string }[];
  fans: { name: string; pct: number | null; rpm: number | null }[];
  /**
   * Board temperatures from the BMC's sensor records (inlet, CPUs, DIMMs, drives, power supplies, regulators), as the
   * sensors helper read them, in the BMC's order. Empty without the helper or without a BMC. Read about once a
   * minute; `host.temps` has the faster hwmon sensors. The server always sends it (optional only so that code
   * written against an older server still compiles).
   */
  bmc_temps?: { name: string; temp_c: number }[];
  /** Where each number came from; `null` when that source is absent. */
  sources: { wall: string | null; cpu: string | null; dram: string | null; gpu: string | null };
  /** State of the sensors helper file. */
  sensors: { file: string; present: boolean; age_s: number | null; stale: boolean };
  price_per_kwh: number;
  currency: string;
  cost_per_hour: number | null;
  /** Energy integrated by this server since `energy_since`. The lifetime route adds any imported legacy baseline. */
  energy_kwh: number;
  energy_since: number;
  energy_today_kwh: number;
}

export interface MonitorLlmSlot {
  id: number;
  state: 'idle' | 'reading' | 'generating';
  ctx_used: number;
  ctx_max: number;
}

export interface MonitorLlmReplica {
  id: string;
  model: string;
  gpu: number | null;
  state: ReplicaSnapshot['state'];
  healthy: boolean;
  slots_busy: number;
  slots_total: number;
  tokens_in_per_s: number | null;
  tokens_out_per_s: number | null;
  /** Null when the upstream has no `/slots`. */
  slots: MonitorLlmSlot[] | null;
  load_s: number | null;
  restarts: number;
}

export interface MonitorLlm {
  state: 'unloaded' | 'idle' | 'reading' | 'generating' | 'queued';
  /** Fresh prompt tokens evaluated per second, all replicas. */
  tokens_in_per_s: number;
  tokens_out_per_s: number;
  /** Over the last 5 minutes; null when no request finished. */
  ttft_ms_p50: number | null;
  ttft_ms_p95: number | null;
  slots_busy: number;
  slots_total: number;
  /** Mean and highest fill of busy slots, 0 to 1; null when `/slots` is unavailable. */
  context_fill: number | null;
  context_fill_max: number | null;
  /** Share of prompt tokens served from the prompt cache over the last 5 minutes. */
  cache_hit_ratio: number | null;
  /**
   * 90th percentile of the prompt tokens one LLM call had to read (not served from the prompt cache), last 5 minutes;
   * null when no call finished. High values with a high `cache_hit_ratio` mean a few lost caches or new conversations.
   */
  prompt_uncached_tokens_p90: number | null;
  requests_per_min: number;
  errors_per_min: number;
  queued: number;
  /** `upstream`: llama-server counters; `requests`: derived from finished requests only. */
  rate_source: 'upstream' | 'requests';
  replicas: MonitorLlmReplica[];
}

export interface MonitorQueue {
  model: string;
  kind: string;
  waiting: number;
  running: number;
  waiting_by_class: Record<PriorityClass, number>;
  capacity: number | null;
  free_slots: number | null;
  oldest_wait_s: number;
  /**
   * Queue wait over the last 5 minutes: of requests that finished (LLM queues), or of jobs that started running
   * (generator queues: submission to start, model loading included). Null when there was none.
   */
  wait_ms_p50: number | null;
  wait_ms_p95: number | null;
  /** Why the head of the queue is not running yet, in the scheduler's words; null when nothing waits or it is unknown. */
  waiting_reason: string | null;
}

export interface MonitorPool {
  available: boolean;
  gpus: PoolGpu[];
  replicas: PoolReplica[];
  /** GPU index to resident model ids. */
  resident: Record<string, string[]>;
  /** Newest first. */
  recent_switches: PoolSwitch[];
  switches_last_hour: number;
  failed_switches_last_hour: number;
  /** The scheduler's current reasons, one per waiting model. */
  decisions: PoolDecision[];
  /** Models the scheduler cannot serve right now, with its reason. */
  unhealthy_models: { model: string; reason: string | null; failures: number }[];
  /** Models that are configured but could not be registered. */
  problems: { model: string; reason: string }[];
}

export interface MonitorGenerators {
  /** Jobs created in the last 24 hours and those still open, per kind. */
  by_kind: {
    kind: string;
    queued: number;
    loading: number;
    running: number;
    succeeded_24h: number;
    failed_24h: number;
    cancelled_24h: number;
    /** Run time of jobs finished in the last 24 hours. */
    duration_s_p50: number | null;
    duration_s_p95: number | null;
    /**
     * Time from submission to the start of the run (queueing and model loading) of jobs created in the last 24 hours
     * that have started. Null when none has. Always sent by the server.
     */
    queue_wait_s_p50?: number | null;
    queue_wait_s_p95?: number | null;
  }[];
  active: number;
}

export interface MonitorService extends Omit<ServiceStatus, 'log_file'> {
  uptime_s: number | null;
  rss_mb: number | null;
  model: string | null;
}

export interface MonitorTunnel {
  enabled: boolean;
  running: boolean;
  /** Edge connections cloudflared reports ready. */
  connections: number | null;
  restarts: number;
  uptime_s: number | null;
  hostnames: { hostname: string; service: string | null; reachable: boolean | null; status: number | null; checked_at: number | null }[];
}

/** What the agents module reports (ARCHITECTURE section 11). Zeroes until that module registers a provider. */
export interface MonitorFleet {
  available: boolean;
  sessions_running: number;
  sessions_waiting: number;
  sessions_awaiting_permission: number;
  sessions_total: number;
  fleets_running: number;
  tokens_total: number;
  tokens_per_s: number;
  /** Scheduled agent tasks (docs/SCHEDULES.md); absent when the schedules module is off. */
  schedules?: MonitorSchedules;
}

/** The monitor's "Scheduled tasks" panel: upcoming in the next 24 h, running now, recent failures. */
export interface MonitorSchedules {
  available: boolean;
  /** `leader`: this process runs schedules; `standby`: another process holds the data directory's lock. */
  runner: 'leader' | 'standby' | 'off';
  total: number;
  active: number;
  paused: number;
  queued: number;
  running: { id: string; schedule_id: string; name: string; started_at: number | null; session_id: string | null }[];
  upcoming: { id: string; name: string; owner: string; at: number; summary: string }[];
  /** Failed or timed-out runs of the last 24 h, newest first (at most 10). */
  failures: { id: string; schedule_id: string; name: string; finished_at: number | null; error: string | null }[];
  /** Schedules whose last final outcomes failed in a row. */
  failing: { id: string; name: string; failure_streak: number; last_error: string | null }[];
}

export interface MonitorAuth {
  /** Counts over the last 5 minutes and the last hour. */
  failed_logins_5m: number;
  failed_logins_1h: number;
  lockouts_1h: number;
  rejected_credentials_5m: number;
  rejected_credentials_1h: number;
  /** 429 answers since the server started, and over the last 5 minutes. */
  rate_limit_hits_5m: number;
  rate_limit_hits_total: number;
  active_sessions: number;
  /**
   * Enabled owners with no verified recovery email, counted while `settings.auth.require_owner_email` is on (0 when it
   * is off). Absent from servers older than this field.
   */
  owners_without_recovery_email?: number;
  /**
   * Enabled owners without two-factor sign-in, counted while a `full` listener is published (`settings.network.public_urls`
   * is not empty); 0 otherwise. Absent from servers older than this field.
   */
  owners_without_totp?: number;
  /**
   * Accounts whose recovery requests hit the daily ceiling (`throttled_day`) in the last 24 hours: someone keeps asking
   * for recovery codes, which is guessing, not recovering. Absent from servers older than this field.
   */
  recovery_floods?: string[];
}

export interface MonitorErrors {
  /** Over the last 5 minutes, worst first. */
  by_route: { route: string; requests: number; errors_4xx: number; errors_5xx: number }[];
  requests_5m: number;
  errors_5m: number;
}

export type AlertSeverity = 'info' | 'warning' | 'critical';
export type AlertState = 'firing' | 'resolved';

export interface MonitorAlert {
  /** `<rule>` or `<rule>:<instance>` (for example `gpu_temp_high:2`). */
  id: string;
  rule: string;
  severity: AlertSeverity;
  state: AlertState;
  title: string;
  message: string;
  value: number | null;
  threshold: number | null;
  fired_at: number;
  resolved_at: number | null;
}

export interface MonitorCollectorHealth {
  collector: string;
  ok: boolean;
  /** Why a reading is missing or degraded. */
  note: string | null;
  last_ok_at: number | null;
}

/** `GET /api/monitor/snapshot`, and the `snapshot` event of `GET /api/monitor/stream`. */
export interface MonitorSnapshot {
  time: number;
  /** Increases by one with every sampler tick. */
  seq: number;
  /** Seconds between fast frames right now (shorter while someone is watching the stream). */
  interval_s: number;
  gpus: MonitorGpu[];
  host: MonitorHost;
  power: MonitorPower;
  llm: MonitorLlm;
  queues: MonitorQueue[];
  pool: MonitorPool;
  generators: MonitorGenerators;
  services: MonitorService[];
  tunnel: MonitorTunnel;
  fleet: MonitorFleet;
  auth: MonitorAuth;
  errors: MonitorErrors;
  /** Firing alerts, then alerts resolved in the last hour. */
  alerts: MonitorAlert[];
  health: MonitorCollectorHealth[];
}

export const MONITOR_FAST_SECTIONS = ['gpus', 'host', 'power', 'llm', 'queues'] as const;
export const MONITOR_SLOW_SECTIONS = ['pool', 'generators', 'services', 'tunnel', 'fleet', 'auth', 'errors', 'alerts', 'health'] as const;
export type MonitorSection = (typeof MONITOR_FAST_SECTIONS)[number] | (typeof MONITOR_SLOW_SECTIONS)[number];

/**
 * `fast` and `slow` events of the stream. Each key of `sections` replaces that top-level key of the snapshot:
 * `snapshot = { ...snapshot, ...frame.sections, time: frame.time, seq: frame.seq, interval_s: frame.interval_s }`.
 */
export interface MonitorFrame {
  time: number;
  seq: number;
  interval_s: number;
  sections: Partial<Pick<MonitorSnapshot, MonitorSection>>;
}

/** `alert` event of the stream: one state change. */
export interface MonitorAlertEvent {
  time: number;
  alert: MonitorAlert;
}

// ---- catalogue and series -------------------------------------------------------------------------------------

export interface MetricDef {
  /** Dotted name, for example `gpu.temp_c`. */
  name: string;
  unit: string;
  description: string;
  /** Label names every series of this metric carries (for example `gpu`). */
  labels: string[];
  type: 'gauge' | 'counter';
  /** `fast` series are stored every `store_interval_s`, `slow` ones every `slow_store_interval_s`. */
  cadence: 'fast' | 'slow';
  /** Module that publishes it. */
  source: string;
}

/** `GET /api/monitor/catalogue`. */
export interface MonitorCatalogue {
  metrics: MetricDef[];
  cadence: { fast_interval_s: number; idle_interval_s: number; slow_interval_s: number; store_interval_s: number; slow_store_interval_s: number };
  retention: { raw_s: number; rollup_1m_s: number; rollup_1h_s: number };
}

export type MonitorSeriesTier = 'raw' | '1m' | '1h';

export interface MonitorSeriesLine {
  metric: string;
  labels: Record<string, string>;
  /** `metric` or `metric{gpu=0}`: unique in the response. */
  key: string;
  unit: string;
  /** Aligned with `times`; `null` where no sample fell in the bucket. */
  avg: (number | null)[];
  min: (number | null)[];
  max: (number | null)[];
  last: (number | null)[];
}

/** `GET /api/monitor/series?metric=a,b&labels=gpu=0&from=&to=&step=`. */
export interface MonitorSeriesResponse {
  from: number;
  to: number;
  /** The step actually used (the request's step may be raised to the tier's resolution or to cap the point count). */
  step_s: number;
  tier: MonitorSeriesTier;
  /** Bucket start times. */
  times: number[];
  series: MonitorSeriesLine[];
}

// ---- usage, requests, switches, lifetime, audit, alerts -------------------------------------------------------

export const MONITOR_USAGE_GROUPS = ['key', 'model', 'kind'] as const;
export type MonitorUsageGroup = (typeof MONITOR_USAGE_GROUPS)[number];

export interface MonitorUsageCounts {
  /** Usage events: one per LLM request and one per generator job. */
  requests: number;
  failed: number;
  /** Fresh (not cached) prompt tokens. */
  input_tokens: number;
  cached_tokens: number;
  output_tokens: number;
  images: number;
  cutouts: number;
  assets_3d: number;
  sounds: number;
  videos: number;
  video_seconds: number;
  /** Voice and avatar jobs. */
  speech: number;
  /** Every generator job, whatever its kind. */
  jobs: number;
  /** LLM request time plus generator job run time, seconds. */
  generation_seconds: number;
}

export interface MonitorUsageBucket extends MonitorUsageCounts {
  time: number;
}

export interface MonitorUsageRow {
  /** Key id, model id or kind. `session` groups requests made from the web UI without a key. */
  id: string;
  label: string;
  type: 'api_key' | 'session' | 'model' | 'kind';
  /** Keys only. */
  active?: boolean;
  legacy?: boolean;
  last_four?: string;
  totals: MonitorUsageCounts;
  series: MonitorUsageBucket[];
}

/** `GET /api/monitor/usage?range=1h|24h|7d|30d&group=key|model|kind`. */
export interface MonitorUsageResponse {
  range: UsageRange;
  group: MonitorUsageGroup;
  since: number;
  until: number;
  bucket_seconds: number;
  totals: MonitorUsageCounts;
  rows: MonitorUsageRow[];
}

export interface MonitorRequestRow extends Omit<RequestRecord, 'client_ip' | 'request_body' | 'response_body'> {
  key_name: string | null;
  user_name: string | null;
  /** Only with `bodies=1`, an `admin` principal, and `settings.logging.store_bodies` on. */
  request_body?: string | null;
  response_body?: string | null;
}

/** `GET /api/monitor/requests?limit=&before=&key_id=&model=&route=&status=ok|error&bodies=1`. */
export interface MonitorRequestsResponse {
  requests: MonitorRequestRow[];
  /** Pass as `before` for the next page; null on the last page. */
  next_before: number | null;
  /** True when `settings.logging.store_bodies` is on. */
  bodies_logged: boolean;
  /** Since the oldest kept record. */
  totals: { since: number | null; requests: number; failed: number; input_tokens: number; cached_tokens: number; output_tokens: number };
}

export interface MonitorSwitchRow extends PoolSwitch {
  replica: string | null;
}

export interface MonitorSwitchStats {
  /** Model that was loaded. */
  model: string;
  count: number;
  failed: number;
  last_at: number;
  last_gpu: number | null;
  last_cause: string;
  /** Whole switch-over: making room (unloads and evictions on that GPU just before) plus the load. */
  last_ms: number | null;
  avg_ms: number | null;
  fastest_ms: number | null;
  slowest_ms: number | null;
  unload_avg_ms: number | null;
  load_avg_ms: number | null;
}

/** `GET /api/monitor/switches?limit=&since=`. */
export interface MonitorSwitchesResponse {
  since: number;
  stats: MonitorSwitchStats[];
  /** Newest first, for a timeline. */
  rows: MonitorSwitchRow[];
  failed: number;
}

/** Price basis of the savings estimate; every number is editable (`PATCH /api/settings`, `monitor.prices`). */
export interface MonitorPrices {
  currency: string;
  llm_model: string;
  llm_input_per_m: number;
  llm_cached_input_per_m: number;
  llm_output_per_m: number;
  image_each: number;
  image_basis: string;
  asset_3d_each: number;
  asset_3d_basis: string;
  sound_each: number;
  sound_basis: string;
  video_per_second: number;
  video_basis: string;
  electricity_per_kwh: number;
}

/** `GET /api/monitor/lifetime`. */
export interface MonitorLifetime {
  tokens: {
    input_tokens: number;
    cached_tokens: number;
    output_tokens: number;
    total_tokens: number;
    requests: number;
    /** Oldest usage counted (the imported legacy baseline may reach back further than this server). */
    since: number;
    /** From here on every token is counted exactly. */
    exact_since: number;
  };
  generators: {
    images: number;
    cutouts: number;
    assets_3d: number;
    sounds: number;
    videos: number;
    video_seconds: number;
    speech: number;
    jobs: number;
    /** Failed generator jobs only (failed LLM requests are in `GET /api/monitor/requests`, `totals.failed`). */
    failed: number;
    /** Seconds generator jobs ran; LLM request time is not part of it. */
    generation_seconds: number;
    first: number | null;
  };
  /** What the same work would have cost at `prices`, in `prices.currency`. Energy is reported apart, not subtracted. */
  savings: { llm: number; images: number; assets_3d: number; sounds: number; video: number; total: number };
  energy: { kwh: number; since: number; cost: number };
  prices: MonitorPrices;
  /** Totals imported from the legacy ledger, already included above. Null when nothing was imported. */
  baseline: { imported_at: number; source: string; tokens: number; requests: number; energy_kwh: number } | null;
}

/** `GET /api/monitor/audit?limit=&before=&action=&actor=`. */
export interface MonitorAuditResponse {
  entries: AuditEntry[];
  next_before: number | null;
}

export interface MonitorAlertRule {
  id: string;
  severity: AlertSeverity;
  title: string;
  description: string;
  enabled: boolean;
  /** Seconds the condition must hold before the alert fires. */
  for_s: number;
  threshold: number | null;
  unit: string | null;
}

/** `GET /api/monitor/alerts`. */
export interface MonitorAlertsResponse {
  firing: MonitorAlert[];
  /** Newest first: every transition kept (the last 500). */
  history: MonitorAlert[];
  rules: MonitorAlertRule[];
  webhook_configured: boolean;
}

// ---- storage --------------------------------------------------------------------------------------------------

/** What a file is, told from its name. The order is the order of the chart's colours. */
export const STORAGE_KINDS = ['models', 'images', 'video', 'audio', 'archives', 'data', 'code', 'other'] as const;
export type StorageKind = (typeof STORAGE_KINDS)[number];
export type StorageDriveType = 'nvme' | 'ssd' | 'hdd' | 'virtual' | 'unknown';

/** One physical drive (a whole disk, or a logical volume of a hardware RAID controller, which looks the same). */
export interface StorageDrive {
  /** Kernel name: `sda`, `nvme0n1`. */
  name: string;
  model: string | null;
  type: StorageDriveType;
  size_bytes: number;
  removable: boolean;
  temp_c: number | null;
  /** Share of the time the drive was working between the last two readings. Null until there are two. */
  busy_pct: number | null;
  read_bps: number | null;
  write_bps: number | null;
  /** Mount points of the file systems that live on it; empty for a drive nothing uses. */
  mounts: string[];
}

export interface StorageKindUse {
  kind: StorageKind;
  bytes: number;
  files: number;
}

/** A folder (or one large file) in the folder map. What `children` do not add up to is small files and folders. */
export interface StorageNode {
  name: string;
  bytes: number;
  files: number;
  /** The kind that takes most of it. */
  kind: StorageKind;
  /** True for a single file. */
  file?: boolean;
  children?: StorageNode[];
}

/** What the last folder scan found on one file system. Sizes are the space taken on disk, hard links counted once. */
export interface StorageUsage {
  scanned_at: number;
  duration_s: number;
  /** False when the scan hit its time limit: the numbers are a lower bound. */
  complete: boolean;
  bytes: number;
  files: number;
  folders: number;
  /** Folders the server's user may not open. Their contents are part of "used" but of nothing below. */
  denied: number;
  kinds: StorageKindUse[];
  /** Moon-Pie's own parts that live here (models, outputs, database ...), largest first. */
  areas: { label: string; bytes: number; files: number }[];
  /** Folder names and file paths are for admins: null for everyone else. */
  tree: StorageNode | null;
  largest: { path: string; bytes: number; modified_at: number; kind: StorageKind }[] | null;
}

export interface StorageFilesystem {
  mount: string;
  device: string;
  fs: string;
  label: string | null;
  read_only: boolean;
  network: boolean;
  /** Names of the physical drives underneath. */
  drives: string[];
  type: StorageDriveType | 'network';
  /** Linux software RAID underneath, for example `raid0`. */
  raid: { level: string; degraded: boolean } | null;
  total_bytes: number;
  used_bytes: number;
  /** What an ordinary program can still write. */
  free_bytes: number;
  /** Kept back by the file system for root. */
  reserved_bytes: number;
  used_pct: number;
  /** Null on file systems without a fixed number of inodes (btrfs, NTFS). */
  inodes: { total: number; used: number; used_pct: number } | null;
  /** Moon-Pie parts whose free space the monitor watches here (the same labels as `host.disks[].holds`). */
  holds: string[];
  /** Straight-line trend over the stored history (at most 14 days); null with less than a day of it. */
  trend: { days: number; bytes_per_day: number; full_in_days: number | null } | null;
  usage: StorageUsage | null;
}

export interface StorageScanState {
  running: boolean;
  /** File system being read now. */
  mount: string | null;
  files: number;
  started_at: number | null;
  finished_at: number | null;
  error: string | null;
  /** Hours after which opening the page starts a new scan; 0: only the button does. */
  every_hours: number;
}

/** `GET /api/monitor/storage`. `POST /api/monitor/storage/scan` (admin) starts a folder scan and answers the same. */
export interface MonitorStorage {
  time: number;
  filesystems: StorageFilesystem[];
  drives: StorageDrive[];
  scan: StorageScanState;
}

/** Table names the core creates for the monitor (see apps/server/src/db/migrations.ts). */
export const METRIC_TABLES = { raw: 'metric_samples', minute: 'metric_rollup_1m', hour: 'metric_rollup_1h' } as const;
