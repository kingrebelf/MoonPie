/** Pure helpers of the admin job queue page: filtering, grouping by model, selection and labels. */
import type { AdminQueueCancelResult, AdminQueueJob, AdminQueueModel, AdminQueueSnapshot, PriorityClass } from '@moonpie/shared';

export type StateFilter = 'all' | 'waiting' | 'running';

export interface QueueFilter {
  state: StateFilter;
  /** Job kinds to show; empty shows every kind. */
  kinds: readonly string[];
  /** Words to find in the label, owner, model, op or id. */
  text: string;
  /** Show derived helper jobs (thumbnails, exports, bakes). */
  helpers: boolean;
}

export const DEFAULT_FILTER: QueueFilter = { state: 'all', kinds: [], text: '', helpers: true };

export const CLASS_INFO: Record<PriorityClass, { label: string; hint: string }> = {
  interactive: { label: 'Interactive', hint: 'Served first: someone is waiting for it right now.' },
  standard: { label: 'Standard', hint: 'The usual priority.' },
  batch: { label: 'Batch', hint: 'Runs when nothing more urgent waits; moves up on its own after a while.' },
};

export const isWaiting = (job: AdminQueueJob): boolean => job.state !== 'running';

export function ownerText(job: AdminQueueJob): string {
  if (job.owner.kind === 'system') return 'Server';
  return job.owner.name ?? `${job.owner.kind === 'key' ? 'key' : 'user'} ${job.owner.id ?? ''}`.trim();
}

/**
 * The account behind a job, when it says more than its owner does: a key's person, with their rank. Null for a
 * user's own job (the owner line already names them) and for work no account stands behind.
 */
export function accountText(job: AdminQueueJob): string | null {
  const account = job.owner.account;
  if (!account || job.owner.kind !== 'key') return null;
  return account.name ?? account.id;
}

export type WaitingAccount = NonNullable<AdminQueueSnapshot['accounts']>[number];

/** "Who is waiting" in serving order, with a label for each; empty when nobody waits or runs. */
export function waitingAccounts(snapshot: AdminQueueSnapshot | null | undefined): (WaitingAccount & { label: string })[] {
  return (snapshot?.accounts ?? []).map((row) => ({ ...row, label: row.account === null ? 'Keys and server work' : (row.name ?? 'Removed user') }));
}

/** A rank in words: 0 is first call. */
export function rankText(rank: number): string {
  return rank === 0 ? 'first call' : `rank ${rank}`;
}

/** What to call the job in a row: its name or prompt, else what it does. */
export function jobTitle(job: AdminQueueJob): string {
  if (job.incognito) return 'Private job (incognito)';
  return job.label ?? `${job.op.replace(/_/g, ' ')} job`;
}

export function matches(job: AdminQueueJob, filter: QueueFilter): boolean {
  if (filter.state === 'waiting' && !isWaiting(job)) return false;
  if (filter.state === 'running' && isWaiting(job)) return false;
  if (filter.kinds.length && !filter.kinds.includes(job.kind)) return false;
  if (!filter.helpers && job.hidden) return false;
  const text = filter.text.trim().toLowerCase();
  if (!text) return true;
  const hay = [job.id, job.model, job.op, job.kind, job.incognito ? '' : (job.label ?? ''), ownerText(job), job.owner.id ?? '', job.owner.account?.name ?? ''].join(' ').toLowerCase();
  return text.split(/\s+/).every((word) => hay.includes(word));
}

export interface ModelLane {
  model: string;
  /** Kind of the model's jobs (the first one's). */
  kind: string;
  stats: AdminQueueModel | null;
  running: AdminQueueJob[];
  /** In service order (queue position), then by age. */
  waiting: AdminQueueJob[];
}

/** Jobs grouped per model; busiest models first. Keeps the server's order inside each group. */
export function lanes(snapshot: AdminQueueSnapshot, filter: QueueFilter): ModelLane[] {
  const byModel = new Map<string, ModelLane>();
  for (const job of snapshot.jobs) {
    if (!matches(job, filter)) continue;
    let lane = byModel.get(job.model);
    if (!lane) {
      lane = { model: job.model, kind: job.kind, stats: snapshot.models.find((m) => m.model === job.model) ?? null, running: [], waiting: [] };
      byModel.set(job.model, lane);
    }
    (isWaiting(job) ? lane.waiting : lane.running).push(job);
  }
  const order = (job: AdminQueueJob): number => job.position ?? Number.MAX_SAFE_INTEGER;
  for (const lane of byModel.values()) lane.waiting.sort((a, b) => order(a) - order(b) || a.created_at - b.created_at);
  return [...byModel.values()].sort((a, b) => b.waiting.length + b.running.length - (a.waiting.length + a.running.length) || a.model.localeCompare(b.model));
}

