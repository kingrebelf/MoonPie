import { describe, expect, it } from 'vitest';
import { defaultMix } from '@moonpie/shared';
import { applyPreset, formatDb, formatPan, formatTime, nodeValues, presetOf, sameMix, setStem } from '../src/studio/music-mixer-model';

// The stem mixer's preview values (music-mixer.tsx): the same numbers the server renders with ffmpeg.
describe('stem mixer model', () => {
  it('turns settings into node values: level, bands, balance, mute and solo', () => {
    let mix = defaultMix(['vocals', 'instrumental']);
    expect(nodeValues(mix, 'vocals')).toEqual({ gain: 1, low: 0, mid: 0, high: 0, left: 1, right: 1 });
    mix = setStem(mix, 'vocals', { gain_db: 6, pan: 0.5, eq: { mid_db: 3 } });
    const v = nodeValues(mix, 'vocals');
    expect(v.gain).toBeCloseTo(1.995, 2);
    expect([v.mid, v.left, v.right]).toEqual([3, 0.5, 1]);
    expect(nodeValues(setStem(mix, 'instrumental', { mute: true }), 'instrumental').gain).toBe(0);
    const solo = setStem(mix, 'vocals', { solo: true });
    expect([nodeValues(solo, 'vocals').gain > 0, nodeValues(solo, 'instrumental').gain]).toEqual([true, 0]);
  });

  it('applies presets and recognises them', () => {
    const mix = applyPreset(defaultMix(['vocals']), 'vocals', 'presence');
    expect(mix.stems.vocals!.eq).toEqual({ low_db: -1, mid_db: 3, high_db: 1.5 });
    expect(presetOf(mix.stems.vocals)).toBe('presence');
    expect(presetOf(setStem(mix, 'vocals', { eq: { high_db: 2 } }).stems.vocals)).toBe('');
    expect(applyPreset(mix, 'vocals', 'nope')).toBe(mix);
  });

  it('formats levels, balance and time, and notices changes', () => {
    expect([formatDb(0), formatDb(3), formatDb(-4.5), formatDb(-12)]).toEqual(['0 dB', '+3 dB', '−4.5 dB', '−12 dB']);
    expect([formatPan(0), formatPan(-0.25), formatPan(1)]).toEqual(['centre', '25% left', '100% right']);
    expect([formatTime(0), formatTime(75.9)]).toEqual(['0:00', '1:15']);
    const a = defaultMix(['vocals']);
    expect(sameMix(a, defaultMix(['vocals']))).toBe(true);
    expect(sameMix(a, setStem(a, 'vocals', { gain_db: 1 }))).toBe(false);
  });
});

// UI-22: the dialog does not redraw every strip, nor schedule every audio parameter, on each frame or edit.
describe('stem mixer drawing', () => {
  it('memoises the strips, and an edit to one stem keeps the other stem objects', async () => {
    const { StemStrip, CLOCK_MS } = await import('../src/studio/MixerDialog');
    expect((StemStrip as unknown as { $$typeof: symbol }).$$typeof).toBe(Symbol.for('react.memo'));
    const mix = defaultMix(['vocals', 'instrumental']);
    const next = setStem(mix, 'vocals', { gain_db: 3 });
    expect(next.stems.instrumental).toBe(mix.stems.instrumental);
    expect(next.stems.vocals).not.toBe(mix.stems.vocals);
    expect(CLOCK_MS).toBeGreaterThanOrEqual(250);
  });
});
