import type { MetricDef, MonitorSnapshot } from '@moonpie/shared';
import type { MetricPoint } from './hooks.js';

type Def = [name: string, unit: string, description: string, labels?: string[], type?: 'gauge' | 'counter'];

const FAST: Def[] = [
  ['gpu.util_pct', '%', 'GPU utilisation', ['gpu']],
  ['gpu.vram_used_mb', 'MiB', 'GPU memory in use', ['gpu']],
  ['gpu.temp_c', '°C', 'GPU core temperature', ['gpu']],
  ['gpu.power_w', 'W', 'GPU board power draw', ['gpu']],
  ['gpu.fan_pct', '%', 'GPU fan speed (absent on passively cooled cards)', ['gpu']],
  ['gpu.throttled', 'bool', '1 while a thermal or hardware slowdown is active', ['gpu']],
  ['host.cpu_pct', '%', 'CPU busy time, all threads'],
  ['host.cpu_socket_pct', '%', 'CPU busy time of one socket', ['socket']],
  ['host.iowait_pct', '%', 'CPU time waiting for I/O'],
  ['host.load1', 'load', '1-minute load average'],
  ['host.ram_used_mb', 'MiB', 'RAM in use (total minus available)'],
  ['host.ram_available_mb', 'MiB', 'RAM available without swapping'],
  ['host.ram_cache_mb', 'MiB', 'Page cache (cached + buffers - shared)'],
  ['host.net_rx_bps', 'B/s', 'Network receive rate, physical interfaces'],
  ['host.net_tx_bps', 'B/s', 'Network transmit rate, physical interfaces'],
  ['host.disk_read_bps', 'B/s', 'Disk read rate, all physical disks'],
  ['host.disk_write_bps', 'B/s', 'Disk write rate, all physical disks'],
  ['power.total_w', 'W', 'Best available system power: wall meter, else GPUs + CPU + DRAM, else GPUs'],
  ['power.wall_w', 'W', 'Wall (AC input) power from the sensors helper'],
  ['power.gpus_w', 'W', 'Sum of GPU board power'],
  ['power.cpu_w', 'W', 'CPU package power, all sockets (RAPL)'],
  ['power.dram_w', 'W', 'DRAM power, all sockets (RAPL)'],
  ['power.other_w', 'W', 'Wall minus GPUs, CPU and DRAM: fans, disks, board, PSU losses'],
  ['power.bmc_temp_c', '°C', 'Board temperature from the BMC sensor records (sensors helper)', ['sensor']],
  ['llm.tokens_in_per_s', 'tok/s', 'Fresh prompt tokens evaluated per second, all replicas'],
  ['llm.tokens_out_per_s', 'tok/s', 'Tokens generated per second, all replicas'],
  ['llm.slots_busy', 'slots', 'LLM slots bound to a request'],
  ['llm.context_fill', 'ratio', 'Mean context fill of busy slots (0 to 1)'],
  ['queue.waiting', 'requests', 'Requests waiting for a slot', ['model']],
  ['queue.running', 'requests', 'Requests holding a slot', ['model']],
];

