import { useCallback, useEffect, useMemo, useRef, useState, type KeyboardEvent, type PointerEvent } from 'react';
import clsx from 'clsx';
import { AudioWaveform, CopyPlus, Eraser, Play, RotateCcw, Scissors, Square, TrendingDown, TrendingUp, Volume2, X } from 'lucide-react';
import { Button, Input, Segmented, Slider } from '../components/core';
import { resamplePeaks } from './WaveformPlayer';
import {
  TRIM_LIMITS, clampTrim, describeTrim, envelopeAt, formatGain, formatTrimTime, initialTrim, isUntouched, keptLength, moveHandle,
  outputTimeAt, playSegments, sourceTimeAt, trimRequest, type TrimMode, type TrimRequest, type TrimSettings,
} from './trim';
import './trim.css';

export interface TrimEditorProps {
  /** The audio (an object URL or any URL the browser may fetch). */
  src: string;
  /** The audio itself, when the caller has it: decoded without a fetch. */
  data?: Blob;
  /** Precomputed peaks in 0..1 (any length). Decoded from the audio when omitted. */
  peaks?: number[];
  /** Seconds. Read from the audio when omitted. */
  duration?: number;
  title?: string;
  /** What the thing is called in the labels: "sound" or "song". */
  noun?: string;
  /** Save the new clip; the editor shows the wait. A thrown error is shown under the buttons. */
  onSave: (request: TrimRequest) => Promise<unknown> | unknown;
  onClose?: () => void;
  className?: string;
}

const BARS = 140;
type Drag = { kind: 'start' | 'end' } | { kind: 'range'; anchor: number };

async function decodeAudio(src: string | Blob, signal: AbortSignal): Promise<AudioBuffer> {
  const bytes = typeof src === 'string' ? await (await fetch(src, { signal })).arrayBuffer() : await src.arrayBuffer();
  if (signal.aborted) throw new DOMException('Aborted', 'AbortError');
  const Ctx = window.AudioContext ?? (window as unknown as { webkitAudioContext?: typeof AudioContext }).webkitAudioContext;
  if (!Ctx) throw new Error('This browser cannot play a preview (no Web Audio)');
  const ctx = new Ctx();
  try {
    return await ctx.decodeAudioData(bytes);
  } finally {
    void ctx.close();
  }
}

function peaksOf(buffer: AudioBuffer, buckets = 600): number[] {
  const ch = buffer.getChannelData(0);
  const step = Math.max(1, Math.floor(ch.length / buckets));
  const out: number[] = [];
  let top = 0;
  for (let i = 0; i < buckets; i += 1) {
    let m = 0;
    for (let j = i * step, end = Math.min(ch.length, (i + 1) * step); j < end; j += 1) m = Math.max(m, Math.abs(ch[j] ?? 0));
    out.push(m);
    top = Math.max(top, m);
  }
  return top > 0 ? out.map((p) => p / top) : out;
}

/**
 * Trim and fade editor for a finished sound or song: drag the start and end handles on the waveform (or drag across
 * it to select), choose to keep the selection or cut it out, set fades and volume, preview the result in the
 * browser, then save it as a new clip (`onSave` gets the `POST /v1/jobs/{id}/clip` body).
 */
