import { useCallback, useEffect, useMemo, useState } from 'react';
import { AnimatePresence, motion } from 'motion/react';
import { Boxes, CirclePause, CirclePlay, Cpu, Hourglass, Layers, ListChecks, MoreHorizontal, Pencil, Pin, PinOff, ShieldAlert, SlidersHorizontal } from 'lucide-react';
import {
  Badge, Button, Callout, Card, ConfirmDialog, DataTable, Dialog, EmptyScene, EmptyState, IconButton, IconGpu, IconSwap, Menu, Skeleton, Spinner, StatusPill, Tooltip,
  formatMb, formatRelativeTime, formatSeconds, useElementWidth, useToast, type Column,
} from '@moonpie/ui';
import { StackedBar, createColorMap, type BarSegment } from '@moonpie/ui/charts';
import { ApiError, api, invalidateQueries, useQuery, type PoolGpu, type PoolModelPatch, type PoolModelStatus, type PoolReplica, type PoolSnapshot, type PoolSwitch } from '../../../api';
import { useAuth } from '../../../app/auth';
import { useSettingsDraft } from '../draft';
import { LocalForm, SchemaField, SchemaFields, useRestKeys } from '../SchemaForm';
import { isObj, labelOf, schemaAt, unitOf, type Problem, type SchemaNode } from '../schema';
import { ReadOnlyNote, SetCard, useAdminOnly } from '../shared';
import { SettingTip } from '../../../components/SettingHelp';
import PoolScenes from './PoolScenes';
import { usePool } from './usePool';
import { POOL_WORDS, drainWord } from '@moonpie/shared';
import { SettingsLink } from '../../../components/SettingsLink';
import { Link } from 'react-router';
import { GeneratorAvatar } from '../../models/parts';

const said = (e: unknown, fallback: string): string => (e instanceof ApiError && e.isNetwork ? 'The server did not answer.' : e instanceof Error && e.message ? e.message.replace(/^./, (c) => c.toUpperCase()) : fallback);
const KINDS = ['llm', 'image', '3d', 'sound', 'video', 'avatar', 'voice'] as const;
type BadgeKind = (typeof KINDS)[number];
/** The pool has kinds the icon set does not (cutout is an image tool, external a reservation). */
const badgeKind = (kind: string): BadgeKind => (kind === 'cutout' ? 'image' : (KINDS as readonly string[]).includes(kind) ? (kind as BadgeKind) : 'llm');

/* ---------------- GPU map ---------------- */

