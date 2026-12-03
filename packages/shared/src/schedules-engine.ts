/**
 * The schedule trigger engine: when does a schedule run next, what are its next N runs, and how is it said in
 * English. Pure TypeScript shared by the server, the web UI and the desktop app.
 *
 * Time semantics (docs/SCHEDULES.md, "Time zones and DST"):
 * - Wall-clock triggers (once, daily, weekly, monthly, cron, every N days) name times on the clock of the schedule's
 *   zone. A time that happens twice when clocks go back runs once, at its first occurrence (cron expressions whose
 *   hour field is `*` run in both occurrences, like Vixie cron). A time skipped when clocks go forward runs at the
 *   shifted time (02:30 becomes 03:30), unless that instant is already a run, in which case it is not doubled.
 * - Every N minutes / hours is exact elapsed time from the anchor: a DST change does not move it.
 */
import { cronMatchesDate, cronTimesOfDay, parseCron, type CronSpec } from './schedules-cron.js';
import type { IntervalTrigger, MonthlyTrigger, ScheduleTiming, ScheduleTrigger, SchedulePreview, SchedulePreviewTime } from './schedules.js';
import {
  HOUR_MS, MINUTE_MS, MONTH_NAMES, WEEKDAY_NAMES, addDays, compareDates, daysBetween, daysInMonth, formatHhmm, formatLocalDateTime,
  formatRunTime, isDateOnly, isValidTimeZone, localToMs, msToLocalText, parseHhmm, parseLocalDateTime, resolveLocal, weekdayOf, zonedParts,
  type LocalDate, type LocalDateTime,
} from './schedules-time.js';

/** Days looked ahead for the next match: enough for Feb 29 on a given weekday-free rule (8-year leap gaps). */
const MAX_SEARCH_DAYS = 366 * 9;
/** The most a DST change moves a wall clock, minutes (generous: real changes are 30-120 minutes). */
const MAX_SHIFT_MIN = 180;

export interface NextRunOptions {
  /** Runs fired so far; with `max_runs` the engine stops after that many. */
  runsSoFar?: number;
  /** Grid start of an interval trigger without an anchor (the schedule's creation). */
  createdAtMs?: number;
}

// ---- helpers --------------------------------------------------------------------------------------------------

function local(date: LocalDate, minuteOfDay: number): LocalDateTime {
  return { ...date, hour: Math.floor(minuteOfDay / 60), minute: minuteOfDay % 60, second: 0 };
}

function sortedTimes(times: readonly string[]): number[] {
  return [...new Set(times.map((time) => parseHhmm(time)).filter((value): value is number => value !== null))].sort((a, b) => a - b);
}

/** The window as instants: start inclusive, end inclusive (a date-only end means the end of that day). */
export function windowBounds(timing: Pick<ScheduleTiming, 'window' | 'timezone'>): { start: number | null; end: number | null } {
  const zone = timing.timezone;
  let start: number | null = null;
  let end: number | null = null;
  const startText = timing.window?.start;
  const endText = timing.window?.end;
  if (startText) {
    const parsed = parseLocalDateTime(startText);
    if (parsed) start = localToMs(parsed, zone);
  }
  if (endText) {
    const parsed = parseLocalDateTime(endText);
    if (parsed) end = isDateOnly(endText) ? localToMs({ ...addDays(parsed, 1), hour: 0, minute: 0, second: 0 }, zone) - 1 : localToMs(parsed, zone);
  }
  return { start, end };
}

/**
 * The next instant strictly after `after` among wall-clock candidates: `dateMatches` picks the dates, `timesOf` the
 * minutes after midnight on a date. `bothOccurrences` keeps the second instant of a repeated (fall-back) wall clock.
 */
