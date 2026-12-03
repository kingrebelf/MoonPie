/**
 * UI-11: result files behind the API are fetched lazily, at most `MAX_FETCHES` at once (newest first), and a
 * download nobody waits for any more is aborted and forgotten.
 */
import { createElement } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

interface Call { url: string; signal: AbortSignal | undefined; resolve: (b: Blob) => void; reject: (e: unknown) => void }
const calls: Call[] = [];

vi.mock('../../src/api', () => ({
  api: {
    jobs: {
      blob: (url: string, o?: { signal?: AbortSignal }) => new Promise<Blob>((resolve, reject) => {
        calls.push({ url, signal: o?.signal, resolve, reject });
        o?.signal?.addEventListener('abort', () => reject(new DOMException('aborted', 'AbortError')));
      }),
    },
  },
}));

const { AuthImg, MAX_FETCHES, holdBlob, observeOnce, resetBlobsForTest } = await import('../../src/pages/studio/blobs');

/** A stand-in IntersectionObserver: `intersect(el)` reports an element as near the viewport. */
class FakeObserver {
  static last: FakeObserver | null = null;
  observed = new Set<Element>();
  constructor(private readonly cb: (entries: { target: Element; isIntersecting: boolean }[]) => void) { FakeObserver.last = this; }
  observe(el: Element) { this.observed.add(el); }
  unobserve(el: Element) { this.observed.delete(el); }
  disconnect() { this.observed.clear(); }
  intersect(el: Element) { if (this.observed.has(el)) this.cb([{ target: el, isIntersecting: true }]); }
}

const flush = () => new Promise((r) => setTimeout(r, 0));

beforeEach(() => {
  calls.length = 0;
  resetBlobsForTest();
  vi.stubGlobal('IntersectionObserver', FakeObserver);
});
afterEach(() => {
  vi.unstubAllGlobals();
  resetBlobsForTest();
});

describe('blob downloads', () => {
  it(`runs at most ${MAX_FETCHES} at once and serves the newest request first`, async () => {
    const holds = Array.from({ length: 10 }, (_, i) => holdBlob(`/f/${i}`));
    for (const h of holds) h.promise.catch(() => {});
    expect(calls.map((c) => c.url)).toEqual(['/f/0', '/f/1', '/f/2', '/f/3', '/f/4', '/f/5']);
    calls[0]?.resolve(new Blob(['x']));
    await flush();
    expect(calls[6]?.url).toBe('/f/9');
  });

  it('shares one download per URL', () => {
    const a = holdBlob('/same');
    const b = holdBlob('/same');
    expect(calls).toHaveLength(1);
    expect(a.promise).toBe(b.promise);
  });

  it('aborts a download when its last holder lets go before it arrives, and forgets it', async () => {
    const a = holdBlob('/gone');
    a.promise.catch(() => {});
    const b = holdBlob('/gone');
    a.release();
    expect(calls[0]?.signal?.aborted).toBe(false);
    b.release();
    expect(calls[0]?.signal?.aborted).toBe(true);
    await flush();
    holdBlob('/gone').promise.catch(() => {});
    expect(calls).toHaveLength(2);
  });

  it('never starts a queued download that was released while waiting', async () => {
    const busy = Array.from({ length: MAX_FETCHES }, (_, i) => holdBlob(`/busy/${i}`));
    const queued = holdBlob('/queued');
    queued.promise.catch(() => {});
    queued.release();
    await expect(queued.promise).rejects.toMatchObject({ name: 'AbortError' });
    calls[0]?.resolve(new Blob(['x']));
    await flush();
    expect(calls.map((c) => c.url)).not.toContain('/queued');
    expect(busy).toHaveLength(MAX_FETCHES);
  });

  it('keeps a finished file after release (for the linger time) instead of aborting it', async () => {
    const a = holdBlob('/done');
    calls[0]?.resolve(new Blob(['x']));
    await a.promise;
    a.release();
    expect(calls[0]?.signal?.aborted).toBe(false);
    holdBlob('/done');
    expect(calls).toHaveLength(1);
  });
});

describe('lazy pictures', () => {
  it('20 off-screen thumbnails fetch nothing; 3 that come into view fetch 3', () => {
    const els = Array.from({ length: 20 }, (_, i) => ({ id: i }) as unknown as Element);
    for (const [i, el] of els.entries()) observeOnce(el, () => { holdBlob(`/thumb/${i}`).promise.catch(() => {}); });
    expect(calls).toHaveLength(0);
    for (const el of els.slice(0, 3)) FakeObserver.last?.intersect(el);
    expect(calls.map((c) => c.url)).toEqual(['/thumb/0', '/thumb/1', '/thumb/2']);
    // Seen once is enough: scrolling past again does not fetch twice.
    FakeObserver.last?.intersect(els[0] as Element);
    expect(calls).toHaveLength(3);
  });

  it('a lazy AuthImg draws its placeholder until seen; an eager one is not gated', () => {
    const lazy = renderToStaticMarkup(createElement(AuthImg, { src: '/x', loading: 'lazy', fallback: createElement('span', { className: 'wait' }) }));
    expect(lazy).toBe('<span class="wait"></span>');
    const wrapped = renderToStaticMarkup(createElement(AuthImg, { src: '/x', loading: 'lazy', fallback: 'text' }));
    expect(wrapped).toContain('<span style="display:block;width:100%;height:100%">text</span>');
    const eager = renderToStaticMarkup(createElement(AuthImg, { src: '/x', loading: 'lazy', lazy: false, fallback: 'text' }));
    expect(eager).toBe('text');
  });
});
