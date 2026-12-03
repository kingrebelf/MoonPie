import { useMemo, useState, type CSSProperties } from 'react';
import { FileText, Search, Zap } from 'lucide-react';
import {
  Badge, Button, DescriptionList, Drawer, EmptySearch, EmptyState, IconKey, IconSwap, IconTokens, Input, KindBadge, Segmented, StatusPill, SuccessSlice, Ticker,
  formatCurrency, formatClock, formatDateTime, formatDuration, formatInt, formatNumber, formatRelativeTime, formatSeconds, formatTokPerSec, formatTokens, kindMeta,
  type Column, type ModelKind,
} from '@moonpie/ui';
import { StackedBar, StackedBars, seriesColor, type StackedBarsSeries } from '@moonpie/ui/charts';
import { api, useQuery } from '../../api';
import type { MonitorRequestRow, MonitorSwitchStats, MonitorUsageCounts, MonitorUsageGroup, MonitorUsageRow, UsageRange } from '../../api';
import { useAuth } from '../../app/auth';
import { kindOf } from './LlmPanels';
import { Panel, PanelState, Quiet, Table } from './Panel';
import { DASH, colorFor, ms, orDash, useLive, useStable } from './store';
import { useSwitches } from './useSwitches';

// ------------------------------------------------------------------ usage

const RANGE_OPTS = [
  { value: '1h', label: '1h' },
  { value: '24h', label: '24h' },
  { value: '7d', label: '7d' },
  { value: '30d', label: '30d' },
] as const;
const GROUP_OPTS = [
  { value: 'key', label: 'API key' },
  { value: 'model', label: 'Model' },
  { value: 'kind', label: 'Kind' },
] as const;
const RANGE_WORDS: Record<UsageRange, string> = { '1h': 'the last hour', '24h': 'the last 24 hours', '7d': 'the last 7 days', '30d': 'the last 30 days' };

const tokensOf = (b: MonitorUsageCounts): number => b.input_tokens + b.cached_tokens + b.output_tokens;
/** Everything a generator made: images, cut-outs, 3D assets, sounds, videos and speech clips. */
const madeOf = (b: MonitorUsageCounts): number => b.images + b.cutouts + b.assets_3d + b.sounds + b.videos + b.speech;

function bucketLabel(t: number, range: UsageRange): string {
  const d = new Date(ms(t));
  if (range === '1h' || range === '24h') return `${String(d.getHours()).padStart(2, '0')}:${String(d.getMinutes()).padStart(2, '0')}`;
  if (range === '7d') return `${d.toLocaleDateString('en-US', { weekday: 'short' })} ${String(d.getHours()).padStart(2, '0')}h`;
  return d.toLocaleDateString('en-US', { month: 'short', day: 'numeric' });
}

/**
 * The bucket of usage imported from the stack Moon-Pie replaced that could not be tied to a key (the server sends it
 * among the keys as id `legacy`, with no key behind it). It is history, not a key: it was never revoked.
 */
const isImported = (r: MonitorUsageRow): boolean => r.type === 'api_key' && r.id === 'legacy' && !r.last_four;

function rowLabel(r: MonitorUsageRow): string {
  if (r.type === 'session') return 'Web UI (signed-in people)';
  if (r.type === 'kind') return kindMeta[kindOf(r.id)]?.label && kindOf(r.id) === r.id ? kindMeta[r.id as ModelKind].label : r.label;
  return r.label;
}

/** Top rows by a measure, the rest folded into "Everything else", so a chart never needs more than eight colours. */
function topSeries(rows: readonly MonitorUsageRow[], measure: (b: MonitorUsageCounts) => number, color: (r: MonitorUsageRow, i: number) => string): StackedBarsSeries[] {
  const ranked = rows.map((r, i) => ({ r, i, total: measure(r.totals) })).filter((x) => x.total > 0).sort((a, b) => b.total - a.total);
  const top = ranked.slice(0, 7);
  const rest = ranked.slice(7);
  const out: StackedBarsSeries[] = top.map(({ r, i }) => ({ id: r.id, label: rowLabel(r), color: color(r, i), data: r.series.map(measure) }));
  if (rest.length) {
    const n = rest[0]?.r.series.length ?? 0;
    const data = Array.from({ length: n }, (_, k) => rest.reduce((a, x) => a + (x.r.series[k] ? measure(x.r.series[k]) : 0), 0));
    out.push({ id: '__rest', label: `Everything else (${rest.length})`, color: 'var(--mp-series-other)', data });
  }
  return out;
}