function wallClockNext(
  after: number,
  zone: string,
  dateMatches: (date: LocalDate) => boolean,
  timesOf: (date: LocalDate) => number[],
  bothOccurrences = false,
): number | null {
  const now = zonedParts(after, zone);
  const today: LocalDate = { year: now.year, month: now.month, day: now.day };
  const nowMinute = now.hour * 60 + now.minute;
  let date = addDays(today, -1);
  for (let i = 0; i < MAX_SEARCH_DAYS; i += 1, date = addDays(date, 1)) {
    if (!dateMatches(date)) continue;
    const offset = compareDates(date, today);
    let best: number | null = null;
    let bestMinute = 0;
    for (const minute of timesOf(date)) {
      // Skip what is clearly before `after` without asking the time zone.
      if (offset < 0 && minute <= 24 * 60 + nowMinute - MAX_SHIFT_MIN) continue;
      if (offset === 0 && minute < nowMinute - MAX_SHIFT_MIN) continue;
      if (best !== null && minute > bestMinute + MAX_SHIFT_MIN) break;
      const resolved = resolveLocal(local(date, minute), zone);
      for (const ms of bothOccurrences ? resolved.all : [resolved.ms]) {
        if (ms > after && (best === null || ms < best)) {
          best = ms;
          bestMinute = minute;
        }
      }
    }
    if (best !== null) return best;
  }
  return null;
}

function monthlyDateMatches(trigger: MonthlyTrigger, date: LocalDate): boolean {
  if (trigger.months?.length && !trigger.months.includes(date.month)) return false;
  const last = daysInMonth(date.year, date.month);
  const on = trigger.on;
  if ('day' in on) return on.day === 'last' ? date.day === last : date.day === Math.min(on.day, last);
  if (weekdayOf(date) !== on.weekday) return false;
  return on.nth === 'last' ? date.day + 7 > last : Math.ceil(date.day / 7) === on.nth;
}

function weekdayFilter(days: readonly number[] | undefined): ((weekday: number) => boolean) {
  if (!days || days.length === 0 || days.length === 7) return () => true;
  const set = new Set(days);
  return (weekday) => set.has(weekday);
}

const cronCache = new Map<string, CronSpec>();
function cron(expression: string): CronSpec {
  let spec = cronCache.get(expression);
  if (!spec) {
    spec = parseCron(expression);
    if (cronCache.size > 500) cronCache.clear();
    cronCache.set(expression, spec);
  }
  return spec;
}

/** Start of an interval grid: the anchor, else the creation time, else the next whole minute after `after`. */
function intervalAnchor(trigger: IntervalTrigger, zone: string, after: number, createdAtMs?: number): number {
  if (trigger.anchor) {
    const parsed = parseLocalDateTime(trigger.anchor);
    if (parsed) return localToMs(parsed, zone);
  }
  if (createdAtMs !== undefined) return Math.ceil(createdAtMs / MINUTE_MS) * MINUTE_MS;
  return Math.floor(after / MINUTE_MS) * MINUTE_MS + MINUTE_MS;
}

