import { describe, expect, it } from 'vitest';
import {
  RingBuffer, arcPath, bisectLeft, clamp, downsampleMinMax, extent, lerp, linePath, lttb, mean, monotonePath,
  monotoneTangents, movingAverage, nearestIndex, niceMax, niceStep, niceTicks, percentile, polar,
  proportionalWidths, scaleLinear, stack, timeTicks,
} from '../src/charts/math';

describe('basics', () => {
  it('clamp and lerp', () => {
    expect(clamp(5, 0, 3)).toBe(3);
    expect(clamp(-1, 0, 3)).toBe(0);
    expect(clamp(2, 0, 3)).toBe(2);
    expect(lerp(10, 20, 0.25)).toBe(12.5);
  });
  it('extent ignores non-finite values', () => {
    expect(extent([3, NaN, -2, Infinity, 9])).toEqual([-2, 9]);
    expect(extent([])).toEqual([0, 0]);
    expect(extent(new Float64Array([4, 1]))).toEqual([1, 4]);
  });
  it('mean and percentile', () => {
    expect(mean([1, 2, 3, NaN])).toBe(2);
    expect(percentile([1, 2, 3, 4, 5], 50)).toBe(3);
    expect(percentile([10, 20], 25)).toBe(12.5);
    expect(percentile([5, 1, 3], 100)).toBe(5);
    expect(Number.isNaN(percentile([], 50))).toBe(true);
  });
  it('moving average', () => {
    expect(movingAverage([2, 4, 6, 8], 2)).toEqual([2, 3, 5, 7]);
    expect(movingAverage([1, 2, 3], 1)).toEqual([1, 2, 3]);
  });
});

describe('scaleLinear', () => {
  it('maps and inverts', () => {
    const s = scaleLinear([0, 100], [10, 210]);
    expect(s(0)).toBe(10);
    expect(s(50)).toBe(110);
    expect(s.invert(110)).toBe(50);
  });
  it('supports flipped ranges and zero-width domains', () => {
    const y = scaleLinear([0, 10], [100, 0]);
    expect(y(2.5)).toBe(75);
    const z = scaleLinear([5, 5], [0, 100]);
    expect(z(5)).toBe(0);
    expect(z.invert(40)).toBe(5);
  });
});

describe('ticks', () => {
  it('niceStep picks 1/2/2.5/5 multiples', () => {
    expect(niceStep(100, 5)).toBe(20);
    expect(niceStep(7, 5)).toBe(2);
    expect(niceStep(1, 4)).toBe(0.25);
    expect(niceStep(0, 5)).toBe(1);
  });
  it('niceTicks covers the range with round values', () => {
    expect(niceTicks(0, 100, 5)).toEqual([0, 20, 40, 60, 80, 100]);
    expect(niceTicks(0, 1, 4)).toEqual([0, 0.25, 0.5, 0.75, 1]);
    expect(niceTicks(3, 3)).toEqual([3]);
    const t = niceTicks(-0.3, 0.3, 3);
    expect(t).toContain(0);
    expect(t.every((v) => v >= -0.3 && v <= 0.3)).toBe(true);
  });
  it('niceMax rounds up', () => {
    expect(niceMax(87)).toBe(100);
    expect(niceMax(100)).toBe(100);
    expect(niceMax(0)).toBe(1);
    expect(niceMax(1234)).toBeGreaterThanOrEqual(1234);
  });
  it('timeTicks lands on round boundaries', () => {
    const from = Date.UTC(2026, 0, 1, 12, 0, 7);
    const { ticks, step } = timeTicks(from, from + 120_000, 6);
    expect(step).toBe(30_000);
    expect(ticks.length).toBeGreaterThanOrEqual(3);
    for (const t of ticks) {
      expect(t % step).toBe(0);
      expect(t).toBeGreaterThanOrEqual(from);
      expect(t).toBeLessThanOrEqual(from + 120_000);
    }
  });
  it('timeTicks honours the timezone offset for day steps', () => {
    const from = Date.UTC(2026, 0, 1, 0, 0, 0);
    const { ticks, step } = timeTicks(from, from + 7 * 86_400_000, 7, 300); // UTC-5
    expect(step).toBe(86_400_000);
    expect(new Date(ticks[0] as number).getUTCHours()).toBe(5);
  });
  it('timeTicks handles an empty span', () => {
    expect(timeTicks(5, 5).ticks).toEqual([]);
  });
});

describe('search', () => {
  const xs = [10, 20, 30, 40];
  it('bisectLeft', () => {
    expect(bisectLeft(xs, 5)).toBe(0);
    expect(bisectLeft(xs, 20)).toBe(1);
    expect(bisectLeft(xs, 25)).toBe(2);
    expect(bisectLeft(xs, 99)).toBe(4);
  });
  it('nearestIndex', () => {
    expect(nearestIndex(xs, 24)).toBe(1);
    expect(nearestIndex(xs, 26)).toBe(2);
    expect(nearestIndex(xs, -5)).toBe(0);
    expect(nearestIndex(xs, 500)).toBe(3);
    expect(nearestIndex([], 1)).toBe(-1);
    expect(nearestIndex(xs, 39, 2)).toBe(1);
  });
});

