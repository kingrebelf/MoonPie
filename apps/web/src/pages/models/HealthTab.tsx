/**
 * Health: is each model worker installed, and does its self-check pass? The self-check runs on the server as a
 * short CPU-only process (no GPU is visible to it and no model is loaded), so it is safe to run while the server is
 * busy. Optional extras (CosyVoice, IndexTTS-2, Stable Audio 3, LeVo, Seed-VC) list what they still need.
 */
import { useEffect, useState, type ReactNode } from 'react';
import {
  AlertTriangle, CheckCircle2, ChevronDown, CircleDashed, Clock, Cpu, FileCode2, HardDrive, HeartPulse, Loader2, PackageX, Play, Puzzle, RefreshCw,
  ShieldCheck, Sparkles, Stethoscope, Terminal, XCircle,
} from 'lucide-react';
import { Badge, Button, Callout, Card, Decor, EmptyScene, EmptyState, Meter, SectionHeader, Skeleton, StatTile, Tooltip, formatBytes, formatRelativeTime, useToast, type ToneValue } from '@moonpie/ui';
import { api, useQuery, type InstallHealthWorker } from '../../api';
import { STATUS_LABEL, STATUS_TONE, badgeKind, groupWorkers, healthStatus, orderedChecks, summarise, type HealthStatus } from './health-logic';
import './health.css';
import { GeneratorAvatar } from './parts';
import { SettingsLink } from '../../components/SettingsLink';

const STATUS_ICON: Record<HealthStatus, ReactNode> = {
  running: <Loader2 size={13} className="mh-spin" aria-hidden />,
  pass: <CheckCircle2 size={13} aria-hidden />,
  fail: <XCircle size={13} aria-hidden />,
  timeout: <Clock size={13} aria-hidden />,
  error: <AlertTriangle size={13} aria-hidden />,
  missing: <PackageX size={13} aria-hidden />,
  unchecked: <CircleDashed size={13} aria-hidden />,
};

