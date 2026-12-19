/**
 * Live mode's ears and mouth in the browser (web app and desktop window alike).
 *
 * `LiveSpeaker`: each piece of speech is asked for the moment it is known (all of them at once, in parallel), and
 * played on one AudioContext back to back with controlled gaps: a piece is scheduled on the audio clock after the previous one. The face reads `level()` from the scheduled PCM on that same clock, so the mouth moves with the sound that is
 * actually playing. `stop()` silences everything within one audio quantum. When the server cannot speak, the browser's
 * own voice says the piece instead.
 *
 * `LiveMic`: the microphone with echo cancellation, a noise floor that follows the room, and a sentence detector. It
 * calls `onStart` the moment someone starts talking (that is the barge-in that stops the character) and hands the
 * sentence over as a 16 kHz WAV when they stop.
 */
import { Reactions } from './reactions';
import { VOCALS, type Vocal } from './protocol';
import { trimSpeech, phraseGap, SpeechTrack, spokenForm } from './speech';
import type { LiveVoice, VoiceEvent } from './director';
import type { Mood, Persona, PersonaVoice } from './personas';

export interface Pcm {
  samples: Int16Array;
  rate: number;
}

/** Text to sound: the server's speech (`POST /v1/audio/speech`, raw PCM). Null or a throw: use the browser's voice. */
export type SpeechFetch = (text: string, voice: PersonaVoice, signal: AbortSignal) => Promise<Pcm | null>;

/**
 * How a mood colours the voice: Kokoro's speed for the sentence, a pitch shift on playback (cents; higher also a little
 * faster) and loudness. Excited lines come out quicker and brighter, sad ones slower, lower and softer, angry ones
 * harder and louder. All tags have an explicit delivery.
 */
export const MOOD_PROSODY: Record<Mood, { speed: number; cents: number; gain: number }> = {
  neutral: { speed: 1, cents: 0, gain: 1 },
  listening: { speed: 1, cents: 0, gain: 1 },
  sarcastic: { speed: 0.94, cents: -22, gain: 0.98 },
  embarrassed: { speed: 1.02, cents: 16, gain: 0.91 },
  wink: { speed: 1.02, cents: 14, gain: 1 },
  happy: { speed: 1.04, cents: 40, gain: 1.05 },
  laugh: { speed: 1.06, cents: 70, gain: 1.1 },
  excited: { speed: 1.05, cents: 80, gain: 1.15 },
  surprised: { speed: 1.06, cents: 90, gain: 1.1 },
  shocked: { speed: 1.04, cents: 110, gain: 1.15 },
  scared: { speed: 1.04, cents: 70, gain: 0.9 },
  giggle: { speed: 1.05, cents: 60, gain: 1.0 },
  proud: { speed: 0.98, cents: -20, gain: 1.1 },
  smug: { speed: 0.95, cents: -30, gain: 1.0 },
  smirk: { speed: 0.98, cents: -15, gain: 1.0 },
  tender: { speed: 0.93, cents: -10, gain: 0.85 },
  sad: { speed: 0.9, cents: -60, gain: 0.8 },
  worried: { speed: 0.97, cents: 20, gain: 0.9 },
  tired: { speed: 0.86, cents: -70, gain: 0.8 },
  weary: { speed: 0.88, cents: -60, gain: 0.8 },
  bored: { speed: 0.92, cents: -40, gain: 0.85 },
  eyeroll: { speed: 0.94, cents: -20, gain: 0.95 },
  pensive: { speed: 0.92, cents: -30, gain: 0.85 },
  thinking: { speed: 0.95, cents: -15, gain: 0.95 },
  confused: { speed: 0.97, cents: 30, gain: 0.95 },
  skeptical: { speed: 0.96, cents: -10, gain: 1.0 },
  angry: { speed: 1.03, cents: -40, gain: 1.25 },
  annoyed: { speed: 1.02, cents: -25, gain: 1.12 },
  determined: { speed: 1.0, cents: -35, gain: 1.15 },
  disgusted: { speed: 0.96, cents: -30, gain: 1.05 },
};

