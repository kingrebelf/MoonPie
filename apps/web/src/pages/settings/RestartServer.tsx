/**
 * Owner-only "Restart server" (UI-F02): a dialog that lists what a restart interrupts (`GET /api/system/restart`),
 * asks for the password, and then a full-screen "Restarting…" that waits for `/health` and reloads the page.
 * When the server cannot restart itself (the setting is off, or no supervisor would start it again) the dialog says
 * why and shows the command to run on the machine instead.
 */
import { useEffect, useState } from 'react';
import { createPortal } from 'react-dom';
import { Link } from 'react-router';
import { AlertTriangle, Bot, Cpu, KeyRound, ListOrdered, MessageSquare, RotateCcw, ServerCog } from 'lucide-react';
import { Button, Callout, Dialog, Field, Input, LogoLoader, Skeleton } from '@moonpie/ui';
import type { RestartPreview } from '@moonpie/shared';
import { ApiError, api, useQuery } from '../../api';
import { useAuth } from '../../app/auth';
import { RestartCommands } from './shared';

/** The lines of "What a restart interrupts", in words (docs/OPERATIONS.md, "What a restart does to work in progress"). */
export function restartImpact(p: RestartPreview['running']): { key: string; text: string; busy: boolean }[] {
  const plural = (n: number, one: string, many: string) => `${n} ${n === 1 ? one : many}`;
  const models = p.services.filter((s) => s.kind.startsWith('llm') || s.kind.startsWith('worker'));
  const others = p.services.length - models.length;
  return [
    { key: 'jobs', busy: p.jobs.running + p.jobs.queued > 0, text: p.jobs.running + p.jobs.queued === 0 ? 'No generator jobs running or waiting.' : `${plural(p.jobs.running, 'job runs', 'jobs run')} now (each starts again from the beginning once, same seed); ${plural(p.jobs.queued, 'job waits', 'jobs wait')} and will be queued again.` },
    { key: 'llm', busy: p.llm_requests.running + p.llm_requests.waiting > 0, text: p.llm_requests.running + p.llm_requests.waiting === 0 ? 'No language-model requests in flight.' : `${[p.llm_requests.running ? `${plural(p.llm_requests.running, 'chat answer is', 'chat answers are')} cut off` : '', p.llm_requests.waiting ? `${plural(p.llm_requests.waiting, 'request waits', 'requests wait')}` : ''].filter(Boolean).join(', ')}: clients see a closed connection and retry.` },
    { key: 'models', busy: models.length > 0, text: models.length === 0 ? 'No model is loaded.' : `${plural(models.length, 'loaded model or worker stops', 'loaded models and workers stop')} (${models.slice(0, 4).map((s) => s.id).join(', ')}${models.length > 4 ? ', …' : ''}); each loads again when first asked for.` },
    { key: 'agents', busy: p.agent_sessions > 0, text: p.agent_sessions === 0 ? 'No agent session is mid-run.' : p.agent_sessions === 1 ? '1 agent session is mid-run and becomes “interrupted”; it continues from its transcript on the next message.' : `${p.agent_sessions} agent sessions are mid-run and become “interrupted”; they continue from their transcripts on the next message.` },
    ...(others > 0 ? [{ key: 'other', busy: false, text: `${plural(others, 'other service', 'other services')} (the tunnel, helpers) stop and start again with the server.` }] : []),
  ];
}

const IMPACT_ICON = { jobs: ListOrdered, llm: MessageSquare, models: Cpu, agents: Bot, other: ServerCog } as const;

/**
 * Wait for a restart: first for the server to go away (or `downMs`, in case it came back before the first look),
 * then for `/health` to answer again. Resolves true when it is back, false after `timeoutMs`.
 */
export async function waitForRestart(check: () => Promise<boolean>, opts: { intervalMs?: number; downMs?: number; timeoutMs?: number; now?: () => number; sleep?: (ms: number) => Promise<void> } = {}): Promise<boolean> {
  const { intervalMs = 1500, downMs = 8000, timeoutMs = 300_000, now = Date.now, sleep = (ms) => new Promise((r) => setTimeout(r, ms)) } = opts;
  const start = now();
  let wentDown = false;
  while (now() - start < timeoutMs) {
    await sleep(intervalMs);
    const up = await check().catch(() => false);
    if (!up) wentDown = true;
    else if (wentDown || now() - start >= downMs) return true;
  }
  return false;
}

/** The full-screen "Restarting…" while the server is away; reloads the page when it answers again. */
export function Restarting({ startedAt, title = 'Restarting Moon-Pie…' }: { startedAt: number; title?: string }) {
  const [late, setLate] = useState(false);
  useEffect(() => {
    let live = true;
    void waitForRestart(async () => {
      try {
        const h = await api.models.health();
        return !!h;
      } catch {
        return false;
      }
    }).then((back) => {
      if (!live) return;
      if (back) window.location.reload();
      else setLate(true);
    });
    const timer = setTimeout(() => setLate(true), 120_000);
    return () => {
      live = false;
      clearTimeout(timer);
    };
  }, []);
  return createPortal(
    <div className="set-restarting" role="alertdialog" aria-modal="true" aria-label="The server is restarting" data-testid="restarting">
      <div className="set-restarting__box">
        <LogoLoader size={72} />
        <h2>{title}</h2>
        <p className="mp-muted">The server finishes what it can, stops its models and workers, and its supervisor starts it again. This page reloads by itself when it answers.</p>
        <p className="mp-muted mp-num">Started {new Date(startedAt * 1000).toLocaleTimeString()}.</p>
        {late && (
          <Callout tone="warn" icon={<AlertTriangle size={17} aria-hidden />} title="It is taking longer than usual">
            A large model may still be loading. If nothing answers, check the server on the machine.
            <RestartCommands />
          </Callout>
        )}
      </div>
    </div>,
    document.body,
  );
}