function intervalNext(trigger: IntervalTrigger, zone: string, after: number, createdAtMs?: number): number | null {
  if (trigger.unit === 'days') {
    const anchorText = trigger.anchor ?? (createdAtMs !== undefined ? msToLocalText(Math.ceil(createdAtMs / MINUTE_MS) * MINUTE_MS, zone) : null);
    const anchor = anchorText ? parseLocalDateTime(anchorText) : null;
    const base: LocalDateTime = anchor ?? zonedParts(intervalAnchor(trigger, zone, after), zone);
    const minute = base.hour * 60 + base.minute;
    const now = zonedParts(after, zone);
    const elapsed = daysBetween(base, now);
    let k = Math.max(0, Math.floor(elapsed / trigger.every) - 1);
    for (let tries = 0; tries < 6; tries += 1, k += 1) {
      const ms = localToMs(local(addDays(base, k * trigger.every), minute), zone);
      if (ms > after) return ms;
    }
    return null;
  }
  const step = trigger.every * (trigger.unit === 'hours' ? HOUR_MS : MINUTE_MS);
  const anchor = intervalAnchor(trigger, zone, after, createdAtMs);
  const ceilGrid = (from: number): number => (from <= anchor ? anchor : anchor + Math.ceil((from - anchor) / step) * step);
  let candidate = ceilGrid(after + 1);
  const days = weekdayFilter(trigger.weekdays);
  const start = trigger.between ? parseHhmm(trigger.between.start) : null;
  const end = trigger.between ? parseHhmm(trigger.between.end) : null;
  if (start === null && end === null && !trigger.weekdays?.length) return candidate;
  const intervals: [number, number][] = start === null || end === null ? [[0, 1439]] : start <= end ? [[start, end]] : [[0, end], [start, 1439]];
  const allowed = (ms: number): boolean => {
    const parts = zonedParts(ms, zone);
    if (!days(parts.weekday)) return false;
    const minute = parts.hour * 60 + parts.minute;
    return intervals.some(([a, b]) => minute >= a && minute <= b);
  };
  /** The first instant at or after `ms` inside the filter. */
  const opening = (ms: number): number | null => {
    const parts = zonedParts(ms, zone);
    const today: LocalDate = { year: parts.year, month: parts.month, day: parts.day };
    const minute = parts.hour * 60 + parts.minute;
    for (let i = 0; i < 9; i += 1) {
      const date = addDays(today, i);
      if (!days(weekdayOf(date))) continue;
      for (const [a, b] of intervals) {
        if (i === 0 && minute > b) continue;
        if (i === 0 && minute >= a) return ms;
        return localToMs(local(date, a), zone);
      }
    }
    return null;
  };
  for (let tries = 0; tries < 5000; tries += 1) {
    if (allowed(candidate)) return candidate;
    const open = opening(candidate);
    if (open === null) return null;
    const next = ceilGrid(Math.max(open, candidate + 1));
    candidate = next;
  }
  return null;
}

/** The next nominal run time of the trigger alone, strictly after `after`. */
export function triggerNext(trigger: ScheduleTrigger, zone: string, after: number, createdAtMs?: number): number | null {
  switch (trigger.type) {
    case 'once': {
      const parsed = parseLocalDateTime(trigger.at);
      if (!parsed) return null;
      const at = localToMs(parsed, zone);
      return at > after ? at : null;
    }
    case 'interval':
      return intervalNext(trigger, zone, after, createdAtMs);
    case 'daily': {
      const times = sortedTimes(trigger.times);
      const days = weekdayFilter(trigger.weekdays);
      return wallClockNext(after, zone, (date) => days(weekdayOf(date)), () => times);
    }
    case 'weekly': {
      const times = sortedTimes(trigger.times);
      const days = weekdayFilter(trigger.days);
      return wallClockNext(after, zone, (date) => days(weekdayOf(date)), () => times);
    }
    case 'monthly': {
      const times = sortedTimes(trigger.times);
      return wallClockNext(after, zone, (date) => monthlyDateMatches(trigger, date), () => times);
    }
    case 'cron': {
      const spec = cron(trigger.expression);
      const times = cronTimesOfDay(spec);
      return wallClockNext(after, zone, (date) => cronMatchesDate(spec, date), () => times, spec.allHours);
    }
    default:
      return null;
  }
}

/** The next nominal run time of a schedule strictly after `afterMs`, window and run limit included. */
export function nextRunTime(timing: ScheduleTiming, afterMs: number, options: NextRunOptions = {}): number | null {
  if (!isValidTimeZone(timing.timezone)) return null;
  if (timing.max_runs && (options.runsSoFar ?? 0) >= timing.max_runs) return null;
  const { start, end } = windowBounds(timing);
  const after = start !== null && start - 1 > afterMs ? start - 1 : afterMs;
  let next: number | null;
  try {
    next = triggerNext(timing.trigger, timing.timezone, after, options.createdAtMs);
  } catch {
    return null;
  }
  if (next === null || (end !== null && next > end)) return null;
  return next;
}