// Some desktop transports cannot cancel a request already in progress. Release
// the queue on time in either case and ignore late data from an old turn.
export async function voiceRequest<T>(parent: AbortSignal, ms: number, run: (signal: AbortSignal) => Promise<T>): Promise<T | null> {
  if (parent.aborted) return null;
  const request = new AbortController();
  const cancel = () => request.abort();
  const stopped = new Promise<null>((resolve) => request.signal.addEventListener('abort', () => resolve(null), { once: true }));
  parent.addEventListener('abort', cancel, { once: true });
  const timer = setTimeout(cancel, ms);
  try {
    return await Promise.race([run(request.signal), stopped]);
  } catch {
    return null;
  } finally {
    clearTimeout(timer);
    parent.removeEventListener('abort', cancel);
  }
}

interface Piece {
  text: string;
  mood: Mood;
  filler: boolean;
  vocal?: Vocal;
  pcm: Promise<Pcm | null>;
}


export class LiveSpeaker implements LiveVoice {
  private ctx: AudioContext | null = null;
  private readonly tracks = new Map<AudioBufferSourceNode, { at: number; rate: number; track: SpeechTrack }>();
  private gain: GainNode | null = null;
  /** What is playing now goes through this; `stop` fades it out and makes a new one, so a cut never clicks. */
  private bus: GainNode | null = null;
  private lastFiller = false;
  private queue: Piece[] = [];
  private playing = new Set<AudioBufferSourceNode>();
  private timers = new Set<ReturnType<typeof setTimeout>>();
  private abort = new AbortController();
  private readonly listeners = new Set<(e: VoiceEvent) => void>();
  private readonly reactions = new Reactions();
  private readonly fillers = new Map<string, Pcm>();
  /** Audio-clock time the last scheduled piece ends. */
  private endsAt = 0;
  private pumping = false;
  private active = false;
  private browserWord: number | null = null;
  private generation = 0;
  persona: Persona;
  fetchSpeech: SpeechFetch;
  /** Use the browser's voice for everything (no server speech). */
  browserOnly = false;

  constructor(persona: Persona, fetchSpeech: SpeechFetch) {
    this.persona = persona;
    this.fetchSpeech = fetchSpeech;
  }

  /** Create the audio output. Call from a click (browsers only allow sound after one). */
  unlock(): void {
    if (typeof speechSynthesis !== 'undefined') speechSynthesis.getVoices();
    if (!this.ctx) {
      const Ctx = window.AudioContext ?? (window as unknown as { webkitAudioContext: typeof AudioContext }).webkitAudioContext;
      this.ctx = new Ctx({ latencyHint: 'interactive' });
      this.gain = this.ctx.createGain();
      this.gain.connect(this.ctx.destination);
      this.bus = this.ctx.createGain();
      this.bus.connect(this.gain);
    }
    if (this.ctx.state === 'suspended') void this.ctx.resume();
  }

  /** Close the audio output (the screen is going away). */
  close(): void {
    this.stop();
    void this.ctx?.close().catch(() => undefined);
    this.ctx = null;
    this.gain = null;
    this.bus = null;
  }

  /** Turn the voice down at once (someone may be starting to talk), or back up. */
  /**
   * Stop mid-word without losing anything (`true`), or carry on from exactly there (`false`): the audio clock itself
   * is stopped, so everything queued keeps its place. For when the user may be interrupting, or may only be saying
   * "yeah". Says whether it could (the browser's own voice cannot be stopped like this).
   */
  hold(on: boolean): boolean {
    const ctx = this.ctx;
    if (!ctx || this.browserOnly) return false;
    this.onHold = on;
    if (on) void ctx.suspend().catch(() => undefined);
    else void ctx.resume().catch(() => undefined);
    return true;
  }

  private onHold = false;

  duck(on: boolean): void {
    const g = this.gain;
    const ctx = this.ctx;
    if (!g || !ctx) return;
    g.gain.cancelScheduledValues(ctx.currentTime);
    g.gain.setTargetAtTime(on ? 0.22 : 1, ctx.currentTime, on ? 0.015 : 0.05);
  }

