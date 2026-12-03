import { useId, useMemo, useState, type ReactNode } from 'react';
import { AnimatePresence, motion, useReducedMotionConfig } from 'motion/react';
import {
  Ban, Check, CircleX, Clock3, Columns3, Dices, Footprints, Gauge, Grid2x2Check, History, LayoutGrid, ListOrdered, LoaderCircle, Rows3, Shuffle, Trash2, Type, X,
} from 'lucide-react';
import { Button, ConfirmDialog, Dialog, Field, IconButton, IconTile, Input, Segmented, Skeleton, Switch, Textarea, Tooltip, useToast } from '@moonpie/ui';
import { api, invalidateQueries, useQuery } from '../../api';
import { SWEEP_FIELDS, SWEEP_MAX_CELLS, SWEEP_MAX_VALUES, sweepDraftAxes } from '../../api';
import type { SweepAxis, SweepAxisDraft as AxisDraft, SweepCell, SweepCompareDraft as CompareDraft, SweepKind, SweepParam, SweepSummary, SweepView } from '../../api';
import { AuthImg } from './blobs';
import { useIncognitoHere } from './incognito';
import { JobAudio, JobThumb, JobVideo } from './media';
import { errorText, randomSeed } from './util';
import type { Body, Job } from './util';
import './compare.css';

/**
 * Compare mode of the image, sound and video forms: one to two axes (seeds, prompt variants, steps, guidance), one job
 * per cell through the normal queue (`POST /v1/sweeps`), and a labelled grid to pick the keepers from.
 */

export const COMPARE_OFF: CompareDraft = { on: false, axes: [{ param: 'seed', text: '' }] };

const PARAM_ICON: Record<SweepParam, ReactNode> = {
  seed: <Dices size={13} />,
  prompt: <Type size={13} />,
  steps: <Footprints size={13} />,
  guidance: <Gauge size={13} />,
};
const PARAM_HINT: Record<SweepParam, string> = {
  seed: 'Same settings, different luck: each seed is a new take.',
  prompt: 'One prompt per line; everything else stays the same.',
  steps: 'More steps trade time for detail.',
  guidance: 'How closely the result follows the prompt.',
};

/** Values worth trying first, per kind and setting. */
const PRESETS: Record<SweepKind, Partial<Record<SweepParam, string>>> = {
  image: { steps: '2, 4, 8' },
  sound: { steps: '20, 40, 80', guidance: '2, 4, 7' },
  video: { steps: '4, 8, 16', guidance: '1, 3, 5' },
};

const randomSeeds = (n: number): string => Array.from({ length: n }, () => randomSeed()).join(', ');

/** The axes of a draft ready for the server, or why not (shared with the desktop app). */
export const draftAxes = sweepDraftAxes;
export type { AxisDraft, CompareDraft };

/** A small picture of the grid that will be made: one tile per cell. */
function GridPreview({ cols, rows, labels }: { cols: number; rows: number; labels: [string, string | null] }) {
  const reduce = useReducedMotionConfig();
  const tiles = Array.from({ length: cols * rows }, (_, i) => i);
  return (
    <div className="st-cmp__preview" aria-label={`${cols} by ${rows} grid, ${cols * rows} cells`} role="img">
      <div className="st-cmp__tiles" style={{ gridTemplateColumns: `repeat(${cols}, 1fr)` }}>
        {tiles.map((i) => (
          <motion.span key={`${cols}x${rows}-${i}`} className="st-cmp__tile" initial={reduce ? false : { scale: 0.4, opacity: 0 }} animate={{ scale: 1, opacity: 1 }} transition={{ delay: i * 0.018, type: 'spring', stiffness: 420, damping: 26 }} />
        ))}
      </div>
      <div className="st-cmp__sum">
        <b className="mp-num">{cols} × {rows} = {cols * rows}</b>
        <span>{labels[0]}{labels[1] ? ` across, ${labels[1]} down` : ' side by side'}</span>
      </div>
    </div>
  );
}

