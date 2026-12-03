import { useCallback, useEffect, useMemo, useState, type FormEvent } from 'react';
import { MotionConfig } from 'motion/react';
import { BookOpen, KeyRound, LogOut, Moon, Sun } from 'lucide-react';
import { Button, Checkbox, EmptyState, Field, IconButton, Input, KindBadge, Logo, LogoLoader, NightSky, OfflineSatellite, ToastProvider, Tooltip, useTheme } from '@moonpie/ui';
import { ApiError, STUDIO_JOB_KINDS, api, configureTransport, endAllIncognitoSessions, onUnauthorized } from '../api';
import type { Scope, StudioInfo } from '../api';
import { StudioView } from '../pages/studio/StudioView';
import { ModelLoadingPill } from '../components/ModelLoading';
import type { StudioHost } from '../pages/studio/StudioView';
import type { StudioTabId } from '../pages/studio/kinds';
import './studio-app.css';

const PREFIX = '/api/studio';
const STORE = 'moonpie.studio.key';

const BLURB: Record<StudioInfo['kind'], string> = {
  images: 'Text to image and background removal.',
  '3d': 'A picture in, a 3D model out.',
  sound: 'Sound effects from a line of text.',
  video: 'Short clips from text and pictures.',
};

/**
 * The key lives in this tab (sessionStorage) unless the person ticked "Remember on this device" (localStorage): a key
 * in localStorage stays readable by any script on this origin long after the tab is closed (SEC-34).
 */
function readKey(): string | null {
  try {
    return sessionStorage.getItem(STORE) ?? localStorage.getItem(STORE);
  } catch {
    return null;
  }
}
function writeKey(key: string | null, remember = false): void {
  try {
    if (key) {
      sessionStorage.setItem(STORE, key);
      if (remember) localStorage.setItem(STORE, key);
      else localStorage.removeItem(STORE);
    } else {
      sessionStorage.removeItem(STORE);
      localStorage.removeItem(STORE);
    }
  } catch {
    /* private mode: the key lives for this page only */
  }
}

/** Why a key was not accepted, in the words of what to do about it. */
function keyProblem(e: unknown, scope: string): string {
  if (e instanceof ApiError) {
    if (e.status === 401) return 'That key is not known to this server. Check that you pasted all of it, and that it was not revoked.';
    if (e.status === 403) return `That key is valid but lacks the "${scope}" scope, which this studio needs. Ask for a key that has it.`;
    if (e.status === 429) return `That key is over its rate limit${e.retryAfter ? `; try again in ${Math.ceil(e.retryAfter)} s` : ''}.`;
    if (e.status === 0) return 'The server could not be reached. Check your connection and try again.';
    return e.message;
  }
  return e instanceof Error ? e.message : String(e);
}

/**
 * Is the key known, and does it hold this studio's scope? One request tells: every route of a studio listener
 * (`/api/studio/v1/*`) needs that studio's scope, so the job list answers 401 for an unknown key and 403 for a key
 * of another service.
 */
async function checkKey(kind: StudioInfo['kind']): Promise<void> {
  await api.jobs.list({ kind: STUDIO_JOB_KINDS[kind].join(','), limit: 1 });
}

function useJobParam(): [string | null, (id: string | null) => void] {
  const read = (): string | null => new URLSearchParams(location.search).get('job');
  const [job, setJobState] = useState<string | null>(read);
  useEffect(() => {
    const onPop = () => setJobState(read());
    window.addEventListener('popstate', onPop);
    return () => window.removeEventListener('popstate', onPop);
  }, []);
  const setJob = useCallback((id: string | null) => {
    const url = new URL(location.href);
    if (id) url.searchParams.set('job', id);
    else url.searchParams.delete('job');
    if (id) history.pushState(null, '', url);
    else history.replaceState(null, '', url);
    setJobState(id);
  }, []);
  return [job, setJob];
}

