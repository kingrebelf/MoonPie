import { describe, expect, it } from 'vitest';
import { ScheduleCreateSchema, ScheduleUpdateSchema } from '@moonpie/shared';
import type { Schedule } from '@moonpie/shared';
import {
  addTime, buildCreate, buildTiming, buildTrigger, buildUpdate, defaultEditor, defaultWhen, editorFromSchedule, localPreview, modesAllowed, validateEditor, whenError, whenFromTrigger, formatCountdown, formatRunDuration, weekAhead,
} from '@moonpie/ui/schedules';
import type { EditorState, WhenState } from '@moonpie/ui/schedules';

const NOW = Date.UTC(2026, 10, 24, 14, 0); // Tue 24 Nov 2026, 08:00 in America/Regina (UTC-6 all year)
const ZONE = 'America/Regina';
const when = (patch: Partial<WhenState>): WhenState => ({ ...defaultWhen(NOW, ZONE), ...patch });
const filled = (patch: (s: EditorState) => void = () => {}): EditorState => {
  const s = defaultEditor(NOW, { server_timezone: ZONE }, { projectId: 'prj_inventory' });
  s.name = 'Digest';
  s.task.prompt = 'Summarise the issues.';
  patch(s);
  return s;
};

describe('the "When" tabs build triggers', () => {
  it('once', () => {
    expect(buildTrigger(when({ tab: 'once', onceAt: '2026-12-01T09:30' }))).toEqual({ type: 'once', at: '2026-12-01T09:30' });
  });

  it('every N minutes/hours with a window and weekdays; days keep the time of day', () => {
    expect(buildTrigger(when({ tab: 'interval', every: 15, unit: 'minutes', betweenOn: true, betweenStart: '08:00', betweenEnd: '18:00', intervalDays: [5, 1, 3] }))).toEqual({
      type: 'interval', every: 15, unit: 'minutes', between: { start: '08:00', end: '18:00' }, weekdays: [1, 3, 5],
    });
    // Seven days picked means every day: no filter at all.
    expect(buildTrigger(when({ tab: 'interval', every: 2, unit: 'hours', intervalDays: [0, 1, 2, 3, 4, 5, 6] }))).toEqual({ type: 'interval', every: 2, unit: 'hours' });
    expect(buildTrigger(when({ tab: 'interval', every: 3, unit: 'days', intervalDate: '2026-12-01', intervalTime: '07:15', betweenOn: true }))).toEqual({
      type: 'interval', every: 3, unit: 'days', anchor: '2026-12-01T07:15',
    });
  });

  it('times a day: sorted, unique; weekly needs days; monthly three ways', () => {
    expect(buildTrigger(when({ tab: 'daily', dailyTimes: ['17:30', '09:00', '17:30'], dailyDays: [] }))).toEqual({ type: 'daily', times: ['09:00', '17:30'] });
    expect(buildTrigger(when({ tab: 'weekly', weeklyDays: [5, 1], weeklyTimes: ['09:00'] }))).toEqual({ type: 'weekly', days: [1, 5], times: ['09:00'] });
    expect(buildTrigger(when({ tab: 'monthly', monthlyKind: 'day', monthlyDay: 15, monthlyTimes: ['10:00'] }))).toMatchObject({ on: { day: 15 } });
    expect(buildTrigger(when({ tab: 'monthly', monthlyKind: 'last' }))).toMatchObject({ on: { day: 'last' } });
    expect(buildTrigger(when({ tab: 'monthly', monthlyKind: 'nth', monthlyNth: 'last', monthlyWeekday: 5, months: [12, 6] }))).toEqual({
      type: 'monthly', on: { nth: 'last', weekday: 5 }, times: ['09:00'], months: [6, 12],
    });
    expect(buildTrigger(when({ tab: 'cron', cron: '  0  9 * *   1-5 ' }))).toEqual({ type: 'cron', expression: '0 9 * * 1-5' });
  });

  it('every trigger it builds is one the server schema accepts, and reads back to the same tab state', () => {
    const cases: Partial<WhenState>[] = [
      { tab: 'once', onceAt: '2026-12-01T09:30' },
      { tab: 'interval', every: 10, unit: 'minutes', intervalStart: '2026-11-25T08:05', betweenOn: true, betweenStart: '22:00', betweenEnd: '06:00', intervalDays: [1, 2] },
      { tab: 'interval', every: 2, unit: 'days', intervalDate: '2026-12-01', intervalTime: '06:45' },
      { tab: 'daily', dailyTimes: ['08:00', '12:00'], dailyDays: [1, 2, 3, 4, 5] },
      { tab: 'weekly', weeklyDays: [0, 6], weeklyTimes: ['10:00'] },
      { tab: 'monthly', monthlyKind: 'nth', monthlyNth: 1, monthlyWeekday: 1, months: [1, 4, 7, 10] },
      { tab: 'cron', cron: '*/15 8-18 * * 1-5' },
    ];
    for (const c of cases) {
      const w = when(c);
      const trigger = buildTrigger(w);
      expect(ScheduleCreateSchema.safeParse({ name: 'x', trigger, task: { prompt: 'x', project: { mode: 'fresh' } } }).success, JSON.stringify(trigger)).toBe(true);
      expect(buildTrigger(whenFromTrigger(trigger, defaultWhen(NOW, ZONE)))).toEqual(trigger);
    }
  });

  it('says what is wrong with a tab in words', () => {
    expect(whenError(when({ tab: 'cron', cron: '61 * * * *' }))).toMatch(/minute/);
    expect(whenError(when({ tab: 'cron', cron: '' }))).toMatch(/cron expression/);
    expect(whenError(when({ tab: 'weekly', weeklyDays: [] }))).toBe('pick at least one day');
    expect(whenError(when({ tab: 'once', onceAt: '2026-02-30T09:00' }))).toBe('pick a date and a time');
    expect(whenError(when({ tab: 'daily', dailyTimes: ['09:00'] }))).toBeNull();
    expect(addTime(['12:00', '08:00'], '09:30')).toEqual(['08:00', '09:30', '12:00']);
    expect(addTime(['12:00'], '25:00')).toEqual(['12:00']);
  });
});

