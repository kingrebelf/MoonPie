/**
 * Recording a voice sample (web and desktop): MediaRecorder for the file, an AnalyserNode for the live level meter.
 * The desktop window grants the microphone to the app's own page only (apps/desktop main/shell.ts).
 */
import { useCallback, useEffect, useRef, useState } from 'react';
import { addFrame, checkTake, createTakeStats, type TakeCheck } from './take-check';
import { preferredInputDevice, withDevice } from './devices';

export type RecorderState = 'idle' | 'asking' | 'recording' | 'done' | 'denied' | 'unsupported' | 'error';

export interface Recording {
  blob: Blob;
  seconds: number;
  filename: string;
  /** The local level check (UI-F07); `unknown` when no frame was measured (a hidden tab, no Web Audio). */
  check?: TakeCheck;
  /** When it was made (epoch ms): tells the kept takes apart. */
  at?: number;
}

/** How many takes `useRecorder` keeps (the newest first) so an earlier one can be picked again. */
export const KEEP_TAKES = 3;

/** The kept takes after a new one: newest first, at most `keep`. */
export function keepTake(takes: readonly Recording[], take: Recording, keep = KEEP_TAKES): Recording[] {
  return [take, ...takes.filter((t) => t.blob !== take.blob)].slice(0, Math.max(1, keep));
}

/** A container this browser can record, best first (the server reads all of them with ffmpeg). */
export function recordingType(isSupported: (type: string) => boolean): { mime: string; ext: string } {
  for (const [mime, ext] of [['audio/webm;codecs=opus', 'webm'], ['audio/ogg;codecs=opus', 'ogg'], ['audio/mp4', 'm4a'], ['audio/webm', 'webm']] as const) {
    if (isSupported(mime)) return { mime, ext };
  }
  return { mime: '', ext: 'webm' };
}

/** RMS of a time-domain frame (0..1) as a meter level 0..1 on a dB scale (-60 dBFS .. 0). */
export function levelOf(frame: ArrayLike<number>): number {
  let sum = 0;
  for (let i = 0; i < frame.length; i += 1) {
    const v = ((frame[i] ?? 128) - 128) / 128;
    sum += v * v;
  }
  const rms = Math.sqrt(sum / Math.max(1, frame.length));
  if (rms <= 0) return 0;
  const db = 20 * Math.log10(rms);
  return Math.max(0, Math.min(1, (db + 60) / 60));
}

export interface MicRecorderEvents {
  state(state: RecorderState): void;
  level(level: number): void;
  elapsed(seconds: number): void;
  recording(recording: Recording | null): void;
  error(message: string | null): void;
}

export interface MicRecorderOptions {
  maxSeconds: number;
  /** The microphone's settings (default: raw, as a clone sample needs). */
  audio?: MediaTrackConstraints;
  /** The microphone to use (`useInputDevices`); null or missing: the one picked in this browser, else the default. */
  deviceId?: string | null;
}

const RAW_AUDIO: MediaTrackConstraints = { echoCancellation: false, noiseSuppression: true, autoGainControl: false };

/**
 * One microphone and its recorder, without React. `clear` throws a recording away *and* releases the microphone
 * (detaching the old recorder first, so its late `onstop` neither files a take nor closes a newer stream); the
 * longest recording is enforced with a timer, so it also stops in a hidden tab where animation frames do not run.
 */
export class MicRecorder {
  private rec: MediaRecorder | null = null;
  private stream: MediaStream | null = null;
  private ctx: AudioContext | null = null;
  private raf = 0;
  /** Samples the take for the level check (a timer: animation frames are too sparse to catch short sounds). */
  private sampler: ReturnType<typeof setInterval> | null = null;
  private limit: ReturnType<typeof setTimeout> | null = null;
  private started = 0;
  /** Bumped by `clear`: a start or a stop from before it is ignored. */
  private session = 0;
  private active = false;

  constructor(private readonly ev: MicRecorderEvents, public options: MicRecorderOptions) {}

  /** A recording is being asked for or made. */
  get busy(): boolean {
    return this.active;
  }

