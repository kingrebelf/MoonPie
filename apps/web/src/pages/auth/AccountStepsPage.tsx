import { Fragment, useEffect, useState, type FormEvent, type ReactNode } from 'react';
import { motion, useReducedMotionConfig } from 'motion/react';
import { ArrowLeft, ArrowRight, Check, Clock, KeyRound, LogOut, Mail, MailWarning, RotateCw, ShieldCheck, TriangleAlert } from 'lucide-react';
import { isEmailCode } from '@moonpie/shared';
import { Button, Callout, Field, Input, NightSky, Wordmark } from '@moonpie/ui';
import { ApiError, api, type EmailCodeSent } from '../../api';
import { canSkipEmail } from '../../app/account';
import { useAuth } from '../../app/auth';
import { OtpInput, RevealButton, StrengthMeter, ThemeCorner, capsFromEvent, passwordStrength } from './AuthBits';
import { TotpEnrol } from './TotpEnrol';
import './auth.css';
import { useDocumentTitle } from '../../components/Page';

const said = (e: unknown, fallback: string): string =>
  e instanceof ApiError ? (e.isNetwork ? 'The server did not answer. Check that Moon-Pie is running.' : e.message.replace(/^./, (c) => c.toUpperCase())) : fallback;

/** The card around a step: the brand above, the step, and a way out (sign out) below. */
function StepCard({ children, step }: { children: ReactNode; step: 'password' | 'totp' | 'email' }) {
  const { logout, account } = useAuth();
  const reduce = useReducedMotionConfig();
  // The steps still ahead of this sign-in, numbered when there is more than one.
  const steps = ([
    ['password', 'Password', account?.must_change_password === true],
    ['totp', 'Two-factor', account?.totp_step === 'due'],
    ['email', 'Recovery email', account?.email_step === 'due'],
  ] as const).filter(([, , due]) => due);
  return (
    <div className="auth-page auth-solo" data-testid="account-steps" data-step={step}>
      <NightSky density={12} />
      <ThemeCorner />
      <motion.main className="auth-cardwrap" aria-label="Finish setting up your account" initial={reduce ? { opacity: 0 } : { opacity: 0, y: 24, scale: 0.97 }} animate={{ opacity: 1, y: 0, scale: 1 }} transition={{ type: 'spring', stiffness: 220, damping: 26 }}>
        <div className="auth-solo__brand"><Wordmark size={36} /></div>
        <div className="auth-card">
          <span className="auth-card__sheen" aria-hidden />
          <div className="auth-form">
            {steps.length > 1 && (
              <div className="auth-solo__steps" aria-hidden>
                {steps.map(([id, label], i) => (
                  <Fragment key={id}>
                    {i > 0 && <span>·</span>}
                    <span data-on={step === id || undefined}>{i + 1} · {label}</span>
                  </Fragment>
                ))}
              </div>
            )}
            {children}
          </div>
          <footer className="auth-card__foot">
            <LogOut size={14} />
            <span>
              Not now? <button type="button" className="auth-link" data-testid="step-signout" onClick={() => void logout()}>Sign out</button>. You will be asked again at the next sign-in.
            </span>
          </footer>
        </div>
      </motion.main>
    </div>
  );
}

