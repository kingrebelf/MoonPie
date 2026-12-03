import { afterAll, afterEach, beforeAll, describe, expect, it } from 'vitest';
import { openStream, sleep, startTestServer, waitFor, type TestServer } from '../helpers.js';

/** A request that holds a slot for about `ms`. */
const slow = (user: string, ms = 600, extra: Record<string, unknown> = {}) => ({
  messages: [{ role: 'user', content: 'hi' }], max_tokens: 10, fake_delay_ms: ms / 10, user, ...extra,
});
const quick = (user: string, extra: Record<string, unknown> = {}) => ({ messages: [{ role: 'user', content: 'hi' }], max_tokens: 1, fake_delay_ms: 1, user, ...extra });

let server: TestServer;
let interactive: string;
let standard: string;
let batch: string;

beforeAll(async () => {
  server = await startTestServer({ fake: { slots: 2, delayMs: 5 } });
  interactive = server.createKey({ name: 'interactive', priority: 'interactive' }).key;
  standard = server.createKey({ name: 'standard', priority: 'standard' }).key;
  batch = server.createKey({ name: 'batch', priority: 'batch' }).key;
});
afterAll(() => server.close());
afterEach(async () => {
  // Every test must leave the queue and the slots empty.
  await waitFor(() => server.fake.state.active === 0 && server.app.ctx.queue.demand('test-model').waiting === 0 && server.app.ctx.replicas.freeSlots('test-model') === 2, 8000, 'idle');
});

const post = (key: string, body: unknown, headers: Record<string, string> = {}) => server.call('/v1/chat/completions', { key, body, headers });
const waiting = (): number => server.app.ctx.queue.demand('test-model').waiting;
const startedUsers = (from: number): (string | null)[] => server.fake.state.startOrder.slice(from);

describe('slots and queueing', () => {
  it('never sends the model more requests than it has slots; the rest wait in Moon-Pie', async () => {
    server.fake.state.maxActive = 0;
    const responses = await Promise.all(Array.from({ length: 7 }, (_, i) => post(standard, slow(`s${i}`, 120))));
    expect(responses.map((response) => response.status)).toEqual(Array(7).fill(200));
    expect(server.fake.state.maxActive).toBe(2);
    expect(server.fake.state.waiting).toHaveLength(0); // llama-server never had to defer anything itself
    const positions = responses.map((response) => Number(response.headers['x-moonpie-queue-position']));
    expect(positions.filter((position) => position === 0)).toHaveLength(2);
    expect(Math.max(...positions)).toBe(5);
    const rows = server.app.ctx.db.all<{ queue_wait_ms: number }>('SELECT queue_wait_ms FROM requests ORDER BY time DESC LIMIT 7');
    expect(rows.filter((row) => row.queue_wait_ms > 50).length).toBeGreaterThanOrEqual(4);
  });

  it('reports the queue position in a header and as SSE comments while a stream waits', async () => {
    const blockers = [post(standard, slow('b1', 500)), post(standard, slow('b2', 700))];
    await waitFor(() => server.fake.state.active === 2);
    const second = openStream(server.port, '/v1/chat/completions', { key: standard, body: quick('q1', { stream: true }) });
    await waitFor(() => waiting() === 1);
    const third = openStream(server.port, '/v1/chat/completions', { key: standard, body: quick('q2', { stream: true }) });
    const [secondHead, thirdHead] = await Promise.all([second.headers, third.headers]);
    // The response starts at once, before a slot is free, so the client sees where it stands.
    expect(secondHead.status).toBe(200);
    expect(secondHead.headers['x-moonpie-queue-position']).toBe('1');
    expect(thirdHead.headers['x-moonpie-queue-position']).toBe('2');
    expect(secondHead.headers['content-type']).toBe('text/event-stream; charset=utf-8');
    await waitFor(() => third.text().includes(': queue 2\n\n'));
    expect(second.text()).toBe(': queue 1\n\n');
    const [secondBody, thirdBody] = await Promise.all([second.done, third.done]);
    expect(secondBody.startsWith(': queue 1\n\ndata: {"choices"')).toBe(true);
    expect(thirdBody.startsWith(': queue 2\n\n: queue 1\n\ndata: {"choices"')).toBe(true);
    expect(thirdBody.endsWith('data: [DONE]\n\n')).toBe(true);
    // Comments are legal SSE: a parser that ignores them sees a normal stream.
    const data = thirdBody.split('\n\n').filter((event) => event.startsWith('data: '));
    expect(JSON.parse(data[1]!.slice(6)).choices[0].delta.content).toBe('tok0');
    await Promise.all(blockers);
  });

  it('gives a waiting non-streaming request the header only (its body stays plain JSON)', async () => {
    const blockers = [post(standard, slow('b1', 300)), post(standard, slow('b2', 300))];
    await waitFor(() => server.fake.state.active === 2);
    const queued = await post(standard, quick('q'));
    expect(queued.headers['x-moonpie-queue-position']).toBe('1');
    expect(queued.headers['content-type']).toContain('application/json');
    expect(queued.text).not.toContain(': queue');
    expect(queued.json.choices[0].message.content).toBe('tok0');
    await Promise.all(blockers);
  });

  it('sends heartbeat comments to a waiting stream', async () => {
    await server.app.ctx.config.patch({ settings: { queue: { heartbeat_s: 1 } } });
    const blockers = [post(standard, slow('b1', 1500)), post(standard, slow('b2', 1500))];
    await waitFor(() => server.fake.state.active === 2);
    const stream = openStream(server.port, '/v1/chat/completions', { key: standard, body: quick('hb', { stream: true }) });
    const body = await stream.done;
    expect(body.match(/: queue 1\n\n/g)!.length).toBeGreaterThanOrEqual(2);
    await Promise.all(blockers);
    await server.app.ctx.config.patch({ settings: { queue: { heartbeat_s: 10 } } });
  });
});

