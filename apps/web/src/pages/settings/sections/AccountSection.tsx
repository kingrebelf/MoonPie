import { useEffect, useState } from 'react';
import { BellRing, Gauge, Lock, LogOut, Mail, MailCheck, RotateCw, ShieldCheck, ShieldOff, Smartphone, Trash2 } from 'lucide-react';
import { Badge, Button, Callout, Dialog, Field, IconShield, Input, StatusPill, formatDateTime, formatRelativeTime, useToast } from '@moonpie/ui';
import { YourLimits } from '@moonpie/ui/accounts';
import { isEmailCode } from '@moonpie/shared';
import { ApiError, api, invalidateQueries } from '../../../api';
import { useAuth } from '../../../app/auth';
import { AttentionNotifySwitch } from '../../../app/AttentionSwitch';
import { labelOf, unitOf } from '../schema';
import { StrengthMeter, passwordStrength } from '../../auth/AuthBits';
import { OtpInput } from '../../auth/AuthBits';
import { BackupCodesPanel } from '../../auth/BackupCodes';
import { TotpEnrol } from '../../auth/TotpEnrol';
import { SetCard, SetRow } from '../shared';
import { PasskeysCard, SessionsCard } from './AccountSecurityCards';

const ROLE_WORDS = {
  owner: 'Owner: everything, including settings, users and every key.',
  operator: 'Operator: the monitor, chat, agents, the studios and the API keys you create.',
  viewer: 'Viewer: the monitor, read only.',
} as const;

const said = (e: unknown, fallback: string): string => (e instanceof ApiError && e.isNetwork ? 'The server did not answer.' : e instanceof Error && e.message ? e.message.replace(/^./, (c) => c.toUpperCase()) : fallback);

function PasswordCard() {
  const toast = useToast();
  const { user } = useAuth();
  const [cur, setCur] = useState('');
  const [pw, setPw] = useState('');
  const [again, setAgain] = useState('');
  const [busy, setBusy] = useState(false);
  const [err, setErr] = useState<string | null>(null);
  const mismatch = again.length > 0 && again !== pw;
  const short = pw.length > 0 && pw.length < 10;
  const ready = cur.length > 0 && pw.length >= 10 && again === pw;
  const change = async () => {
    setBusy(true);
    setErr(null);
    try {
      await api.auth.changePassword({ current_password: cur, new_password: pw });
      setCur('');
      setPw('');
      setAgain('');
      toast.ok('Password changed', 'Your other sessions were signed out.');
    } catch (e) {
      setErr(e instanceof ApiError && e.status === 403 ? 'The current password is wrong.' : said(e, 'The password was not changed.'));
    } finally {
      setBusy(false);
    }
  };
  return (
    <SetCard icon={<Lock size={18} />} title="Your password" description="Changing it signs out every other browser and app that is signed in as you.">
      <form className="mp-col" style={{ gap: 12 }} onSubmit={(e) => { e.preventDefault(); if (ready) void change(); }} data-testid="password-form">
        <input type="text" name="username" autoComplete="username" value={user?.username ?? ''} readOnly hidden />
        <Field label="Current password" htmlFor="acc-cur"><Input id="acc-cur" data-testid="password-current" type="password" autoComplete="current-password" value={cur} onChange={(e) => { setCur(e.target.value); setErr(null); }} /></Field>
        <Field label="New password" htmlFor="acc-new" error={short ? 'At least 10 characters.' : undefined}>
          <Input id="acc-new" data-testid="password-new" type="password" autoComplete="new-password" value={pw} invalid={short} onChange={(e) => setPw(e.target.value)} />
        </Field>
        <StrengthMeter strength={passwordStrength(pw, user?.username)} />
        <Field label="New password again" htmlFor="acc-again" error={mismatch ? 'The two do not match.' : undefined}>
          <Input id="acc-again" data-testid="password-confirm" type="password" autoComplete="new-password" value={again} invalid={mismatch} onChange={(e) => setAgain(e.target.value)} />
        </Field>
        {err && <Callout tone="danger"><span data-testid="password-error">{err}</span></Callout>}
        <div><Button type="submit" variant="primary" data-testid="password-submit" disabled={!ready} loading={busy}>Change password</Button></div>
      </form>
    </SetCard>
  );
}

