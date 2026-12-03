import { useState } from 'react';
import { Download, RotateCw, Sparkles, X } from 'lucide-react';
import { Button, Decor, IconTile } from '@moonpie/ui';
import { CopyButton } from '@moonpie/ui/markdown';
import { call } from '../lib/ipc';
import { useApp } from '../lib/store';
import './update-banner.css';

/**
 * A small card at the bottom left when a new version is out. A downloaded update waits for "Restart now" or for the
 * next launch; it never restarts by itself, and "Restart now" asks first while agents are running.
 */
export function UpdateBanner() {
  const status = useApp((s) => s.update);
  const fail = useApp((s) => s.fail);
  const current = useApp((s) => s.app?.version);
  const [dismissed, setDismissed] = useState<string | null>(null);
  const [notesOpen, setNotesOpen] = useState(false);
  const [running, setRunning] = useState(0);
  // A version the person went back from is not pushed again (Settings → Updates says it is skipped).
  if (!status?.version || status.held || dismissed === `${status.state}:${status.version}`) return null;
  const ready = status.state === 'downloaded';
  const manual = status.state === 'available' && !status.selfUpdate && status.manual;
  const offerDownload = status.state === 'available' && status.selfUpdate;
  if (!ready && !manual && !offerDownload) return null;
  const hide = () => setDismissed(`${status.state}:${status.version}`);
  const restart = async (force: boolean) => {
    try {
      const res = await call('updates.install', { force });
      if (!res.ok && res.running > 0) setRunning(res.running);
    } catch (err) {
      fail(err, 'Could not restart into the update');
    }
  };
  return (
    <div className="upbanner mp-decor-host" role="status" data-testid="update-banner" data-state={status.state}>
      <Decor variant="sparkles" placement="top-right" size={90} opacity={0.35} tone="gold" />
      <div className="upbanner__head">
        <IconTile icon={ready ? RotateCw : Sparkles} tone="gold" size="md" />
        <span className="grow upbanner__title">
          <strong>{ready ? (status.downgrade ? `Ready to go back to Moon-Pie ${status.version}` : `Update ready: Moon-Pie ${status.version}`) : `Moon-Pie ${status.version} is available`}</strong>
          {current && <span className="muted tiny">You have {current}{ready ? '. It installs when the app restarts.' : ''}</span>}
        </span>
        <button type="button" className="mp-btn mp-btn--ghost mp-btn--sm mp-btn--icon" aria-label="Hide" onClick={hide}>
          <X size={14} />
        </button>
      </div>
      {manual && <p className="small dim">{manual.instruction}</p>}
      {manual && manual.command && (
        <div className="cmdline">
          <code className="selectable">{manual.command}</code>
          <CopyButton text={manual.command} label="Copy" />
        </div>
      )}
      {status.notes && (
        <>
          <button type="button" className="upbanner__notes-toggle small" onClick={() => setNotesOpen((v) => !v)}>
            {notesOpen ? 'Hide what is new' : 'What is new'}
          </button>
          {notesOpen && <pre className="upbanner__notes selectable">{status.notes}</pre>}
        </>
      )}
      {running > 0 && <p className="small warn">{running} agent{running === 1 ? ' is' : 's are'} running. Restarting stops {running === 1 ? 'it' : 'them'}; their sessions can be continued afterwards.</p>}
      <div className="row" style={{ justifyContent: 'flex-end' }}>
        {ready && (
          <>
            <Button size="sm" onClick={hide} data-testid="update-later">
              On next launch
            </Button>
            <Button size="sm" variant="primary" onClick={() => void restart(running > 0)} data-testid="update-restart">
              {running > 0 ? 'Restart anyway' : 'Restart now'}
            </Button>
          </>
        )}
        {offerDownload && (
          <Button size="sm" variant="primary" icon={<Download size={14} />} onClick={() => void call('updates.download').catch((err) => fail(err))} data-testid="update-download">
            Download
          </Button>
        )}
        {manual && (
          <Button size="sm" variant="primary" icon={<Download size={14} />} onClick={() => void call('updates.openDownload').catch((err) => fail(err))} data-testid="update-open-download">
            Download {manual.file.split('.').pop()}
          </Button>
        )}
      </div>
    </div>
  );
}