describe('priority and fairness', () => {
  it('serves waiting requests by class: interactive, then standard, then batch', async () => {
    const blockers = [post(standard, slow('block1', 400)), post(standard, slow('block2', 400))];
    await waitFor(() => server.fake.state.active === 2);
    const from = server.fake.state.startOrder.length;
    const queued = [post(batch, quick('batch-1'))];
    await waitFor(() => waiting() === 1);
    queued.push(post(batch, quick('batch-2')));
    await waitFor(() => waiting() === 2);
    queued.push(post(standard, quick('standard-1')));
    await waitFor(() => waiting() === 3);
    queued.push(post(interactive, quick('interactive-1')));
    await waitFor(() => waiting() === 4);
    // A key may lower its own class per request; it may not raise it.
    queued.push(post(interactive, quick('interactive-as-batch'), { 'x-moonpie-priority': 'batch' }));
    queued.push(post(batch, quick('batch-wanting-interactive'), { 'x-moonpie-priority': 'interactive' }));
    await waitFor(() => waiting() === 6);
    const snapshot = server.app.ctx.queue.snapshot(['test-model'])[0]!;
    expect(snapshot.entries.map((entry) => entry.class)).toEqual(['interactive', 'standard', 'batch', 'batch', 'batch', 'batch']);
    expect(snapshot.waiting_by_class).toEqual({ interactive: 1, standard: 1, batch: 4 });
    await Promise.all([...blockers, ...queued]);
    const order = startedUsers(from);
    expect(order.slice(0, 2)).toEqual(['interactive-1', 'standard-1']);
    expect(order.slice(2).sort()).toEqual(['batch-1', 'batch-2', 'batch-wanting-interactive', 'interactive-as-batch']);
    expect(order.indexOf('batch-1')).toBeLessThan(order.indexOf('batch-2')); // one key keeps its own order
  });

  it('is fair across keys in a class: a flood from one key does not starve another', async () => {
    const other = server.createKey({ name: 'other standard', priority: 'standard' }).key;
    const blockers = [post(interactive, slow('block1', 400)), post(interactive, slow('block2', 400))];
    await waitFor(() => server.fake.state.active === 2);
    const from = server.fake.state.startOrder.length;
    const queued: Promise<unknown>[] = [];
    for (let i = 0; i < 5; i += 1) {
      queued.push(post(standard, quick(`flood-${i}`)));
      await waitFor(() => waiting() === i + 1);
    }
    queued.push(post(other, quick('lone')));
    await waitFor(() => waiting() === 6);
    expect(server.app.ctx.queue.snapshot(['test-model'])[0]!.entries.findIndex((entry) => entry.key_id !== `key:${server.app.ctx.keys.list().find((key) => key.name === 'standard')!.id}`)).toBe(1);
    await Promise.all([...blockers, ...queued]);
    const order = startedUsers(from);
    // The lone request arrived last but runs second, not sixth.
    expect(order.indexOf('lone')).toBeLessThanOrEqual(1);
    expect(order.filter((user) => user?.startsWith('flood'))).toEqual(['flood-0', 'flood-1', 'flood-2', 'flood-3', 'flood-4']);
  });

  it('holds a key to its max_concurrent while free slots serve other keys', async () => {
    const limited = server.createKey({ name: 'one at a time', max_concurrent: 1 });
    server.fake.state.maxActive = 0;
    const from = server.fake.state.startOrder.length;
    const mine = [post(limited.key, slow('mine-1', 300)), post(limited.key, slow('mine-2', 300)), post(limited.key, slow('mine-3', 300))];
    await waitFor(() => waiting() === 2);
    expect(server.fake.state.active).toBe(1); // a slot is free, but this key may not use it
    expect(server.app.ctx.queue.running(`key:${limited.api_key.id}`)).toBe(1);
    const theirs = await post(standard, quick('theirs'));
    expect(theirs.headers['x-moonpie-queue-position']).toBe('0'); // the other key goes straight in
    const done = await Promise.all(mine);
    expect(done.map((response) => response.status)).toEqual([200, 200, 200]);
    expect(done.map((response) => response.headers['x-moonpie-queue-position'])).toEqual(['0', '1', '2']);
    expect(startedUsers(from)).toEqual(['mine-1', 'theirs', 'mine-2', 'mine-3']);
    expect(server.fake.state.maxActive).toBe(2);
  });
});

