import type { JobCallbackPayload, JobCallbackRedeliver, Scope } from '@moonpie/shared';
import type { Principal } from '../auth/principal.js';
import type { AppContext } from '../context.js';
import type { Row } from '../db/database.js';
import { ApiError } from '../http/errors.js';
import { API_PROFILES, type RouteContext, type RouteDef } from '../http/registry.js';
import { absolute, signWebhook } from '../schedules/notify.js';
import { errorMessage, isRecord, nowS } from '../util/misc.js';
import { SsrfError, guardedFetch, type Resolver } from '../util/ssrf.js';
import { STUDIO_KINDS, STUDIO_SCOPE, type Api, type Studio } from './api.js';
import { callbackView, retryableStatus, retryDelayS, storedCallback, takeCallback, type CallbackInput, type StoredCallback } from './callback-view.js';
import type { GeneratorsConfig } from './files.js';
import { TERMINAL, type JobRecord, type JobService } from './jobs.js';
import { bodyObject } from './uploads.js';

/** Unified create routes that accept `callback_url` / `callback_secret`. */
export const CALLBACK_CREATE_PATHS: ReadonlySet<string> = new Set([
  '/v1/images/generations',
  '/v1/images/cutout',
  '/v1/images/:id/cutout',
  '/v1/images/:id/to-3d',
  '/v1/assets',
  '/v1/sounds',
  '/v1/music',
  '/v1/music/voice',
  '/v1/jobs/:id/translate',
  '/v1/videos',
  '/v1/videos/recast',
  '/v1/renders',
]);

const ALL: Scope[] = ['images', '3d', 'sound', 'video', 'avatar', 'voice', 'render'];
/** What is read of the receiver's answer. */
const MAX_ANSWER_BYTES = 16 * 1024;

type Terminal = JobCallbackPayload['job']['state'];

/**
 * Job webhooks: a job submitted with `callback_url` gets a signed `job.finished` POST when it reaches a terminal
 * state, sent like a schedule's webhook (schedules/notify.ts: same headers, same HMAC, the same SSRF-guarded fetch
 * pinned to a checked public address, no redirects). Failed attempts are retried with growing waits; the status of
 * the delivery is kept on the job (`meta.callback`, shown as `callback`) and survives a restart.
 */
/** At most this many `callback/redeliver` calls per job per hour. */
export const REDELIVER_PER_HOUR = 5;
const REDELIVER_WINDOW_MS = 3600_000;

export class JobCallbacks {
  /** Test hooks: never set from request data. */
  test: { allowAddresses?: readonly string[]; resolver?: Resolver; random?: () => number } = {};
  private readonly timers = new Map<string, NodeJS.Timeout>();
  private readonly inflight = new Set<string>();
  /** Redeliveries asked for per job in the last hour (SEC-35): each one re-sends to the caller's URL. */
  private readonly redelivered = new Map<string, number[]>();
  private stopping = false;

  constructor(
    private readonly ctx: AppContext,
    private readonly jobs: JobService,
    private readonly api: Api,
    private readonly config: () => GeneratorsConfig,
  ) {
    jobs.on('event', (id, event) => {
      if (event.type === 'done') this.onDone(id);
    });
  }

  private settings(): GeneratorsConfig['callbacks'] {
    return this.config().callbacks;
  }

  allowPrivate(): boolean {
    return this.settings().allow_private;
  }

  // ---- submission -----------------------------------------------------------------------------------------

  /** Ask for a delivery when `record` finishes (at once when it already has). */
  attach(record: JobRecord, input: CallbackInput): void {
    const stored: StoredCallback = {
      url: input.url,
      secret: input.secret ? this.ctx.secrets.seal(input.secret) : null,
      status: 'pending',
      attempts: 0,
      max_attempts: this.settings().max_attempts,
      round: 0,
      last_attempt_at: null,
      last_status: null,
      last_error: null,
      next_attempt_at: null,
      delivered_at: null,
    };
    // The record may be a parsed copy: patch the live one when there is one.
    const live = this.jobs.get(record.id) ?? record;
    this.jobs.patchMeta(live, { callback: stored });
    if (TERMINAL.includes(live.state)) this.schedule(live.id, 0);
  }

