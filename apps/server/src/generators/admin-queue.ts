import { randomBytes } from 'node:crypto';
import {
  ADMIN_QUEUE_ROUTES, ADMIN_QUEUE_UNDO_S, AdminQueueCancelManyBodySchema, AdminQueueCancelWaitingBodySchema, AdminQueuePriorityBodySchema,
  type AdminQueueCancelWaiting, type AdminQueueCancelWaitingBody, type AdminQueueCancelWaitingUndo, type AdminQueueCancelResult, type AdminQueueJob, type AdminQueueMoveResult, type AdminQueueOwner, type AdminQueueSnapshot, type OwnerViewInfo,
} from '@moonpie/shared';
import type { Principal } from '../auth/principal.js';
import { ownerViewOf } from './owner-view.js';
import { audit, param, parseBody } from '../admin/helpers.js';
import type { AppContext } from '../context.js';
import { accessOrDefault } from '../auth/accounts.js';
import { ApiError } from '../http/errors.js';
import { ADMIN_PROFILES, type RouteContext, type RouteDef } from '../http/registry.js';
import { errorMessage, nowS } from '../util/misc.js';
import { sseEvent } from '../util/sse.js';
import { isMine, type JobRecord, type JobService } from './jobs.js';

/** Longest label taken from a prompt. */
const LABEL_CHARS = 80;
/** The live feed sends a fresh snapshot at most this often while jobs change... */
const STREAM_THROTTLE_MS = 400;
/** ...and at least this often, so ages and waiting reasons stay current. */
const STREAM_REFRESH_MS = 5000;

const STATE_ORDER = { running: 0, loading: 1, queued: 2 } as const;

function labelOf(record: JobRecord, incognito: boolean): string | null {
  if (incognito) return null;
  const name = record.params.meta.name;
  if (typeof name === 'string' && name.trim()) return name.trim().slice(0, LABEL_CHARS);
  const prompt = record.params.public.prompt ?? record.params.public.text ?? record.params.public.input;
  if (typeof prompt !== 'string' || !prompt.trim()) return null;
  const text = prompt.trim().replace(/\s+/g, ' ');
  return text.length > LABEL_CHARS ? `${text.slice(0, LABEL_CHARS - 1)}…` : text;
}

/**
 * The admin job queue (docs/ADMIN-QUEUE.md): every generator job the server holds, across users, and the owner's
 * actions on them. Admin scope only, on the `full` listener only; every action is audited.
 */
export class AdminQueue {
  /** "Cancel all waiting" requests inside their Undo window, by batch id. */
  private readonly pendingCancels = new Map<string, { ids: string[]; at: number; timer: NodeJS.Timeout }>();

  constructor(
    private readonly ctx: AppContext,
    private readonly jobs: JobService,
  ) {}

  /** When a pending "cancel all waiting" will cancel this job, or null. */
  private cancelAtOf(id: string): number | null {
    for (const pending of this.pendingCancels.values()) if (pending.ids.includes(id)) return pending.at;
    return null;
  }

  /** The jobs still waiting in a model queue that match `filter` (model and/or owner: all given must match). */
  waitingMatching(filter: Omit<AdminQueueCancelWaitingBody, 'undo_s'>): JobRecord[] {
    const out: JobRecord[] = [];
    for (const { record, inQueue, cancelling } of this.jobs.activeJobs()) {
      if (record.state !== 'queued' || !inQueue || cancelling) continue;
      if (filter.model !== undefined && record.model !== filter.model) continue;
      if (filter.key !== undefined && record.keyId !== filter.key) continue;
      if (filter.user !== undefined && record.userId !== filter.user) continue;
      if (filter.account !== undefined) {
        const account = this.accountOf(record.keyId ? `key:${record.keyId}` : record.userId ? `user:${record.userId}` : null);
        if (account?.id !== filter.account) continue;
      }
      out.push(record);
    }
    return out;
  }