  private release(): void {
    if (this.limit !== null) clearTimeout(this.limit);
    this.limit = null;
    if (this.raf && typeof cancelAnimationFrame === 'function') cancelAnimationFrame(this.raf);
    this.raf = 0;
    if (this.sampler !== null) clearInterval(this.sampler);
    this.sampler = null;
    this.stream?.getTracks().forEach((t) => t.stop());
    this.stream = null;
    void this.ctx?.close().catch(() => undefined);
    this.ctx = null;
    this.active = false;
    this.ev.level(0);
  }

  async start(): Promise<void> {
    if (this.active) return;
    this.ev.error(null);
    if (typeof navigator === 'undefined' || !navigator.mediaDevices?.getUserMedia || typeof MediaRecorder === 'undefined') {
      this.ev.state('unsupported');
      return;
    }
    const session = ++this.session;
    this.active = true;
    this.ev.state('asking');
    let media: MediaStream;
    try {
      const device = this.options.deviceId ?? preferredInputDevice('audioinput');
      media = await navigator.mediaDevices.getUserMedia({ audio: withDevice(this.options.audio ?? RAW_AUDIO, device) });
    } catch (e) {
      if (session !== this.session) return;
      this.active = false;
      const name = (e as { name?: string }).name;
      this.ev.state(name === 'NotAllowedError' || name === 'SecurityError' ? 'denied' : 'error');
      this.ev.error(name === 'NotFoundError' ? 'No microphone was found.' : (e as Error).message || 'The microphone could not be opened.');
      return;
    }
    if (session !== this.session) {
      // Cleared (the step changed, the dialog closed) while the browser was asking: give the microphone back.
      media.getTracks().forEach((t) => t.stop());
      return;
    }
    this.stream = media;
    const type = recordingType((t) => MediaRecorder.isTypeSupported(t));
    const recorder = type.mime ? new MediaRecorder(media, { mimeType: type.mime }) : new MediaRecorder(media);
    this.rec = recorder;
    const parts: Blob[] = [];
    const stats = createTakeStats();
    recorder.ondataavailable = (e) => {
      if (e.data.size) parts.push(e.data);
    };
    recorder.onstop = () => {
      if (session !== this.session) return;
      const seconds = (performance.now() - this.started) / 1000;
      const blob = new Blob(parts, { type: recorder.mimeType || type.mime || 'audio/webm' });
      this.rec = null;
      this.release();
      this.ev.recording({ blob, seconds: Math.round(seconds * 10) / 10, filename: `recording.${type.ext}`, check: checkTake(stats), at: Date.now() });
      this.ev.state('done');
    };
    try {
      const Ctx = typeof window === 'undefined' ? undefined : (window.AudioContext ?? (window as unknown as { webkitAudioContext?: typeof AudioContext }).webkitAudioContext);
      if (Ctx && typeof requestAnimationFrame === 'function') {
        const ctx = new Ctx();
        this.ctx = ctx;
        // Opened after an await, the context may start suspended: a suspended analyser reads silence.
        if (ctx.state === 'suspended') void ctx.resume().catch(() => undefined);
        const analyser = ctx.createAnalyser();
        // 2048 samples: about 43 ms at 48 kHz, so sampling every 40 ms sees (nearly) every sample of the take.
        analyser.fftSize = 2048;
        ctx.createMediaStreamSource(media).connect(analyser);
        const frame = new Uint8Array(analyser.fftSize);
        const checked = new Uint8Array(analyser.fftSize);
        this.sampler = setInterval(() => {
          // Only frames of a running context count: otherwise the check would call a good take silent.
          if (session !== this.session || this.rec?.state !== 'recording' || ctx.state !== 'running') return;
          analyser.getByteTimeDomainData(checked);
          addFrame(stats, checked);
        }, 40);
        const tick = () => {
          if (session !== this.session || !this.active) return;
          analyser.getByteTimeDomainData(frame);
          this.ev.level(levelOf(frame));
          this.ev.elapsed((performance.now() - this.started) / 1000);
          this.raf = requestAnimationFrame(tick);
        };
        this.raf = requestAnimationFrame(tick);
      }
    } catch {
      // No meter: the recording still works.
    }
    this.started = performance.now();
    this.ev.elapsed(0);
    this.ev.recording(null);
    recorder.start(250);
    this.limit = setTimeout(() => this.stop(), this.options.maxSeconds * 1000);
    this.ev.state('recording');
  }

  stop(): void {
    if (this.rec && this.rec.state !== 'inactive') this.rec.stop();
  }

