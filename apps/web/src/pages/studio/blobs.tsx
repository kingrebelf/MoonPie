/**
 * Result files need the session cookie or the API key, so `<img>`, `<audio>`, `<video>` and the GLB loader cannot
 * fetch them by URL. This module fetches each URL once through the API layer, hands out an object URL, counts its
 * users and revokes it a little after the last one is gone.
 *
 * A gallery mounts up to 200 thumbnails, so (UI-11): at most `MAX_FETCHES` downloads run at once, the newest request
 * first (what just scrolled into view wins); a download nobody waits for any more is aborted; and `AuthImg` with
 * `loading="lazy"` asks for its file only once it comes near the viewport.
 */
import { cloneElement, isValidElement, useCallback, useEffect, useRef, useState, type CSSProperties, type ImgHTMLAttributes, type ReactElement, type ReactNode, type Ref } from 'react';
import { api } from '../../api';

interface Entry {
  promise: Promise<Blob>;
  blob: Blob | null;
  objectUrl: string | null;
  refs: number;
  timer: ReturnType<typeof setTimeout> | null;
  controller: AbortController;
}
const cache = new Map<string, Entry>();
const LINGER_MS = 20_000;

/** Downloads at once: the browser's per-host connection limit on HTTP/1.1, so the rest of the app is not starved. */
export const MAX_FETCHES = 6;
let running = 0;
const waiting: { start: () => void; signal: AbortSignal }[] = [];

function abortError(): Error {
  return new DOMException('The download was no longer needed.', 'AbortError');
}

/** Run `job` when a slot is free; the latest request is served first. Aborting while queued never starts it. */
function limited<T>(job: () => Promise<T>, signal: AbortSignal): Promise<T> {
  return new Promise<T>((resolve, reject) => {
    const start = () => {
      running += 1;
      job().then(resolve, reject).finally(() => {
        running -= 1;
        pump();
      });
    };
    if (running < MAX_FETCHES) {
      start();
      return;
    }
    const item = { start, signal };
    waiting.push(item);
    signal.addEventListener('abort', () => {
      const i = waiting.indexOf(item);
      if (i >= 0) waiting.splice(i, 1);
      reject(abortError());
    }, { once: true });
  });
}

function pump(): void {
  while (running < MAX_FETCHES && waiting.length > 0) {
    const item = waiting.pop() as { start: () => void; signal: AbortSignal };
    if (!item.signal.aborted) item.start();
  }
}

function acquire(url: string): Entry {
  let entry = cache.get(url);
  if (!entry) {
    const controller = new AbortController();
    const fresh: Entry = { promise: limited(() => api.jobs.blob(url, { signal: controller.signal }), controller.signal), blob: null, objectUrl: null, refs: 0, timer: null, controller };
    fresh.promise.then(
      (blob) => { fresh.blob = blob; },
      () => {
        if (cache.get(url) === fresh) cache.delete(url);
      },
    );
    cache.set(url, fresh);
    entry = fresh;
  }
  if (entry.timer) {
    clearTimeout(entry.timer);
    entry.timer = null;
  }
  entry.refs += 1;
  return entry;
}

function release(url: string, entry: Entry): void {
  entry.refs -= 1;
  if (entry.refs > 0 || entry.timer) return;
  if (!entry.blob) {
    // Still downloading (or queued) and nobody wants it: stop it now instead of finishing it for the cache.
    entry.controller.abort();
    if (cache.get(url) === entry) cache.delete(url);
    return;
  }
  entry.timer = setTimeout(() => {
    if (entry.refs > 0) return;
    if (entry.objectUrl) URL.revokeObjectURL(entry.objectUrl);
    if (cache.get(url) === entry) cache.delete(url);
  }, LINGER_MS);
}

/**
 * Hold the file behind a URL (shared with every other user of it) until `release`; the download is aborted when
 * every holder released it before it arrived. `useBlobUrl` is this plus React state.
 */
export function holdBlob(url: string): { promise: Promise<Blob>; release: () => void } {
  const entry = acquire(url);
  let held = true;
  return { promise: entry.promise, release: () => { if (held) { held = false; release(url, entry); } } };
}

/** Forget a URL whose content changed on the server (a new thumbnail). */
export function dropBlob(url: string): void {
  const entry = cache.get(url);
  if (!entry) return;
  cache.delete(url);
  if (entry.refs > 0) return;
  if (entry.objectUrl) URL.revokeObjectURL(entry.objectUrl);
  if (!entry.blob) entry.controller.abort();
}

/**
 * Fetch a URL now (once, shared with `useBlobUrl`) and answer its object URL. The entry is held for as long as the
 * page lives: callers are players that fetch on demand and keep playing what they fetched.
 */
