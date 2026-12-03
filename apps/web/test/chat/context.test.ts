import { describe, expect, it } from 'vitest';
import { contextView } from '@moonpie/ui/context-meter';
import { chatContext, lastMeasured } from '../../src/pages/chat/lib/context';
import { parseStore, type ChatMsg } from '../../src/pages/chat/lib/model';
import { WEB_TOOLS } from '../../src/pages/chat/lib/tools';

const user = (id: string, content: string, extra: Partial<ChatMsg> = {}): ChatMsg => ({ id, role: 'user', content, createdAt: 1, ...extra });
const answer = (id: string, content: string, stats?: ChatMsg['stats'], extra: Partial<ChatMsg> = {}): ChatMsg => ({ id, role: 'assistant', content, createdAt: 2, ...(stats ? { stats } : {}), ...extra });
const stats = (s: Partial<NonNullable<ChatMsg['stats']>>): NonNullable<ChatMsg['stats']> => ({ tokens: 100, tokPerSec: 40, ttftMs: 300, thinkingMs: null, ...s });
const base = { systemPrompt: 'You are terse.', memory: '', tools: [], vision: true, limit: 32_768 };
const sum = (parts: readonly { tokens: number }[]): number => parts.reduce((n, p) => n + p.tokens, 0);

describe('chat context meter', () => {
  it('estimates a draft conversation before the first answer', () => {
    const ctx = chatContext({ ...base, messages: [], draft: 'Hello there, how are you today?' });
    expect(ctx.measured).toBe(false);
    expect(ctx.used).toBeGreaterThan(0);
    expect(ctx.used).toBe(sum(ctx.parts));
    expect(ctx.parts.find((p) => p.key === 'since_update')?.tokens).toBeGreaterThan(0);
    expect(ctx.parts.find((p) => p.key === 'system_prompt')?.tokens).toBeGreaterThan(0);
  });

  it('takes the last answer\'s measured context as the total and scales the split to it', () => {
    const messages = [user('u1', 'Summarise this'), answer('a1', 'Done.', stats({ promptTokens: 81_220, contextTokens: 9830 }))];
    const ctx = chatContext({ ...base, memory: '## What you remember about the user\n- likes tea', tools: WEB_TOOLS, messages });
    expect(ctx).toMatchObject({ used: 9830, measured: true });
    expect(sum(ctx.parts)).toBe(9830);
    expect(ctx.parts.map((p) => p.key)).toEqual(expect.arrayContaining(['messages', 'system_tools', 'system_prompt', 'memory']));
    expect(contextView(ctx).level).toBe('calm');
  });

  it('adds what came after the last answer and the draft on top, as estimates', () => {
    const messages = [user('u1', 'a'), answer('a1', 'b', stats({ contextTokens: 27_000 })), user('u2', 'x'.repeat(380))];
    const ctx = chatContext({ ...base, messages, draft: 'y'.repeat(38) });
    const since = ctx.parts.find((p) => p.key === 'since_update')!.tokens;
    expect(since).toBe(100 + 4 + 10 + 4);
    expect(ctx.used).toBe(27_000 + since);
    expect(contextView(ctx).level).toBe('warning');
  });

  it('counts images and text files as attachments', () => {
    const messages = [user('u1', 'look', { attachments: [{ id: 'i', kind: 'image', name: 'p.png', mime: 'image/png', size: 10, dataUrl: 'data:image/png;base64,AAAA' }, { id: 't', kind: 'text', name: 'a.txt', mime: 'text/plain', size: 38, text: 'z'.repeat(380) }] })];
    const ctx = chatContext({ ...base, messages });
    expect(ctx.parts.find((p) => p.key === 'attachments')!.tokens).toBeGreaterThan(256 + 100);
    const blind = chatContext({ ...base, vision: false, messages });
    expect(blind.parts.find((p) => p.key === 'attachments')!.tokens).toBeLessThan(256);
  });

  it('falls back to prompt + output for answers saved before contextTokens, unless they used tool rounds', () => {
    expect(lastMeasured([answer('a', 'x', stats({ promptTokens: 500, tokens: 40 }))])).toEqual({ index: 0, tokens: 540 });
    expect(lastMeasured([answer('a', 'x', stats({ promptTokens: 5000 }), { rounds: [3] })])).toBeNull();
    expect(lastMeasured([answer('a', 'x', stats({ estimated: true, promptTokens: 9 }))])).toBeNull();
  });

  it('keeps contextTokens through the stored JSON', () => {
    const store = parseStore(JSON.stringify({ version: 1, conversations: [{ id: 'c', title: 't', createdAt: 1, updatedAt: 1, messages: [answer('a', 'hi', stats({ contextTokens: 1234 }))] }] }));
    expect(store.conversations[0]?.messages[0]?.stats?.contextTokens).toBe(1234);
  });
});
