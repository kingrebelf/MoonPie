import { memo, useCallback, useEffect, useMemo, useRef, useState, type KeyboardEvent as ReactKeyboardEvent } from 'react';
import { BookmarkPlus, Flag, Pause, Play, Redo2, Repeat, RotateCcw, Save, SlidersHorizontal, Split, Undo2, Wand2, X } from 'lucide-react';
import { MIX_BANDS, MIX_LIMITS, MIX_PRESETS } from '@moonpie/shared';
import type { MixStemName, MusicMix, MusicMixView } from '@moonpie/shared';
import { Badge, Button, Callout, Segmented, Select, Slider, Spinner, Switch } from '../components/core';
import { Dialog } from '../components/overlays';
import { applyPreset, formatDb, formatPan, formatTime, nodeValues, presetOf, sameMix, setStem } from './music-mixer-model';
import { createLevelSource, levelOf, type LevelSource } from './recorder';
import { LevelMeter } from './LevelMeter';
import {
  addSnapshot, canRedo, canUndo, loadSnapshots, loopPosition, loopStart, nextSnapshotName, normaliseLoop, pushMix, redoMix, removeSnapshot, startHistory, undoMix,
  type LoopRegion, type MixHistory, type MixSnapshot,
} from './mixer-tools';
import './music-mixer.css';

type Listen = 'mix' | 'original';

/**
 * What the mixer needs from the app that shows it (the web UI calls the HTTP API, the desktop goes through main's
 * IPC so the key stays there). `R` is what a render returns, handed to `onRendered`.
 */
export interface MixerHost<R = unknown> {
  get(jobId: string, signal: AbortSignal): Promise<MusicMixView>;
  save(jobId: string, mix: MusicMix): Promise<MusicMixView>;
  reset(jobId: string): Promise<MusicMixView>;
  render(jobId: string, mix: MusicMix): Promise<R>;
  /** The encoded audio of one stem (`name` is a stem name) or of the source song (`name` is `original`). */
  audio(view: MusicMixView, name: string): Promise<ArrayBuffer>;
  notify(tone: 'ok' | 'danger', title: string, description?: string): void;
  errorText(error: unknown): string;
}

/** The text clock and the position read out at most this often while playing (the seek bar moves every frame). */
export const CLOCK_MS = 250;

interface StemNodes {
  gain: GainNode;
  low: BiquadFilterNode;
  mid: BiquadFilterNode;
  high: BiquadFilterNode;
  left: GainNode;
  right: GainNode;
}

/**
 * The live preview: every stem through gain → low shelf → bell → high shelf → balance, summed into a master gain and
 * a limiter (the server renders the same chain with ffmpeg). The original song plays alongside, silent, for A/B.
 */
