import { describe, expect, it } from 'vitest';
import {
  CronError, ScheduleCreateSchema, ScheduleTriggerSchema, cronMatchesDate, describeTiming, describeTrigger, jitterMs, nextRunTime, parseCron,
  previewTiming, resolveLocal, timingIssues, upcomingRuns, windowIssues, zonedParts, type ScheduleTiming, type ScheduleTrigger,
} from '@moonpie/shared';

const iso = (ms: number | null): string | null => (ms === null ? null : new Date(ms).toISOString().slice(0, 16) + 'Z');
const at = (text: string): number => Date.parse(text);
const timing = (trigger: ScheduleTrigger, timezone = 'UTC', extra: Partial<ScheduleTiming> = {}): ScheduleTiming => ({ trigger, timezone, ...extra });
const next = (t: ScheduleTiming, after: string, runsSoFar = 0): string | null => iso(nextRunTime(t, at(after), { runsSoFar }));
const list = (t: ScheduleTiming, from: string, count: number): (string | null)[] => upcomingRuns(t, at(from), count).map(iso);
const cron = (expression: string, timezone = 'UTC'): ScheduleTiming => timing({ type: 'cron', expression }, timezone);

describe('time zones', () => {
  it('resolves ordinary, ambiguous and skipped wall clocks', () => {
    const ny = 'America/New_York';
    expect(iso(resolveLocal({ year: 2026, month: 7, day: 1, hour: 9, minute: 0, second: 0 }, ny).ms)).toBe('2026-07-01T13:00Z');
    // 2026-03-08 02:30 does not exist in New York (02:00 -> 03:00): shifted forward by the gap.
    const gap = resolveLocal({ year: 2026, month: 3, day: 8, hour: 2, minute: 30, second: 0 }, ny);
    expect(gap.kind).toBe('gap');
    expect(iso(gap.ms)).toBe('2026-03-08T07:30Z');
    // 2026-11-01 01:30 happens twice (EDT then EST): the first is used, both are reported.
    const twice = resolveLocal({ year: 2026, month: 11, day: 1, hour: 1, minute: 30, second: 0 }, ny);
    expect(twice.kind).toBe('ambiguous');
    expect(twice.all.map(iso)).toEqual(['2026-11-01T05:30Z', '2026-11-01T06:30Z']);
    expect(iso(twice.ms)).toBe('2026-11-01T05:30Z');
  });

  it('handles half-hour DST (Lord Howe) and southern-hemisphere zones', () => {
    // Lord Howe goes from +10:30 to +11:00 at 02:00 on 2026-10-04: 02:15 does not exist.
    const lh = resolveLocal({ year: 2026, month: 10, day: 4, hour: 2, minute: 15, second: 0 }, 'Australia/Lord_Howe');
    expect(lh.kind).toBe('gap');
    expect(zonedParts(lh.ms, 'Australia/Lord_Howe')).toMatchObject({ hour: 2, minute: 45 });
    // Sydney: 2026-04-05 02:30 happens twice (clocks go back at 03:00 to 02:00).
    const syd = resolveLocal({ year: 2026, month: 4, day: 5, hour: 2, minute: 30, second: 0 }, 'Australia/Sydney');
    expect(syd.kind).toBe('ambiguous');
    expect(syd.all.map(iso)).toEqual(['2026-04-04T15:30Z', '2026-04-04T16:30Z']);
    // India has no DST and a half-hour offset.
    expect(iso(resolveLocal({ year: 2026, month: 1, day: 1, hour: 0, minute: 0, second: 0 }, 'Asia/Kolkata').ms)).toBe('2025-12-31T18:30Z');
  });
});

describe('once', () => {
  it('runs once at the wall clock of its zone', () => {
    // Denver: MST (-7) in December.
    const t = timing({ type: 'once', at: '2026-12-01T09:00' }, 'America/Denver');
    expect(next(t, '2026-11-24T00:00Z')).toBe('2026-12-01T16:00Z');
    expect(next(t, '2026-12-01T16:00Z')).toBeNull();
    expect(describeTiming(t)).toBe('Once, on Tue 1 Dec 2026 at 09:00 (America/Denver)');
  });

  it('reports a time in the past', () => {
    expect(timingIssues(timing({ type: 'once', at: '2020-01-01T00:00' }), { nowMs: at('2026-01-01T00:00Z') })).toEqual(['that time is in the past']);
  });

  it('moves a skipped wall clock forward', () => {
    expect(next(timing({ type: 'once', at: '2026-03-29T01:30' }, 'Europe/London'), '2026-03-01T00:00Z')).toBe('2026-03-29T01:30Z');
  });
});

