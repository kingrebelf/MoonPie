import { useState, type ReactElement } from 'react';
import {
  ArchiveRestore, CalendarClock, CheckSquare, Download, FileArchive, HardDrive, Hand, History, KeyRound, Layers, ListChecks, Mic, PlayCircle, RefreshCw, ShieldAlert, Square, Star, Terminal, Trash2,
} from 'lucide-react';
import { Badge, Button, Callout, Checkbox, ConfirmDialog, Dialog, EmptyState, IconButton, Menu, Meter, Skeleton, Switch, formatBytes, formatRelativeTime, useToast } from '@moonpie/ui';
import { RESTART_COMMANDS } from '@moonpie/shared';
import type { BackupManifestInfo, RestoreResponse, StoredBackup, StoredBackupList } from '@moonpie/shared';
import { SettingLabel } from '../../../../components/SettingHelp';
import { ApiError, api, invalidateQueries } from '../../../../api';
import { CopyChip, SetCard } from '../../shared';
import { manifestParts, restoreCommands, select, selectedBytes, type PartId } from './logic';

const said = (e: unknown, fallback: string): string => (e instanceof ApiError && e.isNetwork ? 'The server did not answer.' : e instanceof Error && e.message ? e.message.replace(/^./, (c) => c.toUpperCase()) : fallback);

const PART_ICON: Record<PartId, ReactElement> = {
  database: <FileArchive size={11} aria-hidden />,
  secrets: <KeyRound size={11} aria-hidden />,
  metrics: <History size={11} aria-hidden />,
  projects: <Layers size={11} aria-hidden />,
  voices: <Mic size={11} aria-hidden />,
  favourites: <Star size={11} aria-hidden />,
};

function saveBlob(blob: Blob, filename: string): void {
  const url = URL.createObjectURL(blob);
  const a = document.createElement('a');
  a.href = url;
  a.download = filename;
  document.body.appendChild(a);
  a.click();
  a.remove();
  setTimeout(() => URL.revokeObjectURL(url), 4000);
}

