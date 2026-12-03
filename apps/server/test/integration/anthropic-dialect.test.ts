import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { openStream, startTestServer, waitFor, type TestServer } from '../helpers.js';

const PING = 'event: ping\ndata: {"type": "ping"}\n\n';
const messages = (extra: Record<string, unknown> = {}) => ({ model: 'test-model', max_tokens: 3, messages: [{ role: 'user', content: 'hi' }], ...extra });

/** `/v1/messages` as the Anthropic API behaves around the generation itself: `ping` events and the request id. */
describe('Anthropic dialect: ping events, request-id header, request_id in errors', () => {
  let server: TestServer;
  let key: string;

  beforeAll(async () => {
    server = await startTestServer({
      fake: { slots: 1 },
      config: { settings: { llm: { messages_ping_s: 0.05 }, queue: { max_wait_s: { interactive: 1, standard: 1, batch: 1 } } } },
    });
    key = server.createKey({ name: 'anthropic' }).key;
  });
  afterAll(() => server.close());

  it('sends a ping right after message_start and then periodically while the stream is open', async () => {
    const streamed = await server.call('/v1/messages', { key, body: messages({ stream: true, max_tokens: 5, fake_delay_ms: 60 }) });
    expect(streamed.status).toBe(200);
    const events = streamed.text.split('\n\n').filter(Boolean);
    expect(events[0]!.startsWith('event: message_start\n')).toBe(true);
    expect(`${events[1]}\n\n`).toBe(PING);
    // ~300 ms of generation at one ping per 50 ms, beside the one after message_start.
    expect(streamed.text.split(PING).length - 1).toBeGreaterThanOrEqual(4);
    // Pings only ever sit between two whole events: without them the stream is the upstream's, event for event.
    const sent = server.fake.state.streams.at(-1)!.toString('utf8').split('\n\n');
    expect(streamed.text.replaceAll(PING, '').split('\n\n').slice(1)).toEqual(sent.slice(1));
    expect(streamed.text.trimEnd().endsWith('data: {"type":"message_stop"}')).toBe(true);
  });

  it('pings a stream that is open while its request waits in line', async () => {
    const holder = openStream(server.port, '/v1/messages', { key, body: messages({ stream: true, max_tokens: 5, fake_delay_ms: 60 }) });
    await holder.headers;
    const waiting = await server.call('/v1/messages', { key, body: messages({ stream: true }) });
    await holder.done;
    expect(waiting.headers['x-moonpie-queue-position']).toBe('1');
    expect(waiting.text.startsWith(': queue 1\n\n')).toBe(true);
    const beforeStart = waiting.text.slice(0, waiting.text.indexOf('event: message_start'));
    expect(beforeStart).toContain(PING);
    expect(waiting.text).toContain('event: message_stop');
  });

  it('does not ping other dialects, and messages_ping_s = 0 turns pings off', async () => {
    const chat = await server.call('/v1/chat/completions', { key, body: { ...messages({ stream: true, max_tokens: 4, fake_delay_ms: 40 }) } });
    expect(chat.text).not.toContain('ping');
    server.app.ctx.config.patch({ settings: { llm: { messages_ping_s: 0 } } });
    try {
      const quiet = await server.call('/v1/messages', { key, body: messages({ stream: true, max_tokens: 4, fake_delay_ms: 40 }) });
      expect(quiet.text).toContain('event: message_stop');
      expect(quiet.text).not.toContain('ping');
    } finally {
      server.app.ctx.config.patch({ settings: { llm: { messages_ping_s: 0.05 } } });
    }
  });

  it('names the request in a `request-id` header on every /v1/messages* response', async () => {
    const plain = await server.call('/v1/messages', { key, body: messages() });
    expect(plain.status).toBe(200);
    expect(plain.headers['request-id']).toMatch(/^req_[A-Za-z0-9_-]+$/);
    expect(plain.headers['request-id']).toBe(plain.headers['x-moonpie-request-id']);
    expect(server.app.ctx.db.get(`SELECT id FROM requests WHERE id = ?`, plain.headers['request-id'] as string)).toBeTruthy();

    const streamed = await server.call('/v1/messages', { key, body: messages({ stream: true }) });
    expect(streamed.headers['content-type']).toContain('text/event-stream');
    expect(streamed.headers['request-id']).toBe(streamed.headers['x-moonpie-request-id']);

    const counted = await server.call('/v1/messages/count_tokens', { key, body: messages() });
    expect(counted.status).toBe(200);
    expect(counted.headers['request-id']).toBe(counted.headers['x-moonpie-request-id']);

    // On the public-api listener too; and not on the other dialects.
    const viaPublic = await server.call('/v1/messages', { key, body: messages(), port: server.publicPort });
    expect(viaPublic.headers['request-id']).toBe(viaPublic.headers['x-moonpie-request-id']);
    const openai = await server.call('/v1/chat/completions', { key, body: messages() });
    expect(openai.headers['x-moonpie-request-id']).toMatch(/^req_/);
    expect(openai.headers['request-id']).toBeUndefined();
  });

  it('puts request_id at the top level of Anthropic error bodies, also for errors raised before the handler', async () => {
    const limited = server.createKey({ name: 'limited', rpm: 1 }).key;
    await server.call('/v1/messages', { key: limited, body: messages() });
    const cases = {
      unauthorized: await server.call('/v1/messages', { body: messages() }),
      wrongKey: await server.call('/v1/messages/count_tokens', { key: 'mp_nope0000_wrong', body: messages() }),
      rateLimited: await server.call('/v1/messages', { key: limited, body: messages() }),
      noRoute: await server.call('/v1/messages/nope', { key, body: {} }),
      unknownModel: await server.call('/v1/messages', { key, body: messages({ model: 'claude-x' }) }),
      badBody: await server.call('/v1/messages', { key, body: '[1]' }),
      upstream: await server.call('/v1/messages', { key, body: messages({ messages: [{ role: 'user', content: 'FAIL500' }] }) }),
      upstreamStreamed: await server.call('/v1/messages', { key, body: messages({ stream: true, messages: [{ role: 'user', content: 'FAIL500' }] }) }),
    };
    const statuses = Object.fromEntries(Object.entries(cases).map(([name, response]) => [name, response.status]));
    expect(statuses).toEqual({ unauthorized: 401, wrongKey: 401, rateLimited: 429, noRoute: 404, unknownModel: 404, badBody: 400, upstream: 502, upstreamStreamed: 502 });
    for (const [name, response] of Object.entries(cases)) {
      const id = response.headers['request-id'];
      expect(id, name).toMatch(/^req_/);
      expect(id, name).toBe(response.headers['x-moonpie-request-id']);
      expect(Object.keys(response.json as object), name).toEqual(['type', 'error', 'request_id']);
      expect(response.json, name).toMatchObject({ type: 'error', error: { type: expect.any(String), message: expect.any(String) }, request_id: id });
    }
    expect(cases.rateLimited.json.error.type).toBe('rate_limit_error');
    expect(cases.rateLimited.headers['retry-after']).toBeDefined();
  });

  it('leaves OpenAI- and Moon-Pie-shaped errors as they were', async () => {
    const openai = await server.call('/v1/chat/completions', { body: messages() });
    expect(openai.json).toEqual({ error: { message: 'missing or wrong API key', type: 'authentication_error', param: null, code: 'unauthorized' } });
    const moonpie = await server.call('/api/keys');
    expect(moonpie.status).toBe(401);
    expect(Object.keys(moonpie.json as object)).toEqual(['error']);
    expect(moonpie.json.error.request_id).toBeUndefined();
    expect(moonpie.headers['request-id']).toBeUndefined();
  });

  it('carries request_id in an error event sent after the stream has opened', async () => {
    // The only slot is held for longer than the longest wait: the waiting stream is already open (queue comments,
    // pings) when its turn times out, so the failure arrives as an `error` event.
    const holder = openStream(server.port, '/v1/messages', { key, body: messages({ stream: true, max_tokens: 30, fake_delay_ms: 100 }) });
    await holder.headers;
    const waiting = await server.call('/v1/messages', { key, body: messages({ stream: true }) });
    holder.abort();
    expect(waiting.status).toBe(200);
    const last = waiting.text.split('\n\n').filter(Boolean).at(-1)!;
    expect(last.startsWith('event: error\ndata: ')).toBe(true);
    const body = JSON.parse(last.slice(last.indexOf('data: ') + 6)) as Record<string, unknown>;
    expect(body).toMatchObject({ type: 'error', error: { type: 'overloaded_error' }, request_id: waiting.headers['request-id'] });
    expect(waiting.text).not.toContain('message_start');
    await waitFor(() => server.app.ctx.replicas.freeSlots('test-model') === 1, 3000, 'the slot to be freed');
  });
});
