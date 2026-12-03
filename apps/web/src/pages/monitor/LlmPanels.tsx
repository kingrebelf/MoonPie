import { memo, useMemo } from 'react';
import { Link } from 'react-router';
import { useAuth } from '../../app/auth';
import clsx from 'clsx';
import { ArrowRight, BookOpenText, CircleDashed, ExternalLink, Gauge, HelpCircle, Sparkles, Timer, TriangleAlert, Workflow } from 'lucide-react';
import {
  AnimatedNumber, Badge, EmptyQueue, EmptyScene, EmptyState, IconLlm, IconQueue, IconSwap, IconThinking, IconTokens, KindBadge, Meter, StatusPill,
  formatDuration, formatInt, formatNumber, formatRelativeTime, formatTokPerSec, formatTokens, kindMeta, type Column, type ModelKind,
} from '@moonpie/ui';
import { QueueLanes, RadialGauge, type QueueLane, type QueueLaneJob } from '@moonpie/ui/charts';
import type { MonitorGenerators, MonitorLlm, MonitorQueue, PoolReplica } from '../../api';
import { Kv, MetricChart, Panel, Quiet, Table } from './Panel';
import { DASH, colorFor, ms, orDash, rangeMeta, useMon, useRange, useSection } from './store';

const queueColor = (key: string): string => colorFor(/\{model=(.*)\}$/.exec(key)?.[1] ?? key);
const intFmt = (v: number): string => formatNumber(v, 0);

/** A badge kind for any kind string the server uses (`sound-sa3` and `3d-post` are variants of their base kind). */
export function kindOf(kind: string): ModelKind {
  if (kind in kindMeta) return kind as ModelKind;
  const base = kind.split(/[-:]/)[0] ?? '';
  return base in kindMeta ? (base as ModelKind) : 'external';
}

// ------------------------------------------------------------------ queues

/**
 * The kind to draw for a queue. The server names the kind once the model has a replica; before that a generator's
 * queue only says "generator", so the model id is read for a kind name (`3d-post`, `sound-sa3`, `video`).
 */
const KIND_BY_ID: readonly ModelKind[] = ['cutout', 'image', '3d', 'sound', 'video', 'avatar', 'voice'];
export function queueKind(q: Pick<MonitorQueue, 'kind' | 'model'>): ModelKind {
  const known = kindOf(q.kind);
  if (known === q.kind) return known;
  const id = q.model.toLowerCase();
  return KIND_BY_ID.find((k) => id === k || id.startsWith(`${k}-`) || id.startsWith(`${k}_`)) ?? known;
}
/** A queue whose model is loaded has places to run in (the server says 0, or nothing, for a model that is not). */
const isLoaded = (q: MonitorQueue): boolean => q.capacity != null && q.capacity > 0;

const CLASSES = ['interactive', 'standard', 'batch'] as const;

/** The server reports counts per queue, not the jobs themselves: draw one chip per counted request (capped). */
function chips(q: MonitorQueue, cap: number): QueueLaneJob[] {
  const out: QueueLaneJob[] = [];
  for (const c of CLASSES) {
    const n = q.waiting_by_class[c] ?? 0;
    for (let i = 0; i < n && out.length < cap; i++) out.push({ id: `${q.model}:w:${c}:${i}`, stage: 'queued', priority: c, label: `Waiting, ${c}` });
  }
  for (let i = 0; i < q.running && i < cap; i++) out.push({ id: `${q.model}:r:${i}`, stage: 'running', priority: 'standard', label: 'Running' });
  return out;
}