/** Restore choices for one stored backup: only the parts its manifest says it has are offered. */
function RestoreStoredDialog({ backup, dir, onClose, onStaged }: { backup: StoredBackup | null; dir: string; onClose: () => void; onStaged: (r: RestoreResponse) => void }) {
  const [config, setConfig] = useState(false);
  const [projects, setProjects] = useState(false);
  const [metrics, setMetrics] = useState(false);
  const [voices, setVoices] = useState(true);
  const [favourites, setFavourites] = useState(true);
  const [sure, setSure] = useState(false);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const m: BackupManifestInfo | null = backup?.manifest ?? null;
  const close = () => {
    setSure(false);
    setError(null);
    onClose();
  };
  const go = async () => {
    if (!backup) return;
    setBusy(true);
    setError(null);
    try {
      const res = await api.backups.restore(backup.name, {
        config: config ? 'replace' : 'keep', projects: projects && !!m?.includes_projects, metrics: metrics && !!m?.includes_metrics,
        voices: voices && !!m?.includes_voices, favourites: favourites && !!m?.includes_favourites,
      });
      onStaged(res);
      close();
    } catch (e) {
      setError(said(e, 'The backup was refused.'));
    } finally {
      setBusy(false);
    }
  };
  return (
    <Dialog
      open={!!backup} onClose={close} width={600} title="Restore from this backup?" description={backup ? `${backup.name} · ${formatBytes(backup.bytes)}` : undefined}
      footer={
        <>
          <Button variant="ghost" onClick={close}>Cancel</Button>
          <Button variant="danger" data-testid="stored-restore-confirm" icon={<ArchiveRestore size={15} />} disabled={!sure} loading={busy} onClick={() => void go()}>Stage the restore</Button>
        </>
      }
    >
      <div className="mp-col" style={{ gap: 14 }}>
        <Callout tone="danger" icon={<ShieldAlert size={17} aria-hidden />} title="This replaces the database">
          Users, keys, usage, jobs and the audit log go back to this backup when the server next starts. Nothing changes before the restart.
        </Callout>
        <fieldset className="set-group">
          <legend>Also bring back</legend>
          <Switch checked={config} onChange={setConfig} label={<SettingLabel path="ui.backup.restore_config" label="The settings (config.json)" />} description="Off keeps the settings this server has now." />
          {m?.includes_voices && <Switch checked={voices} onChange={setVoices} data-testid="stored-restore-voices" label={<span className="bk-optlabel"><Mic size={14} aria-hidden /> Voice library</span>} description="Adds the voices that are missing here. A voice that exists is never overwritten." />}
          {m?.includes_favourites && <Switch checked={favourites} onChange={setFavourites} label={<span className="bk-optlabel"><Star size={14} aria-hidden /> Starred results ({m.favourites ?? 0})</span>} description="Adds missing files of starred results; existing files stay." />}
          {m?.includes_projects && <Switch checked={projects} onChange={setProjects} label={<SettingLabel path="ui.backup.restore_projects" label="Agent projects" />} description="projects/, agents/ and skills/ are replaced as a whole." />}
          {m?.includes_metrics && <Switch checked={metrics} onChange={setMetrics} label={<SettingLabel path="ui.backup.restore_metrics" label="Monitor history" />} description="The charts of the Monitor page." />}
        </fieldset>
        <details className="bk-cli">
          <summary><Terminal size={14} aria-hidden /> Or restore it on the machine</summary>
          <p className="set-note">Over SSH, as the Moon-Pie user. The second line restarts the server so the restore is applied. Add <code>--projects</code> or <code>--metrics</code> only to replace those as a whole.</p>
          <pre className="bk-cli__code" data-testid="stored-restore-cli">{backup ? restoreCommands(dir, backup.name, m) : ''}</pre>
          {backup && <CopyChip text={restoreCommands(dir, backup.name, m)} label="the restore commands" />}
        </details>
        {error && <Callout tone="danger" title="The backup was refused"><span>{error}</span></Callout>}
        <Checkbox checked={sure} onChange={setSure} label="I understand that newer data will be lost" />
      </div>
    </Dialog>
  );
}

/**
 * The backups in the server's backup folder: a storage meter, one row per archive with what it holds, download,
 * restore and delete, and a selection bar to delete many at once (all, scheduled, made by hand, all but the newest).
 */
