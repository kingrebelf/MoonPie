import { useCallback, useEffect, useMemo, useState, type ReactNode } from 'react';
import { AnimatePresence, motion } from 'motion/react';
import { Activity, AlertTriangle, BarChart3, CalendarClock, Clock, Globe2, Image as ImageIcon, Layers, ListTree, Pencil, PlugZap, Power, RefreshCw, Save, ShieldAlert, Trash2, User } from 'lucide-react';
import {
  AnimatedNumber, Badge, Button, Callout, DataTable, Drawer, EmptyState, EmptySearch, ErrorCrumbs, Field, IconKey, IconTokens, Meter, Segmented, Select, Skeleton,
  StatusPill, Tabs, Tooltip, formatDateTime, formatDuration, formatInt, formatNumber, formatRelativeTime, formatTimeTick, formatTokens, useToast,
  type Column,
} from '@moonpie/ui';
import { ChartFrame, StackedBars } from '@moonpie/ui/charts';
import {
  ROLE_SCOPES, api, invalidateQueries, useMutation, useQuery,
  type ApiKey, type KeyUsage, type MonitorRequestRow, type Scope, type UsageRange, type User as UserRecord,
} from '../../api';
import { useAuth } from '../../app/auth';
import { BASE_HINT, BaseUrlField, GeneratorEndpoints, HandoffCard, SnippetTabs, baseUrlLabel, handoffOptions, useBaseUrls } from './ConnectClient';
import { keyErrorText, type ConnectModels } from './CreateKeyDialog';
import { FormIdentity, FormLimits, FormModels, FormNetwork, FormScopes, ScopeChips, type ModelOption } from './KeyForm';
import type { KeyAction } from './KeyActions';
import { PRIORITY_META, creatorText, draftFromKey, draftToBody, expiryText, keyStatus, maskedKey, ms, validateDraft, type KeyDraft } from './keyMeta';

type DetailTab = 'usage' | 'requests' | 'settings' | 'connect';

const RANGE_LABEL: Record<UsageRange, string> = { '1h': 'the last hour', '24h': 'the last 24 hours', '7d': 'the last 7 days', '30d': 'the last 30 days' };
const lim = (v: number, f: (n: number) => string = formatInt): string => (v === 0 ? 'Unlimited' : f(v));

function MiniStat({ icon, label, value, format, tone, testId }: { icon: ReactNode; label: string; value: number; format: (v: number) => string; tone?: 'danger'; testId?: string }) {
  return (
    <div className="keys-mini" data-tone={tone} data-testid={testId} data-value={value}>
      <span className="keys-mini__icon" aria-hidden>{icon}</span>
      <span className="keys-mini__label">{label}</span>
      <AnimatedNumber className="keys-mini__value" value={value} format={format} />
    </div>
  );
}

export function QuotaMeter({ label, used, quota, format, compact }: { label: string; used: number | undefined; quota: number; format: (v: number) => string; compact?: boolean }) {
  if (quota === 0) {
    return compact ? null : (
      <div className="keys-quota keys-quota--none">
        <span className="keys-quota__label">{label}</span>
        <span className="mp-muted">{used === undefined ? 'No quota' : `${format(used)} used · no quota`}</span>
      </div>
    );
  }
  const frac = used === undefined ? 0 : used / quota;
  const color = frac >= 1 ? 'var(--mp-danger)' : frac >= 0.8 ? 'var(--mp-warn)' : 'var(--mp-accent)';
  return (
    <div className="keys-quota" data-compact={compact || undefined}>
      <div className="keys-quota__head">
        <span className="keys-quota__label">{label}</span>
        <span className="keys-quota__nums mp-num">{used === undefined ? '…' : format(used)} <span className="mp-muted">/ {format(quota)}</span></span>
      </div>
      <Meter value={frac} color={color} label={`${label}: ${Math.round(frac * 100)}% used`} />
      {!compact && frac >= 0.8 && <span className="keys-quota__warn"><AlertTriangle size={12} aria-hidden /> {frac >= 1 ? 'Quota reached. Requests get 429 (quota_exceeded) until it resets.' : `${Math.round(frac * 100)}% used.`}</span>}
    </div>
  );
}