const QueueBoard = memo(function QueueBoard({ expanded }: { expanded: boolean }) {
  // `queues` keeps its identity between frames while nothing in it changed, so an idle board does not re-render.
  const queues = useSection('queues');
  const view = useMemo(() => {
    if (!queues) return null;
    const quiet = (q: MonitorQueue): boolean => q.waiting === 0 && q.running === 0;
    const toLane = (q: MonitorQueue): QueueLane => ({
      id: q.model,
      label: q.model,
      color: colorFor(q.model),
      icon: <KindBadge kind={queueKind(q)} size={22} />,
      depth: q.waiting,
      running: q.running,
      oldestWaitS: q.waiting ? q.oldest_wait_s : undefined,
      capacity: q.capacity ?? undefined,
      jobs: chips(q, expanded ? 40 : 14),
      note: (
        <span className="mon-lane-note">
          {q.capacity == null ? 'not loaded' : `${q.free_slots ?? DASH} of ${q.capacity} ${q.kind === 'llm' ? 'slots' : 'places'} free`}
          {q.waiting > 0 && <> · {CLASSES.filter((c) => q.waiting_by_class[c] > 0).map((c) => `${q.waiting_by_class[c]} ${c}`).join(', ')}</>}
          {q.wait_ms_p50 != null && <> · typical wait {formatDuration(q.wait_ms_p50)}{q.wait_ms_p95 != null ? `, slow ones ${formatDuration(q.wait_ms_p95)}` : ''}</>}
          {q.waiting_reason && <> · <b>{q.waiting_reason}</b></>}
        </span>
      ),
    });
    return { all: queues.map(toLane), busy: queues.filter((q) => !quiet(q)).map(toLane), quiet: queues.filter(quiet) };
  }, [queues, expanded]);
  if (!view) return null;
  if (view.all.length === 0) return <EmptyState compact illustration={<EmptyQueue />} artWidth={180} title="No queues yet" description="A queue appears for every model the server knows." />;
  if (!expanded && view.busy.length === 0) {
    const loaded = view.quiet.filter(isLoaded).length;
    const onDemand = view.quiet.length - loaded;
    return (
      <div className="mon-qidle">
        <div className="mon-qidle__lead">
          <div className="mon-qidle__art" aria-hidden><EmptyQueue width={124} /></div>
          <div className="mon-qidle__text">
            <div className="mon-qidle__title">All clear</div>
            <p className="mon-qidle__desc">
              Nothing is waiting or running. {view.quiet.length} {view.quiet.length === 1 ? 'queue is' : 'queues are'} open
              {loaded > 0 && <>: <b className="mp-num">{loaded}</b> with a model loaded</>}
              {onDemand > 0 && <>{loaded > 0 ? ',' : ':'} <b className="mp-num">{onDemand}</b> that {onDemand === 1 ? 'loads' : 'load'} when a job arrives</>}.
            </p>
          </div>
        </div>
        <ul className="mon-qidle__grid" aria-label="Queues, all idle">
          {view.quiet.map((q) => (
            <li key={q.model} className="mon-qidle__q" data-loaded={isLoaded(q) || undefined}>
              <KindBadge kind={queueKind(q)} size={22} />
              <span className="mon-qidle__name mp-truncate" title={q.model}>{q.model}</span>
              <span className="mon-qidle__state mp-num">
                {isLoaded(q) ? `${q.free_slots ?? q.capacity} of ${q.capacity} ${q.kind === 'llm' ? (q.capacity === 1 ? 'slot' : 'slots') : q.capacity === 1 ? 'place' : 'places'} free` : 'loads on demand'}
              </span>
            </li>
          ))}
        </ul>
      </div>
    );
  }
  return (
    <>
      <div className="mon-scroll-x">
        <QueueLanes lanes={expanded ? view.all : view.busy} maxChips={expanded ? 40 : 14} animate={false} />
      </div>
      {!expanded && view.quiet.length > 0 && (
        <div className="mon-idle">
          <span>Quiet:</span>
          {view.quiet.map((q) => (
            <span key={q.model} className="mon-idle__chip">
              <KindBadge kind={queueKind(q)} size={18} />
              {q.model}
            </span>
          ))}
        </div>
      )}
    </>
  );
});

/** Lanes of waiting and running work per model, with the depth over time. */
export function QueuesPanel({ order }: { order?: number }) {
  const waiting = useMon((m) => m.snapshot?.queues.reduce((a, q) => a + q.waiting, 0) ?? 0);
  const running = useMon((m) => m.snapshot?.queues.reduce((a, q) => a + q.running, 0) ?? 0);
  const { range } = useRange();
  return (
    <Panel
      icon={<IconQueue size={18} />}
      iconTone="gold" title="Queues by model"
      subtitle="Requests wait here for a free slot, or for the scheduler to load their model"
      value={<><AnimatedNumber value={waiting} /> <small>waiting</small> · <AnimatedNumber value={running} /> <small>running</small></>}
      span={8}
      order={order}
    >
      {(x) => (
        <div className="mon-stack">
          <QueueBoard expanded={x} />
          <div>
            <div className="mon-subhead">Waiting over time · {rangeMeta(range).long.toLowerCase()}</div>
            <MetricChart metrics="queue.waiting" colorOf={queueColor} mode="stacked" yFormat={intFmt} yFloor={4} height={x ? 300 : 130} ariaLabel="Waiting requests per model over time" />
          </div>
        </div>
      )}
    </Panel>
  );
}

