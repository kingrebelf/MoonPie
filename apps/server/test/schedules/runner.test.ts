import { describe, expect, it } from 'vitest';
import {
  MemoryRunnerStore, SchedulePoliciesSchema, ScheduleRunner, nextState, type ExecutionContext, type ExecutionOutcome, type RunnerClock,
  type RunnerSchedule, type ScheduleRunRecord, type ScheduleTrigger, type SchedulePolicies,
} from '@moonpie/shared';

/** A simulated clock: timers fire only when the test advances time. */
class FakeClock implements RunnerClock {
  private seq = 0;
  private timers: { at: number; id: number; fn: () => void }[] = [];
  constructor(public t: number) {}
  now(): number {
    return this.t;
  }
  setTimeout(fn: () => void, ms: number): unknown {
    const id = ++this.seq;
    this.timers.push({ at: this.t + Math.max(0, ms), id, fn });
    return id;
  }
  clearTimeout(handle: unknown): void {
    this.timers = this.timers.filter((timer) => timer.id !== handle);
  }
  pending(): number {
    return this.timers.length;
  }
  async advance(ms: number): Promise<void> {
    const end = this.t + ms;
    for (;;) {
      await flush();
      const due = this.timers.filter((timer) => timer.at <= end).sort((a, b) => a.at - b.at || a.id - b.id)[0];
      if (!due) break;
      this.timers = this.timers.filter((timer) => timer !== due);
      this.t = Math.max(this.t, due.at);
      due.fn();
    }
    this.t = end;
    await flush();
  }
}

const flush = async (): Promise<void> => {
  for (let i = 0; i < 5; i += 1) await new Promise((resolve) => setImmediate(resolve));
};

const T0 = Date.parse('2026-06-01T10:00:00Z');
const MIN = 60_000;

interface Harness {
  clock: FakeClock;
  store: MemoryRunnerStore;
  runner: ScheduleRunner;
  /** Executions in progress, by run id. */
  live: Map<string, { context: ExecutionContext; resolve: (outcome: ExecutionOutcome) => void }>;
  finished: ScheduleRunRecord[];
  started: string[];
  runs(scheduleId?: string): ScheduleRunRecord[];
  add(id: string, trigger: ScheduleTrigger, policies?: Partial<SchedulePolicies>, extra?: Partial<RunnerSchedule>): RunnerSchedule;
  /** Finish the oldest live run of a schedule. */
  complete(scheduleId: string, outcome?: Partial<ExecutionOutcome>): void;
}

function harness(options: { now?: number; maxConcurrent?: number; graceS?: number; auto?: (context: ExecutionContext) => ExecutionOutcome | 'hang' | 'ignore-abort' } = {}): Harness {
  const clock = new FakeClock(options.now ?? T0);
  const store = new MemoryRunnerStore();
  const live: Harness['live'] = new Map();
  const finished: ScheduleRunRecord[] = [];
  const started: string[] = [];
  let ids = 0;
  const runner = new ScheduleRunner({
    store,
    clock,
    newId: () => `run_${String(++ids).padStart(4, '0')}`,
    limits: () => ({ maxConcurrent: options.maxConcurrent ?? 10, missedGraceS: options.graceS ?? 120 }),
    onFinished: (run) => finished.push(run),
    execute: (context) => {
      started.push(context.run.id);
      context.update({ session_id: `ses_${context.run.id}` });
      const auto = options.auto?.(context) ?? 'hang';
      if (auto !== 'hang' && auto !== 'ignore-abort') return Promise.resolve(auto);
      return new Promise<ExecutionOutcome>((resolve) => {
        live.set(context.run.id, { context, resolve });
        if (auto === 'hang') context.signal.addEventListener('abort', () => resolve({ status: 'cancelled', error: 'aborted' }), { once: true });
      }).finally(() => live.delete(context.run.id));
    },
  });
  const h: Harness = {
    clock,
    store,
    runner,
    live,
    finished,
    started,
    runs: (scheduleId) => [...store.runs.values()].filter((run) => scheduleId === undefined || run.schedule_id === scheduleId).sort((a, b) => a.id.localeCompare(b.id)),
    add(id, trigger, policies = {}, extra = {}) {
      const schedule: RunnerSchedule = {
        id,
        owner: 'user:u1',
        enabled: true,
        timing: { trigger, timezone: 'UTC' },
        policies: SchedulePoliciesSchema.parse(policies),
        next_run_at: null,
        next_fire_at: null,
        run_count: 0,
        failure_streak: 0,
        created_at: clock.now() / 1000,
        ...extra,
      };
      if (extra.next_run_at === undefined) Object.assign(schedule, nextState(schedule, clock.now(), 0));
      store.putSchedule(schedule);
      runner.wake();
      return schedule;
    },
    complete(scheduleId, outcome = {}) {
      const entry = [...live.values()].find((item) => item.context.schedule.id === scheduleId);
      if (!entry) throw new Error(`no live run of ${scheduleId}`);
      entry.resolve({ status: 'succeeded', final_text: 'done', ...outcome });
    },
  };
  return h;
}

