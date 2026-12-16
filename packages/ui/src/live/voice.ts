/**
 * Live mode's ears and mouth in the browser (web app and desktop window alike).
 *
 * `LiveSpeaker`: each piece of speech is asked for the moment it is known (all of them at once, in parallel), and
 * played on one AudioContext back to back with no gaps: a piece is scheduled on the audio clock at the end of the one
 * before it. The face reads `level()` from an analyser on the same output, so the mouth moves with the sound that is
 * actually playing. `stop()` silences everything within one audio quantum. When the server cannot speak, the browser's
 * own voice says the piece instead.
 *
 * `LiveMic`: the microphone with echo cancellation, a noise floor that follows the room, and a sentence detector. It
 * calls `onStart` the moment someone starts talking (that is the barge-in that stops the character) and hands the
 * sentence over as a 16 kHz WAV when they stop.
 */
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
 * harder and louder. Moods not listed speak plainly.
 */
export const MOOD_PROSODY: Partial<Record<string, { speed: number; cents: number; gain: number }>> = {
  happy: { speed: 1.04, cents: 40, gain: 1.05 },
  laugh: { speed: 1.06, cents: 70, gain: 1.1 },
  excited: { speed: 1.1, cents: 80, gain: 1.15 },
  surprised: { speed: 1.06, cents: 90, gain: 1.1 },
  shocked: { speed: 1.04, cents: 110, gain: 1.15 },
  scared: { speed: 1.12, cents: 70, gain: 0.9 },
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

interface Piece {
  text: string;
  mood: Mood;
  filler: boolean;
  pcm: Promise<Pcm | null>;
}

const SENTENCE_END = /[.!?…]["')\]]?$/;

export class LiveSpeaker implements LiveVoice {
  private ctx: AudioContext | null = null;
  private analyser: AnalyserNode | null = null;
  private gain: GainNode | null = null;
  /** What is playing now goes through this; `stop` fades it out and makes a new one, so a cut never clicks. */
  private bus: GainNode | null = null;
  private freq: Uint8Array<ArrayBuffer> = new Uint8Array(512);
  /** One small pitch offset per reply (cents): a voice does not change between sentences. */
  private wobble = 0;
  private lastFiller = false;
  private buf: Float32Array<ArrayBuffer> = new Float32Array(1024);
  private queue: Piece[] = [];
  private playing = new Set<AudioBufferSourceNode>();
  private timers = new Set<ReturnType<typeof setTimeout>>();
  private abort = new AbortController();
  private readonly listeners = new Set<(e: VoiceEvent) => void>();
  private readonly fillers = new Map<string, Pcm>();
  /** Audio-clock time the last scheduled piece ends. */
  private endsAt = 0;
  private pumping = false;
  private active = false;
  private browserLevel = 0;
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
    if (!this.ctx) {
      const Ctx = window.AudioContext ?? (window as unknown as { webkitAudioContext: typeof AudioContext }).webkitAudioContext;
      this.ctx = new Ctx({ latencyHint: 'interactive' });
      this.gain = this.ctx.createGain();
      this.analyser = this.ctx.createAnalyser();
      this.analyser.fftSize = 1024;
      this.analyser.smoothingTimeConstant = 0.2;
      this.gain.connect(this.analyser);
      this.analyser.connect(this.ctx.destination);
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
    this.analyser = null;
  }

  /**
   * Stop mid-word without losing anything (`true`), or carry on from exactly there (`false`): the audio clock itself
   * is stopped, so everything queued keeps its place. For when the user may be interrupting, or may only be saying
   * "yeah".
   */
  hold(on: boolean): void {
    const ctx = this.ctx;
    if (!ctx) return;
    this.held = on;
    if (on) void ctx.suspend().catch(() => undefined);
    else void ctx.resume().catch(() => undefined);
  }

  private held = false;

  /** Turn the voice down at once (someone may be starting to talk), or back up. */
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
    if (this.browserOnly) return;
    const persona = this.persona;
    const todo = texts.filter((t) => !this.fillers.has(t));
    const worker = async (): Promise<void> => {
      for (;;) {
        const t = todo.shift();
        if (t === undefined || this.persona !== persona) return;
        try {
          const pcm = await this.fetchSpeech(t, persona.voice, AbortSignal.timeout(20_000));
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

  say(text: string, mood: Mood): void {
    const signal = this.abort.signal;
    const tone = MOOD_PROSODY[mood];
    const voice = tone ? { ...this.persona.voice, speed: this.persona.voice.speed * tone.speed } : this.persona.voice;
    // Sounds ([chuckle], [sigh] ...) and other short pieces said before are ready at once.
    const cached = this.fillers.get(text);
    const pcm = cached ? Promise.resolve(cached) : this.browserOnly ? Promise.resolve(null) : this.fetchSpeech(text, voice, signal).catch(() => null);
    if (this.real === 0) this.wobble = (Math.random() - 0.5) * 16;
    this.queue.push({ text, mood, filler: false, pcm });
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
    if (this.held) this.hold(false);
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
    this.lastFiller = false;
    for (const t of this.timers) clearTimeout(t);
    this.timers.clear();
    if (typeof speechSynthesis !== 'undefined') speechSynthesis.cancel();
    this.browserLevel = 0;
    this.endsAt = 0;
    this.active = false;
    this.real = 0;
    this.pumping = false;
  }

  /** Loudness of what is playing now, 0..1 (the mouth). */
  level(): number {
    if (this.browserLevel > 0) return this.browserLevel;
    const a = this.analyser;
    if (!a || this.playing.size === 0) return 0;
    if (this.buf.length !== a.fftSize) this.buf = new Float32Array(a.fftSize);
    a.getFloatTimeDomainData(this.buf);
    let sum = 0;
    for (let i = 0; i < this.buf.length; i++) sum += (this.buf[i] as number) ** 2;
    const rms = Math.sqrt(sum / this.buf.length);
    return Math.min(1, rms * 5.5);
  }

  /**
   * The mouth shape the sound playing now suggests: 1 a middling open mouth, 2 spread lips ("ee", bright sounds),
   * 3 rounded lips ("oo", dark sounds); 0 when there is nothing to go by.
   */
  vowel(): number {
    const a = this.analyser;
    const ctx = this.ctx;
    if (!a || !ctx || this.playing.size === 0 || this.browserLevel > 0) return 0;
    if (this.freq.length !== a.frequencyBinCount) this.freq = new Uint8Array(a.frequencyBinCount);
    a.getByteFrequencyData(this.freq);
    const hz = ctx.sampleRate / a.fftSize;
    let low = 0, mid = 0, high = 0;
    for (let i = Math.max(1, Math.floor(150 / hz)); i < this.freq.length; i++) {
      const f = i * hz;
      if (f > 4000) break;
      const v = this.freq[i] as number;
      if (f < 700) low += v;
      else if (f < 1800) mid += v;
      else high += v;
    }
    const total = low + mid + high;
    if (total < 200) return 0;
    if (high / total > 0.34) return 2;
    if (low / total > 0.62) return 3;
    return 1;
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
        if (pcm && this.ctx && this.gain) this.schedule(piece, pcm, gen);
        else await this.browserSay(piece, gen);
      }
    } finally {
      if (gen === this.generation) this.pumping = false;
    }
    if (gen === this.generation) this.finishWhenDone(gen);
  }

  private schedule(piece: Piece, pcm: Pcm, gen: number): void {
    const ctx = this.ctx as AudioContext;
    const buffer = ctx.createBuffer(1, pcm.samples.length, pcm.rate);
    const ch = buffer.getChannelData(0);
    for (let i = 0; i < pcm.samples.length; i++) ch[i] = (pcm.samples[i] as number) / 32768;
    const src = ctx.createBufferSource();
    src.buffer = buffer;
    // The character's pitch (deeper for a gruff voice); it changes the length by the same ratio.
    const tone = piece.filler ? undefined : MOOD_PROSODY[piece.mood];
    // ... and a touch of natural wobble in pitch and pace from one phrase to the next.
    const wobble = piece.filler ? 0 : this.wobble;
    // The mood colours the pitch only a little: a big shift between sentences sounds like a different person.
    const cents = Math.max(-35, Math.min(35, tone?.cents ?? 0));
    const rate = 2 ** (((this.persona.voice.detune ?? 0) + cents + wobble) / 1200);
    src.playbackRate.value = rate;
    if (tone && tone.gain !== 1 && this.ctx) {
      const g = this.ctx.createGain();
      g.gain.value = tone.gain;
      src.connect(g);
      g.connect(this.bus as GainNode);
    } else src.connect(this.bus as GainNode);
    // Back to back on the audio clock, with the small irregular pauses of real speech: a varying beat after a full
    // sentence, a shorter one after a comma; never in the past.
    // Nothing is added after a word whisker ("Mm."): the answer follows it straight away.
    const gap = this.endsAt <= 0 || this.lastFiller ? 0 : SENTENCE_END.test(this.lastText) ? 0.08 + Math.random() * 0.2 : /[,;:—]$/.test(this.lastText.trim()) ? 0.03 + Math.random() * 0.06 : 0;
    let at = Math.max(ctx.currentTime + 0.02, this.endsAt + gap);
    // A soft in-breath before a longer stretch of speech after a pause, as people do (not before sounds and whiskers).
    if (!piece.filler && !this.lastFiller && this.breaths && (this.endsAt <= 0 || gap > 0.15) && piece.text.split(/\s+/).length >= 6) {
      this.breathe(at);
      at += 0.22;
    }
    src.start(at);
    this.playing.add(src);
    this.endsAt = at + buffer.duration / rate;
    this.lastText = piece.text;
    this.lastFiller = piece.filler;
    this.later((at - ctx.currentTime) * 1000, () => gen === this.generation && this.emit({ type: 'start', text: piece.text, mood: piece.mood, filler: piece.filler }));
    src.onended = () => {
      this.playing.delete(src);
      if (gen === this.generation) this.finishWhenDone(gen);
    };
  }

  private lastText = '';
  /** Soft in-breaths before longer stretches of speech. */
  breaths = true;

  /** A quiet in-breath (filtered noise, rising then falling) starting at `at` on the audio clock. */
  private breathe(at: number): void {
    const ctx = this.ctx;
    if (!ctx || !this.gain) return;
    const len = Math.floor(ctx.sampleRate * 0.26);
    const buf = ctx.createBuffer(1, len, ctx.sampleRate);
    const ch = buf.getChannelData(0);
    let last = 0;
    for (let i = 0; i < len; i++) {
      // Brown-ish noise: breath is mostly low hiss.
      last = (last + (Math.random() * 2 - 1) * 0.08) * 0.97;
      ch[i] = last;
    }
    const src = ctx.createBufferSource();
    src.buffer = buf;
    const band = ctx.createBiquadFilter();
    band.type = 'bandpass';
    band.frequency.value = 1400 + Math.random() * 600;
    band.Q.value = 0.7;
    const env = ctx.createGain();
    env.gain.setValueAtTime(0, at);
    env.gain.linearRampToValueAtTime(0.5, at + 0.12);
    env.gain.linearRampToValueAtTime(0, at + 0.25);
    src.connect(band);
    band.connect(env);
    env.connect(this.bus ?? this.gain);
    src.start(at);
    this.playing.add(src);
    src.onended = () => this.playing.delete(src);
  }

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
    if (typeof speechSynthesis === 'undefined' || piece.filler) return Promise.resolve();
    // Wait for scheduled server audio to finish first, so the two never overlap.
    const wait = this.ctx && this.endsAt > this.ctx.currentTime ? (this.endsAt - this.ctx.currentTime) * 1000 : 0;
    return new Promise((resolve) => {
      this.later(wait, () => {
        if (gen !== this.generation) return resolve();
        const u = new SpeechSynthesisUtterance(piece.text);
        const b = this.persona.voice.browser;
        const voices = speechSynthesis.getVoices().filter((v) => v.lang.startsWith('en'));
        u.voice = b.prefer.map((name) => voices.find((v) => v.name.includes(name))).find(Boolean) ?? voices[0] ?? null;
        u.pitch = b.pitch;
        u.rate = b.rate;
        let flap: ReturnType<typeof setInterval> | null = null;
        let finished = false;
        const done = (): void => {
          if (finished) return;
          finished = true;
          if (flap) clearInterval(flap);
          this.browserLevel = 0;
          resolve();
        };
        // Some browsers never say a voice ended: without this the character would "talk" for ever.
        this.later(piece.text.split(/\s+/).length * 600 + 3000, done);
        u.onstart = () => {
          if (gen !== this.generation) return;
          this.emit({ type: 'start', text: piece.text, mood: piece.mood, filler: false });
          // No samples to measure: a syllable-like flap, nudged by word boundaries.
          let t = 0;
          flap = setInterval(() => {
            t += 1;
            this.browserLevel = 0.15 + 0.45 * Math.abs(Math.sin(t * 0.9)) * (0.6 + 0.4 * Math.random());
          }, 60);
        };
        u.onboundary = () => {
          this.browserLevel = 0.7;
        };
        u.onend = done;
        u.onerror = done;
        speechSynthesis.speak(u);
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
const SPEECH_MS = 500;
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
  constructor(private readonly endSilenceMs = 650, private readonly shortEndMs = Math.min(endSilenceMs, 500)) {}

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
    if (!this.spoke && this.voicedMs >= SPEECH_MS) {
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
    this.gate = new SpeechGate(o.endSilenceMs ?? 650);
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
