/**
 * Compare mode of the Studio's image, sound and video forms (the web Studio's `pages/studio/compare.tsx`): one to two
 * axes (seeds, prompt variants, steps, guidance), one job per cell through the normal queue (`studio.sweepCreate` ->
 * `POST /v1/sweeps`), and a labelled grid to keep the best and delete the rest.
 */
import { useEffect, useId, useMemo, useState, type ReactNode } from 'react';
import { Ban, Check, CircleX, Clock3, Columns3, Dices, Footprints, Gauge, Grid2x2Check, History, LayoutGrid, ListOrdered, LoaderCircle, Rows3, Shuffle, Trash2, Type, X } from 'lucide-react';
import { Button, ConfirmDialog, Dialog, Field, IconButton, Input, Segmented, Skeleton, Switch, Textarea, Tooltip } from '@moonpie/ui';
import { SWEEP_FIELDS, SWEEP_MAX_CELLS, SWEEP_MAX_VALUES, sweepDraftAxes } from '@moonpie/shared';
import type { SweepAxis, SweepAxisDraft, SweepCell, SweepCompareDraft, SweepKind, SweepParam, SweepSummary, SweepView } from '@moonpie/shared';
import type { JobView } from '../../../shared/media';
import { call, errorMessage } from '../../lib/ipc';
import { useApp } from '../../lib/store';
import { JobThumb } from './JobThumb';
import { randomSeed } from './parts';
import './compare.css';

const OFF: SweepCompareDraft = { on: false, axes: [{ param: 'seed', text: '' }] };
const ICON: Record<SweepParam, ReactNode> = { seed: <Dices size={13} />, prompt: <Type size={13} />, steps: <Footprints size={13} />, guidance: <Gauge size={13} /> };
const HINT: Record<SweepParam, string> = {
  seed: 'Same settings, different luck: each seed is a new take.',
  prompt: 'One prompt per line; everything else stays the same.',
  steps: 'More steps trade time for detail.',
  guidance: 'How closely the result follows the prompt.',
};
const PRESETS: Record<SweepKind, Partial<Record<SweepParam, string>>> = {
  image: { steps: '2, 4, 8' },
  sound: { steps: '20, 40, 80', guidance: '2, 4, 7' },
  video: { steps: '4, 8, 16', guidance: '1, 3, 5' },
};
const seeds = (n: number): string => Array.from({ length: n }, () => randomSeed()).join(', ');
const axesLabel = (axes: SweepAxis[]): string => axes.map((a) => `${a.values.length} ${a.param === 'prompt' ? 'prompts' : a.param === 'seed' ? 'seeds' : a.param}`).join(' × ');

function AxisEditor({ kind, axis, index, other, onChange, onRemove, prompt, seed }: { kind: SweepKind; axis: SweepAxisDraft; index: number; other: SweepParam | null; onChange: (a: SweepAxisDraft) => void; onRemove?: () => void; prompt: string; seed: string }) {
  const id = useId();
  const fields = SWEEP_FIELDS[kind];
  const params = (Object.keys(fields) as SweepParam[]).filter((p) => p !== other);
  const pick = (param: SweepParam) => onChange({ param, text: param === 'prompt' ? (prompt.trim() ? `${prompt.trim()}\n` : '') : param === 'seed' ? seeds(4) : (PRESETS[kind][param] ?? '') });
  const start = Number(seed) || 1;
  return (
    <div className="sd-cmp__axis">
      <div className="sd-cmp__axis-head">
        <span className="sd-cmp__axis-icon" aria-hidden>{index === 0 ? <Columns3 size={14} /> : <Rows3 size={14} />}</span>
        <b>{index === 0 ? 'Columns' : 'Rows'}</b>
        {onRemove && <IconButton type="button" size="sm" variant="ghost" label="Remove the rows" onClick={onRemove}><X size={14} /></IconButton>}
      </div>
      <Segmented size="sm" aria-label={index === 0 ? 'What the columns compare' : 'What the rows compare'} value={axis.param} onChange={pick} options={params.map((p) => ({ value: p, label: fields[p]?.label ?? p, icon: ICON[p] }))} />
      {axis.param === 'prompt' ? (
        <Field label="Prompts" htmlFor={id} hint={`${HINT.prompt} Up to ${SWEEP_MAX_VALUES}.`}>
          <Textarea id={id} rows={3} value={axis.text} placeholder={'a fox in the snow\na fox in the rain'} onChange={(e) => onChange({ ...axis, text: e.target.value })} />
        </Field>
      ) : (
        <Field label={`${fields[axis.param]?.label ?? axis.param} values`} htmlFor={id} hint={`${HINT[axis.param]} Commas or ranges, e.g. 1, 2, 5-7.`}>
          <div className="sd-cmp__vals">
            <Input id={id} value={axis.text} placeholder={axis.param === 'seed' ? '7, 42, 1234' : (PRESETS[kind][axis.param] ?? '')} onChange={(e) => onChange({ ...axis, text: e.target.value })} />
            {axis.param === 'seed' && (
              <>
                <Tooltip content="Four random seeds"><IconButton type="button" label="Four random seeds" onClick={() => onChange({ ...axis, text: seeds(4) })}><Shuffle size={15} /></IconButton></Tooltip>
                <Tooltip content={`Count up from ${start}`}><IconButton type="button" label={`Four seeds counting up from ${start}`} onClick={() => onChange({ ...axis, text: `${start}-${start + 3}` })}><ListOrdered size={15} /></IconButton></Tooltip>
              </>
            )}
          </div>
        </Field>
      )}
    </div>
  );
}