describe('the preview', () => {
  it('describes the timing and lists the next runs in the zone', () => {
    const s = filled((x) => {
      x.timing.when = when({ tab: 'daily', dailyTimes: ['09:00', '17:30'], dailyDays: [1, 2, 3, 4, 5] });
    });
    const p = localPreview(s.timing, { nowMs: NOW, count: 5 });
    expect(p.description).toBe('Every weekday at 09:00 and 17:30 (America/Regina)');
    expect(p.issues).toEqual([]);
    expect(p.times.map((t) => t.label)).toEqual(['Tue 24 Nov 2026, 09:00', 'Tue 24 Nov 2026, 17:30', 'Wed 25 Nov 2026, 09:00', 'Wed 25 Nov 2026, 17:30', 'Thu 26 Nov 2026, 09:00']);
  });

  it('shows problems instead of throwing: a past time, a bad cron, runs too close', () => {
    expect(localPreview({ ...filled().timing, when: when({ tab: 'once', onceAt: '2020-01-01T09:00' }) }, { nowMs: NOW }).issues).toEqual(['that time is in the past']);
    const bad = localPreview({ ...filled().timing, when: when({ tab: 'cron', cron: '0 25 * * *' }) }, { nowMs: NOW });
    expect(bad.times).toEqual([]);
    expect(bad.issues[0]).toMatch(/hour/);
    const tight = localPreview({ ...filled().timing, when: when({ tab: 'interval', every: 1, unit: 'minutes' }) }, { nowMs: NOW, minIntervalS: 300 });
    expect(tight.issues[0]).toMatch(/1 minute apart/);
    expect(localPreview({ ...filled().timing, timezone: 'Mars/Olympus' }, { nowMs: NOW }).issues).toEqual(['unknown time zone']);
  });

  it('adds window, run limit and jitter to the words', () => {
    const t = { ...filled().timing, when: when({ tab: 'weekly', weeklyDays: [1], weeklyTimes: ['09:00'] }), windowEnd: '2026-12-31', maxRuns: '4', jitterS: 300 };
    expect(buildTiming(t)).toMatchObject({ window: { start: null, end: '2026-12-31' }, max_runs: 4, jitter_s: 300 });
    expect(localPreview(t, { nowMs: NOW }).description).toBe('Every Monday at 09:00 (America/Regina), until 31 Dec 2026, at most 4 runs, up to 5 minutes late at random');
    expect(localPreview(t, { nowMs: NOW, seed: 'sch_a' }).times.some((x) => x.fires_at > x.at)).toBe(true);
  });
});

