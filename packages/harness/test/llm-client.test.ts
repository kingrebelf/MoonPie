import http from 'node:http';
import type { AddressInfo } from 'node:net';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { LlmClient, LlmError, parseQueuePosition, parseRetryAfter, toWireMessages, type LlmStreamEvent } from '../src/llm/client.js';
import type { ChatMessage } from '../src/types.js';
import { FakeLlmServer } from './helpers/fake-llm.js';

let server: FakeLlmServer;
beforeEach(async () => {
  server = await new FakeLlmServer().start();
});
afterEach(async () => {
  await server.close();
});

const client = (extra: Partial<ConstructorParameters<typeof LlmClient>[0]> = {}) => new LlmClient({ baseUrl: server.url, model: 'test-model', retry: { baseDelayMs: 10, maxDelayMs: 200 }, ...extra });
const hello: ChatMessage[] = [{ role: 'user', content: 'hello' }];

describe('LlmClient streaming', () => {
  it('assembles text, reasoning, usage and sends a correct request', async () => {
    server.enqueue({ content: 'Hello there, friend.', reasoning: 'thinking hard', usage: { prompt_tokens: 12, completion_tokens: 7, cached_tokens: 5 } });
    const events: LlmStreamEvent[] = [];
    const res = await client({ apiKey: 'sk-test', temperature: 0.2, topP: 0.9, maxTokens: 99, extraBody: { top_k: 20 }, headers: { 'x-custom': 'yes' } }).stream({
      messages: [{ role: 'system', content: 'sys' }, ...hello],
      tools: [{ type: 'function', function: { name: 'read', description: 'Read', parameters: { type: 'object', properties: {} } } }],
      onEvent: (e) => events.push(e),
    });
    expect(res).toMatchObject({ content: 'Hello there, friend.', reasoning: 'thinking hard', toolCalls: [], finishReason: 'stop', usageEstimated: false });
    expect(res.usage).toEqual({ promptTokens: 12, completionTokens: 7, cachedTokens: 5, totalTokens: 19, requests: 1 });
    expect(events.filter((e) => e.type === 'text_delta').map((e) => (e as { text: string }).text).join('')).toBe('Hello there, friend.');
    expect(events.filter((e) => e.type === 'thinking_delta').map((e) => (e as { text: string }).text).join('')).toBe('thinking hard');
    const req = server.requests[0]!;
    expect(req.headers.authorization).toBe('Bearer sk-test');
    expect(req.headers['x-custom']).toBe('yes');
    expect(req.body).toMatchObject({ model: 'test-model', stream: true, stream_options: { include_usage: true }, temperature: 0.2, top_p: 0.9, max_tokens: 99, top_k: 20, tool_choice: 'auto', parallel_tool_calls: true });
    expect(req.body.tools).toHaveLength(1);
  });

  it('assembles parallel tool calls streamed in fragments', async () => {
    server.enqueue({ toolCalls: [{ name: 'read', arguments: { path: 'a.txt' }, id: 'call_a' }, { name: 'grep', arguments: { pattern: 'x', path: 'src' }, id: 'call_b' }] });
    const res = await client().stream({ messages: hello });
    expect(res.finishReason).toBe('tool_calls');
    expect(res.toolCalls).toEqual([
      { id: 'call_a', type: 'function', function: { name: 'read', arguments: '{"path":"a.txt"}' } },
      { id: 'call_b', type: 'function', function: { name: 'grep', arguments: '{"pattern":"x","path":"src"}' } },
    ]);
    expect(res.toolCallsFromText).toBe(false);
  });

  it('recovers tool calls written as text and hides the markup from text deltas', async () => {
    server.enqueue({ content: 'I will check.\n<tool_call>\n{"name": "ls", "arguments": {"path": "."}}\n</tool_call>', chunkSize: 5 });
    let visible = '';
    const res = await client().stream({ messages: hello, onEvent: (e) => e.type === 'text_delta' && (visible += e.text) });
    expect(res.toolCallsFromText).toBe(true);
    expect(res.toolCalls).toHaveLength(1);
    expect(res.toolCalls[0]!.function).toEqual({ name: 'ls', arguments: '{"path":"."}' });
    expect(res.content.trim()).toBe('I will check.');
    expect(visible).not.toContain('tool_call');
    expect(res.finishReason).toBe('tool_calls');
  });

  it('moves inline <think> blocks into reasoning', async () => {
    server.enqueue({ content: '<think>let me think</think>\nThe answer is 4.', chunkSize: 3 });
    const res = await client().stream({ messages: hello });
    expect(res.reasoning).toBe('let me think');
    expect(res.content).toBe('The answer is 4.');
  });

  it('estimates usage when the server does not report it', async () => {
    server.enqueue({ content: 'x'.repeat(70), usage: null });
    const res = await client().stream({ messages: hello });
    expect(res.usageEstimated).toBe(true);
    expect(res.usage.completionTokens).toBe(20);
    expect(res.usage.promptTokens).toBeGreaterThan(0);
  });

  it('surfaces queue position from SSE comments and the response header', async () => {
    server.enqueue({ content: 'ok', comments: ['queue position=3', 'keep-alive', 'queue position=1'], headers: { 'x-moonpie-queue-position': '4' } });
    const positions: number[] = [];
    await client().stream({ messages: hello, onEvent: (e) => e.type === 'queue_position' && positions.push(e.position) });
    expect(positions).toEqual([4, 3, 1]);
  });

  it('parses queue positions and Retry-After values', () => {
    expect(parseQueuePosition('queue position=3')).toBe(3);
    expect(parseQueuePosition(' queue_position: 12 ')).toBe(12);
    expect(parseQueuePosition('{"position": 2}')).toBe(2);
    expect(parseQueuePosition('keep-alive')).toBeNull();
    expect(parseQueuePosition('')).toBeNull();
    expect(parseRetryAfter('2')).toBe(2000);
    expect(parseRetryAfter('0.5')).toBe(500);
    expect(parseRetryAfter(new Date(10_000).toUTCString(), 4000)).toBe(6000);
    expect(parseRetryAfter('soon')).toBeNull();
    expect(parseRetryAfter(null)).toBeNull();
  });
});