  /**
   * Attach `input` to every job a create route answered with (`ids`, else `id` / `job_id`) that the caller may see,
   * and show the new `callback` in the answer.
   */
  attachToAnswer(answer: Record<string, unknown>, input: CallbackInput, principal: Principal): void {
    const ids = Array.isArray(answer.ids) ? answer.ids.filter((id): id is string => typeof id === 'string') : [answer.id, answer.job_id].filter((id): id is string => typeof id === 'string').slice(0, 1);
    for (const id of ids) {
      const record = this.jobs.get(id);
      if (!record || !this.jobs.visible(principal, record)) continue;
      this.attach(record, input);
    }
    const viewOf = (id: unknown): unknown => {
      const record = typeof id === 'string' ? this.jobs.get(id) : null;
      return record ? callbackView(record.params.meta) : null;
    };
    if (typeof answer.id === 'string' && 'state' in answer) answer.callback = viewOf(answer.id);
    if (Array.isArray(answer.jobs)) for (const job of answer.jobs) if (isRecord(job)) job.callback = viewOf(job.id);
  }

  // ---- delivery -------------------------------------------------------------------------------------------

  private onDone(id: string): void {
    const record = this.jobs.get(id);
    const stored = record ? storedCallback(record.params.meta) : null;
    if (stored?.status === 'pending') this.schedule(id, 0);
  }

  private schedule(id: string, delayMs: number): void {
    if (this.stopping) return;
    const previous = this.timers.get(id);
    if (previous) clearTimeout(previous);
    const timer = setTimeout(() => {
      this.timers.delete(id);
      void this.attempt(id).catch((error: unknown) => this.ctx.log.warn({ job: id, error: errorMessage(error) }, 'job webhook delivery failed unexpectedly'));
    }, Math.max(0, delayMs));
    timer.unref();
    this.timers.set(id, timer);
  }

  /** Write `patch` into the job's stored callback, reading the job afresh first. Null when the job is gone. */
  private update(id: string, patch: Partial<StoredCallback>): StoredCallback | null {
    const record = this.jobs.get(id);
    const stored = record ? storedCallback(record.params.meta) : null;
    if (!record || !stored) return null;
    const next = { ...stored, ...patch };
    this.jobs.patchMeta(record, { callback: next });
    return next;
  }

  /** The `job.finished` body. */
  payload(record: JobRecord, stored: StoredCallback, attempt: number): JobCallbackPayload {
    const view = this.api.view(record);
    const links: Record<string, string> = {};
    for (const [name, value] of Object.entries(view)) if (name.endsWith('_url') && typeof value === 'string') links[name] = absolute(this.ctx, value);
    return {
      event: 'job.finished',
      delivery_id: `${record.id}.${stored.round}`,
      attempt,
      sent_at: Math.floor(nowS()),
      job: {
        id: record.id,
        kind: record.kind,
        model: record.model,
        op: record.params.op,
        state: record.state as Terminal,
        name: (record.params.meta.name as string | null | undefined) ?? null,
        params: record.params.public,
        outputs: record.outputs,
        error: record.error,
        parent_id: (record.params.meta.parent_id as string | null | undefined) ?? null,
        created_at: record.createdAt,
        started_at: record.startedAt,
        finished_at: record.finishedAt,
        links,
      },
    };
  }

