import { z } from 'zod';

/**
 * Model memory and preloading (docs/OPERATIONS.md, "Model memory and preloading"): keep model weights in RAM so a
 * model swap or load reads memory instead of disk. Config section `preload`, routes `/api/preload/*`.
 *
 *   off   load from disk when needed.
 *   warm  keep the files in the Linux page cache: read once (sequential, throttled, one disk at a time), re-read
 *         evicted pages periodically, only while free RAM stays above the floor. Reserves nothing; the kernel can
 *         take the memory back whenever a process needs it.
 *   pin   a copy in a Moon-Pie tmpfs directory that the model loads from instead of the disk file (llama-server
 *         models: GGUF, mmproj, draft). Guaranteed resident; counted against the RAM budget; released lowest
 *         priority first when the pool needs the RAM.
 */
export const PRELOAD_MODES = ['off', 'warm', 'pin'] as const;
export type PreloadMode = (typeof PRELOAD_MODES)[number];
/** A model's configured mode: one of the modes, or `default` (follow `preload.default_mode`). */
export type PreloadModeSetting = PreloadMode | 'default';

export const PreloadModelConfigSchema = z.object({
  mode: z.enum(['default', ...PRELOAD_MODES]).default('default').describe('`off`, `warm`, `pin`, or `default` (use `preload.default_mode`).'),
  /**
   * Files to preload instead of the ones derived from the model (LLM: gguf, mmproj, draft; generator: the weight files
   * its worker manifest lists). Directories are walked for weight files.
   */
  paths: z.array(z.string().min(1)).optional().describe('Files (or directories, walked for weight files) to preload instead of the ones derived from the model.'),
});
export type PreloadModelConfig = z.infer<typeof PreloadModelConfigSchema>;