/** Usage by API key, model or kind: tokens and generator outputs as two aligned charts, then the table. */
export function UsagePanel({ order }: { order?: number }) {
  const [range, setRange] = useState<UsageRange>('24h');
  const [group, setGroup] = useState<MonitorUsageGroup>('key');
  const live = useLive();
  const q = useQuery(['mon-usage', range, group], (signal) => api.monitor.usage({ range, group }, { signal }), { refreshMs: live ? 30_000 : undefined });
  // Keeps the last answer on screen while another range or grouping loads, and its identity when a poll changes nothing.
  const d = useStable(q.data);
  const view = useMemo(() => {
    if (!d) return null;
    const color = (r: MonitorUsageRow, i: number): string => (d.group === 'model' ? colorFor(r.id) : seriesColor(i));
    const cats = (d.rows[0]?.series ?? []).map((b) => bucketLabel(b.time, d.range));
    return { cats, tokens: topSeries(d.rows, tokensOf, color), made: topSeries(d.rows, madeOf, color), color };
  }, [d]);
  const rows = d?.rows ?? [];

  const columns: Column<MonitorUsageRow>[] = useMemo(
    () => [
      {
        id: 'source', header: 'Source', sort: (r) => rowLabel(r).toLowerCase(),
        cell: (r, i) => (
          <span className="mon-source">
            <i className="mon-dot" style={{ background: view?.color(r, d?.rows.indexOf(r) ?? i) }} aria-hidden />
            {r.type === 'kind' && <KindBadge kind={kindOf(r.id)} size={18} />}
            <span className="mp-truncate" title={r.id} data-usage-row={r.id} data-usage-requests={r.totals.requests}>{rowLabel(r)}</span>
            {r.last_four && <span className="mp-muted mp-mono">…{r.last_four}</span>}
            {isImported(r)
              ? <span title="Requests and jobs from before this server took over, imported from the old logs. They could not be matched to a key that exists here."><Badge size="sm" tone="info" data-testid="usage-imported">Imported</Badge></span>
              : <>{r.legacy && <Badge size="sm" tone="warn">Legacy</Badge>}{r.active === false && <Badge size="sm">Revoked</Badge>}</>}
          </span>
        ),
      },
      { id: 'requests', header: 'Requests', align: 'right', sort: (r) => r.totals.requests, cell: (r) => formatInt(r.totals.requests) },
      { id: 'input', header: 'Prompt tokens', align: 'right', sort: (r) => r.totals.input_tokens, cell: (r) => formatTokens(r.totals.input_tokens), hideBelow: 900 },
      { id: 'cached', header: 'Cached', align: 'right', sort: (r) => r.totals.cached_tokens, cell: (r) => formatTokens(r.totals.cached_tokens), hideBelow: 900 },
      { id: 'output', header: 'Output tokens', align: 'right', sort: (r) => r.totals.output_tokens, cell: (r) => formatTokens(r.totals.output_tokens) },
      { id: 'images', header: 'Images', align: 'right', sort: (r) => r.totals.images + r.totals.cutouts, cell: (r) => <span title={r.totals.cutouts ? `${r.totals.cutouts} of them cut-outs` : undefined}>{formatInt(r.totals.images + r.totals.cutouts)}</span>, hideBelow: 700 },
      { id: '3d', header: '3D', align: 'right', sort: (r) => r.totals.assets_3d, cell: (r) => formatInt(r.totals.assets_3d), hideBelow: 1100 },
      { id: 'sounds', header: 'Sounds', align: 'right', sort: (r) => r.totals.sounds + r.totals.speech, cell: (r) => <span title={r.totals.speech ? `${r.totals.speech} of them speech` : undefined}>{formatInt(r.totals.sounds + r.totals.speech)}</span>, hideBelow: 1100 },
      { id: 'videos', header: 'Videos', align: 'right', sort: (r) => r.totals.videos, cell: (r) => <span title={r.totals.video_seconds ? `${formatSeconds(r.totals.video_seconds)} of footage` : undefined}>{formatInt(r.totals.videos)}</span>, hideBelow: 1100 },
      { id: 'gen', header: 'Compute time', align: 'right', sort: (r) => r.totals.generation_seconds, cell: (r) => formatSeconds(r.totals.generation_seconds), hideBelow: 900 },
      {
        id: 'failed', header: 'Failed', align: 'right', sort: (r) => r.totals.failed, hideBelow: 700,
        cell: (r) => (r.totals.failed ? <span className="mon-bad">{formatInt(r.totals.failed)}</span> : <span className="mp-muted">0</span>),
      },
    ],
    [view, d],
  );

  const t = d?.totals;
  return (
    <Panel
      icon={<IconKey size={18} />}
      iconTone="gold" title="Usage by key, model and kind"
      subtitle={t ? `${formatInt(t.requests)} requests and jobs over ${RANGE_WORDS[range]} · ${formatTokens(tokensOf(t))} tokens · ${formatInt(madeOf(t))} generated` : `Who used what over ${RANGE_WORDS[range]}`}
      span={12}
      order={order}
      actions={
        <div className="mon-controls">
          <Segmented size="sm" aria-label="Group usage by" value={group} onChange={setGroup} options={GROUP_OPTS} />
          <Segmented size="sm" aria-label="Usage range" value={range} onChange={setRange} options={RANGE_OPTS} />
        </div>
      }
    >
      {(x) =>
        !d || !view ? (
          <PanelState loading={q.loading} error={q.error} rows={6} what="usage" />
        ) : rows.length === 0 ? (
          <EmptyState compact illustration={<EmptySearch />} artWidth={150} title={`Nothing was used in ${RANGE_WORDS[range]}`} description="A chat, an API call or a Studio job shows up here within half a minute. Try a longer range for older work." />
        ) : (
          <div className="mon-stack" data-testid="monitor-usage" data-usage-group={d.group} data-usage-range={d.range}>
            <div className="mon-usage">
              <div className="mon-usage__chart">
                <div className="mon-subhead mon-subhead--row">
                  <span>Tokens: prompt, cached and output</span>
                  <b className="mp-num">{formatTokens(tokensOf(d.totals))}</b>
                </div>
                {view.tokens.length ? (
                  <StackedBars categories={view.cats} series={view.tokens} height={x ? 300 : 190} yFormat={formatTokens} maxLabels={x ? 16 : 8} ariaLabel="Tokens per period by source" />
                ) : (
                  <div className="mon-chart-empty" style={{ height: 190 }}><span>No tokens in this window</span></div>
                )}
              </div>
              <div className="mon-usage__chart">
                <div className="mon-subhead mon-subhead--row">
                  <span>Generated: images, 3D, sounds, videos, speech</span>
                  <b className="mp-num">{formatInt(madeOf(d.totals))}</b>
                </div>
                {view.made.length ? (
                  <StackedBars categories={view.cats} series={view.made} height={x ? 300 : 190} yFormat={formatInt} maxLabels={x ? 16 : 8} ariaLabel="Generator outputs per period by source" />
                ) : (
                  <div className="mon-chart-empty" style={{ height: 190 }}><span>Nothing was generated in this window</span></div>
                )}
              </div>
            </div>
            <div data-testid="monitor-usage-table"><Table columns={columns} rows={rows} rowKey={(r) => `${r.type}:${r.id}`} dense initialSort={{ id: 'requests', dir: 'desc' }} caption="Usage totals by source" maxHeight={x ? undefined : 420} /></div>
          </div>
        )
      }
    </Panel>
  );
}