/** What the server says when it refuses or fails a request, in a few words. */
function failureLabel(r: Pick<MonitorRequestRow, 'status' | 'error' | 'finish_reason'>): string {
  if (r.status === 429) return /quota/i.test(r.error ?? '') ? 'Over quota' : 'Rate limited';
  if (r.status === 499 || r.finish_reason === 'cancelled') return 'Cancelled by the client';
  if (r.status === 503) return 'Queue full or model unavailable';
  if (r.status === 401) return 'Key refused';
  if (r.status === 403) return 'Not allowed';
  if (r.status >= 500) return 'Server or model error';
  return 'Refused';
}

function bucketName(stepS: number): string {
  if (stepS >= 86_400) return 'day';
  if (stepS >= 3600) return stepS === 3600 ? 'hour' : `${Math.round(stepS / 3600)} hours`;
  return stepS === 60 ? 'minute' : `${Math.round(stepS / 60)} minutes`;
}

/** The limits of the key as the server enforces them, with what happens when one is hit. */
function LimitStrip({ k }: { k: ApiKey }) {
  const items: { label: string; value: string; note: string }[] = [
    { label: 'Requests a minute', value: lim(k.rpm), note: 'Over it: 429 with Retry-After' },
    { label: 'Tokens a minute', value: lim(k.tpm, formatTokens), note: 'Over it: 429 with Retry-After' },
    { label: 'At the same time', value: lim(k.max_concurrent), note: 'Over it: the request waits in the queue' },
  ];
  return (
    <dl className="keys-limitstrip" aria-label="Rate limits of this key">
      {items.map((i) => (
        <div key={i.label} data-unlimited={i.value === 'Unlimited' || undefined}>
          <dt>{i.label}</dt>
          <dd className="mp-num">{i.value}</dd>
          <span>{i.value === 'Unlimited' ? 'No limit set' : i.note}</span>
        </div>
      ))}
    </dl>
  );
}

