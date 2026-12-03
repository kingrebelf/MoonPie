/**
 * Scheduled agent tasks: a prompt that an agent runs at set times (once, every N minutes, several times a day,
 * weekly, monthly or on a cron expression). docs/SCHEDULES.md has the whole picture.
 *
 * This file is the wire contract of `/api/schedules*`. The trigger engine (`schedules-engine.ts`) and the runner core
 * (`schedules-runner.ts`) are pure TypeScript shared by the server and the desktop app's local schedules, so both
 * compute identical run times and apply identical policies.
 */
import { z } from 'zod';
import { PermissionModeSchema, SandboxNetworkSchema, type AgentUsage } from './agents.js';
import { isDateOnly, isValidTimeZone, parseHhmm, parseLocalDateTime } from './schedules-time.js';
import { cronError } from './schedules-cron.js';

export * from './schedules-time.js';
export * from './schedules-cron.js';
export * from './schedules-engine.js';
export * from './schedules-runner.js';

// ---- building blocks ------------------------------------------------------------------------------------------

/** `HH:MM`, 24-hour clock, in the schedule's time zone. */
export const HhmmSchema = z.string().refine((text) => parseHhmm(text) !== null, { message: 'use HH:MM (24-hour clock), for example 09:30' });
/** A wall-clock date and time in the schedule's zone: `YYYY-MM-DDTHH:MM` (or `YYYY-MM-DD` for midnight). */
export const LocalDateTimeSchema = z
  .string()
  .max(32)
  .refine((text) => parseLocalDateTime(text) !== null, { message: 'use YYYY-MM-DDTHH:MM (a real date), for example 2026-12-01T09:00' });
export const TimeZoneSchema = z.string().max(64).refine(isValidTimeZone, { message: 'unknown time zone; use an IANA name such as America/Denver or UTC' });
/** 0 = Sunday ... 6 = Saturday. */
export const WeekdaySchema = z.number().int().min(0).max(6);

const timesList = z.array(HhmmSchema).min(1, 'add at least one time').max(96, 'at most 96 times a day');
const weekdayList = z.array(WeekdaySchema).max(7);

// ---- triggers -------------------------------------------------------------------------------------------------

export const SCHEDULE_TRIGGER_TYPES = ['once', 'interval', 'daily', 'weekly', 'monthly', 'cron'] as const;
export type ScheduleTriggerType = (typeof SCHEDULE_TRIGGER_TYPES)[number];

export const OnceTriggerSchema = z.object({
  type: z.literal('once'),
  /** Wall clock in the schedule's zone. */
  at: LocalDateTimeSchema,
});

export const IntervalTriggerSchema = z.object({
  type: z.literal('interval'),
  every: z.number().int().min(1).max(100_000),
  unit: z.enum(['minutes', 'hours', 'days']),
  /**
   * Where the grid starts (wall clock in the schedule's zone). Runs fall on anchor + k × every. Default: when the
   * schedule is created. Minutes and hours are exact elapsed time (a DST change does not move them); days keep the
   * anchor's time of day.
   */
  anchor: LocalDateTimeSchema.optional(),
  /** Minutes and hours only: run only between these times of day (inclusive; `22:00`-`06:00` spans midnight). */
  between: z.object({ start: HhmmSchema, end: HhmmSchema }).optional(),
  /** Minutes and hours only: run only on these weekdays (of the run time itself). Empty or missing = every day. */
  weekdays: weekdayList.optional(),
});

/** "Times a day": a list of times, optionally only on some weekdays. */
export const DailyTriggerSchema = z.object({
  type: z.literal('daily'),
  times: timesList,
  weekdays: weekdayList.optional(),
});

export const WeeklyTriggerSchema = z.object({
  type: z.literal('weekly'),
  days: z.array(WeekdaySchema).min(1, 'pick at least one day').max(7),
  times: timesList,
});

export const MonthlyTriggerSchema = z.object({
  type: z.literal('monthly'),
  /**
   * `{ day: 15 }` (a day past the end of a short month runs on its last day), `{ day: 'last' }`, or
   * `{ nth: 1, weekday: 1 }` (first Monday; `nth: 'last'` for the last one; a month without a fifth one is skipped).
   */
  on: z.union([
    z.object({ day: z.union([z.number().int().min(1).max(31), z.literal('last')]) }),
    z.object({ nth: z.union([z.number().int().min(1).max(5), z.literal('last')]), weekday: WeekdaySchema }),
  ]),
  times: timesList,
  /** Run only in these months (1-12). Empty or missing = every month. */
  months: z.array(z.number().int().min(1).max(12)).max(12).optional(),
});