function RecentGrids({ kind, onOpen, nonce }: { kind: SweepKind; onOpen: (id: string) => void; nonce: number }) {
  const [grids, setGrids] = useState<SweepSummary[]>([]);
  useEffect(() => {
    let live = true;
    call('studio.sweeps', { kind }).then((r) => live && setGrids(r.sweeps), () => undefined);
    return () => {
      live = false;
    };
  }, [kind, nonce]);
  if (!grids.length) return null;
  return (
    <div className="sd-cmp__recent">
      <span className="sd-cmp__recent-title"><History size={13} /> Recent grids</span>
      {grids.map((g) => (
        <button key={g.id} type="button" className="sd-cmp__recent-item" onClick={() => onOpen(g.id)} title={g.prompt ?? undefined}>
          <span className="sd-cmp__recent-cover">{g.cover ? <JobThumb jobId={g.cover} kind={g.kind} hasThumb alt="" size="sm" /> : <LayoutGrid size={16} />}</span>
          <span className="sd-cmp__recent-text"><b>{g.prompt ?? 'Grid'}</b><small>{axesLabel(g.axes)} · {g.finished}/{g.cells} done</small></span>
        </button>
      ))}
    </div>
  );
}

function ComparePanel({ kind, value, onChange, prompt, seed, noun, onOpen, nonce }: { kind: SweepKind; value: SweepCompareDraft; onChange: (d: SweepCompareDraft) => void; prompt: string; seed: string; noun: string; onOpen: (id: string) => void; nonce: number }) {
  const plan = useMemo(() => (value.on ? sweepDraftAxes(kind, value) : null), [kind, value]);
  const [cols, rows] = value.axes;
  const setAxis = (i: number, a: SweepAxisDraft) => onChange({ ...value, axes: value.axes.map((x, n) => (n === i ? a : x)) });
  const turn = (on: boolean) => {
    const first = value.axes[0]!;
    onChange({ ...value, on, axes: on && !first.text.trim() && first.param === 'seed' ? [{ ...first, text: seeds(4) }, ...value.axes.slice(1)] : value.axes });
  };
  const addRows = () => {
    const param = (Object.keys(SWEEP_FIELDS[kind]) as SweepParam[]).find((p) => p !== cols?.param && p !== 'prompt') ?? 'prompt';
    onChange({ ...value, axes: [cols!, { param, text: param === 'seed' ? seeds(2) : (PRESETS[kind][param] ?? '') }] });
  };
  return (
    <div className={`sd-cmp${value.on ? ' is-on' : ''}`} data-testid="studio-compare">
      <Switch checked={value.on} onChange={turn} label={<span className="sd-cmp__switch"><LayoutGrid size={15} /> Compare mode</span>} description={`Try several seeds, prompts${SWEEP_FIELDS[kind].guidance ? ', steps or guidance' : ' or steps'} side by side: one ${noun} per cell, up to ${SWEEP_MAX_CELLS}, shown as a labelled grid.`} />
      {value.on && cols && (
        <div className="sd-cmp__in">
          <AxisEditor kind={kind} axis={cols} index={0} other={rows?.param ?? null} onChange={(a) => setAxis(0, a)} prompt={prompt} seed={seed} />
          {rows ? (
            <AxisEditor kind={kind} axis={rows} index={1} other={cols.param} onChange={(a) => setAxis(1, a)} onRemove={() => onChange({ ...value, axes: [cols] })} prompt={prompt} seed={seed} />
          ) : (
            <Button type="button" variant="ghost" size="sm" icon={<Rows3 size={14} />} onClick={addRows}>Add rows (a second setting)</Button>
          )}
          {plan && 'error' in plan ? (
            <p className="sd-cmp__err" role="status">{plan.error}</p>
          ) : plan ? (
            <div className="sd-cmp__preview" role="img" aria-label={`${plan.cols} by ${plan.rows} grid`}>
              <div className="sd-cmp__tiles" style={{ gridTemplateColumns: `repeat(${plan.cols}, 1fr)` }}>
                {Array.from({ length: plan.cols * plan.rows }, (_, i) => <span key={i} className="sd-cmp__tile" />)}
              </div>
              <div className="sd-cmp__sum"><b>{plan.cols} × {plan.rows} = {plan.cols * plan.rows}</b><span>{axesLabel(plan.axes)}</span></div>
            </div>
          ) : null}
          <p className="sd-hint">Every cell is a normal job in the queue. Grids wait behind single jobs, and you can have up to 16 cells waiting at once.</p>
          <RecentGrids kind={kind} onOpen={onOpen} nonce={nonce} />
        </div>
      )}
    </div>
  );
}

