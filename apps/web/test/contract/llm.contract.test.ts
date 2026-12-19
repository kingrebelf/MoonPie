/**
 * Every mock route of the LLM area (ARCHITECTURE section 6), checked against the real contract: shared zod schemas
 * where they exist (`Health`, `ActiveModel`, `Batch`, `BatchResult`), mirrors of `src/api/openai.ts` for the rest.
 * With `MOONPIE_LIVE_URL` set, the last block runs the same schemas against a real server (see `live.ts`).
 */
import { describe, expect, test } from 'vitest';
import { z } from 'zod';
import { ActiveModelSchema, BatchResultSchema, BatchSchema, HEADER_QUEUE_POSITION, HEADER_REQUEST_ID, HealthSchema } from '@moonpie/shared';
import { mapChatSse, newChatStreamState } from '../../src/api/chat-stream';
import { LLM_DEFS, llmQueues } from '../../src/api/mock/routes-llm';
import { guard } from '../../src/api/mock';
import { queuePositionFromComment, parseSSE } from '../../src/api/sse';
import type { SseMessage } from '../../src/api/sse';
import type { ChatStreamEvent } from '../../src/api/openai';
import { conforms, harness, mockState } from './harness';
import { LIVE_URL, liveEnabled, liveSession } from './live';
import {
  AnthropicErrorSchema, AnthropicMessageSchema, ChatChunkSchema, ChatCompletionSchema, CompletionSchema, DecideResultSchema, LlmModelInfoSchema, LlmModelListSchema,
  MoonPieErrorSchema, OpenAiErrorSchema, ResponsesResultSchema, TokenCountSchema, WebFetchResultSchema, WebSearchResultSchema,
} from './schemas/llm';

const MODEL = 'qwen3.8-27b';
const chat = (extra: Record<string, unknown> = {}): Record<string, unknown> => ({ model: MODEL, messages: [{ role: 'user', content: 'Say hello.' }], max_tokens: 12, reasoning_effort: 'none', ...extra });
const BatchListSchema = z.strictObject({ object: z.literal('list'), data: z.array(BatchSchema.strict()) });

/** Check every `data:` line of a chat stream and return the client events it maps to. */
function readChatStream(messages: SseMessage[]): { events: ChatStreamEvent[]; done: boolean } {
  const state = newChatStreamState();
  const events: ChatStreamEvent[] = [];
  for (const m of messages) {
    if (m.comment === null && m.data !== '[DONE]') conforms(ChatChunkSchema, JSON.parse(m.data), 'chat chunk');
    events.push(...mapChatSse(m, state));
  }
  return { events, done: state.done };
}

describe('llm contract: models and health', () => {
  test('GET /v1/models and /v1/models/{id}', async () => {
    const h = harness();
    const list = conforms(LlmModelListSchema, await h.json('/v1/models'), 'model list');
    // The server's own models, then the frontier CLIs (their own entries; /v1/models/{id} is for the server's models).
    expect(list.data.filter((m) => !m.frontier).map((m) => m.id)).toEqual(LLM_DEFS.map((m) => m.id));
    expect(list.data.filter((m) => m.frontier).every((m) => m.engine === 'frontier-cli')).toBe(true);
    for (const m of list.data.filter((x) => !x.frontier)) conforms(LlmModelInfoSchema, await h.json(`/v1/models/${m.id}`), `model ${m.id}`);
    // an alias resolves to its model
    const alias = list.data[0]?.aliases[0] ?? '';
    expect(conforms(LlmModelInfoSchema, await h.json(`/v1/models/${alias}`), 'model by alias').id).toBe(list.data[0]?.id);
    const missing = conforms(OpenAiErrorSchema, await h.json('/v1/models/nope', { status: 404 }), 'unknown model');
    expect(missing.error).toMatchObject({ code: 'model_not_found', param: 'model', type: 'not_found_error' });
  });

  test('GET /v1/active-model, /health and /api/health', async () => {
    const h = harness();
    const active = conforms(ActiveModelSchema.strict(), await h.json('/v1/active-model'), 'active model');
    expect(active.name).toBe(MODEL);
    for (const path of ['/health', '/api/health']) expect(conforms(HealthSchema.strict(), await h.json(path), path).model).toBe(MODEL);
  });

  test('the auth layer in front of the routes: 401 signed out, 403 for a viewer, in the dialect of the route', () => {
    harness();
    mockState.user = null;
    expect(guard('GET', '/health')).toBeNull();
    expect(guard('GET', '/v1/active-model')).toBeNull();
    expect(guard('GET', '/v1/models')?.status).toBe(401);
    mockState.user = { id: 'usr_viewer', username: 'viewer', role: 'viewer', totp_enabled: false, created_at: 0, last_login_at: null, disabled: false, must_change_password: false, email: null, email_verified_at: null, backup_codes_left: 0 };
    for (const [method, path] of [['GET', '/v1/models'], ['POST', '/v1/chat/completions'], ['POST', '/v1/decide'], ['GET', '/v1/batches']] as const) expect(guard(method, path)?.status, path).toBe(403);
    mockState.user = { ...mockState.user, id: 'usr_operator', username: 'operator', role: 'operator' };
    for (const [method, path] of [['GET', '/v1/models'], ['POST', '/v1/chat/completions'], ['POST', '/v1/messages'], ['POST', '/v1/decide'], ['POST', '/v1/tools/web-search']] as const) expect(guard(method, path), path).toBeNull();
  });
});

