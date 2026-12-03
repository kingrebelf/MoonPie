import { useEffect, useRef, useState, type FormEvent } from 'react';
import clsx from 'clsx';
import { AnimatePresence, motion, useAnimationControls, useReducedMotionConfig } from 'motion/react';
import { Link } from 'react-router';
import { ArrowLeft, ArrowRight, Clock, Fingerprint, KeyRound, Lock, ShieldCheck, TriangleAlert, User } from 'lucide-react';
import { browserSupportsWebAuthn, startAuthentication } from '@simplewebauthn/browser';
import { Field, HeroMoonlitBakery, IconAgent, IconGpu, IconLlm, Input, Logo, NightSky, Wordmark } from '@moonpie/ui';
import { ApiError, api } from '../../api';
import { useAuth } from '../../app/auth';
import { passkeyCancelled, passkeyOfferOf, type PasskeyOffer } from './passkey-logic';
import { FeatureChip, OtpInput, RevealButton, ThemeCorner, capsFromEvent } from './AuthBits';
import './auth.css';
import { useDocumentTitle } from '../../components/Page';

const USER_KEY = 'moonpie.login.user';
type Problem = { kind: 'credentials' | 'totp' | 'locked' | 'network' | 'other'; message: string };

const NETWORK = 'The server did not answer. Check that Moon-Pie is running and that you can reach it.';

/** The server asks for the second factor with 401 and `param: "totp"` (older builds: only the message). */
function needsTotp(e: unknown): boolean {
  return e instanceof ApiError && e.status === 401 && (e.param === 'totp' || /^enter the 6-digit code/i.test(e.message));
}

function describe(e: unknown, step: 'password' | 'totp' | 'passkey'): Problem {
  if (!(e instanceof ApiError)) return { kind: 'network', message: NETWORK };
  if (e.isNetwork) return { kind: 'network', message: NETWORK };
  if (e.status === 429) {
    return e.code === 'locked_out'
      ? { kind: 'locked', message: 'This account is locked after repeated failed sign-ins.' }
      : { kind: 'locked', message: 'Too many sign-in attempts from this address. Sign-in is paused for a moment to keep guessers out.' };
  }
  if (e.status === 401) {
    // One answer for every failure, so the server never reveals which user names exist.
    if (step === 'passkey') return { kind: 'totp', message: 'The passkey was not accepted. Try again, or use another passkey for this account.' };
    return step === 'totp'
      ? { kind: 'totp', message: 'That code was not accepted. Wait for the next code in your app and try again. If it keeps failing, check the password.' }
      : { kind: 'credentials', message: 'Wrong user name or password. Check both and try again.' };
  }
  if (e.status === 404 || e.status === 502 || e.status === 503) return { kind: 'network', message: 'The server is not ready to sign you in yet. Try again in a moment.' };
  return { kind: 'other', message: e.message || 'Sign-in failed. Try again.' };
}

function readUser(): string {
  try {
    return localStorage.getItem(USER_KEY) ?? '';
  } catch {
    return '';
  }
}