const SLOW: Def[] = [
  ['gpu.vram_foreign_mb', 'MiB', 'GPU memory held by processes that are not Moon-Pie\'s', ['gpu']],
  ['gpu.ecc_uncorrected', 'errors', 'Uncorrected ECC errors since the driver loaded', ['gpu'], 'counter'],
  ['host.ram_shared_mb', 'MiB', 'Shared memory (tmpfs, shm)'],
  ['host.ram_pinned_mb', 'MiB', 'Locked or unevictable pages'],
  ['host.ram_moonpie_mb', 'MiB', 'Resident memory of the server and its children'],
  ['host.swap_used_mb', 'MiB', 'Swap in use'],
  ['host.disk_used_pct', '%', 'Space used on a watched mount', ['mount']],
  ['host.temp_c', '°C', 'CPU package temperature', ['socket']],
  ['process.rss_mb', 'MiB', 'Resident memory of one model\'s processes', ['group']],
  ['power.cost_per_hour', 'currency/h', 'Running cost at the configured electricity price'],
  ['power.energy_kwh', 'kWh', 'Energy integrated since the ledger began', [], 'counter'],
  ['llm.slots_total', 'slots', 'LLM slots on ready replicas'],
  ['llm.ttft_ms_p50', 'ms', 'Median time to first token, last 5 minutes'],
  ['llm.ttft_ms_p95', 'ms', '95th percentile time to first token, last 5 minutes'],
  ['llm.cache_hit_ratio', 'ratio', 'Share of prompt tokens served from the prompt cache, last 5 minutes'],
  ['llm.prompt_uncached_tokens_p90', 'tokens', '90th percentile of the prompt tokens one LLM call read (not from the prompt cache), last 5 minutes'],
  ['llm.requests_per_min', 'req/min', 'LLM requests finished per minute, last 5 minutes'],
  ['llm.errors_per_min', 'req/min', 'LLM requests that failed per minute, last 5 minutes'],
  ['queue.oldest_wait_s', 's', 'Age of the oldest waiting request', ['model']],
  ['queue.wait_ms_p50', 'ms', 'Median queue wait, last 5 minutes (LLM requests; generator jobs from submission to start)', ['model']],
  ['queue.wait_ms_p95', 'ms', '95th percentile queue wait, last 5 minutes', ['model']],
  ['pool.replicas', 'replicas', 'Loaded replicas, LLM and generators'],
  ['pool.switches_per_hour', 'switches', 'Loads, unloads and evictions in the last hour'],
  ['pool.models_waiting', 'models', 'Models the scheduler has a waiting reason for'],
  ['pool.models_unhealthy', 'models', 'Models the scheduler cannot serve right now'],
  ['generators.active', 'jobs', 'Generator jobs queued, loading or running'],
  ['generators.running', 'jobs', 'Generator jobs running', ['kind']],
  ['generators.queue_wait_s_p50', 's', 'Median time from submission to start of generator jobs, last 24 hours', ['kind']],
  ['generators.queue_wait_s_p95', 's', '95th percentile time from submission to start of generator jobs, last 24 hours', ['kind']],
  ['services.running', 'services', 'Supervised children that are running'],
  ['services.unhealthy', 'services', 'Supervised children that are not healthy'],
  ['services.restarts', 'restarts', 'Restarts of all supervised children', [], 'counter'],
  ['tunnel.up', 'bool', '1 while the tunnel has at least one edge connection'],
  ['tunnel.connections', 'connections', 'Edge connections cloudflared reports ready'],
  ['fleet.sessions_running', 'sessions', 'Agent sessions running'],
  ['fleet.sessions_waiting', 'sessions', 'Agent sessions queued or waiting'],
  ['fleet.tokens_per_s', 'tok/s', 'Tokens per second used by agent sessions'],
  ['auth.failed_logins_5m', 'events', 'Failed sign-ins in the last 5 minutes'],
  ['auth.rejected_credentials_5m', 'events', 'Rejected API keys and sessions in the last 5 minutes'],
  ['auth.rate_limit_hits_5m', 'events', '429 answers from the rate limiter in the last 5 minutes'],
  ['http.requests_5m', 'requests', 'HTTP requests handled in the last 5 minutes'],
  ['http.errors_5m', 'requests', 'HTTP requests answered 4xx or 5xx in the last 5 minutes'],
  ['alerts.firing', 'alerts', 'Alerts firing'],
  ['monitor.tick_ms', 'ms', 'Time the last sampler tick took'],
  ['monitor.cpu_pct', '%', 'CPU of the whole server process (one core = 100), averaged since the previous slow tick'],
  ['server.rss_mb', 'MiB', 'Resident memory of the server process'],
  ['server.event_loop_delay_ms', 'ms', 'Longest event-loop delay of the server since the previous slow tick (a blocked loop delays every request)'],
];

const toDef = (cadence: 'fast' | 'slow') => ([name, unit, description, labels, type]: Def): MetricDef => ({ name, unit, description, labels: labels ?? [], type: type ?? 'gauge', cadence, source: 'monitor' });

/** Every metric the monitor itself records. Other modules add theirs through `monitorHooks(ctx).registerSource`. */
export const BUILTIN_METRICS: readonly MetricDef[] = [...FAST.map(toDef('fast')), ...SLOW.map(toDef('slow'))];

