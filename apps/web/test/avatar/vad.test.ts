import { describe, expect, it } from 'vitest';
import { Vad, base64, pickFrames, rms, toPcm16 } from '../../src/pages/avatar/lib/vad';
import type { VadConfig, VadEvent } from '../../src/pages/avatar/lib/vad';
import { adoptAsciiDefault, formatRange, mergeSettings, pictureStyle, timingParts, visible } from '../../src/pages/avatar/lib/settings';

const chunk = (level: number): Float32Array => new Float32Array(320).fill(level);
const cfg = (over: Partial<VadConfig> = {}): VadConfig => ({ mode: 'handsfree', muted: false, busy: false, sensitivity: 50, endPause: 700, interrupt: true, ...over });
function run(vad: Vad, levels: [level: number, chunks: number][], config: VadConfig): VadEvent[] {
  const out: VadEvent[] = [];
  for (const [level, n] of levels) for (let i = 0; i < n; i++) out.push(...vad.feed(chunk(level), config).filter((e) => e.type !== 'level'));
  return out;
}

describe('avatar microphone: where a sentence starts and ends', () => {
  it('starts after 100 ms of speech and ends after the configured pause, keeping the lead-in', () => {
    const vad = new Vad();
    const events = run(vad, [[0.001, 30], [0.2, 40], [0.001, 34]], cfg());
    expect(events[0]).toEqual({ type: 'start', bargeIn: false });
    expect(events).toHaveLength(1);
    const [end] = run(vad, [[0.001, 1]], cfg());
    expect(end?.type).toBe('speech');
    // 20 chunks of lead-in (the last 5 of them loud), 35 more of speech, 35 of trailing quiet
    expect((end as Extract<VadEvent, { type: 'speech' }>).chunks.length).toBe(20 + 35 + 35);
  });

  it('ignores a click and silence, and a muted microphone', () => {
    expect(run(new Vad(), [[0.001, 50], [0.3, 3], [0.001, 100]], cfg())).toEqual([]);
    expect(run(new Vad(), [[0.3, 100]], cfg({ muted: true }))).toEqual([]);
  });

  it('needs longer and louder speech to cut the avatar off, and never does when interrupting is off', () => {
    const vad = new Vad();
    expect(run(vad, [[0.001, 20], [0.2, 13]], cfg({ busy: true }))).toEqual([]);
    expect(run(vad, [[0.2, 1]], cfg({ busy: true }))).toEqual([{ type: 'start', bargeIn: true }]);
    expect(run(new Vad(), [[0.001, 20], [0.2, 60]], cfg({ busy: true, interrupt: false }))).toEqual([]);
    // The avatar's own voice from the speakers, quieter than the raised bar, does not count.
    expect(run(new Vad(), [[0.001, 20], [0.02, 60]], cfg({ busy: true }))).toEqual([]);
    expect(run(new Vad(), [[0.001, 20], [0.02, 60]], cfg({ busy: false }))[0]).toEqual({ type: 'start', bargeIn: false });
  });

  it('push-to-talk records only while held and drops a tap', () => {
    const vad = new Vad();
    const push = cfg({ mode: 'push' });
    run(vad, [[0.3, 10]], push);
    expect(vad.hold(true)).toEqual([{ type: 'start', bargeIn: true }]);
    expect(vad.hold(true)).toEqual([]);
    run(vad, [[0.3, 25]], push);
    const [speech] = vad.hold(false);
    expect((speech as Extract<VadEvent, { type: 'speech' }>).chunks.length).toBe(25);
    vad.hold(true);
    run(vad, [[0.3, 5]], push);
    expect(vad.hold(false)).toEqual([{ type: 'discard' }]);
  });

  it('encodes what was said as 16-bit little-endian PCM in base64, clipped', () => {
    const pcm = toPcm16([new Float32Array([0, 0.5, -0.5]), new Float32Array([2, -2])]);
    expect(Array.from(new Int16Array(pcm.buffer))).toEqual([0, 16384, -16384, 32767, -32768]);
    expect(base64(new Uint8Array([1, 2, 3, 250]))).toBe(Buffer.from([1, 2, 3, 250]).toString('base64'));
    expect(base64(new Uint8Array(70000).fill(7))).toBe(Buffer.alloc(70000, 7).toString('base64'));
    expect(rms(new Float32Array([0.5, -0.5]))).toBe(0.5);
  });

  it('picks camera pictures spread over the sentence, the last one always', () => {
    expect(pickFrames([], 2)).toEqual([]);
    expect(pickFrames(['a', 'b', 'c', 'd', 'e'], 1)).toEqual(['e']);
    expect(pickFrames(['a', 'b', 'c', 'd', 'e'], 3)).toEqual(['a', 'c', 'e']);
    expect(pickFrames(['a', 'b'], 3)).toEqual(['a', 'b']);
  });
});

