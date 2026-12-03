import { useEffect, useMemo, useState, type CSSProperties, type ReactNode } from 'react';
import clsx from 'clsx';
import { Box, ExternalLink, FolderOpen, ImagePlus, Layers, MicVocal, Play, Scissors, Sparkles, Volume2 } from 'lucide-react';
import { KindBadge } from '../icons/KindBadge';
import { formatBytes } from '../lib/format';
import { ImageLightbox, type LightboxImage } from './ImageLightbox';
import { LazyGlbViewer } from './LazyGlbViewer';
import { VideoPlayer } from './VideoPlayer';
import { WaveformPlayer } from './WaveformPlayer';
import {
  MEDIA_KIND_LABEL, QUICK_ACTION_LABEL, badgeKind, fileActionsFor, fileFacts, fileName, formatSeconds, mainFiles, pictureFor, quickActionsFor, singerOf,
} from './model';
import type { MediaFile, MediaQuickAction, MediaResultMeta, MediaUrlResolver } from './types';
import { useResolvedUrl } from './useResolvedUrl';
import './media.css';
import './cards.css';

export interface MediaResultCardProps {
  meta: MediaResultMeta;
  /** Loads a file: an object URL, a `blob:` URL, a URL that needs no headers. May be async. */
  resolveUrl: MediaUrlResolver;
  /** "Open": the file in a new tab or the system viewer. No button without it. */
  onOpen?: (file: MediaFile) => void;
  /** "Show in folder" (desktop). No button without it. */
  onReveal?: (file: MediaFile) => void;
  /** A follow-up chip (or a per-picture action) was clicked. No chips without it. */
  onQuickAction?: (action: MediaQuickAction, meta: MediaResultMeta, file?: MediaFile) => void;
  /** Which chips to offer; default `quickActionsFor(meta.kind)`. */
  actions?: MediaQuickAction[];
  /** Load the 3D viewer at once instead of on a click. */
  autoLoad3d?: boolean;
  /** Smaller players and grid. */
  compact?: boolean;
  className?: string;
}

const ACTION_ICON: Record<MediaQuickAction, ReactNode> = {
  variations: <Layers size={13} aria-hidden />,
  higher_quality: <Sparkles size={13} aria-hidden />,
  cut_out: <Scissors size={13} aria-hidden />,
  make_3d: <Box size={13} aria-hidden />,
  add_sound: <Volume2 size={13} aria-hidden />,
  use_as_reference: <ImagePlus size={13} aria-hidden />,
};

/**
 * What a media tool made: pictures in a grid with a lightbox, a 3D model in the GLB viewer, sounds and speech in
 * the waveform player, a video with its poster. Files are loaded through `resolveUrl`, so the card works with any
 * transport (the web's project file route, the desktop's IPC, a job's result URL).
 */
