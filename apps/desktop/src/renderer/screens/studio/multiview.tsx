/**
 * "Make side and back views first" of the 3D form, as in the web Studio (apps/web/src/pages/studio/multiview3d.tsx):
 * the image model draws the object from other sides, the user keeps, remakes or drops each view, then TRELLIS.2 builds
 * one model from all of them (`multidiffusion`). The chain is @moonpie/shared `multiview.ts`; here it runs through
 * main (`studio.create`, `studio.job`), and pictures for the 3D request are `moonpie-job:<id>` references main fills in.
 */
import { useCallback, useEffect, useId, useReducer, useRef, useState } from 'react';
import { ArrowLeft, ArrowRight, Check, CheckCheck, CircleAlert, Eye, RefreshCw, Rotate3d, RotateCcw, Scissors, Undo2, X } from 'lucide-react';
import { Button, Callout, Field, Input, Meter, Spinner, Switch } from '@moonpie/ui';
import {
  MULTIVIEW_ANGLES, MULTIVIEW_MAX_SUBJECT, keptJobIds, multiviewReducer, multiviewSize, multiviewSummary, orderAngles, prepareMultiviewImages, runMultiviewView,
} from '@moonpie/shared';
import type { JobView, MultiviewAngleId, MultiviewPrepareStep, MultiviewRef, MultiviewSummary, MultiviewTransport, MultiviewView } from '@moonpie/shared';
import { call, errorMessage } from '../../lib/ipc';
import { JobThumb } from './JobThumb';
import { SourceThumb, randomSeed, type ImgSource } from './parts';
import '@moonpie/ui/studio/multiview.css';

const created = (made: JobView & { jobs?: JobView[] }): JobView => made.jobs?.[0] ?? made;

/** The chain through main. Main does not take abort signals; the chain stops reading jobs when the form goes away. */
export const desktopMultiviewTransport: MultiviewTransport = {
  image: async (body) => created(await call('studio.create', { kind: 'image', body: { ...body } })),
  cutout: async (body) => created(await call('studio.create', { kind: 'cutout', body: { ...body } })),
  job: (jobId) => call('studio.job', { jobId }),
  async picture(ref: MultiviewRef) {
    if (ref.image) return ref.image;
    if (ref.jobId) return `moonpie-job:${ref.jobId}`;
    throw new Error('That picture is no longer available.');
  },
};

export const refOf = (s: ImgSource): MultiviewRef => (s.jobId ? { jobId: s.jobId } : s.dataUrl ? { image: s.dataUrl } : {});
const isAbort = (e: unknown) => e instanceof Error && e.name === 'AbortError';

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
  build(source: ImgSource, frontIsCutout: boolean, submit: (images: string[]) => Promise<boolean>): Promise<boolean>;
  reset(): void;
}

