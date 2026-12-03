import { describe, expect, it } from 'vitest';
import { ConfigSchema, type Settings } from '@moonpie/shared';
import type { SlotLease } from '../../src/llm/replicas.js';
import { FairQueue } from '../../src/queue/fair-queue.js';
import { QueueManager, type SlotSource } from '../../src/queue/manager.js';

const noAging = () => ({ interactive: 0, standard: 0, batch: 0 });
const ids = <T>(queue: FairQueue<T>, now: number): string[] => queue.ordered(now).map((entry) => entry.id);

describe('FairQueue.reprioritise', () => {
  it('moves an entry to the very front, ahead of every class', () => {
    const queue = new FairQueue<null>(noAging);
    queue.push({ id: 'i1', keyId: 'A', cls: 'interactive', payload: null }, 0);
    queue.push({ id: 'i2', keyId: 'B', cls: 'interactive', payload: null }, 1);
    queue.push({ id: 's1', keyId: 'C', cls: 'standard', payload: null }, 2);
    queue.push({ id: 'b1', keyId: 'D', cls: 'batch', payload: null }, 3);
    const moved = queue.reprioritise('b1', { top: true }, 10);
    expect(moved).toMatchObject({ id: 'b1', cls: 'interactive', effective: 'interactive' });
    expect(ids(queue, 10)).toEqual(['b1', 'i1', 'i2', 's1']);
    // The most recent "move to top" wins.
    queue.reprioritise('s1', { top: true }, 11);
    expect(ids(queue, 11)).toEqual(['s1', 'b1', 'i1', 'i2']);
  });

  it('does not drag the rest of the key along: its other entries keep their places', () => {
    const queue = new FairQueue<null>(noAging);
    for (let i = 0; i < 3; i += 1) queue.push({ id: `a${i}`, keyId: 'A', cls: 'standard', payload: null }, i);
    queue.push({ id: 'b0', keyId: 'B', cls: 'standard', payload: null }, 5);
    expect(ids(queue, 6)).toEqual(['a0', 'b0', 'a1', 'a2']);
    queue.reprioritise('a2', { top: true }, 6);
    expect(ids(queue, 6)).toEqual(['a2', 'a0', 'b0', 'a1']);
  });

  it('moves to another class as a new arrival there, and demotes too', () => {
    const queue = new FairQueue<null>(noAging);
    queue.push({ id: 's1', keyId: 'A', cls: 'standard', payload: null }, 0);
    queue.push({ id: 's2', keyId: 'B', cls: 'standard', payload: null }, 1);
    queue.push({ id: 'b1', keyId: 'C', cls: 'batch', payload: null }, 2);
    queue.reprioritise('b1', { cls: 'standard' }, 5);
    // Joins standard in its key's fair turn: key C has no other entries there, so it ties on virtual time and goes
    // after the ones that joined the class before it.
    expect(ids(queue, 5)).toEqual(['s1', 's2', 'b1']);
    queue.reprioritise('s1', { cls: 'batch' }, 6);
    expect(ids(queue, 6)).toEqual(['s2', 'b1', 's1']);
    expect(queue.get('s1')).toMatchObject({ cls: 'batch', effective: 'batch' });
  });

  it('is a no-op for an unknown id or an unchanged class, and the queue still serves everything', () => {
    const queue = new FairQueue<null>(noAging);
    queue.push({ id: 'x', keyId: 'A', cls: 'standard', payload: null }, 0);
    queue.push({ id: 'y', keyId: 'B', cls: 'standard', payload: null }, 1);
    expect(queue.reprioritise('missing', { top: true }, 2)).toBeUndefined();
    const before = { ...queue.get('y') };
    queue.reprioritise('y', { cls: 'standard' }, 2);
    expect(queue.get('y')).toMatchObject({ start: before.start, finish: before.finish });
    queue.reprioritise('y', { top: true }, 3);
    const served: string[] = [];
    for (let entry = queue.next(4); entry; entry = queue.next(4)) served.push(entry.id);
    expect(served).toEqual(['y', 'x']);
    expect(queue.size).toBe(0);
  });

  it('keeps aging working after a demotion', () => {
    const aging = () => ({ interactive: 0, standard: 60, batch: 120 });
    const queue = new FairQueue<null>(aging);
    queue.push({ id: 'job', keyId: 'A', cls: 'standard', payload: null }, 0);
    queue.reprioritise('job', { cls: 'batch' }, 1000);
    expect(queue.ordered(1000)[0]?.effective).toBe('batch');
    // 120 s in batch, then 60 s in standard.
    expect(queue.ordered(1000 + 121_000)[0]?.effective).toBe('standard');
    expect(queue.ordered(1000 + 181_000)[0]?.effective).toBe('interactive');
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

describe('QueueManager.reprioritise', () => {
  const base: Settings = ConfigSchema.parse({}).settings;
  const request = (id: string, subject = 'key:a', cls: 'interactive' | 'standard' | 'batch' = 'standard', maxConcurrent = 0) => ({
    requestId: id, modelId: 'm', subject, cls, maxConcurrent, route: 'image:generate',
  });

  it('moves a waiting request to the front, tells it its new position, and it is served next', async () => {
    const slots = fakeSlots(1);
    const queue = new QueueManager(slots, () => base);
    const running = queue.acquire(request('r1'));
    queue.acquire(request('r2', 'key:b', 'interactive'));
    const last = queue.acquire(request('r3', 'key:c', 'batch'));
    expect(last.position).toBe(2);
    const positions: number[] = [];
    last.onPosition((position) => positions.push(position));
    expect(queue.reprioritise('r3', { top: true })).toBe(1);
    expect(positions).toEqual([1]);
    expect(queue.snapshot(['m'])[0]?.entries.map((e) => [e.request_id, e.class])).toEqual([
      ['r3', 'interactive'],
      ['r2', 'interactive'],
    ]);
    (await running.ready).release();
    const lease = await last.ready;
    expect(queue.demand('m')).toMatchObject({ waiting: 1, running: 1 });
    lease.release();
    queue.close();
  });

  it('answers null for a request that is not waiting (running, unknown)', async () => {
    const slots = fakeSlots(1);
    const queue = new QueueManager(slots, () => base);
    const running = queue.acquire(request('r1'));
    expect(queue.reprioritise('r1', { top: true })).toBeNull();
    expect(queue.reprioritise('nope', { cls: 'batch' })).toBeNull();
    (await running.ready).release();
    queue.close();
  });

  it('binds at once when moving it makes it eligible for a free slot', async () => {
    // A batch request held back by the thermal batch hold is moved up to interactive: it is no longer held.
    const slots = fakeSlots(1);
    const queue = new QueueManager(slots, () => base);
    queue.setHold((cls) => cls === 'batch');
    const held = queue.acquire(request('r1', 'key:a', 'batch'));
    expect(held.position).toBe(1);
    expect(queue.reprioritise('r1', { cls: 'interactive' })).toBe(0);
    (await held.ready).release();
    queue.setHold(null);
    queue.close();
  });

  it('only ever extends the wait deadline', async () => {
    const tight: Settings = { ...base, queue: { ...base.queue, max_wait_s: { interactive: 0.05, standard: 0.05, batch: 5 } } };
    const slots = fakeSlots(1);
    const queue = new QueueManager(slots, () => tight);
    const running = queue.acquire(request('r1'));
    const waiting = queue.acquire(request('r2'));
    queue.reprioritise('r2', { cls: 'batch' });
    await new Promise((resolve) => setTimeout(resolve, 120));
    // Still waiting: the batch class's 5 s applies now, not standard's 50 ms.
    expect(queue.demand('m').waiting).toBe(1);
    (await running.ready).release();
    (await waiting.ready).release();
    queue.close();
  });
});
