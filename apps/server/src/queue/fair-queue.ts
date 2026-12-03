import { PRIORITY_CLASSES, priorityRank, type PriorityClass } from '@moonpie/shared';

export interface QueueItem<T> {
  id: string;
  /** Fairness subject: requests of one key share its turn. */
  keyId: string;
  cls: PriorityClass;
  /** Share of service relative to other keys in the class. Default 1. */
  weight?: number;
  /**
   * Order inside a class, 0 first (the account's rank: the owner 0, others 5 by default). Compared after the class
   * and before fair turns, so a lower-ranked account's waiting work never goes ahead of a higher-ranked account's in
   * the same class. Default 0.
   */
  rank?: number;
  payload: T;
}

export interface QueueEntry<T> extends QueueItem<T> {
  /** Class after aging. */
  effective: PriorityClass;
  enqueuedAt: number;
  /** When the entry joined its current effective class. */
  classSince: number;
  /** Virtual start and finish times inside the effective class (start-time fair queueing). */
  start: number;
  finish: number;
  seq: number;
}

/** Seconds an entry waits in a class before it is promoted; 0 = never. */
export type AgingSeconds = Record<PriorityClass, number>;

/**
 * Priority classes with weighted fair queueing across keys inside each class, and aging.
 *
 * Order of service: higher class first; inside a class, lower account rank first (`rank`, the owner's 0 by default);
 * then lowest virtual finish time first, so a key that queues 100
 * requests does not push a key with 1 request behind all of them: they alternate. An entry that has waited
 * `aging[class]` seconds in a class is promoted one class and joins it as a new arrival there, so `batch` work is
 * delayed by busier classes but never starved.
 *
 * Pure data structure: time is passed in (milliseconds), nothing here reads a clock or sets a timer.
 */
export class FairQueue<T> {
  private readonly entries = new Map<string, QueueEntry<T>>();
  private readonly virtualTime: Record<PriorityClass, number> = { interactive: 0, standard: 0, batch: 0 };
  private readonly lastFinish: Record<PriorityClass, Map<string, number>> = {
    interactive: new Map(),
    standard: new Map(),
    batch: new Map(),
  };
  private seq = 0;

  constructor(private readonly aging: () => AgingSeconds) {}

  /** The entry with this id, or undefined (read only: change it through `reprioritise`). */
  get(id: string): Readonly<QueueEntry<T>> | undefined {
    return this.entries.get(id);
  }

  get size(): number {
    return this.entries.size;
  }

  has(id: string): boolean {
    return this.entries.has(id);
  }

  private stamp(entry: QueueEntry<T>, cls: PriorityClass, now: number): void {
    const weight = entry.weight && entry.weight > 0 ? entry.weight : 1;
    const start = Math.max(this.virtualTime[cls], this.lastFinish[cls].get(entry.keyId) ?? 0);
    entry.effective = cls;
    entry.classSince = now;
    entry.start = start;
    entry.finish = start + 1 / weight;
    this.lastFinish[cls].set(entry.keyId, entry.finish);
  }

  push(item: QueueItem<T>, now: number): QueueEntry<T> {
    if (this.entries.has(item.id)) throw new Error(`queue entry ${item.id} already exists`);
    this.seq += 1;
    const entry: QueueEntry<T> = { ...item, effective: item.cls, enqueuedAt: now, classSince: now, start: 0, finish: 0, seq: this.seq };
    this.stamp(entry, item.cls, now);
    this.entries.set(item.id, entry);
    return entry;
  }

  remove(id: string): QueueEntry<T> | undefined {
    const entry = this.entries.get(id);
    if (entry) this.entries.delete(id);
    if (this.entries.size === 0) this.resetVirtualTime();
    return entry;
  }

  /** With nothing queued there is no history worth keeping: forget per-key tags so the maps cannot grow forever. */
  private resetVirtualTime(): void {
    for (const cls of PRIORITY_CLASSES) {
      this.virtualTime[cls] = 0;
      this.lastFinish[cls].clear();
    }
  }

