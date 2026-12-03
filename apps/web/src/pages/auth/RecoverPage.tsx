import { useMemo, useState, type FormEvent } from 'react';
import { Link, useLocation, useNavigate } from 'react-router';
import { motion, useReducedMotionConfig } from 'motion/react';
import { ArrowLeft, ArrowRight, Check, KeyRound, LifeBuoy, Lock, Mail, ShieldCheck, User } from 'lucide-react';
import { isEmailCode } from '@moonpie/shared';
import { Button, Callout, EmptyScene, Field, Input, NightSky, Wordmark } from '@moonpie/ui';
import { api } from '../../api';
import { OtpInput, RevealButton, StrengthMeter, ThemeCorner, passwordStrength } from './AuthBits';
import { recoverBody, recoverProblem, tokenFromSearch, type RecoverProblem } from './recover-logic';
import './auth.css';
import { useDocumentTitle } from '../../components/Page';

type Stage = 'ask' | 'reset' | 'done';

/**
 * Forgot password: ask for a code by user name or email (the answer is the same whether or not the account exists),
 * then the code (or the link from the email), a new password and, for an account with two-factor sign-in, a code
 * from the authenticator app or one backup code.
 */
export default function RecoverPage() {
  useDocumentTitle('Recover your account');
  const loc = useLocation();
  const navigate = useNavigate();
  const reduce = useReducedMotionConfig();
  const token = useMemo(() => tokenFromSearch(loc.search), [loc.search]);
  const [stage, setStage] = useState<Stage>(token ? 'reset' : 'ask');
  const [login, setLogin] = useState('');
  const [code, setCode] = useState('');
  const [pw, setPw] = useState('');
  const [again, setAgain] = useState('');
  const [show, setShow] = useState(false);
  const [needFactor, setNeedFactor] = useState(false);
  const [factorKind, setFactorKind] = useState<'totp' | 'backup'>('totp');
  const [factor, setFactor] = useState('');
  const [busy, setBusy] = useState(false);
  const [problem, setProblem] = useState<RecoverProblem | null>(null);
  const [notice, setNotice] = useState<string | null>(null);

  const ask = async (e?: FormEvent) => {
    e?.preventDefault();
    if (!login.trim() || busy) return;
    setBusy(true);
    setProblem(null);
    try {
      const answer = await api.auth.recover.request(login.trim());
      setNotice(answer.message);
      setStage('reset');
    } catch (err) {
      setProblem(recoverProblem(err));
    } finally {
      setBusy(false);
    }
  };

  const mismatch = again.length > 0 && again !== pw;
  const factorOk = !needFactor || (factorKind === 'totp' ? /^\d{6}$/.test(factor) : factor.trim().length >= 8);
  const ready = (token !== null || (isEmailCode(code) && login.trim().length > 0)) && pw.length >= 10 && again === pw && factorOk && !busy;

  const complete = async (e?: FormEvent) => {
    e?.preventDefault();
    if (!ready) return;
    setBusy(true);
    setProblem(null);
    try {
      await api.auth.recover.complete(recoverBody({ token, login, code, password: pw, factor: needFactor ? { kind: factorKind, value: factor } : null }));
      setStage('done');
    } catch (err) {
      const p = recoverProblem(err);
      setProblem(p);
      if (p.kind === 'second_factor') {
        setNeedFactor(true);
        setFactor('');
      }
    } finally {
      setBusy(false);
    }
  };

  return (
    <div className="auth-page auth-solo" data-testid="recover-page" data-stage={stage}>
      <NightSky density={12} />
      <ThemeCorner />
      <motion.main className="auth-cardwrap" aria-label="Recover your account" initial={reduce ? { opacity: 0 } : { opacity: 0, y: 24, scale: 0.97 }} animate={{ opacity: 1, y: 0, scale: 1 }} transition={{ type: 'spring', stiffness: 220, damping: 26 }}>
        <div className="auth-solo__art" aria-hidden><EmptyScene name={stage === 'done' ? 'all-done' : 'keys'} /></div>
        <div className="auth-solo__brand"><Wordmark size={36} /></div>
        <div className="auth-card">
          <span className="auth-card__sheen" aria-hidden />
          <div className="auth-form">
            {stage === 'ask' && (
              <form className="auth-form__step" noValidate onSubmit={(e) => void ask(e)}>
                <header className="auth-card__head">
                  <span className="auth-card__badge auth-card__badge--shield"><LifeBuoy size={24} /></span>
                  <div>
                    <h1 className="auth-card__title mp-display">Forgot your password?</h1>
                    <p className="auth-card__sub">Enter your user name or your recovery email. If the account has a verified recovery email, a code is sent to it.</p>
                  </div>
                </header>
                <Field label="User name or email" htmlFor="recover-login">
                  <Input id="recover-login" data-testid="recover-login" size="lg" autoComplete="username" autoCapitalize="none" spellCheck={false} prefix={<User size={17} />} value={login} onChange={(e) => setLogin(e.target.value)} disabled={busy} autoFocus />
                </Field>
                {problem && <Callout tone="danger"><span data-testid="recover-error">{problem.message}</span></Callout>}
                <Button type="submit" variant="primary" size="lg" data-testid="recover-send" disabled={!login.trim()} loading={busy} iconRight={<ArrowRight size={18} />}>Send a code</Button>
                <div className="auth-row">
                  {/* The stage is not kept across a reload: someone who already got the email can go straight on. */}
                  <button type="button" className="auth-link" data-testid="recover-have-code" onClick={() => { setNotice(null); setProblem(null); setStage('reset'); }} disabled={busy}>I already have a code</button>
                </div>
              </form>
            )}

            {stage === 'reset' && (
              <form className="auth-form__step" noValidate onSubmit={(e) => void complete(e)}>
                <header className="auth-card__head">
                  <span className="auth-card__badge auth-card__badge--shield"><KeyRound size={24} /></span>
                  <div>
                    <h1 className="auth-card__title mp-display">Choose a new password</h1>
                    <p className="auth-card__sub">{token ? 'The link from your email is in place. Choose the new password.' : 'Enter the 8-character code from the email (letters and digits) and choose the new password.'}</p>
                  </div>
                </header>
                {notice && !token && <div className="auth-note" role="status" data-testid="recover-notice"><Mail size={16} aria-hidden /><span>{notice}</span></div>}
                {!token && !notice && (
                  <Field label="User name or email" htmlFor="recover-login-again" hint="The same one the code was sent for.">
                    <Input id="recover-login-again" data-testid="recover-login-again" size="lg" autoComplete="username" autoCapitalize="none" spellCheck={false} prefix={<User size={17} />} value={login} onChange={(e) => setLogin(e.target.value)} disabled={busy} />
                  </Field>
                )}
                {!token && (
                  <Field label="Code from the email" htmlFor="recover-code">
                    <OtpInput kind="email" value={code} onChange={(c) => { setCode(c); setProblem(null); }} onComplete={() => undefined} disabled={busy} invalid={problem?.kind === 'code'} testId="recover-code" />
                  </Field>
                )}
                <Field label="New password" htmlFor="recover-new" error={pw.length > 0 && pw.length < 10 ? 'At least 10 characters.' : undefined}>
                  <Input id="recover-new" data-testid="recover-password" size="lg" type={show ? 'text' : 'password'} autoComplete="new-password" prefix={<Lock size={17} />} value={pw} onChange={(e) => setPw(e.target.value)} disabled={busy} suffix={<RevealButton shown={show} onToggle={() => setShow((s) => !s)} />} />
                </Field>
                <StrengthMeter strength={passwordStrength(pw, login)} />
                <Field label="New password again" htmlFor="recover-again" error={mismatch ? 'The two do not match.' : undefined}>
                  <Input id="recover-again" data-testid="recover-password-confirm" size="lg" type={show ? 'text' : 'password'} autoComplete="new-password" value={again} invalid={mismatch} onChange={(e) => setAgain(e.target.value)} disabled={busy} />
                </Field>
                {needFactor && (
                  <div className="auth-form__step" data-testid="recover-factor" data-kind={factorKind}>
                    <div className="auth-row">
                      <span className="mp-eyebrow" style={{ display: 'inline-flex', alignItems: 'center', gap: 6 }}><ShieldCheck size={13} aria-hidden /> Two-step check</span>
                      <button type="button" className="auth-link" data-testid="recover-factor-switch" onClick={() => { setFactorKind((k) => (k === 'totp' ? 'backup' : 'totp')); setFactor(''); }}>
                        {factorKind === 'totp' ? 'Use a backup code instead' : 'Use the authenticator app instead'}
                      </button>
                    </div>
                    {factorKind === 'totp' ? (
                      <OtpInput value={factor} onChange={setFactor} onComplete={() => undefined} disabled={busy} testId="recover-totp" />
                    ) : (
                      <Input data-testid="recover-backup-code" size="lg" className="mp-mono" autoComplete="off" spellCheck={false} placeholder="xxxx-xxxx-xx" value={factor} onChange={(e) => setFactor(e.target.value)} disabled={busy} aria-label="Backup code" />
                    )}
                  </div>
                )}
                {problem && <Callout tone={problem.kind === 'second_factor' ? 'warn' : 'danger'}><span data-testid="recover-error" data-kind={problem.kind}>{problem.message}</span></Callout>}
                <Button type="submit" variant="primary" size="lg" data-testid="recover-submit" disabled={!ready} loading={busy} icon={<Check size={17} />}>Set the new password</Button>
                <div className="auth-row">
                  <button type="button" className="auth-back" onClick={() => { setStage('ask'); setProblem(null); navigate('/recover', { replace: true }); }} disabled={busy}><ArrowLeft size={15} /> Ask for a new code</button>
                </div>
              </form>
            )}

            {stage === 'done' && (
              <div className="auth-form__step" data-testid="recover-done">
                <header className="auth-card__head">
                  <span className="auth-card__badge auth-card__badge--shield"><Check size={24} /></span>
                  <div>
                    <h1 className="auth-card__title mp-display">Password changed</h1>
                    <p className="auth-card__sub">Every session of the account was signed out. Sign in with the new password.</p>
                  </div>
                </header>
                <Link className="mp-btn mp-btn--primary mp-btn--lg" to="/login" data-testid="recover-signin">Sign in <ArrowRight size={18} /></Link>
              </div>
            )}
          </div>
          <footer className="auth-card__foot">
            <ShieldCheck size={14} />
            <span>No recovery email, no authenticator and no backup codes? The owner can reset a password on the server itself with <code>moonpie-server reset-password</code>. <Link className="auth-link" to="/login">Back to sign-in</Link></span>
          </footer>
        </div>
      </motion.main>
    </div>
  );
}
