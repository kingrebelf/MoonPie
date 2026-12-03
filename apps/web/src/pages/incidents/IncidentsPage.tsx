import { useEffect, useState, type ReactNode } from 'react';
import { Link, useSearchParams } from 'react-router';
import clsx from 'clsx';
import {
  BellOff, Bell, Cable, CheckCheck, ChevronDown, Database, FileText, Globe, HardDriveDownload, Network, RefreshCw, ScanSearch, ShieldCheck, Siren, X,
} from 'lucide-react';
import { Badge, Button, Callout, Card, EmptyState, IconButton, Meter, Segmented, Skeleton, formatDateTime, useToast } from '@moonpie/ui';
import { ApiError, api, invalidateQueries, useQuery } from '../../api';
import type { BandwidthStatus, WatchdogCheck, WatchdogIncident, WatchdogIncidentList, WatchdogMute, WatchdogStatus } from '../../api';
import { useAuth } from '../../app/auth';
import { Page } from '../../components/Page';
import { BrowserAlertsSwitch } from './BrowserAlerts';
import {
  CHECK_STATE_WORDS, MUTE_CHOICES, SEVERITY_WORDS, checkTone, clockText, instanceOf, mbps, muteFor, muteUntilText, severityTone, spanText, timeText,
} from './logic';
import './incidents.css';

type Filter = 'all' | 'open' | 'resolved';
type ListItem = WatchdogIncidentList['incidents'][number];

const said = (e: unknown, fallback: string): string => (e instanceof ApiError && e.isNetwork ? 'The server did not answer.' : e instanceof Error && e.message ? e.message.replace(/^./, (c) => c.toUpperCase()) : fallback);
const nowS = (): number => Date.now() / 1000;

/** Re-render every `ms`, so "since 19:57, 21 min" keeps counting. */
function useNow(ms = 30_000): number {
  const [now, setNow] = useState(nowS);
  useEffect(() => {
    const t = window.setInterval(() => setNow(nowS()), ms);
    return () => window.clearInterval(t);
  }, [ms]);
  return now;
}

/* ---------------- checks ---------------- */

export function ChecksGrid({ checks, mutes, now, adminOnly, busy, onMute, onUnmute }: {
  checks: readonly WatchdogCheck[];
  mutes: readonly WatchdogMute[];
  now: number;
  /** Why the mute buttons are off for this role, or false. */
  adminOnly: string | false;
  busy: string | null;
  onMute: (rule: string, minutes: number | null) => void;
  onUnmute: (id: string) => void;
}) {
  return (
    <ul className="inc-checks" data-testid="watchdog-checks" aria-label="Checks">
      {checks.map((c) => {
        const mute = muteFor(c.rule, mutes);
        const tone = checkTone(c);
        return (
          <li key={c.rule} className={clsx('inc-check', `inc-check--${tone}`)} data-testid={`check-${c.rule}`} data-state={c.state}>
            <div className="inc-check__head">
              <span className="inc-check__title">{c.title}</span>
              <Badge size="sm" tone={tone} dot>{CHECK_STATE_WORDS[c.state]}</Badge>
            </div>
            <div className="inc-check__meta">
              <span className="mp-mono">{c.rule}</span>
              <span>{SEVERITY_WORDS[c.severity]}</span>
            </div>
            {c.message && <p className="inc-check__msg">{c.message}</p>}
            {mute ? (
              <div className="inc-check__mute">
                <span className="mp-muted"><BellOff size={12} aria-hidden /> Muted {muteUntilText(mute, now)}{mute.id !== c.rule ? ` (${mute.id})` : ''}</span>
                <Button size="sm" variant="ghost" icon={<Bell size={13} />} disabled={!!adminOnly || busy !== null} title={adminOnly || undefined} data-testid={`unmute-${c.rule}`} onClick={() => onUnmute(mute.id)}>Unmute</Button>
              </div>
            ) : c.state !== 'off' && (
              <div className="inc-check__mute" role="group" aria-label={`Mute ${c.title}`}>
                <span className="mp-muted"><BellOff size={12} aria-hidden /> Mute</span>
                {MUTE_CHOICES.map((m) => (
                  <Button key={m.label} size="sm" variant="ghost" disabled={!!adminOnly || busy !== null} title={adminOnly || `No notifications from this check ${m.minutes === null ? 'until you unmute it' : `for ${m.label}`}`} data-testid={`mute-${c.rule}-${m.minutes ?? 'forever'}`} onClick={() => onMute(c.rule, m.minutes)}>{m.label}</Button>
                ))}
              </div>
            )}
          </li>
        );
      })}
    </ul>
  );
}

