import { createServer, type Server } from 'node:http';
import type { AddressInfo } from 'node:net';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { CHAT, openStream, startTestServer, waitFor, type TestServer } from '../helpers.js';
import { startFakeLlama, type FakeLlama } from '../fake-llama.mjs';

let server: TestServer;
let fake: FakeLlama;
let pages: Server;
let pagesPort: number;
let key: string;
let keyId: string;

beforeAll(async () => {
  fake = await startFakeLlama({ slots: 4, delayMs: 2 });
  pages = createServer((req, res) => {
    if (req.url === '/redirect-inside') res.writeHead(302, { location: 'http://10.0.0.1/secret' }).end();
    else if (req.url === '/big') res.writeHead(200, { 'content-type': 'text/plain' }).end('x'.repeat(5000));
    else if (req.url === '/binary') res.writeHead(200, { 'content-type': 'application/octet-stream' }).end('bin');
    else res.writeHead(200, { 'content-type': 'text/html; charset=utf-8' }).end('<html><body><h1>Hello</h1><script>x()</script><p>from the page</p></body></html>');
  });
  await new Promise<void>((resolve) => pages.listen(0, '127.0.0.1', resolve));
  pagesPort = (pages.address() as AddressInfo).port;
  server = await startTestServer({
    config: {
      models: {
        llm: [
          { id: 'test-model', label: 'Test model', type: 'external', url: fake.url, slots: 4, upstream_model: 'fake-model', aliases: ['test-alias'], ctx_per_slot: 8192 },
          // Same upstream under its own name: nothing has to be rewritten, so streams must pass byte for byte.
          { id: 'fake-model', type: 'external', url: fake.url, slots: 4 },
        ],
        default_llm: 'test-model',
      },
    },
    app: {
      // `pages.test` resolves to the local page server, which the guard is told to treat as public.
      webFetchOverrides: { resolver: async (host) => (host === 'pages.test' ? ['127.0.0.1'] : host === 'inside.test' ? ['192.168.1.10'] : []), allowAddresses: ['127.0.0.1'] },
      searchProviders: [{ name: 'fake', search: async (query, { maxResults }) => [{ title: `about ${query}`, url: 'https://example.com/', snippet: `max ${maxResults}` }] }],
    },
  });
  const created = server.createKey({ name: 'llm', scopes: ['llm', 'decisions', 'agents'], priority: 'interactive' });
  key = created.key;
  keyId = created.api_key.id;
});
afterAll(async () => {
  await server.close();
  await fake.close();
  await new Promise((resolve) => pages.close(resolve));
});

const lastRequest = () => fake.state.requests.at(-1)!;
const requestRow = (id: string) => server.app.ctx.db.get<Record<string, unknown>>('SELECT * FROM requests WHERE id = ?', id);

/** What the fake upstream sent, as a caller sees it: no prompt-cache figures (cache_n folded into prompt_n, cached counts 0). */
const noCache = (text: string): string => text.replaceAll('"cached_tokens":4', '"cached_tokens":0').replaceAll('"cache_n":4,"prompt_n":6', '"prompt_n":10');

describe('model routes and legacy shapes', () => {
  it('lists models with aliases and resolves them', async () => {
    const list = await server.call('/v1/models', { key });
    expect(list.json.object).toBe('list');
    expect(list.json.data[0]).toEqual({
      id: 'test-model', object: 'model', created: 0, owned_by: 'moonpie', aliases: ['test-alias'], label: 'Test model', engine: 'external', context_length: 8192, max_context_length: 8192,
      capabilities: { chat: true, embeddings: false, vision: false },
    });
    expect((await server.call('/v1/models/test-alias', { key })).json.id).toBe('test-model');
    expect((await server.call('/v1/models/default', { key })).json.id).toBe('test-model');
    const missing = await server.call('/v1/models/ghost', { key });
    expect(missing.status).toBe(404);
    expect(missing.json.error.code).toBe('model_not_found');
  });

  it('keeps the legacy /health, /api/health and /v1/active-model shapes, without auth', async () => {
    const health = { status: 'ok', service: 'moonpie', model: 'test-model', loaded: true, max_context: 8192, images: false, api_key: true };
    expect((await server.call('/health')).json).toEqual(health);
    expect((await server.call('/api/health')).json).toEqual(health);
    const active = (await server.call('/v1/active-model')).json;
    expect(active).toMatchObject({ name: 'test-model', label: 'Test model', backend: 'external', healthy: true });
    expect(typeof active.since).toBe('number');
  });
});

