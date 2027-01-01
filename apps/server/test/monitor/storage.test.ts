import { execFileSync } from 'node:child_process';
import { chmodSync, existsSync, linkSync, mkdirSync, mkdtempSync, readFileSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { STORAGE_KINDS, type MonitorStorage, type StorageNode } from '@moonpie/shared';
import { FakeProcFs } from '../../src/monitor/collectors/host.js';
import { KINDS, kindIndex, makeThrottle, scanFilesystem, type ScanJob, type ScanMessage } from '../../src/monitor/storage/scan-child.js';
import { StorageService, runScanProcess, trendOf, type ScanRunner, type StorageDeps } from '../../src/monitor/storage/service.js';
import { dataMounts, drivesUnder, listDrives, listFilesystems, mountsToSkip, parseMountinfo, scannedPath } from '../../src/monitor/storage/volumes.js';
import { login, waitFor } from '../helpers.js';
import { startMonitorServer, type MonitorServer } from './helpers.js';

const MOUNTINFO = [
  '22 1 8:2 / / rw,relatime shared:1 - ext4 /dev/sda2 rw',
  '23 22 0:21 / /proc rw - proc proc rw',
  '24 22 0:25 / /run rw - tmpfs tmpfs rw',
  '25 22 8:1 / /boot/efi rw - vfat /dev/sda1 rw',
  '26 22 7:3 / /snap/core/1 ro - squashfs /dev/loop3 ro',
  '27 22 9:0 / /mnt/raid0 rw - ext4 /dev/md0 rw',
  '28 22 8:49 / /mnt/big\\040disk ro - ext4 /dev/sdd1 ro',
  '29 22 8:2 /home/u/data /home/u/data rw - ext4 /dev/sda2 rw',
  '30 22 8:2 /srv/shared /home/u/shared rw - ext4 /dev/sda2 rw',
  '31 22 0:50 / /mnt/nas rw - nfs4 nas:/export rw',
].join('\n');

const GB = 1e9;
function machine(): FakeProcFs {
  const fs = new FakeProcFs();
  fs.files.set('/proc/self/mountinfo', MOUNTINFO);
  const block = (name: string, size: number, more: Record<string, string> = {}): void => {
    fs.files.set(`/sys/class/block/${name}/size`, String(size / 512));
    for (const [key, value] of Object.entries(more)) fs.files.set(`/sys/class/block/${name}/${key}`, value);
  };
  block('sda', 512e9, { 'device/model': 'Samsung  SSD 860 \n', 'queue/rotational': '0', 'device/hwmon/hwmon4/temp1_input': '31000' });
  block('sda2', 500e9, { partition: '2' });
  block('sdb', 400e9, { 'queue/rotational': '0' });
  block('sdc', 400e9, { 'queue/rotational': '0' });
  block('sdd', 4e12, { 'device/model': 'HGST', 'queue/rotational': '1' });
  block('sdd1', 4e12, { partition: '1' });
  block('sde', 4e12, { 'queue/rotational': '1' });
  block('md0', 800e9, { 'md/level': 'raid0\n', 'md/degraded': '0' });
  fs.dirs.set('/sys/block', ['sda', 'sdb', 'sdc', 'sdd', 'sde', 'md0', 'loop3', 'sr0']);
  fs.dirs.set('/sys/class/block/md0/slaves', ['sdb', 'sdc']);
  fs.dirs.set('/sys/class/block/sda/device/hwmon', ['hwmon4']);
  fs.dirs.set('/dev/disk/by-label', ['4\\x20TB']);
  fs.links.set('/dev/disk/by-label/4\\x20TB', '/dev/sdd1');
  for (const [dev, name, path] of [['8:2', 'sda2', 'sda/sda2'], ['9:0', 'md0', 'md0'], ['8:49', 'sdd1', 'sdd/sdd1']] as const) {
    fs.links.set(`/sys/dev/block/${dev}`, `/sys/devices/x/block/${path}`);
    fs.links.set(`/sys/class/block/${name}`, `/sys/devices/x/block/${path}`);
  }
  fs.stat.set('/', { total: 500 * GB, free: 75 * GB, available: 50 * GB, files: 1000, files_free: 250 });
  fs.stat.set('/mnt/raid0', { total: 800 * GB, free: 400 * GB, available: 400 * GB });
  fs.stat.set('/mnt/big disk', { total: 4000 * GB, free: 1000 * GB, available: 1000 * GB });
  fs.stat.set('/mnt/nas', { total: 9000 * GB, free: 1000 * GB, available: 1000 * GB });
  return fs;
}

describe('file systems and drives', () => {
  const mounts = parseMountinfo(MOUNTINFO);

  it('lists every real file system once, with its drives, RAID, label and inodes', () => {
    expect(dataMounts(mounts).map((entry) => entry.mount)).toEqual(['/', '/mnt/big disk', '/mnt/nas', '/mnt/raid0']);
    const list = listFilesystems(mounts, machine(), () => false);
    expect(list.map((entry) => [entry.mount, entry.type, entry.drives, entry.label, entry.read_only])).toEqual([
      ['/', 'ssd', ['sda'], null, false],
      ['/mnt/big disk', 'hdd', ['sdd'], '4 TB', true],
      ['/mnt/raid0', 'ssd', ['sdb', 'sdc'], null, false],
    ]);
    expect(list[0]).toMatchObject({ used_bytes: 425 * GB, free_bytes: 50 * GB, reserved_bytes: 25 * GB, used_pct: 89.5, inodes: { total: 1000, used: 750, used_pct: 75 } });
    expect(list[1]?.inodes).toBeNull();
    expect(list[2]?.raid).toEqual({ level: 'raid0', degraded: false });
  });

  it('never asks a network drive for its space unless it is watched: a dead one would hang the server', () => {
    const fs = machine();
    const asked: string[] = [];
    const statfs = fs.statfs.bind(fs);
    fs.statfs = (path) => (asked.push(path), statfs(path));
    listFilesystems(mounts, fs, () => false);
    expect(asked).not.toContain('/mnt/nas');
    expect(listFilesystems(mounts, fs, (mount) => mount === '/mnt/nas').find((entry) => entry.mount === '/mnt/nas')).toMatchObject({ network: true, type: 'network' });
  });

  it('a scan stays out of other file systems and bind mounts, but enters a folder mounted onto itself', () => {
    const skip = mountsToSkip(mounts[0] as (typeof mounts)[number], mounts);
    expect(skip).toEqual(expect.arrayContaining(['/proc', '/mnt/raid0', '/home/u/shared']));
    expect(skip).not.toContain('/home/u/data');
  });

  it('lists a drive where all of it is mounted, not at a shorter path that shows one of its folders', () => {
    const line = (dev: string, root: string, mount: string, fs = 'ext4', device = '/dev/sdb1'): string => `40 22 ${dev} ${root} ${mount} rw - ${fs} ${device} rw`;
    const all = parseMountinfo([line('8:2', '/', '/', 'ext4', '/dev/sda2'), line('8:17', '/old-hdd', '/mnt/hdd-400'), line('8:17', '/', '/mnt/ssd-2tb-1'), line('8:17', '/media', '/home/u/media')].join('\n'));
    for (const order of [all, [...all].reverse()]) expect(dataMounts(order).map((entry) => entry.mount)).toEqual(['/', '/mnt/ssd-2tb-1']);
    expect(mountsToSkip(all[2] as (typeof all)[number], all)).toEqual([]);
    // Moon-Pie's folders are looked up where the scan meets them.
    expect(['/mnt/hdd-400/models/x.gguf', '/mnt/hdd-400', '/mnt/hdd-4000/x', '/mnt/ssd-2tb-1/a', '/home/u/a'].map((path) => scannedPath(path, all))).toEqual(['/mnt/ssd-2tb-1/old-hdd/models/x.gguf', '/mnt/ssd-2tb-1/old-hdd', '/mnt/hdd-4000/x', '/mnt/ssd-2tb-1/a', '/home/u/a']);
    // Only folders of it are mounted: the shortest path, as before. And `/` wins over the whole of a btrfs drive.
    expect(dataMounts(parseMountinfo([line('8:17', '/a', '/mnt/long'), line('8:17', '/b', '/mnt/b')].join('\n'))).map((entry) => entry.mount)).toEqual(['/mnt/b']);
    const btrfs = parseMountinfo([line('0:30', '/', '/mnt/top', 'btrfs'), line('0:31', '/@', '/', 'btrfs'), line('0:32', '/@home', '/home', 'btrfs')].join('\n'));
    expect(dataMounts(btrfs).map((entry) => entry.mount)).toEqual(['/']);
    expect(scannedPath('/home/u', btrfs)).toBe('/home/u');
  });

  it('reads the drives', () => {
    const drives = listDrives(machine());
    expect(drives.map((drive) => drive.name)).toEqual(['sda', 'sdb', 'sdc', 'sdd', 'sde']);
    expect(drives[0]).toEqual({ name: 'sda', model: 'Samsung SSD 860', type: 'ssd', size_bytes: 512e9, removable: false, temp_c: 31 });
    expect(drivesUnder('sdd1', machine()).drives).toEqual(['sdd']);
  });
});

describe('the folder scan', () => {
  let dir: string;
  beforeEach(() => {
    dir = mkdtempSync(join(tmpdir(), 'mp-storage-'));
    const file = (path: string, kb: number): void => {
      mkdirSync(join(dir, path, '..'), { recursive: true });
      writeFileSync(join(dir, path), Buffer.alloc(kb * 1024, 1));
    };
    file('data/models/big.gguf', 4096);
    file('data/outputs/a.png', 1024);
    file('data/outputs/b.png', 1024);
    file('data/moonpie.db', 512);
    file('a/b/c/d/e/f/g/h/i/deep.mp4', 2048);
    file('other/skip/hidden.wav', 1024);
    linkSync(join(dir, 'data/models/big.gguf'), join(dir, 'other/same.gguf'));
  });
  afterEach(() => rmSync(dir, { recursive: true, force: true }));
  const target = (): Parameters<typeof scanFilesystem>[0] => ({ mount: dir, used_bytes: 16e6, skip: [join(dir, 'other/skip')], cross_devices: false });
  const find = (node: StorageNode | undefined, ...path: string[]): StorageNode | undefined => path.reduce<StorageNode | undefined>((at, name) => at?.children?.find((child) => child.name === name), node);

  it('adds up folders, kinds and areas, and counts a hard link once', () => {
    const usage = scanFilesystem(target(), [{ label: 'Data', path: join(dir, 'data') }, { label: 'Models', path: join(dir, 'data/models') }]);
    expect(usage).toMatchObject({ complete: true, files: 5, denied: 0 });
    const du = Number(execFileSync('du', ['-sk', `--exclude=${join(dir, 'other/skip')}`, dir], { encoding: 'utf8' }).split('\t')[0]) * 1024;
    expect(Math.abs(usage.bytes - du)).toBeLessThan(64 * 1024);
    expect(usage.kinds.reduce((sum, entry) => sum + entry.bytes, 0)).toBe(usage.bytes);
    expect(usage.kinds.find((entry) => entry.kind === 'images')).toMatchObject({ files: 2 });
    expect(usage.largest?.[0]).toMatchObject({ kind: 'models' });
    expect(usage.largest?.map((entry) => entry.bytes)).toEqual([...(usage.largest ?? [])].map((entry) => entry.bytes).sort((a, b) => b - a));
    const tree = usage.tree as StorageNode;
    // Depth stops at seven folders; what is deeper belongs to the last one shown.
    const deep = find(tree, 'a', 'b', 'c', 'd', 'e', 'f', 'g');
    expect(deep).toMatchObject({ kind: 'video', files: 1 });
    expect(deep?.children).toBeUndefined();
    expect(find(tree, 'data', 'outputs')).toMatchObject({ kind: 'images', files: 2 });
    expect(find(tree, 'other', 'skip')).toBeUndefined();
    const labels = usage.areas.map((area) => area.label).sort();
    expect(labels).toContain('Data');
  });

  it('stops at its deadline and says so', () => {
    const usage = scanFilesystem(target(), [], { deadline: Date.now() - 1 });
    expect(usage.complete).toBe(false);
  });

  it.skipIf(process.getuid?.() === 0)('counts folders it may not open', () => {
    chmodSync(join(dir, 'data/outputs'), 0);
    expect(scanFilesystem(target(), []).denied).toBe(1);
    chmodSync(join(dir, 'data/outputs'), 0o755);
  });

  it('tells kinds from names', () => {
    expect(KINDS).toEqual(STORAGE_KINDS);
    const kind = (name: string, bytes = 1000): string => KINDS[kindIndex(name, bytes)] as string;
    expect(['x.SAFETENSORS', 'libfoo.so.1', 'moonpie.db-wal', 'server.log.3', 'a.ts', 'README', '.bashrc', 'x.unknown'].map((name) => kind(name))).toEqual(['models', 'code', 'data', 'data', 'code', 'other', 'other', 'other']);
    expect([kind('pytorch.bin', 1e9), kind('x.bin'), kind('clip.ts', 1e8)]).toEqual(['models', 'other', 'video']);
  });

  it('rests more than it works, and much more while other programs wait for the disks', () => {
    const run = (pressure: number): number => {
      let clock = 0;
      let slept = 0;
      const rest = makeThrottle((ms) => ((clock += ms), (slept += ms)), () => pressure, () => clock);
      for (let i = 0; i < 400; i += 1) {
        clock += 1;
        rest();
      }
      return slept / 400;
    };
    expect(run(0)).toBeGreaterThan(1.2);
    expect(run(50)).toBeGreaterThan(20);
  });

  // The server runs the compiled file; here node strips the types itself, where it can.
  it.skipIf(!(process.features as { typescript?: unknown }).typescript)('runs as its own process', async () => {
    const messages: ScanMessage[] = [];
    await runScanProcess({ targets: [target()], areas: [], limit_s: 60 }, (message) => messages.push(message)).done;
    expect(messages[0]).toMatchObject({ type: 'progress', mount: dir });
    expect(messages.at(-1)).toMatchObject({ type: 'filesystem', mount: dir, usage: { files: 5, complete: true } });
    await expect(runScanProcess({ targets: null } as unknown as ScanJob, () => undefined).done).rejects.toThrow('ended early');
  }, 20_000);
});

describe('trend', () => {
  const points = (perDay: number, days: number): { time: number; pct: number }[] => Array.from({ length: days * 4 + 1 }, (_, i) => ({ time: i * 21_600, pct: 50 + (perDay * i) / 4 }));
  it('fits a line, and says when the disk is full only if it is filling', () => {
    expect(trendOf(points(1, 10), 1000, 400)).toEqual({ days: 10, bytes_per_day: 10, full_in_days: 40 });
    expect(trendOf(points(-1, 10), 1000, 400)).toMatchObject({ bytes_per_day: -10, full_in_days: null });
    expect(trendOf(points(1, 0), 1000, 400)).toBeNull();
  });
});

describe('the service', () => {
  let dir: string;
  beforeEach(() => (dir = mkdtempSync(join(tmpdir(), 'mp-storage-'))));
  afterEach(() => rmSync(dir, { recursive: true, force: true }));
  const usage = (mount: string): ScanMessage => ({
    type: 'filesystem', mount,
    usage: { scanned_at: 1, duration_s: 1, complete: true, bytes: 10, files: 1, folders: 1, denied: 0, kinds: [], areas: [], tree: { name: mount, bytes: 10, files: 1, kind: 'other' }, largest: [{ path: '/home/u/secret-plan.txt', bytes: 10, modified_at: 1, kind: 'other' }] },
  });

  function service(over: Partial<StorageDeps> = {}): { service: StorageService; jobs: ScanJob[]; finish: (error?: Error) => void; clock: { now: number } } {
    const clock = { now: 1_000_000 };
    const jobs: ScanJob[] = [];
    let settle: { resolve: () => void; reject: (error: Error) => void } | null = null;
    const run: ScanRunner = (job, onMessage) => {
      jobs.push(job);
      for (const target of job.targets) onMessage(usage(target.mount));
      return { stop: () => undefined, done: new Promise((resolve, reject) => (settle = { resolve, reject })) };
    };
    return {
      service: new StorageService({ fs: machine(), stateDir: dir, now: () => clock.now, everyHours: () => 24, watched: () => ({ home: '/home/u/data', models: '/mnt/raid0/models', 'model:x': '/mnt/raid0/x.gguf', '/mnt/nas': '/mnt/nas' }), history: () => [], run, warn: () => undefined, ...over }),
      jobs,
      finish: (error) => (error ? settle?.reject(error) : settle?.resolve()),
      clock,
    };
  }

  it('scans when the page is opened and the last scan is old, never on a refresh', async () => {
    const s = service();
    expect((await s.service.report({ details: true })).scan.running).toBe(false);
    expect((await s.service.report({ details: true, start: true })).scan.running).toBe(true);
    await s.service.report({ details: true, start: true });
    expect(s.jobs).toHaveLength(1);
    expect(s.jobs[0]?.targets.map((target) => target.mount)).toEqual(['/', '/mnt/big disk', '/mnt/raid0']);
    expect(s.jobs[0]?.areas).toContainEqual({ label: 'Models', path: '/mnt/raid0/x.gguf' });
    s.finish();
    await waitFor(() => existsSync(join(dir, 'storage-scan.json')), 2000, 'the saved scan');
    expect(statSync(join(dir, 'storage-scan.json')).mode & 0o777).toBe(0o600);
    s.clock.now += 23 * 3600;
    await s.service.report({ details: true, start: true });
    expect(s.jobs).toHaveLength(1);
    // A restarted server still has the result, and its age.
    const again = service();
    again.clock.now += 3600;
    expect((await again.service.report({ details: true, start: true })).filesystems[0]?.usage?.bytes).toBe(10);
    expect(again.jobs).toHaveLength(0);
    s.clock.now += 2 * 3600;
    await s.service.report({ details: true, start: true });
    expect(s.jobs).toHaveLength(2);
  });

  it('0 hours means only the button, and a failed scan is not retried on the next refresh', async () => {
    const off = service({ everyHours: () => 0 });
    await off.service.report({ details: true, start: true });
    expect(off.jobs).toHaveLength(0);
    expect([off.service.startScan(), off.service.startScan()]).toEqual([true, false]);
    off.finish();
    const s = service();
    await s.service.report({ details: true, start: true });
    s.finish(new Error('boom'));
    await new Promise((resolve) => setTimeout(resolve, 50));
    expect((await s.service.report({ details: true, start: true })).scan).toMatchObject({ running: false, error: 'boom' });
    expect(s.jobs).toHaveLength(1);
  });

  it('knows what each file system holds, and records space of the unwatched ones only', async () => {
    const s = service();
    const report = await s.service.report({ details: false });
    expect(report.filesystems.map((entry) => [entry.mount, entry.holds])).toEqual([['/', ['home']], ['/mnt/big disk', []], ['/mnt/nas', ['/mnt/nas']], ['/mnt/raid0', ['models', 'model:x']]]);
    expect(report.drives.find((drive) => drive.name === 'sdb')?.mounts).toEqual(['/mnt/raid0']);
    expect(report.drives.find((drive) => drive.name === 'sde')?.mounts).toEqual([]);
    expect(s.service.points([{ mount: '/' }]).map((point) => point.labels?.mount)).toEqual(['/mnt/big disk', '/mnt/raid0']);
  });

  it('measures busy time and rates between two readings', async () => {
    const fs = machine();
    fs.files.set('/proc/diskstats', '8 0 sda 1 0 1000 0 1 0 2000 0 0 1000 0');
    const s = service({ fs });
    expect((await s.service.report({ details: false })).drives[0]?.busy_pct).toBeNull();
    fs.files.set('/proc/diskstats', '8 0 sda 1 0 2000 0 1 0 6000 0 0 2000 0');
    s.clock.now += 4;
    expect((await s.service.report({ details: false })).drives[0]).toMatchObject({ busy_pct: 25, read_bps: 128_000, write_bps: 512_000 });
  });
});

describe('the routes', () => {
  let server: MonitorServer;
  const jobs: ScanJob[] = [];
  beforeAll(async () => {
    server = await startMonitorServer({ deps: {
      storageScan: (job, onMessage) => {
        jobs.push(job);
        for (const target of job.targets) {
          onMessage({ type: 'filesystem', mount: target.mount, usage: { scanned_at: 1, duration_s: 1, complete: true, bytes: 10, files: 1, folders: 1, denied: 0, kinds: [{ kind: 'other', bytes: 10, files: 1 }], areas: [], tree: { name: target.mount, bytes: 10, files: 1, kind: 'other' }, largest: [{ path: '/home/u/secret-plan.txt', bytes: 10, modified_at: 1, kind: 'other' }] } });
        }
        return { stop: () => undefined, done: Promise.resolve() };
      },
    } });
    await server.app.ctx.users.create('viewer', 'correct-horse-battery-1', 'viewer');
  });
  afterAll(() => server.close());

  it('shows folder names and file paths to admins only, and only admins start a scan', async () => {
    const adminKey = server.createKey({ name: 'root', scopes: ['admin'] }).key;
    const monitorKey = server.createKey({ name: 'grafana', scopes: ['monitor:read'] }).key;
    expect((await server.call('/api/monitor/storage')).status).toBe(401);
    await server.call('/api/monitor/storage', { key: monitorKey });
    expect(jobs).toHaveLength(1);
    const viewer = await login(server as never, 'viewer', 'correct-horse-battery-1');
    for (const credential of [{ key: monitorKey }, { session: viewer }]) {
      const response = await server.call('/api/monitor/storage', credential);
      expect(response.status).toBe(200);
      expect(response.text).not.toContain('secret-plan');
      const body = response.json as MonitorStorage;
      expect(body.filesystems.length).toBeGreaterThan(0);
      expect(body.filesystems[0]?.usage).toMatchObject({ bytes: 10, tree: null, largest: null });
      expect((await server.call('/api/monitor/storage/scan', { method: 'POST', body: {}, ...credential })).status).toBe(403);
    }
    expect((await server.call('/api/monitor/storage', { key: adminKey })).text).toContain('secret-plan');
    expect((await server.call('/api/monitor/storage/scan', { method: 'POST', body: {}, key: adminKey })).status).toBe(200);
    expect(jobs).toHaveLength(2);
    expect(server.app.ctx.audit.list({ limit: 10 }).entries.map((entry) => entry.action)).toContain('monitor.storage_scan');
    expect((await server.call('/api/monitor/storage', { key: adminKey, port: server.publicPort })).status).toBe(404);
  });
});

it('the scan program imports nothing at run time but node itself', () => {
  const source = readFileSync(new URL('../../src/monitor/storage/scan-child.ts', import.meta.url), 'utf8');
  expect([...source.matchAll(/^import (?!type).*from '([^']+)'/gm)].map((match) => match[1]).every((name) => name?.startsWith('node:'))).toBe(true);
});
