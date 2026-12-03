import { useState, type ReactNode } from 'react';
import { Link } from 'react-router';
import { ArrowRight, BellOff, BellRing, Bot, Check, Cog, HeartPulse, KeyRound, Lock, RotateCw, Server, ShieldAlert, TriangleAlert, User } from 'lucide-react';
import {
  AnimatedNumber, Badge, Button, ConfirmDialog, EmptyFleet, EmptyState, IconFleet, IconLlm, IconShield, IconTunnel, StatusPill, TunnelWormhole,
  formatDateTime, formatInt, formatMb, formatNumber, formatRelativeTime, formatSeconds, formatTokPerSec, formatTokens, useToast, type Column,
} from '@moonpie/ui';
import { Sparkline } from '@moonpie/ui/charts';
import { api, useQuery } from '../../api';
import type { AuditEntry, MonitorAlert, MonitorAlertRule, MonitorErrors, MonitorService } from '../../api';
import type { PoolSnapshot } from '@moonpie/shared';
import { useAuth } from '../../app/auth';
import { Kv, Panel, PanelState, Quiet, Table } from './Panel';
import { DASH, lineOf, ms, orDash, useLive, useMetric, useMon, useSection, useStable } from './store';

// ------------------------------------------------------------------ services

function serviceIcon(kind: string): ReactNode {
  if (kind.startsWith('llm') || kind === 'llama-server') return <IconLlm size={18} />;
  if (kind.startsWith('tunnel') || kind === 'cloudflared') return <IconTunnel size={18} />;
  if (kind.startsWith('worker')) return <Cog size={16} />;
  return <Server size={16} />;
}

/** Every child process the server starts and watches. */
export function ServicesPanel({ order }: { order?: number }) {
  const list = useSection('services');
  const { has } = useAuth();
  const admin = has('admin');
  const toast = useToast();
  const [target, setTarget] = useState<MonitorService | null>(null);
  if (!list) return null;
  const bad = list.filter((s) => s.state === 'failed' || s.state === 'backoff' || (!s.healthy && s.state !== 'stopped' && s.state !== 'starting')).length;
  const up = list.filter((s) => s.state === 'running').length;
  return (
    <Panel
      icon={<Server size={17} />}
      iconTone="mint" title="Service health"
      subtitle="Every process the server starts and watches (model workers, the tunnel)"
      value={list.length ? <span className="mon-panel__value--sm">{up} of {list.length} running{bad ? ` · ${bad} need attention` : ''}</span> : undefined}
      span={12}
      tone={bad ? 'rose' : undefined}
      order={order}
    >
      {list.length === 0 ? (
        <Quiet icon={<Server size={18} />} title="The server runs no child process right now">Model workers appear here when the scheduler starts them. An external model server is not a child: see its replica under Language model.</Quiet>
      ) : (
        <div className="mon-services">
          {list.map((s) => (
            <div key={s.id} className="mon-svc" data-state={s.healthy ? s.state : 'failed'}>
              <div className="mon-svc__head">
                <span className="mon-svc__icon" aria-hidden>{serviceIcon(s.kind)}</span>
                <div className="mon-svc__titles">
                  <span className="mon-svc__name" title={s.id}>{s.id}</span>
                  <span className="mon-svc__meta mp-num">
                    {s.kind}
                    {s.pid != null ? ` · pid ${s.pid}` : ' · no process'}
                    {s.model && ` · ${s.model}`}
                  </span>
                </div>
              </div>
              <dl className="mon-svc__stats mp-num">
                <div><dt>Uptime</dt><dd>{orDash(s.uptime_s, formatSeconds)}</dd></div>
                <div><dt>Restarts</dt><dd data-warn={s.restarts > 0 || undefined}>{s.restarts}</dd></div>
                <div><dt>Memory</dt><dd>{orDash(s.rss_mb, (v) => formatMb(v))}</dd></div>
                <div><dt>Health</dt><dd data-warn={!s.healthy || undefined}>{s.healthy ? 'ok' : 'failing'}</dd></div>
              </dl>
              {s.last_exit && (
                <p className="mon-svc__err" title={formatDateTime(ms(s.last_exit.at))}>
                  <ShieldAlert size={12} aria-hidden /> Last exit {formatRelativeTime(ms(s.last_exit.at))}: {s.last_exit.signal ? `signal ${s.last_exit.signal}` : `code ${s.last_exit.code ?? DASH}`}
                </p>
              )}
              <div className="mon-svc__foot">
                <StatusPill status={s.state === 'backoff' ? 'failed' : s.state === 'unhealthy' ? 'warn' : s.state} size="sm" label={s.state === 'backoff' ? 'Restarting soon' : s.state === 'unhealthy' ? 'Unhealthy' : undefined} />
                {admin && (
                  <Button size="sm" variant="ghost" className="mon-svc__restart" icon={<RotateCw size={13} />} onClick={() => setTarget(s)}>
                    Restart
                  </Button>
                )}
              </div>
            </div>
          ))}
        </div>
      )}
      <ConfirmDialog
        open={!!target}
        onClose={() => setTarget(null)}
        onConfirm={async () => {
          if (!target) return;
          try {
            await api.services.restart(target.id);
            toast.ok(`Restarting ${target.id}`);
          } catch (e) {
            toast.error(`Could not restart ${target.id}`, e instanceof Error ? e.message : String(e));
          }
        }}
        title={`Restart ${target?.id ?? 'service'}?`}
        description="Work running in this process is interrupted. Queued jobs wait and run again once it is back."
        confirmLabel="Restart"
        danger
      />
    </Panel>
  );
}