describe('cancellation', () => {
  it('a client that disconnects mid-stream stops the generation and frees the slot', async () => {
    const aborted = server.fake.state.aborted;
    const stream = openStream(server.port, '/v1/chat/completions', { key: standard, body: slow('leaver', 5000, { stream: true, max_tokens: 100 }) });
    await waitFor(() => stream.text().includes('tok1'));
    expect(server.app.ctx.replicas.freeSlots('test-model')).toBe(1);
    const head = await stream.headers;
    stream.abort();
    await waitFor(() => server.fake.state.aborted === aborted + 1, 3000, 'the upstream to see the abort');
    await waitFor(() => server.app.ctx.replicas.freeSlots('test-model') === 2, 3000, 'the slot');
    expect(server.fake.state.active).toBe(0);
    await waitFor(() => Boolean(server.app.ctx.db.get('SELECT 1 FROM requests WHERE id = ?', head.headers['x-moonpie-request-id'] as string)));
    const row = server.app.ctx.db.get<Record<string, unknown>>('SELECT * FROM requests WHERE id = ?', head.headers['x-moonpie-request-id'] as string)!;
    expect(row).toMatchObject({ status: 499, error: 'client disconnected', stream: 1 });
    // No usage chunk ever arrived, but what was generated before the client left is still accounted.
    expect(row.output_tokens as number).toBeGreaterThanOrEqual(2);
    expect(row.duration_ms as number).toBeLessThan(4000);
    // The freed slot is usable at once.
    expect((await post(standard, quick('after'))).headers['x-moonpie-queue-position']).toBe('0');
  });

  it('a non-streaming request is cancelled the same way', async () => {
    const aborted = server.fake.state.aborted;
    const pending = openStream(server.port, '/v1/chat/completions', { key: standard, body: slow('leaver-json', 5000, { max_tokens: 100 }) });
    await waitFor(() => server.fake.state.active === 1);
    pending.abort();
    await waitFor(() => server.fake.state.aborted === aborted + 1 && server.fake.state.active === 0, 3000, 'the abort');
    expect(server.app.ctx.replicas.freeSlots('test-model')).toBe(2);
  });

  it('a client that disconnects while queued leaves the queue and never reaches the model', async () => {
    const blockers = [post(standard, slow('b1', 500)), post(standard, slow('b2', 500))];
    await waitFor(() => server.fake.state.active === 2);
    const from = server.fake.state.startOrder.length;
    const leaver = openStream(server.port, '/v1/chat/completions', { key: standard, body: quick('queued-leaver', { stream: true }) });
    await waitFor(() => waiting() === 1);
    const stayer = post(standard, quick('stayer'));
    await waitFor(() => waiting() === 2);
    leaver.abort();
    await waitFor(() => waiting() === 1, 3000, 'the queue to shrink');
    const stayed = await stayer;
    expect(stayed.status).toBe(200);
    await Promise.all(blockers);
    await sleep(50);
    expect(startedUsers(from)).toEqual(['stayer']);
    const head = await leaver.headers;
    const row = server.app.ctx.db.get<Record<string, unknown>>('SELECT * FROM requests WHERE id = ?', head.headers['x-moonpie-request-id'] as string)!;
    expect(row).toMatchObject({ status: 499, replica: null, output_tokens: 0 });
  });
});

