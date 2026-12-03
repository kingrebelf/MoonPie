import { useEffect, useMemo, useState, type ReactNode } from 'react';
import { Activity, Ban, Boxes, Check, Cpu, ExternalLink, HeartPulse, KeyRound, Layers, ListOrdered, Lock, MonitorSmartphone, Pencil, Play, Plus, RefreshCw, RotateCw, ScrollText, ShieldCheck, Square, Telescope, Trash2, Unlock } from 'lucide-react';
import { Badge, Button, Callout, Checkbox, ChipInput, ConfirmDialog, DataTable, Dialog, EmptyKeys, EmptyState, Field, IconButton, IconGpu, Input, Meter, OfflineSatellite, Select, Spinner, Stat, Switch, Tooltip, type Column } from '@moonpie/ui';
import { GpuCard, QueueLanes, StackedBars, createColorMap, type GpuCardData, type QueueLane, type QueueLaneJob } from '@moonpie/ui/charts';
import { CopyButton } from '@moonpie/ui/markdown';
import { UsersManager, type AccountsHost } from '@moonpie/ui/accounts';
import { formatDateTime, formatDuration, formatInt, formatRelativeTime, formatTokens } from '@moonpie/ui/format';
import type { ApiKeyBrief, ReplicaBrief, ServerOverview } from '../../shared/types';
import { apiExplorerUrl, installHealthPageUrl, logsPageUrl, modelsPageUrl, queuePageUrl } from '../../shared/server-links';
import { call, errorMessage } from '../lib/ipc';
import { useApp, useSettings } from '../lib/store';
import { PageHeader, Section, useInterval, useNow } from '../components/common';
import { ServerScenes } from './ServerScenes';
import './server.css';
import { callOrToast } from '../lib/call-or-toast';

/** Every key scope (ARCHITECTURE 5) and what it lets this app do. */
const SCOPE_INFO: { id: string; label: string; unlocks: string }[] = [
  { id: 'llm', label: 'llm', unlocks: 'Run agents: chat with the models.' },
  { id: 'agents', label: 'agents', unlocks: 'Web search and web fetch through the server; sessions hosted by the server.' },
  { id: 'projects', label: 'projects', unlocks: 'Server projects as a place for agents to work.' },
  { id: 'monitor:read', label: 'monitor:read', unlocks: 'This panel: models, replicas, queues, GPUs.' },
  { id: 'keys:manage', label: 'keys:manage', unlocks: 'Create and manage API keys, and see your own key and its usage.' },
  { id: 'admin', label: 'admin', unlocks: 'Everything, including starting and stopping replicas and pool controls.' },
  { id: 'images', label: 'images', unlocks: 'Image generation (not used by this app).' },
  { id: '3d', label: '3d', unlocks: '3D generation (not used by this app).' },
  { id: 'sound', label: 'sound', unlocks: 'Sound generation (not used by this app).' },
  { id: 'video', label: 'video', unlocks: 'Video generation (not used by this app).' },
  { id: 'avatar', label: 'avatar', unlocks: 'Avatars (not used by this app).' },
  { id: 'voice', label: 'voice', unlocks: 'Speech (not used by this app).' },
  { id: 'decisions', label: 'decisions', unlocks: 'Decisions API (not used by this app).' },
];

const colorFor = createColorMap();
const ms = (t: number | null | undefined) => (t == null ? null : t > 1e12 ? t : t * 1000);
const num = (v: unknown): number | null => (typeof v === 'number' && Number.isFinite(v) ? v : null);
const limit = (n: number, unit = '') => (n === 0 ? 'Unlimited' : `${formatInt(n)}${unit}`);

function replicaTone(r: ReplicaBrief): 'ok' | 'warn' | 'danger' | 'neutral' {
  if (r.state === 'ready') return r.healthy ? 'ok' : 'warn';
  if (r.state === 'failed') return 'danger';
  if (r.state === 'stopped') return 'neutral';
  return 'warn';
}

/** GPUs as the monitor (`MonitorGpu`) or, failing that, the pool (`PoolGpu`) reports them. */
function gpuCards(o: ServerOverview): { data: GpuCardData; draining: boolean }[] {
  const out: { data: GpuCardData; draining: boolean }[] = [];
  const poolGpus = Array.isArray(o.pool?.gpus) ? (o.pool!.gpus as Record<string, unknown>[]) : [];
  const monGpus = Array.isArray(o.snapshot?.gpus) ? (o.snapshot!.gpus as Record<string, unknown>[]) : [];
  const replicas = o.llm?.replicas ?? [];
  const source = monGpus.length ? monGpus : poolGpus;
  for (const g of source) {
    const index = num(g.index);
    if (index === null) continue;
    const pool = poolGpus.find((p) => p.index === index);
    const draining = pool?.draining === true;
    const here = replicas.filter((r) => r.gpu === index);
    const residents = (Array.isArray(g.resident_models) ? (g.resident_models as unknown[]).map(String) : here.map((r) => r.model)).filter((v, i, a) => a.indexOf(v) === i);
    const used = num(g.vram_used_mb) ?? 0;
    const total = num(g.vram_total_mb) ?? 0;
    const busy = here.reduce((n, r) => n + r.busy, 0);
    const cap = here.reduce((n, r) => n + r.capacity, 0);
    out.push({
      draining,
      data: {
        index,
        name: typeof g.name === 'string' ? g.name : `GPU ${index}`,
        role: draining ? 'draining' : residents.length ? 'home' : 'idle',
        util: num(g.util_pct) ?? 0,
        vramUsedMb: used,
        vramTotalMb: total,
        residents: residents.map((id) => ({ id, label: id, vram_mb: residents.length ? Math.round(used / residents.length) : 0, kind: 'LLM' })),
        tempC: num(g.temp_c),
        powerW: num(g.power_w),
        powerLimitW: num(g.power_limit_w),
        fanPct: num(g.fan_pct),
        throttled: g.throttled === true,
        throttleReason: Array.isArray(g.throttle_reasons) ? (g.throttle_reasons as unknown[]).join(', ') : undefined,
        job: here.length ? `${here.map((r) => r.model).join(', ')} · ${busy} of ${cap} slots` : undefined,
      },
    });
  }
  return out;
}

/* ------------------------------------------------------------------- pool */