/* ---------------- the timeline ---------------- */

export function IncidentRow({ incident, now, selected, onSelect }: { incident: ListItem; now: number; selected: boolean; onSelect: (id: string) => void }) {
  const instance = instanceOf(incident);
  return (
    <li>
      <button
        type="button" className={clsx('inc-row', `inc-row--${severityTone(incident.severity)}`, incident.state === 'open' && 'inc-row--open', selected && 'inc-row--selected')}
        aria-current={selected ? 'true' : undefined} data-testid={`incident-${incident.id}`} data-state={incident.state} onClick={() => onSelect(incident.id)}
      >
        <span className="inc-row__rail" aria-hidden />
        <span className="inc-row__main">
          <span className="inc-row__top">
            <Badge size="sm" tone={severityTone(incident.severity)}>{SEVERITY_WORDS[incident.severity]}</Badge>
            {incident.state === 'open' ? <Badge size="sm" tone="danger" outline pulse>Open</Badge> : <Badge size="sm" tone="ok" outline>Resolved</Badge>}
            {incident.acknowledged_at !== null && incident.state === 'open' && <Badge size="sm" tone="neutral" icon={<CheckCheck size={11} />}>Acknowledged</Badge>}
          </span>
          <span className="inc-row__title">{incident.title}{instance && <span className="inc-row__instance"> ({instance})</span>}</span>
          <span className="inc-row__msg">{incident.message}</span>
          <span className="inc-row__time mp-num">{timeText(incident, now)}</span>
        </span>
      </button>
    </li>
  );
}

function resultTone(result: string): 'ok' | 'danger' | 'warn' | 'neutral' {
  if (result.startsWith('sent')) return 'ok';
  if (result.startsWith('failed')) return 'danger';
  if (result.startsWith('held')) return 'warn';
  return 'neutral';
}

/* ---------------- the detail ---------------- */