export function useMultiviewChain(t: MultiviewTransport = desktopMultiviewTransport): MultiviewChain {
  const [views, dispatch] = useReducer(multiviewReducer, []);
  const [phase, setPhase] = useState<MultiviewPhase>('setup');
  const [step, setStep] = useState<MultiviewPrepareStep | null>(null);
  const [error, setError] = useState<string | null>(null);
  const ctl = useRef<AbortController | null>(null);
  const run = useRef<{ ref: MultiviewRef; subject: string; name: string; seed: number } | null>(null);
  const attempts = useRef<Partial<Record<MultiviewAngleId, number>>>({});
  useEffect(() => () => ctl.current?.abort(), []);

  const signal = () => {
    if (!ctl.current || ctl.current.signal.aborted) ctl.current = new AbortController();
    return ctl.current.signal;
  };
  const make = useCallback(
    (angle: MultiviewAngleId, attempt: number) => {
      const r = run.current;
      if (!r) return;
      attempts.current[angle] = attempt;
      void runMultiviewView(t, angle, attempt, r.ref, { subject: r.subject, seed: r.seed, name: r.name, ...multiviewSize() }, dispatch, { signal: signal(), errorText: errorMessage }).catch((e: unknown) => {
        if (!isAbort(e)) setError(errorMessage(e));
      });
    },
    [t],
  );

  return {
    phase,
    views,
    summary: multiviewSummary(views),
    step,
    error,
    start(source, angles, o) {
      const ordered = orderAngles(angles);
      if (!ordered.length) return setError('Pick at least one view to make.');
      const ref = refOf(source);
      if (!ref.jobId && !ref.image) return setError('Add the picture to make views of.');
      setError(null);
      run.current = { ref, subject: o.subject, name: o.name || source.name.replace(/\.[a-z0-9]+$/i, ''), seed: randomSeed() };
      attempts.current = {};
      dispatch({ type: 'start', angles: ordered });
      setPhase('views');
      for (const angle of ordered) make(angle, 0);
    },
    retry(angle) {
      dispatch({ type: 'retry', angle });
      make(angle, (attempts.current[angle] ?? 0) + 1);
    },
    keep: (angle) => dispatch({ type: 'keep', angle }),
    drop: (angle) => dispatch({ type: 'drop', angle }),
    keepAll: () => dispatch({ type: 'keepAll' }),
    async build(source, frontIsCutout, submit) {
      setError(null);
      setPhase('building');
      try {
        const images = await prepareMultiviewImages(t, { front: { ...refOf(source), name: source.name }, frontIsCutout, views: keptJobIds(views) }, { signal: signal(), errorText: errorMessage, onStep: setStep });
        const ok = await submit(images);
        if (ok) {
          dispatch({ type: 'reset' });
          setPhase('setup');
          run.current = null;
        } else setPhase('views');
        return ok;
      } catch (e) {
        if (isAbort(e)) return false;
        setError(errorMessage(e));
        setPhase('views');
        return false;
      } finally {
        setStep(null);
      }
    },
    reset() {
      ctl.current?.abort();
      ctl.current = null;
      run.current = null;
      dispatch({ type: 'reset' });
      setPhase('setup');
      setError(null);
      setStep(null);
    },
  };
}

const ANGLE_ICON: Record<MultiviewAngleId, typeof ArrowRight> = { side: ArrowRight, back: RotateCcw, three_quarter: Rotate3d, other_side: ArrowLeft };
const labelOf = (a: MultiviewAngleId) => MULTIVIEW_ANGLES.find((x) => x.id === a)?.label ?? a;

