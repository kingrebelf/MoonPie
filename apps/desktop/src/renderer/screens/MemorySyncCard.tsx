/** Global memory sync with a server's per-owner memory (docs/MEMORY-SYNC.md): pick a server, sync now, sync automatically. */
import { useEffect, useState } from 'react';
import { ArrowDown, ArrowUp, CircleAlert, CloudCog, CloudOff, GitMerge, RefreshCcw, Trash2 } from 'lucide-react';
import { Badge, Button, Select, Switch, Tooltip, formatRelativeTime } from '@moonpie/ui';
import type { MemorySyncReport, MemorySyncStatus } from '../../shared/types';
import { call, errorMessage } from '../lib/ipc';
import { useApp, useSettings } from '../lib/store';

/** "3 sent, 1 received, 1 conflict (both kept)" pieces of a report, for chips. */
export function syncSummary(report: MemorySyncReport | null): { icon: 'up' | 'down' | 'merge' | 'trash' | 'alert'; text: string; title?: string }[] {
  if (!report) return [];
  const out: { icon: 'up' | 'down' | 'merge' | 'trash' | 'alert'; text: string; title?: string }[] = [];
  if (report.pushed.length) out.push({ icon: 'up', text: `${report.pushed.length} sent` });
  if (report.pulled.length) out.push({ icon: 'down', text: `${report.pulled.length} received` });
  const deleted = report.deletedLocal.length + report.deletedRemote.length;
  if (deleted) out.push({ icon: 'trash', text: `${deleted} deleted` });
  if (report.conflicts.length) out.push({ icon: 'merge', text: `${report.conflicts.length} conflict${report.conflicts.length === 1 ? '' : 's'}, both kept` });
  const failed = report.failed ?? [];
  if (failed.length) out.push({ icon: 'alert', text: `${failed.length} not synced`, title: failed.slice(0, 5).map((f) => `${f.name}: ${f.error}`).join('\n') });
  return out;
}

const ICONS = { up: <ArrowUp size={12} />, down: <ArrowDown size={12} />, merge: <GitMerge size={12} />, trash: <Trash2 size={12} />, alert: <CircleAlert size={12} /> };

export function MemorySyncCard({ onSynced }: { onSynced: () => void }) {
  const settings = useSettings();
  const updateSettings = useApp((s) => s.updateSettings);
  const toast = useApp((s) => s.toast);
  const [status, setStatus] = useState<MemorySyncStatus | null>(null);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const servers = settings.servers.filter((s) => s.hasKey);
  const serverId = settings.memory.syncServerId;

  useEffect(() => {
    let live = true;
    call('memory.sync.status').then(
      (s) => live && setStatus(s),
      () => undefined,
    );
    return () => {
      live = false;
    };
  }, [serverId]);

  const sync = async () => {
    setBusy(true);
    setError(null);
    try {
      const s = await call('memory.sync.run', {});
      setStatus(s);
      const parts = syncSummary(s.lastReport);
      toast('ok', 'Memory synced', parts.length ? parts.map((p) => p.text).join(', ') : 'Everything was already the same.');
      onSynced();
    } catch (err) {
      setError(errorMessage(err));
    } finally {
      setBusy(false);
    }
  };

  const parts = syncSummary(status?.lastReport ?? null);
  const shownError = error ?? status?.lastError ?? null;

  return (
    <div className="memsync" data-testid="memory-sync" data-server={serverId ?? ''}>
      <div className="memsync__icon" data-on={!!serverId} aria-hidden>
        {serverId ? <CloudCog size={18} /> : <CloudOff size={18} />}
      </div>
      <div className="memsync__body">
        <div className="memsync__title">Sync with a server</div>
        <div className="memsync__hint">
          {serverId
            ? 'Global memory here and the server’s memory for your key are kept the same. Newest wins; on a conflict both versions are kept.'
            : 'Share global memories with the agents that run on a Moon-Pie server under your key.'}
        </div>
        {serverId && (
          <div className="memsync__state" data-testid="memory-sync-state">
            {status?.lastSyncAt ? <span className="muted tiny">Last sync {formatRelativeTime(status.lastSyncAt)}</span> : <span className="muted tiny">Not synced yet</span>}
            {parts.map((p) => (
              <Badge key={p.text} size="sm" tone={p.icon === 'alert' ? 'danger' : p.icon === 'merge' ? 'gold' : p.icon === 'trash' ? 'neutral' : 'info'} icon={ICONS[p.icon]}>
                {p.title ? <span title={p.title}>{p.text}</span> : p.text}
              </Badge>
            ))}
            {shownError && (
              <Badge size="sm" tone="danger" data-testid="memory-sync-error">
                {shownError}
              </Badge>
            )}
          </div>
        )}
      </div>
      <div className="memsync__controls">
        <Select<string>
          size="sm"
          aria-label="Server to sync with"
          value={serverId ?? ''}
          onChange={(v) => void updateSettings({ memory: { syncServerId: v || null } })}
          options={[{ value: '', label: servers.length ? 'No sync' : 'No server with a key' }, ...servers.map((s) => ({ value: s.id, label: s.name }))]}
          data-testid="memory-sync-server"
        />
        {serverId && (
          <>
            <Tooltip content="Sync now: copy new and changed memories both ways">
              <Button size="sm" variant="primary" icon={<RefreshCcw size={14} />} loading={busy} onClick={() => void sync()} data-testid="memory-sync-now">
                Sync now
              </Button>
            </Tooltip>
            <Switch checked={settings.memory.syncAuto} onChange={(syncAuto) => void updateSettings({ memory: { syncAuto } }).then(() => (syncAuto && !busy ? sync() : undefined))} label="Automatically" description="At start and every 15 minutes" />
          </>
        )}
      </div>
    </div>
  );
}
