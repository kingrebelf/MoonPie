import { afterEach, describe, expect, it, vi } from 'vitest';
import { modelLoadingOf } from '@moonpie/shared';
import { ApiError, request } from '../../src/api';
import { cancelLoadingWaits, getLoadingWaits, subscribeLoadingWaits } from '../../src/api/loading';
import { loadingText } from '../../src/components/ModelLoading';

const loading = (eta = 120, retry = '1') =>
  new Response(JSON.stringify({ error: { code: 'model_loading', message: `model loading, ~${eta} s` }, loading: { model: 'cosyvoice', eta_s: eta } }), { status: 503, headers: { 'content-type': 'application/json', 'Retry-After': retry } });

afterEach(() => {
  vi.unstubAllGlobals();
  vi.useRealTimers();
});

describe('model loading (cold starts answer 503 model_loading + Retry-After)', () => {
  it('reads the answer in every shape the server may send', () => {
    expect(modelLoadingOf(503, { error: { code: 'model_loading', message: 'model loading, ~95 s' } }, 7)).toMatchObject({ etaS: 95, retryAfterS: 7, model: null });
    expect(modelLoadingOf(503, { error: { type: 'model_loading', message: 'x' }, loading: { model: 'm', eta_s: 30 } }, null)).toMatchObject({ model: 'm', etaS: 30, retryAfterS: 15 });
    expect(modelLoadingOf(503, { error: { code: 'model_loading', message: 'x' } }, 9999)?.retryAfterS).toBe(60);
    expect(modelLoadingOf(503, { error: { code: 'queue_full', message: 'x' } }, 5)).toBeNull();
    expect(modelLoadingOf(429, { error: { code: 'model_loading', message: 'x' } }, 5)).toBeNull();
  });

  it('the transport waits as told, shows the wait, and sends the same request again', async () => {
    vi.useFakeTimers();
    const bodies: unknown[] = [];
    let n = 0;
    vi.stubGlobal('fetch', async (_url: string, init: RequestInit) => {
      bodies.push(init.body);
      n++;
      return n < 3 ? loading(120 - n * 10) : new Response(JSON.stringify({ ok: true }), { status: 200, headers: { 'content-type': 'application/json' } });
    });
    const seen: number[] = [];
    const off = subscribeLoadingWaits(() => seen.push(getLoadingWaits().length));
    const p = request<{ ok: boolean }>('POST', '/v1/audio/speech', { body: { input: 'hi' } });
    await vi.advanceTimersByTimeAsync(2500);
    expect(await p).toEqual({ ok: true });
    off();
    expect(n).toBe(3);
    expect(new Set(bodies)).toEqual(new Set(['{"input":"hi"}']));
    expect(seen[0]).toBe(1);
    expect(getLoadingWaits()).toHaveLength(0);
  });

  it('"Stop waiting" rejects with the server\'s own answer; an abort stays an abort', async () => {
    vi.stubGlobal('fetch', async () => loading(100, '30'));
    const p = request('POST', '/v1/audio/speech', { body: {} });
    await vi.waitFor(() => expect(getLoadingWaits()).toHaveLength(1));
    expect(loadingText(getLoadingWaits()).title).toBe('Loading cosyvoice, ~100 s');
    cancelLoadingWaits();
    await expect(p).rejects.toMatchObject({ status: 503, code: 'model_loading' });
    await expect(p).rejects.toBeInstanceOf(ApiError);
    const ctl = new AbortController();
    const q = request('POST', '/v1/audio/speech', { body: {}, signal: ctl.signal });
    await vi.waitFor(() => expect(getLoadingWaits()).toHaveLength(1));
    ctl.abort();
    await expect(q).rejects.toMatchObject({ name: 'AbortError' });
    expect(getLoadingWaits()).toHaveLength(0);
  });

  it('gives up after ten minutes with the loading error', async () => {
    vi.useFakeTimers();
    vi.stubGlobal('fetch', async () => loading(900, '60'));
    const p = request('POST', '/v1/audio/speech', { body: {} });
    const done = expect(p).rejects.toMatchObject({ code: 'model_loading' });
    await vi.advanceTimersByTimeAsync(11 * 60_000);
    await done;
  });

  it('other 503s are not retried', async () => {
    let n = 0;
    vi.stubGlobal('fetch', async () => (n++, new Response(JSON.stringify({ error: { code: 'queue_full', message: 'full' } }), { status: 503, headers: { 'Retry-After': '1' } })));
    await expect(request('POST', '/v1/audio/speech', { body: {} })).rejects.toMatchObject({ code: 'queue_full' });
    expect(n).toBe(1);
  });
});
