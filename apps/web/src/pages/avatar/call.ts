/**
 * One avatar conversation in the browser: the microphone and its sentence detector, the optional camera, the turn
 * request and its binary answer, and playback of the answer (sound through Web Audio on the audio clock, pictures on
 * a canvas in step with it). No React in here: the page subscribes to `state` and hands in the elements it draws on.
 *
 * A turn: `runTurn` posts to `/v1/avatars/turn`, feeds the answer through `TlvDecoder`, and a ticker (animation
 * frames, plus a 40 ms timer so a covered tab keeps talking) asks `TurnTimeline` what to start and what to show.
 * Interrupting is aborting the request: the server cancels the sentence in flight.
 */
import { preferredInputDevice, withDevice } from '@moonpie/ui/studio/devices';
import type { InterpretRequest } from '@moonpie/shared';
import { ApiError, api, isAbortError } from '../../api';
import type { AvatarSettings } from './lib/settings';
import { FPS, TurnTimeline } from './lib/timeline';
import { TlvDecoder } from './lib/tlv';
import type { SegMessage, TurnFrame, TurnTimings } from './lib/tlv';
import { MIC_RATE, Vad, base64, pickFrames, toPcm16 } from './lib/vad';
import type { VadEvent } from './lib/vad';
// `no-inline`: a data: URL would be refused by the page's Content-Security-Policy (script-src 'self').
import micWorkletUrl from './mic-worklet.js?url&no-inline';

export type Phase = 'off' | 'listening' | 'hearing' | 'thinking' | 'speaking';
export type MicState = 'off' | 'asking' | 'on' | 'denied' | 'unavailable';
export type CameraState = 'off' | 'asking' | 'on' | 'denied';

export interface TranscriptLine {
  id: number;
  who: 'you' | 'them' | 'heard' | 'saw' | 'note' | 'error';
  text: string;
  /** The avatar's line is still being written. */
  live?: boolean;
  /** The avatar was cut off before it finished saying this. */
  interrupted?: boolean;
  /** Interpreter: who said `text` (`me` or `them`), its language, and its translation as it is written. */
  speaker?: 'me' | 'them';
  language?: string;
  into?: string;
  translation?: string;
  /** Interpreter: how the translation is spoken ("your cloned voice · ..."), or null for captions only. */
  voice?: string | null;
}

export interface Latency {
  /** Request sent to the first sound playing, ms. */
  firstAudioMs: number | null;
  /** Request sent to the first talking picture on screen (or arrived, when it cannot be drawn), ms. */
  firstFrameMs: number | null;
  /** Request sent to the first word of the reply, ms. */
  firstTextMs: number | null;
}

export interface TurnStats {
  /** Sentences, pictures received, pictures that could be drawn, seconds of sound received. */
  segments: number;
  frames: number;
  drawn: number;
  audioSeconds: number;
  bytes: number;
}

export interface CallState {
  /** The user pressed Start and the call is running (the avatar is on and its look is ready). */
  live: boolean;
  /** Start was pressed; waiting for power and the look. */
  wantLive: boolean;
  phase: Phase;
  muted: boolean;
  /** Push-to-talk is held down. */
  holding: boolean;
  mic: MicState;
  micMessage: string;
  camera: CameraState;
  cameraMessage: string;
  /** A turn is in flight or still being spoken. */
  busy: boolean;
  caption: string;
  /** Expression of the sentence being spoken. */
  variant: string | null;
  transcript: TranscriptLine[];
  latency: Latency | null;
  timings: TurnTimings | null;
  stats: TurnStats | null;
  /** How many turns have finished (the page uses it to refresh the voice list, the E2E to wait). */
  turns: number;
}