function UsageCharts({ k, usage, range, failures, failuresKnown }: { k: ApiKey; usage: KeyUsage; range: UsageRange; failures: MonitorRequestRow[]; failuresKnown: boolean }) {
  const s = usage.series;
  const stepMs = usage.bucket_seconds * 1000;
  const cats = useMemo(() => s.map((b) => formatTimeTick(b.time * 1000, stepMs)), [s, stepMs]);
  const col = (f: (b: KeyUsage['series'][number]) => number) => s.map(f);
  const t = usage.totals;
  const tokens = t.prompt_tokens + t.cached_tokens + t.output_tokens;
  const quiet = t.requests === 0 && t.jobs === 0;
  const per = bucketName(usage.bucket_seconds);
  const models = useMemo(() => usage.by_model.slice().sort((a, b) => b.requests - a.requests), [usage.by_model]);
  const topTokens = Math.max(1, ...models.map((m) => m.prompt_tokens + m.cached_tokens + m.output_tokens));
  const limited = failures.filter((r) => r.status === 429).length;

  return (
    <>
      <div className="keys-ministats">
        <MiniStat icon={<Activity size={15} />} label="Requests" testId="key-stat-requests" value={t.requests} format={(v) => formatInt(Math.round(v))} />
        <MiniStat icon={<IconTokens size={16} />} label="Tokens" value={tokens} format={(v) => formatTokens(Math.round(v))} />
        <MiniStat icon={<ImageIcon size={15} />} label="Generator jobs" value={t.jobs} format={(v) => formatInt(Math.round(v))} />
        <MiniStat icon={<AlertTriangle size={15} />} label="Failed" testId="key-stat-failed" value={t.failed_requests} format={(v) => formatInt(Math.round(v))} {...(t.failed_requests > 0 ? { tone: 'danger' as const } : {})} />
      </div>

      <LimitStrip k={k} />

      <div className="keys-quotas">
        <QuotaMeter label="Tokens this month (UTC)" used={usage.month_tokens} quota={k.monthly_token_quota} format={formatTokens} />
        <QuotaMeter label="Generator jobs today (UTC)" used={usage.day_jobs} quota={k.daily_job_quota} format={formatInt} />
      </div>

      {quiet ? (
        <EmptyState compact illustration={<EmptySearch />} artWidth={150} title={`No traffic in ${RANGE_LABEL[range]}`} description={k.last_used_at === null ? 'This key has not been used yet. The charts fill in with its first request.' : `Last used ${formatRelativeTime(ms(k.last_used_at))}. Pick a longer range to see it.`} />
      ) : (
        <div className="keys-charts">
          <ChartFrame title="Requests" subtitle={`Per ${per}, failed ones in red`} icon={<Activity size={15} />} value={formatInt(t.requests)} className="keys-chart keys-chart--wide">
            <StackedBars
              categories={cats}
              series={[
                { id: 'ok', label: 'Answered', data: col((b) => Math.max(0, b.requests - b.failed_requests)), color: 'var(--mp-series-1)' },
                { id: 'failed', label: 'Failed', data: col((b) => b.failed_requests), color: 'var(--mp-danger)' },
              ]}
              height={180} legend maxLabels={8} yFormat={(v) => formatNumber(v, 0)} ariaLabel={`Requests over ${RANGE_LABEL[range]}`}
            />
          </ChartFrame>
          <ChartFrame title="Tokens" subtitle="New prompt, cached prompt and output" icon={<IconTokens size={16} />} value={formatTokens(tokens)} className="keys-chart keys-chart--wide">
            {tokens === 0 ? (
              <p className="keys-chart__none">No language-model tokens in {RANGE_LABEL[range]}.</p>
            ) : (
              <StackedBars
                categories={cats}
                series={[
                  { id: 'prompt', label: 'New prompt', data: col((b) => b.prompt_tokens), color: 'var(--mp-series-1)' },
                  { id: 'cached', label: 'Cached prompt', data: col((b) => b.cached_tokens), color: 'var(--mp-series-3)' },
                  { id: 'output', label: 'Output', data: col((b) => b.output_tokens), color: 'var(--mp-series-2)' },
                ]}
                height={190} legend maxLabels={8} yFormat={formatTokens} ariaLabel={`Tokens over ${RANGE_LABEL[range]}`}
              />
            )}
          </ChartFrame>
          <ChartFrame title="By model" subtitle={`Requests and tokens in ${RANGE_LABEL[range]}`} icon={<Layers size={15} />} className="keys-chart">
            {models.length === 0 ? (
              <p className="keys-chart__none">No model was called in {RANGE_LABEL[range]}.</p>
            ) : (
              <ul className="keys-bymodel">
                {models.map((m) => {
                  const tok = m.prompt_tokens + m.cached_tokens + m.output_tokens;
                  // The server files requests that never reached a model (refused by a limit) under "unknown".
                  const none = m.model === 'unknown' || m.model === '';
                  return (
                    <li key={m.model} data-testid="key-by-model" data-model={m.model}>
                      <div className="keys-bymodel__head">
                        {none ? <span className="mp-muted">No model</span> : <span className="mp-mono mp-truncate" title={m.model}>{m.model}</span>}
                        <span className="mp-num">{formatInt(m.requests)} <span className="mp-muted">{m.requests === 1 ? 'request' : 'requests'}</span></span>
                      </div>
                      {none ? (
                        <div className="keys-bymodel__sub">Refused or failed before a model was reached, so no tokens were used.</div>
                      ) : (
                        <>
                          <Meter value={tok / topTokens} color="var(--mp-series-1)" label={`${m.model}: ${formatTokens(tok)} tokens`} />
                          <div className="keys-bymodel__sub mp-num">{formatTokens(m.prompt_tokens)} new · {formatTokens(m.cached_tokens)} cached · {formatTokens(m.output_tokens)} out</div>
                        </>
                      )}
                    </li>
                  );
                })}
              </ul>
            )}
          </ChartFrame>
          <ChartFrame title="Generator jobs" subtitle={`Per ${per}`} icon={<ImageIcon size={15} />} value={formatInt(t.jobs)} className="keys-chart">
            {t.jobs === 0 ? (
              <p className="keys-chart__none">No generator jobs in {RANGE_LABEL[range]}.</p>
            ) : (
              <StackedBars categories={cats} series={[{ id: 'jobs', label: 'Jobs', data: col((b) => b.jobs), color: 'var(--mp-series-4)' }]} height={170} maxLabels={5} yFormat={(v) => formatNumber(v, 0)} ariaLabel="Generator jobs" />
            )}
          </ChartFrame>
        </div>
      )}

      <section className="keys-fail" aria-labelledby="keys-fail-h" data-testid="key-failures">
        <header className="keys-fail__head">
          <ShieldAlert size={16} aria-hidden />
          <h4 id="keys-fail-h">Refused and failed requests</h4>
          {limited > 0 && <Badge tone="warn" size="sm">{limited} rate limited</Badge>}
          <span className="mp-grow" />
          <span className="mp-muted mp-num">{formatInt(t.failed_requests)} in {RANGE_LABEL[range]}</span>
        </header>
        {!failuresKnown ? (
          <p className="keys-fail__none">Your role cannot read the request log, so recent failures are not listed here.</p>
        ) : failures.length === 0 ? (
          <p className="keys-fail__none">No failed request is on record for this key.</p>
        ) : (
          <ul className="keys-fail__list">
            {failures.slice(0, 8).map((r) => (
              <li key={r.id} data-testid="key-failure" data-status={r.status}>
                <Badge size="sm" tone={r.status === 429 ? 'warn' : r.status >= 500 ? 'danger' : 'neutral'} dot>{r.status}</Badge>
                <span className="keys-fail__what">
                  <strong>{failureLabel(r)}</strong>
                  <span className="mp-muted mp-truncate" title={r.error ?? undefined}>{r.status === 429 ? `${r.route} · refused before it reached a model` : (r.error ?? r.route)}</span>
                </span>
                <Tooltip content={formatDateTime(ms(r.time))}><span className="keys-fail__when mp-num">{formatRelativeTime(ms(r.time))}</span></Tooltip>
              </li>
            ))}
          </ul>
        )}
      </section>
    </>
  );
}