function useMixEngine(view: MusicMixView | null, audio: (view: MusicMixView, name: string) => Promise<ArrayBuffer>, errorText: (e: unknown) => string) {
  const ctxRef = useRef<AudioContext | null>(null);
  const buffers = useRef<Map<string, AudioBuffer>>(new Map());
  const nodes = useRef<Map<MixStemName, StemNodes>>(new Map());
  const bus = useRef<{ master: GainNode; limiter: DynamicsCompressorNode; mixOut: GainNode; origOut: GainNode } | null>(null);
  const sources = useRef<AudioBufferSourceNode[]>([]);
  const started = useRef<{ at: number; offset: number } | null>(null);
  /** Post-fader analysers, per stem and `master` (UI-F08), and the level each meter follows (no React state per frame). */
  const analysers = useRef<Map<string, AnalyserNode>>(new Map());
  const meters = useRef<Map<string, LevelSource & { set(level: number): void }>>(new Map());
  const meterFor = useCallback((name: string): LevelSource => {
    let m = meters.current.get(name);
    if (!m) {
      m = createLevelSource();
      meters.current.set(name, m);
    }
    return m;
  }, []);
  /** The looped region (null: play through). A ref, so the playhead and the sources read the latest without re-renders. */
  const loopRef = useRef<LoopRegion | null>(null);
  const [loop, setLoopState] = useState<LoopRegion | null>(null);
  const [ready, setReady] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [playing, setPlaying] = useState(false);
  const [position, setPosition] = useState(0);
  const [duration, setDuration] = useState(0);

  useEffect(() => {
    if (!view || !view.stems.length) return undefined;
    let gone = false;
    const Ctx = window.AudioContext ?? (window as unknown as { webkitAudioContext?: typeof AudioContext }).webkitAudioContext;
    if (!Ctx) {
      setError('This browser cannot preview audio (no Web Audio). Saving a mix still works.');
      return undefined;
    }
    const ctx = new Ctx();
    ctxRef.current = ctx;
    void (async () => {
      try {
        const names = [...view.stems.map((s) => s.name as string), 'original'];
        const decoded = await Promise.all(names.map(async (name) => [name, await ctx.decodeAudioData(await audio(view, name))] as const));
        if (gone) return;
        buffers.current = new Map(decoded);
        const master = ctx.createGain();
        const limiter = ctx.createDynamicsCompressor();
        limiter.threshold.value = -1;
        limiter.knee.value = 0;
        limiter.ratio.value = 20;
        limiter.attack.value = 0.005;
        limiter.release.value = 0.15;
        const mixOut = ctx.createGain();
        const origOut = ctx.createGain();
        origOut.gain.value = 0;
        master.connect(limiter).connect(mixOut).connect(ctx.destination);
        origOut.connect(ctx.destination);
        bus.current = { master, limiter, mixOut, origOut };
        nodes.current = new Map();
        const tap = (name: string, from: AudioNode) => {
          const a = ctx.createAnalyser();
          a.fftSize = 1024;
          from.connect(a);
          analysers.current.set(name, a);
        };
        analysers.current = new Map();
        tap('master', limiter);
        for (const stem of view.stems) {
          const gain = ctx.createGain();
          const low = ctx.createBiquadFilter();
          low.type = MIX_BANDS.low.type;
          low.frequency.value = MIX_BANDS.low.frequency;
          const mid = ctx.createBiquadFilter();
          mid.type = MIX_BANDS.mid.type;
          mid.frequency.value = MIX_BANDS.mid.frequency;
          mid.Q.value = MIX_BANDS.mid.q;
          const high = ctx.createBiquadFilter();
          high.type = MIX_BANDS.high.type;
          high.frequency.value = MIX_BANDS.high.frequency;
          const split = ctx.createChannelSplitter(2);
          const left = ctx.createGain();
          const right = ctx.createGain();
          const merge = ctx.createChannelMerger(2);
          gain.connect(low).connect(mid).connect(high).connect(split);
          split.connect(left, 0).connect(merge, 0, 0);
          split.connect(right, 1).connect(merge, 0, 1);
          merge.connect(master);
          tap(stem.name, merge);
          nodes.current.set(stem.name, { gain, low, mid, high, left, right });
        }
        setDuration(Math.max(...decoded.map(([, b]) => b.duration)));
        setReady(true);
      } catch (e) {
        if (!gone) setError(`The stems could not be loaded for the preview: ${errorText(e)}`);
      }
    })();
    return () => {
      gone = true;
      for (const s of sources.current) {
        try {
          s.stop();
        } catch {
          // already stopped
        }
      }
      sources.current = [];
      void ctx.close().catch(() => undefined);
      ctxRef.current = null;
      analysers.current = new Map();
      for (const m of meters.current.values()) m.set(0);
      loopRef.current = null;
      setLoopState(null);
      setReady(false);
      setPlaying(false);
    };
  }, [view]);

  const apply = useCallback((mix: MusicMix, listen: Listen) => {
    const ctx = ctxRef.current;
    const b = bus.current;
    if (!ctx || !b) return;
    const t = ctx.currentTime;
    const ramp = (param: AudioParam, value: number) => param.setTargetAtTime(value, t, 0.02);
    for (const [name, n] of nodes.current) {
      const v = nodeValues(mix, name);
      ramp(n.gain.gain, v.gain);
      ramp(n.low.gain, v.low);
      ramp(n.mid.gain, v.mid);
      ramp(n.high.gain, v.high);
      ramp(n.left.gain, v.left);
      ramp(n.right.gain, v.right);
    }
    ramp(b.master.gain, 10 ** (mix.master_db / 20));
    b.limiter.ratio.value = mix.limiter ? 20 : 1;
    ramp(b.mixOut.gain, listen === 'mix' ? 1 : 0);
    ramp(b.origOut.gain, listen === 'original' ? 1 : 0);
  }, []);

  const stopSources = () => {
    for (const s of sources.current) {
      try {
        s.stop();
      } catch {
        // already stopped
      }
    }
    sources.current = [];
  };

  const play = useCallback(async (from?: number) => {
    const ctx = ctxRef.current;
    const b = bus.current;
    if (!ctx || !b) return;
    await ctx.resume();
    stopSources();
    const region = loopRef.current;
    const offset = loopStart(Math.min(from ?? position, Math.max(0, duration - 0.05)), region);
    const at = ctx.currentTime + 0.05;
    for (const [name, buffer] of buffers.current) {
      const src = ctx.createBufferSource();
      src.buffer = buffer;
      if (region) {
        // Every source loops the same region from the same start, so the stems stay together.
        src.loop = true;
        src.loopStart = region.start;
        src.loopEnd = region.end;
      }
      if (name === 'original') src.connect(b.origOut);
      else {
        const n = nodes.current.get(name as MixStemName);
        if (!n) continue;
        src.connect(n.gain);
      }
      src.start(at, offset);
      sources.current.push(src);
    }
    started.current = { at, offset };
    setPlaying(true);
  }, [duration, position]);

  const pause = useCallback(() => {
    const ctx = ctxRef.current;
    if (ctx && started.current) setPosition(Math.min(duration, loopPosition(started.current.offset, ctx.currentTime - started.current.at, loopRef.current)));
    stopSources();
    started.current = null;
    setPlaying(false);
    for (const m of meters.current.values()) m.set(0);
  }, [duration]);

  // The playhead.
  useEffect(() => {
    if (!playing) return undefined;
    let raf = 0;
    const frame = new Uint8Array(1024);
    const tick = () => {
      const ctx = ctxRef.current;
      // The meters: straight to their level sources, no React state.
      for (const [name, a] of analysers.current) {
        a.getByteTimeDomainData(frame);
        meters.current.get(name)?.set(levelOf(frame));
      }
      if (ctx && started.current) {
        const now = loopPosition(started.current.offset, ctx.currentTime - started.current.at, loopRef.current);
        // Only the end changes React state here; the playhead is drawn by <PlayPosition> from `now()`.
        if (now >= duration) {
          stopSources();
          started.current = null;
          setPlaying(false);
          setPosition(0);
          for (const m of meters.current.values()) m.set(0);
          return;
        }
      }
      raf = requestAnimationFrame(tick);
    };
    raf = requestAnimationFrame(tick);
    return () => cancelAnimationFrame(raf);
  }, [playing, duration]);

  const seek = useCallback((to: number) => {
    setPosition(to);
    if (playing) void play(to);
  }, [playing, play]);

  /** Where the playhead is right now (live while playing). Read per frame without a React state per frame. */
  const now = useCallback((): number => {
    const ctx = ctxRef.current;
    return ctx && started.current ? Math.min(duration, loopPosition(started.current.offset, ctx.currentTime - started.current.at, loopRef.current)) : position;
  }, [duration, position]);

  /** Loop a region (null: off). While playing, the sources start again inside it. */
  const setLoop = useCallback((region: LoopRegion | null) => {
    const at = now();
    loopRef.current = region;
    setLoopState(region);
    if (started.current) void play(at);
  }, [now, play]);

  return { ready, error, playing, position, duration, play, pause, seek, apply, now, meterFor, loop, setLoop };
}