describe('/v1/chat/completions', () => {
  it('proxies, rewrites the model to the public id and reports the request id and queue position', async () => {
    const response = await server.call('/v1/chat/completions', { key, body: { ...CHAT, model: 'test-alias', temperature: 0.2 } });
    expect(response.status).toBe(200);
    expect(response.json.model).toBe('test-model');
    expect(response.json.choices[0].message.content).toBe('tok0 tok1 tok2');
    // The prompt cache is shared by every key: the caller is not told how much of its prompt was in it.
    expect(response.json.usage).toEqual({ completion_tokens: 3, prompt_tokens: 10, total_tokens: 13, prompt_tokens_details: { cached_tokens: 0 } });
    expect(response.json.timings).not.toHaveProperty('cache_n');
    expect(response.json.timings.predicted_per_second).toBe(100);
    expect(response.headers['x-moonpie-queue-position']).toBe('0');
    expect(response.headers['x-moonpie-request-id']).toMatch(/^req_/);
    // The upstream got its own model name and the client's other fields untouched.
    expect(lastRequest().path).toBe('/v1/chat/completions');
    expect(lastRequest().body).toMatchObject({ model: 'fake-model', temperature: 0.2, max_tokens: 3, stream: false });
    expect(lastRequest().headers.authorization).toBeUndefined(); // the client's key never reaches the model
  });

  it('resolves a missing model and "default" to the default model, and rejects unknown names', async () => {
    expect((await server.call('/v1/chat/completions', { key, body: CHAT })).json.model).toBe('test-model');
    expect((await server.call('/v1/chat/completions', { key, body: { ...CHAT, model: 'default' } })).json.model).toBe('test-model');
    expect((await server.call('/v1/chat/completions', { key, body: { ...CHAT, model: 'TEST-MODEL' } })).json.model).toBe('test-model');
    const unknown = await server.call('/v1/chat/completions', { key, body: { ...CHAT, model: 'gpt-4' } });
    expect(unknown.status).toBe(404);
    expect(unknown.json.error).toMatchObject({ code: 'model_not_found', param: 'model' });
    // With unknown_model = default, legacy clients that send any name keep working.
    await server.app.ctx.config.patch({ settings: { llm: { unknown_model: 'default' } } });
    expect((await server.call('/v1/chat/completions', { key, body: { ...CHAT, model: 'gpt-4' } })).json.model).toBe('test-model');
    await server.app.ctx.config.patch({ settings: { llm: { unknown_model: 'reject' } } });
  });

  it('streams byte for byte when nothing has to change', async () => {
    const response = await server.call('/v1/chat/completions', { key, body: { ...CHAT, model: 'fake-model', stream: true, stream_options: { include_usage: true } } });
    expect(response.status).toBe(200);
    expect(response.headers['content-type']).toBe('text/event-stream; charset=utf-8');
    expect(response.headers['cache-control']).toBe('no-cache');
    expect(response.headers['x-accel-buffering']).toBe('no');
    expect(response.headers['x-moonpie-request-id']).toMatch(/^req_/);
    // Byte for byte, except the prompt-cache figures, which the caller is never told (shared by every key).
    const sent = fake.state.streams.at(-1)!;
    expect(response.text).toBe(noCache(sent.toString('utf8')));
    expect(response.text.endsWith('data: [DONE]\n\n')).toBe(true);
    expect(response.text).toContain('"usage":{"completion_tokens":3');
  });

  it('streams with only the model name rewritten when the public id differs', async () => {
    const response = await server.call('/v1/chat/completions', { key, body: { ...CHAT, stream: true, stream_options: { include_usage: true } } });
    const sent = fake.state.streams.at(-1)!.toString('utf8');
    expect(response.text).toBe(noCache(sent.replaceAll('"model":"fake-model"', '"model":"test-model"')));
    expect(response.text).not.toContain('fake-model');
  });

  it('asks the upstream for usage but strips it when the client did not ask', async () => {
    const response = await server.call('/v1/chat/completions', { key, body: { ...CHAT, model: 'fake-model', stream: true } });
    expect(lastRequest().body.stream_options).toEqual({ include_usage: true });
    expect(response.text).not.toContain('"usage"');
    const events = response.text.trim().split('\n\n');
    expect(events.at(-1)).toBe('data: [DONE]');
    const final = JSON.parse(events.at(-2)!.slice(6));
    expect(final.choices[0].finish_reason).toBe('length');
    expect(final.timings.predicted_n).toBe(3); // where llama-server puts them without include_usage
    // Every other event is exactly what the upstream sent.
    const sent = fake.state.streams.at(-1)!.toString('utf8').trim().split('\n\n');
    expect(events.slice(0, -2)).toEqual(sent.slice(0, -3));
    // Usage was still captured for accounting.
    const row = requestRow(response.headers['x-moonpie-request-id'] as string)!;
    expect(row).toMatchObject({ prompt_tokens: 6, cached_tokens: 4, output_tokens: 3, stream: 1, status: 200, finish_reason: 'length', tokens_per_s: 100 });
    expect(row.ttft_ms).toBeGreaterThanOrEqual(0);
  });

  it('passes tools and translated thinking switches through', async () => {
    const tools = [{ type: 'function', function: { name: 'get_weather', parameters: { type: 'object', properties: {} } } }];
    await server.call('/v1/chat/completions', { key, body: { ...CHAT, tools, tool_choice: 'auto', reasoning_effort: 'off', strata_mcp: true } });
    expect(lastRequest().body).toMatchObject({ tools, tool_choice: 'auto', reasoning_effort: 'none' });
    expect(lastRequest().body.strata_mcp).toBeUndefined();
  });

  it('maps upstream errors into the route dialect', async () => {
    const bad = await server.call('/v1/chat/completions', { key, body: { messages: 'nope' } });
    expect(bad.status).toBe(400);
    expect(bad.json).toEqual({ error: { message: "Expected 'messages' to be an array", type: 'invalid_request_error', param: null, code: 'invalid_request' } });
    const failed = await server.call('/v1/chat/completions', { key, body: { messages: [{ role: 'user', content: 'FAIL500' }] } });
    expect(failed.status).toBe(502);
    expect(failed.json.error).toMatchObject({ type: 'server_error', code: 'upstream_error', message: 'fake failure' });
    const streamed = await server.call('/v1/chat/completions', { key, body: { messages: [{ role: 'user', content: 'FAIL500' }], stream: true } });
    expect(streamed.status).toBe(502); // nothing was sent yet, so a plain error response
    expect(requestRow(failed.headers['x-moonpie-request-id'] as string)).toMatchObject({ status: 502, error: 'fake failure' });
    const priority = await server.call('/v1/chat/completions', { key, body: CHAT, headers: { 'x-moonpie-priority': 'urgent' } });
    expect(priority.status).toBe(400);
  });

  it('reports an upstream that dies mid-stream as an in-stream error', async () => {
    const response = await server.call('/v1/chat/completions', { key, body: { messages: [{ role: 'user', content: 'DIE_MIDSTREAM' }], max_tokens: 2, stream: true } });
    expect(response.status).toBe(200);
    expect(response.text).toContain('"content":"tok0"');
    const events = response.text.trim().split('\n\n');
    expect(JSON.parse(events.at(-2)!.slice(6)).error).toMatchObject({ type: 'server_error', code: 'upstream_error' });
    expect(events.at(-1)).toBe('data: [DONE]');
    expect(requestRow(response.headers['x-moonpie-request-id'] as string)).toMatchObject({ status: 502 });
    await waitFor(() => fake.state.active === 0);
  });
});