export function HealthTab() {
  const toast = useToast();
  const [polling, setPolling] = useState(false);
  const health = useQuery('install-health', (signal) => api.installHealth.list({ signal }), polling ? { refreshMs: 1500 } : {});
  const running = (health.data?.workers ?? []).some((w) => w.running);
  // Poll while a check runs (started here or by someone else); stop once the server says none is running.
  useEffect(() => setPolling(running), [running]);
  const summary = summarise(health.data);
  const groups = groupWorkers(health.data?.workers ?? []);

  const checkAll = async () => {
    try {
      await api.installHealth.checkAll();
      void health.refetch();
    } catch (e) {
      toast.error('Could not start the checks', e instanceof Error ? e.message : String(e));
    }
  };
  const checkOne = async (id: string) => {
    const pending = api.installHealth.check(id);
    // The server marks the worker as running at once: show it.
    setTimeout(() => void health.refetch(), 150);
    try {
      const w = await pending;
      if (w.last?.outcome === 'pass') toast.ok(`${w.title}`, 'Self-check passed');
      else toast.error(`${w.title}`, `Self-check: ${STATUS_LABEL[healthStatus(w)].toLowerCase()}`);
    } catch (e) {
      toast.error('Self-check did not run', e instanceof Error ? e.message : String(e));
    }
    void health.refetch();
  };

  return (
    <div className="set-stack mh" data-testid="install-health">
      <Card pad className="mh-hero mp-decor-host">
        <Decor variant="sparkles" tone="mint" placement="top-right" size={140} opacity={0.5} />
        <div className="mh-hero__art" aria-hidden>
          <HeartPulse size={34} />
        </div>
        <div className="mh-hero__text">
          <h3 className="set-card__title">Model install health</h3>
          <p className="set-card__desc">
            Checks that each model worker has its Python environment, its libraries and its weight files. A check runs on the CPU only: it never loads a
            model and never uses a GPU, so it is safe while people are generating.
          </p>
          <div className="mh-hero__actions">
            <Tooltip content="Run the self-check of every installed worker, two at a time. Each one takes a few seconds to a couple of minutes.">
              <Button variant="primary" size="sm" icon={<Stethoscope size={15} />} loading={running} onClick={() => void checkAll()} data-testid="health-check-all">
                Check everything
              </Button>
            </Tooltip>
            <Button size="sm" variant="ghost" icon={<RefreshCw size={14} />} onClick={() => void health.refetch()}>Refresh</Button>
          </div>
        </div>
        {health.data && summary.total > 0 && (
          <div className="mh-stats" data-testid="health-summary">
            <StatTile icon={HardDrive} tone="ice" label="Installed" value={`${summary.installed}/${summary.total}`} sub="models in use" />
            <StatTile icon={ShieldCheck} tone="ok" label="Passed" value={summary.passed} sub="self-check passed" />
            <StatTile icon={XCircle} tone={summary.failed ? 'danger' : 'neutral'} label="Problems" value={summary.failed} sub={summary.failed ? 'need a look' : 'nothing failed'} />
            <StatTile icon={CircleDashed} tone={summary.unchecked ? 'gold' : 'neutral'} label="Not checked" value={summary.unchecked} sub={summary.unchecked ? 'waiting for a check' : 'all checked'} />
            <Meter value={summary.total ? summary.passed / summary.total : 0} label={`${summary.passed} of ${summary.total} passed`} className="mh-stats__meter" />
          </div>
        )}
      </Card>

      {health.error && <Callout tone="danger" title="Could not read the install state">{health.error.message}</Callout>}
      {!health.data && !health.error && <Skeleton height={160} radius={14} />}

      {health.data && (
        <>
          <Section icon={Cpu} tone="mint" title="Models in use" hint="Workers enabled in this server's pool. A problem here means that kind of job will fail.">
            {groups.inUse.length === 0
              ? <EmptyState compact illustration={<EmptyScene name="setup" />} artWidth={200} title="No generator workers are enabled" description={<>Enable them under <SettingsLink section="pool" />, then check them here.</>} />
              : <div className="mh-grid">{groups.inUse.map((w) => <WorkerCard key={w.id} worker={w} onCheck={checkOne} />)}</div>}
          </Section>

          {groups.optional.length > 0 && (
            <Section icon={Sparkles} tone="gold" title="Optional extras" hint="Moon-Pie works without these. Each adds something; the card says what is still needed to set it up.">
              <div className="mh-grid">{groups.optional.map((w) => <WorkerCard key={w.id} worker={w} onCheck={checkOne} />)}</div>
            </Section>
          )}

          {groups.other.length > 0 && (
            <details className="mh-more">
              <summary><Puzzle size={15} aria-hidden /> Other workers in this checkout ({groups.other.length}) <ChevronDown size={14} aria-hidden className="mh-more__chev" /></summary>
              <div className="mh-grid">{groups.other.map((w) => <WorkerCard key={w.id} worker={w} onCheck={checkOne} />)}</div>
            </details>
          )}
          <p className="set-note mh-foot"><Terminal size={13} aria-hidden /> The same checks from a shell: <code>moonpie-server doctor --workers</code>. A check stops after {health.data.timeout_s} s.</p>
        </>
      )}
    </div>
  );
}

function Section({ icon, tone, title, hint, children }: { icon: typeof Cpu; tone: ToneValue; title: string; hint: string; children: ReactNode }) {
  return (
    <section className="mh-section">
      <SectionHeader as="h3" size="md" icon={icon} tone={tone} title={title} subtitle={hint} />
      {children}
    </section>
  );
}