/**
 * The seek bar and the clock. They follow the playhead on their own: the bar is moved every frame through its DOM
 * node, the clock is redrawn every {@link CLOCK_MS}, and the dialog around them does not draw again while playing.
 */
const PlayPosition = memo(function PlayPosition({ playing, ready, duration, position, now, seek, loop }: { playing: boolean; ready: boolean; duration: number; position: number; now: () => number; seek: (to: number) => void; loop: LoopRegion | null }) {
  const bar = useRef<HTMLInputElement>(null);
  const [shown, setShown] = useState(position);
  useEffect(() => setShown(position), [position]);
  useEffect(() => {
    if (bar.current) bar.current.value = String(shown);
  }, [shown]);
  useEffect(() => {
    if (!playing) return undefined;
    let raf = 0;
    let last = -Infinity;
    const tick = (ts: number) => {
      const t = now();
      if (bar.current) bar.current.value = String(t);
      if (ts - last >= CLOCK_MS) {
        last = ts;
        setShown(t);
      }
      raf = requestAnimationFrame(tick);
    };
    raf = requestAnimationFrame(tick);
    return () => cancelAnimationFrame(raf);
  }, [playing, now]);
  return (
    <>
      <span className="mx-seekwrap">
        {loop && duration > 0 && <span className="mx-loopband" aria-hidden style={{ left: `${(100 * loop.start) / duration}%`, width: `${(100 * (loop.end - loop.start)) / duration}%` }} />}
        <input ref={bar} type="range" className="mx-seek" min={0} max={Math.max(0.1, duration)} step={0.1} defaultValue={position} onChange={(e) => seek(Number(e.target.value))} aria-label="Position" disabled={!ready} />
      </span>
      <span className="mp-num mx-time">{formatTime(shown)} / {formatTime(duration)}</span>
    </>
  );
});

