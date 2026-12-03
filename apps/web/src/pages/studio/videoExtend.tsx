/**
 * "Extend this clip" and "join clips" in the Video studio (server: generators/video-extend.ts, docs/VIDEO-EXTEND.md).
 *
 *  - `useVideoExtend` gives the Studio its two actions (extend, join) and the dialog that asks how to extend.
 *  - `ClipSequence` is the drawer section: the run of clips this one belongs to as a film strip, with "Extend" and
 *    "Join into one video".
 *  - `SequenceTag` is the small "Part 2" tag on a gallery card.
 */
import { useCallback, useEffect, useMemo, useState, type ReactNode } from 'react';
import { motion } from 'motion/react';
import { ChevronRight, Clapperboard, Combine, FastForward, Film, ImageDown, Layers, Link2, Rabbit, Sparkles, Timer, Turtle, Waves } from 'lucide-react';
import { Button, Callout, Dialog, Field, Segmented, Skeleton, Slider, Switch, Textarea, Tooltip, formatSeconds, useToast } from '@moonpie/ui';
import { VIDEO_EXTEND_OVERLAP, VIDEO_JOIN_LIMITS, extendInfoOf, videoFramesFor } from '@moonpie/shared';
import type { VideoExtendMode, VideoExtendRequest } from '@moonpie/shared';
import { api, invalidateQueries, useQuery } from '../../api';
import { AuthImg } from './blobs';
import { errorText, promptOf, titleOf } from './util';
import type { Job } from './util';
import './videoExtend.css';

const FPS = 16;

/** Is this a finished clip that can be extended (or joined)? */
export const canExtend = (job: Job): boolean => job.kind === 'video' && job.state === 'succeeded';

/** "Part 2" of a run, or null for a clip that does not continue another one. */
export function partOf(job: Job): number | null {
  const info = extendInfoOf(job.params);
  return info ? info.index + 1 : null;
}

// ---------------------------------------------------------------- the frame diagram

/**
 * A small picture of what the new clip starts with: the end of the old clip (left) and the start of the new one
 * (right), with the frames carried over lit up in both.
 */
export function HandoverDiagram({ mode, overlap }: { mode: VideoExtendMode; overlap: number }) {
  const kept = mode === 'smooth' ? overlap : 1;
  const cells = 7;
  const w = 18;
  const gap = 4;
  const strip = (x0: number, lit: (i: number) => boolean, label: string) => (
    <g>
      <rect x={x0 - 4} y={8} width={cells * (w + gap) + 4} height={34} rx={6} className="st-xt-dg__reel" />
      {Array.from({ length: cells }, (_, i) => (
        <rect key={i} x={x0 + i * (w + gap)} y={14} width={w} height={22} rx={3} className={lit(i) ? 'st-xt-dg__cell is-lit' : 'st-xt-dg__cell'} />
      ))}
      <text x={x0 + (cells * (w + gap)) / 2 - 2} y={58} textAnchor="middle" className="st-xt-dg__label">{label}</text>
    </g>
  );
  const left = 6;
  const right = left + cells * (w + gap) + 46;
  return (
    <svg className="st-xt-dg" viewBox={`0 0 ${right + cells * (w + gap) + 6} 64`} role="img" aria-label={kept === 1 ? 'The last frame of this clip becomes the first frame of the next' : `The last ${kept} frames of this clip become the first ${kept} frames of the next`}>
      {strip(left, (i) => i >= cells - kept, 'this clip ends')}
      <path d={`M ${left + cells * (w + gap) + 6} 25 h 28`} className="st-xt-dg__arrow" markerEnd="url(#st-xt-head)" />
      <defs>
        <marker id="st-xt-head" viewBox="0 0 10 10" refX="8" refY="5" markerWidth="6" markerHeight="6" orient="auto-start-reverse">
          <path d="M 0 0 L 10 5 L 0 10 z" className="st-xt-dg__head" />
        </marker>
      </defs>
      {strip(right, (i) => i < kept, 'next clip starts')}
    </svg>
  );
}

// ---------------------------------------------------------------- the dialog

interface ExtendDialogProps {
  job: Job | null;
  onClose: () => void;
  onSubmit: (job: Job, body: VideoExtendRequest) => Promise<string | null>;
}

