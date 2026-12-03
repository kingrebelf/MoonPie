/**
 * The schedule editor's state and how it becomes the wire shapes (`ScheduleCreate`, `ScheduleUpdate`, the preview
 * request) and back. Pure TypeScript: no React, no zod (the real bundle has none, see `src/api/zod-inert.ts`), so
 * the checks here are written out in words with the shared helpers (`parseHhmm`, `cronError`, ...).
 */
import {
  MINUTE_MS, PERMISSION_MODE_RANK, addDays, cronError, describeTiming, formatHhmm, formatLocalDate, isValidTimeZone, msToLocalText, parseHhmm, parseLocalDateTime,
  previewTiming, weekdayOf, windowIssues, zonedParts,
} from '@moonpie/shared';
import type {
  AgentPermissionMode, Schedule, ScheduleAgentMode, ScheduleCreate, ScheduleNotifyOn, SchedulePolicies, SchedulePreview, SchedulePreviewRequest, ScheduleTiming,
  ScheduleTrigger, ScheduleUpdate, SchedulesInfo,
} from '@moonpie/shared';

export type WhenTab = ScheduleTrigger['type'];
export type IntervalUnit = 'minutes' | 'hours' | 'days';
export type MonthlyKind = 'day' | 'last' | 'nth';
export type Nth = 1 | 2 | 3 | 4 | 5 | 'last';

export const WHEN_TABS: { id: WhenTab; label: string }[] = [
  { id: 'once', label: 'Once' },
  { id: 'interval', label: 'Every…' },
  { id: 'daily', label: 'Times a day' },
  { id: 'weekly', label: 'Weekly' },
  { id: 'monthly', label: 'Monthly' },
  { id: 'cron', label: 'Cron' },
];

/** Everything the "When" tabs hold. Each tab keeps its own values, so switching tabs back and forth loses nothing. */
export interface WhenState {
  tab: WhenTab;
  /** Once: `YYYY-MM-DDTHH:MM`. */
  onceAt: string;
  every: number;
  unit: IntervalUnit;
  /** Minutes and hours: an optional start of the grid (`YYYY-MM-DDTHH:MM`, '' = when saved). */
  intervalStart: string;
  /** Days: the first day (`YYYY-MM-DD`) and the time of day. */
  intervalDate: string;
  intervalTime: string;
  betweenOn: boolean;
  betweenStart: string;
  betweenEnd: string;
  /** Minutes and hours: only on these weekdays (empty = every day). */
  intervalDays: number[];
  dailyTimes: string[];
  /** Empty = every day. */
  dailyDays: number[];
  weeklyDays: number[];
  weeklyTimes: string[];
  monthlyKind: MonthlyKind;
  monthlyDay: number;
  monthlyNth: Nth;
  monthlyWeekday: number;
  monthlyTimes: string[];
  /** 1-12; empty = every month. */
  months: number[];
  cron: string;
}

export interface TimingState {
  when: WhenState;
  timezone: string;
  windowStart: string;
  windowEnd: string;
  /** '' = no limit. */
  maxRuns: string;
  jitterS: number;
}

export type ProjectMode = 'existing' | 'fresh';
export type FreshSource = 'template' | 'git';

export interface TaskState {
  prompt: string;
  projectMode: ProjectMode;
  projectId: string;
  freshSource: FreshSource;
  template: string;
  gitUrl: string;
  gitBranch: string;
  keep: number;
  /** '' = the server's default model. */
  model: string;
  permissionMode: AgentPermissionMode;
  toolsLimited: boolean;
  tools: string[];
  /** '' = no limit. */
  maxTurns: string;
  tokenBudget: string;
  session: 'new' | 'continue';
  agentMode: ScheduleAgentMode;
}

export interface NotifyState {
  on: ScheduleNotifyOn;
  inApp: boolean;
  email: boolean;
  webhookUrl: string;
  /** A new secret to set ('' = keep what is there). */
  webhookSecret: string;
  /** The server holds a secret for the current webhook. */
  hasSecret: boolean;
  removeSecret: boolean;
}

export interface EditorState {
  name: string;
  description: string;
  enabled: boolean;
  timing: TimingState;
  task: TaskState;
  policies: SchedulePolicies;
  notify: NotifyState;
}

export const DEFAULT_POLICIES: SchedulePolicies = {
  overlap: 'skip', max_parallel: 2, missed: 'run_once', missed_cap: 5, retries: 0, retry_backoff_s: 60, timeout_s: 3600, priority: 'batch',
};