/** The next `count` nominal run times after `fromMs`. */
export function upcomingRuns(timing: ScheduleTiming, fromMs: number, count: number, options: NextRunOptions = {}): number[] {
  const out: number[] = [];
  let after = fromMs;
  let runs = options.runsSoFar ?? 0;
  while (out.length < count) {
    const next = nextRunTime(timing, after, { ...options, runsSoFar: runs });
    if (next === null) break;
    out.push(next);
    after = next;
    runs += 1;
  }
  return out;
}

/** Nominal run times in `(fromMs, toMs]`, at most `limit`. */
export function runsBetween(timing: ScheduleTiming, fromMs: number, toMs: number, limit: number, options: NextRunOptions = {}): number[] {
  const out: number[] = [];
  let after = fromMs;
  let runs = options.runsSoFar ?? 0;
  while (out.length < limit) {
    const next = nextRunTime(timing, after, { ...options, runsSoFar: runs });
    if (next === null || next > toMs) break;
    out.push(next);
    after = next;
    runs += 1;
  }
  return out;
}

/** FNV-1a: a small, stable 32-bit hash. */
function hash32(text: string): number {
  let hash = 0x811c9dc5;
  for (let i = 0; i < text.length; i += 1) {
    hash ^= text.charCodeAt(i);
    hash = Math.imul(hash, 0x01000193);
  }
  // final avalanche (murmur3 fmix32) so near-identical inputs spread over the whole range
  hash ^= hash >>> 16;
  hash = Math.imul(hash, 0x85ebca6b);
  hash ^= hash >>> 13;
  hash = Math.imul(hash, 0xc2b2ae35);
  hash ^= hash >>> 16;
  return hash >>> 0;
}

/** Delay of one run in `[0, jitterS)` seconds as milliseconds: the same for the same seed and time, always. */
export function jitterMs(seed: string, nominalMs: number, jitterS: number | undefined): number {
  if (!jitterS || jitterS <= 0) return 0;
  return Math.floor((hash32(`${seed}:${nominalMs}`) / 0x1_0000_0000) * jitterS * 1000);
}

/** Fill what the server fills on create: an interval trigger's anchor (the next whole minute). */
export function withDefaults(timing: ScheduleTiming, nowMs: number): ScheduleTiming {
  if (timing.trigger.type === 'interval' && !timing.trigger.anchor) {
    const anchor = msToLocalText(Math.ceil((nowMs + 1) / MINUTE_MS) * MINUTE_MS, timing.timezone);
    return { ...timing, trigger: { ...timing.trigger, anchor } };
  }
  return timing;
}

// ---- validation -----------------------------------------------------------------------------------------------

export interface TimingCheckOptions {
  nowMs: number;
  /** Shortest allowed gap between runs, seconds. */
  minIntervalS?: number;
}

/** Problems people can fix, in plain words. Empty when the timing is fine. Assumes the zod schema passed. */
export function timingIssues(timing: ScheduleTiming, options: TimingCheckOptions): string[] {
  const issues: string[] = [];
  if (!isValidTimeZone(timing.timezone)) return [`unknown time zone "${timing.timezone}"`];
  const trigger = timing.trigger;
  if (trigger.type === 'interval') {
    if (trigger.unit === 'days' && (trigger.between || trigger.weekdays?.length)) issues.push('"between" and "weekdays" apply to minutes and hours only; for days, pick the time with the anchor');
    if (trigger.between && trigger.between.start === trigger.between.end) issues.push('the "between" window starts and ends at the same time');
  }
  if ((trigger.type === 'daily' || trigger.type === 'weekly' || trigger.type === 'monthly') && new Set(trigger.times).size !== trigger.times.length) issues.push('a time is listed twice');
  if (trigger.type === 'cron') {
    try {
      parseCron(trigger.expression);
    } catch (error) {
      issues.push(error instanceof Error ? error.message : String(error));
      return issues;
    }
  }
  const { start, end } = windowBounds(timing);
  if (start !== null && end !== null && end <= start) issues.push('the window ends before it starts');
  if (issues.length) return issues;
  const times = upcomingRuns(timing, options.nowMs, 120, { createdAtMs: options.nowMs });
  if (times.length === 0) {
    if (trigger.type === 'once') issues.push('that time is in the past');
    else if (end !== null && end <= options.nowMs) issues.push('the window is already over');
    else issues.push('this timing never runs');
  }
  if (options.minIntervalS && times.length >= 2) {
    const gap = minGapMs(times);
    if (gap !== null && gap < options.minIntervalS * 1000) {
      issues.push(`runs would be ${describeSeconds(gap / 1000)} apart; this server allows at most one run every ${describeSeconds(options.minIntervalS)}`);
    }
  }
  return issues;
}

