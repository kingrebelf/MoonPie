/**
 * Scheduled agent tasks: the list with live countdowns, the week ahead, one schedule's detail and run history, the
 * notification feed, and the editor. `/agents/schedules` and `/agents/schedules/:scheduleId` (`?run=` opens a run,
 * `?new=1` the editor).
 */
import { useEffect, useMemo, useState } from 'react';
import { Link, useNavigate, useParams, useSearchParams } from 'react-router';
import clsx from 'clsx';
import { motion } from 'motion/react';
import { AlarmClock, ArrowLeft, CalendarClock, CalendarDays, Flame, MoreHorizontal, Pause, Pencil, Play, Plus, Radio, Repeat, Trash2, Zap } from 'lucide-react';
import {
  Badge, Button, Callout, ConfirmDialog, EmptyQueue, EmptySearch, EmptyState, IconButton, Menu, Skeleton, Switch, Tooltip, formatTokens, useToast,
} from '@moonpie/ui';
import { ApiError, api, formatRunTime, invalidateQueries, jitterMs, setQueryData, systemTimeZone, upcomingRuns } from '../../api';
import type { Schedule, ScheduleNotificationList, ScheduleRunList } from '../../api';
import { Page } from '../../components/Page';
import { AgentsGate, AgentsTabs, PERMISSION_META, modelLabel, useAgentsInfo, useLlmModels, useNow, useProjects } from '../agents/shared';
import { NotificationBell } from './Notifications';
import { RunHistory, RunStatus } from './RunHistory';
import { ScheduleEditor } from './ScheduleEditor';
import { SCHEDULE_STATUS, excerpt, formatAgo, formatCountdown, hueOf, timingOf, weekAhead } from '@moonpie/ui/schedules';
import { KEYS, upsertSchedule, useNotifications, useScheduleEvents, useScheduleList, useScheduleRuns, useSchedulesInfo } from './useSchedules';
import type { LiveStatus } from './useSchedules';
import '../agents/agents.css';
import '@moonpie/ui/schedules/schedules.css';

export default function SchedulesPage() {
  return <AgentsGate><SchedulesView /></AgentsGate>;
}

const TRIGGER_ICON = { once: AlarmClock, interval: Repeat, daily: CalendarClock, weekly: CalendarDays, monthly: CalendarDays, cron: Zap } as const;

function LiveDot({ status }: { status: LiveStatus }) {
  const label = status === 'live' ? 'Live' : status === 'connecting' ? 'Connecting' : 'Reconnecting';
  return (
    <Tooltip content={status === 'live' ? 'Changes arrive as they happen.' : 'The live stream is down; the page checks every few seconds instead.'}>
      <span className={clsx('sc-live', `sc-live--${status}`)}><Radio size={13} aria-hidden /> {label}</span>
    </Tooltip>
  );
}

/** "in 3 h 05 min", ticking; the exact time on hover. */
function Countdown({ schedule, nowMs }: { schedule: Schedule; nowMs: number }) {
  if (schedule.status === 'paused') return <span className="sc-count sc-count--muted">Paused</span>;
  if (schedule.next_fire_at === null) return <span className="sc-count sc-count--muted">No more runs</span>;
  const ms = schedule.next_fire_at * 1000 - nowMs;
  return (
    <span className={clsx('sc-count', ms < 60_000 && 'is-soon')} title={formatRunTime(schedule.next_fire_at * 1000, schedule.timezone)}>
      <span className="mp-num">{formatCountdown(ms)}</span>
    </span>
  );
}

function useActions(schedule: Schedule) {
  const toast = useToast();
  const [busy, setBusy] = useState<'run' | 'toggle' | null>(null);
  const runNow = async (): Promise<void> => {
    setBusy('run');
    try {
      await api.schedules.runNow(schedule.id);
      toast.ok('Run started', schedule.name);
      invalidateQueries((key) => key.includes('schedules:runs') && key.includes(schedule.id));
    } catch (e) {
      toast.error('Could not start a run', e instanceof Error ? e.message : undefined);
    } finally {
      setBusy(null);
    }
  };
  const toggle = async (on: boolean): Promise<void> => {
    setBusy('toggle');
    try {
      const next = on ? await api.schedules.resume(schedule.id) : await api.schedules.pause(schedule.id);
      mergeSchedule(next);
      toast.ok(on ? 'Schedule resumed' : 'Schedule paused', schedule.name);
    } catch (e) {
      toast.error(on ? 'Could not resume it' : 'Could not pause it', e instanceof Error ? e.message : undefined);
    } finally {
      setBusy(null);
    }
  };
  return { busy, runNow, toggle };
}

