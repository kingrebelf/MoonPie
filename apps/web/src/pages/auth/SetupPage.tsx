import { useCallback, useEffect, useMemo, useRef, useState, type CSSProperties, type FormEvent, type ReactNode } from 'react';
import { Link } from 'react-router';
import clsx from 'clsx';
import { AnimatePresence, motion, useReducedMotionConfig } from 'motion/react';
import { ArrowRight, Check, Copy, KeyRound, Lock, Minus, ShieldCheck, SkipForward, TriangleAlert, User } from 'lucide-react';
import { Badge, Button, Callout, Field, IconGpu, IconKey, IconLlm, IconShield, Input, Logo, LogoLoader, NightSky, SetupOven, Skeleton, SuccessSlice, Wordmark, formatMb, useCopy, COPY_FAILED_HINT } from '@moonpie/ui';
import { ApiError, api, type LlmModel, type PoolSnapshot, type SetupStatus } from '../../api';
import { useAuth } from '../../app/auth';
import { RevealButton, StrengthMeter, ThemeCorner, capsFromEvent, passwordStrength } from './AuthBits';
import { TotpEnrol } from './TotpEnrol';
import './auth.css';
import { useDocumentTitle } from '../../components/Page';

/**
 * First-run setup. The server's part is three routes: `GET /api/setup/status`, `POST /api/setup/owner` (creates the
 * owner and signs them in) and `POST /api/setup/complete`. They answer only on the machine itself or with the
 * one-time token from `<MOONPIE_HOME>/secrets/setup-token`. Everything between owner and finish is optional and
 * uses the ordinary admin routes with the new owner's session.
 */
type Phase = 'welcome' | 'token' | 'owner' | 'totp' | 'machine' | 'key' | 'finish';
type Outcome = 'done' | 'skipped';

const errText = (e: unknown): string =>
  e instanceof ApiError ? (e.isNetwork ? 'The server did not answer. Check that it is still running.' : e.message.replace(/^./, (c) => c.toUpperCase())) : e instanceof Error ? e.message : 'Something went wrong.';

const OPTIONAL: { id: 'totp' | 'machine' | 'key'; title: string }[] = [
  { id: 'totp', title: 'Two-factor sign-in' },
  { id: 'machine', title: 'GPUs and models' },
  { id: 'key', title: 'First API key' },
];

function RailDot({ state }: { state: 'done' | 'active' | 'pending' | 'skipped' }) {
  return (
    <span className={clsx('auth-rail__dot', `auth-rail__dot--${state}`)} aria-hidden>
      <AnimatePresence mode="wait" initial={false}>
        <motion.span key={state} className="auth-rail__glyph" initial={{ scale: 0.3, opacity: 0 }} animate={{ scale: 1, opacity: 1 }} exit={{ scale: 0.3, opacity: 0 }} transition={{ type: 'spring', stiffness: 520, damping: 26 }}>
          {state === 'done' ? <Check size={13} strokeWidth={3} /> : state === 'skipped' ? <Minus size={13} strokeWidth={3} /> : null}
        </motion.span>
      </AnimatePresence>
    </span>
  );
}

/** Where the installer left the token, in words and as a command. */
function TokenWhere() {
  return (
    <div className="auth-where">
      <span>The token is in a file on the server, written when Moon-Pie first started. It is removed once setup is finished.</span>
      <code>cat ~/moonpie-data/secrets/setup-token</code>
      <span>If the data directory is somewhere else, look in <b>secrets/setup-token</b> under the folder <b>MOONPIE_HOME</b> points to. The token is asked for on every machine, the server itself included.</span>
    </div>
  );
}