function minGapMs(times: number[]): number | null {
  let gap: number | null = null;
  for (let i = 1; i < times.length; i += 1) {
    const diff = (times[i] as number) - (times[i - 1] as number);
    if (gap === null || diff < gap) gap = diff;
  }
  return gap;
}

export function describeSeconds(seconds: number): string {
  const s = Math.round(seconds);
  if (s < 60) return `${s} second${s === 1 ? '' : 's'}`;
  if (s < 3600 && s % 60 === 0) return `${s / 60} minute${s === 60 ? '' : 's'}`;
  if (s < 3600) return `${Math.floor(s / 60)} min ${s % 60} s`;
  if (s % 86_400 === 0) return `${s / 86_400} day${s === 86_400 ? '' : 's'}`;
  if (s % 3600 === 0) return `${s / 3600} hour${s === 3600 ? '' : 's'}`;
  return `${Math.floor(s / 3600)} h ${Math.round((s % 3600) / 60)} min`;
}

// ---- description ----------------------------------------------------------------------------------------------

export function joinList(items: string[], conjunction = 'and'): string {
  if (items.length <= 1) return items[0] ?? '';
  return `${items.slice(0, -1).join(', ')} ${conjunction} ${items.at(-1)}`;
}

const ORDINALS = ['first', 'second', 'third', 'fourth', 'fifth'];

export function ordinal(n: number): string {
  const tens = n % 100;
  const suffix = tens >= 11 && tens <= 13 ? 'th' : n % 10 === 1 ? 'st' : n % 10 === 2 ? 'nd' : n % 10 === 3 ? 'rd' : 'th';
  return `${n}${suffix}`;
}

/** "day", "weekday", "Monday and Friday", "Saturday and Sunday". */
function dayPhrase(days: readonly number[] | undefined): string {
  const set = [...new Set(days ?? [])].sort((a, b) => a - b);
  if (set.length === 0 || set.length === 7) return 'day';
  if (set.length === 5 && set.join() === '1,2,3,4,5') return 'weekday';
  // Monday first reads better than Sunday first.
  const ordered = [...set.filter((day) => day !== 0), ...set.filter((day) => day === 0)];
  return joinList(ordered.map((day) => WEEKDAY_NAMES[day] as string));
}

/** "weekdays", "Mondays and Fridays", "every day". */
function pluralDays(days: readonly number[]): string {
  const phrase = dayPhrase(days);
  if (phrase === 'day') return 'every day';
  if (phrase === 'weekday') return 'weekdays';
  const set = [...new Set(days)].sort((a, b) => a - b);
  const ordered = [...set.filter((day) => day !== 0), ...set.filter((day) => day === 0)];
  return joinList(ordered.map((day) => `${WEEKDAY_NAMES[day]}s`));
}

function timesPhrase(times: readonly string[]): string {
  const sorted = sortedTimes(times);
  if (sorted.length > 6) return `${sorted.length} times a day, from ${formatHhmm(sorted[0] as number)} to ${formatHhmm(sorted.at(-1) as number)}`;
  return `at ${joinList(sorted.map(formatHhmm))}`;
}

function unitPhrase(every: number, unit: 'minutes' | 'hours' | 'days'): string {
  const singular = unit.slice(0, -1);
  return every === 1 ? `Every ${singular}` : `Every ${every} ${unit}`;
}

