/** UI-35: a refetch or invalidation during an in-flight fetch does not join it; it runs exactly one more request. */
import { describe, expect, it } from 'vitest';
import { invalidateQueries, queryInternals } from '../../src/api/hooks';

function deferred<T>() {
  let resolve!: (v: T) => void;
  const promise = new Promise<T>((r) => { resolve = r; });
  return { promise, resolve };
}

describe('query de-duplication after a write', () => {
  it('runs one follow-up fetch when invalidated while a request is in flight', async () => {
    const e = queryInternals.entryFor('stale-test');
    const answers = [deferred<string>(), deferred<string>()];
    let calls = 0;
    e.fn = () => answers[calls++]!.promise;
    e.subscribers = 1;
    const first = queryInternals.runQuery(e);
    // A poll or a second mount joins the request in flight.
    expect(queryInternals.runQuery(e)).toBe(first);
    expect(calls).toBe(1);
    // A write happened: two invalidations ask for fresh data; they share one follow-up.
    invalidateQueries('stale-test');
    invalidateQueries('stale-test');
    expect(calls).toBe(1);
    answers[0]!.resolve('old');
    await first;
    await Promise.resolve();
    expect(calls).toBe(2);
    answers[1]!.resolve('new');
    await e.stale;
    await new Promise((r) => setTimeout(r, 0));
    expect(e.store.get().data).toBe('new');
    expect(calls).toBe(2);
    e.subscribers = 0;
  });

  it('does not add a fetch when nothing is in flight', async () => {
    const e = queryInternals.entryFor('stale-test-2');
    let calls = 0;
    e.fn = async () => ++calls;
    e.subscribers = 1;
    await queryInternals.runQuery(e, true);
    expect(calls).toBe(1);
    expect(e.stale).toBeNull();
    e.subscribers = 0;
  });
});