describe('the whole form', () => {
  it('a filled form becomes a valid create request with the defaults', () => {
    const body = buildCreate(filled());
    expect(ScheduleCreateSchema.parse(body)).toMatchObject({
      name: 'Digest', enabled: true, timezone: ZONE, trigger: { type: 'daily', times: ['09:00'] },
      task: { prompt: 'Summarise the issues.', project: { mode: 'existing', project_id: 'prj_inventory' }, permission_mode: 'auto', session: 'new', agent_mode: 'single' },
      notify: { on: 'failure', in_app: true, email: false, webhook: null },
    });
  });

  it('fresh projects, tools, limits and the webhook secret', () => {
    const body = buildCreate(filled((s) => {
      s.task.projectMode = 'fresh';
      s.task.freshSource = 'git';
      s.task.gitUrl = 'https://git.example.com/a/b.git';
      s.task.session = 'continue';
      s.task.toolsLimited = true;
      s.task.tools = ['read', 'grep'];
      s.task.maxTurns = '20';
      s.task.tokenBudget = '50000';
      s.notify.webhookUrl = 'https://hooks.example.com/x';
      s.notify.webhookSecret = 'twelve-chars';
    }));
    expect(body.task).toMatchObject({ project: { mode: 'fresh', git: { url: 'https://git.example.com/a/b.git', shallow: true }, keep: 10 }, session: 'new', tools: ['read', 'grep'], max_turns: 20, token_budget: 50_000 });
    expect(body.notify?.webhook).toEqual({ url: 'https://hooks.example.com/x', secret: 'twelve-chars' });
    expect(ScheduleCreateSchema.safeParse(body).success).toBe(true);
  });

  it('validates in words, field by field', () => {
    const e = validateEditor(filled((s) => {
      s.name = ' ';
      s.task.prompt = '';
      s.task.projectMode = 'fresh';
      s.task.session = 'continue';
      s.task.agentMode = 'swarm';
      s.timing.timezone = 'Nowhere/Land';
      s.timing.windowStart = '2027-01-02';
      s.timing.windowEnd = '2027-01-01';
      s.timing.maxRuns = '0';
      s.notify.webhookUrl = 'ftp://x';
      s.notify.webhookSecret = 'short';
    }), { modes: ['single'], max_mode: 'auto' });
    expect(Object.keys(e).sort()).toEqual(['maxRuns', 'mode', 'name', 'prompt', 'secret', 'session', 'timezone', 'webhook', 'window']);
    expect(e.window).toBe('the window ends before it starts');
    expect(validateEditor(filled())).toEqual({});
  });

  it('bypass is offered only when the cap allows it', () => {
    expect(modesAllowed('auto')).toEqual(['ask', 'auto']);
    expect(modesAllowed('bypass')).toEqual(['ask', 'auto', 'bypass']);
    expect(modesAllowed('ask')).toEqual(['ask']);
  });

  it('an existing schedule round-trips through the editor; unchanged timing stays out of the PATCH', () => {
    const created = ScheduleCreateSchema.parse(buildCreate(filled((s) => {
      s.timing.when = when({ tab: 'monthly', monthlyKind: 'nth', monthlyNth: 1, monthlyWeekday: 1, monthlyTimes: ['09:00'] });
      s.notify.webhookUrl = 'https://hooks.example.com/x';
    })));
    const schedule = {
      ...created, id: 'sch_a', owner: 'user:u', status: 'active', timezone: ZONE, window: { start: null, end: null }, max_runs: null, jitter_s: 0,
      notify: { on: created.notify.on, in_app: true, email: false, webhook: { url: 'https://hooks.example.com/x', has_secret: true } },
      description: '', summary: '', next_run_at: null, next_fire_at: null, run_count: 0, failure_streak: 0, last_run: null, active_runs: 0, session_id: null, created_at: NOW / 1000, updated_at: NOW / 1000,
    } as Schedule;
    const state = editorFromSchedule(schedule, NOW);
    expect(state.timing.when.tab).toBe('monthly');
    expect(state.notify.hasSecret).toBe(true);
    const patch = buildUpdate(state, schedule);
    expect(patch.trigger).toBeUndefined();
    // Keeping the secret: no `secret` key at all. Removing it: null.
    expect(patch.notify?.webhook).toEqual({ url: 'https://hooks.example.com/x' });
    expect(buildUpdate({ ...state, notify: { ...state.notify, removeSecret: true } }, schedule).notify?.webhook).toEqual({ url: 'https://hooks.example.com/x', secret: null });
    const moved = buildUpdate({ ...state, timing: { ...state.timing, when: { ...state.timing.when, monthlyTimes: ['10:00'] } } }, schedule);
    expect(moved.trigger).toMatchObject({ type: 'monthly', times: ['10:00'] });
    expect(ScheduleUpdateSchema.safeParse(moved).success).toBe(true);
  });
});

