import { useState } from 'react';
import { Link } from 'react-router';
import { Power, RefreshCw, ScrollText, ServerCog } from 'lucide-react';
import { Badge, Button, Card, ConfirmDialog, DataTable, EmptyQueue, EmptyState, ErrorCrumbs, Skeleton, StatusPill, formatRelativeTime, formatSeconds, useToast, type Column } from '@moonpie/ui';
import { ApiError, api, invalidateQueries, useQuery, type ServiceStatus } from '../../../api';
import { ConfigGate, CopyChip, ReadOnlyNote, SetCard, useAdminOnly } from '../shared';
import { SchemaFields } from '../SchemaForm';
import { RestartServerButton } from '../RestartServer';
import { SettingTip } from '../../../components/SettingHelp';

/** Child processes of the server (`GET /api/services`, `monitor:read`); restarting one needs `admin`. */
export default function ServicesSection() {
  const toast = useToast();
  const adminOnly = useAdminOnly();
  const q = useQuery('services', (signal) => api.services.list({ signal }), { refreshMs: 5000 });
  const [restart, setRestart] = useState<ServiceStatus | null>(null);
  const list = q.data;

  if (q.error && !list) return <EmptyState illustration={<ErrorCrumbs />} title="The services did not load" description={q.error.message} action={<Button onClick={() => void q.refetch()}>Try again</Button>} />;
  if (!list) return <div className="set-stack"><Skeleton height={220} radius={20} /></div>;

  const now = Date.now() / 1000;
  const columns: Column<ServiceStatus>[] = [
    { id: 'id', header: 'Service', sort: (s) => s.id, cell: (s) => <span className="set-svc" title={s.log_file ? `Log: ${s.log_file}` : undefined}><strong className="mp-mono">{s.id}</strong><span className="mp-muted">{s.kind}</span></span> },
    { id: 'state', header: 'State', width: 130, sort: (s) => s.state, cell: (s) => <StatusPill size="sm" status={s.state === 'running' && !s.healthy ? 'degraded' : s.state} label={s.state === 'running' && !s.healthy ? 'Not answering' : undefined} /> },
    { id: 'up', header: 'Up for', width: 110, hideBelow: 700, sort: (s) => s.started_at ?? 0, cell: (s) => <span className="mp-num">{s.started_at && s.state !== 'stopped' ? formatSeconds(Math.max(0, now - s.started_at)) : '—'}</span> },
    { id: 'pid', header: 'PID', width: 90, hideBelow: 900, cell: (s) => <span className="mp-num mp-mono">{s.pid ?? '—'}</span> },
    {
      id: 'restarts', header: 'Restarts', width: 150, hideBelow: 820, sort: (s) => s.restarts,
      cell: (s) => (
        <span className="mp-num">
          {s.restarts}
          {s.last_exit && <span className="mp-muted" title={`Last exit: ${s.last_exit.signal ? `signal ${s.last_exit.signal}` : `code ${s.last_exit.code ?? '—'}`}`}> · last exit {formatRelativeTime(s.last_exit.at * 1000)}</span>}
        </span>
      ),
    },
    { id: 'log', header: 'Log file', hideBelow: 1900, cell: (s) => (s.log_file ? <CopyChip text={s.log_file} label="the log path" /> : <span className="mp-dim">—</span>) },
    {
      id: 'act', header: '', width: 210,
      cell: (s) => (
        <span className="mp-row" style={{ gap: 4, justifyContent: 'flex-end' }}>{!adminOnly && s.log_file && <Link className="mp-btn mp-btn--ghost mp-btn--sm" to={`/logs/${encodeURIComponent(s.id)}`} title={`Read and follow the log of ${s.id}`} data-testid={`service-log-${s.id}`}><ScrollText size={13} aria-hidden /> Log</Link>}<Button size="sm" icon={<RefreshCw size={13} />} data-testid={`service-restart-${s.id}`} disabled={!!adminOnly} title={adminOnly || undefined} onClick={() => setRestart(s)}>Restart</Button><SettingTip path="ui.services.restart" label="Restart a service" chip={false} /></span>
      ),
    },
  ];
  const unhealthy = list.filter((s) => !s.healthy && s.state !== 'stopped').length;

  return (
    <div className="set-stack">
      <ReadOnlyNote />
      {list.length === 0 ? (
        <EmptyState
          illustration={<EmptyQueue />} artWidth={220} title="No child processes right now"
          description="The server starts one for each managed llama-server replica, each generator worker and the tunnel. External models run on their own, so they do not show here."
        />
      ) : (
        <Card className="set-audit__table" data-testid="services-table">
          <div className="set-tablehead">
            <span><ServerCog size={15} aria-hidden /> {list.length} {list.length === 1 ? 'service' : 'services'}</span>
            {unhealthy > 0 ? <Badge tone="warn">{unhealthy} not healthy</Badge> : <Badge tone="ok">All healthy</Badge>}
          </div>
          <DataTable dense caption="Services" columns={columns} rows={list} rowKey={(s) => s.id} />
        </Card>
      )}
      {!adminOnly && (
        <SetCard
          icon={<Power size={18} />} title={<>The whole server <SettingTip path="ui.system.restart" label="Restart the server" chip={false} /></>} id="server-restart"
          description="Restart Moon-Pie itself: every service above, every model and running job stops, and the supervisor starts it again. The dialog lists what is running first."
          actions={<RestartServerButton label="Restart server…" />}
        >
          <ConfigGate><SchemaFields path={['settings', 'server']} /></ConfigGate>
        </SetCard>
      )}
      <p className="set-note">Log files are on the server, rotated at 20 MB, five kept.{!adminOnly && <> The owner reads them under <Link to="/logs">Logs</Link>.</>} CPU and memory of each process are on the monitor.</p>
      <ConfirmDialog
        open={!!restart} onClose={() => setRestart(null)} danger title={`Restart ${restart?.id ?? ''}?`} confirmLabel="Restart"
        description="The process is stopped and started again. Requests it is serving right now fail; a model has to load again before it answers."
        onConfirm={async () => {
          if (!restart) return;
          try {
            await api.services.restart(restart.id);
            invalidateQueries('services');
            toast.ok('Restarting', restart.id);
          } catch (e) {
            toast.error('The restart was refused', e instanceof ApiError ? e.message : undefined);
            throw e;
          }
        }}
      />
    </div>
  );
}
