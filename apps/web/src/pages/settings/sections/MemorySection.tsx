/**
 * Settings → Memory: keep model weights in RAM so a model swap reads memory instead of the disk (`/api/preload/*`,
 * config section `preload`). The live part (RAM bar, per-model table, plan) reads `GET /api/preload` (`monitor:read`);
 * every control writes and needs `admin`. The tunables are config fields, saved with the settings bar.
 */
import { useEffect, useState, type ReactNode } from 'react';
import clsx from 'clsx';
import { ArrowRight, Ban, Flame, Gauge, HardDrive, ListChecks, MemoryStick, Pin, Play, SlidersHorizontal, Sparkles, X } from 'lucide-react';
import { Badge, Button, Callout, Dialog, EmptyState, ErrorCrumbs, KindBadge, Select, Skeleton, StatusPill, formatRelativeTime, useToast } from '@moonpie/ui';
import { ApiError, api, invalidateQueries } from '../../../api';
import type { PreloadModeSetting, PreloadModelStatus, PreloadPlan, PreloadStatus } from '../../../api';
import { useAuth } from '../../../app/auth';
import { applyPlan, cancelAll, cancelModel, changeMode, runNow } from '../../../components/preload/actions';
import {
  MODE_WORDS, PIN_UNSUPPORTED, STATE_WORDS, bytesToMb, diskText, gb, isBusy, modeOptions, planChanges, progressPct, progressText, ramAfterPlan, secondsText, sortPlan,
} from '../../../components/preload/logic';
import { CachedBar, RamBar } from '../../../components/preload/RamBar';
import { usePreloadStatus } from '../../../components/preload/usePreload';
import { useSettingsDraft } from '../draft';
import { SchemaFields, useRestKeys } from '../SchemaForm';
import { schemaAt } from '../schema';
import { ReadOnlyNote, SetCard, useAdminOnly } from '../shared';
import './memory.css';

const said = (e: unknown, fallback: string): string => (e instanceof ApiError && e.isNetwork ? 'The server did not answer.' : e instanceof Error && e.message ? e.message.replace(/^./, (c) => c.toUpperCase()) : fallback);
const KINDS = ['llm', 'image', '3d', 'sound', 'video', 'avatar', 'voice'] as const;
type BadgeKind = (typeof KINDS)[number];
const badgeKind = (kind: string): BadgeKind => (kind === 'cutout' ? 'image' : (KINDS as readonly string[]).includes(kind) ? (kind as BadgeKind) : 'llm');

/* ---------------- the three modes ---------------- */

export function ModesExplainer() {
  const tiles: { id: string; icon: ReactNode; title: string; text: string }[] = [
    { id: 'off', icon: <Ban size={16} />, title: 'Off', text: 'Loaded from the disk when it is needed. Costs nothing; a cold load from an HDD can take minutes.' },
    { id: 'warm', icon: <Flame size={16} />, title: 'Keep warm (page cache)', text: 'Its files are read once into the Linux page cache and re-read when evicted. Reserves no memory: the kernel takes it back whenever a process needs it.' },
    { id: 'pin', icon: <Pin size={16} />, title: 'Pin in RAM', text: 'A copy on tmpfs that the model loads from: guaranteed in RAM and counted in the RAM budget. Released lowest priority first when the GPU pool needs the RAM. llama-server models only.' },
  ];
  return (
    <ul className="mem-modes" data-testid="memory-modes">
      {tiles.map((t) => (
        <li key={t.id} className={clsx('mem-mode', `mem-mode--${t.id}`)}>
          <span className="mem-mode__icon" aria-hidden>{t.icon}</span>
          <div><strong>{t.title}</strong><p>{t.text}</p></div>
        </li>
      ))}
    </ul>
  );
}

/* ---------------- per-model table ---------------- */

export interface MemoryActions {
  onMode: (id: string, mode: PreloadModeSetting) => void;
  onRun: (id: string) => void;
  onCancel: (id: string) => void;
}