describe('llm contract: generation', () => {
  test('POST /v1/chat/completions, complete answer', async () => {
    const h = harness();
    const res = await h.call('POST', '/v1/chat/completions', chat());
    expect(res.status).toBe(200);
    expect(res.headers.get(HEADER_QUEUE_POSITION)).toBe('0');
    expect(res.headers.get(HEADER_REQUEST_ID)).toMatch(/^req_/);
    const body = conforms(ChatCompletionSchema, await res.json(), 'chat completion');
    expect(body.model).toBe(MODEL);
    expect(body.choices[0]?.message.reasoning_content).toBeUndefined();
    expect(body.usage.total_tokens).toBe(body.usage.prompt_tokens + body.usage.completion_tokens);

    const thinking = conforms(ChatCompletionSchema, await h.json('/v1/chat/completions', { body: chat({ reasoning_effort: 'high' }) }), 'chat completion with thinking');
    expect(thinking.choices[0]?.message.reasoning_content?.length).toBeGreaterThan(0);
    // the words the router maps to "none" turn thinking off as well
    for (const off of ['off', 'minimal', 'disabled']) expect(conforms(ChatCompletionSchema, await h.json('/v1/chat/completions', { body: chat({ reasoning_effort: off }) }), off).choices[0]?.message.reasoning_content).toBeUndefined();
  });

  test('POST /v1/chat/completions, stream: chunks, usage with timings, [DONE]', async () => {
    const h = harness();
    const messages = await h.sse('/v1/chat/completions', 200, { body: chat({ stream: true, stream_options: { include_usage: true } }) });
    expect(messages[messages.length - 1]?.data).toBe('[DONE]');
    const { events, done } = readChatStream(messages);
    expect(done).toBe(true);
    expect(events.some((e) => e.type === 'reasoning')).toBe(false);
    expect(events.filter((e) => e.type === 'content').length).toBeGreaterThan(0);
    const usage = events.find((e) => e.type === 'usage');
    expect(usage).toMatchObject({ type: 'usage' });
    if (usage?.type === 'usage') {
      expect(usage.completion_tokens).toBeGreaterThan(0);
      expect(usage.tokens_per_s).toBeGreaterThan(0);
      expect(usage.prompt_tokens_per_s).toBeGreaterThan(0);
      expect(usage.prompt_tokens).toBeGreaterThanOrEqual(usage.cached_tokens);
    }
    expect(events[events.length - 1]).toEqual({ type: 'done', finish_reason: 'length' });
    // the last content chunk before the usage chunk carries the finish reason, the usage chunk has no choices
    const chunks = messages.filter((m) => m.comment === null && m.data !== '[DONE]').map((m) => JSON.parse(m.data) as { choices: unknown[]; usage?: unknown });
    expect(chunks[chunks.length - 1]).toMatchObject({ choices: [] });
    expect(chunks[chunks.length - 1]?.usage).toBeDefined();
  });

  test('a stream without stream_options.include_usage carries no usage chunk', async () => {
    const h = harness();
    const messages = await h.sse('/v1/chat/completions', 200, { body: chat({ stream: true }) });
    expect(messages.filter((m) => m.comment === null && m.data !== '[DONE]').every((m) => (JSON.parse(m.data) as { usage?: unknown }).usage === undefined)).toBe(true);
  });

  test('thinking streams as reasoning_content before the answer', async () => {
    const h = harness();
    const messages = await h.sse('/v1/chat/completions', 12, { body: chat({ stream: true, reasoning_effort: 'high', max_tokens: 400 }) });
    const { events } = readChatStream(messages);
    expect(events.find((e) => e.type === 'reasoning' || e.type === 'content')?.type).toBe('reasoning');
  });

  test('a busy model queues the next request: position in the header, then `: queue N` comments', async () => {
    const h = harness();
    const slots = LLM_DEFS.find((m) => m.id === MODEL)?.slots ?? 0;
    const open = (): Promise<Response> => h.call('POST', '/v1/chat/completions', chat({ stream: true, reasoning_effort: 'high', max_tokens: 4000 }));
    const running = await Promise.all(Array.from({ length: slots }, open));
    for (const r of running) expect(r.headers.get(HEADER_QUEUE_POSITION)).toBe('0');
    // start reading the running streams so they hold their slots
    const readers = running.map((r) => r.body?.getReader());
    await Promise.all(readers.map((r) => r?.read()));
    expect(llmQueues.get(MODEL)).toMatchObject({ busy: slots });

    const waiting = await h.call('POST', '/v1/chat/completions', chat({ stream: true }));
    expect(waiting.status).toBe(200);
    expect(waiting.headers.get(HEADER_QUEUE_POSITION)).toBe('1');
    const seen: SseMessage[] = [];
    const ac = new AbortController();
    const consume = (async () => {
      for await (const m of parseSSE(waiting.body as ReadableStream<Uint8Array>, ac.signal)) {
        seen.push(m);
        if (m.data === '[DONE]') break;
      }
    })();
    await new Promise((r) => setTimeout(r, 150));
    expect(queuePositionFromComment(seen[0]?.comment ?? null)).toBe(1);
    expect(llmQueues.get(MODEL)?.waiting.length).toBe(1);
    // a client that leaves frees its slot; the waiter takes it and answers
    await readers[0]?.cancel();
    await consume;
    expect(seen.some((m) => m.comment === null && m.data !== '[DONE]')).toBe(true);
    for (const r of readers.slice(1)) await r?.cancel();
    await new Promise((r) => setTimeout(r, 20));
    expect(llmQueues.get(MODEL)).toMatchObject({ busy: 0, waiting: [] });
  });

  test('errors of the chat route use the OpenAI shape', async () => {
    const h = harness();
    expect(conforms(OpenAiErrorSchema, await h.json('/v1/chat/completions', { body: chat({ model: 'nope' }), status: 404 }), 'unknown model').error).toMatchObject({ code: 'model_not_found', param: 'model' });
    expect(conforms(OpenAiErrorSchema, await h.json('/v1/chat/completions', { body: { model: MODEL, messages: [] }, status: 400 }), 'no messages').error.code).toBe('invalid_request');
  });

  test('POST /v1/completions, /v1/responses, /v1/embeddings', async () => {
    const h = harness();
    conforms(CompletionSchema, await h.json('/v1/completions', { body: { model: MODEL, prompt: 'Hi', max_tokens: 8 } }), 'completion');
    const resp = conforms(ResponsesResultSchema, await h.json('/v1/responses', { body: { model: MODEL, input: 'Hi', max_output_tokens: 16, reasoning: { effort: 'none' } } }), 'response');
    expect(resp.output.map((o) => o.type)).toEqual(['message']);
    // neither mock model is an embeddings model, which the real router refuses in exactly these words
    const e = conforms(OpenAiErrorSchema, await h.json('/v1/embeddings', { body: { model: MODEL, input: 'Hi' }, status: 400 }), 'embeddings refusal');
    expect(e.error.message).toBe(`embeddings are not enabled for the model ${MODEL}`);
  });

  test('POST /v1/messages and /v1/messages/count_tokens (Anthropic shapes)', async () => {
    const h = harness();
    const msg = conforms(AnthropicMessageSchema, await h.json('/v1/messages', { body: { model: MODEL, max_tokens: 16, messages: [{ role: 'user', content: 'Hi' }], thinking: { type: 'disabled' } } }), 'message');
    expect(msg.content.map((c) => c.type)).toEqual(['text']);
    expect(conforms(TokenCountSchema, await h.json('/v1/messages/count_tokens', { body: { model: MODEL, messages: [{ role: 'user', content: 'Hi' }] } }), 'token count').input_tokens).toBeGreaterThan(0);
    conforms(AnthropicErrorSchema, await h.json('/v1/messages', { body: { model: 'nope', max_tokens: 4, messages: [{ role: 'user', content: 'x' }] }, status: 404 }), 'unknown model');
    conforms(AnthropicErrorSchema, await h.json('/v1/messages', { body: { model: MODEL, max_tokens: 4, messages: [] }, status: 400 }), 'no messages');
  });
});