// ---------------------------------------------------------------- defaults

/** Tomorrow at 09:00 on the wall clock of `zone`. */
function tomorrowAt(nowMs: number, zone: string, hhmm = '09:00'): string {
  const today = zonedParts(nowMs, zone);
  return `${formatLocalDate(addDays(today, 1))}T${hhmm}`;
}

export function defaultWhen(nowMs: number, zone: string): WhenState {
  const tomorrow = tomorrowAt(nowMs, zone);
  const today = zonedParts(nowMs, zone);
  return {
    tab: 'daily',
    onceAt: tomorrow,
    every: 1,
    unit: 'hours',
    intervalStart: '',
    intervalDate: formatLocalDate(addDays(today, 1)),
    intervalTime: '09:00',
    betweenOn: false,
    betweenStart: '09:00',
    betweenEnd: '17:00',
    intervalDays: [],
    dailyTimes: ['09:00'],
    dailyDays: [],
    weeklyDays: [1],
    weeklyTimes: ['09:00'],
    monthlyKind: 'day',
    monthlyDay: 1,
    monthlyNth: 1,
    monthlyWeekday: 1,
    monthlyTimes: ['09:00'],
    months: [],
    cron: '0 9 * * 1-5',
  };
}

export function defaultEditor(nowMs: number, info: Pick<SchedulesInfo, 'server_timezone'> | undefined, options: { projectId?: string; model?: string } = {}): EditorState {
  const zone = info?.server_timezone && isValidTimeZone(info.server_timezone) ? info.server_timezone : 'UTC';
  return {
    name: '',
    description: '',
    enabled: true,
    timing: { when: defaultWhen(nowMs, zone), timezone: zone, windowStart: '', windowEnd: '', maxRuns: '', jitterS: 0 },
    task: {
      prompt: '',
      projectMode: options.projectId ? 'existing' : 'fresh',
      projectId: options.projectId ?? '',
      freshSource: 'template',
      template: 'blank',
      gitUrl: '',
      gitBranch: '',
      keep: 10,
      model: options.model ?? '',
      permissionMode: 'auto',
      toolsLimited: false,
      tools: [],
      maxTurns: '',
      tokenBudget: '',
      session: 'new',
      agentMode: 'single',
    },
    policies: { ...DEFAULT_POLICIES },
    notify: { on: 'failure', inApp: true, email: false, webhookUrl: '', webhookSecret: '', hasSecret: false, removeSecret: false },
  };
}

// ---------------------------------------------------------------- when <-> trigger

const sortTimes = (times: readonly string[]): string[] =>
  [...new Set(times)].filter((t) => parseHhmm(t) !== null).sort((a, b) => (parseHhmm(a) as number) - (parseHhmm(b) as number));
const sortNums = (values: readonly number[]): number[] => [...new Set(values)].sort((a, b) => a - b);

/** The trigger the selected tab describes. */
export function buildTrigger(when: WhenState): ScheduleTrigger {
  switch (when.tab) {
    case 'once':
      return { type: 'once', at: when.onceAt };
    case 'interval': {
      if (when.unit === 'days') {
        const anchor = when.intervalDate && when.intervalTime ? `${when.intervalDate}T${when.intervalTime}` : undefined;
        return { type: 'interval', every: when.every, unit: 'days', ...(anchor ? { anchor } : {}) };
      }
      return {
        type: 'interval',
        every: when.every,
        unit: when.unit,
        ...(when.intervalStart ? { anchor: when.intervalStart } : {}),
        ...(when.betweenOn ? { between: { start: when.betweenStart, end: when.betweenEnd } } : {}),
        ...(when.intervalDays.length > 0 && when.intervalDays.length < 7 ? { weekdays: sortNums(when.intervalDays) } : {}),
      };
    }
    case 'daily':
      return { type: 'daily', times: sortTimes(when.dailyTimes), ...(when.dailyDays.length > 0 && when.dailyDays.length < 7 ? { weekdays: sortNums(when.dailyDays) } : {}) };
    case 'weekly':
      return { type: 'weekly', days: sortNums(when.weeklyDays), times: sortTimes(when.weeklyTimes) };
    case 'monthly': {
      const on = when.monthlyKind === 'last' ? { day: 'last' as const } : when.monthlyKind === 'day' ? { day: when.monthlyDay } : { nth: when.monthlyNth, weekday: when.monthlyWeekday };
      return { type: 'monthly', on, times: sortTimes(when.monthlyTimes), ...(when.months.length > 0 && when.months.length < 12 ? { months: sortNums(when.months) } : {}) };
    }
    case 'cron':
      return { type: 'cron', expression: when.cron.trim().replace(/\s+/g, ' ') };
    default:
      return { type: 'once', at: when.onceAt };
  }
}