function GpuTile({ gpu, snap, colorFor, adminOnly, busy, onDrain, onResume }: { gpu: PoolGpu; snap: PoolSnapshot; colorFor: (id: string) => string; adminOnly: string | false; busy: boolean; onDrain: () => void; onResume: () => void }) {
  const reservations = gpu.reservations ?? [];
  const foreign = gpu.vram_foreign_mb ?? 0;
  const free = gpu.vram_free_mb ?? Math.max(0, gpu.vram_total_mb - gpu.vram_reserved_mb - foreign);
  const segs: BarSegment[] = [
    ...reservations.map((r): BarSegment => ({ id: r.replica, label: r.model, value: r.vram_mb, color: colorFor(r.model), variant: r.holding === false ? 'soft' : 'solid', detail: r.external ? 'External reservation' : r.holding === false ? 'Waiting for room' : 'Reserved' })),
    ...(foreign > 0 ? [{ id: 'foreign', label: 'Other processes', value: foreign, variant: 'soft' } satisfies BarSegment] : []),
    { id: 'free', label: 'Free', value: free, variant: 'empty' },
  ];
  const residents = gpu.residents.map((id) => snap.replicas.find((r) => r.id === id) ?? snap.llm_replicas.find((r) => r.id === id) ?? id);
  const avoid = Object.entries(gpu.avoid ?? {});
  return (
    <motion.article layout className="set-gpu" data-testid={`gpu-${gpu.index}`} data-draining={gpu.draining || undefined}>
      <header className="set-gpu__head">
        <span className="set-gpu__chip" aria-hidden><IconGpu size={22} /><i>{gpu.index}</i></span>
        <div className="set-gpu__titles">
          <strong>GPU {gpu.index}</strong>
          <span className="mp-truncate">{gpu.name}</span>
        </div>
        <StatusPill size="sm" status={gpu.draining ? 'draining' : residents.length ? 'loaded' : 'idle'} label={gpu.draining ? drainWord(residents.length) : residents.length ? 'In use' : 'Free'} />
      </header>
      <StackedBar segments={segs} total={gpu.vram_total_mb} height={16} legend={false} format={(v) => formatMb(v)} ariaLabel={`VRAM of GPU ${gpu.index}`} />
      <div className="set-gpu__vram mp-num"><b>{formatMb(gpu.vram_reserved_mb)}</b> reserved of {formatMb(gpu.vram_total_mb)}{foreign > 0 && <> · {formatMb(foreign)} used by other processes</>}</div>
      <ul className="set-gpu__residents">
        {residents.length === 0 && <li className="set-gpu__empty">Nothing loaded</li>}
        {residents.map((r) => {
          if (typeof r === 'string') return <li key={r}><span className="mp-truncate mp-grow mp-mono">{r}</span></li>;
          const model = r.model;
          const borrowed = 'borrowed' in r && r.borrowed;
          return (
            <li key={r.id}>
              <span className="set-gpu__dot" style={{ background: colorFor(model) }} aria-hidden />
              <span className="mp-truncate mp-grow">{model}</span>
              {borrowed && <Badge size="sm" tone="info">Borrowed</Badge>}
              {r.state !== 'ready' && <Badge size="sm" tone="gold" dot pulse>{r.state}</Badge>}
              <span className="mp-num mp-muted">{r.busy} of {r.capacity} busy</span>
            </li>
          );
        })}
      </ul>
      {avoid.length > 0 && <p className="set-note"><ShieldAlert size={13} aria-hidden /> Avoided after a failed load: {avoid.map(([model, until]) => `${model} (until ${formatRelativeTime(until * 1000)})`).join(', ')}</p>}
      <footer className="set-gpu__foot">
        <span className="mp-grow" />
        {gpu.draining
          ? <Button size="sm" variant="primary" icon={<CirclePlay size={14} />} data-testid={`gpu-resume-${gpu.index}`} disabled={!!adminOnly} title={adminOnly || undefined} loading={busy} onClick={onResume}>Resume</Button>
          : <Button size="sm" icon={<CirclePause size={14} />} data-testid={`gpu-drain-${gpu.index}`} disabled={!!adminOnly} title={adminOnly || 'Empty this GPU and place nothing on it'} loading={busy} onClick={onDrain}>Drain</Button>}
        <SettingTip path={gpu.draining ? 'ui.pool.resume' : 'ui.pool.drain'} label={gpu.draining ? 'Resume' : 'Drain'} chip={false} />
      </footer>
    </motion.article>
  );
}

/* ---------------- models ---------------- */

/** What `PATCH /api/pool/models/{id}` takes for a generator model, of the fields of `config.pool.models.<id>`. */
const MODEL_PATCH_FIELDS = ['enabled', 'home', 'eligible', 'vram_mb', 'host_ram_mb', 'min_replicas', 'max_replicas', 'idle_ttl_s', 'priority', 'capacity', 'park'] as const;
/** An LLM takes a subset (the rest of it is edited under Language models). */
const LLM_PATCH_FIELDS = ['home', 'eligible', 'vram_mb', 'host_ram_mb', 'min_replicas', 'max_replicas', 'idle_ttl_s', 'priority'] as const;

