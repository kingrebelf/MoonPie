import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { startTestServer, waitFor, type TestServer } from '../helpers.js';

let server: TestServer;
let key: string;
let keyId: string;

beforeAll(async () => {
  server = await startTestServer({ fake: { slots: 2, delayMs: 5 } });
  const created = server.createKey({ name: 'batcher', priority: 'interactive' });
  key = created.key;
  keyId = created.api_key.id;
});
afterAll(() => server.close());

const item = (id: string, delayMs = 2, extra: Record<string, unknown> = {}) => ({
  custom_id: id,
  body: { messages: [{ role: 'user', content: `question ${id}` }], max_tokens: 2, fake_delay_ms: delayMs, user: id, ...extra },
});
const status = async (id: string, withKey = key) => (await server.call(`/v1/batches/${id}`, { key: withKey })).json;
const done = (id: string, timeoutMs = 10_000) => waitFor(async () => ['completed', 'cancelled', 'failed'].includes((await status(id)).status), timeoutMs, `batch ${id}`);

describe('/v1/batches', () => {
  it('runs a submission to completion and keeps every result', async () => {
    const created = await server.call('/v1/batches', { key, body: { requests: [item('a'), item('b'), item('c'), item('d'), item('e')], metadata: { job: 'nightly' } } });
    expect(created.status).toBe(200);
    expect(created.json).toMatchObject({ object: 'batch', endpoint: '/v1/chat/completions', concurrency: 4, metadata: { job: 'nightly' }, request_counts: { total: 5 } });
    expect(created.json.id).toMatch(/^batch_[0-9a-z]{20}$/);
    await done(created.json.id);
    const final = await status(created.json.id);
    expect(final).toMatchObject({ status: 'completed', request_counts: { total: 5, completed: 5, failed: 0, cancelled: 0, pending: 0 } });
    expect(final.finished_at).toBeGreaterThanOrEqual(final.started_at);

    const results = (await server.call(`/v1/batches/${created.json.id}/results`, { key })).json.data;
    expect(results.map((result: { custom_id: string }) => result.custom_id)).toEqual(['a', 'b', 'c', 'd', 'e']);
    expect(results[2]).toMatchObject({ index: 2, status: 'completed', error: null, response: { status_code: 200, body: { model: 'test-model', choices: [{ message: { content: 'tok0 tok1' } }] } } });

    // Each item went through the queue at batch class and was accounted to the key.
    const rows = server.app.ctx.db.all<Record<string, unknown>>('SELECT * FROM requests WHERE batch_id = ?', created.json.id);
    expect(rows).toHaveLength(5);
    expect(rows.every((row) => row.class === 'batch' && row.key_id === keyId && row.route === '/v1/batches' && row.output_tokens === 2)).toBe(true);
    const listed = (await server.call('/v1/batches', { key })).json;
    expect(listed.object).toBe('list');
    expect(listed.data[0].id).toBe(created.json.id);
  });

  it('respects the per-batch concurrency cap', async () => {
    server.fake.state.maxActive = 0;
    const created = await server.call('/v1/batches', { key, body: { requests: [item('1', 30), item('2', 30), item('3', 30), item('4', 30)], concurrency: 1 } });
    expect(created.json.concurrency).toBe(1);
    await done(created.json.id);
    expect(server.fake.state.maxActive).toBe(1);
    // A batch cannot ask for more than the server allows.
    const greedy = await server.call('/v1/batches', { key, body: { requests: [item('x')], concurrency: 64 } });
    expect(greedy.json.concurrency).toBe(4);
    await done(greedy.json.id);
  });

  it('yields to interactive work: batch items only take slots nobody more urgent wants', async () => {
    const from = server.fake.state.startOrder.length;
    const created = await server.call('/v1/batches', { key, body: { requests: Array.from({ length: 6 }, (_, i) => item(`bulk-${i}`, 60)), concurrency: 4 } });
    await waitFor(() => server.fake.state.active === 2);
    const urgent = await server.call('/v1/chat/completions', { key, body: { messages: [{ role: 'user', content: 'now' }], max_tokens: 1, user: 'urgent' } });
    expect(urgent.status).toBe(200);
    await done(created.json.id);
    const order = server.fake.state.startOrder.slice(from);
    // Two batch items were already running; the interactive request ran before the other four.
    expect(order.indexOf('urgent')).toBe(2);
    expect((await status(created.json.id)).request_counts.completed).toBe(6);
  });

  it('cancels: running items are stopped, pending ones never start, finished ones keep their results', async () => {
    const aborted = server.fake.state.aborted;
    const created = await server.call('/v1/batches', { key, body: { requests: [item('fast', 2), ...Array.from({ length: 5 }, (_, i) => item(`slow-${i}`, 400))], concurrency: 2 } });
    await waitFor(async () => (await status(created.json.id)).request_counts.completed === 1);
    const cancelled = await server.call(`/v1/batches/${created.json.id}/cancel`, { method: 'POST', key });
    expect(['cancelling', 'cancelled']).toContain(cancelled.json.status);
    await done(created.json.id);
    const final = await status(created.json.id);
    expect(final.status).toBe('cancelled');
    expect(final.request_counts).toMatchObject({ total: 6, completed: 1, cancelled: 5, pending: 0 });
    await waitFor(() => server.fake.state.aborted >= aborted + 1 && server.fake.state.active === 0, 3000, 'running items to stop');
    const results = (await server.call(`/v1/batches/${created.json.id}/results`, { key })).json.data;
    expect(results[0]).toMatchObject({ custom_id: 'fast', status: 'completed' });
    expect(results[5]).toMatchObject({ status: 'cancelled', response: null });
    // Cancelling again changes nothing.
    expect((await server.call(`/v1/batches/${created.json.id}/cancel`, { method: 'POST', key })).json.status).toBe('cancelled');
  });

  it('records a failing item without stopping the batch', async () => {
    const created = await server.call('/v1/batches', { key, body: { requests: [item('ok'), { custom_id: 'bad', body: { messages: [{ role: 'user', content: 'FAIL500' }] } }, item('ok2')] } });
    await done(created.json.id);
    const final = await status(created.json.id);
    expect(final).toMatchObject({ status: 'completed', request_counts: { completed: 2, failed: 1 } });
    const results = (await server.call(`/v1/batches/${created.json.id}/results`, { key })).json.data;
    expect(results[1]).toMatchObject({ custom_id: 'bad', status: 'failed', response: { status_code: 502 }, error: { code: 'upstream_error', message: 'fake failure' } });
  });

  it('validates submissions and hides batches from other keys', async () => {
    const post = (body: unknown, withKey = key) => server.call('/v1/batches', { key: withKey, body });
    expect((await post({ requests: [] })).status).toBe(400);
    expect((await post({})).status).toBe(400);
    expect((await post({ requests: [{ body: { prompt: 'no messages' } }] })).json.error.message).toMatch(/requests\.0\.body\.messages/);
    expect((await post({ requests: [item('s', 1, { stream: true })] })).json.error.message).toMatch(/cannot stream/);
    const unknown = await post({ requests: [item('a'), item('b', 1, { model: 'ghost' })] });
    expect(unknown.status).toBe(404);
    await server.app.ctx.config.patch({ settings: { batches: { max_items: 3 } } });
    const tooMany = await post({ requests: [item('1'), item('2'), item('3'), item('4')] });
    expect(tooMany.status).toBe(400);
    expect(tooMany.json.error.message).toBe('a batch may hold at most 3 requests (got 4)');
    await server.app.ctx.config.patch({ settings: { batches: { max_items: 1000 } } });

    const mine = await post({ requests: [item('mine')] });
    const stranger = server.createKey({ name: 'stranger' });
    expect((await server.call(`/v1/batches/${mine.json.id}`, { key: stranger.key })).status).toBe(404);
    expect((await server.call(`/v1/batches/${mine.json.id}/results`, { key: stranger.key })).status).toBe(404);
    expect((await server.call(`/v1/batches/${mine.json.id}/cancel`, { method: 'POST', key: stranger.key })).status).toBe(404);
    expect((await server.call('/v1/batches', { key: stranger.key })).json.data).toEqual([]);
    expect((await server.call('/v1/batches/batch_nope', { key })).status).toBe(404);
    const noScope = server.createKey({ name: 'images', scopes: ['images'] });
    expect((await post({ requests: [item('x')] }, noScope.key)).status).toBe(403);
    await done(mine.json.id);
  });

  it('stops a batch whose key was disabled', async () => {
    const temporary = server.createKey({ name: 'temporary' });
    const created = await server.call('/v1/batches', { key: temporary.key, body: { requests: Array.from({ length: 4 }, (_, i) => item(`t${i}`, 60)), concurrency: 1 } });
    await waitFor(async () => (await status(created.json.id, temporary.key)).request_counts.completed >= 1);
    server.app.ctx.keys.update(temporary.api_key.id, { enabled: false });
    const admin = server.createKey({ name: 'admin', scopes: ['admin'] });
    await waitFor(async () => ['completed', 'failed'].includes((await status(created.json.id, admin.key)).status), 10_000);
    const final = await status(created.json.id, admin.key);
    expect(final.request_counts.failed).toBeGreaterThanOrEqual(1);
    expect(final.request_counts.completed + final.request_counts.failed).toBe(4);
  });
});