let listRef: Schedule[] | undefined;
function mergeSchedule(next: Schedule): void {
  if (listRef) setQueryData(KEYS.list, upsertSchedule(listRef, next));
}

// ---------------------------------------------------------------- list card

function ScheduleCard({ schedule, index, nowMs, onEdit, onDelete }: { schedule: Schedule; index: number; nowMs: number; onEdit: () => void; onDelete: () => void }) {
  const { busy, runNow, toggle } = useActions(schedule);
  const Icon = TRIGGER_ICON[schedule.trigger.type];
  const last = schedule.last_run;
  const running = schedule.active_runs > 0;
  return (
    <motion.article
      layout="position"
      className={clsx('sc-card', `is-${schedule.status}`, running && 'is-running')}
      style={{ '--sc-hue': hueOf(index) } as React.CSSProperties}
      initial={{ opacity: 0, y: 10 }}
      animate={{ opacity: 1, y: 0 }}
      transition={{ delay: Math.min(index, 8) * 0.04, duration: 0.28 }}
    >
      <div className="sc-card__icon" aria-hidden><Icon size={18} /></div>
      <div className="sc-card__main">
        <h3 className="sc-card__name"><Link to={`/agents/schedules/${schedule.id}`} className="ag-stretch">{schedule.name}</Link></h3>
        <p className="sc-card__summary">{schedule.summary}</p>
        <div className="sc-card__meta">
          {schedule.status !== 'active' && <Badge tone={SCHEDULE_STATUS[schedule.status].tone} size="sm">{SCHEDULE_STATUS[schedule.status].label}</Badge>}
          {running && <Badge tone="accent" size="sm" dot pulse>Running{schedule.active_runs > 1 ? ` ×${schedule.active_runs}` : ''}</Badge>}
          {last && !running && (
            <Tooltip content={last.error ?? (last.finished_at ? `Finished ${formatRunTime(last.finished_at * 1000, schedule.timezone)}` : 'Last run')}>
              <span className="sc-card__last"><RunStatus status={last.status} size="sm" />{last.finished_at && <span className="sc-card__ago">{formatAgo(nowMs - last.finished_at * 1000)}</span>}</span>
            </Tooltip>
          )}
          {schedule.failure_streak > 1 && <Badge tone="danger" size="sm" outline icon={<Flame size={12} />}>{schedule.failure_streak} failures in a row</Badge>}
        </div>
      </div>
      <div className="sc-card__next">
        <span className="sc-card__label">Next run</span>
        <Countdown schedule={schedule} nowMs={nowMs} />
      </div>
      <div className="sc-card__actions">
        <Switch checked={schedule.enabled} disabled={busy === 'toggle' || (schedule.status === 'completed' && !schedule.enabled)} onChange={(on) => void toggle(on)} aria-label={schedule.enabled ? `Pause ${schedule.name}` : `Resume ${schedule.name}`} />
        <IconButton label={`Run ${schedule.name} now`} variant="outline" size="sm" loading={busy === 'run'} onClick={() => void runNow()}><Play size={15} /></IconButton>
        <Menu
          label={`More for ${schedule.name}`}
          trigger={<IconButton label={`More for ${schedule.name}`} size="sm"><MoreHorizontal size={16} /></IconButton>}
          items={[{ id: 'edit', label: 'Edit', icon: <Pencil size={15} />, onSelect: onEdit }, { separator: true }, { id: 'delete', label: 'Delete', icon: <Trash2 size={15} />, danger: true, onSelect: onDelete }]}
        />
      </div>
    </motion.article>
  );
}

// ---------------------------------------------------------------- the week ahead