const REQUEST_COLS: Column<MonitorRequestRow>[] = [
  { id: 'time', header: 'When', cell: (r) => <Tooltip content={formatDateTime(ms(r.time))}><span>{formatRelativeTime(ms(r.time))}</span></Tooltip>, sort: (r) => r.time, width: 96 },
  { id: 'route', header: 'Route', cell: (r) => <span className="mp-mono keys-req__route">{r.route}</span> },
  { id: 'model', header: 'Model', cell: (r) => (r.kind === 'refused' ? <span className="mp-muted">Refused by a limit</span> : <span className="mp-truncate">{r.model ?? '—'}</span>), hideBelow: 900 },
  { id: 'status', header: 'Status', cell: (r) => <Tooltip content={r.status >= 400 ? `${failureLabel(r)}${r.error ? `: ${r.error}` : ''}` : r.finish_reason ?? 'OK'}><span><Badge size="sm" tone={r.status >= 500 ? 'danger' : r.status >= 400 ? 'warn' : 'ok'} dot>{r.status}</Badge></span></Tooltip>, sort: (r) => r.status, width: 86 },
  { id: 'tokens', header: 'Tokens', align: 'right', cell: (r) => (r.kind === 'refused' ? <span className="mp-muted">—</span> : <span className="mp-num">{formatTokens(r.prompt_tokens + r.cached_tokens)} <span className="mp-muted">in</span> · {formatTokens(r.output_tokens)} <span className="mp-muted">out</span></span>), sort: (r) => r.output_tokens, hideBelow: 620 },
  { id: 'ttft', header: 'First token', align: 'right', cell: (r) => <span className="mp-num">{formatDuration(r.ttft_ms)}</span>, sort: (r) => r.ttft_ms ?? 0, width: 100, hideBelow: 760 },
  { id: 'dur', header: 'Took', align: 'right', cell: (r) => (r.kind === 'refused' ? <span className="mp-muted">—</span> : <span className="mp-num">{formatDuration(r.duration_ms)}</span>), sort: (r) => r.duration_ms, width: 84 },
];