/** Canonical label string stored in the `labels` column: `k=v` pairs sorted by key and joined with commas. */
export function encodeLabels(labels: Record<string, string | number> | undefined): string {
  if (!labels) return '';
  const keys = Object.keys(labels);
  if (keys.length === 0) return '';
  if (keys.length === 1) return `${keys[0]}=${cleanLabel(String(labels[keys[0] as string]))}`;
  return keys.sort().map((key) => `${key}=${cleanLabel(String(labels[key]))}`).join(',');
}

function cleanLabel(value: string): string {
  return value.replace(/[,=\n"\\]/g, '_').slice(0, 120);
}

export function decodeLabels(text: string): Record<string, string> {
  const out: Record<string, string> = {};
  if (!text) return out;
  for (const pair of text.split(',')) {
    const eq = pair.indexOf('=');
    if (eq > 0) out[pair.slice(0, eq)] = pair.slice(eq + 1);
  }
  return out;
}

/** Turn a snapshot into stored points. A null reading produces no point (a gap), never a zero. */
export function flattenSnapshot(s: MonitorSnapshot): { fast: MetricPoint[]; slow: MetricPoint[] } {
  const fast: MetricPoint[] = [];
  const slow: MetricPoint[] = [];
  const put = (list: MetricPoint[], metric: string, value: number | null | undefined, labels?: Record<string, string | number>): void => {
    if (value === null || value === undefined || !Number.isFinite(value)) return;
    list.push(labels ? { metric, labels, value } : { metric, value });
  };
  for (const gpu of s.gpus) {
    const labels = { gpu: gpu.index };
    put(fast, 'gpu.util_pct', gpu.util_pct, labels);
    put(fast, 'gpu.vram_used_mb', gpu.vram_used_mb, labels);
    put(fast, 'gpu.temp_c', gpu.temp_c, labels);
    put(fast, 'gpu.power_w', gpu.power_w, labels);
    put(fast, 'gpu.fan_pct', gpu.fan_pct, labels);
    put(fast, 'gpu.throttled', gpu.throttled ? 1 : 0, labels);
    put(slow, 'gpu.vram_foreign_mb', gpu.foreign_vram_mb, labels);
    put(slow, 'gpu.ecc_uncorrected', gpu.ecc_uncorrected, labels);
  }
  const { cpu, ram } = s.host;
  put(fast, 'host.cpu_pct', cpu.util_pct);
  for (const socket of cpu.sockets) {
    put(fast, 'host.cpu_socket_pct', socket.util_pct, { socket: socket.socket });
    put(slow, 'host.temp_c', socket.temp_c, { socket: socket.socket });
  }
  put(fast, 'host.iowait_pct', cpu.iowait_pct);
  put(fast, 'host.load1', cpu.load?.[0]);
  put(fast, 'host.ram_used_mb', ram.used_mb);
  put(fast, 'host.ram_available_mb', ram.available_mb);
  put(fast, 'host.ram_cache_mb', ram.page_cache_mb);
  put(fast, 'host.net_rx_bps', s.host.net.rx_bps);
  put(fast, 'host.net_tx_bps', s.host.net.tx_bps);
  put(fast, 'host.disk_read_bps', s.host.io.read_bps);
  put(fast, 'host.disk_write_bps', s.host.io.write_bps);
  put(slow, 'host.ram_shared_mb', ram.shared_mb);
  put(slow, 'host.ram_pinned_mb', ram.pinned_mb);
  put(slow, 'host.ram_moonpie_mb', ram.moonpie_mb);
  put(slow, 'host.swap_used_mb', ram.swap_used_mb);
  for (const disk of s.host.disks) put(slow, 'host.disk_used_pct', disk.used_pct, { mount: disk.mount });
  for (const group of s.host.processes) put(slow, 'process.rss_mb', group.rss_mb, { group: group.key });
  put(fast, 'power.total_w', s.power.total_w);
  put(fast, 'power.wall_w', s.power.wall_w);
  put(fast, 'power.gpus_w', s.power.gpus_w);
  put(fast, 'power.cpu_w', s.power.cpu_w);
  put(fast, 'power.dram_w', s.power.dram_w);
  put(fast, 'power.other_w', s.power.other_w);
  for (const sensor of s.power.bmc_temps ?? []) put(slow, 'power.bmc_temp_c', sensor.temp_c, { sensor: sensor.name });
  put(slow, 'power.cost_per_hour', s.power.cost_per_hour);
  put(slow, 'power.energy_kwh', s.power.energy_kwh);
  put(fast, 'llm.tokens_in_per_s', s.llm.tokens_in_per_s);
  put(fast, 'llm.tokens_out_per_s', s.llm.tokens_out_per_s);
  put(fast, 'llm.slots_busy', s.llm.slots_busy);
  put(fast, 'llm.context_fill', s.llm.context_fill);
  put(slow, 'llm.slots_total', s.llm.slots_total);
  put(slow, 'llm.ttft_ms_p50', s.llm.ttft_ms_p50);
  put(slow, 'llm.ttft_ms_p95', s.llm.ttft_ms_p95);
  put(slow, 'llm.cache_hit_ratio', s.llm.cache_hit_ratio);
  put(slow, 'llm.prompt_uncached_tokens_p90', s.llm.prompt_uncached_tokens_p90);
  put(slow, 'llm.requests_per_min', s.llm.requests_per_min);
  put(slow, 'llm.errors_per_min', s.llm.errors_per_min);
  for (const queue of s.queues) {
    const labels = { model: queue.model };
    put(fast, 'queue.waiting', queue.waiting, labels);
    put(fast, 'queue.running', queue.running, labels);
    put(slow, 'queue.oldest_wait_s', queue.oldest_wait_s, labels);
    put(slow, 'queue.wait_ms_p50', queue.wait_ms_p50, labels);
    put(slow, 'queue.wait_ms_p95', queue.wait_ms_p95, labels);
  }
  put(slow, 'pool.replicas', s.pool.replicas.length + s.llm.replicas.filter((replica) => replica.state === 'ready' || replica.state === 'draining').length);
  put(slow, 'pool.switches_per_hour', s.pool.switches_last_hour);
  if (s.pool.available) {
    put(slow, 'pool.models_waiting', s.pool.decisions.length);
    put(slow, 'pool.models_unhealthy', s.pool.unhealthy_models.length);
  }
  put(slow, 'generators.active', s.generators.active);
  for (const kind of s.generators.by_kind) {
    put(slow, 'generators.running', kind.running, { kind: kind.kind });
    put(slow, 'generators.queue_wait_s_p50', kind.queue_wait_s_p50, { kind: kind.kind });
    put(slow, 'generators.queue_wait_s_p95', kind.queue_wait_s_p95, { kind: kind.kind });
  }
  put(slow, 'services.running', s.services.filter((service) => service.state === 'running').length);
  put(slow, 'services.unhealthy', s.services.filter((service) => !service.healthy && service.state !== 'stopped').length);
  put(slow, 'services.restarts', s.services.reduce((sum, service) => sum + service.restarts, 0));
  if (s.tunnel.enabled || s.tunnel.running) {
    put(slow, 'tunnel.up', s.tunnel.running && (s.tunnel.connections ?? 0) > 0 ? 1 : 0);
    put(slow, 'tunnel.connections', s.tunnel.connections);
  }
  if (s.fleet.available) {
    put(slow, 'fleet.sessions_running', s.fleet.sessions_running);
    put(slow, 'fleet.sessions_waiting', s.fleet.sessions_waiting);
    put(slow, 'fleet.tokens_per_s', s.fleet.tokens_per_s);
  }
  put(slow, 'auth.failed_logins_5m', s.auth.failed_logins_5m);
  put(slow, 'auth.rejected_credentials_5m', s.auth.rejected_credentials_5m);
  put(slow, 'auth.rate_limit_hits_5m', s.auth.rate_limit_hits_5m);
  put(slow, 'http.requests_5m', s.errors.requests_5m);
  put(slow, 'http.errors_5m', s.errors.errors_5m);
  put(slow, 'alerts.firing', s.alerts.filter((alert) => alert.state === 'firing').length);
  return { fast, slow };
}