function EditModelDialog({ model, onClose }: { model: PoolModelStatus | null; onClose: () => void }) {
  const toast = useToast();
  const { reload, enabled, schema: configSchema } = useSettingsDraft();
  // One pool model, as the server's schema of `config.pool.models` describes it.
  const modelSchema = useMemo<SchemaNode | undefined>(() => {
    const entry = schemaAt(configSchema, ['pool', 'models'])?.additionalProperties;
    return isObj(entry) ? (entry as SchemaNode) : undefined;
  }, [configSchema]);
  const [value, setValue] = useState<Record<string, unknown>>({});
  const [original, setOriginal] = useState<Record<string, unknown>>({});
  const [problems, setProblems] = useState<Problem[]>([]);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const isLlm = model?.kind === 'llm';
  useEffect(() => {
    if (!model) return;
    const start: Record<string, unknown> = { home: model.home, eligible: model.eligible, vram_mb: model.vram_mb, host_ram_mb: model.host_ram_mb, min_replicas: model.min_replicas, max_replicas: model.max_replicas, idle_ttl_s: model.idle_ttl_s, priority: model.priority, ...(model.kind === 'llm' ? {} : { capacity: model.capacity }) };
    setValue(start);
    setOriginal(start);
    setError(null);
  }, [model]);
  const onProblems = useCallback((p: Problem[]) => setProblems(p), []);
  const changed = Object.fromEntries(Object.entries(value).filter(([k, v]) => v !== undefined && JSON.stringify(v) !== JSON.stringify(original[k])));
  const save = async () => {
    if (!model) return;
    setBusy(true);
    setError(null);
    try {
      await api.pool.patchModel(model.id, changed as PoolModelPatch);
      invalidateQueries('pool');
      if (enabled) reload();
      toast.ok('Model updated', `${model.id}: ${Object.keys(changed).map((k) => labelOf(k)).join(', ')}`);
      onClose();
    } catch (e) {
      setError(said(e, 'The change was refused.'));
    } finally {
      setBusy(false);
    }
  };
  return (
    <Dialog
      open={!!model} onClose={onClose} width={720} title={`Placement of ${model?.id ?? ''}`} description="Where this model may live and how far it may grow. Saved at once; the scheduler applies it on its next pass."
      footer={
        <>
          {problems[0] && <span className="set-bad mp-grow">{labelOf(problems[0].path)} {problems[0].message}</span>}
          <Button variant="ghost" onClick={onClose}>Cancel</Button>
          <Button variant="primary" data-testid="pool-model-save" loading={busy} disabled={problems.length > 0 || Object.keys(changed).length === 0} onClick={() => void save()}>Save</Button>
        </>
      }
    >
      <div className="mp-col" style={{ gap: 14 }}>
        {modelSchema ? (
          <LocalForm schema={modelSchema} value={value} onChange={setValue} original={original} onProblems={onProblems} root={['pool', 'models', model?.id ?? '']}>
            <SchemaFields path={[]} only={isLlm ? LLM_PATCH_FIELDS : MODEL_PATCH_FIELDS} />
          </LocalForm>
        ) : <Skeleton height={220} radius={16} />}
        {error && <Callout tone="danger" title="The server refused this change">{error}</Callout>}
      </div>
    </Dialog>
  );
}

function modelState(m: PoolModelStatus, replicas: PoolReplica[]): { status: string; label: string } {
  if (m.external) return { status: 'external', label: 'External' };
  if (!m.healthy) return { status: 'failed', label: 'Unhealthy' };
  if (replicas.some((r) => r.state === 'loading')) return { status: 'loading', label: 'Loading' };
  if (replicas.some((r) => r.state === 'draining' || r.state === 'unloading')) return { status: 'draining', label: POOL_WORDS.unloading };
  if (replicas.some((r) => r.busy > 0)) return { status: 'busy', label: 'Working' };
  if (replicas.length) return { status: 'loaded', label: POOL_WORDS.loaded };
  return { status: 'unloaded', label: 'Not loaded' };
}

/* ---------------- section ---------------- */

const SWITCHES = ['enabled', 'simulate'] as const;
const TUNABLES = ['min_residency_s', 'max_service_s', 'scale_out_wait_s', 'scale_in_idle_s', 'min_yield_idle_s', 'min_return_idle_s', 'warm_start_delay_s', 'idle_ttl_follows_use', 'idle_follow_ram_floor_mb', 'wait_free_s', 'vram_slack_mb', 'park_ttl_s', 'tick_ms', 'probe_ttl_ms', 'load_retry'] as const;
const MACHINE = ['host_ram_reserve_mb', 'nvidia_smi', 'worker_port_base', 'workers_dir', 'gpus', 'externals', 'mps_pipe_dirs'] as const;
/** `drained` and `pinned` are written by the Drain / Resume and Keep loaded / Release buttons, not by a form. */
const BY_BUTTONS = ['drained', 'pinned'] as const;

/** Fields of `config.pool` that no card names (a newer server): drawn from the schema like the rest. */
function PoolRest() {
  const rest = useRestKeys(['pool'], [...SWITCHES, ...TUNABLES, ...MACHINE, ...BY_BUTTONS, 'models', 'llm']);
  if (rest.length === 0) return null;
  return (
    <SetCard icon={<ListChecks size={18} />} title="More" description="Settings of the pool that have no card of their own yet.">
      <SchemaFields path={['pool']} only={rest} />
    </SetCard>
  );
}