export function MultiviewSetup({ angles, onAngles, subject, onSubject, frontIsCutout, onFrontIsCutout, source }: {
  angles: MultiviewAngleId[];
  onAngles: (a: MultiviewAngleId[]) => void;
  subject: string;
  onSubject: (s: string) => void;
  frontIsCutout: boolean;
  onFrontIsCutout: (v: boolean) => void;
  source: ImgSource | null;
}) {
  const id = useId();
  const toggle = (a: MultiviewAngleId) => onAngles(orderAngles(angles.includes(a) ? angles.filter((x) => x !== a) : [...angles, a]));
  return (
    <div className="mv-setup" data-testid="multiview-setup">
      <div className="mv-diagram" aria-hidden>
        <div className="mv-diagram__front">
          {source ? <SourceThumb source={source} /> : <Eye size={20} />}
          <small>Front</small>
        </div>
        <ArrowRight size={16} className="mv-diagram__arrow" />
        <div className="mv-diagram__slots">
          {orderAngles(angles).map((a) => {
            const Icon = ANGLE_ICON[a];
            return (
              <span key={a} className="mv-diagram__slot">
                <Icon size={16} />
                <small>{labelOf(a)}</small>
              </span>
            );
          })}
        </div>
        <ArrowRight size={16} className="mv-diagram__arrow" />
        <div className="mv-diagram__cube">
          <Rotate3d size={22} />
          <small>3D</small>
        </div>
      </div>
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

export function MultiviewReview({ chain, source }: { chain: MultiviewChain; source: ImgSource }) {
  const { views, summary, phase, step } = chain;
  const busy = phase === 'building';
  return (
    <div className="mv-review" data-testid="multiview-review">
      <div className="mv-review__head">
        <b>Check the views</b>
        <span className="mp-dim">
          {summary.kept + 1} of {views.length + 1} pictures kept
        </span>
        {summary.ready > 1 && !busy && (
          <Button size="sm" variant="ghost" icon={<CheckCheck size={14} />} onClick={chain.keepAll}>
            Keep all
          </Button>
        )}
        <Button size="sm" variant="ghost" icon={<Undo2 size={14} />} onClick={chain.reset} disabled={busy} title="Throw these views away and change the settings">
          Start over
        </Button>
      </div>
      <ul className="mv-grid">
        <li className="mv-tile is-kept is-front">
          <div className="mv-tile__pic">
            <SourceThumb source={source} />
          </div>
          <span className="mv-tile__label">
            <Eye size={13} aria-hidden /> Front · yours
          </span>
        </li>
        {views.map((v) => {
          const Icon = ANGLE_ICON[v.angle];
          const shows = v.jobId && v.status !== 'making' && v.status !== 'failed';
          return (
            <li key={v.angle} className={`mv-tile is-${v.status}`} data-testid={`multiview-view-${v.angle}`}>
              <div className="mv-tile__pic">
                {shows && v.jobId ? (
                  <JobThumb key={v.jobId} jobId={v.jobId} kind="image" hasThumb alt={`${labelOf(v.angle)} view`} />
                ) : v.status === 'failed' ? (
                  <span className="mv-tile__fail">
                    <CircleAlert size={22} aria-hidden />
                  </span>
                ) : (
                  <span className="mv-tile__wait">
                    <Spinner size={20} />
                    <Meter {...(v.progress ? { value: v.progress } : {})} label="Progress" />
                  </span>
                )}
                {v.status === 'kept' && (
                  <span className="mv-tile__badge" aria-label="Kept">
                    <Check size={13} />
                  </span>
                )}
                {v.attempt > 0 && <span className="mv-tile__try mp-num">#{v.attempt + 1}</span>}
              </div>
              <span className="mv-tile__label">
                <Icon size={13} aria-hidden /> {labelOf(v.angle)}
                {v.status === 'dropped' ? ' · left out' : ''}
              </span>
              {v.status === 'failed' && <small className="mv-tile__err">{v.error}</small>}
              <div className="mv-tile__acts">
                {(v.status === 'ready' || (v.status === 'dropped' && v.jobId && !v.error)) && (
                  <button type="button" className="mv-act mv-act--keep" onClick={() => chain.keep(v.angle)} disabled={busy} title="Use this view for the 3D model">
                    <Check size={14} />
                    <span>Keep</span>
                  </button>
                )}
                {v.status !== 'making' && (
                  <button type="button" className="mv-act" onClick={() => chain.retry(v.angle)} disabled={busy} title="Draw this view again with a new seed">
                    <RefreshCw size={14} />
                    <span>Again</span>
                  </button>
                )}
                {v.status !== 'making' && v.status !== 'dropped' && (
                  <button type="button" className="mv-act mv-act--drop" onClick={() => chain.drop(v.angle)} disabled={busy} title="Leave this view out of the 3D model">
                    <X size={14} />
                    <span>Drop</span>
                  </button>
                )}
              </div>
            </li>
          );
        })}
      </ul>
      {busy && step && (
        <div className="mv-step" aria-live="polite">
          <Scissors size={14} aria-hidden />
          <span>
            Removing backgrounds · {step.done} of {step.total}
          </span>
          <Meter value={step.total ? step.done / step.total : 0} label="Backgrounds removed" />
        </div>
      )}
      {!busy && summary.reason && <p className="sd-hint mv-reason">{summary.reason}</p>}
      {chain.error && (
        <Callout tone="danger" title="That did not work">
          {chain.error}
        </Callout>
      )}
    </div>
  );
}