/** The tab state for an existing trigger; the other tabs keep `base` (their defaults). */
export function whenFromTrigger(trigger: ScheduleTrigger, base: WhenState): WhenState {
  const when: WhenState = { ...base, tab: trigger.type };
  switch (trigger.type) {
    case 'once':
      when.onceAt = trigger.at.length === 10 ? `${trigger.at}T00:00` : trigger.at.slice(0, 16).replace(' ', 'T');
      break;
    case 'interval':
      when.every = trigger.every;
      when.unit = trigger.unit;
      if (trigger.unit === 'days') {
        const anchor = trigger.anchor ? parseLocalDateTime(trigger.anchor) : null;
        if (anchor) {
          when.intervalDate = formatLocalDate(anchor);
          when.intervalTime = formatHhmm(anchor.hour * 60 + anchor.minute);
        }
      } else {
        when.intervalStart = trigger.anchor ? trigger.anchor.slice(0, 16).replace(' ', 'T') : '';
        when.betweenOn = !!trigger.between;
        if (trigger.between) {
          when.betweenStart = trigger.between.start;
          when.betweenEnd = trigger.between.end;
        }
        when.intervalDays = [...(trigger.weekdays ?? [])];
      }
      break;
    case 'daily':
      when.dailyTimes = [...trigger.times];
      when.dailyDays = [...(trigger.weekdays ?? [])];
      break;
    case 'weekly':
      when.weeklyDays = [...trigger.days];
      when.weeklyTimes = [...trigger.times];
      break;
    case 'monthly':
      when.monthlyTimes = [...trigger.times];
      when.months = [...(trigger.months ?? [])];
      if ('day' in trigger.on) {
        if (trigger.on.day === 'last') when.monthlyKind = 'last';
        else {
          when.monthlyKind = 'day';
          when.monthlyDay = trigger.on.day;
        }
      } else {
        when.monthlyKind = 'nth';
        when.monthlyNth = trigger.on.nth as Nth;
        when.monthlyWeekday = trigger.on.weekday;
      }
      break;
    case 'cron':
      when.cron = trigger.expression;
      break;
    default:
      break;
  }
  return when;
}

/** The timing as the engine and the preview route take it. */
export function buildTiming(t: TimingState): ScheduleTiming {
  const maxRuns = t.maxRuns.trim() === '' ? null : Number(t.maxRuns);
  const window = t.windowStart || t.windowEnd ? { start: t.windowStart || null, end: t.windowEnd || null } : undefined;
  return {
    trigger: buildTrigger(t.when),
    timezone: t.timezone,
    ...(window ? { window } : {}),
    ...(maxRuns !== null && Number.isFinite(maxRuns) ? { max_runs: maxRuns } : {}),
    ...(t.jitterS > 0 ? { jitter_s: t.jitterS } : {}),
  };
}

export function previewRequest(t: TimingState, count = 5, seed?: string): SchedulePreviewRequest {
  const timing = buildTiming(t);
  return { ...timing, count, ...(seed ? { seed } : {}) };
}

/** A stable key of the timing, to match a server preview to the state it was asked for. */
export const timingKey = (t: TimingState): string => JSON.stringify(buildTiming(t));

// ---------------------------------------------------------------- checks (in words)

export type FieldErrors = Partial<Record<
  'name' | 'prompt' | 'project' | 'git' | 'timezone' | 'when' | 'window' | 'maxRuns' | 'maxTurns' | 'tokenBudget' | 'webhook' | 'secret' | 'session' | 'mode',
  string
>>;

const isInt = (text: string, min: number, max = Number.MAX_SAFE_INTEGER): boolean => /^\d+$/.test(text.trim()) && Number(text) >= min && Number(text) <= max;