describe('other dialects', () => {
  it('/v1/completions: streams, with unrequested usage removed from the last chunk', async () => {
    const plain = await server.call('/v1/completions', { key, body: { prompt: 'Hello', max_tokens: 2 } });
    expect(plain.json).toMatchObject({ object: 'text_completion', model: 'test-model', choices: [{ text: 'tok0 tok1' }] });
    const streamed = await server.call('/v1/completions', { key, body: { prompt: 'Hello', max_tokens: 2, stream: true } });
    expect(streamed.text).not.toContain('"usage"');
    expect(streamed.text).toContain('"timings"');
    expect(streamed.text).toContain('"model":"test-model"');
    const asked = await server.call('/v1/completions', { key, body: { prompt: 'Hello', max_tokens: 2, stream: true, stream_options: { include_usage: true } } });
    expect(asked.text).toContain('"usage":{"completion_tokens":2');
  });

  it('/v1/messages: Anthropic JSON and event stream, thinking switch translated, Anthropic errors', async () => {
    const body = { model: 'test-model', max_tokens: 3, messages: [{ role: 'user', content: 'hi' }], thinking: { type: 'disabled' } };
    const plain = await server.call('/v1/messages', { key, body, headers: { 'anthropic-version': '2023-06-01' } });
    expect(plain.json).toMatchObject({ type: 'message', role: 'assistant', model: 'test-model', content: [{ type: 'text', text: 'tok0 tok1 tok2' }], stop_reason: 'max_tokens', usage: { input_tokens: 10, cache_read_input_tokens: 0, output_tokens: 3 } });
    // The Anthropic shape: a `msg_` id (llama-server says `chatcmpl-`), and both cache counters in `usage`.
    expect(plain.json.id).toMatch(/^msg_[A-Za-z0-9]+$/);
    expect(plain.json.stop_sequence).toBeNull();
    expect(plain.json.usage).toEqual({ cache_read_input_tokens: 0, input_tokens: 10, output_tokens: 3, cache_creation_input_tokens: 0 });
    expect(lastRequest().path).toBe('/v1/messages');
    expect(lastRequest().body.chat_template_kwargs).toEqual({ enable_thinking: false });
    expect(requestRow(plain.headers['x-moonpie-request-id'] as string)).toMatchObject({ prompt_tokens: 6, cached_tokens: 4, output_tokens: 3, finish_reason: 'max_tokens', route: '/v1/messages' });

    const streamed = await server.call('/v1/messages', { key, body: { ...body, stream: true } });
    const sent = fake.state.streams.at(-1)!.toString('utf8');
    // `message_start` is re-serialized with the Anthropic id and usage fields; every later event is byte for byte the upstream's.
    const [sentStart, ...sentRest] = sent.split('\n\n');
    // One `ping` follows `message_start`, as on the Anthropic API (more only on a stream open for `llm.messages_ping_s`).
    const [gotStart, gotPing, ...gotRest] = streamed.text.split('\n\n');
    expect(gotPing).toBe('event: ping\ndata: {"type": "ping"}');
    expect(gotRest).toEqual(sentRest);
    expect(gotStart!.startsWith('event: message_start\ndata: ')).toBe(true);
    const started = JSON.parse(gotStart!.slice(gotStart!.indexOf('data: ') + 6)) as { type: string; message: Record<string, unknown> };
    const upstreamStarted = JSON.parse(sentStart!.slice(sentStart!.indexOf('data: ') + 6)) as { message: { id: string; usage: Record<string, number> } };
    expect(started.message.id).toBe(`msg_${upstreamStarted.message.id.replace('chatcmpl-', '')}`);
    expect(started.message).toMatchObject({ type: 'message', role: 'assistant', model: 'test-model', content: [], stop_reason: null, stop_sequence: null, usage: { ...upstreamStarted.message.usage, input_tokens: (upstreamStarted.message.usage.input_tokens ?? 0) + (upstreamStarted.message.usage.cache_read_input_tokens ?? 0), cache_read_input_tokens: 0, cache_creation_input_tokens: 0 } });
    expect(streamed.text).not.toContain('chatcmpl-');
    expect(streamed.text.match(/^event: /gm)).toHaveLength(9);
    expect(streamed.text).toContain('event: message_stop\ndata: {"type":"message_stop"}\n\n');
    expect(requestRow(streamed.headers['x-moonpie-request-id'] as string)).toMatchObject({ output_tokens: 3, finish_reason: 'max_tokens', stream: 1 });

    const unknown = await server.call('/v1/messages', { key, body: { ...body, model: 'claude-x' } });
    expect(unknown.json).toEqual({ type: 'error', error: { type: 'not_found_error', message: 'no model named "claude-x"; see GET /v1/models' }, request_id: unknown.headers['request-id'] });
    const failed = await server.call('/v1/messages', { key, body: { ...body, messages: [{ role: 'user', content: 'FAIL500' }] } });
    expect(failed.status).toBe(502);
    expect(failed.json).toEqual({ type: 'error', error: { type: 'api_error', message: 'fake failure' }, request_id: failed.headers['x-moonpie-request-id'] });
  });

  it('/v1/messages/count_tokens answers without occupying a slot', async () => {
    const before = server.app.ctx.db.get<{ n: number }>('SELECT COUNT(*) AS n FROM requests')!.n;
    const response = await server.call('/v1/messages/count_tokens', { key, body: { model: 'test-alias', messages: [{ role: 'user', content: 'hi' }] } });
    expect(response.json).toEqual({ input_tokens: 12 });
    expect(lastRequest()).toMatchObject({ path: '/v1/messages/count_tokens', body: { model: 'fake-model' } });
    expect(server.app.ctx.db.get<{ n: number }>('SELECT COUNT(*) AS n FROM requests')!.n).toBe(before);
  });

  it('/v1/responses: JSON and event stream with usage from response.completed', async () => {
    const plain = await server.call('/v1/responses', { key, body: { input: 'Say hi', max_output_tokens: 2 } });
    expect(plain.json).toMatchObject({ object: 'response', status: 'completed', model: 'test-model', usage: { input_tokens: 10, output_tokens: 2 } });
    const streamed = await server.call('/v1/responses', { key, body: { input: 'Say hi', max_output_tokens: 2, stream: true } });
    const sent = fake.state.streams.at(-1)!.toString('utf8');
    expect(streamed.text).toBe(noCache(sent.replaceAll('"model":"fake-model"', '"model":"test-model"')));
    expect(streamed.text).toContain('event: response.completed');
    expect(requestRow(streamed.headers['x-moonpie-request-id'] as string)).toMatchObject({ prompt_tokens: 6, cached_tokens: 4, output_tokens: 2, finish_reason: 'completed', tokens_per_s: 100, route: '/v1/responses' });
  });

  it('/v1/embeddings is refused unless enabled for the model', async () => {
    const response = await server.call('/v1/embeddings', { key, body: { input: 'x' } });
    expect(response.status).toBe(400);
    expect(response.json.error.message).toBe('embeddings are not enabled for the model test-model');
  });
});

