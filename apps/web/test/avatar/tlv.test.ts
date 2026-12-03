import { describe, expect, it } from 'vitest';
import { MAX_FRAME_BYTES, TlvDecoder, TlvError, encodeAudio, encodeFrame, encodeJson, encodeVideo, pcm16ToFloat } from '../../src/pages/avatar/lib/tlv';
import type { TurnFrame } from '../../src/pages/avatar/lib/tlv';

function concat(parts: Uint8Array[]): Uint8Array {
  const out = new Uint8Array(parts.reduce((n, p) => n + p.length, 0));
  let o = 0;
  for (const p of parts) {
    out.set(p, o);
    o += p.length;
  }
  return out;
}

const seg = { type: 'seg', id: 0, text: 'Hello there.', frames: 2, start: 7, cycle: 150, sr: 24000, rate: 25, variant: 'happy' } as const;
const stream = (): Uint8Array =>
  concat([
    encodeJson({ type: 'user', text: 'hi' }),
    encodeJson({ type: 'text', delta: 'Hello ' }),
    encodeJson(seg),
    encodeAudio(0, new Int16Array([0, 16384, -32768, 32767])),
    encodeVideo(0, 0, new Uint8Array([0xff, 0xd8, 0xff, 1, 2, 3])),
    encodeVideo(0, 1, new Uint8Array([0xff, 0xd8, 0xff, 4])),
    encodeJson({ type: 'done', timings: { thought: 0.4, voiced: 0.6, seen: 0.9, done: 1.2 } }),
  ]);

describe('avatar turn stream: TLV decoder', () => {
  it('decodes J, A and V frames with the bytes of the legacy stream', () => {
    const frames = new TlvDecoder().push(stream());
    expect(frames.map((f) => f.kind)).toEqual(['json', 'json', 'json', 'audio', 'video', 'video', 'json']);
    expect(frames[2]).toEqual({ kind: 'json', message: seg });
    const audio = frames[3] as Extract<TurnFrame, { kind: 'audio' }>;
    expect(audio.seg).toBe(0);
    expect(Array.from(audio.samples)).toEqual([0, 0.5, -1, 32767 / 32768]);
    const video = frames[5] as Extract<TurnFrame, { kind: 'video' }>;
    expect([video.seg, video.index, Array.from(video.jpeg)]).toEqual([0, 1, [0xff, 0xd8, 0xff, 4]]);
  });

  it('gives the same frames whatever the chunk sizes, one byte at a time included', () => {
    const bytes = stream();
    const whole = new TlvDecoder().push(bytes);
    for (const size of [1, 2, 3, 5, 7, 64]) {
      const decoder = new TlvDecoder();
      const frames: TurnFrame[] = [];
      for (let i = 0; i < bytes.length; i += size) frames.push(...decoder.push(bytes.subarray(i, i + size)));
      expect(frames, `chunks of ${size}`).toEqual(whole);
      expect(decoder.pending).toBe(0);
    }
  });

  it('holds an incomplete frame until the rest arrives and keeps the picture bytes after the buffer moves on', () => {
    const decoder = new TlvDecoder();
    const first = encodeVideo(3, 9, new Uint8Array([1, 2, 3, 4]));
    expect(decoder.push(first.subarray(0, 10))).toEqual([]);
    expect(decoder.pending).toBe(10);
    const [frame] = decoder.push(concat([first.subarray(10), encodeJson({ type: 'nothing' })]).subarray(0, first.length - 10 + 2));
    decoder.push(new Uint8Array(200).fill(0x4a).subarray(0, 0));
    expect(frame).toMatchObject({ kind: 'video', seg: 3, index: 9 });
    expect(Array.from((frame as Extract<TurnFrame, { kind: 'video' }>).jpeg)).toEqual([1, 2, 3, 4]);
  });

  it('passes over a frame kind it does not know and refuses a corrupt stream', () => {
    const decoder = new TlvDecoder();
    expect(decoder.push(concat([encodeFrame('J', new TextEncoder().encode('{"type":"nothing"}')), new Uint8Array([0x5a, 0, 0, 0, 2, 9, 9])]))).toEqual([
      { kind: 'json', message: { type: 'nothing' } },
      { kind: 'unknown', code: 0x5a, bytes: 2 },
    ]);
    expect(() => new TlvDecoder().push(encodeFrame('J', new TextEncoder().encode('not json')))).toThrow(TlvError);
    expect(() => new TlvDecoder().push(encodeFrame('A', new Uint8Array(2)))).toThrow(TlvError);
    const huge = new Uint8Array(5);
    huge[0] = 0x56;
    new DataView(huge.buffer).setUint32(1, MAX_FRAME_BYTES + 1);
    expect(() => new TlvDecoder().push(huge)).toThrow(/too large/);
  });

  it('reads PCM that starts at an odd offset and drops a trailing half sample', () => {
    const bytes = new Uint8Array([0xaa, 0x00, 0x40, 0x00, 0xc0, 0x7f]);
    expect(Array.from(pcm16ToFloat(bytes.subarray(1)))).toEqual([0.5, -0.5]);
  });
});