describe('interval', () => {
  it('every 15 minutes is exact elapsed time across spring forward', () => {
    const t = timing({ type: 'interval', every: 15, unit: 'minutes', anchor: '2026-03-08T01:00' }, 'America/New_York');
    expect(list(t, '2026-03-08T06:20Z', 4)).toEqual(['2026-03-08T06:30Z', '2026-03-08T06:45Z', '2026-03-08T07:00Z', '2026-03-08T07:15Z']);
    expect(describeTiming(t)).toBe('Every 15 minutes (America/New_York)');
  });

  it('every 2 hours from the anchor, never before it', () => {
    const t = timing({ type: 'interval', every: 2, unit: 'hours', anchor: '2026-05-01T09:00' });
    expect(next(t, '2026-04-01T00:00Z')).toBe('2026-05-01T09:00Z');
    expect(list(t, '2026-05-01T09:00Z', 3)).toEqual(['2026-05-01T11:00Z', '2026-05-01T13:00Z', '2026-05-01T15:00Z']);
  });

  it('every minute; the anchor defaults to the creation time', () => {
    const t = timing({ type: 'interval', every: 1, unit: 'minutes' });
    expect(iso(nextRunTime(t, at('2026-05-01T09:00:30Z'), { createdAtMs: at('2026-05-01T08:59:10Z') }))).toBe('2026-05-01T09:01Z');
    expect(describeTrigger(t.trigger)).toBe('Every minute');
  });

  it('every 30 minutes between 09:00 and 17:00 on weekdays', () => {
    const t = timing({ type: 'interval', every: 30, unit: 'minutes', anchor: '2026-01-01T00:00', between: { start: '09:00', end: '17:00' }, weekdays: [1, 2, 3, 4, 5] }, 'Europe/Berlin');
    // Friday 2026-11-27 16:40 Berlin (15:40Z): 17:00, then Monday 09:00.
    expect(list(t, '2026-11-27T15:40Z', 3)).toEqual(['2026-11-27T16:00Z', '2026-11-30T08:00Z', '2026-11-30T08:30Z']);
    expect(describeTiming(t)).toBe('Every 30 minutes between 09:00 and 17:00 on weekdays (Europe/Berlin)');
  });

  it('a window across midnight', () => {
    const t = timing({ type: 'interval', every: 2, unit: 'hours', anchor: '2026-01-01T00:00', between: { start: '22:00', end: '02:00' } });
    expect(list(t, '2026-06-01T03:00Z', 3)).toEqual(['2026-06-01T22:00Z', '2026-06-02T00:00Z', '2026-06-02T02:00Z']);
  });

  it('every 2 days keeps the time of day across DST', () => {
    const t = timing({ type: 'interval', every: 2, unit: 'days', anchor: '2026-03-06T08:00' }, 'America/New_York');
    expect(list(t, '2026-03-06T00:00Z', 3)).toEqual(['2026-03-06T13:00Z', '2026-03-08T12:00Z', '2026-03-10T12:00Z']);
    expect(describeTrigger(t.trigger)).toBe('Every 2 days at 08:00, starting 6 Mar 2026');
  });
});

