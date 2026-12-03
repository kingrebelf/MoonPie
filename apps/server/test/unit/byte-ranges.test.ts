import { describe, expect, it } from 'vitest';
import { parseRanges } from '../../src/generators/files.js';

describe('parseRanges (multipart answers on /downloads)', () => {
  it('reads the usual forms, in the order asked', () => {
    expect(parseRanges('bytes=0-99, 200-299, -50', 1000)).toEqual([[0, 99], [200, 299], [950, 999]]);
    expect(parseRanges('bytes=500-599, 0-9', 1000)).toEqual([[500, 599], [0, 9]]);
    expect(parseRanges('bytes=0-9, 10-19', 1000)).toEqual([[0, 9], [10, 19]]); // adjacent is not overlapping
  });

  it('refuses overlapping parts, so one request never asks for more than the file', () => {
    expect(parseRanges(`bytes=${Array.from({ length: 1000 }, () => '0-').join(',')}`, 150_000_000)).toBeNull();
    expect(parseRanges('bytes=0-99, 50-149', 1000)).toBeNull();
    expect(parseRanges('bytes=100-199, -950', 1000)).toBeNull();
    expect(parseRanges('bytes=0-9, 0-9', 1000)).toBeNull();
  });

  it('keeps disjoint parts like the updater\'s differential download, and their sum never exceeds the file', () => {
    const size = 150 * 1024 * 1024;
    const block = 64 * 1024;
    const parts = Array.from({ length: 150 }, (_, i) => `${i * 2 * block}-${i * 2 * block + block - 1}`);
    const ranges = parseRanges(`bytes=${parts.join(', ')}`, size);
    expect(ranges).toHaveLength(150);
    for (const header of [`bytes=${parts.join(',')}`, 'bytes=0-, -1', 'bytes=0-499, 500-', 'bytes=1-1, 3-3, 0-0']) {
      const found = parseRanges(header, size) ?? [];
      expect(found.reduce((sum, [from, to]) => sum + to - from + 1, 0), header).toBeLessThanOrEqual(size);
    }
    // More parts than the ceiling (the updater asks for at most 1000 at a time) is not a multipart answer.
    expect(parseRanges(`bytes=${Array.from({ length: 1001 }, (_, i) => `${i * 10}-${i * 10 + 4}`).join(',')}`, size)).toBeNull();
  });
});