const SWITCH_WORD: Record<PoolSwitch['action'], string> = { load: POOL_WORDS.loaded, unload: POOL_WORDS.unloaded, evict: POOL_WORDS.evicted };

export default function PoolSection() {
  const toast = useToast();
  const { has } = useAuth();
  const admin = has('admin');
  const adminOnly = useAdminOnly();
  const draft = useSettingsDraft();
  const q = usePool(2500);
  const [drain, setDrain] = useState<PoolGpu | null>(null);
  const [edit, setEdit] = useState<PoolModelStatus | null>(null);
  // Several row actions can run at once: each keeps its own spinner until its own answer.
  const [busy, setBusy] = useState<ReadonlySet<string>>(new Set());
  // The models table's own width (not the window's): below 760 px the row actions fold into a menu.
  const table = useElementWidth();
  const narrow = table.width < 760;
  const snap = q.data;
  const modelIds = (snap?.models ?? []).map((m) => m.id).join('|');
  const colorFor = useMemo(() => createColorMap(modelIds ? modelIds.split('|') : []), [modelIds]);

  if (q.error && !snap) return <EmptyState illustration={<EmptyScene name="error" />} title="The pool did not load" description={q.error.message} action={<Button onClick={() => void q.refetch()}>Try again</Button>} />;
  if (!snap) return <div className="set-stack"><div className="grid grid--4">{[0, 1, 2, 3].map((i) => <Skeleton key={i} height={230} radius={20} />)}</div><Skeleton height={300} radius={20} /></div>;

  const act = async (id: string, fn: () => Promise<unknown>, okText: string) => {
    setBusy((cur) => new Set(cur).add(id));
    try {
      await fn();
      await q.refetch();
      toast.ok(okText);
    } catch (e) {
      toast.error('The pool refused', said(e, 'Try again.'));
    } finally {
      setBusy((cur) => {
        const next = new Set(cur);
        next.delete(id);
        return next;
      });
    }
  };
  const models = snap.models ?? [];
  const drained = snap.gpus.filter((g) => g.draining);
  const victims = drain ? drain.residents : [];
  const decisions = snap.decisions ?? [];
  const switches = (snap.switches ?? []).slice(0, 8);
  const problems = snap.problems ?? [];
  // The server reports numbers, and may group some of them (`load_retry: {…}`): flatten one level, show only values.
  const tunables: [string, number | string | boolean][] = [];
  for (const [k, v] of Object.entries((snap.tunables ?? {}) as Record<string, unknown>)) {
    if (typeof v === 'number' || typeof v === 'string' || typeof v === 'boolean') tunables.push([k, v]);
    else if (v && typeof v === 'object' && !Array.isArray(v)) {
      for (const [k2, v2] of Object.entries(v as Record<string, unknown>)) if (typeof v2 === 'number' || typeof v2 === 'string' || typeof v2 === 'boolean') tunables.push([`${k}_${k2}`, v2]);
    }
  }

  const columns: Column<PoolModelStatus>[] = [
    {
      id: 'model', header: 'Model', sort: (m) => m.id,
      cell: (m) => (
        <span className="set-poolmodel">
          <GeneratorAvatar kind={badgeKind(m.kind)} id={m.id} name={m.id} size={26} />
          <span className="set-poolmodel__text"><strong>{m.id}</strong><span className="mp-muted">{m.kind}</span></span>
          {m.pinned && <Tooltip content={`${POOL_WORDS.pinned}: an admin pinned it`}><span><Badge size="sm" tone="gold" icon={<Pin size={10} />} data-testid={`pool-pinned-${m.id}`}>{POOL_WORDS.pinned}</Badge></span></Tooltip>}
        </span>
      ),
    },
    {
      id: 'state', header: 'State', width: 150,
      cell: (m) => {
        const mine = snap.replicas.filter((r) => r.model === m.id);
        const s = modelState(m, mine);
        return (
          <span className="mp-col" style={{ gap: 3 }}>
            <StatusPill size="sm" status={s.status} label={s.label} />
            {mine.length > 0 && <span className="mp-muted mp-num">{mine.map((r) => (r.gpus.length ? `GPU ${r.gpus.join('+')}` : 'CPU')).join(', ')}</span>}
          </span>
        );
      },
    },
    {
      id: 'queue', header: 'Queue', width: 190, hideBelow: 760,
      secondary: (m) => {
        const queue = snap.queues.find((x) => x.model === m.id);
        return queue && (queue.running || queue.waiting) ? `Queue ${queue.running} running, ${queue.waiting} waiting` : null;
      },
      cell: (m) => {
        const queue = snap.queues.find((x) => x.model === m.id);
        if (!queue) return <span className="mp-dim">—</span>;
        return (
          <span className="mp-col" style={{ gap: 3 }}>
            <span className="mp-num">{queue.running} running, {queue.waiting} waiting</span>
            {queue.waiting_reason && <span className="set-wait" title={queue.waiting_reason}><Hourglass size={11} aria-hidden /> {queue.waiting_reason}</span>}
          </span>
        );
      },
    },
    { id: 'home', header: 'Home', width: 120, hideBelow: 1320, secondary: (m) => `Home ${m.home.length ? m.home.map((g) => `GPU ${g}`).join(' › ') : 'on demand'}`, cell: (m) => <span className="mp-num">{m.home.length ? m.home.map((g) => `GPU ${g}`).join(' › ') : 'On demand'}</span> },
    { id: 'vram', header: 'VRAM', width: 90, hideBelow: 1320, sort: (m) => m.vram_mb, secondary: (m) => `VRAM ${formatMb(m.vram_mb)}`, cell: (m) => <span className="mp-num">{formatMb(m.vram_mb)}</span> },
    { id: 'repl', header: 'Replicas', width: 90, hideBelow: 1700, secondary: (m) => `${m.min_replicas} to ${m.max_replicas} replicas`, cell: (m) => <span className="mp-num">{m.min_replicas} to {m.max_replicas}</span> },
    { id: 'ttl', header: 'Idle unload', width: 110, hideBelow: 1700, secondary: (m) => `Idle unload ${m.idle_ttl_s === 0 ? 'never' : formatSeconds(m.idle_ttl_s)}`, cell: (m) => <span className="mp-num">{m.idle_ttl_s === 0 ? 'never' : formatSeconds(m.idle_ttl_s)}</span> },
    {
      id: 'health', header: 'Health', width: 110, hideBelow: 1100,
      secondary: (m) => (m.healthy ? (m.failures > 0 ? `${m.failures} failed ${m.failures === 1 ? 'load' : 'loads'}` : null) : <span className="set-bad">{m.reason ?? 'Marked unhealthy'}</span>),
      cell: (m) => m.healthy
        ? (m.failures > 0 ? <span className="set-wait">{m.failures} failed {m.failures === 1 ? 'load' : 'loads'}{m.retry_at ? `, retry ${formatRelativeTime(m.retry_at * 1000)}` : ''}</span> : <span className="set-ok">OK</span>)
        : <span className="set-bad" title={m.reason ?? undefined}>{m.reason ?? 'Marked unhealthy'}</span>,
    },
    {
      id: 'act', header: '', width: narrow ? 48 : 260,
      cell: (m) => m.external ? <span className="mp-dim" title="An external reservation: Moon-Pie never starts or stops it.">—</span> : narrow ? (
        <Menu
          label={`Actions for ${m.id}`}
          trigger={<IconButton size="sm" variant="ghost" label={`Actions for ${m.id}`} data-testid={`pool-actions-${m.id}`}>{busy.has(`m:${m.id}`) ? <Spinner size={14} /> : <MoreHorizontal size={16} />}</IconButton>}
          items={[
            m.pinned
              ? { id: 'release', label: POOL_WORDS.unpin, icon: <PinOff size={14} />, disabled: !!adminOnly || busy.has(`m:${m.id}`), hint: 'Unload it once idle', onSelect: () => void act(`m:${m.id}`, () => api.pool.unloadModel(m.id), `${m.id}: released, it unloads once idle`) }
              : { id: 'pin', label: POOL_WORDS.pin, icon: <Pin size={14} />, disabled: !!adminOnly || busy.has(`m:${m.id}`), onSelect: () => void act(`m:${m.id}`, () => api.pool.loadModel(m.id), `${m.id}: loading, and kept loaded`) },
            { id: 'edit', label: 'Edit placement', icon: <Pencil size={14} />, disabled: !!adminOnly, onSelect: () => setEdit(m) },
          ]}
        />
      ) : (
        <span className="mp-row" style={{ gap: 6, justifyContent: 'flex-end' }}>
          {m.pinned
            ? <Button size="sm" icon={<PinOff size={13} />} data-testid={`pool-unload-${m.id}`} disabled={!!adminOnly} title={adminOnly || 'Stop keeping it loaded, and unload it once idle'} loading={busy.has(`m:${m.id}`)} onClick={() => void act(`m:${m.id}`, () => api.pool.unloadModel(m.id), `${m.id}: released, it unloads once idle`)}>{POOL_WORDS.unpin}</Button>
            : <Button size="sm" icon={<Pin size={13} />} data-testid={`pool-load-${m.id}`} disabled={!!adminOnly} title={adminOnly || 'Load it now and keep it loaded. Also clears an unhealthy mark.'} loading={busy.has(`m:${m.id}`)} onClick={() => void act(`m:${m.id}`, () => api.pool.loadModel(m.id), `${m.id}: loading, and kept loaded`)}>{POOL_WORDS.pin}</Button>}
          <Button size="sm" variant="ghost" icon={<Pencil size={13} />} data-testid={`pool-edit-${m.id}`} disabled={!!adminOnly} title={adminOnly || undefined} onClick={() => setEdit(m)}>Edit</Button>
          <SettingTip path={m.pinned ? 'ui.pool.release' : 'ui.pool.pin'} label={m.pinned ? POOL_WORDS.unpin : POOL_WORDS.pin} chip={false} />
          <SettingTip path="ui.pool.edit" label="Edit placement" chip={false} />
        </span>
      ),
    },
  ];

  return (
    <div className="set-stack">
      <ReadOnlyNote />
      {problems.length > 0 && (
        <Callout tone="danger" title={`${problems.length} configured ${problems.length === 1 ? 'model' : 'models'} could not be registered`}>
          <ul className="set-plain">{problems.map((p) => <li key={p.model}><b>{p.model}</b>: {p.reason}</li>)}</ul>
        </Callout>
      )}
      {drained.length > 0 && <Callout tone="warn" title={`GPU ${drained.map((g) => g.index).join(', ')} ${drained.length === 1 ? 'is' : 'are'} drained`}><span data-testid="pool-drained-note">Nothing new is placed there. Resume to give it back to the pool. This is kept across restarts.</span></Callout>}

      {snap.gpus.length === 0 ? (
        <EmptyState illustration={<EmptyScene name="setup" />} artWidth={260} title="No GPU in the pool" description="nvidia-smi reported none and none is listed in the config. Language models can run on the CPU; generators need a GPU." />
      ) : (
        <div className="set-gpus">
          {snap.gpus.map((g) => (
            <GpuTile
              key={g.index} gpu={g} snap={snap} colorFor={colorFor} adminOnly={adminOnly} busy={busy.has(`g:${g.index}`)}
              onDrain={() => setDrain(g)} onResume={() => void act(`g:${g.index}`, () => api.pool.resumeGpu(g.index), `GPU ${g.index} is back in the pool`)}
            />
          ))}
        </div>
      )}

      {admin && <PoolScenes snap={snap} />}

      <SetCard icon={<Layers size={18} />} title="Models in the pool" description="The generators and language models the scheduler places. A model loads when a job needs it; “Keep loaded” pins it.">
        {models.length === 0 ? <p className="set-note">No model is registered with the scheduler.</p> : (
          <Card className="set-audit__table" data-testid="pool-models"><div ref={table.ref}><DataTable dense fitTo="container" caption="Pool models" columns={columns} rows={models} rowKey={(m) => m.id} /></div></Card>
        )}
      </SetCard>

      <div className="grid grid--2">
        <SetCard icon={<Hourglass size={18} />} title="Why things wait" description="The scheduler's own words for every model that has work and no slot.">
          {decisions.length === 0 ? <p className="set-note" data-testid="pool-decisions-empty">Nothing is waiting for a GPU right now.</p> : (
            <ul className="set-decisions">
              {decisions.map((dec, i) => (
                <li key={`${dec.model}-${i}`}><strong>{dec.model}</strong>{dec.gpu !== null && <Badge size="sm">GPU {dec.gpu}</Badge>}<span>{dec.reason}</span></li>
              ))}
            </ul>
          )}
        </SetCard>
        <SetCard icon={<IconSwap size={18} />} title="Recent switches" description={<>The last models to load, unload or be evicted. The <Link className="set-link" to="/monitor">Monitor</Link> has the full log.</>}>
          {switches.length === 0 ? <p className="set-note">No model has loaded or unloaded since the server started.</p> : (
            <ul className="set-decisions">
              <AnimatePresence initial={false}>
                {switches.map((s) => (
                  <motion.li key={s.id} layout initial={{ opacity: 0, y: -6 }} animate={{ opacity: 1, y: 0 }}>
                    <Badge size="sm" tone={!s.ok ? 'danger' : s.action === 'load' ? 'ok' : s.action === 'evict' ? 'warn' : 'neutral'}>{s.ok ? SWITCH_WORD[s.action] : `${SWITCH_WORD[s.action]} failed`}</Badge>
                    <strong>{s.model}</strong>
                    <span>{s.gpu === null ? '' : `GPU ${s.gpu} · `}{s.cause}{s.duration_ms !== null ? ` · ${formatSeconds(s.duration_ms / 1000)}` : ''}</span>
                    <span className="mp-muted mp-num">{formatRelativeTime(s.time * 1000)}</span>
                  </motion.li>
                ))}
              </AnimatePresence>
            </ul>
          )}
        </SetCard>
      </div>

      {admin ? (
        draft.draft && draft.schema ? (
          <>
            <SetCard icon={<SlidersHorizontal size={18} />} title="Scheduler" description="How the pool shares GPUs between models. Saved with the bar at the bottom; applied at once.">
              <SchemaFields path={['pool']} only={SWITCHES} />
              <SchemaFields path={['pool']} only={TUNABLES} />
            </SetCard>
            <SetCard icon={<Cpu size={18} />} title="This machine" description="The GPUs the scheduler may use, memory it keeps free for things it does not manage, and where the workers are.">
              <SchemaFields path={['pool']} only={MACHINE} />
            </SetCard>
            <SetCard icon={<Boxes size={18} />} title="Generators" description="Every setting of each generator, spawn command included. The table above changes placement at once; what you change here is saved with the bar at the bottom.">
              <div className="set-form"><SchemaField path={['pool', 'models']} label="Models by id" /></div>
            </SetCard>
            <SetCard icon={<Layers size={18} />} title="Language models in the pool" description="Where a language model may borrow a GPU, by model id.">
              <div className="set-form"><SchemaField path={['pool', 'llm']} label="Placement by model id" /></div>
            </SetCard>
            <PoolRest />
          </>
        ) : draft.error ? <Callout tone="danger" title="The pool settings did not load">{draft.error.message}</Callout> : <Skeleton height={220} radius={20} />
      ) : (
        <SetCard icon={<SlidersHorizontal size={18} />} title="Scheduler" description="The values the scheduler runs with right now.">
          {tunables.length === 0 ? <p className="set-note">The server did not report them.</p> : (
            <dl className="set-facts" data-testid="pool-tunables">
              {tunables.map(([k, v]) => {
                const snake = k.replace(/([A-Z])/g, '_$1').toLowerCase();
                return <div key={k}><dt>{labelOf(snake)}</dt><dd className="mp-num">{String(v)}{typeof v === 'number' && unitOf(snake) ? ` ${unitOf(snake)}` : ''}</dd></div>;
              })}
            </dl>
          )}
        </SetCard>
      )}

      <EditModelDialog model={edit} onClose={() => setEdit(null)} />
      <ConfirmDialog
        open={!!drain} onClose={() => setDrain(null)} danger title={`Drain GPU ${drain?.index ?? ''}?`} confirmLabel="Drain GPU"
        description="Nothing new will be placed on this card. Use it before maintenance, or to keep a card free for something outside Moon-Pie."
        onConfirm={async () => { if (drain) await act(`g:${drain.index}`, () => api.pool.drainGpu(drain.index), `GPU ${drain.index} is draining`); }}
      >
        {drain && (
          <div className="set-drain">
            <div className="set-drain__gpu"><IconGpu size={26} /><div><strong>GPU {drain.index}</strong><span>{drain.name}</span></div></div>
            {victims.length > 0 ? (
              <>
                <span className="mp-eyebrow">Loaded there now</span>
                <ul>{victims.map((id) => <li key={id}><span className="mp-mono">{id}</span></li>)}</ul>
                <p className="mp-muted">They finish their running jobs, then unload. Their queues move to other GPUs where there is room.</p>
              </>
            ) : <p className="mp-muted">Nothing is loaded there, so nothing is interrupted.</p>}
          </div>
        )}
      </ConfirmDialog>
    </div>
  );
}
