import { useCallback, useEffect, useRef, useState, type KeyboardEvent, type PointerEvent } from 'react';
import { Pause, Play } from 'lucide-react';
import './media.css';

export interface WaveformPlayerProps {
  /** The audio URL. Leave it out and pass `load` to fetch the audio only when the listener presses play or seeks. */
  src?: string;
  /**
   * Fetches the audio on first use and answers its URL: a gallery of songs draws every waveform from `peaks` at once
   * and downloads a song only when someone plays it (a song master can be tens of megabytes).
   */
  load?: () => Promise<string>;
  /** The audio itself, when the caller has it (an object URL in `src`): peaks are decoded from it without a fetch. */
  data?: Blob;
  /** Precomputed peaks in 0..1 (any length). Decoded from the audio when omitted. */
  peaks?: number[];
  title?: string;
  /** Seconds; shown before the audio metadata has loaded. */
  duration?: number;
  className?: string;
  compact?: boolean;
  /**
   * The player's audio element, once it exists (and null when it goes away), for views that follow the playback, such
   * as synced lyrics: they read `currentTime`, listen to its events and may seek it.
   */
  onAudio?: (audio: HTMLAudioElement | null) => void;
}

// Only one player sounds at a time.
const players = new Set<HTMLAudioElement>();
function pauseOthers(me: HTMLAudioElement): void {
  for (const a of players) if (a !== me && !a.paused) a.pause();
}

export function formatClock(seconds: number): string {
  if (!Number.isFinite(seconds) || seconds < 0) return '0:00';
  const s = Math.floor(seconds);
  const m = Math.floor(s / 60);
  return `${m}:${String(s % 60).padStart(2, '0')}`;
}

/** Max-pools (or stretches) `peaks` to `count` bars. */
export function resamplePeaks(peaks: readonly number[], count: number): number[] {
  const out = new Array<number>(Math.max(0, count)).fill(0);
  const n = peaks.length;
  if (n === 0 || count <= 0) return out;
  for (let i = 0; i < count; i += 1) {
    const a = Math.floor((i * n) / count);
    const b = Math.max(a + 1, Math.floor(((i + 1) * n) / count));
    let m = 0;
    for (let j = a; j < b && j < n; j += 1) m = Math.max(m, Math.abs(peaks[j] ?? 0));
    out[i] = Math.min(1, m);
  }
  return out;
}

async function decodePeaks(src: string | Blob, signal: AbortSignal, buckets = 400): Promise<{ peaks: number[]; duration: number }> {
  // A Blob is read directly rather than fetched through its object URL: no second request, and it works under any
  // content security policy (the server's allows blob: in connect-src, an embedding page's may not).
  const data = typeof src === 'string' ? await (await fetch(src, { signal })).arrayBuffer() : await src.arrayBuffer();
  if (signal.aborted) throw new DOMException('Aborted', 'AbortError');
  const Ctx = window.AudioContext ?? (window as unknown as { webkitAudioContext?: typeof AudioContext }).webkitAudioContext;
  if (!Ctx) throw new Error('Web Audio is unavailable');
  const ctx = new Ctx();
  try {
    const audio = await ctx.decodeAudioData(data);
    const ch = audio.getChannelData(0);
    const step = Math.max(1, Math.floor(ch.length / buckets));
    const peaks: number[] = [];
    let max = 0;
    for (let i = 0; i < buckets; i += 1) {
      let m = 0;
      const end = Math.min(ch.length, (i + 1) * step);
      for (let j = i * step; j < end; j += 1) {
        const v = Math.abs(ch[j] ?? 0);
        if (v > m) m = v;
      }
      peaks.push(m);
      if (m > max) max = m;
    }
    return { peaks: max > 0 ? peaks.map((p) => p / max) : peaks, duration: audio.duration };
  } finally {
    void ctx.close();
  }
}

/** Seconds the shown clock of a playing player moves by at most per update (4 Hz at normal speed). */
export const CLOCK_STEP_S = 0.25;

function cssVar(el: Element, name: string, fallback: string): string {
  return getComputedStyle(el).getPropertyValue(name).trim() || fallback;
}

const BAR = 3;
const GAP = 2;