/** Flatten `{ a: { b: 1 } }` to `[['a.b', '1']]` for display. */
export function flattenTunables(value: unknown, prefix = '', out: [string, string][] = []): [string, string][] {
  if (value && typeof value === 'object' && !Array.isArray(value)) {
    for (const [k, v] of Object.entries(value)) flattenTunables(v, prefix ? `${prefix}.${k}` : k, out);
  } else if (prefix) out.push([prefix, Array.isArray(value) ? JSON.stringify(value) : String(value)]);
  return out;
}

/**
 * What `GET /api/pool` says beyond GPUs: model health, why something waits, and the scheduler tunables. The wire
 * format is snake_case throughout (`PoolSnapshot` in @moonpie/shared); the names are shown as the server sends them,
 * because they are also the names `PATCH /api/pool` and `config.pool` take.
 */
function PoolDetails({ pool }: { pool: Record<string, unknown> }) {
  const models = Array.isArray(pool.models) ? (pool.models as Record<string, unknown>[]) : [];
  const decisions = Array.isArray(pool.decisions) ? (pool.decisions as Record<string, unknown>[]) : [];
  const problems = Array.isArray(pool.problems) ? (pool.problems as { model?: string; reason?: string }[]) : [];
  const tunables = flattenTunables(pool.tunables);
  if (!models.length && !decisions.length && !problems.length && !tunables.length) return null;
  return (
    <div className="scard" data-testid="server-pool-details">
      <div className="scard__head">
        <h4>
          <Layers size={15} /> Scheduler
        </h4>
      </div>
      <div className="stack">
        {problems.map((p, i) => (
          <Callout key={i} tone="warn" title={`${p.model ?? 'A model'} could not be registered`}>
            {p.reason}
          </Callout>
        ))}
        {models.length > 0 && (
          <div className="row row--wrap">
            {models.map((m) => (
              <Badge key={String(m.id)} tone={m.healthy === false || m.unhealthy === true ? 'danger' : 'neutral'} dot>
                {String(m.id)}
                {typeof m.kind === 'string' ? ` · ${m.kind}` : ''}
              </Badge>
            ))}
          </div>
        )}
        {decisions.slice(0, 5).map((d, i) => (
          <div key={i} className="muted small">
            {String(d.model ?? '')}: {String(d.reason ?? d.waiting_reason ?? d.text ?? '')}
          </div>
        ))}
        {tunables.length > 0 && (
          <details>
            <summary className="small dim">Tunables ({tunables.length})</summary>
            <dl className="kv" style={{ marginTop: 8 }} data-testid="server-pool-tunables">
              {tunables.map(([k, v]) => (
                <div key={k} style={{ display: 'contents' }}>
                  <dt className="mono">{k}</dt>
                  <dd className="mono mp-num">{v}</dd>
                </div>
              ))}
            </dl>
          </details>
        )}
      </div>
    </div>
  );
}

/* --------------------------------------------------------------- own key */

function OwnKey({ o }: { o: ServerOverview }) {
  const k = o.ownKey;
  const usage = o.ownUsage as { totals?: Record<string, number>; series?: Record<string, number>[]; month_tokens?: number; bucket_seconds?: number } | null;
  if (!k) return null;
  const series = Array.isArray(usage?.series) ? usage!.series! : [];
  const totals = usage?.totals;
  const quotaUsed = k.monthly_token_quota > 0 && usage?.month_tokens != null ? Math.min(1, usage.month_tokens / k.monthly_token_quota) : null;
  const expires = ms(k.expires_at);
  return (
    <div className="scard" data-testid="server-ownkey">
      <div className="scard__head">
        <span className="scard__icon" data-tone="gold">
          <KeyRound size={17} />
        </span>
        <div className="grow" style={{ minWidth: 0 }}>
          <h3 className="truncate">{k.name}</h3>
          <div className="muted small mono">
            {k.prefix}…{k.last_four}
          </div>
        </div>
        <Badge tone={k.enabled ? 'ok' : 'danger'} dot>
          {k.enabled ? 'Active' : 'Disabled'}
        </Badge>
      </div>
      <div className="row row--wrap">
        {k.scopes.map((s) => (
          <Badge key={s} size="sm" tone={s === 'admin' ? 'gold' : 'accent'}>
            {s}
          </Badge>
        ))}
      </div>
      <dl className="kv">
        <dt>Priority</dt>
        <dd>{k.priority}</dd>
        <dt>Requests / minute</dt>
        <dd className="mp-num">{limit(k.rpm)}</dd>
        <dt>Tokens / minute</dt>
        <dd className="mp-num">{limit(k.tpm)}</dd>
        <dt>At once</dt>
        <dd className="mp-num">{limit(k.max_concurrent, ' requests')}</dd>
        <dt>Monthly tokens</dt>
        <dd className="mp-num">
          {usage?.month_tokens != null ? `${formatTokens(usage.month_tokens)} used · ` : ''}
          {k.monthly_token_quota === 0 ? 'no limit' : `limit ${formatTokens(k.monthly_token_quota)}`}
        </dd>
        <dt>Models</dt>
        <dd>{k.models.length ? k.models.join(', ') : 'All'}</dd>
        <dt>Expires</dt>
        <dd>{expires ? formatDateTime(expires) : 'Never'}</dd>
      </dl>
      {quotaUsed !== null && <Meter value={quotaUsed} label="Monthly quota used" color={quotaUsed > 0.9 ? 'var(--mp-danger)' : undefined} />}
      {totals && (
        <>
          <div className="mp-eyebrow">Last 24 hours</div>
          <div className="sstats sstats--3">
            <Stat label="Requests" value={formatInt(totals.requests ?? 0)} sub={totals.failed_requests ? `${totals.failed_requests} failed` : undefined} />
            <Stat label="Input" value={formatTokens(totals.prompt_tokens ?? 0)} sub={`${formatTokens(totals.cached_tokens ?? 0)} cached`} />
            <Stat label="Output" value={formatTokens(totals.output_tokens ?? 0)} />
          </div>
          {series.length > 1 && series.some((b) => (b.prompt_tokens ?? 0) + (b.output_tokens ?? 0) > 0) && (
            <StackedBars
              height={130}
              categories={series.map((b) => new Date((b.time ?? 0) * (b.time! > 1e12 ? 1 : 1000)).toLocaleTimeString([], { hour: '2-digit', minute: '2-digit' }))}
              series={[
                { id: 'in', label: 'Input tokens', data: series.map((b) => b.prompt_tokens ?? 0) },
                { id: 'out', label: 'Output tokens', data: series.map((b) => b.output_tokens ?? 0) },
              ]}
              yFormat={(v) => formatTokens(v)}
              maxLabels={6}
              legend
              ariaLabel="Tokens used by this key over the last 24 hours"
            />
          )}
        </>
      )}
      {!usage && <p className="muted small">The server did not share usage numbers for this key.</p>}
    </div>
  );
}

