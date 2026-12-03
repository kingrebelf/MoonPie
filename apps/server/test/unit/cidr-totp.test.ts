import { describe, expect, it } from 'vitest';
import { cidrContains, ipAllowed, isLoopback, isPublicAddress, normalizeIp, parseCidr } from '../../src/util/cidr.js';
import { base32Decode, base32Encode, generateTotpSecret, hotp, otpauthUrl, totp, verifyTotp } from '../../src/util/totp.js';

describe('CIDR', () => {
  it('matches IPv4 ranges', () => {
    const cidr = parseCidr('10.1.0.0/16')!;
    expect(cidrContains(cidr, '10.1.255.3')).toBe(true);
    expect(cidrContains(cidr, '10.2.0.1')).toBe(false);
    expect(ipAllowed(['192.168.1.5'], '192.168.1.5')).toBe(true);
    expect(ipAllowed(['192.168.1.5'], '192.168.1.6')).toBe(false);
    expect(ipAllowed(['0.0.0.0/0'], '8.8.8.8')).toBe(true);
    expect(ipAllowed(['0.0.0.0/0'], '2001:db8::1')).toBe(false);
  });

  it('matches IPv6 ranges, compressed forms and zones', () => {
    expect(ipAllowed(['2001:db8::/32'], '2001:db8:1234::1')).toBe(true);
    expect(ipAllowed(['2001:db8::/32'], '2001:db9::1')).toBe(false);
    expect(ipAllowed(['::1'], '::1')).toBe(true);
    expect(ipAllowed(['fe80::/10'], 'fe80::1%eth0')).toBe(true);
    expect(ipAllowed(['::/0'], '2001:db8::1')).toBe(true);
    expect(ipAllowed(['2001:db8:0:0:0:0:0:0/126'], '2001:db8::3')).toBe(true);
    expect(ipAllowed(['2001:db8::/126'], '2001:db8::4')).toBe(false);
  });

  it('treats IPv4-mapped IPv6 as IPv4', () => {
    expect(ipAllowed(['10.0.0.0/8'], '::ffff:10.2.3.4')).toBe(true);
    expect(ipAllowed(['::ffff:10.0.0.0/104'], '10.9.9.9')).toBe(true);
    expect(normalizeIp('::ffff:127.0.0.1')).toBe('127.0.0.1');
  });

  it('rejects malformed input; an empty list allows everything', () => {
    for (const bad of ['', 'abc', '10.0.0.0/33', '10.0.0/8', '2001:db8::/129', '1.2.3.4/x', '1.2.3.256']) expect(parseCidr(bad)).toBeNull();
    expect(ipAllowed([], '1.2.3.4')).toBe(true);
    expect(ipAllowed(['garbage'], '1.2.3.4')).toBe(false);
    expect(ipAllowed(['10.0.0.0/8'], 'unknown')).toBe(false);
  });

  it('classifies loopback and non-public addresses (SSRF guard)', () => {
    expect(isLoopback('127.0.0.1')).toBe(true);
    expect(isLoopback('127.8.9.1')).toBe(true);
    expect(isLoopback('::1')).toBe(true);
    expect(isLoopback('::ffff:127.0.0.1')).toBe(true);
    expect(isLoopback('10.0.0.1')).toBe(false);
    expect(isLoopback(undefined)).toBe(false);
    for (const address of ['127.0.0.1', '10.0.0.1', '172.16.5.5', '192.168.1.1', '169.254.169.254', '100.64.0.1', '0.0.0.0', '::1', '::', 'fe80::1', 'fd00::1', '::ffff:10.0.0.1', '::ffff:127.0.0.1', 'nonsense']) {
      expect(isPublicAddress(address), address).toBe(false);
    }
    for (const address of ['8.8.8.8', '1.1.1.1', '2606:4700:4700::1111']) expect(isPublicAddress(address), address).toBe(true);
  });
});

describe('TOTP (RFC 6238 / RFC 4226)', () => {
  // RFC 4226 appendix D: secret "12345678901234567890".
  const secret = Buffer.from('12345678901234567890');
  const secret32 = base32Encode(secret);

  it('matches the RFC 4226 HOTP test vectors', () => {
    const expected = ['755224', '287082', '359152', '969429', '338314', '254676', '287922', '162583', '399871', '520489'];
    expected.forEach((code, counter) => expect(hotp(secret, counter)).toBe(code));
  });

  it('matches the RFC 6238 SHA-1 test vectors (last 6 of the 8 digits)', () => {
    const vectors: [number, string][] = [[59, '287082'], [1111111109, '081804'], [1111111111, '050471'], [1234567890, '005924'], [2000000000, '279037'], [20000000000, '353130']];
    for (const [seconds, code] of vectors) expect(totp(secret32, seconds * 1000)).toBe(code);
  });

  it('base32 round-trips and tolerates spaces and lower case', () => {
    expect(base32Encode(Buffer.from('foobar'))).toBe('MZXW6YTBOI');
    expect(base32Decode('mzxw 6ytb oi').toString()).toBe('foobar');
    expect(base32Decode(secret32).equals(secret)).toBe(true);
    expect(() => base32Decode('!!!')).toThrow();
  });

  it('accepts one step of drift, returns the matched step, rejects everything else', () => {
    const now = 1_700_000_000_000;
    const step = Math.floor(now / 30000);
    expect(verifyTotp(secret32, totp(secret32, now), now)).toBe(step);
    expect(verifyTotp(secret32, totp(secret32, now - 30000), now)).toBe(step - 1);
    expect(verifyTotp(secret32, totp(secret32, now + 30000), now)).toBe(step + 1);
    expect(verifyTotp(secret32, totp(secret32, now - 90000), now)).toBeNull();
    expect(verifyTotp(secret32, '12345', now)).toBeNull();
    expect(verifyTotp(secret32, 'abcdef', now)).toBeNull();
  });

  it('generates 160-bit secrets and otpauth URLs', () => {
    const generated = generateTotpSecret();
    expect(generated).toMatch(/^[A-Z2-7]{32}$/);
    expect(otpauthUrl(generated, 'owner')).toBe(`otpauth://totp/Moon-Pie%3Aowner?secret=${generated}&issuer=Moon-Pie&algorithm=SHA1&digits=6&period=30`);
  });
});
