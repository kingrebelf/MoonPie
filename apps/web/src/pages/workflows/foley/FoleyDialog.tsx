/**
 * "Add sound" (Foley, docs/FOLEY.md): the cue sheet the vision model proposed for a clip, ticked, edited and dragged
 * into place, then made into a new clip next to the silent one. On a sounded clip the same dialog changes its sheet:
 * redo one cue, move cues, set levels (heard at once in the preview from the sounds the clip already has).
 */
import { useCallback, useEffect, useMemo, useRef, useState, type PointerEvent as ReactPointerEvent } from 'react';
import { AudioLines, Eye, ListChecks, Plus, RefreshCw, RotateCcw, Trash2, VolumeX } from 'lucide-react';
import { Badge, Button, Callout, Checkbox, Dialog, DialogClose, IconButton, Input, Select, Skeleton, Tooltip, formatSeconds, useToast } from '@moonpie/ui';
import { FOLEY_ENGINES, FOLEY_LIMITS, dbToGain, type FoleyEngine, type FoleyOptions, type FoleyProposal, type JobView } from '@moonpie/shared';
import { api, invalidateQueries, useQuery } from '../../../api';
import { foleyApi } from '../../../api/endpoints/workflows-media';
import { loadBlobUrl, useBlobUrl } from '../../studio/blobs';
import { errorText } from '../../studio/util';
import type { WorkflowTarget } from '../media-host';
import { addRow, cueTime, dbLabel, engineFor, keptRows, moveCue, rowsFromCues, setCueTimes, sheetProblem, stretchCue, summarise, timelineTicks, toRequest, type CueRow } from './model';
import './foley.css';

const ENGINE_TONE: Record<FoleyEngine, 'ok' | 'info' | 'gold'> = { moss: 'ok', sa3: 'info', ace: 'gold' };

interface PreviewCue {
  id: string;
  url: string;
  start: number;
  end: number;
  gain_db: number;
  enabled: boolean;
}

/** Plays a sounded clip's cues along with its (muted) picture at the levels on screen, so a change is heard before it is saved. */
function useCuePreview(video: HTMLVideoElement | null, cues: PreviewCue[], masterDb: number): void {
  const audios = useRef(new Map<string, HTMLAudioElement>());
  const live = useRef({ cues, masterDb });
  live.current = { cues, masterDb };
  const urls = cues.map((cue) => `${cue.id}=${cue.url}`).join('|');
  useEffect(() => {
    let gone = false;
    for (const cue of live.current.cues) {
      if (audios.current.has(cue.id)) continue;
      void loadBlobUrl(cue.url).then((src) => {
        if (gone || audios.current.has(cue.id)) return;
        const audio = new Audio(src);
        audio.preload = 'auto';
        audios.current.set(cue.id, audio);
      }).catch(() => undefined);
    }
    return () => {
      gone = true;
    };
  }, [urls]);
  useEffect(() => {
    if (!video) return undefined;
    const players = audios.current;
    const sync = (): void => {
      const t = video.currentTime;
      for (const cue of live.current.cues) {
        const audio = players.get(cue.id);
        if (!audio) continue;
        const inside = cue.enabled && !video.paused && t >= cue.start && t < cue.end;
        audio.volume = Math.max(0, Math.min(1, dbToGain(cue.gain_db + live.current.masterDb)));
        if (inside) {
          const want = t - cue.start;
          if (Math.abs(audio.currentTime - want) > 0.25) audio.currentTime = want;
          if (audio.paused) void audio.play().catch(() => undefined);
        } else if (!audio.paused) audio.pause();
      }
      for (const [id, audio] of players) if (!live.current.cues.some((cue) => cue.id === id) && !audio.paused) audio.pause();
    };
    const events = ['play', 'pause', 'seeked', 'timeupdate', 'ended'] as const;
    for (const name of events) video.addEventListener(name, sync);
    return () => {
      for (const name of events) video.removeEventListener(name, sync);
      for (const audio of players.values()) audio.pause();
    };
  }, [video]);
}