function TwoFactorCard() {
  const toast = useToast();
  const { user, refresh } = useAuth();
  const [enrol, setEnrol] = useState(false);
  const [regen, setRegen] = useState(false);
  const [regenPw, setRegenPw] = useState('');
  const [regenBusy, setRegenBusy] = useState(false);
  const [regenErr, setRegenErr] = useState<string | null>(null);
  const [fresh, setFresh] = useState<string[] | null>(null);
  const [off, setOff] = useState(false);
  const [offPw, setOffPw] = useState('');
  const [offCode, setOffCode] = useState('');
  const [offBusy, setOffBusy] = useState(false);
  const [offErr, setOffErr] = useState<string | null>(null);
  const on = !!user?.totp_enabled;
  const offCodeOk = /^\d{6}$/.test(offCode.trim()) || offCode.replace(/[\s-]/g, '').length >= 8;
  const left = user?.backup_codes_left ?? 0;
  const after = async (text: string) => {
    await refresh();
    invalidateQueries('auth-users');
    toast.ok(text);
  };
  return (
    <SetCard icon={<Smartphone size={18} />} title="Two-factor sign-in" description="A second step at sign-in: a 6-digit code from an authenticator app on your phone (TOTP).">
      <div className="set-2fa" data-on={on || undefined} data-testid="totp-status" data-state={on ? 'on' : 'off'}>
        <span className="set-2fa__shield" aria-hidden><IconShield size={44} accent={on ? 'var(--mp-ok)' : 'var(--mp-ink-4)'} /></span>
        <div>
          <StatusPill status={on ? 'enabled' : 'off'} label={on ? 'On' : 'Off'} />
          <p>{on ? 'A stolen password alone cannot sign in as you.' : 'Anyone who learns your password can sign in as you. Turning this on takes a minute.'}</p>
        </div>
      </div>
      {on && (
        <SetRow label="Backup codes" help="Single-use codes that stand in for your phone: at sign-in, and with your recovery email if you forget the password. Make new ones when they run low or you think someone saw them.">
          <span className="mp-row" style={{ gap: 10, flexWrap: 'wrap' }}>
            <Badge tone={left > 2 ? 'ok' : left > 0 ? 'warn' : 'danger'} data-testid="backup-codes-left">{left} left</Badge>
            <Button size="sm" icon={<RotateCw size={14} />} data-testid="backup-codes-regenerate" onClick={() => { setRegenPw(''); setRegenErr(null); setFresh(null); setRegen(true); }}>Make new codes…</Button>
          </span>
        </SetRow>
      )}
      {on ? (
        <div><Button icon={<ShieldOff size={15} />} data-testid="totp-disable" onClick={() => { setOffPw(''); setOffCode(''); setOffErr(null); setOff(true); }}>Turn off…</Button></div>
      ) : (
        <div><Button variant="primary" icon={<ShieldCheck size={15} />} data-testid="totp-enable" onClick={() => setEnrol(true)}>Set up two-factor</Button></div>
      )}
      <Dialog open={enrol} onClose={() => setEnrol(false)} width={720} title="Set up two-factor sign-in" description="After this, signing in needs your password and a 6-digit code from the app. Nothing changes until a code has been checked.">
        {enrol && <TotpEnrol username={user?.username ?? null} onEnabled={() => { setEnrol(false); void after('Two-factor sign-in is on'); }} secondary={<Button variant="ghost" onClick={() => setEnrol(false)}>Cancel</Button>} />}
      </Dialog>
      <Dialog
        open={regen} onClose={() => { if (fresh) void refresh(); setRegen(false); }} width={560} title={fresh ? 'Your new backup codes' : 'Make new backup codes?'}
        description={fresh ? undefined : 'Every code you have now stops working, used or not.'}
        footer={fresh ? undefined : (
          <>
            <Button variant="ghost" onClick={() => setRegen(false)}>Cancel</Button>
            <Button
              variant="primary" data-testid="backup-codes-regenerate-confirm" disabled={!regenPw} loading={regenBusy}
              onClick={async () => {
                setRegenBusy(true);
                setRegenErr(null);
                try {
                  setFresh((await api.auth.regenerateBackupCodes(regenPw)).backup_codes);
                } catch (e) {
                  setRegenErr(e instanceof ApiError && e.status === 403 ? 'The password is wrong.' : said(e, 'No new codes were made.'));
                } finally {
                  setRegenBusy(false);
                }
              }}
            >
              Make new codes
            </Button>
          </>
        )}
      >
        {fresh ? (
          <BackupCodesPanel codes={fresh} username={user?.username ?? null} onDone={() => { setRegen(false); setFresh(null); void after('New backup codes are in place'); }} />
        ) : (
          <Field label="Your password" htmlFor="acc-regenpw" error={regenErr ?? undefined}>
            <Input id="acc-regenpw" data-testid="backup-codes-password" type="password" autoComplete="current-password" value={regenPw} invalid={!!regenErr} onChange={(e) => { setRegenPw(e.target.value); setRegenErr(null); }} data-autofocus />
          </Field>
        )}
      </Dialog>
      <Dialog
        open={off} onClose={() => setOff(false)} width={440} title="Turn off two-factor sign-in?" description="Your account goes back to password only."
        footer={
          <>
            <Button variant="ghost" onClick={() => setOff(false)}>Cancel</Button>
            <Button
              variant="danger" data-testid="totp-disable-confirm" disabled={!offPw || !offCodeOk} loading={offBusy}
              onClick={async () => {
                setOffBusy(true);
                setOffErr(null);
                try {
                  const second = offCode.trim();
                  await api.auth.totpDisable(/^\d{6}$/.test(second) ? { password: offPw, totp: second } : { password: offPw, backup_code: second });
                  setOff(false);
                  await after('Two-factor sign-in is off');
                } catch (e) {
                  setOffErr(said(e, 'It was not turned off.'));
                } finally {
                  setOffBusy(false);
                }
              }}
            >
              Turn off
            </Button>
          </>
        }
      >
        <Field label="Your password" htmlFor="acc-offpw" error={offErr ?? undefined}>
          <Input id="acc-offpw" data-testid="totp-disable-password" type="password" autoComplete="current-password" value={offPw} invalid={!!offErr} onChange={(e) => { setOffPw(e.target.value); setOffErr(null); }} data-autofocus />
        </Field>
        <Field label="Code from your authenticator app" htmlFor="acc-offcode" hint="Or one of your backup codes.">
          <Input id="acc-offcode" data-testid="totp-disable-code" autoComplete="one-time-code" spellCheck={false} placeholder="123456" value={offCode} onChange={(e) => { setOffCode(e.target.value); setOffErr(null); }} />
        </Field>
      </Dialog>
    </SetCard>
  );
}