const busy = (j: JobView): boolean => j.state === 'queued' || j.state === 'loading' || j.state === 'running';

function Cell({ cell, kept, onToggle }: { cell: SweepCell; kept: boolean; onToggle: () => void }) {
  const job = cell.job;
  const done = job.state === 'succeeded';
  const pct = Math.round(job.progress * 100);
  const status = job.state === 'running' || job.state === 'loading' ? [<LoaderCircle key="r" size={20} className="sd-cmp__spin" />, job.state === 'running' ? `${pct}%` : 'Loading model']
    : job.state === 'queued' ? [<Clock3 key="q" size={20} />, 'In queue']
    : job.state === 'failed' ? [<CircleX key="f" size={20} />, 'Failed'] : [<Ban key="c" size={20} />, 'Cancelled'];
  return (
    <figure className={`sd-cmp__cell${kept ? ' is-kept' : ''}`} data-testid="compare-cell">
      <div className="sd-cmp__media">
        {done ? <JobThumb jobId={job.id} kind={job.kind} hasThumb={job.has_thumb !== false} alt={cell.label} /> : <div className={`sd-cmp__status sd-cmp__status--${job.state}`} title={job.error?.message}>{status[0]}<span>{status[1]}</span></div>}
      </div>
      <figcaption>
        <span className="sd-cmp__label" title={cell.label}>{cell.label}</span>
        <button type="button" className={`sd-cmp__keep${kept ? ' is-on' : ''}`} aria-pressed={kept} disabled={!done} onClick={onToggle}><Check size={13} /> {kept ? 'Kept' : 'Keep'}</button>
      </figcaption>
    </figure>
  );
}