// ------------------------------------------------------------------ recent requests

const FINISH: Record<string, { label: string; status: string }> = {
  stop: { label: 'Done', status: 'done' },
  length: { label: 'Max tokens', status: 'warn' },
  tool_calls: { label: 'Tool call', status: 'done' },
  cancel: { label: 'Stopped', status: 'stopped' },
  cancelled: { label: 'Stopped', status: 'stopped' },
  disconnect: { label: 'Closed', status: 'stopped' },
  error: { label: 'Error', status: 'failed' },
};
const STATUS_OPTS = [
  { value: 'all', label: 'All' },
  { value: 'ok', label: 'OK' },
  { value: 'error', label: 'Failed' },
] as const;
type StatusFilter = (typeof STATUS_OPTS)[number]['value'];

function FinishPill({ r }: { r: MonitorRequestRow }) {
  const failed = r.status >= 400;
  const f = failed ? FINISH['error']! : r.finish_reason ? (FINISH[r.finish_reason] ?? { label: r.finish_reason, status: 'done' }) : { label: 'Done', status: 'done' };
  return <StatusPill status={f.status} label={f.label} size="sm" tone={failed ? 'danger' : undefined} />;
}

const who = (r: MonitorRequestRow): string => r.key_name ?? (r.user_name ? `${r.user_name} (web)` : r.key_id ? `key ${r.key_id}` : 'unknown');

