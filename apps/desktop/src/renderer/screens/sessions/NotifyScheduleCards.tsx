/**
 * Transcript cards of the agents' `notify_me` and `schedule_task` tools (docs/AGENTS.md): a chat-bubble preview of
 * the message the agent sends you, and a "drafted schedule" card with the timing in plain English, where it runs,
 * when you hear about it and the prompt. The approval prompt sits right under the card, so you see what you approve.
 */
import type { ReactNode } from 'react';
import { Bell, BellOff, CalendarClock, CircleAlert, CircleCheck, Info, Laptop, MessageSquareText, Repeat, Server, ShieldCheck, ShieldQuestion } from 'lucide-react';
import { describeAgentSchedule, type AgentScheduleTiming } from '@moonpie/shared';
import './notify-schedule.css';

const str = (v: unknown): string => (typeof v === 'string' ? v : v == null ? '' : String(v));

const NOTIFY_RULE: Record<string, { text: string; icon: ReactNode }> = {
  always: { text: 'Tells you after every run', icon: <Bell size={13} aria-hidden /> },
  failure: { text: 'Tells you when a run fails', icon: <CircleAlert size={13} aria-hidden /> },
  success: { text: 'Tells you when a run succeeds', icon: <CircleCheck size={13} aria-hidden /> },
  never: { text: 'Runs quietly', icon: <BellOff size={13} aria-hidden /> },
};

const LEVEL: Record<string, { label: string; icon: ReactNode }> = {
  info: { label: 'Info', icon: <Info size={13} aria-hidden /> },
  success: { label: 'Good news', icon: <CircleCheck size={13} aria-hidden /> },
  failure: { label: 'Problem', icon: <CircleAlert size={13} aria-hidden /> },
};

/** "Every weekday at 09:00 (UTC)" from `schedule_task` arguments, or null when incomplete. */
export function scheduleTimingOf(args: Record<string, unknown>): string | null {
  return describeAgentSchedule(args as AgentScheduleTiming);
}

/** Title line of the tool card. */
export function notifyScheduleTitle(name: string, args: Record<string, unknown>): { verb: string; target: string } | null {
  if (name === 'notify_me') return { verb: 'Message you', target: str(args.title) || str(args.text).split('\n')[0] || '' };
  if (name === 'schedule_task') {
    const when = scheduleTimingOf(args);
    return { verb: 'Schedule', target: `${str(args.name)}${when ? ` · ${when}` : ''}` };
  }
  return null;
}

export function NotifyCard({ args, output }: { args: Record<string, unknown>; output?: string | null }) {
  const key = LEVEL[str(args.level)] ? str(args.level) : 'info';
  const level = LEVEL[key]!;
  return (
    <div className="nscard-notify" data-testid="notify-preview">
      <span className="nscard-notify__avatar" aria-hidden>
        <MessageSquareText size={17} />
      </span>
      <div className={`nscard-notify__bubble nscard-notify__bubble--${key}`}>
        <div className="nscard-notify__meta">
          <span className="nscard-notify__level">
            {level.icon} {level.label}
          </span>
          <span>to your linked chats</span>
        </div>
        {str(args.title) && <div className="nscard-notify__title">{str(args.title)}</div>}
        <p className="nscard-notify__text selectable">{str(args.text)}</p>
      </div>
      {output && <div className="muted tiny nscard-notify__result">{output}</div>}
    </div>
  );
}

export function ScheduleCard({ args, output }: { args: Record<string, unknown>; output?: string | null }) {
  const timing = scheduleTimingOf(args);
  const where = str(args.where);
  const notify = NOTIFY_RULE[str(args.notify) || 'always'] ?? NOTIFY_RULE.always!;
  const mode = str(args.permission_mode) || 'auto';
  const maxRuns = typeof args.max_runs === 'number' ? args.max_runs : null;
  return (
    <div className="nscard-sched" data-testid="schedule-preview">
      <div className="nscard-sched__art" aria-hidden>
        <CalendarClock size={24} />
        <Repeat size={11} className="nscard-sched__repeat" />
      </div>
      <div className="nscard-sched__main">
        <div className="nscard-sched__name">{str(args.name) || 'Scheduled task'}</div>
        <div className="nscard-sched__when">{timing ?? 'The timing is incomplete; the agent will be told what is missing.'}</div>
        <div className="nscard-sched__chips">
          <span className="nscard-sched__chip">
            {where === 'server' ? <Server size={13} aria-hidden /> : <Laptop size={13} aria-hidden />}
            {where === 'server' ? 'On the server, around the clock' : where === 'local' ? 'In this app, while it is open' : 'Where this session runs'}
          </span>
          <span className="nscard-sched__chip">
            {notify.icon} {notify.text}
          </span>
          <span className="nscard-sched__chip">
            {mode === 'ask' ? <ShieldQuestion size={13} aria-hidden /> : <ShieldCheck size={13} aria-hidden />}
            {mode === 'ask' ? 'Asks before changes' : 'Auto mode, capped at this session'}
          </span>
          {maxRuns !== null && (
            <span className="nscard-sched__chip">
              <Repeat size={13} aria-hidden /> At most {maxRuns} run{maxRuns === 1 ? '' : 's'}
            </span>
          )}
        </div>
        {str(args.prompt) && <blockquote className="nscard-sched__prompt selectable">{str(args.prompt)}</blockquote>}
        {output && <div className="muted tiny">{output}</div>}
      </div>
    </div>
  );
}
