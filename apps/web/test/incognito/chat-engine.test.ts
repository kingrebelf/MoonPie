import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import { HEADER_INCOGNITO } from '@moonpie/shared';
import { setActiveIncognito } from '../../src/api/http';
import { installMock } from '../../src/api/mock';
import { stopWorld } from '../../src/api/mock/world';
import { startRun, stopRun } from '../../src/pages/chat/lib/engine';
import { appendMessage, newConversation, upsertConversation } from '../../src/pages/chat/lib/model';
import { chatStore, updateChats } from '../../src/pages/chat/lib/store';

const seen: { url: string; incognito: string | null }[] = [];
beforeAll(() => {
  installMock();
  const inner = globalThis.fetch;
  globalThis.fetch = (input: RequestInfo | URL, init?: RequestInit) => {
    const url = typeof input === 'string' ? input : input instanceof URL ? input.href : input.url;
    seen.push({ url, incognito: new Headers(init?.headers).get(HEADER_INCOGNITO) });
    return inner(input, init);
  };
});
afterAll(() => {
  stopWorld();
  setActiveIncognito(null);
});

const ask = (incognito?: string) => {
  const c = appendMessage({ ...newConversation(), ...(incognito ? { incognito } : {}) }, { id: `m_${Math.random()}`, role: 'user', content: 'Say hi.', createdAt: Date.now() });
  updateChats((d) => upsertConversation(d, c));
  return c.id;
};

describe('the chat engine', () => {
  it('sends every request of an incognito chat with its session', async () => {
    const id = ask('inc_enginesession0000001');
    seen.length = 0;
    const done = startRun({ convId: id, model: 'qwen3.8-27b', vision: false });
    // The request is what matters; stop the answer once it is on its way (the mock streams at reading speed).
    await vi.waitFor(() => expect(seen.some((s) => s.url.includes('/v1/chat/completions'))).toBe(true), { timeout: 5000 });
    stopRun();
    await done;
    const completions = seen.filter((s) => s.url.includes('/v1/chat/completions'));
    for (const c of completions) expect(c.incognito).toBe('inc_enginesession0000001');
    expect(chatStore.get().conversations.find((c) => c.id === id)).toBeDefined();
  }, 30_000);

  it('keeps an ordinary chat ordinary even while a studio page has incognito on', async () => {
    setActiveIncognito('inc_studiopageinview0001');
    const id = ask();
    seen.length = 0;
    const done = startRun({ convId: id, model: 'qwen3.8-27b', vision: false });
    await vi.waitFor(() => expect(seen.some((s) => s.url.includes('/v1/chat/completions'))).toBe(true), { timeout: 5000 });
    stopRun();
    await done;
    const completions = seen.filter((s) => s.url.includes('/v1/chat/completions'));
    for (const c of completions) expect(c.incognito).toBeNull();
    setActiveIncognito(null);
  }, 30_000);
});
