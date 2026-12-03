import { describe, expect, it } from 'vitest';
import { ConfigSchema, type Settings } from '@moonpie/shared';
import type { SlotLease } from '../../src/llm/replicas.js';
import { FairQueue } from '../../src/queue/fair-queue.js';
import { QueueManager, type SlotSource } from '../../src/queue/manager.js';

const noAging = () => ({ interactive: 0, standard: 0, batch: 0 });
const ids = <T>(queue: FairQueue<T>, now: number): string[] => queue.ordered(now).map((entry) => entry.id);

describe('FairQueue ordering', () => {
  it('serves classes in order: interactive, standard, batch', () => {
    const queue = new FairQueue<null>(noAging);
    queue.push({ id: 'b1', keyId: 'k', cls: 'batch', payload: null }, 0);
    queue.push({ id: 's1', keyId: 'k', cls: 'standard', payload: null }, 1);
    queue.push({ id: 'i1', keyId: 'k', cls: 'interactive', payload: null }, 2);
    queue.push({ id: 's2', keyId: 'k', cls: 'standard', payload: null }, 3);
    expect(ids(queue, 10)).toEqual(['i1', 's1', 's2', 'b1']);
    expect(queue.position('s2', 10)).toBe(3);
    expect(queue.position('missing', 10)).toBe(0);
  });

  it('is fair across keys: a key with many requests cannot starve a key with one', () => {
    const queue = new FairQueue<null>(noAging);
    for (let i = 0; i < 6; i += 1) queue.push({ id: `a${i}`, keyId: 'A', cls: 'standard', payload: null }, i);
    queue.push({ id: 'b0', keyId: 'B', cls: 'standard', payload: null }, 10);
    queue.push({ id: 'c0', keyId: 'C', cls: 'standard', payload: null }, 11);
    const order = ids(queue, 20);
    // B and C arrived last but are served right after A's first request, not after all six.
    expect(order.slice(0, 3)).toEqual(['a0', 'b0', 'c0']);
    expect(order.slice(3)).toEqual(['a1', 'a2', 'a3', 'a4', 'a5']);
  });

  it('keeps alternating as service progresses (virtual time advances)', () => {
    const queue = new FairQueue<null>(noAging);
    for (let i = 0; i < 4; i += 1) queue.push({ id: `a${i}`, keyId: 'A', cls: 'standard', payload: null }, i);
    expect(queue.next(5)?.id).toBe('a0');
    expect(queue.next(5)?.id).toBe('a1');
    // B arrives after A has been served twice; it joins at the current virtual time, not at zero.
    queue.push({ id: 'b0', keyId: 'B', cls: 'standard', payload: null }, 6);
    queue.push({ id: 'b1', keyId: 'B', cls: 'standard', payload: null }, 6);
    const served: string[] = [];
    for (let entry = queue.next(7); entry; entry = queue.next(7)) served.push(entry.id);
    expect(served).toEqual(['b0', 'a2', 'b1', 'a3']);
  });

  it('honours weights: weight 2 gets two turns for each turn of weight 1', () => {
    const queue = new FairQueue<null>(noAging);
    for (let i = 0; i < 4; i += 1) queue.push({ id: `h${i}`, keyId: 'heavy', cls: 'standard', weight: 2, payload: null }, i);
    for (let i = 0; i < 4; i += 1) queue.push({ id: `l${i}`, keyId: 'light', cls: 'standard', weight: 1, payload: null }, 10 + i);
    expect(ids(queue, 20).slice(0, 6)).toEqual(['h0', 'h1', 'l0', 'h2', 'h3', 'l1']);
  });

  it('next() skips ineligible entries without dropping them', () => {
    const queue = new FairQueue<null>(noAging);
    queue.push({ id: 'a0', keyId: 'A', cls: 'standard', payload: null }, 0);
    queue.push({ id: 'b0', keyId: 'B', cls: 'standard', payload: null }, 1);
    expect(queue.next(2, (entry) => entry.keyId !== 'A')?.id).toBe('b0');
    expect(queue.size).toBe(1);
    expect(queue.next(2, () => false)).toBeUndefined();
    expect(queue.next(2)?.id).toBe('a0');
  });

  it('removes entries (cancellation) and rejects duplicate ids', () => {
    const queue = new FairQueue<null>(noAging);
    queue.push({ id: 'x', keyId: 'A', cls: 'standard', payload: null }, 0);
    queue.push({ id: 'y', keyId: 'A', cls: 'standard', payload: null }, 0);
    expect(() => queue.push({ id: 'x', keyId: 'A', cls: 'standard', payload: null }, 0)).toThrow();
    expect(queue.remove('x')?.id).toBe('x');
    expect(queue.remove('x')).toBeUndefined();
    expect(ids(queue, 1)).toEqual(['y']);
  });
});