function StateCell({ m }: { m: PreloadModelStatus }) {
  const busy = isBusy(m.state);
  const pct = progressPct(m);
  const status = m.state === 'error' ? 'failed' : m.state === 'paused' ? 'paused' : busy ? 'loading' : m.state === 'done' ? 'ready' : 'idle';
  return (
    <div className="mem-state">
      <StatusPill size="sm" status={status} label={`${STATE_WORDS[m.state]}${busy && pct != null ? ` ${Math.round(pct)}%` : ''}`} />
      {busy && m.progress && (
        <>
          <span className="mem-progress" aria-hidden><span style={{ width: `${pct ?? 0}%` }} /></span>
          <span className="mem-sub mp-num" data-testid={`memory-progress-${m.id}`}>{progressText(m)}</span>
        </>
      )}
      {m.loading && <span className="mem-sub">A replica is loading now</span>}
      {m.last_error && <span className="mem-err" title={m.last_error}>{m.last_error}</span>}
    </div>
  );
}

export function ModelsTable({ status, adminOnly, busy, actions }: { status: PreloadStatus; adminOnly: string | false; busy: string | null; actions: MemoryActions }) {
  const models = [...status.models].sort((a, b) => a.rank - b.rank);
  if (models.length === 0) return <p className="set-note">No model to preload: add a language model or a generator first.</p>;
  return (
    <div className="mem-tablewrap">
      <table className="mem-table" data-testid="memory-table">
        <thead>
          <tr>
            <th>Model and disk</th><th>Mode</th><th>In RAM</th><th>State</th><th>Load time</th><th><span className="mp-sr-only">Actions</span></th>
          </tr>
        </thead>
        <tbody>
          {models.map((m) => {
            const working = isBusy(m.state);
            return (
              <tr key={m.id} data-testid={`memory-row-${m.id}`} data-state={m.state}>
                <td data-label="Model">
                  <span className="mem-model">
                    <KindBadge kind={badgeKind(m.kind)} size={26} title="" />
                    <span className="mem-model__text">
                      <strong className="mp-truncate">{m.label}</strong>
                      <span className="mp-muted mp-truncate">{m.kind} · <code>{m.id}</code></span>
                      <span className="mem-disk mp-truncate" title={m.files.map((f) => f.path).join('\n')}><HardDrive size={12} aria-hidden /> <b className="mp-num">{gb(bytesToMb(m.size_bytes))}</b> · {diskText(m.disk)}</span>
                    </span>
                  </span>
                </td>
                <td data-label="Mode"><div>
                  <span title={!m.pin_supported ? PIN_UNSUPPORTED : adminOnly || undefined}>
                    <Select<PreloadModeSetting>
                      size="sm" aria-label={`Preload mode of ${m.label}`} data-testid={`memory-mode-${m.id}`} value={m.setting} disabled={!!adminOnly || busy === `mode:${m.id}`}
                      options={modeOptions(m, status.default_mode)} onChange={(v) => actions.onMode(m.id, v)}
                    />
                  </span>
                  {m.setting === 'default' && <span className="mem-sub">now {MODE_WORDS[m.mode].label.toLowerCase()}</span>}
                </div></td>
                <td data-label="In RAM"><div>
                  <CachedBar pct={m.cached_pct} pinned={m.pinned} />
                  {m.pinned ? <Badge size="sm" tone="gold" icon={<Pin size={10} />}>Pinned {gb(bytesToMb(m.pinned_bytes))}</Badge> : <span className="mem-sub">not pinned</span>}
                </div></td>
                <td data-label="State"><div>
                  <StateCell m={m} />
                  <span className="mem-sub mp-num">warmed {m.last_warmed_at ? formatRelativeTime(m.last_warmed_at * 1000) : 'never'}</span>
                </div></td>
                <td data-label="Load time">
                  <span className="mem-load mp-num" title="Estimated load time from the disk, and with the files in RAM">
                    <span>{secondsText(m.est_load_s.cold)} <small>cold</small></span>
                    <span className="mem-load__warm">{secondsText(m.est_load_s.warm)} <small>warm</small></span>
                  </span>
                </td>
                <td data-label="" className="mem-actions">
                  {working ? (
                    <Button size="sm" icon={<X size={13} />} data-testid={`memory-cancel-${m.id}`} disabled={!!adminOnly} title={adminOnly || 'Stop preloading this model'} loading={busy === `cancel:${m.id}`} onClick={() => actions.onCancel(m.id)}>Cancel</Button>
                  ) : (
                    <Button size="sm" icon={<Play size={13} />} data-testid={`memory-run-${m.id}`} disabled={!!adminOnly} title={adminOnly || (m.mode === 'pin' ? 'Copy it into RAM now' : 'Read its files into the page cache now')} loading={busy === `run:${m.id}`} onClick={() => actions.onRun(m.id)}>Preload</Button>
                  )}
                </td>
              </tr>
            );
          })}
        </tbody>
      </table>
    </div>
  );
}

