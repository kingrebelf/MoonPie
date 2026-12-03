/**
 * UI-F04: the engine answers several conversations at once, one answer per conversation, up to the run limit; stopping
 * one leaves the others running. The model is a fake stream held open by the test. No server is called.
 */
import { beforeEach, describe, expect, it, vi } from 'vitest';
import type { ChatRequest, ChatStreamEvent } from '../../src/api';

/** Streams held open until the test releases them, by the conversation's first user message. */
const gates = new Map<string, () => void>();
const started: string[] = [];

vi.mock('../../src/api', async (importOriginal) => {
  const real = await importOriginal<typeof import('../../src/api')>();
  return {
    ...real,
    api: {
      chat: {
        webSearch: vi.fn(),
        webFetch: vi.fn(),
        async *stream(req: ChatRequest, opts: { signal: AbortSignal }) {
          const text = String(req.messages.find((m) => m.role === 'user')?.content ?? '');
          started.push(text);
          yield { type: 'content', delta: `On ${text}: ` } as ChatStreamEvent;
          await new Promise<void>((resolve, reject) => {
            gates.set(text, resolve);
            opts.signal.addEventListener('abort', () => reject(Object.assign(new Error('aborted'), { name: 'AbortError' })), { once: true });
          });
          yield { type: 'content', delta: 'done.' } as ChatStreamEvent;
          yield { type: 'done', finish_reason: 'stop' } as ChatStreamEvent;
        },
      },
    },
  };
});

const engine = await import('../../src/pages/chat/lib/engine');
const { chatStore, samplingStore } = await import('../../src/pages/chat/lib/store');
const { DEFAULT_SAMPLING } = await import('../../src/pages/chat/lib/request');

function conversations(...topics: string[]): string[] {
  const convs = topics.map((t) => ({ id: `conv_${t}`, title: t, createdAt: 1, updatedAt: 1, messages: [{ id: `u_${t}`, role: 'user', content: t, createdAt: 1 }] }));
  chatStore.set({ ...chatStore.get(), conversations: convs } as never);
  return convs.map((c) => c.id);
}
const last = (id: string) => chatStore.get().conversations.find((c) => c.id === id)!.messages.at(-1)!;
const tick = () => new Promise((r) => setTimeout(r, 0));
async function until(fn: () => boolean): Promise<void> {
  for (let i = 0; i < 200 && !fn(); i++) await tick();
  expect(fn()).toBe(true);
}

beforeEach(() => {
  gates.clear();
  started.length = 0;
  samplingStore.set({ ...DEFAULT_SAMPLING, useMemory: false });
  engine.setRunLimit(2);
});

describe('several answers at once', () => {
  it('runs two conversations side by side and saves each answer in its own chat', async () => {
    const [a, b] = conversations('ovens', 'pies');
    const ra = engine.startRun({ convId: a!, model: 'm', vision: false });
    const rb = engine.startRun({ convId: b!, model: 'm', vision: false });
    await until(() => gates.size === 2);
    expect(engine.runCount()).toBe(2);
    expect(engine.isRunning(a)).toBe(true);
    expect(engine.isRunning(b)).toBe(true);
    gates.get('pies')!();
    await rb;
    expect(engine.isRunning(b)).toBe(false);
    expect(engine.isRunning(a)).toBe(true);
    expect(last(b!).content).toBe('On pies: done.');
    gates.get('ovens')!();
    await ra;
    expect(last(a!).content).toBe('On ovens: done.');
    expect(engine.runCount()).toBe(0);
  });

  it('keeps one answer per conversation and refuses a start past the limit', async () => {
    const [a, b, c] = conversations('one', 'two', 'three');
    const ra = engine.startRun({ convId: a!, model: 'm', vision: false });
    // A second start in the same conversation is ignored.
    await engine.startRun({ convId: a!, model: 'm', vision: false });
    const rb = engine.startRun({ convId: b!, model: 'm', vision: false });
    await until(() => gates.size === 2);
    expect(engine.canStartAnother()).toBe(false);
    await engine.startRun({ convId: c!, model: 'm', vision: false });
    expect(started).toEqual(['one', 'two']);
    expect(engine.isRunning(c)).toBe(false);
    gates.get('one')!();
    gates.get('two')!();
    await Promise.all([ra, rb]);
    expect(chatStore.get().conversations.find((x) => x.id === a)!.messages.filter((m) => m.role === 'assistant')).toHaveLength(1);
  });

  it('stops one answer and leaves the other running', async () => {
    const [a, b] = conversations('stop-me', 'keep-me');
    const ra = engine.startRun({ convId: a!, model: 'm', vision: false });
    const rb = engine.startRun({ convId: b!, model: 'm', vision: false });
    await until(() => gates.size === 2);
    engine.stopRun(a);
    await ra;
    expect(last(a!)).toMatchObject({ role: 'assistant', content: 'On stop-me: ', stats: expect.objectContaining({ stopped: true }) });
    expect(engine.isRunning(b)).toBe(true);
    gates.get('keep-me')!();
    await rb;
    expect(last(b!).stats?.stopped).toBeUndefined();
  });
});

describe('run limit', () => {
  it('follows the server slots within bounds and defaults when unknown', () => {
    expect(engine.runLimitFor(null)).toBe(engine.DEFAULT_RUN_LIMIT);
    expect(engine.runLimitFor(0)).toBe(engine.DEFAULT_RUN_LIMIT);
    expect(engine.runLimitFor(1)).toBe(1);
    expect(engine.runLimitFor(4)).toBe(4);
    expect(engine.runLimitFor(40)).toBe(engine.MAX_RUN_LIMIT);
  });
});