function AxisEditor({ kind, axis, index, other, onChange, onRemove, prompt, seed }: {
  kind: SweepKind; axis: AxisDraft; index: number; other: SweepParam | null; onChange: (a: AxisDraft) => void; onRemove?: () => void; prompt: string; seed: string;
}) {
  const id = useId();
  const fields = SWEEP_FIELDS[kind];
  const params = (Object.keys(fields) as SweepParam[]).filter((p) => p !== other);
  const field = fields[axis.param];
  const pick = (param: SweepParam) => {
    const text = param === 'prompt' ? (prompt.trim() ? `${prompt.trim()}\n` : '') : param === 'seed' ? randomSeeds(4) : (PRESETS[kind][param] ?? '');
    onChange({ param, text });
  };
  const start = Number(seed) || 1;
  return (
    <div className="st-cmp__axis">
      <div className="st-cmp__axis-head">
        <span className="st-cmp__axis-icon" aria-hidden>{index === 0 ? <Columns3 size={14} /> : <Rows3 size={14} />}</span>
        <b>{index === 0 ? 'Columns' : 'Rows'}</b>
        {onRemove && (
          <IconButton type="button" size="sm" variant="ghost" label="Remove the rows" onClick={onRemove}><X size={14} aria-hidden /></IconButton>
        )}
      </div>
      <Segmented size="sm" aria-label={index === 0 ? 'What the columns compare' : 'What the rows compare'} value={axis.param} onChange={pick} options={params.map((p) => ({ value: p, label: fields[p]?.label ?? p, icon: PARAM_ICON[p] }))} />
      {axis.param === 'prompt' ? (
        <Field label="Prompts" htmlFor={id} hint={`${PARAM_HINT.prompt} Up to ${SWEEP_MAX_VALUES}.`}>
          <Textarea id={id} rows={3} value={axis.text} placeholder={'a fox in the snow\na fox in the rain'} onChange={(e) => onChange({ ...axis, text: e.target.value })} />
        </Field>
      ) : (
        <Field label={`${field?.label ?? axis.param} values`} htmlFor={id} hint={`${PARAM_HINT[axis.param]} Commas or ranges, e.g. 1, 2, 5-7.`}>
          <div className="st-cmp__vals">
            <Input id={id} className="mp-num" value={axis.text} placeholder={axis.param === 'seed' ? '7, 42, 1234' : (PRESETS[kind][axis.param] ?? '')} onChange={(e) => onChange({ ...axis, text: e.target.value })} />
            {axis.param === 'seed' && (
              <>
                <Tooltip content="Four random seeds">
                  <IconButton type="button" label="Four random seeds" onClick={() => onChange({ ...axis, text: randomSeeds(4) })}><Shuffle size={15} aria-hidden /></IconButton>
                </Tooltip>
                <Tooltip content={`Count up from ${start}`}>
                  <IconButton type="button" label={`Four seeds counting up from ${start}`} onClick={() => onChange({ ...axis, text: `${start}-${start + 3}` })}><ListOrdered size={15} aria-hidden /></IconButton>
                </Tooltip>
              </>
            )}
          </div>
        </Field>
      )}
    </div>
  );
}

