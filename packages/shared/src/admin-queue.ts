/**
 * The admin job queue (`/api/admin/queue`, docs/ADMIN-QUEUE.md): every generator job the server holds right now,
 * across all users, with the owner's actions on it (cancel, move to the front, change priority class).
 */
import { z } from 'zod';
import { PriorityClassSchema } from './auth.js';

export const ADMIN_QUEUE_ROUTES = {
  /** GET: the snapshot. */
  queue: '/api/admin/queue',
  /** GET (SSE): `snapshot` events whenever the queue changes, and at least every few seconds. */
  events: '/api/admin/queue/events',
  /** POST `{ ids }`: cancel many jobs at once. */
  cancelMany: '/api/admin/queue/cancel',
  /** POST: cancel one job (queued or running). */
  cancel: '/api/admin/queue/:id/cancel',
  /** POST: first in line in its model's queue. */
  top: '/api/admin/queue/:id/top',
  /** POST `{ class }`: move to another priority class. */
  priority: '/api/admin/queue/:id/priority',
  /**
   * POST `{ model?, account?, key?, user?, undo_s? }`: cancel every job still waiting for that model and/or owner,
   * after an Undo window (`undo_s`, default 10). The jobs stay in line meanwhile.
   */
  cancelWaiting: '/api/admin/queue/cancel-waiting',
  /** POST: take back a `cancelWaiting` before its window ends. */
  cancelWaitingUndo: '/api/admin/queue/cancel-waiting/:batch/undo',
} as const;

/** The Undo window of "cancel all waiting" when the request names none, and the longest allowed (seconds). */
export const ADMIN_QUEUE_UNDO_S = 10;
export const ADMIN_QUEUE_UNDO_MAX_S = 60;

/** Most ids one bulk cancel takes. */
export const ADMIN_QUEUE_BULK_MAX = 200;

const JobKindSchema = z.enum(['image', 'cutout', '3d', 'sound', 'music', 'video', 'avatar', 'voice', 'train', 'render']);
const ActiveStateSchema = z.enum(['queued', 'loading', 'running']);

export const AdminQueueOwnerSchema = z.object({
  kind: z.enum(['key', 'user', 'system']),
  /** Key or user id; null for jobs the server started itself. */
  id: z.string().nullable(),
  /** Key name or username, when it still exists. */
  name: z.string().nullable(),
  /** The user account behind it (the user, or the person whose key it is); null for none. */
  account: z.object({ id: z.string(), name: z.string().nullable(), rank: z.number() }).nullable().optional(),
});
export type AdminQueueOwner = z.infer<typeof AdminQueueOwnerSchema>;

export const AdminQueueJobSchema = z.object({
  id: z.string(),
  kind: JobKindSchema,
  model: z.string(),
  op: z.string(),
  state: ActiveStateSchema,
  class: PriorityClassSchema,
  /** 1-based place in its model's queue while it waits for a slot; null otherwise. */
  position: z.number().nullable(),
  /** It waits in a model queue now, so it can be moved. */
  movable: z.boolean(),
  /** A cancel was asked for and the worker has not stopped yet. */
  cancelling: z.boolean(),
  progress: z.number(),
  message: z.string().nullable(),
  owner: AdminQueueOwnerSchema,
  /** The job's library name, or the first words of its prompt; null for incognito jobs (their content stays private). */
  label: z.string().nullable(),
  gpu: z.number().nullable(),
  replica: z.string().nullable(),
  created_at: z.number(),
  started_at: z.number().nullable(),
  /** Seconds since it was submitted. */
  age_s: z.number(),
  /** Why it is still waiting, from the GPU scheduler; null when it is not waiting. */
  waiting_reason: z.string().nullable(),
  /** A derived helper job (thumbnail, export, bake), not something a person asked for directly. */
  hidden: z.boolean(),
  incognito: z.boolean(),
  /** A "cancel all waiting" will cancel it at this time (unix seconds) unless undone. Absent on older servers. */
  cancel_at: z.number().nullable().optional(),
});
export type AdminQueueJob = z.infer<typeof AdminQueueJobSchema>;