/** Kinds present in the snapshot, with counts, for the filter chips. */
export function kindCounts(snapshot: AdminQueueSnapshot): { kind: string; count: number }[] {
  const counts = new Map<string, number>();
  for (const job of snapshot.jobs) counts.set(job.kind, (counts.get(job.kind) ?? 0) + 1);
  return [...counts].map(([kind, count]) => ({ kind, count })).sort((a, b) => b.count - a.count || a.kind.localeCompare(b.kind));
}

/** The selection without ids that are no longer in the queue (they finished or were cancelled). */
export function prune(selected: ReadonlySet<string>, snapshot: AdminQueueSnapshot): Set<string> {
  const live = new Set(snapshot.jobs.map((job) => job.id));
  const kept = new Set<string>();
  for (const id of selected) if (live.has(id)) kept.add(id);
  return kept.size === selected.size ? (selected as Set<string>) : kept;
}

/**
 * The selection limited to the jobs on screen: after a filter or search hides some, "Cancel N jobs" must not cancel
 * what the admin can no longer see. Returns the same set when nothing was dropped.
 */
export function keepShown(selected: ReadonlySet<string>, shownIds: readonly string[]): Set<string> {
  const shown = new Set(shownIds);
  const kept = new Set<string>();
  for (const id of selected) if (shown.has(id)) kept.add(id);
  return kept.size === selected.size ? (selected as Set<string>) : kept;
}

type CancelRow = AdminQueueCancelResult['results'][number];
/**
 * Cancel `ids` in parts of at most `max` (the server's bulk limit). A part that fails as a whole (network, 500) does
 * not hide the parts already done: its ids come back as failed with the reason, so the summary can say
 * "40 cancelled, 20 could not be".
 */
export async function cancelInParts(ids: readonly string[], max: number, cancelMany: (ids: readonly string[]) => Promise<AdminQueueCancelResult>, said: (e: unknown) => string): Promise<CancelRow[]> {
  const out: CancelRow[] = [];
  for (let i = 0; i < ids.length; i += max) {
    const part = ids.slice(i, i + max);
    try {
      out.push(...(await cancelMany(part)).results);
    } catch (e) {
      const error = said(e);
      out.push(...part.map((id) => ({ id, ok: false, state: null, error })));
    }
  }
  return out;
}

/** Add all of `ids` to the selection, or remove them all when every one is already in it. */
export function toggleAll(selected: ReadonlySet<string>, ids: readonly string[]): Set<string> {
  const next = new Set(selected);
  const all = ids.length > 0 && ids.every((id) => next.has(id));
  for (const id of ids) {
    if (all) next.delete(id);
    else next.add(id);
  }
  return next;
}

/** Age in a short form: `42 s`, `3 min`, `1 h 5 min`. */
export function shortAge(seconds: number): string {
  const s = Math.max(0, Math.floor(seconds));
  if (s < 60) return `${s} s`;
  const m = Math.floor(s / 60);
  if (m < 60) return `${m} min`;
  const h = Math.floor(m / 60);
  return m % 60 ? `${h} h ${m % 60} min` : `${h} h`;
}

/** One line for a bulk cancel's answer. */
export function cancelSummary(results: readonly { ok: boolean }[]): { title: string; ok: boolean } {
  const done = results.filter((r) => r.ok).length;
  const failed = results.length - done;
  if (!failed) return { title: done === 1 ? 'Job cancelled' : `${done} jobs cancelled`, ok: true };
  if (!done) return { title: failed === 1 ? 'The job could not be cancelled' : `None of the ${failed} jobs could be cancelled`, ok: false };
  return { title: `${done} cancelled, ${failed} could not be`, ok: false };
}

/** A "cancel all waiting" inside its Undo window, as the page shows it. */
export interface PendingCancel {
  batch: string;
  ids: string[];
  /** Unix seconds (server clock) when it runs. */
  at: number;
  /** "for flux-dev", "from alice". */
  what: string;
}

/** Seconds left of an Undo window, never below 0, given the server's and the browser's clocks. */
export function undoLeft(pending: Pick<PendingCancel, 'at'>, serverNow: number): number {
  return Math.max(0, Math.ceil(pending.at - serverNow));
}

/** The line of the Undo bar: "3 waiting jobs for flux-dev will be cancelled in 8 s". */
export function pendingCancelText(pending: Pick<PendingCancel, 'ids' | 'what'>, left: number): string {
  const n = pending.ids.length;
  return `${n === 1 ? '1 waiting job' : `${n} waiting jobs`} ${pending.what} ${left > 0 ? `will be cancelled in ${left} s` : n === 1 ? 'is being cancelled' : 'are being cancelled'}`;
}