export const PreloadConfigSchema = z.object({
  /** Master switch. Off: nothing is warmed or pinned, and pinned copies are removed. */
  enabled: z.boolean().default(true).describe('Master switch. Off: nothing is warmed or pinned, and pinned copies are removed.'),
  /** Mode of every model that does not set its own. */
  default_mode: z.enum(PRELOAD_MODES).default('off').describe('Mode of every model whose own mode is `default`.'),
  /** Per-model mode (key: LLM model id or generator model id). */
  models: z.record(z.string(), PreloadModelConfigSchema).default({}).describe('Per-model settings, by LLM or generator model id.'),
  /** The owner's priority order, most important first. Models not listed follow: default LLM, other LLMs, generators, by recent use. */
  order: z.array(z.string()).default([]).describe('Priority order, most important first. Unlisted models follow: the default LLM, other LLMs by recent use, then generators by recent use. The planner fills RAM in this order; pinned copies are released in the reverse order.'),
  /** Preload in the background after the server started. */
  on_start: z.boolean().default(true).describe('Warm and pin in the background after the server started.'),
  /** Seconds after start before the first pass (the server is serving by then). */
  start_delay_s: z.number().int().min(0).default(60).describe('Seconds after start before the first preload pass.'),
  /**
   * After a model that runs from RAM (host RAM need of a quarter of all RAM or more: DeepSeek V4.1) unloads, automatic
   * warm passes wait this long, so its pages stay for a quick return instead of being replaced by the other models'
   * files. Ends early when the pool holds a model back for host RAM. 0 = resume at once.
   */
  resume_after_heavy_s: z
    .number()
    .int()
    .min(0)
    .default(0)
    .describe('After a model that runs from RAM (a quarter of all RAM or more, such as DeepSeek V4.1) unloads, automatic warm passes wait this long so its pages stay in RAM for a quick return. Ends early when the pool holds a model back for host RAM. 0 = warm the other models again at once.'),
  /** Seconds between checks of warm models; pages the kernel dropped are read again. */
  rewarm_interval_s: z.number().int().min(30).default(600).describe('Seconds between checks of warm models; evicted pages are read again.'),
  /** A file whose cached share drops below this is re-warmed. */
  rewarm_below_pct: z.number().min(1).max(100).default(95).describe('A warm file whose cached share drops below this percentage is read again.'),
  floor: z
    .object({
      /** MemAvailable never goes below this because of preloading. */
      min_free_mb: z.number().int().min(0).default(24576).describe('Free RAM (MemAvailable, MiB) preloading never goes below.'),
      /** The same, as a share of total RAM; the larger of the two applies. */
      min_free_pct: z.number().min(0).max(90).default(10).describe('The same floor as a percentage of total RAM; the larger of the two applies.'),
    })
    .prefault({})
    .describe('Free RAM preloading always leaves. Warming stops at it; pinned copies are released to get back above it.'),
  /** RAM kept for model processes that may still start (a video worker needs about 62 GB). Null = automatic. */
  process_headroom_mb: z.number().int().min(0).nullable().default(null).describe('RAM the budget keeps for model processes that may still start. Null: the largest host-RAM need (host_ram_mb + cache_ram_mb) of a model that is not running.'),
  pin: z
    .object({
      /** tmpfs directory of the copies (created 0700). Must be on tmpfs or ramfs. */
      dir: z.string().default('/dev/shm/moonpie-preload').describe('Directory of the pinned copies; must be on tmpfs. Created with mode 0700.'),
      /** Most RAM pinned copies may use in all (MiB). 0 = only the budget and the tmpfs size limit. */
      max_mb: z.number().int().min(0).default(0).describe('Most RAM all pinned copies may use (MiB). 0 = limited only by the RAM budget and the tmpfs size.'),
      /** When the pool cannot start a model for lack of host RAM, or RAM falls below the floor: release pinned copies. */
      when_tight: z.enum(['release_lowest', 'keep']).default('release_lowest').describe('`release_lowest`: when the pool cannot start a model for lack of host RAM, or free RAM falls below the floor, pinned copies are released lowest priority first (never one a loading model is reading). `keep`: never release automatically.'),
      /** Re-hash every copy at start (reads RAM only) instead of checking size and modification time. */
      verify_sha_on_start: z.boolean().default(false).describe('Re-hash each pinned copy at start and compare with the hash taken while copying. Off: size and modification time are compared.'),
    })
    .prefault({}),
  throttle: z
    .object({
      /** Read rate cap per stream, MB/s. */
      mb_per_s: z.number().min(1).default(400).describe('Read rate cap per stream in MB/s.'),
      /** Rate caps for paths under a mount point (longest prefix wins), MB/s. */
      device_mb_per_s: z.record(z.string(), z.number().min(1)).default({}).describe('Rate caps by mount point or path prefix (longest prefix wins), MB/s.'),
      /** Streams at once, never two on one physical disk. 1 = strictly one file at a time. */
      max_streams: z.number().int().min(1).max(8).default(1).describe('Read streams at once (never two on one physical disk). 1 = one file at a time.'),
      /** Path prefixes that are never read while any other stream runs (a RAID controller that resets under parallel I/O). */
      exclusive_paths: z.array(z.string()).default([]).describe('Path prefixes never read while any other preload stream runs, whatever `max_streams` says.'),
      /** Chunk size of one read, MiB. */
      chunk_mb: z.number().int().min(1).max(256).default(16).describe('Size of one read in MiB.'),
      /** Pause between two files, ms. */
      pause_ms: z.number().int().min(0).default(250).describe('Pause between two files in ms.'),
    })
    .prefault({}),
  psi: z
    .object({
      enabled: z.boolean().default(true).describe('Watch `/proc/pressure/memory` and stop warming under memory pressure.'),
      /** Warming pauses while `some avg10` is above this (percent of time stalled on memory). */
      max_some_avg10: z.number().min(0).max(100).default(5).describe('Warming pauses while memory PSI `some avg10` is above this percentage.'),
    })
    .prefault({}),
  /** Measured load-time estimates: GB/s a load reaches with the files in RAM. */
  ram_read_mb_per_s: z.number().min(1).default(1300).describe('Load speed with the files in RAM, for the load-time estimate (MB/s; 19 GB in 15 s measured).'),
});
export type PreloadConfig = z.infer<typeof PreloadConfigSchema>;

export type PreloadState = 'idle' | 'queued' | 'warming' | 'pinning' | 'done' | 'paused' | 'error' | 'cancelled';

export interface PreloadFile {
  path: string;
  size_bytes: number;
  /** Bytes in the page cache (warm) or null when it cannot be measured. */
  cached_bytes: number | null;
  /** Physical disk (`sda`) and mount point. */
  device: string | null;
  mount: string | null;
  rotational: boolean | null;
  /** The RAM copy the model loads from, when pinned and current. */
  pinned_path: string | null;
  missing?: boolean;
}

