/**
 * The mock machine: one simulation that every mock route reads, so GPU cards, queues, power, tokens/s,
 * switches and the request log always agree. Pure and timer-free (call `tick`), which keeps it testable.
 *
 * Inside, the simulation keeps its own small model of the machine (`Sim*` types, clock in epoch MILLISECONDS, as the
 * other mock modules expect of `world.now`). Everything it hands to a route is in the REAL contract of
 * `@moonpie/shared` (epoch seconds, MiB, `null` for unknown): `snapshot()`, `poolSnapshot()`, `switchRows()`, ...
 */
import type {
  MonitorAlert, MonitorAlertRule, MonitorCollectorHealth, MonitorFleet, MonitorGenerators, MonitorGpu, MonitorGpuProcess, MonitorHost, MonitorLlm, MonitorLlmReplica,
  MonitorPool, MonitorPower, MonitorQueue, MonitorRequestRow, MonitorService, MonitorSnapshot, MonitorSwitchRow, MonitorTunnel, PoolDecision, PoolGpu, PoolLease,
  PoolModelKind, PoolModelStatus, PoolQueue, PoolTunables, PoolReplica, PoolSnapshot, PoolSwitch, PriorityClass, QueueSnapshot, ReplicaSnapshot, Scope,
} from '../types';
import { PRIORITY_CLASSES } from '../types';
import type { PoolModelPatch } from '../endpoints/pool';
import { clamp, makeRng, round1, smoothNoise } from './rng';
import type { Rng } from './rng';
import { mockState, recordAudit } from './state';

/** Model kinds of the simulation (the contract's kinds). */
export type SimKind = PoolModelKind;

/** A model as the simulation knows it: the pool's fields plus a display label and the on/off switch. */
export interface SimModel {
  id: string;
  label: string;
  kind: SimKind;
  home: number[];
  vram_mb: number;
  host_ram_mb: number;
  gpus_per_replica: 1 | 2;
  min_replicas: number;
  max_replicas: number;
  idle_ttl_s: number;
  priority: number;
  capacity: number;
  enabled: boolean;
  external: boolean;
}

type SimReplicaState = 'loading' | 'ready' | 'busy' | 'draining';
type SwitchAction = PoolSwitch['action'];

/** One finished load, unload or eviction on one GPU. `time` is epoch ms, when it finished. */
export interface SimSwitch {
  id: number;
  time: number;
  action: SwitchAction;
  model_id: string;
  replica: string;
  gpu: number;
  cause: string;
  duration_ms: number;
  ok: boolean;
}

/** One finished request of the simulated traffic. `time` is epoch ms. */
export interface SimRequest {
  id: string;
  time: number;
  key_id: string;
  key_name: string;
  model: string;
  kind: SimKind;
  route: string;
  class: PriorityClass;
  status: number;
  queue_wait_ms: number;
  ttft_ms: number | null;
  prompt_tokens_fresh: number;
  prompt_tokens_cached: number;
  output_tokens: number;
  tokens_per_s: number | null;
  duration_ms: number;
  finish_reason: 'stop' | 'length' | 'cancel' | 'disconnect' | 'error';
  error: string | null;
  replica: string | null;
}

export interface SimTunnelRoute {
  hostname: string;
  service: string;
  listener: string;
  profile: string;
  healthy: boolean;
}

export interface SimTunnel {
  available: boolean;
  enabled: boolean;
  state: 'off' | 'starting' | 'online' | 'stopping' | 'error';
  message: string;
  connections: number;
  since: number | null;
  public_endpoint: string | null;
  routes: SimTunnelRoute[];
}

/** What the mock agents module reports each tick (`routes-agents.ts` writes these fields). */
export interface SimFleet {
  fleets_running: number;
  sessions_active: number;
  agents_running: number;
  agents_queued: number;
  agents_waiting_permission: number;
  tokens_s: number;
}

export interface GpuSpec {
  name: string;
  vram_mb: number;
  power_limit_w: number;
  /** Extra degrees from a worse spot in the chassis. */
  cooling_offset_c: number;
}

/** The machine's cards. Data, so another box is a different array. */
export const GPU_SPECS: GpuSpec[] = [
  { name: 'Tesla V100-PCIE-32GB', vram_mb: 32768, power_limit_w: 185, cooling_offset_c: 4.5 },
  { name: 'Tesla V100-PCIE-32GB', vram_mb: 32768, power_limit_w: 185, cooling_offset_c: 1 },
  { name: 'Tesla V100-PCIE-32GB', vram_mb: 32768, power_limit_w: 185, cooling_offset_c: 3 },
  { name: 'Tesla V100-PCIE-32GB', vram_mb: 32768, power_limit_w: 185, cooling_offset_c: 2 },
];

function pm(
  id: string, label: string, kind: SimKind, home: number[], vram_mb: number, host_ram_mb: number,
  o: { min?: number; max?: number; ttl?: number; prio?: number; cap?: number; gpus?: 1 | 2 } = {},
): SimModel {
  return {
    id, label, kind, home, vram_mb, host_ram_mb,
    gpus_per_replica: o.gpus ?? 1, min_replicas: o.min ?? 0, max_replicas: o.max ?? 1, idle_ttl_s: o.ttl ?? 300,
    priority: o.prio ?? 50, capacity: o.cap ?? 1, enabled: true, external: kind === 'external',
  };
}

export const LLM_DEFAULT = 'qwen3.8-27b';
export const LLM_UNCENSORED = 'qwen3.8-27b-uncensored';

export function defaultPoolModels(): SimModel[] {
  return [
    pm(LLM_DEFAULT, 'Qwen3.8-27B · Standard', 'llm', [0], 20400, 5200, { min: 1, max: 3, ttl: 75, prio: 100, cap: 4 }),
    pm(LLM_UNCENSORED, 'Qwen3.8-27B · Uncensored', 'llm', [3], 20400, 5200, { min: 1, max: 1, ttl: 900, prio: 100, cap: 2 }),
    pm('trellis2', 'TRELLIS.2', '3d', [1], 15800, 14000, { min: 1, prio: 50 }),
    pm('flux2-klein-4b', 'FLUX.2 Klein 4B', 'image', [2], 13400, 9000, { min: 1, prio: 55 }),
    pm('birefnet', 'Background removal', 'cutout', [2], 2600, 2400, { min: 1, prio: 30 }),
    pm('moss-soundeffect', 'MOSS-SoundEffect', 'sound', [3], 5100, 6200, { min: 1, prio: 40 }),
    pm('stable-audio-3', 'Stable Audio 3', 'sound', [], 6900, 5400, { ttl: 300, prio: 38 }),
    pm('wan22-vace-fun', 'Wan 2.2 VACE-Fun', 'video', [], 27500, 17000, { ttl: 240, prio: 60, gpus: 2 }),
    pm('avatar', 'Avatar (MuseTalk)', 'avatar', [], 8600, 7000, { ttl: 300, prio: 45 }),
    pm('voice', 'Voice (Kokoro)', 'voice', [], 2900, 2600, { ttl: 300, prio: 35 }),
    pm('openjev-encoder', 'OpenJev encoder', 'external', [3], 3200, 1800, { min: 1, prio: 0 }),
  ];
}

export interface KeyRef {
  id: string;
  name: string;
  priority: PriorityClass;
  scopes: Scope[];
  /** Share of the simulated traffic. */
  weight: number;
  legacy?: string;
}

export const SEED_KEYS: KeyRef[] = [
  { id: 'k7f3a9c2', name: 'Desktop app · workstation', priority: 'interactive', scopes: ['llm', 'agents', 'projects'], weight: 5 },
  { id: 'b2e81d40', name: 'Agent fleet', priority: 'batch', scopes: ['llm', 'agents', 'projects'], weight: 6 },
  { id: 'c91d55aa', name: 'Game tools', priority: 'standard', scopes: ['llm', 'images', '3d', 'sound'], weight: 3 },
  { id: 'd4a07be1', name: 'Asset pipeline', priority: 'standard', scopes: ['images', '3d', 'sound', 'video', 'avatar', 'voice'], weight: 3 },
  { id: 'e55c1f09', name: 'Home assistant', priority: 'interactive', scopes: ['llm', 'decisions', 'voice'], weight: 1 },
  { id: 'f0a3c6d2', name: 'Dashboards (read only)', priority: 'batch', scopes: ['monitor:read'], weight: 0 },
  { id: 'lg5tr4t4', name: 'Old primary key', priority: 'standard', scopes: ['llm', 'decisions'], weight: 2, legacy: 'strata_' },
  { id: 'lgf1ux01', name: 'Old image API key', priority: 'standard', scopes: ['images'], weight: 1, legacy: 'flux_' },
];

export const SESSION_KEY: Pick<KeyRef, 'id' | 'name'> = { id: 'session', name: 'Web UI session' };

const KIND_SCOPE: Record<SimKind, Scope | null> = {
  llm: 'llm', image: 'images', cutout: 'images', '3d': '3d', sound: 'sound', music: 'sound', video: 'video', avatar: 'avatar', voice: 'voice', train: 'training', render: 'render', decisions: 'decisions', external: null,
};
const KIND_ROLE: Record<SimKind, string> = {
  llm: 'LLM', image: 'Image gen', cutout: 'Cutout', '3d': '3D gen', sound: 'Sound', music: 'Music', video: 'Video', avatar: 'Avatar', voice: 'Voice', train: 'Training', render: 'Render', decisions: 'Decisions', external: 'Encoder',
};
const LOAD_S: Record<SimKind, [number, number]> = {
  llm: [16, 26], image: [9, 14], cutout: [3, 5], '3d': [20, 30], sound: [7, 11], music: [60, 90], video: [45, 70], avatar: [14, 20], voice: [4, 7], train: [20, 40], render: [2, 4], decisions: [8, 14], external: [0, 0],
};

interface Traffic {
  model_id: string;
  /** Jobs per second at the daily mean. */
  rate: number;
  dur: [number, number];
  routes: [string, number][];
}
const TRAFFIC: Traffic[] = [
  { model_id: LLM_DEFAULT, rate: 0.2, dur: [0, 0], routes: [['/v1/chat/completions', 6], ['/v1/messages', 3], ['/v1/responses', 1]] },
  { model_id: LLM_UNCENSORED, rate: 0.035, dur: [0, 0], routes: [['/v1/chat/completions', 1]] },
  { model_id: 'trellis2', rate: 1 / 110, dur: [28, 46], routes: [['/v1/assets', 1]] },
  { model_id: 'flux2-klein-4b', rate: 1 / 26, dur: [4, 9], routes: [['/v1/images/generations', 1]] },
  { model_id: 'birefnet', rate: 1 / 140, dur: [1.5, 3], routes: [['/v1/images/cutout', 1]] },
  { model_id: 'moss-soundeffect', rate: 1 / 70, dur: [5, 12], routes: [['/v1/sounds', 1]] },
  { model_id: 'stable-audio-3', rate: 1 / 700, dur: [6, 12], routes: [['/v1/sounds', 1]] },
  { model_id: 'wan22-vace-fun', rate: 1 / 900, dur: [110, 190], routes: [['/v1/videos', 1]] },
  { model_id: 'avatar', rate: 1 / 800, dur: [14, 30], routes: [['/v1/avatars/generations', 1]] },
  { model_id: 'voice', rate: 1 / 420, dur: [2, 5], routes: [['/v1/audio/speech', 1]] },
];

export interface WorldJob {
  id: string;
  model_id: string;
  key_id: string;
  key_name: string;
  class: PriorityClass;
  route: string;
  state: 'queued' | 'running' | 'done' | 'cancelled';
  enqueued_at: number;
  started_at: number | null;
  finished_at: number | null;
  /** Service time once running. `Infinity` = held until `finish()` is called. */
  duration_s: number;
  replica_id: string | null;
  /** 1-based among waiting jobs of the model; 0 otherwise. */
  position: number;
  /** No ready replica yet: the model is loading or waiting for a GPU. */
  waiting_for_gpu: boolean;
  /** Submitted through a mock API route rather than by the simulation. */
  external: boolean;
  prompt_fresh: number;
  prompt_cached: number;
  output_tokens: number;
  ttft_s: number;
  tok_s: number;
  slot: number;
  fail: 'error' | 'length' | 'disconnect' | null;
}

export interface SubmitOptions {
  model_id: string;
  route: string;
  key_id?: string;
  key_name?: string;
  class?: PriorityClass;
  /** Omit or pass `Infinity` to hold the slot until `finish()`. */
  duration_s?: number;
  llm?: { prompt_fresh: number; prompt_cached: number; output_tokens: number };
}

interface ReplicaSim {
  id: string;
  model: SimModel;
  gpus: number[];
  state: SimReplicaState;
  loaded_at: number;
  started_at: number;
  last_used_at: number;
  load_s: number;
  load_elapsed: number;
  cause: string;
  unload_left: number;
  unload_s: number;
  drain_cause: string;
  drain_action: SwitchAction;
  pid: number;
  port: number;
  slots: (WorldJob | null)[];
}

interface GpuSim {
  index: number;
  spec: GpuSpec;
  draining: boolean;
  util: number;
  temp: number;
  power: number;
  fan: number;
  throttled: boolean;
  rx: number;
}

const RING = 3600;
/** One-second samples of every charted series for the last hour. */
class History {
  n = 0;
  head = 0;
  lastTime = 0;
  private data = new Map<string, Float32Array>();