  /**
   * Say these short sounds once now so `filler` can play them with no wait later. Two at a time, in the order given
   * (the most needed first), so the first real sentence is never stuck in a queue behind them.
   */
  async prime(texts: readonly string[]): Promise<void> {
    const persona = this.persona;
    const todo = texts.filter((t) => !this.fillers.has(t));
    const worker = async (): Promise<void> => {
      for (;;) {
        const t = todo.shift();
        if (t === undefined || this.persona !== persona) return;
        try {
          const pcm = persona.whiskers.back.includes(t)
            ? this.ctx && await this.reactions.load(this.ctx, persona.id, 'back')
            : this.browserOnly ? null : await this.fetchSpeech(spokenForm(t), persona.voice, AbortSignal.timeout(20_000));
          if (pcm && this.persona === persona) this.fillers.set(t, pcm);
        } catch {
          /* fillers are optional */
        }
      }
    };
    await Promise.all([worker(), worker()]);
  }

  clearFillers(): void {
    this.fillers.clear();
  }

  get speaking(): boolean {
    return this.active;
  }

  /** Only word whiskers are playing (no real answer yet): a new answer can start without cutting them off. */
  get whiskering(): boolean {
    return this.active && this.real === 0;
  }

  private real = 0;

  onEvent(listener: (e: VoiceEvent) => void): () => void {
    this.listeners.add(listener);
    return () => this.listeners.delete(listener);
  }

  private emit(e: VoiceEvent): void {
    for (const l of this.listeners) l(e);
  }

  selectPersona(persona: Persona): void {
    if (persona.id === this.persona.id) return;
    this.persona = persona;
    this.clearFillers();
  }

  say(text: string, mood: Mood): void {
    const signal = this.abort.signal;
    const tone = MOOD_PROSODY[mood];
    const voice = { ...this.persona.voice, speed: this.persona.voice.speed * tone.speed };
    // Only spoken words take this path.
    const cached = this.fillers.get(text);
    const pcm = cached ? Promise.resolve(cached) : this.browserOnly ? Promise.resolve(null) : voiceRequest(signal, 4500, (request) =>
      this.fetchSpeech(spokenForm(text), voice, request));
    this.enqueue({ text, mood, filler: false, pcm });
  }

  react(vocal: Vocal): void {
    const ctx = this.ctx;
    const persona = this.persona.id;
    const pcm = ctx ? voiceRequest(this.abort.signal, 1500, () => this.reactions.load(ctx, persona, vocal)) : Promise.resolve(null);
    this.enqueue({ ...VOCALS[vocal], vocal, filler: false, pcm });
  }

  private enqueue(piece: Piece): void {
    this.queue.push(piece);
    this.real += 1;
    this.active = true;
    void this.pump();
  }

  filler(text: string, mood: Mood = 'listening'): void {
    if (this.active) return;
    const pcm = this.fillers.get(text);
    if (!pcm) return;
    this.queue.unshift({ text, mood, filler: true, pcm: Promise.resolve(pcm) });
    this.active = true;
    void this.pump();
  }

  stop(): void {
    if (this.onHold) this.hold(false);
    this.generation += 1;
    this.abort.abort();
    this.abort = new AbortController();
    this.queue = [];
    // Fade what is playing out over about 30 ms (a hard cut clicks), on its own bus; what comes next gets a new one.
    const ctx = this.ctx;
    const old = this.bus;
    const stopAt = ctx && old ? ctx.currentTime + 0.035 : 0;
    if (ctx && old && this.gain) {
      old.gain.cancelScheduledValues(ctx.currentTime);
      old.gain.setTargetAtTime(0, ctx.currentTime, 0.008);
      this.bus = ctx.createGain();
      this.bus.connect(this.gain);
      setTimeout(() => old.disconnect(), 120);
    }
    for (const s of this.playing) {
      try {
        s.onended = null;
        s.stop(stopAt);
      } catch {
        /* already stopped */
      }
    }
    this.playing.clear();
    this.tracks.clear();
    this.lastFiller = false;
    for (const t of this.timers) clearTimeout(t);
    this.timers.clear();
    if (typeof speechSynthesis !== 'undefined') speechSynthesis.cancel();
    this.browserWord = null;
    this.endsAt = 0;
    this.active = false;
    this.real = 0;
    this.pumping = false;
  }