export function MediaResultCard({ meta, resolveUrl, onOpen, onReveal, onQuickAction, actions, autoLoad3d = false, compact = false, className }: MediaResultCardProps) {
  const files = useMemo(() => mainFiles(meta), [meta]);
  const chips = onQuickAction ? (actions ?? quickActionsFor(meta.kind)) : [];
  const label = MEDIA_KIND_LABEL[meta.kind] ?? 'Media';
  const title = files.length > 1 ? `${files.length} ${meta.kind === '3d' ? '3D models' : `${label.toLowerCase()}s`}` : label;
  const singer = meta.kind === 'music' ? singerOf(meta) : null;
  return (
    <div className={clsx('mp-mres', `mp-mres--${meta.kind}`, compact && 'mp-mres--compact', className)} data-testid="media-result" data-kind={meta.kind}>
      <div className="mp-mres__head">
        <KindBadge kind={badgeKind(meta.kind)} size={26} title="" />
        <div className="mp-mres__titles">
          <span className="mp-mres__title">{title}</span>
          {meta.prompt && <span className="mp-mres__prompt mp-truncate" title={meta.prompt}>{meta.prompt}</span>}
        </div>
        {singer && (
          <span className="mp-mres__singer" data-testid="media-singer" title={`Sung again in ${singer}, a voice of the voice library`}>
            <MicVocal size={13} aria-hidden /> Sung by {singer}
          </span>
        )}
        {typeof meta.elapsed_s === 'number' && meta.elapsed_s > 0 && <span className="mp-mres__time mp-num">{formatSeconds(meta.elapsed_s)}</span>}
      </div>
      {files.length === 0 ? (
        <p className="mp-mres__empty">No files came back.</p>
      ) : (
        <ResultBody meta={meta} files={files} resolveUrl={resolveUrl} autoLoad3d={autoLoad3d} compact={compact} {...(onOpen ? { onOpen } : {})} {...(onQuickAction ? { onQuickAction } : {})} />
      )}
      {meta.license && (
        <p className={clsx('mp-mres__license', !meta.license.commercial_use && 'mp-mres__license--restricted')} data-testid="media-license" data-commercial={meta.license.commercial_use ? 'yes' : 'no'}>
          <b>{meta.license.commercial_use ? 'Commercial use OK' : 'Not for commercial use'}</b> · {meta.license.note}
        </p>
      )}
      {files.length > 0 && (onOpen || onReveal) && (
        <ul className="mp-mres__files">
          {files.map((f) => (
            <li key={`${f.job_id ?? ''}${f.path}`}>
              <span className="mp-mres__fname mp-mono mp-truncate" title={f.path}>{f.path}</span>
              <span className="mp-mres__facts mp-num">{fileFacts(f, formatBytes)}</span>
              {onOpen && <button type="button" className="mp-mres__link" onClick={() => onOpen(f)} aria-label={`Open ${fileName(f)}`}><ExternalLink size={13} aria-hidden /> Open</button>}
              {onReveal && <button type="button" className="mp-mres__link" onClick={() => onReveal(f)} aria-label={`Show ${fileName(f)} in its folder`}><FolderOpen size={13} aria-hidden /> Reveal</button>}
            </li>
          ))}
        </ul>
      )}
      {chips.length > 0 && files.length > 0 && (
        <div className="mp-mres__chips" role="group" aria-label="Follow-ups">
          {chips.map((a) => (
            <button key={a} type="button" className="mp-mres__chip" data-action={a} onClick={() => onQuickAction?.(a, meta, files[0])}>
              {ACTION_ICON[a]} {QUICK_ACTION_LABEL[a]}
            </button>
          ))}
        </div>
      )}
    </div>
  );
}

interface BodyProps {
  meta: MediaResultMeta;
  files: MediaFile[];
  resolveUrl: MediaUrlResolver;
  autoLoad3d: boolean;
  compact: boolean;
  onOpen?: (file: MediaFile) => void;
  onQuickAction?: (action: MediaQuickAction, meta: MediaResultMeta, file?: MediaFile) => void;
}

function ResultBody(props: BodyProps) {
  switch (props.meta.kind) {
    case 'image':
    case 'cutout':
      return <ImageGrid {...props} />;
    case '3d':
      return <div className="mp-mres__stack">{props.files.map((f) => <ModelView key={f.path} {...props} file={f} />)}</div>;
    case 'sound':
    case 'music':
    case 'speech':
      return <div className="mp-mres__stack">{props.files.map((f) => <AudioView key={f.path} {...props} file={f} />)}</div>;
    case 'video':
      return <div className="mp-mres__stack">{props.files.map((f) => <VideoView key={f.path} {...props} file={f} />)}</div>;
    case 'render':
      return props.files.some((f) => f.mime.startsWith('video/'))
        ? <div className="mp-mres__stack">{props.files.map((f) => <VideoView key={f.path} {...props} file={f} />)}</div>
        : <ImageGrid {...props} />;
    default:
      return null;
  }
}