describe('LlmClient errors and retries', () => {
  it('retries 5xx and 429 with backoff and reports each retry', async () => {
    server.enqueue({ status: 503 }, { status: 429 }, { status: 500 }, { content: 'finally' });
    const retries: number[] = [];
    const res = await client().stream({ messages: hello, onEvent: (e) => e.type === 'retry' && retries.push(e.attempt) });
    expect(res.content).toBe('finally');
    expect(retries).toEqual([1, 2, 3]);
    expect(server.requests).toHaveLength(4);
  });

  it('honours Retry-After', async () => {
    server.enqueue({ status: 429, headers: { 'retry-after': '0.3' } }, { content: 'ok' });
    const delays: number[] = [];
    const started = Date.now();
    await client({ retry: { baseDelayMs: 1, maxDelayMs: 5000 } }).stream({ messages: hello, onEvent: (e) => e.type === 'retry' && delays.push(e.delayMs) });
    expect(delays).toEqual([300]);
    expect(Date.now() - started).toBeGreaterThanOrEqual(280);
  });

  it('gives up after maxRetries with the last error', async () => {
    server.enqueue({ status: 502 }, { status: 502 }, { status: 502 });
    const err = await client({ retry: { maxRetries: 2, baseDelayMs: 5 } }).stream({ messages: hello }).catch((e) => e);
    expect(err).toBeInstanceOf(LlmError);
    expect(err).toMatchObject({ code: 'http', status: 502, retryable: true });
    expect(server.requests).toHaveLength(3);
  });

  it('does not retry client errors and exposes the server message', async () => {
    server.enqueue({ status: 400, errorBody: { error: { message: 'tools must be an array' } } });
    const err = await client().stream({ messages: hello }).catch((e) => e);
    expect(err).toMatchObject({ code: 'http', status: 400, retryable: false });
    expect(err.message).toContain('tools must be an array');
    expect(server.requests).toHaveLength(1);
    server.enqueue({ status: 401 });
    expect(await client().stream({ messages: hello }).catch((e) => e.status)).toBe(401);
  });

  it('classifies context overflow', async () => {
    server.enqueue({ status: 400, errorBody: { error: { message: 'the request exceeds the available context size, try increasing it', type: 'exceed_context_size_error' } } });
    const err = await client().stream({ messages: hello }).catch((e) => e);
    expect(err).toMatchObject({ code: 'context_overflow', retryable: false });
  });

  it('retries when the server is unreachable, then fails with a network error', async () => {
    const dead = new LlmClient({ baseUrl: 'http://127.0.0.1:1/v1', model: 'm', retry: { maxRetries: 2, baseDelayMs: 5 } });
    const retries: string[] = [];
    const err = await dead.stream({ messages: hello, onEvent: (e) => e.type === 'retry' && retries.push(e.reason) }).catch((e) => e);
    expect(err).toMatchObject({ code: 'network', retryable: true });
    expect(retries).toHaveLength(2);
    expect(retries[0]).toMatch(/ECONNREFUSED|Network error/);
  });

  it('retries a connection dropped before any output, but not after output was shown', async () => {
    server.enqueue({ content: 'abc', dropAfterChunks: 1, chunkSize: 100 }, { content: 'second try' });
    const err = await client().stream({ messages: hello }).catch((e) => e);
    expect(err).toBeInstanceOf(LlmError);
    expect(err.code).toBe('network');
    expect(err.partial).toEqual({ content: 'abc', reasoning: '' });
    expect(server.requests).toHaveLength(1);
  });

  it('aborts mid-stream promptly and reports the partial text', async () => {
    server.enqueue({ content: 'one two three four five six seven eight nine ten', chunkSize: 4, chunkDelayMs: 40 });
    const controller = new AbortController();
    let seen = '';
    const p = client().stream({
      messages: hello,
      signal: controller.signal,
      onEvent: (e) => {
        if (e.type !== 'text_delta') return;
        seen += e.text;
        if (seen.length >= 8) controller.abort('user pressed stop');
      },
    });
    const started = Date.now();
    const err = await p.catch((e) => e);
    expect(err).toMatchObject({ code: 'aborted', message: 'user pressed stop' });
    expect(err.partial.content).toBe(seen);
    expect(Date.now() - started).toBeLessThan(1500);
    expect(server.requests).toHaveLength(1);
  });

  it('aborts while waiting for the first byte and while waiting to retry', async () => {
    server.enqueue({ content: 'late', delayMs: 5000 });
    const c1 = new AbortController();
    setTimeout(() => c1.abort(), 50);
    expect(await client().stream({ messages: hello, signal: c1.signal }).catch((e) => e.code)).toBe('aborted');

    server.enqueue({ status: 503, headers: { 'retry-after': '30' } });
    const c2 = new AbortController();
    const p = client({ retry: { maxDelayMs: 60_000 } }).stream({ messages: hello, signal: c2.signal, onEvent: (e) => e.type === 'retry' && c2.abort() });
    const started = Date.now();
    expect(await p.catch((e) => e.code)).toBe('aborted');
    expect(Date.now() - started).toBeLessThan(1000);
    expect(await client().stream({ messages: hello, signal: AbortSignal.abort() }).catch((e) => e.code)).toBe('aborted');
  });

  it('times out an idle stream and retries', async () => {
    server.enqueue({ hang: true }, { content: 'recovered' });
    const res = await client({ idleTimeoutMs: 150 }).stream({ messages: hello });
    expect(res.content).toBe('recovered');
    expect(server.requests).toHaveLength(2);
  });

  it('reports an in-stream error object', async () => {
    const raw = http.createServer((_req, res) => {
      res.writeHead(200, { 'content-type': 'text/event-stream' });
      res.end('data: {"error":{"message":"slot unavailable"}}\n\n');
    });
    await new Promise<void>((r) => raw.listen(0, '127.0.0.1', r));
    const c = new LlmClient({ baseUrl: `http://127.0.0.1:${(raw.address() as AddressInfo).port}/v1`, model: 'm', retry: { maxRetries: 0 } });
    const err = await c.stream({ messages: hello }).catch((e) => e);
    expect(err).toMatchObject({ code: 'stream' });
    expect(err.message).toContain('slot unavailable');
    raw.close();
  });

  it('accepts a non-streaming JSON completion from servers that ignore stream:true', async () => {
    const raw = http.createServer((_req, res) => {
      res.writeHead(200, { 'content-type': 'application/json' });
      res.end(JSON.stringify({ choices: [{ message: { role: 'assistant', content: 'plain json', tool_calls: [{ id: 'c1', type: 'function', function: { name: 'ls', arguments: { path: '.' } } }] }, finish_reason: 'tool_calls' }], usage: { prompt_tokens: 3, completion_tokens: 2 } }));
    });
    await new Promise<void>((r) => raw.listen(0, '127.0.0.1', r));
    const c = new LlmClient({ baseUrl: `http://127.0.0.1:${(raw.address() as AddressInfo).port}/v1/`, model: 'm' });
    const res = await c.stream({ messages: hello });
    expect(res.content).toBe('plain json');
    expect(res.toolCalls[0]!.function).toEqual({ name: 'ls', arguments: '{"path":"."}' });
    expect(res.usage.totalTokens).toBe(5);
    raw.close();
  });

  it('limits concurrent requests and reports the client-side queue position', async () => {
    server.responder = () => ({ content: 'ok', delayMs: 80 });
    const c = client({ maxConcurrentRequests: 2 });
    const positions: number[] = [];
    await Promise.all(Array.from({ length: 6 }, () => c.stream({ messages: hello, onEvent: (e) => e.type === 'queue_position' && e.source === 'client' && positions.push(e.position) })));
    expect(server.maxActive).toBe(2);
    expect(Math.max(...positions)).toBe(4);
  });
});

