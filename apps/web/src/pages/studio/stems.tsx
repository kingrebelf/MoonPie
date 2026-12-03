import { useRef, useState } from 'react';
import { ChevronDown, Download, Guitar, Layers, MicVocal, Split, Upload, X } from 'lucide-react';
import { Badge, Button, Callout, IconButton, Segmented, Skeleton, Tooltip, useToast } from '@moonpie/ui';
import { WaveformPlayer } from '@moonpie/ui/media';
import { STEM_FILES, STEMS_ENGINE } from '@moonpie/shared';
import { api } from '../../api';
import { useBlobUrl } from './blobs';
import { downloadFile, errorText, titleOf } from './util';
import type { Job } from './util';
import './stems.css';

/*
 * "Split vocals / backing": a finished song (or an uploaded recording) separated into its singing voice and its backing
 * track by the server's vocal separator (POST /v1/music/stems). The result is a new song in the gallery with both
 * stems; songs that already have them (LeVo with stems, a voice swap, a split) show two small players.
 */

/** Largest upload the server takes (STEMS_UPLOAD_MAX in apps/server/src/generators/stems.ts). */
export const STEMS_UPLOAD_MAX = 96 * 1024 * 1024;

/** Does the job carry a vocals + backing pair? */
export function hasStemFiles(job: Job): boolean {
  return job.state === 'succeeded' && job.files.some((f) => f.name === STEM_FILES.vocals) && job.files.some((f) => f.name === STEM_FILES.instrumental);
}

/** Can this song be split? (finished, not an instrumental, no stems of its own yet) */
export function canSplit(job: Job): boolean {
  return job.kind === 'music' && job.state === 'succeeded' && job.params['instrumental'] !== true && !hasStemFiles(job);
}

/** A split job (as opposed to a generated song). */
export const isStemsJob = (job: Job): boolean => job.params['engine'] === STEMS_ENGINE;

const STEMS = [
  { id: 'vocals', file: STEM_FILES.vocals, label: 'Vocals', hint: 'The voice alone', icon: MicVocal, tone: 'vocals' },
  { id: 'instrumental', file: STEM_FILES.instrumental, label: 'Backing track', hint: 'Everything but the voice', icon: Guitar, tone: 'backing' },
] as const;

function StemPlayer({ job, stem }: { job: Job; stem: (typeof STEMS)[number] }) {
  const url = api.jobs.urls.file(job.id, stem.file);
  const audio = useBlobUrl(url);
  const Icon = stem.icon;
  const title = `${titleOf(job)} – ${stem.label}`;
  const toast = useToast();
  return (
    <div className={`st-stem st-stem--${stem.tone}`} data-testid={`stem-${stem.id}`}>
      <div className="st-stem__head">
        <span className="st-stem__icon" aria-hidden><Icon size={15} /></span>
        <b>{stem.label}</b>
        <small className="mp-dim">{stem.hint}</small>
        <span className="mp-grow" />
        <Tooltip content={`Download the ${stem.label.toLowerCase()} (WAV)`}>
          <IconButton size="sm" variant="ghost" label={`Download ${title}`} onClick={() => void downloadFile(url, `${titleOf(job)}-${stem.id}`, 'wav').catch((e: unknown) => toast.error('Could not download it', errorText(e)))}><Download size={14} /></IconButton>
        </Tooltip>
      </div>
      {audio.error ? <div className="st-audio-missing">Could not load: {errorText(audio.error)}</div>
        : audio.src ? <WaveformPlayer src={audio.src} {...(audio.blob ? { data: audio.blob } : {})} title={title} compact />
          : <Skeleton height={44} radius={12} className="st-audio-skel" />}
    </div>
  );
}

/**
 * The two stems of a song under its main player. Folded by default: two more WAVs per row would be a lot to fetch
 * for a long gallery; they load when opened. Split jobs open unfolded, the stems being the point of them.
 */
export function StemsPlayers({ job }: { job: Job }) {
  const [open, setOpen] = useState(isStemsJob(job));
  if (!hasStemFiles(job)) return null;
  return (
    <div className="st-stems" data-testid="song-stems">
      <button type="button" className="st-linkbtn st-stems__toggle" aria-expanded={open} onClick={() => setOpen((v) => !v)}>
        <Layers size={13} aria-hidden /> {open ? 'Hide vocals and backing track' : 'Vocals and backing track'}
        <ChevronDown size={13} aria-hidden style={{ transform: open ? 'rotate(180deg)' : undefined, transition: 'transform .2s' }} />
      </button>
      {open && <div className="st-stems__grid">{STEMS.map((s) => <StemPlayer key={s.id} job={job} stem={s} />)}</div>}
    </div>
  );
}

/** Small badge naming where a song came from when it is not a plain generation. */
export function StemsBadge({ job }: { job: Job }) {
  if (!isStemsJob(job)) return null;
  const upload = job.params['source'] === 'upload';
  return (
    <Tooltip content={upload ? 'Split from a recording you uploaded. The stems keep the rights of that recording.' : 'Split from a song in this gallery into vocals and backing track.'}>
      <span><Badge size="sm" tone="neutral"><Split size={11} aria-hidden /> {upload ? 'Upload split' : 'Split'}</Badge></span>
    </Tooltip>
  );
}

