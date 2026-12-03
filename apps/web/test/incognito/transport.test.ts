import { afterEach, describe, expect, it, vi } from 'vitest';
import { HEADER_INCOGNITO, INCOGNITO_END_PATH } from '@moonpie/shared';
import { api } from '../../src/api/client';
import { configureTransport, request, setCsrfToken } from '../../src/api/http';
import { endAllIncognitoSessions, endIncognitoSession, getActiveIncognito, openIncognitoSession, openIncognitoSessions, setActiveIncognito } from '../../src/api/incognito';

interface Call { url: string; init: RequestInit; headers: Headers }

function capture(): Call[] {
  const calls: Call[] = [];
  vi.stubGlobal('fetch', async (url: string, init: RequestInit) => {
    calls.push({ url, init, headers: new Headers(init.headers) });
    return new Response('{"ok":true}', { status: 200, headers: { 'Content-Type': 'application/json' } });
  });
  return calls;
}

afterEach(() => {
  endAllIncognitoSessions();
  vi.unstubAllGlobals();
  setActiveIncognito(null);
  setCsrfToken(null);
  configureTransport({ prefix: '', apiKey: null });
});

describe('the transport carries X-MoonPie-Incognito', () => {
  it('only while incognito is active, and only on /v1/* routes', async () => {
    const calls = capture();
    await request('GET', '/v1/jobs');
    expect(calls[0]?.headers.get(HEADER_INCOGNITO)).toBeNull();

    const id = openIncognitoSession();
    expect(id).toMatch(/^inc_[A-Za-z0-9]{24}$/);
    setActiveIncognito(id);
    await request('GET', '/v1/jobs');
    await request('GET', '/api/settings');
    expect(calls[1]?.headers.get(HEADER_INCOGNITO)).toBe(id);
    // The app's own routes (settings, monitor, auth) never carry it.
    expect(calls[2]?.headers.get(HEADER_INCOGNITO)).toBeNull();

    setActiveIncognito(null);
    await request('GET', '/v1/jobs');
    expect(calls[3]?.headers.get(HEADER_INCOGNITO)).toBeNull();
  });

  it('per call: a session id marks the request, null keeps it ordinary even while a page is incognito', async () => {
    const calls = capture();
    await api.jobs.list({ kind: 'image' }, { incognito: 'inc_percallsession0001' });
    expect(calls[0]?.headers.get(HEADER_INCOGNITO)).toBe('inc_percallsession0001');
    setActiveIncognito('inc_pageinviewsession01');
    await api.jobs.list({ kind: 'image' }, { incognito: null });
    expect(calls[1]?.headers.get(HEADER_INCOGNITO)).toBeNull();
    await api.studio.image({ prompt: 'a moon' } as never, { incognito: 'inc_percallsession0001' });
    expect(calls[2]?.headers.get(HEADER_INCOGNITO)).toBe('inc_percallsession0001');
    // Neither: the page's session.
    await api.jobs.list({ kind: 'image' });
    expect(calls[3]?.headers.get(HEADER_INCOGNITO)).toBe('inc_pageinviewsession01');
  });

  it('ending a session posts /v1/incognito/end with its id, keepalive, credentials and the CSRF header', async () => {
    const calls = capture();
    setCsrfToken('tok123');
    const id = openIncognitoSession();
    setActiveIncognito(id);
    expect(openIncognitoSessions()).toContain(id);
    await endIncognitoSession(id);
    const end = calls.find((c) => c.url.endsWith(INCOGNITO_END_PATH));
    expect(end).toBeDefined();
    expect(end?.url).toBe(INCOGNITO_END_PATH);
    expect(end?.init.method).toBe('POST');
    expect(end?.init.keepalive).toBe(true);
    expect(end?.init.credentials).toBe('same-origin');
    expect(end?.headers.get(HEADER_INCOGNITO)).toBe(id);
    expect(end?.headers.get('X-MoonPie-CSRF')).toBe('tok123');
    expect(JSON.parse(String(end?.init.body))).toEqual({ session: id });
    // Ending the page's session also stops marking requests with it.
    expect(getActiveIncognito()).toBeNull();
    expect(openIncognitoSessions()).not.toContain(id);
  });

  it('the focused studio ends its sessions under /api/studio with the API key', async () => {
    const calls = capture();
    configureTransport({ prefix: '/api/studio', apiKey: 'mp_testkey123' });
    const id = openIncognitoSession();
    await endIncognitoSession(id);
    const end = calls[0];
    expect(end?.url).toBe(`/api/studio${INCOGNITO_END_PATH}`);
    expect(end?.headers.get('Authorization')).toBe('Bearer mp_testkey123');
    expect(end?.headers.get('X-MoonPie-CSRF')).toBeNull();
    expect(end?.init.credentials).toBe('omit');
  });

  it('every open session is ended when the tab goes (pagehide)', async () => {
    const calls = capture();
    const a = openIncognitoSession();
    const b = openIncognitoSession();
    endAllIncognitoSessions();
    await vi.waitFor(() => expect(calls.length).toBe(2));
    expect(calls.map((c) => c.headers.get(HEADER_INCOGNITO)).sort()).toEqual([a, b].sort());
    expect(openIncognitoSessions()).toEqual([]);
  });
});
