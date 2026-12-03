/**
 * The streaming engine's tool loop with a fake model: text-form calls are picked up, broken arguments are repaired
 * or sent back with what to fix, and the round setting is honoured. No server is called.
 */
import { beforeEach, describe, expect, it, vi } from 'vitest';
import type { ChatRequest, ChatStreamEvent } from '../../src/api';

const script: { rounds: ChatStreamEvent[][]; requests: ChatRequest[] } = { rounds: [], requests: [] };
const webSearch = vi.fn(async ({ query }: { query: string }) => ({ query, provider: 'test', results: [{ title: 'Ovens', url: 'https://example.com/ovens', snippet: 'About ovens.' }] }));

vi.mock('../../src/api', async (importOriginal) => {
  const real = await importOriginal<typeof import('../../src/api')>();
  return {
    ...real,
    api: {
      chat: {
        webSearch: (body: { query: string }) => webSearch(body),
        webFetch: vi.fn(),
        async *stream(req: ChatRequest) {
          script.requests.push(structuredClone(req));
          for (const ev of script.rounds.shift() ?? [{ type: 'content', delta: 'Done.' }, { type: 'done', finish_reason: 'stop' }]) {
            if (ev instanceof Error) throw ev;
            yield ev;
          }
        },
      },
    },
  };
});

const { startRun } = await import('../../src/pages/chat/lib/engine');
const { chatStore, samplingStore } = await import('../../src/pages/chat/lib/store');
const { DEFAULT_SAMPLING } = await import('../../src/pages/chat/lib/request');

const content = (...parts: string[]): ChatStreamEvent[] => parts.map((delta) => ({ type: 'content', delta }) as ChatStreamEvent);
const done = (finish: 'stop' | 'tool_calls' = 'stop'): ChatStreamEvent => ({ type: 'done', finish_reason: finish });
const toolCall = (args: string, name = 'web_search'): ChatStreamEvent => ({ type: 'tool_call', index: 0, id: 'tc1', name, arguments: args, delta: args });

function freshConversation(): string {
  const id = `conv_${Math.random().toString(36).slice(2)}`;
  chatStore.set({ ...chatStore.get(), conversations: [{ id, title: 't', createdAt: 1, updatedAt: 1, messages: [{ id: 'u1', role: 'user', content: 'ovens?', createdAt: 1 }] }] } as never);
  return id;
}
const answerOf = (id: string) => chatStore.get().conversations.find((c) => c.id === id)!.messages.at(-1)!;

beforeEach(() => {
  script.rounds = [];
  script.requests = [];
  webSearch.mockClear();
  samplingStore.set({ ...DEFAULT_SAMPLING });
});

describe('engine tool repair', () => {
  it('runs a tool call the model wrote as text and keeps the markup out of the answer', async () => {
    const id = freshConversation();
    script.rounds = [
      [...content('Let me check.', '<tool_', "call>{'name': 'web_search', 'arguments': {'query': 'ovens',}}</tool_call>"), done()],
      [...content('Ovens bake.'), done()],
    ];
    await startRun({ convId: id, model: 'm', vision: false, tools: true });
    expect(webSearch).toHaveBeenCalledWith(expect.objectContaining({ query: 'ovens' }));
    const m = answerOf(id);
    expect(m.content).toBe('Let me check.Ovens bake.');
    expect(m.toolCalls?.[0]).toMatchObject({ name: 'web_search', arguments: '{"query":"ovens"}', fix: 'text', round: 0 });
    // The second request replays the call as a proper tool call with valid JSON.
    const replay = script.requests[1]!.messages.find((x) => x.role === 'assistant' && 'tool_calls' in x && x.tool_calls);
    expect(replay).toMatchObject({ tool_calls: [{ function: { name: 'web_search', arguments: '{"query":"ovens"}' } }] });
  });

  it('repairs near-JSON arguments of a structured call before running it', async () => {
    const id = freshConversation();
    script.rounds = [[toolCall("{'query': 'ovens',}", 'functions.web_search'), done('tool_calls')], [...content('Ok.'), done()]];
    await startRun({ convId: id, model: 'm', vision: false, tools: true });
    expect(webSearch).toHaveBeenCalledTimes(1);
    expect(answerOf(id).toolCalls?.[0]).toMatchObject({ name: 'web_search', arguments: '{"query":"ovens"}', fix: 'renamed', result: expect.stringContaining('Ovens') });
  });

  it('tells the model what to fix, gives a free retry, and honours the round setting', async () => {
    samplingStore.set({ ...DEFAULT_SAMPLING, toolRounds: 1 });
    const id = freshConversation();
    script.rounds = [
      [toolCall('{"query": "ov'), done('tool_calls')], // cut off: not run, model told
      [toolCall('{"query": "ovens"}'), done('tool_calls')], // retry is still offered tools
      [...content('Final.'), done()], // limit reached: tools off
    ];
    await startRun({ convId: id, model: 'm', vision: false, tools: true });
    expect(script.requests.map((r) => r.tool_choice)).toEqual(['auto', 'auto', 'none']);
    expect(webSearch).toHaveBeenCalledTimes(1);
    const toolMsg = script.requests[1]!.messages.find((x) => x.role === 'tool');
    expect(String(toolMsg?.content)).toContain('cut off');
    expect(String(toolMsg?.content)).toContain('Expected: {\\"query\\": string}');
    const first = answerOf(id).toolCalls?.[0];
    expect(first?.error).toMatch(/cut off/);
  });
  it('keeps text the filter was holding back when the stream breaks off', async () => {
    const id = freshConversation();
    script.rounds = [[...content('Partial answer <th'), new Error('connection lost') as unknown as ChatStreamEvent]];
    await startRun({ convId: id, model: 'm', vision: false, tools: true });
    const m = answerOf(id);
    expect(m.content).toBe('Partial answer <th');
    expect(m.error).toBeTruthy();
  });
});
