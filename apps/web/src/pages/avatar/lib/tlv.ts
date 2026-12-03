/**
 * The avatar's turn stream (`POST /v1/avatars/turn`): a binary sequence of frames, each
 *   kind (1 byte: `J`, `A` or `V`) + payload length (uint32, big endian) + payload.
 *   J  UTF-8 JSON, one message of the turn (`user`, `text`, `noticed`, `notice`, `seg`, `nothing`, `error`, `done`)
 *   A  uint32 BE segment id + PCM, signed 16-bit little endian, mono, at the segment's `sr` (24 kHz)
 *   V  uint32 BE segment id + uint32 BE frame number + one JPEG
 * The decoder takes network chunks of any size and hands out whole frames as soon as they are complete.
 */

export interface SegMessage {
  type: 'seg';
  /** Index of the sentence in this turn, from 0. */
  id: number;
  text: string;
  /** How many `V` frames follow for this sentence. */
  frames: number;
  /** Position in the look's idle loop where the first frame belongs. */
  start: number;
  cycle: number;
  /** Sample rate of this sentence's `A` frame. */
  sr: number;
  /** Frames per second the server is producing right now (for the jitter buffer). */
  rate: number;
  variant?: string;
}
export type TurnTimings = Partial<Record<'heard' | 'looked' | 'asked' | 'thought' | 'voiced' | 'seen' | 'done', number>>;
export type TurnMessage =
  | { type: 'user'; text: string; speaker?: 'me' | 'them'; language?: string; into?: string; voice?: string | null }
  | { type: 'text'; delta: string }
  | { type: 'noticed'; sense: 'heard' | 'saw' | string; text: string }
  | { type: 'notice'; text: string }
  | { type: 'nothing' }
  | { type: 'error'; message: string }
  | { type: 'done'; timings?: TurnTimings }
  | SegMessage;

export type TurnFrame =
  | { kind: 'json'; message: TurnMessage }
  | { kind: 'audio'; seg: number; samples: Float32Array }
  | { kind: 'video'; seg: number; index: number; jpeg: Uint8Array }
  | { kind: 'unknown'; code: number; bytes: number };

const J = 0x4a;
const A = 0x41;
const V = 0x56;
const HEADER = 5;
/** No frame of the protocol comes near this; a larger length means the stream is not what we think it is. */
export const MAX_FRAME_BYTES = 64 * 1024 * 1024;

export class TlvError extends Error {}

/** Signed 16-bit little-endian PCM to floats in -1..1 (an odd trailing byte is dropped). */
export function pcm16ToFloat(bytes: Uint8Array): Float32Array {
  const n = bytes.length >> 1;
  const out = new Float32Array(n);
  const view = new DataView(bytes.buffer, bytes.byteOffset, n * 2);
  for (let i = 0; i < n; i++) out[i] = view.getInt16(i * 2, true) / 32768;
  return out;
}

function decodeFrame(code: number, payload: Uint8Array, text: TextDecoder): TurnFrame {
  if (code === J) {
    let message: unknown;
    try {
      message = JSON.parse(text.decode(payload));
    } catch {
      throw new TlvError('The avatar sent a message that is not JSON.');
    }
    if (typeof message !== 'object' || message === null || typeof (message as { type?: unknown }).type !== 'string') throw new TlvError('The avatar sent a message without a type.');
    return { kind: 'json', message: message as TurnMessage };
  }
  const view = new DataView(payload.buffer, payload.byteOffset, payload.byteLength);
  if (code === A) {
    if (payload.length < 4) throw new TlvError('The avatar sent a sound frame that is too short.');
    return { kind: 'audio', seg: view.getUint32(0), samples: pcm16ToFloat(payload.subarray(4)) };
  }
  if (code === V) {
    if (payload.length < 8) throw new TlvError('The avatar sent a picture frame that is too short.');
    // A copy: the picture outlives the network buffer it arrived in.
    return { kind: 'video', seg: view.getUint32(0), index: view.getUint32(4), jpeg: payload.slice(8) };
  }
  return { kind: 'unknown', code, bytes: payload.length };
}

export class TlvDecoder {
  private buf: Uint8Array = new Uint8Array(0);
  private at = 0;
  private readonly text = new TextDecoder();

  /** Bytes received that do not yet make a whole frame. */
  get pending(): number {
    return this.buf.length - this.at;
  }

  /** Add a network chunk; returns every frame it completes, in order. Throws `TlvError` on a corrupt stream. */
  push(chunk: Uint8Array): TurnFrame[] {
    if (chunk.length === 0) return [];
    if (this.at === this.buf.length) {
      this.buf = chunk;
      this.at = 0;
    } else {
      const joined = new Uint8Array(this.buf.length - this.at + chunk.length);
      joined.set(this.buf.subarray(this.at));
      joined.set(chunk, this.buf.length - this.at);
      this.buf = joined;
      this.at = 0;
    }
    const frames: TurnFrame[] = [];
    while (this.buf.length - this.at >= HEADER) {
      const view = new DataView(this.buf.buffer, this.buf.byteOffset + this.at, HEADER);
      const length = view.getUint32(1);
      if (length > MAX_FRAME_BYTES) throw new TlvError('The avatar stream is not readable (a frame claims to be far too large).');
      if (this.buf.length - this.at < HEADER + length) break;
      const code = this.buf[this.at] as number;
      const payload = this.buf.subarray(this.at + HEADER, this.at + HEADER + length);
      this.at += HEADER + length;
      frames.push(decodeFrame(code, payload, this.text));
    }
    return frames;
  }
}

/** Build one frame (the mock server and the tests speak the same bytes as the real one). */
export function encodeFrame(kind: 'J' | 'A' | 'V', payload: Uint8Array): Uint8Array {
  const out = new Uint8Array(HEADER + payload.length);
  out[0] = kind.charCodeAt(0);
  new DataView(out.buffer).setUint32(1, payload.length);
  out.set(payload, HEADER);
  return out;
}
export function encodeJson(message: TurnMessage): Uint8Array {
  return encodeFrame('J', new TextEncoder().encode(JSON.stringify(message)));
}
export function encodeAudio(seg: number, pcm: Int16Array): Uint8Array {
  const payload = new Uint8Array(4 + pcm.length * 2);
  const view = new DataView(payload.buffer);
  view.setUint32(0, seg);
  for (let i = 0; i < pcm.length; i++) view.setInt16(4 + i * 2, pcm[i] as number, true);
  return encodeFrame('A', payload);
}
export function encodeVideo(seg: number, index: number, jpeg: Uint8Array): Uint8Array {
  const payload = new Uint8Array(8 + jpeg.length);
  const view = new DataView(payload.buffer);
  view.setUint32(0, seg);
  view.setUint32(4, index);
  payload.set(jpeg, 8);
  return encodeFrame('V', payload);
}