export interface CallHost {
  settings(): AvatarSettings;
  session(): string;
  /** The avatar is on and the chosen look is prepared. */
  ready(): boolean;
  /** Frame of the idle loop on screen right now. */
  idleFrame(): number;
  /** A sentence starts with this expression at this frame of the loop; the turn ended at this frame. */
  onExpression(variant: string, frame: number): void;
  onTurnEnd(lastFrame: number | null): void;
  toast(tone: 'info' | 'warn' | 'danger', title: string, description?: string): void;
  /** Interpreter mode: what to add to a turn (null: an ordinary conversation). `speaker` overrides who is talking. */
  interpret?(speaker?: 'me' | 'them'): InterpretRequest | null;
}

const INITIAL: CallState = {
  live: false, wantLive: false, phase: 'off', muted: false, holding: false, mic: 'off', micMessage: '', camera: 'off', cameraMessage: '',
  busy: false, caption: '', variant: null, transcript: [], latency: null, timings: null, stats: null, turns: 0,
};

interface Turn {
  abort: AbortController;
  timeline: TurnTimeline;
  segs: Map<number, SegMessage>;
  audio: Map<number, AudioBuffer>;
  bitmaps: Map<number, (ImageBitmap | undefined)[]>;
  sources: AudioBufferSourceNode[];
  sentAt: number;
  line: number | null;
  /** Interpreter: the transcript line that holds what was said and its translation. */
  pair: number | null;
  /** Interpreter: this turn translates the other person (sound and captions, no talking pictures). */
  them: boolean;
  latency: Latency;
  stats: TurnStats;
  lastFrame: number | null;
  /** Sentences whose sound has started. */
  spoken: number;
  streamEnded: boolean;
  failed: boolean;
}

/**
 * Whether the page's Permissions-Policy lets it ask for the microphone or camera at all. A server that sends
 * `microphone=()` makes the browser refuse without ever asking the user; the message must say so. Unknown = allowed.
 */
export function policyAllows(feature: 'microphone' | 'camera'): boolean {
  const doc = document as Document & { featurePolicy?: { allowsFeature(name: string): boolean }; permissionsPolicy?: { allowsFeature(name: string): boolean } };
  try {
    return (doc.permissionsPolicy ?? doc.featurePolicy)?.allowsFeature(feature) ?? true;
  } catch {
    return true;
  }
}

function errorText(e: unknown): string {
  if (e instanceof ApiError) return e.message;
  return e instanceof Error ? e.message : String(e);
}

export class AvatarCall {
  private current: CallState = INITIAL;
  private readonly listeners = new Set<() => void>();
  private turn: Turn | null = null;
  private lineSeq = 0;
  private greeted = false;
  private disposed = false;
  /** Interpreter, hold-to-talk: whose button is down. */
  private holdSpeaker: 'me' | 'them' | undefined;

  private ctx: AudioContext | null = null;
  private gain: GainNode | null = null;
  private micCtx: AudioContext | null = null;
  private micStream: MediaStream | null = null;
  private camStream: MediaStream | null = null;
  private readonly vad = new Vad();
  private raf = 0;
  private timer: ReturnType<typeof setInterval> | null = null;
  private seen: { frames: string[]; timer: ReturnType<typeof setInterval> | null } = { frames: [], timer: null };

  /** The canvas the talking pictures are drawn on, the level meter and the self view: set by the page. */
  canvas: HTMLCanvasElement | null = null;
  meter: HTMLElement | null = null;
  selfView: HTMLVideoElement | null = null;

  constructor(private readonly host: CallHost) {}

  // ---- store ----------------------------------------------------------------------------------------------

  get state(): CallState {
    return this.current;
  }
  subscribe = (fn: () => void): (() => void) => {
    this.listeners.add(fn);
    return () => this.listeners.delete(fn);
  };
  getSnapshot = (): CallState => this.current;
  private set(patch: Partial<CallState>): void {
    this.current = { ...this.current, ...patch };
    for (const fn of this.listeners) fn();
  }
  private addLine(who: TranscriptLine['who'], text: string, live = false): number {
    const id = ++this.lineSeq;
    this.set({ transcript: [...this.current.transcript, { id, who, text, ...(live ? { live } : {}) }] });
    return id;
  }
  private patchLine(id: number, patch: (line: TranscriptLine) => TranscriptLine): void {
    this.set({ transcript: this.current.transcript.map((l) => (l.id === id ? patch(l) : l)) });
  }

