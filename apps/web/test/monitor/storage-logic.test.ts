import { describe, expect, it } from 'vitest';
import type { StorageFilesystem, StorageNode } from '../../src/api';
import { REST, segmentsOf, size, squarify, surplus, tilesOf, trendText, unseen, walkTo } from '../../src/pages/monitor/storage-logic';

const fs = (over: Partial<StorageFilesystem> = {}): StorageFilesystem => ({
  mount: '/', device: '/dev/sda2', fs: 'ext4', label: null, read_only: false, network: false, drives: ['sda'], type: 'ssd', raid: null,
  total_bytes: 1000, used_bytes: 700, free_bytes: 250, reserved_bytes: 50, used_pct: 73.7, inodes: null, holds: [], trend: null, usage: null, ...over,
});
const usage = (bytes: number): StorageFilesystem['usage'] => ({
  scanned_at: 1, duration_s: 1, complete: true, bytes, files: 3, folders: 1, denied: 0, areas: [], tree: null, largest: null,
  kinds: [{ kind: 'models', bytes: bytes * 0.75, files: 1 }, { kind: 'other', bytes: bytes * 0.25, files: 2 }],
});
const sum = (f: StorageFilesystem): number => segmentsOf(f).reduce((a, s) => a + s.value, 0);

describe('storage bars', () => {
  it('always add up to the size of the drive', () => {
    expect(sum(fs())).toBe(1000);
    const scanned = fs({ usage: usage(600) });
    expect(segmentsOf(scanned).map((s) => s.id)).toEqual(['models', 'other', 'unseen', 'reserved', 'free']);
    expect(unseen(scanned)).toBe(100);
    expect(sum(scanned)).toBe(1000);
    // Files were deleted after the scan: the kinds shrink with what is in use now.
    expect(sum(fs({ usage: usage(1400) }))).toBeCloseTo(1000);
  });

  it('says when files add up to more than the space in use', () => {
    expect([surplus(fs()), surplus(fs({ usage: usage(600) })), surplus(fs({ usage: usage(705) })), surplus(fs({ usage: usage(900) }))]).toEqual([0, 0, 0, 200]);
  });

  it('writes sizes the way a file manager does', () => {
    expect([0, 1536, 75.5 * 1024 ** 3, 952 * 1024 ** 3, 1023 * 1024 ** 3, 1.25 * 1024 ** 4].map(size)).toEqual(['0 bytes', '1.50 KB', '75.5 GB', '952 GB', '1.00 TB', '1.25 TB']);
  });

  it('puts the trend in words', () => {
    const t = (bytes_per_day: number, full_in_days: number | null): string => trendText(fs({ trend: { days: 9, bytes_per_day, full_in_days } }));
    expect(trendText(fs())).toContain('Not enough history');
    expect([t(0, null), t(-10, null), t(10, 25), t(1, 250)]).toEqual(['Steady', 'Shrinking 10 bytes a day', 'Growing 10 bytes a day, full in about 25 days', 'Growing 1 bytes a day, full in about 8 months']);
  });
});

describe('folder map', () => {
  it('gives every value its share of the box, without overlap', () => {
    const values = [50, 30, 10, 6, 3, 1];
    const rects = squarify(values, { x: 10, y: 20, w: 400, h: 300 });
    rects.forEach((r, i) => {
      expect(r.w * r.h).toBeCloseTo((400 * 300 * (values[i] as number)) / 100, 3);
      expect(r.x).toBeGreaterThanOrEqual(10 - 1e-6);
      expect(r.y + r.h).toBeLessThanOrEqual(320 + 1e-6);
      for (const o of rects.slice(i + 1)) {
        const overlap = Math.max(0, Math.min(r.x + r.w, o.x + o.w) - Math.max(r.x, o.x)) * Math.max(0, Math.min(r.y + r.h, o.y + o.h) - Math.max(r.y, o.y));
        expect(overlap).toBeLessThan(1e-3);
      }
    });
    expect(squarify([0, 0], { x: 0, y: 0, w: 10, h: 10 })).toHaveLength(2);
    expect(squarify([5, 0], { x: 0, y: 0, w: 10, h: 10 }).every((r) => Number.isFinite(r.w + r.h + r.x + r.y))).toBe(true);
  });

  const root: StorageNode = {
    name: '/', bytes: 100, files: 9, kind: 'models',
    children: [{ name: 'home', bytes: 80, files: 5, kind: 'models', children: [{ name: 'a', bytes: 60, files: 1, kind: 'models' }] }, { name: 'big.iso', bytes: 10, files: 1, kind: 'archives', file: true }],
  };

  it('shows two levels, and what is too small to name', () => {
    const tiles = tilesOf(root, { x: 0, y: 0, w: 800, h: 400 });
    expect(tiles.map((t) => [t.name, t.bytes, t.frame, t.path.join('/')])).toEqual([['home', 80, true, 'home'], ['a', 60, false, 'home/a'], [REST, 20, false, 'home'], ['big.iso', 10, false, 'big.iso'], [REST, 10, false, '']]);
  });

  it('falls back to the deepest folder that still exists after a new scan', () => {
    expect(walkTo(root, ['home']).node.bytes).toBe(80);
    expect(walkTo(root, ['home', 'gone', 'x']).path).toEqual(['home']);
  });
});
