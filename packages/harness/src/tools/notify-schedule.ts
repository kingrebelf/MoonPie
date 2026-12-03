/**
 * `notify_me` and `schedule_task`: an agent can message its owner (Telegram, Discord, Slack, Matrix through the
 * server's linked chats, docs/CHANNELS.md) and draft a scheduled task (docs/SCHEDULES.md) that runs later.
 *
 * Both tools only work through a host-supplied service (`ToolServices.notifier` / `ToolServices.scheduler`); without
 * one the agent does not see them. The host decides where messages go and where schedules are stored, and checks
 * them again with its own rules (the server's scopes, caps and quotas; the desktop app's local schedules).
 *
 * Permissions (packages/harness/src/permissions/engine.ts):
 * - `notify_me` only reaches the owner's own chats. Ask mode asks; auto mode allows it (`autoApproveNotify`, default
 *   on). A per-session limit (sub-agents included) stops a looping model from flooding the chat.
 * - `schedule_task` makes something that runs later without anyone watching, so it always asks unless the mode is
 *   bypass or the user wrote an explicit allow rule; "always allow" is never offered for it.
 */
import { z } from 'zod';
import { agentScheduleTrigger, describeAgentSchedule, type AgentScheduleTriggerResult, type ScheduleTrigger } from '@moonpie/shared';
import { errorMessage } from '../util/async.js';
import { clip } from '../util/truncate.js';
import { defineTool, type ToolResult } from './types.js';

// ------------------------------------------------------------------ services

export type NotifyLevel = 'info' | 'success' | 'failure';

export interface NotifyMessage {
  title?: string;
  text: string;
  level: NotifyLevel;
}

/** Delivers a message to the owner of the agent. */
export interface Notifier {
  /** Resolves to the number of chats that got it (0 = the owner has no linked chat with notifications on). */
  notify(message: NotifyMessage, options: { signal?: AbortSignal }): Promise<number>;
}

export interface ServerNotifierOptions {
  /** Moon-Pie server base URL, with or without a trailing `/v1`. */
  serverBaseUrl: string;
  apiKey?: string;
  fetch?: typeof fetch;
  timeoutMs?: number;
}

/** `POST ${serverBaseUrl}/api/channels/notify` with `{ title?, text, level }` (scope `agents`) → `{ delivered }`. */
export function createServerNotifier(options: ServerNotifierOptions): Notifier {
  const base = options.serverBaseUrl.replace(/\/+$/, '').replace(/\/v1$/, '');
  const fetchImpl = options.fetch ?? globalThis.fetch.bind(globalThis);
  return {
    async notify(message, { signal }) {
      const timeout = AbortSignal.timeout(options.timeoutMs ?? 20_000);
      const res = await fetchImpl(`${base}/api/channels/notify`, {
        method: 'POST',
        headers: { 'content-type': 'application/json', ...(options.apiKey ? { authorization: `Bearer ${options.apiKey}` } : {}) },
        body: JSON.stringify({ ...(message.title ? { title: message.title } : {}), text: message.text, level: message.level }),
        signal: signal ? AbortSignal.any([signal, timeout]) : timeout,
        redirect: 'error',
      });
      if (res.status === 404) throw new Error('the server has no chat channels (the channels module is off or older than this app)');
      if (res.status === 401 || res.status === 403) throw new Error(`the server refused the notification (${res.status}); the key needs the agents scope`);
      if (!res.ok) throw new Error(`the server answered ${res.status}`);
      const json = (await res.json().catch(() => ({}))) as { delivered?: unknown };
      return typeof json.delivered === 'number' ? json.delivered : 0;
    },
  };
}

/** Where a drafted schedule is stored and runs. */
export type SchedulePlace = 'server' | 'local';
export type ScheduleNotifyRule = 'never' | 'failure' | 'success' | 'always';

/** What `schedule_task` hands the host, already checked and turned into a real trigger. */
export interface ScheduleDraft {
  name: string;
  prompt: string;
  trigger: ScheduleTrigger;
  /** IANA zone; the host's when absent. */
  timezone?: string;
  max_runs?: number;
  where: SchedulePlace;
  notify: ScheduleNotifyRule;
  /** Never `bypass`; the host lowers it further to what the current session may do. */
  permission_mode: 'ask' | 'auto';
}