  /**
   * Cancel every job waiting for a model and/or an owner, after an Undo window. The jobs stay in line meanwhile;
   * when the window ends, those still waiting are cancelled (one that started meanwhile is left alone).
   * `done` is called with what happened, for the audit log.
   */
  cancelWaiting(body: AdminQueueCancelWaitingBody, done: (result: { ids: string[]; cancelled: string[]; skipped: string[] }) => void): AdminQueueCancelWaiting {
    const { undo_s: undo = ADMIN_QUEUE_UNDO_S, ...filter } = body;
    const ids = this.waitingMatching(filter).map((record) => record.id);
    if (ids.length === 0) throw new ApiError(404, 'not_found', 'No job is waiting for that');
    const batch = `cw_${randomBytes(6).toString('hex')}`;
    const at = nowS() + undo;
    const run = async (): Promise<void> => {
      this.pendingCancels.delete(batch);
      const cancelled: string[] = [];
      const skipped: string[] = [];
      for (const id of ids) {
        const record = this.jobs.get(id);
        if (record?.state !== 'queued' || !this.jobs.isActive(id)) {
          skipped.push(id);
          continue;
        }
        const result = await this.cancel(id);
        (result.ok ? cancelled : skipped).push(id);
      }
      done({ ids, cancelled, skipped });
    };
    const timer = setTimeout(() => void run().catch((error: unknown) => this.ctx.log.warn({ err: error }, 'cancel waiting failed')), undo * 1000);
    timer.unref?.();
    this.pendingCancels.set(batch, { ids, at, timer });
    return { batch, ids, cancel_at: at, undo_s: undo };
  }

  /** Take back a "cancel all waiting" inside its window; 404 once it ran (or for an unknown batch). */
  undoCancelWaiting(batch: string): AdminQueueCancelWaitingUndo {
    const pending = this.pendingCancels.get(batch);
    if (!pending) throw new ApiError(404, 'not_found', 'Too late to undo: those jobs were already cancelled (or there is no such request)');
    clearTimeout(pending.timer);
    this.pendingCancels.delete(batch);
    return { batch, undone: true, ids: pending.ids };
  }

  /** Drop every pending "cancel all waiting" (shutdown): nothing more is cancelled. */
  stop(): void {
    for (const pending of this.pendingCancels.values()) clearTimeout(pending.timer);
    this.pendingCancels.clear();
  }

  private ownerOf(record: JobRecord, cache: Map<string, string | null>): AdminQueueOwner {
    const lookup = (key: string, find: () => string | null): string | null => {
      if (!cache.has(key)) {
        try {
          cache.set(key, find());
        } catch {
          cache.set(key, null);
        }
      }
      return cache.get(key) ?? null;
    };
    const account = this.accountOf(record.keyId ? `key:${record.keyId}` : record.userId ? `user:${record.userId}` : null);
    if (record.keyId) return { kind: 'key', id: record.keyId, name: lookup(`key:${record.keyId}`, () => this.ctx.keys.get(record.keyId as string)?.name ?? null), account };
    if (record.userId) return { kind: 'user', id: record.userId, name: lookup(`user:${record.userId}`, () => this.ctx.users.get(record.userId as string)?.username ?? null), account };
    return { kind: 'system', id: null, name: null, account: null };
  }

  /** The account behind a queue subject, as the job queue page shows it. */
  private accountOf(subject: string | null): AdminQueueOwner['account'] {
    if (!subject) return null;
    try {
      const user = this.ctx.accounts.ofSubject(subject);
      return user ? { id: user.id, name: user.username, rank: accessOrDefault(user).rank } : null;
    } catch {
      return null;
    }
  }

