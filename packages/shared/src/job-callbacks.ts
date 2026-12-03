/**
 * Job webhooks (docs/API.md "Webhook when a job finishes"): a create request may carry `callback_url` (and
 * `callback_secret`); when the job reaches `succeeded`, `failed` or `cancelled` the server POSTs a `job.finished`
 * summary there, retrying with backoff. The job object then carries `callback` with the delivery status.
 */
import type { JobKind, JobState } from './contracts.js';

/** Fields any generator create request (`POST /v1/images/generations`, `/v1/assets`, `/v1/sounds`, ...) may add. */
export interface JobCallbackRequest {
  /** http(s) URL, at most 2048 characters, no user name or password in it. */
  callback_url?: string;
  /** 16 to 256 characters. Signs every delivery (`X-MoonPie-Signature`); stored sealed and never shown again. */
  callback_secret?: string;
}

/**
 * Where a delivery stands: `pending` (the job has not finished yet), `delivering` (a POST is on its way),
 * `retrying` (an attempt failed; another follows at `next_attempt_at`), `delivered` (a 2xx answer) or `failed`
 * (gave up: attempts used up, an address that is not allowed, or a 4xx answer that a retry would not change).
 */
export type JobCallbackStatus = 'pending' | 'delivering' | 'retrying' | 'delivered' | 'failed';

/** `callback` on the job object: present only on jobs submitted with a `callback_url`. */
export interface JobCallbackView {
  /** The URL without its query string (`?...` stands for one), so tokens in it are not shown back. */
  url: string;
  has_secret: boolean;
  status: JobCallbackStatus;
  /** Attempts made so far. */
  attempts: number;
  max_attempts: number;
  /** Epoch seconds. */
  last_attempt_at: number | null;
  /** HTTP status of the last answer, or null when there was none (a network error, a timeout, a refused address). */
  last_status: number | null;
  /** Why the last attempt failed, in one sentence. */
  last_error: string | null;
  next_attempt_at: number | null;
  delivered_at: number | null;
}

/** `POST /v1/jobs/{id}/callback/redeliver`: the delivery starts again from attempt 1. */
export interface JobCallbackRedeliver {
  id: string;
  callback: JobCallbackView;
}

/** The JSON body POSTed to `callback_url` (event `job.finished`). Links are absolute when `settings.mail.base_url` is set. */
export interface JobCallbackPayload {
  event: 'job.finished';
  /** Same for every attempt of one delivery round (also in `X-MoonPie-Delivery`): use it to ignore duplicates. */
  delivery_id: string;
  attempt: number;
  /** Epoch seconds the body was made. */
  sent_at: number;
  job: {
    id: string;
    kind: JobKind;
    model: string;
    op: string;
    state: Extract<JobState, 'succeeded' | 'failed' | 'cancelled'>;
    name: string | null;
    params: Record<string, unknown>;
    outputs: string[];
    error: { code: string; message: string } | null;
    parent_id: string | null;
    created_at: number;
    started_at: number | null;
    finished_at: number | null;
    /** `status_url`, and once succeeded `result_url` and the kind's own (`thumb_url`, `audio_url`, `video_url`, `glb_url`...). */
    links: Record<string, string>;
  };
}
