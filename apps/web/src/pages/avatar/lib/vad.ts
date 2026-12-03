/**
 * Deciding where the user's sentence starts and ends from 20 ms microphone chunks (16 kHz floats), hands-free or
 * push-to-talk. A port of the legacy page's detector: an adaptive noise floor, 100 ms of speech to start, 280 ms to
 * cut the avatar off while it talks (its own voice from the speakers must not count as the user), and the
 * configured pause to end. Pure: chunks in, events out.
 */

export const MIC_RATE = 16000;
export const CHUNK_MS = 20;

export interface VadConfig {
  mode: 'handsfree' | 'push';
  muted: boolean;
  /** The avatar is speaking or thinking. */
  busy: boolean;
  /** 0..100. */
  sensitivity: number;
  /** Silence that ends a sentence, ms. */
  endPause: number;
  /** Talking over the avatar stops it. */
  interrupt: boolean;
}

export type VadEvent =
  | { type: 'level'; rms: number }
  /** The user started a sentence. `bargeIn`: the avatar was busy and must be stopped. */
  | { type: 'start'; bargeIn: boolean }
  /** The sentence ended; `chunks` is everything said (with 400 ms of lead-in). */
  | { type: 'speech'; chunks: Float32Array[] }
  /** Too short to be a sentence: forget it. */
  | { type: 'discard' };

export function rms(chunk: Float32Array): number {
  let sum = 0;
  for (let i = 0; i < chunk.length; i++) sum += (chunk[i] as number) * (chunk[i] as number);
  return chunk.length ? Math.sqrt(sum / chunk.length) : 0;
}

export class Vad {
  private speaking = false;
  private run = 0;
  private quiet = 0;
  private floor = 0.004;
  private chunks: Float32Array[] = [];
  private pre: Float32Array[] = [];
  private held = false;

  get isSpeaking(): boolean {
    return this.speaking || this.held;
  }

  reset(): void {
    this.speaking = false;
    this.run = 0;
    this.quiet = 0;
    this.chunks = [];
    this.pre = [];
    this.held = false;
  }

  /** Push-to-talk: the button went down or up. */
  hold(down: boolean): VadEvent[] {
    if (this.held === down) return [];
    this.held = down;
    if (down) {
      this.chunks = [];
      return [{ type: 'start', bargeIn: true }];
    }
    const chunks = this.chunks;
    this.chunks = [];
    // 12 chunks = 240 ms: a tap is not a sentence.
    return [chunks.length >= 12 ? { type: 'speech', chunks } : { type: 'discard' }];
  }

  feed(chunk: Float32Array, cfg: VadConfig): VadEvent[] {
    const level = rms(chunk);
    const events: VadEvent[] = [{ type: 'level', rms: level }];
    if (cfg.mode === 'push') {
      if (this.held) this.chunks.push(chunk);
      return events;
    }
    if (cfg.muted) return events;
    const sens = cfg.sensitivity / 100;
    // While the avatar is talking the bar is higher, so its own voice from the speakers does not count as the user.
    const bar = Math.max(0.016 - 0.012 * sens, this.floor * (3.6 - 1.6 * sens)) * (cfg.busy ? 2.4 : 1);
    const loud = level > bar;
    if (!this.speaking) {
      if (!loud) this.floor = Math.min(0.02, this.floor * 0.98 + level * 0.02);
      this.pre.push(chunk);
      if (this.pre.length > 20) this.pre.shift();
      this.run = loud ? this.run + 1 : 0;
      if (this.run >= (cfg.busy ? 14 : 5)) {
        if (cfg.busy && !cfg.interrupt) {
          this.run = 0;
          return events;
        }
        this.speaking = true;
        this.quiet = 0;
        this.chunks = this.pre.slice();
        this.pre = [];
        events.push({ type: 'start', bargeIn: cfg.busy });
      }
      return events;
    }
    this.chunks.push(chunk);
    this.quiet = loud ? 0 : this.quiet + CHUNK_MS;
    // 1500 chunks = 30 s: nobody's sentence is longer; send what there is.
    if (this.quiet >= cfg.endPause || this.chunks.length > 1500) {
      const chunks = this.chunks;
      const spoke = chunks.length * CHUNK_MS - this.quiet;
      this.speaking = false;
      this.run = 0;
      this.quiet = 0;
      this.chunks = [];
      events.push(spoke >= 240 ? { type: 'speech', chunks } : { type: 'discard' });
    }
    return events;
  }
}

/** Float chunks to signed 16-bit little-endian PCM. */
export function toPcm16(chunks: readonly Float32Array[]): Uint8Array {
  let n = 0;
  for (const c of chunks) n += c.length;
  const out = new Uint8Array(n * 2);
  const view = new DataView(out.buffer);
  let o = 0;
  for (const c of chunks) {
    for (let i = 0; i < c.length; i++) {
      view.setInt16(o, Math.max(-32768, Math.min(32767, Math.round((c[i] as number) * 32768))), true);
      o += 2;
    }
  }
  return out;
}

export function base64(bytes: Uint8Array): string {
  let bin = '';
  for (let i = 0; i < bytes.length; i += 0x8000) bin += String.fromCharCode(...bytes.subarray(i, i + 0x8000));
  return btoa(bin);
}

/** Pick `n` pictures spread over those taken while the user spoke (the last one always included). */
export function pickFrames<T>(all: readonly T[], n: number): T[] {
  if (!all.length) return [];
  const want = Math.min(all.length, Math.max(1, Math.trunc(n)));
  if (want === 1) return [all[all.length - 1] as T];
  const out: T[] = [];
  for (let i = 0; i < want; i++) out.push(all[Math.round((i * (all.length - 1)) / (want - 1))] as T);
  return out;
}