describe('/v1/decide and /v1/systemone', () => {
  const questions = {
    urgency: { type: 'score', instructions: 'How urgent?', criteria: ['low', 'mid', 'high'] },
    team: { type: 'choice', instructions: 'Which team?', criteria: { hardware: 'devices', software: null } },
    fire: { type: 'noul', instructions: 'Is it burning?' },
  };

  it('answers typed questions through one schema-constrained generation', async () => {
    for (const path of ['/v1/decide', '/v1/systemone']) {
      const response = await server.call(path, { key, body: { model: 'jev-latest', state: { ticket: 'printer on fire' }, questions, temperature: 0 } });
      expect(response.status, response.text).toBe(200);
      expect(response.json).toEqual({
        model: 'test-model',
        answers: {
          urgency: { type: 'score', score: 0.999999, legend: ['low', 'mid', 'high'], probabilities: { 0: 0.333333, 1: 0.333333, 2: 0.333333 }, confidence: 0.333333 },
          team: { type: 'choice', choice: 'hardware', probabilities: { hardware: 0.5, software: 0.5 }, confidence: 0.5 },
          fire: { type: 'noul', noul: 0.75 },
        },
        usage: { input_tokens: 10, output_tokens: 4 },
      });
      const upstream = lastRequest().body as { messages: { role: string; content: string }[]; response_format: { type: string; json_schema: { schema: { required: string[] } } }; max_tokens: number; reasoning_effort: string; temperature: number };
      expect(upstream.messages[0]!.content).toMatch(/^You are a decision engine/);
      expect(upstream.messages[1]!.content).toContain('1. urgency [score] - How urgent?');
      expect(upstream.response_format.type).toBe('json_schema');
      expect(upstream.response_format.json_schema.schema.required).toEqual(['answers']);
      expect(upstream).toMatchObject({ max_tokens: 4096, reasoning_effort: 'none', temperature: 0 });
    }
  });

  it('retries once on an unusable answer, then fails with structured_output_failed', async () => {
    fake.state.scripted.push('I think the answer is yes.');
    const before = fake.state.requests.length;
    const recovered = await server.call('/v1/decide', { key, body: { state: 's', questions: { fire: questions.fire } } });
    expect(recovered.status).toBe(200);
    expect(fake.state.requests.length - before).toBe(2);
    expect(recovered.json.usage).toEqual({ input_tokens: 20, output_tokens: 8 }); // both attempts are counted

    fake.state.scripted.push('nope', '{"answers":{"fire":{"type":"noul","noul":7}}}');
    const failed = await server.call('/v1/decide', { key, body: { state: 's', questions: { fire: questions.fire } } });
    expect(failed.status).toBe(502);
    expect(failed.json.error).toMatchObject({ code: 'structured_output_failed', type: 'server_error' });
  });

  it('validates the request with the legacy messages and budgets', async () => {
    const bad = await server.call('/v1/decide', { key, body: { state: 's', questions: { q: { type: 'score', instructions: 'x', criteria: ['one'] } } } });
    expect(bad.status).toBe(400);
    expect(bad.json.error).toMatchObject({ type: 'invalid_request_error', message: 'decisions.questions.q: criteria: an ordered list of 2 to 10 levels, low to high' });
    const huge = await server.call('/v1/decide', { key, body: { state: 'word '.repeat(70_000), questions: { fire: questions.fire } } });
    expect(huge.status).toBe(400);
    expect(huge.json.error.type).toBe('invalid_request_error');
    expect(huge.json.error.message).toMatch(/^max_tokens_exceeded: the state plus the longest question is over 32000 tokens/);
  });
});