describe('times a day and weekly', () => {
  it('describes and computes weekday times', () => {
    expect(describeTiming(timing({ type: 'daily', times: ['17:30', '09:00'], weekdays: [5, 1, 2, 3, 4] }, 'America/Denver'))).toBe('Every weekday at 09:00 and 17:30 (America/Denver)');
    const t = timing({ type: 'daily', times: ['17:30', '09:00'], weekdays: [1, 2, 3, 4, 5] }, 'America/Denver');
    // After Friday 17:30 (00:30Z Saturday) -> Monday 30th 09:00 MST = 16:00Z
    expect(list(t, '2026-11-28T01:00Z', 3)).toEqual(['2026-11-30T16:00Z', '2026-12-01T00:30Z', '2026-12-01T16:00Z']);
  });

  it('every day, many times', () => {
    const t = timing({ type: 'daily', times: ['00:00', '03:00', '06:00', '09:00', '12:00', '15:00', '18:00', '21:00'] });
    expect(describeTrigger(t.trigger)).toBe('Every day 8 times a day, from 00:00 to 21:00');
    expect(list(t, '2026-01-01T22:00Z', 2)).toEqual(['2026-01-02T00:00Z', '2026-01-02T03:00Z']);
  });

  it('spring forward: a skipped time runs at the shifted time, once', () => {
    const t = timing({ type: 'daily', times: ['02:30'] }, 'America/New_York');
    expect(list(t, '2026-03-07T00:00Z', 3)).toEqual(['2026-03-07T07:30Z', '2026-03-08T07:30Z', '2026-03-09T06:30Z']);
  });

  it('spring forward: a skipped time that lands on another time is not doubled', () => {
    const t = timing({ type: 'daily', times: ['02:00', '03:00'] }, 'America/New_York');
    expect(list(t, '2026-03-08T05:00Z', 2)).toEqual(['2026-03-08T07:00Z', '2026-03-09T06:00Z']);
  });

  it('fall back: a repeated time runs once (the first)', () => {
    const t = timing({ type: 'daily', times: ['01:30'] }, 'America/New_York');
    expect(list(t, '2026-10-31T12:00Z', 3)).toEqual(['2026-11-01T05:30Z', '2026-11-02T06:30Z', '2026-11-03T06:30Z']);
  });

  it('fall back in Europe and Sydney', () => {
    expect(list(timing({ type: 'daily', times: ['01:30'] }, 'Europe/London'), '2026-10-24T12:00Z', 2)).toEqual(['2026-10-25T00:30Z', '2026-10-26T01:30Z']);
    // Sydney leaves DST at 03:00 on 2026-04-05: 09:00 AEDT on the 4th (22:00Z on the 3rd), then 09:00 AEST (23:00Z).
    expect(list(timing({ type: 'daily', times: ['09:00'] }, 'Australia/Sydney'), '2026-04-03T00:00Z', 3)).toEqual(['2026-04-03T22:00Z', '2026-04-04T23:00Z', '2026-04-05T23:00Z']);
  });

  it('weekly on Monday and Thursday', () => {
    const t = timing({ type: 'weekly', days: [4, 1], times: ['10:00'] }, 'Asia/Tokyo');
    expect(describeTiming(t)).toBe('Every Monday and Thursday at 10:00 (Asia/Tokyo)');
    expect(list(t, '2026-11-24T00:00Z', 3)).toEqual(['2026-11-26T01:00Z', '2026-11-30T01:00Z', '2026-12-03T01:00Z']);
    expect(describeTrigger({ type: 'weekly', days: [0, 6], times: ['08:00'] })).toBe('Every Saturday and Sunday at 08:00');
    expect(describeTrigger({ type: 'weekly', days: [0, 1, 2, 3, 4, 5, 6], times: ['08:00'] })).toBe('Every day at 08:00');
  });
});

describe('monthly', () => {
  it('day 31 runs on the last day of short months, leap years included', () => {
    const t = timing({ type: 'monthly', on: { day: 31 }, times: ['12:00'] });
    expect(list(t, '2028-01-01T00:00Z', 4)).toEqual(['2028-01-31T12:00Z', '2028-02-29T12:00Z', '2028-03-31T12:00Z', '2028-04-30T12:00Z']);
    expect(list(t, '2027-02-01T00:00Z', 1)).toEqual(['2027-02-28T12:00Z']);
    expect(describeTrigger(t.trigger)).toBe('On the 31st of every month at 12:00');
  });

  it('the last day of the month', () => {
    const t = timing({ type: 'monthly', on: { day: 'last' }, times: ['18:00'] });
    expect(list(t, '2026-01-31T19:00Z', 3)).toEqual(['2026-02-28T18:00Z', '2026-03-31T18:00Z', '2026-04-30T18:00Z']);
    expect(describeTrigger(t.trigger)).toBe('On the last day of every month at 18:00');
  });

  it('the first Monday, the last Friday, a fifth Friday (skipping months without one)', () => {
    expect(list(timing({ type: 'monthly', on: { nth: 1, weekday: 1 }, times: ['09:00'] }), '2026-11-24T00:00Z', 2)).toEqual(['2026-12-07T09:00Z', '2027-01-04T09:00Z']);
    expect(list(timing({ type: 'monthly', on: { nth: 'last', weekday: 5 }, times: ['09:00'] }), '2026-11-24T00:00Z', 2)).toEqual(['2026-11-27T09:00Z', '2026-12-25T09:00Z']);
    expect(list(timing({ type: 'monthly', on: { nth: 5, weekday: 5 }, times: ['09:00'] }), '2026-11-01T00:00Z', 2)).toEqual(['2027-01-29T09:00Z', '2027-04-30T09:00Z']);
    expect(describeTrigger({ type: 'monthly', on: { nth: 1, weekday: 1 }, times: ['09:00'] })).toBe('On the first Monday of every month at 09:00');
  });

  it('only in some months', () => {
    const t = timing({ type: 'monthly', on: { day: 1 }, times: ['00:00'], months: [1, 4, 7, 10] });
    expect(list(t, '2026-11-24T00:00Z', 2)).toEqual(['2027-01-01T00:00Z', '2027-04-01T00:00Z']);
    expect(describeTrigger(t.trigger)).toBe('On the 1st of January, April, July and October at 00:00');
  });
});