  /** Match phonation to the output clock, including Bluetooth/output latency. */
  private cue(vowel: boolean): number {
    const ctx = this.ctx;
    if (!ctx) return 0;
    const now = ctx.currentTime - (ctx.outputLatency || 0) + 0.035;
    for (const { at, rate, track } of this.tracks.values()) {
      if (now < at) break;
      const t = (now - at) * rate;
      const value = vowel ? track.vowel(t) : track.level(t);
      if (value) return value;
    }
    return 0;
  }

  level(): number {
    if (this.browserWord === null) return this.cue(false);
    // Browser speech exposes word boundaries but no PCM. Keep the fallback motion continuous.
    const t = (performance.now() - this.browserWord) / 1000;
    return 0.06 + (0.23 + 0.16 * Math.cos(t * 27)) * (0.65 + 0.35 * Math.exp(-t * 5));
  }

  vowel(): number {
    return this.browserWord === null ? this.cue(true) : 0;
  }

  private later(ms: number, fn: () => void): void {
    const t = setTimeout(() => {
      this.timers.delete(t);
      fn();
    }, Math.max(0, ms));
    this.timers.add(t);
  }

  private async pump(): Promise<void> {
    if (this.pumping) return;
    this.pumping = true;
    const gen = this.generation;
    try {
      while (this.queue.length && gen === this.generation) {
        const piece = this.queue[0] as Piece;
        const pcm = await piece.pcm;
        if (gen !== this.generation) return;
        this.queue.shift();
        // A filler that was not reached before real speech came is skipped.
        if (piece.filler && this.queue.length && this.playing.size > 0) continue;
        if (pcm?.samples.length && this.ctx?.state === 'running' && this.gain) this.schedule(piece, pcm, gen);
        else await this.browserSay(piece, gen);
      }
    } finally {
      if (gen === this.generation) this.pumping = false;
    }
    if (gen === this.generation) this.finishWhenDone(gen);
  }

  private schedule(piece: Piece, pcm: Pcm, gen: number): void {
    const ctx = this.ctx as AudioContext;
    pcm = trimSpeech(pcm);
    const buffer = ctx.createBuffer(1, pcm.samples.length, pcm.rate);
    const ch = buffer.getChannelData(0);
    for (let i = 0; i < pcm.samples.length; i++) ch[i] = (pcm.samples[i] as number) / 32768;
    const src = ctx.createBufferSource();
    src.buffer = buffer;
    // The character's pitch (deeper for a gruff voice); it changes the length by the same ratio.
    const tone = piece.filler ? undefined : MOOD_PROSODY[piece.mood];
    // Keep voice identity between phrases. Let speed and intonation carry the emotion.
    const cents = Math.max(-35, Math.min(35, (tone?.cents ?? 0) * 0.65));
    // Reaction clips already include their character's pitch. Keep breaths natural.
    const rate = piece.vocal ? (piece.vocal === 'yawn' ? 0.8 : piece.vocal === 'hehe' ? 1.07 : 1)
      : 2 ** (((this.persona.voice.detune ?? 0) + cents) / 1200);
    src.playbackRate.value = rate;
    if (tone && tone.gain !== 1 && this.ctx) {
      const g = this.ctx.createGain();
      g.gain.value = tone.gain;
      src.connect(g);
      g.connect(this.bus as GainNode);
    } else src.connect(this.bus as GainNode);
    const gap = this.lastFiller || this.endsAt <= 0 ? 0 : piece.vocal ? 0.045 : phraseGap(this.lastText);
    const track = new SpeechTrack(pcm.samples, pcm.rate);
    const at = Math.max(ctx.currentTime + 0.012, this.endsAt + gap);
    this.tracks.set(src, { at, rate, track });
    src.start(at);
    this.playing.add(src);
    this.endsAt = at + buffer.duration / rate;
    this.lastText = piece.text;
    this.lastFiller = piece.filler;
    const latency = ctx.outputLatency || 0;
    this.later((at + latency - ctx.currentTime) * 1000, () => gen === this.generation && this.emit({ type: 'start', text: piece.text, mood: piece.mood, filler: piece.filler }));
    const ended = () => {
      this.playing.delete(src);
      this.tracks.delete(src);
      if (gen === this.generation) this.finishWhenDone(gen);
    };
    src.onended = () => latency ? this.later(latency * 1000, ended) : ended();
  }