/** Problems with the "When" tab itself (shapes the server would refuse with 400), before any timing check. */
export function whenError(when: WhenState): string | null {
  switch (when.tab) {
    case 'once':
      return parseLocalDateTime(when.onceAt) ? null : 'pick a date and a time';
    case 'interval':
      if (!Number.isInteger(when.every) || when.every < 1 || when.every > 100_000) return 'use a whole number of at least 1';
      if (when.unit === 'days') return when.intervalDate && parseHhmm(when.intervalTime) !== null && parseLocalDateTime(when.intervalDate) ? null : 'pick the first day and the time';
      if (when.intervalStart && !parseLocalDateTime(when.intervalStart)) return 'the start is not a valid date and time';
      if (when.betweenOn && (parseHhmm(when.betweenStart) === null || parseHhmm(when.betweenEnd) === null)) return 'pick both times of the "between" window';
      return null;
    case 'daily':
      return sortTimes(when.dailyTimes).length === 0 ? 'add at least one time' : null;
    case 'weekly':
      if (when.weeklyDays.length === 0) return 'pick at least one day';
      return sortTimes(when.weeklyTimes).length === 0 ? 'add at least one time' : null;
    case 'monthly':
      if (when.monthlyKind === 'day' && (!Number.isInteger(when.monthlyDay) || when.monthlyDay < 1 || when.monthlyDay > 31)) return 'pick a day from 1 to 31';
      return sortTimes(when.monthlyTimes).length === 0 ? 'add at least one time' : null;
    case 'cron':
      return when.cron.trim() ? cronError(when.cron.trim()) : 'write a cron expression, for example 0 9 * * 1-5';
    default:
      return null;
  }
}

/** Every problem the person can fix before saving, by field. Empty when the form can be sent. */
export function validateEditor(s: EditorState, info?: Pick<SchedulesInfo, 'modes' | 'max_mode'>): FieldErrors {
  const e: FieldErrors = {};
  if (!s.name.trim()) e.name = 'give the schedule a name';
  else if (s.name.trim().length > 120) e.name = 'at most 120 characters';
  if (!s.task.prompt.trim()) e.prompt = 'write what the agent should do';
  if (s.task.projectMode === 'existing' && !s.task.projectId) e.project = 'pick a project';
  if (s.task.projectMode === 'fresh' && s.task.freshSource === 'git' && !/^(https?:\/\/|git@)\S+$/.test(s.task.gitUrl.trim())) e.git = 'paste a public git URL (https://...)';
  if (s.task.session === 'continue' && s.task.projectMode !== 'existing') e.session = 'continuing one session needs an existing project';
  if (info && !info.modes.includes(s.task.agentMode)) e.mode = 'this server does not offer that agent mode';
  if (!isValidTimeZone(s.timing.timezone)) e.timezone = 'unknown time zone; use a name such as America/Denver or UTC';
  const when = whenError(s.timing.when);
  if (when) e.when = when;
  if (s.timing.windowStart && !parseLocalDateTime(s.timing.windowStart)) e.window = 'the start is not a valid date and time';
  else if (s.timing.windowEnd && !parseLocalDateTime(s.timing.windowEnd)) e.window = 'the end is not a valid date and time';
  else {
    const issue = windowIssues({ start: s.timing.windowStart || null, end: s.timing.windowEnd || null })[0];
    if (issue) e.window = issue;
  }
  if (s.timing.maxRuns.trim() && !isInt(s.timing.maxRuns, 1, 1_000_000)) e.maxRuns = 'a whole number from 1 up, or empty for no limit';
  if (s.task.maxTurns.trim() && !isInt(s.task.maxTurns, 1)) e.maxTurns = 'a whole number from 1 up';
  if (s.task.tokenBudget.trim() && !isInt(s.task.tokenBudget, 1)) e.tokenBudget = 'a whole number from 1 up';
  const url = s.notify.webhookUrl.trim();
  if (url) {
    let ok = false;
    try {
      const parsed = new URL(url);
      ok = parsed.protocol === 'https:' || parsed.protocol === 'http:';
    } catch {
      ok = false;
    }
    if (!ok) e.webhook = 'use a full http(s) URL';
  }
  if (s.notify.webhookSecret && (s.notify.webhookSecret.length < 8 || s.notify.webhookSecret.length > 200)) e.secret = 'between 8 and 200 characters';
  return e;
}

/** Permission modes this credential may pick (`bypass` only when `max_mode` allows it). */
export function modesAllowed(max: AgentPermissionMode | undefined): AgentPermissionMode[] {
  const cap = PERMISSION_MODE_RANK[max ?? 'auto'];
  return (['ask', 'auto', 'bypass'] as const).filter((mode) => PERMISSION_MODE_RANK[mode] <= cap);
}

// ---------------------------------------------------------------- state -> wire

