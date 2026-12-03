import { useMemo, useState, type FormEvent } from 'react';
import { motion } from 'motion/react';
import { ArrowRight, Check, Copy, Lock, ScanLine, ShieldCheck } from 'lucide-react';
import { Button, COPY_FAILED_HINT, Callout, Field, Input, Skeleton, useCopy } from '@moonpie/ui';
import { ApiError, api, type TotpSetup } from '../../api';
import { BackupCodesPanel } from './BackupCodes';
import { encodeQr, qrPath } from './qr';
import './auth.css';

/** The QR of an `otpauth://` URL, drawn here in the browser. Always dark on white so every scanner reads it. */
export function QrSvg({ text, size = 208 }: { text: string; size?: number }) {
  const { d, n } = useMemo(() => {
    try {
      const qr = encodeQr(text);
      return { d: qrPath(qr, 3), n: qr.size + 6 };
    } catch {
      return { d: '', n: 0 };
    }
  }, [text]);
  if (!d) return <p className="auth-totp__noqr">This code is too long to draw. Type the secret into your app instead.</p>;
  return (
    <svg className="auth-totp__svg" viewBox={`0 0 ${n} ${n}`} width={size} height={size} shapeRendering="crispEdges" role="img" aria-label="QR code for your authenticator app" data-testid="totp-qr">
      <rect width={n} height={n} rx={1.2} className="auth-totp__paper" />
      <path d={d} className="auth-totp__ink" />
    </svg>
  );
}

const message = (e: unknown, fallback: string): string => (e instanceof Error && e.message ? e.message.replace(/^./, (c) => c.toUpperCase()) : fallback);

export interface TotpEnrolProps {
  /** Called after the server accepted a code, two-factor sign-in is on and the backup codes were shown. */
  onEnabled: (backupCodes: string[]) => void;
  /** Whose codes they are (the file name of the download). */
  username?: string | null;
  /** Extra buttons beside "Verify" (Cancel, Skip). */
  secondary?: React.ReactNode;
}

/**
 * Two-factor enrolment: the current password first (`POST /api/auth/totp/setup {current_password}` gives a secret
 * and its `otpauth://` URL), the user scans it, and `POST /api/auth/totp/enable` turns it on once a code checks out.
 * Nothing is on until then.
 */
export function TotpEnrol({ onEnabled, secondary, username = null }: TotpEnrolProps) {
  const [setup, setSetup] = useState<TotpSetup | null>(null);
  const [password, setPassword] = useState('');
  const [startError, setStartError] = useState<string | null>(null);
  const [starting, setStarting] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [code, setCode] = useState('');
  const [busy, setBusy] = useState(false);
  const { copied, failed: copyFailed, copy } = useCopy(1400);
  const [codes, setCodes] = useState<string[] | null>(null);

  // Enrolling takes the password (a stolen session must not be able to add its own authenticator). One request per
  // submit: a second one would replace the secret on the server while the first is on screen.
  const start = async (e: FormEvent) => {
    e.preventDefault();
    if (!password || starting) return;
    setStarting(true);
    setStartError(null);
    try {
      setSetup(await api.auth.totpSetup(password));
    } catch (err) {
      setStartError(err instanceof ApiError && err.status === 403 && err.param === 'current_password' ? 'That password is not right.' : message(err, 'Two-factor setup could not start.'));
    } finally {
      setStarting(false);
    }
  };

  const verify = async () => {
    if (!/^\d{6}$/.test(code) || busy) return;
    setBusy(true);
    setError(null);
    try {
      const answer = await api.auth.totpEnable(code);
      // An older server answers 204: no codes to show.
      const list = answer && Array.isArray(answer.backup_codes) ? answer.backup_codes : [];
      if (list.length) setCodes(list);
      else onEnabled([]);
    } catch (e) {
      setError(message(e, 'That code did not work.'));
      setCode('');
    } finally {
      setBusy(false);
    }
  };

  if (codes) return <BackupCodesPanel codes={codes} username={username} onDone={() => onEnabled(codes)} />;
  if (!setup) {
    return (
      <form className="auth-totp" data-testid="totp-enrol" data-phase="password" noValidate onSubmit={(e) => void start(e)}>
        {username && <input type="text" name="username" autoComplete="username" value={username} readOnly hidden />}
        <Field label="Your password" htmlFor="totp-password" error={startError ?? undefined} hint="An authenticator becomes part of signing in, so adding one needs the password again.">
          <Input
            id="totp-password" data-testid="totp-password" type="password" autoComplete="current-password" prefix={<Lock size={16} />}
            value={password} disabled={starting} invalid={!!startError} autoFocus
            onChange={(e) => { setPassword(e.target.value); setStartError(null); }}
          />
        </Field>
        <div className="auth-totp__actions">
          {secondary}
          <Button type="submit" variant="primary" data-testid="totp-start" iconRight={<ArrowRight size={15} />} disabled={!password} loading={starting}>Continue</Button>
        </div>
      </form>
    );
  }
  const spaced = setup.secret.replace(/(.{4})/g, '$1 ').trim();
  return (
    <div className="auth-totp" data-testid="totp-enrol" data-phase="scan">
      <div className="auth-totp__grid">
        <div className="auth-totp__qr">
          <motion.div initial={{ opacity: 0, scale: 0.92 }} animate={{ opacity: 1, scale: 1 }} transition={{ type: 'spring', stiffness: 300, damping: 24 }} className="auth-totp__frame">
            <QrSvg text={setup.otpauth_url} />
          </motion.div>
        </div>
        <div className="auth-totp__side">
          <p className="auth-totp__line"><ScanLine size={16} aria-hidden /><span><b>Scan the code</b> with any authenticator app: Aegis, 1Password, Google Authenticator and the like.</span></p>
          <div className="auth-totp__secret">
            <span className="mp-eyebrow">Or type the secret</span>
            {setup ? (
              <button
                type="button" className="auth-totp__chip mp-mono" data-testid="totp-secret" data-secret={setup.secret} aria-label="Copy the secret"
                onClick={() => void copy(setup.secret)}
              >
                <span>{spaced}</span>
                {copied ? <Check size={13} strokeWidth={3} aria-hidden /> : <Copy size={13} aria-hidden />}
              </button>
            ) : <Skeleton height={30} radius={99} />}
            {copyFailed && <span className="auth-copy-failed" role="status">{COPY_FAILED_HINT}</span>}
          </div>
          <Field label="6-digit code from the app" htmlFor="totp-code" error={error ?? undefined} hint="Codes change every 30 seconds.">
            <Input
              id="totp-code" data-testid="totp-code" className="auth-totp__code" inputMode="numeric" autoComplete="one-time-code" maxLength={6} placeholder="000000"
              value={code} disabled={busy} invalid={!!error}
              onChange={(e) => { setCode(e.target.value.replace(/\D/g, '').slice(0, 6)); setError(null); }}
              onKeyDown={(e) => { if (e.key === 'Enter') { e.preventDefault(); void verify(); } }}
            />
          </Field>
        </div>
      </div>
      <div className="auth-totp__actions">
        {secondary}
        <Button variant="primary" data-testid="totp-verify" icon={<ShieldCheck size={15} />} disabled={!/^\d{6}$/.test(code)} loading={busy} onClick={() => void verify()}>Verify and turn on</Button>
      </div>
    </div>
  );
}