function ThemeButton() {
  const { theme, toggle } = useTheme();
  return (
    <Tooltip content={theme === 'dark' ? 'Light theme' : 'Dark theme'}>
      <IconButton label={theme === 'dark' ? 'Switch to the light theme' : 'Switch to the dark theme'} variant="ghost" onClick={toggle}>
        {theme === 'dark' ? <Sun size={17} /> : <Moon size={17} />}
      </IconButton>
    </Tooltip>
  );
}

function KeyGate({ info, initialError, onKey }: { info: StudioInfo; initialError: string | null; onKey: (key: string, remember: boolean) => void }) {
  const [value, setValue] = useState('');
  const [remember, setRemember] = useState(false);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(initialError);
  const submit = async (e: FormEvent) => {
    e.preventDefault();
    const key = value.trim();
    if (!key) { setError('Paste your API key.'); return; }
    if (!key.startsWith('mp_')) { setError('That does not look like a Moon-Pie key. Keys start with mp_.'); return; }
    setBusy(true);
    setError(null);
    configureTransport({ prefix: PREFIX, apiKey: key });
    try {
      await checkKey(info.kind);
      onKey(key, remember);
    } catch (err) {
      configureTransport({ apiKey: null });
      setError(keyProblem(err, info.kind));
    } finally {
      setBusy(false);
    }
  };
  const kind = info.kind === 'images' ? 'image' : info.kind;
  return (
    <main className="sa-gate" data-testid="studio-gate">
      <NightSky />
      <form className="sa-gate__card" onSubmit={(e) => void submit(e)} noValidate>
        <div className="sa-gate__mark">
          <Logo size={44} />
          <KindBadge kind={kind} size={34} title="" />
        </div>
        <h1>{info.title}</h1>
        <p className="sa-gate__blurb">{BLURB[info.kind]} This studio works with an API key that has the “{info.kind}” scope. You see the jobs made with your key, and only those.</p>
        <Field label="API key" error={error ?? undefined} hint="Kept in this tab until you close it or choose Forget key.">
          <Input data-testid="studio-key-input" type="password" autoFocus autoComplete="off" spellCheck={false} placeholder="mp_…" value={value} invalid={!!error} prefix={<KeyRound size={15} aria-hidden />} onChange={(e) => setValue(e.target.value)} />
        </Field>
        <Checkbox checked={remember} onChange={setRemember} label="Remember on this device (only on a computer you alone use)" />
        <Button type="submit" data-testid="studio-key-submit" variant="gold" size="lg" block loading={busy}>Open the studio</Button>
        <p className="sa-gate__foot">
          No key? The owner of this server makes one under API keys. <a href="/docs">API reference</a>
        </p>
      </form>
    </main>
  );
}

function Shell({ info, onForget }: { info: StudioInfo; onForget: () => void }) {
  const [job, setJob] = useJobParam();
  const tabId: StudioTabId = info.kind;
  const host = useMemo<StudioHost>(() => ({
    tabs: [tabId],
    // The key gate already proved the scope of this studio; nothing else is mounted here.
    has: (scope: Scope) => scope === info.kind,
    who: 'this API key',
    goTab: () => undefined,
    job,
    setJob,
    apiPrefix: PREFIX,
    avatarPage: false,
  }), [tabId, info.kind, job, setJob]);
  return (
    <StudioView
      tabId={tabId}
      host={host}
      chrome={({ tab, children, incognito }) => (
        <div className={`sa${incognito ? ' sa--incognito' : ''}`}>
          <header className="sa-head" data-testid="studio-header">
            <a className="sa-head__brand" href="/" aria-label="Moon-Pie">
              <Logo size={30} />
            </a>
            <KindBadge kind={tab.kind} size={30} title="" />
            <div className="sa-head__titles">
              <h1>{info.title}</h1>
              <p>{tab.blurb}</p>
            </div>
            {incognito}
            <span className="sa-head__grow" />
            <a className="mp-btn mp-btn--ghost mp-btn--sm sa-head__docs" href="/docs"><BookOpen size={15} aria-hidden /> <span>API docs</span></a>
            <ThemeButton />
            <Tooltip content="Forget the key in this browser">
              <Button data-testid="studio-forget" size="sm" variant="outline" icon={<LogOut size={14} />} onClick={onForget}><span className="sa-head__forget">Forget key</span></Button>
            </Tooltip>
          </header>
          <main className="sa-main">{children}</main>
          <footer className="sa-foot">Moon-Pie {info.version} · results belong to your key · <a href="/docs">API reference</a></footer>
        </div>
      )}
    />
  );
}

