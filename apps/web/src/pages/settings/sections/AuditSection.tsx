import { useEffect, useMemo, useState, type ReactNode } from 'react';
import { CalendarRange, CircleCheck, CircleX, Cpu, Download, FileClock, Ghost, KeyRound, Search, ShieldAlert, User, X } from 'lucide-react';
import { Badge, Button, Card, DataTable, DescriptionList, Drawer, EmptySearch, EmptyState, ErrorCrumbs, Input, Segmented, Select, Skeleton, Tooltip, formatDateTime, formatRelativeTime, useToast, type Column } from '@moonpie/ui';
import { api, type AuditEntry, type AuditQuery } from '../../../api';

const PAGE = 50;
/** Action prefixes the server records (`audit(ctx, rc, '<area>.<what>')` across its route tables). */
const AREAS: [prefix: string, label: string][] = [
  ['', 'Any action'], ['auth.', 'Sign-in and access'], ['user.', 'Users'], ['key.', 'API keys'], ['settings.', 'Settings'], ['model.', 'Language models'],
  ['llm.', 'LLM replicas'], ['pool.', 'GPU pool'], ['service.', 'Services'], ['tunnel.', 'Tunnel'], ['system.', 'Backup and restore'], ['setup.', 'First-run setup'],
  ['project.', 'Projects'], ['session.', 'Agent sessions'], ['fleet.', 'Fleets'],
];

type ActorKind = 'user' | 'key' | 'system' | 'anonymous';
const kindOf = (actor: string): ActorKind => (actor.startsWith('user:') ? 'user' : actor.startsWith('key:') ? 'key' : actor === 'system' ? 'system' : 'anonymous');
const ACTOR_ICON: Record<ActorKind, ReactNode> = { user: <User size={13} />, key: <KeyRound size={13} />, system: <Cpu size={13} />, anonymous: <Ghost size={13} /> };
const actorName = (e: AuditEntry): string => e.actor_label ?? (e.actor === 'system' ? 'The server' : e.actor === 'anonymous' ? 'Not signed in' : e.actor);
const isAuthFailure = (e: AuditEntry) => !e.ok && e.action.startsWith('auth.');

/** A `YYYY-MM-DD` date input as unix seconds at local midnight; `end` gives the midnight after (an inclusive "to"). */
export function dayBound(value: string, end = false): number | undefined {
  const m = /^(\d{4})-(\d{2})-(\d{2})$/.exec(value);
  if (!m) return undefined;
  const day = new Date(Number(m[1]), Number(m[2]) - 1, Number(m[3]) + (end ? 1 : 0));
  return Number.isNaN(day.getTime()) ? undefined : day.getTime() / 1000;
}

/** The server-side filters of the audit routes (search, dates and outcome too, not only the loaded rows). */
export function auditQuery(f: { area: string; actor: string; text: string; from: string; to: string; outcome: 'all' | 'ok' | 'failed' }): Omit<AuditQuery, 'limit' | 'before'> {
  const since = dayBound(f.from);
  const until = dayBound(f.to, true);
  return {
    ...(f.area ? { action: f.area } : {}),
    ...(f.actor ? { actor: f.actor } : {}),
    ...(f.text.trim() ? { q: f.text.trim() } : {}),
    ...(since !== undefined ? { since } : {}),
    ...(until !== undefined ? { until } : {}),
    ...(f.outcome !== 'all' ? { ok: f.outcome === 'ok' ? 1 : 0 } : {}),
  } as Omit<AuditQuery, 'limit' | 'before'>;
}

function Action({ e }: { e: AuditEntry }) {
  const [area, ...rest] = e.action.split('.');
  return (
    <span className="set-audit__action">
      <span className="set-audit__area">{area}</span>
      <span className="mp-mono">{rest.join('.')}</span>
    </span>
  );
}