  /**
   * Who is waiting, per account: every model queue (LLM requests and generator jobs), in the order the queue serves
   * accounts (rank, then name). Work no account stands behind is gathered under `account: null`.
   */
  private accounts(): NonNullable<AdminQueueSnapshot['accounts']> {
    const rows = new Map<string | null, { account: string | null; name: string | null; priority: AdminQueueJob['class'] | null; rank: number; waiting: number; running: number }>();
    const row = (id: string | null) => {
      let found = rows.get(id);
      if (!found) {
        const user = id ? this.ctx.users.get(id) : null;
        const access = user ? accessOrDefault(user) : null;
        found = { account: id, name: user?.username ?? null, priority: access?.priority ?? null, rank: access?.rank ?? 0, waiting: 0, running: 0 };
        rows.set(id, found);
      }
      return found;
    };
    for (const queue of this.ctx.queue.snapshot([])) for (const entry of queue.entries) row(entry.account_id ?? null).waiting += 1;
    for (const [id, running] of this.ctx.queue.runningByAccount()) row(id).running += running;
    return [...rows.values()]
      .filter((entry) => entry.waiting > 0 || entry.running > 0)
      .sort((a, b) => a.rank - b.rank || (a.name ?? '~').localeCompare(b.name ?? '~'));
  }

  /**
   * `view`: whose jobs to list (`owner=me|all`, docs/API.md); `jobs` and `totals` follow it. `models` and `accounts`
   * stay server-wide: they describe the queues (capacity, who is waiting), not anybody's generations.
   */
  snapshot(view?: { principal: Principal; info: OwnerViewInfo }): AdminQueueSnapshot {
    const now = nowS();
    const mine = view && view.info.owner === 'me' ? this.jobs.mineOf(view.principal) : null;
    const owners = new Map<string, string | null>();
    const reasons = new Map<string, string | null>();
    const reasonFor = (model: string): string | null => {
      if (!reasons.has(model)) reasons.set(model, this.jobs.pool.waitingReason(model));
      return reasons.get(model) ?? null;
    };
    const totals = { queued: 0, loading: 0, running: 0 };
    const jobs: AdminQueueJob[] = [];
    for (const { record, position, inQueue, cancelling } of this.jobs.activeJobs()) {
      if (record.state !== 'queued' && record.state !== 'loading' && record.state !== 'running') continue;
      if (mine && !isMine(mine, record)) continue;
      totals[record.state] += 1;
      const incognito = this.jobs.isIncognito(record.id);
      const waiting = record.state !== 'running';
      jobs.push({
        id: record.id,
        kind: record.kind,
        model: record.model,
        op: record.params.op,
        state: record.state,
        class: record.cls,
        position: inQueue && position > 0 ? position : null,
        movable: inQueue && !cancelling,
        cancelling,
        progress: record.progress,
        message: record.message,
        owner: this.ownerOf(record, owners),
        label: labelOf(record, incognito),
        gpu: record.gpu,
        replica: record.replica,
        created_at: record.createdAt,
        started_at: record.startedAt,
        age_s: Math.max(0, now - record.createdAt),
        waiting_reason: waiting ? reasonFor(record.model) : null,
        hidden: record.params.meta.hidden === true,
        incognito,
        // Only a job still waiting is cancelled when the window ends; one that started meanwhile is left alone.
        cancel_at: this.pendingCancels.size && record.state !== 'running' ? this.cancelAtOf(record.id) : null,
      });
    }
    jobs.sort(
      (a, b) =>
        STATE_ORDER[a.state] - STATE_ORDER[b.state] ||
        (a.state === 'running' ? (a.started_at ?? 0) - (b.started_at ?? 0) : 0) ||
        (a.model < b.model ? -1 : a.model > b.model ? 1 : 0) ||
        (a.position ?? Number.MAX_SAFE_INTEGER) - (b.position ?? Number.MAX_SAFE_INTEGER) ||
        a.created_at - b.created_at,
    );
    const models = [...new Set(jobs.map((job) => job.model))].sort();
    const queues = models.length ? this.jobs.pool.queue.snapshot(models) : [];
    return {
      jobs,
      models: queues
        .filter((q) => models.includes(q.model))
        .map((q) => ({ model: q.model, waiting: q.waiting, running: q.running, capacity: q.capacity, free_slots: q.free_slots, oldest_wait_s: q.oldest_wait_s })),
      totals,
      accounts: this.accounts(),
      generated_at: now,
      ...(view ? view.info : {}),
    };
  }

