import { useState } from 'react';
import { ArrowLeft, BellRing, Download, History, PackageCheck, RotateCcw, Search, ShieldAlert } from 'lucide-react';
import { Badge, Button, Callout, Card, ConfirmDialog, Meter } from '@moonpie/ui';
import { CopyButton } from '@moonpie/ui/markdown';
import type { PreviousVersion } from '../../shared/types';
import { call } from '../lib/ipc';
import { useApp, useSettings } from '../lib/store';
import './rollback.css';

/** Two version pills with an arrow going back: where you are and where "Reinstall" takes you. */
function VersionTrail({ from, to }: { from: string; to: string | null }) {
  return (
    <div className="rollback__trail" aria-hidden>
      <span className="rollback__pill" data-tone="old">
        <PackageCheck size={14} />
        {to ?? '?'}
      </span>
      <span className="rollback__arrow">
        <svg width="64" height="14" viewBox="0 0 64 14" fill="none">
          <path d="M62 7H4" stroke="currentColor" strokeWidth="1.6" strokeDasharray="3 4" strokeLinecap="round" />
          <path d="M9 2 3.5 7 9 12" stroke="currentColor" strokeWidth="1.8" strokeLinecap="round" strokeLinejoin="round" />
        </svg>
      </span>
      <span className="rollback__pill" data-tone="now">
        {from}
        <small>this one</small>
      </span>
    </div>
  );
}

/**
 * Settings → Updates → "Reinstall the previous version". Looks for the version before this one on the update
 * feeds, asks, then downloads it; it installs on restart. Installs that cannot replace themselves get the file and
 * the command instead. After going back, the version left behind is skipped by automatic updates until the person
 * allows it again.
 */
