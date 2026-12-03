/**
 * UI-12: a progress event of an active job must not draw the finished tiles of the gallery again. The finished list
 * keeps its identity (`useStableList`), and the memoised tiles compare their props without the index.
 */
import { describe, expect, it } from 'vitest';
import { shareStructure } from '../../src/api';
import { stableList } from '../../src/pages/studio/stableList';
import { sameTile } from '../../src/pages/studio/Gallery';

const job = (id: string, extra: Record<string, unknown> = {}) => ({ id, state: 'succeeded', progress: 1, params: { prompt: id }, ...extra });

describe('stableList', () => {
  it('answers the previous array while the items are the same objects', () => {
    const a = job('a');
    const b = job('b');
    const prev = [a, b];
    expect(stableList(prev, [a, b])).toBe(prev);
    expect(stableList(null, prev)).toBe(prev);
  });

  it('answers the new array when an item, the order or the length changed', () => {
    const a = job('a');
    const b = job('b');
    const prev = [a, b];
    const next1 = [a, { ...b }];
    expect(stableList(prev, next1)).toBe(next1);
    const next2 = [b, a];
    expect(stableList(prev, next2)).toBe(next2);
    const next3 = [a];
    expect(stableList(prev, next3)).toBe(next3);
  });

  it('a progress patch of an active job leaves the finished list as it was', () => {
    const done = [job('a'), job('b')];
    const active = job('c', { state: 'running', progress: 0.2 });
    let live: Record<string, ReturnType<typeof job>> = { a: done[0]!, b: done[1]!, c: active };
    const finishedOf = () => Object.values(live).filter((j) => j.state === 'succeeded');
    const first = stableList(null, finishedOf());
    // What useStudioJobs does for a progress event.
    live = { ...live, c: { ...active, progress: 0.6 } };
    expect(stableList(first, finishedOf())).toBe(first);
  });

  it('a poll that answers equal jobs keeps their objects (structural sharing in useStudioJobs)', () => {
    const mine = job('a');
    const polled = JSON.parse(JSON.stringify(mine)) as typeof mine;
    expect(shareStructure(mine, polled)).toBe(mine);
  });
});

describe('memoised gallery tiles', () => {
  const a = {};
  type Props = { job: ReturnType<typeof job>; i: number; fresh: boolean; a: object };
  const same = (p: Props, n: Props) => sameTile<Props>(p, n);
  it('skip a render when only the index moved', () => {
    const j = job('a');
    expect(same({ job: j, i: 0, fresh: false, a }, { job: j, i: 5, fresh: false, a })).toBe(true);
  });

  it('draw again when the job, the actions or another prop changed', () => {
    const j = job('a');
    expect(same({ job: j, i: 0, fresh: false, a }, { job: { ...j }, i: 0, fresh: false, a })).toBe(false);
    expect(same({ job: j, i: 0, fresh: false, a }, { job: j, i: 0, fresh: false, a: {} })).toBe(false);
    expect(same({ job: j, i: 0, fresh: false, a }, { job: j, i: 0, fresh: true, a })).toBe(false);
  });
});