// ------------------------------------------------------------------ model state

const STATE_COPY: Record<MonitorLlm['state'], { title: string; detail: (l: MonitorLlm) => string }> = {
  idle: { title: 'Idle', detail: () => 'Loaded and waiting for a request' },
  reading: { title: 'Reading', detail: (l) => `Reading prompts at ${formatTokPerSec(l.tokens_in_per_s)}` },
  generating: { title: 'Generating', detail: (l) => `Writing ${formatTokPerSec(l.tokens_out_per_s)} across ${l.slots_busy} ${l.slots_busy === 1 ? 'slot' : 'slots'}` },
  queued: { title: 'Queued', detail: (l) => `${l.queued} ${l.queued === 1 ? 'request is' : 'requests are'} waiting for a free slot` },
  unloaded: { title: 'Unloaded', detail: () => 'No language model is in memory' },
};

const SLOT_PICK = [{ key: 'llm.slots_busy', label: 'Busy slots', color: 'var(--mp-series-1)' }] as const;

/** The LLM's state right now and each replica behind it. */
export function ModelStatePanel({ order }: { order?: number }) {
  const llm = useSection('llm');
  if (!llm) return null;
  const copy = STATE_COPY[llm.state];
  return (
    <Panel icon={<IconLlm size={18} />} iconTone="violet" title="Model state" subtitle="What the language model is doing right now" span={4} tone="violet" order={order}>
      <div className={clsx('mon-state', `mon-state--${llm.state}`)}>
        <div className="mon-state__orb" aria-hidden>
          <span className="mon-state__ring" />
          <span className="mon-state__ring mon-state__ring--2" />
          {llm.state === 'generating' ? <Sparkles size={26} /> : llm.state === 'reading' ? <BookOpenText size={26} /> : llm.state === 'queued' ? <Timer size={26} /> : <IconThinking size={30} />}
        </div>
        <div className="mon-state__text" aria-live="polite">
          <StatusPill status={llm.state} label={copy.title} />
          <p className="mon-state__detail">{copy.detail(llm)}</p>
        </div>
      </div>
      <div className="mon-state__meter">
        <div className="mp-row mp-row--between">
          <span className="mon-subhead">Slots busy</span>
          <span className="mp-num mon-state__slots">
            {llm.slots_busy} <span className="mp-muted">of {llm.slots_total}</span>
            {llm.queued > 0 && <span className="mon-state__queued"> · {llm.queued} queued</span>}
          </span>
        </div>
        <Meter value={llm.slots_total ? llm.slots_busy / llm.slots_total : 0} size="lg" label="Slots busy" />
      </div>
      <div className="mon-models">
        {llm.replicas.length === 0 && <Quiet icon={<IconLlm size={18} />} tone="violet" title="No language model replica">Add a model in Settings, or point Moon-Pie at an external server.</Quiet>}
        {llm.replicas.map((r) => {
          const external = r.id.endsWith('@external') || (r.gpu == null && r.load_s === 0);
          return (
            <div key={r.id} className="mon-model" style={{ '--_c': colorFor(r.model) } as React.CSSProperties}>
              <span className="mon-model__swatch" aria-hidden />
              <div className="mon-model__text">
                <div className="mon-model__name mp-truncate" title={r.id}>{r.model}</div>
                <div className="mon-model__meta">
                  {r.gpu != null ? `GPU ${r.gpu}` : external ? <><ExternalLink size={11} aria-hidden /> external server, not on a pool GPU</> : 'CPU'}
                  {' · '}{r.slots_busy} of {r.slots_total} slots
                  {r.restarts > 0 && ` · ${r.restarts} ${r.restarts === 1 ? 'restart' : 'restarts'}`}
                </div>
              </div>
              <StatusPill status={r.healthy ? (r.slots_busy > 0 ? 'busy' : r.state) : 'failed'} size="sm" label={!r.healthy ? 'Unhealthy' : r.slots_busy > 0 ? 'Busy' : r.state === 'ready' ? 'Ready' : undefined} />
            </div>
          );
        })}
      </div>
      <div className="mon-state__chart">
        <div className="mon-subhead">Busy slots over time</div>
        <MetricChart metrics="llm.slots_busy" pick={SLOT_PICK} mode="area" yFormat={intFmt} yMin={0} yFloor={4} height={96} legend={false} ariaLabel="Busy slots over time" />
      </div>
    </Panel>
  );
}

