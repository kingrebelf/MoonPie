/** UI-21: the queue's one-second clock does not redraw every job row. */
import { describe, expect, it } from 'vitest';
import { shareStructure } from '../../src/api/hooks';
import { JobRow } from '../../src/pages/queue/QueuePage';

describe('queue rows', () => {
  it('are memoised, and an unchanged job keeps its object across updates', () => {
    // A memo component: React skips it when its props are the same objects (the clock now lives in <Age>).
    expect((JobRow as unknown as { $$typeof: symbol }).$$typeof).toBe(Symbol.for('react.memo'));
    const a = { generated_at: 1, jobs: [{ id: 'j1', age_s: 3, progress: 0.1 }, { id: 'j2', age_s: 9, progress: 0 }] };
    const b = { generated_at: 2, jobs: [{ id: 'j1', age_s: 3, progress: 0.2 }, { id: 'j2', age_s: 9, progress: 0 }] };
    const shared = shareStructure(a, b);
    expect(shared.jobs[1]).toBe(a.jobs[1]);
    expect(shared.jobs[0]).not.toBe(a.jobs[0]);
  });
});
