/** UI-31: the onboarding test race and the Studio gallery's overlapping loads and polls. */
import { describe, expect, it } from 'vitest';
import { latestOnly, sameProbe, serial } from '../src/renderer/lib/sequence';

const deferred = () => {
  let resolve!: () => void;
  const promise = new Promise<void>((r) => (resolve = r));
  return { promise, resolve };
};

describe('overlapping requests', () => {
  it('a slow gallery reply for an old filter is dropped', async () => {
    const seq = latestOnly();
    const shown: string[] = [];
    const load = async (filter: string, wait: Promise<void>) => {
      const id = seq.start();
      await wait;
      if (seq.isLatest(id)) shown.push(filter);
    };
    const slow = deferred();
    const a = load('old', slow.promise);
    const b = load('new', Promise.resolve());
    await b;
    slow.resolve();
    await a;
    expect(shown).toEqual(['new']);
  });

  it('a wake-up during a poll runs it once more afterwards, never two at once', async () => {
    let inFlight = 0;
    let most = 0;
    let runs = 0;
    const gates = [deferred(), deferred()];
    const tick = serial(async () => {
      inFlight += 1;
      most = Math.max(most, inFlight);
      const gate = gates[runs++];
      if (gate) await gate.promise;
      inFlight -= 1;
    });
    void tick();
    void tick();
    void tick();
    expect(runs).toBe(1);
    gates[0]!.resolve();
    await new Promise((r) => setTimeout(r, 0));
    expect(runs).toBe(2);
    gates[1]!.resolve();
    await new Promise((r) => setTimeout(r, 0));
    expect([runs, most]).toEqual([2, 1]);
  });

  it('an onboarding test reply for an address that was changed meanwhile does not count', () => {
    const probe = { url: 'https://a.example', key: 'k1' };
    expect(sameProbe(probe, { url: 'https://a.example', key: 'k1' })).toBe(true);
    expect(sameProbe(probe, { url: 'https://b.example', key: 'k1' })).toBe(false);
    expect(sameProbe(probe, { url: 'https://a.example', key: 'k2' })).toBe(false);
  });
});
