/**
 * The GPU pool snapshot, kept current by the pool's event stream (`GET /api/pool/events`) instead of a fast poll.
 * The stream sends a `snapshot` first, then `switch`, `replica` and `decisions` events without a full snapshot: those
 * refetch the snapshot, at most once per {@link POOL_REFETCH_MS}. While the stream is down the old poll comes back.
 */
import { useEffect, useRef, useState } from 'react';
import type { PoolSnapshot } from '@moonpie/shared';
import { api, invalidateQueries, setQueryData, useQuery, useStream, type PoolEvent, type QueryResult, type StreamStatus } from '../../../api';

/** Poll while the stream is up, as a safety net (a missed event, a server that does not stream). */
export const POOL_STREAM_POLL_MS = 30_000;
/** Events that are not a snapshot refetch it at most this often. */
export const POOL_REFETCH_MS = 500;
/** A dropped stream is reopened after this pause; polling covers the gap. */
const RECONNECT_MS = 10_000;

/** How often the snapshot is polled: rarely while the stream is open, at the section's own rate otherwise. */
export function poolRefreshMs(status: StreamStatus, fallbackMs: number): number {
  return status === 'open' ? POOL_STREAM_POLL_MS : fallbackMs;
}

/**
 * What one stream event does to the cache: a snapshot replaces the `pool` entry (no request); anything else asks for
 * a refetch, folded into one request per {@link POOL_REFETCH_MS}. Returns a cancel for the pending refetch.
 */
export function poolEventSink(deps: { put: (snap: PoolSnapshot) => void; refetch: () => void; delayMs?: number }): { onEvent: (ev: PoolEvent) => void; cancel: () => void } {
  let timer: ReturnType<typeof setTimeout> | null = null;
  return {
    onEvent(ev) {
      if (ev.event === 'snapshot') {
        deps.put(ev.data);
        return;
      }
      if (timer) return;
      timer = setTimeout(() => {
        timer = null;
        deps.refetch();
      }, deps.delayMs ?? POOL_REFETCH_MS);
    },
    cancel() {
      if (timer) clearTimeout(timer);
      timer = null;
    },
  };
}

/** The pool snapshot for a settings section; `fallbackMs` is the poll while the stream is down. */
export function usePool(fallbackMs = 2500): QueryResult<PoolSnapshot> {
  const [attempt, setAttempt] = useState(0);
  const sinkRef = useRef<ReturnType<typeof poolEventSink> | null>(null);
  sinkRef.current ??= poolEventSink({ put: (snap) => setQueryData('pool', snap), refetch: () => invalidateQueries((key) => key === 'pool') });
  useEffect(() => () => sinkRef.current?.cancel(), []);
  // One stream per mounted section; it closes when the section unmounts (the server caps open streams per credential).
  const live = useStream((signal) => api.pool.events({ signal }), [attempt], (ev) => sinkRef.current?.onEvent(ev));
  useEffect(() => {
    if (live.status !== 'error' && live.status !== 'closed') return;
    const timer = setTimeout(() => setAttempt((n) => n + 1), RECONNECT_MS);
    return () => clearTimeout(timer);
  }, [live.status]);
  return useQuery('pool', (signal) => api.pool.snapshot({ signal }), { refreshMs: poolRefreshMs(live.status, fallbackMs) });
}
