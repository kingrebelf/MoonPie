import { afterEach, describe, expect, it, vi } from 'vitest';
import { ApiError, buildUrl, configureTransport, isSameOriginUrl, parseApiError, transport, parseRetryAfter, request, setCsrfToken, getLastResponseMeta, onUnauthorized } from '../../src/api/http';

const h = (init: Record<string, string>): Headers => new Headers(init);

describe('parseApiError', () => {
  it('reads the OpenAI dialect', () => {
    const e = parseApiError(404, { error: { message: 'The model "x" does not exist.', type: 'invalid_request_error', code: 'model_not_found', param: null } });
    expect(e).toBeInstanceOf(ApiError);
    expect(e).toMatchObject({ status: 404, code: 'model_not_found', message: 'The model "x" does not exist.' });
  });

  it('falls back to the OpenAI type when code is null', () => {
    const e = parseApiError(429, JSON.stringify({ error: { message: 'Slow down.', type: 'rate_limit_error', code: null } }), h({ 'Retry-After': '12' }));
    expect(e).toMatchObject({ status: 429, code: 'rate_limit_error', message: 'Slow down.', retryAfter: 12 });
  });

  it('reads the Anthropic dialect', () => {
    const e = parseApiError(401, { type: 'error', error: { type: 'authentication_error', message: 'invalid x-api-key' } }, null, 'anthropic');
    expect(e).toMatchObject({ status: 401, code: 'authentication_error', message: 'invalid x-api-key' });
    expect(e.isAuth).toBe(true);
  });

  it('reads the Moon-Pie dialect with request id and Retry-After', () => {
    const e = parseApiError(503, '{"error":{"code":"queue_full","message":"The queue is full."}}', h({ 'Retry-After': '30', 'X-MoonPie-Request-Id': 'req_abc' }));
    expect(e).toMatchObject({ status: 503, code: 'queue_full', message: 'The queue is full.', retryAfter: 30, requestId: 'req_abc' });
  });

  it('copes with bodies that are not one of the dialects', () => {
    expect(parseApiError(502, '<html><body>Bad gateway</body></html>')).toMatchObject({ code: 'bad_gateway', message: 'Request failed (502).' });
    expect(parseApiError(500, 'plain text failure')).toMatchObject({ code: 'server_error', message: 'plain text failure' });
    expect(parseApiError(400, { error: 'just a string' })).toMatchObject({ code: 'bad_request', message: 'just a string' });
    expect(parseApiError(422, { detail: 'bad field' })).toMatchObject({ code: 'invalid', message: 'bad field' });
    expect(parseApiError(418, '')).toMatchObject({ code: 'error' });
    expect(parseApiError(403, null).retryAfter).toBeUndefined();
  });
});

describe('parseRetryAfter', () => {
  it('accepts seconds and HTTP dates', () => {
    expect(parseRetryAfter('7')).toBe(7);
    const now = Date.UTC(2026, 10, 23, 12, 0, 0);
    expect(parseRetryAfter(new Date(now + 90_000).toUTCString(), now)).toBe(90);
    expect(parseRetryAfter('soon')).toBeUndefined();
    expect(parseRetryAfter(null)).toBeUndefined();
  });
});

describe('request', () => {
  afterEach(() => {
    vi.unstubAllGlobals();
    setCsrfToken(null);
  });

  it('sends the CSRF header only on state-changing requests, with same-origin credentials', async () => {
    const calls: { url: string; init: RequestInit }[] = [];
    vi.stubGlobal('fetch', async (url: string, init: RequestInit) => {
      calls.push({ url, init });
      return new Response('{"ok":true}', { status: 200, headers: { 'X-MoonPie-Request-Id': 'req_1', 'X-MoonPie-Queue-Position': '2' } });
    });
    setCsrfToken('tok123');
    await request('GET', '/api/keys', { query: { range: '24h', skip: undefined } });
    await request('POST', '/api/keys', { body: { name: 'a' }, priority: 'batch' });
    const [get, post] = calls;
    expect(get?.url).toBe('/api/keys?range=24h');
    // The transport hands `fetch` a Headers object: read it by name (names are case-insensitive).
    expect(new Headers(get?.init.headers).get('X-MoonPie-CSRF')).toBeNull();
    expect(get?.init.credentials).toBe('same-origin');
    const ph = new Headers(post?.init.headers);
    expect(ph.get('X-MoonPie-CSRF')).toBe('tok123');
    expect(ph.get('X-MoonPie-Priority')).toBe('batch');
    expect(ph.get('Content-Type')).toBe('application/json');
    expect(post?.init.body).toBe('{"name":"a"}');
    expect(getLastResponseMeta()).toEqual({ requestId: 'req_1', queuePosition: 2 });
  });

  it('turns error responses and network failures into ApiError, and reports 401s', async () => {
    const seen: number[] = [];
    const off = onUnauthorized((e) => seen.push(e.status));
    vi.stubGlobal('fetch', async () => new Response('{"error":{"code":"unauthorized","message":"Not signed in."}}', { status: 401 }));
    await expect(request('GET', '/api/keys')).rejects.toMatchObject({ name: 'ApiError', status: 401, code: 'unauthorized' });
    await expect(request('GET', '/api/auth/me')).rejects.toMatchObject({ status: 401 });
    expect(seen).toEqual([401]);
    off();
    vi.stubGlobal('fetch', async () => {
      throw new TypeError('fetch failed');
    });
    await expect(request('GET', '/api/keys')).rejects.toMatchObject({ status: 0, code: 'network' });
  });

  it('builds query strings', () => {
    expect(buildUrl('/a', { x: 1, y: 'b c', z: null, w: false })).toBe('/a?x=1&y=b%20c&w=false');
    expect(buildUrl('/a?k=1', { x: 2 })).toBe('/a?k=1&x=2');
    expect(buildUrl('/a', {})).toBe('/a');
  });
});

describe('credentials go to this origin only', () => {
  afterEach(() => {
    configureTransport({ apiKey: null });
    vi.unstubAllGlobals();
  });
  it('tells same-origin URLs from others', () => {
    vi.stubGlobal('location', new URL('https://ai.example.com/chat'));
    expect(isSameOriginUrl('/v1/models')).toBe(true);
    expect(isSameOriginUrl('https://ai.example.com/api/x')).toBe(true);
    expect(isSameOriginUrl('https://evil.example/api/x')).toBe(false);
    expect(isSameOriginUrl('//evil.example/api/x')).toBe(false);
    expect(isSameOriginUrl('/\\evil.example/api/x')).toBe(false);
    expect(isSameOriginUrl('http://ai.example.com/api/x')).toBe(false);
  });
  it('refuses another origin before the key is attached', async () => {
    vi.stubGlobal('location', new URL('https://ai.example.com/chat'));
    const fetchSpy = vi.fn(async () => new Response('{}', { status: 200 }));
    vi.stubGlobal('fetch', fetchSpy);
    configureTransport({ apiKey: 'mp_secret' });
    await expect(transport('https://evil.example/v1/models')).rejects.toMatchObject({ code: 'cross_origin' });
    expect(fetchSpy).not.toHaveBeenCalled();
    await transport('/v1/models');
    expect(fetchSpy).toHaveBeenCalledTimes(1);
  });
});