export const CronTriggerSchema = z.object({
  type: z.literal('cron'),
  /** 5 fields: minute hour day-of-month month day-of-week. See `schedules-cron.ts` for the syntax. */
  expression: z.string().max(200).refine((text) => cronError(text) === null, { message: 'invalid cron expression' }),
});

export const ScheduleTriggerSchema = z.discriminatedUnion('type', [
  OnceTriggerSchema,
  IntervalTriggerSchema,
  DailyTriggerSchema,
  WeeklyTriggerSchema,
  MonthlyTriggerSchema,
  CronTriggerSchema,
]);
export type ScheduleTrigger = z.infer<typeof ScheduleTriggerSchema>;
export type OnceTrigger = z.infer<typeof OnceTriggerSchema>;
export type IntervalTrigger = z.infer<typeof IntervalTriggerSchema>;
export type DailyTrigger = z.infer<typeof DailyTriggerSchema>;
export type WeeklyTrigger = z.infer<typeof WeeklyTriggerSchema>;
export type MonthlyTrigger = z.infer<typeof MonthlyTriggerSchema>;
export type CronTrigger = z.infer<typeof CronTriggerSchema>;

/** When a schedule runs: the trigger plus the limits around it. */
export const ScheduleTimingSchema = z.object({
  trigger: ScheduleTriggerSchema,
  /** IANA zone the wall-clock times are in. Default: the server's zone (the computer's, for local schedules). */
  timezone: TimeZoneSchema.optional(),
  /** Only run inside this window (wall clock in the zone; a date alone means its midnight, an end date alone its end). */
  window: z.object({ start: LocalDateTimeSchema.nullable().optional(), end: LocalDateTimeSchema.nullable().optional() }).optional(),
  /** Stop after this many runs (manual runs do not count). */
  max_runs: z.number().int().min(1).max(1_000_000).nullable().optional(),
  /** Start each run up to this many seconds late, at random but the same for a given schedule and time. */
  jitter_s: z.number().int().min(0).max(86_400).optional(),
});
export type ScheduleTimingInput = z.input<typeof ScheduleTimingSchema>;

/** The resolved timing the engine works on (zone filled in). */
export interface ScheduleTiming {
  trigger: ScheduleTrigger;
  timezone: string;
  window?: { start?: string | null; end?: string | null };
  max_runs?: number | null;
  jitter_s?: number;
}

/** Checks of a window that zod cannot do field by field. Empty when fine. */
export function windowIssues(window: ScheduleTiming['window']): string[] {
  if (!window?.start || !window.end) return [];
  const start = parseLocalDateTime(window.start);
  const end = parseLocalDateTime(window.end);
  if (!start || !end) return [];
  const endText = isDateOnly(window.end) ? `${window.end}T23:59:59` : window.end;
  return window.start.replace(' ', 'T') >= endText.replace(' ', 'T') ? ['the window ends before it starts'] : [];
}

// ---- the task -------------------------------------------------------------------------------------------------

export const ScheduleProjectSchema = z.discriminatedUnion('mode', [
  /** Run in this existing project every time. */
  z.object({ mode: z.literal('existing'), project_id: z.string().min(1).max(64) }),
  /** A fresh project for every run: empty, from a template or cloned from a public git URL. */
  z.object({
    mode: z.literal('fresh'),
    template: z.string().max(64).optional(),
    git: z.object({ url: z.string().min(1).max(2000), shallow: z.boolean().default(true), branch: z.string().max(200).optional() }).optional(),
    network: SandboxNetworkSchema.optional(),
    name_prefix: z.string().max(80).optional(),
    /** Fresh projects of this schedule to keep; older ones go to the trash. 0 = keep all. */
    keep: z.number().int().min(0).max(1000).default(10),
  }),
]);
export type ScheduleProject = z.infer<typeof ScheduleProjectSchema>;

/**
 * How the agent runs. `single` is one agent session. `swarm` and `orchestrator` are accepted only when the server's
 * agents API offers them (`GET /api/schedules/info` → `modes`); otherwise they are refused with 400.
 */
export const SCHEDULE_AGENT_MODES = ['single', 'swarm', 'orchestrator'] as const;
export type ScheduleAgentMode = (typeof SCHEDULE_AGENT_MODES)[number];