describe('cron', () => {
  it('steps, ranges, lists and names', () => {
    expect(list(cron('*/15 9-10 * * MON-FRI'), '2026-11-27T10:50Z', 3)).toEqual(['2026-11-30T09:00Z', '2026-11-30T09:15Z', '2026-11-30T09:30Z']);
    expect(list(cron('0 8,20 * JAN,jul *'), '2026-06-30T12:00Z', 2)).toEqual(['2026-07-01T08:00Z', '2026-07-01T20:00Z']);
    expect(list(cron('5/20 * * * *'), '2026-01-01T00:00Z', 3)).toEqual(['2026-01-01T00:05Z', '2026-01-01T00:25Z', '2026-01-01T00:45Z']);
    expect(list(cron('0 0 * * 7'), '2026-11-24T00:00Z', 1)).toEqual(['2026-11-29T00:00Z']);
    expect(list(cron('0 0 * * FRI-MON'), '2026-11-24T00:00Z', 4)).toEqual(['2026-11-27T00:00Z', '2026-11-28T00:00Z', '2026-11-29T00:00Z', '2026-11-30T00:00Z']);
  });

  it('L, L-n, nL and n#k', () => {
    expect(list(cron('0 0 L * *'), '2026-02-01T00:00Z', 2)).toEqual(['2026-02-28T00:00Z', '2026-03-31T00:00Z']);
    expect(list(cron('0 0 L-1 * *'), '2026-02-01T00:00Z', 1)).toEqual(['2026-02-27T00:00Z']);
    expect(list(cron('0 9 * * 5L'), '2026-11-01T00:00Z', 1)).toEqual(['2026-11-27T09:00Z']);
    expect(list(cron('0 9 * * MON#2'), '2026-11-01T00:00Z', 2)).toEqual(['2026-11-09T09:00Z', '2026-12-14T09:00Z']);
  });

  it('day-of-month OR day-of-week when both are restricted (Vixie)', () => {
    // The 13th, or any Friday.
    expect(list(cron('0 0 13 * 5'), '2026-11-01T00:00Z', 3)).toEqual(['2026-11-06T00:00Z', '2026-11-13T00:00Z', '2026-11-20T00:00Z']);
    // Day-of-week `*`: only the 13th.
    expect(list(cron('0 0 13 * *'), '2026-11-01T00:00Z', 2)).toEqual(['2026-11-13T00:00Z', '2026-12-13T00:00Z']);
    expect(cronMatchesDate(parseCron('0 0 13 * 5'), { year: 2026, month: 11, day: 13 })).toBe(true);
  });

  it('Feb 29 across leap years, macros', () => {
    expect(list(cron('0 0 29 2 *'), '2026-01-01T00:00Z', 2)).toEqual(['2028-02-29T00:00Z', '2032-02-29T00:00Z']);
    expect(list(cron('@hourly'), '2026-01-01T00:30Z', 1)).toEqual(['2026-01-01T01:00Z']);
    expect(list(cron('@weekly'), '2026-11-24T00:00Z', 1)).toEqual(['2026-11-29T00:00Z']);
    expect(list(cron('@yearly'), '2026-11-24T00:00Z', 1)).toEqual(['2027-01-01T00:00Z']);
  });

  it('never-matching expressions run never', () => {
    expect(nextRunTime(cron('0 0 30 2 *'), at('2026-01-01T00:00Z'))).toBeNull();
    expect(timingIssues(cron('0 0 31 4 *'), { nowMs: at('2026-01-01T00:00Z') })).toEqual(['this timing never runs']);
  });

  it('DST: an `*` hour runs in both repeated hours; fixed hours once', () => {
    expect(list(cron('30 * * * *', 'America/New_York'), '2026-11-01T04:00Z', 4)).toEqual(['2026-11-01T04:30Z', '2026-11-01T05:30Z', '2026-11-01T06:30Z', '2026-11-01T07:30Z']);
    expect(list(cron('30 1 * * *', 'America/New_York'), '2026-11-01T04:00Z', 2)).toEqual(['2026-11-01T05:30Z', '2026-11-02T06:30Z']);
    // Spring forward: */30 through the missing hour: no doubles, no runs in the gap.
    expect(list(cron('*/30 * * * *', 'America/New_York'), '2026-03-08T06:10Z', 4)).toEqual(['2026-03-08T06:30Z', '2026-03-08T07:00Z', '2026-03-08T07:30Z', '2026-03-08T08:00Z']);
  });

  it('rejects bad expressions with clear messages', () => {
    const message = (expression: string): string => {
      try {
        parseCron(expression);
        return 'parsed';
      } catch (error) {
        expect(error).toBeInstanceOf(CronError);
        return (error as Error).message;
      }
    };
    expect(message('* * * *')).toMatch(/5 fields/);
    expect(message('0 * * * * *')).toMatch(/seconds are not supported/);
    expect(message('60 * * * *')).toMatch(/minute 60 is out of range/);
    expect(message('* 24 * * *')).toMatch(/hour 24 is out of range/);
    expect(message('* * 0 * *')).toMatch(/out of range/);
    expect(message('* * * 13 *')).toMatch(/out of range/);
    expect(message('*/0 * * * *')).toMatch(/step/);
    expect(message('5-1 * * * *')).toMatch(/runs backwards/);
    expect(message('* * * FOO *')).toMatch(/not a valid month/);
    expect(message('@sometimes')).toMatch(/unknown macro/);
    expect(message('* * 15W * *')).toMatch(/not supported/);
    expect(message('* * * * MON#6')).toMatch(/1-5/);
    expect(message('')).toMatch(/empty/);
  });

  it('describes common expressions', () => {
    expect(describeTrigger({ type: 'cron', expression: '*/5 * * * *' })).toBe('Every 5 minutes (cron */5 * * * *)');
    expect(describeTrigger({ type: 'cron', expression: '0 9 * * 1-5' })).toBe('At 09:00 on weekdays (cron 0 9 * * 1-5)');
    expect(describeTrigger({ type: 'cron', expression: '0 0 L * *' })).toBe('At 00:00 on the last day of the month (cron 0 0 L * *)');
    expect(describeTrigger({ type: 'cron', expression: '0 9 * * 5L' })).toBe('At 09:00 on the last Friday (cron 0 9 * * 5L)');
    expect(describeTrigger({ type: 'cron', expression: '*/10 9-17 * * *' })).toBe('Every 10 minutes from 09:00 to 17:50 (cron */10 9-17 * * *)');
    expect(describeTrigger({ type: 'cron', expression: '0 12 1 1,7 *' })).toBe('At 12:00 on the 1st of the month in January and July (cron 0 12 1 1,7 *)');
    expect(describeTrigger({ type: 'cron', expression: '@daily' })).toBe('At 00:00 (cron 0 0 * * *)');
  });
});