  /** Promote entries that have waited long enough. Oldest first, so promotions keep arrival order. */
  private age(now: number): void {
    const aging = this.aging();
    const waiting = [...this.entries.values()].sort((a, b) => a.seq - b.seq);
    for (const entry of waiting) {
      for (;;) {
        const rank = priorityRank(entry.effective);
        const afterMs = aging[entry.effective] * 1000;
        if (rank === 0 || afterMs <= 0 || now - entry.classSince < afterMs) break;
        const promotedAt = entry.classSince + afterMs;
        this.stamp(entry, PRIORITY_CLASSES[rank - 1] as PriorityClass, promotedAt);
      }
    }
  }

  private static compare<T>(a: QueueEntry<T>, b: QueueEntry<T>): number {
    // Ties in virtual time go to whoever joined the class first; a promoted entry joined at its promotion.
    return priorityRank(a.effective) - priorityRank(b.effective) || (a.rank ?? 0) - (b.rank ?? 0) || a.finish - b.finish || a.classSince - b.classSince || a.seq - b.seq;
  }

  /** Every waiting entry in the order it would be served. */
  ordered(now: number): QueueEntry<T>[] {
    this.age(now);
    return [...this.entries.values()].sort(FairQueue.compare);
  }

  /** Remove and return the first entry that `eligible` accepts (a key at its concurrency limit is skipped, not dropped). */
  next(now: number, eligible: (entry: QueueEntry<T>) => boolean = () => true): QueueEntry<T> | undefined {
    for (const entry of this.ordered(now)) {
      if (!eligible(entry)) continue;
      this.entries.delete(entry.id);
      this.virtualTime[entry.effective] = Math.max(this.virtualTime[entry.effective], entry.start);
      if (this.entries.size === 0) this.resetVirtualTime();
      return entry;
    }
    return undefined;
  }

  /**
   * Change where a waiting entry stands (an admin action). With `top`, the entry joins the highest class ahead of
   * everything waiting there now: its virtual finish time goes just below the smallest in that class. The key's own
   * fairness tag is left alone, so the key's other requests do not move with it. With `cls` (and no `top`), the entry
   * moves to that class and joins it as a new arrival, in its key's fair turn, like a request that came in now.
   * Returns the entry, or undefined when the id is not queued. Nothing else in the queue changes.
   */
  reprioritise(id: string, change: { cls?: PriorityClass; top?: boolean }, now: number): QueueEntry<T> | undefined {
    const entry = this.entries.get(id);
    if (!entry) return undefined;
    this.age(now);
    if (change.top) {
      const cls = PRIORITY_CLASSES[0] as PriorityClass;
      let minFinish = Infinity;
      for (const other of this.entries.values()) if (other !== entry && other.effective === cls) minFinish = Math.min(minFinish, other.finish);
      const finish = (Number.isFinite(minFinish) ? minFinish : this.virtualTime[cls] + 1) - 1;
      entry.cls = cls;
      entry.effective = cls;
      entry.classSince = now;
      entry.finish = finish;
      // First in line means ahead of every rank too.
      let minRank = entry.rank ?? 0;
      for (const other of this.entries.values()) if (other !== entry && other.effective === cls) minRank = Math.min(minRank, other.rank ?? 0);
      entry.rank = minRank;
      // Below the class's virtual time, so serving it never moves the clock forward for everyone else.
      entry.start = Math.min(finish, this.virtualTime[cls]);
      return entry;
    }
    if (change.cls && (change.cls !== entry.cls || change.cls !== entry.effective)) {
      entry.cls = change.cls;
      this.stamp(entry, change.cls, now);
    }
    return entry;
  }

  /** 1-based place in the service order, or 0 when the id is not queued. */
  position(id: string, now: number): number {
    return this.ordered(now).findIndex((entry) => entry.id === id) + 1;
  }
}