describe('queue limits', () => {
  it('503 queue_full with Retry-After when the queue is at its limit', async () => {
    await server.app.ctx.config.patch({ settings: { queue: { max_length: 1 } } });
    const blockers = [post(standard, slow('b1', 300)), post(standard, slow('b2', 300))];
    await waitFor(() => server.fake.state.active === 2);
    const queued = post(standard, quick('fits'));
    await waitFor(() => waiting() === 1);
    const refused = await post(standard, quick('too-many'));
    expect(refused.status).toBe(503);
    expect(refused.json.error).toMatchObject({ type: 'server_error', code: 'queue_full' });
    expect(refused.headers['retry-after']).toBe('5');
    const anthropic = await server.call('/v1/messages', { key: standard, body: { ...quick('too-many-2'), max_tokens: 1 } });
    expect(anthropic.status).toBe(503);
    expect(anthropic.json).toMatchObject({ type: 'error', error: { type: 'overloaded_error' } });
    expect((await queued).status).toBe(200);
    await Promise.all(blockers);
    await server.app.ctx.config.patch({ settings: { queue: { max_length: 512 } } });
  });

  it('503 queue_timeout after the class wait limit; in-stream for a stream that already started', async () => {
    await server.app.ctx.config.patch({ settings: { queue: { max_wait_s: { standard: 0.15 } } } });
    const blockers = [post(interactive, slow('b1', 600)), post(interactive, slow('b2', 600))];
    await waitFor(() => server.fake.state.active === 2);
    const [plain, streamed] = await Promise.all([
      post(standard, quick('times-out')),
      server.call('/v1/chat/completions', { key: standard, body: quick('times-out-stream', { stream: true }) }),
    ]);
    expect(plain.status).toBe(503);
    expect(plain.json.error.code).toBe('queue_timeout');
    expect(plain.headers['retry-after']).toBe('10');
    expect(streamed.status).toBe(200);
    expect(streamed.text).toMatch(/^: queue \d\n\n/);
    expect(streamed.text).toContain('"code":"queue_timeout"');
    expect(streamed.text.endsWith('data: [DONE]\n\n')).toBe(true);
    await Promise.all(blockers);
    await server.app.ctx.config.patch({ settings: { queue: { max_wait_s: { standard: 900 } } } });
  });

  it('exposes replicas and queues to the monitor', async () => {
    const blocker = post(standard, slow('b1', 300));
    await waitFor(() => server.fake.state.active === 1);
    const admin = server.createKey({ name: 'monitor', scopes: ['monitor:read'] });
    const status = await server.call('/api/llm', { key: admin.key });
    expect(status.json.replicas).toEqual([expect.objectContaining({ id: 'test-model@external', model: 'test-model', type: 'external', state: 'ready', capacity: 2, busy: 1, healthy: true, gpu: null })]);
    expect(status.json.queues[0]).toMatchObject({ model: 'test-model', waiting: 0, running: 1, capacity: 2, free_slots: 1 });
    await blocker;
  });
});