describe('window, max runs, jitter', () => {
  it('the window bounds the runs (an end date includes that day)', () => {
    const t = timing({ type: 'daily', times: ['09:00'] }, 'UTC', { window: { start: '2026-12-01', end: '2026-12-03' } });
    expect(list(t, '2026-11-01T00:00Z', 5)).toEqual(['2026-12-01T09:00Z', '2026-12-02T09:00Z', '2026-12-03T09:00Z']);
    expect(describeTiming(t)).toBe('Every day at 09:00 (UTC), from 1 Dec 2026, until 3 Dec 2026');
    expect(windowIssues({ start: '2026-12-05', end: '2026-12-01' })).toEqual(['the window ends before it starts']);
    expect(timingIssues(t, { nowMs: at('2027-01-01T00:00Z') })).toEqual(['the window is already over']);
  });

  it('max runs stops after that many', () => {
    const t = timing({ type: 'interval', every: 1, unit: 'hours', anchor: '2026-01-01T00:00' }, 'UTC', { max_runs: 3 });
    expect(list(t, '2025-12-31T00:00Z', 10)).toHaveLength(3);
    expect(next(t, '2026-01-01T05:00Z', 3)).toBeNull();
    expect(describeTiming(t)).toContain('at most 3 runs');
  });

  it('jitter is deterministic per seed and time, and within range', () => {
    const base = at('2026-01-01T00:00Z');
    expect(jitterMs('sch_a', base, 300)).toBe(jitterMs('sch_a', base, 300));
    expect(jitterMs('sch_a', base, 0)).toBe(0);
    const values = Array.from({ length: 500 }, (_, index) => jitterMs('sch_a', base + index * 60_000, 300));
    expect(Math.min(...values)).toBeGreaterThanOrEqual(0);
    expect(Math.max(...values)).toBeLessThan(300_000);
    // Spread over the range, and different for another seed.
    expect(new Set(values.map((value) => Math.floor(value / 60_000))).size).toBe(5);
    expect(jitterMs('sch_b', base, 300)).not.toBe(jitterMs('sch_a', base, 300));
  });
});