  set(key: string, v: number): void {
    let a = this.data.get(key);
    if (!a) {
      a = new Float32Array(RING).fill(NaN);
      this.data.set(key, a);
    }
    a[this.head] = v;
  }
  advance(now: number): void {
    this.head = (this.head + 1) % RING;
    if (this.n < RING) this.n++;
    this.lastTime = now;
  }
  /** Mean of the samples in [t, t + stepMs), or NaN when the ring does not cover it. */
  at(key: string, t: number, stepMs: number): number {
    const a = this.data.get(key);
    if (!a || this.n === 0) return NaN;
    const oldest = this.lastTime - (this.n - 1) * 1000;
    if (t < oldest - 500 || t > this.lastTime + 500) return NaN;
    const count = Math.max(1, Math.min(Math.round(stepMs / 1000), 600));
    let sum = 0;
    let got = 0;
    const base = Math.round((t - oldest) / 1000);
    for (let k = 0; k < count; k++) {
      const i = base + k;
      if (i < 0 || i >= this.n) continue;
      const v = a[(this.head - this.n + i + RING * 2) % RING] as number;
      if (v === v) {
        sum += v;
        got++;
      }
    }
    return got ? sum / got : NaN;
  }
  get coveredFrom(): number {
    return this.n ? this.lastTime - (this.n - 1) * 1000 : Infinity;
  }
  /** Min / mean / max over the newest `count` samples. */
  stats(key: string, count: number): { min: number; avg: number; max: number } {
    const a = this.data.get(key);
    const n = Math.min(count, this.n);
    if (!a || n === 0) return { min: 0, avg: 0, max: 0 };
    let min = Infinity;
    let max = -Infinity;
    let sum = 0;
    for (let k = 1; k <= n; k++) {
      const v = a[(this.head - k + RING * 2) % RING] as number;
      if (v < min) min = v;
      if (v > max) max = v;
      sum += v;
    }
    return { min, avg: sum / n, max };
  }
}

/** Daily and weekly rhythm in [0, 1]: peak mid-afternoon, quiet at night and on weekends. */
export function diurnal(t: number): number {
  const d = new Date(t);
  const h = d.getHours() + d.getMinutes() / 60;
  const day = 0.5 + 0.5 * Math.cos(((h - 15) / 24) * 2 * Math.PI);
  const weekend = d.getDay() === 0 || d.getDay() === 6 ? 0.7 : 1;
  return day * weekend;
}

/** [mean, daily swing 0..1, noise amplitude, min, max] per catalogue metric, used to synthesise history older than the live ring. */
const MIB = 1_048_576;
const SYNTH: Record<string, [number, number, number, number, number]> = {
  'gpu.util_pct': [38, 0.6, 26, 0, 100], 'gpu.vram_used_mb': [24800, 0.03, 2600, 3200, 32768], 'gpu.vram_foreign_mb': [800, 0, 0, 0, 3200], 'gpu.temp_c': [58, 0.16, 7, 34, 86],
  'gpu.power_w': [92, 0.45, 38, 30, 185], 'gpu.fan_pct': [52, 0.25, 12, 22, 100],
  'power.wall_w': [640, 0.32, 110, 330, 1150], 'power.gpus_w': [370, 0.45, 95, 125, 740], 'power.cpu_w': [118, 0.25, 22, 70, 290],
  'power.dram_w': [29, 0.04, 2, 24, 36], 'power.other_w': [124, 0.08, 9, 100, 170],
  'host.cpu_pct': [14, 0.5, 9, 2, 100], 'host.cpu_socket_pct': [14, 0.5, 9, 2, 100], 'host.iowait_pct': [0.6, 0.4, 0.8, 0, 30], 'host.load1': [8.5, 0.5, 5, 0.4, 72],
  'host.ram_used_mb': [78000, 0.06, 6500, 40000, 250000], 'host.ram_available_mb': [176000, 0.04, 6500, 5000, 215000], 'host.ram_cache_mb': [145000, 0.02, 3000, 90000, 180000],
  'host.ram_moonpie_mb': [66000, 0.07, 6000, 30000, 200000],
  'host.disk_read_bps': [14 * MIB, 0.4, 30 * MIB, 0, 520 * MIB], 'host.disk_write_bps': [3.2 * MIB, 0.4, 3 * MIB, 0, 120 * MIB],
  'host.net_rx_bps': [0.5 * MIB, 0.5, 0.5 * MIB, 20_000, 40 * MIB], 'host.net_tx_bps': [1.1 * MIB, 0.5, 0.9 * MIB, 20_000, 60 * MIB],
  'llm.tokens_in_per_s': [520, 0.7, 420, 0, 5200], 'llm.tokens_out_per_s': [96, 0.7, 62, 0, 420], 'llm.ttft_ms_p50': [640, 0.3, 380, 120, 6000], 'llm.ttft_ms_p95': [1500, 0.3, 800, 300, 12000],
  'llm.slots_busy': [2.1, 0.7, 1.6, 0, 12], 'llm.slots_total': [6.6, 0.2, 1.8, 4, 14], 'llm.cache_hit_ratio': [0.71, 0.05, 0.12, 0.2, 0.97], 'llm.prompt_uncached_tokens_p90': [3200, 0.5, 2400, 0, 20000],
  'llm.context_fill': [0.31, 0.2, 0.14, 0.02, 0.95], 'llm.requests_per_min': [15, 0.7, 8, 0, 140], 'llm.errors_per_min': [0.2, 0.5, 0.4, 0, 5],
  'queue.waiting': [0.8, 0.8, 1.6, 0, 40], 'queue.running': [0.7, 0.7, 1.1, 0, 8], 'queue.oldest_wait_s': [2.4, 0.7, 4, 0, 120],
  'pool.replicas': [7, 0.1, 1.2, 4, 11], 'generators.active': [1.4, 0.6, 1.5, 0, 12], 'fleet.tokens_per_s': [140, 0.6, 120, 0, 600], 'alerts.firing': [0, 0, 0, 0, 0],
};

/** A plausible value of one series key (`gpu.temp_c{gpu=0}`) at time `t` (ms): the same key and time always give the same number. */
function synthValue(key: string, t: number): number {
  const brace = key.indexOf('{');
  let base = brace < 0 ? key : key.slice(0, brace);
  const sub = brace < 0 ? '' : key.slice(key.indexOf('=') + 1, -1);
  // The total is the wall reading on the mock machine: same curve, not an independent one.
  if (base === 'power.total_w') {
    base = 'power.wall_w';
    key = 'power.wall_w';
  }
  const s = SYNTH[base];
  if (!s) return 0;
  if (base === 'gpu.vram_foreign_mb') return Number(sub) === 3 ? 3200 : 0;
  let seed = 0;
  for (let i = 0; i < key.length; i++) seed = (seed * 31 + key.charCodeAt(i)) | 0;
  const [mean, swing, noise, lo, hi] = s;
  const f = 0.55 * smoothNoise(t / 1_800_000, seed) + 0.3 * smoothNoise(t / 240_000, seed + 7) + 0.15 * smoothNoise(t / 30_000, seed + 13);
  // Queue series are mostly zero with spikes; sharpen the noise for them.
  const spiky = base.startsWith('queue.') || base === 'llm.errors_per_min' || base === 'generators.active';
  const shaped = spiky ? Math.max(0, f - 0.55) * 4 : f * 2 - 1;
  let scale = 1;
  if (sub && base.startsWith('gpu.')) scale = [1.25, 0.8, 0.95, 1.05][Number(sub) % 4] ?? 1;
  if (sub && base.startsWith('queue.')) scale = sub === LLM_DEFAULT ? 2.2 : 0.5;
  if (base === 'gpu.vram_used_mb') scale = [0.84, 0.66, 0.68, 1.18][Number(sub) % 4] ?? 1;
  if (base === 'host.cpu_socket_pct') scale = sub === '0' ? 1.15 : 0.85;
  const day = diurnal(t);
  const v = spiky ? mean * scale * 2.5 * shaped * (0.4 + 1.2 * day) : mean * scale * (1 + swing * (2 * day - 1)) + noise * shaped;
  const rounded = base.startsWith('queue.wait') || base.startsWith('queue.run') || base === 'llm.slots_busy' || base === 'llm.slots_total' || base === 'pool.replicas' || base === 'generators.active' ? Math.round(v) : v;
  return clamp(rounded, lo, hi);
}

export interface WorldOptions {
  seed?: number | string;
  now?: number;
  models?: SimModel[];
  gpus?: GpuSpec[];
  /** Ticks to run at creation so the ring and the logs are not empty. */
  warmup?: number;
}

export class World {
  now: number;
  readonly startedAt: number;
  readonly rng: Rng;
  readonly gpus: GpuSim[];
  models: SimModel[];
  replicas: ReplicaSim[] = [];
  /** Waiting jobs per model, in service order. */
  queues = new Map<string, WorldJob[]>();
  running: WorldJob[] = [];
  switches: SimSwitch[] = [];
  requests: SimRequest[] = [];
  totals = { since: 0, requests: 0, prompt_tokens: 0, cached_tokens: 0, output_tokens: 0, failed: 0 };
  keyRefs: KeyRef[] = SEED_KEYS.slice();
  fleet: SimFleet = { fleets_running: 0, sessions_active: 0, agents_running: 0, agents_queued: 0, agents_waiting_permission: 0, tokens_s: 0 };
  tunnel: SimTunnel;
  pricePerKwh = 0.12;
  currency = 'USD';
  minResidencyS = 60;
  maxQueueLength = 512;
  readonly history = new History();
  /** Energy since start, for the lifetime card. */
  energyKwh = 0;

  private seq = 0;
  private burstLeft = 0;
  private burstCooldown = 60;
  private manualOff = new Set<string>();
  /** A card being cleared for a model is held for it, so nothing else slips in. */
  private reserved = new Map<number, { model_id: string; until: number }>();
  private restarts = new Map<string, number>();
  private serverStartedAt: number;
  private tunnelTimer = 0;
  private tickListeners = new Set<(w: World) => void>();
  private snap: MonitorSnapshot | null = null;
  /** Models an admin asked to keep loaded (`POST /api/pool/models/{id}/load`). */
  readonly pinned = new Set<string>();
  private poolTunables: PoolTunables = {
    tick_ms: 1000, min_residency_s: 60, max_service_s: 300, host_ram_reserve_mb: 4096, scale_in_idle_s: 120, scale_out_wait_s: 8, min_yield_idle_s: 12, min_return_idle_s: 300, warm_start_delay_s: 60, idle_ttl_follows_use: false, idle_follow_ram_floor_mb: 16384, wait_free_s: 5, vram_slack_mb: 512, park_ttl_s: 900,
    load_retry: { max_failures: 3, backoff_s: 30, avoid_gpu_s: 60, unhealthy_retry_s: 300 },
  };
  private switchSeq = 0;
  private tickCount = 0;
  private fleetTokens = 184_000;
  /** Alert state per alert id, and the transitions of the current tick (for the stream's `alert` events). */
  private alertState = new Map<string, { since: number; clearSince: number | null; alert: MonitorAlert | null }>();
  alerts: MonitorAlert[] = [];
  alertHistory: MonitorAlert[] = [];
  private alertListeners = new Set<(a: MonitorAlert) => void>();
  private ema = { in: 0, out: 0, ttft: 520, hit: 0.7, rate: 0, cpu: 8, load1: 4, load5: 4, load15: 4, read: 2, write: 1, rx: 0.3, tx: 0.6, cache: 145_000 };

  constructor(opts: WorldOptions = {}) {
    this.now = opts.now ?? Date.now();
    this.rng = makeRng(opts.seed ?? 20261123);
    this.models = opts.models ?? defaultPoolModels();
    this.gpus = (opts.gpus ?? GPU_SPECS).map((spec, index) => ({ index, spec, draining: false, util: 2, temp: 44, power: 40, fan: 30, throttled: false, rx: 0 }));
    const warm = opts.warmup ?? 0;
    this.now -= warm * 1000;
    this.startedAt = this.now;
    this.serverStartedAt = this.now - 6.4 * 86_400_000;
    this.totals.since = this.serverStartedAt;
    this.tunnel = {
      available: true, enabled: true, state: 'online', message: 'Tunnel connected (4 connections).', connections: 4,
      since: this.now - 3.1 * 86_400_000, public_endpoint: 'https://api.example.com/v1', routes: defaultTunnelRoutes(),
    };
    for (const m of this.models) this.queues.set(m.id, []);
    // Boot: every model with a home and min_replicas starts loaded there.
    for (const m of this.models) {
      if (m.external || m.min_replicas < 1 || m.home.length === 0) continue;
      const r = this.spawn(m, [m.home[0] as number], 'boot', true);
      r.loaded_at = r.started_at = r.last_used_at = this.now - this.rng.range(2, 70) * 3_600_000;
    }
    for (let i = 0; i < warm; i++) this.tick(1);
  }

  // ---------- lookups ----------

