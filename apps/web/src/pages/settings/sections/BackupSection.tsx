import { useRef, useState } from 'react';
import { ArchiveRestore, DatabaseBackup, Download, FileArchive, History, KeyRound, Layers, Mic, ShieldAlert, Star, Undo2, Upload } from 'lucide-react';
import { Badge, Button, Callout, Checkbox, ConfirmDialog, Dialog, RiskConfirmDialog, Switch, formatBytes, formatRelativeTime, useToast } from '@moonpie/ui';
import { helpFor } from '@moonpie/shared/help';
import { SettingLabel } from '../../../components/SettingHelp';
import { ApiError, api, invalidateQueries, useQuery, type RestoreResponse } from '../../../api';
import { RestartCommands, SetCard } from '../shared';
import { RestartServerButton } from '../RestartServer';
import { BackupScheduleCard } from './backup/BackupScheduleCard';
import { StoredBackupsCard } from './backup/StoredBackupsCard';
import { estimateSlices, estimateTotal } from './backup/logic';
import './backup/backups.css';

const said = (e: unknown, fallback: string): string => (e instanceof ApiError && e.isNetwork ? 'The server did not answer.' : e instanceof Error && e.message ? e.message.replace(/^./, (c) => c.toUpperCase()) : fallback);

/** Hand a blob to the browser as a file download. */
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

interface LastBackup {
  filename: string;
  size: number;
  parts: string[];
}

/** A list of archive entries or live paths, as the server names them. */
function Names({ items, testId }: { items: readonly string[]; testId?: string }) {
  return <ul className="set-plain set-names" data-testid={testId}>{items.map((item) => <li key={item}><code>{item}</code></li>)}</ul>;
}

/**
 * `POST /api/system/backup` answers with the archive itself, streamed while it is built, so a backup is a download:
 * the server keeps nothing of it. Backups the server writes itself (the schedule, "Back up to the server now") are in
 * its backup folder and listed below (`/api/system/backups`). `POST /api/system/restore` takes an archive and stages it for the next start;
 * `GET /api/system/restore` says what is staged and what the last applied restore did, `DELETE` drops a staged one.
 */