/* ---------------- the live view ---------------- */

export interface MemoryViewProps extends MemoryActions {
  status: PreloadStatus;
  adminOnly: string | false;
  busy: string | null;
  onPlan: () => void;
  onCancelAll: () => void;
}

/** Everything the section shows from one status: banners, the RAM bar, the modes and the table. */
export function MemoryView({ status, adminOnly, busy, onPlan, onCancelAll, ...actions }: MemoryViewProps) {
  const working = status.models.filter((m) => isBusy(m.state)).length;
  const ram = status.ram;
  return (
    <>
      {!status.enabled && <Callout tone="info" title="Preloading is off"><span data-testid="memory-disabled">Nothing is warmed or pinned. Turn it on below to keep model files in RAM.</span></Callout>}
      {status.paused_reason && <Callout tone="warn" title="Preloading is waiting"><span data-testid="memory-paused">{status.paused_reason}</span></Callout>}
      {status.pin_dir_problem && <Callout tone="danger" title={`The pin directory ${status.pin_dir} cannot be used`}><span data-testid="memory-pin-problem">{status.pin_dir_problem} Pinned models fall back to keeping warm.</span></Callout>}

      <SetCard
        icon={<MemoryStick size={18} />} title="Where the RAM goes" description="Model processes, their caches, pinned copies and warm files, and what preloading always leaves free."
        actions={
          <div className="mem-head-actions">
            {working > 0 && <Button icon={<X size={14} />} data-testid="memory-cancel-all" disabled={!!adminOnly} title={adminOnly || 'Stop everything queued or running'} loading={busy === 'cancel-all'} onClick={onCancelAll}>Cancel all</Button>}
            <Button variant="primary" icon={<Sparkles size={14} />} data-testid="memory-plan" disabled={!!adminOnly} title={adminOnly || 'See what fits in RAM, then apply it'} loading={busy === 'plan'} onClick={onPlan}>Preload everything that fits</Button>
          </div>
        }
      >
        <RamBar ram={ram} />
        <dl className="mem-facts">
          <div><dt>Available</dt><dd className="mp-num">{gb(ram.available_mb)}</dd></div>
          <div><dt>Could still pin</dt><dd className="mp-num">{gb(ram.pinnable_mb)}</dd></div>
          <div><dt>tmpfs free</dt><dd className="mp-num">{ram.tmpfs_free_mb == null ? '—' : gb(ram.tmpfs_free_mb)}</dd></div>
          <div><dt>Memory pressure</dt><dd className="mp-num">{status.psi ? `${status.psi.some_avg10.toFixed(1)}% stalled` : '—'}</dd></div>
        </dl>
      </SetCard>

      <SetCard icon={<Gauge size={18} />} title="Three ways to keep a model" description="Chosen per model below; models left on “Default” follow the default mode.">
        <ModesExplainer />
      </SetCard>

      <SetCard
        icon={<ListChecks size={18} />} title="Models" description={`Highest priority first. ${working > 0 ? `${working} working now.` : 'Nothing is being read right now.'}`}
        actions={<Badge tone={status.enabled ? 'ok' : 'neutral'}>{status.enabled ? `Default: ${MODE_WORDS[status.default_mode].label.toLowerCase()}` : 'Off'}</Badge>}
      >
        <ModelsTable status={status} adminOnly={adminOnly} busy={busy} actions={actions} />
      </SetCard>

      {status.events.length > 0 && (
        <SetCard icon={<ListChecks size={18} />} title="Recent actions" description="What preloading did on its own: copies released, back-offs, stale copies removed.">
          <ul className="mem-events" data-testid="memory-events">
            {status.events.slice(0, 8).map((e, i) => <li key={`${e.time}-${i}`}><span className="mp-muted mp-num">{formatRelativeTime(e.time * 1000)}</span><span>{e.message}</span></li>)}
          </ul>
        </SetCard>
      )}
    </>
  );
}

/* ---------------- plan ---------------- */