export default function SetupPage() {
  useDocumentTitle('Set up');
  const { refresh, adopt, user, account } = useAuth();
  const reduce = useReducedMotionConfig();
  const [status, setStatus] = useState<SetupStatus | null>(null);
  const [loadError, setLoadError] = useState<string | null>(null);
  const [phase, setPhase] = useState<Phase>('welcome');
  /** The setup token: kept in memory only, sent as `X-MoonPie-Setup-Token` with every setup call. */
  const [token, setToken] = useState('');
  const [outcome, setOutcome] = useState<Partial<Record<'totp' | 'machine' | 'key', Outcome>>>({});
  const [finishing, setFinishing] = useState(false);
  const [finishError, setFinishError] = useState<string | null>(null);
  const hadOwner = useRef(user !== null);
  // `/setup?token=…`: the installer can print a ready link. The token is read once and leaves the address bar.
  const [urlToken] = useState(() => new URLSearchParams(window.location.search).get('token')?.trim() ?? '');
  useEffect(() => {
    const params = new URLSearchParams(window.location.search);
    if (!params.has('token')) return;
    params.delete('token');
    window.history.replaceState(window.history.state, '', `${window.location.pathname}${params.size ? `?${params}` : ''}`);
  }, []);

  const load = useCallback(async () => {
    setLoadError(null);
    try {
      const fromUrl = urlToken;
      const s = await api.setup.status(fromUrl || undefined);
      if (s.setup_complete) return void refresh();
      if (fromUrl && s.allowed) setToken(fromUrl);
      setStatus(s);
      // Coming back to a half-finished setup (the owner exists and is signed in): carry on with the optional steps.
      if (hadOwner.current) setPhase('totp');
    } catch (e) {
      setLoadError(errText(e));
    }
  }, [refresh, urlToken]);
  useEffect(() => { void load(); }, [load]);

  const afterWelcome = (): Phase => (status && !status.allowed ? 'token' : 'owner');
  const next = (from: 'totp' | 'machine' | 'key', result: Outcome) => {
    setOutcome((o) => ({ ...o, [from]: result }));
    setPhase(from === 'totp' ? 'machine' : from === 'machine' ? 'key' : 'finish');
  };

  const finish = async () => {
    setFinishing(true);
    setFinishError(null);
    try {
      await api.setup.complete(token || undefined);
      await refresh();
      // The auth gate now opens the app on the monitor.
    } catch (e) {
      setFinishError(e instanceof ApiError && e.status === 403 ? 'The server wants the setup token again (this page was reloaded and the token is kept only in memory). Paste it below and try once more.' : errText(e));
      setFinishing(false);
    }
  };

  // `token_required` (newer servers: always) or, from older ones, `allowed: false` without a token.
  const needsToken = !!status && !status.allowed && status.token_required !== false;
  const rail = useMemo(() => {
    const order: Phase[] = ['welcome', ...(needsToken ? (['token'] as const) : []), 'owner', 'totp', 'machine', 'key', 'finish'];
    const at = order.indexOf(phase);
    const title: Record<Phase, string> = { welcome: 'Welcome', token: 'Setup token', owner: 'Owner account', totp: 'Two-factor sign-in', machine: 'GPUs and models', key: 'First API key', finish: 'Ready' };
    return order.map((id, i) => {
      const optional = OPTIONAL.some((o) => o.id === id);
      const state: 'done' | 'active' | 'pending' | 'skipped' = i === at ? 'active' : i > at ? 'pending' : optional && outcome[id as 'totp'] === 'skipped' ? 'skipped' : 'done';
      return { id, title: title[id], state, optional };
    });
  }, [phase, needsToken, outcome]);
  const activeIndex = Math.max(0, rail.findIndex((r) => r.state === 'active'));
  const progress = rail.length > 1 ? activeIndex / (rail.length - 1) : 0;

  if (!status) {
    return (
      <div className="auth-page auth-setup">
        <NightSky />
        <ThemeCorner />
        <div className="auth-setup__loading">
          {loadError ? (
            <Callout tone="danger" title="The setup could not be loaded" action={<Button size="sm" onClick={() => void load()}>Try again</Button>}>{loadError}</Callout>
          ) : <LogoLoader label="Checking the kitchen…" size={84} />}
        </div>
      </div>
    );
  }

  const slide = reduce ? { initial: { opacity: 0 }, animate: { opacity: 1 }, exit: { opacity: 0 } } : { initial: { opacity: 0, x: 28 }, animate: { opacity: 1, x: 0 }, exit: { opacity: 0, x: -28 } };
  const skip = (from: 'totp' | 'machine' | 'key', label = 'Skip for now') => (
    <Button variant="ghost" data-testid="setup-skip" icon={<SkipForward size={15} />} onClick={() => next(from, 'skipped')}>{label}</Button>
  );
  const doneCount = Object.values(outcome).filter((o) => o === 'done').length;
  const skippedCount = OPTIONAL.length - doneCount;

  return (
    <div className="auth-page auth-setup" data-testid="setup-wizard" data-phase={phase}>
      <NightSky density={11} />
      <ThemeCorner />
      <header className="auth-setup__top">
        <Wordmark size={24} tagline="First-run setup" />
      </header>

      <motion.main className="auth-wizard" initial={reduce ? { opacity: 0 } : { opacity: 0, y: 24, scale: 0.98 }} animate={{ opacity: 1, y: 0, scale: 1 }} transition={{ type: 'spring', stiffness: 220, damping: 28 }}>
        <nav className="auth-rail" aria-label="Setup progress">
          <div className="auth-rail__mobile">
            <span className="mp-eyebrow">Step {activeIndex + 1} of {rail.length}</span>
            <b>{rail[activeIndex]?.title}</b>
          </div>
          <div className="auth-rail__bar" role="progressbar" aria-valuemin={0} aria-valuemax={100} aria-valuenow={Math.round(progress * 100)} aria-label="Setup progress">
            <span className="auth-rail__fill" style={{ transform: `scaleX(${Math.max(0.03, progress)})` }} />
          </div>
          <ol className="auth-rail__list">
            {rail.map((r, i) => (
              <motion.li
                key={r.id} className={clsx('auth-rail__item', `auth-rail__item--${r.state}`)} aria-current={r.state === 'active' ? 'step' : undefined}
                initial={reduce ? false : { opacity: 0, x: -12 }} animate={{ opacity: 1, x: 0 }} transition={{ delay: 0.12 + i * 0.04 }}
              >
                <RailDot state={r.state} />
                <span className="auth-rail__text">
                  <span className="auth-rail__title">{r.title}</span>
                  {r.optional && r.state !== 'done' && r.state !== 'skipped' && <span className="auth-rail__opt">Optional</span>}
                  {r.state === 'skipped' && <span className="auth-rail__opt">Skipped</span>}
                </span>
              </motion.li>
            ))}
          </ol>
          <p className="auth-rail__note">Everything here can be changed later in Settings.</p>
        </nav>

        <section className="auth-pane" aria-live="polite">
          <AnimatePresence mode="wait" initial={false}>
            {phase === 'welcome' && (
              <motion.div key="welcome" className="auth-pane__in auth-welcome" {...slide} transition={{ duration: 0.26 }}>
                <div className="auth-welcome__art"><SetupOven /></div>
                <h1 className="auth-pane__title mp-display">Let's warm up the oven<span className="mp-grad-text">.</span></h1>
                <p className="auth-pane__lead">Moon-Pie is installed and nobody owns it yet. Create the owner account and the server is yours; three short optional steps follow, and you can skip any of them.</p>
                <ul className="auth-welcome__list">
                  <li><span className="auth-welcome__ico"><User size={17} /></span><span><b>Create the owner</b>The one account that can change everything.</span></li>
                  <li><span className="auth-welcome__ico"><IconShield size={19} /></span><span><b>Lock the door</b>Add a second step to sign-in, if you like.</span></li>
                  <li><span className="auth-welcome__ico"><IconGpu size={19} /></span><span><b>Look around</b>See the GPUs and models, and make a first API key.</span></li>
                </ul>
                <div className="auth-pane__actions">
                  <button type="button" data-testid="setup-start" className="auth-submit auth-submit--inline" onClick={() => setPhase(afterWelcome())}>
                    <span className="auth-submit__shine" aria-hidden />
                    <span>Get started</span>
                    <ArrowRight size={18} className="auth-submit__arrow" />
                  </button>
                </div>
              </motion.div>
            )}

            {phase === 'token' && (
              <motion.div key="token" className="auth-pane__in" {...slide} transition={{ duration: 0.26 }}>
                <TokenForm onBack={() => setPhase('welcome')} onAccepted={(t) => { setToken(t); setStatus({ setup_complete: false, allowed: true }); setPhase('owner'); }} />
              </motion.div>
            )}

            {phase === 'owner' && (
              <motion.div key="owner" className="auth-pane__in" {...slide} transition={{ duration: 0.26 }}>
                <OwnerForm token={token} onBack={() => setPhase('welcome')} onCreated={(s) => { adopt(s); setPhase('totp'); }} onTokenRejected={() => { setToken(''); setStatus({ setup_complete: false, allowed: false }); setPhase('token'); }} />
              </motion.div>
            )}

            {phase === 'totp' && (
              <motion.div key="totp" className="auth-pane__in" {...slide} transition={{ duration: 0.26 }}>
                <TotpStep username={user?.username ?? ''} already={user?.totp_enabled === true} required={account?.totp_step === 'due'} skip={skip('totp')} onDone={() => { void refresh(); next('totp', 'done'); }} />
              </motion.div>
            )}

            {phase === 'machine' && (
              <motion.div key="machine" className="auth-pane__in" {...slide} transition={{ duration: 0.26 }}>
                <MachineStep skip={skip('machine', 'Skip')} onDone={() => next('machine', 'done')} />
              </motion.div>
            )}

            {phase === 'key' && (
              <motion.div key="key" className="auth-pane__in" {...slide} transition={{ duration: 0.26 }}>
                <KeyStep skip={skip('key')} onDone={() => next('key', 'done')} />
              </motion.div>
            )}

            {phase === 'finish' && (
              <motion.div key="finish" className="auth-pane__in auth-finish" {...slide} transition={{ duration: 0.26 }}>
                <div className="auth-finish__art">
                  <div className="auth-confetti" aria-hidden>
                    {Array.from({ length: 18 }, (_, i) => <span key={i} className="auth-confetti__bit" style={{ '--i': i } as CSSProperties} />)}
                  </div>
                  <SuccessSlice />
                </div>
                <h1 className="auth-pane__title mp-display">Fresh out of the oven<span className="mp-grad-text">.</span></h1>
                <p className="auth-pane__lead">The owner account exists. Finish to close the setup for good (the setup token stops working) and open the monitor.</p>
                <div className="auth-finish__chips">
                  <Badge tone="ok" icon={<Check size={13} />}>Owner {user?.username ?? ''} signed in</Badge>
                  {doneCount > 0 && <Badge tone="accent" icon={<Check size={13} />}>{doneCount} optional {doneCount === 1 ? 'step' : 'steps'} done</Badge>}
                  {skippedCount > 0 && <Badge tone="neutral" icon={<SkipForward size={13} />}>{skippedCount} left for later</Badge>}
                </div>
                {finishError && (
                  <Callout tone="danger" title="Could not finish the setup">
                    {finishError}
                    <div style={{ marginTop: 10 }}>
                      <Input data-testid="setup-token" aria-label="Setup token" className="mp-mono" autoComplete="off" spellCheck={false} placeholder="Setup token" value={token} onChange={(e) => setToken(e.target.value.trim())} prefix={<KeyRound size={16} />} />
                    </div>
                  </Callout>
                )}
                <div className="auth-pane__actions">
                  <Button variant="ghost" size="lg" disabled={finishing} onClick={() => setPhase('key')}>Back</Button>
                  <button type="button" data-testid="setup-finish" className={clsx('auth-submit auth-submit--inline', finishing && 'auth-submit--busy')} disabled={finishing} onClick={() => void finish()}>
                    <span className="auth-submit__shine" aria-hidden />
                    {finishing && <Logo size={24} variant="bare" state="loading" title="" />}
                    <span>{finishing ? 'Opening…' : 'Finish and open Moon-Pie'}</span>
                    {!finishing && <ArrowRight size={18} className="auth-submit__arrow" />}
                  </button>
                </div>
              </motion.div>
            )}
          </AnimatePresence>
        </section>
      </motion.main>
    </div>
  );
}

