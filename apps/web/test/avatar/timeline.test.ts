import { describe, expect, it } from 'vitest';
import { FPS, TurnTimeline, framesNeeded } from '../../src/pages/avatar/lib/timeline';
import type { SegMessage } from '../../src/pages/avatar/lib/tlv';

const seg = (id: number, frames: number, rate = 25): SegMessage => ({ type: 'seg', id, text: `sentence ${id}`, frames, start: 0, cycle: 150, sr: 24000, rate });

describe('avatar playback: the jitter buffer', () => {
  it('needs more pictures up front the slower they are being made', () => {
    expect(framesNeeded(50, 25)).toBe(3);
    expect(framesNeeded(50, 60)).toBe(3);
    expect(framesNeeded(50, 12.5)).toBe(28);
    expect(framesNeeded(50, 0)).toBe(50);
    expect(framesNeeded(2, 25)).toBe(2);
  });

  it('does not start a sentence before its sound and enough pictures are here', () => {
    const t = new TurnTimeline();
    t.addSegment(seg(0, 25));
    expect(t.tick(1).start).toBeNull();
    t.addFrame(0, 0);
    t.addFrame(0, 1);
    t.addFrame(0, 2);
    expect(t.tick(1.1).start).toBeNull(); // pictures, but no sound yet
    t.addAudio(0, 1, 1.1);
    const tick = t.tick(1.2);
    expect(tick.start).toEqual({ seg: seg(0, 25), at: 1.24 });
    expect(tick.speaking).toBeNull(); // scheduled 40 ms ahead, not audible yet
  });

  it('shows the picture that belongs to the sound, falling back to the newest one that has arrived', () => {
    const t = new TurnTimeline({ lead: 0 });
    t.addSegment(seg(0, 10));
    t.addAudio(0, 0.4);
    for (const i of [0, 1, 2, 5]) t.addFrame(0, i);
    expect(t.tick(10).show).toEqual({ seg: 0, index: 0 });
    expect(t.tick(10.01).show).toBeNull(); // same picture: nothing to draw
    expect(t.tick(10 + 2 / FPS + 0.001).show).toEqual({ seg: 0, index: 2 });
    expect(t.tick(10 + 4 / FPS + 0.001).show).toBeNull(); // 3 and 4 are late: 2 stays
    expect(t.tick(10 + 5 / FPS + 0.001).show).toEqual({ seg: 0, index: 5 });
    t.addFrame(0, 7);
    expect(t.tick(10 + 9 / FPS + 0.001).show).toEqual({ seg: 0, index: 7 });
  });

  it('plays sentences back to back on the audio clock, in order, and ends when all has played', () => {
    const t = new TurnTimeline({ lead: 0.04 });
    for (const id of [0, 1]) {
      t.addSegment(seg(id, 25));
      t.addAudio(id, 1);
      for (let i = 0; i < 25; i++) t.addFrame(id, i);
    }
    const first = t.tick(0);
    expect(first.start?.at).toBeCloseTo(0.04);
    expect(t.tick(0.5).start).toBeNull(); // the second waits its turn
    expect(t.buffered(0.5)).toBeCloseTo(0.54);
    const second = t.tick(0.9);
    expect(second.start?.seg.id).toBe(1);
    expect(second.speaking?.id).toBe(0); // scheduled ahead while the first still plays
    expect(second.start?.at).toBeCloseTo(1.04); // exactly where the first ends: no gap, no overlap
    expect(t.tick(1.5).speaking?.id).toBe(1);
    expect(t.tick(2.5).finished).toBe(false); // the stream has not ended: more may come
    t.finish();
    expect(t.tick(2.5).finished).toBe(true);
  });

  it('a sentence longer in pictures than in sound lasts as long as its pictures', () => {
    const t = new TurnTimeline({ lead: 0 });
    t.addSegment(seg(0, 50));
    t.addAudio(0, 1);
    for (let i = 0; i < 50; i++) t.addFrame(0, i);
    t.tick(0);
    expect(t.buffered(0)).toBe(2);
  });

  it('starts with the sound alone when pictures never come, and skips a sentence whose sound never came', () => {
    const t = new TurnTimeline({ lead: 0, maxWait: 4 });
    t.addSegment(seg(0, 25));
    t.addAudio(0, 1, 0);
    expect(t.tick(3.9).start).toBeNull();
    expect(t.tick(4).start?.seg.id).toBe(0);
    t.addSegment(seg(1, 25)); // announced, then the stream is cut
    t.finish();
    expect(t.tick(4.5).finished).toBe(false); // still speaking sentence 0
    expect(t.tick(5.1).finished).toBe(true);
  });

  it('ends at once when the stream ends with nothing to play, and ignores frames of unknown sentences', () => {
    const t = new TurnTimeline();
    t.addAudio(4, 1);
    t.addFrame(4, 0);
    expect(t.tick(0).finished).toBe(false);
    t.finish();
    expect(t.tick(0).finished).toBe(true);
  });
});
