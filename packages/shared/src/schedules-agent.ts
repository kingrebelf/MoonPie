/**
 * The flat arguments of the agents' `schedule_task` tool (packages/harness/src/tools/notify-schedule.ts) and how they
 * become a real schedule trigger. Shared so the harness, the web UI and the desktop app describe a drafted schedule
 * the same way ("Every weekday at 09:00 (UTC)") in approval prompts and tool cards.
 */
import { describeTrigger } from './schedules-engine.js';
import { isValidTimeZone } from './schedules-time.js';
import { ScheduleTriggerSchema, type ScheduleTrigger } from './schedules.js';

/** The timing part of `schedule_task`'s arguments. Everything is optional here; `agentScheduleTrigger` checks it. */
export interface AgentScheduleTiming {
  when?: string;
  at?: string;
  every?: number;
  unit?: string;
  times?: string[];
  days?: number[];
  day_of_month?: number | 'last';
  cron?: string;
  timezone?: string;
}

export type AgentScheduleTriggerResult = { ok: true; trigger: ScheduleTrigger } | { ok: false; error: string };

/** Build and check the trigger the flat arguments describe. The error is in words, for the model or a person. */
export function agentScheduleTrigger(a: AgentScheduleTiming): AgentScheduleTriggerResult {
  let raw: unknown;
  switch (a.when) {
    case 'once':
      if (!a.at) return { ok: false, error: 'when "once" needs "at" (YYYY-MM-DDTHH:MM)' };
      raw = { type: 'once', at: a.at };
      break;
    case 'interval':
      if (!a.every || !a.unit) return { ok: false, error: 'when "interval" needs "every" and "unit"' };
      raw = { type: 'interval', every: a.every, unit: a.unit };
      break;
    case 'daily':
      if (!a.times?.length) return { ok: false, error: 'when "daily" needs "times" (HH:MM list)' };
      raw = { type: 'daily', times: a.times, ...(a.days?.length ? { weekdays: a.days } : {}) };
      break;
    case 'weekly':
      if (!a.times?.length || !a.days?.length) return { ok: false, error: 'when "weekly" needs "days" and "times"' };
      raw = { type: 'weekly', days: a.days, times: a.times };
      break;
    case 'monthly':
      if (!a.times?.length || a.day_of_month === undefined) return { ok: false, error: 'when "monthly" needs "day_of_month" and "times"' };
      raw = { type: 'monthly', on: { day: a.day_of_month }, times: a.times };
      break;
    case 'cron':
      if (!a.cron) return { ok: false, error: 'when "cron" needs "cron" (5 fields)' };
      raw = { type: 'cron', expression: a.cron };
      break;
    default:
      return { ok: false, error: '"when" must be once, interval, daily, weekly, monthly or cron' };
  }
  const parsed = ScheduleTriggerSchema.safeParse(raw);
  if (!parsed.success) {
    const issue = parsed.error.issues[0];
    return { ok: false, error: `${issue?.path.join('.') || a.when}: ${issue?.message ?? 'invalid timing'}` };
  }
  if (a.timezone && !isValidTimeZone(a.timezone)) return { ok: false, error: `unknown time zone "${a.timezone}"; use an IANA name such as Europe/Berlin or UTC` };
  return { ok: true, trigger: parsed.data };
}

/** "Every weekday at 09:00 (UTC)", or null when the arguments do not make a valid timing. */
export function describeAgentSchedule(a: AgentScheduleTiming): string | null {
  const t = agentScheduleTrigger(a);
  return t.ok ? `${describeTrigger(t.trigger)}${a.timezone ? ` (${a.timezone})` : ''}` : null;
}