export function TrimEditor({ src, data, peaks, duration, title, noun = 'sound', onSave, onClose, className }: TrimEditorProps) {
  const [total, setTotal] = useState(duration && duration > 0 ? duration : 0);
  const [wave, setWave] = useState<number[]>(peaks ?? []);
  const [t, setT] = useState<TrimSettings>(() => initialTrim(duration && duration > 0 ? duration : 0));
  const [name, setName] = useState('');
  /** A preview is playing. The playhead itself moves through its DOM node, not React state (no redraw per frame). */
  const [playing, setPlaying] = useState(false);
  const playheadRef = useRef<HTMLDivElement>(null);
  const totalRef = useRef(0);
  const [busy, setBusy] = useState<'decoding' | 'saving' | null>(null);
  const [error, setError] = useState<string | null>(null);
  const bufferRef = useRef<AudioBuffer | null>(null);
  const decodingRef = useRef<Promise<AudioBuffer> | null>(null);
  const playRef = useRef<{ ctx: AudioContext; raf: number } | null>(null);
  const waveRef = useRef<HTMLDivElement>(null);
  const dragRef = useRef<Drag | null>(null);

  // The audio is decoded once: for the peaks when none were given, else on the first preview.
  const decode = useCallback((signal?: AbortSignal): Promise<AudioBuffer> => {
    if (bufferRef.current) return Promise.resolve(bufferRef.current);
    if (!decodingRef.current) {
      const ac = new AbortController();
      signal?.addEventListener('abort', () => ac.abort());
      decodingRef.current = decodeAudio(data ?? src, ac.signal).then((buffer) => {
        bufferRef.current = buffer;
        return buffer;
      }, (e: unknown) => {
        decodingRef.current = null;
        throw e;
      });
    }
    return decodingRef.current;
  }, [data, src]);

  useEffect(() => {
    bufferRef.current = null;
    decodingRef.current = null;
    if (peaks?.length && duration && duration > 0) return;
    const ac = new AbortController();
    decode(ac.signal).then((buffer) => {
      if (!peaks?.length) setWave(peaksOf(buffer));
      if (!(duration && duration > 0)) {
        setTotal(buffer.duration);
        setT(initialTrim(buffer.duration));
      }
    }, (e: unknown) => { if (!ac.signal.aborted) setError(`The audio could not be read: ${e instanceof Error ? e.message : String(e)}`); });
    return () => ac.abort();
  }, [src, data, peaks, duration, decode]);

  useEffect(() => { if (peaks?.length) setWave(peaks); }, [peaks]);

  const stop = useCallback(() => {
    const p = playRef.current;
    playRef.current = null;
    if (p) {
      cancelAnimationFrame(p.raf);
      void p.ctx.close();
    }
    setPlaying(false);
  }, []);
  useEffect(() => stop, [stop]);
  /** Put the playhead at `seconds` of the source, straight on its node (called every animation frame of a preview). */
  const movePlayhead = (seconds: number) => {
    const el = playheadRef.current;
    if (el) el.style.left = `${totalRef.current > 0 ? (seconds / totalRef.current) * 100 : 0}%`;
  };

  const update = useCallback((next: TrimSettings) => {
    stop();
    setError(null);
    setT(clampTrim(next, total));
  }, [stop, total]);

  // ---- preview: the kept piece(s) through a gain node with the same envelope the worker applies
  const preview = useCallback(async () => {
    if (playRef.current) { stop(); return; }
    setError(null);
    setBusy('decoding');
    let buffer: AudioBuffer;
    try {
      buffer = await decode();
    } catch (e) {
      setError(`The preview could not start: ${e instanceof Error ? e.message : String(e)}`);
      return;
    } finally {
      setBusy(null);
    }
    const Ctx = window.AudioContext ?? (window as unknown as { webkitAudioContext?: typeof AudioContext }).webkitAudioContext;
    if (!Ctx) return;
    const ctx = new Ctx();
    const length = keptLength(t, total);
    const gain = ctx.createGain();
    gain.connect(ctx.destination);
    const at = ctx.currentTime + 0.05;
    // Sample the envelope (gain x fades) into a curve: linear ramps, exactly the worker's shape.
    const points = Math.max(2, Math.min(2000, Math.ceil(length * 200)));
    const curve = new Float32Array(points);
    for (let i = 0; i < points; i += 1) curve[i] = envelopeAt(t, length, (i / (points - 1)) * length);
    if (length > 0) gain.gain.setValueCurveAtTime(curve, at, length);
    let offset = 0;
    for (const [from, to] of playSegments(t, total)) {
      const node = ctx.createBufferSource();
      node.buffer = buffer;
      node.connect(gain);
      node.start(at + offset, from, to - from);
      offset += to - from;
    }
    const tick = () => {
      const p = playRef.current;
      if (!p || p.ctx !== ctx) return;
      const elapsed = ctx.currentTime - at;
      if (elapsed >= length) { stop(); return; }
      movePlayhead(sourceTimeAt(t, Math.max(0, elapsed)));
      p.raf = requestAnimationFrame(tick);
    };
    playRef.current = { ctx, raf: requestAnimationFrame(tick) };
    setPlaying(true);
    movePlayhead(sourceTimeAt(t, 0));
  }, [decode, stop, t, total]);

  // ---- pointer: drag a handle, or drag across the wave to make a new selection
  const timeAt = (clientX: number): number => {
    const r = waveRef.current?.getBoundingClientRect();
    if (!r || r.width <= 0) return 0;
    return Math.min(total, Math.max(0, ((clientX - r.left) / r.width) * total));
  };
  const onPointerDown = (e: PointerEvent<HTMLDivElement>) => {
    if (e.button !== 0 || total <= 0) return;
    const handle = (e.target as HTMLElement).closest<HTMLElement>('[data-handle]')?.dataset['handle'];
    const at = timeAt(e.clientX);
    dragRef.current = handle === 'start' || handle === 'end' ? { kind: handle } : { kind: 'range', anchor: at };
    e.currentTarget.setPointerCapture(e.pointerId);
  };
  const onPointerMove = (e: PointerEvent<HTMLDivElement>) => {
    const drag = dragRef.current;
    if (!drag) return;
    const at = timeAt(e.clientX);
    // A click alone changes nothing; a drag of a few pixels selects a new range.
    if (drag.kind === 'range') {
      if (Math.abs(at - drag.anchor) < (total / Math.max(1, waveRef.current?.clientWidth ?? 1)) * 4) return;
      update({ ...t, start: Math.min(drag.anchor, at), end: Math.max(drag.anchor, at) });
    }
    else update(moveHandle(t, drag.kind, at, total));
  };
  const onPointerUp = (e: PointerEvent<HTMLDivElement>) => {
    dragRef.current = null;
    if (e.currentTarget.hasPointerCapture(e.pointerId)) e.currentTarget.releasePointerCapture(e.pointerId);
  };
  const onHandleKey = (which: 'start' | 'end') => (e: KeyboardEvent<HTMLDivElement>) => {
    const step = e.shiftKey ? 1 : e.altKey ? 0.01 : 0.1;
    const now = which === 'start' ? t.start : t.end;
    const to = e.key === 'ArrowRight' || e.key === 'ArrowUp' ? now + step
      : e.key === 'ArrowLeft' || e.key === 'ArrowDown' ? now - step
      : e.key === 'Home' ? 0
      : e.key === 'End' ? total
      : null;
    if (to === null) return;
    e.preventDefault();
    update(moveHandle(t, which, to, total));
  };

  const setMode = (mode: TrimMode) => {
    // Cutting out the whole sound would leave nothing: start from the middle third instead.
    const whole = t.start <= 0.001 && t.end >= total - 0.001;
    update(mode === 'remove' && whole ? { ...t, mode, start: total / 3, end: (2 * total) / 3 } : { ...t, mode });
  };

  const save = async () => {
    stop();
    setBusy('saving');
    setError(null);
    try {
      await onSave(trimRequest(t, total, name));
    } catch (e) {
      setError(e instanceof Error ? e.message : String(e));
    } finally {
      setBusy(null);
    }
  };

  // ---- drawing
  const length = keptLength(t, total);
  const bars = useMemo(() => resamplePeaks(wave, BARS), [wave]);
  const pct = (s: number) => (total > 0 ? (s / total) * 100 : 0);
  totalRef.current = total;
  const unity = 50;
  // Envelope polyline over the source: y = 100 at silence, `unity` at 0 dB, the top at +6 dB and above.
  const envelope = useMemo(() => {
    if (total <= 0) return '';
    const n = 240;
    const yOf = (v: number) => 100 - Math.min(1, v / 2) * 100;
    const pts: string[] = [];
    for (let i = 0; i <= n; i += 1) {
      const s = (i / n) * total;
      const out = outputTimeAt(t, s);
      pts.push(`${((i / n) * 1000).toFixed(1)},${(out === null ? 100 : yOf(envelopeAt(t, length, out))).toFixed(2)}`);
    }
    return pts.join(' ');
  }, [t, total, length]);
  // The waveform (BARS bar groups) is drawn again only when the audio or the trim changes, not while a preview plays.
  const barsSvg = useMemo(() => (
    <svg viewBox="0 0 1000 100" preserveAspectRatio="none" aria-hidden className="mp-trim__svg">
      <line x1="0" x2="1000" y1={unity} y2={unity} className="mp-trim__unity" vectorEffect="non-scaling-stroke" />
      {bars.map((v, i) => {
        const s = ((i + 0.5) / BARS) * total;
        const out = outputTimeAt(t, s);
        const h = Math.max(2, v * 92);
        const shaped = out === null ? 0 : Math.max(1.5, Math.min(96, v * 92 * envelopeAt(t, length, out)));
        const x = (i / BARS) * 1000;
        const w = (1000 / BARS) * 0.62;
        return (
          <g key={i}>
            <rect x={x} y={50 - h / 2} width={w} height={h} className="mp-trim__ghost" rx={1} />
            {out !== null && <rect x={x} y={50 - shaped / 2} width={w} height={shaped} className="mp-trim__bar" rx={1} />}
          </g>
        );
      })}
      <polyline points={envelope} className="mp-trim__env" vectorEffect="non-scaling-stroke" />
    </svg>
  ), [bars, t, total, length, envelope]);
  const shades: [number, number][] = t.mode === 'keep' ? [[0, t.start], [t.end, total]] : [[t.start, t.end]];
  const fadeMax = Math.max(0, Math.min(TRIM_LIMITS.maxFade, length));
  const untouched = isUntouched(t, total);
  const ready = total > 0;
  const Noun = noun.charAt(0).toUpperCase() + noun.slice(1);

  return (
    <section className={clsx('mp-trim', className)} aria-label={`Trim and fade${title ? ` ${title}` : ''}`} data-testid="trim-editor" data-mode={t.mode}>
      <header className="mp-trim__head">
        <span className="mp-trim__badge" aria-hidden><Scissors size={16} /></span>
        <div className="mp-trim__titles">
          <b>Trim &amp; fade</b>
          <small>Drag the handles or across the waveform. Nothing changes until you save a new clip.</small>
        </div>
        {onClose && <Button size="sm" variant="ghost" icon={<X size={14} />} aria-label="Close the editor" onClick={() => { stop(); onClose(); }} />}
      </header>

      <div
        ref={waveRef}
        className={clsx('mp-trim__wave', !ready && 'is-loading')}
        onPointerDown={onPointerDown}
        onPointerMove={onPointerMove}
        onPointerUp={onPointerUp}
        onPointerCancel={onPointerUp}
      >
        {barsSvg}
        {shades.map(([a, b], i) => b - a > 0 && <div key={i} className="mp-trim__shade" style={{ left: `${pct(a)}%`, width: `${pct(b - a)}%` }} aria-hidden />)}
        {playing && <div ref={playheadRef} className="mp-trim__playhead" style={{ left: `${pct(sourceTimeAt(t, 0))}%` }} aria-hidden />}
        {(['start', 'end'] as const).map((which) => {
          const value = which === 'start' ? t.start : t.end;
          return (
            <div
              key={which}
              data-handle={which}
              className={`mp-trim__handle mp-trim__handle--${which}`}
              style={{ left: `${pct(value)}%` }}
              role="slider"
              tabIndex={ready ? 0 : -1}
              aria-label={which === 'start' ? 'Selection start' : 'Selection end'}
              aria-valuemin={0}
              aria-valuemax={Math.round(total * 100) / 100}
              aria-valuenow={Math.round(value * 100) / 100}
              aria-valuetext={formatTrimTime(value)}
              onKeyDown={onHandleKey(which)}
            >
              <span className="mp-trim__grip" aria-hidden />
              <span className="mp-trim__tag" aria-hidden>{formatTrimTime(value)}</span>
            </div>
          );
        })}
      </div>
      <div className="mp-trim__ruler" aria-hidden>
        <span>0:00.00</span>
        <span className="mp-trim__sel"><AudioWaveform size={12} /> Selection {(t.end - t.start).toFixed(2)} s</span>
        <span>{formatTrimTime(total)}</span>
      </div>

      <div className="mp-trim__controls">
        <div className="mp-trim__row">
          <Segmented<TrimMode>
            size="sm"
            aria-label="What to do with the selection"
            value={t.mode}
            onChange={setMode}
            options={[
              { value: 'keep', label: 'Keep selection', icon: <Scissors size={13} />, title: 'The new clip is only the selected part' },
              { value: 'remove', label: 'Cut it out', icon: <Eraser size={13} />, title: 'Remove the selected part and join the rest' },
            ]}
          />
          <label className="mp-trim__num">
            <span>Start</span>
            <Input type="number" min={0} max={total} step={0.01} value={Number(t.start.toFixed(2))} disabled={!ready} onChange={(e) => update(moveHandle(t, 'start', Number(e.target.value), total))} aria-label="Start in seconds" />
          </label>
          <label className="mp-trim__num">
            <span>End</span>
            <Input type="number" min={0} max={total} step={0.01} value={Number(t.end.toFixed(2))} disabled={!ready} onChange={(e) => update(moveHandle(t, 'end', Number(e.target.value), total))} aria-label="End in seconds" />
          </label>
        </div>

        <div className="mp-trim__sliders">
          <div className="mp-trim__knob">
            <span className="mp-trim__icon mp-trim__icon--in" aria-hidden><TrendingUp size={15} /></span>
            <Slider label="Fade in" min={0} max={Number(fadeMax.toFixed(2))} step={0.01} value={Number(t.fadeIn.toFixed(2))} format={(v) => `${v.toFixed(2)} s`} disabled={!ready} onChange={(v) => update({ ...t, fadeIn: v })} />
            <small>Rises from silence at the start.</small>
          </div>
          <div className="mp-trim__knob">
            <span className="mp-trim__icon mp-trim__icon--out" aria-hidden><TrendingDown size={15} /></span>
            <Slider label="Fade out" min={0} max={Number(fadeMax.toFixed(2))} step={0.01} value={Number(t.fadeOut.toFixed(2))} format={(v) => `${v.toFixed(2)} s`} disabled={!ready} onChange={(v) => update({ ...t, fadeOut: v })} />
            <small>Sinks to silence at the end.</small>
          </div>
          <div className="mp-trim__knob">
            <span className="mp-trim__icon mp-trim__icon--gain" aria-hidden><Volume2 size={15} /></span>
            <Slider label="Volume" min={TRIM_LIMITS.minGain} max={TRIM_LIMITS.maxGain} step={0.5} value={t.gainDb} format={formatGain} disabled={!ready} onChange={(v) => update({ ...t, gainDb: v })} />
            <small>Louder or quieter. A big boost on a loud {noun} can distort.</small>
          </div>
        </div>

        <label className="mp-trim__name">
          <span>Name of the new clip <i>(optional)</i></span>
          <Input value={name} maxLength={80} placeholder={`${Noun} name + (cut)`} onChange={(e) => setName(e.target.value)} />
        </label>
      </div>

      <p className="mp-trim__summary" aria-live="polite"><AudioWaveform size={14} aria-hidden /> {ready ? describeTrim(t, total) : 'Reading the audio…'}</p>
      {error && <p className="mp-trim__error" role="alert">{error}</p>}

      <footer className="mp-trim__acts">
        <Button size="sm" variant="outline" icon={playing ? <Square size={13} fill="currentColor" /> : <Play size={13} fill="currentColor" />} loading={busy === 'decoding'} disabled={!ready || length <= 0} onClick={() => void preview()}>
          {playing ? 'Stop' : 'Preview'}
        </Button>
        <Button size="sm" variant="ghost" icon={<RotateCcw size={13} />} disabled={!ready || untouched} onClick={() => { update(initialTrim(total)); setName(''); }}>Reset</Button>
        <span className="mp-trim__grow" />
        <Button size="sm" variant="primary" icon={<CopyPlus size={14} />} loading={busy === 'saving'} disabled={!ready || untouched} title={untouched ? 'Move a handle, add a fade or change the volume first' : `Saves a new ${noun}; this one stays as it is`} onClick={() => void save()}>
          Save as new clip
        </Button>
      </footer>
    </section>
  );
}

export default TrimEditor;
