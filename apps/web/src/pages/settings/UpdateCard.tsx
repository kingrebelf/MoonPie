/**
 * Settings → About → Updates: built-in updates from GitHub or a fork (`settings.updates`, `/api/system/update-check`,
 * `POST /api/system/update`). Shows where updates come from, how far behind this checkout is and the new commits;
 * "Check now" asks the repository, "Update now…" (owner, password) backs up, pulls, builds and restarts.
 */
import { useEffect, useState } from 'react';
import { CloudDownload, GitBranch, GitCommitHorizontal, KeyRound, RefreshCw } from 'lucide-react';
import { Badge, Button, Callout, Dialog, Field, Input, Logo, Switch, formatDateTime } from '@moonpie/ui';
import type { UpdateCheck } from '@moonpie/shared';
import { ApiError, api, setQueryData, useQuery } from '../../api';
import { useAuth } from '../../app/auth';
import { SchemaFields } from './SchemaForm';
import { Restarting } from './RestartServer';
import { ConfigGate, SetCard } from './shared';
import { useSettingsDraft } from './draft';

const short = (hash: string | null | undefined) => (hash ? hash.slice(0, 7) : '?');

const STEP_LABEL: Record<string, string> = {
  preflight: 'Checking', backup: 'Backing up', pull: 'Pulling the new code', install: 'Installing dependencies',
  build: 'Building', restart: 'Restarting', rollback: 'Putting the old code back', finished: 'Finished',
};

function UpdateDialog({ open, onClose, status, onStarted }: { open: boolean; onClose: () => void; status: UpdateCheck; onStarted: (s: UpdateCheck) => void }) {
  const { user } = useAuth();
  const [password, setPassword] = useState('');
  const [totp, setTotp] = useState('');
  const [restart, setRestart] = useState(true);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  useEffect(() => {
    if (!open) {
      setPassword('');
      setTotp('');
      setError(null);
    }
  }, [open]);
  const needsTotp = !!user?.totp_enabled;
  const canRestart = !!status.can_restart;
  const go = async () => {
    setBusy(true);
    setError(null);
    try {
      onStarted(await api.system.update({ current_password: password, ...(totp ? { totp } : {}), restart: canRestart && restart }));
      onClose();
    } catch (e) {
      setError(e instanceof ApiError ? e.message : 'The server did not answer.');
    } finally {
      setBusy(false);
    }
  };
  return (
    <Dialog
      open={open} onClose={onClose} width={560}
      title={`Update to ${short(status.latest_commit)}?`}
      description={`${status.behind ?? 0} new commit(s) from ${status.source?.repo_url ?? '?'} (${status.source?.branch ?? '?'}).`}
      footer={(
        <>
          <Button variant="ghost" onClick={onClose}>Cancel</Button>
          <Button variant="primary" icon={<CloudDownload size={15} />} loading={busy} disabled={!password || (needsTotp && !totp)} onClick={() => void go()} data-testid="update-confirm">Update now</Button>
        </>
      )}
    >
      <div className="mp-col" style={{ gap: 14 }}>
        <ol className="set-update-steps">
          <li>A stored backup of the database and config (Settings → Backup).</li>
          <li>The checkout moves forward to the new commit (<code>git merge --ff-only</code>).</li>
          <li><code>npm install</code> and <code>npm run build</code>: a few minutes. If either fails the old code is put back.</li>
          <li>{canRestart ? 'A restart on the new code: running work stops, models load again on first use.' : 'The new code runs after the next restart.'}</li>
        </ol>
        {canRestart
          ? <Switch checked={restart} onChange={setRestart} label="Restart when it is built" description="Off: the server keeps running the old code until you restart it." />
          : <p className="set-note">This server cannot restart itself (Settings → Services → Restart from the web UI is off, or no supervisor starts it again), so restart it yourself afterwards.</p>}
        <Field label="Your password" hint="Asked again for this: the server runs the new code as its own user.">
          <Input type="password" autoComplete="current-password" value={password} onChange={(e) => setPassword(e.target.value)} prefix={<KeyRound size={14} aria-hidden />} data-testid="update-password" onKeyDown={(e) => { if (e.key === 'Enter' && password && (!needsTotp || totp)) void go(); }} />
        </Field>
        {needsTotp && (
          <Field label="Authenticator code">
            <Input inputMode="numeric" autoComplete="one-time-code" maxLength={8} value={totp} onChange={(e) => setTotp(e.target.value.trim())} />
          </Field>
        )}
        {error && <Callout tone="danger" title="Not updated">{error}</Callout>}
      </div>
    </Dialog>
  );
}

