import { z } from 'zod';
import { PriorityClassSchema } from './auth.js';

/** One finished (or failed, or cancelled) request, as stored in `requests` (ARCHITECTURE section 7). */
export const RequestRecordSchema = z.object({
  id: z.string(),
  time: z.number(),
  key_id: z.string().nullable(),
  user_id: z.string().nullable(),
  model: z.string().nullable(),
  route: z.string(),
  kind: z.string(),
  class: PriorityClassSchema.nullable(),
  status: z.number(),
  stream: z.boolean(),
  queue_wait_ms: z.number(),
  ttft_ms: z.number().nullable(),
  duration_ms: z.number(),
  /** Prompt tokens evaluated for this request. */
  prompt_tokens: z.number(),
  /** Prompt tokens served from the slot's cache. */
  cached_tokens: z.number(),
  output_tokens: z.number(),
  tokens_per_s: z.number().nullable(),
  finish_reason: z.string().nullable(),
  error: z.string().nullable(),
  replica: z.string().nullable(),
  batch_id: z.string().nullable(),
  client_ip: z.string().nullable(),
  /** Present only when `settings.logging.store_bodies` is on. */
  request_body: z.string().nullable().optional(),
  response_body: z.string().nullable().optional(),
  /** An incognito request (docs/INCOGNITO.md): kept for accounting only, never with bodies or a client address. */
  incognito: z.boolean().optional(),
});
export type RequestRecord = z.infer<typeof RequestRecordSchema>;

export const USAGE_RANGES = ['1h', '24h', '7d', '30d'] as const;
export const UsageRangeSchema = z.enum(USAGE_RANGES);
export type UsageRange = z.infer<typeof UsageRangeSchema>;

export const UsageBucketSchema = z.object({
  time: z.number(),
  requests: z.number(),
  failed_requests: z.number(),
  prompt_tokens: z.number(),
  cached_tokens: z.number(),
  output_tokens: z.number(),
  jobs: z.number(),
});
export type UsageBucket = z.infer<typeof UsageBucketSchema>;

/** `GET /api/keys/{id}/usage?range=`. */
export const KeyUsageSchema = z.object({
  key_id: z.string(),
  range: UsageRangeSchema,
  since: z.number(),
  until: z.number(),
  bucket_seconds: z.number(),
  totals: UsageBucketSchema.omit({ time: true }),
  by_model: z.array(
    z.object({ model: z.string(), requests: z.number(), prompt_tokens: z.number(), cached_tokens: z.number(), output_tokens: z.number() }),
  ),
  series: z.array(UsageBucketSchema),
  /** Tokens counted against `monthly_token_quota` this UTC month. */
  month_tokens: z.number(),
  /** Jobs counted against `daily_job_quota` this UTC day. */
  day_jobs: z.number(),
});
export type KeyUsage = z.infer<typeof KeyUsageSchema>;

/** A usage event a generator (or any non-LLM producer) reports through `UsageRecorder.recordEvent`. */
export interface UsageEventInput {
  key_id: string | null;
  /**
   * The user account it counts against (docs/ACCOUNTS.md). Absent: the signed-in user is not known here, and a key's
   * account is looked up from the key.
   */
  user_id?: string | null;
  kind: string;
  model: string | null;
  request_id?: string | null;
  prompt_tokens?: number;
  cached_tokens?: number;
  output_tokens?: number;
  /** 1 for a generator job, 0 for an LLM request. */
  jobs?: number;
  /** Kind-specific quantity (images, seconds of video, ...). */
  units?: number;
  failed?: boolean;
}

export const BATCH_STATES = ['queued', 'running', 'completed', 'cancelling', 'cancelled', 'failed'] as const;
export const BatchSchema = z.object({
  id: z.string(),
  object: z.literal('batch'),
  status: z.enum(BATCH_STATES),
  endpoint: z.literal('/v1/chat/completions'),
  created_at: z.number(),
  started_at: z.number().nullable(),
  finished_at: z.number().nullable(),
  concurrency: z.number(),
  request_counts: z.object({
    total: z.number(),
    completed: z.number(),
    failed: z.number(),
    cancelled: z.number(),
    pending: z.number(),
  }),
  metadata: z.record(z.string(), z.string()),
});
export type Batch = z.infer<typeof BatchSchema>;

export const BatchCreateSchema = z.object({
  /** Each item is one chat-completion request body; `custom_id` is echoed in its result. */
  requests: z
    .array(z.object({ custom_id: z.string().min(1).max(128).optional(), body: z.record(z.string(), z.unknown()) }))
    .min(1),
  concurrency: z.number().int().min(1).optional(),
  metadata: z.record(z.string(), z.string()).default({}),
});
export type BatchCreate = z.input<typeof BatchCreateSchema>;

export const BatchResultSchema = z.object({
  index: z.number(),
  custom_id: z.string().nullable(),
  status: z.enum(['pending', 'running', 'completed', 'failed', 'cancelled']),
  response: z.object({ status_code: z.number(), body: z.unknown() }).nullable(),
  error: z.object({ code: z.string(), message: z.string() }).nullable(),
});
export type BatchResult = z.infer<typeof BatchResultSchema>;