export function RestartDialog({ open, onClose }: { open: boolean; onClose: () => void }) {
  const { user } = useAuth();
  const q = useQuery('system-restart', (signal) => api.system.restartPreview({ signal }), { enabled: open, refreshMs: open ? 5000 : undefined });
  const [password, setPassword] = useState('');
  const [totp, setTotp] = useState('');
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [restarting, setRestarting] = useState<number | null>(null);
  useEffect(() => {
    if (!open) {
      setPassword('');
      setTotp('');
      setError(null);
    }
  }, [open]);
  const p = q.data;
  const needsTotp = !!user?.totp_enabled;
  const go = async () => {
    setBusy(true);
    setError(null);
    try {
      const r = await api.system.restart({ current_password: password, ...(totp ? { totp } : {}) });
      setRestarting(r.started_at);
    } catch (e) {
      setError(e instanceof ApiError ? e.message : 'The server did not answer.');
    } finally {
      setBusy(false);
    }
  };
  if (restarting !== null) return <Restarting startedAt={restarting} />;
  return (
    <Dialog
      open={open} onClose={onClose} width={560}
      title="Restart the server?"
      description="Everything stops for the time it takes: usually 15 to 30 seconds, plus loading the models again when they are first used."
      footer={(
        <>
          <Button variant="ghost" onClick={onClose}>Cancel</Button>
          <Button variant="danger" icon={<RotateCcw size={15} />} loading={busy} disabled={!p?.allowed || !password || (needsTotp && !totp)} onClick={() => void go()} data-testid="restart-confirm">Restart now</Button>
        </>
      )}
    >
      {!p ? (
        q.error ? <Callout tone="danger" title="Could not ask the server">{q.error.message}</Callout> : <Skeleton height={160} radius={14} />
      ) : (
        <div className="mp-col" style={{ gap: 14 }}>
          <div>
            <span className="mp-eyebrow">What a restart interrupts now</span>
            <ul className="set-restart-impact" data-testid="restart-impact">
              {restartImpact(p.running).map((line) => {
                const Icon = IMPACT_ICON[line.key as keyof typeof IMPACT_ICON] ?? ServerCog;
                return <li key={line.key} data-busy={line.busy || undefined}><Icon size={15} aria-hidden /> <span>{line.text}</span></li>;
              })}
            </ul>
            {(p.pending.sections.length > 0 || p.pending.restore) && (
              <p className="set-note"><RotateCcw size={13} aria-hidden /> It applies {[p.pending.sections.length ? `the saved changes to ${p.pending.sections.join(', ')}` : '', p.pending.restore ? 'the staged restore' : ''].filter(Boolean).join(' and ')}.</p>
            )}
          </div>
          {p.allowed ? (
            <>
              <p className="set-note" data-testid="restart-supervisor">{p.supervisor.detail}</p>
              <Field label="Your password" hint="Asked again for this: it takes the whole server down for everyone.">
                <Input type="password" autoComplete="current-password" value={password} onChange={(e) => setPassword(e.target.value)} prefix={<KeyRound size={14} aria-hidden />} data-testid="restart-password" onKeyDown={(e) => { if (e.key === 'Enter' && password && (!needsTotp || totp)) void go(); }} />
              </Field>
              {needsTotp && (
                <Field label="Authenticator code">
                  <Input inputMode="numeric" autoComplete="one-time-code" maxLength={8} value={totp} onChange={(e) => setTotp(e.target.value.trim())} />
                </Field>
              )}
              {error && <Callout tone="danger" title="Not restarted">{error}</Callout>}
            </>
          ) : (
            <Callout tone="info" icon={<ServerCog size={17} aria-hidden />} title="Restart it on the machine" data-testid="restart-blocked">
              <span>{p.blocked}</span>
              {!p.setting_on && <span> Turn it on under <Link className="set-link" to="/settings/services?setting=settings.server.allow_ui_restart" onClick={onClose}>Services → Restart from the web UI</Link>.</span>}
              <RestartCommands />
            </Callout>
          )}
        </div>
      )}
    </Dialog>
  );
}

/** "Restart now…": for a signed-in owner only; opens the dialog above. */
export function RestartServerButton({ size = 'sm', label = 'Restart now…' }: { size?: 'sm' | 'md'; label?: string }) {
  const { role } = useAuth();
  const [open, setOpen] = useState(false);
  if (role !== 'owner') return null;
  return (
    <>
      <Button size={size} icon={<RotateCcw size={14} />} onClick={() => setOpen(true)} data-testid="restart-open">{label}</Button>
      <RestartDialog open={open} onClose={() => setOpen(false)} />
    </>
  );
}