  // ---- sound out ------------------------------------------------------------------------------------------

  /** Create or wake the output. Must first be called from a click, or the browser keeps it silent. */
  unlockAudio(): AudioContext | null {
    if (typeof AudioContext === 'undefined') return null;
    if (!this.ctx) {
      this.ctx = new AudioContext({ latencyHint: 'interactive' });
      this.gain = this.ctx.createGain();
      this.gain.connect(this.ctx.destination);
    }
    if (this.ctx.state === 'suspended') void this.ctx.resume().catch(() => undefined);
    return this.ctx;
  }

  // ---- microphone -----------------------------------------------------------------------------------------

  async micOn(): Promise<boolean> {
    if (this.micStream) return true;
    // A second press while the browser is still asking would open a second stream that nothing ever stops.
    if (this.current.mic === 'asking') return false;
    if (!navigator.mediaDevices?.getUserMedia || !window.isSecureContext) {
      this.set({ mic: 'unavailable', micMessage: 'The microphone needs a secure (https) page. You can still type.' });
      return false;
    }
    if (!policyAllows('microphone')) {
      this.set({ mic: 'denied', micMessage: 'This server does not let its pages use the microphone (its Permissions-Policy header says microphone=()). An owner has to allow it on the server. You can still type.' });
      return false;
    }
    this.set({ mic: 'asking', micMessage: '' });
    // Outside the `try`, so a failure after the stream is open (the worklet did not load) can still close it.
    let stream: MediaStream | null = null;
    let micCtx: AudioContext | null = null;
    const release = (): void => {
      for (const t of stream?.getTracks() ?? []) t.stop();
      void micCtx?.close().catch(() => undefined);
    };
    try {
      stream = await navigator.mediaDevices.getUserMedia({ audio: withDevice({ echoCancellation: true, noiseSuppression: true, autoGainControl: true, channelCount: 1 }, preferredInputDevice('audioinput')) });
      if (this.disposed || (!this.current.live && !this.current.wantLive)) {
        release();
        this.set({ mic: 'off' });
        return false;
      }
      // The browser resamples the microphone to what the listening model wants.
      micCtx = new AudioContext({ sampleRate: MIC_RATE });
      await micCtx.audioWorklet.addModule(micWorkletUrl);
      if (this.disposed) {
        release();
        this.set({ mic: 'off' });
        return false;
      }
      const node = new AudioWorkletNode(micCtx, 'mic');
      node.port.onmessage = (e: MessageEvent<Float32Array>) => this.heard(e.data);
      micCtx.createMediaStreamSource(stream).connect(node);
      this.micStream = stream;
      this.micCtx = micCtx;
      this.set({ mic: 'on', micMessage: '' });
      return true;
    } catch (e) {
      release();
      const name = (e as { name?: string } | null)?.name ?? '';
      const denied = name === 'NotAllowedError' || name === 'SecurityError';
      this.set({
        mic: denied ? 'denied' : 'unavailable',
        micMessage: denied
          ? 'The browser did not allow the microphone. Allow it for this site in the address bar, then press Try the microphone again. You can still type.'
          : name === 'NotFoundError' ? 'No microphone was found on this device. You can still type.' : `The microphone could not be opened (${errorText(e)}). You can still type.`,
      });
      return false;
    }
  }

  micOff(): void {
    if (this.micStream) for (const t of this.micStream.getTracks()) t.stop();
    void this.micCtx?.close().catch(() => undefined);
    this.micStream = null;
    this.micCtx = null;
    this.vad.reset();
    if (this.meter) this.meter.style.transform = 'scaleX(0)';
    if (this.current.mic === 'on' || this.current.mic === 'asking') this.set({ mic: 'off', holding: false });
  }

