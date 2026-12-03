import type { Settings } from '@moonpie/shared';
import { describe, expect, it } from 'vitest';
import { ApiError } from '../../src/http/errors.js';
import { StreamLimiter } from '../../src/ratelimit/streams.js';

function limiter(perCredential: number, perIp: number): { streams: StreamLimiter; limits: { streams_per_credential: number; streams_per_ip: number } } {
  const limits = { streams_per_credential: perCredential, streams_per_ip: perIp };
  return { streams: new StreamLimiter(() => ({ limits }) as unknown as Settings), limits };
}

function refusal(run: () => unknown): ApiError {
  try {
    run();
  } catch (error) {
    if (error instanceof ApiError) return error;
    throw error;
  }
  throw new Error('expected a refusal');
}

describe('StreamLimiter', () => {
  it('caps open streams per credential, with a 429 that says which limit and when to retry', () => {
    const { streams } = limiter(2, 0);
    const first = streams.acquire('key:a', '198.51.100.1');
    streams.acquire('key:a', '198.51.100.2');
    const error = refusal(() => streams.acquire('key:a', '198.51.100.3'));
    expect(error).toMatchObject({ status: 429, code: 'rate_limited', retryAfterS: 5, message: 'too many streams are open with this credential (limit 2); close one and try again' });
    // Another credential is not affected; a refusal takes no slot.
    streams.acquire('key:b', '198.51.100.3');
    expect(streams.count('key:a')).toBe(2);
    first();
    expect(streams.count('key:a')).toBe(1);
    streams.acquire('key:a', '198.51.100.3');
  });

  it('caps open streams per address across credentials, and counts a caller without a credential by address only', () => {
    const { streams } = limiter(1, 3);
    streams.acquire('key:a', '203.0.113.7');
    streams.acquire('user:u1', '203.0.113.7');
    const anonymous = streams.acquire(null, '203.0.113.7');
    const error = refusal(() => streams.acquire('key:c', '203.0.113.7'));
    expect(error).toMatchObject({ status: 429, code: 'rate_limited', retryAfterS: 5, message: 'too many streams are open from this address (limit 3); close one and try again' });
    expect(refusal(() => streams.acquire(null, '203.0.113.7')).message).toContain('from this address');
    expect(streams.snapshot()).toEqual({ 'key:a': 1, 'user:u1': 1, 'ip:203.0.113.7': 3 });
    anonymous();
    // Anonymous streams are not bound by the per-credential limit: only the address counts.
    streams.acquire(null, '203.0.113.7');
    expect(streams.count('ip:203.0.113.7')).toBe(3);
  });

  it('counts an IPv6 /64 as one address', () => {
    const { streams } = limiter(0, 2);
    streams.acquire(null, '2001:db8:1:2::1');
    streams.acquire(null, '2001:db8:1:2:ffff::9');
    expect(() => streams.acquire(null, '2001:db8:1:2:abcd::1')).toThrow(/from this address/);
    streams.acquire(null, '2001:db8:1:3::1');
  });

  it('releases once however often release is called, and forgets subjects with nothing open', () => {
    const { streams } = limiter(1, 1);
    const release = streams.acquire('key:a', '127.0.0.1');
    release();
    release();
    expect(streams.snapshot()).toEqual({});
    const again = streams.acquire('key:a', '127.0.0.1');
    expect(streams.count('key:a')).toBe(1);
    again();
  });

  it('treats 0 as unlimited and reads the limits live', () => {
    const { streams, limits } = limiter(0, 0);
    for (let i = 0; i < 500; i += 1) streams.acquire('key:a', '127.0.0.1');
    limits.streams_per_credential = 10;
    expect(() => streams.acquire('key:a', '127.0.0.1')).toThrow(/with this credential \(limit 10\)/);
    limits.streams_per_credential = 0;
    limits.streams_per_ip = 5;
    expect(() => streams.acquire('key:a', '127.0.0.1')).toThrow(/from this address \(limit 5\)/);
  });
});