  /** Any job by id, or a 404. */
  job(id: string): JobRecord {
    const record = this.jobs.get(id);
    if (!record) throw new ApiError(404, 'not_found', 'Unknown job id');
    return record;
  }

  /** A job the server is working on; 404 for an unknown id, 409 for one that has finished. */
  private activeJob(id: string): JobRecord {
    const record = this.job(id);
    if (!this.jobs.isActive(id)) throw new ApiError(409, 'conflict', `This job is already ${record.state}`);
    return record;
  }

  async cancel(id: string): Promise<AdminQueueCancelResult['results'][number]> {
    try {
      this.activeJob(id);
      const record = await this.jobs.cancel(id);
      return { id, ok: true, state: record.state, error: null };
    } catch (error) {
      return { id, ok: false, state: this.jobs.get(id)?.state ?? null, error: errorMessage(error) };
    }
  }

  move(id: string, change: { cls?: AdminQueueJob['class']; top?: boolean }): AdminQueueMoveResult {
    this.activeJob(id);
    const { record, position } = this.jobs.reprioritise(id, change);
    return { ok: true, id, class: record.cls, position };
  }

  /** Server-sent `snapshot` events: one at once, then on every change (throttled) and every few seconds. */
  stream(rc: RouteContext): void {
    const view = viewOf(rc);
    rc.reply.hijack();
    const res = rc.reply.raw;
    res.writeHead(200, { 'Content-Type': 'text/event-stream', 'Cache-Control': 'no-cache, no-transform', 'X-Accel-Buffering': 'no', Connection: 'keep-alive' });
    let closed = false;
    let pending: NodeJS.Timeout | null = null;
    const send = (): void => {
      pending = null;
      if (closed) return;
      try {
        res.write(sseEvent(this.snapshot(view), 'snapshot'));
      } catch (error) {
        this.ctx.log.warn({ err: error }, 'admin queue stream: snapshot failed');
      }
    };
    const soon = (): void => {
      if (!pending && !closed) pending = setTimeout(send, STREAM_THROTTLE_MS);
    };
    send();
    const onJob = (): void => soon();
    this.jobs.on('event', onJob);
    this.jobs.pool.queue.on('demand', onJob);
    const refresh = setInterval(soon, STREAM_REFRESH_MS);
    res.on('close', () => {
      closed = true;
      clearInterval(refresh);
      if (pending) clearTimeout(pending);
      this.jobs.off('event', onJob);
      this.jobs.pool.queue.off('demand', onJob);
    });
  }
}

/** The `owner=me|all` of a queue request (the routes are admin-only, so `all` is always allowed). */
function viewOf(rc: RouteContext): { principal: Principal; info: OwnerViewInfo } {
  const principal = rc.principal as Principal;
  return { principal, info: ownerViewOf(rc, principal) };
}