/* ---------------- step: token ---------------- */

function TokenForm({ onAccepted, onBack }: { onAccepted: (token: string) => void; onBack: () => void }) {
  const [value, setValue] = useState('');
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const submit = async (e: FormEvent) => {
    e.preventDefault();
    const t = value.trim();
    if (!t) return setError('Paste the setup token.');
    setBusy(true);
    setError(null);
    try {
      const s = await api.setup.status(t);
      if (s.allowed) onAccepted(t);
      else setError(s.setup_complete ? 'Setup is already finished on this server. Reload the page to sign in.' : 'That token was not accepted. Copy it again from the file on the server; it has no spaces or line breaks.');
    } catch (err) {
      setError(errText(err));
    } finally {
      setBusy(false);
    }
  };
  return (
    <form onSubmit={(e) => void submit(e)} noValidate className="auth-owner">
      <h1 className="auth-pane__title mp-display">Prove this is your server</h1>
      <p className="auth-pane__lead">Setup asks for the one-time token the installer left on the server, wherever you open this page from. This keeps a stranger from claiming a fresh server.</p>
      <Field label="Setup token" htmlFor="auth-token" error={error ?? undefined}>
        <Input id="auth-token" data-testid="setup-token" value={value} onChange={(e) => { setValue(e.target.value); setError(null); }} prefix={<KeyRound size={16} />} autoComplete="off" spellCheck={false} className="mp-mono" placeholder="Paste the token" invalid={!!error} disabled={busy} autoFocus />
      </Field>
      <TokenWhere />
      <div className="auth-pane__actions auth-pane__actions--split">
        <Button variant="ghost" size="lg" type="button" onClick={onBack} disabled={busy}>Back</Button>
        <Button variant="primary" size="lg" type="submit" data-testid="setup-token-submit" loading={busy} iconRight={<ArrowRight size={18} />}>Continue</Button>
      </div>
    </form>
  );
}

