import { Suspense, lazy, useCallback, useMemo, useRef, useState } from 'react';
import { Play } from 'lucide-react';
import { EmptyState, ErrorBoundary, KindBadge, LogoLoader, Skeleton } from '@moonpie/ui';
import { api, invalidateQueries, useQuery } from '../../api';
import { VideoPlayer, WaveformPlayer } from '@moonpie/ui/media';
import { AuthImg, dropBlob, loadBlobUrl, useBlobUrl, useSeen } from './blobs';
import { aspectOf, durationOf, errorText, promptOf, titleOf } from './util';
import type { Job } from './util';

const GlbViewer = lazy(() => import('@moonpie/ui/media/glb'));

/** Quiet clips still deserve a readable waveform: scale the peaks to their own maximum. */
function normalise(raw: number[] | undefined): number[] | undefined {
  const top = raw?.length ? Math.max(...raw.map((p) => Math.abs(p))) : 0;
  return raw && top > 0 ? raw.map((p) => Math.abs(p) / top) : raw;
}

/**
 * Waveform player for a sound job (`audio_url` plus `/peaks`) or a voice job (`result_url`; the player decodes the
 * peaks itself). The file is fetched through the API layer.
 */
export function JobAudio({ job, compact, title, onAudio }: { job: Job; compact?: boolean; title?: string; onAudio?: (audio: HTMLAudioElement | null) => void }) {
  const ok = job.state === 'succeeded';
  const master = job.kind === 'sound' || job.kind === 'music';
  const url = ok ? (master ? (job.audio_url ?? api.jobs.urls.audio(job.id)) : (job.result_url ?? null)) : null;
  // A sound or song master (a WAV, often tens of megabytes) is fetched only when it is played: the waveform comes
  // from the small peaks file, so a gallery of songs shows every player at once instead of waiting for every WAV.
  const audio = useBlobUrl(master ? null : url);
  const peaksQ = useQuery(['studio-peaks', job.id], (signal) => api.jobs.peaks(job.id, 600, { signal }), { enabled: ok && master });
  const peaks = useMemo(() => normalise(peaksQ.data?.peaks), [peaksQ.data]);
  const duration = peaksQ.data?.duration || durationOf(job);
  const load = useCallback(() => (url ? loadBlobUrl(url) : Promise.reject(new Error('not ready'))), [url]);
  const common = { ...(peaks?.length ? { peaks } : {}), ...(title ? { title } : {}), ...(duration ? { duration } : {}), ...(compact ? { compact } : {}), ...(onAudio ? { onAudio } : {}) };
  if (master) {
    if (!url) return <Skeleton height={compact ? 44 : 64} radius={12} className="st-audio-skel" />;
    // Peaks still on their way: a short wait, then the player draws them (or a flat line if they fail).
    if (peaksQ.loading && !peaksQ.data && !peaksQ.error) return <Skeleton height={compact ? 44 : 64} radius={12} className="st-audio-skel" />;
    // Without peaks (the server could not make them) the player draws the waveform from the audio once it is played.
    return <WaveformPlayer key={url} load={load} {...common} />;
  }
  if (audio.error) return <div className="st-audio-missing">The audio could not be loaded. {errorText(audio.error)}</div>;
  if (!audio.src) return <Skeleton height={compact ? 44 : 64} radius={12} className="st-audio-skel" />;
  return <WaveformPlayer src={audio.src} {...(audio.blob ? { data: audio.blob } : {})} {...common} />;
}

/**
 * The GLB of a finished 3D job in the three.js viewer. The server builds the GLB on demand (a derived export job),
 * so the first request can take a while: the wait is shown, and a failure offers another try. Once the model is on
 * screen its picture is stored as the job's thumbnail when it has none (`canThumb`).
 */
