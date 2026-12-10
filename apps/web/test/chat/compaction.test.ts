/**
 * Automatic compaction of the web chat: once a chat fills the compaction point (Sampling, "Compact at"; 128k by
 * default, at most 3/4 of the model's context), the messages before the one being answered are summarised first and
 * the model gets the summary instead of them. The model is a fake stream. No server is called.
 */
import { beforeEach, describe, expect, it, vi } from 'vitest';
import type { ChatRequest, ChatStreamEvent } from '../../src/api';

const requests: ChatRequest[] = [];
let failSummary = false;

vi.mock('../../src/api', async (importOriginal) => {
  const real = await importOriginal<typeof import('../../src/api')>();
  return {
    ...real,
    api: {
      chat: {
        webSearch: vi.fn(),
        webFetch: vi.fn(),
        async *stream(req: ChatRequest) {
          requests.push(req);
          const lastUser = String([...req.messages].reverse().find((m) => m.role === 'user')?.content ?? '');
          if (lastUser.startsWith('Summarise the conversation above')) {
            if (failSummary) throw new Error('model gone');
            yield { type: 'content', delta: '<think>hm</think>## Goal\nA CRM for a cleaning company.' } as ChatStreamEvent;
            yield { type: 'usage', prompt_tokens: 140_000, completion_tokens: 900, total_tokens: 140_900, cached_tokens: 0, tokens_per_s: null, prompt_tokens_per_s: null } as ChatStreamEvent;
            yield { type: 'done', finish_reason: 'stop' } as ChatStreamEvent;
            return;
          }
          yield { type: 'content', delta: 'Answer.' } as ChatStreamEvent;
          yield { type: 'usage', prompt_tokens: 2000, completion_tokens: 10, total_tokens: 2010, cached_tokens: 0, tokens_per_s: null, prompt_tokens_per_s: null } as ChatStreamEvent;
          yield { type: 'done', finish_reason: 'stop' } as ChatStreamEvent;
        },
      },
    },
  };
});

const engine = await import('../../src/pages/chat/lib/engine');
const { chatStore, samplingStore } = await import('../../src/pages/chat/lib/store');
const { DEFAULT_SAMPLING, buildChatRequest, compactionPoint, normalizeSampling } = await import('../../src/pages/chat/lib/request');
const { chatContext, planCompaction } = await import('../../src/pages/chat/lib/context');
const { parseStore } = await import('../../src/pages/chat/lib/model');
type ChatMsg = import('../../src/pages/chat/lib/model').ChatMsg;

/** A chat whose last answer measured `tokens` of context, then a new question. */
function longChat(tokens: number): ChatMsg[] {
  return [
    { id: 'u1', role: 'user', content: 'Build a CRM', createdAt: 1 },
    { id: 'a1', role: 'assistant', content: 'Here is the plan.', createdAt: 2 },
    { id: 'u2', role: 'user', content: 'Add a map', createdAt: 3 },
    { id: 'a2', role: 'assistant', content: 'Map added.', createdAt: 4, stats: { tokens: 10, tokPerSec: null, ttftMs: null, thinkingMs: null, contextTokens: tokens } },
    { id: 'u3', role: 'user', content: 'Now the customer portal', createdAt: 5 },
  ];
}
function put(messages: ChatMsg[]): string {
  chatStore.set({ ...chatStore.get(), conversations: [{ id: 'c1', title: 'CRM', createdAt: 1, updatedAt: 1, messages }] } as never);
  return 'c1';
}
const stored = () => chatStore.get().conversations.find((c) => c.id === 'c1')!.messages;

beforeEach(() => {
  requests.length = 0;
  failSummary = false;
  samplingStore.set({ ...DEFAULT_SAMPLING, useMemory: false });
  engine.setRunLimit(2);
});

describe('compaction settings', () => {
  it('compacts at 128k by default, at most 3/4 of the context, and 0 turns it off', () => {
    expect(DEFAULT_SAMPLING.compactAt).toBe(131_072);
    expect(compactionPoint(131_072, 262_144)).toBe(131_072);
    expect(compactionPoint(131_072, 65_536)).toBe(49_152);
    expect(compactionPoint(131_072, null)).toBe(131_072);
    expect(compactionPoint(0, 262_144)).toBe(0);
    expect(normalizeSampling({}).compactAt).toBe(131_072);
    expect(normalizeSampling({ compactAt: 0 }).compactAt).toBe(0);
    expect(normalizeSampling({ compactAt: 100 }).compactAt).toBe(8192);
    expect(normalizeSampling({ compactAt: 'junk' }).compactAt).toBe(131_072);
    // The reply limit field now goes up to the 256k contexts.
    expect(normalizeSampling({ maxTokens: 200_000 }).maxTokens).toBe(200_000);
  });

  it('plans a compaction only past the point, before a new question, with two or more messages to fold', () => {
    const base = { systemPrompt: '', memory: '', tools: [], vision: false, limit: 262_144 };
    expect(planCompaction({ ...base, messages: longChat(100_000) }, 131_072)).toBeNull();
    expect(planCompaction({ ...base, messages: longChat(140_000) }, 131_072)).toMatchObject({ upTo: 4, replaced: 4 });
    expect(planCompaction({ ...base, messages: longChat(140_000) }, 0)).toBeNull();
    expect(planCompaction({ ...base, messages: longChat(140_000).slice(0, 4) }, 131_072)).toBeNull();
  });
});