describe('llm contract: decisions, batches, web tools', () => {
  test('POST /v1/decide and /v1/systemone', async () => {
    const h = harness();
    const body = {
      state: { door: 'open', light: 'off' },
      questions: {
        open: { type: 'noul', instructions: 'Is the door open?' },
        next: { type: 'choice', instructions: 'What should happen next?', criteria: { close: 'Close the door', wait: null } },
        risk: { type: 'score', instructions: 'How risky is this?', criteria: ['none', 'some', 'high'] },
      },
    };
    for (const path of ['/v1/decide', '/v1/systemone']) {
      const r = conforms(DecideResultSchema, await h.json(path, { body }), path);
      expect(Object.keys(r.answers).sort()).toEqual(['next', 'open', 'risk']);
      const next = r.answers['next'];
      if (next?.type === 'choice') {
        expect(Object.keys(next.probabilities).sort()).toEqual(['close', 'wait']);
        expect(Object.values(next.probabilities).reduce((a, b) => a + b, 0)).toBeCloseTo(1, 2);
      } else throw new Error('next is not a choice answer');
      const risk = r.answers['risk'];
      if (risk?.type === 'score') expect(risk.legend).toEqual(['none', 'some', 'high']);
      else throw new Error('risk is not a score answer');
    }
    expect(conforms(OpenAiErrorSchema, await h.json('/v1/decide', { body: { questions: {} }, status: 400 }), 'no state').error.message).toBe('decisions: missing required field state');
    expect(conforms(OpenAiErrorSchema, await h.json('/v1/decide', { body: { state: 'x', questions: { q: { type: 'maybe', instructions: 'i' } } }, status: 400 }), 'bad type').error.message).toContain('decisions.questions.q');
  });

  test('batches: list, create, get, results, cancel', async () => {
    const h = harness();
    const list = conforms(BatchListSchema, await h.json('/v1/batches'), 'batch list');
    expect(list.data.length).toBeGreaterThan(0);
    const made = conforms(BatchSchema.strict(), await h.json('/v1/batches', { body: { requests: [{ custom_id: 'a', body: chat() }, { body: chat() }], metadata: { name: 'two' } } }), 'created batch');
    expect(made).toMatchObject({ status: 'queued', request_counts: { total: 2, pending: 2 }, metadata: { name: 'two' } });
    conforms(BatchSchema.strict(), await h.json(`/v1/batches/${made.id}`), 'batch');
    const results = conforms(z.strictObject({ object: z.literal('list'), data: z.array(BatchResultSchema.strict()) }), await h.json(`/v1/batches/${made.id}/results`), 'batch results');
    expect(results.data.map((r) => r.custom_id)).toEqual(['a', null]);
    expect(['cancelling', 'cancelled', 'completed']).toContain(conforms(BatchSchema.strict(), await h.json(`/v1/batches/${made.id}/cancel`, { method: 'POST' }), 'cancelled batch').status);
    for (const b of list.data) for (const r of conforms(z.strictObject({ object: z.literal('list'), data: z.array(BatchResultSchema.strict()) }), await h.json(`/v1/batches/${b.id}/results`), 'seeded results').data) expect(r.index).toBeGreaterThanOrEqual(0);
    conforms(OpenAiErrorSchema, await h.json('/v1/batches', { body: { requests: [] }, status: 400 }), 'empty batch');
    conforms(OpenAiErrorSchema, await h.json('/v1/batches/batch_nope', { status: 404 }), 'unknown batch');
    expect(conforms(BatchListSchema, await harness({ empty: true }).json('/v1/batches'), 'empty batch list').data).toEqual([]);
  });

  test('POST /v1/tools/web-search and /v1/tools/web-fetch', async () => {
    const h = harness();
    const search = conforms(WebSearchResultSchema, await h.json('/v1/tools/web-search', { body: { query: 'moon pie recipe', max_results: 3 } }), 'web search');
    expect(search.results).toHaveLength(3);
    conforms(WebFetchResultSchema, await h.json('/v1/tools/web-fetch', { body: { url: 'https://example.com/a' } }), 'web fetch');
    conforms(MoonPieErrorSchema, await h.json('/v1/tools/web-search', { body: { query: '' }, status: 400 }), 'empty query');
    conforms(MoonPieErrorSchema, await h.json('/v1/tools/web-fetch', { body: { url: 'http://127.0.0.1/' }, status: 400 }), 'loopback fetch');
  });
});