export interface ScheduledTaskInfo {
  id: string;
  name: string;
  where: SchedulePlace;
  /** Plain-English timing, e.g. "Every weekday at 09:00 (Europe/Berlin)". */
  description: string;
  /** Next run, epoch seconds, or null when nothing more is due. */
  next_run_at: number | null;
  /** Where the user can see it (a web path or an app hint). */
  link?: string;
}

/** Stores schedules on behalf of the agent's owner. */
export interface Scheduler {
  /** Places this host can store a schedule; the first is the default. */
  places(): SchedulePlace[];
  create(draft: ScheduleDraft, options: { signal?: AbortSignal }): Promise<ScheduledTaskInfo>;
}

// ------------------------------------------------------------------ notify_me

/**
 * Most `notify_me` calls one session may make, its sub-agents included (a looping model, or one that starts
 * sub-agents to get around the limit, must not flood the chat).
 */
export const NOTIFY_LIMIT_PER_SESSION = 10;
const NOTIFY_COUNT = 'notify_me.count';

export const notifyMeTool = defineTool({
  name: 'notify_me',
  description:
    "Send the user (your owner) a short message on their linked chat apps (Telegram, Discord, Slack, Matrix). Use it when a long task finishes, fails or needs them, or when they asked to be told. Not for chatting: your answer already reaches them.",
  schema: z.object({
    text: z.string().trim().min(1).max(4000).describe('The message, plain text'),
    title: z.string().trim().max(120).optional().describe('Short headline'),
    level: z.enum(['info', 'success', 'failure']).optional().describe('Default info'),
  }),
  aliases: { message: 'text', body: 'text', content: 'text', subject: 'title', status: 'level', severity: 'level' },
  risk: 'network',
  concurrencySafe: false,
  summarize: (a) => `Message you on your chat apps: ${a.title ? `${clip(a.title, 60)} — ` : ''}${clip(a.text.replace(/\s+/g, ' '), 120)}`,
  permission: () => ({ key: 'owner' }),
  async execute(args, ctx): Promise<ToolResult> {
    const notifier = ctx.services.notifier;
    if (!notifier) return { isError: true, content: 'Notifications are unavailable here. Do not retry; put the message in your answer instead.' };
    if (ctx.services.incognito) return { isError: true, content: 'This is an incognito session: nothing may leave it, so no notification was sent. Put the message in your answer.' };
    const counter = ctx.sessionState ?? ctx.state;
    const sent = (counter.get(NOTIFY_COUNT) as number | undefined) ?? 0;
    if (sent >= NOTIFY_LIMIT_PER_SESSION) return { isError: true, content: `You already sent ${sent} notifications in this session, the most allowed. Do not retry; put anything else in your answer.` };
    counter.set(NOTIFY_COUNT, sent + 1);
    try {
      const delivered = await notifier.notify({ ...(args.title ? { title: args.title } : {}), text: args.text, level: args.level ?? 'info' }, { signal: ctx.signal });
      if (delivered === 0) {
        return {
          content: 'Nothing was sent: the user has no linked chat with notifications on (Settings → Channels). Do not retry; mention it in your answer.',
          meta: { delivered: 0 },
        };
      }
      return { content: `Sent to ${delivered} chat${delivered === 1 ? '' : 's'}.`, meta: { delivered } };
    } catch (err) {
      return { isError: true, content: `The notification could not be sent: ${errorMessage(err)}. Do not retry more than once.` };
    }
  },
});

// ------------------------------------------------------------------ schedule_task

const hhmm = z.string().regex(/^([01]?\d|2[0-3]):[0-5]\d$/, 'use HH:MM (24-hour clock)');
const weekday = z.number().int().min(0).max(6);

/** The flat arguments small models fill in reliably; turned into a real trigger by `draftTrigger`. */
const scheduleArgs = z.object({
  name: z.string().trim().min(1).max(120).describe('Short name, e.g. "Morning news digest"'),
  prompt: z.string().trim().min(1).max(20_000).describe('What the agent should do on each run, written as a full instruction'),
  when: z.enum(['once', 'interval', 'daily', 'weekly', 'monthly', 'cron']).describe('Kind of timing'),
  at: z.string().max(32).optional().describe('once: local date and time YYYY-MM-DDTHH:MM'),
  every: z.number().int().min(1).max(100_000).optional().describe('interval: how many units between runs'),
  unit: z.enum(['minutes', 'hours', 'days']).optional().describe('interval: unit'),
  times: z.array(hhmm).min(1).max(24).optional().describe('daily/weekly/monthly: times of day, HH:MM'),
  days: z.array(weekday).max(7).optional().describe('daily: only these weekdays; weekly: the weekdays (0=Sunday ... 6=Saturday)'),
  day_of_month: z.union([z.number().int().min(1).max(31), z.literal('last')]).optional().describe('monthly: 1-31 or "last"'),
  cron: z.string().max(200).optional().describe('cron: 5-field expression'),
  timezone: z.string().max(64).optional().describe('IANA zone, e.g. Europe/Berlin; default the host zone'),
  max_runs: z.number().int().min(1).max(10_000).optional().describe('Stop after this many runs'),
  where: z.enum(['server', 'local']).optional().describe('server: runs around the clock; local: in the desktop app while it is open. Default: the host default'),
  notify: z.enum(['never', 'failure', 'success', 'always']).optional().describe('When to message the user about a run. Default always'),
  permission_mode: z.enum(['ask', 'auto']).optional().describe('Default auto; never more than this session has'),
});
type ScheduleArgs = z.infer<typeof scheduleArgs>;