describe('the request after a compaction', () => {
  it('sends the summary in the system message and only the messages from the compaction point', () => {
    const messages = longChat(140_000);
    messages[4] = { ...messages[4]!, summary: { text: 'The plan so far.', replaced: 4, at: 6 } };
    const req = buildChatRequest({ model: 'm', messages, sampling: { ...DEFAULT_SAMPLING, systemPrompt: 'Be brief.' }, vision: false });
    expect(req.messages).toHaveLength(2);
    expect(req.messages[0]).toMatchObject({ role: 'system' });
    expect(String(req.messages[0]!.content)).toContain('Be brief.');
    expect(String(req.messages[0]!.content)).toContain('The plan so far.');
    expect(req.messages[1]).toEqual({ role: 'user', content: 'Now the customer portal' });
    // The meter counts from the compaction point too: the old 140k measurement no longer applies.
    const view = chatContext({ messages, systemPrompt: '', memory: '', tools: [], vision: false, limit: 262_144 });
    expect(view.used).toBeLessThan(1000);
  });

  it('keeps the summary through the browser store and server sync', () => {
    const messages = longChat(1);
    messages[4] = { ...messages[4]!, summary: { text: 'Notes', replaced: 4, fromTokens: 140_000, tokens: 900, at: 6 } };
    const back = parseStore(JSON.parse(JSON.stringify({ version: 1, conversations: [{ id: 'c', title: 't', createdAt: 1, updatedAt: 1, messages }] })));
    expect(back.conversations[0]!.messages[4]!.summary).toEqual({ text: 'Notes', replaced: 4, fromTokens: 140_000, tokens: 900, at: 6 });
  });
});

describe('the engine', () => {
  it('summarises first when the chat is past the point, then answers with the summary', async () => {
    const id = put(longChat(140_000));
    await engine.startRun({ convId: id, model: 'm', vision: false, contextLimit: 262_144 });
    expect(requests).toHaveLength(2);
    const [summarise, answer] = requests;
    // The summary request: the whole chat up to the new question, the instruction, no thinking, a bounded reply.
    expect(summarise!.reasoning_effort).toBe('none');
    expect(summarise!.max_tokens).toBe(16_384);
    expect(summarise!.messages.map((m) => m.content)).toContain('Build a CRM');
    expect(summarise!.messages.map((m) => m.content)).not.toContain('Now the customer portal');
    // The answer: summary in the system message, then only the new question.
    expect(answer!.messages).toHaveLength(2);
    expect(String(answer!.messages[0]!.content)).toContain('A CRM for a cleaning company.');
    expect(String(answer!.messages[0]!.content)).not.toContain('<think>');
    expect(answer!.messages[1]).toEqual({ role: 'user', content: 'Now the customer portal' });
    const saved = stored();
    expect(saved[4]!.summary).toMatchObject({ text: '## Goal\nA CRM for a cleaning company.', replaced: 4, tokens: 900 });
    // The context it had: the measured 140k plus the estimate of the new question.
    expect(saved[4]!.summary!.fromTokens).toBeGreaterThan(140_000);
    // Everything stays on screen; the answer is saved after the question.
    expect(saved).toHaveLength(6);
    expect(saved[5]!.content).toBe('Answer.');
  });

  it('does not compact below the point, with compaction off, or when the model context is small but not full', async () => {
    put(longChat(100_000));
    await engine.startRun({ convId: 'c1', model: 'm', vision: false, contextLimit: 262_144 });
    expect(requests).toHaveLength(1);
    requests.length = 0;
    samplingStore.set({ ...DEFAULT_SAMPLING, useMemory: false, compactAt: 0 });
    put(longChat(200_000));
    await engine.startRun({ convId: 'c1', model: 'm', vision: false, contextLimit: 262_144 });
    expect(requests).toHaveLength(1);
    expect(stored()[4]!.summary).toBeUndefined();
  });

  it('compacts sooner on a small model: at 3/4 of its context', async () => {
    put(longChat(50_000));
    await engine.startRun({ convId: 'c1', model: 'm', vision: false, contextLimit: 65_536 });
    expect(requests).toHaveLength(2);
    expect(stored()[4]!.summary).toBeDefined();
  });

  it('answers with the whole chat when the summary fails', async () => {
    failSummary = true;
    put(longChat(140_000));
    await engine.startRun({ convId: 'c1', model: 'm', vision: false, contextLimit: 262_144 });
    expect(requests).toHaveLength(2);
    expect(requests[1]!.messages.map((m) => m.content)).toContain('Build a CRM');
    expect(stored()[4]!.summary).toBeUndefined();
    expect(stored()[5]!.content).toBe('Answer.');
    expect(stored()[5]!.error).toBeUndefined();
  });
});