describe('FairQueue aging', () => {
  const aging = () => ({ interactive: 0, standard: 60, batch: 300 });

  it('promotes a waiting batch entry to standard, then to interactive', () => {
    const queue = new FairQueue<null>(aging);
    queue.push({ id: 'old-batch', keyId: 'A', cls: 'batch', payload: null }, 0);
    queue.push({ id: 'std', keyId: 'B', cls: 'standard', payload: null }, 250_000);
    expect(ids(queue, 299_000)).toEqual(['std', 'old-batch']);
    const promoted = queue.ordered(301_000).find((entry) => entry.id === 'old-batch')!;
    expect(promoted.effective).toBe('standard');
    expect(promoted.cls).toBe('batch');
    // 60 s after joining standard it moves up again.
    expect(queue.ordered(361_000).find((entry) => entry.id === 'old-batch')!.effective).toBe('interactive');
    queue.push({ id: 'fresh-std', keyId: 'C', cls: 'standard', payload: null }, 361_000);
    // `std` reached interactive first (at 310 s); both aged entries now outrank fresh standard work.
    expect(ids(queue, 361_500)).toEqual(['std', 'old-batch', 'fresh-std']);
  });

  it('batch is never starved by a steady stream of standard work', () => {
    const queue = new FairQueue<null>(aging);
    queue.push({ id: 'batch', keyId: 'A', cls: 'batch', payload: null }, 0);
    const served: string[] = [];
    // One slot, one standard request arriving and being served per second, for ten minutes.
    for (let second = 1; second <= 600 && !served.includes('batch'); second += 1) {
      queue.push({ id: `s${second}`, keyId: 'B', cls: 'standard', payload: null }, second * 1000);
      served.push(queue.next(second * 1000)!.id);
    }
    expect(served).toContain('batch');
    expect(served.length).toBeLessThanOrEqual(362);
  });

  it('a promoted entry joins its new class as a new arrival, behind what was already waiting there', () => {
    const queue = new FairQueue<null>(aging);
    queue.push({ id: 'batch', keyId: 'A', cls: 'batch', payload: null }, 0);
    queue.push({ id: 's1', keyId: 'B', cls: 'standard', payload: null }, 299_000);
    queue.push({ id: 's2', keyId: 'C', cls: 'standard', payload: null }, 299_500);
    expect(ids(queue, 300_500)).toEqual(['s1', 's2', 'batch']);
  });
});

function fakeSlots(capacity: number): SlotSource & { busy: number } {
  const source = {
    busy: 0,
    tryAcquire(modelId: string): SlotLease | null {
      if (source.busy >= capacity) return null;
      source.busy += 1;
      let released = false;
      return {
        replicaId: 'r1', model: modelId, baseUrl: 'http://x', upstreamModel: modelId, authorization: null,
        release: () => {
          if (!released) source.busy -= 1;
          released = true;
        },
      };
    },
    freeSlots: () => capacity - source.busy,
    capacity: () => capacity,
  };
  return source;
}