// ------------------------------------------------------------------ throughput

const OUT_PICK = [{ key: 'llm.tokens_out_per_s', label: 'Output', color: 'var(--mp-series-1)' }] as const;
const IN_PICK = [{ key: 'llm.tokens_in_per_s', label: 'Prompt', color: 'var(--mp-series-3)' }] as const;

/** Output and prompt tokens per second, as two aligned charts so neither flattens the other. */
export function ThroughputPanel({ order }: { order?: number }) {
  const out = useMon((m) => m.snapshot?.llm.tokens_out_per_s ?? null);
  const inn = useMon((m) => m.snapshot?.llm.tokens_in_per_s ?? null);
  const source = useMon((m) => m.snapshot?.llm.rate_source ?? null);
  const { range } = useRange();
  return (
    <Panel
      icon={<IconTokens size={18} />}
      iconTone="violet" title="LLM throughput"
      subtitle={`Tokens per second across every replica · ${rangeMeta(range).long.toLowerCase()}`}
      value={out == null ? undefined : formatTokPerSec(out)}
      span={8}
      order={order}
    >
      {(x) => (
        <div className="mon-stack mon-stack--tight">
          <div>
            <div className="mon-subhead mon-subhead--row">
              <span>Output</span>
              <b className="mp-num">{orDash(out, (v) => formatTokPerSec(v))}</b>
            </div>
            <MetricChart metrics="llm.tokens_out_per_s" pick={OUT_PICK} mode="area" yFloor={40} height={x ? 340 : 196} legend={false} ariaLabel="Output tokens per second" />
          </div>
          <div>
            <div className="mon-subhead mon-subhead--row">
              <span>Prompt, read in (cached tokens not counted)</span>
              <b className="mp-num">{orDash(inn, (v) => formatTokPerSec(v))}</b>
            </div>
            <MetricChart metrics="llm.tokens_in_per_s" pick={IN_PICK} mode="area" yFloor={100} height={x ? 220 : 124} legend={false} ariaLabel="Prompt tokens per second" />
          </div>
          {source === 'requests' && (
            <p className="mon-small mp-muted">
              <HelpCircle size={12} aria-hidden /> This model server has no live counters, so the rates are worked out from finished requests and lag a generation that is still running.
            </p>
          )}
        </div>
      )}
    </Panel>
  );
}

// ------------------------------------------------------------------ slots

const SLOT_ICON = { idle: CircleDashed, reading: BookOpenText, generating: Sparkles } as const;
const SLOT_WORD = { idle: 'Idle', reading: 'Reading', generating: 'Generating' } as const;