  model(id: string): SimModel | undefined {
    return this.models.find((m) => m.id === id);
  }
  private used(g: number): number {
    let sum = 0;
    for (const r of this.replicas) if (r.gpus.includes(g)) sum += r.model.vram_mb;
    for (const m of this.models) if (m.external && m.home.includes(g)) sum += m.vram_mb;
    return sum;
  }
  private free(g: number): number {
    return (this.gpus[g]?.spec.vram_mb ?? 0) - this.used(g);
  }
  private busy(r: ReplicaSim): number {
    let n = 0;
    for (const s of r.slots) if (s) n++;
    return n;
  }
  private isBorrowed(r: ReplicaSim): boolean {
    return r.gpus.some((g) => !r.model.home.includes(g));
  }
  private queue(id: string): WorldJob[] {
    let q = this.queues.get(id);
    if (!q) {
      q = [];
      this.queues.set(id, q);
    }
    return q;
  }
  modelState(id: string): 'loaded' | 'loading' | 'queued' | 'unloaded' {
    let loading = false;
    for (const r of this.replicas) {
      if (r.model.id !== id) continue;
      if (r.state === 'ready' || r.state === 'busy') return 'loaded';
      if (r.state === 'loading') loading = true;
    }
    return loading ? 'loading' : this.queue(id).length > 0 ? 'queued' : 'unloaded';
  }
  /** Free LLM slots of a model right now. */
  freeSlots(id: string): number {
    let n = 0;
    for (const r of this.replicas) if (r.model.id === id && (r.state === 'ready' || r.state === 'busy')) n += r.model.capacity - this.busy(r);
    return n;
  }

  onTick(fn: (w: World) => void): () => void {
    this.tickListeners.add(fn);
    return () => this.tickListeners.delete(fn);
  }

  // ---------- pool mechanics ----------

  private logSwitch(action: SwitchAction, r: ReplicaSim, cause: string, duration_s: number): void {
    // One row per GPU, as the real `switches` table has (a two-GPU model writes two rows).
    for (const gpu of r.gpus) {
      this.switches.unshift({ id: ++this.switchSeq, time: this.now, action, model_id: r.model.id, replica: r.id, gpu, cause, duration_ms: Math.round(duration_s * 1000), ok: true });
    }
    if (this.switches.length > 400) this.switches.length = 400;
  }

  private spawn(model: SimModel, gpus: number[], cause: string, instant = false): ReplicaSim {
    const [lo, hi] = LOAD_S[model.kind];
    const n = ++this.seq;
    const r: ReplicaSim = {
      id: `${model.id}@gpu${gpus.join('+')}`, model, gpus, state: instant ? 'ready' : 'loading',
      loaded_at: this.now, started_at: this.now, last_used_at: this.now, load_s: this.rng.range(lo, hi), load_elapsed: 0, cause,
      unload_left: 0, unload_s: 0, drain_cause: '', drain_action: 'unload',
      pid: 3000 + ((n * 7919) % 58000), port: (model.kind === 'llm' ? 7750 : 7800) + (n % 180),
      slots: new Array<WorldJob | null>(model.capacity).fill(null),
    };
    this.replicas.push(r);
    this.manualOff.delete(model.id);
    return r;
  }

  private drain(r: ReplicaSim, cause: string, action: SwitchAction): void {
    if (r.state === 'draining') return;
    r.state = 'draining';
    r.drain_cause = cause;
    r.drain_action = action;
    r.unload_s = r.unload_left = this.rng.range(1.5, 4);
  }

  private liveReplicas(id: string): ReplicaSim[] {
    return this.replicas.filter((r) => r.model.id === id && r.state !== 'draining');
  }

  /** Can `r` be pushed off GPU `g` for `model`? Rules 2, 3 and 5 of the scheduler. */
  private evictable(r: ReplicaSim, model: SimModel, g: number, urgent: boolean): boolean {
    if (r.state === 'draining' || r.model.id === model.id || r.state === 'loading') return false;
    const fresh = this.now - r.loaded_at < this.minResidencyS * 1000;
    if (fresh && !urgent) return false;
    const homeHere = model.home.includes(g);
    // Rule 3: a borrower leaves when the card's home model has work, even if it is busy (it drains first).
    if (homeHere && !r.model.home.includes(g)) return true;
    // Rule 2: idle and lower priority; its own waiting work protects it unless the requester has waited long.
    if (!(r.model.priority < model.priority || homeHere)) return false;
    const head = this.queue(model.id)[0];
    const starved = head !== undefined && this.now - head.enqueued_at > 30_000;
    // A requester that has waited long may also take a busy card: the resident finishes its job, then leaves.
    if (this.busy(r) > 0) return starved;
    return this.queue(r.model.id).length === 0 ? starved || this.now - r.last_used_at > 12_000 : starved;
  }

  /** Try to start a replica of `model`. Returns true when one was spawned. May start evictions and return false. */
  private tryPlace(model: SimModel, cause: string, opts: { only?: number; urgent?: boolean; homeOnly?: boolean; noEvict?: boolean } = {}): boolean {
    const need = model.gpus_per_replica;
    const mine = new Set<number>();
    for (const r of this.replicas) if (r.model.id === model.id) for (const g of r.gpus) mine.add(g);
    const held = (g: number): boolean => {
      const res = this.reserved.get(g);
      return res !== undefined && res.model_id !== model.id && res.until > this.now;
    };
    const reserve = (g: number): void => {
      this.reserved.set(g, { model_id: model.id, until: this.now + 45_000 });
    };
    let cands = this.gpus.filter((g) => !g.draining && !mine.has(g.index) && !held(g.index)).map((g) => g.index);
    if (opts.only !== undefined) cands = cands.filter((g) => g === opts.only);
    // The first replica of a model with a home waits for its home card rather than settling elsewhere.
    const homeFree = model.home.some((g) => cands.includes(g));
    if (opts.homeOnly || (mine.size === 0 && homeFree && opts.only === undefined)) cands = cands.filter((g) => model.home.includes(g));
    const rank = (g: number): number => {
      const h = model.home.indexOf(g);
      return h >= 0 ? h - 100 : -this.free(g) / 1e6;
    };
    cands.sort((a, b) => rank(a) - rank(b));

    const ready = cands.filter((g) => this.free(g) >= model.vram_mb);
    if (ready.length >= need) {
      this.spawn(model, ready.slice(0, need).sort((a, b) => a - b), cause);
      for (const [g, res] of this.reserved) if (res.model_id === model.id) this.reserved.delete(g);
      return true;
    }
    if (opts.noEvict) return false;
    // Cards that will have room once replicas already draining are gone.
    let have = ready.length;
    const rest = cands.filter((g) => !ready.includes(g));
    const pendingFree = (g: number): number => {
      let f = this.free(g);
      for (const r of this.replicas) if (r.state === 'draining' && r.gpus.includes(g)) f += r.model.vram_mb;
      return f;
    };
    const stillShort: number[] = [];
    for (const g of rest) {
      if (pendingFree(g) >= model.vram_mb) {
        have++;
        reserve(g);
      } else stillShort.push(g);
    }
    if (need > 1) for (const g of ready) reserve(g);
    for (const g of stillShort) {
      if (have >= need) break;
      const victims = this.replicas
        .filter((r) => r.gpus.includes(g) && this.evictable(r, model, g, opts.urgent ?? false))
        .sort((a, b) => Number(this.isBorrowed(b)) - Number(this.isBorrowed(a)) || a.last_used_at - b.last_used_at);
      let f = pendingFree(g);
      const chosen: ReplicaSim[] = [];
      for (const v of victims) {
        if (f >= model.vram_mb) break;
        chosen.push(v);
        f += v.model.vram_mb;
      }
      if (f < model.vram_mb) continue;
      for (const v of chosen) this.drain(v, `make room for ${model.id} (${cause})`, 'evict');
      reserve(g);
      have++;
    }
    return false;
  }

  private startJob(job: WorldJob, r: ReplicaSim): void {
    const slot = r.slots.indexOf(null);
    if (slot < 0) return;
    r.slots[slot] = job;
    job.slot = slot;
    job.state = 'running';
    job.started_at = this.now;
    job.replica_id = r.id;
    job.position = 0;
    job.waiting_for_gpu = false;
    r.state = 'busy';
    if (r.model.kind === 'llm' && job.duration_s !== Infinity && !job.external) {
      const n = this.busy(r);
      job.tok_s = (58 + this.rng.range(-6, 9)) / (1 + 0.11 * (n - 1));
      job.ttft_s = 0.12 + job.prompt_fresh / (1700 + this.rng.range(-200, 300));
      job.duration_s = job.fail === 'error' ? this.rng.range(0.2, 2) : job.ttft_s + job.output_tokens / job.tok_s;
    }
    this.running.push(job);
  }

  private endJob(job: WorldJob, state: 'done' | 'cancelled'): void {
    const wasRunning = job.state === 'running';
    if (job.state === 'queued') {
      const q = this.queue(job.model_id);
      const i = q.indexOf(job);
      if (i >= 0) q.splice(i, 1);
    }
    if (wasRunning) {
      const i = this.running.indexOf(job);
      if (i >= 0) this.running.splice(i, 1);
      const r = this.replicas.find((x) => x.id === job.replica_id);
      if (r) {
        if (r.slots[job.slot] === job) r.slots[job.slot] = null;
        r.last_used_at = this.now;
        if (r.state === 'busy' && this.busy(r) === 0) r.state = 'ready';
      }
    }
    job.state = state;
    job.finished_at = this.now;
    job.position = 0;
    this.record(job, state === 'cancelled');
  }

  private record(job: WorldJob, cancelled: boolean): void {
    const isLlm = this.model(job.model_id)?.kind === 'llm';
    const started = job.started_at ?? this.now;
    const duration_ms = Math.max(0, this.now - started);
    const failed = job.fail === 'error';
    const out = failed || job.started_at === null ? 0 : job.output_tokens;
    const rec: SimRequest = {
      id: `req_${job.id}`, time: this.now, key_id: job.key_id, key_name: job.key_name, model: job.model_id, kind: this.model(job.model_id)?.kind ?? 'llm', route: job.route, class: job.class,
      status: failed ? 500 : cancelled ? 499 : 200,
      queue_wait_ms: Math.round(started - job.enqueued_at),
      ttft_ms: isLlm && !failed && job.started_at !== null ? Math.round(job.ttft_s * 1000) : null,
      prompt_tokens_fresh: job.prompt_fresh, prompt_tokens_cached: job.prompt_cached, output_tokens: out,
      tokens_per_s: isLlm && out > 0 && job.tok_s > 0 ? round1(job.tok_s) : null,
      duration_ms,
      finish_reason: failed ? 'error' : cancelled ? 'cancel' : job.fail === 'length' ? 'length' : job.fail === 'disconnect' ? 'disconnect' : 'stop',
      error: failed ? (isLlm ? 'upstream closed the connection' : 'worker ran out of memory') : null,
      replica: job.replica_id,
    };
    this.requests.unshift(rec);
    if (this.requests.length > 500) this.requests.length = 500;
    const t = this.totals;
    t.requests++;
    t.prompt_tokens += job.prompt_fresh + job.prompt_cached;
    t.cached_tokens += job.prompt_cached;
    t.output_tokens += out;
    if (failed) t.failed++;
    if (isLlm && !failed && !cancelled) {
      this.ema.ttft += (job.ttft_s * 1000 + rec.queue_wait_ms - this.ema.ttft) * 0.12;
      const total = job.prompt_fresh + job.prompt_cached;
      if (total > 0) this.ema.hit += (job.prompt_cached / total - this.ema.hit) * 0.08;
    }
  }

  private pickKey(kind: SimKind): KeyRef | null {
    const scope = KIND_SCOPE[kind];
    let total = 0;
    for (const k of this.keyRefs) if (scope && k.scopes.includes(scope)) total += k.weight;
    if (total <= 0) return null;
    let x = this.rng.next() * total;
    for (const k of this.keyRefs) {
      if (!scope || !k.scopes.includes(scope)) continue;
      x -= k.weight;
      if (x <= 0) return k;
    }
    return null;
  }

  private newJob(model: SimModel, o: { key_id: string; key_name: string; class: PriorityClass; route: string; duration_s: number; external: boolean }): WorldJob {
    const job: WorldJob = {
      id: (++this.seq).toString(36).padStart(6, '0'), model_id: model.id, key_id: o.key_id, key_name: o.key_name, class: o.class, route: o.route,
      state: 'queued', enqueued_at: this.now, started_at: null, finished_at: null, duration_s: o.duration_s, replica_id: null, position: 0,
      waiting_for_gpu: false, external: o.external, prompt_fresh: 0, prompt_cached: 0, output_tokens: 0, ttft_s: 0, tok_s: 0, slot: -1, fail: null,
    };
    // Insert by class, then arrival (aged batch jobs are handled by the real server; not modelled).
    const q = this.queue(model.id);
    const rank = PRIORITY_CLASSES.indexOf(job.class);
    let i = q.length;
    while (i > 0 && PRIORITY_CLASSES.indexOf((q[i - 1] as WorldJob).class) > rank) i--;
    q.splice(i, 0, job);
    return job;
  }

