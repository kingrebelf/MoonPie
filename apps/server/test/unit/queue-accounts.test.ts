import { describe, expect, it } from 'vitest';
import { ConfigSchema, type Settings } from '@moonpie/shared';
import type { SlotLease } from '../../src/llm/replicas.js';
import { FairQueue } from '../../src/queue/fair-queue.js';
import { QueueManager, type SlotSource } from '../../src/queue/manager.js';

const noAging = () => ({ interactive: 0, standard: 0, batch: 0 });
const ids = <T>(queue: FairQueue<T>, now: number): string[] => queue.ordered(now).map((entry) => entry.id);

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

describe('FairQueue: account rank', () => {
  it('serves a lower rank first inside a class, after the class', () => {
    const queue = new FairQueue<null>(noAging);
    queue.push({ id: 'user-i1', keyId: 'user:u', cls: 'interactive', rank: 5, payload: null }, 0);
    queue.push({ id: 'user-i2', keyId: 'user:u', cls: 'interactive', rank: 5, payload: null }, 1);
    queue.push({ id: 'owner-s', keyId: 'user:o', cls: 'standard', rank: 0, payload: null }, 2);
    queue.push({ id: 'owner-i', keyId: 'user:o', cls: 'interactive', rank: 0, payload: null }, 3);
    queue.push({ id: 'vip-i', keyId: 'user:v', cls: 'interactive', rank: 2, payload: null }, 4);
    expect(ids(queue, 10)).toEqual(['owner-i', 'vip-i', 'user-i1', 'user-i2', 'owner-s']);
  });

  it('a flood from a lower-ranked user never pushes the owner back', () => {
    const queue = new FairQueue<null>(noAging);
    for (let i = 0; i < 50; i += 1) queue.push({ id: `u${i}`, keyId: 'key:bulk', cls: 'interactive', rank: 5, payload: null }, i);
    queue.push({ id: 'owner', keyId: 'user:o', cls: 'interactive', rank: 0, payload: null }, 100);
    expect(queue.next(101)?.id).toBe('owner');
  });

  it('keeps fairness between accounts of the same rank', () => {
    const queue = new FairQueue<null>(noAging);
    for (let i = 0; i < 3; i += 1) queue.push({ id: `a${i}`, keyId: 'user:a', cls: 'standard', rank: 5, payload: null }, i);
    queue.push({ id: 'b0', keyId: 'user:b', cls: 'standard', rank: 5, payload: null }, 5);
    expect(ids(queue, 6)).toEqual(['a0', 'b0', 'a1', 'a2']);
  });

  it("aged work keeps its rank: promoted into interactive it still waits behind the owner's", () => {
    const queue = new FairQueue<null>(() => ({ interactive: 0, standard: 10, batch: 10 }));
    queue.push({ id: 'user-batch', keyId: 'user:u', cls: 'batch', rank: 5, payload: null }, 0);
    queue.push({ id: 'owner-i', keyId: 'user:o', cls: 'interactive', rank: 0, payload: null }, 25_000);
    // 30 s later the batch entry has aged twice, into interactive.
    const ordered = queue.ordered(30_000);
    expect(ordered.map((entry) => [entry.id, entry.effective])).toEqual([
      ['owner-i', 'interactive'],
      ['user-batch', 'interactive'],
    ]);
  });

  it('"move to the front" goes ahead of every rank too', () => {
    const queue = new FairQueue<null>(noAging);
    queue.push({ id: 'owner', keyId: 'user:o', cls: 'interactive', rank: 0, payload: null }, 0);
    queue.push({ id: 'user', keyId: 'user:u', cls: 'batch', rank: 9, payload: null }, 1);
    queue.reprioritise('user', { top: true }, 2);
    expect(ids(queue, 3)).toEqual(['user', 'owner']);
  });
});

describe('QueueManager: accounts', () => {
  const base: Settings = ConfigSchema.parse({}).settings;
  const request = (id: string, subject: string, cls: 'interactive' | 'standard' | 'batch' = 'interactive') => ({ requestId: id, modelId: 'm', subject, cls, maxConcurrent: 0, route: 'chat' });
  const accounts: Record<string, { id: string; rank: number; maxConcurrent: number }> = {
    'user:owner': { id: 'owner', rank: 0, maxConcurrent: 0 },
    'user:guest': { id: 'guest', rank: 5, maxConcurrent: 1 },
    // A key the guest made counts against the guest's account.
    'key:guestkey': { id: 'guest', rank: 5, maxConcurrent: 1 },
  };

  it("serves the owner's waiting request before a lower-ranked user's, and reports who waits", async () => {
    const queue = new QueueManager(fakeSlots(1), () => base);
    queue.accounts = (subject) => accounts[subject] ?? null;
    const running = queue.acquire(request('first', 'key:nobody'));
    const guest = queue.acquire(request('guest1', 'user:guest'));
    const owner = queue.acquire(request('owner1', 'user:owner'));
    expect(guest.position).toBe(1);
    expect(owner.position).toBe(1);
    const snapshot = queue.snapshot(['m'])[0];
    expect(snapshot?.entries.map((entry) => [entry.request_id, entry.account_id, entry.rank])).toEqual([
      ['owner1', 'owner', 0],
      ['guest1', 'guest', 5],
    ]);
    expect(queue.demand('m')).toMatchObject({ top_class: 'interactive', top_rank: 0 });
    (await running.ready).release();
    const lease = await owner.ready;
    expect(queue.demand('m').top_rank).toBe(0.25);
    lease.release();
    (await guest.ready).release();
    queue.close();
  });

  it("holds an account's sessions and keys to its max_concurrent together", async () => {
    const queue = new QueueManager(fakeSlots(4), () => base);
    queue.accounts = (subject) => accounts[subject] ?? null;
    const viaSession = queue.acquire(request('s1', 'user:guest'));
    const viaKey = queue.acquire(request('k1', 'key:guestkey'));
    const other = queue.acquire(request('o1', 'user:owner'));
    const first = await viaSession.ready;
    await other.ready;
    expect(viaKey.position).toBe(1);
    expect(queue.runningOfAccount('guest')).toBe(1);
    expect(queue.runningByAccount().get('guest')).toBe(1);
    first.release();
    const second = await viaKey.ready;
    expect(queue.runningOfAccount('guest')).toBe(1);
    second.release();
    expect(queue.runningOfAccount('guest')).toBe(0);
    queue.close();
  });

  it('without accounts it behaves as before', async () => {
    const queue = new QueueManager(fakeSlots(1), () => base);
    const a = queue.acquire(request('a', 'key:a', 'standard'));
    const b = queue.acquire(request('b', 'key:b', 'standard'));
    expect(queue.demand('m')).toMatchObject({ waiting: 1, top_class: 'standard', top_rank: 1 });
    (await a.ready).release();
    (await b.ready).release();
    queue.close();
  });
});