/** Every parallel slot of every LLM replica. */
export function SlotsPanel({ order }: { order?: number }) {
  const llm = useSection('llm');
  if (!llm) return null;
  return (
    <Panel
      icon={<Gauge size={17} />}
      iconTone="violet" title="Slots"
      subtitle="Each replica answers several requests at once, one per slot"
      value={<>{llm.slots_busy}<small> of {llm.slots_total} busy</small></>}
      span={6}
      order={order}
    >
      {llm.replicas.length === 0 ? (
        <EmptyState compact icon={<IconLlm size={22} />} tone="violet" title="No language model is loaded" description="Slots show up when a replica starts." />
      ) : (
        <div className="mon-replicas">
          {llm.replicas.map((r) => (
            <div key={r.id} className="mon-replica" style={{ '--_c': colorFor(r.model) } as React.CSSProperties}>
              <div className="mon-replica__head">
                <span className="mon-replica__gpu mp-num">{r.gpu != null ? `GPU ${r.gpu}` : 'External'}</span>
                <span className="mon-replica__name mp-truncate">{r.model}</span>
                <span className="mp-num mon-replica__rate">{orDash(r.tokens_out_per_s, (v) => formatTokPerSec(v))}</span>
                <StatusPill status={r.healthy ? r.state : 'failed'} size="sm" />
              </div>
              {r.slots === null ? (
                <p className="mon-small mp-muted mon-replica__noslots">
                  This model server does not report per-slot state. {r.slots_busy} of {r.slots_total} slots are bound to a request.
                </p>
              ) : (
                <div className="mon-slots">
                  {r.slots.map((sl) => {
                    const Icon = SLOT_ICON[sl.state];
                    const fill = sl.ctx_max ? sl.ctx_used / sl.ctx_max : 0;
                    return (
                      <div key={sl.id} className={clsx('mon-slot', `mon-slot--${sl.state}`)} title={`Slot ${sl.id}: ${SLOT_WORD[sl.state]} · context ${formatTokens(sl.ctx_used)} of ${formatTokens(sl.ctx_max)}`}>
                        <div className="mon-slot__top">
                          <Icon size={13} aria-hidden />
                          <span className="mon-slot__state">{SLOT_WORD[sl.state]}</span>
                          <span className="mon-slot__id mp-num">#{sl.id}</span>
                        </div>
                        <div className="mon-slot__key mp-truncate mp-num">{formatTokens(sl.ctx_used)} <span className="mp-muted">/ {formatTokens(sl.ctx_max)}</span></div>
                        <div className="mon-slot__ctx" role="img" aria-label={`Context ${Math.round(fill * 100)}% full`}>
                          <span style={{ transform: `scaleX(${Math.min(1, fill)})` }} />
                        </div>
                      </div>
                    );
                  })}
                </div>
              )}
            </div>
          ))}
        </div>
      )}
    </Panel>
  );
}

// ------------------------------------------------------------------ quality gauges

const TTFT_PICK = [
  { key: 'llm.ttft_ms_p50', label: 'Typical (median)', color: 'var(--mp-series-6)' },
  { key: 'llm.ttft_ms_p95', label: 'Slow (95th percentile)', color: 'var(--mp-series-4)' },
] as const;
const RPM_PICK = [
  { key: 'llm.requests_per_min', label: 'Requests', color: 'var(--mp-series-5)' },
  { key: 'llm.errors_per_min', label: 'Failed', color: 'var(--mp-danger)' },
] as const;
const pctOf = (v: number | null): number | null => (v == null ? null : v * 100);

/** Context fill, prompt cache, time to first token and request rate. */
export function LlmQualityPanel({ order }: { order?: number }) {
  const llm = useSection('llm');
  if (!llm) return null;
  return (
    <Panel icon={<Timer size={17} />} iconTone="violet" title="Latency, context and cache" subtitle="How quickly answers start, and how full the context windows are (last 5 minutes)" span={6} order={order}>
      {(x) => (
        <div className="mon-quality">
          <div className="mon-quality__gauges">
            <RadialGauge value={pctOf(llm.context_fill)} display={llm.context_fill == null ? DASH : undefined} unit={llm.context_fill == null ? undefined : '%'} label="Context fill" size={x ? 150 : 108} warnAt={75} dangerAt={90} ticks={20} ariaLabel="Mean context fill of busy slots" />
            <RadialGauge value={pctOf(llm.cache_hit_ratio)} display={llm.cache_hit_ratio == null ? DASH : undefined} unit={llm.cache_hit_ratio == null ? undefined : '%'} label="Cache hits" size={x ? 150 : 108} color="var(--mp-series-5)" ticks={20} ariaLabel="Prompt cache hit rate" />
            <div className="mon-quality__kv">
              <Kv label="Time to first token" hint={llm.ttft_ms_p50 == null ? 'no request finished in 5 min' : `slow ones ${orDash(llm.ttft_ms_p95, formatDuration)}`}>{orDash(llm.ttft_ms_p50, formatDuration)}</Kv>
              <Kv label="Requests a minute" hint={llm.errors_per_min > 0 ? `${formatNumber(llm.errors_per_min, 1)} failing` : undefined}>{formatNumber(llm.requests_per_min, llm.requests_per_min < 10 ? 1 : 0)}</Kv>
              <Kv label="Fullest slot">{orDash(llm.context_fill_max, (v) => `${Math.round(v * 100)}%`)}</Kv>
            </div>
          </div>
          <div className="mon-quality__charts">
            <div>
              <div className="mon-subhead">Time to first token</div>
              <MetricChart metrics={['llm.ttft_ms_p50', 'llm.ttft_ms_p95']} pick={TTFT_PICK} mode="line" yFloor={200} height={x ? 240 : 130} ariaLabel="Time to first token" emptyHint="No request finished in this time." />
            </div>
            <div>
              <div className="mon-subhead">Requests a minute</div>
              <MetricChart metrics={['llm.requests_per_min', 'llm.errors_per_min']} pick={RPM_PICK} mode="line" yFormat={intFmt} yFloor={4} height={x ? 240 : 130} ariaLabel="Requests per minute" />
            </div>
          </div>
        </div>
      )}
    </Panel>
  );
}