export function UpdateCard({ version }: { version: string }) {
  const { has, role } = useAuth();
  const admin = has('admin');
  const [startedHere, setStartedHere] = useState(false);
  const [checking, setChecking] = useState(false);
  const [checkError, setCheckError] = useState<string | null>(null);
  const [dialog, setDialog] = useState(false);
  const [running, setRunning] = useState(false);
  // Polled every 2 s while an update runs, so the steps and their output show as they happen.
  const upd = useQuery('system-update', (signal) => api.system.updateCheck({ signal }), { enabled: admin, refreshMs: running ? 2000 : undefined });
  const s = upd.data ?? null;
  useEffect(() => setRunning(s?.run?.state === 'running'), [s?.run?.state]);
  // Saving the update settings (below) changes what the server reports: ask again.
  const saved = useSettingsDraft().server?.settings?.updates;
  const savedKey = saved ? JSON.stringify(saved) : '';
  const { refetch } = upd;
  useEffect(() => {
    if (admin && savedKey) void refetch();
  }, [admin, savedKey, refetch]);
  const run = s?.run ?? null;

  const checkNow = async () => {
    setChecking(true);
    setCheckError(null);
    try {
      setQueryData('system-update', await api.system.updateCheckNow());
    } catch (e) {
      setCheckError(e instanceof ApiError ? e.message : 'The server did not answer.');
    } finally {
      setChecking(false);
    }
  };

  if (startedHere && run?.state === 'done' && run.restart === 'scheduled') return <Restarting startedAt={run.finished_at ?? Date.now() / 1000} title="Updated. Restarting Moon-Pie…" />;

  const state = !admin ? <span className="mp-muted">Update information is for the owner.</span>
    : upd.error ? <span className="set-bad">{upd.error.message}</span>
    : !s ? <span className="mp-muted">Asking the server…</span>
    : !s.enabled ? <span className="mp-muted">Updates from GitHub are off: turn them on below to check for new versions and update from here.</span>
    : s.error ? <span className="set-bad">The last check failed: {s.error}</span>
    : s.checked_at == null ? <span className="mp-muted">Not checked yet.</span>
    : (s.behind ?? 0) > 0 ? <Badge tone="gold" data-testid="update-available">{s.behind} new commit{s.behind === 1 ? '' : 's'}{s.latest && s.latest !== s.current ? ` · version ${s.latest}` : ''}</Badge>
    : (s.ahead ?? 0) > 0 ? <span>This checkout is {s.ahead} commit(s) ahead of {s.source?.branch}.</span>
    : <span>Up to date with {s.source?.branch}.</span>;

  return (
    <SetCard
      icon={<RefreshCw size={18} />} title="Updates"
      description={s?.enabled ? 'Updates come from GitHub (or a fork) when the owner says so.' : 'Off by default: then Moon-Pie never phones home.'}
      actions={admin && s?.enabled ? <Button size="sm" icon={<RefreshCw size={14} />} loading={checking} disabled={running} onClick={() => void checkNow()} data-testid="update-check-now">Check now</Button> : undefined}
    >
      <div className="set-update">
        <Logo size={54} />
        <div className="set-update__text">
          <div className="set-update__ver">Running <strong>{s?.current ?? version}</strong>{s?.checkout && <span className="mp-mono mp-muted" style={{ fontSize: 'var(--mp-text-sm)' }}> · {short(s.checkout.commit)}</span>}</div>
          <div className="set-update__state" data-testid="update-state">{state}</div>
        </div>
      </div>
      {checkError && <Callout tone="danger" title="Could not check">{checkError}</Callout>}

      {admin && s?.enabled && (
        <div className="mp-col" style={{ gap: 10, marginTop: 12 }}>
          {s.source && (
            <p className="set-note" data-testid="update-source">
              <GitBranch size={13} aria-hidden />
              <span>
                From <code>{s.source.repo_url}</code> branch <code>{s.source.branch}</code>{' '}
                <Badge size="sm" tone={s.source.official ? 'ok' : 'warn'}>{s.source.official ? 'official' : 'fork'}</Badge>
                {s.checked_at != null && <> · checked {formatDateTime(s.checked_at * 1000)}</>}
              </span>
            </p>
          )}
          {(s.commits?.length ?? 0) > 0 && (
            <ul className="set-update-commits" data-testid="update-commits">
              {s.commits!.map((c) => (
                <li key={c.hash}><GitCommitHorizontal size={13} aria-hidden /> <span className="mp-mono">{short(c.hash)}</span> <span>{c.subject}</span> <span className="mp-muted">· {c.author}, {formatDateTime(c.date * 1000)}</span></li>
              ))}
              {(s.behind ?? 0) > (s.commits?.length ?? 0) && <li className="mp-muted">and {(s.behind ?? 0) - (s.commits?.length ?? 0)} older…</li>}
            </ul>
          )}
          {(s.behind ?? 0) > 0 && (
            <div className="mp-row mp-row--wrap" style={{ gap: 10 }}>
              {role === 'owner' && <Button variant="primary" size="sm" icon={<CloudDownload size={14} />} disabled={!s.can_update} onClick={() => setDialog(true)} data-testid="update-open">Update now…</Button>}
              {role !== 'owner' && <span className="mp-muted">Only a signed-in owner can update.</span>}
              {!s.can_update && s.blocked && <span className="mp-muted" data-testid="update-blocked">{s.blocked}</span>}
            </div>
          )}
          {s.blocked && (s.behind ?? 0) === 0 && (s.ahead ?? 0) > 0 && <span className="mp-muted" data-testid="update-blocked">{s.blocked}</span>}
        </div>
      )}

      {admin && run && (
        <div className="set-update-run" data-testid="update-run" data-state={run.state}>
          <div className="mp-row mp-row--wrap" style={{ gap: 8 }}>
            <Badge tone={run.state === 'failed' ? 'danger' : run.state === 'done' ? 'ok' : 'gold'} dot pulse={run.state === 'running'}>
              {run.state === 'running' ? STEP_LABEL[run.step] ?? run.step : run.state === 'done' ? 'Last update finished' : 'Last update failed'}
            </Badge>
            <span className="mp-muted mp-mono">{short(run.from)} → {run.to ? short(run.to) : '…'}</span>
            <span className="mp-muted">{formatDateTime(run.started_at * 1000)}</span>
            {run.backup && <span className="mp-muted">backup {run.backup}</span>}
          </div>
          {run.error && <Callout tone="danger" title="What went wrong">{run.error}</Callout>}
          {run.state === 'done' && run.restart === 'manual' && <p className="set-note">Built. The new code runs after the next restart (Settings → Services → Restart server).</p>}
          {(run.state === 'running' || run.state === 'failed') && run.log.length > 0 && <pre className="set-update-log">{run.log.slice(-40).join('\n')}</pre>}
        </div>
      )}

      {admin && (
        <details className="set-update-settings" open={!s?.enabled}>
          <summary>Update settings</summary>
          <ConfigGate><SchemaFields path={['settings', 'updates']} /></ConfigGate>
        </details>
      )}
      {s && dialog && <UpdateDialog open={dialog} onClose={() => setDialog(false)} status={s} onStarted={(next) => { setStartedHere(true); setQueryData('system-update', next); }} />}
    </SetCard>
  );
}