  private vadConfig() {
    const s = this.host.settings();
    return {
      mode: s['mode'] === 'push' ? ('push' as const) : ('handsfree' as const),
      muted: this.current.muted,
      busy: this.turn !== null,
      sensitivity: Number(s['sensitivity'] ?? 50),
      endPause: Number(s['end_pause'] ?? 700),
      interrupt: s['interrupt'] !== false,
    };
  }

  /** One 20 ms microphone chunk. */
  private heard(chunk: Float32Array): void {
    if (!this.current.live) return;
    for (const event of this.vad.feed(chunk, this.vadConfig())) this.onVad(event);
  }

  private onVad(event: VadEvent): void {
    if (event.type === 'level') {
      if (this.meter) this.meter.style.transform = `scaleX(${Math.min(1, event.rms * 9).toFixed(3)})`;
      return;
    }
    if (event.type === 'start') {
      if (event.bargeIn) this.stopTurn(true);
      this.set({ phase: 'hearing' });
      this.watchStart();
    } else if (event.type === 'speech') {
      const audio = base64(toPcm16(event.chunks));
      const speaker = this.holdSpeaker;
      this.holdSpeaker = undefined;
      void this.runTurn({ audio, images: this.watchEnd(), ...(speaker ? { speaker } : {}) });
    } else {
      this.watchEnd();
      if (!this.turn) this.set({ phase: this.current.live ? 'listening' : 'off' });
    }
  }

  /** Push-to-talk: the button (or the space bar) went down or up. */
  hold(down: boolean, speaker?: 'me' | 'them'): void {
    if (!this.current.live || this.host.settings()['mode'] !== 'push' || this.current.holding === down) return;
    if (down && this.current.mic !== 'on') return;
    if (down) this.holdSpeaker = speaker;
    this.set({ holding: down });
    for (const event of this.vad.hold(down)) this.onVad(event);
  }

  setMuted(muted: boolean): void {
    this.vad.reset();
    this.set({ muted });
  }

  // ---- camera ---------------------------------------------------------------------------------------------

  /** Open or close the camera to match "let it see you" and whether a call is running. Asked for only after consent. */
  async syncCamera(allowed: boolean): Promise<void> {
    const want = allowed && this.current.live && this.host.settings()['see_user'] === true;
    if (want && !this.camStream && this.current.camera !== 'asking') {
      if (!navigator.mediaDevices?.getUserMedia || !window.isSecureContext) {
        this.set({ camera: 'denied', cameraMessage: 'The camera needs a secure (https) page.' });
        return;
      }
      if (!policyAllows('camera')) {
        this.set({ camera: 'denied', cameraMessage: 'This server does not let its pages use the camera (its Permissions-Policy header says camera=()). An owner has to allow it on the server.' });
        return;
      }
      this.set({ camera: 'asking', cameraMessage: '' });
      try {
        // The camera picked in this browser (UI-F07); `ideal`, so a camera that is gone falls back to the default.
        const stream = await navigator.mediaDevices.getUserMedia({ video: withDevice({ width: 640, height: 480, facingMode: 'user' }, preferredInputDevice('videoinput')) });
        if (this.disposed || !this.current.live || this.host.settings()['see_user'] !== true) {
          for (const t of stream.getTracks()) t.stop();
          this.set({ camera: 'off' });
          return;
        }
        this.camStream = stream;
        if (this.selfView) {
          this.selfView.srcObject = stream;
          await this.selfView.play().catch(() => undefined);
        }
        this.set({ camera: 'on', cameraMessage: '' });
      } catch (e) {
        const name = (e as { name?: string } | null)?.name ?? '';
        this.set({
          camera: 'denied',
          cameraMessage: name === 'NotAllowedError' ? 'The browser did not allow the camera. Allow it for this site in the address bar and switch "Let it see you" on again.' : name === 'NotFoundError' ? 'No camera was found on this device.' : `The camera could not be opened (${errorText(e)}).`,
        });
      }
    } else if (!want && this.camStream) {
      for (const t of this.camStream.getTracks()) t.stop();
      this.camStream = null;
      if (this.selfView) this.selfView.srcObject = null;
      this.set({ camera: 'off', cameraMessage: '' });
    } else if (!want && this.current.camera !== 'off' && this.current.camera !== 'denied') this.set({ camera: 'off' });
  }