/** The planner's proposal: each model current → proposed with the reason, and the RAM after it. */
export function PlanView({ plan, status }: { plan: PreloadPlan; status: PreloadStatus }) {
  const t = plan.totals;
  const changes = planChanges(plan);
  return (
    <div className="mem-plan" data-testid="memory-plan-view">
      <div className="mem-plan__ram">
        <span className="mp-eyebrow">RAM after the plan</span>
        <RamBar ram={ramAfterPlan(status.ram, plan)} testId="plan-ram-bar" />
        <p className="mem-sub mp-num">Pinned {gb(t.pinned_mb)} of a {gb(t.pin_budget_mb)} budget · warm {gb(t.warm_mb)} of {gb(t.warm_budget_mb)} · {gb(t.floor_mb)} floor and {gb(t.headroom_mb)} headroom kept free</p>
      </div>
      <p className="mem-sub">{changes === 0 ? 'Every model is already where the planner would put it.' : `${changes} ${changes === 1 ? 'model changes' : 'models change'}.`}</p>
      <ul className="mem-plan__list">
        {sortPlan(plan).map((e) => {
          const changed = e.current !== e.proposed;
          return (
            <li key={e.id} className={clsx('mem-plan__row', changed && 'mem-plan__row--changed')} data-testid={`plan-row-${e.id}`}>
              <div className="mem-plan__head">
                <KindBadge kind={badgeKind(e.kind)} size={22} title="" />
                <strong className="mp-truncate">{e.label}</strong>
                <span className="mp-muted mp-num">{gb(e.size_mb)}</span>
                <span className="mem-plan__modes">
                  <Badge size="sm" tone="neutral">{MODE_WORDS[e.current].label}</Badge>
                  <ArrowRight size={13} aria-hidden />
                  <Badge size="sm" tone={e.proposed === 'pin' ? 'gold' : e.proposed === 'warm' ? 'ok' : 'neutral'} data-testid={`plan-proposed-${e.id}`}>{MODE_WORDS[e.proposed].label}</Badge>
                </span>
              </div>
              <p className="mem-plan__reason">{e.reason}</p>
            </li>
          );
        })}
      </ul>
    </div>
  );
}

function PlanDialog({ plan, status, onClose }: { plan: PreloadPlan | null; status: PreloadStatus | undefined; onClose: () => void }) {
  const toast = useToast();
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  useEffect(() => setError(null), [plan]);
  const apply = async () => {
    if (!plan) return;
    setBusy(true);
    setError(null);
    try {
      await applyPlan(plan);
      toast.ok('Plan applied', 'The modes are saved and preloading has started.');
      onClose();
    } catch (e) {
      setError(said(e, 'The plan was not applied.'));
    } finally {
      setBusy(false);
    }
  };
  return (
    <Dialog
      open={!!plan} onClose={onClose} width={760} title="Preload everything that fits"
      description="What the planner would pin, keep warm or leave off with this RAM, budget and priority order. Nothing changes until you apply it."
      footer={
        <>
          {error && <span className="set-bad mp-grow">{error}</span>}
          <Button variant="ghost" onClick={onClose} data-testid="plan-cancel">Cancel</Button>
          <Button variant="primary" data-testid="plan-apply" loading={busy} onClick={() => void apply()}>Apply and preload</Button>
        </>
      }
    >
      {plan && status && <PlanView plan={plan} status={status} />}
    </Dialog>
  );
}

/* ---------------- config ---------------- */

const GENERAL = ['enabled', 'default_mode', 'order', 'on_start', 'start_delay_s'] as const;
const LIMITS = ['floor', 'process_headroom_mb', 'pin'] as const;
const READING = ['throttle', 'psi', 'rewarm_interval_s', 'rewarm_below_pct', 'ram_read_mb_per_s'] as const;