describe('usage accounting', () => {
  it('records every request with key, model, route, class, timings and tokens, and no bodies by default', async () => {
    const response = await server.call('/v1/chat/completions', { key, body: { ...CHAT, messages: [{ role: 'user', content: 'a private prompt' }] }, ip: '203.0.113.50' });
    const row = requestRow(response.headers['x-moonpie-request-id'] as string)!;
    expect(row).toMatchObject({
      key_id: keyId, user_id: null, model: 'test-model', route: '/v1/chat/completions', kind: 'llm', class: 'interactive', status: 200, stream: 0,
      prompt_tokens: 6, cached_tokens: 4, output_tokens: 3, tokens_per_s: 100, ttft_ms: 12.5, finish_reason: 'length', error: null,
      replica: 'test-model@external', client_ip: '203.0.113.50', request_body: null, response_body: null,
    });
    expect(row.duration_ms).toBeGreaterThan(0);
    expect(row.queue_wait_ms).toBeGreaterThanOrEqual(0);
    const event = server.app.ctx.db.get<Record<string, unknown>>('SELECT * FROM usage_events WHERE request_id = ?', row.id as string);
    expect(event).toMatchObject({ key_id: keyId, kind: 'llm', model: 'test-model', prompt_tokens: 6, cached_tokens: 4, output_tokens: 3, failed: 0 });
    expect(JSON.stringify(server.app.ctx.db.all('SELECT * FROM requests'))).not.toContain('a private prompt');
  });

  it('stores bodies only while logging.store_bodies is on', async () => {
    await server.app.ctx.config.patch({ settings: { logging: { store_bodies: true, body_max_bytes: 200 } } });
    const plain = await server.call('/v1/chat/completions', { key, body: { ...CHAT, messages: [{ role: 'user', content: 'logged prompt' }] } });
    const row = requestRow(plain.headers['x-moonpie-request-id'] as string)!;
    expect(row.request_body).toContain('logged prompt');
    expect(row.response_body).toContain('tok0 tok1 tok2');
    expect((row.response_body as string).length).toBeLessThanOrEqual(200);
    const streamed = await server.call('/v1/chat/completions', { key, body: { ...CHAT, stream: true } });
    expect(requestRow(streamed.headers['x-moonpie-request-id'] as string)!.response_body).toContain('data: {"choices"');
    await server.app.ctx.config.patch({ settings: { logging: { store_bodies: false } } });
    const after = await server.call('/v1/chat/completions', { key, body: CHAT });
    expect(requestRow(after.headers['x-moonpie-request-id'] as string)).toMatchObject({ request_body: null, response_body: null });
    const listed = server.app.ctx.usage.listRequests({ keyId, limit: 5 });
    expect(listed[0]).not.toHaveProperty('request_body');
    expect(listed[0]!.stream).toBe(false);
  });

  it('lowers the class when asked and never raises it above the key', async () => {
    const lowered = await server.call('/v1/chat/completions', { key, body: CHAT, headers: { 'x-moonpie-priority': 'batch' } });
    expect(requestRow(lowered.headers['x-moonpie-request-id'] as string)!.class).toBe('batch');
    const standard = server.createKey({ name: 'standard', priority: 'standard' });
    const raised = await server.call('/v1/chat/completions', { key: standard.key, body: CHAT, headers: { 'x-moonpie-priority': 'interactive' } });
    expect(requestRow(raised.headers['x-moonpie-request-id'] as string)!.class).toBe('standard');
  });
});