  /** One camera picture as base64 JPEG, or null when the camera is off. */
  private snapshot(): string | null {
    const v = this.selfView;
    if (!this.camStream || !v || !v.videoWidth || this.host.settings()['see_user'] !== true) return null;
    const w = Number(this.host.settings()['camera_detail']) || 448;
    const c = document.createElement('canvas');
    c.width = w;
    c.height = Math.round((w * v.videoHeight) / v.videoWidth);
    c.getContext('2d')?.drawImage(v, 0, 0, c.width, c.height);
    return c.toDataURL('image/jpeg', 0.72).split(',')[1] ?? null;
  }

  /**
   * Pictures taken while the user speaks: the first goes to the server at once for a background glance (it adds no
   * delay to the answer); all are kept in case the answer needs a careful look.
   */
  private watchStart(): void {
    if (this.seen.timer) clearInterval(this.seen.timer);
    this.seen = { frames: [], timer: null };
    const first = this.snapshot();
    if (!first) return;
    this.seen.frames.push(first);
    const settings = this.host.settings();
    if (settings['look_mode'] !== 'careful') void api.studio.avatar.observe({ session: this.host.session(), settings, image: first }).catch(() => undefined);
    this.seen.timer = setInterval(() => {
      const f = this.snapshot();
      if (!f) return;
      this.seen.frames.push(f);
      if (this.seen.frames.length > 8) this.seen.frames.splice(1, 1);
    }, 1200);
  }
  private watchEnd(): string[] {
    if (this.seen.timer) clearInterval(this.seen.timer);
    const last = this.snapshot();
    const all = last ? [...this.seen.frames, last] : this.seen.frames;
    this.seen = { frames: [], timer: null };
    return pickFrames(all, Number(this.host.settings()['careful_frames'] ?? 1));
  }

  // ---- one exchange ---------------------------------------------------------------------------------------

  /** Send one turn: typed `text`, spoken `audio`, a line to `say`, or `greet`. Stops whatever is being said. */
  async runTurn(input: { text?: string; audio?: string; images?: string[]; say?: string; greet?: boolean; speaker?: 'me' | 'them' }): Promise<void> {
    const { speaker, ...payload } = input;
    // Interpreter mode: what was said is translated, not answered. A line that is only spoken (`say`) stays as it is.
    const interpret = payload.say || payload.greet ? null : (this.host.interpret?.(speaker) ?? null);
    if (!this.host.ready()) {
      this.host.toast('warn', 'The avatar is not ready yet', 'Switch it on and wait for the face to be prepared.');
      return;
    }
    this.stopTurn(true);
    const ctx = this.unlockAudio();
    const turn: Turn = {
      abort: new AbortController(), timeline: new TurnTimeline(), segs: new Map(), audio: new Map(), bitmaps: new Map(), sources: [], sentAt: performance.now(), line: null,
      latency: { firstAudioMs: null, firstFrameMs: null, firstTextMs: null }, stats: { segments: 0, frames: 0, drawn: 0, audioSeconds: 0, bytes: 0 }, lastFrame: null, spoken: 0, streamEnded: false, failed: false,
      pair: null, them: false,
    };
    this.turn = turn;
    this.set({ busy: true, phase: 'thinking', latency: null, timings: null, stats: null, caption: '' });
    if (payload.text) turn.line = null;
    this.startTicker();
    try {
      const images = interpret ? [] : payload.images?.length ? payload.images : [this.snapshot()].filter((x): x is string => x !== null);
      const { images: _images, ...rest } = payload;
      const res = await api.studio.avatar.turn({ session: this.host.session(), settings: this.host.settings(), cursor: this.host.idleFrame(), ...rest, ...(images.length ? { images } : {}), ...(interpret ? { interpret } : {}) }, { signal: turn.abort.signal });
      const reader = res.body?.getReader();
      if (!reader) throw new Error('The server sent no stream.');
      const decoder = new TlvDecoder();
      for (;;) {
        const { done, value } = await reader.read();
        if (done) break;
        turn.stats.bytes += value.length;
        for (const frame of decoder.push(value)) this.onFrame(turn, frame, ctx);
      }
    } catch (e) {
      if (!isAbortError(e) && this.turn === turn) {
        turn.failed = true;
        const text = errorText(e);
        this.addLine('error', text);
        this.host.toast('danger', 'The avatar could not answer', text);
      }
    }
    turn.streamEnded = true;
    turn.timeline.finish();
    if (this.turn === turn && turn.line !== null) this.patchLine(turn.line, (l) => ({ ...l, live: false }));
    if (this.turn === turn && turn.pair !== null) this.patchLine(turn.pair, (l) => ({ ...l, live: false }));
    // Without an audio clock (no Web Audio) nothing plays: the turn is over when the stream is.
    if (this.turn === turn && (!ctx || turn.segs.size === 0)) this.finish(turn, false);
  }