const MODES: { id: VideoExtendMode; icon: ReactNode; title: string; hint: string }[] = [
  { id: 'last_frame', icon: <ImageDown size={20} />, title: 'From the last frame', hint: 'The final picture of this clip is the first picture of the next. Works with any clip.' },
  { id: 'smooth', icon: <Waves size={20} />, title: 'Smooth continuation', hint: 'The next clip starts with the last few frames, so movement and speed carry on without a jolt.' },
];

export function ExtendDialog({ job, onClose, onSubmit }: ExtendDialogProps) {
  const [mode, setMode] = useState<VideoExtendMode>('last_frame');
  const [overlap, setOverlap] = useState<number>(VIDEO_EXTEND_OVERLAP.default);
  const [prompt, setPrompt] = useState('');
  const [seconds, setSeconds] = useState(5);
  const [quality, setQuality] = useState<'fast' | 'quality'>('quality');
  const [error, setError] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  useEffect(() => {
    if (!job) return;
    setPrompt(promptOf(job));
    const s = Number(job.params['seconds']);
    setSeconds(Number.isFinite(s) && s >= 1 ? Math.min(5, Math.round(s)) : 5);
    setQuality(job.params['quality'] === 'fast' ? 'fast' : 'quality');
    setError(null);
  }, [job]);
  const frames = videoFramesFor(seconds);
  const kept = mode === 'smooth' ? overlap : 1;
  const save = async () => {
    if (!job) return;
    if (prompt.trim().length < 2) { setError('Say what happens next (at least 2 characters).'); return; }
    setBusy(true);
    const failure = await onSubmit(job, { mode, ...(mode === 'smooth' ? { overlap } : {}), prompt: prompt.trim(), seconds, quality });
    setBusy(false);
    if (failure) setError(failure);
    else onClose();
  };
  return (
    <Dialog
      open={!!job}
      onClose={onClose}
      width={600}
      title={<span className="st-xt-title"><FastForward size={18} aria-hidden /> Extend this clip</span>}
      description={job ? <>A new clip that picks up where <b>{titleOf(job)}</b> ends. It is linked to this one, so you can join them into one video later.</> : undefined}
      footer={<><Button variant="ghost" onClick={onClose}>Cancel</Button><Button variant="primary" icon={<FastForward size={15} />} loading={busy} onClick={() => void save()} data-testid="extend-submit">Extend clip</Button></>}
    >
      <form className="st-xt" onSubmit={(e) => { e.preventDefault(); void save(); }}>
        <div className="st-xt-modes" role="radiogroup" aria-label="How the next clip starts">
          {MODES.map((m) => (
            <button key={m.id} type="button" role="radio" aria-checked={mode === m.id} data-testid={`extend-mode-${m.id}`} className={`st-xt-mode${mode === m.id ? ' is-on' : ''}`} onClick={() => setMode(m.id)}>
              <span className="st-xt-mode__icon" aria-hidden>{m.icon}</span>
              <b>{m.title}</b>
              <small>{m.hint}</small>
            </button>
          ))}
        </div>

        <HandoverDiagram mode={mode} overlap={overlap} />

        {mode === 'smooth' && (
          <Field label={<span className="st-xt-label"><Layers size={14} aria-hidden /> Frames to carry over</span>} hint="More frames keep the motion steadier; fewer leave the model more room to change things.">
            <Slider value={overlap} onChange={setOverlap} min={VIDEO_EXTEND_OVERLAP.min} max={VIDEO_EXTEND_OVERLAP.max} format={(v) => `${v} frames`} aria-label="Frames to carry over" />
          </Field>
        )}

        <Field label={<span className="st-xt-label"><Sparkles size={14} aria-hidden /> What happens next</span>} error={error ?? undefined} hint={`${prompt.length} / 2000`}>
          <Textarea rows={3} value={prompt} maxLength={2000} invalid={!!error} onChange={(e) => { setPrompt(e.target.value); setError(null); }} placeholder="The camera keeps following as…" />
        </Field>

        <div className="st-xt-row">
          <Field label={<span className="st-xt-label"><Timer size={14} aria-hidden /> Length</span>}>
            <Slider value={seconds} onChange={setSeconds} min={1} max={5} format={(v) => `${v} s`} aria-label="Length in seconds" />
          </Field>
          <Field label="Quality">
            <Segmented value={quality} onChange={setQuality} aria-label="Quality" options={[{ value: 'fast', label: 'Fast', icon: <Rabbit size={14} /> }, { value: 'quality', label: 'Quality', icon: <Turtle size={14} /> }]} />
          </Field>
        </div>
        <p className="st-xt-note">
          <Film size={13} aria-hidden /> {frames} frames at {FPS} fps; {kept === 1 ? 'the first one is' : `the first ${kept} are`} taken from this clip. Same size and shape as this clip.
        </p>
      </form>
    </Dialog>
  );
}

