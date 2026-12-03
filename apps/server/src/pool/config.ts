import { z } from 'zod';

/**
 * `config.pool` (the section is an open object in the shared schema; this is its real shape). Every default lives
 * here; `PATCH /api/pool/models/{id}` and `PATCH /api/settings` write the same structure.
 */
const gpuLimits = {
  /** GPUs the job must not run on. */
  exclude_gpus: z.array(z.number().int().min(0)).optional(),
  /** VRAM the job needs on its GPU in all, when that is more than the model's reservation there. */
  vram_mb: z.number().int().min(0).optional(),
  /** VRAM that must be unreserved on the GPU beside the loaded model. */
  min_free_vram_mb: z.number().int().min(0).optional(),
};

/**
 * Per-op GPU constraints of a model: what a job of that op needs from its GPU beyond what the model needs. The plain
 * fields apply to every job of the op; a rule applies when the job's `cost` (a number the generators compute for the
 * op, for example faces x (texture_size / 4096)^2 for a 3D PBR bake) is above `over`.
 */
export const OpGpuSchema = z.object({
  ...gpuLimits,
  rules: z.array(z.object({ over: z.number(), ...gpuLimits })).default([]),
});
export type OpGpu = z.infer<typeof OpGpuSchema>;

export const PoolModelConfigSchema = z.object({
  enabled: z.boolean().default(true),
  /** `manifest.json` of the worker (absolute, or relative to `workers_dir`). Default `<workers_dir>/<id>/manifest.json`. */
  manifest: z.string().optional(),
  kind: z.enum(['llm', 'image', 'cutout', '3d', 'sound', 'music', 'video', 'avatar', 'voice', 'train', 'render', 'decisions', 'external']).optional(),
  /** Home GPUs, in order. Default: the manifest's `home_gpu_default`. `[]` = no home (loaded on demand, always borrowed). */
  home: z.array(z.number().int().min(0)).optional(),
  /** Every GPU the model may use, in order of preference. Default: home, then the manifest's `eligible_gpus_default`. */
  eligible: z.array(z.number().int().min(0)).optional(),
  vram_mb: z.number().int().min(0).optional(),
  vram_mb_by_gpu: z.record(z.string(), z.number().int().min(0)).optional(),
  host_ram_mb: z.number().int().min(0).optional(),
  gpus_per_replica: z.union([z.literal(0), z.literal(1), z.literal(2)]).optional(),
  /** `[primary, partner]` pairs for a two-GPU model. */
  pairs: z.array(z.tuple([z.number().int().min(0), z.number().int().min(0)])).optional(),
  /** A two-GPU model runs on one GPU after a job waited this long; -1 = never. */
  solo_after_s: z.number().optional(),
  /**
   * Groups of four GPUs (primary first) a two-GPU model that can also run on four (its manifest says
   * `gpus_per_replica_max: 4`) takes instead of a pair when `quad_when` allows. Default: its first four eligible GPUs.
   */
  quads: z.array(z.tuple([z.number().int().min(0), z.number().int().min(0), z.number().int().min(0), z.number().int().min(0)])).optional(),
  /**
   * When a group of four is taken: `free` (default) only when all four GPUs have the room right now, `idle` also when
   * idle models must be unloaded for it, `never`. It never drains a busy model and never waits: otherwise the model
   * gets (or waits for) a pair, as before.
   */
  quad_when: z.enum(['free', 'idle', 'never']).optional(),
  min_replicas: z.number().int().min(0).optional(),
  max_replicas: z.number().int().min(1).optional(),
  /**
   * How a GPU is chosen among equally cheap candidates: `order` = the eligible list's order (default), `most_free` = the
   * one with the most VRAM left after the load (spreads an always-on service onto the emptiest card). Default: the
   * manifest's `placement_default`.
   */
  placement: z.enum(['order', 'most_free']).optional(),
  /** Unload an idle borrowed replica after this long; 0 = keep until the GPU is needed. */
  idle_ttl_s: z.number().min(0).optional(),
  /**
   * As a visitor on another model's home GPU: how long after its last use it keeps the card when the home model only
   * wants its minimum replica back. Default `pool.min_return_idle_s`; capped by `idle_ttl_s` when that is above 0.
   */
  return_idle_s: z.number().min(0).optional(),
  /**
   * Load one replica on a free home GPU after a server start, without waiting for a job (never evicts or drains; one
   * such load at a time). Only a one-GPU model with a home GPU and no idle TTL. Default false.
   */
  warm_start: z.boolean().optional(),
  /**
   * Use the CUDA MPS daemon of the replica's GPU when one runs there (`pool.mps_pipe_dirs`): the worker gets
   * `CUDA_MPS_PIPE_DIRECTORY`. Without a running daemon the worker starts as usual. One-GPU replicas only. Default false.
   */
  mps: z.boolean().optional(),
  /** Higher wins a tie and is evicted later. Default: 100 - 10 x the manifest's legacy priority. */
  priority: z.number().optional(),
  capacity: z.number().int().min(1).optional(),
  /**
   * Copies of the model one replica runs on its GPU, for a worker whose manifest declares `copies` (the voice worker:
   * English Chatterbox). The worker gets the count in its environment, and unless set here, `vram_mb` and `host_ram_mb`
   * grow with it by the manifest's figures per extra copy; `capacity` is raised to at least the number of copies. Default 1.
   */
  copies: z.number().int().min(1).max(8).optional(),
  /** Seconds allowed for `/load`. Default: the manifest's `startup_timeout_s`. */
  load_timeout_s: z.number().min(1).optional(),
  /** Keep the process with its weights in host RAM when the model leaves a GPU (only workers that support it). */
  park: z.boolean().optional(),
  spawn: z
    .object({
      /** Interpreter or program. Default `<python_env>/bin/python`. */
      cmd: z.string().optional(),
      /** Extra arguments after the worker's own. */
      args: z.array(z.string()).default([]),
      env: z.record(z.string(), z.string()).default({}),
      cwd: z.string().optional(),
    })
    .prefault({}),
  /** `/load` options (model-specific). */
  load_options: z.record(z.string(), z.unknown()).optional(),
  /** Per-op GPU constraints; replaces what the worker manifest declares for that op (`ops.<op>.gpu`). */
  ops: z.record(z.string(), z.object({ gpu: OpGpuSchema.optional() })).optional(),
  /**
   * Development only: send this object to the worker as the job spec instead of the real one (the request's
   * `prompt` is copied in, and a `_dev` object in the request is merged over it). Lets `workers/dev/fake_worker.py`
   * stand in for any model.
   */
  dev_spec: z.record(z.string(), z.unknown()).optional(),
});
export type PoolModelConfig = z.infer<typeof PoolModelConfigSchema>;