/* ---------------- step: owner ---------------- */

function OwnerForm({ token, onCreated, onBack, onTokenRejected }: { token: string; onCreated: (s: Awaited<ReturnType<typeof api.setup.createOwner>>) => void; onBack: () => void; onTokenRejected: () => void }) {
  const [username, setUsername] = useState('');
  const [password, setPassword] = useState('');
  const [confirm, setConfirm] = useState('');
  const [show, setShow] = useState(false);
  const [caps, setCaps] = useState(false);
  const [touched, setTouched] = useState(false);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [exists, setExists] = useState(false);
  const first = useRef<HTMLInputElement>(null);
  useEffect(() => first.current?.focus(), []);

  const strength = passwordStrength(password, username);
  const nameOk = /^[a-zA-Z0-9._-]{2,64}$/.test(username.trim());
  const nameError = touched && !nameOk ? 'Letters, digits, dot, dash and underscore; 2 to 64 characters.' : undefined;
  const pwError = touched && password.length < 10 ? 'The password needs at least 10 characters.' : undefined;
  const confirmError = (touched || confirm.length >= password.length) && confirm !== '' && confirm !== password ? 'The two passwords are not the same.' : touched && confirm === '' ? 'Type the password once more.' : undefined;
  const match = confirm !== '' && confirm === password && password.length >= 10;

  const submit = async (e: FormEvent) => {
    e.preventDefault();
    setTouched(true);
    if (!nameOk || password.length < 10 || confirm !== password) return;
    setBusy(true);
    setError(null);
    try {
      onCreated(await api.setup.createOwner({ username: username.trim(), password }, token || undefined));
    } catch (err) {
      if (err instanceof ApiError && err.status === 403) return onTokenRejected();
      setExists(err instanceof ApiError && err.status === 409);
      setError(err instanceof ApiError && err.status === 409 ? 'This server already has an owner. Sign in as the owner; setup carries on from there.' : err instanceof ApiError && err.status === 404 ? 'Setup is already finished on this server. Reload the page to sign in.' : errText(err));
      setBusy(false);
    }
  };

  return (
    <form onSubmit={(e) => void submit(e)} noValidate className="auth-owner">
      <h1 className="auth-pane__title mp-display">Create the owner</h1>
      <p className="auth-pane__lead">The owner can do everything: add users, change settings, create API keys. Pick a password you do not use anywhere else. Next come optional steps (two-factor sign-in, the GPUs, a first API key). Add a recovery email later under Settings → Your account, so a forgotten password can be reset by email; without one it is reset from the server's command line.</p>
      <Field label="User name" htmlFor="auth-newuser" error={nameError} hint="Letters, digits, dot, dash and underscore.">
        <Input id="auth-newuser" data-testid="setup-username" ref={first} value={username} onChange={(e) => setUsername(e.target.value)} prefix={<User size={16} />} autoComplete="username" autoCapitalize="none" spellCheck={false} placeholder="owner" invalid={!!nameError} disabled={busy} />
      </Field>
      <Field label="Password" htmlFor="auth-newpass" error={pwError} hint={caps ? <span className="auth-caps"><TriangleAlert size={13} /> Caps Lock is on</span> : undefined}>
        <Input
          id="auth-newpass" data-testid="setup-password" type={show ? 'text' : 'password'} value={password} onChange={(e) => setPassword(e.target.value)} prefix={<Lock size={16} />} autoComplete="new-password" invalid={!!pwError} disabled={busy}
          suffix={<RevealButton shown={show} onToggle={() => setShow((s) => !s)} />}
          onKeyDown={(e) => setCaps(capsFromEvent(e))} onKeyUp={(e) => setCaps(capsFromEvent(e))} onBlur={() => setCaps(false)}
        />
      </Field>
      <StrengthMeter strength={strength} />
      <Field label="Password again" htmlFor="auth-newpass2" error={confirmError}>
        <Input
          id="auth-newpass2" data-testid="setup-password-confirm" type={show ? 'text' : 'password'} value={confirm} onChange={(e) => setConfirm(e.target.value)} prefix={<Lock size={16} />} autoComplete="new-password" invalid={!!confirmError} disabled={busy}
          suffix={match ? <motion.span className="auth-match" initial={{ scale: 0 }} animate={{ scale: 1 }} transition={{ type: 'spring', stiffness: 520, damping: 20 }}><Check size={15} strokeWidth={3} /></motion.span> : undefined}
        />
      </Field>
      {error && <Callout tone="danger" title="The owner could not be created" action={exists ? <Link className="mp-btn mp-btn--sm" to="/login">Sign in</Link> : undefined}>{error}</Callout>}
      <div className="auth-pane__actions auth-pane__actions--split">
        <Button variant="ghost" size="lg" type="button" onClick={onBack} disabled={busy}>Back</Button>
        <Button variant="primary" size="lg" type="submit" data-testid="setup-create-owner" loading={busy} iconRight={<ArrowRight size={18} />}>Create owner</Button>
      </div>
    </form>
  );
}