/** The Compare switch and its axis editors, placed in a form under the main settings. */
export function ComparePanel({ kind, value, onChange, prompt, seed, noun, onOpenGrid }: {
  kind: SweepKind; value: CompareDraft; onChange: (d: CompareDraft) => void; prompt: string; seed: string; noun: string; onOpenGrid: (id: string) => void;
}) {
  const reduce = useReducedMotionConfig();
  const plan = useMemo(() => (value.on ? draftAxes(kind, value) : null), [kind, value]);
  const [cols, rows] = value.axes;
  const setAxis = (i: number, a: AxisDraft) => onChange({ ...value, axes: value.axes.map((x, n) => (n === i ? a : x)) });
  const turn = (on: boolean) => {
    const first = value.axes[0] as AxisDraft;
    onChange({ ...value, on, axes: on && !first.text.trim() ? [{ ...first, text: first.param === 'seed' ? randomSeeds(4) : first.text }, ...value.axes.slice(1)] : value.axes });
  };
  const addRows = () => {
    const used = value.axes[0]?.param;
    const param = (Object.keys(SWEEP_FIELDS[kind]) as SweepParam[]).find((p) => p !== used && p !== 'prompt') ?? 'prompt';
    onChange({ ...value, axes: [value.axes[0] as AxisDraft, { param, text: param === 'seed' ? randomSeeds(2) : (PRESETS[kind][param] ?? '') }] });
  };
  return (
    <div className={`st-cmp${value.on ? ' is-on' : ''}`} data-testid="studio-compare">
      <Switch
        checked={value.on}
        onChange={turn}
        label={<span className="st-cmp__switch"><IconTile icon={LayoutGrid} size="xs" tone="var(--st-kind, var(--mp-violet))" variant={value.on ? 'solid' : 'soft'} /> Compare mode</span>}
        description={`Try several seeds, prompts${SWEEP_FIELDS[kind].guidance ? ', steps or guidance' : ' or steps'} side by side: one ${noun} per cell, up to ${SWEEP_MAX_CELLS}, shown as a labelled grid.`}
      />
      <AnimatePresence initial={false}>
        {value.on && cols && (
          <motion.div className="st-cmp__body" initial={reduce ? { opacity: 0 } : { height: 0, opacity: 0 }} animate={reduce ? { opacity: 1 } : { height: 'auto', opacity: 1 }} exit={reduce ? { opacity: 0 } : { height: 0, opacity: 0 }} transition={{ duration: 0.24, ease: [0.2, 0.8, 0.2, 1] }}>
            <div className="st-cmp__in">
              <AxisEditor kind={kind} axis={cols} index={0} other={rows?.param ?? null} onChange={(a) => setAxis(0, a)} prompt={prompt} seed={seed} />
              {rows ? (
                <AxisEditor kind={kind} axis={rows} index={1} other={cols.param} onChange={(a) => setAxis(1, a)} onRemove={() => onChange({ ...value, axes: [cols] })} prompt={prompt} seed={seed} />
              ) : (
                <Button type="button" variant="ghost" size="sm" icon={<Rows3 size={14} />} onClick={addRows}>Add rows (a second setting)</Button>
              )}
              {plan && 'error' in plan ? (
                <p className="st-cmp__err" role="status">{plan.error}</p>
              ) : plan ? (
                <GridPreview cols={plan.cols} rows={plan.rows} labels={[SWEEP_FIELDS[kind][cols.param]?.label.toLowerCase() ?? cols.param, rows ? (SWEEP_FIELDS[kind][rows.param]?.label.toLowerCase() ?? rows.param) : null]} />
              ) : null}
              <p className="st-hint">Every cell is a normal job in the queue. Grids wait behind single jobs, and you can have up to 16 cells waiting at once.</p>
              <RecentGrids kind={kind} onOpen={onOpenGrid} />
            </div>
          </motion.div>
        )}
      </AnimatePresence>
    </div>
  );
}

/** A short "seed × steps" for a grid. */
const axesLabel = (axes: SweepAxis[]): string => axes.map((a) => `${a.values.length} ${a.param === 'guidance' ? 'guidance' : a.param === 'prompt' ? 'prompts' : a.param === 'seed' ? 'seeds' : 'steps'}`).join(' × ');

function RecentGrids({ kind, onOpen }: { kind: SweepKind; onOpen: (id: string) => void }) {
  const incognito = useIncognitoHere();
  const q = useQuery(['studio-sweeps', kind, incognito ?? 'library'], (signal) => api.sweeps.list({ kind, limit: 6 }, { signal }));
  const grids = q.data?.sweeps ?? [];
  if (!grids.length) return null;
  return (
    <div className="st-cmp__recent">
      <span className="st-cmp__recent-title"><History size={13} aria-hidden /> Recent grids</span>
      <div className="st-cmp__recent-list">
        {grids.map((g: SweepSummary) => (
          <button key={g.id} type="button" className="st-cmp__recent-item" onClick={() => onOpen(g.id)} title={g.prompt ?? undefined}>
            <span className="st-cmp__recent-cover">
              {g.cover ? <AuthImg src={kind === 'image' ? api.jobs.urls.imageThumb(g.cover) : api.jobs.urls.assetThumb(g.cover)} alt="" fallback={<LayoutGrid size={16} aria-hidden />} /> : <LayoutGrid size={16} aria-hidden />}
            </span>
            <span className="st-cmp__recent-text">
              <b className="mp-truncate">{g.prompt ?? 'Grid'}</b>
              <small>{axesLabel(g.axes)} · {g.finished}/{g.cells} done</small>
            </span>
          </button>
        ))}
      </div>
    </div>
  );
}