  private arrivals(dt: number): void {
    // Bursts: a fleet of agents hammering the default LLM for a minute or so.
    if (this.burstLeft > 0) this.burstLeft -= dt;
    else if (this.burstCooldown > 0) this.burstCooldown -= dt;
    else if (this.rng.chance(dt / 260)) {
      this.burstLeft = this.rng.range(35, 95);
      this.burstCooldown = this.rng.range(150, 420);
    }
    const day = 0.35 + 1.3 * diurnal(this.now);
    for (const t of TRAFFIC) {
      const model = this.model(t.model_id);
      if (!model || !model.enabled) continue;
      let lambda = t.rate * dt * (model.kind === 'llm' ? day : 0.6 + 0.8 * diurnal(this.now));
      const bursting = t.model_id === LLM_DEFAULT && this.burstLeft > 0;
      if (bursting) lambda += 1.15 * dt;
      // Poisson by inversion; lambda is small.
      let n = 0;
      let p = Math.exp(-lambda);
      let cum = p;
      const u = this.rng.next();
      while (u > cum && n < 12) {
        n++;
        p *= lambda / n;
        cum += p;
      }
      const q = this.queue(model.id);
      for (let i = 0; i < n; i++) {
        if (q.length >= 48) break;
        const key = bursting && this.rng.chance(0.8) ? this.keyRefs.find((k) => k.id === 'b2e81d40') ?? this.pickKey(model.kind) : this.pickKey(model.kind);
        if (!key) continue;
        let total = 0;
        for (const r of t.routes) total += r[1];
        let x = this.rng.next() * total;
        let route = (t.routes[0] as [string, number])[0];
        for (const r of t.routes) {
          x -= r[1];
          if (x <= 0) {
            route = r[0];
            break;
          }
        }
        const job = this.newJob(model, { key_id: key.id, key_name: key.name, class: key.priority, route, duration_s: this.rng.range(t.dur[0], t.dur[1]), external: false });
        const roll = this.rng.next();
        if (model.kind === 'llm') {
          const prompt = Math.round(Math.min(30000, 250 * Math.exp(this.rng.range(0, 4.4))));
          const cachedShare = this.rng.chance(0.68) ? this.rng.range(0.7, 0.97) : this.rng.range(0, 0.3);
          job.prompt_cached = Math.round(prompt * cachedShare);
          job.prompt_fresh = prompt - job.prompt_cached;
          job.output_tokens = Math.round(Math.min(2400, 40 * Math.exp(this.rng.range(0, 3.6))));
          job.fail = roll < 0.012 ? 'error' : roll < 0.06 ? 'length' : roll < 0.075 ? 'disconnect' : null;
        } else job.fail = roll < 0.02 ? 'error' : null;
        this.ema.rate += 1;
      }
    }
  }

  private schedule(dt: number): void {
    // Loading and draining replicas.
    for (let i = this.replicas.length - 1; i >= 0; i--) {
      const r = this.replicas[i] as ReplicaSim;
      if (r.state === 'loading') {
        r.load_elapsed += dt;
        if (r.load_elapsed >= r.load_s) {
          r.state = 'ready';
          r.loaded_at = r.last_used_at = this.now;
          this.logSwitch('load', r, r.cause, r.load_s);
        }
      } else if (r.state === 'draining' && this.busy(r) === 0) {
        r.unload_left -= dt;
        if (r.unload_left <= 0) {
          this.replicas.splice(i, 1);
          this.logSwitch(r.drain_action, r, r.drain_cause, r.unload_s);
        }
      }
    }
    // Finish running jobs.
    for (let i = this.running.length - 1; i >= 0; i--) {
      const j = this.running[i] as WorldJob;
      if (j.started_at !== null && this.now - j.started_at >= j.duration_s * 1000) this.endJob(j, 'done');
    }
    // Assign waiting jobs to free capacity; then grow where the queue is deeper than what is coming.
    for (const model of this.models) {
      if (model.external) continue;
      const q = this.queue(model.id);
      const reps = this.liveReplicas(model.id);
      while (q.length > 0) {
        let best: ReplicaSim | null = null;
        for (const r of reps) {
          if (r.state !== 'ready' && r.state !== 'busy') continue;
          if (this.busy(r) >= r.model.capacity) continue;
          if (!best || this.busy(r) < this.busy(best) || (this.busy(r) === this.busy(best) && !this.isBorrowed(r) && this.isBorrowed(best))) best = r;
        }
        if (!best) break;
        this.startJob(q.shift() as WorldJob, best);
      }
      const usable = reps.some((r) => r.state === 'ready' || r.state === 'busy');
      for (let i = 0; i < q.length; i++) {
        const j = q[i] as WorldJob;
        j.position = i + 1;
        j.waiting_for_gpu = !usable;
      }
      if (!model.enabled) continue;
      let incoming = 0;
      for (const r of reps) if (r.state === 'loading') incoming += model.capacity;
      const head = q[0];
      // Rule 4: an extra replica only when the queue is deeper than a replica's slots, or someone has waited a while.
      const deep = reps.length === 0 || q.length >= model.capacity || (head !== undefined && this.now - head.enqueued_at > 8000);
      if (q.length > incoming && reps.length < model.max_replicas && deep) {
        const urgent = (q[0] as WorldJob).class === 'interactive';
        const cause = model.kind === 'llm' && reps.length > 0 ? `queue deeper than free slots (${q.length} waiting)` : `job waiting (${(q[0] as WorldJob).route})`;
        this.tryPlace(model, cause, { urgent });
      } else if (reps.length < model.min_replicas && !this.manualOff.has(model.id)) {
        this.tryPlace(model, 'restore on home GPU', { homeOnly: true, noEvict: true });
      }
    }
    // Idle replicas beyond the minimum, and borrowers, go back after their TTL.
    for (const r of this.replicas) {
      if (r.state !== 'ready' || r.model.idle_ttl_s <= 0) continue;
      if (this.now - r.last_used_at < r.model.idle_ttl_s * 1000 || this.queue(r.model.id).length > 0) continue;
      const borrowed = this.isBorrowed(r);
      if (borrowed || this.liveReplicas(r.model.id).length > r.model.min_replicas) {
        this.drain(r, `idle for ${r.model.idle_ttl_s} s${borrowed ? ' on a borrowed GPU' : ''}`, 'unload');
      }
    }
  }

  private physics(dt: number): void {
    const e = this.ema;
    let tokOut = 0;
    let tokIn = 0;
    for (const j of this.running) {
      if (j.tok_s <= 0 || j.started_at === null) continue;
      if ((this.now - j.started_at) / 1000 < j.ttft_s) tokIn += 1750;
      else tokOut += j.tok_s;
    }
    e.in += (tokIn - e.in) * 0.45;
    e.out += (tokOut - e.out) * 0.45;
    e.rate *= Math.exp(-dt / 30);

    let loading = 0;
    let gpusW = 0;
    for (const g of this.gpus) {
      let target = 1.5;
      for (const r of this.replicas) {
        if (!r.gpus.includes(g.index)) continue;
        const b = this.busy(r);
        if (r.state === 'loading') {
          target += 22;
          loading++;
        } else if (b > 0) target += r.model.kind === 'llm' ? 32 + 64 * (b / r.model.capacity) : 93;
      }
      for (const m of this.models) if (m.external && m.home.includes(g.index)) target += 5;
      target = clamp(target + this.rng.gauss() * 3, 0, 100);
      g.util += (target - g.util) * 0.55;
      const cap = g.throttled ? g.spec.power_limit_w * 0.86 : g.spec.power_limit_w;
      const pTarget = 31 + (cap - 31) * Math.pow(g.util / 100, 0.85) + this.rng.gauss() * 1.5;
      g.power = clamp(g.power + (pTarget - g.power) * 0.4, 24, g.spec.power_limit_w);
      const tTarget = 30 + g.power * 0.272 + g.spec.cooling_offset_c;
      g.temp += (tTarget - g.temp) * Math.min(1, dt / 42);
      g.throttled = g.throttled ? g.temp > 81.5 : g.temp >= 84;
      g.fan = clamp(22 + (g.temp - 38) * 1.85, 22, 100);
      g.rx = g.util > 20 ? 4 + g.util * 0.5 + this.rng.range(0, 12) : this.rng.range(0, 1.5);
      gpusW += g.power;
    }
    const cpuTarget = 4 + this.running.length * 2.3 + loading * 9 + this.fleet.agents_running * 0.8;
    e.cpu += (clamp(cpuTarget + this.rng.gauss() * 1.5, 1, 100) - e.cpu) * 0.35;
    const load = (e.cpu / 100) * 72 + 0.6;
    e.load1 += (load - e.load1) * (dt / 60);
    e.load5 += (load - e.load5) * (dt / 300);
    e.load15 += (load - e.load15) * (dt / 900);
    e.read += ((loading > 0 ? 240 + this.rng.range(-60, 120) : this.rng.range(0, 4)) - e.read) * 0.4;
    e.write += ((0.4 + this.running.length * 0.5 + this.rng.range(0, 1.2)) - e.write) * 0.3;
    e.rx += ((0.15 + e.rate * 0.02 + this.rng.range(0, 0.25)) - e.rx) * 0.3;
    e.tx += ((0.2 + e.out * 0.004 + this.running.length * 0.06 + this.rng.range(0, 0.3)) - e.tx) * 0.3;
    e.cache += this.rng.gauss() * 6;

    // Tunnel transitions.
    if (this.tunnelTimer > 0) {
      this.tunnelTimer -= dt;
      if (this.tunnelTimer <= 0) {
        const t = this.tunnel;
        if (t.state === 'starting') Object.assign(t, { state: 'online', connections: 4, since: this.now, message: 'Tunnel connected (4 connections).', public_endpoint: 'https://api.example.com/v1' });
        else if (t.state === 'stopping') Object.assign(t, { state: 'off', connections: 0, since: null, message: 'Tunnel is off.', public_endpoint: null });
        for (const r of t.routes) r.healthy = t.state === 'online';
      }
    }

    const cpuW = 2 * (36 + 1.25 * e.cpu) + this.rng.gauss() * 1.2;
    const dramW = 27.5 + e.cpu * 0.03 + this.rng.gauss() * 0.3;
    const otherW = 92 + 0.055 * (gpusW + cpuW) + this.rng.gauss() * 1.5;
    const wall = gpusW + cpuW + dramW + otherW;
    this.energyKwh += (wall * dt) / 3_600_000;

    // History, under the catalogue's metric names (the keys `/api/monitor/series` answers with).
    const h = this.history;
    let slotsBusy = 0;
    let slotsTotal = 0;
    let fill = 0;
    for (const r of this.replicas) {
      if (r.model.kind !== 'llm' || r.state === 'loading') continue;
      slotsTotal += r.model.capacity;
      for (const s of r.slots) {
        if (!s) continue;
        slotsBusy++;
        fill += this.ctxUsed(s) / 32768;
      }
    }
    for (const g of this.gpus) {
      const i = g.index;
      let foreign = 0;
      for (const m of this.models) if (m.external && m.home.includes(i)) foreign += m.vram_mb;
      h.set(`gpu.util_pct{gpu=${i}}`, g.util);
      h.set(`gpu.vram_used_mb{gpu=${i}}`, this.used(i));
      h.set(`gpu.vram_foreign_mb{gpu=${i}}`, foreign);
      h.set(`gpu.temp_c{gpu=${i}}`, g.temp);
      h.set(`gpu.power_w{gpu=${i}}`, g.power);
      h.set(`gpu.fan_pct{gpu=${i}}`, g.fan);
    }
    h.set('power.total_w', wall);
    h.set('power.wall_w', wall);
    h.set('power.gpus_w', gpusW);
    h.set('power.cpu_w', cpuW);
    h.set('power.dram_w', dramW);
    h.set('power.other_w', otherW);
    h.set('host.cpu_pct', e.cpu);
    h.set('host.cpu_socket_pct{socket=0}', clamp(e.cpu * 1.15, 0, 100));
    h.set('host.cpu_socket_pct{socket=1}', clamp(e.cpu * 0.85, 0, 100));
    h.set('host.iowait_pct', clamp(e.read / 60, 0, 30));
    h.set('host.load1', e.load1);
    const ram = this.ramNow();
    h.set('host.ram_used_mb', ram.used);
    h.set('host.ram_available_mb', ram.available);
    h.set('host.ram_cache_mb', ram.cache);
    h.set('host.ram_moonpie_mb', ram.moonpie);
    h.set('host.disk_read_bps', e.read * MIB);
    h.set('host.disk_write_bps', e.write * 1.4 * MIB);
    h.set('host.net_rx_bps', e.rx * MIB);
    h.set('host.net_tx_bps', e.tx * MIB);
    h.set('llm.tokens_in_per_s', e.in);
    h.set('llm.tokens_out_per_s', e.out);
    h.set('llm.ttft_ms_p50', e.ttft);
    h.set('llm.ttft_ms_p95', e.ttft * 2.1);
    h.set('llm.slots_busy', slotsBusy);
    h.set('llm.slots_total', slotsTotal);
    h.set('llm.cache_hit_ratio', e.hit);
    h.set('llm.prompt_uncached_tokens_p90', Math.round(1500 + 9000 * (1 - e.hit)));
    h.set('llm.context_fill', slotsBusy ? fill / slotsBusy : 0);
    h.set('llm.requests_per_min', e.rate * 2);
    h.set('llm.errors_per_min', e.rate * 0.02);
    let open = 0;
    for (const m of this.models) {
      if (m.external) continue;
      const q = this.queue(m.id);
      let running = 0;
      for (const j of this.running) if (j.model_id === m.id) running++;
      if (m.kind !== 'llm') open += q.length + running;
      h.set(`queue.waiting{model=${m.id}}`, q.length);
      h.set(`queue.running{model=${m.id}}`, running);
      h.set(`queue.oldest_wait_s{model=${m.id}}`, q.length ? (this.now - (q[0] as WorldJob).enqueued_at) / 1000 : 0);
    }
    h.set('pool.replicas', this.replicas.length);
    h.set('generators.active', open);
    h.set('fleet.tokens_per_s', this.fleet.tokens_s);
    h.set('alerts.firing', this.alerts.reduce((n, a) => n + (a.state === 'firing' ? 1 : 0), 0));
    this.fleetTokens += this.fleet.tokens_s * dt;
    h.advance(this.now);
  }