/* ---------------- optional step: two-factor ---------------- */

function TotpStep({ username, already, required, skip, onDone }: { username: string; already: boolean; required: boolean; skip: ReactNode; onDone: () => void }) {
  const [open, setOpen] = useState(false);
  // `settings.auth.require_totp` covers the owner: the server answers nothing else until it is on, so no skipping.
  const skipButton = required ? null : skip;
  return (
    <div className="auth-owner" style={{ maxWidth: 680 }}>
      <h1 className="auth-pane__title mp-display">Add a second step to sign-in</h1>
      <p className="auth-pane__lead">With two-factor sign-in, <b>{username}</b> needs the password and a 6-digit code from an authenticator app. A stolen password alone is then not enough. {required ? 'This server requires it for the owner, so it cannot be skipped.' : 'Recommended for the owner, and for any server that is reachable from the internet.'}</p>
      {already ? (
        <>
          <p className="auth-done"><ShieldCheck size={18} aria-hidden /> Two-factor sign-in is already on for this account.</p>
          <div className="auth-pane__actions"><Button variant="primary" size="lg" data-testid="setup-next" iconRight={<ArrowRight size={18} />} onClick={onDone}>Continue</Button></div>
        </>
      ) : open ? (
        <TotpEnrol username={username} onEnabled={onDone} secondary={skipButton} />
      ) : (
        <div className="auth-pane__actions">
          <Button variant="primary" size="lg" data-testid="setup-totp-start" icon={<ShieldCheck size={17} />} onClick={() => setOpen(true)}>Set up two-factor</Button>
          {skipButton}
        </div>
      )}
    </div>
  );
}

