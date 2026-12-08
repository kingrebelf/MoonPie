import { z } from 'zod';
import { PriorityClassSchema } from './auth.js';

export const REPLICA_STATES = ['starting', 'ready', 'draining', 'stopping', 'stopped', 'failed'] as const;
export const ReplicaStateSchema = z.enum(REPLICA_STATES);
export type ReplicaState = z.infer<typeof ReplicaStateSchema>;

/** One running copy of an LLM model: a llama-server child or an external upstream. */
export const ReplicaSnapshotSchema = z.object({
  id: z.string(),
  model: z.string(),
  type: z.enum(['llama-server', 'external']),
  /** GPU index, or null for CPU-only and external replicas. */
  gpu: z.number().nullable(),
  /** Every GPU of the replica (more than one for a `split_gpus` model; empty for CPU-only and external replicas). */
  gpus: z.array(z.number()).optional(),
  state: ReplicaStateSchema,
  /** Parallel slots. */
  capacity: z.number(),
  /** Slots bound to a request right now. */
  busy: z.number(),
  healthy: z.boolean(),
  pid: z.number().nullable(),
  port: z.number().nullable(),
  started_at: z.number().nullable(),
  /** Seconds from spawn to the first healthy check. */
  load_s: z.number().nullable(),
  last_used_at: z.number().nullable(),
  restarts: z.number(),
  last_error: z.string().nullable(),
  /** LoRA adapter files the replica loaded (`--lora`, in id order); absent or empty when none. */
  loras: z.array(z.string()).optional(),
  /** Split mode (docs/OFFLOAD.md): where this load put the experts. Absent when the model loads the usual way. */
  offload: z
    .object({
      all_on_gpu: z.boolean(),
      cpu_moe_layers: z.number(),
      moe_layers: z.number(),
      expert_cache_mb: z.number(),
      placement: z.enum(['ram', 'disk']),
      lazy_tables: z.boolean(),
      vram_mb: z.number(),
      off_gpu_mb: z.number(),
      host_ram_mb: z.number(),
      notes: z.array(z.string()),
      warnings: z.array(z.string()),
    })
    .optional(),
});
export type ReplicaSnapshot = z.infer<typeof ReplicaSnapshotSchema>;

export const QueueEntrySnapshotSchema = z.object({
  request_id: z.string(),
  key_id: z.string(),
  class: PriorityClassSchema,
  /** Class after aging. */
  effective_class: PriorityClassSchema,
  position: z.number(),
  waited_s: z.number(),
  route: z.string(),
  /** The user account the request counts against (its own session, or the person behind its key); null for none. */
  account_id: z.string().nullable().optional(),
  /** Order inside its class, 0 first (the account's rank; 0 for a key no account stands behind). */
  rank: z.number().optional(),
});
export type QueueEntrySnapshot = z.infer<typeof QueueEntrySnapshotSchema>;

const classCounts = z.object({ interactive: z.number(), standard: z.number(), batch: z.number() });

export const QueueSnapshotSchema = z.object({
  model: z.string(),
  waiting: z.number(),
  running: z.number(),
  waiting_by_class: classCounts,
  capacity: z.number(),
  free_slots: z.number(),
  oldest_wait_s: z.number(),
  entries: z.array(QueueEntrySnapshotSchema),
});
export type QueueSnapshot = z.infer<typeof QueueSnapshotSchema>;

/** Demand signal the queue emits for the scheduler whenever a model's queue changes. */
export interface DemandSignal {
  model: string;
  /** Requests waiting for a slot. */
  waiting: number;
  waiting_by_class: { interactive: number; standard: number; batch: number };
  running: number;
  /** Ready slots not bound to a request. */
  free_slots: number;
  /** Seconds the oldest waiter has waited. */
  oldest_wait_s: number;
  /** Highest class among the waiters, after aging; null when nothing waits. */
  top_class: z.infer<typeof PriorityClassSchema> | null;
  /**
   * The most urgent waiter as one number: its class rank (0 interactive .. 2 batch) plus its account rank / 20
   * (0 .. 0.45), so the owner's interactive work (0) outranks another user's (0.25) for the GPU scheduler. Null when
   * nothing waits.
   */
  top_rank?: number | null;
}

/** A class and an account rank as one number for the GPU scheduler (see `DemandSignal.top_rank`). */
export function queueRank(cls: z.infer<typeof PriorityClassSchema>, rank: number): number {
  return ['interactive', 'standard', 'batch'].indexOf(cls) + Math.min(Math.max(rank, 0), 9) / 20;
}

export const LlmStatusSchema = z.object({
  replicas: z.array(ReplicaSnapshotSchema),
  queues: z.array(QueueSnapshotSchema),
});
export type LlmStatus = z.infer<typeof LlmStatusSchema>;