export default function BackupSection() {
  const toast = useToast();
  const status = useQuery('system-restore', (signal) => api.system.restoreStatus({ signal }));
  // What goes into the archive beyond the database and the config. All off by default, like the server.
  const [secrets, setSecrets] = useState(false);
  const [metrics, setMetrics] = useState(false);
  const [projects, setProjects] = useState(false);
  const [voices, setVoices] = useState(false);
  const [favourites, setFavourites] = useState(false);
  const stored = useQuery('system-backups', (signal) => api.backups.list({ signal }));
  const estimate = useQuery('system-backup-estimate', (signal) => api.backups.estimate({ signal }));
  const nowMs = Date.now();
  const [busy, setBusy] = useState(false);
  const [received, setReceived] = useState(0);
  const [last, setLast] = useState<LastBackup | null>(null);
  // Restore: the chosen file and what of it may replace live data.
  const [file, setFile] = useState<File | null>(null);
  const [replaceConfig, setReplaceConfig] = useState(false);
  const [withProjects, setWithProjects] = useState(false);
  const [withMetrics, setWithMetrics] = useState(false);
  const [withVoices, setWithVoices] = useState(false);
  const [withFavourites, setWithFavourites] = useState(false);
  const [sure, setSure] = useState(false);
  const [restoring, setRestoring] = useState(false);
  const [restoreError, setRestoreError] = useState<string | null>(null);
  const [staged, setStaged] = useState<RestoreResponse | null>(null);
  const [cancel, setCancel] = useState(false);
  /** A dangerous option waiting for its confirmation (the help registry's words). */
  const [asking, setAsking] = useState<null | { key: string; label: string; apply: () => void }>(null);
  const askThenSet = (key: string, label: string, on: boolean, apply: (v: boolean) => void) => {
    if (!on || helpFor(key)?.risk !== 'danger') return apply(on);
    setAsking({ key, label, apply: () => apply(true) });
  };
  const picker = useRef<HTMLInputElement>(null);
  const abort = useRef<AbortController | null>(null);

  const backup = async () => {
    setBusy(true);
    setReceived(0);
    const ctl = new AbortController();
    abort.current = ctl;
    try {
      const { blob, filename } = await api.system.backup({ include_secrets: secrets, include_metrics: metrics, include_projects: projects, include_voices: voices, include_favourites: favourites }, setReceived, { signal: ctl.signal });
      saveBlob(blob, filename);
      setLast({ filename, size: blob.size, parts: [secrets ? 'the master key' : '', metrics ? 'monitor history' : '', projects ? 'agent projects' : '', voices ? 'the voice library' : '', favourites ? 'starred results' : ''].filter(Boolean) });
      toast.ok('Backup downloaded', filename);
    } catch (e) {
      if (!ctl.signal.aborted) toast.error('The backup failed', said(e, 'Try again.'));
    } finally {
      setBusy(false);
      abort.current = null;
    }
  };
  const pick = (f: File | null) => {
    setFile(f);
    setSure(false);
    setReplaceConfig(false);
    setWithProjects(false);
    setWithMetrics(false);
    setWithVoices(false);
    setWithFavourites(false);
    setRestoreError(null);
  };
  const restore = async () => {
    if (!file) return;
    setRestoring(true);
    setRestoreError(null);
    try {
      const res = await api.system.restore(file, { config: replaceConfig ? 'replace' : 'keep', projects: withProjects, metrics: withMetrics, voices: withVoices, favourites: withFavourites });
      setStaged(res);
      setFile(null);
      invalidateQueries('system-restore');
      toast.ok('Restore staged', 'It is applied when the server next starts.');
    } catch (e) {
      setRestoreError(said(e, 'The archive was refused.'));
    } finally {
      setRestoring(false);
    }
  };

  const pending = status.data?.pending ?? null;
  const applied = status.data?.last_applied ?? null;
  const e = estimate.data;
  const size = (bytes: number | undefined, extra?: string) => (bytes === undefined ? null : <Badge size="sm" tone="neutral" outline>{`≈ ${formatBytes(bytes)}${extra ? ` · ${extra}` : ''}`}</Badge>);
  const choice = { metrics, projects, voices, favourites };

  return (
    <div className="set-stack">
      <SetCard icon={<DatabaseBackup size={18} />} title={<SettingLabel path="ui.backup.download" label="Download a backup" />} description="One gzip archive with the database (users, key fingerprints, usage, the audit log, jobs) and config.json. Model weights are never in it, and of the generated files only the voice library and starred results, if you ask. Everything else is your choice:">
        <div className="set-optlist">
          <Switch
            checked={secrets} onChange={(v) => askThenSet('ui.backup.include_secrets', 'Include the master key', v, setSecrets)} label={<SettingLabel path="ui.backup.include_secrets" label="Include the master key" />} data-testid="backup-opt-secrets"
            description="Needed to read sealed values (two-factor secrets, MCP credentials) on another machine. With it, the archive must be guarded like the key itself."
          />
          <Switch
            checked={voices} onChange={setVoices} data-testid="backup-opt-voices"
            label={<span className="bk-optlabel"><Mic size={14} aria-hidden /> <SettingLabel path="ui.backup.include_voices" label="Include the voice library" /> {size(e?.voices.bytes, e ? `${e.voices.voices} voices` : undefined)}</span>}
            description="Cloned voices and blends (outputs/avatar/voices/). Small, and hard to make again."
          />
          <Switch
            checked={favourites} onChange={setFavourites} data-testid="backup-opt-favourites"
            label={<span className="bk-optlabel"><Star size={14} aria-hidden /> <SettingLabel path="ui.backup.include_favourites" label="Include starred results" /> {size(e?.favourites.bytes, e ? `${e.favourites.results} starred` : undefined)}</span>}
            description="The files of every image, song, sound, video and 3D model someone starred. No other generated files."
          />
          <Switch
            checked={metrics} onChange={setMetrics} label={<span className="bk-optlabel"><History size={14} aria-hidden /> <SettingLabel path="ui.backup.metrics" label="Include monitor history" /> {size(e?.metrics.bytes)}</span>}
            description="The charts of the Monitor page (db/metrics.sqlite). Only charts; it can be large."
          />
          <Switch
            checked={projects} onChange={setProjects} label={<span className="bk-optlabel"><Layers size={14} aria-hidden /> <SettingLabel path="ui.backup.projects" label="Include agent projects" /> {size(e?.projects.bytes)}</span>}
            description="projects/, agents/ and skills/: workspaces, transcripts, memory and saved rules. Can be many gigabytes. Stop running agents first for an exact copy; links are left out."
          />
        </div>
        {e && (
          <div className="bk-size" data-testid="backup-size-estimate">
            <div className="bk-size__head">
              <span>Size before compression</span>
              <strong>≈ {formatBytes(estimateTotal(e, choice))}{e.partial ? '+' : ''}</strong>
            </div>
            <div className="bk-size__bar" role="img" aria-label="What the archive is made of">
              {estimateSlices(e, choice).map((slice) => <span key={slice.id} className={`bk-size__slice bk-part--${slice.id}`} style={{ flexGrow: Math.max(slice.share, 0.02) }} title={`${slice.label}: ${formatBytes(slice.bytes)}`} />)}
            </div>
            <div className="bk-size__legend">
              {estimateSlices(e, choice).map((slice) => <span key={slice.id}><i className={`bk-size__dot bk-part--${slice.id}`} aria-hidden /> {slice.label} {formatBytes(slice.bytes)}</span>)}
            </div>
          </div>
        )}
        {secrets && <Callout tone="warn" icon={<KeyRound size={17} aria-hidden />} title="This archive can unlock everything sealed">Keep it offline or encrypted. Anyone who has it can read the two-factor secrets of every user.</Callout>}
        <div className="mp-row mp-row--wrap">
          <Button variant="primary" data-testid="backup-download" icon={<Download size={15} />} loading={busy} onClick={() => void backup()}>Back up and download</Button>
          {busy && (
            <>
              <span className="set-note" role="status" aria-live="polite" data-testid="backup-progress">Receiving the archive: {formatBytes(received)} so far</span>
              <Button size="sm" variant="ghost" onClick={() => abort.current?.abort()}>Stop</Button>
            </>
          )}
          {!busy && last && <span className="set-note" data-testid="backup-last"><FileArchive size={13} aria-hidden /> {last.filename} · {formatBytes(last.size)}{last.parts.length ? ` · with ${last.parts.join(', ')}` : ''}</span>}
        </div>
        <p className="set-note">A download is not kept on the server. Store the file somewhere else: a backup on the same disk does not survive that disk. Backups hold password and key hashes; treat them as sensitive.</p>
      </SetCard>

      <BackupScheduleCard estimate={e} status={stored.data} nowMs={nowMs} />
      <StoredBackupsCard status={stored.data} loading={stored.loading} error={stored.error} onRetry={() => { void stored.refetch(); void estimate.refetch(); }} nowMs={nowMs} />

      <SetCard icon={<ArchiveRestore size={18} />} title={<SettingLabel path="ui.backup.restore" label="Restore from a backup" />} description="Upload an archive made here (up to 512 MB; larger ones go through `moonpie-server restore` on the machine). It is checked and staged; the server applies it the next time it starts.">
        {pending && (
          <Callout
            tone="warn" title="A restore is waiting for a restart"
            action={<span className="mp-row" style={{ gap: 6 }}><RestartServerButton /><Button size="sm" icon={<Undo2 size={14} />} data-testid="restore-cancel" onClick={() => setCancel(true)}>Cancel it</Button></span>}
          >
            <div data-testid="restore-pending">
              Staged {pending.staged_at ? formatRelativeTime(pending.staged_at * 1000) : 'earlier'}. Restart Moon-Pie on the machine it runs on to apply it. What it replaces is kept beside the new files as <code>*.before-restore-&lt;time&gt;</code>.
              <Names items={pending.restored} testId="restore-staged" />
              <RestartCommands />
            </div>
          </Callout>
        )}
        {staged && staged.skipped.length > 0 && pending && (
          <Callout tone="info" title="In the archive, but left alone">
            <span>These were not staged. Upload the archive again with the option named beside each to include it.</span>
            <Names items={staged.skipped} testId="restore-skipped" />
          </Callout>
        )}
        {!pending && applied && (
          <Callout tone={applied.skipped.length ? 'warn' : 'ok'} icon={<History size={17} aria-hidden />} title={`The last restore was applied ${formatRelativeTime(applied.applied_at * 1000)}`}>
            <div data-testid="restore-applied">
              {applied.applied.length > 0 && <>Replaced:<Names items={applied.applied} /></>}
              {applied.skipped.length > 0 && <>Not applied:<Names items={applied.skipped} /></>}
            </div>
          </Callout>
        )}
        <input
          ref={picker} type="file" accept=".gz,.tgz,application/gzip" hidden data-testid="restore-file" aria-label="Backup archive to restore"
          onChange={(e) => { pick(e.target.files?.[0] ?? null); e.target.value = ''; }}
        />
        <div><Button icon={<Upload size={15} />} data-testid="restore-pick" onClick={() => picker.current?.click()}>Choose a backup file…</Button></div>
      </SetCard>

      <Dialog
        open={!!file} onClose={() => setFile(null)} width={560} title="Restore this backup?" description={file ? `${file.name} · ${formatBytes(file.size)}` : undefined}
        footer={
          <>
            <Button variant="ghost" onClick={() => setFile(null)}>Cancel</Button>
            <Button variant="danger" data-testid="restore-confirm" icon={<ArchiveRestore size={15} />} disabled={!sure} loading={restoring} onClick={() => void restore()}>Stage the restore</Button>
          </>
        }
      >
        <div className="mp-col" style={{ gap: 14 }}>
          <Callout tone="danger" icon={<ShieldAlert size={17} aria-hidden />} title="This replaces the database">
            API keys, users, usage history, jobs and the audit log go back to how they were in this backup (and the master key, when the archive has one). Keys created since then stop working. Nothing changes until the server restarts.
          </Callout>
          <fieldset className="set-group">
            <legend>Also replace, if the archive has it</legend>
            <Switch
              checked={replaceConfig} onChange={(v) => askThenSet('ui.backup.restore_config', 'Replace the settings (config.json)', v, setReplaceConfig)} label={<SettingLabel path="ui.backup.restore_config" label="The settings (config.json)" />} data-testid="restore-opt-config"
              description="Off keeps the settings this server has now. On takes the archive's at the next start, unless config.json is changed again before then."
            />
            <Switch checked={withProjects} onChange={setWithProjects} label={<SettingLabel path="ui.backup.restore_projects" label="Agent projects" />} data-testid="restore-opt-projects" description="projects/, agents/ and skills/ are replaced as a whole." />
            <Switch checked={withMetrics} onChange={setWithMetrics} label={<SettingLabel path="ui.backup.restore_metrics" label="Monitor history" />} data-testid="restore-opt-metrics" description="The charts of the Monitor page." />
            <Switch checked={withVoices} onChange={setWithVoices} label={<span className="bk-optlabel"><Mic size={14} aria-hidden /> Voice library</span>} data-testid="restore-opt-voices" description="Adds the voices that are missing here; one that exists is never overwritten." />
            <Switch checked={withFavourites} onChange={setWithFavourites} label={<span className="bk-optlabel"><Star size={14} aria-hidden /> Starred results</span>} data-testid="restore-opt-favourites" description="Adds missing files of starred results; existing files stay." />
          </fieldset>
          {restoreError && <Callout tone="danger" title="The archive was refused"><span data-testid="restore-error">{restoreError}</span></Callout>}
          <Checkbox checked={sure} onChange={setSure} label="I understand that newer data will be lost" />
        </div>
      </Dialog>

      <RiskConfirmDialog
        open={asking !== null} onClose={() => setAsking(null)}
        items={asking && helpFor(asking.key) ? [{ id: asking.key, label: asking.label, help: helpFor(asking.key)! }] : []}
        onConfirm={() => { asking?.apply(); setAsking(null); }}
      />

      <ConfirmDialog
        open={cancel} onClose={() => setCancel(false)} title="Cancel the staged restore?" confirmLabel="Cancel the restore"
        description="The staged files are removed and the next start changes nothing. The archive you uploaded is not kept."
        onConfirm={async () => {
          try {
            await api.system.cancelRestore();
            setStaged(null);
            invalidateQueries('system-restore');
            toast.ok('The staged restore was cancelled');
          } catch (e) {
            toast.error('The restore was not cancelled', said(e, 'Try again.'));
            throw e;
          }
        }}
      />
    </div>
  );
}
