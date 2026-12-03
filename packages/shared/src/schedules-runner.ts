/**
 * The schedule runner core: one timer that sleeps until the next due time, fires runs, applies the overlap,
 * missed-run, retry and timeout policies, and caps how many scheduled runs go at once. Pure TypeScript with the
 * store, the clock and the executor injected, so the server (SQLite, agents sessions) and the desktop app (a JSON
 * file, the local harness) run exactly the same policy code, and tests drive it with a simulated clock.
 */
import type { AgentUsage } from './agents.js';
import { jitterMs, nextRunTime, runsBetween } from './schedules-engine.js';
import type { SchedulePolicies, ScheduleRun, ScheduleRunReason, ScheduleRunStatus, ScheduleTiming } from './schedules.js';

/** A run as stored (the API adds `links`). */
export type ScheduleRunRecord = Omit<ScheduleRun, 'links'>;

/** What the runner needs to know about a schedule. Times are epoch seconds, like the API. */
export interface RunnerSchedule {
  id: string;
  owner: string;
  enabled: boolean;
  timing: ScheduleTiming;
  policies: SchedulePolicies;
  next_run_at: number | null;
  next_fire_at: number | null;
  run_count: number;
  failure_streak: number;
  created_at: number;
}

export interface RunnerScheduleState {
  next_run_at: number | null;
  next_fire_at: number | null;
  run_count: number;
  failure_streak: number;
  last_run?: { id: string; status: ScheduleRunStatus; finished_at: number | null; error: string | null };
}

/** Synchronous storage (SQLite on the server, memory + a JSON file on the desktop). */
export interface RunnerStore {
  /** Enabled schedules whose `next_fire_at` is at or before `nowS`. */
  dueSchedules(nowS: number): RunnerSchedule[];
  getSchedule(id: string): RunnerSchedule | null;
  saveScheduleState(id: string, state: RunnerScheduleState): void;
  /** Earliest `next_fire_at` of enabled schedules. */
  earliestFire(): number | null;
  insertRun(run: ScheduleRunRecord): void;
  saveRun(run: ScheduleRunRecord): void;
  getRun(id: string): ScheduleRunRecord | null;
  /** Runs in these states, all schedules (or one), ordered by `queued_at`. */
  runsInStatus(statuses: readonly ScheduleRunStatus[], scheduleId?: string): ScheduleRunRecord[];
}

export interface RunnerClock {
  now(): number;
  setTimeout(fn: () => void, ms: number): unknown;
  clearTimeout(handle: unknown): void;
}

export const realClock: RunnerClock = {
  now: () => Date.now(),
  setTimeout: (fn, ms) => {
    const handle = setTimeout(fn, ms) as unknown as { unref?: () => void };
    handle.unref?.();
    return handle;
  },
  clearTimeout: (handle) => clearTimeout(handle as ReturnType<typeof setTimeout>),
};

export interface ExecutionContext {
  run: ScheduleRunRecord;
  schedule: RunnerSchedule;
  /** Aborts on timeout, cancel and shutdown. */
  signal: AbortSignal;
  /** Record progress early (the session id, so the UI can link to it while the run goes). */
  update(patch: Partial<Pick<ScheduleRunRecord, 'session_id' | 'project_id' | 'session_ids' | 'usage' | 'turns'>>): void;
}

export interface ExecutionOutcome {
  status: 'succeeded' | 'failed' | 'cancelled';
  final_text?: string;
  error?: string | null;
  usage?: AgentUsage | null;
  turns?: number;
  session_id?: string | null;
  project_id?: string | null;
  session_ids?: string[];
}

export interface RunnerLimits {
  /** Scheduled runs at once (all schedules). */
  maxConcurrent: number;
  /** A run this late still counts as on time. */
  missedGraceS: number;
}

export interface ScheduleRunnerOptions {
  store: RunnerStore;
  clock?: RunnerClock;
  limits: () => RunnerLimits;
  execute: (context: ExecutionContext) => Promise<ExecutionOutcome>;
  /** Any change to a run. */
  onRun?: (run: ScheduleRunRecord) => void;
  /** A schedule's state changed (next run, streak, last run). */
  onSchedule?: (scheduleId: string) => void;
  /** A run reached its final state (no retry follows). Notifications hang here. */
  onFinished?: (run: ScheduleRunRecord, schedule: RunnerSchedule) => void;
  newId?: () => string;
  /** What to say when shutdown cuts a run short. */
  stopReason?: string;
  log?: (level: 'info' | 'warn' | 'error', message: string, detail?: Record<string, unknown>) => void;
}

