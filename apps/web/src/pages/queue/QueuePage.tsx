/**
 * `/queue`: every generator job the server holds right now, across all users (owners and admins). Live through the
 * `/api/admin/queue/events` stream, with polling while the stream is down. Cancel one or many, move a waiting job to
 * the front of its model's line, or change its priority class.
 */
import { memo, useEffect, useMemo, useRef, useState } from 'react';
import { AnimatePresence, motion } from 'motion/react';
import {
  ArrowUpToLine, Ban, Clock, Undo2, Cpu, EyeOff, Gauge, Hourglass, KeyRound, Layers, ListChecks, Loader2, Play, Radio, RefreshCw, Search, Server, Timer, User, Users, X, XCircle, Zap,
} from 'lucide-react';
import {
  Avatar, Badge, Button, Checkbox, ConfirmDialog, EmptyScene, EmptyState, IconButton, IconQueue, Input, JobStateTag, KindBadge, KindIcon, Menu, Meter, Segmented, StatTile, Switch, Tooltip, kindMeta, useToast,
  type ModelKind,
} from '@moonpie/ui';
import { ADMIN_QUEUE_BULK_MAX } from '@moonpie/shared';
import type { AdminQueueCancelResult, AdminQueueJob, AdminQueueSnapshot, PriorityClass } from '@moonpie/shared';
import { api, invalidateQueries, shareStructure, useQuery, useStream } from '../../api';
import { Page } from '../../components/Page';
import { OwnerToggle } from '../../components/OwnerToggle';
import { useOwnerView } from '../../app/ownerView';
import { said } from '../models/parts';
import { CLASS_INFO, DEFAULT_FILTER, accountText, pendingCancelText, undoLeft, type PendingCancel, cancelInParts, cancelSummary, jobTitle, keepShown, rankText, waitingAccounts, kindCounts, lanes, ownerText, prune, shortAge, toggleAll, type ModelLane, type QueueFilter, type StateFilter } from './model';
import './queue.css';

const CLASS_ICON: Record<PriorityClass, typeof Zap> = { interactive: Zap, standard: Clock, batch: Layers };
const CLASS_TONE = { interactive: 'accent', standard: 'neutral', batch: 'info' } as const;
const KNOWN_KINDS = new Set(Object.keys(kindMeta));
/** Wait before reopening a dropped live feed. */
const RECONNECT_MS = 10_000;
const kindOf = (kind: string): ModelKind => (KNOWN_KINDS.has(kind) ? (kind as ModelKind) : 'external');

/** A job's age, ticking once a second on its own: the row around it does not draw again for the clock (UI-21). */
export function Age({ seconds, since }: { seconds: number; since: number | undefined }) {
  const drift = useDrift(since);
  return <>{shortAge(seconds + drift)}</>;
}

/** Seconds since the snapshot was made, ticking once a second, so ages move between updates. */
function useDrift(generatedAt: number | undefined): number {
  const [now, setNow] = useState(() => Date.now() / 1000);
  useEffect(() => {
    const timer = setInterval(() => setNow(Date.now() / 1000), 1000);
    return () => clearInterval(timer);
  }, []);
  return generatedAt ? Math.max(0, now - generatedAt) : 0;
}

