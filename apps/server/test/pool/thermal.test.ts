/**
 * Temperature hints in GPU placement (`thermal.pool`): among candidates of equal cost the pool avoids a card the
 * thermal governor is holding back and prefers a clearly cooler one; it never evicts or drains for temperature.
 */
import { describe, expect, it } from 'vitest';
import { slotHeat, thermallyBetter } from '../../src/pool/thermal.js';
import type { GpuThermal } from '../../src/pool/types.js';
import { Sim, machine, model } from './sim.js';

const table = (entries: Record<number, GpuThermal>) => (index: number): GpuThermal | undefined => entries[index];

describe('thermallyBetter', () => {
  it('prefers fewer capped cards, then a hottest card cooler by the margin', () => {
    const lookup = table({ 0: { tempC: 80, capped: true }, 1: { tempC: 60, capped: false }, 2: { tempC: 75, capped: false }, 3: { tempC: null, capped: false } });
    expect(thermallyBetter([1], [0], lookup)).toBe(true);
    expect(thermallyBetter([0], [1], lookup)).toBe(false);
    // 15 °C cooler beats the order; 5 °C does not.
    expect(thermallyBetter([1], [2], lookup, 8)).toBe(true);
    expect(thermallyBetter([2], [1], lookup, 8)).toBe(false);
    expect(thermallyBetter([1], [2], lookup, 20)).toBe(false);
    // Unknown temperatures never win and never lose by temperature.
    expect(thermallyBetter([3], [2], lookup)).toBe(false);
    expect(thermallyBetter([2], [3], lookup)).toBe(false);
    // A pair is judged by its hottest card.
    expect(thermallyBetter([1, 2], [0, 1], lookup)).toBe(true);
  });

  it('orders equally loaded replicas for a slot: not capped first, then cooler', () => {
    const lookup = table({ 0: { tempC: 50, capped: true }, 1: { tempC: 70, capped: false }, 2: { tempC: 55, capped: false } });
    const order = [[0], [1], [2]].sort((a, b) => slotHeat(a, lookup) - slotHeat(b, lookup));
    expect(order).toEqual([[2], [1], [0]]);
  });
});

/** Four free cards; `image` would go home to GPU 2 first, then 1, 3, 0. */
function freeMachine(): Sim {
  return new Sim({ models: machine({ llm: { minReplicas: 0 } }).filter((m) => m.id !== 'openjev'), hostRamMb: 200000 });
}

describe('placement with thermal hints', () => {
  it('without hints, the model goes home', () => {
    const s = freeMachine();
    s.submit('image');
    s.until(() => s.done('image').length === 1);
    expect(s.loads('image')[0]?.gpus).toEqual([2]);
  });

  it('avoids a home card the governor is holding back when another is free', () => {
    const s = freeMachine();
    s.state.coolerMarginC = 8;
    s.state.gpus[2]!.thermal = { tempC: 79, capped: true };
    for (const i of [0, 1, 3]) s.state.gpus[i]!.thermal = { tempC: 70, capped: false };
    s.submit('image');
    s.until(() => s.done('image').length === 1);
    expect(s.loads('image')[0]?.gpus).toEqual([1]);
    expect(s.violations).toEqual([]);
  });

  it('prefers a clearly cooler card, but small differences keep the usual order', () => {
    const cooler = freeMachine();
    cooler.state.coolerMarginC = 8;
    const temps: Record<number, number> = { 0: 72, 1: 70, 2: 74, 3: 52 };
    for (const [i, t] of Object.entries(temps)) cooler.state.gpus[Number(i)]!.thermal = { tempC: t, capped: false };
    cooler.submit('image');
    cooler.until(() => cooler.done('image').length === 1);
    expect(cooler.loads('image')[0]?.gpus).toEqual([3]);

    const close = freeMachine();
    close.state.coolerMarginC = 8;
    const near: Record<number, number> = { 0: 70, 1: 69, 2: 74, 3: 68 };
    for (const [i, t] of Object.entries(near)) close.state.gpus[Number(i)]!.thermal = { tempC: t, capped: false };
    close.submit('image');
    close.until(() => close.done('image').length === 1);
    expect(close.loads('image')[0]?.gpus).toEqual([2]);
  });

  it('never evicts for temperature: a free hot card beats evicting on a cool one', () => {
    const s = new Sim({ models: [model('a', { home: [0], eligible: [0, 1], vramMb: 30000 }), model('b', { home: [1], eligible: [1, 0], vramMb: 30000, minReplicas: 1 })], gpus: 2, hostRamMb: 200000 });
    s.run(10);
    expect(s.on(1)).toEqual(['b:ready']);
    s.state.coolerMarginC = 8;
    s.state.gpus[0]!.thermal = { tempC: 80, capped: true };
    s.state.gpus[1]!.thermal = { tempC: 40, capped: false };
    s.submit('a');
    s.until(() => s.done('a').length === 1);
    expect(s.loads('a')[0]).toMatchObject({ gpus: [0], evict: [] });
  });

  it('ignores hints when the margin is not set (thermal module off)', () => {
    const s = freeMachine();
    s.state.gpus[2]!.thermal = { tempC: 82, capped: true };
    s.submit('image');
    s.until(() => s.done('image').length === 1);
    expect(s.loads('image')[0]?.gpus).toEqual([2]);
  });
});