function evenStep(values: number[], size: number): number | null {
  if (values.length < 2 || values[0] !== 0) return null;
  const step = (values[1] as number) - (values[0] as number);
  if (size % step !== 0 || values.length !== size / step) return null;
  return values.every((value, index) => value === index * step) ? step : null;
}

function describeCron(expression: string): string {
  let spec: CronSpec;
  try {
    spec = parseCron(expression);
  } catch {
    return `Cron "${expression}" (invalid)`;
  }
  // When
  let when: string;
  const minuteStep = evenStep(spec.minutes, 60);
  const hourStep = evenStep(spec.hours, 24);
  const hourSpan = spec.hours.length > 1 && spec.hours.every((hour, index) => index === 0 || hour === (spec.hours[index - 1] as number) + 1)
    ? `from ${formatHhmm((spec.hours[0] as number) * 60)} to ${formatHhmm((spec.hours.at(-1) as number) * 60 + (spec.minutes.at(-1) as number))}`
    : null;
  if (spec.minutes.length === 60 && spec.allHours) when = 'Every minute';
  else if (minuteStep !== null && spec.allHours) when = `Every ${minuteStep} minutes`;
  else if (minuteStep !== null && hourSpan) when = `Every ${minuteStep} minutes ${hourSpan}`;
  else if (spec.minutes.length === 1 && spec.allHours) when = `Every hour at minute ${spec.minutes[0]}`;
  else if (spec.minutes.length === 1 && hourStep !== null) when = `Every ${hourStep} hours at minute ${spec.minutes[0]}`;
  else if (spec.minutes.length === 1 && hourSpan && spec.hours.length > 6) when = `Every hour at minute ${spec.minutes[0]} ${hourSpan}`;
  else {
    const times = cronTimesOfDay(spec);
    when = times.length > 6 ? `${times.length} times a day` : `At ${joinList(times.map(formatHhmm))}`;
  }
  // Which days
  let days = '';
  const parts: string[] = [];
  if (spec.domRestricted) {
    const doms = [...spec.dom].sort((a, b) => a - b).map(ordinal);
    for (const back of [...spec.domFromEnd].sort((a, b) => a - b)) doms.push(back === 0 ? 'last day' : `${ordinal(back + 1)}-last day`);
    parts.push(`on the ${joinList(doms)} of the month`);
  }
  if (spec.dowRestricted) {
    const special = [
      ...(spec.dow.size ? [pluralDays([...spec.dow])] : []),
      ...[...spec.dowLast].sort((a, b) => a - b).map((day) => `the last ${WEEKDAY_NAMES[day]}`),
      ...spec.dowNth.map(({ weekday, n }) => `the ${ORDINALS[n - 1]} ${WEEKDAY_NAMES[weekday]}`),
    ];
    parts.push(`on ${joinList(special)}`);
  }
  if (parts.length === 2) days = ` ${parts[0]} or ${parts[1]}`;
  else if (parts.length === 1) days = ` ${parts[0]}`;
  const months = spec.months.size === 12 ? '' : ` in ${joinList([...spec.months].sort((a, b) => a - b).map((month) => MONTH_NAMES[month - 1] as string))}`;
  return `${when}${days}${months} (cron ${spec.source})`;
}

function onceLabel(text: string): string {
  const parsed = parseLocalDateTime(text);
  if (!parsed) return text;
  const weekday = WEEKDAY_NAMES[weekdayOf(parsed)] as string;
  return `${weekday.slice(0, 3)} ${parsed.day} ${(MONTH_NAMES[parsed.month - 1] as string).slice(0, 3)} ${parsed.year} at ${formatHhmm(parsed.hour * 60 + parsed.minute)}`;
}

function dateLabel(text: string): string {
  const parsed = parseLocalDateTime(text);
  if (!parsed) return text;
  const base = `${parsed.day} ${(MONTH_NAMES[parsed.month - 1] as string).slice(0, 3)} ${parsed.year}`;
  return isDateOnly(text) ? base : `${base} ${formatHhmm(parsed.hour * 60 + parsed.minute)}`;
}

