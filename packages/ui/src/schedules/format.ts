/** Words and numbers of the schedules views: countdowns, run status labels, the week ahead. Pure TypeScript. */
import { DAY_MS, MONTH_SHORT, WEEKDAY_SHORT, addDays, formatHhmm, formatLocalDate, localToMs, runsBetween, zonedParts } from '@moonpie/shared';
import type { Schedule, ScheduleRun, ScheduleRunStatus, ScheduleTiming } from '@moonpie/shared';

type Tone = 'neutral' | 'ok' | 'warn' | 'danger' | 'info' | 'accent' | 'gold';

/** "in 45 s", "in 12 min", "in 3 h 05 min", "in 2 days" (or "now" when due). */
export function formatCountdown(ms: number): string {
  if (ms <= 0) return 'now';
  const s = Math.ceil(ms / 1000);
  if (s < 60) return `in ${s} s`;
  const m = Math.floor(s / 60);
  if (m < 60) return `in ${m} min${s % 60 && m < 10 ? ` ${String(s % 60).padStart(2, '0')} s` : ''}`;
  const h = Math.floor(m / 60);
  if (h < 24) return `in ${h} h${m % 60 ? ` ${String(m % 60).padStart(2, '0')} min` : ''}`;
  const d = Math.floor(h / 24);
  if (d < 14) return `in ${d} day${d === 1 ? '' : 's'}${h % 24 && d < 3 ? ` ${h % 24} h` : ''}`;
  return `in ${Math.round(d / 7)} weeks`;
}

/** "3 min ago", "2 h ago", "yesterday", "5 days ago". */
export function formatAgo(ms: number): string {
  if (ms < 45_000) return 'just now';
  const m = Math.round(ms / 60_000);
  if (m < 60) return `${m} min ago`;
  const h = Math.round(m / 60);
  if (h < 24) return `${h} h ago`;
  const d = Math.round(h / 24);
  return d === 1 ? 'yesterday' : `${d} days ago`;
}

/** 4.2 s, 3 min 12 s, 1 h 04 min. */
export function formatRunDuration(seconds: number | null): string {
  if (seconds === null || !Number.isFinite(seconds)) return '—';
  const s = Math.max(0, Math.round(seconds));
  if (s < 60) return `${s} s`;
  if (s < 3600) return `${Math.floor(s / 60)} min${s % 60 ? ` ${s % 60} s` : ''}`;
  return `${Math.floor(s / 3600)} h ${String(Math.floor((s % 3600) / 60)).padStart(2, '0')} min`;
}

export function runDuration(run: Pick<ScheduleRun, 'started_at' | 'finished_at'>, nowS: number): number | null {
  if (run.started_at === null) return null;
  return (run.finished_at ?? nowS) - run.started_at;
}

export const RUN_STATUS: Record<ScheduleRunStatus, { label: string; tone: Tone; pulse: boolean }> = {
  queued: { label: 'Queued', tone: 'info', pulse: true },
  running: { label: 'Running', tone: 'accent', pulse: true },
  succeeded: { label: 'Succeeded', tone: 'ok', pulse: false },
  failed: { label: 'Failed', tone: 'danger', pulse: false },
  cancelled: { label: 'Cancelled', tone: 'neutral', pulse: false },
  skipped: { label: 'Skipped', tone: 'neutral', pulse: false },
  timed_out: { label: 'Timed out', tone: 'warn', pulse: false },
};

export const OPEN_RUN: readonly ScheduleRunStatus[] = ['queued', 'running'];
export const isOpenRun = (status: ScheduleRunStatus): boolean => OPEN_RUN.includes(status);

export const REASON_LABEL: Record<ScheduleRun['reason'], string> = { scheduled: 'On time', manual: 'Run now', missed: 'Missed run', retry: 'Retry' };

export const SCHEDULE_STATUS: Record<Schedule['status'], { label: string; tone: Tone }> = {
  active: { label: 'Active', tone: 'ok' },
  paused: { label: 'Paused', tone: 'gold' },
  completed: { label: 'Completed', tone: 'neutral' },
};

/** The timing of a schedule as the engine takes it. */
export function timingOf(s: Pick<Schedule, 'trigger' | 'timezone' | 'window' | 'max_runs' | 'jitter_s'>): ScheduleTiming {
  return { trigger: s.trigger, timezone: s.timezone, window: s.window, max_runs: s.max_runs, jitter_s: s.jitter_s };
}