function WeekAhead({ schedules, nowMs }: { schedules: Schedule[]; nowMs: number }) {
  const zone = systemTimeZone();
  // Recomputed once a minute, not every second.
  const minute = Math.floor(nowMs / 60_000);
  const days = useMemo(() => weekAhead(schedules, minute * 60_000, zone), [schedules, minute, zone]);
  const total = days.reduce((sum, d) => sum + d.total, 0);
  return (
    <section className="sc-week" aria-label="The next 7 days">
      <header className="sc-week__head">
        <h2 className="sc-h2"><CalendarDays size={17} aria-hidden /> The next 7 days</h2>
        <span className="sc-hint">{total} run{total === 1 ? '' : 's'} · your time ({zone})</span>
      </header>
      <ol className="sc-week__days">
        {days.map((d, i) => (
          <motion.li key={d.key} className={clsx('sc-wday', d.weekend && 'is-weekend', i === 0 && 'is-today')} initial={{ opacity: 0, y: 8 }} animate={{ opacity: 1, y: 0 }} transition={{ delay: i * 0.03 }}>
            <div className="sc-wday__head"><b>{d.label}</b><span>{d.date}</span></div>
            {d.runs.length === 0 ? <span className="sc-wday__none">Nothing</span> : (
              <ul className="sc-wday__runs">
                {d.runs.map((r) => (
                  <li key={r.scheduleId} style={{ '--sc-hue': hueOf(r.index) } as React.CSSProperties}>
                    <Link to={`/agents/schedules/${r.scheduleId}`} className="sc-wrun" title={`${r.name}: ${r.count} run${r.count === 1 ? '' : 's'}`}>
                      <span className="sc-wrun__name">{r.name}</span>
                      <span className="sc-wrun__times mp-num">{r.count > r.times.length ? `${r.count}×, from ${r.times[0]}` : r.times.join(' · ')}</span>
                    </Link>
                  </li>
                ))}
              </ul>
            )}
          </motion.li>
        ))}
      </ol>
    </section>
  );
}

// ---------------------------------------------------------------- detail