function taskOf(t: TaskState): ScheduleCreate['task'] {
  const num = (text: string): number | undefined => (text.trim() === '' ? undefined : Number(text));
  const project: ScheduleCreate['task']['project'] = t.projectMode === 'existing'
    ? { mode: 'existing', project_id: t.projectId }
    : {
        mode: 'fresh',
        keep: t.keep,
        ...(t.freshSource === 'git'
          ? { git: { url: t.gitUrl.trim(), shallow: true, ...(t.gitBranch.trim() ? { branch: t.gitBranch.trim() } : {}) } }
          : t.template ? { template: t.template } : {}),
      };
  const maxTurns = num(t.maxTurns);
  const budget = num(t.tokenBudget);
  return {
    prompt: t.prompt.trim(),
    project,
    ...(t.model ? { model: t.model } : {}),
    permission_mode: t.permissionMode,
    ...(t.toolsLimited ? { tools: [...t.tools] } : {}),
    ...(maxTurns !== undefined ? { max_turns: maxTurns } : {}),
    ...(budget !== undefined ? { token_budget: budget } : {}),
    session: t.projectMode === 'existing' ? t.session : 'new',
    agent_mode: t.agentMode,
  };
}

function notifyOf(n: NotifyState): NonNullable<ScheduleCreate['notify']> {
  const url = n.webhookUrl.trim();
  const secret = n.webhookSecret ? { secret: n.webhookSecret } : n.removeSecret ? { secret: null } : {};
  return { on: n.on, in_app: n.inApp, email: n.email, webhook: url ? { url, ...secret } : null };
}

export function buildCreate(s: EditorState): ScheduleCreate {
  const timing = buildTiming(s.timing);
  return {
    name: s.name.trim(),
    ...(s.description.trim() ? { description: s.description.trim() } : {}),
    enabled: s.enabled,
    trigger: timing.trigger,
    timezone: timing.timezone,
    ...(timing.window ? { window: timing.window } : {}),
    ...(timing.max_runs ? { max_runs: timing.max_runs } : {}),
    ...(timing.jitter_s ? { jitter_s: timing.jitter_s } : {}),
    task: taskOf(s.task),
    policies: { ...s.policies },
    notify: notifyOf(s.notify),
  };
}

/**
 * A PATCH that sets every editable field (task, policies and notify replace their whole object anyway). With the
 * `original`, timing fields that did not change stay out, so renaming a finished one-off does not trip "that time is
 * in the past".
 */
export function buildUpdate(s: EditorState, original?: Schedule): ScheduleUpdate {
  const timing = buildTiming(s.timing);
  const same = original !== undefined && timingKey(s.timing) === timingKey(editorFromSchedule(original, Date.now()).timing);
  return {
    name: s.name.trim(),
    description: s.description.trim(),
    ...(same ? {} : {
      trigger: timing.trigger,
      timezone: timing.timezone,
      window: { start: s.timing.windowStart || null, end: s.timing.windowEnd || null },
      max_runs: timing.max_runs ?? null,
      jitter_s: timing.jitter_s ?? 0,
    }),
    // A schedule that bakes a recipe (docs/RECIPES.md) keeps doing so when its timing or name is edited here.
    task: { ...taskOf(s.task), ...(original?.task.recipe ? { recipe: original.task.recipe } : {}) },
    policies: { ...s.policies },
    notify: notifyOf(s.notify),
  };
}

/** The editor filled with an existing schedule. */
export function editorFromSchedule(schedule: Schedule, nowMs: number): EditorState {
  const base = defaultEditor(nowMs, { server_timezone: schedule.timezone });
  const task = schedule.task;
  const project = task.project;
  return {
    name: schedule.name,
    description: schedule.description,
    enabled: schedule.enabled,
    timing: {
      when: whenFromTrigger(schedule.trigger, base.timing.when),
      timezone: schedule.timezone,
      windowStart: schedule.window.start ?? '',
      windowEnd: schedule.window.end ?? '',
      maxRuns: schedule.max_runs ? String(schedule.max_runs) : '',
      jitterS: schedule.jitter_s,
    },
    task: {
      ...base.task,
      prompt: task.prompt,
      projectMode: project.mode,
      projectId: project.mode === 'existing' ? project.project_id : '',
      freshSource: project.mode === 'fresh' && project.git ? 'git' : 'template',
      template: project.mode === 'fresh' ? project.template ?? (project.git ? 'blank' : 'blank') : 'blank',
      gitUrl: project.mode === 'fresh' ? project.git?.url ?? '' : '',
      gitBranch: project.mode === 'fresh' ? project.git?.branch ?? '' : '',
      keep: project.mode === 'fresh' ? project.keep : 10,
      model: task.model ?? '',
      permissionMode: task.permission_mode,
      toolsLimited: !!task.tools,
      tools: [...(task.tools ?? [])],
      maxTurns: task.max_turns ? String(task.max_turns) : '',
      tokenBudget: task.token_budget ? String(task.token_budget) : '',
      session: task.session,
      agentMode: task.agent_mode,
    },
    policies: { ...schedule.policies },
    notify: {
      on: schedule.notify.on,
      inApp: schedule.notify.in_app,
      email: schedule.notify.email,
      webhookUrl: schedule.notify.webhook?.url ?? '',
      webhookSecret: '',
      hasSecret: !!schedule.notify.webhook?.has_secret,
      removeSecret: false,
    },
  };
}