describe('downsampling', () => {
  const ys = Array.from({ length: 1000 }, (_, i) => Math.sin(i / 20) * 10 + (i === 500 ? 100 : 0));
  it('min/max keeps spikes and endpoints, in order', () => {
    const idx = downsampleMinMax(ys, 50);
    expect(idx.length).toBeLessThanOrEqual(102);
    expect(idx[0]).toBe(0);
    expect(idx[idx.length - 1]).toBe(999);
    expect(idx).toContain(500);
    for (let i = 1; i < idx.length; i++) expect(idx[i] as number).toBeGreaterThan(idx[i - 1] as number);
  });
  it('min/max returns everything for short input and respects the window', () => {
    expect(downsampleMinMax([1, 2, 3], 10)).toEqual([0, 1, 2]);
    expect(downsampleMinMax(ys, 0, 10, 13)).toEqual([10, 11, 12]);
    expect(downsampleMinMax([], 10)).toEqual([]);
  });
  it('lttb keeps endpoints and the requested count', () => {
    const xs = ys.map((_, i) => i);
    const idx = lttb(xs, ys, 60);
    expect(idx.length).toBe(60);
    expect(idx[0]).toBe(0);
    expect(idx[59]).toBe(999);
    expect(idx).toContain(500);
    expect(lttb([0, 1], [5, 6], 10)).toEqual([0, 1]);
  });
});

describe('stack', () => {
  it('accumulates and treats bad values as zero', () => {
    const s = stack([[1, 2, NaN], [3, -4, 5]]);
    expect(s[0]).toEqual({ y0: [0, 0, 0], y1: [1, 2, 0] });
    expect(s[1]).toEqual({ y0: [1, 2, 0], y1: [4, 2, 5] });
  });
});

describe('paths', () => {
  it('linePath', () => {
    expect(linePath([[0, 0], [10, 5.555]])).toBe('M0 0L10 5.56');
    expect(linePath([])).toBe('');
  });
  it('monotone tangents are zero at extrema and never overshoot', () => {
    const m = monotoneTangents([0, 1, 2, 3], [0, 10, 0, 0]);
    expect(m[1]).toBe(0);
    expect(m[2]).toBe(0);
    expect(m[3]).toBe(0);
  });
  it('monotonePath emits one cubic per segment', () => {
    const d = monotonePath([[0, 0], [10, 10], [20, 5]]);
    expect(d.startsWith('M0 0C')).toBe(true);
    expect(d.match(/C/g)?.length).toBe(2);
    expect(d.endsWith('20 5')).toBe(true);
    expect(monotonePath([[3, 4]])).toBe('M3 4');
    expect(monotonePath([])).toBe('');
  });
  it('polar puts 0 degrees at 12 o\'clock, clockwise', () => {
    const [x, y] = polar(50, 50, 10, 0);
    expect(x).toBeCloseTo(50);
    expect(y).toBeCloseTo(40);
    const [x2, y2] = polar(50, 50, 10, 90);
    expect(x2).toBeCloseTo(60);
    expect(y2).toBeCloseTo(50);
  });
  it('arcPath sets the large-arc flag past 180 degrees', () => {
    expect(arcPath(50, 50, 40, -135, 135)).toMatch(/A40 40 0 1 1 /);
    expect(arcPath(50, 50, 40, 0, 90)).toMatch(/A40 40 0 0 1 /);
  });
});

describe('RingBuffer', () => {
  it('keeps the newest values, oldest first', () => {
    const r = new RingBuffer(3);
    expect(r.length).toBe(0);
    expect(r.last()).toBeUndefined();
    [1, 2, 3, 4, 5].forEach((v) => r.push(v));
    expect(r.length).toBe(3);
    expect(r.toArray()).toEqual([3, 4, 5]);
    expect(r.at(0)).toBe(3);
    expect(r.last()).toBe(5);
    expect(r.at(3)).toBeUndefined();
    r.clear();
    expect(r.toArray()).toEqual([]);
  });
  it('rejects a zero capacity', () => {
    expect(() => new RingBuffer(0)).toThrow(RangeError);
  });
});

describe('proportionalWidths', () => {
  it('splits proportionally', () => {
    expect(proportionalWidths([1, 3], 100)).toEqual([25, 75]);
    expect(proportionalWidths([0, 0], 100)).toEqual([0, 0]);
  });
  it('guarantees a minimum for small segments and still sums to the total', () => {
    const w = proportionalWidths([1, 999], 200, 8);
    expect(w[0]).toBe(8);
    expect((w[0] as number) + (w[1] as number)).toBeCloseTo(200);
  });
});