export function WorkerCard({ worker: w, onCheck }: { worker: InstallHealthWorker; onCheck: (id: string) => Promise<void> }) {
  const status = healthStatus(w);
  const [open, setOpen] = useState(false);
  const checks = orderedChecks(w);
  const failedChecks = checks.filter((c) => !c.ok && c.required).length;
  const canRun = w.install.python_found && w.install.entry_found;
  const weightsOk = w.install.required_paths - w.install.required_paths_missing;
  return (
    <Card pad className={`mh-card mh-card--${status}`} data-testid={`health-${w.id}`}>
      <div className="mh-card__head">
        <GeneratorAvatar kind={badgeKind(w.kind)} id={w.id} name={w.title} size={34} />
        <div className="mh-card__name">
          <strong className="mp-truncate" title={w.title}>{w.title}</strong>
          <span className="mp-dim mh-card__id">{w.id}</span>
        </div>
        <Badge tone={STATUS_TONE[status]} icon={STATUS_ICON[status]} data-testid={`health-status-${w.id}`}>{STATUS_LABEL[status]}</Badge>
      </div>

      {w.adds && <p className="mh-card__adds"><Sparkles size={13} aria-hidden /> {w.adds}</p>}

      <ul className="mh-chips" aria-label="What is installed">
        <Chip ok={w.install.python_found} icon={<Terminal size={12} />} label="Python" hint={w.install.python} />
        <Chip ok={w.install.entry_found} icon={<FileCode2 size={12} />} label="Worker script" />
        <Chip
          ok={w.install.required_paths_missing === 0} icon={<HardDrive size={12} />}
          label={w.install.required_paths ? `Weights ${weightsOk}/${w.install.required_paths}` : 'Weights'}
          hint={w.install.download_bytes ? `About ${formatBytes(w.install.download_bytes)} to download in full` : undefined}
        />
      </ul>

      {w.install.missing.length > 0 && (
        <div className="mh-missing">
          <span className="mh-missing__title"><PackageX size={13} aria-hidden /> {w.install.installed ? 'Optional pieces missing' : 'Still needed'}</span>
          <ul>{w.install.missing.map((m) => <li key={m}>{m}</li>)}</ul>
          {!w.install.installed && <span className="mp-dim mh-missing__hint">Setup steps: <code>workers/{w.id.replace(/-post$/, '')}/README.md</code></span>}
        </div>
      )}

      {w.last && (
        <div className="mh-last">
          <button type="button" className="mh-last__toggle" aria-expanded={open} onClick={() => setOpen((v) => !v)}>
            <ChevronDown size={14} aria-hidden className={open ? 'mh-rot' : undefined} />
            {w.last.checks.length ? `${w.last.checks.length} checks${failedChecks ? `, ${failedChecks} failed` : ''}` : 'Details'}
            <span className="mp-dim"> · {formatRelativeTime(w.last.started_at * 1000)} · {(w.last.duration_ms / 1000).toFixed(1)} s</span>
          </button>
          {w.last.error && <p className="mh-last__error"><AlertTriangle size={13} aria-hidden /> {w.last.error}</p>}
          {open && (
            <>
              <ul className="mh-checks">
                {checks.map((c, i) => (
                  <li key={`${c.name}-${i}`} className={c.ok ? 'is-ok' : c.required ? 'is-bad' : 'is-soft'}>
                    {c.ok ? <CheckCircle2 size={13} aria-label="passed" /> : c.required ? <XCircle size={13} aria-label="failed" /> : <AlertTriangle size={13} aria-label="failed, not required" />}
                    <span className="mh-checks__name">{c.name}</span>
                    <span className="mh-checks__detail mp-dim">{c.detail}</span>
                  </li>
                ))}
              </ul>
              {w.last.stderr_tail && <pre className="mh-stderr" aria-label="Worker output">{w.last.stderr_tail}</pre>}
            </>
          )}
        </div>
      )}

      <div className="mh-card__foot">
        {w.problem && <span className="mp-dim">{w.problem}</span>}
        <Tooltip content={canRun ? 'Run this worker\'s self-check now (CPU only, no model is loaded)' : 'Install the worker\'s Python environment first'}>
          <Button size="sm" variant={status === 'unchecked' ? 'primary' : 'default'} icon={<Play size={13} />} loading={w.running} disabled={!canRun || w.running} onClick={() => void onCheck(w.id)} data-testid={`health-run-${w.id}`}>
            {w.last ? 'Check again' : 'Run check'}
          </Button>
        </Tooltip>
      </div>
    </Card>
  );
}

function Chip({ ok, icon, label, hint }: { ok: boolean; icon: ReactNode; label: string; hint?: string }) {
  return (
    <li className={`mh-chip ${ok ? 'mh-chip--ok' : 'mh-chip--bad'}`} title={hint}>
      {icon}
      {label}
      {ok ? <CheckCircle2 size={12} aria-label="present" /> : <XCircle size={12} aria-label="missing" />}
    </li>
  );
}