/** The trigger in plain English, without zone or limits. */
export function describeTrigger(trigger: ScheduleTrigger): string {
  switch (trigger.type) {
    case 'once':
      return `Once, on ${onceLabel(trigger.at)}`;
    case 'interval': {
      if (trigger.unit === 'days') {
        const anchor = trigger.anchor ? parseLocalDateTime(trigger.anchor) : null;
        const at = anchor ? ` at ${formatHhmm(anchor.hour * 60 + anchor.minute)}` : '';
        return `${unitPhrase(trigger.every, 'days')}${at}${anchor && trigger.every > 1 ? `, starting ${dateLabel(trigger.anchor?.slice(0, 10) ?? '')}` : ''}`;
      }
      let text = unitPhrase(trigger.every, trigger.unit);
      if (trigger.between) text += ` between ${trigger.between.start} and ${trigger.between.end}`;
      const days = dayPhrase(trigger.weekdays);
      if (days !== 'day') text += days === 'weekday' ? ' on weekdays' : ` on ${days}`;
      return text;
    }
    case 'daily':
      return `Every ${dayPhrase(trigger.weekdays)} ${timesPhrase(trigger.times)}`;
    case 'weekly':
      return `Every ${dayPhrase(trigger.days)} ${timesPhrase(trigger.times)}`;
    case 'monthly': {
      const on = trigger.on;
      const day = 'day' in on
        ? on.day === 'last' ? 'the last day' : `the ${ordinal(on.day)}`
        : `the ${on.nth === 'last' ? 'last' : ORDINALS[on.nth - 1]} ${WEEKDAY_NAMES[on.weekday]}`;
      const months = trigger.months?.length && trigger.months.length < 12
        ? joinList([...trigger.months].sort((a, b) => a - b).map((month) => MONTH_NAMES[month - 1] as string))
        : 'every month';
      return `On ${day} of ${months} ${timesPhrase(trigger.times)}`;
    }
    case 'cron':
      return describeCron(trigger.expression);
    default:
      return 'Unknown trigger';
  }
}

/** "Every weekday at 09:00 and 17:30 (America/Denver)", plus window, run limit and jitter when set. */
export function describeTiming(timing: ScheduleTiming): string {
  const extras: string[] = [];
  if (timing.window?.start) extras.push(`from ${dateLabel(timing.window.start)}`);
  if (timing.window?.end) extras.push(`until ${dateLabel(timing.window.end)}`);
  if (timing.max_runs) extras.push(`at most ${timing.max_runs} run${timing.max_runs === 1 ? '' : 's'}`);
  if (timing.jitter_s) extras.push(`up to ${describeSeconds(timing.jitter_s)} late at random`);
  return `${describeTrigger(timing.trigger)} (${timing.timezone})${extras.length ? `, ${extras.join(', ')}` : ''}`;
}

/** Everything the editor shows: description, the next `count` times and any problems. */
export function previewTiming(timing: ScheduleTiming, options: { fromMs: number; count: number; seed?: string; minIntervalS?: number; createdAtMs?: number; runsSoFar?: number }): SchedulePreview {
  const filled = withDefaults(timing, options.createdAtMs ?? options.fromMs);
  const issues = timingIssues(filled, { nowMs: options.fromMs, minIntervalS: options.minIntervalS });
  const nominal = upcomingRuns(filled, options.fromMs, options.count, { runsSoFar: options.runsSoFar, createdAtMs: options.createdAtMs ?? options.fromMs });
  const times: SchedulePreviewTime[] = nominal.map((ms) => {
    const fires = ms + (options.seed ? jitterMs(options.seed, ms, filled.jitter_s) : 0);
    return { at: ms / 1000, fires_at: fires / 1000, local: formatLocalDateTime(zonedParts(ms, filled.timezone)), label: formatRunTime(ms, filled.timezone) };
  });
  const gap = minGapMs(nominal);
  return { timezone: filled.timezone, description: describeTiming(filled), times, issues, min_gap_s: gap === null ? null : gap / 1000 };
}