export function IncidentDetail({ incident, now, adminOnly, canReadLogs, busy, onAck, onClose }: {
  incident: WatchdogIncident;
  now: number;
  adminOnly: string | false;
  /** The Logs page is for the owner: request ids link there only then. */
  canReadLogs: boolean;
  busy: boolean;
  onAck: () => void;
  onClose?: () => void;
}) {
  const instance = instanceOf(incident);
  const facts: [string, ReactNode][] = [
    ['What', incident.message],
    ['Since', incident.state === 'resolved' && incident.resolved_at !== null
      ? <>{formatDateTime(incident.opened_at * 1000)} to {clockText(incident.resolved_at)}, lasted {spanText(incident.resolved_at - incident.opened_at)}</>
      : <>{formatDateTime(incident.opened_at * 1000)}, {spanText(now - incident.opened_at)} ago</>],
    ['Likely cause', incident.cause ?? <span className="mp-muted">Not known yet.</span>],
    ['What to do', incident.action ?? <span className="mp-muted">No advice for this one.</span>],
  ];
  return (
    <Card className={clsx('inc-detail', `inc-detail--${severityTone(incident.severity)}`)} data-testid="incident-detail" data-id={incident.id}>
      <header className="inc-detail__head">
        <div className="mp-grow">
          <div className="inc-row__top">
            <Badge size="sm" tone={severityTone(incident.severity)}>{SEVERITY_WORDS[incident.severity]}</Badge>
            {incident.state === 'open' ? <Badge size="sm" tone="danger" outline pulse>Open</Badge> : <Badge size="sm" tone="ok" outline>Resolved</Badge>}
          </div>
          <h2 className="inc-detail__title">{incident.title}{instance && <span className="inc-row__instance"> ({instance})</span>}</h2>
        </div>
        {onClose && <IconButton label="Close" size="sm" onClick={onClose}><X size={15} /></IconButton>}
      </header>

      <dl className="inc-facts" data-testid="incident-facts">
        {facts.map(([k, v]) => (
          <div key={k} className="inc-facts__row" data-fact={k}>
            <dt>{k}</dt>
            <dd>{v}</dd>
          </div>
        ))}
      </dl>

      <div className="inc-ack">
        {incident.acknowledged_at !== null ? (
          <span className="mp-muted" data-testid="incident-acked"><CheckCheck size={14} aria-hidden /> Acknowledged by {incident.acknowledged_by ?? 'someone'} at {clockText(incident.acknowledged_at)}. No more reminders.</span>
        ) : incident.state === 'open' ? (
          <>
            <Button size="sm" variant="primary" icon={<CheckCheck size={14} />} loading={busy} disabled={!!adminOnly} title={adminOnly || undefined} data-testid="incident-ack" onClick={onAck}>Acknowledge</Button>
            <span className="mp-muted">Stops the reminders. It still resolves by itself when the check passes.</span>
          </>
        ) : null}
      </div>

      {incident.request_ids.length > 0 && (
        <section className="inc-sub" data-testid="incident-requests">
          <h3>Request ids</h3>
          <div className="inc-chips">
            {incident.request_ids.map((id) => canReadLogs
              ? <Link key={id} className="inc-chip mp-mono" to={`/logs?q=${encodeURIComponent(id)}`} title="Find it in the logs"><ScanSearch size={12} aria-hidden /> {id}</Link>
              : <code key={id} className="inc-chip mp-mono">{id}</code>)}
          </div>
        </section>
      )}

      <section className="inc-sub" data-testid="incident-excerpts">
        <h3>Log excerpts</h3>
        {incident.excerpts.length === 0 ? <p className="mp-muted inc-note">No log lines were kept with this incident.</p> : incident.excerpts.map((x, i) => (
          <figure key={`${x.source}-${i}`} className="inc-log" data-source={x.source}>
            <figcaption><FileText size={12} aria-hidden /> {x.source}<span className="mp-muted"> · {x.lines.length} {x.lines.length === 1 ? 'line' : 'lines'}</span></figcaption>
            <pre className="mp-mono" tabIndex={0}>{x.lines.join('\n')}</pre>
          </figure>
        ))}
      </section>

      <section className="inc-sub" data-testid="incident-deliveries">
        <h3>Notifications sent</h3>
        {incident.deliveries.length === 0 ? <p className="mp-muted inc-note">Nothing was sent for this incident.</p> : (
          <ul className="inc-deliveries">
            {incident.deliveries.map((d, i) => (
              <li key={i} className="inc-delivery" data-channel={d.channel}>
                <span className="inc-delivery__channel">{d.channel}</span>
                <span className="mp-muted">{d.event}</span>
                <span className="mp-num mp-muted">{formatDateTime(d.at * 1000)}</span>
                <Badge size="sm" tone={resultTone(d.result)}>{d.result}</Badge>
              </li>
            ))}
          </ul>
        )}
      </section>

      {Object.keys(incident.details).length > 0 && (
        <details className="inc-raw">
          <summary><ChevronDown size={13} aria-hidden /> Raw details</summary>
          <pre className="mp-mono">{JSON.stringify(incident.details, null, 2)}</pre>
        </details>
      )}
    </Card>
  );
}

/* ---------------- probes ---------------- */

