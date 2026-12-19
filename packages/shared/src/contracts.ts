/**
 * CONTRACT TYPES FOR OTHER TEAMS (ARCHITECTURE sections 8 to 11).
 *
 * Nothing in this file is implemented by the server core. The pool, generators, monitor and agents teams build
 * against these shapes so that server, web and desktop compile against one source. Change them here first.
 */
import type { PriorityClass } from './auth.js';
import type { QueueSnapshot, ReplicaSnapshot } from './queue.js';

// ---- Section 8: GPU scheduler (the pool) ----------------------------------------------------------------------

/** `decisions`: an always-on service the pool owns and moves between GPUs (the OpenJev decision server). */
export type PoolModelKind = 'llm' | 'image' | 'cutout' | '3d' | 'sound' | 'music' | 'video' | 'avatar' | 'voice' | 'train' | 'render' | 'decisions' | 'external';

export interface PoolModelSpawn {
  cmd: string;
  args: string[];
  env: Record<string, string>;
  health_path: string;
  port_base: number;
}

export interface PoolModel {
  id: string;
  kind: PoolModelKind;
  /** Preferred GPUs, in order. */
  home: number[];
  vram_mb: number;
  host_ram_mb: number;
  gpus_per_replica: 1 | 2;
  min_replicas: number;
  max_replicas: number;
  /** Unload a borrowed replica after this long idle. */
  idle_ttl_s: number;
  /** Tie-break when two models want the same GPU. */
  priority: number;
  /** Concurrent jobs per replica (LLM: parallel slots). */
  capacity: number;
  spawn?: PoolModelSpawn;
  external?: true;
  /** One replica over every home GPU (an LLM with `split_gpus`); kept loaded, no other model may evict it. */
  exclusive?: true;
}

export interface PoolGpu {
  index: number;
  name: string;
  vram_total_mb: number;
  vram_used_mb: number;
  vram_reserved_mb: number;
  draining: boolean;
  /** Replica ids resident on this GPU. */
  residents: string[];
  /** VRAM a new model could be given right now: total minus reservations minus foreign use. */
  vram_free_mb?: number;
  /** VRAM used by processes the scheduler neither started nor has a reservation for. */
  vram_foreign_mb?: number;
  /** What `vram_reserved_mb` is made of. */
  reservations?: { replica: string; model: string; vram_mb: number; external: boolean; /** False while the replica's load still waits for evictions: it holds no VRAM yet. */ holding?: boolean }[];
  /** Models not placed here until the given time (epoch seconds), after a failed load. */
  avoid?: Record<string, number>;
}

export interface PoolReplica {
  id: string;
  model: string;
  kind: PoolModelKind;
  gpus: number[];
  state: 'loading' | 'ready' | 'draining' | 'unloading' | 'failed';
  borrowed: boolean;
  capacity: number;
  busy: number;
  loaded_at: number | null;
  last_used_at: number | null;
  /** When the replica entered its current state (epoch seconds). */
  since?: number;
  /** Ids of the jobs it is running (generator replicas). */
  jobs?: string[];
  /** While draining for another model: the model that gets the GPU next. */
  drain_for?: string | null;
  /** While loading: the replicas that must be gone before the load starts. */
  waiting_for?: string[];
  /** Why it was loaded. */
  cause?: string;
  port?: number | null;
  pid?: number | null;
}

export interface PoolLease {
  id: string;
  job_id: string;
  model: string;
  replica: string;
  class: PriorityClass;
  since: number;
}

export interface PoolQueue {
  model: string;
  waiting: number;
  running: number;
  oldest_wait_s: number;
  waiting_by_class?: { interactive: number; standard: number; batch: number };
  capacity?: number;
  free_slots?: number;
  /** Why the head of this queue is not running yet, in words ("waiting for GPU 2: image busy (2 jobs)"). */
  waiting_reason?: string | null;
}

/** A model as the scheduler sees it, with its health. Part of `GET /api/pool`. */
export interface PoolModelStatus extends PoolModel {
  eligible: number[];
  vram_mb_by_gpu: Record<string, number>;
  pinned: boolean;
  /** How a GPU is chosen among equally cheap ones: the model's own order, or the one with the most free VRAM. */
  placement?: 'order' | 'most_free';
  healthy: boolean;
  /** Consecutive failed loads. */
  failures: number;
  /** Why it is unhealthy or backing off, when it is. */
  reason: string | null;
  retry_at: number | null;
}

/** One line of the scheduler's reasoning: why a model with work is waiting. */
export interface PoolDecision {
  time: number;
  model: string;
  gpu: number | null;
  reason: string;
}

/**
 * Scheduler tunables as `GET /api/pool` reports them and `PATCH /api/pool` accepts them (keys of `config.pool`).
 * What is read can be sent back unchanged.
 */
