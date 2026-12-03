/**
 * Schedules: agent tasks that run at set times. "This computer" schedules run inside this app (in a local folder
 * or an SSH host) while it is open; a server's schedules run on that server. Same editor for both
 * (screens/schedules/ScheduleEditor.tsx); every run of a local schedule is a session in the Sessions screen.
 */
import { useCallback, useEffect, useMemo, useState } from 'react';
import { Bell, CalendarClock, CheckCheck, CircleStop, ExternalLink, Laptop, MessagesSquare, Pause, Pencil, Play, Plus, Server, Trash2, Zap } from 'lucide-react';
import { Badge, Button, Callout, ConfirmDialog, Drawer, EmptyQueue, EmptyState, IconButton, Select, Spinner, Switch, Tooltip } from '@moonpie/ui';
import { formatRunTime, jitterMs, systemTimeZone, upcomingRuns } from '@moonpie/shared';
import type { ScheduleNotificationList, ScheduleRun, SchedulesInfo } from '@moonpie/shared';
import type { DesktopSchedule, ScheduleTarget } from '../../shared/schedules-api';
import type { ServerProject } from '../../shared/types';
import { call, errorMessage, onAppEvent } from '../lib/ipc';
import { useApp, useSettings } from '../lib/store';
import { envIcon, useNow } from '../components/common';
import { REASON_LABEL, RUN_STATUS, SCHEDULE_STATUS, excerpt, formatAgo, formatCountdown, formatRunDuration, isOpenRun, runDuration, timingOf } from '@moonpie/ui/schedules';
import { ScheduleEditor } from './schedules/ScheduleEditor';
import '@moonpie/ui/schedules/schedules.css';
import './schedules.css';
import { callOrToast } from '../lib/call-or-toast';

const LOCAL: ScheduleTarget = { where: 'local' };
const targetKey = (t: ScheduleTarget) => (t.where === 'local' ? 'local' : `server:${t.serverId}`);

/** The next few start times of a schedule, computed here with the shared engine (jitter included). */
function nextTimes(s: DesktopSchedule, nowMs: number, count = 5): number[] {
  if (s.status !== 'active') return [];
  try {
    return upcomingRuns(timingOf(s), nowMs, count, { runsSoFar: s.run_count, createdAtMs: s.created_at * 1000 }).map((ms) => ms + jitterMs(s.id, ms, s.jitter_s));
  } catch {
    return [];
  }
}

function RunBadge({ status }: { status: ScheduleRun['status'] }) {
  const meta = RUN_STATUS[status];
  return (
    <Badge tone={meta.tone} size="sm" dot pulse={meta.pulse}>
      {meta.label}
    </Badge>
  );
}

function ScheduleRow({ s, active, nowMs, onOpen, onPause, onRun }: { s: DesktopSchedule; active: boolean; nowMs: number; onOpen: () => void; onPause: (on: boolean) => void; onRun: () => void }) {
  const next = s.next_fire_at ?? s.next_run_at;
  return (
    <div className="dscrow" data-active={active} data-status={s.status} data-testid="schedule-row">
      <button type="button" className="dscrow__main" onClick={onOpen}>
        <span className="dscrow__icon" aria-hidden>
          {s.active_runs > 0 ? <Spinner size={16} /> : <CalendarClock size={17} />}
        </span>
        <span className="dscrow__text">
          <span className="dscrow__name truncate">{s.name}</span>
          <span className="dscrow__sub truncate">{s.summary}</span>
          <span className="dscrow__meta">
            {s.status === 'active' && next !== null ? (
              <span className="dscrow__next mono" title={formatRunTime(next * 1000, s.timezone)}>
                next {formatCountdown(next * 1000 - nowMs)}
              </span>
            ) : (
              <Badge tone={SCHEDULE_STATUS[s.status].tone} size="sm">
                {SCHEDULE_STATUS[s.status].label}
              </Badge>
            )}
            {s.last_run && <RunBadge status={s.last_run.status} />}
          </span>
        </span>
      </button>
      <div className="dscrow__actions">
        <Tooltip content="Run now">
          <IconButton label="Run now" size="sm" onClick={onRun} data-testid="schedule-run-now">
            <Play size={14} />
          </IconButton>
        </Tooltip>
        <Switch checked={s.enabled} onChange={onPause} aria-label={s.enabled ? 'Pause' : 'Resume'} />
      </div>
    </div>
  );
}