// ---------------------------------------------------------------- the drawer section

interface SequenceProps {
  job: Job;
  canWrite: boolean;
  onExtend?: (job: Job) => void;
  onJoin?: (ids: string[], trim: boolean) => Promise<unknown>;
  onOpen?: (id: string) => void;
}

function Poster({ clip }: { clip: Job }) {
  return <AuthImg src={clip.has_thumb || clip.state === 'succeeded' ? (clip.poster_url ?? api.jobs.urls.poster(clip.id)) : null} alt="" loading="lazy" draggable={false} fallback={<span className="st-seq__blank" aria-hidden><Clapperboard size={18} /></span>} />;
}

/** The run of clips this one belongs to, as a film strip, plus "Extend" and "Join". */
export function ClipSequence({ job, canWrite, onExtend, onJoin, onOpen }: SequenceProps) {
  const q = useQuery(['video-sequence', job.id], (signal) => api.studio.videoExtend.sequence(job.id, { signal }), { enabled: canExtend(job) });
  const [trim, setTrim] = useState(true);
  const [joining, setJoining] = useState(false);
  const clips = q.data?.clips ?? [];
  const chain = q.data?.chain ?? [job.id];
  const chainClips = useMemo(() => chain.map((id) => clips.find((c) => c.id === id)).filter((c): c is NonNullable<typeof c> => !!c), [chain, clips]);
  const next = clips.filter((c) => !chain.includes(c.id));
  const joinable = chainClips.filter((c) => c.state === 'succeeded').length === chainClips.length && chainClips.length >= VIDEO_JOIN_LIMITS.min && chainClips.length <= VIDEO_JOIN_LIMITS.max;
  const total = chainClips.reduce((s, c) => s + (Number(c.params['seconds']) || 0), 0);
  if (!canExtend(job)) return null;
  const join = async () => {
    if (!onJoin) return;
    setJoining(true);
    try { await onJoin(chain, trim); } finally { setJoining(false); }
  };
  return (
    <section className="st-dr__sec st-seq" data-testid="clip-sequence">
      <h5 className="mp-eyebrow"><Film size={12} aria-hidden /> Sequence</h5>
      {q.loading && !q.data ? (
        <Skeleton height={86} radius={12} />
      ) : (
        <>
          <ol className="st-seq__strip" aria-label="Clips in this sequence, in order">
            {chainClips.map((clip, i) => {
              const info = extendInfoOf(clip.params);
              return (
                <motion.li key={clip.id} className={`st-seq__item${clip.id === job.id ? ' is-on' : ''}`} initial={{ opacity: 0, y: 6 }} animate={{ opacity: 1, y: 0 }} transition={{ delay: i * 0.05 }}>
                  {i > 0 && (
                    <Tooltip content={info?.mode === 'smooth' ? `Smooth: carries over ${info.overlap} frames` : 'Starts from the last frame'}>
                      <span className="st-seq__link" aria-hidden>{info?.mode === 'smooth' ? <Waves size={13} /> : <Link2 size={13} />}<ChevronRight size={13} /></span>
                    </Tooltip>
                  )}
                  <button type="button" className="st-seq__clip" onClick={() => onOpen?.(clip.id)} disabled={clip.id === job.id || !onOpen} aria-current={clip.id === job.id ? 'true' : undefined} aria-label={`Part ${i + 1}: ${titleOf(clip)}`}>
                    <Poster clip={clip} />
                    <span className="st-seq__n">{i + 1}</span>
                  </button>
                </motion.li>
              );
            })}
            {next.map((clip) => (
              <li key={clip.id} className="st-seq__item st-seq__item--next">
                <span className="st-seq__link" aria-hidden><ChevronRight size={13} /></span>
                <button type="button" className="st-seq__clip" onClick={() => onOpen?.(clip.id)} disabled={!onOpen} aria-label={`Continuation: ${titleOf(clip)}`}>
                  <Poster clip={clip} />
                  <span className="st-seq__n"><FastForward size={10} /></span>
                </button>
              </li>
            ))}
          </ol>
          <p className="st-seq__sum">
            {chainClips.length > 1 ? <>Part <b>{chain.indexOf(job.id) + 1}</b> of a run of {chainClips.length} clips{total ? `, about ${formatSeconds(total)} in all` : ''}.</> : 'This clip starts a run. Extend it to add the next part.'}
            {next.length > 0 && <> {next.length === 1 ? 'One clip continues' : `${next.length} clips continue`} from here.</>}
          </p>
          {q.error && <Callout tone="warn" title="Could not load the sequence">{errorText(q.error)}</Callout>}
          {canWrite && (
            <div className="st-seq__acts">
              {onExtend && <Button size="sm" variant="primary" icon={<FastForward size={14} />} onClick={() => onExtend(job)} data-testid="extend-open">Extend this clip</Button>}
              {onJoin && chainClips.length > 1 && (
                <Tooltip content={joinable ? `One new video from parts 1 to ${chainClips.length}` : `Join works on ${VIDEO_JOIN_LIMITS.min} to ${VIDEO_JOIN_LIMITS.max} finished clips`}>
                  <span>
                    <Button size="sm" variant="outline" icon={<Combine size={14} />} disabled={!joinable} loading={joining} onClick={() => void join()} data-testid="join-open">Join {chainClips.length} clips</Button>
                  </span>
                </Tooltip>
              )}
              {onJoin && chainClips.length > 1 && <Switch checked={trim} onChange={setTrim} label="Smooth the seams" description="Drop the frames each part repeats from the one before" />}
            </div>
          )}
        </>
      )}
    </section>
  );
}