export function WaveformPlayer({ src: given, load, data, peaks, title, duration, className, compact = false, onAudio }: WaveformPlayerProps) {
  const [fetched, setFetched] = useState<string | null>(null);
  const [fetching, setFetching] = useState(false);
  const src = given ?? fetched ?? '';
  const loadRef = useRef(load);
  loadRef.current = load;
  /** What the listener asked for before the audio was here: play, and / or a position (0..1). */
  const wantRef = useRef<{ play: boolean; at: number | null } | null>(null);
  const audioRef = useRef<HTMLAudioElement | null>(null);
  const onAudioRef = useRef(onAudio);
  onAudioRef.current = onAudio;
  const canvasRef = useRef<HTMLCanvasElement>(null);
  const waveRef = useRef<HTMLDivElement>(null);
  const peaksRef = useRef<number[]>(peaks ?? []);
  const hoverRef = useRef<number | null>(null);
  const rafRef = useRef(0);
  const dragRef = useRef(false);
  const [playing, setPlaying] = useState(false);
  const [time, setTime] = useState(0);
  /** The colours, read from CSS variables once and again on a theme change (not 3-4 getComputedStyle calls per frame). */
  const colorsRef = useRef<{ rest: string; c1: string; c2: string; ink: string } | null>(null);
  const [total, setTotal] = useState(duration ?? 0);
  const [failed, setFailed] = useState(false);
  const [decoding, setDecoding] = useState(!peaks);

  const draw = useCallback(() => {
    const canvas = canvasRef.current;
    const wrap = waveRef.current;
    const audio = audioRef.current;
    if (!canvas || !wrap) return;
    const w = wrap.clientWidth;
    const h = wrap.clientHeight;
    if (w === 0 || h === 0) return;
    const dpr = Math.min(window.devicePixelRatio || 1, 2);
    if (canvas.width !== Math.round(w * dpr) || canvas.height !== Math.round(h * dpr)) {
      canvas.width = Math.round(w * dpr);
      canvas.height = Math.round(h * dpr);
    }
    const g = canvas.getContext('2d');
    if (!g) return;
    g.setTransform(dpr, 0, 0, dpr, 0, 0);
    g.clearRect(0, 0, w, h);

    const count = Math.max(1, Math.floor((w + GAP) / (BAR + GAP)));
    const bars = resamplePeaks(peaksRef.current, count);
    const dur = audio && Number.isFinite(audio.duration) && audio.duration > 0 ? audio.duration : 0;
    const frac = dur > 0 && audio ? Math.min(1, audio.currentTime / dur) : 0;
    const playedX = frac * w;

    colorsRef.current ??= {
      rest: cssVar(wrap, '--mp-line-3', 'rgba(150,140,200,.4)'),
      c1: cssVar(wrap, '--mp-violet', '#9d8cff'),
      c2: cssVar(wrap, '--mp-gold', '#f2bd6b'),
      ink: cssVar(wrap, '--mp-ink-1', '#fff'),
    };
    const { rest, c1, c2, ink } = colorsRef.current;
    const grad = g.createLinearGradient(0, 0, w, 0);
    grad.addColorStop(0, c1);
    grad.addColorStop(1, c2);

    const mid = h / 2;
    const maxBar = h - 4;
    const empty = peaksRef.current.length === 0;
    for (let i = 0; i < count; i += 1) {
      const x = i * (BAR + GAP);
      const amp = empty ? 0.08 : Math.max(0.06, bars[i] ?? 0);
      const bh = Math.max(BAR, amp * maxBar);
      const y = mid - bh / 2;
      const center = x + BAR / 2;
      g.fillStyle = center <= playedX ? grad : rest;
      g.beginPath();
      g.roundRect(x, y, BAR, bh, BAR / 2);
      g.fill();
    }

    const hover = hoverRef.current;
    if (hover !== null) {
      g.fillStyle = ink;
      g.globalAlpha = 0.75;
      g.fillRect(Math.round(hover) - 0.5, 0, 1, h);
      g.globalAlpha = 1;
    }
  }, []);

  // Audio element lifecycle.
  useEffect(() => {
    const audio = new Audio();
    audio.preload = 'metadata';
    if (src) audio.src = src;
    audioRef.current = audio;
    players.add(audio);
    setFailed(false);
    setPlaying(false);
    setTime(0);

    // The canvas follows every frame; the clock (React state) moves at most 4 times a second.
    let shown = -Infinity;
    const tick = () => {
      if (Math.abs(audio.currentTime - shown) >= CLOCK_STEP_S) {
        shown = audio.currentTime;
        setTime(shown);
      }
      draw();
      rafRef.current = audio.paused ? 0 : requestAnimationFrame(tick);
    };
    const onPlay = () => {
      pauseOthers(audio);
      setPlaying(true);
      if (!rafRef.current) rafRef.current = requestAnimationFrame(tick);
    };
    const onPause = () => { setPlaying(false); setTime(audio.currentTime); draw(); };
    const onMeta = () => {
      if (Number.isFinite(audio.duration)) setTotal(audio.duration);
      // A lazily loaded song: do what was asked before it arrived.
      const want = wantRef.current;
      if (want && Number.isFinite(audio.duration)) {
        wantRef.current = null;
        if (want.at !== null) audio.currentTime = Math.min(audio.duration - 0.01, Math.max(0, want.at * audio.duration));
        if (want.play) void audio.play().catch(() => setFailed(true));
      }
      draw();
    };
    const onSeek = () => { setTime(audio.currentTime); draw(); };
    const onEnded = () => { audio.currentTime = 0; setPlaying(false); setTime(0); draw(); };
    const onError = () => { if (audio.getAttribute('src')) setFailed(true); };
    audio.addEventListener('play', onPlay);
    audio.addEventListener('pause', onPause);
    audio.addEventListener('loadedmetadata', onMeta);
    audio.addEventListener('durationchange', onMeta);
    audio.addEventListener('seeked', onSeek);
    audio.addEventListener('ended', onEnded);
    audio.addEventListener('error', onError);
    onAudioRef.current?.(audio);
    return () => {
      onAudioRef.current?.(null);
      if (rafRef.current) cancelAnimationFrame(rafRef.current);
      rafRef.current = 0;
      audio.pause();
      audio.removeAttribute('src');
      audio.load();
      players.delete(audio);
      audio.removeEventListener('play', onPlay);
      audio.removeEventListener('pause', onPause);
      audio.removeEventListener('loadedmetadata', onMeta);
      audio.removeEventListener('durationchange', onMeta);
      audio.removeEventListener('seeked', onSeek);
      audio.removeEventListener('ended', onEnded);
      audio.removeEventListener('error', onError);
      audioRef.current = null;
    };
  }, [src, draw]);

  // Peaks: given, or decoded once.
  useEffect(() => {
    if (peaks) {
      peaksRef.current = peaks;
      setDecoding(false);
      draw();
      return;
    }
    if (!data && !src) {
      // Lazy audio without peaks: nothing to draw from until it is played.
      setDecoding(false);
      return;
    }
    const ac = new AbortController();
    setDecoding(true);
    decodePeaks(data ?? src, ac.signal)
      .then((r) => {
        peaksRef.current = r.peaks;
        setTotal((t) => (t > 0 ? t : r.duration));
        setDecoding(false);
        draw();
      })
      .catch(() => { if (!ac.signal.aborted) setDecoding(false); });
    return () => ac.abort();
  }, [src, peaks, draw]);

  // Redraw on resize and on theme change (colours are read from CSS variables at draw time).
  useEffect(() => {
    const wrap = waveRef.current;
    if (!wrap) return;
    const ro = new ResizeObserver(() => draw());
    ro.observe(wrap);
    const mo = new MutationObserver(() => {
      colorsRef.current = null;
      draw();
    });
    mo.observe(document.documentElement, { attributes: true, attributeFilter: ['data-theme', 'data-palette', 'style', 'class'] });
    draw();
    return () => { ro.disconnect(); mo.disconnect(); };
  }, [draw]);

  /** Fetch the audio of a lazy player once, then do `want` (play and / or seek). */
  const fetchAudio = useCallback((want: { play: boolean; at: number | null }) => {
    wantRef.current = { play: want.play || !!wantRef.current?.play, at: want.at ?? wantRef.current?.at ?? null };
    if (fetching || !loadRef.current) return;
    setFetching(true);
    loadRef.current().then(
      (url) => { setFetched(url); setFetching(false); },
      () => { setFetching(false); setFailed(true); },
    );
  }, [fetching]);
  const lazyPending = !given && !fetched && !!load;

  const toggle = useCallback(() => {
    const a = audioRef.current;
    if (!a) return;
    if (lazyPending) {
      fetchAudio({ play: true, at: null });
      return;
    }
    if (a.paused) void a.play().catch(() => setFailed(true));
    else a.pause();
  }, [lazyPending, fetchAudio]);

  const seekTo = useCallback((seconds: number) => {
    const a = audioRef.current;
    if (!a || !Number.isFinite(a.duration)) return;
    a.currentTime = Math.min(Math.max(0, seconds), Math.max(0, a.duration - 0.01));
    setTime(a.currentTime);
    draw();
  }, [draw]);

  const seekFromPointer = useCallback((clientX: number) => {
    const wrap = waveRef.current;
    const a = audioRef.current;
    if (wrap && lazyPending) {
      // A click on the waveform of a song that is not here yet: fetch it and start playing from there.
      const r = wrap.getBoundingClientRect();
      fetchAudio({ play: true, at: Math.min(1, Math.max(0, (clientX - r.left) / Math.max(1, r.width))) });
      return;
    }
    if (!wrap || !a || !Number.isFinite(a.duration)) return;
    const r = wrap.getBoundingClientRect();
    seekTo(((clientX - r.left) / Math.max(1, r.width)) * a.duration);
    // `lazyPending` must be a dependency: with only `seekTo` the callback kept the first render's `true`, so after a
    // lazily loaded song arrived every click took the fetch branch again and nothing seeked (UI-09).
  }, [seekTo, lazyPending, fetchAudio]);

  const onPointerDown = (e: PointerEvent<HTMLDivElement>) => {
    if (e.button !== 0) return;
    dragRef.current = true;
    e.currentTarget.setPointerCapture(e.pointerId);
    seekFromPointer(e.clientX);
  };
  const onPointerMove = (e: PointerEvent<HTMLDivElement>) => {
    const r = e.currentTarget.getBoundingClientRect();
    hoverRef.current = e.pointerType === 'mouse' ? Math.min(Math.max(0, e.clientX - r.left), r.width) : null;
    if (dragRef.current) seekFromPointer(e.clientX);
    else draw();
  };
  const onPointerUp = (e: PointerEvent<HTMLDivElement>) => {
    dragRef.current = false;
    if (e.currentTarget.hasPointerCapture(e.pointerId)) e.currentTarget.releasePointerCapture(e.pointerId);
  };
  const onPointerLeave = () => { hoverRef.current = null; draw(); };

  const onKeyDown = (e: KeyboardEvent<HTMLDivElement>) => {
    const a = audioRef.current;
    if (!a) return;
    const dur = Number.isFinite(a.duration) ? a.duration : 0;
    const step = e.shiftKey ? 5 : Math.max(0.25, dur / 20);
    switch (e.key) {
      case ' ':
      case 'Enter':
      case 'k':
        e.preventDefault();
        toggle();
        break;
      case 'ArrowRight':
      case 'ArrowUp':
        e.preventDefault();
        seekTo(a.currentTime + step);
        break;
      case 'ArrowLeft':
      case 'ArrowDown':
        e.preventDefault();
        seekTo(a.currentTime - step);
        break;
      case 'Home':
        e.preventDefault();
        seekTo(0);
        break;
      case 'End':
        e.preventDefault();
        seekTo(dur);
        break;
      default:
    }
  };

  const shown = total > 0 ? total : duration ?? 0;
  return (
    <div data-testid="wave-player" data-time={time.toFixed(2)} data-playing={playing ? 'true' : 'false'} data-loaded={src ? 'true' : 'false'} className={`mp-wave${compact ? ' mp-wave--compact' : ''}${playing ? ' is-playing' : ''}${failed ? ' is-failed' : ''}${fetching ? ' is-fetching' : ''}${className ? ` ${className}` : ''}`}>
      <button type="button" className="mp-wave-play" onClick={toggle} disabled={failed} aria-busy={fetching} aria-label={fetching ? `Loading${title ? ` ${title}` : ''}` : playing ? `Pause${title ? ` ${title}` : ''}` : `Play${title ? ` ${title}` : ''}`}>
        {fetching ? <span className="mp-wave-spin" aria-hidden="true" /> : playing ? <Pause size={compact ? 15 : 18} aria-hidden="true" fill="currentColor" /> : <Play size={compact ? 15 : 18} aria-hidden="true" fill="currentColor" />}
      </button>
      <div className="mp-wave-main">
        {title && !compact ? <div className="mp-wave-title" title={title}>{title}</div> : null}
        <div
          ref={waveRef}
          className={`mp-wave-canvas${decoding ? ' is-decoding' : ''}`}
          role="slider"
          tabIndex={0}
          aria-label={title ? `Seek in ${title}` : 'Seek'}
          aria-valuemin={0}
          aria-valuemax={Math.round(shown)}
          aria-valuenow={Math.round(time)}
          aria-valuetext={`${formatClock(time)} of ${formatClock(shown)}`}
          onPointerDown={onPointerDown}
          onPointerMove={onPointerMove}
          onPointerUp={onPointerUp}
          onPointerCancel={onPointerUp}
          onPointerLeave={onPointerLeave}
          onKeyDown={onKeyDown}
        >
          <canvas ref={canvasRef} aria-hidden="true" />
        </div>
      </div>
      <div className="mp-wave-time" aria-hidden="true">
        {failed ? 'Unavailable' : <><b>{formatClock(time)}</b><span> / {formatClock(shown)}</span></>}
      </div>
    </div>
  );
}

export default WaveformPlayer;