  /** Advance the simulation by `dt` seconds (1 in normal running). */
  tick(dt = 1): void {
    this.now += dt * 1000;
    this.snap = null;
    this.tickCount++;
    this.arrivals(dt);
    this.schedule(dt);
    this.physics(dt);
    this.evaluateAlerts();
    for (const fn of this.tickListeners) fn(this);
  }

  // ---------- API for mock routes ----------

  /** Put a job in a model's queue. The simulation runs it; read its state from the returned object. */
  submit(o: SubmitOptions): WorldJob {
    const model = this.model(o.model_id);
    if (!model) throw new Error(`unknown model ${o.model_id}`);
    const job = this.newJob(model, {
      key_id: o.key_id ?? SESSION_KEY.id, key_name: o.key_name ?? SESSION_KEY.name, class: o.class ?? 'interactive', route: o.route,
      duration_s: o.duration_s ?? Infinity, external: true,
    });
    if (o.llm) {
      job.prompt_fresh = o.llm.prompt_fresh;
      job.prompt_cached = o.llm.prompt_cached;
      job.output_tokens = o.llm.output_tokens;
    }
    // Give the caller a position at once, without waiting for the next tick.
    const q = this.queue(model.id);
    job.position = q.indexOf(job) + 1;
    job.waiting_for_gpu = !this.liveReplicas(model.id).some((r) => r.state === 'ready' || r.state === 'busy');
    this.ema.rate += 1;
    this.snap = null;
    return job;
  }

  /** Try to start a waiting job now instead of at the next tick. */
  kick(job: WorldJob): void {
    if (job.state !== 'queued') return;
    const q = this.queue(job.model_id);
    if (q[0] !== job) return;
    for (const r of this.liveReplicas(job.model_id)) {
      if ((r.state === 'ready' || r.state === 'busy') && this.busy(r) < r.model.capacity) {
        q.shift();
        this.startJob(job, r);
        q.forEach((j, i) => (j.position = i + 1));
        this.snap = null;
        return;
      }
    }
  }

  /** Complete a held job (for example when a mock chat stream ends), with its real numbers. */
  finish(job: WorldJob, patch?: Partial<Pick<WorldJob, 'prompt_fresh' | 'prompt_cached' | 'output_tokens' | 'ttft_s' | 'tok_s' | 'fail'>>): void {
    if (job.state === 'done' || job.state === 'cancelled') return;
    if (patch) Object.assign(job, patch);
    this.endJob(job, 'done');
    this.snap = null;
  }

  cancel(job: WorldJob): void {
    if (job.state === 'done' || job.state === 'cancelled') return;
    this.endJob(job, 'cancelled');
    this.snap = null;
  }

  loadModel(id: string, gpu?: number): string | null {
    const model = this.model(id);
    if (!model) return 'Unknown model.';
    if (model.external) return 'External models are never started or stopped by Moon-Pie.';
    this.manualOff.delete(id);
    if (this.replicas.filter((r) => r.model.id === id && r.state !== 'draining').length >= model.max_replicas) return 'The model already runs its maximum number of replicas.';
    const opts: { only?: number; urgent: boolean } = { urgent: true };
    if (gpu !== undefined) opts.only = gpu;
    const spawned = this.tryPlace(model, 'requested by an admin', opts);
    this.snap = null;
    if (spawned) return null;
    const waiting = this.replicas.some((r) => r.state === 'draining' && r.drain_cause.includes(model.id));
    return waiting ? null : 'No GPU has room for this model right now.';
  }

  unloadModel(id: string, replicaId?: string): string | null {
    const model = this.model(id);
    if (!model) return 'Unknown model.';
    if (model.external) return 'External models are never started or stopped by Moon-Pie.';
    let n = 0;
    for (const r of this.replicas) {
      if (r.model.id !== id || (replicaId && r.id !== replicaId)) continue;
      this.drain(r, 'requested by an admin', 'unload');
      n++;
    }
    if (!replicaId) this.manualOff.add(id);
    this.snap = null;
    return n ? null : 'The model is not loaded.';
  }

  setGpuDraining(index: number, draining: boolean): boolean {
    const g = this.gpus[index];
    if (!g) return false;
    g.draining = draining;
    if (draining) for (const r of this.replicas) if (r.gpus.includes(index)) this.drain(r, `GPU ${index} drained by an admin`, 'evict');
    this.snap = null;
    return true;
  }

  patchModel(id: string, patch: PoolModelPatch): SimModel | null {
    const model = this.model(id);
    if (!model) return null;
    Object.assign(model, patch);
    // Running replicas follow a capacity change: grow at once, shrink only by slots that are free.
    for (const r of this.replicas) {
      if (r.model !== model) continue;
      while (r.slots.length < model.capacity) r.slots.push(null);
      while (r.slots.length > model.capacity && r.slots[r.slots.length - 1] === null) r.slots.pop();
    }
    this.snap = null;
    return model;
  }

  tunnelStart(): void {
    const t = this.tunnel;
    if (t.state === 'online' || t.state === 'starting') return;
    Object.assign(t, { enabled: true, state: 'starting', message: 'Starting cloudflared…' });
    this.tunnelTimer = 3;
    this.snap = null;
  }
  tunnelStop(): void {
    const t = this.tunnel;
    if (t.state === 'off' || t.state === 'stopping') return;
    Object.assign(t, { enabled: false, state: 'stopping', message: 'Stopping…' });
    this.tunnelTimer = 1.5;
    this.snap = null;
  }

  /** Kept for mock routes that still log through the world: forwards to the shared audit log (`state.ts`). */
  addAudit(_actor: string, action: string, target: string, ok = true, detail = ''): void {
    recordAudit(action, target || null, detail ? { note: detail } : {}, ok);
  }

  /** Scheduler tunables as `GET /api/pool` reports them (`PoolTunables`: the snake_case of `config.pool`). */
  tunables(): PoolTunables {
    return { ...this.poolTunables, min_residency_s: this.minResidencyS, load_retry: { ...this.poolTunables.load_retry } };
  }

  /** `PATCH /api/pool`: merge a partial `PoolTunables`. */
  patchTunables(patch: Partial<Omit<PoolTunables, 'load_retry'>> & { load_retry?: Partial<PoolTunables['load_retry']> }): void {
    const { load_retry, ...rest } = patch;
    Object.assign(this.poolTunables, rest);
    if (load_retry) Object.assign(this.poolTunables.load_retry, load_retry);
    if (rest.min_residency_s !== undefined) this.minResidencyS = rest.min_residency_s;
    this.snap = null;
  }

  // ---------- alerts ----------

  onAlert(fn: (a: MonitorAlert) => void): () => void {
    this.alertListeners.add(fn);
    return () => this.alertListeners.delete(fn);
  }

  /** The rules the mock evaluates (a subset of the server's), in the shape of `GET /api/monitor/alerts`. */
  alertRules(): MonitorAlertRule[] {
    return [
      { id: 'gpu_temp_high', severity: 'warning', title: 'GPU temperature near the slowdown threshold', description: 'A GPU is within the threshold (°C) of the temperature at which the driver slows it down.', enabled: true, for_s: 30, threshold: 5, unit: '°C below slowdown' },
      { id: 'gpu_throttled', severity: 'critical', title: 'GPU is being slowed down', description: 'The driver reports a thermal or hardware slowdown (not the ordinary power cap).', enabled: true, for_s: 10, threshold: null, unit: null },
      { id: 'gpu_vram_foreign', severity: 'warning', title: 'GPU memory nearly full with a foreign process on it', description: 'VRAM use is above the threshold (%) and a process that Moon-Pie did not start holds at least 256 MiB of it.', enabled: true, for_s: 60, threshold: 95, unit: '%' },
      { id: 'disk_low', severity: 'warning', title: 'Disk space low', description: 'A watched mount has less free space than the threshold (%).', enabled: true, for_s: 60, threshold: 10, unit: '% free' },
      { id: 'queue_wait_high', severity: 'warning', title: 'Requests wait a long time', description: 'The oldest waiting request of a model is older than the threshold (seconds).', enabled: true, for_s: 30, threshold: 120, unit: 's' },
      { id: 'service_crash_loop', severity: 'critical', title: 'A service keeps restarting', description: 'A child process restarted the threshold number of times in 10 minutes, or has failed.', enabled: true, for_s: 0, threshold: 3, unit: 'restarts' },
      { id: 'tunnel_down', severity: 'critical', title: 'Tunnel is down', description: 'The tunnel is enabled and cloudflared is not running or has no edge connection.', enabled: true, for_s: 60, threshold: null, unit: null },
      { id: 'sensor_stale', severity: 'warning', title: 'A sensor has no fresh data', description: 'A collector has not produced a reading lately.', enabled: true, for_s: 60, threshold: null, unit: null },
      { id: 'event_loop_stalled', severity: 'critical', title: 'The server stopped answering for a while', description: 'The server\'s event loop was blocked for longer than the threshold (ms) in the last 10 minutes.', enabled: true, for_s: 0, threshold: 2000, unit: 'ms' },
    ];
  }

  private evaluateAlerts(): void {
    const nowS = this.now / 1000;
    const found = new Map<string, Omit<MonitorAlert, 'state' | 'fired_at' | 'resolved_at'> & { for_s: number }>();
    for (const g of this.gpus) {
      if (g.temp >= 82) found.set(`gpu_temp_high:${g.index}`, { id: `gpu_temp_high:${g.index}`, rule: 'gpu_temp_high', severity: 'warning', title: `GPU ${g.index} is hot`, message: `GPU ${g.index} is at ${Math.round(g.temp)} °C, ${Math.max(0, Math.round(87 - g.temp))} °C below its slowdown temperature.`, value: round1(g.temp), threshold: 82, for_s: 30 });
      if (g.throttled) found.set(`gpu_throttled:${g.index}`, { id: `gpu_throttled:${g.index}`, rule: 'gpu_throttled', severity: 'critical', title: `GPU ${g.index} is being slowed down`, message: `The driver is throttling GPU ${g.index} (hw_thermal_slowdown).`, value: 1, threshold: null, for_s: 10 });
    }
    for (const m of this.models) {
      if (m.external) continue;
      const head = this.queue(m.id)[0];
      const wait = head ? (this.now - head.enqueued_at) / 1000 : 0;
      if (wait > 120) found.set(`queue_wait_high:${m.id}`, { id: `queue_wait_high:${m.id}`, rule: 'queue_wait_high', severity: 'warning', title: `Requests for ${m.id} wait a long time`, message: `The oldest request for ${m.id} has waited ${Math.round(wait)} s.`, value: Math.round(wait), threshold: 120, for_s: 30 });
    }
    const emit = (a: MonitorAlert): void => {
      this.alerts = [...this.alerts.filter((x) => x.id !== a.id), a].sort((x, y) => Number(y.state === 'firing') - Number(x.state === 'firing') || y.fired_at - x.fired_at);
      this.alertHistory.unshift(a);
      if (this.alertHistory.length > 500) this.alertHistory.length = 500;
      for (const fn of this.alertListeners) fn(a);
    };
    for (const [id, f] of found) {
      let st = this.alertState.get(id);
      if (!st) {
        st = { since: nowS, clearSince: null, alert: null };
        this.alertState.set(id, st);
      }
      st.clearSince = null;
      const { for_s, ...fields } = f;
      if (!st.alert && nowS - st.since >= for_s) {
        st.alert = { ...fields, state: 'firing', fired_at: nowS, resolved_at: null };
        emit(st.alert);
      } else if (st.alert) st.alert = { ...st.alert, message: f.message, value: f.value };
    }
    for (const [id, st] of this.alertState) {
      if (found.has(id)) continue;
      if (!st.alert) {
        this.alertState.delete(id);
        continue;
      }
      st.clearSince ??= nowS;
      if (nowS - st.clearSince >= 20) {
        emit({ ...st.alert, state: 'resolved', resolved_at: nowS });
        this.alertState.delete(id);
      }
    }
    // Firing alerts keep their latest message; resolved ones stay for an hour.
    this.alerts = this.alerts
      .map((a) => (a.state === 'firing' ? (this.alertState.get(a.id)?.alert ?? a) : a))
      .filter((a) => a.state === 'firing' || nowS - (a.resolved_at ?? nowS) < 3600);
  }

  // ---------- views in the real contract (epoch seconds) ----------

  private ctxUsed(j: WorldJob): number {
    const prompt = j.prompt_fresh + j.prompt_cached;
    if (j.started_at === null) return prompt;
    const el = (this.now - j.started_at) / 1000;
    if (j.duration_s === Infinity) return Math.min(32768, prompt + Math.round(Math.max(0, el - 0.5) * 55));
    const gen = el <= j.ttft_s ? 0 : Math.min(j.output_tokens, (el - j.ttft_s) * j.tok_s);
    return Math.min(32768, Math.round(prompt + gen));
  }