/** The "Part 2" tag of a continuation on its gallery card. */
export function SequenceTag({ job }: { job: Job }) {
  const part = partOf(job);
  const joined = job.op === 'join' || job.params['mode'] === 'joined';
  if (joined) {
    const n = Array.isArray((job.params['joined'] as { ids?: unknown } | undefined)?.ids) ? ((job.params['joined'] as { ids: unknown[] }).ids.length) : null;
    return <span className="st-seq-tag st-seq-tag--joined" title="Made by joining clips"><Combine size={11} aria-hidden /> {n ? `${n} clips joined` : 'Joined'}</span>;
  }
  if (!part) return null;
  const smooth = extendInfoOf(job.params)?.mode === 'smooth';
  return <span className="st-seq-tag" title={smooth ? 'Continues another clip smoothly' : 'Continues another clip from its last frame'}>{smooth ? <Waves size={11} aria-hidden /> : <FastForward size={11} aria-hidden />} Part {part}</span>;
}

// ---------------------------------------------------------------- the Studio's hook

interface HookOptions {
  /** The Studio's create path: tracks the new jobs and says so. */
  adopt: (make: () => Promise<Job[]>) => Promise<string | null>;
  /** Put a job into the gallery (a joined video is finished at once). */
  track: (jobs: Job[]) => void;
  /** Incognito session of this tab, or null. */
  session: string | null;
  openJob: (id: string) => void;
}

/** The Studio's video actions and the dialog they open. */
export function useVideoExtend({ adopt, track, session, openJob }: HookOptions) {
  const toast = useToast();
  const [target, setTarget] = useState<Job | null>(null);
  const extend = useCallback((job: Job) => setTarget(job), []);
  const submit = useCallback((job: Job, body: VideoExtendRequest) => adopt(async () => {
    const made = await api.studio.videoExtend.extend(job.id, body, { incognito: session });
    invalidateQueries((k) => k.includes('video-sequence'));
    return made.jobs;
  }), [adopt, session]);
  const join = useCallback(async (ids: string[], trim: boolean) => {
    try {
      const made = await api.studio.videoExtend.join({ ids, trim_overlap: trim });
      track([made]);
      invalidateQueries((k) => k.includes('video-sequence'));
      toast.toast({ tone: 'ok', title: `${ids.length} clips joined`, description: titleOf(made) });
      openJob(made.id);
    } catch (e) {
      toast.toast({ tone: 'danger', title: 'Could not join the clips', description: errorText(e) });
    }
  }, [track, toast, openJob]);
  const dialog = <ExtendDialog job={target} onClose={() => setTarget(null)} onSubmit={submit} />;
  return { extend, join, dialog };
}