/* ---------------- optional step: what the server found ---------------- */

function MachineStep({ skip, onDone }: { skip: ReactNode; onDone: () => void }) {
  const [pool, setPool] = useState<PoolSnapshot | null>(null);
  const [models, setModels] = useState<{ models: LlmModel[]; default_llm: string | null } | null>(null);
  const [error, setError] = useState<string | null>(null);
  useEffect(() => {
    let alive = true;
    Promise.all([api.pool.snapshot(), api.registry.list()]).then(
      ([p, m]) => { if (alive) { setPool(p); setModels(m); } },
      (e: unknown) => { if (alive) setError(errText(e)); },
    );
    return () => { alive = false; };
  }, []);
  const generators = pool?.models?.filter((m) => m.kind !== 'llm' && m.kind !== 'external') ?? [];
  return (
    <div className="auth-owner" style={{ maxWidth: 760 }}>
      <h1 className="auth-pane__title mp-display">What the server found</h1>
      <p className="auth-pane__lead">A look at the GPUs and the models this server knows about. Nothing is changed here; Settings has the controls.</p>
      {error ? <Callout tone="warn" title="This could not be read right now">{error} You can look at it later under Settings.</Callout> : !pool || !models ? (
        <div className="auth-found"><Skeleton height={150} radius={16} /><Skeleton height={150} radius={16} /></div>
      ) : (
        <div className="auth-found" data-testid="setup-machine">
          <div className="auth-found__card">
            <div className="auth-found__head"><IconGpu size={20} /> GPUs <Badge size="sm">{pool.gpus.length}</Badge></div>
            {pool.gpus.length === 0 ? <p className="auth-found__none">No GPU was detected. Language models can still run on the CPU; generators need a GPU.</p> : (
              <ul className="auth-found__list">{pool.gpus.map((g) => <li key={g.index}><span>GPU {g.index} · {g.name}</span><span className="mp-num">{formatMb(g.vram_total_mb)}</span></li>)}</ul>
            )}
          </div>
          <div className="auth-found__card">
            <div className="auth-found__head"><IconLlm size={20} /> Language models <Badge size="sm">{models.models.length}</Badge></div>
            {models.models.length === 0 ? <p className="auth-found__none">None registered yet. Add one under Settings, Language models: a GGUF file for llama-server, or an OpenAI-compatible server that is already running.</p> : (
              <ul className="auth-found__list">{models.models.map((m) => <li key={m.id}><span>{m.label || m.id}{m.id === models.default_llm ? ' (default)' : ''}</span><span>{m.type === 'external' ? 'external' : 'managed'}</span></li>)}</ul>
            )}
          </div>
          <div className="auth-found__card">
            <div className="auth-found__head"><IconGpu size={20} /> Generators <Badge size="sm">{generators.length}</Badge></div>
            {generators.length === 0 ? <p className="auth-found__none">No image, 3D, sound, video or voice worker is installed. The studios stay empty until one is.</p> : (
              <ul className="auth-found__list">{generators.map((m) => <li key={m.id}><span>{m.id}</span><span className="mp-num">{formatMb(m.vram_mb)}</span></li>)}</ul>
            )}
          </div>
        </div>
      )}
      <div className="auth-pane__actions">
        <Button variant="primary" size="lg" data-testid="setup-next" iconRight={<ArrowRight size={18} />} onClick={onDone}>Continue</Button>
        {skip}
      </div>
    </div>
  );
}

