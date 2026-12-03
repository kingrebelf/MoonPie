import { describe, expect, it } from 'vitest';
import { ConfigSchema } from '@moonpie/shared';
import { LoginThrottle } from '../../src/auth/throttle.js';
import { SlidingWindowLimiter } from '../../src/ratelimit/limiter.js';
import { RateLimits } from '../../src/ratelimit/limits.js';
import { ApiError } from '../../src/http/errors.js';
import { cidrWithin, isPublicAddress, rateSubject } from '../../src/util/cidr.js';

const settings = () => ConfigSchema.parse({}).settings;

describe('SlidingWindowLimiter', () => {
  const t0 = 1_000_000 * 60_000; // start of a window

  it('allows up to the limit, then refuses with a retry time', () => {
    const limiter = new SlidingWindowLimiter(60_000);
    for (let i = 0; i < 5; i += 1) expect(limiter.take('a', 5, 1, t0 + i).allowed).toBe(true);
    const denied = limiter.take('a', 5, 1, t0 + 10);
    expect(denied.allowed).toBe(false);
    expect(denied.retryAfterS).toBeGreaterThanOrEqual(1);
    expect(denied.retryAfterS).toBeLessThanOrEqual(60);
    expect(limiter.take('b', 5, 1, t0 + 10).allowed).toBe(true); // subjects are independent
  });

  it('slides: the previous window fades instead of resetting at the boundary', () => {
    const limiter = new SlidingWindowLimiter(60_000);
    for (let i = 0; i < 10; i += 1) limiter.take('a', 10, 1, t0 + 59_000);
    // Just after the boundary almost all of the previous window still counts.
    expect(limiter.take('a', 10, 1, t0 + 60_001).allowed).toBe(false);
    // Half a window later, half of it has faded: 5 fit.
    let allowed = 0;
    for (let i = 0; i < 10; i += 1) if (limiter.take('a', 10, 1, t0 + 90_000).allowed) allowed += 1;
    expect(allowed).toBe(5);
    // Two windows later nothing is left.
    expect(limiter.usage('a', t0 + 240_000)).toBe(0);
  });

  it('limit 0 means unlimited; check() does not count; add() does', () => {
    const limiter = new SlidingWindowLimiter(60_000);
    for (let i = 0; i < 1000; i += 1) expect(limiter.take('a', 0, 1, t0).allowed).toBe(true);
    const tokens = new SlidingWindowLimiter(60_000);
    expect(tokens.check('k', 100, 0, t0).allowed).toBe(true);
    tokens.add('k', 99, t0);
    expect(tokens.check('k', 100, 0, t0).allowed).toBe(true);
    tokens.add('k', 1, t0);
    expect(tokens.check('k', 100, 0, t0).allowed).toBe(false);
    expect(tokens.usage('k', t0)).toBe(100);
  });

  it('prunes idle subjects', () => {
    const limiter = new SlidingWindowLimiter(60_000);
    limiter.add('old', 3, t0);
    limiter.prune(t0 + 180_000);
    expect(limiter.usage('old', t0 + 180_000)).toBe(0);
  });
});

describe('RateLimits (three levels)', () => {
  it('per IP, per key rpm and tpm, and global', () => {
    const custom = { ...settings(), limits: { ...settings().limits, ip_rpm: 3, global_rpm: 2, ip_auth_failures_per_min: 2 } };
    const limits = new RateLimits(() => custom);
    try {
      limits.checkIp('1.1.1.1');
      limits.checkIp('1.1.1.1');
      limits.checkIp('1.1.1.1');
      expect(() => limits.checkIp('1.1.1.1')).toThrow(ApiError);
      limits.checkIp('2.2.2.2');

      limits.noteAuthFailure('3.3.3.3');
      limits.noteAuthFailure('3.3.3.3');
      expect(() => limits.checkIp('3.3.3.3')).toThrow(/failed credentials/);

      const key = { id: 'k1', rpm: 2, tpm: 50 } as Parameters<RateLimits['checkKey']>[0];
      limits.checkKey(key);
      limits.checkKey(key);
      try {
        limits.checkKey(key);
        expect.unreachable();
      } catch (error) {
        expect(error).toMatchObject({ status: 429, code: 'rate_limited' });
        expect((error as ApiError).retryAfterS).toBeGreaterThan(0);
      }
      const tokenKey = { id: 'k2', rpm: 0, tpm: 50 } as Parameters<RateLimits['checkKey']>[0];
      limits.checkKey(tokenKey);
      limits.noteTokens('k2', 60);
      expect(() => limits.checkKey(tokenKey)).toThrow(/tokens per minute/);

      limits.checkGlobal();
      limits.checkGlobal();
      expect(() => limits.checkGlobal()).toThrow(/global/);
    } finally {
      limits.close();
    }
  });
});