function RunList({ target, schedule, tick, onOpenSession }: { target: ScheduleTarget; schedule: DesktopSchedule; tick: number; onOpenSession: (run: ScheduleRun) => void }) {
  const [runs, setRuns] = useState<ScheduleRun[] | null>(null);
  const [error, setError] = useState<string | null>(null);
  const fail = useApp((s) => s.fail);
  const nowS = useNow(1000) / 1000;
  useEffect(() => {
    let live = true;
    call('schedules.runs', { target, id: schedule.id, limit: 30 }).then(
      (res) => live && (setRuns(res.runs), setError(null)),
      (err) => live && setError(errorMessage(err)),
    );
    return () => {
      live = false;
    };
  }, [target, schedule.id, tick]);
  if (error) return <Callout tone="danger" title="Could not load the runs">{error}</Callout>;
  if (!runs) return <Spinner size={18} />;
  if (runs.length === 0) return <p className="muted small">No runs yet. Use “Run now” to try it.</p>;
  return (
    <ol className="dscruns" data-testid="schedule-runs">
      {runs.map((run) => {
        const at = (run.started_at ?? run.scheduled_for ?? run.queued_at) * 1000;
        return (
          <li key={run.id} className="dscrun" data-status={run.status}>
            <div className="dscrun__head">
              <RunBadge status={run.status} />
              <span className="dscrun__reason">{REASON_LABEL[run.reason]}{run.attempt > 1 ? ` · try ${run.attempt}` : ''}</span>
              <span className="dscrun__when mono" title={formatRunTime(at, schedule.timezone)}>{formatAgo(Date.now() - at)}</span>
              <span className="dscrun__dur mono">{formatRunDuration(runDuration(run, nowS))}</span>
              <span className="grow" />
              {isOpenRun(run.status) && (
                <IconButton label="Cancel run" size="sm" onClick={() => void call('schedules.cancelRun', { target, id: schedule.id, runId: run.id }).catch((e) => fail(e, 'Could not cancel'))}>
                  <CircleStop size={14} />
                </IconButton>
              )}
              {run.session_id && (
                <Button size="sm" variant="ghost" icon={<MessagesSquare size={13} />} onClick={() => onOpenSession(run)} data-testid="schedule-run-session">
                  Session
                </Button>
              )}
            </div>
            {run.error && <p className="dscrun__err selectable">{run.error}</p>}
            {!run.error && run.final_text && <p className="dscrun__text selectable">{excerpt(run.final_text, 240)}</p>}
          </li>
        );
      })}
    </ol>
  );
}