export const FINAL_TEXT_LIMIT = 8000;
/** After a timeout or cancel the executor gets this long to wind down before the run is closed regardless. */
const ABORT_GRACE_MS = 30_000;
/** The timer never sleeps longer than this (clock changes, missed wakes). */
const MAX_SLEEP_MS = 3_600_000;

interface Active {
  run: ScheduleRunRecord;
  schedule: RunnerSchedule;
  abort: AbortController;
  reason: 'timeout' | 'cancelled' | 'stopping' | null;
  timers: unknown[];
  done: boolean;
  settled: Promise<void>;
}

function randomId(): string {
  const bytes = new Uint8Array(10);
  globalThis.crypto.getRandomValues(bytes);
  return `run_${Array.from(bytes, (byte) => byte.toString(16).padStart(2, '0')).join('')}`;
}

/** Wait before retry number `attempt` (1 = the first retry). */
export function retryDelayS(policies: Pick<SchedulePolicies, 'retry_backoff_s'>, attempt: number): number {
  return Math.min(3600, policies.retry_backoff_s * 2 ** Math.max(0, attempt - 1));
}

/** The next nominal time and its jittered fire time, in seconds. */
export function nextState(schedule: Pick<RunnerSchedule, 'id' | 'timing' | 'created_at'>, afterMs: number, runsSoFar: number): { next_run_at: number | null; next_fire_at: number | null } {
  const next = nextRunTime(schedule.timing, afterMs, { runsSoFar, createdAtMs: schedule.created_at * 1000 });
  if (next === null) return { next_run_at: null, next_fire_at: null };
  return { next_run_at: next / 1000, next_fire_at: (next + jitterMs(schedule.id, next, schedule.timing.jitter_s)) / 1000 };
}

export class ScheduleRunner {
  private readonly clock: RunnerClock;
  private readonly active = new Map<string, Active>();
  private timer: unknown = null;
  private ticking = false;
  private again = false;
  private stopping = false;
  private started = false;

  constructor(private readonly options: ScheduleRunnerOptions) {
    this.clock = options.clock ?? realClock;
  }

  private get store(): RunnerStore {
    return this.options.store;
  }

  private nowS(): number {
    return this.clock.now() / 1000;
  }

  private newId(): string {
    return (this.options.newId ?? randomId)();
  }

  private emitRun(run: ScheduleRunRecord): void {
    try {
      this.options.onRun?.(run);
    } catch (error) {
      this.options.log?.('warn', 'a run listener failed', { error: String(error) });
    }
  }

  private emitSchedule(id: string): void {
    try {
      this.options.onSchedule?.(id);
    } catch (error) {
      this.options.log?.('warn', 'a schedule listener failed', { error: String(error) });
    }
  }

  // ---- lifecycle ----

  /** Pick up after the last process: runs it left `running` are failed (and retried per policy), then tick. */
  start(): void {
    if (this.started) return;
    this.started = true;
    this.stopping = false;
    for (const run of this.store.runsInStatus(['running'])) {
      const schedule = this.store.getSchedule(run.schedule_id);
      this.close(run, schedule, { status: 'failed', error: `interrupted: ${this.options.stopReason ?? 'the server stopped'} during the run` });
    }
    this.wake();
  }

  /** Abort what runs (it is recorded as interrupted and retried per policy at the next start). */
  async stop(): Promise<void> {
    this.stopping = true;
    this.started = false;
    if (this.timer !== null) this.clock.clearTimeout(this.timer);
    this.timer = null;
    const settling = [...this.active.values()].map((entry) => {
      entry.reason ??= 'stopping';
      entry.abort.abort(new Error('stopping'));
      return entry.settled;
    });
    await Promise.allSettled(settling);
  }

  get isRunning(): boolean {
    return this.started && !this.stopping;
  }

  /** Runs executing now (in this process). */
  running(scheduleId?: string): number {
    if (scheduleId === undefined) return this.active.size;
    let count = 0;
    for (const entry of this.active.values()) if (entry.schedule.id === scheduleId) count += 1;
    return count;
  }

  /** Look at the store again now (after a create, an edit, a resume, a finished run). */
  wake(): void {
    if (!this.started || this.stopping) return;
    if (this.ticking) {
      this.again = true;
      return;
    }
    this.ticking = true;
    try {
      do {
        this.again = false;
        this.tick();
      } while (this.again);
    } finally {
      this.ticking = false;
    }
    this.arm();
  }