describe('LoginThrottle', () => {
  it('locks a username after the threshold and unlocks after the lockout period', () => {
    const custom = { ...settings(), auth: { ...settings().auth, lockout_threshold: 3, lockout_s: 60 } };
    const throttle = new LoginThrottle(() => custom);
    const now = 5_000_000;
    expect(throttle.fail('Owner', undefined, now)).toBe(false);
    expect(throttle.fail('owner', undefined, now + 1)).toBe(false);
    expect(throttle.lockedFor('owner', undefined, now + 2)).toBe(0);
    expect(throttle.fail('OWNER', undefined, now + 2)).toBe(true);
    expect(throttle.lockedFor('owner', undefined, now + 3)).toBeGreaterThan(50);
    expect(throttle.lockedFor('someone-else', undefined, now + 3)).toBe(0);
    expect(throttle.lockedFor('owner', undefined, now + 61_000)).toBe(0);
  });

  it('a success clears the count; old failures expire', () => {
    const custom = { ...settings(), auth: { ...settings().auth, lockout_threshold: 2, lockout_s: 60 } };
    const throttle = new LoginThrottle(() => custom);
    throttle.fail('a', undefined, 1000);
    throttle.succeed('a');
    expect(throttle.fail('a', undefined, 2000)).toBe(false);
    expect(throttle.fail('b', undefined, 1000)).toBe(false);
    expect(throttle.fail('b', undefined, 1000 + 61_000)).toBe(false); // the first failure is too old to count
  });

  it('limits attempts per address', () => {
    const throttle = new LoginThrottle(settings);
    const now = 600_000_000;
    for (let i = 0; i < LoginThrottle.ATTEMPTS_PER_MINUTE; i += 1) expect(throttle.attemptDelay('9.9.9.9', now)).toBe(0);
    expect(throttle.attemptDelay('9.9.9.9', now)).toBeGreaterThan(0);
    expect(throttle.attemptDelay('8.8.8.8', now)).toBe(0);
  });

  it('an address the user has signed in from is not locked out by failures from elsewhere', () => {
    const custom = { ...settings(), auth: { ...settings().auth, lockout_threshold: 3, lockout_s: 60 } };
    const throttle = new LoginThrottle(() => custom);
    const now = 7_000_000;
    throttle.succeed('owner', '192.0.2.18');
    // Someone on the internet who knows the username hammers it.
    for (let i = 0; i < 9; i += 1) throttle.fail('owner', '203.0.113.9', now + i);
    expect(throttle.lockedFor('owner', '203.0.113.9', now + 10)).toBeGreaterThan(0);
    expect(throttle.lockedFor('owner', '198.51.100.7', now + 10)).toBeGreaterThan(0); // any unknown address
    // The owner, from the address they use, still gets in.
    expect(throttle.lockedFor('owner', '192.0.2.18', now + 10)).toBe(0);
    // That address is not a free pass: its own failures lock it.
    expect(throttle.fail('owner', '192.0.2.18', now + 11)).toBe(false);
    expect(throttle.fail('owner', '192.0.2.18', now + 12)).toBe(false);
    expect(throttle.fail('owner', '192.0.2.18', now + 13)).toBe(true);
    expect(throttle.lockedFor('owner', '192.0.2.18', now + 14)).toBeGreaterThan(0);
    // Knowing the trick does not help another user's name.
    expect(throttle.lockedFor('other', '192.0.2.18', now + 14)).toBe(0);
  });

  it('caps sign-in attempts for the whole server, and counts an IPv6 /64 as one address', () => {
    const throttle = new LoginThrottle(settings);
    const now = 900_000_000;
    for (let i = 0; i < LoginThrottle.ATTEMPTS_PER_MINUTE; i += 1) expect(throttle.attemptDelay(`2001:db8:1:2::${i.toString(16)}`, now)).toBe(0);
    expect(throttle.attemptDelay('2001:db8:1:2:ffff::1', now)).toBeGreaterThan(0);
    expect(throttle.attemptDelay('2001:db8:1:3::1', now)).toBe(0);
    let refused = 0;
    for (let i = 0; i < LoginThrottle.SERVER_ATTEMPTS_PER_MINUTE + 20; i += 1) if (throttle.attemptDelay(`198.51.${Math.floor(i / 250)}.${i % 250}`, now) > 0) refused += 1;
    expect(refused).toBeGreaterThan(20);
  });
});

describe('limiter memory and subjects', () => {
  it('never tracks more subjects than its bound', () => {
    const limiter = new SlidingWindowLimiter(60_000, 100);
    const now = 60_000_000;
    for (let i = 0; i < 5000; i += 1) limiter.take(`subject-${i}`, 10, 1, now);
    expect(limiter.size).toBeLessThanOrEqual(100);
    // The newest subjects are the ones kept.
    expect(limiter.usage('subject-4999', now)).toBe(1);
  });

  it('rate-limit subjects: IPv4 by address, IPv6 by /64', () => {
    expect(rateSubject('203.0.113.7')).toBe('203.0.113.7');
    expect(rateSubject('2001:db8:aa:bb:1:2:3:4')).toBe(rateSubject('2001:db8:aa:bb:ffff:ffff:ffff:ffff'));
    expect(rateSubject('2001:db8:aa:bb::1')).not.toBe(rateSubject('2001:db8:aa:bc::1'));
    expect(rateSubject('unknown')).toBe('unknown');
    expect(cidrWithin('10.1.2.0/24', ['10.0.0.0/8'])).toBe(true);
    expect(cidrWithin('10.1.2.3', ['10.1.2.3'])).toBe(true);
    expect(cidrWithin('10.0.0.0/7', ['10.0.0.0/8'])).toBe(false);
    expect(cidrWithin('192.168.1.1', ['10.0.0.0/8'])).toBe(false);
    expect(cidrWithin('nonsense', ['0.0.0.0/0'])).toBe(false);
    // Transition prefixes that embed IPv4 are not public targets for server-side fetches.
    for (const address of ['2002:7f00:1::1', '2001:0:4136:e378:8000:63bf:3fff:fdd2', 'fec0::1', '192.88.99.1', '64:ff9b:1::1']) expect(isPublicAddress(address), address).toBe(false);
    for (const address of ['1.1.1.1', '2606:4700:4700::1111', '2001:4860:4860::8888']) expect(isPublicAddress(address), address).toBe(true);
  });
});