  /** One attempt. Never throws for a delivery problem: the outcome is recorded on the job. */
  async attempt(id: string): Promise<void> {
    if (this.stopping || this.inflight.has(id)) return;
    const record = this.jobs.get(id);
    const stored = record ? storedCallback(record.params.meta) : null;
    if (!record || !stored || !TERMINAL.includes(record.state)) return;
    if (stored.status === 'delivered' || stored.status === 'failed') return;
    this.inflight.add(id);
    try {
      const attempt = stored.attempts + 1;
      const started = nowS();
      this.update(id, { status: 'delivering', attempts: attempt, last_attempt_at: started, next_attempt_at: null });
      const payload = this.payload(record, stored, attempt);
      const body = JSON.stringify(payload);
      const timestamp = Math.floor(started);
      const headers: Record<string, string> = {
        'content-type': 'application/json',
        'user-agent': 'MoonPie-Jobs/1.0',
        'x-moonpie-event': 'job.finished',
        'x-moonpie-delivery': payload.delivery_id,
        'x-moonpie-attempt': String(attempt),
        'x-moonpie-timestamp': String(timestamp),
      };
      let secretBroken = false;
      if (stored.secret) {
        try {
          headers['x-moonpie-signature'] = signWebhook(this.ctx.secrets.open(stored.secret), timestamp, body);
        } catch {
          secretBroken = true;
        }
      }
      let status: number | null = null;
      let error: string | null = null;
      let retry = false;
      let retryAfterS = 0;
      if (secretBroken) error = 'the callback secret could not be read (the server key changed); not sent unsigned';
      else {
        try {
          const response = await guardedFetch(stored.url, {
            method: 'POST',
            headers,
            body,
            maxBytes: MAX_ANSWER_BYTES,
            timeoutMs: this.settings().timeout_s * 1000,
            maxRedirects: 0,
            allowPrivate: this.allowPrivate(),
            ...(this.test.allowAddresses ? { allowAddresses: this.test.allowAddresses } : {}),
            ...(this.test.resolver ? { resolver: this.test.resolver } : {}),
          });
          status = response.status;
          if (status < 200 || status >= 300) {
            retry = retryableStatus(status);
            error = status >= 300 && status < 400 ? `the receiver answered HTTP ${status}; redirects are not followed` : `the receiver answered HTTP ${status}`;
            const after = Number(response.headers['retry-after']);
            if (retry && Number.isFinite(after) && after > 0) retryAfterS = Math.min(after, 6 * 3600);
          }
        } catch (failure) {
          error = errorMessage(failure);
          // A refused address will be refused again; a name that did not resolve may resolve later.
          retry = !(failure instanceof SsrfError) || /could not resolve/.test(error);
          if (failure instanceof SsrfError && !retry && !this.allowPrivate() && /private|loopback/.test(error)) error = `${error} (an admin can allow private targets under Settings → Generators → Job webhooks)`;
        }
      }
      if (this.stopping && error !== null) {
        // Stopped mid-attempt: count it as not made, so the next start tries again.
        this.update(id, { status: 'retrying', attempts: attempt - 1, next_attempt_at: nowS() });
        return;
      }
      if (error === null) {
        this.update(id, { status: 'delivered', last_status: status, last_error: null, delivered_at: nowS(), next_attempt_at: null });
        return;
      }
      if (retry && attempt < stored.max_attempts) {
        const waitS = Math.max(retryDelayS(attempt, this.settings().retry_base_s, this.test.random), retryAfterS);
        this.update(id, { status: 'retrying', last_status: status, last_error: error, next_attempt_at: nowS() + waitS });
        this.schedule(id, waitS * 1000);
        return;
      }
      this.update(id, { status: 'failed', last_status: status, last_error: error, next_attempt_at: null });
      this.ctx.log.info({ job: id, attempts: attempt, reason: error }, 'job webhook given up');
    } finally {
      this.inflight.delete(id);
    }
  }

  /** `POST /v1/jobs/{id}/callback/redeliver`: start the delivery again from attempt 1. */
  redeliver(record: JobRecord): JobCallbackRedeliver {
    const stored = storedCallback(record.params.meta);
    if (!stored) throw new ApiError(409, 'conflict', 'This job was not submitted with a callback_url');
    if (!TERMINAL.includes(record.state)) throw new ApiError(409, 'conflict', 'The job has not finished yet; its webhook is sent when it does');
    if (this.inflight.has(record.id) || stored.status === 'delivering') throw new ApiError(409, 'conflict', 'A delivery of this webhook is on its way; try again in a moment');
    const now = Date.now();
    const recent = (this.redelivered.get(record.id) ?? []).filter((at) => at > now - REDELIVER_WINDOW_MS);
    if (recent.length >= REDELIVER_PER_HOUR) {
      const retryAfterS = Math.max(1, Math.ceil(((recent[0] as number) + REDELIVER_WINDOW_MS - now) / 1000));
      throw new ApiError(429, 'rate_limited', `this job's webhook was redelivered ${REDELIVER_PER_HOUR} times in the last hour; try again later`, { retryAfterS });
    }
    recent.push(now);
    this.redelivered.set(record.id, recent);
    if (this.redelivered.size > 10_000) for (const [id, times] of this.redelivered) if (!times.some((at) => at > now - REDELIVER_WINDOW_MS)) this.redelivered.delete(id);
    this.update(record.id, { status: 'pending', attempts: 0, round: stored.round + 1, max_attempts: this.settings().max_attempts, next_attempt_at: null, delivered_at: null, last_error: null, last_status: null });
    this.schedule(record.id, 0);
    const fresh = this.jobs.get(record.id) ?? record;
    return { id: record.id, callback: callbackView(fresh.params.meta) as NonNullable<ReturnType<typeof callbackView>> };
  }