/** `GET /api/audit?limit=&before=&action=&actor=&q=&since=&until=&ok=` (scope `admin`): newest first, paged by entry id; `GET /api/audit/export` for the CSV. */
export default function AuditSection() {
  const [area, setArea] = useState('');
  const [actor, setActor] = useState('');
  const [outcome, setOutcome] = useState<'all' | 'ok' | 'failed'>('all');
  const [entries, setEntries] = useState<AuditEntry[] | null>(null);
  const [next, setNext] = useState<number | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [loading, setLoading] = useState(false);
  const [open, setOpen] = useState<AuditEntry | null>(null);
  const [known, setKnown] = useState<Record<string, string>>({});
  const [typed, setTyped] = useState('');
  const [text, setText] = useState('');
  const [from, setFrom] = useState('');
  const [to, setTo] = useState('');
  const [exporting, setExporting] = useState(false);
  const toast = useToast();
  // The search goes to the server a moment after typing stops.
  useEffect(() => {
    const timer = setTimeout(() => setText(typed), 350);
    return () => clearTimeout(timer);
  }, [typed]);

  const filters = useMemo(() => auditQuery({ area, actor, text, from, to, outcome }), [area, actor, text, from, to, outcome]);
  const query = useMemo<AuditQuery>(() => ({ limit: PAGE, ...filters }), [filters]);

  const load = (before?: number) => {
    setLoading(true);
    setError(null);
    const controller = new AbortController();
    api.audit.list(before ? { ...query, before } : query, { signal: controller.signal }).then(
      (page) => {
        setEntries((cur) => (before && cur ? [...cur, ...page.entries] : page.entries));
        setNext(page.next_before);
        setLoading(false);
      },
      (e: unknown) => {
        if ((e as { name?: string }).name === 'AbortError') return;
        setError(e instanceof Error ? e.message : 'The audit log did not load.');
        setLoading(false);
      },
    );
    return controller;
  };
  useEffect(() => {
    setEntries(null);
    const controller = load();
    return () => controller.abort();
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [query]);

  // Remember who has appeared, so the "who" filter can offer them.
  useEffect(() => {
    if (!entries?.length) return;
    setKnown((prev) => {
      const out = { ...prev };
      let grew = false;
      for (const e of entries) if (!(e.actor in out)) { out[e.actor] = actorName(e); grew = true; }
      return grew ? out : prev;
    });
  }, [entries]);

  const shown = entries ?? [];
  const failures = shown.filter(isAuthFailure).length;
  const filtered = !!(area || actor || outcome !== 'all' || text.trim() || from || to);
  const clearFilters = () => { setArea(''); setActor(''); setOutcome('all'); setTyped(''); setText(''); setFrom(''); setTo(''); };

  const columns: Column<AuditEntry>[] = [
    { id: 'time', header: 'When', width: 120, sort: (e) => e.id, cell: (e) => <Tooltip content={formatDateTime(e.time * 1000)}><span className="mp-num">{formatRelativeTime(e.time * 1000)}</span></Tooltip> },
    {
      id: 'actor', header: 'Who', sort: (e) => actorName(e),
      cell: (e) => <span className="set-audit__actor" data-type={kindOf(e.actor)}><span className="set-audit__actoricon" aria-hidden>{ACTOR_ICON[kindOf(e.actor)]}</span><span className="mp-truncate">{actorName(e)}</span></span>,
    },
    { id: 'action', header: 'What', sort: (e) => e.action, cell: (e) => <Action e={e} /> },
    { id: 'target', header: 'Target', hideBelow: 1180, cell: (e) => (e.target ? <span className="mp-mono mp-truncate set-audit__target">{e.target}</span> : <span className="mp-dim">—</span>) },
    { id: 'ip', header: 'From', hideBelow: 900, cell: (e) => (e.ip ? <span className="mp-mono">{e.ip}</span> : <span className="mp-dim">—</span>) },
    {
      id: 'ok', header: 'Outcome', width: 120, sort: (e) => (e.ok ? 1 : 0),
      cell: (e) => e.ok ? <Badge size="sm" tone="ok" icon={<CircleCheck size={11} />}>OK</Badge> : <Badge size="sm" tone="danger" icon={isAuthFailure(e) ? <ShieldAlert size={11} /> : <CircleX size={11} />}>{isAuthFailure(e) ? 'Refused' : 'Failed'}</Badge>,
    },
  ];

  // Every matching entry, built on the server: not only the pages loaded here.
  const exportCsv = async () => {
    setExporting(true);
    try {
      const { blob, filename } = await api.audit.exportCsv(filters);
      const url = URL.createObjectURL(blob);
      const a = document.createElement('a');
      a.href = url;
      a.download = filename;
      document.body.appendChild(a);
      a.click();
      a.remove();
      setTimeout(() => URL.revokeObjectURL(url), 2000);
    } catch (e) {
      toast.error('The export failed', e instanceof Error ? e.message : undefined);
    } finally {
      setExporting(false);
    }
  };

  return (
    <div className="set-stack">
      <div className="set-audit__filters">
        <Select aria-label="Action" data-testid="audit-action" value={area} onChange={setArea} options={AREAS.map(([value, label]) => ({ value, label }))} />
        <Select aria-label="Who" data-testid="audit-actor" value={actor} onChange={setActor} options={[{ value: '', label: 'Anyone' }, ...Object.entries(known).map(([value, label]) => ({ value, label }))]} />
        <Segmented<'all' | 'ok' | 'failed'> size="sm" aria-label="Outcome" value={outcome} onChange={setOutcome} options={[{ value: 'all', label: 'All' }, { value: 'ok', label: 'OK' }, { value: 'failed', label: 'Failed' }]} />
        <span className="mp-grow" />
        <Button size="sm" icon={<Download size={14} />} loading={exporting} disabled={shown.length === 0} onClick={() => void exportCsv()} data-testid="audit-export" title="Every entry that matches the filters, built on the server (up to 100,000)">Export all matching (CSV)</Button>
      </div>
      <div className="set-audit__filters" data-testid="audit-search">
        <Input
          size="sm" className="set-audit__find" value={typed} onChange={(e) => setTyped(e.target.value)} placeholder="Search action, target, who, address, detail" aria-label="Search the audit log" maxLength={200}
          prefix={<Search size={14} aria-hidden />}
          suffix={typed ? <button type="button" className="set-audit__clear" aria-label="Clear the search" onClick={() => { setTyped(''); setText(''); }}><X size={13} /></button> : undefined}
          data-testid="audit-q"
        />
        <span className="set-audit__dates" role="group" aria-label="Date range">
          <CalendarRange size={14} aria-hidden className="mp-muted" />
          <Input size="sm" type="date" value={from} max={to || undefined} onChange={(e) => setFrom(e.target.value)} aria-label="From (day)" data-testid="audit-from" />
          <span className="mp-muted">to</span>
          <Input size="sm" type="date" value={to} min={from || undefined} onChange={(e) => setTo(e.target.value)} aria-label="To (day, included)" data-testid="audit-to" />
        </span>
        {filtered && <Button size="sm" variant="ghost" icon={<X size={13} />} onClick={clearFilters}>Clear filters</Button>}
      </div>

      {failures > 0 && (
        <div className="set-audit__alert" role="status">
          <ShieldAlert size={16} aria-hidden />
          <span><strong>{failures} refused {failures === 1 ? 'attempt' : 'attempts'}</strong> in what is shown: wrong passwords, unknown keys and requests a role or key was not allowed to make.</span>
          {area !== 'auth.' && <Button size="sm" variant="ghost" onClick={() => { setArea('auth.'); setOutcome('failed'); }}>Show only these</Button>}
        </div>
      )}

      {error && !entries ? (
        <EmptyState illustration={<ErrorCrumbs />} title="The audit log did not load" description={error} action={<Button onClick={() => load()}>Try again</Button>} />
      ) : !entries ? (
        <Card pad><div className="mp-col" style={{ gap: 10 }}>{Array.from({ length: 8 }, (_, i) => <Skeleton key={i} height={30} radius={8} />)}</div></Card>
      ) : shown.length === 0 ? (
        <EmptyState
          compact illustration={<EmptySearch />} title={filtered ? 'Nothing matches' : 'The log is empty'}
          description={filtered ? 'Nothing in the whole log matches. Loosen the filters to see more.' : 'Admin actions and refused requests show up here as they happen.'}
          action={filtered ? <Button onClick={clearFilters}>Clear filters</Button> : undefined}
        />
      ) : (
        <Card className="set-audit__table" data-testid="audit-table">
          <DataTable dense caption="Audit log" columns={columns} rows={shown} rowKey={(e) => e.id} onRowClick={setOpen} />
        </Card>
      )}

      <div className="set-audit__foot">
        <span className="mp-muted mp-num" data-testid="audit-count">{entries ? `${shown.length} shown${next ? '' : ' · that is all of them'}` : ''}</span>
        <div className="mp-row">
          {error && entries && <span className="set-bad">{error}</span>}
          {next !== null && <Button size="sm" data-testid="audit-more" loading={loading} onClick={() => load(next)}>Load older entries</Button>}
        </div>
      </div>

      <Drawer open={!!open} onClose={() => setOpen(null)} width={460} title={open ? <span className="mp-row"><FileClock size={18} aria-hidden /> Audit entry</span> : undefined}>
        {open && (
          <div className="mp-col" style={{ gap: 16 }}>
            <div className="set-audit__hero" data-ok={open.ok || undefined}>
              {open.ok ? <CircleCheck size={22} /> : <ShieldAlert size={22} />}
              <div>
                <Action e={open} />
                <p>{open.ok ? 'Done.' : isAuthFailure(open) ? 'Refused.' : 'Failed.'}</p>
              </div>
            </div>
            <DescriptionList
              items={[
                ['When', <span key="t">{formatDateTime(open.time * 1000)} <span className="mp-muted">({formatRelativeTime(open.time * 1000)})</span></span>],
                ['Who', <span key="a" className="set-audit__actor" data-type={kindOf(open.actor)}><span className="set-audit__actoricon" aria-hidden>{ACTOR_ICON[kindOf(open.actor)]}</span>{actorName(open)} <Badge size="sm">{kindOf(open.actor)}</Badge></span>],
                ['Actor id', <code key="ai">{open.actor}</code>],
                ['Action', <code key="c">{open.action}</code>],
                ['Target', open.target ? <code key="g">{open.target}</code> : '—'],
                ['From', open.ip ? <code key="i">{open.ip}</code> : '—'],
                ['Entry', <code key="e">#{open.id}</code>],
              ]}
            />
            {Object.keys(open.detail).length > 0 && (
              <div>
                <span className="mp-eyebrow">Detail</span>
                <pre className="set-audit__detail mp-mono">{JSON.stringify(open.detail, null, 2)}</pre>
              </div>
            )}
            <p className="set-note">The audit log never holds secrets: no passwords, no key values, no prompts.</p>
            <Button onClick={() => { setActor(open.actor); setOpen(null); }}>Show everything by {actorName(open)}</Button>
          </div>
        )}
      </Drawer>
    </div>
  );
}