export const ScheduleTaskSchema = z.object({
  prompt: z.string().trim().min(1, 'write what the agent should do').max(200_000),
  project: ScheduleProjectSchema,
  /** Model id or alias. Default: the server's default model. */
  model: z.string().max(200).optional(),
  /**
   * Default `auto`. `ask` makes approvals wait in the session (the inbox) and the run may time out while it waits;
   * `bypass` only when the credential's policy allows it (`agents.sessions.max_mode` / `key_max_mode`).
   */
  permission_mode: PermissionModeSchema.default('auto'),
  /** Tool allow-list (names as in `GET /api/agents/info`). Omit for all. */
  tools: z.array(z.string().max(100)).max(200).optional(),
  system_prompt: z.string().max(20_000).optional(),
  max_turns: z.number().int().min(1).optional(),
  max_tokens: z.number().int().min(16).optional(),
  /** Stop the run when the session has used this many tokens. */
  token_budget: z.number().int().min(1).optional(),
  /** `new`: a new session every run. `continue`: keep talking in the same session (needs an existing project). */
  session: z.enum(['new', 'continue']).default('new'),
  agent_mode: z.enum(SCHEDULE_AGENT_MODES).default('single'),
  /** Mode-specific options passed through to the agents API (swarm size and the like). */
  agent_options: z.record(z.string(), z.unknown()).optional(),
  /**
   * Run a recipe (docs/RECIPES.md) instead of an agent: its id and the blanks. `prompt` is then only a note and
   * `project` is not used (send `{ "mode": "fresh" }`). Jobs run in the schedule's queue class.
   */
  recipe: z.object({ id: z.string().min(1).max(64), inputs: z.record(z.string(), z.string().max(2000)).default({}) }).optional(),
});
export type ScheduleTask = z.infer<typeof ScheduleTaskSchema>;
export type ScheduleTaskInput = z.input<typeof ScheduleTaskSchema>;

// ---- policies -------------------------------------------------------------------------------------------------

export const SchedulePoliciesSchema = z.object({
  /**
   * When a run is due while an earlier one is still going: `skip` it, `queue` it (at most one waiting), or run in
   * `parallel` up to `max_parallel` at once.
   */
  overlap: z.enum(['skip', 'queue', 'parallel']).default('skip'),
  max_parallel: z.number().int().min(1).max(16).default(2),
  /** Runs that fell due while the server (or the desktop app) was not running: `skip`, `run_once` or `run_all`. */
  missed: z.enum(['skip', 'run_once', 'run_all']).default('run_once'),
  /** `run_all` runs at most this many missed runs. */
  missed_cap: z.number().int().min(1).max(100).default(5),
  /** Extra attempts after a failure or a timeout. */
  retries: z.number().int().min(0).max(10).default(0),
  /** Wait before the first retry; doubles each time, at most an hour. */
  retry_backoff_s: z.number().int().min(5).max(3600).default(60),
  /** Wall-clock limit of one run (waiting for a free agent slot included). */
  timeout_s: z.number().int().min(30).max(7 * 86_400).default(3600),
  /** Queue class of the agent's model calls. `batch` never starves people using the server interactively. */
  priority: z.enum(['batch', 'standard']).default('batch'),
});
export type SchedulePolicies = z.infer<typeof SchedulePoliciesSchema>;

// ---- notifications --------------------------------------------------------------------------------------------

export const SCHEDULE_NOTIFY_ON = ['never', 'failure', 'success', 'always'] as const;
export type ScheduleNotifyOn = (typeof SCHEDULE_NOTIFY_ON)[number];

export const ScheduleNotifySchema = z.object({
  on: z.enum(SCHEDULE_NOTIFY_ON).default('failure'),
  /** The notification feed of the web UI and the desktop app. */
  in_app: z.boolean().default(true),
  /** Email the owner's verified address (for a key: the user who created it) when outgoing mail is set up. */
  email: z.boolean().default(false),
  webhook: z
    .object({
      /** Public http(s) URL; private and loopback addresses are refused. */
      url: z.string().url().max(2000),
      /**
       * HMAC-SHA256 secret. Write-only: answers say `has_secret`. Send `null` to remove it; leave it out on an update
       * to keep the current one.
       */
      secret: z.string().min(8).max(200).nullable().optional(),
    })
    .nullable()
    .optional(),
});
export type ScheduleNotifyInput = z.input<typeof ScheduleNotifySchema>;

// ---- create / update ------------------------------------------------------------------------------------------