describe('toWireMessages', () => {
  it('strips harness metadata and reasoning, and keeps tool call structure', () => {
    const wire = toWireMessages(
      [
        { role: 'system', content: 'sys' },
        { role: 'user', content: 'hi', meta: { id: 'm1', synthetic: 'steer' } },
        { role: 'assistant', content: null, reasoning_content: 'secret thoughts', tool_calls: [{ id: 'c1', type: 'function', function: { name: 'read', arguments: '' } }], meta: { id: 'm2' } },
        { role: 'tool', tool_call_id: 'c1', name: 'read', content: '', meta: { isError: true } },
      ],
      { supportsImages: true },
    );
    expect(wire).toEqual([
      { role: 'system', content: 'sys' },
      { role: 'user', content: 'hi' },
      { role: 'assistant', content: '', tool_calls: [{ id: 'c1', type: 'function', function: { name: 'read', arguments: '{}' } }] },
      { role: 'tool', tool_call_id: 'c1', content: '(no output)' },
    ]);
  });

  it('moves tool images into one user message after the run of tool results', () => {
    const wire = toWireMessages(
      [
        { role: 'assistant', content: null, tool_calls: [{ id: 'a', type: 'function', function: { name: 'read', arguments: '{}' } }, { id: 'b', type: 'function', function: { name: 'computer', arguments: '{}' } }] },
        { role: 'tool', tool_call_id: 'a', name: 'read', content: 'Image file', images: [{ mimeType: 'image/png', data: 'AAAA' }] },
        { role: 'tool', tool_call_id: 'b', name: 'computer', content: 'Screenshot', images: [{ mimeType: 'image/jpeg', data: 'BBBB' }] },
        { role: 'assistant', content: 'I see them.' },
      ],
      { supportsImages: true },
    );
    expect(wire.map((m) => m.role)).toEqual(['assistant', 'tool', 'tool', 'user', 'assistant']);
    expect(wire[1]!.content).toBe('Image file');
    const parts = wire[3]!.content as { type: string; image_url?: { url: string } }[];
    expect(parts.map((p) => p.type)).toEqual(['text', 'image_url', 'image_url']);
    expect(parts[1]!.image_url!.url).toBe('data:image/png;base64,AAAA');
  });

  it('replaces images with a note for models without vision', () => {
    const wire = toWireMessages(
      [
        { role: 'user', content: [{ type: 'text', text: 'look' }, { type: 'image_url', image_url: { url: 'data:image/png;base64,AAAA' } }] },
        { role: 'assistant', content: null, tool_calls: [{ id: 'a', type: 'function', function: { name: 'read', arguments: '{}' } }] },
        { role: 'tool', tool_call_id: 'a', content: 'Image file', images: [{ mimeType: 'image/png', data: 'AAAA' }] },
      ],
      { supportsImages: false },
    );
    expect(JSON.stringify(wire)).not.toContain('AAAA');
    expect(wire[0]!.content).toContain('image omitted');
    expect(wire[2]!.content).toContain('1 image(s) omitted');
    expect(wire).toHaveLength(3);
  });
});