export default function QueuePage() {
  const toast = useToast();
  // Reconnect a dropped live feed after a pause; polling covers the gap.
  const [attempt, setAttempt] = useState(0);
  // "Only mine" (the default) or "Everyone", remembered for this page and account; the server filters the jobs.
  const owner = useOwnerView('queue');
  const live = useStream((signal) => api.adminQueue.events({ signal }, owner.view), [attempt, owner.view]);
  useEffect(() => {
    if (live.status !== 'error' && live.status !== 'closed') return;
    const timer = setTimeout(() => setAttempt((n) => n + 1), RECONNECT_MS);
    return () => clearTimeout(timer);
  }, [live.status]);
  const streaming = live.status === 'open' && !!live.value;
  // While the stream is down, poll instead.
  const polled = useQuery(['admin-queue', owner.view], (signal) => api.adminQueue.snapshot({ signal }, owner.view), { refreshMs: 4000, enabled: !streaming });
  const fromStream = live.value?.data;
  // A snapshot of the other choice (still on its way out after a switch) is not shown.
  const current = (s: AdminQueueSnapshot | undefined): AdminQueueSnapshot | undefined => (s && (s.owner === undefined || s.owner === owner.view) ? s : undefined);
  const latestSnapshot: AdminQueueSnapshot | undefined = streaming ? current(fromStream) : (current(polled.data) ?? current(fromStream));
  // Jobs that did not change keep their object from the last update, so their rows (memoised) are not drawn again.
  const prevSnapshot = useRef<AdminQueueSnapshot | undefined>(undefined);
  const snapshot = useMemo(() => (prevSnapshot.current = shareStructure(prevSnapshot.current, latestSnapshot)), [latestSnapshot]);
  const drift = useDrift(snapshot?.generated_at);

  const [filter, setFilter] = useState<QueueFilter>(DEFAULT_FILTER);
  const [selected, setSelected] = useState<Set<string>>(new Set());
  const [busy, setBusy] = useState<Set<string>>(new Set());
  const [confirm, setConfirm] = useState<{ ids: string[]; running: number } | null>(null);
  // "Cancel all waiting for this model / this person": the server waits out an Undo window first (UI-F09).
  const [pendingCancels, setPendingCancels] = useState<PendingCancel[]>([]);
  // The server's clock, ticking here between snapshots, for the Undo countdown.
  const serverNow = (snapshot?.generated_at ?? Date.now() / 1000) + drift;
  useEffect(() => {
    if (pendingCancels.length === 0) return;
    const done = pendingCancels.filter((p) => p.at + 2 < serverNow);
    if (done.length) setPendingCancels((cur) => cur.filter((p) => !done.includes(p)));
  }, [pendingCancels, serverNow]);
  const cancelWaiting = async (filter: { model?: string; account?: string }, what: string): Promise<void> => {
    try {
      const r = await api.adminQueue.cancelWaiting(filter);
      setPendingCancels((cur) => [...cur, { batch: r.batch, ids: r.ids, at: r.cancel_at, what }]);
      refresh();
    } catch (e) {
      toast.error('Nothing was cancelled', said(e, 'Try again.'));
    }
  };
  const undoCancelWaiting = async (pending: PendingCancel): Promise<void> => {
    try {
      await api.adminQueue.undoCancelWaiting(pending.batch);
      toast.ok('Undone', `${pending.ids.length === 1 ? 'The job stays' : `The ${pending.ids.length} jobs stay`} in line.`);
    } catch (e) {
      toast.error('Too late to undo', said(e, 'They were already cancelled.'));
    } finally {
      setPendingCancels((cur) => cur.filter((p) => p.batch !== pending.batch));
      refresh();
    }
  };

  const shown = useMemo(() => (snapshot ? lanes(snapshot, filter) : []), [snapshot, filter]);
  const shownIds = useMemo(() => shown.flatMap((lane) => [...lane.running, ...lane.waiting].map((job) => job.id)), [shown]);

  // Gone jobs leave the selection, and so do jobs the filter or search now hides.
  useEffect(() => {
    if (snapshot) setSelected((current) => keepShown(prune(current, snapshot), shownIds));
  }, [snapshot, shownIds]);
  const waitingIds = useMemo(() => shown.flatMap((lane) => lane.waiting.map((job) => job.id)), [shown]);
  const kinds = useMemo(() => (snapshot ? kindCounts(snapshot) : []), [snapshot]);
  const byId = useMemo(() => new Map((snapshot?.jobs ?? []).map((job) => [job.id, job])), [snapshot]);

  const refresh = (): void => invalidateQueries('admin-queue');
  const mark = (ids: readonly string[], on: boolean): void =>
    setBusy((current) => {
      const next = new Set(current);
      for (const id of ids) {
        if (on) next.add(id);
        else next.delete(id);
      }
      return next;
    });

  const run = async (ids: string[], fn: () => Promise<unknown>, failed: string): Promise<void> => {
    mark(ids, true);
    try {
      await fn();
      refresh();
    } catch (e) {
      toast.error(failed, said(e, 'Try again.'));
    } finally {
      mark(ids, false);
    }
  };

  const moveTop = (job: AdminQueueJob) => run([job.id], async () => {
    const r = await api.adminQueue.top(job.id);
    toast.ok('Moved to the front', `${jobTitle(job)} is now #${r.position || 1} for ${job.model}.`);
  }, 'Could not move the job');
  const setClass = (job: AdminQueueJob, cls: PriorityClass) => run([job.id], async () => {
    const r = await api.adminQueue.priority(job.id, cls);
    toast.ok(`Priority: ${CLASS_INFO[cls].label}`, r.position ? `Now #${r.position} in line.` : 'It is starting now.');
  }, 'Could not change the priority');
  const cancelIds = async (ids: string[]): Promise<void> => {
    await run(ids, async () => {
      // The server takes at most ADMIN_QUEUE_BULK_MAX ids per call: send a big selection in parts.
      const r: AdminQueueCancelResult = ids.length === 1
        ? await api.adminQueue.cancel(ids[0] as string)
        : { results: await cancelInParts(ids, ADMIN_QUEUE_BULK_MAX, (part) => api.adminQueue.cancelMany(part), (e) => said(e, 'the request failed')) };
      const summary = cancelSummary(r.results);
      const why = r.results.find((x) => !x.ok)?.error ?? undefined;
      if (summary.ok) toast.ok(summary.title);
      else toast.error(summary.title, why);
      setSelected((current) => {
        // What could not be cancelled stays selected, so "Cancel" can be tried again on just those.
        const next = new Set(current);
        for (const x of r.results) if (x.ok) next.delete(x.id);
        return next;
      });
    }, ids.length === 1 ? 'Could not cancel the job' : 'Could not cancel the jobs');
  };
  const askCancel = (ids: string[]): void => {
    const running = ids.filter((id) => byId.get(id)?.state === 'running').length;
    // Always ask: these are other people's jobs, and a cancelled job cannot be put back in line.
    setConfirm({ ids, running });
  };
  // Rows get one stable set of actions that always calls the latest handlers here.
  const latest = useRef({ toggle: (_id: string) => {}, moveTop: (_job: AdminQueueJob) => {}, setClass: (_job: AdminQueueJob, _cls: PriorityClass) => {}, askCancel: (_ids: string[]) => {} });
  const rowActions = useMemo<RowActions>(() => ({
    toggle: (id) => latest.current.toggle(id),
    top: (job) => latest.current.moveTop(job),
    setClass: (job, cls) => latest.current.setClass(job, cls),
    cancel: (job) => latest.current.askCancel([job.id]),
  }), []);
  const toggle = (id: string): void =>
    setSelected((current) => {
      const next = new Set(current);
      if (next.has(id)) next.delete(id);
      else next.add(id);
      return next;
    });
  latest.current = { toggle, moveTop, setClass, askCancel };

  const totals = snapshot?.totals ?? { queued: 0, loading: 0, running: 0 };
  const waiting = waitingAccounts(snapshot);
  const oldest = snapshot?.jobs.filter((job) => job.state !== 'running').reduce((max, job) => Math.max(max, job.age_s), 0) ?? 0;
  const selectedIds = [...selected];
  const allShown = shownIds.length > 0 && shownIds.every((id) => selected.has(id));

  return (
    <Page
      title="Job queue"
      icon={<IconQueue size={22} />}
      eyebrow="Run"
      width="wide"
      className="aq-page"
      description={owner.view === 'all'
        ? 'Every image, 3D, sound, music, video, voice and avatar job on this server, from every user. Cancel jobs, move one to the front, or change its priority.'
        : 'Your image, 3D, sound, music, video, voice and avatar jobs on this server. Switch to Everyone to see every user\'s. Cancel jobs, move one to the front, or change its priority.'}
      actions={
        <div className="mp-row">
          <OwnerToggle value={owner.view} canSeeAll={owner.canSeeAll} onChange={owner.setView} />
          <Tooltip content={streaming ? 'Updates arrive the moment jobs change' : 'The live feed is not connected; refreshing every few seconds'}>
            <Badge tone={streaming ? 'ok' : 'warn'} dot pulse={streaming} icon={streaming ? <Radio size={12} /> : <RefreshCw size={12} />}>
              {streaming ? 'Live' : 'Polling'}
            </Badge>
          </Tooltip>
          <Button size="sm" variant="ghost" icon={<RefreshCw size={14} />} onClick={refresh}>
            Refresh
          </Button>
        </div>
      }
    >
      <div className="aq-stats" data-testid="queue-stats">
        <StatTile icon={Play} tone="ok" label="Running" value={totals.running} sub="on a GPU now" />
        <StatTile icon={Loader2} tone="info" label="Loading" value={totals.loading} sub="model warming up" />
        <StatTile icon={Hourglass} tone={totals.queued ? 'gold' : 'neutral'} label="Waiting" value={totals.queued} sub={totals.queued ? `longest ${shortAge(oldest + drift)}` : 'nobody is waiting'} />
        <StatTile icon={Cpu} tone="orchid" label="Models busy" value={snapshot?.models.length ?? 0} sub="with jobs open" />
      </div>

      {waiting.length > 0 && (
        <section className="aq-who" aria-label="Who is waiting" data-testid="queue-who">
          <span className="aq-who__title"><Users size={14} aria-hidden /> Who is waiting <small>in serving order, language-model requests included</small></span>
          <ul>
            {waiting.map((row) => (
              <li key={row.account ?? 'none'} data-testid={`queue-who-${row.label}`}>
                {row.account ? <Avatar name={row.label} size={20} /> : <Server size={14} aria-hidden />}
                <strong>{row.label}</strong>
                {row.account && <Badge size="sm" tone={row.rank === 0 ? 'gold' : 'neutral'}>{rankText(row.rank)}</Badge>}
                <span>{row.waiting} waiting{row.running ? ` · ${row.running} running` : ''}</span>
                {row.account && row.waiting > 0 && owner.view === 'all' && (
                  <Tooltip content={`Cancel every generator job of ${row.label} still waiting (language-model requests are not touched). You get a few seconds to undo.`}>
                    <span>
                      <IconButton label={`Cancel everything ${row.label} has waiting`} size="sm" variant="ghost" onClick={() => void cancelWaiting({ account: row.account as string }, `from ${row.label}`)} data-testid={`queue-who-cancel-${row.label}`}>
                        <Ban size={14} />
                      </IconButton>
                    </span>
                  </Tooltip>
                )}
              </li>
            ))}
          </ul>
        </section>
      )}

      <div className="aq-toolbar">
        <Segmented<StateFilter>
          size="sm"
          aria-label="Which jobs"
          value={filter.state}
          onChange={(state) => setFilter((f) => ({ ...f, state }))}
          options={[
            { value: 'all', label: 'All', icon: <ListChecks size={14} /> },
            { value: 'waiting', label: 'Waiting', icon: <Hourglass size={14} /> },
            { value: 'running', label: 'Running', icon: <Play size={14} /> },
          ]}
        />
        <div className="aq-kinds" role="group" aria-label="Filter by kind">
          {kinds.map(({ kind, count }) => {
            const on = filter.kinds.includes(kind);
            return (
              <button
                key={kind}
                type="button"
                className={`aq-kind${on ? ' is-on' : ''}`}
                aria-pressed={on}
                title={on ? `Show every kind again` : `Show only ${kindMeta[kindOf(kind)].label.toLowerCase()} jobs`}
                onClick={() => setFilter((f) => ({ ...f, kinds: on ? f.kinds.filter((k) => k !== kind) : [...f.kinds, kind] }))}
              >
                <KindBadge kind={kindOf(kind)} size={20} />
                <span>{kindMeta[kindOf(kind)].label}</span>
                <small>{count}</small>
              </button>
            );
          })}
        </div>
        <div className="aq-search">
          <Input size="sm" prefix={<Search size={14} />} placeholder="Find a job, owner or model" value={filter.text} onChange={(e) => setFilter((f) => ({ ...f, text: e.target.value }))} aria-label="Find a job" />
        </div>
        <Tooltip content="Thumbnails, exports and bakes the server makes on its own">
          <span>
            <Switch checked={filter.helpers} onChange={(helpers) => setFilter((f) => ({ ...f, helpers }))} label="Helper jobs" />
          </span>
        </Tooltip>
      </div>

      <AnimatePresence>
        {pendingCancels.map((pending) => {
          const left = undoLeft(pending, serverNow);
          return (
            <motion.div key={pending.batch} className="aq-undo" role="status" initial={{ opacity: 0, y: -6 }} animate={{ opacity: 1, y: 0 }} exit={{ opacity: 0, y: -6 }} data-testid="queue-undo">
              <Ban size={15} aria-hidden />
              <span className="mp-grow">{pendingCancelText(pending, left)}.</span>
              {left > 0 && <Button size="sm" variant="primary" icon={<Undo2 size={14} />} onClick={() => void undoCancelWaiting(pending)} data-testid="queue-undo-button">Undo</Button>}
            </motion.div>
          );
        })}
      </AnimatePresence>

      <AnimatePresence>
        {(selected.size > 0 || shownIds.length > 1) && (
          <motion.div className={`aq-bulk${selected.size ? ' is-active' : ''}`} initial={{ opacity: 0, y: -6 }} animate={{ opacity: 1, y: 0 }} exit={{ opacity: 0, y: -6 }} data-testid="queue-bulk">
            <Checkbox checked={allShown} onChange={() => setSelected((s) => toggleAll(s, shownIds))} label={selected.size ? `${selected.size} selected` : 'Select everything shown'} />
            <Button size="sm" variant="ghost" icon={<Hourglass size={14} />} disabled={!waitingIds.length} onClick={() => setSelected(new Set(waitingIds))}>
              Select all waiting
            </Button>
            <span className="mp-grow" />
            {selected.size > 0 && (
              <>
                <Button size="sm" variant="ghost" icon={<X size={14} />} onClick={() => setSelected(new Set())}>
                  Clear
                </Button>
                <Button size="sm" variant="danger" icon={<Ban size={14} />} onClick={() => askCancel(selectedIds)} data-testid="queue-cancel-selected">
                  Cancel {selected.size === 1 ? 'job' : `${selected.size} jobs`}
                </Button>
              </>
            )}
          </motion.div>
        )}
      </AnimatePresence>

      {!snapshot ? (
        <div className="aq-loading">
          <Loader2 className="aq-spin" size={20} /> Loading the queue…
        </div>
      ) : shown.length === 0 ? (
        <EmptyState
          illustration={<EmptyScene name={snapshot.jobs.length ? 'no-results' : 'queue-empty'} />}
          artWidth={260}
          title={snapshot.jobs.length ? 'No job matches the filter' : 'The queue is empty'}
          description={snapshot.jobs.length ? 'Clear the filter to see every job.' : 'Jobs from the Studio, the API and agents show up here the moment they are submitted.'}
          action={snapshot.jobs.length ? <Button size="sm" icon={<X size={14} />} onClick={() => setFilter(DEFAULT_FILTER)}>Clear the filter</Button> : undefined}
        />
      ) : (
        <div className="aq-lanes">
          {shown.map((lane) => (
            <Lane key={lane.model} lane={lane} drift={drift} generatedAt={snapshot.generated_at} selected={selected} busy={busy} actions={rowActions} onSelectLane={(ids) => setSelected((s) => toggleAll(s, ids))} onCancelWaiting={owner.view === 'all' ? () => void cancelWaiting({ model: lane.model }, `for ${lane.model}`) : undefined} />
          ))}
        </div>
      )}

      <ConfirmDialog
        open={!!confirm}
        onClose={() => setConfirm(null)}
        danger
        title={confirm && confirm.ids.length > 1 ? `Cancel ${confirm.ids.length} jobs?` : 'Cancel this job?'}
        description={
          confirm?.running
            ? `${confirm.running === 1 ? 'One of them is' : `${confirm.running} of them are`} running: the work done so far is lost. The owners see their jobs as cancelled.`
            : 'They leave the queue at once. The owners see their jobs as cancelled.'
        }
        confirmLabel={confirm && confirm.ids.length > 1 ? `Cancel ${confirm.ids.length} jobs` : 'Cancel the job'}
        onConfirm={async () => {
          const ids = confirm?.ids ?? [];
          setConfirm(null);
          await cancelIds(ids);
        }}
      />
    </Page>
  );
}