  // ---- schedule state ----

  /** Recompute a schedule's next run from now (after create, edit or resume). Returns the new state. */
  reschedule(scheduleId: string): RunnerScheduleState | null {
    const schedule = this.store.getSchedule(scheduleId);
    if (!schedule) return null;
    const state: RunnerScheduleState = {
      ...nextState(schedule, this.clock.now(), schedule.run_count),
      run_count: schedule.run_count,
      failure_streak: schedule.failure_streak,
    };
    this.store.saveScheduleState(schedule.id, state);
    this.emitSchedule(schedule.id);
    this.wake();
    return state;
  }

  // ---- the loop ----

  private tick(): void {
    const nowMs = this.clock.now();
    for (const schedule of this.store.dueSchedules(nowMs / 1000)) {
      try {
        this.handleDue(schedule, nowMs);
      } catch (error) {
        this.options.log?.('error', 'could not fire a schedule', { schedule: schedule.id, error: String(error) });
      }
    }
    this.dispatch(nowMs);
  }

  private arm(): void {
    if (this.timer !== null) this.clock.clearTimeout(this.timer);
    this.timer = null;
    if (!this.started || this.stopping) return;
    const nowS = this.nowS();
    let wakeAt = this.store.earliestFire();
    for (const run of this.store.runsInStatus(['queued'])) {
      if (run.not_before !== null && run.not_before > nowS && (wakeAt === null || run.not_before < wakeAt)) wakeAt = run.not_before;
    }
    const delay = wakeAt === null ? MAX_SLEEP_MS : Math.min(MAX_SLEEP_MS, Math.max(0, Math.ceil(wakeAt * 1000 - this.clock.now())));
    this.timer = this.clock.setTimeout(() => {
      this.timer = null;
      this.wake();
    }, delay);
  }

  private handleDue(schedule: RunnerSchedule, nowMs: number): void {
    if (schedule.next_run_at === null || schedule.next_fire_at === null) return;
    const nominalMs = schedule.next_run_at * 1000;
    const lateMs = nowMs - schedule.next_fire_at * 1000;
    const graceMs = this.options.limits().missedGraceS * 1000;
    let runs = schedule.run_count;
    let after = nominalMs;
    if (lateMs <= graceMs) {
      if (this.fire(schedule, nominalMs, 'scheduled', false)) runs += 1;
    } else {
      const policies = schedule.policies;
      const missed = [nominalMs, ...runsBetween(schedule.timing, nominalMs, nowMs, 999, { runsSoFar: runs + 1, createdAtMs: schedule.created_at * 1000 })];
      const count = missed.length >= 1000 ? '1000 or more' : String(missed.length);
      const last = missed.at(-1) as number;
      after = Math.max(nowMs, last);
      const what = `${count} run${missed.length === 1 ? '' : 's'} fell due while ${this.options.stopReason === 'the app closed' ? 'the app was closed' : 'the server was not running'}`;
      if (policies.missed === 'skip') {
        this.record(schedule, last, 'missed', 'skipped', `${what}; skipped (missed-run policy "skip")`);
      } else if (policies.missed === 'run_once') {
        if (this.fire(schedule, last, 'missed', false)) runs += 1;
      } else {
        const take = missed.slice(-policies.missed_cap);
        if (missed.length > take.length) this.record(schedule, missed[0] as number, 'missed', 'skipped', `${what}; only the last ${take.length} are run (missed_cap)`);
        for (const at of take) if (this.fire(schedule, at, 'missed', true)) runs += 1;
      }
    }
    const state: RunnerScheduleState = { ...nextState(schedule, after, runs), run_count: runs, failure_streak: schedule.failure_streak };
    this.store.saveScheduleState(schedule.id, state);
    this.emitSchedule(schedule.id);
  }

  private newRun(schedule: RunnerSchedule, scheduledForMs: number | null, reason: ScheduleRunReason, status: ScheduleRunStatus, attempt = 1): ScheduleRunRecord {
    const nowS = this.nowS();
    return {
      id: this.newId(),
      schedule_id: schedule.id,
      reason,
      scheduled_for: scheduledForMs === null ? null : scheduledForMs / 1000,
      attempt,
      status,
      queued_at: nowS,
      not_before: null,
      started_at: null,
      finished_at: status === 'skipped' ? nowS : null,
      session_id: null,
      project_id: null,
      session_ids: [],
      usage: null,
      turns: 0,
      final_text: '',
      error: null,
      notifications: {},
    };
  }

