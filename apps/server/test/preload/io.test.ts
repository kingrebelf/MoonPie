import { mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createHash } from 'node:crypto';
import { afterEach, describe, expect, it } from 'vitest';
import { StreamGate, copyThrough, readThrough, throttleDelayMs } from '../../src/preload/io.js';
import { mountOf, parseMeminfo, parseMountinfo, parsePsi } from '../../src/preload/system.js';

describe('stream gate: one read per disk, flaky volumes alone', () => {
  const gate = (max = 2, exclusive: string[] = []) => new StreamGate({ maxStreams: () => max, exclusive: () => exclusive });
  it('never runs two streams on one disk, but runs different disks side by side up to max_streams', async () => {
    const g = gate(2);
    const a = await g.acquire({ device: 'sda', path: '/mnt/a/x' });
    let second = false;
    const b = g.acquire({ device: 'sda', path: '/mnt/a/y' }).then((release) => ((second = true), release));
    const c = await g.acquire({ device: 'sdb', path: '/mnt/b/z' });
    await Promise.resolve();
    expect(second).toBe(false);
    expect(g.activeCount).toBe(2);
    a();
    const releaseB = await b;
    expect(second).toBe(true);
    releaseB();
    c();
    expect(g.activeCount).toBe(0);
  });
  it('with max_streams 1 reads one file at a time', async () => {
    const g = gate(1);
    const a = await g.acquire({ device: 'sda', path: '/a' });
    expect(g.canStart({ device: 'sdb', path: '/b' })).toBe(false);
    a();
    expect(g.canStart({ device: 'sdb', path: '/b' })).toBe(true);
  });
  it('reads an exclusive path only while nothing else reads, and nothing else while it reads', async () => {
    const g = gate(4, ['/mnt/raid-a', '/mnt/raid-b']);
    const a = await g.acquire({ device: 'sda', path: '/mnt/hdd/x' });
    expect(g.canStart({ device: 'sdc', path: '/mnt/raid-a/m.gguf' })).toBe(false);
    a();
    const flaky = await g.acquire({ device: 'sdc', path: '/mnt/raid-a/m.gguf' });
    expect(g.canStart({ device: 'sdd', path: '/mnt/raid-b/n.gguf' })).toBe(false);
    expect(g.canStart({ device: 'sda', path: '/mnt/hdd/x' })).toBe(false);
    expect(g.isExclusive('/mnt/raid-a0/x')).toBe(false);
    flaky();
  });
  it('a cancelled wait leaves the queue', async () => {
    const g = gate(1);
    const a = await g.acquire({ device: 'sda', path: '/a' });
    const abort = new AbortController();
    const waiting = g.acquire({ device: 'sda', path: '/b' }, abort.signal);
    abort.abort();
    await expect(waiting).rejects.toThrow('cancelled');
    a();
    expect(g.activeCount).toBe(0);
  });
});