describe('QueueManager', () => {
  const base: Settings = ConfigSchema.parse({}).settings;
  const request = (id: string, subject = 'key:a', cls: 'interactive' | 'standard' | 'batch' = 'standard', maxConcurrent = 0) => ({
    requestId: id, modelId: 'm', subject, cls, maxConcurrent, route: '/v1/chat/completions',
  });

  it('binds free slots at once (position 0) and queues the rest in order', async () => {
    const slots = fakeSlots(1);
    const queue = new QueueManager(slots, () => base);
    const first = queue.acquire(request('r1'));
    const second = queue.acquire(request('r2'));
    const positions: number[] = [];
    second.onPosition((position) => positions.push(position));
    const third = queue.acquire(request('r3', 'key:b', 'interactive'));
    expect([first.position, second.position, third.position]).toEqual([0, 1, 1]);
    const lease = await first.ready;
    lease.release();
    // The interactive request overtook the standard one.
    const thirdLease = await third.ready;
    expect(queue.demand('m')).toMatchObject({ waiting: 1, running: 1, top_class: 'standard' });
    thirdLease.release();
    (await second.ready).release();
    expect(positions).toEqual([2, 1]);
    expect(queue.demand('m')).toMatchObject({ waiting: 0, running: 0, top_class: null });
    queue.close();
  });

  it('cancelling a waiting request frees its place and rejects its promise', async () => {
    const slots = fakeSlots(1);
    const queue = new QueueManager(slots, () => base);
    const running = queue.acquire(request('r1'));
    const waiting = queue.acquire(request('r2'));
    const behind = queue.acquire(request('r3'));
    expect(behind.position).toBe(2);
    const moved: number[] = [];
    behind.onPosition((position) => moved.push(position));
    waiting.cancel('client went away');
    await expect(waiting.ready).rejects.toMatchObject({ code: 'cancelled' });
    expect(moved).toEqual([1]);
    (await running.ready).release();
    (await behind.ready).release();
    expect(slots.busy).toBe(0);
    queue.close();
  });

  it('holds a key to its max_concurrent while other keys proceed', async () => {
    const slots = fakeSlots(3);
    const queue = new QueueManager(slots, () => base);
    const a1 = queue.acquire(request('a1', 'key:a', 'standard', 1));
    const a2 = queue.acquire(request('a2', 'key:a', 'standard', 1));
    const b1 = queue.acquire(request('b1', 'key:b', 'standard', 1));
    expect(a1.position).toBe(0);
    expect(a2.position).toBe(1); // waits although two slots are free
    expect(b1.position).toBe(0);
    expect(slots.busy).toBe(2);
    expect(queue.running('key:a')).toBe(1);
    (await a1.ready).release();
    (await a2.ready).release();
    (await b1.ready).release();
    queue.close();
  });

  it('refuses when the queue is full and times out waiters', async () => {
    const tight: Settings = { ...base, queue: { ...base.queue, max_length: 1, max_wait_s: { interactive: 0.05, standard: 0.05, batch: 0.05 } } };
    const slots = fakeSlots(1);
    const queue = new QueueManager(slots, () => tight);
    const running = queue.acquire(request('r1'));
    const waiting = queue.acquire(request('r2'));
    expect(() => queue.acquire(request('r3'))).toThrow(expect.objectContaining({ status: 503, code: 'queue_full' }));
    await expect(waiting.ready).rejects.toMatchObject({ status: 503, code: 'queue_timeout' });
    (await running.ready).release();
    queue.close();
  });

  it('emits demand signals and fails a model on request', async () => {
    const slots = fakeSlots(0);
    const queue = new QueueManager(slots, () => base);
    const signals: number[] = [];
    queue.on('demand', (signal) => signals.push(signal.waiting));
    const ticket = queue.acquire(request('r1', 'key:a', 'batch'));
    expect(signals.at(-1)).toBe(1);
    expect(queue.demand('m')).toMatchObject({ waiting: 1, free_slots: 0, waiting_by_class: { batch: 1 }, top_class: 'batch' });
    queue.failModel('m', 'could not start');
    await expect(ticket.ready).rejects.toMatchObject({ status: 503, code: 'model_unavailable' });
    expect(signals.at(-1)).toBe(0);
    queue.close();
  });
});