// ------------------------------------------------------------------ the grid

const isBusy = (job: Job): boolean => job.state === 'queued' || job.state === 'loading' || job.state === 'running';

function CellStatus({ job }: { job: Job }) {
  const pct = Math.round(job.progress * 100);
  const [icon, text] =
    job.state === 'running' ? [<LoaderCircle key="r" size={20} className="st-cmp__spin" />, `${pct}%`]
    : job.state === 'loading' ? [<LoaderCircle key="l" size={20} className="st-cmp__spin" />, 'Loading model']
    : job.state === 'queued' ? [<Clock3 key="q" size={20} />, job.queue_position ? `In queue · #${job.queue_position}` : 'In queue']
    : job.state === 'failed' ? [<CircleX key="f" size={20} />, 'Failed']
    : [<Ban key="c" size={20} />, 'Cancelled'];
  return (
    <div className={`st-cmp__status st-cmp__status--${job.state}`} title={job.error?.message ?? undefined}>
      {icon}
      <span>{text}</span>
      {job.state === 'running' && <i className="st-cmp__bar" style={{ width: `${pct}%` }} aria-hidden />}
    </div>
  );
}

function CellMedia({ job }: { job: Job }) {
  if (job.state !== 'succeeded') return <CellStatus job={job} />;
  if (job.kind === 'sound') return <div className="st-cmp__audio"><JobAudio job={job} compact /></div>;
  if (job.kind === 'video') return <JobVideo job={job} />;
  return <JobThumb job={job} className="st-cmp__img" />;
}

function GridCell({ cell, kept, onToggle }: { cell: SweepCell; kept: boolean; onToggle: () => void }) {
  const job = cell.job as Job;
  const done = job.state === 'succeeded';
  return (
    <motion.figure layout className={`st-cmp__cell${kept ? ' is-kept' : ''}`} data-testid="compare-cell" initial={{ opacity: 0, scale: 0.96 }} animate={{ opacity: 1, scale: 1 }}>
      <div className={`st-cmp__media st-cmp__media--${job.kind}`}>
        <CellMedia job={job} />
      </div>
      <figcaption>
        <span className="st-cmp__label mp-truncate" title={cell.label}>{cell.label}</span>
        <button type="button" className={`st-cmp__keep${kept ? ' is-on' : ''}`} aria-pressed={kept} disabled={!done} onClick={onToggle} title={done ? (kept ? 'Kept: click to let it go' : 'Keep this one') : 'Only finished cells can be kept'}>
          <Check size={13} aria-hidden /> {kept ? 'Kept' : 'Keep'}
        </button>
      </figcaption>
    </motion.figure>
  );
}