/** The recovery email: where a code goes when the password is forgotten. Changed with a code sent to the new address. */
function RecoveryEmailCard() {
  const toast = useToast();
  const { user, account, update, refresh } = useAuth();
  const [editing, setEditing] = useState(false);
  const [email, setEmail] = useState('');
  const [password, setPassword] = useState('');
  const [totp, setTotp] = useState('');
  const [sentTo, setSentTo] = useState<string | null>(null);
  const [code, setCode] = useState('');
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [resendAt, setResendAt] = useState(0);
  const [now, setNow] = useState(() => Date.now());
  const [removing, setRemoving] = useState(false);
  const [removePw, setRemovePw] = useState('');
  const [removeErr, setRemoveErr] = useState<string | null>(null);
  const wait = Math.max(0, Math.ceil((resendAt - now) / 1000));
  useEffect(() => {
    if (resendAt <= Date.now()) return;
    const t = window.setInterval(() => setNow(Date.now()), 500);
    return () => window.clearInterval(t);
  }, [resendAt]);
  if (!user) return null;
  const mailOff = account ? !account.mail_configured : false;
  const needsTotp = user.totp_enabled;
  const valid = /^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email.trim()) && password.length > 0 && (!needsTotp || /^\d{6}$/.test(totp.trim()));

  const send = async () => {
    if (!valid || busy) return;
    setBusy(true);
    setError(null);
    try {
      const answer = await api.auth.email.set({ email: email.trim(), current_password: password, ...(needsTotp ? { totp: totp.trim() } : {}) });
      // An authenticator code works once: a resend asks for a fresh one.
      setTotp('');
      setSentTo(answer.sent_to);
      setCode('');
      setResendAt(Date.now() + answer.resend_after_s * 1000);
      setNow(Date.now());
    } catch (e) {
      if (e instanceof ApiError && e.status === 429 && e.retryAfter) { setResendAt(Date.now() + e.retryAfter * 1000); setNow(Date.now()); }
      setError(said(e, 'The code could not be sent.'));
    } finally {
      setBusy(false);
    }
  };
  const verify = async (value: string) => {
    if (!isEmailCode(value) || busy) return;
    setBusy(true);
    setError(null);
    try {
      update(await api.auth.email.verify({ code: value }));
      setEditing(false);
      setSentTo(null);
      invalidateQueries('auth-users');
      setPassword('');
      toast.ok('Recovery email confirmed', email.trim());
    } catch (e) {
      setCode('');
      setError(said(e, 'That code did not work.'));
    } finally {
      setBusy(false);
    }
  };

  return (
    <SetCard
      icon={<Mail size={18} />} title="Recovery email"
      description="If you forget your password, a code sent here lets you choose a new one. With two-factor on, recovery also needs a code from your app or a backup code."
    >
      <div className="set-2fa" data-on={user.email ? true : undefined} data-testid="email-status" data-state={user.email ? 'verified' : 'none'}>
        <span className="set-2fa__shield" aria-hidden>{user.email ? <MailCheck size={40} /> : <Mail size={40} />}</span>
        <div>
          <StatusPill status={user.email ? 'enabled' : 'off'} label={user.email ? 'Verified' : 'None'} />
          <p>{user.email ? <>Codes go to <b data-testid="email-address">{user.email}</b>{user.email_verified_at ? `, confirmed ${formatRelativeTime(user.email_verified_at * 1000)}` : ''}.</> : 'No recovery email: a forgotten password can then only be reset by the owner (or on the server).'}</p>
        </div>
      </div>
      {mailOff && <Callout tone="warn" title="This server cannot send email yet">The owner sets up outgoing mail under Settings, Mail. Until then no code can be sent.</Callout>}
      {!editing ? (
        <div className="mp-row" style={{ gap: 8, flexWrap: 'wrap' }}>
          <Button variant={user.email ? 'default' : 'primary'} icon={<Mail size={15} />} data-testid="email-change" disabled={mailOff} onClick={() => { setEditing(true); setEmail(''); setPassword(''); setTotp(''); setSentTo(null); setError(null); }}>
            {user.email ? 'Change address…' : 'Add a recovery email'}
          </Button>
          {user.email && <Button variant="ghost" icon={<Trash2 size={15} />} data-testid="email-remove" onClick={() => { setRemovePw(''); setRemoveErr(null); setRemoving(true); }}>Remove…</Button>}
        </div>
      ) : !sentTo ? (
        <form className="mp-col" style={{ gap: 10 }} onSubmit={(e) => { e.preventDefault(); void send(); }}>
          <Field label="Email address" htmlFor="acc-email" error={error ?? undefined}>
            <Input id="acc-email" data-testid="email-input" type="email" autoComplete="email" spellCheck={false} placeholder="you@example.com" value={email} onChange={(e) => { setEmail(e.target.value); setError(null); }} data-autofocus />
          </Field>
          <Field label="Your password" htmlFor="acc-email-pw" hint="The recovery email can reset your password, so changing it needs the password too.">
            <Input id="acc-email-pw" data-testid="email-password" type="password" autoComplete="current-password" value={password} onChange={(e) => { setPassword(e.target.value); setError(null); }} />
          </Field>
          {needsTotp && (
            <Field label="Code from your authenticator app" htmlFor="acc-email-totp">
              <Input id="acc-email-totp" data-testid="email-totp" inputMode="numeric" autoComplete="one-time-code" placeholder="123456" value={totp} onChange={(e) => { setTotp(e.target.value); setError(null); }} />
            </Field>
          )}
          <div className="mp-row" style={{ gap: 8 }}>
            <Button variant="ghost" onClick={() => setEditing(false)}>Cancel</Button>
            <Button type="submit" variant="primary" data-testid="email-send" disabled={!valid || wait > 0} loading={busy}>{wait > 0 ? `Send the code (in ${wait} s)` : 'Send the code'}</Button>
          </div>
        </form>
      ) : (
        <div className="mp-col" style={{ gap: 10 }} data-testid="email-code-step">
          <p className="set-note">Enter the 8-character code sent to <b>{sentTo}</b>. The address takes effect once it is confirmed. For 72 hours after that it cannot be used to reset the password, and your old address, if any, is told about the change.</p>
          <OtpInput kind="email" value={code} onChange={(c) => { setCode(c); setError(null); }} onComplete={(c) => void verify(c)} disabled={busy} invalid={!!error} testId="email-code" />
          {error && <Callout tone="danger">{error}</Callout>}
          <div className="mp-row" style={{ gap: 8, flexWrap: 'wrap' }}>
            <Button variant="ghost" onClick={() => setEditing(false)}>Cancel</Button>
            <Button size="sm" icon={<RotateCw size={14} />} data-testid="email-resend" disabled={busy || wait > 0} onClick={() => { if (needsTotp) setSentTo(null); else void send(); }}>{wait > 0 ? `Send again in ${wait} s` : 'Send again'}</Button>
            <Button variant="primary" data-testid="email-verify" disabled={!isEmailCode(code)} loading={busy} onClick={() => void verify(code)}>Confirm</Button>
          </div>
        </div>
      )}
      <Dialog
        open={removing} onClose={() => setRemoving(false)} width={440} title="Remove the recovery email?" description="A forgotten password can then not be reset by email."
        footer={
          <>
            <Button variant="ghost" onClick={() => setRemoving(false)}>Cancel</Button>
            <Button
              variant="danger" data-testid="email-remove-confirm" disabled={!removePw}
              onClick={async () => {
                setRemoveErr(null);
                try {
                  await api.auth.email.remove(removePw);
                  setRemoving(false);
                  await refresh();
                  invalidateQueries('auth-users');
                  toast.ok('Recovery email removed');
                } catch (e) {
                  setRemoveErr(e instanceof ApiError && e.status === 403 ? 'The password is wrong.' : said(e, 'It was not removed.'));
                }
              }}
            >
              Remove
            </Button>
          </>
        }
      >
        <Field label="Your password" htmlFor="acc-rmpw" error={removeErr ?? undefined}>
          <Input id="acc-rmpw" data-testid="email-remove-password" type="password" autoComplete="current-password" value={removePw} invalid={!!removeErr} onChange={(e) => { setRemovePw(e.target.value); setRemoveErr(null); }} data-autofocus />
        </Field>
      </Dialog>
    </SetCard>
  );
}