  // ---- lifecycle ------------------------------------------------------------------------------------------

  /** Deliveries a previous run left unfinished (finished jobs whose webhook is pending, on its way or retrying). */
  resume(): number {
    const rows = this.ctx.db.all<Row & { id: string }>(
      "SELECT id FROM jobs WHERE state IN ('succeeded','failed','cancelled') AND json_extract(params, '$.meta.callback.status') IN ('pending','delivering','retrying')",
    );
    for (const row of rows) {
      const record = this.jobs.get(row.id);
      const stored = record ? storedCallback(record.params.meta) : null;
      if (!stored) continue;
      // An attempt cut short by the stop did not count.
      if (stored.status === 'delivering') this.update(row.id, { status: 'retrying', attempts: Math.max(0, stored.attempts - 1) });
      this.schedule(row.id, Math.max(0, ((stored.next_attempt_at ?? 0) - nowS()) * 1000));
    }
    return rows.length;
  }

  stop(): void {
    this.stopping = true;
    for (const timer of this.timers.values()) clearTimeout(timer);
    this.timers.clear();
  }
}

/** A multipart or JSON body as one object (as routes.ts does before every unified handler; doing it twice is harmless). */
function normalizeBody(rc: RouteContext): void {
  const type = rc.req.headers['content-type'];
  if (Buffer.isBuffer(rc.req.body) && /^multipart\/form-data/i.test(type ?? '')) (rc.req as { body: unknown }).body = bodyObject(rc.req.body, type);
}

/**
 * The unified routes with `callback_url` / `callback_secret` taken by the create routes: validated (422) and removed
 * from the body before the generator reads it, then attached to the jobs made.
 */
export function withJobCallbacks(routes: RouteDef[], callbacks: JobCallbacks): RouteDef[] {
  return routes.map((def) => {
    // The single-studio page serves the same create routes below `/api/studio` (routes.ts studioPageRoutes).
    const path = def.path.startsWith(STUDIO_PREFIX) ? def.path.slice(STUDIO_PREFIX.length) : def.path;
    if (def.method !== 'POST' || !CALLBACK_CREATE_PATHS.has(path)) return def;
    const inner = def.handler;
    return {
      ...def,
      handler: async (rc: RouteContext) => {
        normalizeBody(rc);
        const input = takeCallback(rc.req.body, callbacks.allowPrivate());
        const answer = await inner(rc);
        if (input && isRecord(answer) && rc.principal) callbacks.attachToAnswer(answer, input, rc.principal as Principal);
        return answer;
      },
    };
  });
}

const STUDIO_PREFIX = '/api/studio';

/**
 * `POST /v1/jobs/{id}/callback/redeliver` on the `full` and `public-api` listeners, and the same below `/api/studio`
 * on each single-studio page (that studio's scope and kinds only), whose job drawer has the "Send again" button too.
 */
export function callbackRoutes(api: Api, callbacks: JobCallbacks): RouteDef[] {
  const studioRoutes: RouteDef[] = (Object.keys(STUDIO_KINDS) as Studio[]).map((studio) => ({
    method: 'POST',
    path: `${STUDIO_PREFIX}/v1/jobs/:id/callback/redeliver`,
    profiles: [`studio:${studio}`],
    auth: { scope: STUDIO_SCOPE[studio] },
    dialect: 'moonpie',
    handler: (rc: RouteContext) => callbacks.redeliver(api.job(rc.principal as Principal, (rc.req.params as { id: string }).id, STUDIO_KINDS[studio])),
  }));
  return [
    ...studioRoutes,
    {
      method: 'POST',
      path: '/v1/jobs/:id/callback/redeliver',
      profiles: API_PROFILES,
      auth: { anyScope: ALL },
      dialect: 'moonpie',
      handler: (rc) => {
        const record = api.job(rc.principal as Principal, (rc.req.params as { id: string }).id);
        return callbacks.redeliver(record);
      },
    },
  ];
}
