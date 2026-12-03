import { EventEmitter } from 'node:events';
import { PRIORITY_CLASSES, queueRank, type DemandSignal, type PriorityClass, type QueueSnapshot, type Settings } from '@moonpie/shared';
import type { QueueAccount } from '../auth/accounts.js';
import { ApiError } from '../http/errors.js';
import type { SlotLease } from '../llm/replicas.js';
import { FairQueue } from './fair-queue.js';

/**
 * What one job needs from the GPU it runs on, beyond what its model needs (ARCHITECTURE section 8, rule 5c). The
 * queue only carries it; the slot source decides which replicas satisfy it. LLM requests never have one.
 */
export interface SlotConstraint {
  /** GPU indexes this job must not run on. */
  exclude_gpus?: number[];
  /** VRAM the job needs on its GPU in all, when that is more than the model's own reservation there. */
  vram_mb?: number;
  /** VRAM that must be unreserved on the GPU on top of that (working memory beside the loaded model). */
  min_free_vram_mb?: number;
  /** LLM requests of a LoRA library entry: only a replica that loaded these adapter files (`--lora`) may take them. */
  loras?: string[];
}

/** Waiting jobs of one model that share a constraint. */
export interface ConstrainedDemand {
  constraint: SlotConstraint;
  waiting: number;
  oldest_wait_s: number;
  top_class: PriorityClass | null;
  /** See `DemandSignal.top_rank`. */
  top_rank?: number | null;
}

/** Where slots come from. `ReplicaManager` implements this; tests pass a fake. */
export interface SlotSource {
  /** A free slot of the model; with `constraint`, only on a replica whose GPU satisfies it. */
  tryAcquire(modelId: string, constraint?: SlotConstraint): SlotLease | null;
  freeSlots(modelId: string): number;
  capacity(modelId: string): number;
}

export interface AcquireRequest {
  requestId: string;
  modelId: string;
  /** Fairness and concurrency subject: `key:<id>` or `user:<id>`. */
  subject: string;
  cls: PriorityClass;
  /** Running requests the subject may have at once; 0 = unlimited. */
  maxConcurrent: number;
  route: string;
  /** Per-job GPU constraint (generator jobs). The job is only bound to a replica that satisfies it. */
  constraint?: SlotConstraint;
  /** The user account the subject counts against; looked up from the subject (`QueueManager.accounts`) when absent. */
  account?: QueueAccount | null;
}

export interface QueueTicket {
  requestId: string;
  /** Place in line at admission; 0 when a slot was bound at once. */
  position: number;
  /** Resolves with the bound slot; rejects with an ApiError (timeout, cancelled, model unavailable). */
  ready: Promise<SlotLease>;
  /** Leave the queue. A no-op once the slot is bound: release the lease instead. */
  cancel(reason?: string): void;
  /** Called with the new position whenever it changes while waiting. */
  onPosition(listener: (position: number) => void): void;
}

interface Waiter {
  request: AcquireRequest;
  resolve: (lease: SlotLease) => void;
  reject: (error: ApiError) => void;
  timer: NodeJS.Timeout;
  /** When the waiter gives up (epoch ms): admission plus its class's `max_wait_s`, only ever moved later. */
  deadline: number;
  /** What runs at the deadline (re-armed when a reprioritise moves the deadline). */
  expire: () => void;
  listeners: ((position: number) => void)[];
  lastPosition: number;
}

interface ModelQueue {
  queue: FairQueue<Waiter>;
  running: number;
}

interface QueueEvents {
  demand: [DemandSignal];
}

/**
 * One logical queue per model (ARCHITECTURE section 7). A request is admitted, waits in class and fairness order,
 * and is bound to a replica slot; it holds the slot until its lease is released.
 */
export class QueueManager extends EventEmitter<QueueEvents> {
  private readonly queues = new Map<string, ModelQueue>();
  private readonly runningBySubject = new Map<string, number>();
  private ticker: NodeJS.Timeout | null = null;
  /**
   * The account behind a subject (docs/ACCOUNTS.md): its rank orders requests inside a class and its `max_concurrent`
   * caps everything the account runs at once, across its sessions and keys. Unset (tests): no accounts.
   */
  accounts: ((subject: string) => QueueAccount | null) | null = null;

  constructor(
    private readonly slots: SlotSource,
    private readonly settings: () => Settings,
    private readonly clock: () => number = Date.now,
  ) {
    super();
  }

  private modelQueue(modelId: string): ModelQueue {
    let entry = this.queues.get(modelId);
    if (!entry) {
      entry = { queue: new FairQueue<Waiter>(() => this.settings().queue.aging_s), running: 0 };
      this.queues.set(modelId, entry);
    }
    return entry;
  }