function Detail({ target, s, nowMs, tick, onEdit, onRemove, onPause, onRun, onOpenSession }: {
  target: ScheduleTarget; s: DesktopSchedule; nowMs: number; tick: number; onEdit: () => void; onRemove: () => void; onPause: (on: boolean) => void; onRun: () => void; onOpenSession: (run: ScheduleRun) => void;
}) {
  const times = useMemo(() => nextTimes(s, nowMs), [s, Math.floor(nowMs / 30_000)]); // eslint-disable-line react-hooks/exhaustive-deps
  const mine = systemTimeZone();
  return (
    <div className="dscdoc" data-testid="schedule-detail">
      <div className="dscdoc__head">
        <div className="grow" style={{ minWidth: 0 }}>
          <h1 className="truncate">{s.name}</h1>
          <p className="dim">{s.summary}</p>
          {s.description && <p className="muted small">{s.description}</p>}
        </div>
        <div className="row">
          <Button size="sm" icon={<Play size={14} />} onClick={onRun}>Run now</Button>
          <Button size="sm" icon={s.enabled ? <Pause size={14} /> : <Play size={14} />} onClick={() => onPause(!s.enabled)}>{s.enabled ? 'Pause' : 'Resume'}</Button>
          <IconButton label="Edit" size="sm" onClick={onEdit} data-testid="schedule-edit"><Pencil size={15} /></IconButton>
          <IconButton label="Delete" size="sm" onClick={onRemove}><Trash2 size={15} /></IconButton>
        </div>
      </div>

      <dl className="dscfacts">
        <div><dt>Status</dt><dd><Badge tone={SCHEDULE_STATUS[s.status].tone} size="sm">{SCHEDULE_STATUS[s.status].label}</Badge>{s.failure_streak > 1 && <Badge tone="danger" size="sm">{s.failure_streak} failures in a row</Badge>}</dd></div>
        <div><dt>Runs in</dt><dd className="dscfacts__place" title={s.local?.envLabel}>{s.local ? <>{envIcon(s.local.env, 13)}<span className="truncate">{s.local.envLabel}</span></> :s.task.project.mode === 'existing' ? `project ${s.task.project.project_id}` : 'a fresh project each run'}</dd></div>
        <div><dt>Model</dt><dd className="mono truncate">{s.task.model || 'default'}</dd></div>
        <div><dt>Permissions</dt><dd>{s.task.permission_mode === 'bypass' ? <Badge tone="danger" size="sm" icon={<Zap size={11} />}>Don't ask</Badge> : s.task.permission_mode === 'ask' ? 'Ask' : 'Auto'}</dd></div>
        <div><dt>Session</dt><dd>{s.task.session === 'continue' ? 'continues one session' : 'new each run'}</dd></div>
        <div><dt>Runs so far</dt><dd className="mono">{s.run_count}{s.max_runs ? ` of ${s.max_runs}` : ''}</dd></div>
      </dl>

      <section>
        <h2 className="dsc-h2">Prompt</h2>
        <pre className="dscprompt selectable">{s.task.prompt}</pre>
      </section>

      <section>
        <h2 className="dsc-h2">Next runs</h2>
        {times.length === 0 ? (
          <p className="muted small">{s.status === 'paused' ? 'Paused: nothing will run until you resume it.' : 'No runs ahead.'}</p>
        ) : (
          <ol className="sc-next" data-testid="schedule-next-runs">
            {times.map((ms) => (
              <li key={ms}>
                <span className="sc-next__dot" aria-hidden />
                <span className="sc-next__label mp-num">{formatRunTime(ms, s.timezone)}</span>
                <span className="sc-next__in mp-num">{formatCountdown(ms - nowMs)}</span>
                {mine !== s.timezone && <span className="sc-next__mine mp-num">{formatRunTime(ms, mine).split(', ')[1]} here</span>}
              </li>
            ))}
          </ol>
        )}
      </section>

      <section>
        <h2 className="dsc-h2">Runs</h2>
        <RunList target={target} schedule={s} tick={tick} onOpenSession={onOpenSession} />
      </section>
    </div>
  );
}

function Notifications({ open, onClose, list, target, onOpen }: { open: boolean; onClose: () => void; list: ScheduleNotificationList | null; target: ScheduleTarget; onOpen: (scheduleId: string) => void }) {
  return (
    <Drawer
      open={open}
      onClose={onClose}
      title="Schedule notifications"
      width={420}
      footer={<Button size="sm" icon={<CheckCheck size={14} />} disabled={!list?.unread} onClick={() => void callOrToast('schedules.markRead', { target }, 'Could not mark them read')}>Mark all read</Button>}
    >
      {!list || list.notifications.length === 0 ? (
        <EmptyState compact illustration={<EmptyQueue />} title="Nothing yet" description="Finished and failed runs show up here, as each schedule's “Tell me” says." />
      ) : (
        <ul className="dscnotes">
          {list.notifications.map((n) => (
            <li key={n.id} className="dscnote" data-level={n.level} data-unread={n.read_at === null}>
              <button type="button" onClick={() => { onOpen(n.schedule_id); void callOrToast('schedules.markRead', { target, ids: [n.id] }, 'Could not mark it read'); onClose(); }}>
                <span className="dscnote__title">{n.title}</span>
                <span className="dscnote__body">{excerpt(n.body, 160)}</span>
                <span className="dscnote__when">{formatAgo(Date.now() - n.created_at * 1000)}</span>
              </button>
            </li>
          ))}
        </ul>
      )}
    </Drawer>
  );
}

export default function SchedulesScreen() {
  const settings = useSettings();
  const routeArg = useApp((s) => s.routeArg);
  const openSession = useApp((s) => s.openSession);
  const fail = useApp((s) => s.fail);
  const toast = useApp((s) => s.toast);
  const nowMs = useNow(1000);

  const [target, setTarget] = useState<ScheduleTarget>(LOCAL);
  const [schedules, setSchedules] = useState<DesktopSchedule[] | null>(null);
  const [info, setInfo] = useState<SchedulesInfo | undefined>(undefined);
  const [error, setError] = useState<string | null>(null);
  const [selected, setSelected] = useState<string | null>(null);
  const [tick, setTick] = useState(0);
  const [editing, setEditing] = useState<{ schedule: DesktopSchedule | null } | null>(null);
  const [removing, setRemoving] = useState<DesktopSchedule | null>(null);
  const [notesOpen, setNotesOpen] = useState(false);
  const [notes, setNotes] = useState<ScheduleNotificationList | null>(null);
  const [projects, setProjects] = useState<ServerProject[]>([]);
  const [tools, setTools] = useState<{ tools: string[]; templates: { id: string; name: string }[] }>({ tools: [], templates: [] });

  const key = targetKey(target);
  const refresh = useCallback(() => setTick((t) => t + 1), []);

  // A notification click lands here with the schedule's id.
  useEffect(() => {
    if (routeArg) {
      setTarget(LOCAL);
      setSelected(routeArg);
    }
  }, [routeArg]);

  useEffect(() => {
    let live = true;
    Promise.all([call('schedules.list', { target }), call('schedules.info', { target }).catch(() => undefined), call('schedules.notifications', { target }).catch(() => null)]).then(
      ([list, inf, ntf]) => {
        if (!live) return;
        setSchedules(list.schedules);
        setInfo(inf);
        setNotes(ntf);
        setError(null);
      },
      (err) => {
        if (!live) return;
        setSchedules([]);
        setError(errorMessage(err));
      },
    );
    return () => {
      live = false;
    };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [key, tick]);

  // Editor inputs: tool names, templates and (server) projects.
  useEffect(() => {
    let live = true;
    void call('schedules.tools', { target }).then((res) => live && setTools(res), () => live && setTools({ tools: [], templates: [] }));
    if (target.where === 'server') void call('projects.list', { serverId: target.serverId }).then((res) => live && setProjects(res.projects), () => live && setProjects([]));
    else setProjects([]);
    return () => {
      live = false;
    };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [key]);

  // Local changes are pushed by the app; a server's arrive over its schedule event stream (`schedules.watch`) while
  // this screen is open. Only while that stream is down (an older server, a dropped connection) is the server polled.
  const [streamLive, setStreamLive] = useState(false);
  useEffect(
    () =>
      onAppEvent((e) => {
        if (e.type === 'schedules.changed' && (target.where === 'local' ? !e.serverId : e.serverId === target.serverId)) refresh();
        if (e.type === 'schedules.stream' && target.where === 'server' && e.serverId === target.serverId) setStreamLive(e.state === 'open');
      }),
    [target, refresh],
  );
  useEffect(() => {
    setStreamLive(false);
    if (target.where !== 'server') return;
    void call('schedules.watch', { serverId: target.serverId }).catch(() => undefined);
    return () => void call('schedules.watch', { serverId: null }).catch(() => undefined);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [key]);
  useEffect(() => {
    if (target.where !== 'server' || streamLive) return;
    const t = setInterval(refresh, 15_000);
    return () => clearInterval(t);
  }, [target, refresh, streamLive]);

  const list = schedules ?? [];
  const current = list.find((s) => s.id === selected) ?? list[0] ?? null;

  const act = async (what: Promise<unknown>, done?: string) => {
    try {
      await what;
      if (done) toast('ok', done);
      refresh();
    } catch (err) {
      fail(err);
    }
  };
  const pause = (s: DesktopSchedule, on: boolean) => act(call(on ? 'schedules.resume' : 'schedules.pause', { target, id: s.id }));
  const runNow = (s: DesktopSchedule) => act(call('schedules.runNow', { target, id: s.id }), `${s.name}: run started`);
  const openRun = async (run: ScheduleRun) => {
    if (!run.session_id) return;
    try {
      const res = await call('schedules.openSession', { target, sessionId: run.session_id, projectId: run.project_id, title: current?.name ?? 'Scheduled run' });
      void openSession(res.sessionId);
    } catch (err) {
      fail(err, 'Could not open the session');
    }
  };

  const servers = settings.servers;
  const targetOptions = [{ value: 'local', label: 'This computer (runs in this app)' }, ...servers.map((s) => ({ value: `server:${s.id}`, label: `${s.name} (runs on the server)` }))];
  const unread = notes?.unread ?? 0;

  return (
    <div className="dsc" data-testid="schedules-screen">
      <aside className="dsc__side">
        <div className="dsc__top">
          <div className="row" style={{ justifyContent: 'space-between' }}>
            <h2><CalendarClock size={20} /> Schedules</h2>
            <div className="row">
              <Tooltip content={unread ? `${unread} unread` : 'Notifications'}>
                <button type="button" className="mp-btn mp-btn--ghost mp-btn--sm mp-btn--icon bell" aria-label="Schedule notifications" onClick={() => setNotesOpen(true)} data-testid="schedule-notes">
                  <Bell size={16} />
                  {unread > 0 && <span className="bell__count">{unread}</span>}
                </button>
              </Tooltip>
              <Button size="sm" variant="primary" icon={<Plus size={14} />} onClick={() => setEditing({ schedule: null })} data-testid="schedule-new">New</Button>
            </div>
          </div>
          <Select
            aria-label="Where schedules run"
            value={key}
            onChange={(v) => {
              setSelected(null);
              setSchedules(null);
              setTarget(v === 'local' ? LOCAL : { where: 'server', serverId: v.slice('server:'.length) });
            }}
            options={targetOptions}
          />
          {target.where === 'local' ? (
            <p className="dsc__notice" data-testid="schedule-local-notice">
              <Laptop size={13} aria-hidden /> Runs only while Moon-Pie is open. Closing the window keeps it in the tray; after you quit, missed runs follow each schedule's “missed” rule at the next start.
            </p>
          ) : (
            <p className="dsc__notice">
              <Server size={13} aria-hidden /> The server runs these, whether or not this app is open.
            </p>
          )}
        </div>
        <div className="dsc__list">
          {schedules === null ? (
            <Spinner size={18} />
          ) : error ? (
            <Callout tone="danger" title="Could not load schedules">{error}</Callout>
          ) : list.length === 0 ? (
            <EmptyState compact illustration={<EmptyQueue />} title="No schedules yet" description="Pick a time, say what the agent should do, and how you want to hear about it." action={<Button size="sm" icon={<Plus size={14} />} onClick={() => setEditing({ schedule: null })}>New schedule</Button>} />
          ) : (
            list.map((s) => (
              <ScheduleRow key={s.id} s={s} active={current?.id === s.id} nowMs={nowMs} onOpen={() => setSelected(s.id)} onPause={(on) => void pause(s, on)} onRun={() => void runNow(s)} />
            ))
          )}
        </div>
      </aside>
      <main className="dsc__main">
        {current ? (
          <Detail
            target={target}
            s={current}
            nowMs={nowMs}
            tick={tick}
            onEdit={() => setEditing({ schedule: current })}
            onRemove={() => setRemoving(current)}
            onPause={(on) => void pause(current, on)}
            onRun={() => void runNow(current)}
            onOpenSession={(run) => void openRun(run)}
          />
        ) : (
          <div className="dsc__empty">
            <EmptyState
              illustration={<EmptyQueue />}
              title="Agent tasks on a timetable"
              description="Once, every few minutes, several times a day, weekly, monthly or on a cron expression. Each run is a normal session you can read afterwards."
              action={<Button variant="primary" icon={<Plus size={15} />} onClick={() => setEditing({ schedule: null })}>New schedule</Button>}
            />
          </div>
        )}
        {target.where === 'server' && current && (
          <p className="muted tiny dsc__foot"><ExternalLink size={11} /> Server runs open as server sessions in the Sessions screen.</p>
        )}
      </main>

      <ScheduleEditor
        open={editing !== null}
        onClose={() => setEditing(null)}
        target={target}
        schedule={editing?.schedule ?? null}
        info={info}
        projects={projects}
        tools={tools.tools}
        templates={tools.templates}
        onSaved={(s) => {
          setSelected(s.id);
          refresh();
        }}
      />
      <ConfirmDialog
        open={removing !== null}
        onClose={() => setRemoving(null)}
        danger
        title={`Delete “${removing?.name ?? ''}”?`}
        description="Its run history goes too. Sessions of earlier runs stay in the Sessions screen."
        confirmLabel="Delete"
        onConfirm={async () => {
          if (removing) await act(call('schedules.remove', { target, id: removing.id }), 'Schedule deleted');
          setRemoving(null);
        }}
      />
      <Notifications open={notesOpen} onClose={() => { setNotesOpen(false); refresh(); }} list={notes} target={target} onOpen={(id) => setSelected(id)} />
    </div>
  );
}