describe('avatar settings helpers', () => {
  it('shows a field only while the settings it depends on match', () => {
    expect(visible({ show: { engine: 'kokoro' } }, { engine: 'kokoro' })).toBe(true);
    expect(visible({ show: { engine: 'kokoro' } }, { engine: 'chatterbox' })).toBe(false);
    expect(visible({}, {})).toBe(true);
  });
  it('formats range values as the legacy page did', () => {
    expect(formatRange({ step: 5, unit: '%' }, 100)).toBe('100%');
    expect(formatRange({ step: 0.05, unit: '×' }, 1)).toBe('1.0×');
    expect(formatRange({ step: 0.05, unit: '×' }, 1.25)).toBe('1.25×');
    expect(formatRange({ step: 0.5, unit: ' st' }, -1.5)).toBe('-1.5 st');
  });
  it('lays saved settings over the defaults and drops what the server no longer knows or has another type', () => {
    expect(mergeSettings({ zoom: 100, name: 'Maya', mirror: false }, { zoom: 120, gone: 1, mirror: 'yes', name: 'Bo' })).toEqual({ zoom: 120, name: 'Bo', mirror: false });
    expect(mergeSettings({ zoom: 100 }, null)).toEqual({ zoom: 100 });
  });
  it('turns the look settings into picture CSS and the timings into labels', () => {
    expect(pictureStyle({ feel: 'noir', brightness: 90, contrast: 110, saturation: 100, zoom: 150, shift_y: 5, mirror: true, vignette: 40 })).toEqual({
      filter: 'grayscale(1) contrast(1.25) brightness(90%) contrast(110%) saturate(100%)',
      transform: 'translateY(-5%) scale(-1.5, 1.5)',
      vignette: 0.4,
      scanlines: false,
      ascii: null,
    });
    // The ASCII feel (the default): the palette and detail for the drawing layer, an unknown palette is cyan.
    expect(pictureStyle({ feel: 'ascii', ascii_palette: 'amber', ascii_detail: 150 }).ascii).toEqual({ palette: 'amber', columns: 150 });
    expect(pictureStyle({ feel: 'ascii', ascii_palette: 'pink' }).ascii).toEqual({ palette: 'cyan', columns: 120 });
    // Settings saved before the ASCII feel: the old default switches once, a chosen feel stays.
    expect(adoptAsciiDefault({ feel: 'natural', zoom: 120 })).toEqual({ feel: 'ascii', zoom: 120 });
    expect(adoptAsciiDefault({ zoom: 120 })).toEqual({ feel: 'ascii', zoom: 120 });
    expect(adoptAsciiDefault({ feel: 'noir' })).toEqual({ feel: 'noir' });
    expect(adoptAsciiDefault({ feel: 'natural', ascii_detail: 120 })).toEqual({ feel: 'natural', ascii_detail: 120 });
    expect(timingParts({ thought: 0.4, voiced: 0.7, seen: 1.1, done: 2 }).map((p) => `${p.label} ${p.seconds}`)).toEqual(['thought 0.4', 'voice 0.7', 'face 1.1']);
  });
});