  private lastText = '';
  private finishWhenDone(gen: number): void {
    if (gen !== this.generation || this.playing.size > 0 || this.queue.length > 0 || this.pumping) return;
    if (!this.active) return;
    this.active = false;
    this.real = 0;
    this.endsAt = 0;
    this.lastFiller = false;
    this.emit({ type: 'idle' });
  }

  private browserSay(piece: Piece, gen: number): Promise<void> {
    if (piece.filler) return Promise.resolve();
    // Never overlap an already scheduled phrase. A missing/silent browser voice
    // must still deliver the line to the captions, transcript and next turn.
    const wait = this.ctx ? Math.max(0, (this.endsAt - this.ctx.currentTime) * 1000) : 0;
    return new Promise((resolve) => {
      this.later(wait, () => {
        if (gen !== this.generation) return resolve();
        const words = piece.text.split(/\s+/).length;
        let started = false;
        let finished = false;
        const done = (): void => {
          if (finished || gen !== this.generation) return;
          finished = true;
          this.browserWord = null;
          resolve();
        };
        const start = (): void => {
          started = true;
          this.emit({ type: 'start', text: piece.text, mood: piece.mood, filler: false });
        };
        const caption = (): void => {
          if (finished || gen !== this.generation) return;
          if (started) return done();
          start();
          this.later(Math.max(1200, words * 330), done);
        };
        if (piece.vocal) {
          // A broken decoder or offline bundle should still animate, never read the stage direction.
          start();
          this.later(420, done);
          return;
        }
        if (typeof speechSynthesis === 'undefined' || typeof SpeechSynthesisUtterance === 'undefined') return caption();
        try {
          const u = new SpeechSynthesisUtterance(spokenForm(piece.text));
          const b = this.persona.voice.browser;
          // Never send a delayed server phrase to a cloud voice.
          const voices = speechSynthesis.getVoices().filter((v) => v.localService && v.lang.startsWith('en'));
          const voice = b.prefer.map((name) => voices.find((v) => v.name.includes(name))).find(Boolean) ?? voices[0];
          if (!voice) return caption();
          u.voice = voice;
          const tone = MOOD_PROSODY[piece.mood];
          u.pitch = b.pitch * 2 ** (tone.cents / 1200);
          u.rate = b.rate * tone.speed;
          u.onstart = () => {
            if (started || finished || gen !== this.generation) return;
            this.browserWord = performance.now();
            start();
          };
          u.onboundary = () => {
            if (!finished && gen === this.generation) this.browserWord = performance.now();
          };
          u.onend = u.onerror = caption;
          speechSynthesis.speak(u);
          // A browser can accept an utterance without starting it or firing an error.
          this.later(1500, () => {
            if (started || finished || gen !== this.generation) return;
            u.onend = u.onerror = null;
            speechSynthesis.cancel();
            caption();
          });
          this.later(words * 600 + 3000, done);
        } catch {
          caption();
        }
      });
    });
  }
}

// ---- microphone ------------------------------------------------------------------------------------------------------

export interface MicHandlers {
  /** Someone started talking. */
  onStart(): void;
  /** The sound has gone on long enough to be words, not a cough: they really are talking. */
  onSpeech?(): void;
  /** They stopped; the sentence as a WAV (16 kHz mono), and how long they actually made sound. */
  onSentence(wav: Blob, seconds: number): void;
  /** It was only a noise (too short to be words). */
  onNoise(): void;
  /** They paused for breath in the middle of talking (still talking). */
  onPause?(): void;
  /** Loudness 0..1, for a meter. */
  onLevel?(level: number): void;
}

export interface MicOptions {
  /** Silence that ends a sentence, ms. */
  endSilenceMs?: number;
  /** True while the character is talking: a louder, longer sound is needed to count as the user (echo guard). */
  guard?: () => boolean;
}

