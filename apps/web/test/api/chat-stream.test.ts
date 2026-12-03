import { describe, expect, it } from 'vitest';
import { finishChatStream, mapChatSse, newChatStreamState } from '../../src/api/chat-stream';
import { ApiError } from '../../src/api/http';
import { SseDecoder } from '../../src/api/sse';
import type { ChatStreamEvent } from '../../src/api/types';

function run(sseText: string): ChatStreamEvent[] {
  const d = new SseDecoder();
  const state = newChatStreamState();
  const out: ChatStreamEvent[] = [];
  let t = 1000;
  for (const m of d.push(sseText)) out.push(...mapChatSse(m, state, () => (t += 500)));
  out.push(...finishChatStream(state));
  return out;
}

const data = (o: unknown): string => `data: ${JSON.stringify(o)}\n\n`;
const chunk = (delta: unknown, finish_reason: string | null = null): string =>
  data({ id: 'c1', object: 'chat.completion.chunk', created: 1, model: 'm', choices: [{ index: 0, delta, finish_reason }] });

describe('mapChatSse', () => {
  it('maps queue comments, reasoning, content, usage and done', () => {
    const events = run(
      ': queue 2\n\n: queue 1\n\n: keep-alive\n\n' +
        chunk({ role: 'assistant', content: '' }) +
        chunk({ reasoning_content: 'Think. ' }) +
        chunk({ reasoning_content: 'More.' }) +
        chunk({ content: 'Hello' }) +
        chunk({ content: ' world' }) +
        chunk({}, 'stop') +
        data({ id: 'c1', object: 'chat.completion.chunk', created: 1, model: 'm', choices: [], usage: { prompt_tokens: 20, completion_tokens: 9, total_tokens: 29, prompt_tokens_details: { cached_tokens: 12 } }, timings: { cache_n: 12, prompt_n: 8, prompt_per_second: 1750, predicted_n: 9, predicted_per_second: 51.5 } }) +
        'data: [DONE]\n\n',
    );
    expect(events).toEqual([
      { type: 'queue', position: 2 },
      { type: 'queue', position: 1 },
      { type: 'reasoning', delta: 'Think. ' },
      { type: 'reasoning', delta: 'More.' },
      { type: 'content', delta: 'Hello' },
      { type: 'content', delta: ' world' },
      { type: 'usage', prompt_tokens: 20, completion_tokens: 9, total_tokens: 29, cached_tokens: 12, tokens_per_s: 51.5, prompt_tokens_per_s: 1750 },
      { type: 'done', finish_reason: 'stop' },
    ]);
  });

  it('accumulates tool call fragments by index', () => {
    const events = run(
      chunk({ tool_calls: [{ index: 0, id: 'call_1', type: 'function', function: { name: 'web_search', arguments: '' } }] }) +
        chunk({ tool_calls: [{ index: 0, function: { arguments: '{"query":' } }] }) +
        chunk({ tool_calls: [{ index: 0, function: { arguments: '"moon"}' } }, { index: 1, id: 'call_2', function: { name: 'read_file', arguments: '{}' } }] }) +
        chunk({}, 'tool_calls') +
        'data: [DONE]\n\n',
    );
    const tools = events.filter((e) => e.type === 'tool_call');
    expect(tools).toHaveLength(4);
    expect(tools[2]).toEqual({ type: 'tool_call', index: 0, id: 'call_1', name: 'web_search', arguments: '{"query":"moon"}', delta: '"moon"}' });
    expect(tools[3]).toEqual({ type: 'tool_call', index: 1, id: 'call_2', name: 'read_file', arguments: '{}', delta: '{}' });
    expect(JSON.parse((tools[2] as { arguments: string }).arguments)).toEqual({ query: 'moon' });
    expect(events[events.length - 1]).toEqual({ type: 'done', finish_reason: 'tool_calls' });
  });

  it('estimates tokens/s from the clock when the server sends no timings', () => {
    const events = run(chunk({ content: 'a' }) + data({ choices: [], usage: { prompt_tokens: 1, completion_tokens: 10, total_tokens: 11 } }));
    const usage = events.find((e) => e.type === 'usage');
    expect(usage).toMatchObject({ cached_tokens: 0, tokens_per_s: 20, prompt_tokens_per_s: null });
  });

  it('reads llama-server timings when the final chunk carries no usage object', () => {
    // What the router sends when the client did not ask for usage: `timings` folded into the last chunk.
    const events = run(chunk({ content: 'a' }) + data({ choices: [{ index: 0, delta: {}, finish_reason: 'stop' }], timings: { cache_n: 34, prompt_n: 4, prompt_per_second: 55.1, predicted_n: 3, predicted_per_second: 73.5 } }) + 'data: [DONE]\n\n');
    expect(events.find((e) => e.type === 'usage')).toEqual({ type: 'usage', prompt_tokens: 38, completion_tokens: 3, total_tokens: 41, cached_tokens: 34, tokens_per_s: 73.5, prompt_tokens_per_s: 55.1 });
    expect(events[events.length - 1]).toEqual({ type: 'done', finish_reason: 'stop' });
  });

  it('keeps the server code of an error sent inside the stream', () => {
    // The real router writes `data: {"error": {...}}` then `data: [DONE]` once the status line is gone.
    const d = new SseDecoder();
    const state = newChatStreamState();
    const messages = d.push(chunk({ reasoning_content: 'hm' }) + data({ error: { message: 'no replica of qwen3.8-27b is running', type: 'server_error', param: null, code: 'model_unavailable' } }) + 'data: [DONE]\n\n');
    expect(mapChatSse(messages[0]!, state)).toEqual([{ type: 'reasoning', delta: 'hm' }]);
    expect(() => mapChatSse(messages[1]!, state)).toThrowError(/no replica/);
    try {
      mapChatSse(messages[1]!, state);
    } catch (e) {
      expect(e).toMatchObject({ code: 'model_unavailable', status: 200 });
    }
  });

  it('emits done once, also when the stream ends without [DONE], and ignores what follows', () => {
    expect(run(chunk({ content: 'x' }, 'length'))).toEqual([{ type: 'content', delta: 'x' }, { type: 'done', finish_reason: 'length' }]);
    const after = run('data: [DONE]\n\n' + chunk({ content: 'late' }) + 'data: [DONE]\n\n');
    expect(after).toEqual([{ type: 'done', finish_reason: null }]);
  });

  it('skips junk and throws ApiError for an error object in the stream', () => {
    expect(run('data: not json\n\ndata:\n\n' + chunk({ content: 'ok' }))).toHaveLength(2);
    const state = newChatStreamState();
    const [msg] = new SseDecoder().push(data({ error: { message: 'The model crashed.', type: 'server_error', code: 'upstream_error' } }));
    expect(msg).toBeDefined();
    let thrown: unknown;
    try {
      mapChatSse(msg!, state);
    } catch (e) {
      thrown = e;
    }
    expect(thrown).toBeInstanceOf(ApiError);
    expect(thrown).toMatchObject({ code: 'upstream_error', message: 'The model crashed.' });
  });
});