/** Stored bodies of one request. Only rendered for an admin, on a server that stores bodies. */
function Bodies({ r }: { r: MonitorRequestRow }) {
  const [want, setWant] = useState(false);
  const q = useQuery(['mon-request-body', r.id], (signal) => api.monitor.requests({ limit: 1, before: r.time + 0.001, bodies: 1 }, { signal }), { enabled: want });
  const row = q.data?.requests.find((x) => x.id === r.id);
  if (!want) return <Button size="sm" variant="outline" icon={<FileText size={13} />} onClick={() => setWant(true)}>Show the stored prompt and answer</Button>;
  if (q.loading) return <p className="mp-muted mon-small">Loading…</p>;
  if (q.error) return <p className="mon-reqdetail__err" role="alert">{q.error.message}</p>;
  if (!row) return <p className="mp-muted mon-small">This request is no longer in the log.</p>;
  return (
    <div className="mon-bodies">
      <div className="mon-subhead">Request</div>
      <pre className="mon-reqbody">{row.request_body ?? 'Not stored for this request.'}</pre>
      <div className="mon-subhead">Answer</div>
      <pre className="mon-reqbody">{row.response_body ?? 'Not stored for this request.'}</pre>
    </div>
  );
}

/** The newest requests, filterable, with a detail drawer. */
export function RequestsPanel({ order }: { order?: number }) {
  const [status, setStatus] = useState<StatusFilter>('all');
  const [all, setAll] = useState(false);
  const [text, setText] = useState('');
  const [open, setOpen] = useState<MonitorRequestRow | null>(null);
  const limit = all ? 500 : 40;
  const live = useLive();
  const { has } = useAuth();
  const q = useQuery(['mon-requests', status, limit], (signal) => api.monitor.requests({ limit, ...(status === 'all' ? {} : { status }) }, { signal }), { refreshMs: live ? 10_000 : undefined });
  const d = useStable(q.data);
  const rows = useMemo(() => {
    const items = d?.requests ?? [];
    const t = text.trim().toLowerCase();
    return t ? items.filter((r) => `${who(r)} ${r.model ?? ''} ${r.route} ${r.id} ${r.class ?? ''} ${r.status} ${r.finish_reason ?? ''} ${r.kind}`.toLowerCase().includes(t)) : items;
  }, [d, text]);

  const columns: Column<MonitorRequestRow>[] = useMemo(
    () => [
      { id: 'time', header: 'Time', sort: (r) => r.time, cell: (r) => <span className="mp-num" title={formatDateTime(ms(r.time))}>{formatClock(ms(r.time), { seconds: true })}</span> },
      { id: 'status', header: 'Status', sort: (r) => r.status, cell: (r) => <span className="mon-reqstatus"><FinishPill r={r} /><span className="mp-num mp-muted">{r.status}</span></span> },
      { id: 'key', header: 'Who · class', sort: (r) => who(r).toLowerCase(), cell: (r) => <span className="mon-two"><span className="mon-cell-clip">{who(r)}</span><small>{r.class ?? DASH}</small></span> },
      {
        id: 'model', header: 'Model · route', sort: (r) => r.model ?? '',
        cell: (r) => (
          <span className="mon-source">
            <i className="mon-dot" style={{ background: r.model ? colorFor(r.model) : 'var(--mp-series-other)' }} aria-hidden />
            <span className="mon-two"><span className="mon-cell-clip">{r.model ?? DASH}</span><small className="mp-mono">{r.route}</small></span>
          </span>
        ),
      },
      { id: 'wait', header: 'Queue wait', align: 'right', hideBelow: 1000, sort: (r) => r.queue_wait_ms, cell: (r) => formatDuration(r.queue_wait_ms) },
      { id: 'ttft', header: 'First token', align: 'right', hideBelow: 1000, sort: (r) => r.ttft_ms ?? -1, cell: (r) => (r.ttft_ms == null ? <span className="mp-muted">{DASH}</span> : formatDuration(r.ttft_ms)) },
      {
        id: 'prompt', header: 'Prompt / cached', align: 'right', hideBelow: 1000, sort: (r) => r.prompt_tokens,
        cell: (r) => <>{formatTokens(r.prompt_tokens)} <span className="mp-muted">/ {formatTokens(r.cached_tokens)}</span></>,
      },
      { id: 'output', header: 'Output', align: 'right', sort: (r) => r.output_tokens, cell: (r) => formatTokens(r.output_tokens) },
      { id: 'tps', header: 'Tok/s', align: 'right', hideBelow: 700, sort: (r) => r.tokens_per_s ?? -1, cell: (r) => (r.tokens_per_s == null ? <span className="mp-muted">{DASH}</span> : formatTokPerSec(r.tokens_per_s, false)) },
      { id: 'dur', header: 'Duration', align: 'right', hideBelow: 520, sort: (r) => r.duration_ms, cell: (r) => formatDuration(r.duration_ms) },
    ],
    [],
  );
  const t = d?.totals;
  return (
    <Panel
      id="requests"
      icon={<Zap size={17} />}
      iconTone="violet" title="Recent requests"
      subtitle={
        t && t.requests > 0
          ? `${formatInt(t.requests)} requests since ${orDash(t.since, (s) => formatDateTime(ms(s)))} · ${formatTokens(t.input_tokens)} prompt, ${formatTokens(t.cached_tokens)} cached, ${formatTokens(t.output_tokens)} output · ${formatInt(t.failed)} failed`
          : 'The newest calls to the language model API'
      }
      span={12}
      order={order}
      actions={
        <div className="mon-controls">
          <Input size="sm" className="mon-search" prefix={<Search size={13} />} placeholder="Search key, model, route" aria-label="Search requests" value={text} onChange={(e) => setText(e.target.value)} />
          <Segmented size="sm" aria-label="Filter by status" value={status} onChange={setStatus} options={STATUS_OPTS} />
        </div>
      }
    >
      {(x) =>
        !d ? (
          <PanelState loading={q.loading} error={q.error} rows={7} what="requests" />
        ) : (
          <div className="mon-stack mon-stack--tight">
            <Table
              columns={columns}
              rows={rows}
              rowKey={(r) => r.id}
              onRowClick={setOpen}
              dense
              initialSort={{ id: 'time', dir: 'desc' }}
              caption="Recent requests"
              maxHeight={x ? undefined : all ? 560 : 400}
              empty={text || status !== 'all' ? 'No request matches that filter' : 'No request yet. A chat or an API call shows up here as soon as it finishes.'}
            />
            <div className="mon-tablefoot">
              <span className="mp-muted">
                Showing {rows.length}{d.next_before != null ? ' newest' : ''}{text ? ' that match' : ''}
              </span>
              {(d.next_before != null || all) && (
                <Button size="sm" variant="ghost" onClick={() => setAll((v) => !v)}>
                  {all ? 'Show fewer' : 'Show the last 500'}
                </Button>
              )}
            </div>
            <Drawer open={!!open} onClose={() => setOpen(null)} title="Request detail" width={440}>
              {open && (
                <div className="mon-reqdetail">
                  <div className="mp-row mp-row--wrap">
                    <FinishPill r={open} />
                    <Badge size="sm">HTTP {open.status}</Badge>
                    {open.class && <Badge size="sm" tone="info">{open.class}</Badge>}
                    {open.stream && <Badge size="sm" outline>streamed</Badge>}
                  </div>
                  {open.error && <p className="mon-reqdetail__err" role="alert">{open.error}</p>}
                  <StackedBar
                    ariaLabel="Tokens in this request"
                    format={formatTokens}
                    labels
                    segments={[
                      { id: 'cached', label: 'Prompt, cached', value: open.cached_tokens, color: 'var(--mp-series-5)', variant: 'soft' },
                      { id: 'fresh', label: 'Prompt, fresh', value: Math.max(0, open.prompt_tokens - open.cached_tokens), color: 'var(--mp-series-3)' },
                      { id: 'out', label: 'Output', value: open.output_tokens, color: 'var(--mp-series-1)' },
                    ]}
                  />
                  <DescriptionList
                    items={[
                      ['Request', <code className="mon-code" key="id">{open.id}</code>],
                      ['When', `${formatDateTime(ms(open.time))} (${formatRelativeTime(ms(open.time))})`],
                      ['Who', who(open)],
                      ['Model', open.model ?? DASH],
                      ['Replica', open.replica ?? DASH],
                      ['Route', <code className="mon-code" key="r">{open.route}</code>],
                      ['Waited in queue', formatDuration(open.queue_wait_ms)],
                      ['Time to first token', open.ttft_ms == null ? 'Not a streamed answer' : formatDuration(open.ttft_ms)],
                      ['Speed', orDash(open.tokens_per_s, (v) => formatTokPerSec(v))],
                      ['Duration', formatDuration(open.duration_ms)],
                      ['Finish reason', open.finish_reason ?? DASH],
                      ...(open.batch_id ? [['Batch', open.batch_id] as [string, string]] : []),
                    ]}
                  />
                  {has('admin') ? (
                    d.bodies_logged ? <Bodies key={open.id} r={open} /> : <p className="mp-muted mon-small">Prompts and answers are not stored on this server (Settings, Logging).</p>
                  ) : (
                    <p className="mp-muted mon-small">Prompts and answers are never shown here; only an owner can read stored bodies.</p>
                  )}
                </div>
              )}
            </Drawer>
          </div>
        )
      }
    </Panel>
  );
}