function ScheduleDetail({ schedule, index, nowMs, live, focusRun, onEdit, onDelete, projectName, model }: {
  schedule: Schedule; index: number; nowMs: number; live: boolean; focusRun: string | null; onEdit: () => void; onDelete: () => void; projectName: string; model: string;
}) {
  const { busy, runNow, toggle } = useActions(schedule);
  const runs = useScheduleRuns(schedule.id, live);
  runsRef.set(schedule.id, runs.data);
  const upcoming = useMemo(() => {
    try {
      return upcomingRuns(timingOf(schedule), Math.floor(nowMs / 60_000) * 60_000, 5, { runsSoFar: schedule.run_count, createdAtMs: schedule.created_at * 1000 });
    } catch {
      return [];
    }
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [schedule, Math.floor(nowMs / 60_000)]);
  const task = schedule.task;
  const mode = PERMISSION_META[task.permission_mode];
  const project = task.project.mode === 'existing' ? projectName : task.project.git ? `Fresh clone of ${task.project.git.url.replace(/^https?:\/\//, '')}` : `Fresh project from “${task.project.template ?? 'blank'}”`;
  const p = schedule.policies;
  const n = schedule.notify;
  const channels = [n.in_app && 'in the app', n.email && 'email', n.webhook && `webhook${n.webhook.has_secret ? ' (signed)' : ''}`].filter(Boolean).join(', ');
  return (
    <div className="sc-detail" style={{ '--sc-hue': hueOf(index) } as React.CSSProperties}>
      <section className="sc-hero">
        <div className="sc-hero__top">
          <div className="sc-hero__titles">
            <div className="sc-hero__badges">
              <Badge tone={SCHEDULE_STATUS[schedule.status].tone} dot>{SCHEDULE_STATUS[schedule.status].label}</Badge>
              {schedule.active_runs > 0 && <Badge tone="accent" dot pulse>Running</Badge>}
              {schedule.failure_streak > 0 && <Badge tone="danger" outline icon={<Flame size={12} />}>{schedule.failure_streak} failure{schedule.failure_streak === 1 ? '' : 's'} in a row</Badge>}
            </div>
            <p className="sc-hero__summary">{schedule.summary}</p>
            {schedule.description && <p className="sc-hint">{schedule.description}</p>}
          </div>
          <div className="sc-hero__next">
            <span className="sc-card__label">Next run</span>
            <Countdown schedule={schedule} nowMs={nowMs} />
            {schedule.next_fire_at && <span className="sc-hint mp-num">{formatRunTime(schedule.next_fire_at * 1000, schedule.timezone)}</span>}
          </div>
        </div>
        <div className="sc-hero__actions">
          <Button variant="primary" icon={<Play size={15} />} loading={busy === 'run'} onClick={() => void runNow()}>Run now</Button>
          {schedule.status !== 'completed' && (
            <Button icon={schedule.enabled ? <Pause size={15} /> : <Play size={15} />} loading={busy === 'toggle'} onClick={() => void toggle(!schedule.enabled)}>{schedule.enabled ? 'Pause' : 'Resume'}</Button>
          )}
          <Button icon={<Pencil size={15} />} onClick={onEdit}>Edit</Button>
          <span className="mp-grow" />
          <Button variant="ghost" icon={<Trash2 size={15} />} onClick={onDelete}>Delete</Button>
        </div>
      </section>

      <div className="sc-detail__grid">
        <section className="sc-panel" aria-labelledby="sc-what">
          <h2 id="sc-what" className="sc-h2">The task</h2>
          <blockquote className="sc-prompt">{excerpt(task.prompt, 600)}</blockquote>
          <dl className="sc-facts">
            <div><dt>Project</dt><dd>{project}</dd></div>
            <div><dt>Model</dt><dd>{task.model ? model : 'Server default'}</dd></div>
            <div><dt>Permissions</dt><dd><span className={`sc-mode sc-mode--${mode.tone}`}>{mode.icon}{mode.label}</span></dd></div>
            <div><dt>Session</dt><dd>{task.session === 'continue' ? 'Continues one session' : 'A new one each run'}{task.agent_mode !== 'single' ? ` · ${task.agent_mode}` : ''}</dd></div>
            {(task.max_turns || task.token_budget) && <div><dt>Limits</dt><dd className="mp-num">{[task.max_turns && `${task.max_turns} turns`, task.token_budget && `${formatTokens(task.token_budget)} tokens`].filter(Boolean).join(' · ')}</dd></div>}
            {task.tools && <div><dt>Tools</dt><dd className="mp-mono sc-tools-list">{task.tools.join(', ') || 'none'}</dd></div>}
          </dl>
        </section>
        <section className="sc-panel" aria-labelledby="sc-next">
          <h2 id="sc-next" className="sc-h2">Coming up</h2>
          {upcoming.length === 0 ? <p className="sc-hint">{schedule.status === 'paused' ? 'Paused: nothing runs until you resume it.' : 'No more runs.'}</p> : (
            <ol className="sc-next sc-next--detail">
              {upcoming.map((ms) => {
                const fires = ms + jitterMs(schedule.id, ms, schedule.jitter_s);
                return (
                  <li key={ms} className={clsx(schedule.status === 'paused' && 'is-muted')}>
                    <span className="sc-next__dot" aria-hidden />
                    <span className="sc-next__label mp-num">{formatRunTime(ms, schedule.timezone)}</span>
                    <span className="sc-next__in mp-num">{formatCountdown(fires - nowMs)}</span>
                  </li>
                );
              })}
            </ol>
          )}
          <h2 className="sc-h2 sc-h2--gap">If…</h2>
          <ul className="sc-rules">
            <li>Overlap: <b>{p.overlap === 'parallel' ? `run side by side (at most ${p.max_parallel})` : p.overlap === 'queue' ? 'queue the next one' : 'skip the next one'}</b></li>
            <li>Missed while off: <b>{p.missed === 'run_all' ? `run them all (at most ${p.missed_cap})` : p.missed === 'run_once' ? 'run once' : 'skip'}</b></li>
            <li>Failure: <b>{p.retries ? `retry ${p.retries}× from ${Math.round(p.retry_backoff_s / 60) || 1} min` : 'no retry'}</b> · timeout <b className="mp-num">{Math.round(p.timeout_s / 60)} min</b></li>
            <li>Tell me: <b>{n.on === 'never' || !channels ? 'never' : `${n.on === 'always' ? 'every run' : `on ${n.on}`}, ${channels}`}</b></li>
          </ul>
        </section>
      </div>

      <section className="sc-panel" aria-labelledby="sc-history">
        <header className="sc-panel__head">
          <h2 id="sc-history" className="sc-h2">Run history</h2>
          <span className="sc-hint mp-num">{schedule.run_count} on schedule{schedule.max_runs ? ` of ${schedule.max_runs}` : ''}</span>
        </header>
        <RunHistory schedule={schedule} runs={runs.data} loading={runs.loading} error={runs.error} onRetry={() => void runs.refetch()} nowMs={nowMs} focusRun={focusRun} />
      </section>
    </div>
  );
}

const runsRef = new Map<string, ScheduleRunList | undefined>();

// ---------------------------------------------------------------- the page

function SchedulesView() {
  const { scheduleId } = useParams();
  const [params, setParams] = useSearchParams();
  const navigate = useNavigate();
  const toast = useToast();
  const [liveOk, setLiveOk] = useState(true);
  const info = useSchedulesInfo();
  const list = useScheduleList(liveOk);
  const feed = useNotifications(liveOk);
  const agents = useAgentsInfo();
  const projects = useProjects();
  const { models } = useLlmModels();
  const nowMs = useNow(1000);
  listRef = list.data;
  const status = useScheduleEvents({ list: list.data, notifications: feed.data as ScheduleNotificationList | undefined, runs: runsRef });
  useEffect(() => setLiveOk(status === 'live'), [status]);

  const schedules = useMemo(() => [...(list.data ?? [])], [list.data]);
  const ordered = useMemo(
    () => [...schedules].sort((a, b) => (a.status === 'active' ? 0 : 1) - (b.status === 'active' ? 0 : 1) || (a.next_fire_at ?? Infinity) - (b.next_fire_at ?? Infinity) || a.name.localeCompare(b.name)),
    [schedules],
  );
  const indexOf = (id: string): number => schedules.findIndex((s) => s.id === id);
  const selected = scheduleId ? schedules.find((s) => s.id === scheduleId) : undefined;

  const [editing, setEditing] = useState<Schedule | null | 'new'>(params.get('new') != null ? 'new' : null);
  const [deleting, setDeleting] = useState<Schedule | null>(null);
  const closeEditor = (): void => {
    setEditing(null);
    if (params.get('new') != null) {
      const next = new URLSearchParams(params);
      next.delete('new');
      setParams(next, { replace: true });
    }
  };
  const remove = async (s: Schedule): Promise<void> => {
    try {
      await api.schedules.remove(s.id);
      if (list.data) setQueryData(KEYS.list, list.data.filter((x) => x.id !== s.id));
      toast.ok('Schedule deleted', s.name);
      if (scheduleId === s.id) navigate('/agents/schedules');
    } catch (e) {
      toast.error('Could not delete it', e instanceof Error ? e.message : undefined);
    }
  };

  const newButton = <Button variant="primary" icon={<Plus size={16} />} onClick={() => setEditing('new')} disabled={info.data?.enabled === false}>New schedule</Button>;
  const missing = !!scheduleId && !list.loading && !!list.data && !selected;
  const projectName = (id: string): string => projects.data?.find((p) => p.id === id)?.name ?? id;
  const disabled = info.error instanceof ApiError && info.error.status === 404;

  return (
    <Page
      width="wide"
      className="sc-page"
      title={selected ? selected.name : 'Schedules'}
      eyebrow={selected ? <Link to="/agents/schedules" className="ag-crumb"><ArrowLeft size={14} /> Schedules</Link> : undefined}
      icon={<CalendarClock size={22} />}
      description={selected ? undefined : 'Agents that run on their own: once, every few minutes, on weekdays, on the first Monday. Each run is a normal session you can open afterwards.'}
      actions={<div className="sc-actions"><LiveDot status={status} /><NotificationBell feed={feed.data} nowMs={nowMs} />{!selected && schedules.length > 0 && newButton}</div>}
      toolbar={<div className="ag-toolbar"><AgentsTabs value="schedules" /></div>}
    >
      {disabled && <Callout tone="info" title="Scheduled tasks are turned off on this server">The owner can turn them on in the server configuration (schedules.enabled).</Callout>}
      {info.data && info.data.runner !== 'leader' && (
        <Callout tone="warn" title={info.data.runner === 'standby' ? 'Another process runs the schedules' : 'Nothing runs schedules right now'}>
          {info.data.runner === 'standby' ? 'This server process is on standby: another one holds the data directory and fires the runs. You can still edit schedules here.' : 'The schedule runner is off, so no run will start on its own. “Run now” still works.'}
        </Callout>
      )}
      {list.error && !list.data && !disabled && <Callout tone="danger" title="Could not load the schedules" action={<Button size="sm" onClick={() => void list.refetch()}>Retry</Button>}>{list.error.message}</Callout>}

      {scheduleId ? (
        <>
          {list.loading && !list.data && <Skeleton height={260} radius={22} />}
          {missing && <EmptyState compact illustration={<EmptySearch />} artWidth={200} title="No such schedule" description="It may have been deleted, or it belongs to someone else." action={<Button onClick={() => navigate('/agents/schedules')}>All schedules</Button>} />}
          {selected && (
            <ScheduleDetail
              schedule={selected}
              index={indexOf(selected.id)}
              nowMs={nowMs}
              live={status === 'live'}
              focusRun={params.get('run')}
              onEdit={() => setEditing(selected)}
              onDelete={() => setDeleting(selected)}
              projectName={selected.task.project.mode === 'existing' ? projectName(selected.task.project.project_id) : ''}
              model={modelLabel(models, selected.task.model ?? '')}
            />
          )}
        </>
      ) : (
        <>
          {list.loading && !list.data && <div className="sc-list">{[0, 1, 2].map((i) => <Skeleton key={i} height={92} radius={18} />)}</div>}
          {list.data && schedules.length === 0 && !disabled && (
            <EmptyState
              illustration={<EmptyQueue />}
              artWidth={300}
              title="Nothing on the calendar"
              description="Give an agent a standing job: a morning digest, a nightly audit, a report on the first Monday of the month. You choose the time; it runs on its own and tells you how it went."
              action={newButton}
            />
          )}
          {schedules.length > 0 && (
            <div className="sc-overview">
              <WeekAhead schedules={schedules} nowMs={nowMs} />
              <section aria-label="All schedules" className="sc-list">
                {ordered.map((s) => (
                  <ScheduleCard key={s.id} schedule={s} index={indexOf(s.id)} nowMs={nowMs} onEdit={() => setEditing(s)} onDelete={() => setDeleting(s)} />
                ))}
              </section>
              {info.data && <p className="sc-hint sc-foot mp-num">{info.data.owned} of {info.data.limits.max_schedules || '∞'} schedules · runs at most every {Math.round(info.data.limits.min_interval_s / 60) || 1} min · server zone {info.data.server_timezone}</p>}
            </div>
          )}
        </>
      )}

      <ScheduleEditor
        open={editing !== null}
        onClose={closeEditor}
        schedule={editing === 'new' ? null : editing}
        info={info.data}
        agents={agents.data}
        projects={(projects.data ?? []).filter((p) => p.deleted_at === null)}
        models={models}
        onSaved={(saved) => {
          if (list.data) setQueryData(KEYS.list, upsertSchedule(list.data, saved));
          if (editing === 'new') navigate(`/agents/schedules/${saved.id}`);
        }}
      />
      <ConfirmDialog
        open={deleting !== null}
        onClose={() => setDeleting(null)}
        onConfirm={() => (deleting ? remove(deleting) : undefined)}
        title={`Delete “${deleting?.name ?? ''}”?`}
        description="The schedule and its run history go. Sessions and projects its runs made stay where they are."
        confirmLabel="Delete schedule"
        danger
      />
    </Page>
  );
}
