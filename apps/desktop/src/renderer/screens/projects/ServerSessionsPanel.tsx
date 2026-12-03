/**
 * Server sessions of a project (or of every project), wherever they were started: this app, the web app,
 * Telegram, a schedule or a fleet. Open one to follow it in the Sessions screen; tick several to archive or
 * delete them together.
 */
import { useMemo, useState } from 'react';
import { Archive, ArchiveRestore, Bot, CheckSquare, Eye, Layers, Link2, MessagesSquare, RefreshCw, Search, Square, Trash2, UserRound, Users, X } from 'lucide-react';
import { Badge, Button, Callout, Checkbox, ConfirmDialog, EmptyScene, EmptyState, IconButton, IconTile, Input, Segmented, Spinner, Tooltip, formatRelativeTime, formatTokens } from '@moonpie/ui';
import type { ServerSessionRow } from '../../../shared/server-projects-api';
import { call, errorMessage } from '../../lib/ipc';
import { useApp } from '../../lib/store';
import { StatusDot, useAsync } from '../../components/common';

type Show = 'active' | 'archived';

const STATE: Record<string, { label: string; tone: 'neutral' | 'ok' | 'warn' | 'danger' | 'accent'; pulse?: boolean }> = {
  idle: { label: 'Idle', tone: 'neutral' },
  queued: { label: 'Waiting for a slot', tone: 'warn', pulse: true },
  running: { label: 'Working', tone: 'accent', pulse: true },
  awaiting_permission: { label: 'Needs approval', tone: 'warn', pulse: true },
  awaiting_input: { label: 'Has a question', tone: 'warn', pulse: true },
  interrupted: { label: 'Stopped', tone: 'neutral' },
  finished: { label: 'Done', tone: 'ok' },
  failed: { label: 'Failed', tone: 'danger' },
};

