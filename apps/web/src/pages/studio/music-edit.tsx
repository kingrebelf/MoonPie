import { useEffect, useId, useMemo, useRef, useState, type PointerEvent as ReactPointerEvent, type ReactNode } from 'react';
import { motion } from 'motion/react';
import { ArrowLeftToLine, ArrowRightToLine, Disc3, Paintbrush, Pause, Play, Sparkles, StretchHorizontal, WandSparkles, X } from 'lucide-react';
import { Button, Callout, Field, IconButton, Input, Segmented, Slider, Switch, Textarea, Tooltip } from '@moonpie/ui';
import type { MenuEntry } from '@moonpie/ui';
import { MUSIC_EDIT_LABELS, MUSIC_EDIT_MIN_REGION, clockOf, maxExtendSeconds, regionFromFractions } from '@moonpie/shared';
import type { MusicEditMode, MusicEditRequest } from '@moonpie/shared';
import { api, useQuery } from '../../api';
import { useBlobUrl } from './blobs';
import { Disclosure, SeedField, VariationsField } from './formParts';
import { foldPeaks, lyricsOf, songFacts } from './music-edit-model';
import { durationOf, titleOf } from './util';
import type { Job } from './util';
import './music-edit.css';

export { editRequestOf } from './music-edit-model';

/*
 * "Edit song" (POST /v1/music/edit): a finished song made again in part (repaint, with a stretch picked on the
 * waveform), sung in a new style or with new words over the same structure (cover), or made longer (extend).
 */

const MODE_ICON: Record<MusicEditMode, ReactNode> = {
  repaint: <Paintbrush size={18} aria-hidden />,
  cover: <Disc3 size={18} aria-hidden />,
  extend: <StretchHorizontal size={18} aria-hidden />,
};
const MODES: MusicEditMode[] = ['repaint', 'cover', 'extend'];

const str = (v: unknown): string => (typeof v === 'string' ? v : '');

interface WaveProps {
  bars: number[];
  duration: number;
  mode: MusicEditMode;
  region: { start: number; end: number };
  onRegion: (r: { start: number; end: number }) => void;
  extend: { seconds: number; side: 'end' | 'start' };
  playhead: number | null;
}

/** The song's waveform: drag across it to pick the stretch to repaint; for an extension, the new part is drawn. */
function EditWave({ bars, duration, mode, region, onRegion, extend, playhead }: WaveProps) {
  const box = useRef<HTMLDivElement | null>(null);
  const anchor = useRef<number | null>(null);
  const total = mode === 'extend' ? duration + extend.seconds : duration;
  const songShare = total > 0 ? duration / total : 1;
  const songLeft = mode === 'extend' && extend.side === 'start' ? 1 - songShare : 0;
  const frac = (e: ReactPointerEvent<HTMLDivElement>): number => {
    const rect = box.current?.getBoundingClientRect();
    return rect && rect.width > 0 ? Math.min(1, Math.max(0, (e.clientX - rect.left) / rect.width)) : 0;
  };
  const onDown = (e: ReactPointerEvent<HTMLDivElement>) => {
    if (mode !== 'repaint' || duration <= 0) return;
    const at = frac(e);
    const width = box.current?.getBoundingClientRect().width ?? 1;
    const near = 10 / width; // grab a handle within 10 px
    const s = region.start / duration;
    const en = region.end / duration;
    anchor.current = Math.abs(at - s) <= near ? en : Math.abs(at - en) <= near ? s : at;
    e.currentTarget.setPointerCapture(e.pointerId);
    onRegion(regionFromFractions(anchor.current, at, duration));
  };
  const onMove = (e: ReactPointerEvent<HTMLDivElement>) => {
    if (anchor.current === null) return;
    onRegion(regionFromFractions(anchor.current, frac(e), duration));
  };
  const onUp = () => { anchor.current = null; };
  const inRegion = (i: number): boolean => {
    if (mode !== 'repaint') return false;
    const t = ((i + 0.5) / bars.length) * duration;
    return t >= region.start && t <= region.end;
  };
  return (
    <div className={`st-ewave st-ewave--${mode}`} data-testid="music-edit-wave">
      <div ref={box} className="st-ewave__track" onPointerDown={onDown} onPointerMove={onMove} onPointerUp={onUp} onPointerCancel={onUp}
        role={mode === 'repaint' ? 'presentation' : undefined}>
        <div className="st-ewave__song" style={{ left: `${songLeft * 100}%`, width: `${songShare * 100}%` }}>
          {bars.map((v, i) => <i key={i} className={inRegion(i) ? 'is-in' : undefined} style={{ height: `${Math.round(v * 100)}%` }} />)}
        </div>
        {mode === 'repaint' && duration > 0 && (
          <motion.div className="st-ewave__sel" initial={false} animate={{ left: `${(region.start / duration) * 100}%`, width: `${((region.end - region.start) / duration) * 100}%` }} transition={{ type: 'spring', stiffness: 600, damping: 45 }}>
            <span className="st-ewave__handle st-ewave__handle--l" />
            <span className="st-ewave__tag"><Paintbrush size={11} aria-hidden /> {clockOf(region.start)}–{clockOf(region.end)}</span>
            <span className="st-ewave__handle st-ewave__handle--r" />
          </motion.div>
        )}
        {mode === 'extend' && (
          <motion.div className="st-ewave__new" initial={{ opacity: 0 }} animate={{ opacity: 1, left: `${(extend.side === 'start' ? 0 : songShare) * 100}%`, width: `${(1 - songShare) * 100}%` }}>
            <Sparkles size={14} aria-hidden /> <span>+{Math.round(extend.seconds)} s new</span>
          </motion.div>
        )}
        {mode === 'cover' && <div className="st-ewave__cover"><Disc3 size={16} aria-hidden /> Same structure, new sound</div>}
        {playhead !== null && duration > 0 && <span className="st-ewave__playhead" style={{ left: `${(songLeft + (playhead / duration) * songShare) * 100}%` }} />}
      </div>
      <div className="st-ewave__axis mp-num"><span>0:00</span><span>{clockOf(total)}</span></div>
    </div>
  );
}

