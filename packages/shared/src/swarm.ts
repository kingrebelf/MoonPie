/**
 * Swarm mode: the capacity endpoint (`GET /api/llm/capacity`) and the swarm state the pool shows
 * (`PoolSnapshot.swarms`). docs/SWARM.md has the whole picture.
 */

/** Request header naming the swarm a generation belongs to (any short id the client chooses). */
export const HEADER_SWARM = 'x-moonpie-swarm';
/** Request header: how many sessions the client intends to run at once in that swarm. */
export const HEADER_SWARM_SIZE = 'x-moonpie-swarm-size';

/** One GPU as far as a model's scale-out is concerned. */
export interface CapacityGpu {
  index: number;
  /**
   * `resident`: a replica of this model is there; `free`: a replica could be started now (free VRAM or only idle
   * residents to evict); `busy`: other work holds it (it may free up later); `not_allowed`: not eligible for this
   * model or not allowed for swarms; `draining`: an admin drained it; `too_small`: it can never hold the model.
   */
  status: 'resident' | 'free' | 'busy' | 'not_allowed' | 'draining' | 'too_small';
  reason?: string;
}

/** `GET /api/llm/capacity`, per model. */
export interface ModelCapacity {
  id: string;
  /** `lora`: an adapter entry; its replicas, slots and queue are its base model's. */
  type: 'llama-server' | 'external' | 'lora';
  /** Replicas ready or starting. */
  replicas: number;
  replicas_starting: number;
  /** Parallel sessions per replica (`parallel`, or `slots` of an external model). */
  slots_per_replica: number;
  slots_total: number;
  slots_busy: number;
  slots_free: number;
  /** Requests waiting in this model's queue. */
  queued: number;
  /** Replicas the pool could add right now (free GPUs or idle residents), and at most (also counting busy GPUs). */
  can_add_now: number;
  can_add_max: number;
  max_replicas: number;
  /** Sessions that can run in parallel now / once every replica that could be added is up. */
  parallel_now: number;
  parallel_max: number;
  /** Context tokens one slot is guaranteed; the most one request may use (unified KV lends idle slots' space). */
  ctx_per_slot: number;
  max_request_ctx: number;
  kv_cache_type: string;
  kv_unified: boolean;
  /** Host-RAM prompt cache per replica (MiB; 0 = off). */
  cache_ram_mb: number;
  gpus: CapacityGpu[];
}

export interface LlmCapacity {
  time: number;
  default_model: string | null;
  /** Owner limits that apply to the caller. */
  swarm: {
    enabled: boolean;
    /** Most sessions one key may announce for its swarms (`X-MoonPie-Swarm-Size` is capped to this). */
    max_sessions: number;
    /** GPUs swarms may scale onto (null = every eligible GPU). */
    gpus: number[] | null;
  };
  models: ModelCapacity[];
}

/** One active swarm (`PoolSnapshot.swarms`, `GET /api/llm/swarms`). */
export interface SwarmStatus {
  /** `<subject>:<client swarm id>`. */
  id: string;
  swarm: string;
  model: string;
  key_id: string | null;
  user_id: string | null;
  /** Sessions announced (capped). */
  size: number;
  requested_size: number;
  /** Generations queued or running right now. */
  active: number;
  running: number;
  requests: number;
  prompt_tokens: number;
  output_tokens: number;
  /** Output tokens per second over the last minute. */
  tokens_per_s: number;
  /** Replicas of the model wanted for this swarm. */
  replicas_wanted: number;
  gpus: number[];
  started_at: number;
  last_seen: number;
}