export function ServerSessionsPanel({ serverId, projectId, projectName }: { serverId: string; projectId: string; projectName: string }) {
  const toast = useApp((s) => s.toast);
  const fail = useApp((s) => s.fail);
  const openSession = useApp((s) => s.openSession);
  const upsert = useApp((s) => s.upsertSession);
  const [show, setShow] = useState<Show>('active');
  const [query, setQuery] = useState('');
  const [checked, setChecked] = useState(new Set<string>());
  const [opening, setOpening] = useState<string | null>(null);
  const [confirm, setConfirm] = useState<string[] | null>(null);
  const [bulkBusy, setBulkBusy] = useState(false);
  const list = useAsync(async () => {
    setChecked(new Set());
    return call('projects.sessions', { serverId, projectId, archived: show === 'archived' });
  }, [serverId, projectId, show]);

  const q = query.trim().toLowerCase();
  const rows = useMemo(() => (list.data?.sessions ?? []).filter((s) => !q || s.title.toLowerCase().includes(q) || s.model.toLowerCase().includes(q) || s.id.includes(q)), [list.data, q]);
  const mine = rows.filter((r) => r.mine);
  const allChecked = mine.length > 0 && mine.every((r) => checked.has(r.id));

  const open = async (row: ServerSessionRow) => {
    setOpening(row.id);
    try {
      const s = await call('projects.attachSession', { serverId, sessionId: row.id, projectName });
      upsert(s);
      await openSession(s.id);
    } catch (err) {
      fail(err, 'Could not open the session');
    } finally {
      setOpening(null);
    }
  };

  const bulk = async (action: 'archive' | 'unarchive' | 'delete', ids: string[]) => {
    setBulkBusy(true);
    try {
      const res = await call('projects.sessionsBulk', { serverId, sessionIds: ids, action });
      const verb = action === 'delete' ? 'Deleted' : action === 'archive' ? 'Archived' : 'Restored';
      if (res.done.length) toast('ok', `${verb} ${res.done.length} ${res.done.length === 1 ? 'session' : 'sessions'}`);
      if (res.failed.length) toast('danger', `${res.failed.length} could not be changed`, res.failed[0]!.error);
      list.reload();
    } catch (err) {
      toast('danger', 'That did not work', errorMessage(err));
    } finally {
      setBulkBusy(false);
    }
  };

  return (
    <div className="srvlist" data-testid="server-sessions">
      <div className="srvlist__bar">
        <IconTile icon={MessagesSquare} tone="mint" size="sm" />
        <strong className="grow">Sessions on the server</strong>
        <Segmented<Show>
          size="sm"
          aria-label="Which sessions"
          value={show}
          onChange={setShow}
          options={[
            { value: 'active', label: 'Active', icon: <MessagesSquare size={13} /> },
            { value: 'archived', label: 'Archived', icon: <Archive size={13} /> },
          ]}
        />
        <IconButton size="sm" label="Reload sessions" onClick={list.reload}>
          <RefreshCw size={14} />
        </IconButton>
      </div>
      <p className="muted small">Every session in this project, also those started on the web, in Telegram or by a schedule. Open one to follow it here and answer its approvals.</p>
      <div className="row" style={{ gap: 8 }}>
        <Input size="sm" type="search" className="grow" value={query} onChange={(e) => setQuery(e.target.value)} placeholder="Find a session" aria-label="Find a session" prefix={<Search size={14} />} />
        {mine.length > 0 && (
          <Button size="sm" variant="ghost" icon={allChecked ? <CheckSquare size={14} /> : <Square size={14} />} onClick={() => setChecked(allChecked ? new Set() : new Set(mine.map((r) => r.id)))}>
            {allChecked ? 'Select none' : 'Select all'}
          </Button>
        )}
      </div>
      {checked.size > 0 && (
        <div className="pfiles__bulk" data-testid="server-sessions-bulk">
          <CheckSquare size={15} />
          <span className="grow">{checked.size} selected</span>
          <Button size="sm" variant="ghost" icon={<X size={14} />} onClick={() => setChecked(new Set())}>Clear</Button>
          {show === 'active' ? (
            <Button size="sm" icon={<Archive size={14} />} loading={bulkBusy} onClick={() => void bulk('archive', [...checked])}>Archive</Button>
          ) : (
            <Button size="sm" icon={<ArchiveRestore size={14} />} loading={bulkBusy} onClick={() => void bulk('unarchive', [...checked])}>Unarchive</Button>
          )}
          <Button size="sm" variant="danger" icon={<Trash2 size={14} />} disabled={bulkBusy} onClick={() => setConfirm([...checked])} data-testid="server-sessions-delete">
            Delete
          </Button>
        </div>
      )}
      {list.loading && !list.data ? (
        <div className="center" style={{ height: 90 }}><Spinner size={20} /></div>
      ) : list.error ? (
        <Callout tone="danger" title="Could not list the sessions">{list.error}</Callout>
      ) : rows.length === 0 ? (
        <EmptyState compact illustration={<EmptyScene name={q ? 'no-results' : 'no-sessions'} />} artWidth={150} title={q ? 'No session matches' : show === 'archived' ? 'Nothing archived' : 'No sessions yet'} description={q ? 'Try other words.' : 'Start one with "Start a session on the server" above, or from the web app.'} />
      ) : (
        <div className="srvlist__rows">
          {rows.map((r) => {
            const st = STATE[r.state] ?? { label: r.state, tone: 'neutral' as const };
            return (
              <div key={r.id} className="srvlist__row" data-testid="server-session-row">
                <Checkbox checked={checked.has(r.id)} disabled={!r.mine} onChange={(on) => setChecked((c) => { const n = new Set(c); if (on) n.add(r.id); else n.delete(r.id); return n; })} aria-label={r.mine ? `Select ${r.title || r.id}` : 'Started by another key: only it can change this session'} />
                <span className="srvlist__kind" title={r.type === 'orchestrator' ? 'Orchestrator' : r.fleet_id ? 'Part of a fleet' : 'Agent'}>
                  <IconTile icon={r.type === 'orchestrator' ? Users : r.fleet_id ? Layers : Bot} tone={r.type === 'orchestrator' ? 'orchid' : r.fleet_id ? 'gold' : 'violet'} size="md" />
                </span>
                <span className="grow" style={{ minWidth: 0 }}>
                  <span className="truncate srvlist__title">{r.title || 'Untitled session'}</span>
                  <span className="srvlist__meta">
                    <StatusDot tone={st.tone} pulse={st.pulse} /> {st.label} · {r.model} · {r.message_count} {r.message_count === 1 ? 'message' : 'messages'}
                    {r.total_tokens > 0 ? ` · ${formatTokens(r.total_tokens)} tokens` : ''} · {formatRelativeTime(r.updated_at * 1000)}
                  </span>
                </span>
                {r.followedId && (
                  <Tooltip content="This app already follows it">
                    <Badge size="sm" tone="accent" icon={<Link2 size={11} />}>here</Badge>
                  </Tooltip>
                )}
                {!r.mine && (
                  <Tooltip content={`Started by ${r.owner || 'another key'}. You can read it; only its owner can message or change it.`}>
                    <Badge size="sm" icon={<UserRound size={11} />}>shared</Badge>
                  </Tooltip>
                )}
                <Button size="sm" icon={<Eye size={14} />} loading={opening === r.id} onClick={() => void open(r)} data-testid="server-session-open">
                  Open
                </Button>
              </div>
            );
          })}
        </div>
      )}
      <ConfirmDialog
        open={confirm !== null}
        onClose={() => setConfirm(null)}
        danger
        confirmLabel={`Delete ${confirm?.length ?? 0} ${confirm?.length === 1 ? 'session' : 'sessions'}`}
        title={`Delete ${confirm?.length ?? 0} ${confirm?.length === 1 ? 'session' : 'sessions'} on the server?`}
        description="Each one is stopped and its transcript is deleted on the server, for every app. Files they changed in the project stay as they are. This cannot be undone."
        onConfirm={() => {
          const ids = confirm ?? [];
          setConfirm(null);
          void bulk('delete', ids);
        }}
      />
    </div>
  );
}
