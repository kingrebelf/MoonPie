import { describe, expect, it } from 'vitest';
import { RateMeter } from '../src/shared/rate';

describe('combined token rate', () => {
  it('sums the smoothed rates of agents generating at once, and hides with fewer than two', () => {
    const m = new RateMeter(2500, 2000);
    // a: 40 tok/s, b: 20 tok/s for 2.5 s.
    for (let t = 0; t < 2500; t += 25) m.add('a', 1, 10_000 + t);
    for (let t = 0; t < 2500; t += 50) m.add('b', 1, 10_000 + t);
    const s = m.snapshot(12_500);
    expect(s.generating).toBe(2);
    expect(Math.abs(s.combined - 60)).toBeLessThan(1.5);
    expect(s.agents.map((x) => x.id)).toEqual(['a', 'b']);
    expect(RateMeter.visible(s)).toBe(true);
    // b stops: after activeMs it no longer counts as generating, and the readout hides.
    for (let t = 2500; t < 5000; t += 25) m.add('a', 1, 10_000 + t);
    const later = m.snapshot(15_000);
    expect(later.generating).toBe(1);
    expect(RateMeter.visible(later)).toBe(false);
    expect(later.agents.find((x) => x.id === 'b')?.rate).toBe(0);
  });

  it('agents joining raise the count; idle returns to zero; totals survive the window', () => {
    const m = new RateMeter(2500, 2000);
    for (const id of ['a', 'b', 'c', 'd']) for (let t = 0; t < 1000; t += 100) m.add(id, 2, 1000 + t);
    expect(m.snapshot(2000).generating).toBe(4);
    const idle = m.snapshot(20_000);
    expect(idle.generating).toBe(0);
    expect(idle.combined).toBe(0);
    expect(idle.total).toBe(80);
  });

  it('reconciles with the real completion count of each response, never counting twice', () => {
    const m = new RateMeter();
    for (let i = 0; i < 30; i++) m.add('a', 1, 1000 + i * 10);
    m.reconcile('a', 45, 1300); // speculative chunks carried 15 more tokens than deltas
    expect(m.snapshot(1300).total).toBe(45);
    for (let i = 0; i < 20; i++) m.add('a', 1, 1400 + i * 10);
    m.reconcile('a', 20, 1600); // nothing missed
    expect(m.snapshot(1600).total).toBe(65);
  });
});