/** A change of the mix. `key` names the control, so one slider drag is one undo step. */
type MixUpdate = (update: (mix: MusicMix) => MusicMix, key?: string) => void;

/** One stem's controls. Memoised: moving one stem's slider does not draw the other strips again. */
export const StemStrip = memo(function StemStrip({ name, label, stem: s, onChange, meter }: { name: MixStemName; label: string; stem: MusicMix['stems'][MixStemName] | undefined; onChange: MixUpdate; meter?: LevelSource | undefined }) {
  if (!s) return null;
  const set = (patch: Parameters<typeof setStem>[2], control?: string) => onChange((mix) => setStem(mix, name, patch), control ? `${name}:${control}` : undefined);
  return (
    <section className="mx-strip" aria-label={label} data-testid="mixer-strip" data-stem={name}>
      <header className="mx-strip__head">
        <b>{label}</b>
        <div className="mx-strip__toggles">
          <button type="button" className={`mx-toggle${s.mute ? ' is-mute' : ''}`} aria-pressed={s.mute} onClick={() => set({ mute: !s.mute })} title="Mute">M</button>
          <button type="button" className={`mx-toggle${s.solo ? ' is-solo' : ''}`} aria-pressed={s.solo} onClick={() => set({ solo: !s.solo })} title="Solo">S</button>
        </div>
      </header>
      {meter && <LevelMeter source={meter} className="mx-meter" label={`${label} level`} />}
      <Slider label="Level" value={s.gain_db} min={MIX_LIMITS.gain_db[0]} max={MIX_LIMITS.gain_db[1]} step={0.5} format={formatDb} onChange={(gain_db) => set({ gain_db }, 'gain')} />
      <Slider label="Balance" value={s.pan} min={-1} max={1} step={0.05} format={formatPan} onChange={(pan) => set({ pan }, 'pan')} />
      <Select<string> size="sm" aria-label={`EQ preset for ${label}`} value={presetOf(s)} onChange={(id) => id && onChange((mix) => applyPreset(mix, name, id))} options={[{ value: '', label: 'EQ: custom' }, ...MIX_PRESETS.map((p) => ({ value: p.id, label: `EQ: ${p.label}` }))]} />
      <Slider label={`Low (${MIX_BANDS.low.frequency} Hz)`} value={s.eq.low_db} min={MIX_LIMITS.eq_db[0]} max={MIX_LIMITS.eq_db[1]} step={0.5} format={formatDb} onChange={(low_db) => set({ eq: { low_db } }, 'low')} />
      <Slider label={`Mid (${MIX_BANDS.mid.frequency / 1000} kHz)`} value={s.eq.mid_db} min={MIX_LIMITS.eq_db[0]} max={MIX_LIMITS.eq_db[1]} step={0.5} format={formatDb} onChange={(mid_db) => set({ eq: { mid_db } }, 'mid')} />
      <Slider label={`High (${MIX_BANDS.high.frequency / 1000} kHz)`} value={s.eq.high_db} min={MIX_LIMITS.eq_db[0]} max={MIX_LIMITS.eq_db[1]} step={0.5} format={formatDb} onChange={(high_db) => set({ eq: { high_db } }, 'high')} />
    </section>
  );
});