  /** Host RAM of the simulation, MiB. */
  private ramNow(): { total: number; used: number; free: number; available: number; cache: number; pinned: number; moonpie: number; other: number; groups: MonitorHost['processes'] } {
    const total = 257_024;
    const groups: MonitorHost['processes'] = [{ key: 'moonpie-server', kind: 'server', services: ['moonpie-server'], processes: 1, rss_mb: 212, pinned_mb: 0, cpu_pct: round1(1.5 + this.ema.rate * 0.2), gpus: [] }];
    let moonpie = 212;
    let pinned = 0;
    for (const r of this.replicas) {
      const share = r.state === 'loading' ? clamp(r.load_elapsed / r.load_s, 0.05, 1) : 1;
      const rss = Math.round(r.model.host_ram_mb * share);
      const pin = r.model.kind === 'llm' ? Math.min(rss, 1200) : Math.round(rss * 0.08);
      const b = this.busy(r);
      moonpie += rss;
      pinned += pin;
      const g = groups.find((x) => x.key === r.model.id);
      if (g) {
        g.rss_mb += rss;
        g.pinned_mb += pin;
        g.processes++;
        g.services.push(r.id);
        for (const gpu of r.gpus) if (!g.gpus.includes(gpu)) g.gpus.push(gpu);
      } else groups.push({ key: r.model.id, kind: r.model.kind === 'llm' ? 'llm' : 'worker', services: [r.id], processes: 1, rss_mb: rss, pinned_mb: pin, cpu_pct: round1(b > 0 ? 40 + b * 22 : r.state === 'loading' ? 96 : 0.4), gpus: r.gpus.slice() });
    }
    groups.sort((a, b) => b.rss_mb - a.rss_mb);
    let foreign = 0;
    for (const m of this.models) if (m.external) foreign += m.host_ram_mb;
    const other = Math.round(9600 + this.ema.cpu * 12) + foreign;
    const used = moonpie + other;
    const cache = Math.round(Math.min(this.ema.cache, total - used - 4000));
    const free = total - used - cache;
    return { total, used, free, available: free + Math.round(cache * 0.92), cache, pinned, moonpie, other, groups };
  }

  private monitorGpu(g: GpuSim): MonitorGpu {
    const processes: MonitorGpuProcess[] = [];
    const resident: string[] = [];
    let used = 0;
    let foreign = 0;
    for (const r of this.replicas) {
      if (!r.gpus.includes(g.index)) continue;
      processes.push({ pid: r.pid, name: r.model.kind === 'llm' ? '/opt/moonpie/bin/llama-server' : '/opt/moonpie/workers/venv/bin/python', vram_mb: r.model.vram_mb, owner: 'moonpie', service: r.id, model: r.model.id });
      if (!resident.includes(r.model.id)) resident.push(r.model.id);
      used += r.model.vram_mb;
    }
    this.models.forEach((m, i) => {
      if (!m.external || !m.home.includes(g.index)) return;
      processes.push({ pid: 1800 + i, name: `/opt/${m.id.split('-')[0]}/bin/${m.id}`, vram_mb: m.vram_mb, owner: 'foreign', service: null, model: null });
      foreign += m.vram_mb;
      used += m.vram_mb;
    });
    const reasons: string[] = [];
    if (g.throttled) reasons.push('hw_thermal_slowdown');
    if (g.power >= g.spec.power_limit_w - 1.5) reasons.push('sw_power_cap');
    return {
      index: g.index, uuid: `GPU-mock-0000-${g.index.toString().padStart(4, '0')}`, name: g.spec.name, util_pct: Math.round(clamp(g.util, 0, 100)), vram_used_mb: used, vram_total_mb: g.spec.vram_mb,
      temp_c: Math.round(g.temp), temp_slowdown_c: 87, power_w: round1(g.power), power_limit_w: g.spec.power_limit_w, fan_pct: Math.round(g.fan), throttled: g.throttled, throttle_reasons: reasons,
      ecc_uncorrected: 0, ecc_corrected: 0, pcie: { gen: 3, gen_max: 3, width: 16 }, processes, foreign_vram_mb: foreign, resident_models: resident, sampled_at: this.now / 1000,
    };
  }

  private monitorHost(): MonitorHost {
    const e = this.ema;
    const ram = this.ramNow();
    const MB = 1_048_576;
    const sockets = [0, 1].map((socket) => ({ socket, threads: 36, util_pct: round1(clamp(e.cpu * (socket === 0 ? 1.15 : 0.85) + smoothNoise(this.now / 4000, socket) * 6 - 3, 0, 100)), temp_c: Math.round(41 + e.cpu * 0.28 + socket * 2) }));
    const disk = (mount: string, device: string, fs: string, holds: string[], total_gb: number, used_gb: number, r: number, w: number): MonitorHost['disks'][number] => ({
      mount, device, fs, holds, total_gb, used_gb, free_gb: round1(total_gb - used_gb), used_pct: round1((used_gb / total_gb) * 100), read_bps: Math.round(r * MB), write_bps: Math.round(w * MB),
    });
    return {
      hostname: 'moonpie', uptime_s: Math.round((this.now - this.serverStartedAt) / 1000) + 41 * 86400,
      cpu: { model: 'Intel(R) Xeon(R) CPU E5-2699 v3 @ 2.30GHz', cores: 36, threads: 72, util_pct: round1(e.cpu), iowait_pct: round1(clamp(e.read / 60, 0, 30)), sockets, load: [round1(e.load1), round1(e.load5), round1(e.load15)] },
      ram: {
        total_mb: ram.total, used_mb: ram.used, free_mb: ram.free, available_mb: ram.available, page_cache_mb: ram.cache, shared_mb: 2410, pinned_mb: ram.pinned,
        swap_total_mb: 512, swap_used_mb: 498, moonpie_mb: ram.moonpie, other_mb: ram.other,
      },
      processes: ram.groups,
      disks: [
        disk('/', '/dev/sde2', 'ext4', ['home', 'db', 'logs'], 938, 642, e.read * 0.15, e.write),
        disk('/mnt/models', '/dev/sdf1', 'ext4', ['models'], 3726, 584, e.read * 0.85, 0),
        disk('/mnt/outputs', '/dev/sdg1', 'ext4', ['outputs'], 3726, 116, 0, e.write * 0.4),
      ],
      io: { read_bps: Math.round(e.read * MB), write_bps: Math.round(e.write * 1.4 * MB) },
      net: { rx_bps: Math.round(e.rx * MB), tx_bps: Math.round(e.tx * MB), interfaces: [{ name: 'eno1', rx_bps: Math.round(e.rx * MB), tx_bps: Math.round(e.tx * MB) }] },
      temps: [
        ...sockets.map((s) => ({ chip: 'coretemp', label: `Package id ${s.socket}`, temp_c: s.temp_c, crit_c: 88 })),
        { chip: 'tg3', label: 'temp1', temp_c: 43, crit_c: 110 },
      ].sort((a, b) => b.temp_c - a.temp_c),
    };
  }

  private monitorPower(): MonitorPower {
    const h = this.history;
    const last = (k: string): number => h.stats(k, 1).avg;
    const w = h.stats('power.wall_w', 300);
    const wall = last('power.wall_w');
    const cpu = last('power.cpu_w');
    const dram = last('power.dram_w');
    const sinceMidnight = (this.now - new Date(this.now).setHours(0, 0, 0, 0)) / 3_600_000;
    return {
      total_w: Math.round(wall), basis: 'wall', wall_w: Math.round(wall), wall_avg_w: Math.round(w.avg), wall_min_w: Math.round(w.min), wall_max_w: Math.round(w.max), wall_period_s: Math.min(300, h.n),
      gpus_w: Math.round(last('power.gpus_w')), cpu_w: Math.round(cpu), dram_w: Math.round(dram), other_w: Math.round(last('power.other_w')),
      cpu_packages_w: { '0': round1(cpu * 0.54), '1': round1(cpu * 0.46) }, dram_sockets_w: { '0': round1(dram * 0.5), '1': round1(dram * 0.5) },
      gpu_power_limit_w: this.gpus.reduce((a, g) => a + g.spec.power_limit_w, 0),
      psus: [{ psu: 1, output_w: Math.round(wall * 0.52), status: 'ok' }, { psu: 2, output_w: Math.round(wall * 0.48), status: 'ok' }],
      fans: [1, 2, 3, 4].map((n) => ({ name: `FAN${n}`, pct: Math.round(clamp(28 + this.ema.cpu * 0.5 + n, 20, 100)), rpm: Math.round(3200 + this.ema.cpu * 60 + n * 40) })),
      bmc_temps: [{ name: 'Inlet', temp_c: 24 }, { name: 'Exhaust', temp_c: Math.round(38 + this.ema.cpu * 0.12) }, { name: 'PCH', temp_c: 52 }],
      sources: { wall: 'PSU input power (IPMI)', cpu: 'RAPL package', dram: 'RAPL dram', gpu: 'nvidia-smi board power' },
      sensors: { file: '/run/moonpie-sensors/sensors.json', present: true, age_s: 2, stale: false },
      price_per_kwh: this.pricePerKwh, currency: this.currency, cost_per_hour: Math.round((wall / 1000) * this.pricePerKwh * 10000) / 10000,
      energy_kwh: Math.round(this.energyKwh * 1000) / 1000, energy_since: this.startedAt / 1000, energy_today_kwh: Math.round(Math.max(this.energyKwh, sinceMidnight * 0.655) * 100) / 100,
    };
  }

  /** Percentile of the queue wait (or TTFT) of LLM requests finished in the last five minutes. */
  private recent(model: string | null, field: 'queue_wait_ms' | 'ttft_ms', p: number): number | null {
    const xs: number[] = [];
    for (const r of this.requests) {
      if (this.now - r.time > 300_000) break;
      if (r.kind !== 'llm' || (model && r.model !== model)) continue;
      const v = r[field];
      if (v != null) xs.push(v);
    }
    if (xs.length === 0) return null;
    xs.sort((a, b) => a - b);
    return Math.round(xs[Math.min(xs.length - 1, Math.floor(p * xs.length))] as number);
  }

  private monitorLlm(): MonitorLlm {
    const replicas: MonitorLlmReplica[] = [];
    let busy = 0;
    let total = 0;
    let fill = 0;
    let fillMax = 0;
    let reading = false;
    for (const r of this.replicas) {
      if (r.model.kind !== 'llm') continue;
      let out = 0;
      let inn = 0;
      let b = 0;
      const slots = r.slots.map((j, id) => {
        if (!j) return { id, state: 'idle' as const, ctx_used: 0, ctx_max: 32768 };
        b++;
        const el = j.started_at === null ? 0 : (this.now - j.started_at) / 1000;
        const isReading = j.duration_s !== Infinity ? el < j.ttft_s : el < 0.5;
        if (isReading) {
          reading = true;
          inn += 1750;
        } else out += j.tok_s || 55;
        const used = this.ctxUsed(j);
        fill += used / 32768;
        fillMax = Math.max(fillMax, used / 32768);
        return { id, state: isReading ? ('reading' as const) : ('generating' as const), ctx_used: used, ctx_max: 32768 };
      });
      if (r.state !== 'loading') total += r.model.capacity;
      busy += b;
      replicas.push({
        id: r.id, model: r.model.id, gpu: r.gpus[0] ?? null, state: r.state === 'loading' ? 'starting' : r.state === 'draining' ? 'draining' : 'ready', healthy: r.state !== 'loading',
        slots_busy: b, slots_total: r.model.capacity, tokens_in_per_s: inn, tokens_out_per_s: round1(out), slots, load_s: r.state === 'loading' ? null : round1(r.load_s), restarts: 0,
      });
    }
    let queued = 0;
    for (const m of this.models) if (m.kind === 'llm') queued += this.queue(m.id).length;
    const e = this.ema;
    let failed = 0;
    for (const r of this.requests) {
      if (this.now - r.time > 300_000) break;
      if (r.kind === 'llm' && r.status >= 500) failed++;
    }
    return {
      state: total === 0 ? 'unloaded' : queued > 0 && busy >= total ? 'queued' : e.out > 1 ? 'generating' : reading ? 'reading' : 'idle',
      tokens_in_per_s: Math.round(e.in), tokens_out_per_s: round1(e.out), ttft_ms_p50: this.recent(null, 'ttft_ms', 0.5), ttft_ms_p95: this.recent(null, 'ttft_ms', 0.95),
      slots_busy: busy, slots_total: total, context_fill: busy ? Math.round((fill / busy) * 1000) / 1000 : 0, context_fill_max: Math.round(fillMax * 1000) / 1000,
      cache_hit_ratio: Math.round(e.hit * 1000) / 1000, prompt_uncached_tokens_p90: Math.round(1500 + 9000 * (1 - e.hit)), requests_per_min: round1(e.rate * 2), errors_per_min: round1(failed / 5), queued, rate_source: 'upstream', replicas,
    };
  }