  private record(schedule: RunnerSchedule, scheduledForMs: number, reason: ScheduleRunReason, status: ScheduleRunStatus, error: string): ScheduleRunRecord {
    const run = this.newRun(schedule, scheduledForMs, reason, status);
    run.error = error;
    this.store.insertRun(run);
    this.emitRun(run);
    return run;
  }

  /** Apply the overlap policy and queue a run. False when it was skipped. */
  private fire(schedule: RunnerSchedule, scheduledForMs: number | null, reason: ScheduleRunReason, bypassOverlap: boolean): boolean {
    if (!bypassOverlap) {
      const open = this.store.runsInStatus(['queued', 'running'], schedule.id);
      const policies = schedule.policies;
      let skip: string | null = null;
      if (policies.overlap === 'skip' && open.length > 0) skip = 'the previous run was still going (overlap policy "skip")';
      else if (policies.overlap === 'queue' && open.some((run) => run.status === 'queued')) skip = 'a run was already waiting (overlap policy "queue" keeps at most one)';
      else if (policies.overlap === 'parallel' && open.length >= policies.max_parallel) skip = `${open.length} runs were already going (overlap policy "parallel", at most ${policies.max_parallel})`;
      if (skip) {
        this.record(schedule, scheduledForMs ?? this.clock.now(), reason, 'skipped', skip);
        return false;
      }
    }
    const run = this.newRun(schedule, scheduledForMs, reason, 'queued');
    this.store.insertRun(run);
    this.emitRun(run);
    return true;
  }

  /** "Run now": queued at once, whatever the overlap policy; one schedule's runs still go one at a time (or up to `max_parallel`). */
  runNow(scheduleId: string): ScheduleRunRecord | null {
    const schedule = this.store.getSchedule(scheduleId);
    if (!schedule) return null;
    const run = this.newRun(schedule, null, 'manual', 'queued');
    this.store.insertRun(run);
    this.emitRun(run);
    this.wake();
    return run;
  }

  private dispatch(nowMs: number): void {
    if (this.stopping) return;
    const limits = this.options.limits();
    for (const run of this.store.runsInStatus(['queued'])) {
      if (this.active.size >= limits.maxConcurrent) break;
      if (run.not_before !== null && run.not_before * 1000 > nowMs) continue;
      const schedule = this.store.getSchedule(run.schedule_id);
      if (!schedule) {
        run.status = 'cancelled';
        run.error = 'the schedule was deleted';
        run.finished_at = nowMs / 1000;
        this.store.saveRun(run);
        this.emitRun(run);
        continue;
      }
      const perSchedule = schedule.policies.overlap === 'parallel' ? schedule.policies.max_parallel : 1;
      if (this.running(schedule.id) >= perSchedule) continue;
      this.startRun(run, schedule);
    }
  }

  private startRun(run: ScheduleRunRecord, schedule: RunnerSchedule): void {
    run.status = 'running';
    run.started_at = this.nowS();
    this.store.saveRun(run);
    this.emitRun(run);
    const abort = new AbortController();
    const entry: Active = { run, schedule, abort, reason: null, timers: [], done: false, settled: Promise.resolve() };
    this.active.set(run.id, entry);
    const timeoutMs = schedule.policies.timeout_s * 1000;
    entry.timers.push(
      this.clock.setTimeout(() => {
        if (entry.done) return;
        entry.reason ??= 'timeout';
        abort.abort(new Error('timed out'));
        // An executor that ignores the abort does not keep the run open for ever.
        entry.timers.push(this.clock.setTimeout(() => this.finish(entry, { status: 'failed', error: 'the agent did not stop after the timeout' }), ABORT_GRACE_MS));
      }, timeoutMs),
    );
    let execution: Promise<ExecutionOutcome>;
    try {
      execution = this.options.execute({
        run,
        schedule,
        signal: abort.signal,
        update: (patch) => {
          if (entry.done) return;
          Object.assign(run, patch);
          this.store.saveRun(run);
          this.emitRun(run);
        },
      });
    } catch (error) {
      execution = Promise.reject(error);
    }
    entry.settled = execution.then(
      (outcome) => this.finish(entry, outcome),
      (error: unknown) => this.finish(entry, { status: 'failed', error: error instanceof Error ? error.message : String(error) }),
    );
  }

