/** UI-20: the GPU pool page follows the pool event stream and polls only while it is down. */
import { describe, expect, it, vi } from 'vitest';
import type { PoolSnapshot } from '@moonpie/shared';
import { POOL_STREAM_POLL_MS, poolEventSink, poolRefreshMs } from '../../src/pages/settings/sections/usePool';

describe('pool event stream', () => {
  it('puts a snapshot event in the cache without a request', () => {
    const put = vi.fn();
    const refetch = vi.fn();
    const sink = poolEventSink({ put, refetch });
    const snap = { gpus: [], replicas: [], models: [] } as unknown as PoolSnapshot;
    sink.onEvent({ event: 'snapshot', data: snap });
    expect(put).toHaveBeenCalledWith(snap);
    expect(refetch).not.toHaveBeenCalled();
  });

  it('folds replica, switch and decisions events into one refetch per window', () => {
    vi.useFakeTimers();
    try {
      const refetch = vi.fn();
      const sink = poolEventSink({ put: vi.fn(), refetch, delayMs: 500 });
      sink.onEvent({ event: 'replica', data: {} });
      sink.onEvent({ event: 'decisions', data: [] });
      sink.onEvent({ event: 'switch', data: {} as never });
      expect(refetch).not.toHaveBeenCalled();
      vi.advanceTimersByTime(500);
      expect(refetch).toHaveBeenCalledTimes(1);
      sink.onEvent({ event: 'replica', data: {} });
      sink.cancel();
      vi.advanceTimersByTime(1000);
      expect(refetch).toHaveBeenCalledTimes(1);
    } finally {
      vi.useRealTimers();
    }
  });

  it('polls rarely while the stream is open and at the old rate otherwise', () => {
    expect(poolRefreshMs('open', 2500)).toBe(POOL_STREAM_POLL_MS);
    for (const s of ['idle', 'connecting', 'error', 'closed'] as const) expect(poolRefreshMs(s, 2500)).toBe(2500);
    expect(poolRefreshMs('error', 10_000)).toBe(10_000);
  });
});