export const PoolConfigSchema = z.looseObject({
  /** Off = the scheduler places LLM replicas only and no generator worker is ever started. */
  enabled: z.boolean().default(true),
  /** GPU sizes. With `simulate` they ARE the machine; otherwise they fill in for a GPU `nvidia-smi` does not report. */
  gpus: z.array(z.object({ index: z.number().int().min(0), vram_mb: z.number().int().min(0), name: z.string().optional() })).default([]),
  /** Do not call `nvidia-smi`: take `gpus` as the inventory and assume nothing else uses them (development, tests). */
  simulate: z.boolean().default(false),
  nvidia_smi: z.string().default('nvidia-smi'),
  /** How often the scheduler re-evaluates when nothing else wakes it. */
  tick_ms: z.number().int().min(50).default(1000),
  /** How long a GPU reading is reused. */
  probe_ttl_ms: z.number().int().min(0).default(2000),
  min_residency_s: z.number().min(0).default(60),
  /** Rotation: longest a model keeps a GPU another model is waiting for. */
  max_service_s: z.number().min(1).default(300),
  host_ram_reserve_mb: z.number().int().min(0).default(4096),
  /** An extra LLM replica goes back after this long idle with an empty queue. */
  scale_in_idle_s: z.number().min(1).default(120),
  /** A queue must stay deeper than the free slots this long before a replica is added. */
  scale_out_wait_s: z.number().min(0).default(3),
  /**
   * A model's minimum replica on its home GPU (the LLM on GPU 0) yields the card to a waiting model that has no
   * other GPU once it has been idle this long; busy, it yields by rotation after `max_service_s`.
   */
  min_yield_idle_s: z.number().min(0).default(20),
  /**
   * A model visiting another model's home GPU keeps the card this long after its last use when the home model only
   * wants its minimum replica back; a request for the home model still takes the card back at once. 0 = at once.
   */
  min_return_idle_s: z.number().min(0).default(300),
  /** Warm starts (`models.<id>.warm_start`) begin this long after the scheduler's first decision. */
  warm_start_delay_s: z.number().min(0).default(60),
  /**
   * Idle TTL that follows use: a replica past its `idle_ttl_s` (or `scale_in_idle_s`) stays loaded while no other model
   * wants one of its GPUs and host RAM is above `idle_follow_ram_floor_mb` beyond the reserve. Default false.
   */
  idle_ttl_follows_use: z.boolean().default(false),
  /** With `idle_ttl_follows_use`: idle replicas past their TTL are unloaded when admissible host RAM is below `host_ram_reserve_mb` + this. */
  idle_follow_ram_floor_mb: z.number().int().min(0).default(16384),
  /**
   * GPU index -> pipe directory of a CUDA MPS control daemon the owner runs for that card (absolute path). Used only by
   * models with `mps: true`. Moon-Pie never starts or stops a daemon. Default {} (no MPS).
   */
  mps_pipe_dirs: z.record(z.string().regex(/^\d+$/), z.string()).default({}),
  /** After an unload, wait this long for the VRAM to really be free before loading (legacy WAIT_FREE_S). */
  wait_free_s: z.number().min(0).default(180),
  /** Free VRAM may be this much below the model's need and still count (allocator slack). */
  vram_slack_mb: z.number().int().min(0).default(256),
  load_retry: z
    .object({
      /** Consecutive failed loads before the model is marked unhealthy. */
      max_failures: z.number().int().min(1).default(3),
      /** First retry delay; doubles each time. */
      backoff_s: z.number().min(0).default(30),
      /** The GPU is avoided for this model this long after a failed load (legacy AVOID_GPU_S). */
      avoid_gpu_s: z.number().min(0).default(600),
      /** An unhealthy model is tried again after this long (0 = only when an admin asks). */
      unhealthy_retry_s: z.number().min(0).default(1800),
    })
    .prefault({}),
  /** A parked process (weights in RAM, no VRAM) is ended after this long. */
  park_ttl_s: z.number().min(0).default(1800),
  /** First loopback port for workers; 100 ports are used. */
  worker_port_base: z.number().int().min(1024).max(65000).default(9300),
  /** Where `workers/<id>/manifest.json` live. Default: the `workers` directory of this checkout. */
  workers_dir: z.string().optional(),
  /**
   * Roots the worker manifests name as `${MOONPIE_RUNTIME}`, `${MOONPIE_HF_HOME}`, ... (src/pool/worker-paths.ts).
   * Unset roots come from the environment, `<workers_dir>/paths.local.json`, then defaults under MOONPIE_HOME.
   */
  paths: z.record(z.string().regex(/^[A-Z][A-Z0-9_]*$/), z.string().min(1)).default({}),
  /** VRAM held by processes Moon-Pie never starts or stops. */
  externals: z.array(z.object({ id: z.string().min(1), gpu: z.number().int().min(0), vram_mb: z.number().int().min(0), note: z.string().optional() })).default([]),
  /** Generator models, by worker id (`image`, `image-zimage`, `image-upscale`, `cutout`, `3d`, `3d-post`, `sound`, `sound-sa3`, `sound-post`, `video`, `avatar`, `voice`). */
  models: z.record(z.string(), PoolModelConfigSchema).default({}),
  /** Per-LLM-model scheduling extras (the model itself is in `models.llm`). */
  llm: z.record(z.string(), z.object({ eligible: z.array(z.number().int().min(0)).optional(), priority: z.number().optional() })).default({}),
  /** GPUs an admin drained (`POST /api/pool/gpus/{n}/drain`); kept across restarts. */
  drained: z.array(z.number().int().min(0)).default([]),
  /** Models an admin asked to keep loaded (`POST /api/pool/models/{id}/load`). */
  pinned: z.array(z.string()).default([]),
  /**
   * What the scan in `state/hardware.json` may switch off (docs/GPU-SUPPORT.md): a model no card here can run is not
   * registered, and comes back by itself once a card that runs it is found (Settings → Hardware → Re-scan).
   */
  hardware: z
    .object({
      /** Off: every model is registered on every card, as before the scan existed. */
      auto_disable: z.boolean().default(true).describe('Switch off models no card in `state/hardware.json` can run (docs/GPU-SUPPORT.md). Off: every model on every card.'),
      /** Models registered anyway on every card ("Enable anyway"), for a card the support rules do not know. */
      force_enabled: z.array(z.string()).default([]).describe('Models registered on every card whatever the scan says ("Enable anyway" in Settings → Hardware).'),
    })
    .prefault({}),
});
export type PoolConfig = z.infer<typeof PoolConfigSchema>;

