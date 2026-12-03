import { afterEach, describe, expect, it, vi } from 'vitest';
import { z } from 'zod';
import { Router } from '../../src/api/mock/router';
import { registerPreferences } from '../../src/api/mock/routes-preferences';
import { mockState } from '../../src/api/mock/state';
import { themeRemote } from '../../src/app/themeSync';

// The real routes: GET/PUT /api/auth/preferences -> { preferences: { … } } (opaque JSON, 16 KB cap, 401 signed out).
const Answer = z.strictObject({ preferences: z.record(z.string(), z.unknown()) });
const ErrorAnswer = z.strictObject({ error: z.strictObject({ code: z.string(), message: z.string() }) });

function server() {
  const router = new Router();
  registerPreferences(router);
  const call = (method: string, body?: unknown): Promise<Response> =>
    router.handle(method, new URL('http://mock/api/auth/preferences'), new Headers(), body === undefined ? null : JSON.stringify(body), null);
  return { router, call };
}
const signIn = (id: string): void => {
  mockState.user = { ...(mockState.user ?? {}), id, username: id, role: 'viewer' } as typeof mockState.user;
};
const before = mockState.user;
afterEach(() => {
  vi.unstubAllGlobals();
  mockState.user = before;
});

describe('mock /api/auth/preferences', () => {
  it('answers 401 when signed out', async () => {
    mockState.user = null;
    const { call } = server();
    for (const res of [await call('GET'), await call('PUT', { preferences: {} })]) {
      expect(res.status).toBe(401);
      expect(ErrorAnswer.parse(await res.json()).error.code).toBe('unauthorized');
    }
  });

  it('stores an opaque object per user and returns the same shape', async () => {
    const { call } = server();
    signIn('usr_a');
    expect(Answer.parse(await (await call('GET')).json())).toEqual({ preferences: {} });
    const put = await call('PUT', { preferences: { theme: { palette: 'aurora' }, other: [1, 2] } });
    expect(put.status).toBe(200);
    expect(Answer.parse(await put.json())).toEqual({ preferences: { theme: { palette: 'aurora' }, other: [1, 2] } });
    expect(Answer.parse(await (await call('GET')).json()).preferences.theme).toEqual({ palette: 'aurora' });
    signIn('usr_b');
    expect(Answer.parse(await (await call('GET')).json())).toEqual({ preferences: {} });
  });

  it('rejects a non-object and anything over 16 KB', async () => {
    const { call } = server();
    signIn('usr_a');
    expect((await call('PUT', { preferences: 'x' })).status).toBe(400);
    expect((await call('PUT', {})).status).toBe(400);
    expect((await call('PUT', { preferences: { blob: 'x'.repeat(17000) } })).status).toBe(413);
    expect((await call('POST', {})).status).toBe(405);
  });
});

describe('themeRemote (account sync adapter)', () => {
  it('reads and writes the `theme` key and keeps the other keys', async () => {
    const { router, call } = server();
    signIn('usr_a');
    vi.stubGlobal('fetch', async (input: RequestInfo | URL, init?: RequestInit) => {
      const url = new URL(String(input instanceof Request ? input.url : input), 'http://mock');
      if (input instanceof Request) return router.handle(input.method, url, input.headers, input.method === 'GET' ? null : await input.text(), null);
      return router.handle(init?.method ?? 'GET', url, new Headers(init?.headers), typeof init?.body === 'string' ? init.body : null, null);
    });
    await call('PUT', { preferences: { sidebar: 'collapsed' } });
    expect(await themeRemote.load()).toBeNull();
    await themeRemote.save({ v: 1, mode: 'light', palette: 'ocean', background: 'full', motion: 'system', density: 'comfortable', radius: 'soft', fontScale: 100, custom: [], updated_at: 5 });
    const stored = Answer.parse(await (await call('GET')).json()).preferences;
    expect(stored.sidebar).toBe('collapsed');
    expect(stored.theme).toMatchObject({ palette: 'ocean', mode: 'light', updated_at: 5 });
    expect(await themeRemote.load()).toMatchObject({ palette: 'ocean' });
  });
});