export default function AccountSection() {
  const { user, expiresAt, logout, whoami } = useAuth();
  if (!user) return null;
  const caps = whoami ? Object.entries(whoami.policy).filter(([, v]) => v && Object.keys(v).length > 0) : [];
  return (
    <div className="set-stack">
      <SetCard icon={<IconShield size={18} />} title={<>Signed in as {user.username}</>} description={ROLE_WORDS[user.role]} actions={<Button size="sm" icon={<LogOut size={14} />} data-testid="account-signout" onClick={() => void logout()}>Sign out</Button>}>
        <SetRow label="Role" help="Set by an owner, who can change it under Settings → Users.">
          <Badge tone={user.role === 'owner' ? 'gold' : user.role === 'operator' ? 'accent' : 'neutral'} data-testid="account-role">{user.role}</Badge>
        </SetRow>
        <SetRow label="This session ends" help="Sign in again after that. A password change ends your other sessions at once.">
          <span className="mp-num" title={expiresAt ? formatDateTime(expiresAt * 1000) : undefined}>{expiresAt ? `${formatRelativeTime(expiresAt * 1000)} (${formatDateTime(expiresAt * 1000)})` : '—'}</span>
        </SetRow>
        <SetRow label="Account created"><span className="mp-num">{formatDateTime(user.created_at * 1000)}</span></SetRow>
        {whoami && (
          <SetRow label="What this sign-in may use" help="As the server reports it: your role, narrowed by what an owner allowed for your account." stack>
            <span className="set-scopes" data-testid="account-scopes">
              {whoami.scopes.map((scope) => <Badge key={scope} size="sm" tone={scope === 'admin' ? 'gold' : 'neutral'}>{scope}</Badge>)}
              <Badge size="sm" tone="info">{whoami.priority} queue</Badge>
            </span>
          </SetRow>
        )}
        {caps.map(([area, values]) => (
          <SetRow key={area} label={`Limits for ${area}`} help="Set by the owner in Settings. They apply to this sign-in whatever its role." stack>
            <dl className="set-facts" data-testid={`account-policy-${area}`}>
              {Object.entries(values).filter(([, v]) => typeof v !== 'object' || v === null).map(([k, v]) => <div key={k}><dt>{labelOf(k)}</dt><dd className="mp-num">{String(v)}{typeof v === 'number' && unitOf(k) ? ` ${unitOf(k)}` : ''}</dd></div>)}
            </dl>
          </SetRow>
        ))}
      </SetCard>
      {whoami?.account && (
        <SetCard icon={<Gauge size={18} />} title="Your priority and limits" description="Set by an owner. When the GPUs are busy, this decides when your requests run. Your API keys never get more than this.">
          <YourLimits account={whoami.account} />
        </SetCard>
      )}
      <div className="grid grid--2">
        <PasswordCard />
        <TwoFactorCard />
      </div>
      <RecoveryEmailCard />
      <PasskeysCard />
      <SessionsCard />
      <SetCard icon={<BellRing size={18} />} title="When something waits for you" description="While an agent waits for your approval or answer, or a studio job finished while you were in another tab, the tab title shows a count and the Moon-Pie icon a dot.">
        <AttentionNotifySwitch />
      </SetCard>
    </div>
  );
}