function Missing({ file, error }: { file: MediaFile; error: Error }) {
  return <div className="mp-mres__missing" role="alert">Could not load {fileName(file)}: {error.message || 'unknown error'}</div>;
}

// ---------------------------------------------------------------- pictures

function ImageGrid({ meta, files, resolveUrl, onQuickAction }: BodyProps) {
  const [open, setOpen] = useState<number | null>(null);
  const [urls, setUrls] = useState<Record<number, string>>({});
  const transparent = meta.kind === 'cutout';
  const perFile = onQuickAction ? fileActionsFor(meta.kind) : [];
  const images: LightboxImage[] = files.map((f, i) => ({ src: urls[i] ?? '', alt: meta.prompt ?? fileName(f), caption: <><b className="mp-mono">{f.path}</b> <span className="mp-num">{fileFacts(f, formatBytes)}</span></>, transparent }));
  return (
    <>
      <div className={clsx('mp-mres__grid', files.length === 1 ? 'mp-mres__grid--one' : 'mp-mres__grid--many')} style={files.length > 1 ? ({ '--mp-mres-cols': Math.min(files.length, 4) } as CSSProperties) : undefined}>
        {files.map((f, i) => (
          <Thumb
            key={`${f.job_id ?? ''}${f.path}`}
            meta={meta}
            file={f}
            resolveUrl={resolveUrl}
            transparent={transparent}
            onSrc={(src) => setUrls((cur) => (cur[i] === src ? cur : { ...cur, [i]: src }))}
            onOpen={() => setOpen(i)}
            actions={perFile}
            {...(onQuickAction ? { onAction: (a: MediaQuickAction) => onQuickAction(a, meta, f) } : {})}
          />
        ))}
      </div>
      <ImageLightbox
        images={images}
        index={open !== null && images[open]?.src ? open : null}
        onIndexChange={setOpen}
        label={`${MEDIA_KIND_LABEL[meta.kind]} viewer`}
        {...(onQuickAction && perFile.length > 0
          ? {
              actions: (i: number) => perFile.map((a) => (
                <button key={a} type="button" className="mp-lbx__act" onClick={() => { const f = files[i]; setOpen(null); if (f) onQuickAction(a, meta, f); }}>
                  {ACTION_ICON[a]} {QUICK_ACTION_LABEL[a]}
                </button>
              )),
            }
          : {})}
      />
    </>
  );
}

function Thumb({ meta, file, resolveUrl, transparent, onSrc, onOpen, actions, onAction }: {
  meta: MediaResultMeta; file: MediaFile; resolveUrl: MediaUrlResolver; transparent: boolean; onSrc: (src: string) => void; onOpen: () => void;
  actions: MediaQuickAction[]; onAction?: (a: MediaQuickAction) => void;
}) {
  const full = useResolvedUrl(file, resolveUrl);
  useEffect(() => {
    if (full.src) onSrc(full.src);
    // eslint-disable-next-line react-hooks/exhaustive-deps -- report each new URL once
  }, [full.src]);
  const thumb = pictureFor(meta, file, ['thumb']);
  const small = useResolvedUrl(thumb, resolveUrl);
  const src = small.src ?? full.src;
  const ratio = file.width && file.height ? `${file.width} / ${file.height}` : '1 / 1';
  return (
    <figure className={clsx('mp-mres__thumb', transparent && 'mp-media-checker')} style={{ aspectRatio: ratio }}>
      {full.error && !src ? (
        <Missing file={file} error={full.error} />
      ) : src ? (
        <button type="button" className="mp-mres__open" onClick={onOpen} aria-label={`View ${fileName(file)} larger`}>
          <img src={src} alt={meta.prompt ?? fileName(file)} loading="lazy" draggable={false} />
        </button>
      ) : (
        <span className="mp-mres__wait" aria-label="Loading"><span className="mp-glb-spinner" aria-hidden /></span>
      )}
      {onAction && actions.length > 0 && src && (
        <figcaption className="mp-mres__over">
          {actions.map((a) => (
            <button key={a} type="button" className="mp-mres__mini" onClick={() => onAction(a)} title={QUICK_ACTION_LABEL[a]} aria-label={`${QUICK_ACTION_LABEL[a]}: ${fileName(file)}`}>
              {ACTION_ICON[a]}
            </button>
          ))}
        </figcaption>
      )}
    </figure>
  );
}