  private onFrame(turn: Turn, frame: TurnFrame, ctx: AudioContext | null): void {
    if (this.turn !== turn) return;
    if (frame.kind === 'json') {
      const m = frame.message;
      if (m.type === 'user' && m.speaker) {
        // Interpreter: one line holds what was said and, as it is written, its translation.
        turn.them = m.speaker === 'them';
        turn.pair = this.addLine(m.speaker === 'them' ? 'them' : 'you', m.text, true);
        this.patchLine(turn.pair, (l) => ({ ...l, speaker: m.speaker, language: m.language, into: m.into, translation: '', voice: m.voice ?? null }));
      } else if (m.type === 'user') this.addLine('you', m.text);
      else if (m.type === 'text' && turn.pair !== null) {
        if (turn.latency.firstTextMs === null) turn.latency.firstTextMs = Math.round(performance.now() - turn.sentAt);
        this.patchLine(turn.pair, (l) => ({ ...l, translation: (l.translation ?? '') + m.delta }));
      } else if (m.type === 'text') {
        if (turn.latency.firstTextMs === null) turn.latency.firstTextMs = Math.round(performance.now() - turn.sentAt);
        if (turn.line === null) turn.line = this.addLine('them', m.delta, true);
        else this.patchLine(turn.line, (l) => ({ ...l, text: l.text + m.delta }));
      } else if (m.type === 'noticed') {
        if (this.host.settings()['show_seen'] !== false) this.addLine(m.sense === 'saw' ? 'saw' : 'heard', m.text);
      } else if (m.type === 'seg') {
        turn.segs.set(m.id, m);
        turn.timeline.addSegment(m);
        turn.stats.segments += 1;
        // A line that is only spoken (`say`, the voice test) has no text deltas: the transcript shows what is said.
        if (turn.pair !== null) {
          /* interpreter: the translation is already on its line */
        } else if (turn.latency.firstTextMs === null && turn.line === null) turn.line = this.addLine('them', m.text, true);
        else if (turn.latency.firstTextMs === null && turn.line !== null) this.patchLine(turn.line, (l) => ({ ...l, text: `${l.text} ${m.text}` }));
      } else if (m.type === 'nothing') this.addLine('note', 'Nothing was heard. Try again, a little closer to the microphone.');
      else if (m.type === 'notice') this.host.toast('info', m.text);
      else if (m.type === 'error') {
        turn.failed = true;
        this.addLine('error', m.message);
        this.host.toast('danger', 'The avatar stopped', m.message);
      } else if (m.type === 'done') this.set({ timings: m.timings ?? null });
      return;
    }
    if (frame.kind === 'audio') {
      const seg = turn.segs.get(frame.seg);
      if (!seg || !ctx || frame.samples.length === 0) return;
      const buffer = ctx.createBuffer(1, frame.samples.length, seg.sr);
      buffer.getChannelData(0).set(frame.samples);
      turn.audio.set(frame.seg, buffer);
      turn.stats.audioSeconds += buffer.duration;
      turn.timeline.addAudio(frame.seg, buffer.duration, ctx.currentTime);
      return;
    }
    if (frame.kind === 'video') {
      if (!turn.segs.has(frame.seg)) return;
      turn.stats.frames += 1;
      turn.timeline.addFrame(frame.seg, frame.index);
      const arrived = Math.round(performance.now() - turn.sentAt);
      createImageBitmap(new Blob([frame.jpeg as BlobPart], { type: 'image/jpeg' })).then(
        (bitmap) => {
          if (this.turn !== turn) return bitmap.close();
          let list = turn.bitmaps.get(frame.seg);
          if (!list) turn.bitmaps.set(frame.seg, (list = []));
          list[frame.index] = bitmap;
        },
        () => {
          // A picture the browser cannot read (a stand-in worker's): the sound still plays over the still face.
          if (turn.latency.firstFrameMs === null) turn.latency.firstFrameMs = arrived;
        },
      );
    }
  }