/**
 * "Run again" on a failed split: split the same song again. An uploaded recording is not kept by the server for a
 * retry, so the person is asked to pick it again.
 */
export function retrySplit(job: Job, adopt: (make: () => Promise<Job[]>) => Promise<string | null>, tell: (title: string, description: string) => void): void {
  const from = job.params['source_job_id'];
  if (typeof from !== 'string' || !from) {
    tell('Pick the recording again', 'The server keeps the settings of a split, not the upload: use “Split a recording…” in the music form.');
    return;
  }
  const quality = job.params['quality'] === 'fast' ? 'fast' : 'high';
  void adopt(async () => (await api.studio.musicStems({ job_id: from, quality })).jobs as unknown as Job[]).then((failure) => {
    if (failure) tell('Could not split it again', failure);
  });
}

type Source = { job: Job } | { file: File };

/**
 * The split panel at the top of the music form: from a song's menu ("Split vocals / backing") or for an uploaded
 * recording. Choose quality, press Split.
 */
export function StemsPanel({ source, available, onClose, onSplit, onPickFile }: {
  source: Source;
  /** The separator is installed on this server (unknown: true). */
  available: boolean;
  onClose: () => void;
  onSplit: (body: { job_id: string; quality: 'fast' | 'high' } | { file: Blob; filename: string; quality: 'fast' | 'high' }) => Promise<boolean>;
  onPickFile: (file: File) => void;
}) {
  const [quality, setQuality] = useState<'fast' | 'high'>('high');
  const [busy, setBusy] = useState(false);
  const [problem, setProblem] = useState<string | null>(null);
  const fileRef = useRef<HTMLInputElement | null>(null);
  const name = 'job' in source ? titleOf(source.job) : source.file.name;
  const tooBig = 'file' in source && source.file.size > STEMS_UPLOAD_MAX;
  const go = async () => {
    setBusy(true);
    setProblem(null);
    try {
      const body = 'job' in source ? { job_id: source.job.id, quality } : { file: source.file, filename: source.file.name, quality };
      if (await onSplit(body)) onClose();
    } catch (e) {
      setProblem(errorText(e));
    } finally {
      setBusy(false);
    }
  };
  return (
    <Callout tone="info" className="st-stems-panel" title={`Split “${name}” into vocals and backing track`} data-testid="music-stems-panel">
      {!available ? 'Splitting songs is not installed on this server (it needs the voice-swap model, which holds the separator).' : (
        <>
          <div className="st-stems-panel__art" aria-hidden>
            <span className="st-stems-panel__in"><Layers size={18} /></span>
            <Split size={16} className="mp-dim" />
            <span className="st-stems-panel__out st-stem--vocals"><MicVocal size={16} /> Vocals</span>
            <span className="st-stems-panel__out st-stem--backing"><Guitar size={16} /> Backing</span>
          </div>
          <Segmented size="sm" aria-label="Split quality" value={quality} onChange={setQuality} options={[{ value: 'high', label: 'High quality' }, { value: 'fast', label: 'Fast' }]} />
          <p className="st-hint">{quality === 'high' ? 'Two passes averaged: cleaner stems, about twice as long.' : 'One pass: quicker, a little more bleed between the stems.'} The result appears as a new song with both stems. Only split songs you made or may use.</p>
          {'file' in source && (
            <p className="st-hint">
              <Button type="button" size="sm" variant="ghost" icon={<Upload size={13} />} onClick={() => fileRef.current?.click()}>Pick another file</Button>
              <input ref={fileRef} type="file" accept="audio/*" hidden onChange={(e) => { const f = e.target.files?.[0]; if (f) onPickFile(f); e.target.value = ''; }} />
            </p>
          )}
          {tooBig && <Callout tone="warn" title="That file is too big">Uploads can be up to 96 MB. An MP3 or FLAC copy of the song is usually much smaller.</Callout>}
          {problem && <Callout tone="danger" title="Could not start the split">{problem}</Callout>}
        </>
      )}
      <div className="st-row-btns">
        <Button type="button" variant="ghost" icon={<X size={14} />} onClick={onClose}>Close</Button>
        {available && <Button type="button" icon={<Split size={14} />} loading={busy} disabled={busy || tooBig} onClick={() => void go()} data-testid="music-stems-go">Split</Button>}
      </div>
    </Callout>
  );
}

/** "Split a recording" button for the music form: pick an audio file, the panel opens with it. */
export function SplitUploadButton({ onFile }: { onFile: (file: File) => void }) {
  const ref = useRef<HTMLInputElement | null>(null);
  return (
    <>
      <Button type="button" size="sm" variant="outline" icon={<Split size={13} />} onClick={() => ref.current?.click()} data-testid="music-split-upload">Split a recording…</Button>
      <input ref={ref} type="file" accept="audio/*" hidden data-testid="music-split-file" onChange={(e) => { const f = e.target.files?.[0]; if (f) onFile(f); e.target.value = ''; }} />
    </>
  );
}
