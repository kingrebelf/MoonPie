/**
 * A 5-field cron parser for the schedule engine (minute hour day-of-month month day-of-week).
 *
 * Written here rather than taken from a package because the same code must run unchanged on the server, in the web
 * UI and in the desktop app (pure TypeScript, no Node APIs, no time-zone library), and because the engine needs only
 * the "which dates" and "which times of day" questions answered: time zones and DST are handled by the engine.
 *
 * Supported: `*`, `?` (same as `*`), numbers, lists `1,15`, ranges `1-5`, steps `*\/15`, `8-18/2`, `5/10`,
 * month names `JAN`-`DEC`, weekday names `SUN`-`SAT` (0 and 7 are Sunday), a wrapping weekday range `FRI-MON`,
 * `L` (last day of the month) and `L-3` (third-last day) in day-of-month, `5L` / `FRIL` (last Friday of the month)
 * and `1#2` / `MON#2` (second Monday) in day-of-week, and the macros `@yearly`, `@annually`, `@monthly`, `@weekly`,
 * `@daily`, `@midnight`, `@hourly`.
 *
 * Day matching follows Vixie cron: when both day-of-month and day-of-week are restricted (neither starts with `*`
 * or `?`), a date matches when EITHER matches; otherwise both must match.
 */
import { daysInMonth, weekdayOf, type LocalDate } from './schedules-time.js';

export class CronError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'CronError';
  }
}

export interface CronSpec {
  /** The expression after macro expansion. */
  source: string;
  minutes: number[];
  hours: number[];
  /** Days 1-31 listed explicitly. */
  dom: Set<number>;
  /** `L` / `L-n`: days counted back from the last day of the month (0 = the last day). */
  domFromEnd: Set<number>;
  months: Set<number>;
  /** 0-6 */
  dow: Set<number>;
  /** `5L`: last such weekday of the month. */
  dowLast: Set<number>;
  /** `1#2`: weekday and occurrence (1-5). */
  dowNth: { weekday: number; n: number }[];
  domRestricted: boolean;
  dowRestricted: boolean;
  /** Every hour of the day is allowed (`*` in the hour field). Used for fall-back handling. */
  allHours: boolean;
}

const MACROS: Record<string, string> = {
  '@yearly': '0 0 1 1 *',
  '@annually': '0 0 1 1 *',
  '@monthly': '0 0 1 * *',
  '@weekly': '0 0 * * 0',
  '@daily': '0 0 * * *',
  '@midnight': '0 0 * * *',
  '@hourly': '0 * * * *',
};

const MONTHS = ['JAN', 'FEB', 'MAR', 'APR', 'MAY', 'JUN', 'JUL', 'AUG', 'SEP', 'OCT', 'NOV', 'DEC'];
const DAYS = ['SUN', 'MON', 'TUE', 'WED', 'THU', 'FRI', 'SAT'];

interface FieldDef {
  name: string;
  min: number;
  max: number;
  names?: string[];
  /** Index of the first name (1 for months, 0 for weekdays). */
  nameBase?: number;
}

const FIELDS: FieldDef[] = [
  { name: 'minute', min: 0, max: 59 },
  { name: 'hour', min: 0, max: 23 },
  { name: 'day-of-month', min: 1, max: 31 },
  { name: 'month', min: 1, max: 12, names: MONTHS, nameBase: 1 },
  { name: 'day-of-week', min: 0, max: 7, names: DAYS, nameBase: 0 },
];

function value(text: string, field: FieldDef): number {
  const upper = text.toUpperCase();
  if (field.names) {
    const at = field.names.indexOf(upper);
    if (at !== -1) return at + (field.nameBase ?? 0);
  }
  if (!/^\d+$/.test(text)) throw new CronError(`"${text}" is not a valid ${field.name}`);
  const number = Number(text);
  if (number < field.min || number > field.max) throw new CronError(`${field.name} ${number} is out of range (${field.min}-${field.max})`);
  return number;
}

/** Expand one comma-separated part (`*`, `5`, `1-5`, `*\/2`, `3-30/3`, `5/10`) into numbers. */
function expand(part: string, field: FieldDef): number[] {
  const [rangeText, stepText, extra] = part.split('/');
  if (extra !== undefined || rangeText === undefined || rangeText === '') throw new CronError(`"${part}" is not a valid ${field.name}`);
  let step = 1;
  if (stepText !== undefined) {
    if (!/^\d+$/.test(stepText) || Number(stepText) < 1) throw new CronError(`step "${stepText}" in the ${field.name} field must be a whole number of 1 or more`);
    step = Number(stepText);
    if (step > field.max - field.min + 1 && field.max !== 7) throw new CronError(`step ${step} is larger than the ${field.name} range`);
  }
  let start: number;
  let end: number;
  if (rangeText === '*' || rangeText === '?') {
    start = field.min;
    end = field.name === 'day-of-week' ? 6 : field.max;
  } else if (rangeText.includes('-')) {
    const [a, b, more] = rangeText.split('-');
    if (more !== undefined || a === undefined || b === undefined || a === '' || b === '') throw new CronError(`"${part}" is not a valid ${field.name} range`);
    start = value(a, field);
    end = value(b, field);
    if (start > end) {
      if (field.name !== 'day-of-week') throw new CronError(`the ${field.name} range ${a}-${b} runs backwards`);
      // A weekday range that wraps the week: FRI-MON = 5,6,0,1.
      end += 7;
    }
  } else {
    start = value(rangeText, field);
    end = stepText !== undefined ? (field.name === 'day-of-week' ? 6 : field.max) : start;
  }
  const out: number[] = [];
  for (let n = start; n <= end; n += step) out.push(field.name === 'day-of-week' ? n % 7 : n);
  return out;
}