/** `/api/admin/queue*`: admin scope, `full` listener only. */
export function adminQueueRoutes(ctx: AppContext, queue: AdminQueue): RouteDef[] {
  const admin = { scope: 'admin' } as const;
  const jobId = (rc: RouteContext): string => {
    const id = param(rc, 'id');
    if (id.length > 80) throw new ApiError(404, 'not_found', 'Unknown job id');
    return id;
  };
  return [
    { method: 'GET', path: ADMIN_QUEUE_ROUTES.queue, profiles: ADMIN_PROFILES, auth: admin, handler: (rc) => queue.snapshot(viewOf(rc)) },
    { method: 'GET', path: ADMIN_QUEUE_ROUTES.events, profiles: ADMIN_PROFILES, auth: admin, stream: true, handler: (rc) => queue.stream(rc) },
    {
      method: 'POST',
      path: ADMIN_QUEUE_ROUTES.cancelMany,
      profiles: ADMIN_PROFILES,
      auth: admin,
      handler: async (rc): Promise<AdminQueueCancelResult> => {
        const { ids } = parseBody(AdminQueueCancelManyBodySchema, rc.req.body);
        const unique = [...new Set(ids)];
        const results = await Promise.all(unique.map((id) => queue.cancel(id)));
        audit(ctx, rc, 'queue.cancel_many', null, { ids: unique, cancelled: results.filter((r) => r.ok).length });
        return { results };
      },
    },
    {
      // "Cancel all waiting for this model / this person" with an Undo window (UI-F09).
      method: 'POST',
      path: ADMIN_QUEUE_ROUTES.cancelWaiting,
      profiles: ADMIN_PROFILES,
      auth: admin,
      handler: (rc): AdminQueueCancelWaiting => {
        const body = parseBody(AdminQueueCancelWaitingBodySchema, rc.req.body);
        const { undo_s: _undo, ...filter } = body;
        const principal = rc.principal;
        const ip = rc.client.ip;
        const answer = queue.cancelWaiting(body, ({ ids, cancelled, skipped }) => {
          ctx.audit.record({ action: 'queue.cancel_waiting_done', actor: principal, target: answer.batch, ip, detail: { filter, ids, cancelled: cancelled.length, skipped } });
        });
        audit(ctx, rc, 'queue.cancel_waiting', answer.batch, { filter, ids: answer.ids, undo_s: answer.undo_s });
        return answer;
      },
    },
    {
      method: 'POST',
      path: ADMIN_QUEUE_ROUTES.cancelWaitingUndo,
      profiles: ADMIN_PROFILES,
      auth: admin,
      handler: (rc): AdminQueueCancelWaitingUndo => {
        const batch = param(rc, 'batch');
        if (!/^cw_[0-9a-f]{12}$/.test(batch)) throw new ApiError(404, 'not_found', 'No such request');
        const result = queue.undoCancelWaiting(batch);
        audit(ctx, rc, 'queue.cancel_waiting_undo', batch, { ids: result.ids });
        return result;
      },
    },
    {
      method: 'POST',
      path: ADMIN_QUEUE_ROUTES.cancel,
      profiles: ADMIN_PROFILES,
      auth: admin,
      handler: async (rc): Promise<AdminQueueCancelResult> => {
        const id = jobId(rc);
        // Unknown ids answer 404 like every other job route; a finished job answers 409.
        const record = queue.job(id);
        const result = await queue.cancel(id);
        if (!result.ok) throw new ApiError(409, 'conflict', result.error ?? 'This job cannot be cancelled');
        audit(ctx, rc, 'queue.cancel', id, { kind: record.kind, model: record.model });
        return { results: [result] };
      },
    },
    {
      method: 'POST',
      path: ADMIN_QUEUE_ROUTES.top,
      profiles: ADMIN_PROFILES,
      auth: admin,
      handler: (rc): AdminQueueMoveResult => {
        const id = jobId(rc);
        const result = queue.move(id, { top: true });
        audit(ctx, rc, 'queue.move_top', id, { position: result.position });
        return result;
      },
    },
    {
      method: 'POST',
      path: ADMIN_QUEUE_ROUTES.priority,
      profiles: ADMIN_PROFILES,
      auth: admin,
      handler: (rc): AdminQueueMoveResult => {
        const id = jobId(rc);
        const body = parseBody(AdminQueuePriorityBodySchema, rc.req.body);
        const result = queue.move(id, { cls: body.class });
        audit(ctx, rc, 'queue.priority', id, { class: body.class, position: result.position });
        return result;
      },
    },
  ];
}