/** Downsample to 16 kHz and wrap as a WAV file. */
export function toWav(chunks: Float32Array[], rate: number): Blob {
  const total = chunks.reduce((n, c) => n + c.length, 0);
  const ratio = rate / 16000;
  const out = new Int16Array(Math.floor(total / ratio));
  let i = 0;
  let pos = 0;
  const all = new Float32Array(total);
  for (const c of chunks) {
    all.set(c, pos);
    pos += c.length;
  }
  for (; i < out.length; i++) {
    const s = all[Math.floor(i * ratio)] ?? 0;
    out[i] = Math.max(-32768, Math.min(32767, Math.round(s * 32767)));
  }
  const header = new DataView(new ArrayBuffer(44));
  const w = (o: number, s: string): void => [...s].forEach((ch, k) => header.setUint8(o + k, ch.charCodeAt(0)));
  w(0, 'RIFF');
  header.setUint32(4, 36 + out.byteLength, true);
  w(8, 'WAVE');
  w(12, 'fmt ');
  header.setUint32(16, 16, true);
  header.setUint16(20, 1, true);
  header.setUint16(22, 1, true);
  header.setUint32(24, 16000, true);
  header.setUint32(28, 32000, true);
  header.setUint16(32, 2, true);
  header.setUint16(34, 16, true);
  w(36, 'data');
  header.setUint32(40, out.byteLength, true);
  return new Blob([header.buffer, out.buffer], { type: 'audio/wav' });
}

/** The sentence detector, without the browser: feed it RMS values per block. Exported for the tests. */
/** A gap this long inside speech is a breath, not the end of the sentence. */
const PAUSE_MS = 450;
/** Only after this much talking does a listener say "mm-hm". */
const PAUSE_AFTER_MS = 5000;

/** Sound for this long is talk, not a cough or a throat clear. */
const SPEECH_MS = 400;
/** Less sound than this in the whole stretch: a noise, not words. */
const NOISE_MS = 200;

export type GateChange = 'start' | 'speech' | 'end' | 'pause' | null;

export class SpeechGate {
  floor = 0.004;
  talking = false;
  private loudMs = 0;
  private quietMs = 0;
  /** From the first sound to now, silences included. */
  speechMs = 0;
  /** How long there actually was sound (the silences inside and after do not count). */
  voicedMs = 0;
  private spoke = false;
  /**
   * `endSilenceMs`: the silence that ends a sentence. After only a word or two ("Yes.", "The blue one.") the end
   * comes a little sooner (`shortEndMs`), like a person answering a short answer quickly.
   */
  constructor(private readonly endSilenceMs = 750, private readonly shortEndMs = Math.min(endSilenceMs, 550)) {}

  private paused = false;

  /** The stretch that just ended was only a noise. */
  get noise(): boolean {
    return this.voicedMs < NOISE_MS;
  }

  /**
   * One block of `ms` with loudness `rms`. `start`: a sound began (maybe talk). `speech`: it has gone on long enough
   * to be talk. `pause` comes once per breath-length gap inside a longer stretch of speech (the moment a listener
   * says "mm-hm"). `end`: silence.
   */
  feed(rms: number, ms: number, guard: boolean): GateChange {
    // The echo guard only matters for starting: once someone talks, the character is quiet (or only says "mm-hm").
    const guarded = guard && !this.talking;
    const factor = guarded ? 5 : 2.8;
    const minimum = guarded ? 0.03 : 0.012;
    const loud = rms > Math.max(minimum, this.floor * factor);
    if (!this.talking) {
      // The floor follows the room while nobody talks (slowly up, quickly down).
      this.floor = rms < this.floor ? this.floor * 0.9 + rms * 0.1 : this.floor * 0.995 + rms * 0.005;
      this.loudMs = loud ? this.loudMs + ms : Math.max(0, this.loudMs - ms);
      // While the character talks a word has to last a bit before it counts (a throat clear or cough does not).
      if (this.loudMs >= (guard ? 380 : 160)) {
        this.talking = true;
        this.quietMs = 0;
        this.speechMs = this.loudMs;
        this.voicedMs = this.loudMs;
        this.spoke = false;
        return 'start';
      }
      return null;
    }
    this.speechMs += ms;
    if (loud) this.voicedMs += ms;
    this.quietMs = loud ? 0 : this.quietMs + ms;
    if (loud) this.paused = false;
    // Give short throat-clears time to fall silent before cutting off a reply.
    // A real short interruption still reaches the director through transcription.
    if (!this.spoke && this.voicedMs >= (guard ? 560 : SPEECH_MS)) {
      this.spoke = true;
      return 'speech';
    }
    // A noise is over quickly; a short answer a little sooner than a long sentence.
    const end = !this.spoke ? Math.min(this.shortEndMs, 400) : this.voicedMs < 1200 ? this.shortEndMs : this.endSilenceMs;
    if (this.quietMs >= end || this.speechMs > 30_000) {
      this.talking = false;
      this.loudMs = 0;
      this.paused = false;
      return 'end';
    }
    if (!this.paused && this.quietMs >= PAUSE_MS && this.speechMs >= PAUSE_AFTER_MS) {
      this.paused = true;
      return 'pause';
    }
    return null;
  }
}