/** A short excerpt of a long text, cut at a word. */
export function excerpt(text: string, max = 180): string {
  const clean = text.replace(/\s+/g, ' ').trim();
  if (clean.length <= max) return clean;
  const cut = clean.slice(0, max);
  const space = cut.lastIndexOf(' ');
  return `${(space > max * 0.6 ? cut.slice(0, space) : cut).replace(/[,.;:]$/, '')}…`;
}

// ---------------------------------------------------------------- the week ahead

export interface DayRuns {
  /** Stable key per schedule. */
  scheduleId: string;
  name: string;
  /** Position of the schedule in the list (picks its colour). */
  index: number;
  /** Local `HH:MM` labels in the viewer's zone. */
  times: string[];
  /** Total runs that day (times holds at most a few). */
  count: number;
  first: number;
}

export interface WeekDay {
  key: string;
  /** "Today", "Tomorrow", "Thu". */
  label: string;
  /** "26 Nov". */
  date: string;
  weekend: boolean;
  runs: DayRuns[];
  total: number;
}

/**
 * The next 7 days (today included) in `viewZone`, with each schedule's run times that fall in each day, computed
 * locally with the shared engine. Paused and completed schedules are left out. A day shows at most `perDay` times
 * of one schedule; `count` has the full number.
 */
export function weekAhead(schedules: readonly Schedule[], nowMs: number, viewZone: string, perDay = 3): WeekDay[] {
  const today = zonedParts(nowMs, viewZone);
  const days: WeekDay[] = [];
  const starts: number[] = [];
  for (let i = 0; i < 7; i += 1) {
    const date = addDays(today, i);
    const start = localToMs({ ...date, hour: 0, minute: 0, second: 0 }, viewZone);
    starts.push(start);
    const weekday = zonedParts(start + 12 * 3_600_000, viewZone).weekday;
    days.push({
      key: formatLocalDate(date), label: i === 0 ? 'Today' : i === 1 ? 'Tomorrow' : (WEEKDAY_SHORT[weekday] as string), date: `${date.day} ${MONTH_SHORT[date.month - 1]}`,
      weekend: weekday === 0 || weekday === 6, runs: [], total: 0,
    });
  }
  const end = localToMs({ ...addDays(today, 7), hour: 0, minute: 0, second: 0 }, viewZone);
  schedules.forEach((s, index) => {
    if (s.status !== 'active') return;
    let times: number[];
    try {
      // At most 2000 runs a week (every 5 minutes); denser schedules show what fits, the count says the rest.
      times = runsBetween(timingOf(s), nowMs, Math.min(end, nowMs + 7 * DAY_MS), 2000, { runsSoFar: s.run_count, createdAtMs: s.created_at * 1000 });
    } catch {
      times = [];
    }
    for (const ms of times) {
      let d = 6;
      while (d > 0 && ms < (starts[d] as number)) d -= 1;
      const day = days[d] as WeekDay;
      let entry = day.runs.find((r) => r.scheduleId === s.id);
      if (!entry) {
        entry = { scheduleId: s.id, name: s.name, index, times: [], count: 0, first: ms };
        day.runs.push(entry);
      }
      entry.count += 1;
      day.total += 1;
      if (entry.times.length < perDay) {
        const p = zonedParts(ms, viewZone);
        entry.times.push(formatHhmm(p.hour * 60 + p.minute));
      }
    }
  });
  for (const day of days) day.runs.sort((a, b) => a.first - b.first);
  return days;
}

/** Hue slots for schedule colours (tokens, so every palette works). */
export const SCHEDULE_HUES = ['var(--mp-series-1)', 'var(--mp-series-2)', 'var(--mp-series-3)', 'var(--mp-series-4)', 'var(--mp-series-5)', 'var(--mp-series-6)', 'var(--mp-series-7)', 'var(--mp-series-8)'] as const;
export const hueOf = (index: number): string => SCHEDULE_HUES[index % SCHEDULE_HUES.length] as string;

/** A notification's channel results as short words ("in-app sent, email skipped: ..."). */
export function channelSummary(notifications: Record<string, string>): string {
  return Object.entries(notifications).map(([channel, result]) => `${channel.replace('_', '-')}: ${result}`).join(' · ');
}