export default function LoginPage() {
  useDocumentTitle('Sign in');
  const { login, loginWithPasskey, signedOutReason } = useAuth();
  const reduce = useReducedMotionConfig();
  const [username, setUsername] = useState(readUser);
  const [password, setPassword] = useState('');
  const [code, setCode] = useState('');
  /** In the second step: a single-use backup code instead of the app's code. */
  const [useBackup, setUseBackup] = useState(false);
  const [backup, setBackup] = useState('');
  const [step, setStep] = useState<'password' | 'totp' | 'passkey'>('password');
  /** The passkey challenge for the second step; null when the account has no passkey for this host name. */
  const [offer, setOffer] = useState<PasskeyOffer | null>(null);
  /** The server allows signing in with a passkey alone, and this browser can. */
  const [passkeySignin, setPasskeySignin] = useState(false);
  useEffect(() => {
    if (!browserSupportsWebAuthn()) return;
    let live = true;
    api.setup.status().then((s) => live && setPasskeySignin(s.passkey_signin === true), () => undefined);
    return () => {
      live = false;
    };
  }, []);
  const [show, setShow] = useState(false);
  const [caps, setCaps] = useState(false);
  const [busy, setBusy] = useState(false);
  const [problem, setProblem] = useState<Problem | null>(null);
  const shaker = useAnimationControls();
  const [lockUntil, setLockUntil] = useState(0);
  // The server sent no Retry-After: the pause is a guess, so no number is shown for it.
  const [lockGuessed, setLockGuessed] = useState(false);
  const [now, setNow] = useState(() => Date.now());
  const root = useRef<HTMLDivElement>(null);
  const userRef = useRef<HTMLInputElement>(null);
  const passRef = useRef<HTMLInputElement>(null);

  const lockLeft = Math.max(0, Math.ceil((lockUntil - now) / 1000));
  useEffect(() => {
    if (lockUntil <= Date.now()) return;
    const t = window.setInterval(() => setNow(Date.now()), 250);
    return () => window.clearInterval(t);
  }, [lockUntil]);
  useEffect(() => {
    if (lockUntil > 0 && lockLeft === 0 && problem?.kind === 'locked') setProblem(null);
  }, [lockLeft, lockUntil, problem]);

  useEffect(() => {
    (username ? passRef : userRef).current?.focus();
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);

  // Parallax: the pointer position goes into two CSS variables; layers move by transform only. Nothing re-renders.
  useEffect(() => {
    const el = root.current;
    if (!el || reduce || !window.matchMedia('(hover: hover) and (pointer: fine)').matches) return;
    let raf = 0;
    let tx = 0;
    let ty = 0;
    let x = 0;
    let y = 0;
    const tick = () => {
      x += (tx - x) * 0.08;
      y += (ty - y) * 0.08;
      el.style.setProperty('--auth-px', x.toFixed(4));
      el.style.setProperty('--auth-py', y.toFixed(4));
      raf = Math.abs(tx - x) + Math.abs(ty - y) > 0.002 ? requestAnimationFrame(tick) : 0;
    };
    const onMove = (e: PointerEvent) => {
      tx = (e.clientX / window.innerWidth) * 2 - 1;
      ty = (e.clientY / window.innerHeight) * 2 - 1;
      if (!raf) raf = requestAnimationFrame(tick);
    };
    window.addEventListener('pointermove', onMove, { passive: true });
    return () => {
      window.removeEventListener('pointermove', onMove);
      cancelAnimationFrame(raf);
    };
  }, [reduce]);

  const attempt = async (totp?: string, backupCode?: string, passkey?: { challenge_id: string; response: unknown }) => {
    if (busy || lockLeft > 0) return;
    setBusy(true);
    setProblem(null);
    try {
      await login({ username: username.trim(), password, ...(totp ? { totp } : {}), ...(backupCode ? { backup_code: backupCode } : {}), ...(passkey ? { passkey: passkey as never } : {}) });
      try {
        localStorage.setItem(USER_KEY, username.trim());
      } catch {
        /* storage unavailable */
      }
      // The auth gate takes over from here and leaves this page.
    } catch (e) {
      setBusy(false);
      const fresh = passkeyOfferOf(e);
      if (!totp && !backupCode && !passkey && e instanceof ApiError && e.code === 'passkey_required' && fresh) {
        // The password was right; the account confirms sign-ins with a passkey.
        setOffer(fresh);
        setStep('passkey');
        return;
      }
      if (!totp && !backupCode && !passkey && needsTotp(e)) {
        // The password was right; the account has two-factor sign-in. Ask for the code and send both again.
        setCode('');
        setOffer(fresh);
        setStep('totp');
        return;
      }
      // A used challenge cannot be tried again: the next passkey attempt asks for a new one.
      if (passkey) setOffer(null);
      const p = describe(e, passkey ? 'passkey' : totp || backupCode ? 'totp' : 'password');
      setProblem(p);
      if (!reduce) void shaker.start({ x: [0, -10, 9, -6, 4, 0], transition: { duration: 0.42 } });
      if (p.kind === 'locked') {
        const known = e instanceof ApiError && !!e.retryAfter && e.retryAfter > 0;
        const secs = known && e instanceof ApiError && e.retryAfter ? e.retryAfter : 30;
        setLockGuessed(!known);
        setLockUntil(Date.now() + secs * 1000);
        setNow(Date.now());
      }
      if (p.kind === 'totp') {
        setCode('');
        setBackup('');
      }
      if (p.kind === 'credentials') {
        setPassword('');
        requestAnimationFrame(() => passRef.current?.focus());
      }
    }
  };

  /** The second step with a passkey: a fresh challenge when the last one was used, then the browser's prompt. */
  const usePasskey = async () => {
    if (busy || lockLeft > 0) return;
    let current = offer;
    if (!current) {
      setBusy(true);
      try {
        await login({ username: username.trim(), password });
      } catch (e) {
        current = passkeyOfferOf(e);
      }
      setBusy(false);
      if (!current) {
        setProblem({ kind: 'other', message: 'This account has no passkey for this address. Use the code from your app instead.' });
        return;
      }
      setOffer(current);
    }
    let response: unknown;
    try {
      response = await startAuthentication({ optionsJSON: current.options as never });
    } catch (e) {
      setOffer(null);
      setProblem({ kind: 'other', message: passkeyCancelled(e) ? 'The passkey prompt was closed. Try again when you are ready.' : 'This browser could not use a passkey here.' });
      return;
    }
    await attempt(undefined, undefined, { challenge_id: current.challenge_id, response });
  };

  /** Passwordless: the passkey alone (only when the server allows it). */
  const signInWithPasskey = async () => {
    if (busy || lockLeft > 0) return;
    setBusy(true);
    setProblem(null);
    try {
      const challenge = await api.auth.passkeys.loginOptions();
      const response = await startAuthentication({ optionsJSON: challenge.options as never });
      await loginWithPasskey({ challenge_id: challenge.challenge_id, response });
    } catch (e) {
      setBusy(false);
      if (passkeyCancelled(e)) {
        setProblem({ kind: 'other', message: 'The passkey prompt was closed. Try again, or sign in with your password.' });
        return;
      }
      const p = e instanceof ApiError && e.status === 401 ? { kind: 'credentials' as const, message: 'That passkey did not sign you in. Use your password, or another passkey.' } : describe(e, 'password');
      setProblem(p);
      if (p.kind === 'locked') {
        setLockGuessed(!(e instanceof ApiError && e.retryAfter));
        setLockUntil(Date.now() + (e instanceof ApiError && e.retryAfter ? e.retryAfter : 30) * 1000);
        setNow(Date.now());
      }
    }
  };

  const onSubmit = (e: FormEvent) => {
    e.preventDefault();
    if (step === 'password') {
      if (!username.trim()) return userRef.current?.focus();
      if (!password) return passRef.current?.focus();
      void attempt();
    } else if (step === 'passkey') {
      void usePasskey();
    } else if (useBackup) {
      if (backup.trim().length >= 8) void attempt(undefined, backup.trim());
    } else if (code.length === 6) void attempt(code);
  };

  const locked = lockLeft > 0;
  const label = locked ? (lockGuessed ? 'Try again in a moment' : `Try again in ${lockLeft} s`) : busy ? (step === 'totp' ? 'Checking the code…' : 'Signing in…') : step === 'totp' ? 'Verify and sign in' : step === 'passkey' ? 'Use my passkey' : 'Sign in';

  return (
    <div className="auth-page auth-login" ref={root}>
      <NightSky density={12} />
      <ThemeCorner />
      <div className="auth-login__grid">
        <section className="auth-hero" aria-label="Moon-Pie">
          <div className="auth-hero__stage" aria-hidden>
            <span className="auth-hero__halo auth-par auth-par--1" />
            <span className="auth-hero__ring auth-par auth-par--2" />
            <motion.div className="auth-hero__art auth-par auth-par--3" initial={reduce ? { opacity: 0 } : { opacity: 0, scale: 0.92, y: 24 }} animate={{ opacity: 1, scale: 1, y: 0 }} transition={{ duration: 0.9, ease: [0.22, 1, 0.36, 1] }}>
              <HeroMoonlitBakery />
            </motion.div>
            <span className="auth-hero__crumb auth-hero__crumb--a auth-par auth-par--5" />
            <span className="auth-hero__crumb auth-hero__crumb--b auth-par auth-par--4" />
            <span className="auth-hero__crumb auth-hero__crumb--c auth-par auth-par--6" />
          </div>
          <motion.div className="auth-hero__copy" initial="hidden" animate="show" variants={{ hidden: {}, show: { transition: { staggerChildren: 0.09, delayChildren: 0.25 } } }}>
            <motion.div variants={rise(reduce)}><Wordmark size={46} className="auth-hero__mark" /></motion.div>
            <motion.h1 className="auth-hero__tag mp-display" variants={rise(reduce)}>
              Your own AI bakery, <span className="mp-grad-text">served warm</span> from your GPUs.
            </motion.h1>
            <motion.p className="auth-hero__sub" variants={rise(reduce)}>
              Chat, images, 3D, sound, video and voice on one machine you control. Nothing leaves the kitchen.
            </motion.p>
            <motion.div className="auth-hero__chips" variants={rise(reduce)}>
              <FeatureChip icon={<IconLlm size={22} />} title="Chat and API" text="OpenAI compatible" />
              <FeatureChip icon={<IconGpu size={22} />} title="GPU pool" text="Swaps on demand" />
              <FeatureChip icon={<IconAgent size={22} />} title="Agents" text="Run on the server" />
            </motion.div>
          </motion.div>
        </section>

        <motion.main
          className="auth-cardwrap" aria-label="Sign in"
          initial={reduce ? { opacity: 0 } : { opacity: 0, y: 28, scale: 0.97 }} animate={{ opacity: 1, y: 0, scale: 1 }} transition={{ type: 'spring', stiffness: 220, damping: 26, delay: 0.15 }}
        >
          <motion.div className="auth-card" animate={shaker}>
            <span className="auth-card__sheen" aria-hidden />
            <form onSubmit={onSubmit} noValidate className="auth-form">
              <AnimatePresence mode="wait" initial={false}>
                {step === 'password' ? (
                  <motion.div key="pw" className="auth-form__step" initial={{ opacity: 0, x: -24 }} animate={{ opacity: 1, x: 0 }} exit={{ opacity: 0, x: -24 }} transition={{ duration: 0.22 }}>
                    <header className="auth-card__head">
                      <span className="auth-card__badge"><Logo size={44} state={busy ? 'loading' : 'idle'} title="" /></span>
                      <div>
                        <h2 className="auth-card__title mp-display">Welcome back</h2>
                        <p className="auth-card__sub">Sign in to your Moon-Pie server.</p>
                      </div>
                    </header>
                    <Field label="User name" htmlFor="auth-user">
                      <Input
                        id="auth-user" data-testid="login-username" ref={userRef} size="lg" value={username} onChange={(e) => setUsername(e.target.value)} autoComplete="username" autoCapitalize="none" spellCheck={false}
                        prefix={<User size={17} />} placeholder="owner" disabled={busy} invalid={problem?.kind === 'credentials'}
                      />
                    </Field>
                    <Field
                      label="Password" htmlFor="auth-pass"
                      hint={caps ? <span className="auth-caps"><TriangleAlert size={13} /> Caps Lock is on</span> : undefined}
                    >
                      <Input
                        id="auth-pass" data-testid="login-password" ref={passRef} size="lg" type={show ? 'text' : 'password'} value={password} onChange={(e) => setPassword(e.target.value)} autoComplete="current-password"
                        prefix={<Lock size={17} />} suffix={<RevealButton shown={show} onToggle={() => setShow((s) => !s)} />} disabled={busy} invalid={problem?.kind === 'credentials'}
                        onKeyDown={(e) => setCaps(capsFromEvent(e))} onKeyUp={(e) => setCaps(capsFromEvent(e))} onBlur={() => setCaps(false)}
                      />
                    </Field>
                    <Link className="auth-link" to="/recover" data-testid="login-forgot">Forgot password?</Link>
                    {passkeySignin && (
                      <button type="button" className="auth-link" data-testid="login-passkey-signin" onClick={() => void signInWithPasskey()} disabled={busy || locked}>
                        <Fingerprint size={14} aria-hidden /> Sign in with a passkey instead
                      </button>
                    )}
                  </motion.div>
                ) : step === 'passkey' ? (
                  <motion.div key="passkey" className="auth-form__step" initial={{ opacity: 0, x: 24 }} animate={{ opacity: 1, x: 0 }} exit={{ opacity: 0, x: 24 }} transition={{ duration: 0.22 }}>
                    <header className="auth-card__head">
                      <span className="auth-card__badge auth-card__badge--shield"><Fingerprint size={24} /></span>
                      <div>
                        <h2 className="auth-card__title mp-display">Confirm with your passkey</h2>
                        <p className="auth-card__sub">The password for <b>{username.trim()}</b> was right. Confirm the sign-in with the passkey you registered: your security key, phone or this computer.</p>
                      </div>
                    </header>
                  </motion.div>
                ) : (
                  <motion.div key="totp" className="auth-form__step" initial={{ opacity: 0, x: 24 }} animate={{ opacity: 1, x: 0 }} exit={{ opacity: 0, x: 24 }} transition={{ duration: 0.22 }}>
                    <header className="auth-card__head">
                      <span className="auth-card__badge auth-card__badge--shield"><ShieldCheck size={24} /></span>
                      <div>
                        <h2 className="auth-card__title mp-display">Two-step check</h2>
                        <p className="auth-card__sub">Enter the 6-digit code from your authenticator app for <b>{username.trim()}</b>.</p>
                      </div>
                    </header>
                    {useBackup ? (
                      <Field label="Backup code" htmlFor="auth-backup" hint="One of the codes you saved when you turned two-factor on. Each works once.">
                        <Input
                          id="auth-backup" data-testid="login-backup-code" size="lg" className="mp-mono" autoComplete="off" spellCheck={false} placeholder="xxxx-xxxx-xx" prefix={<KeyRound size={17} />}
                          value={backup} onChange={(e) => { setBackup(e.target.value); if (problem?.kind === 'totp') setProblem(null); }} disabled={busy || locked} invalid={problem?.kind === 'totp'} autoFocus
                        />
                      </Field>
                    ) : (
                      <>
                        <OtpInput value={code} onChange={(c) => { setCode(c); if (problem?.kind === 'totp') setProblem(null); }} onComplete={(c) => void attempt(c)} disabled={busy || locked} invalid={problem?.kind === 'totp'} autoFocus testId="login-totp" />
                        <p className="auth-otp__hint"><Clock size={13} /> Codes change every 30 seconds. Pasting works too.</p>
                      </>
                    )}
                    <button type="button" className="auth-link" data-testid="login-use-backup" onClick={() => { setUseBackup((v) => !v); setCode(''); setBackup(''); setProblem(null); }} disabled={busy}>
                      {useBackup ? 'Use the code from the app instead' : 'No phone? Use a backup code instead'}
                    </button>
                    {offer && (
                      <button type="button" className="auth-link" data-testid="login-use-passkey" onClick={() => void usePasskey()} disabled={busy}>
                        <Fingerprint size={14} aria-hidden /> Use a passkey instead
                      </button>
                    )}
                  </motion.div>
                )}
              </AnimatePresence>

              {!problem && step === 'password' && (signedOutReason === 'expired' || signedOutReason === 'unreachable') && (
                <div className="auth-note" role="status" data-testid="login-note">
                  <Clock size={16} aria-hidden />
                  <span>{signedOutReason === 'expired' ? 'Your session ended. Sign in again to carry on where you were.' : NETWORK}</span>
                </div>
              )}

              <AnimatePresence initial={false}>
                {problem && (
                  <motion.div key={problem.message} data-testid="login-error" data-kind={problem.kind} className={clsx('auth-alert', problem.kind === 'locked' && 'auth-alert--lock')} role="alert" initial={{ opacity: 0, height: 0 }} animate={{ opacity: 1, height: 'auto' }} exit={{ opacity: 0, height: 0 }} transition={{ duration: 0.2 }}>
                    <div className="auth-alert__in">
                      {problem.kind === 'locked' ? <Clock size={17} /> : <TriangleAlert size={17} />}
                      <span>
                        {problem.message}
                        {locked && (lockGuessed ? <> You can try again in a moment.</> : <> You can try again in <b className="mp-num">{lockLeft} s</b>.</>)}
                      </span>
                    </div>
                    {locked && !lockGuessed && <span className="auth-alert__bar" style={{ animationDuration: `${Math.max(1, Math.round((lockUntil - now) / 1000))}s` }} key={lockUntil} aria-hidden />}
                  </motion.div>
                )}
              </AnimatePresence>

              <button type="submit" data-testid="login-submit" className={clsx('auth-submit', busy && 'auth-submit--busy')} disabled={busy || locked || (step === 'totp' && (useBackup ? backup.trim().length < 8 : code.length < 6))}>
                <span className="auth-submit__shine" aria-hidden />
                {busy && <Logo size={24} variant="bare" state="loading" title="" />}
                <span>{label}</span>
                {!busy && !locked && <ArrowRight size={18} className="auth-submit__arrow" />}
              </button>

              {step !== 'password' && (
                <button type="button" className="auth-back" onClick={() => { setStep('password'); setProblem(null); setCode(''); setBackup(''); setUseBackup(false); setOffer(null); }} disabled={busy}>
                  <ArrowLeft size={15} /> Use a different account
                </button>
              )}
            </form>
            <footer className="auth-card__foot">
              <ShieldCheck size={14} />
              <span>Your session stays on this server. Forgot the password? With a verified recovery email you can reset it yourself; otherwise the owner resets it.</span>
            </footer>
          </motion.div>
        </motion.main>
      </div>
    </div>
  );
}

function rise(reduce: boolean | null) {
  return reduce
    ? { hidden: { opacity: 0 }, show: { opacity: 1 } }
    : { hidden: { opacity: 0, y: 18 }, show: { opacity: 1, y: 0, transition: { duration: 0.6, ease: [0.22, 1, 0.36, 1] as const } } };
}