export const ScheduleCreateSchema = ScheduleTimingSchema.extend({
  name: z.string().trim().min(1, 'give the schedule a name').max(120),
  description: z.string().max(2000).optional(),
  enabled: z.boolean().default(true),
  task: ScheduleTaskSchema,
  policies: SchedulePoliciesSchema.prefault({}),
  notify: ScheduleNotifySchema.prefault({}),
});
export type ScheduleCreate = z.input<typeof ScheduleCreateSchema>;

/** `PATCH /api/schedules/{id}`: any top-level field; `task`, `policies` and `notify` replace their whole object. */
export const ScheduleUpdateSchema = z.object({
  name: z.string().trim().min(1).max(120).optional(),
  description: z.string().max(2000).optional(),
  enabled: z.boolean().optional(),
  trigger: ScheduleTriggerSchema.optional(),
  timezone: TimeZoneSchema.optional(),
  window: ScheduleTimingSchema.shape.window,
  max_runs: z.number().int().min(1).max(1_000_000).nullable().optional(),
  jitter_s: z.number().int().min(0).max(86_400).optional(),
  task: ScheduleTaskSchema.optional(),
  policies: SchedulePoliciesSchema.optional(),
  notify: ScheduleNotifySchema.optional(),
});
export type ScheduleUpdate = z.input<typeof ScheduleUpdateSchema>;

/** `POST /api/schedules/preview` */
export const SchedulePreviewSchema = ScheduleTimingSchema.extend({
  /** How many run times to return (1-100, default 5). */
  count: z.number().int().min(1).max(100).default(5),
  /** Start looking after this instant (epoch seconds). Default: now. */
  from: z.number().optional(),
  /** Seed for the jitter (a schedule id); without one the preview shows times without jitter. */
  seed: z.string().max(64).optional(),
});
export type SchedulePreviewRequest = z.input<typeof SchedulePreviewSchema>;

export interface SchedulePreviewTime {
  /** Epoch seconds of the nominal time. */
  at: number;
  /** When it would actually start, jitter included (equal to `at` without jitter or seed). */
  fires_at: number;
  /** Wall clock in the zone, `YYYY-MM-DDTHH:MM`. */
  local: string;
  /** For people: `Tue 1 Dec 2026, 09:00`. */
  label: string;
}

export interface SchedulePreview {
  timezone: string;
  /** "Every weekday at 09:00 and 17:30 (America/Denver)". */
  description: string;
  times: SchedulePreviewTime[];
  /** Problems with the timing (empty when it is valid). A preview is still returned when it can be. */
  issues: string[];
  /** Shortest gap between consecutive runs among the times looked at, seconds (null with fewer than 2). */
  min_gap_s: number | null;
}

// ---- answers --------------------------------------------------------------------------------------------------

export const SCHEDULE_RUN_STATUSES = ['queued', 'running', 'succeeded', 'failed', 'cancelled', 'skipped', 'timed_out'] as const;
export type ScheduleRunStatus = (typeof SCHEDULE_RUN_STATUSES)[number];
/** Why a run exists: its time came, someone pressed "run now", it was missed during downtime, or it retries one. */
export type ScheduleRunReason = 'scheduled' | 'manual' | 'missed' | 'retry';

export interface ScheduleRun {
  id: string;
  schedule_id: string;
  reason: ScheduleRunReason;
  /** The nominal time it was due (epoch seconds); null for a manual run. */
  scheduled_for: number | null;
  /** 1 for the first try, 2 for the first retry, ... */
  attempt: number;
  status: ScheduleRunStatus;
  queued_at: number;
  /** A retry waits until then. */
  not_before: number | null;
  started_at: number | null;
  finished_at: number | null;
  /** The session that ran it (links to the transcript). */
  session_id: string | null;
  project_id: string | null;
  /** Further sessions (swarm / orchestrator workers). */
  session_ids: string[];
  usage: AgentUsage | null;
  turns: number;
  /** The agent's final answer, at most 8000 characters. */
  final_text: string;
  error: string | null;
  /** What happened to each notification channel: `sent`, `failed: <why>`, `skipped: <why>`. */
  notifications: Record<string, string>;
  /** Web UI paths: the session transcript and the run. */
  links: { session: string | null; run: string };
}

export interface ScheduleLastRun {
  id: string;
  status: ScheduleRunStatus;
  finished_at: number | null;
  error: string | null;
}