describe('preview and validation', () => {
  it('previews with labels, jitter and the shortest gap', () => {
    const preview = previewTiming(timing({ type: 'daily', times: ['09:00', '09:30'] }, 'America/Denver', { jitter_s: 60 }), { fromMs: at('2026-11-24T00:00Z'), count: 3, seed: 'sch_x', minIntervalS: 60 });
    expect(preview.times.map((time) => time.local)).toEqual(['2026-11-24T09:00', '2026-11-24T09:30', '2026-11-25T09:00']);
    expect(preview.times[0]?.label).toBe('Tue 24 Nov 2026, 09:00');
    expect(preview.times.every((time) => time.fires_at >= time.at && time.fires_at < time.at + 60)).toBe(true);
    expect(preview.min_gap_s).toBe(1800);
    expect(preview.issues).toEqual([]);
  });

  it('enforces the minimum interval', () => {
    const issues = timingIssues(cron('* * * * *'), { nowMs: at('2026-01-01T00:00Z'), minIntervalS: 300 });
    expect(issues[0]).toMatch(/1 minute apart; this server allows at most one run every 5 minutes/);
    expect(timingIssues(timing({ type: 'interval', every: 5, unit: 'minutes', anchor: '2026-01-01T00:00' }), { nowMs: at('2026-01-01T00:00Z'), minIntervalS: 300 })).toEqual([]);
  });

  it('the zod schemas refuse nonsense', () => {
    const bad = [
      { type: 'once', at: '2026-02-30T09:00' },
      { type: 'once', at: 'tomorrow' },
      { type: 'interval', every: 0, unit: 'minutes' },
      { type: 'interval', every: 5, unit: 'weeks' },
      { type: 'daily', times: [] },
      { type: 'daily', times: ['25:00'] },
      { type: 'weekly', days: [], times: ['09:00'] },
      { type: 'weekly', days: [7], times: ['09:00'] },
      { type: 'monthly', on: { day: 32 }, times: ['09:00'] },
      { type: 'monthly', on: { nth: 6, weekday: 1 }, times: ['09:00'] },
      { type: 'cron', expression: '61 * * * *' },
      { type: 'hourly' },
    ];
    for (const trigger of bad) expect(ScheduleTriggerSchema.safeParse(trigger).success, JSON.stringify(trigger)).toBe(false);
    const ok = ScheduleCreateSchema.safeParse({ name: 'x', trigger: { type: 'daily', times: ['09:00'] }, timezone: 'Mars/Olympus', task: { prompt: 'p', project: { mode: 'existing', project_id: 'prj_1' } } });
    expect(ok.success).toBe(false);
    const good = ScheduleCreateSchema.parse({ name: 'x', trigger: { type: 'daily', times: ['09:00'] }, task: { prompt: 'p', project: { mode: 'fresh' } } });
    expect(good.task.permission_mode).toBe('auto');
    expect(good.policies).toMatchObject({ overlap: 'skip', missed: 'run_once', retries: 0, priority: 'batch', timeout_s: 3600 });
    expect(good.notify).toMatchObject({ on: 'failure', in_app: true, email: false });
  });

  it('is fast enough for every-minute previews', () => {
    const started = performance.now();
    const times = upcomingRuns(cron('* * * * *', 'America/New_York'), at('2026-03-08T06:00Z'), 100);
    expect(times).toHaveLength(100);
    expect(performance.now() - started).toBeLessThan(1500);
  });
});