/* --------------------------------------------------------------- keys admin */

function KeysAdmin({ serverId, o }: { serverId: string; o: ServerOverview }) {
  const fail = useApp((s) => s.fail);
  const toast = useApp((s) => s.toast);
  const [keys, setKeys] = useState<ApiKeyBrief[] | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [creating, setCreating] = useState(false);
  const [busy, setBusy] = useState(false);
  const [secret, setSecret] = useState<{ key: string; name: string; rotated: boolean } | null>(null);
  const [confirm, setConfirm] = useState<{ kind: 'rotate' | 'delete'; key: ApiKeyBrief } | null>(null);
  const [name, setName] = useState('');
  const [scopes, setScopes] = useState<string[]>(['llm']);
  const [priority, setPriority] = useState<'interactive' | 'standard' | 'batch'>('standard');
  const [maxConcurrent, setMaxConcurrent] = useState('0');
  const [rpm, setRpm] = useState('0');
  const [note, setNote] = useState('');
  const [tpm, setTpm] = useState('0');
  const [monthly, setMonthly] = useState('0');
  const [daily, setDaily] = useState('0');
  const [expires, setExpires] = useState('');
  const [models, setModels] = useState<string[]>([]);
  const [ipAllow, setIpAllow] = useState<string[]>([]);
  const [editing, setEditing] = useState<ApiKeyBrief | null>(null);
  const [formError, setFormError] = useState<string | null>(null);
  const openForm = (k: ApiKeyBrief | null) => {
    setEditing(k);
    setName(k?.name ?? '');
    setScopes(k?.scopes ?? ['llm']);
    setPriority((k?.priority as 'standard') ?? 'standard');
    setMaxConcurrent(String(k?.max_concurrent ?? 0));
    setRpm(String(k?.rpm ?? 0));
    setTpm(String(k?.tpm ?? 0));
    setMonthly(String(k?.monthly_token_quota ?? 0));
    setDaily(String(k?.daily_job_quota ?? 0));
    const at = ms(k?.expires_at ?? null);
    setExpires(at ? new Date(at).toISOString().slice(0, 10) : '');
    setModels(k?.models ?? []);
    setIpAllow(k?.ip_allow ?? []);
    setNote(k?.note ?? '');
    setFormError(null);
    setCreating(true);
  };
  const isAdmin = o.scopes.includes('admin');
  const grantable = SCOPE_INFO.filter((s) => isAdmin || o.scopes.includes(s.id));

  const load = () =>
    call('server.keys.list', { serverId }).then(
      (res) => (setKeys(res.keys), setError(null)),
      (err) => setError(errorMessage(err)),
    );
  useEffect(() => {
    setKeys(null);
    void load();
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [serverId]);

  const create = async () => {
    setBusy(true);
    setFormError(null);
    try {
      const fields = {
        name: name.trim(),
        scopes,
        priority,
        max_concurrent: Number(maxConcurrent) || 0,
        rpm: Number(rpm) || 0,
        tpm: Number(tpm) || 0,
        monthly_token_quota: Number(monthly) || 0,
        daily_job_quota: Number(daily) || 0,
        // The key stops working at the end of the chosen day (UTC).
        expires_at: expires ? Math.floor(Date.parse(`${expires}T23:59:59Z`) / 1000) : null,
        models,
        ip_allow: ipAllow,
        note: note.trim(),
      };
      if (editing) {
        await call('server.keys.update', { serverId, keyId: editing.id, fields });
        setCreating(false);
        toast('ok', 'Key updated');
      } else {
        const res = await call('server.keys.create', { serverId, fields });
        setCreating(false);
        setSecret({ key: res.key, name: res.api_key.name, rotated: false });
      }
      await load();
    } catch (err) {
      setFormError(errorMessage(err));
    } finally {
      setBusy(false);
    }
  };

  const columns: Column<ApiKeyBrief>[] = [
    {
      id: 'name',
      header: 'Key',
      sort: (k) => k.name.toLowerCase(),
      cell: (k) => (
        <span className="stack stack--tight" style={{ gap: 0 }} data-testid="server-key-row" data-key-name={k.name} data-key-id={k.id}>
          <strong>
            {k.name} {k.id === o.ownKey?.id && <Badge size="sm" tone="gold">this app</Badge>}
          </strong>
          <span className="mono muted tiny">
            {k.prefix}…{k.last_four}
          </span>
        </span>
      ),
    },
    {
      id: 'scopes',
      header: 'Scopes',
      wrap: true,
      cell: (k) => (
        <span className="row row--wrap" style={{ gap: 4 }}>
          {k.scopes.map((s) => (
            <Badge key={s} size="sm" tone={s === 'admin' ? 'gold' : 'neutral'}>
              {s}
            </Badge>
          ))}
        </span>
      ),
    },
    { id: 'priority', header: 'Priority', cell: (k) => k.priority, hideBelow: 1200 },
    { id: 'used', header: 'Last used', sort: (k) => k.last_used_at ?? 0, cell: (k) => (k.last_used_at ? formatRelativeTime(ms(k.last_used_at)!) : 'Never'), hideBelow: 1100 },
    {
      id: 'enabled',
      header: 'Enabled',
      cell: (k) => (
        <Switch
          checked={k.enabled}
          aria-label={`${k.name} enabled`}
          disabled={k.id === o.ownKey?.id}
          onChange={(v) => void call('server.keys.update', { serverId, keyId: k.id, fields: { enabled: v } }).then(load, fail)}
        />
      ),
    },
    {
      id: 'actions',
      header: '',
      align: 'right',
      cell: (k) => (
        <span className="row row--end" style={{ gap: 2 }}>
          <Tooltip content="Edit scopes, limits, quotas, expiry and allow-lists">
            <IconButton label="Edit" size="sm" onClick={() => openForm(k)} data-testid="server-key-edit">
              <Pencil size={14} />
            </IconButton>
          </Tooltip>
          <Tooltip content="Replace the secret; the old one stops working">
            <IconButton label="Rotate" size="sm" onClick={() => setConfirm({ kind: 'rotate', key: k })} data-testid="server-key-rotate">
              <RotateCw size={14} />
            </IconButton>
          </Tooltip>
          <Tooltip content={k.id === o.ownKey?.id ? 'This app is using this key' : 'Delete'}>
            <IconButton label="Delete" size="sm" disabled={k.id === o.ownKey?.id} onClick={() => setConfirm({ kind: 'delete', key: k })} data-testid="server-key-delete">
              <Trash2 size={14} />
            </IconButton>
          </Tooltip>
        </span>
      ),
    },
  ];

  return (
    <Section
      title="API keys"
      description={isAdmin ? 'Every key on the server.' : 'Keys you created. You can grant only scopes your own key holds.'}
      actions={
        <Button
          variant="primary"
          icon={<Plus size={16} />}
          onClick={() => {
            openForm(null);
            setScopes(['llm'].filter((sc) => grantable.some((g) => g.id === sc)));
          }}
          data-testid="server-key-create"
        >
          New key
        </Button>
      }
    >
      <div data-testid="server-keys">
        {error ? (
          <Callout tone="danger" title="Could not load keys">
            {error}
          </Callout>
        ) : keys === null ? (
          <div className="scard center" style={{ height: 120 }}>
            <Spinner />
          </div>
        ) : keys.length === 0 ? (
          <div className="scard">
            <EmptyState compact illustration={<EmptyKeys />} artWidth={150} title="No keys to show" description={isAdmin ? 'Create a key for each person or app that uses the server.' : 'Keys you create here appear in this list.'} />
          </div>
        ) : (
          <DataTable columns={columns} rows={keys} rowKey={(k) => k.id} initialSort={{ id: 'name', dir: 'asc' }} caption="API keys" />
        )}
      </div>

      <Dialog
        open={creating}
        onClose={() => setCreating(false)}
        title={editing ? `Edit ${editing.name}` : 'New API key'}
        width={640}
        footer={
          <>
            <Button onClick={() => setCreating(false)}>Cancel</Button>
            <Button variant="primary" loading={busy} disabled={!name.trim() || scopes.length === 0} onClick={() => void create()} data-testid="server-key-save">
              {editing ? 'Save changes' : 'Create key'}
            </Button>
          </>
        }
      >
        <div className="stack">
          <Field label="Name" hint="Who or what will use it.">
            <Input autoFocus value={name} onChange={(e) => setName(e.target.value)} placeholder="laptop" data-testid="server-key-name" />
          </Field>
          <Field label="Scopes">
            <div className="scopegrid">
              {grantable.map((s) => (
                <label key={s.id} className="scopeopt" data-on={scopes.includes(s.id)} data-testid={`server-key-scope-${s.id}`}>
                  <Checkbox checked={scopes.includes(s.id)} onChange={(v) => setScopes((cur) => (v ? [...cur, s.id] : cur.filter((x) => x !== s.id)))} />
                  <span>
                    <span className="mono">{s.label}</span>
                    <small>{s.unlocks}</small>
                  </span>
                </label>
              ))}
            </div>
          </Field>
          <div className="sform3">
            <Field label="Priority">
              <Select value={priority} onChange={setPriority} options={['interactive', 'standard', 'batch']} />
            </Field>
            <Field label="Requests at once" hint="0 = unlimited">
              <Input className="mono" inputMode="numeric" value={maxConcurrent} onChange={(e) => setMaxConcurrent(e.target.value.replace(/\D/g, ''))} />
            </Field>
            <Field label="Requests / minute" hint="0 = unlimited">
              <Input className="mono" inputMode="numeric" value={rpm} onChange={(e) => setRpm(e.target.value.replace(/\D/g, ''))} />
            </Field>
          </div>
          <div className="sform3">
            <Field label="Tokens / minute" hint="0 = unlimited">
              <Input className="mono" inputMode="numeric" value={tpm} onChange={(e) => setTpm(e.target.value.replace(/\D/g, ''))} data-testid="server-key-tpm" />
            </Field>
            <Field label="Tokens / month" hint="0 = unlimited">
              <Input className="mono" inputMode="numeric" value={monthly} onChange={(e) => setMonthly(e.target.value.replace(/\D/g, ''))} data-testid="server-key-monthly" />
            </Field>
            <Field label="Generator jobs / day" hint="0 = unlimited">
              <Input className="mono" inputMode="numeric" value={daily} onChange={(e) => setDaily(e.target.value.replace(/\D/g, ''))} data-testid="server-key-daily" />
            </Field>
          </div>
          <div className="sform3">
            <Field label="Expires" hint="Empty = never">
              <Input type="date" value={expires} onChange={(e) => setExpires(e.target.value)} data-testid="server-key-expires" />
            </Field>
          </div>
          <Field label="Models" hint="Only these model ids may be used. Empty = every model.">
            <ChipInput value={models} onChange={setModels} placeholder="qwen3.8-27b" aria-label="Model allow-list" />
          </Field>
          <Field label="Allowed addresses" hint="IP addresses or CIDR ranges, e.g. 203.0.113.0/24. Empty = anywhere.">
            <ChipInput value={ipAllow} onChange={setIpAllow} placeholder="192.168.1.0/24" validate={(v) => /^[0-9A-Fa-f:.]+(\/\d{1,3})?$/.test(v)} aria-label="IP allow-list" />
          </Field>
          <Field label="Note" optional>
            <Input value={note} onChange={(e) => setNote(e.target.value)} />
          </Field>
          {formError && (
            <Callout tone="danger" title="The server refused">
              {formError}
            </Callout>
          )}
        </div>
      </Dialog>

      <Dialog
        open={secret !== null}
        onClose={() => setSecret(null)}
        dismissable={false}
        title={secret?.rotated ? `New secret for ${secret.name}` : `Key "${secret?.name ?? ''}" created`}
        width={600}
        footer={
          <Button variant="primary" onClick={() => setSecret(null)} data-testid="server-key-secret-done">
            I have copied it
          </Button>
        }
      >
        <div className="stack">
          <Callout tone="warn" title="Copy it now">
            This is the only time the key is shown. The server keeps just a hash of it.
          </Callout>
          <div className="secretbox">
            <code className="selectable" data-testid="server-key-secret">
              {secret?.key}
            </code>
            {secret && <CopyButton text={secret.key} label="Copy" />}
          </div>
        </div>
      </Dialog>

      <ConfirmDialog
        open={confirm !== null}
        onClose={() => setConfirm(null)}
        danger
        title={confirm?.kind === 'rotate' ? `Rotate "${confirm.key.name}"?` : `Delete "${confirm?.key.name ?? ''}"?`}
        description={
          confirm?.kind === 'rotate'
            ? confirm.key.id === o.ownKey?.id
              ? 'The old secret stops working at once. This app stores the new one itself, so it keeps working; anything else using the key needs the new secret.'
              : 'The old secret stops working at once. Whoever uses the key needs the new secret.'
            : 'Anything that uses this key is locked out at once. This cannot be undone.'
        }
        confirmLabel={confirm?.kind === 'rotate' ? 'Rotate' : 'Delete key'}
        onConfirm={() => {
          const c = confirm!;
          setConfirm(null);
          if (c.kind === 'rotate') {
            void call('server.keys.rotate', { serverId, keyId: c.key.id }).then((res) => (setSecret({ key: res.key, name: res.api_key.name, rotated: true }), load()), fail);
          } else void call('server.keys.remove', { serverId, keyId: c.key.id }).then(() => (toast('ok', `Key "${c.key.name}" deleted`), load()), fail);
        }}
      />
    </Section>
  );
}

/* ------------------------------------------------------------------ screen */

type AdminAction = { title: string; description: string; label: string; danger?: boolean; run: () => Promise<unknown> };

/**
 * Chat connectors (Telegram, Discord, Slack, Matrix), read-only: the monitor lists each as a service of kind
 * `channel`. Set them up in the web UI (Settings → Channels).
 */
function ChannelsCard({ overview }: { overview: ServerOverview | null }) {
  const services = Array.isArray(overview?.snapshot?.services) ? (overview!.snapshot!.services as Record<string, unknown>[]) : [];
  const channels = services.filter((s) => s.kind === 'channel');
  if (channels.length === 0) return null;
  return (
    <Section title="Channels" description="Chat bots this server runs. Manage them in the web UI: Settings → Channels.">
      <div className="scard" data-testid="server-channels">
        {channels.map((c) => {
          const id = String(c.id ?? '').replace(/^channel:/, '');
          const [platform, ...name] = id.split(':');
          const healthy = c.healthy === true;
          return (
            <div key={id} className="row" style={{ gap: 8, alignItems: 'center', padding: '4px 0' }}>
              <Badge tone={healthy ? 'ok' : c.state === 'failed' ? 'danger' : 'warn'}>{healthy ? 'connected' : String(c.state ?? 'stopped')}</Badge>
              <span>{name.join(':') || platform}</span>
              <span className="muted small">{platform}{typeof c.restarts === 'number' && c.restarts > 0 ? ` · ${c.restarts} reconnects` : ''}</span>
            </div>
          );
        })}
      </div>
    </Section>
  );
}

async function openModels(serverUrl: string): Promise<void> {
  await call('app.openExternal', { url: modelsPageUrl(serverUrl) });
}

async function openLogs(serverUrl: string): Promise<void> {
  await call('app.openExternal', { url: logsPageUrl(serverUrl) });
}

async function openInstallHealth(serverUrl: string): Promise<void> {
  await call('app.openExternal', { url: installHealthPageUrl(serverUrl) });
}

/**
 * The server's user accounts (docs/ACCOUNTS.md), with the same manager as the web UI's Settings → Users. Calls go
 * through IPC with this app's `admin` key, so owner accounts are read-only here (the server keeps them a signed-in
 * owner's).
 */
export function UsersAdmin({ serverId }: { serverId: string }) {
  const host = useMemo<AccountsHost>(
    () => ({
      list: () => call('server.users.list', { serverId }),
      create: (body) => call('server.users.create', { serverId, body }),
      update: (userId, body) => call('server.users.update', { serverId, userId, body }),
      impact: (userId) => call('server.users.impact', { serverId, userId }),
      remove: (userId, { deleteKeys }) => call('server.users.remove', { serverId, userId, deleteKeys }),
      resetPassword: (userId, body) => call('server.users.resetPassword', { serverId, userId, body }),
      models: async () => (await call('servers.models', { serverId })).models.map((m) => m.id),
    }),
    [serverId],
  );
  return (
    <Section title="Users" description="Who can sign in to the server, their priority on the GPUs and their limits. Owner accounts are changed from the web UI, signed in as an owner.">
      <UsersManager host={host} viewer={{ userId: null, ownerSession: false }} />
    </Section>
  );
}

export default function ServerScreen() {
  const settings = useSettings();
  const go = useApp((s) => s.go);
  const fail = useApp((s) => s.fail);
  const toast = useApp((s) => s.toast);
  const [serverId, setServerId] = useState<string | null>(settings.activeServerId ?? settings.servers[0]?.id ?? null);
  const [o, setO] = useState<ServerOverview | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [loading, setLoading] = useState(false);
  const [action, setAction] = useState<AdminAction | null>(null);
  const [startModel, setStartModel] = useState<string | null>(null);
  const [startGpu, setStartGpu] = useState('');
  const now = useNow(1000);
  const server = settings.servers.find((s) => s.id === serverId) ?? null;

  const load = async (id = serverId) => {
    if (!id) return;
    setLoading(true);
    try {
      const res = await call('server.overview', { serverId: id });
      if (id === serverId) {
        setO(res);
        setError(null);
      }
    } catch (err) {
      setError(errorMessage(err));
    } finally {
      setLoading(false);
    }
  };
  useEffect(() => {
    setO(null);
    setError(null);
    void load(serverId);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [serverId]);
  useInterval(() => {
    if (!document.hidden && !action) void load();
  }, serverId ? 4000 : null);

  const lanes = useMemo<QueueLane[]>(() => {
    if (!o?.llm) return [];
    return o.llm.queues.map((q) => {
      const jobs: QueueLaneJob[] = [];
      for (let i = 0; i < Math.min(q.running, 24); i++) jobs.push({ id: `${q.model}-r${i}`, stage: 'running', priority: 'standard' });
      for (let i = 0; i < Math.min(q.waiting, 40); i++) jobs.push({ id: `${q.model}-q${i}`, stage: 'queued', priority: 'standard' });
      const reps = o.llm!.replicas.filter((r) => r.model === q.model).length;
      return { id: q.model, label: q.model, color: colorFor(q.model), jobs, depth: q.waiting, running: q.running, capacity: q.capacity, note: `${reps} replica${reps === 1 ? '' : 's'} · ${q.freeSlots} free` };
    });
  }, [o]);

  if (!server || !serverId) {
    return (
      <div className="page">
        <div className="page__inner page__inner--narrow">
          <PageHeader icon={<MonitorSmartphone size={22} />} title="Server" />
          <EmptyState illustration={<OfflineSatellite />} artWidth={200} title="No server yet" description="Add a Moon-Pie server to see its models, queue and your key." action={<Button variant="primary" onClick={() => go('settings', 'servers')}>Open Settings</Button>} />
        </div>
      </div>
    );
  }

  const isAdmin = !!o && (o.scopes.includes('admin') || o.features.admin);
  const canMonitor = !!o && (o.llm !== null || o.snapshot !== null);
  const canKeys = !!o && o.features.keys;
  const noAccess = !!o && !canMonitor && !canKeys && !isAdmin;
  const replicas = o?.llm?.replicas ?? [];
  const queues = o?.llm?.queues ?? [];
  const gpus = o ? gpuCards(o) : [];
  const hasPool = !!o?.pool;
  const sys = o?.system as { version?: string; node?: string; uptime_s?: number; listeners?: { name: string; host: string; port: number; profile: string }[] } | null | undefined;
  const scopes = o?.scopes ?? server.scopes;

  const confirmRun = (a: AdminAction) => setAction(a);
  const models = [...new Set([...queues.map((q) => q.model), ...replicas.map((r) => r.model)])];

  const replicaColumns: Column<ReplicaBrief>[] = [
    {
      id: 'model',
      header: 'Replica',
      sort: (r) => r.id,
      cell: (r) => (
        <span className="row" data-testid="server-replica-row" data-replica-id={r.id} data-state={r.state}>
          <span className="srv-swatch" style={{ background: colorFor(r.model) }} />
          <span className="stack stack--tight" style={{ gap: 0 }}>
            <strong>{r.model}</strong>
            <span className="mono muted tiny">{r.id}</span>
          </span>
        </span>
      ),
    },
    {
      id: 'state',
      header: 'State',
      cell: (r) => (
        <Tooltip content={r.last_error ?? (r.healthy ? 'Healthy' : 'Not answering health checks')}>
          <Badge tone={replicaTone(r)} dot pulse={r.state === 'starting' || r.state === 'draining'}>
            {r.state}
            {r.state === 'ready' && !r.healthy ? ' · unhealthy' : ''}
          </Badge>
        </Tooltip>
      ),
    },
    { id: 'gpu', header: 'Runs on', cell: (r) => (r.type === 'external' ? 'External upstream' : r.gpu === null ? 'CPU' : `GPU ${r.gpu}`) },
    {
      id: 'slots',
      header: 'Slots',
      sort: (r) => r.busy / Math.max(1, r.capacity),
      cell: (r) => (
        <span className="slots" title={`${r.busy} of ${r.capacity} slots busy`}>
          <span className="slots__dots">
            {Array.from({ length: Math.min(r.capacity, 16) }, (_, i) => (
              <i key={i} data-busy={i < r.busy} />
            ))}
          </span>
          <span className="mp-num">
            {r.busy}/{r.capacity}
          </span>
        </span>
      ),
    },
    { id: 'load', header: 'Load time', align: 'right', cell: (r) => (r.load_s == null ? '–' : r.load_s < 1 ? '< 1 s' : formatDuration(r.load_s * 1000)), hideBelow: 1150 },
    { id: 'restarts', header: 'Restarts', align: 'right', sort: (r) => r.restarts, cell: (r) => <span className={r.restarts > 0 ? 'mp-num warnnum' : 'mp-num'}>{r.restarts}</span>, hideBelow: 1150 },
    ...(isAdmin && replicas.some((r) => r.type !== 'external')
      ? [
          {
            id: 'actions',
            header: '',
            align: 'right' as const,
            cell: (r: ReplicaBrief) =>
              r.type === 'external' ? (
                <Tooltip content="An upstream the server does not start or stop"><span className="muted tiny">–</span></Tooltip>
              ) : (
                <Button
                  size="sm"
                  icon={<Square size={12} />}
                  onClick={() => confirmRun({ title: `Stop ${r.id}?`, description: 'Requests it is serving finish first; new ones wait in the queue until another replica has room.', label: 'Stop replica', danger: true, run: () => call('server.llm.stop', { serverId, replicaId: r.id }) })}
                  data-testid="server-replica-stop"
                >
                  Stop
                </Button>
              ),
          },
        ]
      : []),
  ];

  const scopeRow = (s: (typeof SCOPE_INFO)[number]): ReactNode => {
    const has = scopes.includes(s.id) || scopes.includes('admin');
    return (
      <div key={s.id} className="scoperow" data-has={has}>
        <span className="scoperow__mark">{has ? <Check size={13} strokeWidth={3} /> : <Lock size={12} />}</span>
        <span className="mono scoperow__name">{s.label}</span>
        <span className="scoperow__text">{s.unlocks}</span>
      </div>
    );
  };

  return (
    <div className="page" data-testid="server-panel" data-server={server.name}>
      <div className="page__inner">
        <PageHeader
          icon={<MonitorSmartphone size={22} />}
          title="Server"
          description={
            <>
              <span className="mono selectable">{server.url}</span>
              {sys?.version ? ` · version ${sys.version}` : ''}
              {sys?.uptime_s ? ` · up ${formatDuration(sys.uptime_s * 1000)}` : ''}
            </>
          }
          actions={
            <>
              {settings.servers.length > 1 && <Select value={serverId} onChange={setServerId} options={settings.servers.map((s) => ({ value: s.id, label: s.name }))} aria-label="Server" data-testid="server-select" />}
              <Tooltip content="Find, download, add and remove models, and choose the default (the Models screen)">
                <Button size="sm" icon={<Boxes size={15} />} onClick={() => go('models')} data-testid="server-manage-models">
                  Manage models
                </Button>
              </Tooltip>
              <Tooltip content="The same model library in the web UI. Opens in your browser.">
                <IconButton label="Model library in the web UI" size="sm" onClick={() => void openModels(server.url)}>
                  <ExternalLink size={15} />
                </IconButton>
              </Tooltip>
              <Tooltip content="Read the server's and each worker's log: follow it live, filter errors, search. Opens in your browser; sign in as the owner.">
                <Button size="sm" icon={<ScrollText size={15} />} onClick={() => void openLogs(server.url)} data-testid="server-open-logs">
                  Server logs
                </Button>
              </Tooltip>
              <Tooltip content="Is each model installed, and does its self-check pass? Runs on the server's CPU only, never on a GPU. Opens the web UI's Models → Health tab; sign in as the owner or an admin.">
                <Button size="sm" icon={<HeartPulse size={15} />} onClick={() => void openInstallHealth(server.url)} data-testid="server-model-health">
                  Model health
                </Button>
              </Tooltip>
              <Tooltip content="Every route of this server with its fields, who may call it, and a runner. Opens the API explorer of the web UI in your browser.">
                <Button size="sm" variant="ghost" icon={<Telescope size={15} />} onClick={() => void callOrToast('app.openExternal', { url: apiExplorerUrl(server.url) }, 'Could not open the browser')} data-testid="server-api-explorer">
                  API explorer
                </Button>
              </Tooltip>
              {o && <span className="muted tiny mp-num">updated {Math.max(0, Math.round((now - o.fetchedAt) / 1000))} s ago</span>}
              <IconButton label="Refresh" onClick={() => void load()}>
                <RefreshCw size={16} className={loading ? 'spin' : undefined} />
              </IconButton>
            </>
          }
        />

        {error && !o ? (
          <EmptyState illustration={<OfflineSatellite />} artWidth={200} title="The server did not answer" description={error} action={<Button onClick={() => void load()}>Try again</Button>} />
        ) : !o ? (
          <div className="center" style={{ height: 300 }}>
            <Spinner size={28} />
          </div>
        ) : (
          <>
            {error && (
              <Callout tone="warn" title="The last refresh failed">
                {error}
              </Callout>
            )}
            <div className="row row--wrap" data-testid="server-scopes">
              <span className="muted small">This key:</span>
              {scopes.length === 0 ? <Badge>no scopes detected</Badge> : scopes.map((s) => <Badge key={s} tone={s === 'admin' ? 'gold' : 'accent'}>{s}</Badge>)}
            </div>

            {/* Any key can see itself (whoami), even one that may not see the server. */}
            {noAccess && o?.ownKey && <OwnKey o={o} />}
            {noAccess ? (
              <div className="scard noaccess" data-testid="server-noaccess">
                <div className="noaccess__head">
                  <span className="scard__icon">
                    <Lock size={18} />
                  </span>
                  <div>
                    <h3>This key cannot see the server</h3>
                    <p className="muted">It can run agents, which is all the app needs. To look at models, queues and GPUs here, ask the server owner for a key with more scopes.</p>
                  </div>
                </div>
                <div className="scopelist">{SCOPE_INFO.slice(0, 6).map(scopeRow)}</div>
              </div>
            ) : (
              <>
                {canMonitor && (
                  <div className="sstats">
                    <Stat icon={<Layers size={14} />} label="Replicas ready" value={`${replicas.filter((r) => r.state === 'ready').length}`} unit={`/ ${replicas.length}`} />
                    <Stat icon={<Activity size={14} />} label="Slots busy" value={`${replicas.reduce((n, r) => n + r.busy, 0)}`} unit={`/ ${replicas.reduce((n, r) => n + r.capacity, 0)}`} />
                    <Stat icon={<ListOrdered size={14} />} label="Waiting" value={formatInt(queues.reduce((n, q) => n + q.waiting, 0))} sub={queues.some((q) => q.waiting > 0) ? 'requests in the queue' : 'queue is empty'} />
                    <Stat icon={<Cpu size={14} />} label="GPUs" value={gpus.length ? String(gpus.length) : '–'} sub={gpus.length ? undefined : 'not reported'} />
                  </div>
                )}

                <div className="sgrid">
                  <div className="stack stack--loose" style={{ minWidth: 0 }}>
                    {canMonitor ? (
                      <>
                        <Section
                          title="Models and replicas"
                          description="Each replica is one running copy of a model with a number of parallel slots."
                          actions={
                            isAdmin && models.length > 0 ? (
                              <Button size="sm" icon={<Play size={13} />} onClick={() => (setStartModel(models[0]!), setStartGpu(''))} data-testid="server-replica-start">
                                Start a replica
                              </Button>
                            ) : undefined
                          }
                        >
                          <DataTable columns={replicaColumns} rows={replicas} rowKey={(r) => r.id} empty="No replica is running." caption="LLM replicas" />
                        </Section>
                        <Section
                          title="Queue"
                          description="Requests running and waiting, per model. Many agents at once line up here."
                          actions={
                            isAdmin && server ? (
                              <Button size="sm" variant="ghost" icon={<ListOrdered size={13} />} iconRight={<ExternalLink size={12} />} onClick={() => void callOrToast('app.openExternal', { url: queuePageUrl(server.url) }, 'Could not open the browser')} data-testid="server-open-queue">
                                Manage generator jobs
                              </Button>
                            ) : undefined
                          }
                        >
                          <div className="scard" data-testid="server-queue">
                            {lanes.length ? <QueueLanes lanes={lanes} maxChips={16} /> : <p className="muted small">The server reports no queues.</p>}
                          </div>
                        </Section>
                        <ChannelsCard overview={o} />
                        <Section title="GPUs" description={gpus.length ? undefined : undefined}>
                          {gpus.length ? (
                            <div className="grid grid--auto" data-testid="server-gpus">
                              {gpus.map(({ data, draining }) => (
                                <GpuCard
                                  key={data.index}
                                  data={data}
                                  colorFor={colorFor}
                                  actions={
                                    isAdmin && hasPool ? (
                                      <Tooltip content={draining ? 'Let models load on this card again' : 'Move models off this card and keep it free'}>
                                        <IconButton
                                          label={draining ? 'Resume' : 'Drain'}
                                          size="sm"
                                          onClick={() =>
                                            confirmRun(
                                              draining
                                                ? { title: `Resume GPU ${data.index}?`, description: 'The scheduler may place models on this card again.', label: 'Resume', run: () => call('server.pool.action', { serverId, action: 'gpu.resume', target: String(data.index) }) }
                                                : { title: `Drain GPU ${data.index}?`, description: 'Models on this card are unloaded once their current jobs finish, and nothing new is placed on it until you resume it.', label: 'Drain', danger: true, run: () => call('server.pool.action', { serverId, action: 'gpu.drain', target: String(data.index) }) },
                                            )
                                          }
                                        >
                                          {draining ? <Unlock size={14} /> : <Ban size={14} />}
                                        </IconButton>
                                      </Tooltip>
                                    ) : undefined
                                  }
                                />
                              ))}
                            </div>
                          ) : (
                            <div className="scard gpunote" data-testid="server-gpus-none">
                              <IconGpu size={26} />
                              <div>
                                <strong>The server does not report GPUs</strong>
                                <p className="muted small">Cards, temperatures and memory appear here when the server runs its monitor and GPU pool. Replicas and queues above come from the server core.</p>
                              </div>
                            </div>
                          )}
                        </Section>
                        {hasPool && <PoolDetails pool={o.pool!} />}
                        {isAdmin && o.scenes && (
                          <ServerScenes
                            status={o.scenes}
                            onApply={(s) => confirmRun({ title: `Apply ${s.name}?`, description: 'Its models are loaded and kept loaded. Other models are released; busy ones unload only after their jobs finish.', label: 'Apply scene', run: () => call('server.pool.scene', { serverId, scene: s.id }) })}
                          />
                        )}
                        {isAdmin && hasPool && Array.isArray(o.pool?.replicas) && (o.pool!.replicas as unknown[]).length > 0 && (
                          <Section title="Pool models" description="Models the GPU pool manages. Loading and unloading is normally automatic.">
                            <div className="stack stack--tight">
                              {[...new Set((o.pool!.replicas as { model?: string }[]).map((r) => String(r.model)))].map((m) => (
                                <div key={m} className="listrow">
                                  <span className="srv-swatch" style={{ background: colorFor(m) }} />
                                  <span className="grow mono">{m}</span>
                                  <Button size="sm" onClick={() => confirmRun({ title: `Unload ${m}?`, description: 'Its GPU memory is freed. The next request for it waits while it loads again.', label: 'Unload', danger: true, run: () => call('server.pool.action', { serverId, action: 'model.unload', target: m }) })}>
                                    Unload
                                  </Button>
                                  <Button size="sm" onClick={() => confirmRun({ title: `Load ${m}?`, description: 'The pool loads the model now instead of waiting for the first request.', label: 'Load', run: () => call('server.pool.action', { serverId, action: 'model.load', target: m }) })}>
                                    Load
                                  </Button>
                                </div>
                              ))}
                            </div>
                          </Section>
                        )}
                      </>
                    ) : (
                      <Callout tone="info" title="Models, queues and GPUs are hidden for this key" icon={<Lock size={17} />}>
                        They need the <span className="mono">monitor:read</span> scope.
                      </Callout>
                    )}
                    {canKeys && <KeysAdmin serverId={serverId} o={o} />}
                    {isAdmin && <UsersAdmin serverId={serverId} />}
                  </div>

                  <div className="stack" style={{ minWidth: 0 }}>
                    {o.ownKey ? (
                      <OwnKey o={o} />
                    ) : (
                      <div className="scard" data-testid="server-ownkey">
                        <div className="scard__head">
                          <span className="scard__icon" data-tone="gold">
                            <KeyRound size={17} />
                          </span>
                          <div className="grow">
                            <h3>Your key</h3>
                            <div className="muted small mono">••••{server.keyTail ?? ''}</div>
                          </div>
                        </div>
                        <p className="muted small">The server shows a key's limits and usage only to an admin key or to the key that created it. The scopes listed here were detected by asking the server what this key may do.</p>
                      </div>
                    )}
                    <div className="scard">
                      <div className="scard__head">
                        <span className="scard__icon">
                          <ShieldCheck size={17} />
                        </span>
                        <h3 className="grow">What this key can do</h3>
                      </div>
                      <div className="scopelist scopelist--tight">{SCOPE_INFO.slice(0, 6).map(scopeRow)}</div>
                    </div>
                    {sys && (
                      <div className="scard">
                        <div className="scard__head">
                          <span className="scard__icon">
                            <Cpu size={17} />
                          </span>
                          <h3 className="grow">System</h3>
                        </div>
                        <dl className="kv">
                          <dt>Version</dt>
                          <dd>{sys.version ?? '–'}</dd>
                          <dt>Node</dt>
                          <dd>{sys.node ?? '–'}</dd>
                          <dt>Uptime</dt>
                          <dd>{sys.uptime_s ? formatDuration(sys.uptime_s * 1000) : '–'}</dd>
                          {(sys.listeners ?? []).map((l) => (
                            <div key={l.name} style={{ display: 'contents' }}>
                              <dt>Listener</dt>
                              <dd className="mono">
                                {l.host}:{l.port} <span className="muted">({l.profile})</span>
                              </dd>
                            </div>
                          ))}
                        </dl>
                      </div>
                    )}
                    {Object.keys(o.errors).length > 0 && (
                      <Callout tone="warn" title="Some parts could not be read">
                        {Object.entries(o.errors).map(([k, v]) => (
                          <div key={k} className="small">
                            <span className="mono">{k}</span>: {v}
                          </div>
                        ))}
                      </Callout>
                    )}
                  </div>
                </div>
              </>
            )}
          </>
        )}
      </div>

      <ConfirmDialog
        open={action !== null}
        onClose={() => setAction(null)}
        title={action?.title ?? ''}
        description={action?.description}
        confirmLabel={action?.label}
        danger={action?.danger}
        onConfirm={() => {
          const a = action!;
          setAction(null);
          void a.run().then(() => (toast('ok', 'Done'), load()), fail);
        }}
      />
      <Dialog
        open={startModel !== null}
        onClose={() => setStartModel(null)}
        title="Start a replica"
        width={460}
        footer={
          <>
            <Button onClick={() => setStartModel(null)}>Cancel</Button>
            <Button
              variant="primary"
              onClick={() => {
                const model = startModel!;
                const gpu = startGpu.trim() === '' ? null : Number(startGpu);
                setStartModel(null);
                void call('server.llm.start', { serverId, model, gpu }).then(() => (toast('ok', `Starting ${model}`), load()), fail);
              }}
              data-testid="server-replica-start-confirm"
            >
              Start
            </Button>
          </>
        }
      >
        <div className="stack">
          <p className="dim">Loading a model takes GPU memory and can push other models off a card. The scheduler normally does this on its own when the queue grows.</p>
          <Field label="Model">
            <Select value={startModel ?? ''} onChange={setStartModel} options={models} />
          </Field>
          <Field label="GPU" optional hint="Card number. Empty lets the server choose.">
            <Input className="mono" inputMode="numeric" value={startGpu} onChange={(e) => setStartGpu(e.target.value.replace(/\D/g, ''))} placeholder="auto" />
          </Field>
        </div>
      </Dialog>
    </div>
  );
}