  /** Why the head of a model's queue is not running, in the scheduler's words. */
  private waitingReason(m: SimModel): { reason: string; gpu: number | null } | null {
    const q = this.queue(m.id);
    if (q.length === 0) return null;
    const reps = this.replicas.filter((r) => r.model.id === m.id);
    const usable = reps.filter((r) => r.state === 'ready' || r.state === 'busy');
    if (usable.length) return { reason: `all ${usable.reduce((a, r) => a + r.model.capacity, 0)} ${m.kind === 'llm' ? 'slots' : 'places'} are busy`, gpu: null };
    const loading = reps.find((r) => r.state === 'loading');
    if (loading) return { reason: `loading on GPU ${loading.gpus.join(' and ')} (${Math.round(clamp(loading.load_elapsed / loading.load_s, 0, 1) * 100)}%)`, gpu: loading.gpus[0] ?? null };
    for (const [gpu, res] of this.reserved) {
      if (res.model_id !== m.id) continue;
      const leaving = this.replicas.filter((r) => r.state === 'draining' && r.gpus.includes(gpu));
      if (leaving.length) return { reason: `waiting for GPU ${gpu}: ${leaving.map((r) => `${r.model.id}${this.busy(r) ? ` busy (${this.busy(r)} ${this.busy(r) === 1 ? 'job' : 'jobs'})` : ' is unloading'}`).join(', ')}`, gpu };
    }
    if (!m.enabled) return { reason: 'the model is switched off', gpu: null };
    return { reason: 'no GPU has room yet: everything loaded is busy or was loaded a moment ago', gpu: null };
  }

  private monitorQueues(): MonitorQueue[] {
    const out: MonitorQueue[] = [];
    for (const m of this.models) {
      if (m.external) continue;
      const q = this.queue(m.id);
      const by: Record<PriorityClass, number> = { interactive: 0, standard: 0, batch: 0 };
      for (const j of q) by[j.class]++;
      let running = 0;
      for (const j of this.running) if (j.model_id === m.id) running++;
      let capacity = 0;
      for (const r of this.replicas) if (r.model.id === m.id && (r.state === 'ready' || r.state === 'busy')) capacity += r.model.capacity;
      const loaded = capacity > 0;
      out.push({
        model: m.id, kind: m.kind, waiting: q.length, running, waiting_by_class: by, capacity: loaded ? capacity : null, free_slots: loaded ? Math.max(0, capacity - running) : null,
        oldest_wait_s: q.length ? round1((this.now - Math.min(...q.map((j) => j.enqueued_at))) / 1000) : 0,
        wait_ms_p50: m.kind === 'llm' ? this.recent(m.id, 'queue_wait_ms', 0.5) : null, wait_ms_p95: m.kind === 'llm' ? this.recent(m.id, 'queue_wait_ms', 0.95) : null,
        waiting_reason: this.waitingReason(m)?.reason ?? null,
      });
    }
    return out;
  }

  private poolGpus(): PoolGpu[] {
    return this.gpus.map((g) => {
      const reservations: NonNullable<PoolGpu['reservations']> = [];
      const residents: string[] = [];
      let reserved = 0;
      let foreign = 0;
      for (const r of this.replicas) {
        if (!r.gpus.includes(g.index)) continue;
        residents.push(r.id);
        reservations.push({ replica: r.id, model: r.model.id, vram_mb: r.model.vram_mb, external: false, holding: true });
        reserved += r.model.vram_mb;
      }
      for (const m of this.models) if (m.external && m.home.includes(g.index)) foreign += m.vram_mb;
      return {
        index: g.index, name: g.spec.name, vram_total_mb: g.spec.vram_mb, vram_used_mb: reserved + foreign, vram_reserved_mb: reserved, draining: g.draining, residents,
        vram_free_mb: Math.max(0, g.spec.vram_mb - reserved - foreign), vram_foreign_mb: foreign, reservations, avoid: {},
      };
    });
  }

  private poolReplica(r: ReplicaSim): PoolReplica {
    const b = this.busy(r);
    return {
      id: r.id, model: r.model.id, kind: r.model.kind, gpus: r.gpus.slice(), state: r.state === 'loading' ? 'loading' : r.state === 'draining' ? (b > 0 ? 'draining' : 'unloading') : 'ready',
      borrowed: this.isBorrowed(r), capacity: r.model.capacity, busy: b, loaded_at: r.state === 'loading' ? null : r.loaded_at / 1000, last_used_at: (b > 0 ? this.now : r.last_used_at) / 1000,
      since: (r.state === 'loading' ? r.started_at : r.loaded_at) / 1000, jobs: r.slots.flatMap((j) => (j ? [j.id] : [])),
      drain_for: r.state === 'draining' ? (/make room for (\S+)/.exec(r.drain_cause)?.[1] ?? null) : null, waiting_for: [], cause: r.state === 'draining' ? r.drain_cause : r.cause, port: r.port, pid: r.pid,
    };
  }

  private toPoolSwitch(s: SimSwitch): MonitorSwitchRow {
    return { id: s.id, time: s.time / 1000, model: s.model_id, gpu: s.gpu, action: s.action, cause: s.cause, duration_ms: s.duration_ms, ok: s.ok, replica: s.replica };
  }

  /** The switch log in the contract's rows, newest first. */
  switchRows(limit = 200, sinceS = 0): MonitorSwitchRow[] {
    const out: MonitorSwitchRow[] = [];
    for (const s of this.switches) {
      if (s.time / 1000 < sinceS || out.length >= limit) break;
      out.push(this.toPoolSwitch(s));
    }
    return out;
  }

  decisions(): PoolDecision[] {
    const out: PoolDecision[] = [];
    for (const m of this.models) {
      if (m.external || m.kind === 'llm') continue;
      const why = this.waitingReason(m);
      const usable = this.replicas.some((r) => r.model.id === m.id && (r.state === 'ready' || r.state === 'busy'));
      if (why && !usable) out.push({ time: this.now / 1000, model: m.id, gpu: why.gpu, reason: why.reason });
    }
    return out;
  }

  private monitorPool(): MonitorPool {
    const resident: Record<string, string[]> = {};
    for (const r of this.replicas) for (const g of r.gpus) (resident[String(g)] ??= []).push(r.model.id);
    let lastHour = 0;
    for (const s of this.switches) {
      if (this.now - s.time > 3_600_000) break;
      lastHour++;
    }
    return {
      available: true, gpus: this.poolGpus(), replicas: this.replicas.filter((r) => r.model.kind !== 'llm').map((r) => this.poolReplica(r)), resident,
      recent_switches: this.switchRows(8), switches_last_hour: lastHour, failed_switches_last_hour: 0, decisions: this.decisions(), unhealthy_models: [], problems: [],
    };
  }

  private monitorGenerators(): MonitorGenerators {
    const by = new Map<string, MonitorGenerators['by_kind'][number]>();
    const day = this.now - 86_400_000;
    const durations = new Map<string, number[]>();
    const row = (kind: string): MonitorGenerators['by_kind'][number] => {
      let r = by.get(kind);
      if (!r) {
        r = { kind, queued: 0, loading: 0, running: 0, succeeded_24h: 0, failed_24h: 0, cancelled_24h: 0, duration_s_p50: null, duration_s_p95: null, queue_wait_s_p50: null, queue_wait_s_p95: null };
        by.set(kind, r);
      }
      return r;
    };
    for (const m of this.models) {
      if (m.external || m.kind === 'llm') continue;
      const r = row(m.kind);
      // Before the simulation started the day looked like its usual self: seed the 24 h counts from the model's traffic.
      const t = TRAFFIC.find((x) => x.model_id === m.id);
      const before = Math.max(0, Math.min(86_400_000, this.startedAt - day)) / 1000;
      if (t) {
        const n = Math.round(t.rate * before * 0.8);
        r.succeeded_24h += n;
        r.failed_24h += Math.round(n * 0.02);
        r.cancelled_24h += Math.round(n * 0.008);
        const d = durations.get(m.kind) ?? [];
        d.push(t.dur[0] + (t.dur[1] - t.dur[0]) * 0.4, t.dur[1]);
        durations.set(m.kind, d);
      }
      for (const j of this.queue(m.id)) (j.waiting_for_gpu ? r.loading++ : r.queued++);
      for (const j of this.running) if (j.model_id === m.id) r.running++;
    }
    for (const q of this.requests) {
      if (q.time < day) break;
      if (q.kind === 'llm' || q.kind === 'external') continue;
      const r = row(q.kind);
      if (q.status === 200) r.succeeded_24h++;
      else if (q.status === 499) r.cancelled_24h++;
      else r.failed_24h++;
    }
    let active = 0;
    for (const [kind, r] of by) {
      const d = (durations.get(kind) ?? []).sort((a, b) => a - b);
      r.duration_s_p50 = d.length ? round1(d[0] as number) : null;
      r.duration_s_p95 = d.length ? round1(d[d.length - 1] as number) : null;
      // Time from submission to start: short when the model is resident, a load when it is not.
      r.queue_wait_s_p50 = d.length ? round1(0.4 + (LOAD_S[kind as SimKind]?.[0] ?? 4) * 0.08) : null;
      r.queue_wait_s_p95 = d.length ? round1((LOAD_S[kind as SimKind]?.[1] ?? 10) * 1.2) : null;
      active += r.queued + r.loading + r.running;
    }
    return { by_kind: [...by.values()], active };
  }

  private monitorServices(): MonitorService[] {
    const up = (since: number): number => Math.max(0, Math.round((this.now - since) / 1000));
    const out: MonitorService[] = this.replicas.map((r) => ({
      id: r.id, kind: r.model.kind === 'llm' ? 'llama-server' : `worker:${r.model.kind}`, state: r.state === 'loading' ? 'starting' : r.state === 'draining' ? 'stopping' : 'running',
      healthy: r.state !== 'loading', pid: r.pid, started_at: r.started_at / 1000, restarts: this.restarts.get(r.id) ?? 0, last_exit: null, uptime_s: up(r.started_at),
      rss_mb: Math.round(r.model.host_ram_mb * (r.state === 'loading' ? clamp(r.load_elapsed / r.load_s, 0.05, 1) : 1)), model: r.model.id,
    }));
    const t = this.tunnel;
    if (t.enabled || t.state !== 'off') {
      out.push({
        id: 'cloudflared', kind: 'tunnel', state: t.state === 'online' ? 'running' : t.state === 'starting' ? 'starting' : t.state === 'stopping' ? 'stopping' : t.state === 'error' ? 'failed' : 'stopped',
        healthy: t.state === 'online', pid: t.state === 'off' ? null : 2390, started_at: t.since ? t.since / 1000 : null, restarts: this.restarts.get('cloudflared') ?? 0, last_exit: null,
        uptime_s: t.since ? up(t.since) : null, rss_mb: t.state === 'off' ? null : 41, model: null,
      });
    }
    return out;
  }

  private monitorTunnel(): MonitorTunnel {
    const t = this.tunnel;
    const running = t.state === 'online' || t.state === 'starting';
    return {
      enabled: t.enabled, running, connections: t.state === 'online' ? t.connections : running ? 0 : null, restarts: this.restarts.get('cloudflared') ?? 0,
      uptime_s: t.since && running ? Math.round((this.now - t.since) / 1000) : null,
      hostnames: running ? t.routes.map((r) => ({ hostname: r.hostname, service: r.service, reachable: t.state === 'online' ? r.healthy : null, status: t.state === 'online' ? (r.healthy ? 200 : 502) : null, checked_at: t.state === 'online' ? Math.floor(this.now / 300_000) * 300 : null })) : [],
    };
  }

  private monitorFleet(): MonitorFleet {
    const f = this.fleet;
    return {
      available: true, sessions_running: f.agents_running, sessions_waiting: f.agents_queued, sessions_awaiting_permission: f.agents_waiting_permission,
      sessions_total: 46 + f.sessions_active, fleets_running: f.fleets_running, tokens_total: Math.round(this.fleetTokens), tokens_per_s: f.tokens_s,
    };
  }

  private monitorAuth(): MonitorSnapshot['auth'] {
    const nowS = this.now / 1000;
    const count = (prefix: RegExp, window: number): number => mockState.audit.reduce((n, a) => n + (nowS - a.time <= window && prefix.test(a.action) ? 1 : 0), 0);
    return {
      failed_logins_5m: count(/^auth\.login_failed/, 300), failed_logins_1h: count(/^auth\.login_failed/, 3600), lockouts_1h: count(/^auth\.lockout/, 3600),
      rejected_credentials_5m: count(/^auth\.(key_rejected|session_rejected|scope_denied)/, 300), rejected_credentials_1h: count(/^auth\.(key_rejected|session_rejected|scope_denied)/, 3600),
      rate_limit_hits_5m: 0, rate_limit_hits_total: 3, active_sessions: mockState.user ? 2 : 1,
    };
  }

  private monitorErrors(): MonitorSnapshot['errors'] {
    const by = new Map<string, { route: string; requests: number; errors_4xx: number; errors_5xx: number }>();
    let requests = 0;
    let errors = 0;
    for (const r of this.requests) {
      if (this.now - r.time > 300_000) break;
      const route = `POST ${r.route}`;
      let e = by.get(route);
      if (!e) {
        e = { route, requests: 0, errors_4xx: 0, errors_5xx: 0 };
        by.set(route, e);
      }
      e.requests++;
      requests++;
      if (r.status >= 500) {
        e.errors_5xx++;
        errors++;
      } else if (r.status >= 400) {
        e.errors_4xx++;
        errors++;
      }
    }
    return { by_route: [...by.values()].sort((a, b) => b.errors_5xx + b.errors_4xx - (a.errors_5xx + a.errors_4xx) || b.requests - a.requests), requests_5m: requests, errors_5m: errors };
  }

  private monitorHealth(): MonitorCollectorHealth[] {
    const t = this.now / 1000;
    return ['gpu', 'host', 'power', 'llm', 'pool', 'agents', 'storage'].map((collector) => ({ collector, ok: true, note: null, last_ok_at: t }));
  }