/** The clip: a real video where there is one (the mock answers with a picture), reporting its element and time. */
function ClipPane({ jobId, muted, onVideo, onTime }: { jobId: string; muted: boolean; onVideo: (el: HTMLVideoElement | null) => void; onTime: (t: number) => void }) {
  const media = useBlobUrl(api.jobs.urls.video(jobId));
  const poster = useBlobUrl(api.jobs.urls.poster(jobId));
  const still = media.blob?.type.startsWith('image/') ? media.src : null;
  if (media.error) return <div className="fo-clip fo-clip--blank">Could not load the clip: {errorText(media.error)}</div>;
  if (still) return <div className="fo-clip"><img src={still} alt="" /></div>;
  if (!media.src) return <div className="fo-clip">{poster.src ? <img src={poster.src} alt="" /> : <Skeleton height={220} radius={14} />}</div>;
  return (
    <div className="fo-clip">
      {/* eslint-disable-next-line jsx-a11y/media-has-caption */}
      <video ref={onVideo} src={media.src} {...(poster.src ? { poster: poster.src } : {})} controls loop playsInline muted={muted} onTimeUpdate={(e) => onTime(e.currentTarget.currentTime)} data-testid="foley-video" />
    </div>
  );
}

/** One lane per cue; a bar is dragged to move it, its right edge to stretch it; arrow keys do the same. */
function Timeline({ rows, duration, playhead, onChange }: { rows: CueRow[]; duration: number; playhead: number; onChange: (index: number, row: CueRow) => void }) {
  const track = useRef<HTMLDivElement | null>(null);
  const drag = useRef<{ index: number; x: number; row: CueRow; edge: boolean } | null>(null);
  const begin = (index: number, edge: boolean) => (e: ReactPointerEvent<HTMLElement>) => {
    e.preventDefault();
    e.stopPropagation();
    (e.currentTarget as HTMLElement).setPointerCapture(e.pointerId);
    drag.current = { index, x: e.clientX, row: rows[index] as CueRow, edge };
  };
  const move = (e: ReactPointerEvent<HTMLElement>): void => {
    const d = drag.current;
    const width = track.current?.clientWidth ?? 0;
    if (!d || !width) return;
    const delta = ((e.clientX - d.x) / width) * duration;
    onChange(d.index, d.edge ? stretchCue(d.row, delta, duration) : moveCue(d.row, delta, duration));
  };
  const end = (): void => {
    drag.current = null;
  };
  const key = (index: number) => (e: React.KeyboardEvent): void => {
    if (e.key !== 'ArrowLeft' && e.key !== 'ArrowRight') return;
    e.preventDefault();
    const step = (e.key === 'ArrowLeft' ? -1 : 1) * (e.shiftKey ? 1 : 0.1);
    const row = rows[index] as CueRow;
    onChange(index, e.altKey ? stretchCue(row, step, duration) : moveCue(row, step, duration));
  };
  const ticks = timelineTicks(duration);
  return (
    <div className="fo-tl" data-testid="foley-timeline">
      <div className="fo-tl__track" ref={track}>
        {rows.map((row, index) => (
          <div key={row.id} className="fo-tl__lane">
            <div
              role="slider" tabIndex={0} aria-label={`${row.description || 'Cue'}: starts at ${cueTime(row.start)} seconds`} aria-valuemin={0} aria-valuemax={Math.round(duration * 10) / 10} aria-valuenow={row.start}
              className={`fo-tl__bar fo-tl__bar--${row.engine}${row.enabled ? '' : ' is-off'}`} data-testid="foley-bar" data-cue={row.id}
              style={{ left: `${(row.start / duration) * 100}%`, width: `${Math.max(1.2, ((row.end - row.start) / duration) * 100)}%` }}
              onPointerDown={begin(index, false)} onPointerMove={move} onPointerUp={end} onPointerCancel={end} onKeyDown={key(index)}
              title={`${row.description || 'Cue'} · ${cueTime(row.start)} to ${cueTime(row.end)} s. Drag to move; drag the right edge to change its length.`}
            >
              <span className="fo-tl__edge" onPointerDown={begin(index, true)} onPointerMove={move} onPointerUp={end} onPointerCancel={end} aria-hidden />
            </div>
          </div>
        ))}
        <div className="fo-tl__head" style={{ left: `${Math.min(100, (playhead / duration) * 100)}%` }} aria-hidden />
      </div>
      <div className="fo-tl__ticks" aria-hidden>
        {ticks.map((t) => <span key={t} style={{ left: `${(t / duration) * 100}%` }}>{t}{t === 0 || t + (ticks[1] ?? 1) > duration ? ' s' : ''}</span>)}
      </div>
    </div>
  );
}