const sorted = (values: Iterable<number>): number[] => [...new Set(values)].sort((a, b) => a - b);

/** Parse a cron expression. Throws `CronError` with a message meant for people. */
export function parseCron(expression: string): CronSpec {
  const raw = typeof expression === 'string' ? expression.trim().replace(/\s+/g, ' ') : '';
  if (!raw) throw new CronError('the cron expression is empty');
  if (raw.length > 200) throw new CronError('the cron expression is too long');
  const source = raw.startsWith('@') ? MACROS[raw.toLowerCase()] : raw;
  if (!source) throw new CronError(`unknown macro "${raw}" (use @yearly, @monthly, @weekly, @daily or @hourly)`);
  const fields = source.split(' ');
  if (fields.length === 6) throw new CronError('use 5 fields (minute hour day-of-month month day-of-week); seconds are not supported');
  if (fields.length !== 5) throw new CronError(`a cron expression has 5 fields (minute hour day-of-month month day-of-week); this one has ${fields.length}`);
  const [minuteText, hourText, domText, monthText, dowText] = fields as [string, string, string, string, string];

  const minutes = sorted(minuteText.split(',').flatMap((part) => expand(part, FIELDS[0] as FieldDef)));
  const hours = sorted(hourText.split(',').flatMap((part) => expand(part, FIELDS[1] as FieldDef)));
  const months = new Set(monthText.split(',').flatMap((part) => expand(part, FIELDS[3] as FieldDef)));

  const dom = new Set<number>();
  const domFromEnd = new Set<number>();
  for (const part of domText.split(',')) {
    const upper = part.toUpperCase();
    if (upper === 'L') domFromEnd.add(0);
    else if (/^L-\d+$/.test(upper)) {
      const back = Number(upper.slice(2));
      if (back > 30) throw new CronError(`"${part}" goes back more than 30 days`);
      domFromEnd.add(back);
    } else if (upper.includes('W')) throw new CronError('"W" (nearest weekday) is not supported; use a day-of-week field instead');
    else for (const day of expand(part, FIELDS[2] as FieldDef)) dom.add(day);
  }

  const dow = new Set<number>();
  const dowLast = new Set<number>();
  const dowNth: { weekday: number; n: number }[] = [];
  const dowField = FIELDS[4] as FieldDef;
  for (const part of dowText.split(',')) {
    const upper = part.toUpperCase();
    const last = /^(\w+)L$/.exec(upper);
    const nth = /^(\w+)#(\d)$/.exec(upper);
    if (last && last[1] !== undefined && upper !== 'L') dowLast.add(value(last[1], dowField) % 7);
    else if (nth && nth[1] !== undefined) {
      const n = Number(nth[2]);
      if (n < 1 || n > 5) throw new CronError(`"${part}": the occurrence after # must be 1-5`);
      dowNth.push({ weekday: value(nth[1], dowField) % 7, n });
    } else if (upper === 'L') throw new CronError('"L" alone in the day-of-week field is ambiguous; write "SATL" or "6L" for the last Saturday');
    else for (const day of expand(part, dowField)) dow.add(day);
  }

  const unrestricted = (text: string): boolean => text.startsWith('*') || text.startsWith('?');
  return {
    source,
    minutes,
    hours,
    dom,
    domFromEnd,
    months,
    dow,
    dowLast,
    dowNth,
    domRestricted: !unrestricted(domText),
    dowRestricted: !unrestricted(dowText),
    allHours: hours.length === 24,
  };
}

function domMatches(spec: CronSpec, date: LocalDate): boolean {
  if (spec.dom.has(date.day)) return true;
  const last = daysInMonth(date.year, date.month);
  for (const back of spec.domFromEnd) if (date.day === last - back) return true;
  return false;
}

function dowMatches(spec: CronSpec, date: LocalDate): boolean {
  const weekday = weekdayOf(date);
  if (spec.dow.has(weekday)) return true;
  if (spec.dowLast.has(weekday) && date.day + 7 > daysInMonth(date.year, date.month)) return true;
  for (const { weekday: wanted, n } of spec.dowNth) if (wanted === weekday && Math.ceil(date.day / 7) === n) return true;
  return false;
}

/** Does the expression allow this calendar date? */
export function cronMatchesDate(spec: CronSpec, date: LocalDate): boolean {
  if (!spec.months.has(date.month)) return false;
  if (spec.domRestricted && spec.dowRestricted) return domMatches(spec, date) || dowMatches(spec, date);
  if (spec.domRestricted) return domMatches(spec, date);
  if (spec.dowRestricted) return dowMatches(spec, date);
  return true;
}

/** Minutes after midnight the expression fires on a matching date, ascending. */
export function cronTimesOfDay(spec: CronSpec): number[] {
  const out: number[] = [];
  for (const hour of spec.hours) for (const minute of spec.minutes) out.push(hour * 60 + minute);
  return out;
}

/** Null when the expression parses, else the reason. */
export function cronError(expression: string): string | null {
  try {
    parseCron(expression);
    return null;
  } catch (error) {
    return error instanceof Error ? error.message : String(error);
  }
}