export function RollbackCard() {
  const settings = useSettings();
  const app = useApp((s) => s.app)!;
  const status = useApp((s) => s.update);
  const updateSettings = useApp((s) => s.updateSettings);
  const fail = useApp((s) => s.fail);
  const toast = useApp((s) => s.toast);
  const [looking, setLooking] = useState(false);
  const [prev, setPrev] = useState<PreviousVersion | null>(null);
  const [confirm, setConfirm] = useState(false);
  const [running, setRunning] = useState(0);
  const skip = settings.updates.skipVersion ?? null;
  const goingBack = status?.downgrade === true;
  const ready = goingBack && status?.state === 'downloaded';

  const look = async () => {
    setLooking(true);
    try {
      setPrev(await call('updates.previous'));
    } catch (err) {
      fail(err, 'Could not look for the previous version');
    } finally {
      setLooking(false);
    }
  };
  const rollback = async () => {
    if (!prev?.version) return;
    try {
      const res = await call('updates.rollback', { version: prev.version, confirm: true });
      useApp.setState({ update: res });
      if (res.state === 'downloaded') toast('ok', `Moon-Pie ${prev.version} is ready`, 'Restart to finish going back.');
    } catch (err) {
      fail(err, 'Could not go back');
    }
  };
  const restart = async (force: boolean) => {
    try {
      const res = await call('updates.install', { force });
      if (!res.ok && res.running > 0) setRunning(res.running);
    } catch (err) {
      fail(err, 'Could not restart');
    }
  };
  const allowAgain = async () => {
    await updateSettings({ updates: { skipVersion: null } });
    try {
      useApp.setState({ update: await call('updates.check') });
    } catch {
      /* the status row says what went wrong */
    }
  };

  return (
    <Card pad variant="flat" className="rollback" data-testid="rollback-card">
      <div className="rollback__head">
        <span className="rollback__icon"><History size={20} /></span>
        <div className="grow">
          <div className="rollback__title">Reinstall the previous version</div>
          <div className="setrow__hint">Something broke after an update? Go back to the version before it. Your settings, sessions and keys stay as they are.</div>
        </div>
        <Button size="sm" icon={<Search size={14} />} loading={looking} disabled={goingBack && status?.state === 'downloading'} onClick={() => void look()} data-testid="rollback-look">
          {prev ? 'Look again' : 'Find it'}
        </Button>
      </div>

      {(prev || goingBack) && <VersionTrail from={app.version} to={goingBack ? (status?.version ?? null) : (prev?.version ?? null)} />}

      {goingBack && status?.state === 'downloading' && (
        <div className="rollback__progress" data-testid="rollback-progress">
          <span className="small">Downloading {status.version}…</span>
          <Meter value={status.percent === undefined ? undefined : status.percent / 100} label="Download progress" />
        </div>
      )}

      {ready && (
        <div className="rollback__ready" data-testid="rollback-ready">
          <span className="small">Moon-Pie {status?.version} is downloaded. It replaces this version when you restart (or the next time you quit).</span>
          {running > 0 && <span className="small warn">{running} agent{running === 1 ? ' is' : 's are'} running. Restarting stops {running === 1 ? 'it' : 'them'}; their sessions can be continued afterwards.</span>}
          <Button size="sm" variant="primary" icon={<RotateCcw size={14} />} onClick={() => void restart(running > 0)} data-testid="rollback-restart">
            {running > 0 ? 'Restart anyway' : 'Restart now'}
          </Button>
        </div>
      )}

      {!goingBack && prev && prev.error && (
        <p className="small muted rollback__note" data-testid="rollback-none">
          <ShieldAlert size={14} /> {prev.error}
        </p>
      )}

      {!goingBack && prev?.version && prev.mode === 'install' && (
        <div className="rollback__offer" data-testid="rollback-offer" data-version={prev.version}>
          <span className="small">Found <b>{prev.version}</b>{prev.feed ? <> at <code className="mono">{prev.feed}</code></> : null}.</span>
          <Button size="sm" variant="primary" icon={<ArrowLeft size={14} />} onClick={() => setConfirm(true)} data-testid="rollback-start">
            Reinstall {prev.version}
          </Button>
        </div>
      )}

      {!goingBack && prev?.version && prev.mode === 'manual' && prev.manual && (
        <div className="rollback__offer rollback__offer--manual" data-testid="rollback-manual">
          <span className="small">Found <b>{prev.version}</b>. {prev.manual.instruction}</span>
          {prev.manual.command && (
            <div className="cmdline">
              <code className="selectable">{prev.manual.command}</code>
              <CopyButton text={prev.manual.command} label="Copy" />
            </div>
          )}
          <Button size="sm" variant="primary" icon={<Download size={14} />} onClick={() => void call('updates.openPrevious').catch((err) => fail(err))} data-testid="rollback-download">
            Download {prev.manual.file.split('.').pop()}
          </Button>
        </div>
      )}

      {skip && (
        <Callout tone="info" title={<span className="row" style={{ gap: 6 }}><BellRing size={14} /> Skipping {skip} and older</span>}>
          <div className="rollback__skip" data-testid="rollback-skip" data-version={skip}>
            <span>You went back from {skip}, so automatic updates leave it alone. A newer version is still offered as usual.</span>
            <Button size="sm" variant="ghost" onClick={() => void allowAgain()} data-testid="rollback-allow">
              Allow it again
            </Button>
          </div>
        </Callout>
      )}

      <ConfirmDialog
        open={confirm}
        onClose={() => setConfirm(false)}
        title={`Go back to Moon-Pie ${prev?.version ?? ''}?`}
        description={`Moon-Pie downloads ${prev?.version ?? 'the previous version'} now and installs it when you restart. ${app.version} is then not installed again automatically; a newer version still is.`}
        confirmLabel={`Reinstall ${prev?.version ?? ''}`}
        onConfirm={() => {
          setConfirm(false);
          return rollback();
        }}
      >
        <Badge tone="gold" size="sm">Your data stays</Badge>
      </ConfirmDialog>
    </Card>
  );
}
