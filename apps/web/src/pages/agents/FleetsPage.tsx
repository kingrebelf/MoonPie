import { memo, useEffect, useMemo, useRef, useState } from 'react';
import { Link, useNavigate, useParams, useSearchParams } from 'react-router';
import clsx from 'clsx';
import { motion } from 'motion/react';
import { CircleStop, Columns3, Download, FileClock, FileText, Gauge, LayoutGrid, List, ListFilter, MoreHorizontal, Plus, RotateCcw, Timer, Trash2, Wrench } from 'lucide-react';
import {
  AnimatedNumber, Badge, Button, Callout, ConfirmDialog, Dialog, EmptyFleet, EmptySearch, EmptyState, IconAgent, IconButton, IconFleet, IconProject, IconTokens, Menu, NightSky,
  Segmented, Skeleton, StatusPill, formatDuration, formatRelativeTime, formatTokPerSec, formatTokens, useToast,
} from '@moonpie/ui';
import { TimeSeries } from '@moonpie/ui/charts';
import { Markdown } from '@moonpie/ui/markdown';
import { ApiError, api, invalidateQueries, isAbortError, setQueryData, useQuery } from '../../api';
import type { Fleet, FleetTaskState } from '../../api';
import { useAuth } from '../../app/auth';
import { Page } from '../../components/Page';
import { saveBlob } from './FileViewer';
import { projectPath } from './lib/reduce';
import { Board, Rocket, TASK_STATE, type BoardView } from './FleetBoard';
import { StartBatchDialog } from './StartBatchDialog';
import { AgentsGate, AgentsTabs, PERMISSION_META, SandboxNotice, clock, modelLabel, ownerLabel, useAgentsInfo, useFleets, useLlmModels, useNarrow, useNow, useProjects } from './shared';
import './agents.css';

export default function FleetsPage() {
  return <AgentsGate><FleetsView /></AgentsGate>;
}

/** Order of the segments in the progress bar and its legend. */
const SEGMENTS: FleetTaskState[] = ['done', 'running', 'awaiting_permission', 'queued', 'failed', 'interrupted', 'cancelled'];
type Counts = Record<FleetTaskState, number>;
/** `Fleet.counts` names the finished tasks `finished`; the task state is `done`. */
const countsOf = (f: Fleet): Counts => ({
  done: f.counts.finished, running: f.counts.running, awaiting_permission: f.counts.awaiting_permission, queued: f.counts.queued, failed: f.counts.failed,
  interrupted: f.counts.interrupted, cancelled: f.counts.cancelled,
});
const settled = (c: Counts): number => c.done + c.failed + c.cancelled + c.interrupted;
const retryable = (c: Counts): number => c.failed + c.cancelled + c.interrupted;
const FLEET_LABEL = { running: 'Running', done: 'Finished', cancelled: 'Cancelled' } as const;

type Filter = 'all' | FleetTaskState;

function readView(): BoardView {
  try {
    const v = localStorage.getItem('moonpie.fleet.view');
    return v === 'grid' || v === 'list' || v === 'board' ? v : 'board';
  } catch {
    return 'board';
  }
}