  /** Throw away what was recorded or is recording, and give the microphone back. */
  clear(): void {
    this.drop();
    this.ev.recording(null);
    this.ev.state('idle');
    this.ev.elapsed(0);
  }

  /** On unmount: stop and release everything, without telling anyone. */
  drop(): void {
    this.session += 1;
    const rec = this.rec;
    this.rec = null;
    if (rec) {
      rec.onstop = null;
      rec.ondataavailable = null;
      if (rec.state !== 'inactive') rec.stop();
    }
    this.release();
  }
}

/** The live microphone level, outside React: a meter subscribes and moves itself, the dialog does not redraw. */
export interface LevelSource {
  get(): number;
  subscribe(fn: (level: number) => void): () => void;
}

export function createLevelSource(): LevelSource & { set(level: number): void } {
  let level = 0;
  const listeners = new Set<(level: number) => void>();
  return {
    get: () => level,
    set(next) {
      if (next === level) return;
      level = next;
      for (const fn of listeners) fn(level);
    },
    subscribe(fn) {
      listeners.add(fn);
      return () => listeners.delete(fn);
    },
  };
}

/** The elapsed time is shown to a tenth of a second; React state changes at most this often (4 Hz). */
export const ELAPSED_STEP_S = 0.25;

/** The elapsed seconds to put in React state: `null` while the shown value would not move a step. */
export function throttledElapsed(shown: number, seconds: number): number | null {
  return seconds === 0 || seconds < shown || seconds - shown >= ELAPSED_STEP_S ? seconds : null;
}

export interface UseRecorderOptions {
  /** The microphone (default: the one picked in this browser). */
  deviceId?: string | null;
  /** Takes kept for `pick` (default KEEP_TAKES; 1 keeps only the latest). */
  keep?: number;
}

/**
 * `audio`: the microphone's settings (default: raw, as a clone sample needs; dictation turns echo cancelling on).
 * The last takes are kept (`takes`, newest first) until `clear`: `pick` makes an earlier one the recording again.
 */
export function useRecorder(maxSeconds = 30, audio: MediaTrackConstraints = RAW_AUDIO, options: UseRecorderOptions = {}) {
  const [state, setState] = useState<RecorderState>('idle');
  const [elapsed, setElapsed] = useState(0);
  const [recording, setRecordingState] = useState<Recording | null>(null);
  const [takes, setTakes] = useState<Recording[]>([]);
  const keep = options.keep ?? KEEP_TAKES;
  const keepRef = useRef(keep);
  keepRef.current = keep;
  const setRecording = useCallback((r: Recording | null) => {
    setRecordingState(r);
    if (r) setTakes((list) => keepTake(list, r, keepRef.current));
  }, []);
  const [error, setError] = useState<string | null>(null);
  const meter = useRef<ReturnType<typeof createLevelSource> | null>(null);
  meter.current ??= createLevelSource();
  const shown = useRef(0);
  const mic = useRef<MicRecorder | null>(null);
  mic.current ??= new MicRecorder({
    state: setState,
    // Per animation frame: the level goes to the meter directly, the clock to React at most 4 times a second.
    level: (level) => meter.current?.set(level),
    elapsed: (seconds) => {
      const next = throttledElapsed(shown.current, seconds);
      if (next === null) return;
      shown.current = next;
      setElapsed(next);
    },
    recording: setRecording,
    error: setError,
  }, { maxSeconds, audio });
  // Read at the next start: a change of settings applies to the next recording.
  mic.current.options = { maxSeconds, audio, deviceId: options.deviceId ?? null };
  useEffect(() => () => mic.current?.drop(), []);
  const start = useCallback(() => mic.current?.start() ?? Promise.resolve(), []);
  const stop = useCallback(() => mic.current?.stop(), []);
  /** Throw away the recording and every kept take, and give the microphone back. */
  const clear = useCallback(() => {
    mic.current?.clear();
    setTakes([]);
  }, []);
  /** Make a kept take the recording again (not while recording). */
  const pick = useCallback((take: Recording) => {
    if (mic.current?.busy) return;
    setRecordingState(take);
    setState('done');
  }, []);
  return { state, meter: meter.current, elapsed, recording, takes, error, start, stop, clear, pick };
}
