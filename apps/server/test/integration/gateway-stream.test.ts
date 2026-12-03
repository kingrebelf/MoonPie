import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import type { StreamCall } from '../../src/app.js';
import { ApiError } from '../../src/http/errors.js';
import { CHAT, sleep, startTestServer, waitFor, type TestServer } from '../helpers.js';

async function readAll(body: ReadableStream<Uint8Array>): Promise<string> {
  let text = '';
  const decoder = new TextDecoder();
  for await (const chunk of body as unknown as AsyncIterable<Uint8Array>) text += decoder.decode(chunk, { stream: true });
  return text;
}

/** A request row without the fields that differ between any two requests. */
function shape(row: Record<string, unknown>): Record<string, unknown> {
  const { id: _id, time: _time, queue_wait_ms: _wait, ttft_ms: _ttft, duration_ms: _duration, tokens_per_s: _tps, client_ip: _ip, ...rest } = row;
  return rest;
}

describe('LlmGateway.runStream (in-process streaming)', () => {
  let server: TestServer;
  let key: string;
  let keyId: string;

  const call = (overrides: Partial<StreamCall> = {}, body: Record<string, unknown> = {}): StreamCall => {
    const { ctx } = server.app;
    const lookup = ctx.keys.verify(key);
    if (!lookup.ok) throw new Error('key');
    return {
      admission: ctx.llm.admit({ kind: 'key', key: lookup.key }, 'test-model'),
      requestId: `req_inproc_${Math.random().toString(36).slice(2)}`,
      route: '/v1/chat/completions',
      kind: 'chat',
      body: { ...CHAT, model: 'test-model', ...body },
      clientIp: null,
      ...overrides,
    };
  };
  const requestRow = (id: string) => server.app.ctx.db.get(`SELECT * FROM requests WHERE id = ?`, id) as Record<string, unknown>;
  const usageRow = (id: string) => server.app.ctx.db.get(`SELECT * FROM usage_events WHERE request_id = ?`, id) as Record<string, unknown>;
  const busy = (): number => server.fake.state.config.slots - server.app.ctx.replicas.freeSlots('test-model');

  beforeAll(async () => {
    server = await startTestServer({ fake: { slots: 1 } });
    const created = server.createKey({ name: 'inproc' });
    key = created.key;
    keyId = created.api_key.id;
  });
  afterAll(() => server.close());

  it('streams the same bytes and writes the same request and usage rows as the HTTP route', async () => {
    const http = await server.call('/v1/chat/completions', { key, body: { ...CHAT, model: 'test-model', stream: true } });
    expect(http.status).toBe(200);
    const httpId = http.headers['x-moonpie-request-id'] as string;

    const input = call();
    const stream = await server.app.ctx.llm.runStream(input);
    expect(stream.queuePosition).toBe(0);
    expect(stream.headers['content-type']).toContain('text/event-stream');
    expect(stream.headers['x-moonpie-queue-position']).toBe('0');
    const text = await readAll(stream.body);
    await stream.finished;

    const strip = (sse: string): string => sse.replace(/"(id|created|system_fingerprint)":("[^"]*"|\d+)/g, '"$1":0').replace(/"timings":\{[^}]*\}/g, '"timings":{}');
    expect(strip(text)).toBe(strip(http.text));
    expect(text).toContain('"model":"test-model"'); // rewritten to the public id
    expect(text.trimEnd().endsWith('data: [DONE]')).toBe(true);

    const a = requestRow(httpId);
    const b = requestRow(input.requestId);
    expect(shape(b)).toEqual(shape(a));
    expect(b).toMatchObject({ key_id: keyId, model: 'test-model', route: '/v1/chat/completions', kind: 'llm', status: 200, stream: 1, error: null });
    expect(Number(b.output_tokens)).toBeGreaterThan(0);
    expect(Number(b.prompt_tokens)).toBeGreaterThan(0);
    const { id: _a, time: _at, request_id: _ar, ...usageA } = usageRow(httpId);
    const { id: _b, time: _bt, request_id: _br, ...usageB } = usageRow(input.requestId);
    expect(usageB).toEqual(usageA);
    expect(busy()).toBe(0);
  });

  it('waits in line like an HTTP request: queue position, `: queue N` comments, then the answer', async () => {
    const first = await server.app.ctx.llm.runStream(call({}, { fake_delay_ms: 150 }));
    const second = await server.app.ctx.llm.runStream(call());
    expect(first.queuePosition).toBe(0);
    expect(second.queuePosition).toBe(1);
    expect(second.headers['x-moonpie-queue-position']).toBe('1');
    const [a, b] = await Promise.all([readAll(first.body), readAll(second.body)]);
    expect(a.startsWith(': queue')).toBe(false);
    expect(b.startsWith(': queue 1\n\n')).toBe(true);
    expect(b).toContain('data: [DONE]');
    await second.finished;
    expect(Number(requestRow(second.requestId).queue_wait_ms)).toBeGreaterThan(50);
    expect(busy()).toBe(0);
  });

  it('aborting a running stream frees the slot and records what was produced', async () => {
    const abort = new AbortController();
    const input = call({ signal: abort.signal }, { fake_delay_ms: 200, max_tokens: 50 });
    const stream = await server.app.ctx.llm.runStream(input);
    const reader = stream.body.getReader();
    await reader.read();
    expect(busy()).toBe(1);
    abort.abort();
    await expect(reader.read()).rejects.toMatchObject({ name: 'AbortError' });
    await stream.finished;
    await waitFor(() => busy() === 0, 3000, 'the slot to be freed');
    expect(requestRow(input.requestId)).toMatchObject({ status: 499, error: 'client disconnected' });
  });

  it('cancelling the body, or aborting while queued, also frees everything', async () => {
    const holder = await server.app.ctx.llm.runStream(call({}, { fake_delay_ms: 200, max_tokens: 50 }));
    const abort = new AbortController();
    const queued = call({ signal: abort.signal });
    const waiting = await server.app.ctx.llm.runStream(queued);
    expect(waiting.queuePosition).toBe(1);
    abort.abort();
    await waiting.finished;
    expect(server.app.ctx.queue.demand('test-model').waiting).toBe(0);
    expect(requestRow(queued.requestId)).toMatchObject({ status: 499 });
    await holder.body.cancel();
    await holder.finished;
    await waitFor(() => busy() === 0, 3000, 'the slot to be freed');
    await sleep(20);
    expect(requestRow(holder.requestId)).toMatchObject({ status: 499 });
  });

  it('rejects with the ApiError of the HTTP route when the request fails before the stream opens', async () => {
    const aborted = new AbortController();
    aborted.abort();
    await expect(server.app.ctx.llm.runStream(call({ signal: aborted.signal }))).rejects.toMatchObject({ status: 499, code: 'cancelled' });
    await expect(server.app.ctx.llm.runStream(call({ kind: 'embeddings' }))).rejects.toBeInstanceOf(ApiError);
    const bad = call({}, { messages: [{ role: 'user', content: 'FAIL500' }] });
    const error = await server.app.ctx.llm.runStream(bad).then(() => null, (failure: unknown) => failure);
    expect(error).toBeInstanceOf(ApiError);
    expect((error as ApiError).status).toBeGreaterThanOrEqual(500);
    expect(requestRow(bad.requestId)).toMatchObject({ status: (error as ApiError).status, stream: 1 });
    expect(busy()).toBe(0);
  });
});