export interface Schedule {
  id: string;
  name: string;
  description: string;
  /** `key:<id>` or `user:<id>`. */
  owner: string;
  enabled: boolean;
  /** `active`: waiting for its next run; `paused`; `completed`: no run will come (once done, window over, max runs). */
  status: 'active' | 'paused' | 'completed';
  timezone: string;
  trigger: ScheduleTrigger;
  window: { start: string | null; end: string | null };
  max_runs: number | null;
  jitter_s: number;
  task: ScheduleTask;
  policies: SchedulePolicies;
  notify: { on: ScheduleNotifyOn; in_app: boolean; email: boolean; webhook: { url: string; has_secret: boolean } | null };
  /** Plain-English timing. */
  summary: string;
  /** Epoch seconds of the next nominal run (null when none, and while paused), and when it will start with jitter. */
  next_run_at: number | null;
  next_fire_at: number | null;
  /** Runs fired by the timing (manual runs excluded). */
  run_count: number;
  /** Final failures in a row (retries exhausted); 0 after a success. */
  failure_streak: number;
  last_run: ScheduleLastRun | null;
  /** Runs queued or running right now. */
  active_runs: number;
  /** A session kept across runs (`task.session` = `continue`). */
  session_id: string | null;
  created_at: number;
  updated_at: number;
}

export interface ScheduleList {
  schedules: Schedule[];
}

export interface ScheduleRunList {
  runs: ScheduleRun[];
  /** Pass as `?before=` for the next page. Null at the end. */
  next_before: number | null;
}

export interface ScheduleNotification {
  id: string;
  schedule_id: string;
  run_id: string | null;
  level: 'success' | 'failure' | 'info';
  title: string;
  body: string;
  /** Web UI path. */
  link: string;
  created_at: number;
  read_at: number | null;
}

export interface ScheduleNotificationList {
  notifications: ScheduleNotification[];
  unread: number;
}

/** Answer of `POST /api/schedules/notifications/read`. */
export interface ScheduleNotificationsReadResult {
  marked: number;
  unread: number;
}

export const ScheduleNotificationsReadSchema = z.object({
  /** Mark these as read; omit to mark all. */
  ids: z.array(z.string().max(64)).max(500).optional(),
});

/** `GET /api/schedules/info`: limits and capabilities for the editor. */
export interface SchedulesInfo {
  enabled: boolean;
  server_timezone: string;
  limits: {
    max_schedules: number;
    min_interval_s: number;
    max_concurrent_runs: number;
    max_preview: number;
  };
  /** Schedules this credential owns now. */
  owned: number;
  /** Agent modes the server can run (`single` always; `swarm` / `orchestrator` when the agents API offers them). */
  modes: ScheduleAgentMode[];
  /** Highest permission mode this credential may use. */
  max_mode: z.infer<typeof PermissionModeSchema>;
  /** Mail can be sent (email notifications work). */
  mail_configured: boolean;
  /** Which process runs schedules: `leader` here, `standby` when another process holds the data directory's lock. */
  runner: 'leader' | 'standby' | 'off';
}

/**
 * SSE `GET /api/schedules/events`. The event name is the `kind`. The first event is always `hello` (the stream is
 * live). Only the credential's own schedules are sent (all of them for owners and admin keys).
 */
export type ScheduleStreamEvent =
  | { kind: 'hello'; time: number }
  | { kind: 'schedule'; schedule: Schedule }
  | { kind: 'schedule_deleted'; id: string }
  | { kind: 'run'; run: ScheduleRun }
  | { kind: 'notification'; notification: ScheduleNotification };

// ---- server configuration (`config.schedules`) ----------------------------------------------------------------

export const SchedulesConfigSchema = z
  .object({
    /** Turn scheduled tasks off (routes answer 404, nothing runs). */
    enabled: z.boolean().default(true),
    /** Schedules one key or user may own. 0 = unlimited. */
    max_per_owner: z.number().int().min(0).default(50),
    /** Shortest allowed gap between two runs of one schedule, seconds. */
    min_interval_s: z.number().int().min(1).default(60),
    /** Scheduled runs at once on the whole server (on top of the agents' own caps). */
    max_concurrent_runs: z.number().int().min(1).default(4),
    /** A run this late (timer lag, a busy event loop) still counts as on time, not as missed. */
    missed_grace_s: z.number().int().min(1).default(120),
    /** Runs kept per schedule; older ones are deleted. */
    history_per_schedule: z.number().int().min(10).default(500),
    /** In-app notifications kept per owner. */
    notifications_per_owner: z.number().int().min(10).default(500),
    max_preview: z.number().int().min(1).max(100).default(50),
    webhook_timeout_s: z.number().int().min(1).max(60).default(10),
  })
  .prefault({});
export type SchedulesConfig = z.infer<typeof SchedulesConfigSchema>;