/** Build and check the trigger the flat arguments describe (`agentScheduleTrigger` in `@moonpie/shared`). */
export function draftTrigger(a: ScheduleArgs): AgentScheduleTriggerResult {
  return agentScheduleTrigger(a);
}

function timingText(a: ScheduleArgs): string {
  const t = draftTrigger(a);
  return t.ok ? (describeAgentSchedule(a) ?? '') : `(invalid timing: ${t.error})`;
}

export const scheduleTaskTool = defineTool({
  name: 'schedule_task',
  description:
    'Draft a scheduled task: a prompt an agent runs by itself later (once, every N minutes/hours/days, daily, weekly, monthly or cron). The user must approve it. Use only when the user asks for something to happen later or regularly.',
  schema: scheduleArgs.superRefine((a, ctx) => {
    const t = draftTrigger(a);
    if (!t.ok) ctx.addIssue({ code: 'custom', message: t.error, path: ['when'] });
  }),
  aliases: { title: 'name', task: 'prompt', instructions: 'prompt', schedule: 'when', type: 'when', time: 'at', datetime: 'at', weekdays: 'days', tz: 'timezone', expression: 'cron', place: 'where' },
  risk: 'exec',
  concurrencySafe: false,
  summarize: (a) => `Schedule "${clip(a.name, 60)}": ${timingText(a)}${a.where ? ` on ${a.where === 'server' ? 'the server' : 'this computer'}` : ''} — ${clip(a.prompt.replace(/\s+/g, ' '), 100)}`,
  permission: (a) => ({ key: a.name }),
  async execute(args, ctx): Promise<ToolResult> {
    const scheduler = ctx.services.scheduler;
    if (!scheduler) return { isError: true, content: 'Scheduling is unavailable here. Do not retry; tell the user how to set it up in Schedules instead.' };
    if (ctx.services.incognito) return { isError: true, content: 'This is an incognito session: it may not leave anything behind, so no schedule was made.' };
    const places = scheduler.places();
    if (places.length === 0) return { isError: true, content: 'No place to store a schedule here (the server has no scheduled tasks for this key). Do not retry.' };
    const where = args.where ?? places[0]!;
    if (!places.includes(where)) return { isError: true, content: `Schedules cannot be stored "${where}" from this session; use ${places.map((p) => `"${p}"`).join(' or ')}.` };
    const trigger = draftTrigger(args);
    if (!trigger.ok) return { isError: true, content: `Invalid timing: ${trigger.error}.` };
    const draft: ScheduleDraft = {
      name: args.name,
      prompt: args.prompt,
      trigger: trigger.trigger,
      ...(args.timezone ? { timezone: args.timezone } : {}),
      ...(args.max_runs ? { max_runs: args.max_runs } : {}),
      where,
      notify: args.notify ?? 'always',
      permission_mode: args.permission_mode ?? 'auto',
    };
    try {
      const made = await scheduler.create(draft, { signal: ctx.signal });
      const next = made.next_run_at ? new Date(made.next_run_at * 1000).toISOString().replace(/\.\d+Z$/, 'Z') : 'none due';
      return {
        content: `Scheduled "${made.name}" (${made.id}) ${made.where === 'server' ? 'on the server' : 'in the desktop app (runs while it is open)'}: ${made.description}. Next run: ${next}.${made.link ? ` The user can see and change it at ${made.link}.` : ''}`,
        meta: { schedule: made },
      };
    } catch (err) {
      return { isError: true, content: `The schedule was not created: ${errorMessage(err)}` };
    }
  },
});