// ---------------------------------------------------------------- 3D

function ModelView({ meta, file, resolveUrl, autoLoad3d, compact }: BodyProps & { file: MediaFile }) {
  const [wanted, setWanted] = useState(autoLoad3d);
  const glb = useResolvedUrl(wanted ? file : null, resolveUrl);
  const posterFile = pictureFor(meta, file);
  const poster = useResolvedUrl(wanted ? null : posterFile, resolveUrl);
  const height = compact ? 240 : 320;
  if (wanted) {
    if (glb.error) return <Missing file={file} error={glb.error} />;
    if (!glb.src) return <div className="mp-glb" style={{ height }} data-status="loading"><div className="mp-glb-state"><span className="mp-glb-spinner" aria-hidden /><span>Loading the model…</span></div></div>;
    return <LazyGlbViewer src={glb.src} height={height} label={meta.prompt ?? fileName(file)} />;
  }
  return (
    <div className="mp-mres__poster" style={{ height }}>
      {poster.src ? <img src={poster.src} alt="" draggable={false} /> : <KindBadge kind="3d" size={56} title="" />}
      <button type="button" className="mp-mres__play" onClick={() => setWanted(true)} data-testid="media-load-3d">
        <Box size={16} aria-hidden /> View in 3D
      </button>
    </div>
  );
}

// ---------------------------------------------------------------- sound and speech

function AudioView({ meta, file, resolveUrl, compact, files }: BodyProps & { file: MediaFile }) {
  const audio = useResolvedUrl(file, resolveUrl);
  if (audio.error) return <Missing file={file} error={audio.error} />;
  if (!audio.src) return <div className={clsx('mp-mres__audiowait', compact && 'is-compact')} aria-label="Loading"><span className="mp-glb-spinner" aria-hidden /></div>;
  // One file: the card's heading already shows the prompt.
  const title = files.length > 1 ? fileName(file) : meta.prompt ? undefined : fileName(file);
  return <WaveformPlayer src={audio.src} {...(title ? { title } : {})} compact={compact || files.length > 2} {...(file.duration ? { duration: file.duration } : {})} />;
}

// ---------------------------------------------------------------- video

function VideoView({ meta, file, resolveUrl }: BodyProps & { file: MediaFile }) {
  const [wanted, setWanted] = useState(false);
  const posterFile = pictureFor(meta, file);
  const poster = useResolvedUrl(posterFile, resolveUrl);
  const video = useResolvedUrl(wanted || !posterFile ? file : null, resolveUrl);
  const aspect = file.width && file.height ? `${file.width} / ${file.height}` : '16 / 9';
  const title = meta.prompt ?? fileName(file);
  if (video.src) return <VideoPlayer src={video.src} {...(poster.src ? { poster: poster.src } : {})} title={title} aspect={aspect} autoPlay={wanted} />;
  const note = video.error ? `Could not load: ${video.error.message}` : video.loading ? 'Loading the clip…' : undefined;
  return (
    <div className="mp-mres__vwrap">
      <VideoPlayer src={null} {...(poster.src ? { poster: poster.src } : {})} title={title} aspect={aspect} {...(note ? { note } : {})} />
      {!wanted && posterFile && (
        <button type="button" className="mp-mres__play mp-mres__play--center" onClick={() => setWanted(true)} aria-label={`Play ${title}`} data-testid="media-play-video">
          <Play size={22} fill="currentColor" aria-hidden />
        </button>
      )}
    </div>
  );
}