export function StoredBackupsCard({ status, loading, error, onRetry, nowMs }: { status: StoredBackupList | undefined; loading: boolean; error: Error | null; onRetry: () => void; nowMs: number }) {
  const toast = useToast();
  const [selected, setSelected] = useState<Set<string>>(new Set());
  const [confirmDelete, setConfirmDelete] = useState<string[] | null>(null);
  const [restoring, setRestoring] = useState<StoredBackup | null>(null);
  const [running, setRunning] = useState(false);
  const [downloading, setDownloading] = useState<string | null>(null);
  const list = status?.backups ?? [];
  const visibleSelected = new Set([...selected].filter((name) => list.some((b) => b.name === name)));
  const used = status?.total_bytes ?? 0;
  const free = status?.free_bytes ?? null;
  const share = free !== null && used + free > 0 ? used / (used + free) : undefined;

  const refresh = () => invalidateQueries('system-backups');
  const runNow = async () => {
    setRunning(true);
    try {
      const b = await api.backups.run();
      toast.ok('Backup written', `${b.name} · ${formatBytes(b.bytes)}`);
      refresh();
    } catch (e) {
      toast.error('The backup failed', said(e, 'Try again.'));
      refresh();
    } finally {
      setRunning(false);
    }
  };
  const download = async (b: StoredBackup) => {
    setDownloading(b.name);
    try {
      saveBlob(await api.backups.download(b.name), b.name);
    } catch (e) {
      toast.error('The download failed', said(e, 'Try again.'));
    } finally {
      setDownloading(null);
    }
  };
  const deleteMany = async (names: string[]) => {
    let done = 0;
    const failed: string[] = [];
    for (const name of names) {
      try {
        await api.backups.remove(name);
        done += 1;
      } catch {
        failed.push(name);
      }
    }
    setSelected(new Set());
    refresh();
    if (done) toast.ok(`Deleted ${done} backup${done === 1 ? '' : 's'}`);
    if (failed.length) {
      toast.error(`${failed.length} could not be deleted`, failed.join(', '));
      throw new Error('some backups were not deleted');
    }
  };

  const allChecked = list.length > 0 && visibleSelected.size === list.length;
  const keep = status?.schedule.keep ?? 7;

  return (
    <SetCard
      id="backup-stored"
      icon={<HardDrive size={18} />}
      title={<SettingLabel path="ui.backup.stored" label="Backups on the server" />}
      description={status ? <>Kept in <code>{status.dir}</code>. Download one to keep a copy on another machine.</> : 'Backups the server wrote to its backup folder.'}
      actions={
        <div className="mp-row">
          <IconButton label="Refresh the list" onClick={onRetry}><RefreshCw size={15} /></IconButton>
          <Button variant="primary" size="sm" icon={<PlayCircle size={15} />} loading={running} disabled={status?.schedule.running} data-testid="backup-run-now" onClick={() => void runNow()}>
            Back up to the server now
          </Button>
        </div>
      }
    >
      {loading && !status && <Skeleton height={120} radius={14} />}
      {error && !status && <Callout tone="danger" title="The list did not load" action={<Button size="sm" onClick={onRetry}>Try again</Button>}>{error.message}</Callout>}
      {status && (
        <>
          <div className="bk-disk" data-testid="backup-disk">
            <div className="bk-disk__icon"><HardDrive size={20} aria-hidden /></div>
            <div className="bk-disk__body">
              <div className="bk-disk__line">
                <strong>{list.length} backup{list.length === 1 ? '' : 's'} · {formatBytes(used)}</strong>
                {free !== null && <span>{formatBytes(free)} free on this disk</span>}
              </div>
              <Meter value={share} label="Space the backups take on their disk" />
            </div>
            {status.schedule.next_at && (
              <div className="bk-disk__next"><CalendarClock size={14} aria-hidden /> Next {formatRelativeTime(status.schedule.next_at * 1000)}</div>
            )}
          </div>

          {list.length === 0 ? (
            <EmptyState compact title="No backups here yet" description="Turn on the schedule above, or write one now with the button at the top of this card." />
          ) : (
            <>
              <div className={`bk-bulk${visibleSelected.size ? ' bk-bulk--active' : ''}`} role="toolbar" aria-label="Select backups">
                <Checkbox checked={allChecked} onChange={(v) => setSelected(v ? select.all(list) : select.none())} label={visibleSelected.size ? `${visibleSelected.size} selected · ${formatBytes(selectedBytes(list, visibleSelected))}` : 'Select all'} data-testid="backup-select-all" />
                <Menu
                  label="Select"
                  trigger={<Button size="sm" variant="ghost" icon={<ListChecks size={14} />}>Select…</Button>}
                  items={[
                    { id: 'scheduled', label: 'All scheduled backups', icon: <CalendarClock size={14} />, onSelect: () => setSelected(select.scheduled(list)) },
                    { id: 'manual', label: 'All made by hand', icon: <Hand size={14} />, onSelect: () => setSelected(select.manual(list)) },
                    { id: 'older', label: `All but the newest ${keep}`, icon: <Layers size={14} />, onSelect: () => setSelected(select.allButNewest(list, keep)) },
                    { id: 'month', label: 'Older than 30 days', icon: <History size={14} />, onSelect: () => setSelected(select.olderThan(list, 30, nowMs / 1000)) },
                    { id: 'none', label: 'Clear the selection', icon: <Square size={14} />, onSelect: () => setSelected(select.none()) },
                  ]}
                />
                <Button size="sm" variant="danger" icon={<Trash2 size={14} />} disabled={visibleSelected.size === 0} data-testid="backup-delete-selected" onClick={() => setConfirmDelete([...visibleSelected])}>
                  Delete selected
                </Button>
              </div>
              <ul className="bk-list" data-testid="backup-list">
                {list.map((b) => {
                  const checked = visibleSelected.has(b.name);
                  return (
                    <li key={b.name} className={`bk-item${checked ? ' bk-item--checked' : ''}`} data-testid="backup-row">
                      <button type="button" className="bk-item__check" role="checkbox" aria-checked={checked} aria-label={`Select ${b.name}`} onClick={() => setSelected((s) => select.toggle(s, b.name))}>
                        {checked ? <CheckSquare size={17} aria-hidden /> : <Square size={17} aria-hidden />}
                      </button>
                      <div className={`bk-item__icon${b.scheduled ? ' bk-item__icon--auto' : ''}`} title={b.scheduled ? 'Written by the schedule' : 'Made by hand'}>
                        {b.scheduled ? <CalendarClock size={17} aria-hidden /> : <Hand size={17} aria-hidden />}
                      </div>
                      <div className="bk-item__main">
                        <div className="bk-item__title">
                          <strong>{new Date(b.created_at * 1000).toLocaleString(undefined, { dateStyle: 'medium', timeStyle: 'short' })}</strong>
                          <span className="bk-item__meta">{formatBytes(b.bytes)} · {formatRelativeTime(b.created_at * 1000)}</span>
                          {b.encrypted && <Badge size="sm" tone="neutral">encrypted</Badge>}
                          {!b.manifest && <Badge size="sm" tone="warn">manifest unreadable</Badge>}
                        </div>
                        <div className="bk-item__parts">
                          {manifestParts(b.manifest).map((p) => <span key={p.id} className={`bk-part bk-part--${p.id}`}>{PART_ICON[p.id]} {p.label}</span>)}
                        </div>
                        <code className="bk-item__name">{b.name}</code>
                      </div>
                      <div className="bk-item__actions">
                        <IconButton label={`Download ${b.name}`} loading={downloading === b.name} onClick={() => void download(b)}><Download size={15} /></IconButton>
                        <IconButton label={`Restore from ${b.name}`} onClick={() => setRestoring(b)}><ArchiveRestore size={15} /></IconButton>
                        <IconButton label={`Delete ${b.name}`} onClick={() => setConfirmDelete([b.name])}><Trash2 size={15} /></IconButton>
                      </div>
                    </li>
                  );
                })}
              </ul>
            </>
          )}

          <details className="bk-cli">
            <summary><Terminal size={14} aria-hidden /> How to restore one</summary>
            <ol className="bk-steps">
              <li><ArchiveRestore size={14} aria-hidden /> Press <b>Restore from it</b> on a backup, choose what to bring back, and restart Moon-Pie. Or, on the machine:</li>
              <li><Terminal size={14} aria-hidden /> <code>moonpie-server restore --file {status.dir}/&lt;name&gt;</code> (add <code>--voices --favourites</code> to bring those back), then <code>{RESTART_COMMANDS.user}</code>.</li>
              <li><History size={14} aria-hidden /> What a restore replaces is kept beside it as <code>*.before-restore-&lt;time&gt;</code>, so it can be undone by hand.</li>
            </ol>
          </details>
        </>
      )}

      <ConfirmDialog
        open={confirmDelete !== null} onClose={() => setConfirmDelete(null)} danger
        title={confirmDelete && confirmDelete.length > 1 ? `Delete ${confirmDelete.length} backups?` : 'Delete this backup?'}
        confirmLabel={confirmDelete && confirmDelete.length > 1 ? `Delete ${confirmDelete.length}` : 'Delete'}
        description={confirmDelete ? `${formatBytes(selectedBytes(list, new Set(confirmDelete)))} are freed. A deleted backup cannot be brought back.` : undefined}
        onConfirm={async () => {
          if (confirmDelete) await deleteMany(confirmDelete);
        }}
      />
      <RestoreStoredDialog
        backup={restoring} dir={status?.dir ?? ''} onClose={() => setRestoring(null)}
        onStaged={(r) => {
          invalidateQueries('system-restore');
          toast.ok('Restore staged', `It is applied when the server next starts${r.skipped.length ? `; left out: ${r.skipped.join(', ')}` : ''}.`);
        }}
      />
    </SetCard>
  );
}
