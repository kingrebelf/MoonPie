/**
 * "Play as it generates": raw speech (mono 16-bit PCM, 24 kHz) played the moment it arrives, and kept to make the
 * take's WAV when it is done. Used by the streamed single take (`stream_format: "sse"`, `response_format: "pcm"`).
 */

export const LIVE_RATE = 24000;

/** Base64 (a `speech.audio.delta`) to bytes. */
export function base64ToBytes(text: string): Uint8Array {
  const raw = atob(text);
  const out = new Uint8Array(raw.length);
  for (let i = 0; i < raw.length; i += 1) out[i] = raw.charCodeAt(i);
  return out;
}

/** Little-endian 16-bit samples to floats in -1..1 (an odd last byte is dropped). */
export function pcmToFloat(bytes: Uint8Array): Float32Array {
  const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength - (bytes.byteLength % 2));
  const out = new Float32Array(view.byteLength / 2);
  for (let i = 0; i < out.length; i += 1) out[i] = view.getInt16(i * 2, true) / 32768;
  return out;
}

/** The pieces joined into one mono 16-bit WAV file. */
export function pcmToWav(chunks: readonly Uint8Array[], rate = LIVE_RATE): Blob {
  const size = chunks.reduce((n, c) => n + c.byteLength, 0);
  const header = new DataView(new ArrayBuffer(44));
  const text = (at: number, s: string) => {
    for (let i = 0; i < s.length; i += 1) header.setUint8(at + i, s.charCodeAt(i));
  };
  text(0, 'RIFF');
  header.setUint32(4, 36 + size, true);
  text(8, 'WAVEfmt ');
  header.setUint32(16, 16, true);
  header.setUint16(20, 1, true);
  header.setUint16(22, 1, true);
  header.setUint32(24, rate, true);
  header.setUint32(28, rate * 2, true);
  header.setUint16(32, 2, true);
  header.setUint16(34, 16, true);
  text(36, 'data');
  header.setUint32(40, size, true);
  return new Blob([header.buffer, ...chunks.map((c) => c.slice().buffer)], { type: 'audio/wav' });
}

/** Seconds of audio in `bytes` of 16-bit mono PCM. */
export const pcmSeconds = (bytes: number, rate = LIVE_RATE): number => bytes / 2 / rate;

type AudioCtor = typeof AudioContext;

/**
 * Plays PCM pieces back to back with Web Audio, without gaps between them. Nothing happens (and nothing throws)
 * where Web Audio is missing (tests, very old browsers): the take still gets its file at the end.
 */
export class PcmPlayer {
  private ctx: AudioContext | null = null;
  private at = 0;
  private sources: AudioBufferSourceNode[] = [];
  /** Seconds queued so far. */
  queued = 0;

  constructor(private readonly rate = LIVE_RATE) {
    const Ctor = (globalThis as { AudioContext?: AudioCtor; webkitAudioContext?: AudioCtor }).AudioContext ?? (globalThis as { webkitAudioContext?: AudioCtor }).webkitAudioContext;
    try {
      this.ctx = Ctor ? new Ctor() : null;
    } catch {
      this.ctx = null;
    }
  }

  get available(): boolean {
    return this.ctx !== null;
  }

  push(bytes: Uint8Array): void {
    const samples = pcmToFloat(bytes);
    this.queued += samples.length / this.rate;
    const ctx = this.ctx;
    if (!ctx || samples.length === 0) return;
    try {
      const buffer = ctx.createBuffer(1, samples.length, this.rate);
      buffer.getChannelData(0).set(samples);
      const source = ctx.createBufferSource();
      source.buffer = buffer;
      source.connect(ctx.destination);
      // A little head start the first time, so the next piece is there before this one ends.
      const start = Math.max(this.at, ctx.currentTime + 0.08);
      source.start(start);
      this.at = start + buffer.duration;
      this.sources.push(source);
      source.onended = () => {
        this.sources = this.sources.filter((s) => s !== source);
      };
    } catch {
      // A browser that refuses (no output device): playback is skipped, the file still comes.
    }
  }

  stop(): void {
    for (const source of this.sources) {
      try {
        source.stop();
      } catch {
        // already ended
      }
    }
    this.sources = [];
    void this.ctx?.close().catch(() => undefined);
    this.ctx = null;
  }
}