export interface PoolTunables {
  tick_ms: number;
  min_residency_s: number;
  max_service_s: number;
  host_ram_reserve_mb: number;
  scale_in_idle_s: number;
  scale_out_wait_s: number;
  min_yield_idle_s: number;
  min_return_idle_s: number;
  warm_start_delay_s: number;
  idle_ttl_follows_use: boolean;
  idle_follow_ram_floor_mb: number;
  wait_free_s: number;
  vram_slack_mb: number;
  park_ttl_s: number;
  load_retry: { max_failures: number; backoff_s: number; avoid_gpu_s: number; unhealthy_retry_s: number };
}

/** `GET /api/pool`. LLM replicas and queues come from the server core's `ReplicaManager` and `QueueManager`. */
export interface PoolSnapshot {
  time: number;
  gpus: PoolGpu[];
  replicas: PoolReplica[];
  llm_replicas: ReplicaSnapshot[];
  queues: PoolQueue[];
  llm_queues: QueueSnapshot[];
  leases: PoolLease[];
  models?: PoolModelStatus[];
  /** Newest first. */
  switches?: PoolSwitch[];
  /** Current reasons, one per waiting model, then the recent history (newest first). */
  decisions?: PoolDecision[];
  decision_log?: PoolDecision[];
  host?: { ram_available_mb: number | null; ram_reserve_mb: number };
  /** Models that are configured but could not be registered. */
  problems?: { model: string; reason: string }[];
  /** The scheduler tunables, in the snake_case of `config.pool`: the same names and nesting `PATCH /api/pool` takes. */
  tunables?: PoolTunables;
  /** Active swarms (requests with `X-MoonPie-Swarm`), docs/SWARM.md. */
  swarms?: import('./swarm.js').SwarmStatus[];
}

/** One row of the `switches` table (rule 7). */
export interface PoolSwitch {
  id: number;
  time: number;
  model: string;
  gpu: number | null;
  action: 'load' | 'unload' | 'evict';
  cause: string;
  duration_ms: number | null;
  ok: boolean;
  replica?: string | null;
  /** `unload_ms`, `load_ms`, `from` (models that left), `error`. */
  detail?: Record<string, unknown>;
}

// ---- Section 9: generator jobs --------------------------------------------------------------------------------

/** `train`: a training run of the Training studio (docs/TRAINING.md), and its helper jobs (dataset import, export, samples). */
export type JobKind = 'image' | 'cutout' | '3d' | 'sound' | 'music' | 'video' | 'avatar' | 'voice' | 'train' | 'render';
export const JOB_ID_PREFIX: Record<JobKind, string> = {
  image: 'img_',
  cutout: 'img_',
  '3d': 'a3d_',
  sound: 'snd_',
  music: 'mus_',
  video: 'vid_',
  avatar: 'avt_',
  voice: 'tts_',
  train: 'tr_',
  render: 'rnd_',
};
export type JobState = 'queued' | 'loading' | 'running' | 'succeeded' | 'failed' | 'cancelled';

/** A row of the generic `jobs` table, as returned by `GET /v1/jobs/{id}`. */
export interface Job {
  id: string;
  kind: JobKind;
  model: string;
  state: JobState;
  class: PriorityClass;
  key_id: string | null;
  /** 0 to 1. */
  progress: number;
  message: string | null;
  params: Record<string, unknown>;
  /** File names under `outputs/<kind>/<job>/`. */
  outputs: string[];
  error: { code: string; message: string } | null;
  created_at: number;
  started_at: number | null;
  finished_at: number | null;
}

export type JobEvent =
  | { type: 'state'; state: JobState; time: number }
  | { type: 'progress'; progress: number; message?: string; time: number }
  | { type: 'done'; job: Job };

/**
 * Server to Python worker: early sketch, kept for compatibility. The real contract is workers/PROTOCOL.md (shared
 * secret header `X-MoonPie-Worker-Token`); the server's client is apps/server/src/pool/worker.ts.
 */
export interface WorkerHealth {
  status: 'ok' | 'loading' | 'error';
  model: string | null;
  loaded: boolean;
  vram_mb?: number;
}
export interface WorkerRunRequest {
  job_id: string;
  params: Record<string, unknown>;
  output_dir: string;
}
export interface WorkerRunResult {
  ok: boolean;
  files: string[];
  error?: string;
  seconds?: number;
}
export interface WorkerProgress {
  job_id: string;
  progress: number;
  message?: string;
}

// ---- Section 10: monitor --------------------------------------------------------------------------------------
// The monitor contract lives in ./monitor.ts (MonitorSnapshot, MonitorFrame, MonitorSeriesResponse, ...).

// ---- Section 11: agents and projects --------------------------------------------------------------------------
// The agents contract lives in ./agents.ts (Project, AgentSession, AgentPermissionRequest, Fleet, schemas, ...).