  private startTicker(): void {
    if (this.timer) return;
    const frame = (): void => {
      this.tick();
      if (this.turn) this.raf = requestAnimationFrame(frame);
    };
    this.raf = requestAnimationFrame(frame);
    // Animation frames stop in a covered tab; the timer keeps speech and the end of the turn moving.
    this.timer = setInterval(() => this.tick(), 40);
  }
  private stopTicker(): void {
    cancelAnimationFrame(this.raf);
    if (this.timer) clearInterval(this.timer);
    this.timer = null;
  }

  private tick(): void {
    const turn = this.turn;
    const ctx = this.ctx;
    if (!turn || !ctx) return;
    const now = ctx.currentTime;
    const step = turn.timeline.tick(now);
    if (step.start) {
      const buffer = turn.audio.get(step.start.seg.id);
      if (buffer && this.gain) {
        const source = ctx.createBufferSource();
        source.buffer = buffer;
        source.connect(this.gain);
        source.start(step.start.at);
        turn.sources.push(source);
      }
      turn.spoken += 1;
      if (turn.latency.firstAudioMs === null) turn.latency.firstAudioMs = Math.round(performance.now() - turn.sentAt + (step.start.at - now) * 1000);
      const seg = step.start.seg;
      if (seg.variant) this.host.onExpression(seg.variant, (seg.start + 2) % Math.max(1, seg.cycle));
    }
    if (step.show) {
      const seg = turn.segs.get(step.show.seg);
      let i = step.show.index;
      const list = turn.bitmaps.get(step.show.seg);
      // Decoding takes a moment longer than arriving: fall back to the newest picture that is ready.
      while (i > 0 && !list?.[i]) i -= 1;
      const bitmap = list?.[i];
      const canvas = this.canvas;
      if (bitmap && canvas) {
        if (canvas.width !== bitmap.width || canvas.height !== bitmap.height) {
          canvas.width = bitmap.width;
          canvas.height = bitmap.height;
        }
        canvas.getContext('2d')?.drawImage(bitmap, 0, 0);
        canvas.dataset['on'] = '1';
        turn.stats.drawn += 1;
        if (turn.latency.firstFrameMs === null || turn.stats.drawn === 1) turn.latency.firstFrameMs = Math.round(performance.now() - turn.sentAt);
      }
      if (seg) turn.lastFrame = (seg.start + step.show.index) % Math.max(1, seg.cycle);
    }
    const speaking = step.speaking;
    const caption = speaking ? speaking.text : '';
    if (speaking && (this.current.phase !== 'speaking' || this.current.caption !== caption || this.current.variant !== (speaking.variant ?? null))) {
      this.set({ phase: 'speaking', caption, variant: speaking.variant ?? null, latency: { ...turn.latency } });
    }
    if (step.finished) this.finish(turn, false);
  }