/** What a row can do; one stable object for the whole page, so it never makes a memoised row draw again. */
export interface RowActions {
  toggle: (id: string) => void;
  top: (job: AdminQueueJob) => void;
  setClass: (job: AdminQueueJob, cls: PriorityClass) => void;
  cancel: (job: AdminQueueJob) => void;
}

interface LaneProps {
  lane: ModelLane;
  drift: number;
  generatedAt: number;
  selected: ReadonlySet<string>;
  busy: ReadonlySet<string>;
  actions: RowActions;
  onSelectLane: (ids: string[]) => void;
  /** "Cancel all waiting for this model" (everyone's view only: the server cancels every user's). */
  onCancelWaiting?: () => void;
}

function Lane({ lane, drift, generatedAt, selected, busy, actions, onSelectLane, onCancelWaiting }: LaneProps) {
  const kind = kindOf(lane.kind);
  const capacity = lane.stats?.capacity ?? 0;
  const ids = [...lane.running, ...lane.waiting].map((job) => job.id);
  return (
    <section className="aq-lane" style={{ ['--aq-kind' as string]: kindMeta[kind].color }} data-testid={`queue-lane-${lane.model}`}>
      <header className="aq-lane__head">
        <KindIcon kind={kind} size="lg" />
        <div className="aq-lane__titles">
          <h2 className="mp-truncate" title={lane.model}>{lane.model}</h2>
          <span className="aq-lane__sub">
            {lane.running.length} running · {lane.waiting.length} waiting
            {lane.stats && lane.stats.oldest_wait_s > 0 && lane.waiting.length > 0 ? ` · oldest ${shortAge(lane.stats.oldest_wait_s + drift)}` : ''}
          </span>
        </div>
        {capacity > 0 && (
          <Tooltip content={`${capacity - (lane.stats?.free_slots ?? 0)} of ${capacity} slots in use on the loaded copies of this model`}>
            <span className="aq-slots" aria-label={`${capacity - (lane.stats?.free_slots ?? 0)} of ${capacity} slots busy`}>
              {Array.from({ length: Math.min(capacity, 12) }, (_, i) => (
                <i key={i} className={i < capacity - (lane.stats?.free_slots ?? 0) ? 'is-busy' : ''} />
              ))}
            </span>
          </Tooltip>
        )}
        <IconButton label="Select every job of this model" size="sm" onClick={() => onSelectLane(ids)}>
          <ListChecks size={15} />
        </IconButton>
        {onCancelWaiting && lane.waiting.some((job) => job.state === 'queued' && !job.cancel_at) && (
          <IconButton label={`Cancel every job waiting for ${lane.model} (you get a few seconds to undo)`} size="sm" variant="ghost" className="aq-job__cancel" onClick={onCancelWaiting} data-testid={`queue-lane-cancel-${lane.model}`}>
            <Ban size={15} />
          </IconButton>
        )}
      </header>
      <ol className="aq-jobs">
        <AnimatePresence initial={false}>
          {[...lane.running, ...lane.waiting].map((job) => (
            <JobRow key={job.id} job={job} generatedAt={generatedAt} checked={selected.has(job.id)} busy={busy.has(job.id)} actions={actions} />
          ))}
        </AnimatePresence>
      </ol>
    </section>
  );
}

