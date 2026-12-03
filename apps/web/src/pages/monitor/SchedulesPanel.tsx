import { Link } from 'react-router';
import { ArrowRight, CalendarClock } from 'lucide-react';
import { Badge, formatRelativeTime } from '@moonpie/ui';
import { useAuth } from '../../app/auth';
import { Kv, Panel, Quiet } from './Panel';
import { ms, useSection } from './store';

/** Scheduled agent tasks: what runs in the next 24 hours, what runs now, and recent failures. */
export function SchedulesPanel({ order }: { order?: number }) {
  const fleet = useSection('fleet');
  const { has } = useAuth();
  const s = fleet?.schedules;
  if (!fleet || !s) return null;
  const agents = has('agents');
  return (
    <Panel
      id="schedules"
      icon={<CalendarClock size={17} />}
      iconTone="gold" title="Scheduled tasks"
      subtitle="Agent tasks that run by themselves at set times"
      span={6}
      order={order}
      value={s.available ? <span className="mon-panel__value--sm">{s.active} active{s.paused ? ` · ${s.paused} paused` : ''}</span> : undefined}
      actions={agents ? <Link to="/agents/schedules" className="mon-link">Schedules <ArrowRight size={12} aria-hidden /></Link> : undefined}
    >
      {!s.available ? (
        <Quiet icon={<CalendarClock size={18} />} title="Scheduled tasks are off">The schedules module is turned off on this server (schedules.enabled).</Quiet>
      ) : (
        <div className="mon-stack mon-stack--tight">
          {s.runner !== 'leader' && (
            <Quiet title="This process does not run schedules">Another Moon-Pie process holds this data directory's runner lock; schedules run there.</Quiet>
          )}
          <div className="mon-fleet">
            <div className="mon-fleet__n" data-tone="accent"><b className="mp-num">{s.running.length}</b><span>running</span></div>
            <div className="mon-fleet__n" data-tone="gold"><b className="mp-num">{s.queued}</b><span>queued</span></div>
            <div className="mon-fleet__n"><b className="mp-num">{s.upcoming.length}</b><span>next 24 h</span></div>
            <div className="mon-fleet__n" data-tone={s.failing.length ? 'warn' : undefined}><b className="mp-num">{s.failing.length}</b><span>failing</span></div>
          </div>
          {s.running.map((run) => (
            <Kv key={run.id} label={<Badge tone="accent">Running</Badge>} hint={run.started_at ? `since ${formatRelativeTime(ms(run.started_at))}` : undefined}>
              {agents && run.session_id ? <Link to={`/agents/sessions/${run.session_id}`}>{run.name}</Link> : run.name}
            </Kv>
          ))}
          {s.upcoming.slice(0, 5).map((item) => (
            <Kv key={item.id} label={formatRelativeTime(ms(item.at))} hint={item.summary}>
              {agents ? <Link to={`/agents/schedules/${item.id}`}>{item.name}</Link> : item.name}
            </Kv>
          ))}
          {s.upcoming.length === 0 && s.running.length === 0 && <div className="mp-muted mon-small">Nothing is due in the next 24 hours.</div>}
          {s.failures.slice(0, 3).map((run) => (
            <Kv key={run.id} label={<Badge tone="danger">Failed</Badge>} hint={run.error ?? undefined}>
              {agents ? <Link to={`/agents/schedules/${run.schedule_id}?run=${run.id}`}>{run.name}</Link> : run.name}
            </Kv>
          ))}
        </div>
      )}
    </Panel>
  );
}
