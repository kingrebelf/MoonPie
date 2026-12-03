import { Check, Copy, Download, KeyRound } from 'lucide-react';
import { Button, Callout, useCopy } from '@moonpie/ui';
import './auth.css';

/** The text a user saves: the codes one per line, with what they are for. */
export function backupCodesText(codes: readonly string[], username: string | null, host: string): string {
  return [
    `Moon-Pie backup codes${username ? ` for ${username}` : ''} on ${host}`,
    'Each code works once, in place of the authenticator app: at sign-in, and with a recovery email to reset a forgotten password.',
    '',
    ...codes,
    '',
  ].join('\n');
}

/**
 * Two-factor backup codes, shown once (after two-factor is turned on, or new ones are made). Only their hashes are on
 * the server: this is the one time they can be copied.
 */
export function BackupCodesPanel({ codes, username, onDone, doneLabel = 'I have saved them' }: { codes: readonly string[]; username: string | null; onDone: () => void; doneLabel?: string }) {
  const { copied, failed: copyFailed, copy } = useCopy();
  const host = typeof location !== 'undefined' ? location.host : 'this server';
  const text = backupCodesText(codes, username, host);
  return (
    <div className="mp-col" style={{ gap: 14 }} data-testid="backup-codes">
      <Callout tone="warn" icon={<KeyRound size={17} />} title="Save these backup codes now">
        Each one works once in place of a code from your phone: at sign-in, and together with your recovery email if you forget the password. They are not shown again.
      </Callout>
      <ul className="auth-codes" aria-label="Backup codes">
        {codes.map((code) => <li key={code} data-code={code}>{code}</li>)}
      </ul>
      <div className="mp-row" style={{ gap: 8, flexWrap: 'wrap' }}>
        <Button
          size="sm" icon={copied ? <Check size={14} /> : <Copy size={14} />} data-testid="backup-codes-copy"
          onClick={() => void copy(text)}
        >
          {copied ? 'Copied' : 'Copy all'}
        </Button>
        <Button
          size="sm" icon={<Download size={14} />} data-testid="backup-codes-download"
          onClick={() => {
            const url = URL.createObjectURL(new Blob([text], { type: 'text/plain' }));
            const a = document.createElement('a');
            a.href = url;
            a.download = `moonpie-backup-codes${username ? `-${username}` : ''}.txt`;
            a.click();
            setTimeout(() => URL.revokeObjectURL(url), 1000);
          }}
        >
          Download
        </Button>
        {copyFailed && <span className="auth-copy-failed" role="status">Could not copy: download them, or select the codes and press Ctrl+C.</span>}
        <span style={{ flex: 1 }} />
        <Button variant="primary" data-testid="backup-codes-done" onClick={onDone}>{doneLabel}</Button>
      </div>
    </div>
  );
}