// ------------------------------------------------------------------ tunnel

/** The public tunnel: whether it runs, and which hostnames reach this server. */
export function TunnelPanel({ order }: { order?: number }) {
  const t = useSection('tunnel');
  const { has } = useAuth();
  if (!t) return null;
  const state = !t.enabled && !t.running ? 'off' : t.running && (t.connections ?? 1) > 0 ? 'online' : t.running ? 'starting' : 'error';
  return (
    <Panel
      icon={<IconTunnel size={18} />}
      iconTone="ice" title="Tunnel"
      subtitle="Public hostnames and where they land"
      span={4}
      order={order}
      tone={state === 'error' ? 'rose' : undefined}
      actions={has('admin') ? <Link to="/settings/tunnel" className="mon-link">Settings <ArrowRight size={12} aria-hidden /></Link> : undefined}
    >
      {state === 'off' ? (
        <div className="mon-tunnel">
          <div className="mon-tunnel__hero" data-state="off">
            <div className="mon-tunnel__art" aria-hidden><TunnelWormhole /></div>
            <div className="mon-tunnel__text">
              <StatusPill status="off" label="Off" />
              <p className="mon-tunnel__msg">The tunnel is switched off. This server is reachable on your own network only.</p>
              <p className="mon-small mp-muted">{has('admin') ? 'Switch it on in Settings to publish hostnames through Cloudflare.' : 'An owner can switch it on in Settings.'}</p>
            </div>
          </div>
        </div>
      ) : (
        <div className="mon-tunnel">
          <div className="mon-tunnel__hero" data-state={state}>
            <div className="mon-tunnel__art" aria-hidden><TunnelWormhole /></div>
            <div className="mon-tunnel__text">
              <StatusPill status={state === 'online' ? 'online' : state === 'starting' ? 'starting' : 'failed'} label={state === 'online' ? 'Connected' : state === 'starting' ? 'Connecting' : 'Down'} />
              <p className="mon-tunnel__msg">
                {state === 'online' ? 'The tunnel is up.' : state === 'starting' ? 'cloudflared runs but has no edge connection yet.' : 'The tunnel is switched on but cloudflared is not running.'}
              </p>
              <p className="mon-small mp-muted mp-num">
                {orDash(t.connections, (n) => `${n} ${n === 1 ? 'connection' : 'connections'}`)}
                {t.uptime_s != null && ` · up ${formatSeconds(t.uptime_s)}`}
                {t.restarts > 0 && ` · ${t.restarts} ${t.restarts === 1 ? 'restart' : 'restarts'}`}
              </p>
            </div>
          </div>
          <ul className="mon-routes">
            {t.hostnames.map((r) => (
              <li key={r.hostname} className="mon-route">
                <span className="mon-route__dot" data-ok={r.reachable === true || undefined} data-unknown={r.reachable == null || undefined} aria-hidden />
                <div className="mon-route__text">
                  <span className="mon-route__host mp-truncate">{r.hostname}</span>
                  <span className="mon-route__to mp-truncate">
                    <ArrowRight size={11} aria-hidden /> <span className="mp-mono">{r.service ? r.service.replace(/^https?:\/\//, '') : DASH}</span>
                  </span>
                </div>
                <div className="mon-route__tags">
                  <span className="mon-route__state" title={r.checked_at != null ? `Checked ${formatRelativeTime(ms(r.checked_at))}${r.status != null ? `, HTTP ${r.status}` : ''}` : 'The reachability check is off (monitor.tunnel_check)'}>
                    {r.reachable == null ? 'Not checked' : r.reachable ? 'Reachable' : 'Unreachable'}
                  </span>
                </div>
              </li>
            ))}
            {t.hostnames.length === 0 && <li className="mp-muted mon-small">cloudflared reports no public hostname yet.</li>}
          </ul>
        </div>
      )}
    </Panel>
  );
}

// ------------------------------------------------------------------ fleet

function FleetSpark() {
  const tokens = useMetric('fleet.tokens_per_s');
  const data = lineOf(tokens, 'fleet.tokens_per_s');
  return <Sparkline data={data} length={data.length} version={tokens.version} color="var(--mp-series-7)" height={72} area dot pulse min={0} ariaLabel="Agent tokens per second" />;
}

/** Server-side agent sessions and fleets at a glance. */
export function FleetPanel({ order }: { order?: number }) {
  const f = useSection('fleet');
  const { has } = useAuth();
  if (!f) return null;
  const quiet = f.fleets_running === 0 && f.sessions_running === 0 && f.sessions_waiting === 0 && f.sessions_awaiting_permission === 0;
  return (
    <Panel
      id="fleet"
      icon={<IconFleet size={18} />}
      iconTone="orchid" title="Agent activity"
      subtitle="Agent sessions working on the server right now"
      span={4}
      order={order}
      actions={has('agents') ? <Link to="/agents/fleets" className="mon-link">Fleet board <ArrowRight size={12} aria-hidden /></Link> : undefined}
    >
      {!f.available ? (
        <Quiet icon={<IconFleet size={18} />} title="Agents are not part of this server">The agents module is not running here, so there are no sessions to count.</Quiet>
      ) : quiet ? (
        <EmptyState
          compact
          illustration={<EmptyFleet />}
          artWidth={150}
          title="No agent is running"
          description={<>{f.sessions_total ? `${formatInt(f.sessions_total)} ${f.sessions_total === 1 ? 'session' : 'sessions'} so far, ${formatTokens(f.tokens_total)} tokens.` : 'No session has run yet.'} A session or fleet that starts shows up here.</>}
        />
      ) : (
        <div className="mon-stack mon-stack--tight">
          <div className="mon-fleet">
            <div className="mon-fleet__n"><b className="mp-num"><AnimatedNumber value={f.fleets_running} /></b><span>fleets</span></div>
            <div className="mon-fleet__n" data-tone="accent"><b className="mp-num"><AnimatedNumber value={f.sessions_running} /></b><span>running</span></div>
            <div className="mon-fleet__n" data-tone="gold"><b className="mp-num"><AnimatedNumber value={f.sessions_waiting} /></b><span>waiting</span></div>
            <div className="mon-fleet__n" data-tone={f.sessions_awaiting_permission ? 'warn' : undefined}><b className="mp-num"><AnimatedNumber value={f.sessions_awaiting_permission} /></b><span>need you</span></div>
          </div>
          <div className="mon-fleet__spark">
            <div className="mon-subhead mon-subhead--row">
              <span>Agent tokens per second · {formatInt(f.sessions_total)} sessions in all</span>
              <b className="mp-num">{formatTokPerSec(f.tokens_per_s)}</b>
            </div>
            <FleetSpark />
          </div>
        </div>
      )}
    </Panel>
  );
}

// ------------------------------------------------------------------ swarms

type SwarmRow = NonNullable<PoolSnapshot['swarms']>[number];
const SWARM_COLUMNS: Column<SwarmRow>[] = [
  { id: 'swarm', header: 'Swarm', cell: (s) => <span className="mp-mono">{s.swarm}</span> },
  { id: 'model', header: 'Model', cell: (s) => s.model },
  { id: 'sessions', header: 'Sessions', cell: (s) => `${s.running}/${s.size}${s.requested_size > s.size ? ` (asked ${s.requested_size})` : ''}` },
  { id: 'gpus', header: 'GPUs', cell: (s) => (s.gpus.length ? s.gpus.join(', ') : DASH) },
  { id: 'tps', header: 'Tokens/s', cell: (s) => formatTokPerSec(s.tokens_per_s), align: 'right' },
  { id: 'out', header: 'Out', cell: (s) => formatTokens(s.output_tokens), align: 'right' },
];

/** Swarms (requests with `X-MoonPie-Swarm`): sessions announced, GPUs in use, throughput. docs/SWARM.md. */
export function SwarmPanel({ order }: { order?: number }) {
  const { has } = useAuth();
  const live = useLive();
  const q = useQuery(['mon-swarms'], (signal) => api.pool.snapshot({ signal }), { refreshMs: live ? 5000 : undefined, enabled: has('monitor:read') });
  const swarms = q.data?.swarms ?? [];
  const llm = (q.data?.llm_replicas ?? []).filter((r) => r.type === 'llama-server');
  return (
    <Panel id="swarms" icon={<Bot size={16} />} iconTone="orchid" title="Swarms" subtitle="Agent swarms and the LLM replicas they run on" span={4} order={order}>
      {swarms.length === 0 ? (
        <Quiet icon={<Bot size={16} />} title="No swarm is running">
          {llm.length} LLM replica{llm.length === 1 ? '' : 's'} loaded ({llm.map((r) => `${r.model} on GPU ${r.gpu ?? 'CPU'}`).join(', ') || 'none'}). A client that sends X-MoonPie-Swarm shows up here.
        </Quiet>
      ) : (
        <div className="mon-stack mon-stack--tight">
        <div className="mon-subhead mon-subhead--row" data-testid="swarm-combined">
          <span>combined · {swarms.reduce((n, s) => n + s.running, 0)} sessions generating</span>
          <b className="mp-num"><AnimatedNumber value={swarms.reduce((n, s) => n + s.tokens_per_s, 0)} format={(v) => formatTokPerSec(v)} /></b>
        </div>
        <Table
          rows={swarms}
          rowKey={(s) => s.id}
          dense
          caption="Active swarms"
          columns={SWARM_COLUMNS}
        />
        </div>
      )}
    </Panel>
  );
}

// ------------------------------------------------------------------ audit

function actorIcon(actor: string): ReactNode {
  if (actor.startsWith('user:')) return <User size={13} />;
  if (actor.startsWith('key:')) return <KeyRound size={13} />;
  return <Bot size={13} />;
}

function detailText(d: AuditEntry['detail']): string {
  const parts: string[] = [];
  for (const [k, v] of Object.entries(d)) {
    if (v === null || v === undefined || v === '') continue;
    parts.push(`${k}: ${Array.isArray(v) ? v.join(', ') : typeof v === 'object' ? JSON.stringify(v) : String(v)}`);
  }
  return parts.join(' · ');
}

/** The latest security-relevant events. */
export function AuditPanel({ order }: { order?: number }) {
  const live = useLive();
  const q = useQuery(['mon-audit'], (signal) => api.monitor.audit({ limit: 10 }, { signal }), { refreshMs: live ? 10_000 : undefined });
  const { has } = useAuth();
  const items = useStable(q.data?.entries) ?? [];
  return (
    <Panel
      id="audit"
      icon={<IconShield size={18} />}
      iconTone="neutral" title="Audit feed"
      subtitle="Who did what, from where"
      span={8}
      order={order}
      actions={has('admin') ? <Link to="/settings/audit" className="mon-link">Full audit log <ArrowRight size={12} aria-hidden /></Link> : undefined}
    >
      {!q.data ? (
        <PanelState loading={q.loading} error={q.error} rows={6} what="audit events" />
      ) : items.length === 0 ? (
        <EmptyState compact icon={<IconShield size={22} />} tone="neutral" title="Nothing to report" description="Sign-ins, key changes and pool actions are listed here as they happen." />
      ) : (
        <ul className="mon-audit">
          {items.map((e) => {
            const detail = detailText(e.detail);
            return (
              <li key={e.id} className="mon-audit__row" data-ok={e.ok || undefined}>
                <span className="mon-audit__actor">
                  <span className="mon-audit__icon" aria-hidden>{actorIcon(e.actor)}</span>
                  <span className="mp-truncate" title={e.actor}>{e.actor_label ?? e.actor}</span>
                </span>
                <code className="mon-audit__action">{e.action}</code>
                <span className="mon-audit__target mp-truncate" title={detail || e.target || undefined}>
                  {e.target ?? ''}
                  {detail && <span className="mp-muted">{e.target ? ' · ' : ''}{detail}</span>}
                </span>
                {!e.ok && <Badge size="sm" tone="danger">Failed</Badge>}
                <span className="mon-audit__ip mp-mono">{e.ip ?? DASH}</span>
                <time className="mon-audit__time mp-num" dateTime={new Date(ms(e.time)).toISOString()} title={formatDateTime(ms(e.time))}>{formatRelativeTime(ms(e.time))}</time>
              </li>
            );
          })}
        </ul>
      )}
    </Panel>
  );
}

// ------------------------------------------------------------------ alerts

const SEVERITY_TONE = { info: 'info', warning: 'warn', critical: 'danger' } as const;

function AlertRow({ a }: { a: MonitorAlert }) {
  const firing = a.state === 'firing';
  return (
    <li className="mon-alert" data-severity={a.severity} data-state={a.state}>
      <span className="mon-alert__icon" aria-hidden>{firing ? <BellRing size={15} /> : <Check size={15} />}</span>
      <div className="mon-alert__text">
        <span className="mon-alert__title">{a.title}</span>
        <span className="mon-alert__msg">{a.message}</span>
      </div>
      <Badge size="sm" tone={firing ? SEVERITY_TONE[a.severity] : 'neutral'}>{firing ? a.severity : 'resolved'}</Badge>
      <time className="mon-alert__time mp-num" title={formatDateTime(ms(a.fired_at))}>
        {firing ? `since ${formatRelativeTime(ms(a.fired_at)).replace(' ago', '')}` : `ended ${formatRelativeTime(ms(a.resolved_at ?? a.fired_at))}`}
      </time>
    </li>
  );
}

/** Alerts firing now (live from the stream), what happened lately, and the rules behind them. */
export function AlertsPanel({ order }: { order?: number }) {
  const alerts = useSection('alerts');
  const live = useLive();
  const q = useQuery(['mon-alerts'], (signal) => api.monitor.alerts({ signal }), { refreshMs: live ? 30_000 : undefined });
  if (!alerts) return null;
  const firing = alerts.filter((a) => a.state === 'firing');
  const recent = alerts.filter((a) => a.state !== 'firing');
  const critical = firing.some((a) => a.severity === 'critical');
  const rules = q.data?.rules ?? [];
  const history = (q.data?.history ?? []).filter((h) => !alerts.some((a) => a.id === h.id && a.fired_at === h.fired_at));
  const ruleColumns: Column<MonitorAlertRule>[] = [
    { id: 'rule', header: 'Rule', wrap: true, cell: (r) => <span className="mon-two mon-rule"><span>{r.title}</span><small>{r.description}</small></span> },
    { id: 'sev', header: 'Severity', cell: (r) => <Badge size="sm" tone={SEVERITY_TONE[r.severity]} outline>{r.severity}</Badge> },
    { id: 'thr', header: 'Threshold', align: 'right', hideBelow: 700, cell: (r) => (r.threshold == null ? <span className="mp-muted">{DASH}</span> : <span className="mp-num">{formatNumber(r.threshold, 0)} {r.unit ?? ''}</span>) },
    { id: 'for', header: 'Must hold for', align: 'right', hideBelow: 900, cell: (r) => <span className="mp-num">{r.for_s ? formatSeconds(r.for_s) : 'at once'}</span> },
    { id: 'on', header: 'State', align: 'right', cell: (r) => (r.enabled ? <span className="mp-muted">on</span> : <Badge size="sm">off</Badge>) },
  ];
  return (
    <Panel
      id="alert-list"
      icon={firing.length ? <BellRing size={17} /> : <BellOff size={17} />}
      iconTone={critical ? 'danger' : firing.length ? 'warn' : 'ok'}
      title="Alerts"
      subtitle="Conditions the server watches for, live"
      value={<span className="mon-panel__value--sm">{firing.length ? `${firing.length} firing` : 'all clear'}</span>}
      tone={critical ? 'rose' : firing.length ? 'gold' : undefined}
      span={6}
      order={order}
    >
      {(x) => (
        <div className="mon-stack mon-stack--tight">
          {firing.length === 0 ? (
            <div className="mon-clear" data-testid="monitor-alerts-clear">
              <span className="mon-clear__icon" aria-hidden><Check size={18} /></span>
              <div>
                <div className="mon-quiet__t">Nothing is firing</div>
                <div className="mon-quiet__d">{rules.length ? `${rules.filter((r) => r.enabled).length} rules are watching GPUs, disks, memory, services, queues and sign-ins.` : 'The server is watching GPUs, disks, memory, services, queues and sign-ins.'}</div>
              </div>
            </div>
          ) : (
            <ul className="mon-alerts" data-testid="monitor-alerts-firing" aria-label="Alerts firing now">{firing.map((a) => <AlertRow key={a.id} a={a} />)}</ul>
          )}
          {(recent.length > 0 || (x && history.length > 0)) && (
            <>
              <div className="mon-subhead">{x ? 'Earlier' : 'Resolved in the last hour'}</div>
              <ul className="mon-alerts" aria-label="Past alerts">
                {recent.map((a) => <AlertRow key={`${a.id}:${a.fired_at}`} a={a} />)}
                {x && history.slice(0, 60).map((a, i) => <AlertRow key={`h${i}:${a.id}:${a.fired_at}:${a.state}`} a={a} />)}
              </ul>
            </>
          )}
          {x &&
            (q.data ? (
              <>
                <div className="mon-subhead mon-subhead--row">
                  <span>Rules</span>
                  <b>{q.data.webhook_configured ? 'A webhook is called on every change' : 'No webhook is set'}</b>
                </div>
                <div data-testid="monitor-alert-rules"><Table columns={ruleColumns} rows={rules} rowKey={(r) => r.id} dense caption="Alert rules" /></div>
              </>
            ) : (
              <PanelState loading={q.loading} error={q.error} rows={4} what="alert rules" />
            ))}
          {!x && <p className="mon-small mp-muted">Expand for the rules{q.data && q.data.history.length ? ` and the last ${q.data.history.length} changes` : ''}.</p>}
        </div>
      )}
    </Panel>
  );
}

// ------------------------------------------------------------------ collector health

const COLLECTOR_WORD: Record<string, string> = {
  gpu: 'GPUs (nvidia-smi)', host: 'Host (/proc)', power: 'Power sensors', llm: 'Language model counters', pool: 'GPU scheduler', generators: 'Generator jobs',
  services: 'Services', tunnel: 'Tunnel', fleet: 'Agents', agents: 'Agents', auth: 'Sign-ins', store: 'Sample storage', storage: 'Sample storage', alerts: 'Alerts',
};

/** Whether each collector behind this page has fresh data, and why not when it does not. */
export function HealthPanel({ order }: { order?: number }) {
  const health = useSection('health');
  const interval = useMon((m) => m.snapshot?.interval_s ?? null);
  if (!health) return null;
  const bad = health.filter((h) => !h.ok);
  const noted = health.filter((h) => h.ok && h.note);
  return (
    <Panel
      id="health"
      icon={<HeartPulse size={17} />}
      iconTone="mint" title="Monitor health"
      subtitle="Where these numbers come from, and which source is missing"
      value={<span className="mon-panel__value--sm">{bad.length ? `${bad.length} of ${health.length} degraded` : `${health.length} sources ok`}</span>}
      tone={bad.length ? 'gold' : undefined}
      span={6}
      order={order}
    >
      <div className="mon-stack mon-stack--tight">
        <ul className="mon-health">
          {[...bad, ...noted, ...health.filter((h) => h.ok && !h.note)].map((h) => (
            <li key={h.collector} className="mon-health__row" data-ok={h.ok || undefined}>
              <span className="mon-health__dot" aria-hidden />
              <span className="mon-health__name">{COLLECTOR_WORD[h.collector] ?? h.collector}</span>
              <span className="mon-health__note" title={h.note ?? undefined}>
                {h.note ?? (h.ok ? 'fresh' : 'no data')}
                {!h.ok && h.last_ok_at != null && ` · last good ${formatRelativeTime(ms(h.last_ok_at))}`}
              </span>
              {!h.ok && <TriangleAlert size={13} className="mon-health__warn" aria-label="degraded" />}
            </li>
          ))}
          {health.length === 0 && <li className="mp-muted mon-small">The server reports no collector.</li>}
        </ul>
        <p className="mon-small mp-muted">A source that cannot be read shows a dash on this page, never a zero. {interval != null && `The server samples every ${interval} s while this page is open.`}</p>
      </div>
    </Panel>
  );
}

// ------------------------------------------------------------------ sign-ins and errors

type RouteRow = MonitorErrors['by_route'][number];
const ROUTE_COLUMNS: Column<RouteRow>[] = [
  { id: 'route', header: 'Route', cell: (r) => <code className="mon-code">{r.route}</code> },
  { id: 'req', header: 'Requests', align: 'right', sort: (r) => r.requests, cell: (r) => formatInt(r.requests) },
  { id: '4xx', header: 'Refused (4xx)', align: 'right', sort: (r) => r.errors_4xx, cell: (r) => (r.errors_4xx ? <span className="mon-warn">{formatInt(r.errors_4xx)}</span> : <span className="mp-muted">0</span>) },
  { id: '5xx', header: 'Failed (5xx)', align: 'right', sort: (r) => r.errors_5xx, cell: (r) => (r.errors_5xx ? <span className="mon-bad">{formatInt(r.errors_5xx)}</span> : <span className="mp-muted">0</span>) },
];

/** Failed sign-ins, rejected keys, rate limiting, and which routes answer with errors. */
export function SecurityPanel({ order }: { order?: number }) {
  const auth = useSection('auth');
  const errors = useSection('errors');
  if (!auth || !errors) return null;
  const noisy = auth.failed_logins_5m + auth.rejected_credentials_5m >= 5 || auth.lockouts_1h > 0;
  const withErrors = errors.by_route.filter((r) => r.errors_4xx + r.errors_5xx > 0);
  return (
    <Panel
      id="security"
      icon={<Lock size={16} />}
      iconTone="info" title="Sign-ins and errors"
      subtitle="Refused credentials, rate limiting and failing routes, last 5 minutes and last hour"
      value={<span className="mon-panel__value--sm">{formatInt(errors.requests_5m)} requests · {formatInt(errors.errors_5m)} errors</span>}
      tone={noisy ? 'rose' : undefined}
      span={6}
      order={order}
    >
      {(x) => (
        <div className="mon-stack mon-stack--tight">
          <div className="mon-kvgrid mon-kvgrid--4">
            <Kv label="Failed sign-ins" hint={`${formatInt(auth.failed_logins_1h)} this hour`}>{formatInt(auth.failed_logins_5m)}</Kv>
            <Kv label="Rejected keys" hint={`${formatInt(auth.rejected_credentials_1h)} this hour`}>{formatInt(auth.rejected_credentials_5m)}</Kv>
            <Kv label="Rate limited" hint={`${formatInt(auth.rate_limit_hits_total)} since start`}>{formatInt(auth.rate_limit_hits_5m)}</Kv>
            <Kv label="Signed in now" hint={auth.lockouts_1h ? `${auth.lockouts_1h} lockouts this hour` : 'no lockout this hour'}>{formatInt(auth.active_sessions)}</Kv>
          </div>
          {errors.by_route.length === 0 ? (
            <Quiet icon={<Check size={16} />} tone="ok" title="No route answered with an error in the last 5 minutes">Routes that refuse or fail requests are listed here, worst first.</Quiet>
          ) : (
            <Table columns={ROUTE_COLUMNS} rows={x ? errors.by_route : (withErrors.length ? withErrors : errors.by_route).slice(0, 6)} rowKey={(r) => r.route} dense caption="Requests and errors by route" maxHeight={x ? undefined : 240} />
          )}
        </div>
      )}
    </Panel>
  );
}