/** A password someone else chose (the installer, an admin, a reset) is replaced before anything else. */
function PasswordStep() {
  const { user, refresh } = useAuth();
  const [cur, setCur] = useState('');
  const [pw, setPw] = useState('');
  const [again, setAgain] = useState('');
  const [show, setShow] = useState(false);
  const [caps, setCaps] = useState(false);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const short = pw.length > 0 && pw.length < 10;
  const same = pw.length >= 10 && pw === cur;
  const mismatch = again.length > 0 && again !== pw;
  const ready = cur.length > 0 && pw.length >= 10 && !same && again === pw && !busy;

  const submit = async (e: FormEvent) => {
    e.preventDefault();
    if (!ready) return;
    setBusy(true);
    setError(null);
    try {
      await api.auth.changePassword({ current_password: cur, new_password: pw });
      await refresh();
    } catch (err) {
      setBusy(false);
      setError(err instanceof ApiError && err.status === 403 ? 'The current password is wrong. It is the one you were given and just signed in with.' : said(err, 'The password was not changed. Try again.'));
    }
  };

  return (
    <form onSubmit={(e) => void submit(e)} noValidate className="auth-form__step" data-testid="step-password">
      <header className="auth-card__head">
        <span className="auth-card__badge auth-card__badge--shield"><KeyRound size={24} /></span>
        <div>
          <h1 className="auth-card__title mp-display">Choose your own password</h1>
          <p className="auth-card__sub">
            <b>{user?.username}</b> still has the password it was given. Pick one only you know before you go on; your other sessions are signed out.
          </p>
        </div>
      </header>
      <input type="text" name="username" autoComplete="username" value={user?.username ?? ''} readOnly hidden />
      <Field label="Current password" htmlFor="step-cur" hint="The one you just signed in with.">
        <Input id="step-cur" data-testid="step-password-current" size="lg" type="password" autoComplete="current-password" value={cur} onChange={(e) => { setCur(e.target.value); setError(null); }} disabled={busy} autoFocus />
      </Field>
      <Field
        label="New password" htmlFor="step-new"
        error={short ? 'At least 10 characters.' : same ? 'Choose a different password from the one you were given.' : undefined}
        hint={caps ? <span className="auth-caps"><TriangleAlert size={13} /> Caps Lock is on</span> : undefined}
      >
        <Input
          id="step-new" data-testid="step-password-new" size="lg" type={show ? 'text' : 'password'} autoComplete="new-password" value={pw} invalid={short || same} disabled={busy}
          onChange={(e) => { setPw(e.target.value); setError(null); }} suffix={<RevealButton shown={show} onToggle={() => setShow((s) => !s)} />}
          onKeyDown={(e) => setCaps(capsFromEvent(e))} onKeyUp={(e) => setCaps(capsFromEvent(e))} onBlur={() => setCaps(false)}
        />
      </Field>
      <StrengthMeter strength={passwordStrength(pw, user?.username)} />
      <Field label="New password again" htmlFor="step-again" error={mismatch ? 'The two do not match.' : undefined}>
        <Input id="step-again" data-testid="step-password-confirm" size="lg" type={show ? 'text' : 'password'} autoComplete="new-password" value={again} invalid={mismatch} disabled={busy} onChange={(e) => setAgain(e.target.value)} />
      </Field>
      {error && <Callout tone="danger"><span data-testid="step-password-error">{error}</span></Callout>}
      <Button type="submit" variant="primary" size="lg" data-testid="step-password-submit" disabled={!ready} loading={busy} iconRight={<ArrowRight size={18} />}>Save and continue</Button>
    </form>
  );
}

/** `settings.auth.require_totp` covers this account: an authenticator is enrolled before anything else opens. */
function TotpStep() {
  const { user, refresh } = useAuth();
  return (
    <div className="auth-form__step" data-testid="step-totp">
      <header className="auth-card__head">
        <span className="auth-card__badge auth-card__badge--shield"><ShieldCheck size={24} /></span>
        <div>
          <h1 className="auth-card__title mp-display">Turn on two-factor sign-in</h1>
          <p className="auth-card__sub">
            This server asks <b>{user?.username}</b> for a code from an authenticator app at every sign-in, so a stolen password alone is not enough. Set it up now; it takes a minute.
          </p>
        </div>
      </header>
      <TotpEnrol username={user?.username ?? null} onEnabled={() => void refresh()} />
    </div>
  );
}