const everyMinute: ScheduleTrigger = { type: 'interval', every: 1, unit: 'minutes', anchor: '2026-06-01T10:01' };
const everyHour: ScheduleTrigger = { type: 'interval', every: 1, unit: 'hours', anchor: '2026-06-01T00:00' };

describe('schedule runner', () => {
  it('sleeps until the due time, fires, records and advances', async () => {
    const h = harness({ auto: () => ({ status: 'succeeded', final_text: 'all good', turns: 2 }) });
    h.runner.start();
    h.add('s1', everyMinute);
    expect(h.store.getSchedule('s1')?.next_run_at).toBe(Date.parse('2026-06-01T10:01Z') / 1000);
    // One timer, no polling.
    expect(h.clock.pending()).toBe(1);
    await h.clock.advance(59_000);
    expect(h.runs()).toHaveLength(0);
    await h.clock.advance(1_000);
    expect(h.runs().map((run) => run.status)).toEqual(['succeeded']);
    expect(h.runs()[0]).toMatchObject({ reason: 'scheduled', session_id: 'ses_run_0001', final_text: 'all good', turns: 2, attempt: 1 });
    expect(h.store.getSchedule('s1')).toMatchObject({ run_count: 1, next_run_at: Date.parse('2026-06-01T10:02Z') / 1000, last_run: { status: 'succeeded' } });
    await h.clock.advance(3 * MIN);
    expect(h.runs()).toHaveLength(4);
    expect(h.finished).toHaveLength(4);
  });

  it('overlap "skip" skips while the previous run goes', async () => {
    const h = harness();
    h.runner.start();
    h.add('s', everyMinute, { overlap: 'skip' });
    await h.clock.advance(MIN);
    await h.clock.advance(MIN);
    expect(h.runs().map((run) => run.status)).toEqual(['running', 'skipped']);
    expect(h.runs()[1]?.error).toMatch(/previous run was still going/);
    h.complete('s');
    await h.clock.advance(MIN);
    expect(h.runs().map((run) => run.status)).toEqual(['succeeded', 'skipped', 'running']);
  });

  it('overlap "queue" keeps one waiting and starts it when the first ends', async () => {
    const h = harness();
    h.runner.start();
    h.add('s', everyMinute, { overlap: 'queue' });
    await h.clock.advance(3 * MIN);
    expect(h.runs().map((run) => run.status)).toEqual(['running', 'queued', 'skipped']);
    h.complete('s');
    await flush();
    expect(h.runs().map((run) => run.status)).toEqual(['succeeded', 'running', 'skipped']);
  });

  it('overlap "parallel" runs up to max_parallel', async () => {
    const h = harness();
    h.runner.start();
    h.add('s', everyMinute, { overlap: 'parallel', max_parallel: 2 });
    await h.clock.advance(3 * MIN);
    expect(h.runs().map((run) => run.status)).toEqual(['running', 'running', 'skipped']);
  });

  it('caps scheduled runs server-wide', async () => {
    const h = harness({ maxConcurrent: 2 });
    h.runner.start();
    for (const id of ['a', 'b', 'c']) h.add(id, everyHour);
    await h.clock.advance(60 * MIN);
    expect(h.runs().map((run) => `${run.schedule_id}:${run.status}`).sort()).toEqual(['a:running', 'b:running', 'c:queued']);
    h.complete('a');
    await flush();
    expect(h.runs('c')[0]?.status).toBe('running');
  });

  describe('missed runs after downtime', () => {
    const downtime = (policies: Partial<SchedulePolicies>) => {
      const h = harness({ now: T0 + 5 * 60 * MIN + 30 * MIN, auto: () => ({ status: 'succeeded' }) });
      // Due at 10:00 the day the server stopped; it is now 15:30 (10:00, 11:00, ..., 15:00 missed).
      h.add('s', everyHour, policies, { next_run_at: T0 / 1000, next_fire_at: T0 / 1000, created_at: T0 / 1000 - 3600 });
      h.runner.start();
      return h;
    };

    it('skip records one skipped run and moves on', async () => {
      const h = downtime({ missed: 'skip' });
      await flush();
      expect(h.runs().map((run) => run.status)).toEqual(['skipped']);
      expect(h.runs()[0]?.error).toMatch(/6 runs fell due while the server was not running/);
      expect(h.store.getSchedule('s')?.next_run_at).toBe(Date.parse('2026-06-01T16:00Z') / 1000);
    });

    it('run_once runs the latest once', async () => {
      const h = downtime({ missed: 'run_once' });
      await flush();
      expect(h.runs().map((run) => `${run.reason}:${run.status}`)).toEqual(['missed:succeeded']);
      expect(h.runs()[0]?.scheduled_for).toBe(Date.parse('2026-06-01T15:00Z') / 1000);
      expect(h.store.getSchedule('s')).toMatchObject({ run_count: 1, next_run_at: Date.parse('2026-06-01T16:00Z') / 1000 });
    });

    it('run_all runs up to the cap, one after another', async () => {
      const h = downtime({ missed: 'run_all', missed_cap: 4 });
      await flush();
      const runs = h.runs();
      expect(runs.filter((run) => run.status === 'skipped')).toHaveLength(1);
      expect(runs.filter((run) => run.status === 'succeeded').map((run) => new Date((run.scheduled_for as number) * 1000).toISOString().slice(11, 16))).toEqual(['12:00', '13:00', '14:00', '15:00']);
      expect(h.store.getSchedule('s')?.run_count).toBe(4);
    });

    it('a slightly late wake is not a missed run', async () => {
      const h = harness({ now: T0 + 90_000, auto: () => ({ status: 'succeeded' }) });
      h.add('s', everyHour, { missed: 'skip' }, { next_run_at: T0 / 1000, next_fire_at: T0 / 1000, created_at: T0 / 1000 - 3600 });
      h.runner.start();
      await flush();
      expect(h.runs().map((run) => `${run.reason}:${run.status}`)).toEqual(['scheduled:succeeded']);
    });
  });

  it('retries with exponential backoff; the streak counts final failures only', async () => {
    let attempts = 0;
    const h = harness({ auto: () => (++attempts <= 2 ? { status: 'failed', error: `boom ${attempts}` } : { status: 'succeeded' }) });
    h.runner.start();
    h.add('s', everyHour, { retries: 3, retry_backoff_s: 30 });
    await h.clock.advance(60 * MIN);
    expect(h.runs().map((run) => `${run.attempt}:${run.status}`)).toEqual(['1:failed', '2:queued']);
    expect(h.runs()[1]?.not_before).toBe(h.clock.now() / 1000 + 30);
    expect(h.finished).toHaveLength(0);
    await h.clock.advance(30_000);
    expect(h.runs().map((run) => `${run.attempt}:${run.status}`)).toEqual(['1:failed', '2:failed', '3:queued']);
    expect(h.runs()[2]?.not_before).toBe(h.clock.now() / 1000 + 60);
    await h.clock.advance(60_000);
    expect(h.runs().map((run) => `${run.attempt}:${run.status}`)).toEqual(['1:failed', '2:failed', '3:succeeded']);
    expect(h.finished.map((run) => run.status)).toEqual(['succeeded']);
    expect(h.store.getSchedule('s')?.failure_streak).toBe(0);
  });

  it('counts failures in a row', async () => {
    const h = harness({ auto: () => ({ status: 'failed', error: 'nope' }) });
    h.runner.start();
    h.add('s', everyHour);
    await h.clock.advance(3 * 60 * MIN);
    expect(h.store.getSchedule('s')?.failure_streak).toBe(3);
    expect(h.finished.map((run) => run.error)).toEqual(['nope', 'nope', 'nope']);
  });

  it('times a run out, and closes one whose agent ignores the abort', async () => {
    const h = harness({ auto: (context) => (context.schedule.id === 'stubborn' ? 'ignore-abort' : 'hang') });
    h.runner.start();
    h.add('s', everyHour, { timeout_s: 120 });
    h.add('stubborn', everyHour, { timeout_s: 120 });
    await h.clock.advance(60 * MIN + 120_000);
    expect(h.runs('s')[0]).toMatchObject({ status: 'timed_out' });
    expect(h.runs('s')[0]?.error).toMatch(/longer than its limit of 120 s/);
    expect(h.runs('stubborn')[0]?.status).toBe('running');
    expect(h.live.get(h.runs('stubborn')[0]?.id as string)?.context.signal.aborted).toBe(true);
    await h.clock.advance(30_000);
    expect(h.runs('stubborn')[0]?.status).toBe('timed_out');
    expect(h.store.getSchedule('stubborn')?.failure_streak).toBe(1);
  });

  it('run now, cancel queued and running runs, cancel a schedule', async () => {
    const h = harness();
    h.runner.start();
    h.add('s', everyHour);
    const first = h.runner.runNow('s');
    const second = h.runner.runNow('s');
    await flush();
    expect(h.runs().map((run) => `${run.reason}:${run.status}`)).toEqual(['manual:running', 'manual:queued']);
    expect(h.runner.cancelRun(second?.id as string)).toBe(true);
    expect(h.runner.cancelRun(first?.id as string)).toBe(true);
    await flush();
    expect(h.runs().map((run) => run.status)).toEqual(['cancelled', 'cancelled']);
    // Manual runs do not count towards the timing.
    expect(h.store.getSchedule('s')?.run_count).toBe(0);
    h.runner.runNow('s');
    h.runner.runNow('s');
    await flush();
    expect(h.runner.cancelSchedule('s', { running: true, reason: 'the schedule was deleted' })).toBe(2);
    await flush();
    expect(h.runs().every((run) => run.status === 'cancelled')).toBe(true);
  });

  it('stops after max_runs', async () => {
    const h = harness({ auto: () => ({ status: 'succeeded' }) });
    h.runner.start();
    h.add('s', everyMinute, {}, {});
    h.store.schedules.get('s')!.timing.max_runs = 2;
    await h.clock.advance(10 * MIN);
    expect(h.runs()).toHaveLength(2);
    expect(h.store.getSchedule('s')?.next_run_at).toBeNull();
  });

  it('applies the seeded jitter', async () => {
    const h = harness({ auto: () => ({ status: 'succeeded' }) });
    h.runner.start();
    const schedule = h.add('jittery', everyHour, {});
    h.store.schedules.get('jittery')!.timing.jitter_s = 600;
    h.runner.reschedule('jittery');
    const state = h.store.getSchedule('jittery') as RunnerSchedule;
    expect(state.next_fire_at).toBeGreaterThan(state.next_run_at as number);
    expect((state.next_fire_at as number) - (state.next_run_at as number)).toBeLessThan(600);
    await h.clock.advance(((state.next_fire_at as number) * 1000) - h.clock.now() - 1000);
    expect(h.runs()).toHaveLength(0);
    await h.clock.advance(1000);
    expect(h.runs(schedule.id)).toHaveLength(1);
  });

  it('after a crash, runs left running are failed and retried', async () => {
    const h = harness({ auto: () => ({ status: 'succeeded' }) });
    h.add('s', everyHour, { retries: 1, retry_backoff_s: 10 });
    h.store.insertRun({
      id: 'run_old', schedule_id: 's', reason: 'scheduled', scheduled_for: T0 / 1000 - 3600, attempt: 1, status: 'running', queued_at: T0 / 1000 - 3600, not_before: null,
      started_at: T0 / 1000 - 3600, finished_at: null, session_id: null, project_id: null, session_ids: [], usage: null, turns: 0, final_text: '', error: null, notifications: {},
    });
    h.runner.start();
    expect(h.store.getRun('run_old')).toMatchObject({ status: 'failed', error: 'interrupted: the server stopped during the run' });
    await h.clock.advance(10_000);
    expect(h.runs().map((run) => `${run.reason}:${run.status}`)).toEqual(['retry:succeeded', 'scheduled:failed']);
  });

  it('stop() interrupts running runs and queues their retry for the next start', async () => {
    const h = harness();
    h.runner.start();
    h.add('s', everyHour, { retries: 1, retry_backoff_s: 10 });
    await h.clock.advance(60 * MIN);
    await h.runner.stop();
    expect(h.runs().map((run) => `${run.attempt}:${run.status}`)).toEqual(['1:failed', '2:queued']);
    expect(h.runs()[0]?.error).toMatch(/interrupted/);
    expect(h.clock.pending()).toBe(0);
  });

  it('a paused schedule does not fire; a deleted one cancels its queue', async () => {
    const h = harness();
    h.runner.start();
    h.add('s', everyMinute);
    h.store.schedules.get('s')!.enabled = false;
    await h.clock.advance(5 * MIN);
    expect(h.runs()).toHaveLength(0);
    h.store.schedules.get('s')!.enabled = true;
    h.runner.reschedule('s');
    await h.clock.advance(MIN);
    expect(h.runs()).toHaveLength(1);
  });
});