// ------------------------------------------------------------------ generators

type GenRow = MonitorGenerators['by_kind'][number];
const GEN_COLUMNS: Column<GenRow>[] = [
  { id: 'kind', header: 'Kind', sort: (r) => r.kind, cell: (r) => <span className="mon-source"><KindBadge kind={kindOf(r.kind)} size={20} /><span>{kindMeta[kindOf(r.kind)]?.label ?? r.kind}{kindOf(r.kind) !== r.kind && <span className="mp-muted"> · {r.kind}</span>}</span></span> },
  { id: 'open', header: 'Now', align: 'right', sort: (r) => r.queued + r.loading + r.running, cell: (r) => (r.queued + r.loading + r.running === 0 ? <span className="mp-muted">idle</span> : <>{r.running} running{r.loading ? ` · ${r.loading} loading` : ''}{r.queued ? ` · ${r.queued} queued` : ''}</>) },
  { id: 'ok', header: 'Done 24h', align: 'right', sort: (r) => r.succeeded_24h, cell: (r) => formatInt(r.succeeded_24h) },
  { id: 'failed', header: 'Failed', align: 'right', sort: (r) => r.failed_24h, cell: (r) => (r.failed_24h ? <span className="mon-bad">{formatInt(r.failed_24h)}</span> : <span className="mp-muted">0</span>) },
  { id: 'cancelled', header: 'Cancelled', align: 'right', hideBelow: 1700, sort: (r) => r.cancelled_24h, cell: (r) => (r.cancelled_24h ? formatInt(r.cancelled_24h) : <span className="mp-muted">0</span>) },
  { id: 'wait', header: 'Wait', align: 'right', hideBelow: 1100, sort: (r) => r.queue_wait_s_p50 ?? -1, cell: (r) => <span title={r.queue_wait_s_p95 != null ? `Typical time from submission to start (loading the model included); slow ones ${formatDuration(r.queue_wait_s_p95 * 1000)}` : 'No job has started in the last 24 hours'}>{orDash(r.queue_wait_s_p50, (v) => formatDuration(v * 1000))}</span> },
  { id: 'p50', header: 'Run', align: 'right', sort: (r) => r.duration_s_p50 ?? -1, cell: (r) => orDash(r.duration_s_p50, (v) => formatDuration(v * 1000)) },
  { id: 'p95', header: 'Slowest 5%', align: 'right', hideBelow: 1500, sort: (r) => r.duration_s_p95 ?? -1, cell: (r) => orDash(r.duration_s_p95, (v) => formatDuration(v * 1000)) },
];

/** Generator jobs by kind: what is open now and how the last day went. */
export function GeneratorsPanel({ order }: { order?: number }) {
  const gen = useSection('generators');
  const { has } = useAuth();
  if (!gen) return null;
  return (
    <Panel
      id="generators"
      icon={<Workflow size={17} />}
      iconTone="rose" title="Generators by kind"
      subtitle="Image, 3D, sound, video and voice jobs: open now, and the last 24 hours"
      value={<><AnimatedNumber value={gen.active} /> <small>open</small></>}
      actions={has('admin') ? <Link to="/queue" className="mon-link" data-testid="monitor-open-queue">Job queue <ArrowRight size={12} aria-hidden /></Link> : undefined}
      span={6}
      order={order}
    >
      {gen.by_kind.length === 0 ? (
        <EmptyState compact illustration={<EmptyScene name="image" />} artWidth={180} title="No generator job in the last day" description="Jobs from the Studio or the API are counted here by kind." />
      ) : (
        <Table columns={GEN_COLUMNS} rows={gen.by_kind} rowKey={(r) => r.kind} dense initialSort={{ id: 'ok', dir: 'desc' }} caption="Generator jobs by kind" />
      )}
    </Panel>
  );
}

// ------------------------------------------------------------------ scheduler