  /** Cancel one run: a queued one at once, a running one through its abort signal. False when it is not open. */
  cancelRun(runId: string): boolean {
    const entry = this.active.get(runId);
    if (entry) {
      entry.reason ??= 'cancelled';
      entry.abort.abort(new Error('cancelled'));
      entry.timers.push(this.clock.setTimeout(() => this.finish(entry, { status: 'cancelled', error: 'cancelled' }), ABORT_GRACE_MS));
      return true;
    }
    const run = this.store.getRun(runId);
    if (!run || run.status !== 'queued') return false;
    run.status = 'cancelled';
    run.error = 'cancelled before it started';
    run.finished_at = this.nowS();
    this.store.saveRun(run);
    this.emitRun(run);
    return true;
  }

  /** Cancel the waiting runs of a schedule (pause); with `running`, also abort the ones going (delete). */
  cancelSchedule(scheduleId: string, options: { running?: boolean; reason?: string } = {}): number {
    let count = 0;
    for (const run of this.store.runsInStatus(['queued'], scheduleId)) {
      run.status = 'cancelled';
      run.error = options.reason ?? 'cancelled';
      run.finished_at = this.nowS();
      this.store.saveRun(run);
      this.emitRun(run);
      count += 1;
    }
    if (options.running) {
      for (const entry of this.active.values()) {
        if (entry.schedule.id !== scheduleId) continue;
        entry.reason ??= 'cancelled';
        entry.abort.abort(new Error(options.reason ?? 'cancelled'));
        entry.timers.push(this.clock.setTimeout(() => this.finish(entry, { status: 'cancelled', error: options.reason ?? 'cancelled' }), ABORT_GRACE_MS));
        count += 1;
      }
    }
    return count;
  }

  private finish(entry: Active, outcome: ExecutionOutcome): void {
    if (entry.done) return;
    entry.done = true;
    for (const timer of entry.timers) this.clock.clearTimeout(timer);
    this.active.delete(entry.run.id);
    const run = entry.run;
    if (outcome.final_text !== undefined) run.final_text = outcome.final_text.slice(0, FINAL_TEXT_LIMIT);
    if (outcome.usage !== undefined) run.usage = outcome.usage;
    if (outcome.turns !== undefined) run.turns = outcome.turns;
    if (outcome.session_id !== undefined) run.session_id = outcome.session_id;
    if (outcome.project_id !== undefined) run.project_id = outcome.project_id;
    if (outcome.session_ids !== undefined) run.session_ids = outcome.session_ids;
    let status: ScheduleRunStatus = outcome.status;
    let error = outcome.error ?? null;
    if (entry.reason === 'timeout') {
      status = 'timed_out';
      error = `the run took longer than its limit of ${entry.schedule.policies.timeout_s} s and was stopped`;
    } else if (entry.reason === 'stopping') {
      status = 'failed';
      error = `interrupted: ${this.options.stopReason ?? 'the server stopped'} during the run`;
    } else if (entry.reason === 'cancelled') {
      status = 'cancelled';
      error ??= 'cancelled';
    }
    if (status === 'succeeded') error = null;
    const schedule = this.store.getSchedule(run.schedule_id) ?? entry.schedule;
    this.close(run, this.store.getSchedule(run.schedule_id) ? schedule : null, { status, error });
    if (!this.stopping) this.wake();
  }

  /** Record a finished attempt; queue a retry or settle the schedule's streak and notify. */
  private close(run: ScheduleRunRecord, schedule: RunnerSchedule | null, result: { status: ScheduleRunStatus; error: string | null }): void {
    run.status = result.status;
    run.error = result.error;
    run.finished_at = this.nowS();
    this.store.saveRun(run);
    this.emitRun(run);
    if (!schedule) return;
    const failed = run.status === 'failed' || run.status === 'timed_out';
    if (failed && run.attempt <= schedule.policies.retries && schedule.enabled) {
      const retry = this.newRun(schedule, run.scheduled_for === null ? null : run.scheduled_for * 1000, 'retry', 'queued', run.attempt + 1);
      retry.not_before = this.nowS() + retryDelayS(schedule.policies, run.attempt);
      this.store.insertRun(retry);
      this.emitRun(retry);
      return;
    }
    const streak = run.status === 'succeeded' ? 0 : failed ? schedule.failure_streak + 1 : schedule.failure_streak;
    const current = this.store.getSchedule(schedule.id) ?? schedule;
    this.store.saveScheduleState(schedule.id, {
      next_run_at: current.next_run_at,
      next_fire_at: current.next_fire_at,
      run_count: current.run_count,
      failure_streak: streak,
      last_run: { id: run.id, status: run.status, finished_at: run.finished_at, error: run.error },
    });
    this.emitSchedule(schedule.id);
    try {
      this.options.onFinished?.(run, { ...current, failure_streak: streak });
    } catch (error) {
      this.options.log?.('warn', 'a finished-run listener failed', { error: String(error) });
    }
  }
}