describe('web tools', () => {
  it('are off unless enabled, and need the agents scope', async () => {
    const off = await server.call('/v1/tools/web-fetch', { key, body: { url: 'http://pages.test/' } });
    expect(off.status).toBe(403);
    expect(off.json.error.message).toMatch(/turned off/);
    const llmOnly = server.createKey({ name: 'llm only' });
    expect((await server.call('/v1/tools/web-search', { key: llmOnly.key, body: { query: 'x' } })).json.error.code).toBe('scope_denied');
  });

  it('fetch public pages as text and refuse internal addresses, also after a redirect', async () => {
    await server.app.ctx.config.patch({ settings: { web_tools: { enabled: true, search_provider: 'fake', max_fetch_bytes: 1024 } } });
    const page = await server.call('/v1/tools/web-fetch', { key, body: { url: `http://pages.test:${pagesPort}/` } });
    expect(page.status, page.text).toBe(200);
    expect(page.json).toMatchObject({ status: 200, content_type: 'text/html; charset=utf-8', truncated: false, text: 'Hello\nfrom the page' });
    const raw = await server.call('/v1/tools/web-fetch', { key, body: { url: `http://pages.test:${pagesPort}/`, format: 'raw' } });
    expect(raw.json.text).toContain('<h1>Hello</h1>');
    const big = await server.call('/v1/tools/web-fetch', { key, body: { url: `http://pages.test:${pagesPort}/big` } });
    expect(big.json).toMatchObject({ truncated: true });
    expect(big.json.text).toHaveLength(1024);
    expect((await server.call('/v1/tools/web-fetch', { key, body: { url: `http://pages.test:${pagesPort}/binary` } })).status).toBe(400);

    for (const url of ['http://10.0.0.1/', 'http://169.254.169.254/latest/meta-data/', 'http://[::1]:7700/api/keys', 'http://192.168.0.1/', 'http://inside.test/', 'file:///etc/passwd', 'http://unresolvable.test/']) {
      const refused = await server.call('/v1/tools/web-fetch', { key, body: { url } });
      expect(refused.status, url).toBe(400);
      expect(refused.json.error.message, url).toMatch(/^refused to fetch/);
    }
    const redirected = await server.call('/v1/tools/web-fetch', { key, body: { url: `http://pages.test:${pagesPort}/redirect-inside` } });
    expect(redirected.status).toBe(400);
    expect(redirected.json.error.message).toMatch(/private, loopback or link-local/);
  });

  it('search through the configured provider', async () => {
    const found = await server.call('/v1/tools/web-search', { key, body: { query: 'moon pie', max_results: 3 } });
    expect(found.json).toEqual({ query: 'moon pie', provider: 'fake', results: [{ title: 'about moon pie', url: 'https://example.com/', snippet: 'max 3' }] });
    expect((await server.call('/v1/tools/web-search', { key, body: { query: '' } })).status).toBe(400);
    await server.app.ctx.config.patch({ settings: { web_tools: { search_provider: 'missing' } } });
    expect((await server.call('/v1/tools/web-search', { key, body: { query: 'x' } })).status).toBe(503);
  });
});

describe('streams and the client', () => {
  it('delivers events as they are produced, not at the end', async () => {
    const stream = openStream(server.port, '/v1/chat/completions', { key, body: { ...CHAT, max_tokens: 6, stream: true, fake_delay_ms: 60 } });
    await stream.headers;
    await waitFor(() => stream.text().includes('"content":"tok0"'), 3000, 'the first token');
    expect(stream.text()).not.toContain('tok5');
    expect(stream.text()).not.toContain('[DONE]');
    const full = await stream.done;
    expect(full).toContain('tok5');
    expect(full.endsWith('data: [DONE]\n\n')).toBe(true);
  });
});