/** Snippets and the handoff file for one key, with the base URL picked from the server's real addresses. */
function KeyConnect({ k, connect }: { k: ApiKey; connect: ConnectModels }) {
  const { options, studios } = useBaseUrls();
  const [origin, setOrigin] = useState('');
  const base = options.find((o) => o.value === origin) ?? options[0];
  const o = base?.value ?? '';
  const llms = connect.llms.filter((m) => m.capabilities.chat);
  const allowed = k.models.length > 0 ? llms.filter((m) => k.models.includes(m.id) || m.aliases.some((a) => k.models.includes(a))) : llms;
  const model = allowed.find((m) => m.id === connect.defaultModel)?.id ?? allowed[0]?.id ?? connect.defaultModel ?? 'MODEL_ID';
  const handoff = useCallback(() => handoffOptions({ origin: o, models: llms, defaultModel: model, studios, key: k }), [o, llms, model, studios, k]);
  return (
    <div className="keys-detail__connect">
      <BaseUrlField base={base} options={options} value={o} onChange={setOrigin} />
      <HandoffCard options={handoff} hasKey={false}>
        <p className="mp-field__hint">The secret of an existing key is not known to the server, so the file names the variable <code>MOONPIE_API_KEY</code> instead. Rotate the key if you need a new secret.</p>
      </HandoffCard>
      <SnippetTabs origin={o} model={model} maxHeight={260} />
      <GeneratorEndpoints origin={o} scopes={k.scopes} studios={studios} />
    </div>
  );
}