/** An owner adds a recovery email: the address, an 8-character code sent to it, done. */
function EmailStep() {
  const { user, account, update } = useAuth();
  const [email, setEmail] = useState('');
  const [password, setPassword] = useState('');
  const [totp, setTotp] = useState('');
  const [sent, setSent] = useState<EmailCodeSent | null>(null);
  const [code, setCode] = useState('');
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [sendFailed, setSendFailed] = useState(false);
  const [resendAt, setResendAt] = useState(0);
  const [now, setNow] = useState(() => Date.now());
  const mailOn = account?.mail_configured !== false;
  const skippable = canSkipEmail(account, sendFailed);
  const wait = Math.max(0, Math.ceil((resendAt - now) / 1000));
  const needsTotp = !!user?.totp_enabled;
  const ready = /^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email.trim()) && password.length > 0 && (!needsTotp || /^\d{6}$/.test(totp.trim()));

  useEffect(() => {
    if (resendAt <= Date.now()) return;
    const t = window.setInterval(() => setNow(Date.now()), 500);
    return () => window.clearInterval(t);
  }, [resendAt]);

  const send = async () => {
    const address = email.trim();
    if (!ready || busy) return;
    setBusy(true);
    setError(null);
    try {
      const answer = await api.auth.email.set({ email: address, current_password: password, ...(needsTotp ? { totp: totp.trim() } : {}) });
      // An authenticator code works once: sending again asks for a fresh one.
      setTotp('');
      setSent(answer);
      setCode('');
      setSendFailed(false);
      setResendAt(Date.now() + answer.resend_after_s * 1000);
      setNow(Date.now());
    } catch (e) {
      if (e instanceof ApiError && e.status === 502) setSendFailed(true);
      if (e instanceof ApiError && e.status === 429 && e.retryAfter) {
        setResendAt(Date.now() + e.retryAfter * 1000);
        setNow(Date.now());
      }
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
    } catch (e) {
      setBusy(false);
      setCode('');
      setError(said(e, 'That code did not work.'));
    }
  };

  const skip = async () => {
    setBusy(true);
    setError(null);
    try {
      update(await api.auth.email.skip());
    } catch (e) {
      setBusy(false);
      setError(said(e, 'The step could not be postponed.'));
    }
  };

  const skipButton = skippable && (
    <button type="button" className="auth-back" data-testid="step-email-skip" onClick={() => void skip()} disabled={busy}>
      Skip until mail is set up
    </button>
  );

  return (
    <div className="auth-form__step" data-testid="step-email" data-phase={sent ? 'code' : 'address'}>
      <header className="auth-card__head">
        <span className="auth-card__badge auth-card__badge--shield"><Mail size={24} /></span>
        <div>
          <h1 className="auth-card__title mp-display">Add a recovery email</h1>
          <p className="auth-card__sub">
            If <b>{user?.username}</b> ever forgets the password, a code sent here gets you back in. It is used for nothing else, and works alongside two-factor sign-in.
          </p>
        </div>
      </header>

      {!mailOn ? (
        <>
          <Callout tone="warn" icon={<MailWarning size={17} />} title="Outgoing mail is not set up yet">
            <span data-testid="step-email-nomail">
              This server cannot send email, so no code can reach you. Set up mail under Settings, Mail (an SMTP server or an app password for Gmail or Microsoft 365), then add the address. Until then a lost owner password can only be reset on the machine with <code>moonpie-server reset-password</code>.
            </span>
          </Callout>
          {error && <Callout tone="danger">{error}</Callout>}
          <Button variant="primary" size="lg" data-testid="step-email-skip" loading={busy} onClick={() => void skip()} iconRight={<ArrowRight size={18} />}>Skip until mail is set up</Button>
        </>
      ) : !sent ? (
        <form className="auth-form__step" noValidate onSubmit={(e) => { e.preventDefault(); void send(); }}>
          <Field label="Email address" htmlFor="step-email-input">
            <Input id="step-email-input" data-testid="step-email-input" size="lg" type="email" autoComplete="email" inputMode="email" spellCheck={false} placeholder="you@example.com" prefix={<Mail size={17} />} value={email} disabled={busy} onChange={(e) => { setEmail(e.target.value); setError(null); }} autoFocus />
          </Field>
          <Field label="Your password" htmlFor="step-email-password" hint="The recovery email can reset your password, so adding it needs the password again.">
            <Input id="step-email-password" data-testid="step-email-password" size="lg" type="password" autoComplete="current-password" value={password} disabled={busy} onChange={(e) => { setPassword(e.target.value); setError(null); }} />
          </Field>
          {needsTotp && (
            <Field label="Code from your authenticator app" htmlFor="step-email-totp">
              <Input id="step-email-totp" data-testid="step-email-totp" size="lg" inputMode="numeric" autoComplete="one-time-code" placeholder="123456" value={totp} disabled={busy} onChange={(e) => { setTotp(e.target.value); setError(null); }} />
            </Field>
          )}
          {error && <Callout tone="danger"><span data-testid="step-email-error">{error}</span></Callout>}
          <Button type="submit" variant="primary" size="lg" data-testid="step-email-send" disabled={!ready || wait > 0} loading={busy} iconRight={<ArrowRight size={18} />}>
            {wait > 0 ? `Send the code (in ${wait} s)` : 'Send the code'}
          </Button>
          {skipButton}
        </form>
      ) : (
        <>
          <p className="auth-card__sub" data-testid="step-email-sent">An 8-character code is on its way to <b>{sent.sent_to}</b>. It works for 15 minutes; the email also has a link.</p>
          <OtpInput kind="email" value={code} onChange={(c) => { setCode(c); setError(null); }} onComplete={(c) => void verify(c)} disabled={busy} invalid={!!error} autoFocus testId="step-email-code" />
          <p className="auth-otp__hint"><Clock size={13} /> Nothing yet? Check the spam folder.</p>
          {error && <Callout tone="danger"><span data-testid="step-email-error">{error}</span></Callout>}
          <Button variant="primary" size="lg" data-testid="step-email-verify" disabled={!isEmailCode(code)} loading={busy} onClick={() => void verify(code)} icon={<Check size={17} />}>Confirm the address</Button>
          <div className="auth-row">
            <button type="button" className="auth-back" onClick={() => { setSent(null); setError(null); }} disabled={busy}><ArrowLeft size={15} /> A different address</button>
            <button type="button" className="auth-back" data-testid="step-email-resend" onClick={() => { if (needsTotp) setSent(null); else void send(); }} disabled={busy || wait > 0}>
              <RotateCw size={14} /> {wait > 0 ? `Send again in ${wait} s` : 'Send again'}
            </button>
          </div>
          {skipButton}
        </>
      )}
    </div>
  );
}

/** Shown instead of the app while the signed-in account has a step to finish (see `useAuth().pending`). */
export default function AccountStepsPage() {
  useDocumentTitle('Your account');
  const { pending } = useAuth();
  const step = pending === 'password' ? 'password' : pending === 'totp' ? 'totp' : 'email';
  return <StepCard step={step}>{step === 'password' ? <PasswordStep /> : step === 'totp' ? <TotpStep /> : <EmailStep key="email" />}</StepCard>;
}