export function JobModel({ job, height = 380, canThumb = false, hasThumb = true }: { job: Job; height?: number; canThumb?: boolean; hasThumb?: boolean }) {
  const [attempt, setAttempt] = useState(0);
  const url = job.glb_url ?? api.jobs.urls.glb(job.id);
  const glb = useBlobUrl(attempt >= 0 ? url : null);
  const sent = useRef(false);
  const onReady = useCallback((snapshot: () => Promise<Blob | null>) => {
    if (!canThumb || hasThumb || sent.current) return;
    sent.current = true;
    // A beat later, so the first frames (and the auto-fit) are done.
    setTimeout(() => {
      void snapshot().then((picture) => {
        if (!picture || picture.size > 400_000) return;
        return api.jobs.putAssetThumb(job.id, picture).then(() => {
          dropBlob(job.thumb_url ?? api.jobs.urls.assetThumb(job.id));
          // The list answers `has_thumb: true` from now on, and the gallery asks for the picture.
          invalidateQueries('studio-jobs');
        });
      }).catch(() => undefined);
    }, 600);
  }, [canThumb, hasThumb, job.id]);

  if (glb.error) {
    return (
      <div className="st-glb-wait st-glb-wait--error" style={{ height }} role="alert">
        <KindBadge kind="3d" size={40} title="" />
        <b>The model could not be loaded</b>
        <span>{errorText(glb.error)}</span>
        <button type="button" className="st-linkbtn" onClick={() => { dropBlob(url); setAttempt((n) => n + 1); }}>Try again</button>
      </div>
    );
  }
  if (!glb.blob) {
    return (
      <div className="st-glb-wait" style={{ height }} key={attempt}>
        <LogoLoader label="Building the GLB…" size={56} />
        <span className="st-glb-wait__note">The server exports the mesh the first time it is opened. This can take a moment.</span>
      </div>
    );
  }
  return (
    <Suspense fallback={<div className="st-glb-wait" style={{ height }}><LogoLoader label="Unpacking the viewer…" size={56} /></div>}>
      {/* WebGL can fail (context lost, no GPU): only the viewer gives up, not the page. */}
      <ErrorBoundary fallback={(e) => <div className="st-glb-wait" style={{ height }}><EmptyState compact title="The 3D viewer stopped" description={e.message} /></div>}>
        <GlbViewer src={glb.blob} height={height} label={titleOf(job)} onReady={onReady} />
      </ErrorBoundary>
    </Suspense>
  );
}

/**
 * Player for a finished clip. The poster is fetched once the card comes near the viewport; the MP4 only when the
 * viewer asks for it (`eager` fetches both straight away, for the drawer).
 */
export function JobVideo({ job, eager = false }: { job: Job; eager?: boolean }) {
  const [wanted, setWanted] = useState(eager);
  const [seenRef, seen] = useSeen(!eager);
  const poster = useBlobUrl(seen && job.state === 'succeeded' ? (job.poster_url ?? api.jobs.urls.poster(job.id)) : null);
  const video = useBlobUrl(wanted && job.state === 'succeeded' ? (job.video_url ?? api.jobs.urls.video(job.id)) : null);
  const a = aspectOf(job, 16 / 9);
  const aspect = `${Math.round(a * 1000)} / 1000`;
  const title = titleOf(job);
  // The mock has no MP4 encoder and answers with an animated picture: show that as the poster.
  const still = video.blob?.type.startsWith('image/') ? video.src : null;
  const playable = video.src && !still ? video.src : null;
  if (playable) return <VideoPlayer src={playable} {...(poster.src ? { poster: poster.src } : {})} title={title} aspect={aspect} autoPlay={!eager} />;
  const note = video.error ? `Could not load: ${errorText(video.error)}` : video.loading ? 'Loading the clip…' : still ? 'Mock preview' : undefined;
  return (
    <div className="st-vwrap" ref={seenRef}>
      <VideoPlayer src={null} {...((still ?? poster.src) ? { poster: (still ?? poster.src) as string } : {})} title={title} aspect={aspect} {...(note ? { note } : {})} />
      {!wanted && (
        <button type="button" data-testid="video-play" className="st-vplay" onClick={() => setWanted(true)} aria-label={`Play ${title}`}>
          <span><Play size={22} fill="currentColor" aria-hidden /></span>
        </button>
      )}
    </div>
  );
}

/** Thumbnail of a finished image or cutout (`thumb_url`, a 512 px JPEG the server derives on first use). */
export function JobThumb({ job, className, alt, lazy = true }: { job: Job; className?: string; alt?: string; lazy?: boolean }) {
  return (
    <AuthImg
      src={job.state === 'succeeded' ? (job.thumb_url ?? job.result_url) : null}
      alt={alt ?? (promptOf(job) || titleOf(job))}
      {...(className ? { className } : {})}
      loading="lazy"
      lazy={lazy}
      draggable={false}
      fallback={<span className="st-thumb-wait" aria-hidden><KindBadge kind={job.kind} size={28} title="" /></span>}
    />
  );
}

/** The right preview for any job (used by the drawer). */
export function JobPreview({ job }: { job: Job }) {
  if (job.state !== 'succeeded') {
    return (
      <div className={`st-preview st-preview--blank st-preview--${job.state}`}>
        <KindBadge kind={job.kind} size={44} title="" />
      </div>
    );
  }
  switch (job.kind) {
    case 'image':
    case 'cutout':
      return (
        <div className={`st-preview st-preview--image${job.kind === 'cutout' ? ' st-checker' : ''}`} style={{ aspectRatio: String(Math.max(0.6, Math.min(2.4, aspectOf(job)))) }}>
          <AuthImg src={job.result_url} alt={promptOf(job) || titleOf(job)} fallback={<Skeleton height="100%" radius={0} />} />
        </div>
      );
    case '3d':
      return <JobModel job={job} height={300} />;
    case 'sound':
    case 'music':
    case 'voice':
      return <JobAudio job={job} />;
    case 'video':
      return <JobVideo job={job} eager />;
    default:
      return <div className="st-preview st-preview--blank"><KindBadge kind={job.kind} size={44} title="" /></div>;
  }
}