function GridDialog({ id, onClose, onTidy }: { id: string | null; onClose: () => void; onTidy: () => void }) {
  const toast = useApp((s) => s.toast);
  const [view, setView] = useState<SweepView | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [keep, setKeep] = useState<ReadonlySet<string>>(new Set());
  const [confirm, setConfirm] = useState<'others' | 'all' | null>(null);
  const [tick, setTick] = useState(0);
  useEffect(() => {
    setView(null);
    setKeep(new Set());
    setError(null);
  }, [id]);
  useEffect(() => {
    if (!id) return;
    let live = true;
    call('studio.sweep', { id }).then((v) => live && (setView(v), setError(null)), (e) => live && setError(errorMessage(e)));
    const timer = setTimeout(() => setTick((t) => t + 1), 2500);
    return () => {
      live = false;
      clearTimeout(timer);
    };
  }, [id, tick]);
  const toggle = (jobId: string) => setKeep((k) => {
    const next = new Set(k);
    if (next.has(jobId)) next.delete(jobId); else next.add(jobId);
    return next;
  });
  const others = view ? view.cells.length - keep.size : 0;
  const tidy = async () => {
    if (!id || !confirm) return;
    try {
      const r = await call('studio.sweepKeep', { id, keep: confirm === 'all' ? [] : [...keep] });
      toast('ok', confirm === 'all' ? 'Grid deleted' : `Kept ${r.kept.length}, deleted ${r.deleted.length + r.cancelled.length}`);
      onTidy();
      if (confirm === 'all') onClose(); else setTick((t) => t + 1);
    } catch (e) {
      toast('danger', 'Could not tidy the grid', errorMessage(e));
    }
    setConfirm(null);
  };
  const [cols, rows] = (view?.axes ?? []) as [SweepAxis?, SweepAxis?];
  const at = new Map((view?.cells ?? []).map((c) => [`${c.x}:${c.y}`, c]));
  const head = (axis: SweepAxis, v: SweepAxis['values'][number]): string => (axis.param === 'prompt' ? String(v) : `${SWEEP_FIELDS[view!.kind][axis.param]?.label ?? axis.param} ${v}`);
  const running = view ? view.cells.filter((c) => busy(c.job)).length : 0;
  return (
    <>
      <Dialog
        open={!!id}
        onClose={onClose}
        width={1040}
        title={<span className="sd-cmp__title"><LayoutGrid size={18} /> Comparison grid</span>}
        description={view ? `${axesLabel(view.axes)} · ${view.finished} of ${view.planned} finished${running ? ` · ${running} still working` : ''}` : 'Loading the grid…'}
      >
        {error && !view ? <p className="sd-cmp__err">{error}</p> : !view || !cols ? <Skeleton height={240} /> : (
          <div className="sd-cmp__grid" style={{ gridTemplateColumns: `${rows ? 'minmax(70px, 120px) ' : ''}repeat(${cols.values.length}, minmax(120px, 1fr))` }}>
            {rows && <span className="sd-cmp__corner"><Rows3 size={13} /> / <Columns3 size={13} /></span>}
            {cols.values.map((v, x) => <span key={`c${x}`} className="sd-cmp__head" title={head(cols, v)}>{ICON[cols.param]} {head(cols, v)}</span>)}
            {Array.from({ length: rows?.values.length ?? 1 }, (_, y) => [
              rows ? <span key={`r${y}`} className="sd-cmp__head sd-cmp__head--row">{ICON[rows.param]} {head(rows, rows.values[y]!)}</span> : null,
              ...cols.values.map((_, x) => {
                const cell = at.get(`${x}:${y}`);
                return cell ? <Cell key={cell.job.id} cell={cell} kept={keep.has(cell.job.id)} onToggle={() => toggle(cell.job.id)} /> : <span key={`g${x}:${y}`} className="sd-cmp__gone"><Trash2 size={14} /> removed</span>;
              }),
            ])}
          </div>
        )}
        <div className="sd-cmp__foot">
          <Button variant="ghost" icon={<Trash2 size={15} />} disabled={!view} onClick={() => setConfirm('all')}>Delete whole grid</Button>
          <span className="sd-cmp__gap" />
          <Button variant="gold" icon={<Grid2x2Check size={16} />} disabled={!view || keep.size === 0 || others === 0} onClick={() => setConfirm('others')} data-testid="compare-keep">
            {keep.size ? `Keep ${keep.size}, delete ${others} other${others === 1 ? '' : 's'}` : 'Pick the ones to keep'}
          </Button>
        </div>
      </Dialog>
      <ConfirmDialog
        open={!!confirm}
        onClose={() => setConfirm(null)}
        onConfirm={tidy}
        danger
        confirmLabel={confirm === 'all' ? 'Delete the grid' : `Delete ${others}`}
        title={confirm === 'all' ? 'Delete every cell of this grid?' : `Keep ${keep.size} and delete the other ${others}?`}
        description="Unfinished cells are cancelled first. This cannot be undone."
      />
    </>
  );
}

/** Compare mode for one form: its panel, its grid dialog, and the submit that queues a grid. */
export function useCompareMode(kind: SweepKind, ctx: { adoptJobs?: (jobs: JobView[]) => void; refresh?: () => void }) {
  const [draft, setDraft] = useState<SweepCompareDraft>(OFF);
  const [grid, setGrid] = useState<string | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [nonce, setNonce] = useState(0);
  const plan = useMemo(() => (draft.on ? sweepDraftAxes(kind, draft) : null), [kind, draft]);
  const cells = plan && !('error' in plan) ? plan.cols * plan.rows : 0;
  const submit = async (request: Record<string, unknown>): Promise<boolean> => {
    if (!plan) return false;
    if ('error' in plan) {
      setError(plan.error);
      return false;
    }
    try {
      const made = await call('studio.sweepCreate', { kind, request, axes: plan.axes });
      ctx.adoptJobs?.(made.jobs);
      setGrid(made.id);
      setNonce((n) => n + 1);
      setError(null);
      return true;
    } catch (e) {
      setError(errorMessage(e));
      return false;
    }
  };
  return {
    on: draft.on,
    error,
    submit,
    panel: (props: { prompt: string; seed: string; noun: string }) => <ComparePanel kind={kind} value={draft} onChange={setDraft} onOpen={setGrid} nonce={nonce} {...props} />,
    dialog: <GridDialog id={grid} onClose={() => setGrid(null)} onTidy={() => { setNonce((n) => n + 1); ctx.refresh?.(); }} />,
    label: (noun: string) => (cells ? `Compare ${cells} ${noun}${cells === 1 ? '' : 's'}` : 'Compare'),
    icon: <LayoutGrid size={17} />,
  };
}