export interface PreloadProgress {
  done_bytes: number;
  total_bytes: number;
  file: string | null;
  mb_per_s: number;
  eta_s: number | null;
  started_at: number;
}

export interface PreloadModelStatus {
  id: string;
  label: string;
  /** `llm` or the generator kind. */
  kind: string;
  /** What the model's setting says (`default` = follows `default_mode`). */
  setting: PreloadModeSetting;
  /** The mode in force. */
  mode: PreloadMode;
  /** Pin needs the model to load from the copy: llama-server models only. */
  pin_supported: boolean;
  /** 1 = most important. */
  rank: number;
  size_bytes: number;
  cached_bytes: number | null;
  cached_pct: number | null;
  pinned: boolean;
  pinned_bytes: number;
  state: PreloadState;
  progress: PreloadProgress | null;
  last_warmed_at: number | null;
  last_error: string | null;
  /** Main disk the files are on. */
  disk: { device: string | null; mount: string | null; rotational: boolean | null };
  /** Load time estimate in seconds: from disk, and with the files in RAM. */
  est_load_s: { cold: number | null; warm: number | null };
  /** A replica of the model is loading now (its pinned copy is not released meanwhile). */
  loading: boolean;
  /** A replica is running. */
  running: boolean;
  last_used_at: number | null;
  files: PreloadFile[];
}

/** Where the host RAM goes, MiB. `total = used_processes + kv_cache + pinned + model_cache + other_cache + other_used + free`. */
export interface PreloadRam {
  total_mb: number;
  available_mb: number;
  free_mb: number;
  /** Model processes (llama-server and workers): anonymous memory. */
  processes_mb: number;
  /** Host-RAM prompt caches the live LLM replicas may use (`cache_ram_mb`), the part not in `processes_mb` yet. */
  kv_cache_mb: number;
  /** Pinned copies (tmpfs). */
  pinned_mb: number;
  /** Page cache holding model files. */
  model_cache_mb: number;
  /** Other page cache and buffers. */
  other_cache_mb: number;
  /** Everything else (the OS, other programs). */
  other_used_mb: number;
  /** The floor preloading always leaves free. */
  floor_mb: number;
  /** `pool.host_ram_reserve_mb`. */
  reserve_mb: number;
  /** Kept for model processes that may still start. */
  headroom_mb: number;
  /** What more could be pinned now. */
  pinnable_mb: number;
  /** Free space left in the pin directory's tmpfs. */
  tmpfs_free_mb: number | null;
}

export interface PreloadLoadTime {
  time: number;
  model: string;
  seconds: number;
  /** Share of the model's files in RAM when the load began. */
  cached_pct: number | null;
  source: 'pinned' | 'warm' | 'partial' | 'cold' | 'unknown';
  ok: boolean;
}

export interface PreloadStatus {
  enabled: boolean;
  default_mode: PreloadMode;
  time: number;
  ram: PreloadRam;
  psi: { some_avg10: number; full_avg10: number } | null;
  /** Why warming waits right now (floor, pressure), or null. */
  paused_reason: string | null;
  pin_dir: string;
  pin_dir_ok: boolean;
  pin_dir_problem: string | null;
  models: PreloadModelStatus[];
  load_times: PreloadLoadTime[];
  /** Recent automatic actions: released copies, back-offs, stale copies removed. */
  events: { time: number; message: string }[];
}

export interface PreloadPlanEntry {
  id: string;
  label: string;
  kind: string;
  rank: number;
  size_mb: number;
  current: PreloadMode;
  proposed: PreloadMode;
  reason: string;
}

export interface PreloadPlan {
  entries: PreloadPlanEntry[];
  /** RAM after the plan, MiB. */
  totals: { pinned_mb: number; warm_mb: number; pin_budget_mb: number; warm_budget_mb: number; total_mb: number; floor_mb: number; headroom_mb: number; used_mb: number };
}

/** `POST /api/preload/apply` body. */
export interface PreloadApplyRequest {
  /** Per-model modes to write (`default` clears the model's own setting). */
  modes: Record<string, PreloadModeSetting>;
  default_mode?: PreloadMode;
  /** Start the work now (default true). */
  run?: boolean;
}