/** Column and row headers plus the cells, placed by their position (a deleted cell leaves a gap). */
function GridTable({ view, keep, toggle }: { view: SweepView; keep: ReadonlySet<string>; toggle: (id: string) => void }) {
  const [cols, rows] = view.axes as [SweepAxis, SweepAxis | undefined];
  const nRows = rows?.values.length ?? 1;
  const at = new Map(view.cells.map((c) => [`${c.x}:${c.y}`, c]));
  const head = (axis: SweepAxis, v: SweepAxis['values'][number]): string => (axis.param === 'prompt' ? String(v) : `${SWEEP_FIELDS[view.kind][axis.param]?.label ?? axis.param} ${v}`);
  return (
    <div className="st-cmp__grid" style={{ gridTemplateColumns: `${rows ? 'minmax(70px, 120px) ' : ''}repeat(${cols.values.length}, minmax(120px, 1fr))` }}>
      {rows && <span className="st-cmp__corner" aria-hidden><Rows3 size={13} /> / <Columns3 size={13} /></span>}
      {cols.values.map((v, x) => (
        <span key={`c${x}`} className="st-cmp__colhead mp-truncate" title={head(cols, v)}>{PARAM_ICON[cols.param]} {head(cols, v)}</span>
      ))}
      {Array.from({ length: nRows }, (_, y) => (
        <FragmentRow key={`r${y}`}>
          {rows && <span className="st-cmp__rowhead" title={head(rows, rows.values[y] as SweepAxis['values'][number])}>{PARAM_ICON[rows.param]} <span className="mp-truncate">{head(rows, rows.values[y] as SweepAxis['values'][number])}</span></span>}
          {cols.values.map((_, x) => {
            const cell = at.get(`${x}:${y}`);
            return cell ? <GridCell key={cell.job.id} cell={cell} kept={keep.has(cell.job.id)} onToggle={() => toggle(cell.job.id)} /> : <span key={`g${x}:${y}`} className="st-cmp__gone"><Trash2 size={14} aria-hidden /> removed</span>;
          })}
        </FragmentRow>
      ))}
    </div>
  );
}
const FragmentRow = ({ children }: { children: ReactNode }) => <>{children}</>;

/**
 * The labelled grid of one comparison, refreshed while cells are still running. Pick the keepers and delete the rest,
 * or delete the whole grid.
 */