export interface SongEditPanelProps {
  song: Job;
  /** The first mode shown (from the song's menu). */
  initialMode?: MusicEditMode;
  /** ACE-Step is installed (null while unknown). */
  available: boolean | null;
  onClose: () => void;
  /** Sends the request; resolves true when the server took it. */
  onEdit: (body: MusicEditRequest) => Promise<boolean>;
}

export function SongEditPanel({ song, initialMode = 'repaint', available, onClose, onEdit }: SongEditPanelProps) {
  const peaksQ = useQuery(['studio-peaks', song.id], (signal) => api.jobs.peaks(song.id, 600, { signal }));
  const duration = peaksQ.data?.duration || durationOf(song) || 0;
  const bars = useMemo(() => foldPeaks(peaksQ.data?.peaks), [peaksQ.data]);
  const [mode, setMode] = useState<MusicEditMode>(initialMode);
  const [region, setRegion] = useState({ start: 0, end: 0 });
  const [extendSeconds, setExtendSeconds] = useState(30);
  const [side, setSide] = useState<'end' | 'start'>('end');
  const [style, setStyle] = useState(str(song.params['prompt']));
  const [lyrics, setLyrics] = useState(lyricsOf(song));
  const [instrumental, setInstrumental] = useState(song.params['instrumental'] === true);
  const [strength, setStrength] = useState(0.5);
  const [quality, setQuality] = useState<'fast' | 'high'>('high');
  const [variations, setVariations] = useState(1);
  const [seed, setSeed] = useState('');
  const [normalize, setNormalize] = useState(true);
  const [busy, setBusy] = useState(false);
  const [playing, setPlaying] = useState(false);
  const [playhead, setPlayhead] = useState<number | null>(null);
  const audioRef = useRef<HTMLAudioElement | null>(null);
  const audio = useBlobUrl(song.audio_url ?? api.jobs.urls.audio(song.id));
  const ids = { style: useId(), lyrics: useId(), start: useId(), end: useId() };
  const maxExtend = maxExtendSeconds(duration || null);

  useEffect(() => setMode(initialMode), [initialMode, song.id]);
  // A first stretch to repaint: the middle fifth of the song, once its length is known.
  useEffect(() => {
    if (duration > 0 && region.end === 0) setRegion(regionFromFractions(0.4, 0.6, duration));
  }, [duration, region.end]);
  useEffect(() => {
    if (extendSeconds > maxExtend && maxExtend >= 5) setExtendSeconds(maxExtend);
  }, [extendSeconds, maxExtend]);

  const label = MUSIC_EDIT_LABELS[mode];
  const tooLong = mode === 'extend' && maxExtend < 5;
  const regionBad = mode === 'repaint' && (region.end - region.start < MUSIC_EDIT_MIN_REGION || duration <= 0);
  const coverEmpty = mode === 'cover' && style.trim().length < 2 && (instrumental || lyrics.trim().length < 2);

  const listen = () => {
    const el = audioRef.current;
    if (!el) return;
    if (playing) { el.pause(); return; }
    el.currentTime = mode === 'repaint' ? region.start : mode === 'extend' && side === 'end' ? Math.max(0, duration - 8) : 0;
    void el.play().catch(() => setPlaying(false));
  };
  const onTime = () => {
    const el = audioRef.current;
    if (!el) return;
    setPlayhead(el.currentTime);
    const stop = mode === 'repaint' ? region.end : mode === 'extend' && side === 'start' ? Math.min(duration, 8) : duration;
    if (el.currentTime >= stop) el.pause();
  };

  const go = async () => {
    if (regionBad || tooLong || coverEmpty || busy) return;
    const body: MusicEditRequest = {
      job_id: song.id, mode, prompt: style.trim(), instrumental, strength, quality, variations, normalize: normalize,
      ...(instrumental ? {} : { lyrics }),
      ...(mode === 'repaint' ? { start: region.start, end: region.end } : {}),
      ...(mode === 'extend' ? { extend_seconds: extendSeconds, extend_side: side } : {}),
      ...(seed ? { seed: Number(seed) } : {}),
    };
    setBusy(true);
    try {
      if (await onEdit(body)) audioRef.current?.pause();
    } finally {
      setBusy(false);
    }
  };

  const action = mode === 'repaint' ? `Repaint ${clockOf(region.start)}–${clockOf(region.end)}` : mode === 'cover' ? 'Make the cover' : `Extend by ${Math.round(extendSeconds)} s`;

  return (
    <motion.section className="st-edit" data-testid="music-edit-panel" initial={{ opacity: 0, y: -8 }} animate={{ opacity: 1, y: 0 }} aria-label={`Edit ${titleOf(song)}`}>
      <header className="st-edit__head">
        <span className="st-edit__badge" aria-hidden><WandSparkles size={18} /></span>
        <div className="st-edit__titles">
          <b className="mp-truncate">Edit “{titleOf(song)}”</b>
          <small>{[duration > 0 ? clockOf(duration) : '', songFacts(song), 'A new song is made; this one stays as it is.'].filter(Boolean).join(' · ')}</small>
        </div>
        <IconButton size="sm" variant="ghost" label="Close the song editor" onClick={onClose}><X size={16} /></IconButton>
      </header>

      {available === false ? (
        <Callout tone="warn" title="Song editing is not installed">Editing songs needs ACE-Step 1.5 XL, which this server does not have.</Callout>
      ) : (
        <>
          <div className="st-edit__modes" role="radiogroup" aria-label="What to do">
            {MODES.map((m) => (
              <button key={m} type="button" role="radio" aria-checked={m === mode} className={`st-edit__mode${m === mode ? ' is-on' : ''}`} onClick={() => setMode(m)} data-testid={`music-edit-mode-${m}`}>
                <span className="st-edit__mode-icon">{MODE_ICON[m]}</span>
                <b>{MUSIC_EDIT_LABELS[m].label}</b>
                <small>{MUSIC_EDIT_LABELS[m].hint}</small>
                {m === mode && <motion.span layoutId="st-edit-ring" className="st-shape__ring" transition={{ type: 'spring', stiffness: 480, damping: 36 }} />}
              </button>
            ))}
          </div>

          <EditWave bars={bars} duration={duration} mode={mode} region={region} onRegion={setRegion} extend={{ seconds: extendSeconds, side }} playhead={playing ? playhead : null} />
          <div className="st-edit__wavebar">
            <Button type="button" size="sm" variant="outline" icon={playing ? <Pause size={13} /> : <Play size={13} />} disabled={!audio.src} onClick={listen} data-testid="music-edit-listen">
              {playing ? 'Stop' : mode === 'repaint' ? 'Listen to this part' : mode === 'extend' ? (side === 'end' ? 'Listen to the ending' : 'Listen to the start') : 'Listen'}
            </Button>
            {mode === 'repaint' && <small className="mp-dim">Drag across the waveform to pick the part to make again, or type the times.</small>}
            {audio.src && <audio ref={audioRef} src={audio.src} preload="metadata" onPlay={() => setPlaying(true)} onPause={() => setPlaying(false)} onEnded={() => setPlaying(false)} onTimeUpdate={onTime} hidden />}
          </div>

          {mode === 'repaint' && (
            <div className="st-edit__times">
              <Field label="From (seconds)" htmlFor={ids.start}>
                <Input id={ids.start} type="number" inputMode="decimal" min={0} max={duration} step={0.1} value={region.start} className="mp-num"
                  onChange={(e) => { const v = Number(e.target.value); if (Number.isFinite(v)) setRegion((r) => ({ ...r, start: Math.max(0, Math.min(v, duration)) })); }} />
              </Field>
              <Field label="To (seconds)" htmlFor={ids.end} error={regionBad && duration > 0 ? `Pick at least ${MUSIC_EDIT_MIN_REGION} s.` : undefined}>
                <Input id={ids.end} type="number" inputMode="decimal" min={0} max={duration} step={0.1} value={region.end} className="mp-num"
                  onChange={(e) => { const v = Number(e.target.value); if (Number.isFinite(v)) setRegion((r) => ({ ...r, end: Math.max(0, Math.min(v, duration)) })); }} />
              </Field>
            </div>
          )}

          {mode === 'extend' && (
            <Field label="New music" hint={tooLong ? 'This song is already at the 10 minute limit.' : `Up to ${maxExtend} s more (a song can be at most 10 minutes).`}>
              <Segmented aria-label="Where" value={side} onChange={setSide} options={[
                { value: 'end', label: 'After the end', icon: <ArrowRightToLine size={14} /> },
                { value: 'start', label: 'Before the start', icon: <ArrowLeftToLine size={14} /> },
              ]} />
              {!tooLong && <Slider label="Seconds to add" value={Math.min(extendSeconds, maxExtend)} onChange={setExtendSeconds} min={5} max={Math.max(5, maxExtend)} step={5} format={(v) => `+${clockOf(v)}`} />}
            </Field>
          )}

          <Field label={mode === 'cover' ? 'New style' : 'Style'} htmlFor={ids.style} hint={mode === 'cover' ? 'Describe how the cover should sound: genre, instruments, singer.' : 'Kept from the song; change it to steer the new part.'}
            error={coverEmpty ? 'Describe the new style, or give the cover new words.' : undefined}>
            <Textarea id={ids.style} rows={2} value={style} maxLength={1000} placeholder="bossa nova, nylon guitar, soft brushed drums, warm male vocal" onChange={(e) => setStyle(e.target.value)} className="st-prompt" data-testid="music-edit-style" />
          </Field>

          <Switch checked={instrumental} onChange={setInstrumental} label="Instrumental" description="No singing in the result." />
          {!instrumental && (
            <Field label="Lyrics" htmlFor={ids.lyrics} hint={mode === 'cover' ? 'Keep the words, or write new ones for the same tune.' : 'The whole song’s lyrics. Change the lines of the part you make again.'}
              error={lyrics.length > 8000 ? 'Keep the lyrics under 8000 characters.' : undefined}>
              <Textarea id={ids.lyrics} rows={6} value={lyrics} onChange={(e) => setLyrics(e.target.value)} className="st-prompt st-lyrics" data-testid="music-edit-lyrics" />
            </Field>
          )}

          <Slider label={label.strength} value={strength} onChange={setStrength} min={0} max={1} step={0.05} format={(v) => (v < 0.34 ? `Subtle · ${Math.round(v * 100)}%` : v < 0.67 ? `Balanced · ${Math.round(v * 100)}%` : `Bold · ${Math.round(v * 100)}%`)} />
          <Field label="Quality" hint={quality === 'high' ? 'Finished result. Slower.' : 'A quick draft to hear the idea.'}>
            <Segmented aria-label="Quality" value={quality} onChange={setQuality} options={[{ value: 'high', label: 'High' }, { value: 'fast', label: 'Fast' }]} />
          </Field>
          <VariationsField value={variations} onChange={setVariations} noun="take" />
          <Disclosure summary={seed ? `seed ${seed}` : 'Seed, loudness'}>
            <SeedField value={seed} onChange={setSeed} />
            <Switch checked={normalize} onChange={setNormalize} label="Normalise loudness" description="Bring the peak level up to full scale." />
          </Disclosure>
        </>
      )}

      <div className="st-row-btns">
        <Button type="button" variant="ghost" onClick={onClose}>Close</Button>
        {available !== false && (
          <Button type="button" variant="gold" icon={MODE_ICON[mode]} loading={busy} disabled={regionBad || tooLong || coverEmpty || lyrics.length > 8000 || style.length > 1000} onClick={() => void go()} data-testid="music-edit-go">
            {action}
          </Button>
        )}
      </div>
    </motion.section>
  );
}