interface RowProps {
  job: AdminQueueJob;
  /** When the snapshot was made: the age ticks from there (in its own component). */
  generatedAt: number;
  checked: boolean;
  busy: boolean;
  actions: RowActions;
}

export const JobRow = memo(function JobRow({ job, generatedAt, checked, busy, actions }: RowProps) {
  const onToggle = () => actions.toggle(job.id);
  const onTop = () => actions.top(job);
  const onClass = (cls: PriorityClass) => actions.setClass(job, cls);
  const onCancel = () => actions.cancel(job);
  const running = job.state === 'running';
  const ClassIcon = CLASS_ICON[job.class];
  const owner = ownerText(job);
  return (
    <motion.li layout className={`aq-job is-${job.state}${checked ? ' is-checked' : ''}${job.cancelling ? ' is-cancelling' : ''}`} initial={{ opacity: 0, x: -8 }} animate={{ opacity: 1, x: 0 }} exit={{ opacity: 0, x: 12 }} data-testid={`queue-job-${job.id}`}>
      <Checkbox checked={checked} onChange={onToggle} aria-label={`Select ${jobTitle(job)}`} />
      <span className="aq-job__place" title={running ? 'Running now' : job.position ? `Number ${job.position} in line for ${job.model}` : 'Getting ready'}>
        {running ? <Play size={14} /> : job.state === 'loading' ? <Loader2 size={14} className="aq-spin" /> : job.position ? `#${job.position}` : <Hourglass size={14} />}
      </span>
      <div className="aq-job__main">
        <div className="aq-job__title">
          {job.incognito && <EyeOff size={14} aria-hidden />}
          <strong className="mp-truncate" title={job.incognito ? 'Incognito: its content stays private, even here' : (job.label ?? undefined)}>{jobTitle(job)}</strong>
          {job.hidden && <Badge size="sm" outline>helper</Badge>}
        </div>
        <div className="aq-job__meta">
          <span title={job.owner.kind === 'key' ? 'API key' : job.owner.kind === 'user' ? 'Signed-in user' : 'Started by the server'}>
            {job.owner.kind === 'system' ? <Server size={13} /> : <Avatar name={owner} size={18} />}
            {job.owner.kind === 'key' ? <KeyRound size={12} aria-hidden /> : job.owner.kind === 'user' ? <User size={12} aria-hidden /> : null}
            {owner}
          </span>
          {accountText(job) && (
            <span title="The person this key belongs to: their priority applies" data-testid="queue-job-account">
              <User size={12} aria-hidden /> {accountText(job)}
            </span>
          )}
          {job.owner.account && job.state !== 'running' && <Badge size="sm" tone={job.owner.account.rank === 0 ? 'gold' : 'neutral'}>{rankText(job.owner.account.rank)}</Badge>}
          <span className="mp-mono">{job.op}</span>
          <span title="Time since it was submitted"><Timer size={13} /> <Age seconds={job.age_s} since={generatedAt} /></span>
          {job.gpu !== null && <Badge size="sm" outline icon={<Cpu size={11} />}>GPU {job.gpu}</Badge>}
        </div>
        {running ? (
          <div className="aq-job__progress">
            <Meter value={job.progress} label={`${Math.round(job.progress * 100)}% done`} />
            <span>{Math.round(job.progress * 100)}%{job.message ? ` · ${job.message}` : ''}</span>
          </div>
        ) : (
          (job.waiting_reason || job.message) && <div className="aq-job__why">{job.state === 'loading' ? job.message : (job.waiting_reason ?? job.message)}</div>
        )}
      </div>
      <Tooltip content={CLASS_INFO[job.class].hint}>
        <Badge size="sm" tone={CLASS_TONE[job.class]} icon={<ClassIcon size={11} />}>{CLASS_INFO[job.class].label}</Badge>
      </Tooltip>
      {job.cancelling ? <JobStateTag size="sm" state="cancelled">Cancelling</JobStateTag> : job.cancel_at ? <JobStateTag size="sm" state="cancelled">Cancel pending</JobStateTag> : <JobStateTag size="sm" state={job.state} />}
      <div className="aq-job__actions">
        {job.movable && (
          <>
            <IconButton label="Move to the front of the line" size="sm" disabled={busy || job.position === 1} onClick={onTop}>
              <ArrowUpToLine size={15} />
            </IconButton>
            <Menu
              label="Priority"
              trigger={
                <IconButton label="Change priority" size="sm" disabled={busy}>
                  <Gauge size={15} />
                </IconButton>
              }
              items={[
                { heading: 'Priority class' },
                ...(['interactive', 'standard', 'batch'] as const).map((cls) => {
                  const Icon = CLASS_ICON[cls];
                  return { id: cls, label: CLASS_INFO[cls].label, hint: CLASS_INFO[cls].hint, icon: <Icon size={14} />, disabled: cls === job.class, onSelect: () => onClass(cls) };
                }),
              ]}
            />
          </>
        )}
        <IconButton label={running ? 'Stop and cancel this job' : 'Cancel this job'} size="sm" variant="ghost" className="aq-job__cancel" disabled={busy || job.cancelling} onClick={onCancel}>
          {busy ? <Loader2 size={15} className="aq-spin" /> : <XCircle size={15} />}
        </IconButton>
      </div>
    </motion.li>
  );
});