const REPLICA_STATUS: Record<PoolReplica['state'], string> = { loading: 'loading', ready: 'ready', draining: 'stopping', unloading: 'stopping', failed: 'failed' };

/** What the GPU scheduler holds and why anything is waiting. */
export function SchedulerPanel({ order }: { order?: number }) {
  const pool = useSection('pool');
  if (!pool) return null;
  const trouble = pool.unhealthy_models.length + pool.problems.length;
  const columns: Column<PoolReplica>[] = [
    { id: 'model', header: 'Model', sort: (r) => r.model, cell: (r) => <span className="mon-source"><i className="mon-dot" style={{ background: colorFor(r.model) }} aria-hidden /><KindBadge kind={kindOf(r.kind)} size={18} /><span className="mp-truncate">{r.model}</span></span> },
    { id: 'gpu', header: 'GPU', cell: (r) => (r.gpus.length ? r.gpus.map((g) => <Badge key={g} size="sm" outline>GPU {g}</Badge>) : <span className="mp-muted">{DASH}</span>) },
    { id: 'state', header: 'State', cell: (r) => <StatusPill status={r.busy > 0 && r.state === 'ready' ? 'busy' : REPLICA_STATUS[r.state]} size="sm" label={r.state === 'draining' && r.drain_for ? `Leaving for ${r.drain_for}` : r.state === 'loading' && r.waiting_for?.length ? 'Waiting for room' : undefined} /> },
    { id: 'busy', header: 'Jobs', align: 'right', cell: (r) => <span className="mp-num">{r.busy} of {r.capacity}</span> },
    { id: 'cause', header: 'Loaded because', hideBelow: 1500, cell: (r) => <span className="mon-cause" title={r.cause}>{r.borrowed ? 'borrowed card · ' : ''}{r.cause ?? DASH}</span> },
    { id: 'since', header: 'Last used', align: 'right', hideBelow: 520, cell: (r) => (r.last_used_at == null ? <span className="mp-muted">never</span> : <span className="mp-num">{formatRelativeTime(ms(r.last_used_at))}</span>) },
  ];
  return (
    <Panel
      id="scheduler"
      icon={<IconSwap size={18} />}
      iconTone="orchid" title="GPU scheduler"
      subtitle="Generator models on the cards right now, and why anything is waiting"
      value={pool.available ? <span className="mon-panel__value--sm">{pool.replicas.length} loaded{trouble ? ` · ${trouble} with a problem` : ''}</span> : undefined}
      tone={trouble ? 'rose' : undefined}
      span={6}
      order={order}
    >
      {!pool.available ? (
        <Quiet icon={<IconSwap size={18} />} title="No GPU scheduler on this server">Language model replicas and their queues are shown above; nothing else is moved between cards.</Quiet>
      ) : (
        <div className="mon-stack mon-stack--tight">
          {pool.decisions.length > 0 && (
            <ul className="mon-why" aria-label="Why models are waiting">
              {pool.decisions.map((d) => (
                <li key={`${d.model}:${d.gpu ?? 'x'}`}>
                  <Timer size={13} aria-hidden />
                  <span><b>{d.model}</b> is waiting: {d.reason}</span>
                </li>
              ))}
            </ul>
          )}
          {pool.unhealthy_models.map((u) => (
            <p key={u.model} className="mon-trouble" role="status">
              <TriangleAlert size={13} aria-hidden /> <span><b>{u.model}</b> cannot be served right now{u.reason ? `: ${u.reason}` : ''} ({u.failures} failed {u.failures === 1 ? 'load' : 'loads'}).</span>
            </p>
          ))}
          {pool.problems.map((p) => (
            <p key={p.model} className="mon-trouble" role="status">
              <TriangleAlert size={13} aria-hidden /> <span><b>{p.model}</b> is configured but was not registered: {p.reason}</span>
            </p>
          ))}
          {pool.replicas.length === 0 ? (
            <Quiet icon={<IconSwap size={18} />} title="No generator model is loaded">The scheduler loads one when a job arrives and unloads it after it has been idle.</Quiet>
          ) : (
            <Table columns={columns} rows={pool.replicas} rowKey={(r) => r.id} dense caption="Loaded generator replicas" />
          )}
          {pool.decisions.length === 0 && trouble === 0 && pool.replicas.length > 0 && <p className="mon-small mp-muted">Nothing is waiting for a card.</p>}
        </div>
      )}
    </Panel>
  );
}
