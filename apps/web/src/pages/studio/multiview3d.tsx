/**
 * "Make side and back views first" of the 3D form: the image model draws the object from other sides (reference
 * editing), the user keeps, remakes or drops each view, then TRELLIS.2 builds one model from all of them
 * (`multidiffusion`). The chain itself lives in @moonpie/shared (multiview.ts) and runs over the existing routes, so
 * scopes, owner checks and incognito apply as they do for the forms.
 */
import { useCallback, useEffect, useId, useReducer, useRef, useState } from 'react';
import { AnimatePresence, motion } from 'motion/react';
import { ArrowLeft, ArrowRight, Check, CheckCheck, CircleAlert, Eye, RefreshCw, Rotate3d, RotateCcw, Scissors, Undo2, X } from 'lucide-react';
import { Button, Callout, Field, Input, Meter, Spinner, Switch } from '@moonpie/ui';
import {
  MULTIVIEW_ANGLES, MULTIVIEW_MAX_SUBJECT, keptJobIds, multiviewReducer, multiviewSize, multiviewSummary, orderAngles, prepareMultiviewImages, runMultiviewView,
} from '@moonpie/shared';
import type { MultiviewAngleId, MultiviewPrepareStep, MultiviewRef, MultiviewSummary, MultiviewTransport, MultiviewView } from '@moonpie/shared';
import { api, isAbortError } from '../../api';
import { AuthImg } from './blobs';
import { SourceThumb } from './formParts';
import type { ImgSource } from './formParts';
import { errorText, fileToDataUrl, randomSeed } from './util';
import '@moonpie/ui/studio/multiview.css';

/** The routes the chain uses, called the way the forms call them (the page's incognito session applies). */
export const webMultiviewTransport: MultiviewTransport = {
  image: (body, signal) => api.studio.image(body, signal ? { signal } : undefined),
  cutout: (body, signal) => api.studio.cutout(body, signal ? { signal } : undefined),
  job: (id, signal) => api.jobs.get(id, signal ? { signal } : undefined),
  async picture(ref: MultiviewRef, signal) {
    if (ref.image) return ref.image;
    if (!ref.jobId) throw new Error('That picture is no longer available.');
    return fileToDataUrl(await api.jobs.blob(api.jobs.urls.result(ref.jobId), signal ? { signal } : undefined));
  },
};

export const refOf = (s: ImgSource): MultiviewRef => (s.jobId ? { jobId: s.jobId } : s.dataUrl ? { image: s.dataUrl } : {});

export type MultiviewPhase = 'setup' | 'views' | 'building';

export interface MultiviewChain {
  phase: MultiviewPhase;
  views: MultiviewView[];
  summary: MultiviewSummary;
  step: MultiviewPrepareStep | null;
  error: string | null;
  start(source: ImgSource, angles: readonly MultiviewAngleId[], o: { subject: string; name: string }): void;
  retry(angle: MultiviewAngleId): void;
  keep(angle: MultiviewAngleId): void;
  drop(angle: MultiviewAngleId): void;
  keepAll(): void;
  /** Cuts out the pictures and hands them to `submit` (front first). Resolves true when the 3D job was queued. */
  build(source: ImgSource, frontIsCutout: boolean, submit: (images: string[]) => Promise<boolean>): Promise<boolean>;
  reset(): void;
}