export class LiveMic {
  private stream: MediaStream | null = null;
  private ctx: AudioContext | null = null;
  private node: ScriptProcessorNode | null = null;
  private source: MediaStreamAudioSourceNode | null = null;
  private preroll: Float32Array[] = [];
  private chunks: Float32Array[] = [];
  private readonly gate: SpeechGate;
  muted = false;

  constructor(private readonly h: MicHandlers, private readonly o: MicOptions = {}) {
    this.gate = new SpeechGate(o.endSilenceMs ?? 750);
  }

  get on(): boolean {
    return this.stream !== null;
  }

  async start(deviceId?: string): Promise<void> {
    if (this.stream) return;
    this.stream = await navigator.mediaDevices.getUserMedia({
      audio: { echoCancellation: true, noiseSuppression: true, autoGainControl: true, channelCount: 1, ...(deviceId ? { deviceId: { exact: deviceId } } : {}) },
    });
    const Ctx = window.AudioContext ?? (window as unknown as { webkitAudioContext: typeof AudioContext }).webkitAudioContext;
    this.ctx = new Ctx({ latencyHint: 'interactive' });
    this.source = this.ctx.createMediaStreamSource(this.stream);
    // ScriptProcessor: deprecated but everywhere (Electron included) and needs no module file, which the page's CSP
    // would have to allow. 1024 samples is about 21 ms at 48 kHz: the barge-in reacts within two blocks.
    this.node = this.ctx.createScriptProcessor(1024, 1, 1);
    const rate = this.ctx.sampleRate;
    const blockMs = (1024 / rate) * 1000;
    const prerollBlocks = Math.ceil(400 / blockMs);
    this.node.onaudioprocess = (ev) => {
      const input = new Float32Array(ev.inputBuffer.getChannelData(0));
      let sum = 0;
      for (let i = 0; i < input.length; i++) sum += (input[i] as number) ** 2;
      const rms = Math.sqrt(sum / input.length);
      this.h.onLevel?.(Math.min(1, rms * 8));
      if (this.muted) return;
      if (this.gate.talking) this.chunks.push(input);
      else {
        this.preroll.push(input);
        if (this.preroll.length > prerollBlocks) this.preroll.shift();
      }
      const change = this.gate.feed(rms, blockMs, this.o.guard?.() ?? false);
      if (change === 'start') {
        this.chunks = [...this.preroll];
        this.preroll = [];
        this.h.onStart();
      } else if (change === 'speech') {
        this.h.onSpeech?.();
      } else if (change === 'pause') {
        this.h.onPause?.();
      } else if (change === 'end') {
        const chunks = this.chunks;
        this.chunks = [];
        if (this.gate.noise) this.h.onNoise();
        else this.h.onSentence(toWav(chunks, rate), this.gate.voicedMs / 1000);
      }
    };
    this.source.connect(this.node);
    // A ScriptProcessor only runs when connected to the output; it writes silence.
    this.node.connect(this.ctx.destination);
  }

  stop(): void {
    this.node?.disconnect();
    this.source?.disconnect();
    this.stream?.getTracks().forEach((t) => t.stop());
    void this.ctx?.close().catch(() => undefined);
    this.node = null;
    this.source = null;
    this.stream = null;
    this.ctx = null;
    this.chunks = [];
    this.preroll = [];
    this.gate.talking = false;
  }
}

/** Parse the body of `POST /v1/audio/speech` with `response_format: "pcm"` (mono 16-bit little-endian, 24 kHz). */
export function pcmFrom(bytes: ArrayBuffer, rate = 24000): Pcm {
  const even = bytes.byteLength - (bytes.byteLength % 2);
  return { samples: new Int16Array(bytes.slice(0, even)), rate };
}
