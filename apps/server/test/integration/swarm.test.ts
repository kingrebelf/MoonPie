import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { CHAT, startTestServer, type TestServer } from '../helpers.js';
import { startFakeLlama, type FakeLlama } from '../fake-llama.mjs';

let server: TestServer;
let fake: FakeLlama;
let key: string;
let other: string;

beforeAll(async () => {
  fake = await startFakeLlama({ slots: 4, delayMs: 2 });
  server = await startTestServer({
    config: {
      models: { llm: [{ id: 'test-model', type: 'external', url: fake.url, slots: 4, upstream_model: 'fake-model', ctx_per_slot: 8192 }], default_llm: 'test-model' },
      pool: { swarm: { max_sessions_per_key: 6 } },
    },
  });
  key = server.createKey({ name: 'swarm', scopes: ['llm'] }).key;
  other = server.createKey({ name: 'other', scopes: ['llm'] }).key;
});
afterAll(async () => {
  await server.close();
  await fake.close();
});

describe('swarm sizing and tracking', () => {
  it('GET /api/llm/capacity reports replicas, slots and the caller\'s swarm limit', async () => {
    const res = await server.call('/api/llm/capacity', { key });
    expect(res.status).toBe(200);
    expect(res.json.swarm).toEqual({ enabled: true, max_sessions: 6, gpus: null });
    expect(res.json.models[0]).toMatchObject({ id: 'test-model', type: 'external', replicas: 1, slots_per_replica: 4, slots_total: 4, slots_free: 4, ctx_per_slot: 8192, max_request_ctx: 8192, parallel_now: 4 });
    expect((await server.call('/api/llm/capacity')).status).toBe(401);
  });

  it('tracks a swarm from its headers, caps its size per key, and shows it only to its key', async () => {
    const res = await server.call('/v1/chat/completions', { key, method: 'POST', body: { ...CHAT, model: 'test-model' }, headers: { 'X-MoonPie-Swarm': 'job-7', 'X-MoonPie-Swarm-Size': '50' } });
    expect(res.status).toBe(200);
    const mine = await server.call('/api/llm/swarms', { key });
    expect(mine.json.swarms).toHaveLength(1);
    expect(mine.json.swarms[0]).toMatchObject({ swarm: 'job-7', model: 'test-model', size: 6, requested_size: 50, requests: 1, active: 0 });
    expect((await server.call('/api/llm/swarms', { key: other })).json.swarms).toEqual([]);
    const bad = await server.call('/v1/chat/completions', { key, method: 'POST', body: CHAT, headers: { 'X-MoonPie-Swarm': 'no spaces allowed' } });
    expect(bad.status).toBe(400);
  });
});