describe('display helpers', () => {
  it('counts down in plain words', () => {
    expect(formatCountdown(-5)).toBe('now');
    expect(formatCountdown(42_000)).toBe('in 42 s');
    expect(formatCountdown(3 * 60_000 + 5_000)).toBe('in 3 min 05 s');
    expect(formatCountdown(25 * 60_000)).toBe('in 25 min');
    expect(formatCountdown(3 * 3_600_000 + 5 * 60_000)).toBe('in 3 h 05 min');
    expect(formatCountdown(2 * 86_400_000 + 3 * 3_600_000)).toBe('in 2 days 3 h');
    expect(formatRunDuration(75)).toBe('1 min 15 s');
    expect(formatRunDuration(null)).toBe('—');
  });

  it('lays out the next 7 days per schedule', () => {
    const base = ScheduleCreateSchema.parse(buildCreate(filled()));
    const mk = (id: string, trigger: Schedule['trigger'], status: Schedule['status'] = 'active'): Schedule => ({
      ...base, id, name: id, trigger, status, timezone: ZONE, window: { start: null, end: null }, max_runs: null, jitter_s: 0, run_count: 0, created_at: NOW / 1000 - 86_400,
    } as unknown as Schedule);
    const days = weekAhead([
      mk('a', { type: 'daily', times: ['09:00'], weekdays: [1, 2, 3, 4, 5] }),
      mk('b', { type: 'interval', every: 1, unit: 'hours', anchor: '2026-11-20T00:00' }),
      mk('c', { type: 'daily', times: ['10:00'] }, 'paused'),
    ], NOW, ZONE);
    expect(days.map((d) => d.label)).toEqual(['Today', 'Tomorrow', 'Thu', 'Fri', 'Sat', 'Sun', 'Mon']);
    expect(days[0]?.runs.map((r) => r.scheduleId)).toEqual(['a', 'b']); // both first run at 09:00; list order breaks the tie
    expect(days[4]?.runs.map((r) => r.scheduleId)).toEqual(['b']);
    expect(days[1]?.runs.find((r) => r.scheduleId === 'b')).toMatchObject({ count: 24, times: ['00:00', '01:00', '02:00'] });
    expect(days.flatMap((d) => d.runs).some((r) => r.scheduleId === 'c')).toBe(false);
  });
});

describe('the footer message after a blocked save', () => {
  it('names the first field error, else the first preview issue (which has no field of its own)', async () => {
    const { blockingMessage } = await import('@moonpie/ui/schedules');
    expect(blockingMessage({ name: 'give the schedule a name' }, ['runs too often'])).toEqual({ text: 'give the schedule a name', section: 'field' });
    expect(blockingMessage({}, ['runs more often than every 5 min'])).toEqual({ text: 'runs more often than every 5 min', section: 'when' });
    expect(blockingMessage({}, [])).toBeNull();
  });
});