export async function loadBlobUrl(url: string): Promise<string> {
  const entry = acquire(url);
  const blob = await entry.promise;
  entry.objectUrl ??= URL.createObjectURL(blob);
  return entry.objectUrl;
}

export interface BlobState {
  /** An object URL, once the file is here. */
  src: string | null;
  blob: Blob | null;
  loading: boolean;
  error: Error | null;
}
const IDLE: BlobState = { src: null, blob: null, loading: false, error: null };

/** The file behind an API URL as an object URL. `null` fetches nothing. */
export function useBlobUrl(url: string | null | undefined): BlobState {
  const [state, setState] = useState<BlobState>(url ? { ...IDLE, loading: true } : IDLE);
  useEffect(() => {
    if (!url) {
      setState(IDLE);
      return;
    }
    let alive = true;
    const entry = acquire(url);
    if (entry.blob && entry.objectUrl) setState({ src: entry.objectUrl, blob: entry.blob, loading: false, error: null });
    else {
      setState({ ...IDLE, loading: true });
      entry.promise.then(
        (blob) => {
          entry.objectUrl ??= URL.createObjectURL(blob);
          if (alive) setState({ src: entry.objectUrl, blob, loading: false, error: null });
        },
        (e: unknown) => { if (alive) setState({ ...IDLE, error: e instanceof Error ? e : new Error(String(e)) }); },
      );
    }
    return () => {
      alive = false;
      release(url, entry);
    };
  }, [url]);
  return state;
}

/** One observer for every lazy picture of the page: a file is fetched once its placeholder is within 400 px. */
let observer: IntersectionObserver | null = null;
const watchers = new Map<Element, () => void>();

/** True where the browser can tell us about visibility (not in old browsers or a test without a DOM). */
export function canObserve(): boolean {
  return typeof IntersectionObserver !== 'undefined';
}

/** Call `onSeen` once, the first time `el` comes near the viewport. Answers a function that stops watching. */
export function observeOnce(el: Element, onSeen: () => void): () => void {
  observer ??= new IntersectionObserver((entries) => {
    for (const e of entries) {
      if (!e.isIntersecting) continue;
      const seen = watchers.get(e.target);
      if (!seen) continue;
      watchers.delete(e.target);
      observer?.unobserve(e.target);
      seen();
    }
  }, { rootMargin: '400px' });
  watchers.set(el, onSeen);
  observer.observe(el);
  return () => {
    if (watchers.delete(el)) observer?.unobserve(el);
  };
}

/**
 * `[ref, seen]`: `seen` turns true once the element given to `ref` has come near the viewport, and stays true.
 * Not lazy, or no IntersectionObserver: seen at once.
 */
export function useSeen(lazy: boolean): [(el: Element | null) => void, boolean] {
  const [seen, setSeen] = useState(() => !lazy || !canObserve());
  const stop = useRef<(() => void) | null>(null);
  const ref = useCallback((el: Element | null) => {
    stop.current?.();
    stop.current = null;
    if (el && !seen) stop.current = observeOnce(el, () => setSeen(true));
  }, [seen]);
  useEffect(() => () => stop.current?.(), []);
  return [ref, seen || !lazy];
}

/** Test hook: forget the cache, the queue and the observer. */
export function resetBlobsForTest(): void {
  for (const entry of cache.values()) entry.controller.abort();
  cache.clear();
  waiting.length = 0;
  running = 0;
  observer = null;
  watchers.clear();
}

export interface AuthImgProps extends Omit<ImgHTMLAttributes<HTMLImageElement>, 'src'> {
  /** API URL of the picture (fetched with the session or the key). */
  src: string | null | undefined;
  /** Shown while loading and when the picture cannot be fetched. */
  fallback?: ReactNode;
  /**
   * Fetch only once the placeholder comes near the viewport (default: when `loading="lazy"`). Pass `false` where the
   * picture is needed at once (the lightbox, form pickers).
   */
  lazy?: boolean;
}

const GATE_STYLE: CSSProperties = { display: 'block', width: '100%', height: '100%' };

/** `<img>` for a picture behind the API. */
export function AuthImg({ src, fallback = null, alt = '', lazy, ...rest }: AuthImgProps) {
  const [ref, seen] = useSeen(lazy ?? rest.loading === 'lazy');
  const blob = useBlobUrl(seen ? src : null);
  if (blob.src) return <img {...rest} src={blob.src} alt={alt} />;
  if (seen) return <>{fallback}</>;
  // Watch the placeholder itself when it is a plain element, so its layout does not change; else wrap it.
  if (isValidElement(fallback) && typeof fallback.type === 'string') return cloneElement(fallback as ReactElement<{ ref?: Ref<Element> }>, { ref });
  return <span ref={ref} style={GATE_STYLE}>{fallback}</span>;
}