describe.skipIf(!liveEnabled)(`llm contract against ${LIVE_URL || 'a real server'}`, () => {
  test('models, health, a complete answer, a stream, decisions and batches match the same schemas', async () => {
    const live = await liveSession();
    const list = conforms(LlmModelListSchema, await live.json('/v1/models'), 'live model list');
    const model = list.data[0]?.id ?? '';
    conforms(LlmModelInfoSchema, await live.json(`/v1/models/${model}`), 'live model');
    conforms(ActiveModelSchema.strict(), await live.json('/v1/active-model'), 'live active model');
    conforms(HealthSchema.strict(), await live.json('/health'), 'live health');
    expect(conforms(OpenAiErrorSchema, await live.json('/v1/models/nope', { status: 404 }), 'live unknown model').error.code).toBe('model_not_found');

    const body = { model, messages: [{ role: 'user', content: 'Say hi.' }], max_tokens: 8, reasoning_effort: 'none' };
    const res = await live.call('POST', '/v1/chat/completions', body);
    expect(res.headers.get(HEADER_QUEUE_POSITION)).toMatch(/^\d+$/);
    const done = conforms(ChatCompletionSchema, await res.json(), 'live chat completion');
    expect(done.choices[0]?.message.reasoning_content ?? '').toBe('');

    const stream = await live.call('POST', '/v1/chat/completions', { ...body, stream: true, stream_options: { include_usage: true } });
    const messages: SseMessage[] = [];
    for await (const m of parseSSE(stream.body as ReadableStream<Uint8Array>)) messages.push(m);
    const { events, done: finished } = readChatStream(messages);
    expect(finished).toBe(true);
    expect(events.find((e) => e.type === 'usage')).toMatchObject({ type: 'usage' });

    conforms(AnthropicMessageSchema, await live.json('/v1/messages', { body: { model, max_tokens: 8, messages: [{ role: 'user', content: 'Hi' }], thinking: { type: 'disabled' } } }), 'live message');
    conforms(TokenCountSchema, await live.json('/v1/messages/count_tokens', { body: { model, messages: [{ role: 'user', content: 'Hi' }] } }), 'live token count');
    conforms(DecideResultSchema, await live.json('/v1/decide', { body: { state: 'The door is open.', questions: { open: { type: 'noul', instructions: 'Is the door open?' } } } }), 'live decision');
    conforms(BatchListSchema, await live.json('/v1/batches'), 'live batch list');
  }, 60_000);
});