/* ---------------- optional step: first key ---------------- */

function KeyStep({ skip, onDone }: { skip: ReactNode; onDone: () => void }) {
  const [name, setName] = useState('My first key');
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [made, setMade] = useState<string | null>(null);
  const { copied, failed: copyFailed, copy } = useCopy();
  const create = async (e: FormEvent) => {
    e.preventDefault();
    if (!name.trim()) return setError('Give the key a name.');
    setBusy(true);
    setError(null);
    try {
      const res = await api.keys.create({ name: name.trim(), scopes: ['llm', 'agents', 'projects'] });
      setMade(res.key);
    } catch (err) {
      setError(errText(err));
    } finally {
      setBusy(false);
    }
  };
  return (
    <form className="auth-owner" style={{ maxWidth: 640 }} onSubmit={(e) => void create(e)} noValidate>
      <h1 className="auth-pane__title mp-display">Make a first API key</h1>
      <p className="auth-pane__lead">Apps talk to this server with a key: the desktop app, your scripts, anything that speaks the OpenAI API. This one may chat and run agents and projects. More keys, with limits of their own, are made on the API keys page.</p>
      {made ? (
        <>
          <div className="auth-key" data-testid="setup-key-value">
            <span className="mp-eyebrow"><IconKey size={14} /> Your key, shown this once</span>
            <code>{made}</code>
            <div>
              <Button size="sm" icon={copied ? <Check size={14} /> : <Copy size={14} />} onClick={() => void copy(made)}>{copied ? 'Copied' : 'Copy the key'}</Button>
              {copyFailed && <span className="auth-copy-failed" role="status">{COPY_FAILED_HINT}</span>}
            </div>
          </div>
          <Callout tone="warn" title="Copy it now">The server keeps only a fingerprint of the key. If you lose it, rotate the key on the API keys page to get a new one.</Callout>
          <div className="auth-pane__actions"><Button variant="primary" size="lg" data-testid="setup-next" iconRight={<ArrowRight size={18} />} onClick={onDone}>I have copied it</Button></div>
        </>
      ) : (
        <>
          <Field label="Name" htmlFor="auth-keyname" error={error ?? undefined} hint="Something that says where the key is used, such as the name of a computer.">
            <Input id="auth-keyname" data-testid="setup-key-name" value={name} maxLength={64} onChange={(e) => { setName(e.target.value); setError(null); }} prefix={<KeyRound size={16} />} disabled={busy} />
          </Field>
          <div className="auth-pane__actions">
            <Button variant="primary" size="lg" type="submit" data-testid="setup-key-create" loading={busy} icon={<KeyRound size={17} />}>Create the key</Button>
            {skip}
          </div>
        </>
      )}
    </form>
  );
}
