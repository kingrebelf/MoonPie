import { useEffect, useMemo, useState, type CSSProperties, type ReactNode } from 'react';
import { useNavigate, useParams, useSearchParams } from 'react-router';
import { AnimatePresence, motion } from 'motion/react';
import { Activity, CalendarClock, Eye, KeyRound, MoreHorizontal, PlugZap, Plus, Power, RefreshCw, Search, ShieldOff, Trash2 } from 'lucide-react';
import {
  AnimatedNumber, Badge, Button, Callout, Card, DataTable, EmptyKeys, EmptySearch, EmptyState, ErrorCrumbs, IconButton, IconKey, IconTile, IconTokens, Input, Menu,
  Select, Skeleton, Stagger, StaggerItem, StatusPill, Tabs, Tooltip, formatInt, formatRelativeTime, formatTokens,
  type Column, type MenuEntry,
} from '@moonpie/ui';
import { Sparkline } from '@moonpie/ui/charts';
import { api, useQuery, type ApiKey, type KeyUsage, type Scope } from '../../api';
import { useAuth } from '../../app/auth';
import { Page } from '../../components/Page';
import { HelpIntro } from '@moonpie/ui';
import { SECTION_HELP } from '@moonpie/shared/help';
import { ConnectClient } from './ConnectClient';
import { CreateKeyDialog } from './CreateKeyDialog';
import { KeyActionDialogs, type KeyAction } from './KeyActions';
import { KeyDetail, QuotaMeter } from './KeyDetail';
import { ScopeChips, type ModelOption } from './KeyForm';
import { PRIORITY_META, SCOPE_META, SCOPE_ORDER, expiryText, keyStatus, maskedKey, ms, type KeyStatus } from './keyMeta';
import './keys.css';

type PageTab = 'keys' | 'connect';
type StatusFilter = 'all' | KeyStatus | 'legacy';
type SortId = 'recent' | 'name' | 'usage' | 'expiry' | 'created';

interface Row {
  key: ApiKey;
  status: KeyStatus;
  usage: KeyUsage | undefined;
  requests: number;
  tokens: number;
  failed: number;
  spark: number[];
}

function useNarrow(max = 760): boolean {
  const q = `(max-width: ${max}px)`;
  const [narrow, setNarrow] = useState(() => typeof window !== 'undefined' && window.matchMedia(q).matches);
  useEffect(() => {
    const m = window.matchMedia(q);
    const on = () => setNarrow(m.matches);
    on();
    m.addEventListener('change', on);
    return () => m.removeEventListener('change', on);
  }, [q]);
  return narrow;
}

const lim = (v: number, f: (n: number) => string = formatInt) => (v === 0 ? '∞' : f(v));

function StatTile({ icon, label, value, format, sub, spark, color, tone }: { icon: ReactNode; label: string; value: number; format?: (v: number) => string; sub: ReactNode; spark?: number[]; color: string; tone?: 'warn' }) {
  return (
    <Card className="keys-tile" data-tone={tone} style={{ '--_c': color } as CSSProperties}>
      <span className="keys-tile__glow" aria-hidden />
      <div className="keys-tile__top">
        <IconTile icon={icon} tone={color} size="md" className="keys-tile__icon" />
        <span className="keys-tile__label">{label}</span>
      </div>
      <div className="keys-tile__value"><AnimatedNumber value={value} {...(format ? { format } : {})} /></div>
      <div className="keys-tile__sub">{sub}</div>
      {spark && spark.length > 1 && <div className="keys-tile__spark" aria-hidden><Sparkline data={spark} color={color} height={38} area /></div>}
    </Card>
  );
}

function KeyName({ k }: { k: ApiKey }) {
  return (
    <div className="keys-name">
      <span className="keys-name__badge" data-off={!k.enabled || undefined} aria-hidden><IconKey size={20} /></span>
      <div className="keys-name__text">
        <span className="keys-name__title">
          <span className="mp-truncate">{k.name}</span>
          {k.legacy && (
            <Tooltip content={<>Imported from the old server (<code>{k.prefix}…</code>) so existing clients keep working. Rotate it to turn it into a Moon-Pie key.</>}>
              <span><Badge tone="warn" size="sm" outline>Legacy</Badge></span>
            </Tooltip>
          )}
        </span>
        <span className="keys-name__sub">
          <code className="keys-prefix">{maskedKey(k)}</code>
          <span className="keys-name__class" data-class={k.priority}>{PRIORITY_META[k.priority].label}</span>
        </span>
      </div>
    </div>
  );
}