/** One fleet, kept fresh by its event stream while it runs (the whole `Fleet`, a few times a second), by polling otherwise. */
function useLiveFleet(id: string): { fleet: Fleet | undefined; error: Error | null; loading: boolean; updatedAt: number } {
  const [fallback, setFallback] = useState(false);
  const q = useQuery(['agents:fleet', id], (signal) => api.fleets.get(id, { signal }), { enabled: !!id, refreshMs: fallback ? 2000 : 15_000 });
  const fleet = q.data?.id === id ? q.data : undefined;
  const running = fleet?.state === 'running';
  useEffect(() => {
    if (!id || !running) return;
    const controller = new AbortController();
    setFallback(false);
    void (async () => {
      try {
        for await (const next of api.fleets.events(id, { signal: controller.signal })) setQueryData(['agents:fleet', id], next);
        if (controller.signal.aborted) return;
        // The stream ends when the fleet does; read the final state once more and refresh the list.
        invalidateQueries('agents:fleets');
        void q.refetch();
      } catch (e) {
        if (controller.signal.aborted || isAbortError(e)) return;
        setFallback(true);
      }
    })();
    return () => controller.abort();
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [id, running]);
  return { fleet, error: q.error, loading: q.loading, updatedAt: q.updatedAt };
}

function FleetsView() {
  const { fleetId } = useParams();
  const navigate = useNavigate();
  const toast = useToast();
  const { user } = useAuth();
  const [params, setParams] = useSearchParams();
  const fleets = useFleets(5000);
  const projects = useProjects();
  const info = useAgentsInfo();
  const { models } = useLlmModels();
  const phone = useNarrow(760);

  const ordered = useMemo(() => [...(fleets.data ?? [])].sort((a, b) => Number(b.state === 'running') - Number(a.state === 'running') || b.created_at - a.created_at), [fleets.data]);
  const id = fleetId ?? ordered[0]?.id ?? '';
  const live = useLiveFleet(id);
  const fleet = live.fleet;

  const [view, setViewState] = useState<BoardView>(readView);
  const setView = (v: BoardView): void => {
    setViewState(v);
    try {
      localStorage.setItem('moonpie.fleet.view', v);
    } catch {
      /* private mode */
    }
  };
  const [filter, setFilter] = useState<Filter>('all');
  useEffect(() => setFilter('all'), [id]);

  const newParam = params.get('new');
  const [starting, setStarting] = useState(newParam != null);
  const [confirm, setConfirm] = useState<'cancel' | 'delete' | null>(null);
  const [results, setResults] = useState(false);
  const closeStart = (): void => {
    setStarting(false);
    if (newParam != null) {
      const next = new URLSearchParams(params);
      next.delete('new');
      setParams(next, { replace: true });
    }
  };

  // Output rate between updates, per task and for the fleet, for the charts. Derived from the counters the server
  // sends while this page watches; nothing is invented, so a fleet opened late starts with an empty graph.
  const rates = useRef({ fleet: '', last: new Map<string, { out: number; at: number }>(), series: new Map<string, number[]>(), times: [] as number[], total: [] as number[], lastTotal: null as { out: number; at: number } | null, tick: 0 });
  const tick = useMemo(() => {
    const st = rates.current;
    if (!fleet) return st.tick;
    if (st.fleet !== fleet.id) {
      st.fleet = fleet.id;
      st.last.clear();
      st.series.clear();
      st.times = [];
      st.total = [];
      st.lastTotal = null;
    }
    const now = Date.now();
    for (const t of fleet.tasks) {
      const out = t.usage.completion_tokens;
      const prev = st.last.get(t.id);
      if (t.state === 'running' && prev && now - prev.at >= 400) {
        const list = st.series.get(t.id) ?? [];
        list.push(Math.max(0, ((out - prev.out) * 1000) / (now - prev.at)));
        if (list.length > 40) list.shift();
        st.series.set(t.id, list);
        st.last.set(t.id, { out, at: now });
      } else if (!prev || t.state !== 'running') st.last.set(t.id, { out, at: now });
    }
    const total = fleet.totals.completion_tokens;
    if (fleet.state === 'running') {
      if (st.lastTotal && now - st.lastTotal.at >= 900) {
        st.times.push(now);
        st.total.push(Math.max(0, ((total - st.lastTotal.out) * 1000) / (now - st.lastTotal.at)));
        if (st.times.length > 400) {
          st.times.shift();
          st.total.shift();
        }
        st.lastTotal = { out: total, at: now };
      } else if (!st.lastTotal) st.lastTotal = { out: total, at: now };
    }
    return ++st.tick;
  }, [fleet]);

  const counts = fleet ? countsOf(fleet) : null;
  const tasks = useMemo(() => (fleet ? (filter === 'all' ? fleet.tasks : fleet.tasks.filter((t) => t.state === filter)) : []), [fleet, filter]);

  const noFleets = !fleets.loading && !fleets.error && ordered.length === 0;
  const missing = live.error instanceof ApiError && live.error.status === 404;
  const startButton = <Button variant="primary" icon={<Plus size={16} />} onClick={() => setStarting(true)}>Start a fleet</Button>;
  const mine = !!fleet && !!user && (fleet.owner === `user:${user.id}`);

  const act = async (what: 'cancel' | 'retry' | 'delete'): Promise<void> => {
    if (!fleet) return;
    try {
      if (what === 'delete') {
        await api.fleets.remove(fleet.id);
        toast.ok('Fleet deleted', fleet.name);
        invalidateQueries('agents:fleets');
        navigate('/agents/fleets');
        return;
      }
      const next = what === 'cancel' ? await api.fleets.cancel(fleet.id) : await api.fleets.retry(fleet.id);
      setQueryData(['agents:fleet', fleet.id], next);
      invalidateQueries('agents:fleets');
      toast.ok(what === 'cancel' ? 'Fleet cancelled' : 'Retrying the stopped tasks', fleet.name);
    } catch (e) {
      toast.error(what === 'cancel' ? 'Could not cancel the fleet' : what === 'retry' ? 'Could not retry' : 'Could not delete the fleet', e instanceof Error ? e.message : undefined);
    }
  };
  const download = async (): Promise<void> => {
    if (!fleet) return;
    try {
      saveBlob(await api.fleets.resultsJsonl(fleet.id), `${fleet.id}-results.jsonl`);
    } catch (e) {
      toast.error('Could not download the results', e instanceof Error ? e.message : undefined);
    }
  };

  return (
    <Page
      width="wide"
      className="ag-fleetpage"
      title="Fleet board"
      icon={<IconFleet size={22} />}
      description="Many agents at once. Each prompt becomes a task with its own session; the board shows where every one of them is."
      actions={noFleets ? undefined : startButton}
      toolbar={<div className="ag-toolbar"><AgentsTabs value="fleets" /></div>}
    >
      <SandboxNotice info={info.data} />
      {fleets.error && !fleets.data && (
        <Callout tone="danger" title="Could not load the fleets" action={<Button size="sm" onClick={() => void fleets.refetch()}>Retry</Button>}>{fleets.error.message}</Callout>
      )}
      {noFleets && !fleetId && (
        <EmptyState
          illustration={<EmptyFleet />}
          artWidth={320}
          title="The launch pad is clear"
          description="Write a list of prompts and send a whole fleet of agents at a project, or give each one a fresh project. They queue for agent slots and report back here."
          action={startButton}
        />
      )}
      {fleets.loading && <div className="ag-switch">{[0, 1].map((i) => <Skeleton key={i} style={{ height: 84, width: 300, borderRadius: 16 }} />)}</div>}

      {ordered.length > 0 && (
        <nav className="ag-switch" aria-label="Fleets">
          {ordered.map((f, i) => (
            <motion.div key={f.id} initial={{ opacity: 0, y: 10 }} animate={{ opacity: 1, y: 0 }} transition={{ delay: Math.min(i, 6) * 0.05, duration: 0.3 }}>
              <FleetChip fleet={f} selected={f.id === id} project={f.project_id ? projects.data?.find((p) => p.id === f.project_id)?.name ?? 'one project' : 'a project per task'} />
            </motion.div>
          ))}
        </nav>
      )}

      {id && missing && (
        <EmptyState compact illustration={<EmptySearch />} artWidth={200} title="No such fleet" description="It may have been deleted, or it belongs to someone else." action={<Button onClick={() => navigate('/agents/fleets')}>Show the latest fleet</Button>} />
      )}
      {id && !fleet && !missing && !live.error && (
        <>
          <Skeleton style={{ height: 250, borderRadius: 22 }} />
          <div className="ag-agrid">{[0, 1, 2].map((i) => <Skeleton key={i} style={{ height: 150, borderRadius: 16 }} />)}</div>
        </>
      )}
      {id && !fleet && live.error && !missing && <Callout tone="danger" title="Could not load this fleet">{live.error.message}</Callout>}

      {fleet && counts && (
        <>
          <FleetHero
            fleet={fleet}
            counts={counts}
            model={modelLabel(models, fleet.model)}
            project={fleet.project_id ? projects.data?.find((p) => p.id === fleet.project_id)?.name ?? null : null}
            owner={mine ? null : ownerLabel(fleet.owner, user?.id)}
            rates={rates.current}
            tick={tick}
            onCancel={() => setConfirm('cancel')}
            onRetry={() => void act('retry')}
            onResults={() => setResults(true)}
            onDownload={() => void download()}
            onDelete={() => setConfirm('delete')}
          />
          {counts.awaiting_permission > 0 && (
            <Callout tone="warn" title={`${counts.awaiting_permission} ${counts.awaiting_permission === 1 ? 'task is' : 'tasks are'} waiting for your approval`}>
              A task that needs approval holds one of the fleet's {fleet.concurrency} slots until you answer. Open its session to allow or deny the request.
            </Callout>
          )}
          <div className="ag-boardbar">
            <div className="ag-filters" role="group" aria-label="Filter tasks by state">
              <button type="button" className={clsx('ag-filter', filter === 'all' && 'is-on')} aria-pressed={filter === 'all'} onClick={() => setFilter('all')}>
                All <b className="mp-num">{fleet.tasks.length}</b>
              </button>
              {SEGMENTS.map((k) => {
                const n = counts[k];
                if (n === 0 && filter !== k) return null;
                return (
                  <button key={k} type="button" className={clsx('ag-filter', filter === k && 'is-on')} aria-pressed={filter === k} onClick={() => setFilter(filter === k ? 'all' : k)}>
                    <span className="ag-filter__icon" style={{ color: TASK_STATE[k].color }} aria-hidden>{TASK_STATE[k].icon}</span>
                    {k === 'awaiting_permission' ? 'Needs you' : TASK_STATE[k].label} <b className="mp-num">{n}</b>
                  </button>
                );
              })}
            </div>
            <Segmented<BoardView>
              size="sm"
              aria-label="Board layout"
              value={view}
              onChange={setView}
              options={[
                { value: 'board', label: phone ? '' : 'Board', icon: <Columns3 size={14} />, title: 'Columns by state' },
                { value: 'grid', label: phone ? '' : 'Grid', icon: <LayoutGrid size={14} />, title: 'Grid of cards' },
                { value: 'list', label: phone ? '' : 'List', icon: <List size={14} />, title: 'Compact list' },
              ]}
            />
          </div>
          {tasks.length === 0 ? (
            <EmptyState compact icon={ListFilter} tone="ice" title="No task in this state" description="Pick another filter to see the rest of the fleet." action={<Button onClick={() => setFilter('all')}>Show all tasks</Button>} />
          ) : (
            <Board tasks={tasks} view={view} sparks={rates.current.series} tick={tick} fleetId={fleet.id} />
          )}
        </>
      )}

      <StartBatchDialog open={starting} onClose={closeStart} projects={projects.data ?? []} initialProject={newParam} info={info.data} />
      {fleet && <ResultsDialog fleet={fleet} open={results} onClose={() => setResults(false)} onDownload={() => void download()} />}
      <ConfirmDialog
        open={confirm === 'cancel'}
        onClose={() => setConfirm(null)}
        danger
        confirmLabel="Cancel fleet"
        title={`Cancel ${fleet?.name ?? 'this fleet'}?`}
        description={fleet && counts ? `${fleet.tasks.length - settled(counts)} tasks that are queued or still working stop at once. Finished tasks keep their results, and you can retry the stopped ones later.` : undefined}
        onConfirm={() => act('cancel')}
      />
      <ConfirmDialog
        open={confirm === 'delete'}
        onClose={() => setConfirm(null)}
        danger
        confirmLabel="Delete fleet"
        title={`Delete ${fleet?.name ?? 'this fleet'}?`}
        description="The board and its results list are removed. The sessions and the files the agents wrote stay in their projects."
        onConfirm={() => act('delete')}
      />
    </Page>
  );
}

// ---------------------------------------------------------------- switcher

const FleetChip = memo(function FleetChip({ fleet: f, selected, project }: { fleet: Fleet; selected: boolean; project: string }) {
  const counts = countsOf(f);
  const n = f.tasks.length;
  return (
    <Link to={`/agents/fleets/${f.id}`} className={clsx('ag-fchip', selected && 'is-selected', `is-${f.state}`)} aria-current={selected ? 'true' : undefined}>
      <Rocket state={f.state === 'running' ? 'running' : f.state === 'done' ? 'done' : 'cancelled'} size={28} />
      <span className="ag-fchip__body">
        <span className="ag-fchip__top">
          <span className="ag-fchip__name mp-truncate">{f.name}</span>
          <StatusPill size="sm" status={f.state} label={FLEET_LABEL[f.state]} />
        </span>
        <SegBar counts={counts} thin />
        <span className="ag-fchip__meta mp-num">
          <span>{settled(counts)}/{n} tasks</span>
          <span className="mp-truncate">{project}</span>
          <span>{formatRelativeTime(f.created_at * 1000)}</span>
        </span>
      </span>
    </Link>
  );
});

/** The CSS of the bar predates the contract and calls the waiting state `waiting_permission`. */
const SEG_CLASS: Record<FleetTaskState, string> = { done: 'done', running: 'running', awaiting_permission: 'waiting_permission', queued: 'queued', failed: 'failed', interrupted: 'cancelled', cancelled: 'cancelled' };

function SegBar({ counts, thin }: { counts: Counts; thin?: boolean }) {
  const n = SEGMENTS.reduce((sum, k) => sum + counts[k], 0);
  return (
    <span className={clsx('ag-seg', thin && 'ag-seg--thin')} role="img" aria-label={SEGMENTS.filter((k) => counts[k] > 0).map((k) => `${counts[k]} ${TASK_STATE[k].label.toLowerCase()}`).join(', ') || 'no tasks'}>
      {SEGMENTS.map((k) => (
        <i key={k} className={clsx('ag-seg__part', `ag-seg__part--${SEG_CLASS[k]}`)} style={{ flexGrow: n ? counts[k] : 0 }} />
      ))}
    </span>
  );
}

// ---------------------------------------------------------------- hero

interface Rates {
  times: number[];
  total: number[];
}

interface HeroProps {
  fleet: Fleet;
  counts: Counts;
  model: string;
  /** Name of the shared project, or null (unknown, or one project per task). */
  project: string | null;
  owner: string | null;
  rates: Rates;
  tick: number;
  onCancel: () => void;
  onRetry: () => void;
  onResults: () => void;
  onDownload: () => void;
  onDelete: () => void;
}

function FleetHero({ fleet: f, counts, model, project, owner, rates, tick, onCancel, onRetry, onResults, onDownload, onDelete }: HeroProps) {
  const running = f.state === 'running';
  const n = f.tasks.length;
  const done = settled(counts);
  const again = retryable(counts);
  const rate = running ? rates.total[rates.total.length - 1] ?? null : null;
  const peak = rates.total.reduce((m, v) => (v > m ? v : m), 0);
  // eslint-disable-next-line react-hooks/exhaustive-deps
  const series = useMemo(() => [{ id: 'tps', label: 'Fleet output', color: 'var(--mp-violet)', data: rates.total }], [rates, tick]);
  const mode = PERMISSION_META[f.permission_mode];
  return (
    <motion.section className={clsx('ag-hero', `is-${f.state}`)} initial={{ opacity: 0, y: 14 }} animate={{ opacity: 1, y: 0 }} transition={{ duration: 0.4, ease: [0.22, 1, 0.36, 1] }} aria-label={`Fleet ${f.name}`}>
      <div className="ag-hero__sky" aria-hidden><NightSky local density={7} shootingStars={running} /></div>
      <div className="ag-hero__main">
        <div className="ag-hero__top">
          <div className="mp-grow ag-hero__titles">
            <div className="ag-hero__eyebrow" data-testid="agents-fleet-state" data-state={f.state}>
              <StatusPill status={f.state} label={running ? 'In flight' : FLEET_LABEL[f.state]} />
              <span className="mp-muted mp-num">launched {formatRelativeTime(f.created_at * 1000)}</span>
            </div>
            <h2 className="ag-hero__name mp-display">{f.name}</h2>
            <div className="ag-hero__meta">
              {f.project_id ? (
                <Link to={`/agents/projects/${f.project_id}`} className="ag-hero__link"><IconProject size={15} /> {project ?? 'Shared project'}</Link>
              ) : (
                <span><IconProject size={15} /> a fresh project per task</span>
              )}
              <Badge size="sm">{model}</Badge>
              <Badge size="sm" tone={mode.tone} outline icon={mode.icon} title={mode.text}>{mode.label}</Badge>
              <span className="mp-num"><IconAgent size={15} /> {f.concurrency} at once</span>
              {owner && <Badge size="sm">Owner: {owner}</Badge>}
            </div>
          </div>
          <div className="ag-hero__actions">
            {running && <Button variant="danger" size="sm" icon={<CircleStop size={15} />} onClick={onCancel}>Cancel fleet</Button>}
            {!running && again > 0 && <Button size="sm" variant="primary" icon={<RotateCcw size={14} />} onClick={onRetry}>Retry {again} stopped</Button>}
            <Button size="sm" icon={<FileText size={14} />} onClick={onResults}>Results</Button>
            <Menu
              label="Fleet actions"
              trigger={<IconButton size="sm" variant="outline" label="Fleet actions"><MoreHorizontal size={16} /></IconButton>}
              items={[
                { id: 'download', label: 'Download results (.jsonl)', icon: <Download size={15} />, onSelect: onDownload },
                ...(running && again > 0 ? [{ id: 'retry', label: `Retry ${again} stopped ${again === 1 ? 'task' : 'tasks'}`, icon: <RotateCcw size={15} />, onSelect: onRetry }] : []),
                { separator: true as const },
                { id: 'delete', label: 'Delete fleet', icon: <Trash2 size={15} />, danger: true, disabled: running, hint: running ? 'cancel it first' : undefined, onSelect: onDelete },
              ]}
            />
          </div>
        </div>

        <div className="ag-hero__progress">
          <div className="ag-hero__big mp-num">
            <AnimatedNumber value={done} className="ag-hero__done mp-display" />
            <span className="ag-hero__of">/ {n} tasks settled</span>
            <span className="mp-grow" />
            <span className="ag-hero__pct mp-num"><AnimatedNumber value={n ? (done / n) * 100 : 0} format={(v) => `${Math.round(v)}%`} /></span>
          </div>
          <SegBar counts={counts} />
          <ul className="ag-legend">
            {SEGMENTS.filter((k) => counts[k] > 0 || k === 'done' || k === 'running' || k === 'queued').map((k) => (
              <li key={k} className={clsx('ag-legend__item', counts[k] === 0 && 'is-zero')}>
                <span className="ag-legend__icon" style={{ color: TASK_STATE[k].color }} aria-hidden>{TASK_STATE[k].icon}</span>
                <AnimatedNumber value={counts[k]} className="mp-num ag-legend__n" /> {TASK_STATE[k].label.toLowerCase()}
              </li>
            ))}
          </ul>
        </div>

        <dl className="ag-hero__stats">
          <div className="ag-hstat">
            <dt><IconTokens size={15} /> Tokens</dt>
            <dd className="mp-num"><AnimatedNumber value={f.totals.total_tokens} format={formatTokens} /></dd>
            <dd className="ag-hstat__sub mp-num">↓ {formatTokens(f.totals.prompt_tokens)} ↑ {formatTokens(f.totals.completion_tokens)}</dd>
          </div>
          <div className="ag-hstat">
            <dt><Timer size={14} aria-hidden /> Elapsed</dt>
            <dd className="mp-num"><FleetClock fleet={f} /></dd>
            <dd className="ag-hstat__sub">{running ? 'and counting' : f.finished_at !== null ? `ended ${formatRelativeTime(f.finished_at * 1000)}` : '—'}</dd>
          </div>
          <div className="ag-hstat">
            <dt><Gauge size={14} aria-hidden /> Output</dt>
            <dd className="mp-num">{rate !== null ? <><AnimatedNumber value={rate} format={(v) => formatTokPerSec(v, false)} /><small> tok/s</small></> : '—'}</dd>
            <dd className="ag-hstat__sub mp-num">{rate !== null ? `peak ${formatTokPerSec(peak)}` : running ? 'measuring' : `${f.totals.requests} model requests`}</dd>
          </div>
          <div className="ag-hstat">
            <dt><Wrench size={14} aria-hidden /> Tool calls</dt>
            <dd className="mp-num"><AnimatedNumber value={f.totals.tool_calls} /></dd>
            <dd className="ag-hstat__sub mp-num">{f.totals.turns} model turns</dd>
          </div>
        </dl>
      </div>
      <div className="ag-hero__chart">
        <div className="ag-hero__charthead">
          <span className="mp-eyebrow">Fleet output, tokens per second</span>
          {running && <Badge size="sm" tone="accent" dot pulse>Live</Badge>}
        </div>
        {running && rates.times.length > 1 ? (
          <TimeSeries series={series} times={rates.times} version={tick} live windowMs={180_000} mode="area" smooth unit="tok/s" yMin={0} yFloor={60} height={196} ariaLabel="Fleet output tokens per second over time" />
        ) : (
          <div className="ag-hero__nochart">
            <Rocket state={running ? 'starting' : f.state === 'done' ? 'done' : 'cancelled'} size={44} />
            <span>{running ? 'Counting down. The graph draws while you watch.' : `This fleet has landed. It took ${f.finished_at !== null ? formatDuration((f.finished_at - f.created_at) * 1000) : '—'} from launch to the last task.`}</span>
          </div>
        )}
      </div>
    </motion.section>
  );
}

function FleetClock({ fleet: f }: { fleet: Fleet }) {
  const running = f.state === 'running';
  const now = useNow(1000, running);
  if (!running && f.finished_at === null) return <>—</>;
  return <>{clock((running ? now / 1000 : f.finished_at ?? f.created_at) - f.created_at)}</>;
}

// ---------------------------------------------------------------- results

function ResultsDialog({ fleet, open, onClose, onDownload }: { fleet: Fleet; open: boolean; onClose: () => void; onDownload: () => void }) {
  const q = useQuery(['agents:fleet-results', fleet.id, fleet.state, fleet.counts.finished + fleet.counts.failed], (signal) => api.fleets.results(fleet.id, { signal }), { enabled: open });
  const [openId, setOpenId] = useState<string | null>(null);
  const results = q.data ?? [];
  return (
    <Dialog
      open={open}
      onClose={onClose}
      width={860}
      title={`Results of ${fleet.name}`}
      description="The final answer of every task. Tasks that have not finished yet have none."
      footer={<><Button icon={<Download size={15} />} onClick={onDownload}>Download .jsonl</Button><Button variant="primary" onClick={onClose}>Close</Button></>}
    >
      {q.loading && <div className="mp-col">{[0, 1, 2].map((i) => <Skeleton key={i} style={{ height: 54, borderRadius: 12 }} />)}</div>}
      {q.error && !q.data && <Callout tone="danger" title="Could not load the results">{q.error.message}</Callout>}
      {!q.loading && !q.error && results.length === 0 && <EmptyState compact icon={FileClock} tone="gold" title="No results yet" description="Results appear here as tasks finish." />}
      <ol className="ag-results">
        {results.map((r) => {
          const shown = openId === r.task_id;
          return (
            <li key={r.task_id} className={clsx('ag-res', shown && 'is-open')} data-testid="agents-result" data-state={r.state}>
              <button type="button" className="ag-res__head" aria-expanded={shown} onClick={() => setOpenId(shown ? null : r.task_id)}>
                <span className="ag-result__n mp-num">{r.index + 1}</span>
                <span className="mp-grow mp-truncate">{r.label || r.prompt}</span>
                <Badge size="sm" tone={TASK_STATE[r.state].tone} icon={TASK_STATE[r.state].icon}>{TASK_STATE[r.state].label}</Badge>
                <span className="ag-res__meta mp-num">{r.duration_ms !== null ? formatDuration(r.duration_ms) : '—'} · {formatTokens(r.usage.total_tokens)} tok</span>
              </button>
              {shown && (
                <div className="ag-res__body">
                  <p className="ag-form__note">{r.prompt}</p>
                  {r.error && <Callout tone="danger" title="Error">{r.error}</Callout>}
                  {r.text ? <div className="ag-text"><Markdown source={projectPath(r.text)} /></div> : !r.error && <p className="ag-form__note">No final text{r.state === 'queued' || r.state === 'running' ? ' yet' : ''}.</p>}
                  <span className="mp-row">
                    {r.session_id && <Link to={`/agents/sessions/${r.session_id}`} className="mp-btn mp-btn--sm">Open the session</Link>}
                    {r.project_id && <Link to={`/agents/projects/${r.project_id}`} className="mp-btn mp-btn--sm">Open the project</Link>}
                  </span>
                </div>
              )}
            </li>
          );
        })}
      </ol>
    </Dialog>
  );
}
