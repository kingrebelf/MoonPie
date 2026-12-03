import { execFileSync } from 'node:child_process';
import { describe, expect, it } from 'vitest';
import { encodeQr, qrPath } from '../../src/pages/auth/qr';

const URL_ = 'otpauth://totp/Moon-Pie:owner?secret=JBSWY3DPEHPK3PXPJBSWY3DPEHPK3PXP&issuer=Moon-Pie&algorithm=SHA1&digits=6&period=30';
const rows = (text: string, mask?: number): string[] => encodeQr(text, mask).modules.map((r) => r.map((v) => (v ? '1' : '0')).join(''));

/** The same text from libqrencode, when it is installed (level M, 8-bit mode, no margin). */
function reference(text: string): string[] | null {
  try {
    const out = execFileSync('qrencode', ['-t', 'ASCII', '-l', 'M', '-8', '-m', '0', text], { encoding: 'utf8' });
    const lines = out.split('\n').filter((l) => l.length > 0);
    return lines.map((line) => line.padEnd(lines.length * 2, ' ').replace(/(..)/g, (_, p: string) => (p === '##' ? '1' : '0')));
  } catch {
    return null;
  }
}

describe('QR encoder', () => {
  it('builds a well-formed symbol', () => {
    const qr = encodeQr(URL_);
    expect(qr.size).toBe(qr.version * 4 + 17);
    expect(qr.modules).toHaveLength(qr.size);
    const r = rows(URL_);
    // Finder patterns in three corners, timing pattern, dark module.
    expect(r[0]?.slice(0, 7)).toBe('1111111');
    expect(r[3]?.slice(0, 7)).toBe('1011101');
    expect(r[0]?.slice(-7)).toBe('1111111');
    expect(r[qr.size - 1]?.slice(0, 7)).toBe('1111111');
    expect(r[6]?.slice(8, 13)).toBe('10101');
    expect(r[qr.size - 8]?.[8]).toBe('1');
    expect(qrPath(qr, 4).startsWith('M4 4h7v1h-7z')).toBe(true);
    expect(() => encodeQr('x'.repeat(500))).toThrow();
  });
  it('picks a larger version as the text grows', () => {
    expect(encodeQr('hi').version).toBe(1);
    expect(encodeQr('a'.repeat(60)).version).toBe(4);
    expect(encodeQr('a'.repeat(200)).version).toBe(10);
  });
  it('matches libqrencode module for module (one of the eight masks)', (ctx) => {
    if (!reference('probe')) return ctx.skip();
    for (const text of ['hi', URL_, 'a'.repeat(60), 'b'.repeat(130), 'c'.repeat(200), 'd'.repeat(300)]) {
      const ref = reference(text) as string[];
      const hits = [0, 1, 2, 3, 4, 5, 6, 7].filter((mask) => rows(text, mask).join('\n') === ref.join('\n'));
      expect(hits, `${text.length} bytes`).toHaveLength(1);
    }
  });
});