describe('batches survive a restart', () => {
  it('resumes unfinished items after the server is stopped mid-batch', async () => {
    const restartable = await startTestServer({ fake: { slots: 2, delayMs: 5 } });
    try {
      const owner = restartable.createKey({ name: 'owner' });
      const requests = Array.from({ length: 8 }, (_, i) => item(`r${i}`, 60));
      const created = await restartable.call('/v1/batches', { key: owner.key, body: { requests, concurrency: 1 } });
      const id = created.json.id as string;
      const read = async () => (await restartable.call(`/v1/batches/${id}`, { key: owner.key })).json;
      await waitFor(async () => (await read()).request_counts.completed >= 2, 10_000, 'two items');

      await restartable.stopApp();
      // What the database says while the server is down: unfinished, with at least one item caught mid-flight.
      const { Database } = await import('../../src/db/database.js');
      const offline = new Database(`${restartable.home}/db/moonpie.sqlite`);
      const counts = Object.fromEntries(offline.all<{ status: string; n: number }>('SELECT status, COUNT(*) AS n FROM batch_items WHERE batch_id = ? GROUP BY status', id).map((row) => [row.status, row.n]));
      expect(offline.get<{ status: string }>('SELECT status FROM batches WHERE id = ?', id)!.status).toBe('running');
      offline.close();
      expect(counts.completed).toBeGreaterThanOrEqual(2);
      expect(counts.completed).toBeLessThan(8);
      expect((counts.running ?? 0) + (counts.pending ?? 0)).toBe(8 - (counts.completed as number));
      expect(counts.cancelled ?? 0).toBe(0);
      expect(counts.failed ?? 0).toBe(0);
      const sentBefore = restartable.fake.state.requests.length;

      await restartable.restartApp();
      await waitFor(async () => (await read()).status === 'completed', 15_000, 'the resumed batch');
      const final = await read();
      expect(final.request_counts).toEqual({ total: 8, completed: 8, failed: 0, cancelled: 0, pending: 0 });
      const results = (await restartable.call(`/v1/batches/${id}/results`, { key: owner.key })).json.data;
      expect(results.map((result: { custom_id: string; status: string }) => `${result.custom_id}:${result.status}`)).toEqual(requests.map((request) => `${request.custom_id}:completed`));
      // Only the unfinished items were sent again; finished ones were not repeated.
      expect(restartable.fake.state.requests.length - sentBefore).toBe(8 - (counts.completed as number));
    } finally {
      await restartable.close();
    }
  });

  it('finishes a cancellation that a restart interrupted', async () => {
    const restartable = await startTestServer({ fake: { slots: 1, delayMs: 5 } });
    try {
      const owner = restartable.createKey({ name: 'owner' });
      const created = await restartable.call('/v1/batches', { key: owner.key, body: { requests: [item('x', 300), item('y', 300)], concurrency: 1 } });
      await waitFor(() => restartable.fake.state.active === 1);
      await restartable.stopApp();
      const { Database } = await import('../../src/db/database.js');
      const offline = new Database(`${restartable.home}/db/moonpie.sqlite`);
      offline.run("UPDATE batches SET status = 'cancelling' WHERE id = ?", created.json.id as string);
      offline.close();
      await restartable.restartApp();
      const final = (await restartable.call(`/v1/batches/${created.json.id}`, { key: owner.key })).json;
      expect(final).toMatchObject({ status: 'cancelled', request_counts: { cancelled: 2, pending: 0 } });
    } finally {
      await restartable.close();
    }
  });
});