function Level({ value, onChange, label, min = FOLEY_LIMITS.gain_db[0], max = FOLEY_LIMITS.gain_db[1], disabled }: { value: number; onChange: (v: number) => void; label: string; min?: number; max?: number; disabled?: boolean }) {
  return (
    <label className="fo-level" title={`${label}: ${dbLabel(value)}`}>
      <input type="range" min={min} max={max} step={1} value={value} disabled={disabled} aria-label={label} onChange={(e) => onChange(Number(e.target.value))} />
      <span className="mp-num">{dbLabel(value)}</span>
    </label>
  );
}

function Body({ target, options, onClose, onMade }: { target: WorkflowTarget; options: FoleyOptions; onClose: () => void; onMade?: ((job: JobView) => void) | undefined }) {
  const toast = useToast();
  const take = options.take;
  const [rows, setRows] = useState<CueRow[]>(() => rowsFromCues(take?.cues ?? options.proposal?.cues ?? []));
  const [seen, setSeen] = useState<Pick<FoleyProposal, 'saw' | 'basis' | 'frames' | 'model' | 'seconds'> | null>(() => (take ? (take.saw ? { saw: take.saw, basis: 'vision', frames: 0, model: null, seconds: 0 } : null) : options.proposal));
  const [master, setMaster] = useState(take?.master_db ?? 0);
  const [original, setOriginal] = useState<number | null>(options.has_audio ? (take?.original_db ?? 0) : null);
  const [looking, setLooking] = useState(false);
  const [lookError, setLookError] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [video, setVideo] = useState<HTMLVideoElement | null>(null);
  const [playhead, setPlayhead] = useState(0);
  const duration = options.duration;

  const look = useCallback(async (refresh: boolean) => {
    setLooking(true);
    setLookError(null);
    try {
      const proposal = await foleyApi.propose(options.source_job_id, refresh);
      setRows(rowsFromCues(proposal.cues));
      setSeen(proposal);
    } catch (e) {
      setLookError(errorText(e));
    } finally {
      setLooking(false);
    }
  }, [options.source_job_id]);
  // A clip nobody looked at yet is looked at as the dialog opens.
  const asked = useRef(false);
  useEffect(() => {
    if (asked.current || take || options.proposal) return;
    asked.current = true;
    void look(false);
  }, [take, options.proposal, look]);

  const installed = useCallback((engine: FoleyEngine) => options.engines.find((e) => e.id === engine)?.installed === true, [options.engines]);
  const kept = useMemo(() => keptRows(rows, take, options.cue_urls), [rows, take, options.cue_urls]);
  const summary = useMemo(() => summarise(rows, kept), [rows, kept]);
  const problem = useMemo(() => (rows.length ? sheetProblem(rows, duration, options.limits.cues, installed) : null), [rows, duration, options.limits.cues, installed]);
  const change = (index: number, row: CueRow): void => setRows((all) => all.map((old, i) => (i === index ? { ...row, engine: engineFor(row, duration) } : old)));
  const patch = (index: number, part: Partial<CueRow>): void => setRows((all) => all.map((old, i) => (i === index ? { ...old, ...part } : old)));

  // The preview of a sounded clip: its kept sounds at the levels on screen (the picture's own track is muted).
  const previewCues = useMemo<PreviewCue[]>(() => (take ? rows.flatMap((row, index) => (kept.has(index) && options.cue_urls[row.id] ? [{ id: row.id, url: options.cue_urls[row.id] as string, start: row.start, end: row.end, gain_db: row.gain_db, enabled: row.enabled }] : [])) : []), [take, rows, kept, options.cue_urls]);
  useCuePreview(take ? video : null, previewCues, master);

  const make = async (): Promise<void> => {
    setBusy(true);
    setError(null);
    try {
      const made = await foleyApi.make(target.id, toRequest(rows, { master_db: master, original_db: options.has_audio ? original : undefined, saw: seen?.saw ?? null }));
      toast.toast({ tone: 'ok', title: summary.toMake ? 'Making the sound' : 'Mixing the sound', description: `“${made.name ?? 'The new clip'}” appears next to the original when it is ready. The original stays as it is.` });
      invalidateQueries('foley');
      onMade?.(made);
      onClose();
    } catch (e) {
      setError(errorText(e));
    } finally {
      setBusy(false);
    }
  };

  const engineOptions = options.engines.map((engine) => ({ value: engine.id, label: `${engine.short}${engine.installed ? '' : ' (not installed)'}`, disabled: !engine.installed }));
  return (
    <div className="fo" data-testid="foley-dialog">
      <div className="fo__left">
        <div className="fo__clipwrap">
          <ClipPane jobId={target.id} muted={!!take} onVideo={setVideo} onTime={setPlayhead} />
          {!take && !options.has_audio && <span className="fo__silent"><VolumeX size={13} aria-hidden /> silent</span>}
        </div>
        {take && <p className="fo__hint">Play the clip to hear the sounds it has at the levels set here. Cues that will be made again are silent until they are made.</p>}
        <section className="fo-saw" aria-live="polite">
          <h4><Eye size={15} aria-hidden /> What it saw</h4>
          {looking ? (
            <><Skeleton height={14} radius={6} /><Skeleton height={14} radius={6} /><p className="fo__hint">Looking at the clip…</p></>
          ) : lookError ? (
            <Callout tone="warn" title="Could not look at the clip" action={<Button size="sm" variant="outline" onClick={() => void look(true)}>Try again</Button>}>{lookError} You can still write the cues yourself.</Callout>
          ) : seen?.saw ? (
            <>
              <p className="fo-saw__text">“{seen.saw}”</p>
              <div className="fo-saw__chips">
                {seen.basis === 'vision' && seen.frames > 0 && <Badge size="sm" tone="accent">{seen.frames} frames read{seen.model ? ` by ${seen.model}` : ''}</Badge>}
                {seen.basis === 'prompt' && <Badge size="sm" tone="warn">Read from the clip's prompt: no model here can see pictures</Badge>}
                {seen.seconds > 0 && <Badge size="sm" tone="neutral">{seen.seconds} s</Badge>}
              </div>
            </>
          ) : (
            <p className="fo__hint">{options.vision.available ? 'Nobody has looked at this clip yet.' : 'No chat model on this server reads pictures; the proposal goes by the prompt that made the clip.'}</p>
          )}
          {!looking && <Button size="sm" variant="ghost" icon={<RefreshCw size={13} />} onClick={() => void look(true)} data-testid="foley-look">{seen ? 'Look again' : 'Look at the clip'}</Button>}
        </section>
      </div>

      <div className="fo__right">
        <header className="fo-sheet__head">
          <h4><ListChecks size={16} aria-hidden /> Cue sheet</h4>
          <Button size="sm" variant="ghost" icon={<Plus size={13} />} disabled={rows.length >= options.limits.cues} onClick={() => setRows((all) => addRow(all, duration))} data-testid="foley-add">Add cue</Button>
        </header>
        {rows.length === 0 && !looking && <p className="fo__hint">No cues yet. Look at the clip, or add your own.</p>}
        <ul className="fo-sheet" data-testid="foley-sheet">
          {rows.map((row, index) => {
            const willKeep = kept.has(index);
            const bad = problem?.row === index;
            return (
              <li key={row.id} className={`fo-cue${row.enabled ? '' : ' is-off'}${bad ? ' is-bad' : ''}`} data-testid="foley-cue" data-cue={row.id}>
                <Checkbox checked={row.enabled} onChange={(on) => patch(index, { enabled: on })} aria-label={`Use ${row.description || 'this cue'}`} />
                <div className="fo-cue__times mp-num">
                  <input type="number" min={0} max={duration} step={0.1} value={row.start} aria-label="Start, seconds" onChange={(e) => change(index, setCueTimes(row, Number(e.target.value), Math.max(row.end, Number(e.target.value) + (row.end - row.start)), duration))} />
                  <span aria-hidden>–</span>
                  <input type="number" min={0} max={duration} step={0.1} value={row.end} aria-label="End, seconds" onChange={(e) => change(index, setCueTimes(row, row.start, Number(e.target.value), duration))} />
                </div>
                <Input className="fo-cue__text" value={row.description} maxLength={FOLEY_LIMITS.description} placeholder="The sound itself: what makes it, near or far" aria-label="Description of the sound" invalid={bad} onChange={(e) => patch(index, { description: e.target.value })} />
                <Select<FoleyEngine> size="sm" value={row.engine} onChange={(engine) => patch(index, { engine })} options={engineOptions} aria-label="Engine" className={`fo-cue__engine fo-cue__engine--${ENGINE_TONE[row.engine]}`} />
                <Level value={row.gain_db} onChange={(gain_db) => patch(index, { gain_db })} label={`Level of ${row.description || 'this cue'}`} disabled={!row.enabled} />
                <div className="fo-cue__acts">
                  {take && row.enabled && (willKeep
                    ? <Tooltip content="Make this one sound again; the others are kept"><Button size="sm" variant="outline" icon={<RotateCcw size={13} />} onClick={() => patch(index, { redo: true })} data-testid="foley-redo">Redo</Button></Tooltip>
                    : <Tooltip content={row.redo ? 'Click to keep the sound it has' : 'Changed or new: its sound will be made'}><button type="button" className="fo-cue__new" disabled={!row.redo} onClick={() => patch(index, { redo: false })}><Badge size="sm" tone="gold">will be made</Badge></button></Tooltip>)}
                  <IconButton size="sm" variant="ghost" label={`Remove ${row.description || 'this cue'}`} onClick={() => setRows((all) => all.filter((_r, i) => i !== index))}><Trash2 size={14} /></IconButton>
                </div>
              </li>
            );
          })}
        </ul>
        {rows.length > 0 && (
          <>
            <p className="fo-tl__label">Drag a cue to move it</p>
            <Timeline rows={rows} duration={duration} playhead={playhead} onChange={change} />
            <div className="fo-mix">
              <span>Master</span>
              <Level value={master} onChange={setMaster} label="Master level" min={FOLEY_LIMITS.master_db[0]} max={FOLEY_LIMITS.master_db[1]} />
              {options.has_audio && (
                <>
                  <Checkbox checked={original !== null} onChange={(on) => setOriginal(on ? 0 : null)} label="Clip's own sound" />
                  {original !== null && <Level value={original} onChange={setOriginal} label="Level of the clip's own sound" />}
                </>
              )}
            </div>
          </>
        )}
        {problem && <p className="fo__problem" role="alert">{problem.message}</p>}
        {error && <Callout tone="danger" title="Could not start">{error}</Callout>}
        <footer className="fo__foot">
          <span className="fo__sum mp-num" data-testid="foley-summary">{summary.label}</span>
          <DialogClose />
          <Button variant="primary" icon={<AudioLines size={15} />} loading={busy} disabled={!rows.length || !!problem || looking} onClick={() => void make()} data-testid="foley-make">{take ? (summary.toMake ? 'Make it' : 'Save new mix') : 'Make it'}</Button>
        </footer>
      </div>
    </div>
  );
}

export interface FoleyDialogProps {
  target: WorkflowTarget | null;
  onClose: () => void;
  /** The new clip's job, as soon as it is queued. */
  onMade?: (job: JobView) => void;
}

export function FoleyDialog({ target, onClose, onMade }: FoleyDialogProps) {
  const q = useQuery(['foley', target?.id ?? ''], (signal) => foleyApi.options(target?.id ?? '', { signal }), { enabled: !!target });
  const options = target && q.data?.job_id === target.id ? q.data : null;
  return (
    <Dialog
      open={!!target} onClose={onClose} width={1080} className="fo-dialog"
      title={<span className="fo-title"><span className="fo-title__icon"><AudioLines size={17} aria-hidden /></span>{options?.take ? 'Change sound' : 'Add sound'}{target && <small> · {target.name}{options?.duration ? ` (${formatSeconds(options.duration)})` : ''}</small>}<Badge size="sm" tone="neutral" outline className="fo-title__badge">Original stays untouched</Badge></span>}
    >
      {!target ? null : q.error ? (
        <Callout tone="danger" title="Could not open this clip">{errorText(q.error)}</Callout>
      ) : !options ? (
        <div className="fo fo--loading"><Skeleton height={260} radius={16} /><Skeleton height={260} radius={16} /></div>
      ) : !options.available ? (
        <Callout tone="warn" title="Sound cannot be added to this clip">{options.reason}</Callout>
      ) : (
        <Body key={`${options.job_id}:${options.take ? 'take' : 'new'}`} target={target} options={options} onClose={onClose} onMade={onMade} />
      )}
    </Dialog>
  );
}

export default FoleyDialog;
