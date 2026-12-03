/**
 * How the agents' `notify_me` and `schedule_task` tools look in a session (docs/AGENTS.md): a chat-bubble preview of
 * the message, and a "drafted schedule" card with the timing in plain English, where it runs, when you hear about it
 * and the prompt. Used in tool cards and in the approval prompt, so you can see exactly what you are approving.
 */
import type { ReactNode } from 'react';
import clsx from 'clsx';
import { Bell, BellOff, CalendarClock, CircleAlert, CircleCheck, Info, Laptop, MessageSquareText, Repeat, Send, Server, ShieldCheck, ShieldQuestion } from 'lucide-react';
import { describeAgentSchedule, type AgentScheduleTiming } from '@moonpie/shared';
import './notify-schedule.css';

export const NOTIFY_SCHEDULE_TOOLS: Record<string, { label: string; icon: ReactNode; kind: string }> = {
  notify_me: { label: 'Message you', icon: <Send size={15} />, kind: 'web' },
  schedule_task: { label: 'Schedule', icon: <CalendarClock size={15} />, kind: 'web' },
};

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

/** The plain-English timing of `schedule_task` arguments ("Every weekday at 09:00 (UTC)"). */
export function scheduleTimingOf(args: Record<string, unknown>): string | null {
  return describeAgentSchedule(args as AgentScheduleTiming);
}

/** A preview of the chat message `notify_me` sends (or sent). */
export function NotifyPreview({ args, output }: { args: Record<string, unknown>; output?: string | null }) {
  const level = LEVEL[str(args['level'])] ?? LEVEL['info']!;
  const levelKey = LEVEL[str(args['level'])] ? str(args['level']) : 'info';
  return (
    <div className="ag-notify" data-testid="agents-notify-preview">
      <span className="ag-notify__avatar" aria-hidden><MessageSquareText size={18} /></span>
      <div className={clsx('ag-notify__bubble', `ag-notify__bubble--${levelKey}`)}>
        <div className="ag-notify__meta"><span className="ag-notify__level">{level.icon} {level.label}</span><span>to your linked chats</span></div>
        {str(args['title']) && <div className="ag-notify__title">{str(args['title'])}</div>}
        <p className="ag-notify__text">{str(args['text'])}</p>
      </div>
      {output && <p className="ag-tool__plain ag-notify__result">{output}</p>}
    </div>
  );
}

/** A drafted schedule: what will run, when, where, and when you will hear about it. */
export function ScheduleDraftPreview({ args, output }: { args: Record<string, unknown>; output?: string | null }) {
  const timing = scheduleTimingOf(args);
  const where = str(args['where']) || 'server';
  const notify = NOTIFY_RULE[str(args['notify']) || 'always'] ?? NOTIFY_RULE['always']!;
  const mode = str(args['permission_mode']) || 'auto';
  const maxRuns = typeof args['max_runs'] === 'number' ? args['max_runs'] : null;
  return (
    <div className="ag-sched" data-testid="agents-schedule-preview">
      <div className="ag-sched__art" aria-hidden>
        <CalendarClock size={26} />
        <Repeat size={12} className="ag-sched__repeat" />
      </div>
      <div className="ag-sched__main">
        <div className="ag-sched__name">{str(args['name']) || 'Scheduled task'}</div>
        <div className="ag-sched__when">{timing ?? 'The timing is incomplete; the agent will be told what is missing.'}</div>
        <div className="ag-sched__chips">
          <span className="ag-sched__chip">{where === 'local' ? <Laptop size={13} aria-hidden /> : <Server size={13} aria-hidden />} {where === 'local' ? 'In the desktop app, while it is open' : 'On the server, around the clock'}</span>
          <span className="ag-sched__chip">{notify.icon} {notify.text}</span>
          <span className="ag-sched__chip">{mode === 'ask' ? <ShieldQuestion size={13} aria-hidden /> : <ShieldCheck size={13} aria-hidden />} {mode === 'ask' ? 'Asks before changes' : 'Auto mode, capped at this session'}</span>
          {maxRuns !== null && <span className="ag-sched__chip"><Repeat size={13} aria-hidden /> At most {maxRuns} run{maxRuns === 1 ? '' : 's'}</span>}
        </div>
        {str(args['prompt']) && <blockquote className="ag-sched__prompt">{str(args['prompt'])}</blockquote>}
        {output && <p className="ag-tool__plain">{output}</p>}
      </div>
    </div>
  );
}