  /** Admit a request. Throws 503 `queue_full` when the model's queue is at its limit. */
  acquire(request: AcquireRequest): QueueTicket {
    const settings = this.settings().queue;
    const mq = this.modelQueue(request.modelId);
    if (mq.queue.size >= settings.max_length) {
      throw new ApiError(503, 'queue_full', `the queue for ${request.modelId} is full (${settings.max_length} waiting); try again shortly`, {
        retryAfterS: 5,
      });
    }
    if (!isConstraining(request.constraint)) request = { ...request, constraint: undefined };
    if (request.account === undefined) request = { ...request, account: this.accounts?.(request.subject) ?? null };
    let waiter!: Waiter;
    const admittedAt = this.clock();
    const ready = new Promise<SlotLease>((resolve, reject) => {
      const maxWaitS = settings.max_wait_s[request.cls];
      const expire = (): void => {
        if (!mq.queue.remove(request.requestId)) return;
        // The class's limit, or the longer one a reprioritise gave it.
        const limitS = (waiter.deadline - admittedAt) / 1000;
        reject(
          new ApiError(503, 'queue_timeout', `no slot for ${request.modelId} became free within ${limitS} s`, { retryAfterS: 10 }),
        );
        this.afterChange(request.modelId);
      };
      const timer = setTimeout(expire, maxWaitS * 1000);
      timer.unref();
      waiter = { request, resolve, reject, timer, deadline: admittedAt + maxWaitS * 1000, expire, listeners: [], lastPosition: 0 };
    });
    // A caller may cancel before it awaits `ready`; that must not become an unhandled rejection.
    ready.catch(() => undefined);
    mq.queue.push({ id: request.requestId, keyId: request.subject, cls: request.cls, rank: request.account?.rank ?? 0, payload: waiter }, this.clock());
    this.dispatch(request.modelId);
    const position = mq.queue.position(request.requestId, this.clock());
    waiter.lastPosition = position;
    this.ensureTicker();
    return {
      requestId: request.requestId,
      position,
      ready,
      cancel: (reason = 'cancelled') => {
        const entry = mq.queue.remove(request.requestId);
        if (!entry) return;
        clearTimeout(waiter.timer);
        waiter.reject(new ApiError(499, 'cancelled', reason));
        this.afterChange(request.modelId);
      },
      onPosition: (listener) => {
        waiter.listeners.push(listener);
      },
    };
  }

  private eligible(waiter: Waiter): boolean {
    if (this.held?.(waiter.request.cls)) return false;
    const limit = waiter.request.maxConcurrent;
    if (limit > 0 && (this.runningBySubject.get(waiter.request.subject) ?? 0) >= limit) return false;
    const account = waiter.request.account;
    return !account || account.maxConcurrent <= 0 || (this.runningBySubject.get(accountSubject(account.id)) ?? 0) < account.maxConcurrent;
  }

  /** The counters a running request holds: its subject's, and its account's when that is another. */
  private countersOf(request: AcquireRequest): string[] {
    const account = request.account ? accountSubject(request.account.id) : null;
    return account && account !== request.subject ? [request.subject, account] : [request.subject];
  }

  /** Classes held back from dispatch (the thermal module's batch hold during quiet profiles); null holds nothing. */
  private held: ((cls: AcquireRequest['cls']) => boolean) | null = null;

  /**
   * Hold back waiting requests of some classes (they stay queued, within their class's max wait) or, with null, let
   * them go again. Releasing dispatches every queue at once.
   */
  setHold(held: ((cls: AcquireRequest['cls']) => boolean) | null): void {
    this.held = held;
    if (!held) for (const modelId of [...this.queues.keys()]) this.dispatch(modelId);
  }

  /** Bind waiting requests to free slots, in service order. Called on every enqueue, release and capacity change. */
  dispatch(modelId: string): void {
    const mq = this.queues.get(modelId);
    if (!mq) return;
    while (mq.queue.size > 0) {
      const now = this.clock();
      // Peek before taking a slot: a slot must not be bound when every waiter is held back by its key's limit.
      // In service order, the first waiter a free slot can take. A job with a GPU constraint that no free replica
      // satisfies does not hold up the jobs behind it (the scheduler sees it through `constrainedDemand`).
      let candidate: ReturnType<FairQueue<Waiter>['ordered']>[number] | undefined;
      let lease: SlotLease | null = null;
      const refused = new Set<string>();
      for (const entry of mq.queue.ordered(now)) {
        if (!this.eligible(entry.payload)) continue;
        const constraint = entry.payload.request.constraint;
        const key = constraint ? constraintKey(constraint) : '';
        if (refused.has(key)) continue;
        lease = constraint ? this.slots.tryAcquire(modelId, constraint) : this.slots.tryAcquire(modelId);
        if (lease) {
          candidate = entry;
          break;
        }
        // No slot for an unconstrained job means no free slot at all.
        if (!constraint) break;
        refused.add(key);
      }
      if (!candidate || !lease) break;
      const bound = lease;
      mq.queue.next(now, (entry) => entry.id === (candidate as { id: string }).id);
      const waiter = candidate.payload;
      clearTimeout(waiter.timer);
      const counters = this.countersOf(waiter.request);
      mq.running += 1;
      for (const subject of counters) this.runningBySubject.set(subject, (this.runningBySubject.get(subject) ?? 0) + 1);
      let released = false;
      waiter.resolve({
        ...bound,
        release: () => {
          if (released) return;
          released = true;
          mq.running -= 1;
          for (const subject of counters) {
            const left = (this.runningBySubject.get(subject) ?? 1) - 1;
            if (left <= 0) this.runningBySubject.delete(subject);
            else this.runningBySubject.set(subject, left);
          }
          bound.release();
          // Another model may hold waiters of this subject that were blocked by its concurrency limit.
          for (const other of this.queues.keys()) this.dispatch(other);
          this.afterChange(modelId);
        },
      });
    }
    this.afterChange(modelId);
  }