function StatusCell({ row }: { row: Row }) {
  const s = row.status;
  return <StatusPill status={s} label={s === 'expiring' ? 'Expiring' : undefined} size="sm" />;
}

function ExpiryLine({ k, status }: { k: ApiKey; status: KeyStatus }) {
  return (
    <span className="keys-expiry" data-tone={status === 'expired' ? 'danger' : status === 'expiring' ? 'warn' : undefined}>
      {(status === 'expiring' || status === 'expired') && <CalendarClock size={12} aria-hidden />}
      {expiryText(k.expires_at)}
    </span>
  );
}

export default function KeysPage() {
  const nav = useNavigate();
  const { keyId } = useParams();
  const [sp, setSp] = useSearchParams();
  const { has, role } = useAuth();
  const allowed = has('keys:manage');
  const narrow = useNarrow();
  const tab: PageTab = sp.get('tab') === 'connect' ? 'connect' : 'keys';
  const createOpen = sp.get('create') === '1';
  const [q, setQ] = useState('');
  const [scope, setScope] = useState<'all' | Scope>('all');
  const [statusF, setStatusF] = useState<StatusFilter>('all');
  const [sort, setSort] = useState<SortId>('recent');
  const [action, setAction] = useState<KeyAction>(null);

  const keysQ = useQuery('keys', (signal) => api.keys.list({ signal }), { enabled: allowed, refreshMs: 20_000 });
  const keys = useMemo(() => keysQ.data ?? [], [keysQ.data]);
  const ids = keys.map((k) => k.id).join(',');
  const usageQ = useQuery(['keys-usage-all', ids], async (signal) => {
    const all = await Promise.all(keys.map((k) => api.keys.usage(k.id, '24h', { signal }).catch(() => null)));
    const map: Record<string, KeyUsage> = {};
    for (const u of all) if (u) map[u.key_id] = u;
    return map;
  }, { enabled: keys.length > 0, refreshMs: 60_000 });
  // A key's model allow-list covers the language models, so the options are `GET /v1/models` (scope `llm`).
  const llmQ = useQuery('keys:llm-models', (signal) => api.models.list({ signal }), { enabled: allowed && has('llm') });
  const activeQ = useQuery('keys:active-model', (signal) => api.models.active({ signal }), { enabled: allowed });
  // Owners can put a name to the `user:<id>` in `created_by`.
  const usersQ = useQuery('keys:users', (signal) => api.auth.users.list({ signal }), { enabled: allowed && has('admin') });
  const llms = useMemo(() => llmQ.data ?? [], [llmQ.data]);
  const models: ModelOption[] = useMemo(() => llms.filter((m) => m.capabilities.chat || m.capabilities.embeddings).map((m) => ({ id: m.id, label: m.label || m.id })), [llms]);
  const connect = useMemo(() => ({ llms, defaultModel: activeQ.data?.name ?? null }), [llms, activeQ.data]);

  const setParam = (name: string, value: string | null) => {
    const next = new URLSearchParams(sp);
    if (value === null) next.delete(name);
    else next.set(name, value);
    setSp(next, { replace: true });
  };

  const rows: Row[] = useMemo(() => keys.map((key) => {
    const usage = usageQ.data?.[key.id];
    const t = usage?.totals;
    return {
      key, usage, status: keyStatus(key),
      requests: t?.requests ?? 0,
      tokens: t ? t.prompt_tokens + t.cached_tokens + t.output_tokens : 0,
      failed: t?.failed_requests ?? 0,
      spark: usage ? usage.series.map((b) => b.requests) : [],
    };
  }), [keys, usageQ.data]);

  const totals = useMemo(() => {
    const active = rows.filter((r) => r.status === 'active' || r.status === 'expiring').length;
    const expiring = rows.filter((r) => r.status === 'expiring');
    const n = Math.max(0, ...rows.map((r) => r.spark.length));
    const reqSpark = Array.from({ length: n }, (_, i) => rows.reduce((a, r) => a + (r.spark[i] ?? 0), 0));
    const tokSpark = Array.from({ length: n }, (_, i) => rows.reduce((a, r) => { const b = r.usage?.series[i]; return a + (b ? b.prompt_tokens + b.cached_tokens + b.output_tokens : 0); }, 0));
    return { active, expiring, requests: rows.reduce((a, r) => a + r.requests, 0), tokens: rows.reduce((a, r) => a + r.tokens, 0), reqSpark, tokSpark, busiest: rows.slice().sort((a, b) => b.requests - a.requests)[0] };
  }, [rows]);

  const filtered = useMemo(() => {
    const text = q.trim().toLowerCase();
    const out = rows.filter((r) => {
      const k = r.key;
      if (text && !`${k.name} ${k.prefix} ${k.note} ${k.scopes.join(' ')}`.toLowerCase().includes(text)) return false;
      if (scope !== 'all' && !k.scopes.includes(scope) && !k.scopes.includes('admin')) return false;
      if (statusF === 'legacy') return k.legacy;
      if (statusF !== 'all' && r.status !== statusF && !(statusF === 'active' && r.status === 'expiring')) return false;
      return true;
    });
    const by: Record<SortId, (a: Row, b: Row) => number> = {
      recent: (a, b) => (b.key.last_used_at ?? 0) - (a.key.last_used_at ?? 0),
      name: (a, b) => a.key.name.localeCompare(b.key.name),
      usage: (a, b) => b.requests - a.requests,
      expiry: (a, b) => (a.key.expires_at ?? Infinity) - (b.key.expires_at ?? Infinity),
      created: (a, b) => b.key.created_at - a.key.created_at,
    };
    return out.sort(by[sort]);
  }, [rows, q, scope, statusF, sort]);

  const menuFor = (k: ApiKey): MenuEntry[] => [
    { id: 'view', label: 'View and edit', icon: <Eye size={15} />, onSelect: () => nav(`/keys/${k.id}`) },
    { id: 'connect', label: 'Connect your tools', icon: <PlugZap size={15} />, onSelect: () => nav(`/keys?tab=connect&key=${k.id}`) },
    { separator: true },
    { id: 'rotate', label: 'Rotate secret', icon: <RefreshCw size={15} />, onSelect: () => setAction({ type: 'rotate', key: k }) },
    { id: 'toggle', label: k.enabled ? 'Disable' : 'Enable', icon: k.enabled ? <ShieldOff size={15} /> : <Power size={15} />, onSelect: () => setAction({ type: 'toggle', key: k }) },
    { separator: true },
    { id: 'delete', label: 'Delete', icon: <Trash2 size={15} />, danger: true, onSelect: () => setAction({ type: 'delete', key: k }) },
  ];
  const RowMenu = ({ k }: { k: ApiKey }) => (
    <span onClick={(e) => e.stopPropagation()} onKeyDown={(e) => e.stopPropagation()}>
      <Menu label={`Actions for ${k.name}`} items={menuFor(k)} trigger={<IconButton label={`Actions for ${k.name}`} size="sm"><MoreHorizontal size={16} /></IconButton>} />
    </span>
  );

  const columns: Column<Row>[] = [
    { id: 'name', header: 'Key', cell: (r) => <KeyName k={r.key} />, sort: (r) => r.key.name.toLowerCase() },
    { id: 'scopes', header: 'Scopes', cell: (r) => <ScopeChips scopes={r.key.scopes} max={4} size={26} />, hideBelow: 1000, width: 138 },
    {
      id: 'access', header: 'Class · models', hideBelow: 1560,
      cell: (r) => (
        <div className="keys-stack">
          <Badge size="sm" tone={PRIORITY_META[r.key.priority].tone}>{PRIORITY_META[r.key.priority].label}</Badge>
          <span className="mp-muted mp-truncate" title={r.key.models.join(', ')}>{r.key.models.length === 0 ? 'All models' : r.key.models.length === 1 ? r.key.models[0] : `${r.key.models.length} models`}</span>
        </div>
      ),
    },
    {
      id: 'limits', header: 'Limits', hideBelow: 1100,
      cell: (r) => (
        <Tooltip content={<>{lim(r.key.rpm)} requests a minute<br />{lim(r.key.tpm, formatTokens)} tokens a minute<br />{lim(r.key.max_concurrent)} at the same time</>}>
          <div className="keys-limits mp-num">
            <span><b>{lim(r.key.rpm)}</b> rpm</span>
            <span><b>{lim(r.key.tpm, formatTokens)}</b> tpm</span>
            <span><b>{lim(r.key.max_concurrent)}</b> at once</span>
          </div>
        </Tooltip>
      ),
    },
    {
      id: 'quota', header: 'Quotas', width: 150, hideBelow: 1340,
      cell: (r) => r.key.monthly_token_quota === 0 && r.key.daily_job_quota === 0 ? <span className="mp-dim">No quotas</span> : (
        <div className="keys-stack keys-stack--wide">
          <QuotaMeter compact label="Tokens / month" used={r.usage?.month_tokens} quota={r.key.monthly_token_quota} format={formatTokens} />
          <QuotaMeter compact label="Jobs / day" used={r.usage?.day_jobs} quota={r.key.daily_job_quota} format={formatInt} />
        </div>
      ),
    },
    {
      id: 'usage', header: '24 h', width: 132, sort: (r) => r.requests,
      cell: (r) => (
        <div className="keys-usecell">
          <div className="keys-usecell__spark" aria-hidden>{r.spark.length > 1 ? <Sparkline data={r.spark} height={26} area color={r.requests > 0 ? 'var(--mp-series-1)' : 'var(--mp-ink-4)'} /> : <Skeleton height={20} />}</div>
          <span className="mp-num keys-usecell__n">{formatInt(r.requests)}{r.failed > 0 && <Tooltip content={`${formatInt(r.failed)} failed in the last 24 hours`}><span className="keys-usecell__bad">{formatInt(r.failed)}</span></Tooltip>}</span>
        </div>
      ),
    },
    {
      id: 'when', header: 'Expiry · last used', hideBelow: 900, sort: (r) => r.key.last_used_at ?? 0,
      cell: (r) => (
        <div className="keys-stack">
          <ExpiryLine k={r.key} status={r.status} />
          <span className="mp-muted">{r.key.last_used_at !== null ? `Used ${formatRelativeTime(ms(r.key.last_used_at))}` : 'Never used'}</span>
        </div>
      ),
    },
    { id: 'status', header: 'Status', cell: (r) => <StatusCell row={r} />, sort: (r) => r.status, width: 108 },
    { id: 'menu', header: <span className="mp-sr-only">Actions</span>, cell: (r) => <RowMenu k={r.key} />, width: 44, align: 'right' },
  ];

  const empty = !keysQ.loading && !keysQ.error && keys.length === 0;
  const openCreate = () => setParam('create', '1');

  return (
    <Page
      title="API keys"
      icon={<IconKey size={24} />}
      eyebrow="Manage"
      description={!allowed ? 'Keys let clients and scripts call this server.' : role === 'owner' ? 'Every key that can call this server, what it may do, and how much it has used.' : 'The keys you created. You can grant any scope you hold yourself.'}
      actions={allowed ? <Button variant="primary" data-testid="keys-create" icon={<Plus size={16} />} onClick={openCreate}>Create key</Button> : undefined}
      toolbar={
        <Tabs<PageTab>
          aria-label="API keys"
          value={tab}
          onChange={(t) => setParam('tab', t === 'keys' ? null : t)}
          tabs={[{ id: 'keys', label: 'Keys', icon: <KeyRound size={15} />, count: keys.length }, { id: 'connect', label: 'Connect your tools', icon: <PlugZap size={15} /> }]}
        />
      }
    >
      {allowed && SECTION_HELP['keys'] && <div style={{ marginBottom: 16 }}><HelpIntro intro={SECTION_HELP['keys'].intro} points={SECTION_HELP['keys'].points} /></div>}
      {!allowed ? (
        <EmptyState illustration={<EmptyKeys />} artWidth={300} title="API keys are not available for your role" description="Creating and managing keys needs the operator or owner role. Your role can read the monitor. Ask the owner if you need a key." />
      ) : keysQ.error && !keysQ.data ? (
        <EmptyState illustration={<ErrorCrumbs />} title="The keys did not load" description={keysQ.error.message} action={<Button onClick={() => void keysQ.refetch()}>Try again</Button>} />
      ) : tab === 'connect' ? (
        <>
          {empty && <Callout tone="info" title="You have no key yet" action={<Button size="sm" variant="primary" icon={<Plus size={15} />} onClick={openCreate}>Create key</Button>}>A client needs a key to talk to this server. The addresses and snippets below are ready for when you have one.</Callout>}
          <ConnectClient keys={keys} models={llms} defaultModel={connect.defaultModel} {...(sp.get('key') ? { initialKeyId: sp.get('key') as string } : {})} />
        </>
      ) : empty ? (
        <EmptyState
          illustration={<EmptyKeys />}
          artWidth={340}
          title="No keys in the jar yet"
          description={role === 'operator'
            ? 'You have not created a key yet. A key lets a chat client, a desktop app or a script call this server. As an operator you see and manage the keys you create; the owner sees every key.'
            : 'A key lets a chat client, a desktop app or a script call this server. Each one gets its own scopes, limits and usage charts, so you always know who ate the pie.'}
          action={<Button variant="primary" size="lg" icon={<Plus size={17} />} onClick={openCreate}>Create your first key</Button>}
        />
      ) : (
        <>
          <Stagger className="grid grid--4 keys-tiles">
            <StaggerItem>
              <StatTile icon={<KeyRound size={17} />} label="Active keys" value={totals.active} color="var(--mp-violet)" sub={`${keys.length} in total · ${keys.filter((k) => k.legacy).length} legacy`} />
            </StaggerItem>
            <StaggerItem>
              <StatTile icon={<Activity size={17} />} label="Requests, 24 h" value={totals.requests} color="var(--mp-series-1)" spark={totals.reqSpark} sub={totals.busiest && totals.busiest.requests > 0 ? <>Busiest: <strong>{totals.busiest.key.name}</strong></> : 'No traffic yet'} />
            </StaggerItem>
            <StaggerItem>
              <StatTile icon={<IconTokens size={18} />} label="Tokens, 24 h" value={totals.tokens} format={(v) => formatTokens(Math.round(v))} color="var(--mp-gold)" spark={totals.tokSpark} sub="Prompt, cached and output" />
            </StaggerItem>
            <StaggerItem>
              <StatTile icon={<CalendarClock size={17} />} label="Expiring soon" value={totals.expiring.length} color="var(--mp-warn)" {...(totals.expiring.length ? { tone: 'warn' as const } : {})} sub={totals.expiring[0] ? <><strong>{totals.expiring[0].key.name}</strong> · {expiryText(totals.expiring[0].key.expires_at).toLowerCase()}</> : 'Nothing in the next 45 days'} />
            </StaggerItem>
          </Stagger>

          <div className="keys-filters">
            <Input className="keys-filters__search" prefix={<Search size={15} aria-hidden />} placeholder="Search name, prefix, note…" value={q} onChange={(e) => setQ(e.target.value)} aria-label="Search keys" />
            <Select<'all' | Scope> aria-label="Filter by scope" value={scope} onChange={setScope} options={[{ value: 'all', label: 'Any scope' }, ...SCOPE_ORDER.map((s) => ({ value: s, label: SCOPE_META[s].label }))]} />
            <Select<StatusFilter> aria-label="Filter by status" value={statusF} onChange={setStatusF} options={[{ value: 'all', label: 'Any status' }, { value: 'active', label: 'Active' }, { value: 'expiring', label: 'Expiring soon' }, { value: 'disabled', label: 'Disabled' }, { value: 'expired', label: 'Expired' }, { value: 'legacy', label: 'Legacy' }]} />
            <Select<SortId> aria-label="Sort" value={sort} onChange={setSort} options={[{ value: 'recent', label: 'Sort: last used' }, { value: 'usage', label: 'Sort: busiest' }, { value: 'name', label: 'Sort: name' }, { value: 'expiry', label: 'Sort: expiry' }, { value: 'created', label: 'Sort: newest' }]} />
            <span className="keys-filters__count mp-muted" aria-live="polite">{filtered.length} of {keys.length}</span>
          </div>

          {keysQ.loading && keys.length === 0 ? (
            <Card pad><div className="mp-col" style={{ gap: 12 }}>{[0, 1, 2, 3, 4].map((i) => <Skeleton key={i} height={44} radius={10} />)}</div></Card>
          ) : filtered.length === 0 ? (
            <EmptyState compact illustration={<EmptySearch />} title="No key matches" description="Try a different word, or clear the filters." action={<Button onClick={() => { setQ(''); setScope('all'); setStatusF('all'); }}>Clear filters</Button>} />
          ) : narrow ? (
            <div className="keys-cards">
              <AnimatePresence initial={false}>
                {filtered.map((r, i) => (
                  <motion.article key={r.key.id} layout className="keys-kcard" data-status={r.status} initial={{ opacity: 0, y: 12 }} animate={{ opacity: 1, y: 0 }} exit={{ opacity: 0, scale: 0.96 }} transition={{ duration: 0.22, delay: Math.min(i, 8) * 0.03 }}>
                    <div className="keys-kcard__top">
                      <button type="button" className="keys-kcard__open" onClick={() => nav(`/keys/${r.key.id}`)} aria-label={`Open ${r.key.name}`}><KeyName k={r.key} /></button>
                      <RowMenu k={r.key} />
                    </div>
                    <div className="keys-kcard__row">
                      <ScopeChips scopes={r.key.scopes} max={6} size={26} />
                      <StatusCell row={r} />
                    </div>
                    <div className="keys-kcard__use">
                      <div className="keys-kcard__spark" aria-hidden>{r.spark.length > 1 && <Sparkline data={r.spark} height={30} area color="var(--mp-series-1)" />}</div>
                      <div className="keys-kcard__n"><b className="mp-num">{formatInt(r.requests)}</b><span>requests, 24 h</span></div>
                    </div>
                    {(r.key.monthly_token_quota > 0 || r.key.daily_job_quota > 0) && (
                      <div className="keys-kcard__quota">
                        <QuotaMeter compact label="Tokens / month" used={r.usage?.month_tokens} quota={r.key.monthly_token_quota} format={formatTokens} />
                        <QuotaMeter compact label="Jobs / day" used={r.usage?.day_jobs} quota={r.key.daily_job_quota} format={formatInt} />
                      </div>
                    )}
                    <div className="keys-kcard__meta">
                      <Badge size="sm" tone={PRIORITY_META[r.key.priority].tone}>{PRIORITY_META[r.key.priority].label}</Badge>
                      <span>{lim(r.key.rpm)} rpm · {lim(r.key.max_concurrent)} at once</span>
                      <ExpiryLine k={r.key} status={r.status} />
                      <span className="mp-muted">{r.key.last_used_at !== null ? `Used ${formatRelativeTime(ms(r.key.last_used_at))}` : 'Never used'}</span>
                    </div>
                  </motion.article>
                ))}
              </AnimatePresence>
            </div>
          ) : (
            <Card className="keys-tablecard">
              <DataTable caption="API keys" columns={columns} rows={filtered} rowKey={(r) => r.key.id} onRowClick={(r) => nav(`/keys/${r.key.id}`)} />
            </Card>
          )}

          <button type="button" className="keys-connectcta" onClick={() => setParam('tab', 'connect')}>
            <IconTile icon={PlugZap} tone="violet" size="lg" className="keys-connectcta__icon" />
            <span className="mp-grow">
              <strong>Connect your tools</strong>
              <span>This server's real addresses, ready-to-paste snippets for curl, the OpenAI and Anthropic SDKs and Claude Code, the generator endpoints, and a handoff file for agents.</span>
            </span>
            <span className="keys-connectcta__go">Open</span>
          </button>
          {role === 'operator' && <p className="mp-muted keys-rolehint">You see and can change only the keys you created. The owner sees every key.</p>}
        </>
      )}

      <CreateKeyDialog open={createOpen && allowed} onClose={() => setParam('create', null)} models={models} connect={connect} />
      <KeyDetail keyId={allowed ? keyId : undefined} keys={keys} models={models} connect={connect} users={usersQ.data} loading={keysQ.loading} onClose={() => nav({ pathname: '/keys', search: sp.toString() ? `?${sp.toString()}` : '' })} onAction={setAction} />
      <KeyActionDialogs action={action} onClose={() => setAction(null)} connect={connect} onDeleted={(id) => { if (id === keyId) nav('/keys'); }} />
    </Page>
  );
}