// ---------------------------------------------------------------- local preview

/**
 * What the editor shows at once, computed in the browser with the same engine the server uses. `null` description
 * parts stay out when the "When" tab cannot be read yet (an empty cron field, say).
 */
export function localPreview(t: TimingState, o: { nowMs: number; count?: number; seed?: string; minIntervalS?: number; createdAtMs?: number; runsSoFar?: number }): SchedulePreview {
  const problem = whenError(t.when);
  const timing = buildTiming(t);
  if (problem || !isValidTimeZone(t.timezone)) {
    let description = '';
    try {
      description = isValidTimeZone(t.timezone) ? describeTiming(timing) : '';
    } catch {
      description = '';
    }
    return { timezone: t.timezone, description, times: [], issues: [problem ?? 'unknown time zone'], min_gap_s: null };
  }
  try {
    return previewTiming(timing, {
      fromMs: o.nowMs, count: o.count ?? 5,
      ...(o.seed ? { seed: o.seed } : {}),
      ...(o.minIntervalS ? { minIntervalS: o.minIntervalS } : {}),
      ...(o.createdAtMs !== undefined ? { createdAtMs: o.createdAtMs } : {}),
      ...(o.runsSoFar !== undefined ? { runsSoFar: o.runsSoFar } : {}),
    });
  } catch (error) {
    return { timezone: t.timezone, description: '', times: [], issues: [error instanceof Error ? error.message : 'this timing cannot be read'], min_gap_s: null };
  }
}

// ---------------------------------------------------------------- small helpers for the controls

/** Add a time to a list (kept sorted, no duplicates). Returns the list unchanged for a bad time. */
export function addTime(times: readonly string[], time: string): string[] {
  if (parseHhmm(time) === null) return [...times];
  return sortTimes([...times, time]);
}

export function toggle<T>(list: readonly T[], value: T): T[] {
  return list.includes(value) ? list.filter((v) => v !== value) : [...list, value];
}

/** "Every 3rd day" helpers: the weekday a monthly `nth` pick lands on next, to say it in the UI. */
export function nthLabel(nth: Nth): string {
  return nth === 'last' ? 'last' : (['first', 'second', 'third', 'fourth', 'fifth'][nth - 1] as string);
}

/** The local date and time `minutes` from now in `zone`, rounded up to the next 5 minutes (`YYYY-MM-DDTHH:MM`). */
export function soonLocal(nowMs: number, zone: string, minutes = 60): string {
  const step = 5 * MINUTE_MS;
  return msToLocalText(Math.ceil((nowMs + minutes * MINUTE_MS) / step) * step, zone);
}

/** Weekday (0 = Sunday) of a `YYYY-MM-DD...` text, or null. */
export function weekdayOfText(text: string): number | null {
  const parsed = parseLocalDateTime(text);
  return parsed ? weekdayOf(parsed) : null;
}

/**
 * What the editor's footer says after a save was tried: the first field error, else the first problem the time
 * preview found (an interval under the server's minimum, a timing with no run left…), which has no field of its own.
 * `null` when nothing blocks.
 */
export function blockingMessage(errors: FieldErrors, issues: readonly string[]): { text: string; section: 'field' | 'when' } | null {
  const field = Object.values(errors).find((v): v is string => typeof v === 'string' && v.length > 0);
  if (field) return { text: field, section: 'field' };
  const issue = issues[0];
  return issue ? { text: issue, section: 'when' } : null;
}