  /**
   * Move a waiting request (an admin action on the queue page): `top` puts it first in its model's queue, ahead of
   * every class; `cls` moves it to that class as a new arrival there. Its wait deadline is only ever extended (to its
   * new class's `max_wait_s`, counted from admission), never shortened. A request that holds a key at its concurrency
   * limit, or a GPU constraint no free slot meets, still waits for that: this changes order, not the rules.
   * Returns the new 1-based position (0 when it was bound to a slot at once), or null when nothing with this id waits.
   */
  reprioritise(requestId: string, change: { cls?: PriorityClass; top?: boolean }): number | null {
    for (const [modelId, mq] of this.queues) {
      const before = mq.queue.get(requestId);
      if (!before) continue;
      const entry = mq.queue.reprioritise(requestId, change, this.clock());
      if (!entry) return null;
      const waiter = entry.payload;
      if (waiter.request.cls !== entry.cls) waiter.request = { ...waiter.request, cls: entry.cls };
      const deadline = entry.enqueuedAt + this.settings().queue.max_wait_s[entry.cls] * 1000;
      if (deadline > waiter.deadline) {
        clearTimeout(waiter.timer);
        waiter.deadline = deadline;
        waiter.timer = setTimeout(waiter.expire, Math.max(0, deadline - this.clock()));
        waiter.timer.unref();
      }
      this.dispatch(modelId);
      return mq.queue.position(requestId, this.clock());
    }
    return null;
  }

  /** Reject every waiter of a model (it cannot be served: its replica failed and nothing else is coming). */
  failModel(modelId: string, message: string): void {
    const mq = this.queues.get(modelId);
    if (!mq) return;
    for (const entry of mq.queue.ordered(this.clock())) {
      mq.queue.remove(entry.id);
      clearTimeout(entry.payload.timer);
      entry.payload.reject(new ApiError(503, 'model_unavailable', message, { retryAfterS: 30 }));
    }
    this.afterChange(modelId);
  }

  private afterChange(modelId: string): void {
    const mq = this.queues.get(modelId);
    if (!mq) return;
    const ordered = mq.queue.ordered(this.clock());
    ordered.forEach((entry, index) => {
      const waiter = entry.payload;
      if (waiter.lastPosition === index + 1) return;
      waiter.lastPosition = index + 1;
      for (const listener of waiter.listeners) listener(index + 1);
    });
    this.emit('demand', this.demand(modelId));
    if (this.waitingTotal() === 0) this.stopTicker();
  }

  private waitingTotal(): number {
    let total = 0;
    for (const mq of this.queues.values()) total += mq.queue.size;
    return total;
  }

  /** While anything waits, re-evaluate once a second: aging moves entries, and the scheduler wants fresh wait times. */
  private ensureTicker(): void {
    if (this.ticker || this.waitingTotal() === 0) return;
    this.ticker = setInterval(() => {
      for (const modelId of this.queues.keys()) this.dispatch(modelId);
    }, 1000);
    this.ticker.unref();
  }

  private stopTicker(): void {
    if (this.ticker) clearInterval(this.ticker);
    this.ticker = null;
  }

  demand(modelId: string): DemandSignal {
    const mq = this.queues.get(modelId);
    const now = this.clock();
    const ordered = mq ? mq.queue.ordered(now) : [];
    const byClass = { interactive: 0, standard: 0, batch: 0 };
    let topRank: number | null = null;
    for (const entry of ordered) {
      byClass[entry.effective] += 1;
      const rank = queueRank(entry.effective, entry.rank ?? 0);
      if (topRank === null || rank < topRank) topRank = rank;
    }
    const oldest = ordered.reduce((min, entry) => Math.min(min, entry.enqueuedAt), now);
    return {
      model: modelId,
      waiting: ordered.length,
      waiting_by_class: byClass,
      running: mq?.running ?? 0,
      free_slots: this.slots.freeSlots(modelId),
      oldest_wait_s: (now - oldest) / 1000,
      top_class: PRIORITY_CLASSES.find((cls) => byClass[cls] > 0) ?? null,
      top_rank: topRank,
    };
  }