// ------------------------------------------------------------------ switch-over times

/** How long each model takes to swap in, aggregated from the switch log. */
export function SwitchTablePanel({ order }: { order?: number }) {
  const live = useLive();
  const q = useSwitches(live);
  const stats = useStable(q.data?.stats);
  const rows = stats ?? [];
  const slowest = Math.max(1, ...rows.map((r) => r.slowest_ms ?? 0));
  const columns: Column<MonitorSwitchStats>[] = useMemo(
    () => [
      {
        id: 'model', header: 'Model', sort: (r) => r.model.toLowerCase(),
        cell: (r) => <span className="mon-source"><i className="mon-dot" style={{ background: colorFor(r.model) }} aria-hidden /><span className="mp-truncate" data-switch-model={r.model} data-switch-count={r.count}>{r.model}</span></span>,
      },
      { id: 'count', header: 'Loads', align: 'right', sort: (r) => r.count, cell: (r) => <>{formatInt(r.count)}{r.failed > 0 && <span className="mon-bad"> · {r.failed} failed</span>}</> },
      { id: 'last', header: 'Last', align: 'right', sort: (r) => r.last_ms ?? -1, cell: (r) => orDash(r.last_ms, formatDuration) },
      {
        id: 'avg', header: 'Average', align: 'right', sort: (r) => r.avg_ms ?? -1,
        cell: (r) =>
          r.avg_ms == null ? <span className="mp-muted">{DASH}</span> : (
            <span className="mon-avg">
              <span className="mon-avg__bar" aria-hidden style={{ '--_a': (r.fastest_ms ?? r.avg_ms) / slowest, '--_b': (r.slowest_ms ?? r.avg_ms) / slowest, '--_m': r.avg_ms / slowest } as CSSProperties}><i /><b /></span>
              {formatDuration(r.avg_ms)}
            </span>
          ),
      },
      { id: 'min', header: 'Fastest', align: 'right', hideBelow: 700, sort: (r) => r.fastest_ms ?? -1, cell: (r) => orDash(r.fastest_ms, formatDuration) },
      { id: 'max', header: 'Slowest', align: 'right', hideBelow: 700, sort: (r) => r.slowest_ms ?? -1, cell: (r) => orDash(r.slowest_ms, formatDuration) },
      { id: 'unload', header: 'Making room', align: 'right', hideBelow: 1000, sort: (r) => r.unload_avg_ms ?? -1, cell: (r) => (r.unload_avg_ms == null ? <span className="mp-muted" title="The card was free every time">{DASH}</span> : formatDuration(r.unload_avg_ms)) },
      { id: 'load', header: 'Loading', align: 'right', hideBelow: 1000, sort: (r) => r.load_avg_ms ?? -1, cell: (r) => orDash(r.load_avg_ms, formatDuration) },
      { id: 'gpu', header: 'Last GPU', hideBelow: 1300, cell: (r) => (r.last_gpu != null ? <Badge size="sm" outline>GPU {r.last_gpu}</Badge> : <span className="mp-muted">{DASH}</span>) },
      { id: 'cause', header: 'Last cause', hideBelow: 900, cell: (r) => <span className="mon-cause" title={r.last_cause}>{r.last_cause}</span> },
      { id: 'at', header: 'Last at', align: 'right', hideBelow: 520, sort: (r) => r.last_at, cell: (r) => <span title={formatDateTime(ms(r.last_at))}>{formatRelativeTime(ms(r.last_at))}</span> },
    ],
    [slowest],
  );
  return (
    <Panel
      id="switches"
      icon={<IconSwap size={18} />}
      iconTone="orchid" title="Model switch-over times"
      subtitle="How long each model takes to get onto a card: making room, then loading"
      value={q.data && q.data.failed > 0 ? <span className="mon-panel__value--sm mon-bad">{q.data.failed} failed</span> : undefined}
      span={12}
      order={order}
    >
      {!q.data ? (
        <PanelState loading={q.loading} error={q.error} rows={5} what="switch timings" />
      ) : rows.length === 0 ? (
        <Quiet icon={<IconSwap size={18} />} title="No model has been loaded yet">The first generator job makes the scheduler load a model; its timing is listed here from then on.</Quiet>
      ) : (
        <div data-testid="monitor-switch-table"><Table columns={columns} rows={rows} rowKey={(r) => r.model} dense initialSort={{ id: 'count', dir: 'desc' }} caption="Model switch-over times" /></div>
      )}
    </Panel>
  );
}