// ---- an in-memory store (tests, and the desktop app's local schedules persisted as JSON) ----

export interface MemoryStoreSnapshot {
  schedules: (RunnerSchedule & Record<string, unknown>)[];
  runs: ScheduleRunRecord[];
}

/** A `RunnerStore` over plain objects. `S` may carry more fields (name, task, notify ...); they are kept as they are. */
export class MemoryRunnerStore<S extends RunnerSchedule = RunnerSchedule> implements RunnerStore {
  readonly schedules = new Map<string, S & { last_run?: RunnerScheduleState['last_run'] }>();
  readonly runs = new Map<string, ScheduleRunRecord>();
  /** Called after every change (persist here). */
  onChange: (() => void) | null = null;

  constructor(snapshot?: { schedules: S[]; runs: ScheduleRunRecord[] }) {
    for (const schedule of snapshot?.schedules ?? []) this.schedules.set(schedule.id, schedule);
    for (const run of snapshot?.runs ?? []) this.runs.set(run.id, run);
  }

  private changed(): void {
    this.onChange?.();
  }

  snapshot(): { schedules: S[]; runs: ScheduleRunRecord[] } {
    return { schedules: [...this.schedules.values()], runs: [...this.runs.values()] };
  }

  putSchedule(schedule: S): void {
    this.schedules.set(schedule.id, schedule);
    this.changed();
  }

  deleteSchedule(id: string): void {
    this.schedules.delete(id);
    for (const [runId, run] of this.runs) if (run.schedule_id === id) this.runs.delete(runId);
    this.changed();
  }

  dueSchedules(nowS: number): RunnerSchedule[] {
    return [...this.schedules.values()].filter((schedule) => schedule.enabled && schedule.next_fire_at !== null && schedule.next_fire_at <= nowS).sort((a, b) => (a.next_fire_at as number) - (b.next_fire_at as number));
  }

  getSchedule(id: string): S | null {
    return this.schedules.get(id) ?? null;
  }

  saveScheduleState(id: string, state: RunnerScheduleState): void {
    const schedule = this.schedules.get(id);
    if (!schedule) return;
    Object.assign(schedule, state);
    this.changed();
  }

  earliestFire(): number | null {
    let earliest: number | null = null;
    for (const schedule of this.schedules.values()) {
      if (schedule.enabled && schedule.next_fire_at !== null && (earliest === null || schedule.next_fire_at < earliest)) earliest = schedule.next_fire_at;
    }
    return earliest;
  }

  insertRun(run: ScheduleRunRecord): void {
    this.runs.set(run.id, { ...run });
    this.changed();
  }

  saveRun(run: ScheduleRunRecord): void {
    this.runs.set(run.id, { ...run });
    this.changed();
  }

  getRun(id: string): ScheduleRunRecord | null {
    const run = this.runs.get(id);
    return run ? { ...run } : null;
  }

  runsInStatus(statuses: readonly ScheduleRunStatus[], scheduleId?: string): ScheduleRunRecord[] {
    return [...this.runs.values()]
      .filter((run) => statuses.includes(run.status) && (scheduleId === undefined || run.schedule_id === scheduleId))
      .sort((a, b) => a.queued_at - b.queued_at || a.id.localeCompare(b.id))
      .map((run) => ({ ...run }));
  }

  /** Runs of one schedule, newest first. */
  runsOf(scheduleId: string, limit = 100): ScheduleRunRecord[] {
    return [...this.runs.values()].filter((run) => run.schedule_id === scheduleId).sort((a, b) => b.queued_at - a.queued_at || b.id.localeCompare(a.id)).slice(0, limit);
  }

  /** Keep the newest `keep` finished runs per schedule. */
  prune(keep: number): void {
    const bySchedule = new Map<string, ScheduleRunRecord[]>();
    for (const run of this.runs.values()) {
      if (run.status === 'queued' || run.status === 'running') continue;
      const list = bySchedule.get(run.schedule_id) ?? [];
      list.push(run);
      bySchedule.set(run.schedule_id, list);
    }
    let removed = false;
    for (const list of bySchedule.values()) {
      list.sort((a, b) => b.queued_at - a.queued_at);
      for (const run of list.slice(keep)) {
        this.runs.delete(run.id);
        removed = true;
      }
    }
    if (removed) this.changed();
  }
}