export const AdminQueueModelSchema = z.object({
  model: z.string(),
  waiting: z.number(),
  running: z.number(),
  capacity: z.number(),
  free_slots: z.number(),
  oldest_wait_s: z.number(),
});
export type AdminQueueModel = z.infer<typeof AdminQueueModelSchema>;

export const AdminQueueSnapshotSchema = z.object({
  /** Running first, then waiting jobs in service order per model, then the rest by age. */
  jobs: z.array(AdminQueueJobSchema),
  models: z.array(AdminQueueModelSchema),
  totals: z.object({ queued: z.number(), loading: z.number(), running: z.number() }),
  /**
   * Who is waiting: generator jobs and LLM requests per user account, in serving order (rank, then name). `account`
   * null gathers keys no account stands behind and work the server started itself.
   */
  accounts: z
    .array(z.object({ account: z.string().nullable(), name: z.string().nullable(), priority: PriorityClassSchema.nullable(), rank: z.number(), waiting: z.number(), running: z.number() }))
    .optional(),
  generated_at: z.number(),
  /** `owner=me|all` (docs/API.md): whose jobs `jobs` and `totals` cover. Absent on servers before the filter. */
  owner: z.enum(['me', 'all']).optional(),
  can_see_all: z.boolean().optional(),
});
export type AdminQueueSnapshot = z.infer<typeof AdminQueueSnapshotSchema>;

export const AdminQueuePriorityBodySchema = z.strictObject({ class: PriorityClassSchema });
export const AdminQueueCancelManyBodySchema = z.strictObject({ ids: z.array(z.string().min(1).max(80)).min(1).max(ADMIN_QUEUE_BULK_MAX) });

/** Answer of the move actions. */
export const AdminQueueMoveResultSchema = z.object({ ok: z.literal(true), id: z.string(), class: PriorityClassSchema, position: z.number() });
export type AdminQueueMoveResult = z.infer<typeof AdminQueueMoveResultSchema>;

/** Answer of the cancel actions: each id with its state after the cancel, or why it could not be cancelled. */
export const AdminQueueCancelResultSchema = z.object({
  results: z.array(z.object({ id: z.string(), ok: z.boolean(), state: z.string().nullable(), error: z.string().nullable() })),
});
export type AdminQueueCancelResult = z.infer<typeof AdminQueueCancelResultSchema>;

/** Body of `cancelWaiting`: at least one of `model`, `account` (a user account and its keys), `key` or `user`. */
export const AdminQueueCancelWaitingBodySchema = z
  .strictObject({
    model: z.string().min(1).max(200).optional(),
    account: z.string().min(1).max(80).optional(),
    key: z.string().min(1).max(80).optional(),
    user: z.string().min(1).max(80).optional(),
    undo_s: z.number().int().min(0).max(ADMIN_QUEUE_UNDO_MAX_S).optional(),
  })
  .refine((body) => body.model !== undefined || body.account !== undefined || body.key !== undefined || body.user !== undefined, { message: 'name a model, an account, a key or a user' });
export type AdminQueueCancelWaitingBody = z.infer<typeof AdminQueueCancelWaitingBodySchema>;

/** Answer of `cancelWaiting`: the jobs it will cancel at `cancel_at` unless `cancelWaitingUndo` comes first. */
export const AdminQueueCancelWaitingSchema = z.object({
  batch: z.string(),
  ids: z.array(z.string()),
  cancel_at: z.number(),
  undo_s: z.number(),
});
export type AdminQueueCancelWaiting = z.infer<typeof AdminQueueCancelWaitingSchema>;

/** Answer of `cancelWaitingUndo`. */
export const AdminQueueCancelWaitingUndoSchema = z.object({ batch: z.string(), undone: z.literal(true), ids: z.array(z.string()) });
export type AdminQueueCancelWaitingUndo = z.infer<typeof AdminQueueCancelWaitingUndoSchema>;