function PreloadSettings() {
  const draft = useSettingsDraft();
  const rest = useRestKeys(['preload'], [...GENERAL, ...LIMITS, ...READING, 'models']);
  // A save of the bar changes what preloading does: read the status again.
  useEffect(() => {
    if (draft.saved) invalidateQueries('preload');
  }, [draft.saved]);
  if (draft.error && !draft.draft) return <Callout tone="danger" title="The preload settings did not load">{draft.error.message}</Callout>;
  if (!draft.draft || !draft.schema) return <Skeleton height={220} radius={20} />;
  if (!schemaAt(draft.schema, ['preload'])) return <p className="set-note" data-testid="memory-no-schema">This server's settings have no <code>preload</code> section.</p>;
  return (
    <>
      <SetCard icon={<SlidersHorizontal size={18} />} title="Preloading" description="The master switch, the mode of models left on “Default”, and the priority order. Saved with the bar at the bottom.">
        <SchemaFields path={['preload']} only={GENERAL} />
      </SetCard>
      <SetCard icon={<MemoryStick size={18} />} title="Limits" description="What preloading always leaves free, the RAM kept for processes that may still start, and the pinned copies.">
        <SchemaFields path={['preload']} only={LIMITS} />
      </SetCard>
      <SetCard icon={<HardDrive size={18} />} title="Reading from disk" description="How fast and how often model files are read, and when warming backs off.">
        <SchemaFields path={['preload']} only={READING} />
        {rest.length > 0 && <SchemaFields path={['preload']} only={rest} />}
      </SetCard>
    </>
  );
}

/* ---------------- section ---------------- */

export default function MemorySection() {
  const toast = useToast();
  const { has } = useAuth();
  const admin = has('admin');
  const adminOnly = useAdminOnly();
  const draft = useSettingsDraft();
  const q = usePreloadStatus();
  const [busy, setBusy] = useState<string | null>(null);
  const [plan, setPlan] = useState<PreloadPlan | null>(null);
  const status = q.data;

  if (q.error && !status) {
    const missing = q.error instanceof ApiError && q.error.status === 404;
    return (
      <EmptyState
        illustration={<ErrorCrumbs />} title={missing ? 'This server cannot preload models yet' : 'Model memory did not load'}
        description={missing ? 'It has no /api/preload routes. Update Moon-Pie to keep model files in RAM.' : q.error.message}
        action={missing ? undefined : <Button onClick={() => void q.refetch()}>Try again</Button>}
      />
    );
  }
  if (!status) return <div className="set-stack"><Skeleton height={160} radius={20} /><Skeleton height={320} radius={20} /></div>;

  const act = async (key: string, fn: () => Promise<unknown>, ok?: [string, string?]) => {
    setBusy(key);
    try {
      await fn();
      if (ok) toast.ok(...ok);
      // The mode lives in the config too: keep the settings draft in step.
      if (draft.enabled && key.startsWith('mode:')) draft.reload();
    } catch (e) {
      toast.error('Preloading refused', said(e, 'Try again.'));
    } finally {
      setBusy(null);
    }
  };
  const label = (id: string): string => status.models.find((m) => m.id === id)?.label ?? id;

  return (
    <div className="set-stack mem" data-testid="memory-section">
      <ReadOnlyNote />
      <MemoryView
        status={status} adminOnly={adminOnly} busy={busy}
        onMode={(id, mode) => void act(`mode:${id}`, () => changeMode(id, mode, status), [`${label(id)}: ${mode === 'default' ? 'follows the default' : MODE_WORDS[mode].label.toLowerCase()}`])}
        onRun={(id) => void act(`run:${id}`, () => runNow(id, status), [`Preloading ${label(id)}`])}
        onCancel={(id) => void act(`cancel:${id}`, () => cancelModel(id, status), [`Stopped preloading ${label(id)}`])}
        onCancelAll={() => void act('cancel-all', () => cancelAll(), ['Stopped all preloading'])}
        onPlan={() => void act('plan', async () => setPlan(await api.preload.plan()))}
      />
      <PlanDialog plan={plan} status={status} onClose={() => setPlan(null)} />
      {admin ? <PreloadSettings /> : (
        <SetCard icon={<SlidersHorizontal size={18} />} title="Preloading" description="The values preloading runs with right now.">
          <dl className="set-facts" data-testid="memory-readonly-facts">
            <div><dt>Preloading</dt><dd>{status.enabled ? 'On' : 'Off'}</dd></div>
            <div><dt>Default mode</dt><dd>{MODE_WORDS[status.default_mode].label}</dd></div>
            <div><dt>Floor</dt><dd className="mp-num">{gb(status.ram.floor_mb)}</dd></div>
            <div><dt>Process headroom</dt><dd className="mp-num">{gb(status.ram.headroom_mb)}</dd></div>
            <div><dt>Pin directory</dt><dd className="mp-mono">{status.pin_dir}</dd></div>
          </dl>
        </SetCard>
      )}
    </div>
  );
}