type Phase = { step: 'loading' } | { step: 'down'; message: string } | { step: 'gate'; info: StudioInfo; error: string | null } | { step: 'ready'; info: StudioInfo };

export function StudioApp() {
  const [phase, setPhase] = useState<Phase>({ step: 'loading' });

  const boot = useCallback(async () => {
    setPhase({ step: 'loading' });
    configureTransport({ prefix: PREFIX });
    let info: StudioInfo;
    try {
      info = await api.studio.info();
    } catch (e) {
      setPhase({ step: 'down', message: e instanceof ApiError && e.status === 404 ? 'This address does not serve a studio.' : e instanceof Error ? e.message : String(e) });
      return;
    }
    document.title = `${info.title} · Moon-Pie`;
    const stored = readKey();
    if (!stored) {
      setPhase({ step: 'gate', info, error: null });
      return;
    }
    configureTransport({ apiKey: stored });
    try {
      await checkKey(info.kind);
      setPhase({ step: 'ready', info });
    } catch (e) {
      configureTransport({ apiKey: null });
      // A stored key that the server no longer takes is forgotten; anything else (offline) keeps it for the retry.
      if (e instanceof ApiError && (e.status === 401 || e.status === 403)) {
        writeKey(null);
        setPhase({ step: 'gate', info, error: keyProblem(e, info.kind) });
      } else setPhase({ step: 'down', message: keyProblem(e, info.kind) });
    }
  }, []);

  useEffect(() => { void boot(); }, [boot]);

  // A key revoked while the studio is open: back to the gate with the reason.
  useEffect(() => onUnauthorized(() => {
    setPhase((p) => {
      if (p.step !== 'ready') return p;
      writeKey(null);
      configureTransport({ apiKey: null });
      return { step: 'gate', info: p.info, error: 'The server no longer accepts that key. Paste a current one.' };
    });
  }), []);

  const forget = useCallback(() => {
    // Incognito results of this key go with it (the end request still needs the key).
    endAllIncognitoSessions();
    writeKey(null);
    configureTransport({ apiKey: null });
    setPhase((p) => (p.step === 'ready' ? { step: 'gate', info: p.info, error: null } : p));
  }, []);

  let body;
  if (phase.step === 'loading') body = <div className="sa-center"><NightSky /><LogoLoader size={88} label="Opening the studio…" /></div>;
  else if (phase.step === 'down') {
    body = (
      <div className="sa-center">
        <NightSky />
        <EmptyState illustration={<OfflineSatellite />} artWidth={260} title="The studio did not answer" description={phase.message} action={<Button onClick={() => void boot()}>Try again</Button>} />
      </div>
    );
  } else if (phase.step === 'gate') {
    const info = phase.info;
    body = <KeyGate key={phase.error ?? 'gate'} info={info} initialError={phase.error} onKey={(key, remember) => { writeKey(key, remember); setPhase({ step: 'ready', info }); }} />;
  } else body = <Shell info={phase.info} onForget={forget} />;

  return (
    <MotionConfig reducedMotion="user">
      <ToastProvider>
        {body}
        <ModelLoadingPill />
      </ToastProvider>
    </MotionConfig>
  );
}
