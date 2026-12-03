import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { LocateFixed, MicVocal, Music2 } from 'lucide-react';
import { activeLine, lineProgress, parseLrc, type Lrc } from './lrc';
import './lyrics.css';

export interface SyncedLyricsProps {
  /** The LRC text (or an already parsed file). */
  lrc: string | Lrc;
  /** The audio element that plays the song (`WaveformPlayer`'s `onAudio`). Without it the lyrics are shown still. */
  audio: HTMLAudioElement | null;
  /** Song length in seconds, used to time the last line's sweep. */
  duration?: number;
  /** Height of the scrolling box in pixels. */
  height?: number;
  title?: string;
  className?: string;
}

/** Seconds of manual scrolling after which the view stops following the song (until "Follow" is pressed). */
const HOLD_MS = 4000;

function reducedMotion(): boolean {
  return typeof window !== 'undefined' && !!window.matchMedia?.('(prefers-reduced-motion: reduce)').matches;
}

/**
 * Lyrics that scroll with the song, karaoke style: the line being sung is large and fills from left to right in time,
 * sung lines fade, and a click on a line jumps the song there. The view follows the song; scrolling it by hand pauses
 * that for a few seconds (or until "Follow").
 */
export function SyncedLyrics({ lrc, audio, duration, height = 220, title = 'Sing along', className }: SyncedLyricsProps) {
  const parsed = useMemo(() => (typeof lrc === 'string' ? parseLrc(lrc) : lrc), [lrc]);
  const lines = parsed.lines;
  const boxRef = useRef<HTMLDivElement>(null);
  const lineRefs = useRef<(HTMLLIElement | null)[]>([]);
  const [active, setActive] = useState(-1);
  const [playing, setPlaying] = useState(false);
  const [follow, setFollow] = useState(true);
  const activeRef = useRef(-1);
  const holdRef = useRef(0);
  const autoScrollRef = useRef(false);

  const scrollToLine = useCallback((i: number, smooth: boolean) => {
    const box = boxRef.current;
    const el = lineRefs.current[Math.max(0, i)];
    if (!box || !el) return;
    const top = el.offsetTop - box.clientHeight / 2 + el.clientHeight / 2;
    autoScrollRef.current = true;
    box.scrollTo({ top: Math.max(0, top), behavior: smooth && !reducedMotion() ? 'smooth' : 'auto' });
    window.setTimeout(() => { autoScrollRef.current = false; }, 450);
  }, []);

  // Follow the audio: a frame loop while it plays, single updates on seek and pause.
  useEffect(() => {
    if (!audio) return;
    let raf = 0;
    const update = () => {
      const t = audio.currentTime;
      const i = activeLine(lines, t);
      if (i !== activeRef.current) {
        activeRef.current = i;
        setActive(i);
      }
      const el = i >= 0 ? lineRefs.current[i] : null;
      if (el) el.style.setProperty('--mp-lyric-p', `${(lineProgress(lines, i, t, duration || audio.duration) * 100).toFixed(1)}%`);
    };
    const loop = () => {
      update();
      raf = audio.paused ? 0 : requestAnimationFrame(loop);
    };
    const onPlay = () => { setPlaying(true); if (!raf) raf = requestAnimationFrame(loop); };
    const onPause = () => { setPlaying(false); update(); };
    audio.addEventListener('play', onPlay);
    audio.addEventListener('pause', onPause);
    audio.addEventListener('seeked', update);
    audio.addEventListener('timeupdate', update);
    audio.addEventListener('ended', onPause);
    update();
    if (!audio.paused) onPlay();
    return () => {
      if (raf) cancelAnimationFrame(raf);
      audio.removeEventListener('play', onPlay);
      audio.removeEventListener('pause', onPause);
      audio.removeEventListener('seeked', update);
      audio.removeEventListener('timeupdate', update);
      audio.removeEventListener('ended', onPause);
    };
  }, [audio, lines, duration]);

  // Keep the line being sung in the middle of the box.
  useEffect(() => {
    if (!follow || Date.now() < holdRef.current) return;
    scrollToLine(active, true);
  }, [active, follow, scrollToLine]);

  const onUserScroll = () => {
    if (autoScrollRef.current) return;
    holdRef.current = Date.now() + HOLD_MS;
    setFollow(false);
  };

  // Manual scrolling only pauses following for a while.
  useEffect(() => {
    if (follow) return;
    const id = window.setTimeout(() => setFollow(true), HOLD_MS);
    return () => window.clearTimeout(id);
  }, [follow]);

  const seek = (t: number) => {
    if (!audio) return;
    audio.currentTime = Math.max(0, t);
    holdRef.current = 0;
    setFollow(true);
    if (audio.paused) void audio.play().catch(() => undefined);
  };

  const first = lines[0]?.time ?? 0;
  const intro = active < 0 && first > 0;
  return (
    <section className={`mp-lyrics${playing ? ' is-playing' : ''}${className ? ` ${className}` : ''}`} aria-label={title} data-testid="synced-lyrics">
      <header className="mp-lyrics__head">
        <span className="mp-lyrics__badge" aria-hidden><MicVocal size={14} /></span>
        <b>{title}</b>
        <span className="mp-lyrics__eq" aria-hidden><i /><i /><i /></span>
        <span className="mp-lyrics__grow" />
        {!follow && (
          <button type="button" className="mp-lyrics__follow" onClick={() => { holdRef.current = 0; setFollow(true); scrollToLine(activeRef.current, true); }}>
            <LocateFixed size={13} aria-hidden /> Follow
          </button>
        )}
      </header>
      <div ref={boxRef} className="mp-lyrics__box" style={{ height }} onWheel={onUserScroll} onTouchMove={onUserScroll} tabIndex={0} aria-label="Lyrics, timed to the song">
        <ol className="mp-lyrics__list">
          <li className={`mp-lyrics__intro${intro ? ' is-on' : ''}`} aria-hidden>
            <Music2 size={14} /> <span className="mp-lyrics__dots"><i /><i /><i /></span>
          </li>
          {lines.map((l, i) => (
            <li
              key={`${i}-${l.time}`}
              ref={(el) => { lineRefs.current[i] = el; }}
              className={`mp-lyrics__line${l.section ? ' is-section' : ''}${i === active ? ' is-on' : i < active ? ' is-past' : ''}`}
              aria-current={i === active ? 'true' : undefined}
              data-time={l.time.toFixed(2)}
            >
              <button type="button" onClick={() => seek(l.time)} disabled={!audio} title={audio ? `Play from ${fmt(l.time)}` : undefined}>
                {l.section ? l.text : l.text || '♪'}
              </button>
            </li>
          ))}
        </ol>
      </div>
    </section>
  );
}

function fmt(t: number): string {
  const s = Math.floor(t);
  return `${Math.floor(s / 60)}:${String(s % 60).padStart(2, '0')}`;
}