  /** Back to listening, at the frame of the idle loop the talking ended on. */
  private finish(turn: Turn, interrupted: boolean): void {
    if (this.turn !== turn) return;
    this.turn = null;
    this.stopTicker();
    for (const source of turn.sources) {
      try {
        source.stop();
      } catch {
        /* already ended */
      }
    }
    for (const list of turn.bitmaps.values()) for (const bitmap of list) bitmap?.close();
    if (this.canvas) delete this.canvas.dataset['on'];
    if (turn.line !== null) this.patchLine(turn.line, (l) => ({ ...l, live: false, ...(interrupted ? { interrupted: true } : {}) }));
    if (turn.pair !== null) this.patchLine(turn.pair, (l) => ({ ...l, live: false, ...(interrupted ? { interrupted: true } : {}) }));
    this.host.onTurnEnd(turn.lastFrame);
    this.set({
      busy: false, caption: '', variant: null, phase: this.current.live ? (this.vad.isSpeaking ? 'hearing' : 'listening') : 'off',
      latency: { ...turn.latency }, stats: { ...turn.stats }, turns: this.current.turns + 1,
    });
  }

  /** Stop what the avatar is saying (the Stop button, talking over it, a new turn). */
  stopTurn(interrupted = true): void {
    const turn = this.turn;
    if (!turn) return;
    turn.abort.abort();
    this.finish(turn, interrupted);
  }

  // ---- the call -------------------------------------------------------------------------------------------

  /** Start was pressed (from a click, so sound is unlocked). The call goes live once the avatar and look are ready. */
  start(): void {
    this.unlockAudio();
    this.greeted = false;
    this.set({ wantLive: true });
    // Not awaited: the call can start (and the user can type) while the browser still asks about the microphone.
    void this.micOn();
    this.maybeGoLive();
  }

  /** Called by the page whenever power or the look changed. */
  maybeGoLive(): void {
    if (this.current.wantLive && !this.current.live && this.host.ready()) {
      this.set({ wantLive: false, live: true, muted: false, phase: 'listening' });
      this.maybeGreet();
    } else if (this.current.live) this.maybeGreet();
  }

  private maybeGreet(): void {
    const s = this.host.settings();
    // An interpreter has nothing to say of its own.
    if (this.host.interpret?.()) return;
    if (!this.current.live || this.greeted || this.turn || !this.host.ready() || s['speak_first'] !== true) return;
    this.greeted = true;
    const opening = typeof s['opening'] === 'string' ? s['opening'].trim() : '';
    void this.runTurn(opening ? { say: opening } : { greet: true });
  }

  /** End the call: stop talking, close the microphone and camera. The avatar stays on. */
  end(): void {
    this.set({ wantLive: false, live: false, holding: false });
    this.stopTurn(true);
    this.micOff();
    void this.syncCamera(false);
    this.set({ phase: 'off' });
  }

  /** A new conversation: the server forgets this session's memory, the transcript is cleared. */
  clearTranscript(): void {
    this.stopTurn(true);
    this.greeted = false;
    this.set({ transcript: [], latency: null, timings: null, stats: null });
  }

  dispose(): void {
    this.disposed = true;
    this.turn?.abort.abort();
    this.turn = null;
    this.stopTicker();
    if (this.seen.timer) clearInterval(this.seen.timer);
    this.micOff();
    if (this.camStream) for (const t of this.camStream.getTracks()) t.stop();
    this.camStream = null;
    void this.ctx?.close().catch(() => undefined);
    this.ctx = null;
    this.current = { ...this.current, live: false, wantLive: false, busy: false, phase: 'off', mic: 'off', camera: 'off', holding: false, caption: '' };
  }

  /** The page mounted (again: React's strict mode mounts twice in development). */
  mount(): void {
    this.disposed = false;
  }
}

export { FPS };