/** State and steps of the chain. Leaving the form stops following the jobs; the server keeps making them. */
export function useMultiviewChain(t: MultiviewTransport = webMultiviewTransport): MultiviewChain {
  const [views, dispatch] = useReducer(multiviewReducer, []);
  const [phase, setPhase] = useState<MultiviewPhase>('setup');
  const [step, setStep] = useState<MultiviewPrepareStep | null>(null);
  const [error, setError] = useState<string | null>(null);
  const ctl = useRef<AbortController | null>(null);
  const run = useRef<{ ref: MultiviewRef; subject: string; name: string; seed: number; size: { width: number; height: number } } | null>(null);
  const attempts = useRef<Partial<Record<MultiviewAngleId, number>>>({});
  useEffect(() => () => ctl.current?.abort(), []);

  const signal = () => {
    if (!ctl.current || ctl.current.signal.aborted) ctl.current = new AbortController();
    return ctl.current.signal;
  };
  const make = useCallback((angle: MultiviewAngleId, attempt: number) => {
    const r = run.current;
    if (!r) return;
    attempts.current[angle] = attempt;
    void runMultiviewView(t, angle, attempt, r.ref, { subject: r.subject, seed: r.seed, name: r.name, ...r.size }, dispatch, { signal: signal(), errorText }).catch((e: unknown) => {
      if (!isAbortError(e)) setError(errorText(e));
    });
  }, [t]);

  const start: MultiviewChain['start'] = (source, angles, o) => {
    const ordered = orderAngles(angles);
    if (!ordered.length) { setError('Pick at least one view to make.'); return; }
    const ref = refOf(source);
    if (!ref.jobId && !ref.image) { setError('Add the picture to make views of.'); return; }
    setError(null);
    run.current = { ref, subject: o.subject, name: o.name || source.name.replace(/\.[a-z0-9]+$/i, ''), seed: randomSeed(), size: multiviewSize() };
    attempts.current = {};
    dispatch({ type: 'start', angles: ordered });
    setPhase('views');
    for (const angle of ordered) make(angle, 0);
  };

  const retry = (angle: MultiviewAngleId) => {
    const next = (attempts.current[angle] ?? 0) + 1;
    dispatch({ type: 'retry', angle });
    make(angle, next);
  };

  const build: MultiviewChain['build'] = async (source, frontIsCutout, submit) => {
    const ids = keptJobIds(views);
    setError(null);
    setPhase('building');
    try {
      const images = await prepareMultiviewImages(t, { front: { ...refOf(source), name: source.name }, frontIsCutout, views: ids }, { signal: signal(), errorText, onStep: setStep });
      // Uploads were already data URLs; a gallery front picture that needed no cut-out is fetched by `picture`.
      const ok = await submit(images);
      if (ok) { dispatch({ type: 'reset' }); setPhase('setup'); run.current = null; }
      else setPhase('views');
      return ok;
    } catch (e) {
      if (isAbortError(e)) return false;
      setError(errorText(e));
      setPhase('views');
      return false;
    } finally {
      setStep(null);
    }
  };

  const reset = () => {
    ctl.current?.abort();
    ctl.current = null;
    run.current = null;
    dispatch({ type: 'reset' });
    setPhase('setup');
    setError(null);
    setStep(null);
  };

  return {
    phase, views, summary: multiviewSummary(views), step, error, start, retry, reset, build,
    keep: (angle) => dispatch({ type: 'keep', angle }),
    drop: (angle) => dispatch({ type: 'drop', angle }),
    keepAll: () => dispatch({ type: 'keepAll' }),
  };
}

const ANGLE_ICON: Record<MultiviewAngleId, typeof ArrowRight> = { side: ArrowRight, back: RotateCcw, three_quarter: Rotate3d, other_side: ArrowLeft };

/** Before the views exist: which sides to draw, what the object is, whether the picture is a cut-out already. */
export function MultiviewSetup({ angles, onAngles, subject, onSubject, frontIsCutout, onFrontIsCutout, source }: {
  angles: MultiviewAngleId[]; onAngles: (a: MultiviewAngleId[]) => void; subject: string; onSubject: (s: string) => void;
  frontIsCutout: boolean; onFrontIsCutout: (v: boolean) => void; source: ImgSource | null;
}) {
  const id = useId();
  const toggle = (a: MultiviewAngleId) => onAngles(orderAngles(angles.includes(a) ? angles.filter((x) => x !== a) : [...angles, a]));
  return (
    <div className="mv-setup" data-testid="multiview-setup">
      <MultiviewDiagram source={source} angles={angles} />
      <Field label="Views to make" hint="The image model draws the same object from these sides. You check each one before the 3D model is made.">
        <div className="mv-angles" role="group" aria-label="Views to make">
          {MULTIVIEW_ANGLES.map((a) => {
            const Icon = ANGLE_ICON[a.id];
            const on = angles.includes(a.id);
            return (
              <button key={a.id} type="button" className={`mv-angle${on ? ' is-on' : ''}`} aria-pressed={on} title={a.hint} onClick={() => toggle(a.id)}>
                <Icon size={15} aria-hidden />
                <span>{a.label}</span>
                {on && <Check size={12} className="mv-angle__tick" aria-hidden />}
              </button>
            );
          })}
        </div>
      </Field>
      <Field label="What is it?" optional htmlFor={id} hint="A few words help the image model keep the object right, e.g. “red leather armchair”.">
        <Input id={id} value={subject} maxLength={MULTIVIEW_MAX_SUBJECT} placeholder="Read from the picture" onChange={(e) => onSubject(e.target.value)} />
      </Field>
      {source && !source.jobId && (
        <Switch checked={frontIsCutout} onChange={onFrontIsCutout} label="My picture already has no background" description="Off: the server removes the background of your picture too before the 3D step." />
      )}
    </div>
  );
}

/** Front picture, an arrow, and a slot per chosen side: what the option is about to do, at a glance. */
function MultiviewDiagram({ source, angles }: { source: ImgSource | null; angles: MultiviewAngleId[] }) {
  return (
    <div className="mv-diagram" aria-hidden>
      <div className="mv-diagram__front">{source ? <SourceThumb source={source} /> : <Eye size={20} />}<small>Front</small></div>
      <ArrowRight size={16} className="mv-diagram__arrow" />
      <div className="mv-diagram__slots">
        {orderAngles(angles).map((a) => {
          const Icon = ANGLE_ICON[a];
          return <span key={a} className="mv-diagram__slot"><Icon size={16} /><small>{MULTIVIEW_ANGLES.find((x) => x.id === a)?.label}</small></span>;
        })}
      </div>
      <ArrowRight size={16} className="mv-diagram__arrow" />
      <div className="mv-diagram__cube"><Rotate3d size={22} /><small>3D</small></div>
    </div>
  );
}

