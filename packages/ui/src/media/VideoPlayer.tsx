import { useCallback, useEffect, useRef, useState, type ChangeEvent, type KeyboardEvent } from 'react';
import { Maximize2, Pause, Play, Repeat, Volume2, VolumeX } from 'lucide-react';
import { formatClock } from './WaveformPlayer';
import './media.css';

export interface VideoPlayerProps {
  /** Video URL. `null` shows the poster alone, with `note` as a chip when there is one. */
  src: string | null;
  /** Chip over the poster while there is no video, e.g. "Loading…". */
  note?: string;
  /** Start playing as soon as the video can (after the viewer asked for it). */
  autoPlay?: boolean;
  poster?: string;
  title?: string;
  loop?: boolean;
  /** CSS aspect-ratio, e.g. "16 / 9". */
  aspect?: string;
  className?: string;
}

export function VideoPlayer({ src, poster, title, loop = true, aspect = '16 / 9', className, note, autoPlay = false }: VideoPlayerProps) {
  const videoRef = useRef<HTMLVideoElement>(null);
  const rootRef = useRef<HTMLDivElement>(null);
  const [playing, setPlaying] = useState(false);
  const [time, setTime] = useState(0);
  const [total, setTotal] = useState(0);
  const [muted, setMuted] = useState(false);
  const [looping, setLooping] = useState(loop);
  const [failed, setFailed] = useState(false);

  useEffect(() => { setFailed(false); setPlaying(false); setTime(0); setTotal(0); }, [src]);

  const toggle = useCallback(() => {
    const v = videoRef.current;
    if (!v) return;
    if (v.paused) void v.play().catch(() => undefined);
    else v.pause();
  }, []);

  const onSeek = (e: ChangeEvent<HTMLInputElement>) => {
    const v = videoRef.current;
    if (!v) return;
    v.currentTime = Number(e.target.value);
    setTime(v.currentTime);
  };

  const onKeyDown = (e: KeyboardEvent<HTMLDivElement>) => {
    const v = videoRef.current;
    if (!v || (e.target as HTMLElement).tagName === 'INPUT' || (e.target as HTMLElement).tagName === 'BUTTON') return;
    if (e.key === ' ' || e.key === 'k') { e.preventDefault(); toggle(); }
    else if (e.key === 'ArrowRight') { e.preventDefault(); v.currentTime = Math.min(v.duration || 0, v.currentTime + 2); }
    else if (e.key === 'ArrowLeft') { e.preventDefault(); v.currentTime = Math.max(0, v.currentTime - 2); }
    else if (e.key === 'm') { e.preventDefault(); setMuted((m) => !m); }
  };

  const fullscreen = () => {
    const el = rootRef.current;
    if (!el) return;
    if (document.fullscreenElement) void document.exitFullscreen();
    else void el.requestFullscreen?.().catch(() => undefined);
  };

  if (src === null || failed) {
    return (
      <div className={`mp-video mp-video--poster${className ? ` ${className}` : ''}`} style={{ aspectRatio: aspect }}>
        {poster ? <img className="mp-video-el" src={poster} alt={title ?? 'Video preview'} /> : <div className="mp-video-el mp-video-blank" role="img" aria-label={title ?? 'Video preview'} />}
        {(failed || note) && <span className="mp-video-chip">{failed ? 'Video unavailable' : note}</span>}
      </div>
    );
  }

  const pct = total > 0 ? (time / total) * 100 : 0;
  return (
    <div ref={rootRef} className={`mp-video${playing ? ' is-playing' : ''}${className ? ` ${className}` : ''}`} style={{ aspectRatio: aspect }} tabIndex={0} onKeyDown={onKeyDown} role="group" aria-label={title ?? 'Video'}>
      <video
        ref={videoRef}
        className="mp-video-el"
        src={src}
        autoPlay={autoPlay}
        poster={poster}
        loop={looping}
        muted={muted}
        playsInline
        preload="metadata"
        onClick={toggle}
        onPlay={() => setPlaying(true)}
        onPause={() => setPlaying(false)}
        onTimeUpdate={(e) => setTime(e.currentTarget.currentTime)}
        onLoadedMetadata={(e) => setTotal(Number.isFinite(e.currentTarget.duration) ? e.currentTarget.duration : 0)}
        onError={() => setFailed(true)}
      />
      {!playing ? (
        <button type="button" className="mp-video-big" onClick={toggle} aria-label="Play" tabIndex={-1}>
          <Play size={26} fill="currentColor" aria-hidden="true" />
        </button>
      ) : null}
      <div className="mp-video-bar">
        <button type="button" className="mp-media-btn" onClick={toggle} aria-label={playing ? 'Pause' : 'Play'}>
          {playing ? <Pause size={15} fill="currentColor" aria-hidden="true" /> : <Play size={15} fill="currentColor" aria-hidden="true" />}
        </button>
        <input
          className="mp-video-seek"
          type="range"
          min={0}
          max={total || 0}
          step={0.01}
          value={Math.min(time, total || 0)}
          onChange={onSeek}
          aria-label="Seek"
          aria-valuetext={`${formatClock(time)} of ${formatClock(total)}`}
          style={{ ['--mp-seek' as string]: `${pct}%` }}
        />
        <span className="mp-video-time">{formatClock(time)} / {formatClock(total)}</span>
        <button type="button" className="mp-media-btn" aria-pressed={looping} onClick={() => setLooping((l) => !l)} aria-label="Loop" title="Loop">
          <Repeat size={15} aria-hidden="true" />
        </button>
        <button type="button" className="mp-media-btn" aria-pressed={muted} onClick={() => setMuted((m) => !m)} aria-label="Mute" title={muted ? 'Unmute' : 'Mute'}>
          {muted ? <VolumeX size={15} aria-hidden="true" /> : <Volume2 size={15} aria-hidden="true" />}
        </button>
        <button type="button" className="mp-media-btn" onClick={fullscreen} aria-label="Full screen" title="Full screen">
          <Maximize2 size={15} aria-hidden="true" />
        </button>
      </div>
    </div>
  );
}

export default VideoPlayer;