  /** The waiting jobs of a model that carry a GPU constraint, grouped by constraint (for the scheduler). */
  constrainedDemand(modelId: string): ConstrainedDemand[] {
    const mq = this.queues.get(modelId);
    if (!mq || mq.queue.size === 0) return [];
    const now = this.clock();
    const groups = new Map<string, ConstrainedDemand & { oldest: number }>();
    for (const entry of mq.queue.ordered(now)) {
      const constraint = entry.payload.request.constraint;
      if (!constraint) continue;
      const key = constraintKey(constraint);
      const group = groups.get(key) ?? { constraint, waiting: 0, oldest_wait_s: 0, top_class: null, oldest: now };
      group.waiting += 1;
      group.oldest = Math.min(group.oldest, entry.enqueuedAt);
      group.oldest_wait_s = (now - group.oldest) / 1000;
      if (group.top_class === null || PRIORITY_CLASSES.indexOf(entry.effective) < PRIORITY_CLASSES.indexOf(group.top_class)) group.top_class = entry.effective;
      const rank = queueRank(entry.effective, entry.rank ?? 0);
      if (group.top_rank === undefined || group.top_rank === null || rank < group.top_rank) group.top_rank = rank;
      groups.set(key, group);
    }
    return [...groups.values()].map(({ oldest: _oldest, ...group }) => group);
  }

  snapshot(modelIds: readonly string[]): QueueSnapshot[] {
    const ids = new Set([...modelIds, ...this.queues.keys()]);
    const now = this.clock();
    return [...ids].map((modelId) => {
      const demand = this.demand(modelId);
      const ordered = this.queues.get(modelId)?.queue.ordered(now) ?? [];
      return {
        model: modelId,
        waiting: demand.waiting,
        running: demand.running,
        waiting_by_class: demand.waiting_by_class,
        capacity: this.slots.capacity(modelId),
        free_slots: demand.free_slots,
        oldest_wait_s: demand.oldest_wait_s,
        entries: ordered.map((entry, index) => ({
          request_id: entry.id,
          key_id: entry.keyId,
          class: entry.cls,
          effective_class: entry.effective,
          position: index + 1,
          waited_s: (now - entry.enqueuedAt) / 1000,
          route: entry.payload.request.route,
          account_id: entry.payload.request.account?.id ?? null,
          rank: entry.rank ?? 0,
        })),
      };
    });
  }

  running(subject: string): number {
    return this.runningBySubject.get(subject) ?? 0;
  }

  /** Requests and jobs an account has running now, across its sessions and keys. */
  runningOfAccount(userId: string): number {
    return this.runningBySubject.get(accountSubject(userId)) ?? 0;
  }

  /** Running requests per account (for the job queue page's "who is waiting"). */
  runningByAccount(): Map<string, number> {
    const out = new Map<string, number>();
    for (const [subject, count] of this.runningBySubject) if (subject.startsWith('account:')) out.set(subject.slice(8), count);
    return out;
  }

  /** Reject everything still waiting (shutdown). */
  close(): void {
    this.stopTicker();
    for (const [modelId, mq] of this.queues) {
      for (const entry of mq.queue.ordered(this.clock())) {
        mq.queue.remove(entry.id);
        clearTimeout(entry.payload.timer);
        entry.payload.reject(new ApiError(503, 'model_unavailable', 'the server is shutting down'));
      }
      this.queues.delete(modelId);
    }
  }
}

/** The concurrency counter of a whole account (sessions and keys together). */
function accountSubject(userId: string): string {
  return `account:${userId}`;
}

/** Canonical text of a constraint: two jobs with the same needs share one key. */
export function constraintKey(constraint: SlotConstraint): string {
  return JSON.stringify([[...new Set(constraint.exclude_gpus ?? [])].sort((a, b) => a - b), constraint.vram_mb ?? 0, constraint.min_free_vram_mb ?? 0, [...new Set(constraint.loras ?? [])].sort()]);
}

/** Is there anything in it? `{}` and `{ exclude_gpus: [] }` constrain nothing. */
export function isConstraining(constraint: SlotConstraint | null | undefined): constraint is SlotConstraint {
  return Boolean(constraint && ((constraint.exclude_gpus?.length ?? 0) > 0 || (constraint.vram_mb ?? 0) > 0 || (constraint.min_free_vram_mb ?? 0) > 0 || (constraint.loras?.length ?? 0) > 0));
}