const thumbOf = (jobId: string) => api.jobs.urls.imageThumb(jobId);

/** The views being made and checked: keep, make again or drop each one. */
export function MultiviewReview({ chain, source }: { chain: MultiviewChain; source: ImgSource }) {
  const { views, summary, phase, step } = chain;
  const busy = phase === 'building';
  return (
    <div className="mv-review" data-testid="multiview-review">
      <div className="mv-review__head">
        <b>Check the views</b>
        <span className="mp-dim">{summary.kept + 1} of {views.length + 1} pictures kept</span>
        {summary.ready > 1 && !busy && <Button size="sm" variant="ghost" icon={<CheckCheck size={14} />} onClick={chain.keepAll}>Keep all</Button>}
        <Button size="sm" variant="ghost" icon={<Undo2 size={14} />} onClick={chain.reset} disabled={busy} title="Throw these views away and change the settings">Start over</Button>
      </div>
      <ul className="mv-grid">
        <li className="mv-tile is-kept is-front">
          <div className="mv-tile__pic"><SourceThumb source={source} /></div>
          <span className="mv-tile__label"><Eye size={13} aria-hidden /> Front · yours</span>
        </li>
        <AnimatePresence initial={false}>
          {views.map((v) => <ViewTile key={v.angle} view={v} chain={chain} busy={busy} />)}
        </AnimatePresence>
      </ul>
      {busy && step && (
        <div className="mv-step" aria-live="polite">
          <Scissors size={14} aria-hidden />
          <span>Removing backgrounds · {step.done} of {step.total}</span>
          <Meter value={step.total ? step.done / step.total : 0} label="Backgrounds removed" />
        </div>
      )}
      {!busy && summary.reason && <p className="st-hint mv-reason">{summary.reason}</p>}
      {chain.error && <Callout tone="danger" title="That did not work">{chain.error}</Callout>}
    </div>
  );
}

function ViewTile({ view, chain, busy }: { view: MultiviewView; chain: MultiviewChain; busy: boolean }) {
  const angle = MULTIVIEW_ANGLES.find((a) => a.id === view.angle);
  const Icon = ANGLE_ICON[view.angle];
  const shows = view.jobId && view.status !== 'making' && view.status !== 'failed';
  return (
    <motion.li layout initial={{ opacity: 0, scale: 0.9 }} animate={{ opacity: 1, scale: 1 }} exit={{ opacity: 0, scale: 0.9 }} className={`mv-tile is-${view.status}`} data-testid={`multiview-view-${view.angle}`}>
      <div className="mv-tile__pic">
        {shows && view.jobId ? (
          <AuthImg src={thumbOf(view.jobId)} alt={`${angle?.label} view`} fallback={<Spinner size={18} />} />
        ) : view.status === 'failed' ? (
          <span className="mv-tile__fail"><CircleAlert size={22} aria-hidden /></span>
        ) : (
          <span className="mv-tile__wait"><Spinner size={20} /><Meter {...(view.progress ? { value: view.progress } : {})} label="Progress" /></span>
        )}
        {view.status === 'kept' && <span className="mv-tile__badge" aria-label="Kept"><Check size={13} /></span>}
        {view.attempt > 0 && <span className="mv-tile__try mp-num" title="Made again">#{view.attempt + 1}</span>}
      </div>
      <span className="mv-tile__label"><Icon size={13} aria-hidden /> {angle?.label}{view.status === 'dropped' ? ' · left out' : ''}</span>
      {view.status === 'failed' && <small className="mv-tile__err">{view.error}</small>}
      <div className="mv-tile__acts">
        {(view.status === 'ready' || (view.status === 'dropped' && view.jobId && !view.error)) && (
          <button type="button" className="mv-act mv-act--keep" onClick={() => chain.keep(view.angle)} disabled={busy} title="Use this view for the 3D model"><Check size={14} /><span>Keep</span></button>
        )}
        {view.status !== 'making' && (
          <button type="button" className="mv-act" onClick={() => chain.retry(view.angle)} disabled={busy} title="Draw this view again with a new seed"><RefreshCw size={14} /><span>Again</span></button>
        )}
        {view.status !== 'making' && view.status !== 'dropped' && (
          <button type="button" className="mv-act mv-act--drop" onClick={() => chain.drop(view.angle)} disabled={busy} title="Leave this view out of the 3D model"><X size={14} /><span>Drop</span></button>
        )}
      </div>
    </motion.li>
  );
}