const MENU_HINT: Record<MusicEditMode, string> = {
  repaint: 'Make one part of it again',
  cover: 'Same tune, new style or words',
  extend: 'Add new music to the end',
};

/** The song menu's "Edit song" entries: one per mode, each with its icon. */
export function songEditEntries(job: Job, edit: (job: Job, mode?: MusicEditMode) => void): MenuEntry[] {
  const icon: Record<MusicEditMode, ReactNode> = { repaint: <Paintbrush size={15} />, cover: <Disc3 size={15} />, extend: <StretchHorizontal size={15} /> };
  return [{ heading: 'Edit song' }, ...MODES.map((m) => ({ id: `edit-${m}`, label: MUSIC_EDIT_LABELS[m].label, hint: MENU_HINT[m], icon: icon[m], onSelect: () => edit(job, m) }))];
}

/** The round "Edit song" button on a song row. */
export function SongEditButton({ job, onEdit }: { job: Job; onEdit: (job: Job) => void }) {
  return (
    <Tooltip content="Edit song: repaint a part, make a cover or extend it">
      <IconButton size="sm" variant="ghost" label={`Edit ${titleOf(job)}`} onClick={() => onEdit(job)} data-testid="music-edit-open"><WandSparkles size={15} /></IconButton>
    </Tooltip>
  );
}