export function KeyDetail({ keyId, keys, models, connect, users, onClose, onAction, loading }: { keyId: string | undefined; keys: readonly ApiKey[]; models: readonly ModelOption[]; connect: ConnectModels; users: readonly UserRecord[] | undefined; onClose: () => void; onAction: (a: KeyAction) => void; loading: boolean }) {
  const toast = useToast();
  const { role, user, has } = useAuth();
  const k = keys.find((x) => x.id === keyId);
  const open = keyId !== undefined;
  const [tab, setTab] = useState<DetailTab>('usage');
  const [range, setRange] = useState<UsageRange>('24h');
  const [draft, setDraft] = useState<KeyDraft | null>(null);
  const [touched, setTouched] = useState(false);
  const canLog = has('monitor:read');

  const usageQ = useQuery(['keys-usage', keyId, range], (signal) => api.keys.usage(keyId ?? '', range, { signal }), { enabled: !!k, refreshMs: 15_000 });
  const reqQ = useQuery(['keys-requests', keyId], (signal) => api.monitor.requests({ key_id: keyId ?? '', limit: 60 }, { signal }), { enabled: !!k && canLog && tab === 'requests', refreshMs: 15_000 });
  const failQ = useQuery(['keys-failures', keyId], (signal) => api.monitor.requests({ key_id: keyId ?? '', status: 'error', limit: 20 }, { signal }), { enabled: !!k && canLog, refreshMs: 15_000 });
  const save = useMutation((id: string, d: KeyDraft, keep: number | null) => api.keys.update(id, draftToBody(d, keep)));

  useEffect(() => {
    setTab('usage');
    setTouched(false);
  }, [keyId]);
  // Reset the form whenever the key itself changes on the server (and when another key is opened).
  const stamp = k ? JSON.stringify(k) : '';
  useEffect(() => {
    setDraft(k ? draftFromKey(k) : null);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [stamp]);

  const dirty = !!k && !!draft && JSON.stringify(draftToBody(draft, k.expires_at)) !== JSON.stringify(draftToBody(draftFromKey(k), k.expires_at));
  const problems = useMemo(() => (draft ? validateDraft(draft) : {}), [draft]);
  const status = k ? keyStatus(k) : 'active';
  // Nobody can hand out a scope they do not hold: an operator holds everything but `admin`.
  const grantable: readonly Scope[] | undefined = role === 'owner' || role === null ? undefined : ROLE_SCOPES[role];

  const onSave = async () => {
    if (!k || !draft) return;
    setTouched(true);
    if (problems.name || problems.scopes || problems.expiry) return;
    try {
      await save.mutate(k.id, draft, k.expires_at);
      invalidateQueries('keys');
      toast.ok('Key saved', draft.name);
    } catch (e) {
      toast.error('The key was not saved', keyErrorText(e));
    }
  };
  const setD = (p: Partial<KeyDraft>) => setDraft((d) => (d ? { ...d, ...p } : d));

  return (
    <Drawer
      open={open}
      onClose={onClose}
      width={860}
      className="keys-drawer"
      title={
        k ? (
          <span className="keys-drawer__title">
            <span className="keys-drawer__badge" aria-hidden><IconKey size={22} /></span>
            <span className="mp-truncate">{k.name}</span>
          </span>
        ) : 'API key'
      }
      footer={
        tab === 'settings' && dirty ? (
          <>
            <span className="keys-drawer__dirty"><Pencil size={13} aria-hidden /> Unsaved changes</span>
            <Button variant="ghost" onClick={() => { if (k) setDraft(draftFromKey(k)); setTouched(false); }}>Discard</Button>
            <Button variant="primary" icon={<Save size={15} />} loading={save.loading} onClick={onSave}>Save changes</Button>
          </>
        ) : undefined
      }
    >
      {!k ? (
        loading ? (
          <div className="mp-col" style={{ gap: 14 }}><Skeleton height={84} radius={16} /><Skeleton height={220} radius={16} /><Skeleton height={220} radius={16} /></div>
        ) : (
          <EmptyState illustration={<EmptySearch />} title="That key is not here" description={role === 'operator' ? 'It was deleted, or someone else created it: operators see only their own keys.' : 'It may have been deleted.'} action={<Button onClick={onClose}>Back to keys</Button>} />
        )
      ) : (
        <div className="keys-detail" data-testid="key-detail" data-key-id={k.id} data-status={status}>
          <header className="keys-detail__head">
            <div className="keys-detail__facts">
              <div className="mp-row mp-row--wrap">
                <StatusPill status={status} label={status === 'expiring' ? 'Expiring soon' : undefined} />
                {k.legacy && (
                  <Tooltip content="Imported from the old server by its hash, so existing clients keep working. Rotate it to get a Moon-Pie key.">
                    <span><Badge tone="warn" outline>Legacy</Badge></span>
                  </Tooltip>
                )}
                <Badge tone={PRIORITY_META[k.priority].tone}>{PRIORITY_META[k.priority].label}</Badge>
                <code className="keys-prefix">{maskedKey(k)}</code>
              </div>
              <ScopeChips scopes={k.scopes} max={13} />
              <ul className="keys-detail__meta">
                <li><User size={13} aria-hidden /> {creatorText(k, user, users)} · {formatRelativeTime(ms(k.created_at))}</li>
                <li><Clock size={13} aria-hidden /> {k.last_used_at !== null ? `Last used ${formatRelativeTime(ms(k.last_used_at))}` : 'Never used'}</li>
                <li data-warn={status === 'expiring' || status === 'expired' || undefined}><CalendarClock size={13} aria-hidden /> {expiryText(k.expires_at)}</li>
                <li><Layers size={13} aria-hidden /> {k.models.length === 0 ? 'Every language model' : k.models.join(', ')}</li>
                {k.ip_allow.length > 0 && <li><Globe2 size={13} aria-hidden /> {k.ip_allow.join(', ')}</li>}
              </ul>
              {k.note && <p className="keys-detail__note">{k.note}</p>}
            </div>
            <div className="keys-detail__actions">
              <Button size="sm" data-testid="key-rotate" icon={<RefreshCw size={14} />} onClick={() => onAction({ type: 'rotate', key: k })}>Rotate</Button>
              <Button size="sm" data-testid="key-toggle" icon={<Power size={14} />} onClick={() => onAction({ type: 'toggle', key: k })}>{k.enabled ? 'Disable' : 'Enable'}</Button>
              <Button size="sm" variant="danger" data-testid="key-delete" icon={<Trash2 size={14} />} onClick={() => onAction({ type: 'delete', key: k })}>Delete</Button>
            </div>
          </header>
          {status === 'disabled' && k.enabled && k.parent_active === false && <Callout tone="warn" title="Stopped with the key that made it">This key was created by another key ({k.created_by?.slice(4)}), which has since been disabled, expired or deleted. Keys made by a key stop with it: requests get 401 until that key works again. Create a fresh key here if this one should live on.</Callout>}
          {status === 'disabled' && !k.enabled && <Callout tone="warn" title="This key is disabled">Requests made with it get 401 until you enable it again.</Callout>}
          {status === 'expired' && <Callout tone="warn" title="This key has expired">Requests made with it get 401. Set a later expiry under Settings to bring it back.</Callout>}

          <div className="keys-detail__tabs">
            <Tabs<DetailTab>
              aria-label="Key sections"
              value={tab}
              onChange={setTab}
              tabs={[
                { id: 'usage', label: 'Usage', icon: <BarChart3 size={15} /> },
                { id: 'requests', label: 'Requests', icon: <ListTree size={15} /> },
                { id: 'settings', label: 'Settings', icon: <Pencil size={15} /> },
                { id: 'connect', label: 'Connect', icon: <PlugZap size={15} /> },
              ]}
            />
            {tab === 'usage' && (
              <Segmented<UsageRange> size="sm" aria-label="Range" value={range} onChange={setRange} options={[{ value: '1h', label: '1h' }, { value: '24h', label: '24h' }, { value: '7d', label: '7d' }, { value: '30d', label: '30d' }]} />
            )}
          </div>

          <AnimatePresence mode="wait" initial={false}>
            <motion.div key={tab} className="keys-detail__pane" initial={{ opacity: 0, y: 8 }} animate={{ opacity: 1, y: 0 }} exit={{ opacity: 0 }} transition={{ duration: 0.16 }}>
              {tab === 'usage' && (
                usageQ.error && !usageQ.data ? (
                  <EmptyState compact illustration={<ErrorCrumbs />} title="Usage did not load" description={usageQ.error.message} action={<Button onClick={() => void usageQ.refetch()}>Try again</Button>} />
                ) : !usageQ.data ? (
                  <div className="mp-col" style={{ gap: 14 }}><Skeleton height={64} radius={14} /><Skeleton height={230} radius={16} /><Skeleton height={230} radius={16} /></div>
                ) : (
                  <UsageCharts k={k} usage={usageQ.data} range={range} failures={failQ.data?.requests ?? []} failuresKnown={canLog && !failQ.error} />
                )
              )}
              {tab === 'settings' && draft && (
                <div className="keys-detail__form">
                  {k.legacy && <Callout tone="info" title="Imported key">Its limits and scopes can be edited like any other key. The secret is unknown to Moon-Pie; rotate it to replace it.</Callout>}
                  <FormIdentity draft={draft} set={setD} problems={problems} touched={touched} />
                  <FormScopes draft={draft} set={setD} problems={problems} touched={touched} {...(grantable ? { grantable } : {})} />
                  <FormModels draft={draft} set={setD} models={models} />
                  <FormLimits draft={draft} set={setD} />
                  <FormNetwork draft={draft} set={setD} problems={problems} touched={touched} />
                </div>
              )}
              {tab === 'requests' && (
                !canLog ? (
                  <EmptyState compact illustration={<EmptySearch />} title="The request log is not available for your role" description="Reading it needs the monitor scope." />
                ) : reqQ.error && !reqQ.data ? (
                  <EmptyState compact illustration={<ErrorCrumbs />} title="The requests did not load" description={reqQ.error.message} action={<Button onClick={() => void reqQ.refetch()}>Try again</Button>} />
                ) : (
                  <DataTable
                    dense
                    caption="Recent requests made with this key"
                    columns={REQUEST_COLS}
                    rows={reqQ.data?.requests ?? []}
                    rowKey={(r) => r.id}
                    initialSort={{ id: 'time', dir: 'desc' }}
                    empty={reqQ.loading ? 'Loading…' : 'No requests with this key are on record. The server keeps the most recent ones.'}
                  />
                )
              )}
              {tab === 'connect' && <KeyConnect k={k} connect={connect} />}
            </motion.div>
          </AnimatePresence>
        </div>
      )}
    </Drawer>
  );
}