export function parsePoolConfig(raw: unknown): PoolConfig {
  return PoolConfigSchema.parse(raw ?? {});
}

/** The worker manifest fields the scheduler reads (workers/PROTOCOL.md section 9). */
export interface WorkerManifest {
  id: string;
  kind: string;
  /**
   * The worker can make several variations of op `op` in one call (spec `batch_seeds`: the extra seeds; their files
   * under `batch/<n>/`), at most `max` in all. Used only with `generators.batch_variations` (generators/batch.ts).
   */
  batch?: { op: string; max: number };
  title?: string;
  model_id?: string;
  version?: string;
  python_env?: string;
  entry: string;
  /** Which cards the worker runs on (packages/shared/src/gpu-support.ts `GpuSupportSchema`). Absent: CUDA 7.0+. */
  gpu_support?: unknown;
  spawn?: { cwd?: string | null; env?: Record<string, string>; args?: string[] };
  vram_mb?: number;
  vram_mb_by_gpu?: Record<string, number>;
  host_ram_mb?: number;
  gpus_per_replica?: number;
  gpus_per_replica_min?: number;
  /** 4 = the worker can also run on a group of four GPUs (`pool.models.<id>.quads`). */
  gpus_per_replica_max?: number;
  home_gpu_default?: number | null;
  eligible_gpus_default?: number[];
  idle_ttl_s?: number | null;
  /** Default `min_replicas` (an always-on service ships 1). */
  min_replicas_default?: number;
  /** Default `placement`. */
  placement_default?: 'order' | 'most_free';
  priority?: number;
  capacity?: number;
  /**
   * Jobs the pool hands one replica at once, when lower than `capacity` (the worker's own limit). A worker that
   * accepts a second job only to run it after the first (a per-kind lock) sets 1 here, so a backlog shows as a queue
   * and the pool scales out instead of letting the job wait inside the busy replica. Default `capacity`.
   */
  pool_capacity?: number;
  cpu_capacity?: number;
  /**
   * A worker that can run several copies of its model in one replica (`pool.models.<id>.copies`): the environment
   * variable that tells it how many, the most it accepts, and what each copy past the first adds.
   */
  copies?: { env: string; max: number; vram_mb_each: number; host_ram_mb_each?: number; note?: string };
  max_replicas?: number | null;
  startup_timeout_s?: number;
  shutdown_grace_s?: number;
  supports_park?: boolean;
  unload_exits?: boolean;
  companions?: { worker: string; same_gpu?: boolean; required?: boolean }[];
  default_op?: string;
  /** Legacy notes of the 3D worker; `gpu3_pbr_budget` is read as `ops.bake.gpu.rules = [{ over, exclude_gpus: [3] }]` when the op declares no `gpu`. */
  scheduler_rules?: { gpu3_pbr_budget?: number } & Record<string, unknown>;
  ops?: Record<string, { description?: string; requires_model?: boolean; gpu?: unknown; job_schema?: Record<string, unknown>; outputs?: { name: string; kind?: string; mime?: string; optional?: boolean }[] }>;
  job_schema?: Record<string, unknown>;
  outputs?: { name: string; kind?: string; mime?: string; optional?: boolean }[];
}