// ------------------------------------------------------------------ lifetime and savings

const SAVING_KINDS: { id: 'llm' | 'images' | 'assets_3d' | 'sounds' | 'video'; kind: ModelKind; label: string }[] = [
  { id: 'llm', kind: 'llm', label: 'Language model' },
  { id: 'images', kind: 'image', label: 'Images' },
  { id: 'assets_3d', kind: '3d', label: '3D assets' },
  { id: 'sounds', kind: 'sound', label: 'Sounds' },
  { id: 'video', kind: 'video', label: 'Video' },
];

/** Lifetime tokens and what the same work would have cost in the cloud. */
export function LifetimePanel({ order }: { order?: number }) {
  const live = useLive();
  const q = useQuery(['mon-lifetime'], (signal) => api.monitor.lifetime({ signal }), { refreshMs: live ? 30_000 : undefined });
  const d = useStable(q.data);
  const cur = d?.prices.currency ?? 'USD';
  const small = d ? d.savings.total < 100 : false;
  return (
    <Panel
      id="savings"
      icon={<IconTokens size={18} />}
      iconTone="gold" title="Lifetime tokens and savings"
      subtitle={d ? `Everything this machine has made since ${formatDateTime(ms(d.tokens.since))}` : 'Everything this machine has made'}
      span={12}
      tone="gold"
      className="mon-life-panel"
      order={order}
    >
      {!d ? (
        <PanelState loading={q.loading} error={q.error} rows={5} what="lifetime totals" />
      ) : (
        <div className="mon-life">
          <div className="mon-life__hero">
            <div className="mon-life__sparkles" aria-hidden>
              {Array.from({ length: 9 }, (_, i) => <i key={i} style={{ '--k': i } as CSSProperties} />)}
            </div>
            <div className="mon-life__art" aria-hidden><SuccessSlice /></div>
            <div className="mon-life__numbers">
              <div className="mp-eyebrow">Estimated savings</div>
              <div className="mon-life__money mp-display">
                {small ? <span>{formatCurrency(d.savings.total, cur)}</span> : <><span className="mon-life__cur">{cur === 'USD' ? '$' : `${cur} `}</span><Ticker value={Math.round(d.savings.total)} /></>}
              </div>
              <p className="mon-life__note">
                what the same work would cost at cloud prices. Electricity so far: <b className="mp-num">{formatCurrency(d.energy.cost, cur)}</b>{' '}
                ({formatNumber(d.energy.kwh, d.energy.kwh < 10 ? 2 : 0)} kWh at {formatCurrency(d.prices.electricity_per_kwh, cur)} per kWh, counted since {formatDateTime(ms(d.energy.since))}).
              </p>
              <div className="mon-life__net">
                <Badge tone="gold">{formatInt(d.tokens.requests)} LLM requests</Badge>
                <span className="mp-muted" title="Failed generator jobs only. Failed LLM requests are counted in the request list.">{formatInt(d.generators.jobs)} generator jobs{d.generators.failed ? `, ${formatInt(d.generators.failed)} failed` : ''}</span>
              </div>
            </div>
          </div>
          <div className="mon-life__tokens">
            <div className="mp-eyebrow">Lifetime tokens</div>
            <div className="mon-life__count mp-display"><Ticker value={d.tokens.total_tokens} /></div>
            {d.tokens.total_tokens > 0 ? (
              <StackedBar
                ariaLabel="Lifetime tokens by type"
                format={formatTokens}
                height={14}
                segments={[
                  { id: 'cached', label: 'Prompt, cached', value: d.tokens.cached_tokens, color: 'var(--mp-series-5)' },
                  { id: 'input', label: 'Prompt, fresh', value: d.tokens.input_tokens, color: 'var(--mp-series-3)' },
                  { id: 'output', label: 'Output', value: d.tokens.output_tokens, color: 'var(--mp-series-1)' },
                ]}
              />
            ) : (
              <p className="mon-small mp-muted">No token has been counted yet. The first chat starts the ledger.</p>
            )}
            <div className="mon-life__made">
              <span><b className="mp-num">{formatInt(d.generators.images)}</b> images{d.generators.cutouts ? <span className="mp-muted"> (+{formatInt(d.generators.cutouts)} cut-outs)</span> : null}</span>
              <span><b className="mp-num">{formatInt(d.generators.assets_3d)}</b> 3D assets</span>
              <span><b className="mp-num">{formatInt(d.generators.sounds)}</b> sounds{d.generators.speech ? <span className="mp-muted"> (+{formatInt(d.generators.speech)} speech)</span> : null}</span>
              <span><b className="mp-num">{formatInt(d.generators.videos)}</b> videos{d.generators.video_seconds > 0 ? <span className="mp-muted"> ({formatSeconds(d.generators.video_seconds)})</span> : null}</span>
            </div>
            {d.generators.jobs > 0 && (
              <p className="mon-small mp-muted" data-testid="lifetime-generators">
                Generators have run for {formatSeconds(d.generators.generation_seconds)} in all{d.generators.first ? `, the first job on ${formatDateTime(ms(d.generators.first))}` : ''}. Language model time is not part of that.
              </p>
            )}
            {d.baseline && (
              <p className="mon-small mp-muted">
                Includes {formatTokens(d.baseline.tokens)} tokens and {formatNumber(d.baseline.energy_kwh, 0)} kWh carried over from the earlier setup ({d.baseline.source}); exact counting began {formatDateTime(ms(d.tokens.exact_since))}.
              </p>
            )}
          </div>
          <div className="mon-life__kinds">
            <div className="mp-eyebrow">Where the savings come from</div>
            <div className="mon-savings">
              {SAVING_KINDS.map((k) => {
                const v = d.savings[k.id];
                const share = d.savings.total ? v / d.savings.total : 0;
                return (
                  <div key={k.id} className="mon-saving" title={`${Math.round(share * 100)}% of the savings`}>
                    <KindBadge kind={k.kind} size={34} />
                    <span className="mon-saving__label">{k.label}</span>
                    <b className="mp-num">{formatCurrency(v, cur)}</b>
                    <span className="mon-saving__bar" aria-hidden><i style={{ transform: `scaleX(${Math.max(0.01, share)})` }} /></span>
                  </div>
                );
              })}
            </div>
            <p className="mon-small mp-muted">
              Cloud prices used ({d.prices.llm_model}): {formatCurrency(d.prices.llm_input_per_m, cur)} in, {formatCurrency(d.prices.llm_cached_input_per_m, cur)} cached and {formatCurrency(d.prices.llm_output_per_m, cur)} out per
              million tokens; {formatCurrency(d.prices.image_each, cur)} an image, {formatCurrency(d.prices.asset_3d_each, cur)} a 3D asset, {formatCurrency(d.prices.sound_each, cur)} a sound, {formatCurrency(d.prices.video_per_second, cur)} a
              second of video. An owner can change them in Settings.
            </p>
          </div>
        </div>
      )}
    </Panel>
  );
}