function ProbeCard({ icon, title, children, testId, tone }: { icon: ReactNode; title: ReactNode; children: ReactNode; testId: string; tone?: 'ok' | 'warn' | 'danger' }) {
  return (
    <Card className={clsx('inc-probe', tone && `inc-probe--${tone}`)} data-testid={testId} title={title} icon={icon}>
      {children}
    </Card>
  );
}

export function ProbesView({ status, bandwidth, now, canSeeDownloads }: { status: WatchdogStatus; bandwidth: BandwidthStatus | undefined; now: number; canSeeDownloads: boolean }) {
  const { probes } = status;
  const net = probes.network;
  const tunnel = probes.tunnel;
  const pct = net?.rx_pct ?? null;
  return (
    <div className="inc-probes">
      <ProbeCard icon={<Globe size={15} />} title="Public address" testId="probe-public" tone={probes.public.some((p) => p.ok === false) ? 'danger' : undefined}>
        {probes.public.length === 0 ? <p className="mp-muted inc-note">Not checked: the tunnel is off, or no public URL is set.</p> : (
          <ul className="inc-kv">
            {probes.public.map((p) => (
              <li key={p.url}>
                <span className="mp-truncate mp-mono" title={p.url}>{p.url}</span>
                <span>
                  {p.ok === null ? <Badge size="sm">Not yet</Badge> : p.ok ? <Badge size="sm" tone="ok">{p.status ?? 'OK'}{p.ms !== null ? ` · ${p.ms} ms` : ''}</Badge> : <Badge size="sm" tone="danger">{p.error ?? `HTTP ${p.status ?? '?'}`}</Badge>}
                  {p.failures_in_row > 0 && <span className="mp-muted"> {p.failures_in_row} failed in a row</span>}
                </span>
              </li>
            ))}
          </ul>
        )}
      </ProbeCard>

      <ProbeCard icon={<Cable size={15} />} title="Tunnel" testId="probe-tunnel" tone={tunnel && tunnel.ha_connections === 0 ? 'danger' : undefined}>
        {!tunnel ? <p className="mp-muted inc-note">No Cloudflare tunnel runs here.</p> : (
          <ul className="inc-kv">
            <li><span>Edge connections</span><b className="mp-num">{tunnel.ha_connections ?? '–'}</b></li>
            <li><span>Errors per minute</span><b className="mp-num">{tunnel.errors_per_min ?? '–'}</b></li>
            <li><span>Timeouts per minute</span><b className="mp-num">{tunnel.timeouts_per_min ?? '–'}</b></li>
            {!tunnel.metrics_ok && <li><span className="mp-muted">cloudflared metrics are not reachable; counts come from its log.</span></li>}
            {tunnel.last_error && <li><span className="mp-muted mp-mono inc-wrap">{tunnel.last_error}</span></li>}
          </ul>
        )}
      </ProbeCard>

      <ProbeCard icon={<Network size={15} />} title="Network" testId="probe-network" tone={pct !== null && pct >= 85 ? 'warn' : undefined}>
        {!net ? <p className="mp-muted inc-note">Not watched.</p> : (
          <>
            <div className="inc-net">
              <b className="mp-num">{mbps(net.rx_bps)}</b>
              <span className="mp-muted">down{pct !== null ? `, ${Math.round(pct)}% of the ${mbps(net.line_down_bps)} line` : ''}</span>
            </div>
            {pct !== null && <Meter value={pct / 100} label="Share of the line in use" />}
            <ul className="inc-kv">
              <li><span>Up</span><b className="mp-num">{mbps(net.tx_bps)}</b></li>
              {net.interface && <li><span>Interface</span><b className="mp-mono">{net.interface}</b></li>}
            </ul>
            {net.top.length > 0 && (
              <ul className="inc-top" data-testid="network-top" aria-label="Processes with the most connections">
                {net.top.map((p) => (
                  <li key={p.pid}>
                    <span className="mp-truncate mp-mono" title={`pid ${p.pid}`}>{p.name}</span>
                    {p.moonpie ? <Badge size="sm" tone="accent">Moon-Pie</Badge> : <span />}
                    <span className="mp-num mp-muted">{p.connections} conn.</span>
                  </li>
                ))}
              </ul>
            )}
          </>
        )}
      </ProbeCard>

      <ProbeCard icon={<ShieldCheck size={15} />} title="Certificates" testId="probe-certs" tone={probes.certs.some((c) => c.days_left < 7) ? 'danger' : undefined}>
        {probes.certs.length === 0 ? <p className="mp-muted inc-note">No certificate is watched.</p> : (
          <ul className="inc-kv">
            {probes.certs.map((c) => (
              <li key={c.source}>
                <span className="mp-truncate" title={c.subject ?? c.source}>{c.source}</span>
                <Badge size="sm" tone={c.days_left < 7 ? 'danger' : c.days_left < 21 ? 'warn' : 'ok'}>{c.days_left} days</Badge>
              </li>
            ))}
          </ul>
        )}
      </ProbeCard>

      <ProbeCard icon={<Database size={15} />} title="Database and GPUs" testId="probe-db" tone={!probes.db.ok ? 'danger' : undefined}>
        <ul className="inc-kv">
          <li><span>Database</span>{probes.db.ok ? <Badge size="sm" tone="ok">OK{probes.db.ms !== null ? ` · ${probes.db.ms} ms` : ''}</Badge> : <Badge size="sm" tone="danger">Failing</Badge>}</li>
          <li><span>Errors, last 5 min</span><b className="mp-num">{probes.db.errors_5m}</b></li>
          {probes.db.last_error && <li><span className="mp-muted mp-mono inc-wrap">{probes.db.last_error}</span></li>}
          <li><span>GPU Xid errors</span><b className="mp-num">{probes.xid.length}</b></li>
          {probes.xid.slice(0, 3).map((x) => <li key={`${x.at}-${x.code}`}><span className="mp-mono inc-wrap">Xid {x.code}{x.gpu ? ` on ${x.gpu}` : ''}, {spanText(now - x.at)} ago</span></li>)}
        </ul>
      </ProbeCard>

      {canSeeDownloads && (
        <ProbeCard icon={<HardDriveDownload size={15} />} title="Download guard" testId="probe-bandwidth">
          {!bandwidth ? <Skeleton height={48} radius={10} /> : (
            <>
              <div className="inc-net">
                <b className="mp-num">{mbps(bandwidth.current_bps)}</b>
                <span className="mp-muted">{bandwidth.limit_bps > 0 ? `of ${mbps(bandwidth.limit_bps)} allowed` : 'no cap'}</span>
              </div>
              {bandwidth.limit_bps > 0 && <Meter value={bandwidth.current_bps / bandwidth.limit_bps} label="Share of the download cap in use" />}
              <ul className="inc-kv">
                <li><span>Downloads running</span><b className="mp-num">{bandwidth.active}</b></li>
                <li><span>Connections allowed</span><b className="mp-num">{bandwidth.max_connections}</b></li>
              </ul>
              <p className="inc-note mp-muted">Moon-Pie's own downloads share this cap, so they never fill the line. <Link className="inc-link" to="/settings/models?tab=installed&setting=settings.models.download_max_mb_s">Change it</Link></p>
            </>
          )}
        </ProbeCard>
      )}
    </div>
  );
}