/**
 * The stem mixer of a song (docs/MUSIC-MIXER.md), shared by the web Studio and the desktop: live preview (Web
 * Audio), settings saved with the song, and "Save mix" renders a new take on the server. A/B plays the original.
 */
export function MixerDialog<R = unknown>({ host, jobId, title, onClose, onSplit, onRendered, canWrite }: { host: MixerHost<R>; jobId: string | null; title: string; onClose: () => void; onSplit?: (() => void) | undefined; onRendered?: ((made: R) => void) | undefined; canWrite: boolean }) {
  const { errorText } = host;
  const [view, setView] = useState<MusicMixView | null>(null);
  // The mix with its undo history (UI-F08). Loading starts a fresh history; a save adopts the server's copy in place.
  const [hist, setHist] = useState<MixHistory | null>(null);
  const mix = hist?.present ?? null;
  const setMix = useCallback((m: MusicMix | null) => setHist(m ? startHistory(m) : null), []);
  const [snapshots, setSnapshots] = useState<MixSnapshot[]>([]);
  const [naming, setNaming] = useState<string | null>(null);
  const [listen, setListen] = useState<Listen>('mix');
  const [busy, setBusy] = useState<string | null>(null);
  const [error, setError] = useState<string | null>(null);
  const engine = useMixEngine(view, host.audio, errorText);

  useEffect(() => {
    setView(null);
    setMix(null);
    setError(null);
    setListen('mix');
    setSnapshots(jobId ? loadSnapshots(jobId) : []);
    setNaming(null);
    if (!jobId) return undefined;
    const ctl = new AbortController();
    host.get(jobId, ctl.signal).then((v) => { setView(v); setMix(v.mix); }, (e: unknown) => { if (!ctl.signal.aborted) setError(errorText(e)); });
    return () => ctl.abort();
  }, [jobId]);

  // `apply` is stable: the audio parameters are scheduled again only when the mix or A/B changes, not every render.
  const { apply, ready } = engine;
  useEffect(() => {
    if (mix && ready) apply(mix, listen);
  }, [mix, listen, ready, apply]);
  const updateMix = useCallback<MixUpdate>((update, key) => setHist((h) => (h ? pushMix(h, update(h.present), key ?? null) : h)), []);
  const undo = useCallback(() => setHist((h) => (h ? undoMix(h) : h)), []);
  const redo = useCallback(() => setHist((h) => (h ? redoMix(h) : h)), []);
  const onKeys = (e: ReactKeyboardEvent) => {
    const t = e.target as HTMLElement;
    if (!(e.ctrlKey || e.metaKey) || e.altKey || (t.tagName === 'INPUT' && (t as HTMLInputElement).type === 'text')) return;
    const k = e.key.toLowerCase();
    if (k === 'z' && !e.shiftKey) { e.preventDefault(); undo(); }
    else if ((k === 'z' && e.shiftKey) || k === 'y') { e.preventDefault(); redo(); }
  };
  const meters = useMemo(() => new Map((view?.stems ?? []).map((s) => [s.name as string, engine.meterFor(s.name)])), [view, engine.meterFor]);
  const setLoopEdge = (edge: 'start' | 'end') => {
    const t = engine.now();
    const cur = engine.loop ?? { start: 0, end: engine.duration };
    const next = edge === 'start' ? normaliseLoop(t, Math.max(cur.end, t + 4), engine.duration) : normaliseLoop(Math.min(cur.start, t - 4), t, engine.duration);
    if (next) engine.setLoop(next);
  };
  const saveSnapshot = () => {
    if (!jobId || !mix || naming === null) return;
    setSnapshots(addSnapshot(jobId, naming || nextSnapshotName(snapshots), mix));
    setNaming(null);
  };

  const act = async (what: string, fn: () => Promise<void>) => {
    setBusy(what);
    setError(null);
    try {
      await fn();
    } catch (e) {
      setError(errorText(e));
    } finally {
      setBusy(null);
    }
  };
  const save = () => act('save', async () => {
    if (!jobId || !mix) return;
    const v = await host.save(jobId, mix);
    setView((old) => (old ? { ...old, mix: v.mix, saved: v.saved, renders: v.renders } : v));
    setHist((h) => (h ? { ...h, present: v.mix } : startHistory(v.mix)));
    host.notify('ok', 'Mix settings saved', title);
  });
  const reset = () => act('reset', async () => {
    if (!jobId) return;
    const v = await host.reset(jobId);
    setView((old) => (old ? { ...old, mix: v.mix, saved: v.saved } : v));
    // Undoable: the reset is one step back to what was there.
    setHist((h) => (h ? pushMix(h, v.mix) : startHistory(v.mix)));
  });
  const render = () => act('render', async () => {
    if (!jobId || !mix) return;
    const made = await host.render(jobId, mix);
    host.notify('ok', 'Rendering the mix', 'It appears as a new take next to the song.');
    onRendered?.(made);
    const v = await host.get(jobId, new AbortController().signal);
    setView((old) => (old ? { ...old, saved: v.saved, renders: v.renders } : v));
  });

  const dirty = !!view && !!mix && !sameMix(mix, view.mix);
  const footer = view && mix && view.stems.length ? (
    <>
      <Button variant="ghost" icon={<RotateCcw size={14} />} disabled={!canWrite || !!busy} loading={busy === 'reset'} onClick={() => void reset()} data-testid="mixer-reset">Reset to the original</Button>
      <Button variant="outline" icon={<Save size={14} />} disabled={!canWrite || !!busy || !dirty} loading={busy === 'save'} onClick={() => void save()} data-testid="mixer-save-settings">Save settings</Button>
      <Button variant="gold" icon={<Wand2 size={14} />} disabled={!canWrite || !!busy} loading={busy === 'render'} onClick={() => void render()} data-testid="mixer-render">Save mix</Button>
    </>
  ) : undefined;

  return (
    <Dialog open={!!jobId} onClose={onClose} confirmClose={dirty && !busy ? { description: 'The mix settings you changed are not saved. Save settings keeps them for next time.' } : false} title={`Mix: ${title}`} description="Balance the vocals and the backing, shape them with EQ, and save the mix as a new take. The original stays as it is." width={860} footer={footer} className="mx-dialog">
      {error && <Callout tone="danger">{error}</Callout>}
      {!view && !error && <div className="mx-loading"><Spinner size={18} /> Loading the stems…</div>}
      {view && !view.stems.length && (
        <Callout tone="info" title="No stems yet" action={onSplit && canWrite ? <Button size="sm" icon={<Split size={13} />} onClick={onSplit}>Split vocals / backing</Button> : undefined}>
          {view.needs}
        </Callout>
      )}
      {view && mix && view.stems.length > 0 && (
        <div className="mx-body" data-testid="mixer" onKeyDown={onKeys}>
          <div className="mx-transport">
            <Button size="sm" variant="primary" icon={engine.playing ? <Pause size={14} /> : <Play size={14} />} disabled={!engine.ready} onClick={() => (engine.playing ? engine.pause() : void engine.play())} data-testid="mixer-play">{engine.playing ? 'Pause' : 'Play'}</Button>
            <PlayPosition playing={engine.playing} ready={engine.ready} duration={engine.duration} position={engine.position} now={engine.now} seek={engine.seek} loop={engine.loop} />
            <Segmented<Listen> size="sm" aria-label="Listen to" value={listen} onChange={setListen} options={[{ value: 'mix', label: 'A: your mix' }, { value: 'original', label: 'B: original' }]} />
            {!engine.ready && !engine.error && <span className="mx-note"><Spinner size={12} /> loading the preview…</span>}
            {view.saved && <Badge size="sm" tone="ok">saved settings</Badge>}
            {dirty && <Badge size="sm" tone="warn">unsaved changes</Badge>}
          </div>
          <div className="mx-tools" role="toolbar" aria-label="Mixer tools">
            <Button size="sm" variant="ghost" icon={<Undo2 size={14} />} disabled={!hist || !canUndo(hist)} onClick={undo} title="Undo (Ctrl+Z)" data-testid="mixer-undo">Undo</Button>
            <Button size="sm" variant="ghost" icon={<Redo2 size={14} />} disabled={!hist || !canRedo(hist)} onClick={redo} title="Redo (Ctrl+Shift+Z)" data-testid="mixer-redo">Redo</Button>
            <span className="mx-tools__sep" aria-hidden />
            <Button size="sm" variant={engine.loop ? 'primary' : 'outline'} icon={<Repeat size={14} />} aria-pressed={!!engine.loop} disabled={!engine.ready} data-testid="mixer-loop"
              onClick={() => engine.setLoop(engine.loop ? null : normaliseLoop(engine.now(), engine.now() + 8, engine.duration) ?? normaliseLoop(engine.duration - 8, engine.duration, engine.duration))}>
              {engine.loop ? `Loop ${formatTime(engine.loop.start)}–${formatTime(engine.loop.end)}` : 'Loop a part'}
            </Button>
            {engine.loop && (
              <>
                <Button size="sm" variant="ghost" icon={<Flag size={13} />} onClick={() => setLoopEdge('start')} title="Start the loop at the playhead">Start here</Button>
                <Button size="sm" variant="ghost" icon={<Flag size={13} />} onClick={() => setLoopEdge('end')} title="End the loop at the playhead">End here</Button>
              </>
            )}
            <span className="mx-tools__sep" aria-hidden />
            {naming === null ? (
              <Button size="sm" variant="ghost" icon={<BookmarkPlus size={14} />} onClick={() => setNaming(nextSnapshotName(snapshots))} data-testid="mixer-snapshot">Snapshot</Button>
            ) : (
              <form className="mx-snapname" onSubmit={(e) => { e.preventDefault(); saveSnapshot(); }}>
                <input type="text" value={naming} maxLength={60} aria-label="Snapshot name" autoFocus onChange={(e) => setNaming(e.target.value)} onKeyDown={(e) => { if (e.key === 'Escape') { e.preventDefault(); e.stopPropagation(); setNaming(null); } }} />
                <Button size="sm" type="submit" variant="outline">Keep</Button>
              </form>
            )}
            {snapshots.length > 0 && (
              <ul className="mx-snaps" aria-label="Snapshots" data-testid="mixer-snapshots">
                {snapshots.map((snap) => (
                  <li key={snap.name} className={sameMix(snap.mix, mix) ? 'is-on' : undefined}>
                    <button type="button" className="mx-snaps__use" title={`Go to ${snap.name} (undo goes back)`} onClick={() => updateMix(() => snap.mix)}>{snap.name}</button>
                    <button type="button" className="mx-snaps__x" aria-label={`Delete the snapshot ${snap.name}`} onClick={() => jobId && setSnapshots(removeSnapshot(jobId, snap.name))}><X size={11} /></button>
                  </li>
                ))}
              </ul>
            )}
          </div>
          {engine.error && <Callout tone="warn">{engine.error}</Callout>}
          <div className="mx-strips">
            {view.stems.map((stem) => <StemStrip key={stem.name} name={stem.name} label={stem.label} stem={mix.stems[stem.name]} onChange={updateMix} meter={meters.get(stem.name)} />)}
            <section className="mx-strip mx-strip--master" aria-label="Master">
              <header className="mx-strip__head"><b><SlidersHorizontal size={14} aria-hidden /> Master</b></header>
              <LevelMeter source={engine.meterFor('master')} className="mx-meter" label="Master level" />
              <Slider label="Level" value={mix.master_db} min={MIX_LIMITS.master_db[0]} max={MIX_LIMITS.master_db[1]} step={0.5} format={formatDb} onChange={(master_db) => updateMix((m) => ({ ...m, master_db }), 'master:db')} />
              <Switch checked={mix.limiter} onChange={(limiter) => updateMix((m) => ({ ...m, limiter }))} label="Limiter" description="Keeps the peaks under -1 dBFS so nothing clips." />
            </section>
          </div>
          {view.renders.length > 0 && (
            <p className="mx-note" data-testid="mixer-renders">Rendered takes: {view.renders.map((r) => `${r.job_id} (${r.state})`).join(', ')}. Downloads of a take are its mix.</p>
          )}
        </div>
      )}
    </Dialog>
  );
}
