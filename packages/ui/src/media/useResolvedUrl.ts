import { useEffect, useRef, useState } from 'react';
import type { MediaFile, MediaUrlResolver } from './types';

export interface ResolvedUrl {
  src: string | null;
  loading: boolean;
  error: Error | null;
}

const keyOf = (f: MediaFile | null | undefined): string => (f ? `${f.job_id ?? ''}|${f.role}|${f.path}` : '');

/**
 * The URL of a media file through the caller's resolver. A resolver that answers synchronously is used during the
 * first render (and on the server); a promise is awaited. The resolver may change identity on every render: only
 * a different file asks again.
 */
export function useResolvedUrl(file: MediaFile | null | undefined, resolve: MediaUrlResolver): ResolvedUrl {
  const resolver = useRef(resolve);
  resolver.current = resolve;
  const key = keyOf(file);
  // A promise the first render already asked for, so the effect does not ask twice.
  const first = useRef<{ key: string; promise: Promise<string> } | null>(null);
  const [state, setState] = useState<ResolvedUrl & { key: string }>(() => initial(file, resolve, key, (promise) => { first.current = { key, promise }; }));
  useEffect(() => {
    if (!file) {
      setState({ src: null, loading: false, error: null, key });
      return;
    }
    let alive = true;
    let out: string | Promise<string>;
    try {
      const early = first.current?.key === key ? first.current.promise : null;
      first.current = null;
      out = early ?? resolver.current(file);
    } catch (e) {
      setState({ src: null, loading: false, error: asError(e), key });
      return;
    }
    if (typeof out === 'string') {
      setState((cur) => (cur.src === out && cur.key === key ? cur : { src: out as string, loading: false, error: null, key }));
      return;
    }
    setState((cur) => (cur.key === key && cur.src ? cur : { src: null, loading: true, error: null, key }));
    out.then(
      (src) => { if (alive) setState({ src, loading: false, error: null, key }); },
      (e: unknown) => { if (alive) setState({ src: null, loading: false, error: asError(e), key }); },
    );
    return () => {
      alive = false;
    };
    // eslint-disable-next-line react-hooks/exhaustive-deps -- `key` stands for the file
  }, [key]);
  return state.key === key ? state : { src: null, loading: !!file, error: null };
}

function initial(file: MediaFile | null | undefined, resolve: MediaUrlResolver, key: string, keep: (p: Promise<string>) => void): ResolvedUrl & { key: string } {
  if (!file) return { src: null, loading: false, error: null, key };
  try {
    const out = resolve(file);
    if (typeof out === 'string') return { src: out, loading: false, error: null, key };
    // The effect awaits it again; swallow here so an early rejection is not reported as unhandled.
    out.catch(() => undefined);
    keep(out);
  } catch {
    /* the effect reports it */
  }
  return { src: null, loading: true, error: null, key };
}

const asError = (e: unknown): Error => (e instanceof Error ? e : new Error(String(e)));