/* ---------------- the page ---------------- */

/** Page 1 then the older pages, each incident once (page 1 is fresher and wins). */
export function mergeIncidentPages<T extends { id: string }>(first: readonly T[], older: readonly T[]): T[] {
  const seen = new Set(first.map((i) => i.id));
  const out = [...first];
  for (const i of older) if (!seen.has(i.id)) { seen.add(i.id); out.push(i); }
  return out;
}

export default function IncidentsPage() {
  const { has, role } = useAuth();
  const admin = has('admin');
  const adminOnly: string | false = admin ? false : `Only the owner can change this. You are signed in as ${role ?? 'nobody'}.`;
  const toast = useToast();
  const now = useNow();
  const [params, setParams] = useSearchParams();
  const selected = params.get('id');
  const [filter, setFilter] = useState<Filter>('all');
  const [older, setOlder] = useState<{ items: ListItem[]; next: number | null } | null>(null);
  const [busy, setBusy] = useState<string | null>(null);
  const [loadingMore, setLoadingMore] = useState(false);

  const status = useQuery('watchdog-status', (signal) => api.watchdog.status({ signal }), { refreshMs: 15_000 });
  const list = useQuery(`watchdog-incidents:${filter}`, (signal) => api.watchdog.incidents(filter === 'all' ? { limit: 30 } : { state: filter, limit: 30 }, { signal }), { refreshMs: 30_000 });
  const detail = useQuery(`watchdog-incident:${selected ?? ''}`, (signal) => api.watchdog.incident(selected as string, { signal }), { enabled: !!selected, refreshMs: 30_000 });
  const bandwidth = useQuery('watchdog-bandwidth', (signal) => api.watchdog.bandwidth({ signal }), { enabled: admin, refreshMs: 5_000 });
  useEffect(() => setOlder(null), [filter]);
  // Page 1 is polled; the pages loaded with "Load more" are not. When page 1 moved on (new incidents pushed its last
  // one further down), the older pages start from a cursor that no longer meets it: drop them instead of showing a gap.
  const firstNext = list.data?.next_before;
  useEffect(() => setOlder(null), [firstNext]);

  const items = mergeIncidentPages(list.data?.incidents ?? [], older?.items ?? []);
  const next = older ? older.next : (list.data?.next_before ?? null);
  const select = (id: string | null): void => {
    const p = new URLSearchParams(params);
    if (id) p.set('id', id);
    else p.delete('id');
    setParams(p, { replace: false });
  };

  const act = async (key: string, run: () => Promise<unknown>, done: string | null, failed: string): Promise<void> => {
    setBusy(key);
    try {
      await run();
      invalidateQueries((k) => k.startsWith('watchdog'));
      if (done) toast.ok(done);
    } catch (e) {
      toast.error(failed, said(e, 'Try again.'));
    } finally {
      setBusy(null);
    }
  };
  const loadMore = async (): Promise<void> => {
    if (next === null) return;
    setLoadingMore(true);
    try {
      const page = await api.watchdog.incidents(filter === 'all' ? { limit: 30, before: next } : { state: filter, limit: 30, before: next });
      setOlder((o) => ({ items: [...(o?.items ?? []), ...page.incidents], next: page.next_before }));
    } catch (e) {
      toast.error('Older incidents did not load', said(e, 'Try again.'));
    } finally {
      setLoadingMore(false);
    }
  };

  const s = status.data;
  const open = s?.open_incidents ?? 0;
  return (
    <Page
      title="Incidents" icon={<Siren size={22} />} eyebrow="Run" className="inc-page"
      description="What the health watchdog checks, what went wrong, why, and who was told."
      actions={admin && (
        <Button variant="primary" icon={<RefreshCw size={15} />} loading={busy === 'run'} data-testid="watchdog-run" onClick={() => void act('run', async () => { const r = await api.watchdog.run(); return r; }, 'Checked just now', 'The check did not run')}>Check now</Button>
      )}
    >
      <div className="inc-summary" data-testid="incidents-summary">
        {s ? (
          <>
            <Badge tone={open > 0 ? 'danger' : 'ok'} pulse={open > 0} data-testid="open-count">{open === 0 ? 'No open incidents' : open === 1 ? '1 open incident' : `${open} open incidents`}</Badge>
            {s.last_run_at !== null && <span className="mp-muted">Last checked {spanText(now - s.last_run_at)} ago</span>}
            {s.quiet_now && <Badge tone="neutral">Quiet hours: notifications are held</Badge>}
          </>
        ) : <Skeleton width={220} height={22} radius={11} />}
        <span className="mp-grow" />
        <BrowserAlertsSwitch />
      </div>

      {s && !s.enabled && (
        <Callout tone="warn" title="The watchdog is off">
          Its checks do not run and nothing is sent. The monitor's own alerts still show here.{admin && <> Turn it on in <Link className="inc-link" to="/settings/notifications">Settings, Notifications</Link>.</>}
        </Callout>
      )}
      {status.error && !s && <Callout tone="danger" title="The watchdog did not answer">{status.error.message}</Callout>}

      <section className="inc-section" aria-labelledby="inc-checks-h">
        <h2 id="inc-checks-h" className="inc-h">Checks</h2>
        {s ? (
          <ChecksGrid
            checks={s.checks} mutes={s.mutes} now={now} adminOnly={adminOnly} busy={busy}
            onMute={(rule, minutes) => void act(`mute:${rule}`, () => api.watchdog.mute(rule, minutes), minutes === null ? 'Muted until you unmute it' : `Muted for ${spanText(minutes * 60)}`, 'It was not muted')}
            onUnmute={(id) => void act(`unmute:${id}`, () => api.watchdog.unmute(id), 'Unmuted', 'It was not unmuted')}
          />
        ) : <Skeleton height={120} radius={16} />}
      </section>

      <section className={clsx('inc-split', selected && 'inc-split--detail')} aria-label="Incidents">
        <div className="inc-timeline">
          <div className="inc-timeline__head">
            <h2 className="inc-h">Timeline</h2>
            <Segmented<Filter> size="sm" aria-label="Show" value={filter} onChange={setFilter} options={[{ value: 'all', label: 'All' }, { value: 'open', label: 'Open' }, { value: 'resolved', label: 'Resolved' }]} />
          </div>
          {list.loading && !list.data ? <Skeleton height={180} radius={16} /> : list.error && !list.data ? (
            <Callout tone="danger" title="The incidents did not load">{list.error.message}</Callout>
          ) : items.length === 0 ? (
            <EmptyState compact icon={<ShieldCheck size={22} />} title={filter === 'open' ? 'Nothing is wrong right now' : 'No incidents yet'} description="When a check fails, the incident shows here with its likely cause and log lines." />
          ) : (
            <ul className="inc-list" data-testid="incidents-list">
              {items.map((i) => <IncidentRow key={i.id} incident={i} now={now} selected={i.id === selected} onSelect={select} />)}
            </ul>
          )}
          {next !== null && items.length > 0 && <Button size="sm" variant="ghost" loading={loadingMore} data-testid="incidents-more" onClick={() => void loadMore()}>Load more</Button>}
        </div>
        {selected && (
          <div className="inc-side">
            {detail.data && detail.data.id === selected ? (
              <IncidentDetail
                incident={detail.data} now={now} adminOnly={adminOnly} canReadLogs={admin} busy={busy === 'ack'} onClose={() => select(null)}
                onAck={() => void act('ack', () => api.watchdog.ack(selected), 'Acknowledged. No more reminders for it.', 'It was not acknowledged')}
              />
            ) : detail.error ? (
              <Callout tone="danger" title="This incident did not load" action={<IconButton label="Close" size="sm" onClick={() => select(null)}><X size={15} /></IconButton>}>
                {detail.error instanceof ApiError && detail.error.status === 404 ? 'It is not on this server any more.' : detail.error.message}
              </Callout>
            ) : <Skeleton height={320} radius={16} />}
          </div>
        )}
      </section>

      {s && (
        <section className="inc-section" aria-labelledby="inc-probes-h">
          <h2 id="inc-probes-h" className="inc-h">Latest readings</h2>
          <ProbesView status={s} bandwidth={bandwidth.data} now={now} canSeeDownloads={admin} />
        </section>
      )}
    </Page>
  );
}