export function CompareGridDialog({ id, onClose }: { id: string | null; onClose: () => void }) {
  const toast = useToast();
  const incognito = useIncognitoHere();
  const [keep, setKeep] = useState<ReadonlySet<string>>(new Set());
  const [confirm, setConfirm] = useState<'others' | 'all' | null>(null);
  const [lastId, setLastId] = useState<string | null>(null);
  if (id !== lastId) {
    setLastId(id);
    setKeep(new Set());
  }
  const [settled, setSettled] = useState(false);
  // Polled while a cell is still waiting or running; a finished grid is read once.
  const q = useQuery(['studio-sweep', id ?? '', incognito ?? 'library'], (signal) => api.sweeps.get(id as string, { signal }), { enabled: !!id, ...(settled ? {} : { refreshMs: 2500 }) });
  const view = q.data && q.data.id === id ? q.data : null;
  const running = view ? view.cells.filter((c) => isBusy(c.job as Job)).length : 0;
  const nowSettled = !!view && running === 0;
  if (nowSettled !== settled) setSettled(nowSettled);
  const toggle = (jobId: string) => setKeep((k) => {
    const next = new Set(k);
    if (next.has(jobId)) next.delete(jobId); else next.add(jobId);
    return next;
  });
  const succeeded = view ? view.cells.filter((c) => c.job.state === 'succeeded').map((c) => c.job.id) : [];
  const others = view ? view.cells.length - keep.size : 0;

  const tidy = async () => {
    if (!id || !confirm) return;
    try {
      const result = confirm === 'all' ? await api.sweeps.remove(id) : await api.sweeps.keep(id, [...keep]);
      const gone = result.deleted.length + result.cancelled.length;
      toast.toast({ tone: 'ok', title: confirm === 'all' ? 'Grid deleted' : `Kept ${result.kept.length}, deleted ${gone}`, description: result.cancelled.length ? `${result.cancelled.length} unfinished cell${result.cancelled.length === 1 ? ' was' : 's were'} cancelled first.` : undefined });
      invalidateQueries('studio-jobs');
      invalidateQueries('studio-sweeps');
      invalidateQueries('studio-picker-images');
      if (confirm === 'all') onClose(); else void q.refetch();
    } catch (e) {
      toast.toast({ tone: 'danger', title: 'Could not tidy the grid', description: errorText(e) });
    }
    setConfirm(null);
  };

  const prompt = view?.cells[0]?.job.params['prompt'];
  return (
    <>
      <Dialog
        open={!!id}
        onClose={onClose}
        width={1100}
        className="st-cmp-dialog"
        title={<span className="st-cmp__title"><LayoutGrid size={18} aria-hidden /> Comparison grid</span>}
        description={view ? `${axesLabel(view.axes)} · ${view.finished} of ${view.planned} finished${running ? ` · ${running} still working` : ''}${typeof prompt === 'string' ? ` · "${prompt.length > 70 ? `${prompt.slice(0, 68)}…` : prompt}"` : ''}` : 'Loading the grid…'}
        footer={(
          <div className="st-cmp__foot">
            <Button variant="ghost" icon={<Trash2 size={15} />} onClick={() => setConfirm('all')} disabled={!view}>Delete whole grid</Button>
            <span className="st-cmp__foot-gap" />
            {succeeded.length > 0 && (
              <Button variant="ghost" size="sm" icon={<Check size={14} />} onClick={() => setKeep(keep.size === succeeded.length ? new Set() : new Set(succeeded))}>
                {keep.size === succeeded.length ? 'Keep none' : 'Keep all finished'}
              </Button>
            )}
            <Button variant="gold" icon={<Grid2x2Check size={16} />} disabled={!view || keep.size === 0 || others === 0} onClick={() => setConfirm('others')} data-testid="compare-keep">
              {keep.size ? `Keep ${keep.size}, delete ${others} other${others === 1 ? '' : 's'}` : 'Pick the ones to keep'}
            </Button>
          </div>
        )}
      >
        {q.error && !view ? (
          <p className="st-cmp__err">{errorText(q.error)}</p>
        ) : !view ? (
          <Skeleton height={260} radius={14} />
        ) : (
          <GridTable view={view} keep={keep} toggle={toggle} />
        )}
      </Dialog>
      <ConfirmDialog
        open={!!confirm}
        onClose={() => setConfirm(null)}
        onConfirm={tidy}
        danger
        confirmLabel={confirm === 'all' ? 'Delete the grid' : `Delete ${others}`}
        title={confirm === 'all' ? 'Delete every cell of this grid?' : `Keep ${keep.size} and delete the other ${others}?`}
        description={confirm === 'all' ? 'All its results are removed from the server; unfinished cells are cancelled first. This cannot be undone.' : 'The cells you did not keep are removed from the server; unfinished ones are cancelled first. The kept ones stay in your gallery. This cannot be undone.'}
      />
    </>
  );
}

/**
 * Compare mode for a form: the panel, the grid dialog and the submit. `submit` resolves true when the grid was queued
 * (the created jobs go to the queue through `adopt`).
 */
export function useCompareMode(kind: SweepKind, adopt: (make: () => Promise<Job[]>) => Promise<boolean>) {
  const [draft, setDraft] = useState<CompareDraft>(COMPARE_OFF);
  const [grid, setGrid] = useState<string | null>(null);
  const plan = useMemo(() => (draft.on ? draftAxes(kind, draft) : null), [kind, draft]);
  const cells = plan && !('error' in plan) ? plan.cols * plan.rows : 0;
  const submit = async (make: () => Body | Promise<Body>): Promise<boolean> => {
    if (!plan) return false;
    return adopt(async () => {
      if ('error' in plan) throw new Error(plan.error);
      const request = await make();
      const made = await api.sweeps.create({ kind, request, axes: plan.axes });
      setGrid(made.id);
      invalidateQueries('studio-sweeps');
      return made.jobs as Job[];
    });
  };
  return {
    on: draft.on,
    cells,
    submit,
    panel: (props: { prompt: string; seed: string; noun: string }) => <ComparePanel kind={kind} value={draft} onChange={setDraft} onOpenGrid={setGrid} {...props} />,
    dialog: <CompareGridDialog id={grid} onClose={() => setGrid(null)} />,
    label: (noun: string) => (cells ? `Compare ${cells} ${noun}${cells === 1 ? '' : 's'}` : 'Compare'),
    icon: <LayoutGrid size={17} />,
  };
}