describe('throttle', () => {
  it('computes the delay that keeps the rate at the cap', () => {
    expect(throttleDelayMs(100e6, 0, 0, 100)).toBe(1000);
    expect(throttleDelayMs(100e6, 0, 1500, 100)).toBe(0);
    expect(throttleDelayMs(50e6, 1000, 1200, 100)).toBe(300);
    expect(throttleDelayMs(1e9, 0, 0, 0)).toBe(0);
  });

  let dir: string;
  afterEach(() => {
    if (dir) rmSync(dir, { recursive: true, force: true });
  });

  it('reads a file through in chunks at the capped rate, pausing while asked', async () => {
    dir = mkdtempSync(join(tmpdir(), 'preload-io-'));
    const file = join(dir, 'w.bin');
    writeFileSync(file, Buffer.alloc(10 * 2 ** 20, 7));
    let clock = 0;
    const waits: number[] = [];
    let pauses = 1;
    const progress: number[] = [];
    const result = await readThrough(file, {
      chunkBytes: 2 ** 20,
      mbPerS: 1, // 1 MB/s: a 1 MiB chunk is due after ~1049 ms
      now: () => clock,
      wait: async (ms) => {
        waits.push(ms);
        clock += ms;
      },
      onProgress: (bytes) => progress.push(bytes),
      pauseReason: () => (pauses-- > 0 ? 'floor' : null),
    });
    expect(result.bytes).toBe(10 * 2 ** 20);
    expect(progress).toHaveLength(10);
    expect(waits[0]).toBe(2000); // the pause
    expect(waits.slice(1).every((ms) => ms >= 1048 && ms <= 1049)).toBe(true);
    expect(result.ms).toBeGreaterThanOrEqual(10_000); // pause time not counted
    expect(result.ms).toBeLessThan(11_000);
  });

  it('copies with a hash, and a cancelled copy leaves nothing behind', async () => {
    dir = mkdtempSync(join(tmpdir(), 'preload-io-'));
    const src = join(dir, 'src.gguf');
    const data = Buffer.alloc(3 * 2 ** 20 + 17, 3);
    writeFileSync(src, data);
    const dst = join(dir, 'dst.gguf');
    const result = await copyThrough(src, dst, { chunkBytes: 2 ** 20, mbPerS: 0 });
    expect(result.sha256).toBe(createHash('sha256').update(data).digest('hex'));
    expect(readFileSync(dst).equals(data)).toBe(true);

    const abort = new AbortController();
    const dst2 = join(dir, 'dst2.gguf');
    await expect(copyThrough(src, dst2, { chunkBytes: 2 ** 20, mbPerS: 0, signal: abort.signal, onProgress: () => abort.abort() })).rejects.toThrow('cancelled');
    expect(readdirSync(dir).sort()).toEqual(['dst.gguf', 'src.gguf']);
  });
});

describe('system readers', () => {
  it('parses memory PSI', () => {
    expect(parsePsi('some avg10=1.25 avg60=0.50 avg300=0.10 total=123\nfull avg10=0.30 avg60=0.00 avg300=0.00 total=9\n')).toEqual({ some_avg10: 1.25, full_avg10: 0.3 });
    expect(parsePsi('some avg10=0.00 avg60=0.00 avg300=0.00 total=0\n')).toEqual({ some_avg10: 0, full_avg10: 0 });
    expect(parsePsi('garbage')).toBeNull();
  });
  it('parses meminfo', () => {
    const info = parseMeminfo('MemTotal:       263000000 kB\nMemFree:        40000000 kB\nMemAvailable:   175000000 kB\nBuffers:          102400 kB\nCached:         140000000 kB\nShmem:            5242880 kB\n');
    expect(info).toEqual({ totalMb: 256835, availableMb: 170898, freeMb: 39062, cachedMb: 136818, shmemMb: 5120 });
    expect(parseMeminfo('nothing')).toBeNull();
  });
  it('finds the mount of a path (longest prefix, escaped spaces)', () => {
    const mounts = parseMountinfo([
      '44 1 8:66 / / rw,relatime shared:1 - ext4 /dev/sde2 rw',
      '43 41 0:27 / /dev/shm rw,nosuid,nodev shared:3 - tmpfs tmpfs rw',
      '60 44 8:1 / /mnt/hdd rw,relatime shared:30 - ext4 /dev/sda1 rw',
      '61 44 8:17 / /mnt/my\\040disk rw shared:31 - ext4 /dev/sdb1 rw',
    ].join('\n'));
    expect(mountOf('/mnt/hdd/models/x.gguf', mounts)?.devId).toBe('8:1');
    expect(mountOf('/mnt/hdd0/x', mounts)?.mount).toBe('/');
    expect(mountOf('/dev/shm/moonpie-preload/a', mounts)?.fstype).toBe('tmpfs');
    expect(mountOf('/mnt/my disk/f', mounts)?.devId).toBe('8:17');
  });
});
