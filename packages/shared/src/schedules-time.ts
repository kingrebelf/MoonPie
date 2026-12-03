/**
 * Wall-clock arithmetic in IANA time zones for the schedule engine. Pure TypeScript over `Intl.DateTimeFormat`, so
 * the server, the web UI and the desktop app compute identical times. No `Date` local-time methods are used: every
 * local date is plain numbers, every instant is epoch milliseconds.
 */

export interface LocalDate {
  year: number;
  /** 1-12 */
  month: number;
  day: number;
}

export interface LocalDateTime extends LocalDate {
  hour: number;
  minute: number;
  second: number;
}

export interface ZonedParts extends LocalDateTime {
  /** 0 = Sunday ... 6 = Saturday */
  weekday: number;
}

export const MINUTE_MS = 60_000;
export const HOUR_MS = 3_600_000;
export const DAY_MS = 86_400_000;

const formatters = new Map<string, Intl.DateTimeFormat>();
const WEEKDAY_INDEX: Record<string, number> = { Sun: 0, Mon: 1, Tue: 2, Wed: 3, Thu: 4, Fri: 5, Sat: 6 };

function formatter(timeZone: string): Intl.DateTimeFormat {
  let found = formatters.get(timeZone);
  if (!found) {
    found = new Intl.DateTimeFormat('en-US', {
      timeZone,
      hourCycle: 'h23',
      year: 'numeric',
      month: 'numeric',
      day: 'numeric',
      hour: 'numeric',
      minute: 'numeric',
      second: 'numeric',
      weekday: 'short',
      era: 'short',
    });
    formatters.set(timeZone, found);
  }
  return found;
}

/** True for a time zone this runtime knows (`UTC`, `America/Denver`, ...). */
export function isValidTimeZone(timeZone: string): boolean {
  if (typeof timeZone !== 'string' || timeZone.length === 0 || timeZone.length > 64) return false;
  try {
    formatter(timeZone);
    return true;
  } catch {
    return false;
  }
}

/** The runtime's own time zone (the server's, or the browser's). Falls back to UTC. */
export function systemTimeZone(): string {
  try {
    const zone = new Intl.DateTimeFormat().resolvedOptions().timeZone;
    return zone && isValidTimeZone(zone) ? zone : 'UTC';
  } catch {
    return 'UTC';
  }
}

/** The wall clock of `ms` in `timeZone`. */
export function zonedParts(ms: number, timeZone: string): ZonedParts {
  const out: ZonedParts = { year: 0, month: 0, day: 0, hour: 0, minute: 0, second: 0, weekday: 0 };
  let bc = false;
  for (const part of formatter(timeZone).formatToParts(new Date(ms))) {
    switch (part.type) {
      case 'year': out.year = Number(part.value); break;
      case 'month': out.month = Number(part.value); break;
      case 'day': out.day = Number(part.value); break;
      case 'hour': out.hour = Number(part.value) % 24; break;
      case 'minute': out.minute = Number(part.value); break;
      case 'second': out.second = Number(part.value); break;
      case 'weekday': out.weekday = WEEKDAY_INDEX[part.value] ?? 0; break;
      case 'era': bc = part.value === 'BC' || part.value === 'B'; break;
      default: break;
    }
  }
  if (bc) out.year = 1 - out.year;
  return out;
}

// ---- offsets, cached in 15-minute buckets (every real transition falls on a quarter hour in UTC) ----

const offsetCache = new Map<string, Map<number, number>>();

/** Milliseconds to add to UTC to get the wall clock of `timeZone` at `ms`. */
export function offsetAt(ms: number, timeZone: string): number {
  const bucket = Math.floor(ms / (15 * MINUTE_MS));
  let cache = offsetCache.get(timeZone);
  if (!cache) {
    cache = new Map();
    offsetCache.set(timeZone, cache);
  }
  const hit = cache.get(bucket);
  if (hit !== undefined) return hit;
  const at = bucket * 15 * MINUTE_MS;
  const parts = zonedParts(at, timeZone);
  const offset = utcOf(parts) - at;
  if (cache.size > 20_000) cache.clear();
  cache.set(bucket, offset);
  return offset;
}

/** The instant whose UTC wall clock is `local` (no time zone involved). */
export function utcOf(local: LocalDate & Partial<LocalDateTime>): number {
  const date = new Date(0);
  date.setUTCFullYear(local.year, local.month - 1, local.day);
  date.setUTCHours(local.hour ?? 0, local.minute ?? 0, local.second ?? 0, 0);
  return date.getTime();
}

function sameWallClock(ms: number, local: LocalDateTime, timeZone: string): boolean {
  const parts = zonedParts(ms, timeZone);
  return parts.year === local.year && parts.month === local.month && parts.day === local.day && parts.hour === local.hour && parts.minute === local.minute;
}

export interface LocalResolution {
  /** The instant to use: the wall clock itself, the first of two (fall back), or shifted past a gap (spring forward). */
  ms: number;
  kind: 'exact' | 'ambiguous' | 'gap';
  /** Both instants of an ambiguous wall clock, earliest first. */
  all: number[];
}

/**
 * The instant at which the wall clock of `timeZone` shows `local`.
 * - A wall clock that happens twice (clocks go back) resolves to the first occurrence; `all` has both.
 * - A wall clock that never happens (clocks go forward) is shifted forward by the length of the gap
 *   (02:30 on a spring-forward night at 02:00 becomes 03:30), like Temporal's `compatible` disambiguation.
 */