  /** The monitor snapshot of the current tick in the real contract (built once per tick, then shared). */
  snapshot(): MonitorSnapshot {
    if (this.snap) return this.snap;
    this.snap = {
      time: this.now / 1000, seq: this.tickCount, interval_s: FAST_EVERY, gpus: this.gpus.map((g) => this.monitorGpu(g)), host: this.monitorHost(), power: this.monitorPower(), llm: this.monitorLlm(),
      queues: this.monitorQueues(), pool: this.monitorPool(), generators: this.monitorGenerators(), services: this.monitorServices(), tunnel: this.monitorTunnel(), fleet: this.monitorFleet(),
      auth: this.monitorAuth(), errors: this.monitorErrors(), alerts: this.alerts, health: this.monitorHealth(),
    };
    return this.snap;
  }

  /** `GET /api/pool` in the real contract: generator models and replicas from the pool, LLM replicas and queues from the core. */
  poolSnapshot(): PoolSnapshot {
    const nowS = this.now / 1000;
    const llmReplicas: ReplicaSnapshot[] = [];
    const leases: PoolLease[] = [];
    for (const r of this.replicas) {
      const b = this.busy(r);
      if (r.model.kind === 'llm') {
        llmReplicas.push({
          id: r.id, model: r.model.id, type: 'llama-server', gpu: r.gpus[0] ?? null, state: r.state === 'loading' ? 'starting' : r.state === 'draining' ? 'draining' : 'ready', capacity: r.model.capacity, busy: b,
          healthy: r.state !== 'loading', pid: r.pid, port: r.port, started_at: r.started_at / 1000, load_s: r.state === 'loading' ? null : round1(r.load_s), last_used_at: (b > 0 ? this.now : r.last_used_at) / 1000, restarts: 0, last_error: null,
        });
      } else {
        for (const j of r.slots) if (j) leases.push({ id: `lease_${j.id}`, job_id: j.id, model: r.model.id, replica: r.id, class: j.class, since: (j.started_at ?? this.now) / 1000 });
      }
    }
    const queues: PoolQueue[] = [];
    const llmQueues: QueueSnapshot[] = [];
    for (const q of this.monitorQueues()) {
      const m = this.model(q.model);
      if (m?.kind === 'llm') {
        llmQueues.push({
          model: q.model, waiting: q.waiting, running: q.running, waiting_by_class: q.waiting_by_class, capacity: q.capacity ?? 0, free_slots: q.free_slots ?? 0, oldest_wait_s: q.oldest_wait_s,
          entries: this.queue(q.model).slice(0, 50).map((j, i) => ({ request_id: `req_${j.id}`, key_id: j.key_id, class: j.class, effective_class: j.class, position: i + 1, waited_s: round1((this.now - j.enqueued_at) / 1000), route: j.route })),
        });
      } else {
        queues.push({ model: q.model, waiting: q.waiting, running: q.running, oldest_wait_s: q.oldest_wait_s, waiting_by_class: q.waiting_by_class, capacity: q.capacity ?? m?.capacity ?? 1, free_slots: q.free_slots ?? 0, waiting_reason: q.waiting_reason });
      }
    }
    const all = this.gpus.map((g) => g.index);
    const models: PoolModelStatus[] = this.models
      .filter((m) => !m.external && m.kind !== 'llm')
      .map((m) => ({
        id: m.id, kind: m.kind, home: m.home.slice(), vram_mb: m.vram_mb, host_ram_mb: m.host_ram_mb, gpus_per_replica: m.gpus_per_replica, min_replicas: m.min_replicas, max_replicas: m.max_replicas,
        idle_ttl_s: m.idle_ttl_s, priority: m.priority, capacity: m.capacity, eligible: all, vram_mb_by_gpu: {}, pinned: this.pinned.has(m.id), healthy: m.enabled, failures: 0,
        reason: m.enabled ? null : 'switched off', retry_at: null,
      }));
    const decisions = this.decisions();
    return {
      time: nowS, gpus: this.poolGpus(), replicas: this.replicas.filter((r) => r.model.kind !== 'llm').map((r) => this.poolReplica(r)), llm_replicas: llmReplicas, queues, llm_queues: llmQueues, leases, models,
      switches: this.switchRows(50), decisions, decision_log: decisions, host: { ram_available_mb: this.ramNow().available, ram_reserve_mb: 4096 }, problems: [], tunables: this.tunables(),
    };
  }

  /** The request log in the contract's rows, newest first. The simulated traffic is LLM requests and generator jobs alike. */
  requestRows(): MonitorRequestRow[] {
    return this.requests.map((r) => ({
      id: r.id, time: r.time / 1000, key_id: r.key_id === SESSION_KEY.id ? null : r.key_id, user_id: r.key_id === SESSION_KEY.id ? 'usr_mockowner' : null, model: r.model, route: r.route, kind: r.kind, class: r.class,
      status: r.status, stream: r.kind === 'llm', queue_wait_ms: r.queue_wait_ms, ttft_ms: r.ttft_ms, duration_ms: r.duration_ms, prompt_tokens: r.prompt_tokens_fresh + r.prompt_tokens_cached,
      cached_tokens: r.prompt_tokens_cached, output_tokens: r.output_tokens, tokens_per_s: r.tokens_per_s, finish_reason: r.kind === 'llm' ? r.finish_reason : null, error: r.error, replica: r.replica, batch_id: null,
      key_name: r.key_id === SESSION_KEY.id ? null : r.key_name, user_name: r.key_id === SESSION_KEY.id ? 'owner' : null,
    }));
  }

  /** Series keys (`gpu.temp_c{gpu=0}`) and labels of one catalogue metric. */
  seriesKeys(metric: string): { key: string; labels: Record<string, string> }[] {
    const def = MOCK_METRICS.find((m) => m.name === metric);
    if (!def) return [];
    const label = def.labels[0];
    if (!label) return [{ key: metric, labels: {} }];
    const values = label === 'gpu' ? this.gpus.map((g) => String(g.index)) : label === 'socket' ? ['0', '1'] : label === 'model' ? this.models.filter((m) => !m.external).map((m) => m.id) : label === 'mount' ? Object.keys(MOCK_DISK_TREND) : [];
    return values.map((v) => ({ key: `${metric}{${label}=${v}}`, labels: { [label]: v } }));
  }

  /** Value of one series for the bucket starting at `t` (ms): the live ring when it covers it, otherwise synthesised with a daily rhythm. Null before the mock's "install date" and in the future. */
  seriesValue(key: string, t: number, stepMs: number): number | null {
    if (t > this.now || t < this.startedAt - HISTORY_DAYS * 86_400_000) return null;
    const mount = /^host\.disk_used_pct\{mount=(.*)\}$/.exec(key)?.[1];
    if (mount !== undefined) {
      const [now, perDay] = MOCK_DISK_TREND[mount] ?? [50, 0];
      const days = (this.now - t) / 86_400_000;
      return Math.max(1, now - perDay * days + Math.sin(days * 2.1) * perDay * 0.8);
    }
    if (t >= this.history.coveredFrom) {
      const v = this.history.at(key, t, stepMs);
      if (v === v) return v;
      return null;
    }
    return synthValue(key, t);
  }
}

/** Space used now (%), and its growth a day, per mount of the mock's storage section. */
export const MOCK_DISK_TREND: Record<string, [number, number]> = { '/': [91.6, 0.35], '/mnt/models': [63.2, 0.5], '/mnt/outputs': [40.4, 0.25], '/mnt/raid0': [82.1, 0.1] };

/** Ticks between `fast` frames of the mock stream, and seconds the snapshot reports as `interval_s`. */
export const FAST_EVERY = 2;
/** Ticks between `slow` frames. */
export const SLOW_EVERY = 10;
/** How far back the mock has stored samples (older buckets are null: a real gap for the 30-day range). */
export const HISTORY_DAYS = 21;

type Def = [name: string, unit: string, description: string, labels?: string[], type?: 'gauge' | 'counter'];
const FAST_DEFS: Def[] = [
  ['gpu.util_pct', '%', 'GPU utilisation', ['gpu']],
  ['gpu.vram_used_mb', 'MiB', 'GPU memory in use', ['gpu']],
  ['gpu.temp_c', '°C', 'GPU core temperature', ['gpu']],
  ['gpu.power_w', 'W', 'GPU board power draw', ['gpu']],
  ['gpu.fan_pct', '%', 'GPU fan speed (absent on passively cooled cards)', ['gpu']],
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
  ['host.disk_used_pct', '%', 'Space used on a mount', ['mount']],
  ['power.total_w', 'W', 'Best available system power: wall meter, else GPUs + CPU + DRAM, else GPUs'],
  ['power.wall_w', 'W', 'Wall (AC input) power from the sensors helper'],
  ['power.gpus_w', 'W', 'Sum of GPU board power'],
  ['power.cpu_w', 'W', 'CPU package power, all sockets (RAPL)'],
  ['power.dram_w', 'W', 'DRAM power, all sockets (RAPL)'],
  ['power.other_w', 'W', 'Wall minus GPUs, CPU and DRAM: fans, disks, board, PSU losses'],
  ['llm.tokens_in_per_s', 'tok/s', 'Fresh prompt tokens evaluated per second, all replicas'],
  ['llm.tokens_out_per_s', 'tok/s', 'Tokens generated per second, all replicas'],
  ['llm.slots_busy', 'slots', 'LLM slots bound to a request'],
  ['llm.context_fill', 'ratio', 'Mean context fill of busy slots (0 to 1)'],
  ['queue.waiting', 'requests', 'Requests waiting for a slot', ['model']],
  ['queue.running', 'requests', 'Requests holding a slot', ['model']],
];
const SLOW_DEFS: Def[] = [
  ['gpu.vram_foreign_mb', 'MiB', "GPU memory held by processes that are not Moon-Pie's", ['gpu']],
  ['host.ram_moonpie_mb', 'MiB', 'Resident memory of the server and its children'],
  ['llm.slots_total', 'slots', 'LLM slots on ready replicas'],
  ['llm.ttft_ms_p50', 'ms', 'Median time to first token, last 5 minutes'],
  ['llm.ttft_ms_p95', 'ms', '95th percentile time to first token, last 5 minutes'],
  ['llm.cache_hit_ratio', 'ratio', 'Share of prompt tokens served from the prompt cache, last 5 minutes'],
  ['llm.prompt_uncached_tokens_p90', 'tokens', '90th percentile of the prompt tokens one LLM call read (not from the prompt cache), last 5 minutes'],
  ['llm.requests_per_min', 'req/min', 'LLM requests finished per minute, last 5 minutes'],
  ['llm.errors_per_min', 'req/min', 'LLM requests that failed per minute, last 5 minutes'],
  ['queue.oldest_wait_s', 's', 'Age of the oldest waiting request', ['model']],
  ['pool.replicas', 'replicas', 'Loaded replicas, LLM and generators'],
  ['generators.active', 'jobs', 'Generator jobs queued, loading or running'],
  ['fleet.tokens_per_s', 'tok/s', 'Tokens per second used by agent sessions'],
  ['alerts.firing', 'alerts', 'Alerts firing'],
];
const toDef = (cadence: 'fast' | 'slow') => ([name, unit, description, labels, type]: Def) => ({ name, unit, description, labels: labels ?? [], type: type ?? ('gauge' as const), cadence, source: 'monitor' });

/** The metrics the mock records: the server's own names, units and descriptions (a subset of its catalogue). */
export const MOCK_METRICS = [...FAST_DEFS.map(toDef('fast')), ...SLOW_DEFS.map(toDef('slow'))];

export function defaultTunnelRoutes(): SimTunnelRoute[] {
  return [
    { hostname: 'moonpie.example.com', service: 'http://127.0.0.1:8080', listener: 'main', profile: 'full', healthy: true },
    { hostname: 'api.example.com', service: 'http://127.0.0.1:8182', listener: 'public-api', profile: 'public-api', healthy: true },
    { hostname: 'images.example.com', service: 'http://127.0.0.1:9181', listener: 'studio-images', profile: 'studio:images', healthy: true },
    { hostname: '3d.example.com', service: 'http://127.0.0.1:9180', listener: 'studio-3d', profile: 'studio:3d', healthy: true },
    { hostname: 'sound.example.com', service: 'http://127.0.0.1:9183', listener: 'studio-sound', profile: 'studio:sound', healthy: true },
    { hostname: 'video.example.com', service: 'http://127.0.0.1:9185', listener: 'studio-video', profile: 'studio:video', healthy: true },
  ];
}

let shared: World | null = null;
let timer: ReturnType<typeof setInterval> | null = null;

/** The one world of the installed mock. Created on first use, with half an hour of warm-up history. */
export function getWorld(): World {
  if (!shared) shared = new World({ warmup: 1800 });
  return shared;
}

/** Tick once a second; after a throttled or hidden tab, catch up (bounded) so time does not stall. */
export function startWorld(): World {
  const w = getWorld();
  if (timer) return w;
  timer = setInterval(() => {
    let behind = Math.round((Date.now() - w.now) / 1000);
    if (behind > 180) {
      w.now = Date.now() - 180_000;
      behind = 180;
    }
    for (let i = 0; i < behind; i++) w.tick(1);
  }, 1000);
  return w;
}

export function stopWorld(): void {
  if (timer) clearInterval(timer);
  timer = null;
}