export function resolveLocal(local: LocalDateTime, timeZone: string): LocalResolution {
  const t = utcOf(local);
  const before = offsetAt(t - DAY_MS, timeZone);
  const after = offsetAt(t + DAY_MS, timeZone);
  if (before === after) {
    const ms = t - before;
    // Two transitions within two days do not occur in practice; check anyway and fall through when it fails.
    if (offsetAt(ms, timeZone) === before) return { ms, kind: 'exact', all: [ms] };
  }
  const candidates = [...new Set([t - before, t - after])].filter((ms) => sameWallClock(ms, local, timeZone)).sort((a, b) => a - b);
  if (candidates.length === 2) return { ms: candidates[0] as number, kind: 'ambiguous', all: candidates };
  if (candidates.length === 1) return { ms: candidates[0] as number, kind: 'exact', all: candidates };
  // A gap: the wall clock is skipped. Using the offset in force before it moves the time forward by the gap.
  const shifted = t - before;
  return { ms: shifted, kind: 'gap', all: [shifted] };
}

export function localToMs(local: LocalDateTime, timeZone: string): number {
  return resolveLocal(local, timeZone).ms;
}

// ---- plain calendar arithmetic ----

export function isLeapYear(year: number): boolean {
  return (year % 4 === 0 && year % 100 !== 0) || year % 400 === 0;
}

export function daysInMonth(year: number, month: number): number {
  return [31, isLeapYear(year) ? 29 : 28, 31, 30, 31, 30, 31, 31, 30, 31, 30, 31][month - 1] as number;
}

/** 0 = Sunday. */
export function weekdayOf(date: LocalDate): number {
  return new Date(utcOf(date)).getUTCDay();
}

export function addDays(date: LocalDate, days: number): LocalDate {
  const moved = new Date(utcOf(date) + days * DAY_MS);
  return { year: moved.getUTCFullYear(), month: moved.getUTCMonth() + 1, day: moved.getUTCDate() };
}

/** Whole days from `a` to `b` (positive when `b` is later). */
export function daysBetween(a: LocalDate, b: LocalDate): number {
  return Math.round((utcOf(b) - utcOf(a)) / DAY_MS);
}

export function compareDates(a: LocalDate, b: LocalDate): number {
  return a.year - b.year || a.month - b.month || a.day - b.day;
}

// ---- text forms ----

const LOCAL_RE = /^(\d{4})-(\d{2})-(\d{2})(?:[T ](\d{2}):(\d{2})(?::(\d{2}))?)?$/;
const HHMM_RE = /^([01]\d|2[0-3]):([0-5]\d)$/;

/** `YYYY-MM-DD`, `YYYY-MM-DDTHH:MM` or `YYYY-MM-DDTHH:MM:SS`, checked for a real calendar date. Null when invalid. */
export function parseLocalDateTime(text: string): LocalDateTime | null {
  const match = LOCAL_RE.exec(typeof text === 'string' ? text.trim() : '');
  if (!match) return null;
  const [year, month, day] = [Number(match[1]), Number(match[2]), Number(match[3])];
  const hour = match[4] === undefined ? 0 : Number(match[4]);
  const minute = match[5] === undefined ? 0 : Number(match[5]);
  const second = match[6] === undefined ? 0 : Number(match[6]);
  if (month < 1 || month > 12 || day < 1 || day > daysInMonth(year, month)) return null;
  if (hour > 23 || minute > 59 || second > 59) return null;
  return { year, month, day, hour, minute, second };
}

/** True when the text has no time part (`YYYY-MM-DD`). */
export function isDateOnly(text: string): boolean {
  return /^\d{4}-\d{2}-\d{2}$/.test(text.trim());
}

/** `HH:MM` to minutes after midnight. Null when invalid. */
export function parseHhmm(text: string): number | null {
  const match = HHMM_RE.exec(typeof text === 'string' ? text.trim() : '');
  return match ? Number(match[1]) * 60 + Number(match[2]) : null;
}

const pad = (value: number, width = 2): string => String(value).padStart(width, '0');

export function formatHhmm(minuteOfDay: number): string {
  return `${pad(Math.floor(minuteOfDay / 60))}:${pad(minuteOfDay % 60)}`;
}

export function formatLocalDate(date: LocalDate): string {
  return `${pad(date.year, 4)}-${pad(date.month)}-${pad(date.day)}`;
}

/** `YYYY-MM-DDTHH:MM` */
export function formatLocalDateTime(local: LocalDateTime): string {
  return `${formatLocalDate(local)}T${pad(local.hour)}:${pad(local.minute)}`;
}

/** The wall clock of an instant as `YYYY-MM-DDTHH:MM`. */
export function msToLocalText(ms: number, timeZone: string): string {
  return formatLocalDateTime(zonedParts(ms, timeZone));
}

export const WEEKDAY_NAMES = ['Sunday', 'Monday', 'Tuesday', 'Wednesday', 'Thursday', 'Friday', 'Saturday'] as const;
export const WEEKDAY_SHORT = ['Sun', 'Mon', 'Tue', 'Wed', 'Thu', 'Fri', 'Sat'] as const;
export const MONTH_NAMES = ['January', 'February', 'March', 'April', 'May', 'June', 'July', 'August', 'September', 'October', 'November', 'December'] as const;
export const MONTH_SHORT = ['Jan', 'Feb', 'Mar', 'Apr', 'May', 'Jun', 'Jul', 'Aug', 'Sep', 'Oct', 'Nov', 'Dec'] as const;

/** `Tue 1 Dec 2026, 09:00`: a run time for people, in the schedule's zone. */
export function formatRunTime(ms: number, timeZone: string): string {
  const parts = zonedParts(ms, timeZone);
  return `${WEEKDAY_SHORT[parts.weekday]} ${parts.day} ${MONTH_SHORT[parts.month - 1]} ${parts.year}, ${formatHhmm(parts.hour * 60 + parts.minute)}`;
}
