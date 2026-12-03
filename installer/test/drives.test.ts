import { existsSync, lstatSync, mkdirSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import { AnswersSchema, layoutOf } from '../src/answers.js';
import { modelsLinkState } from '../src/apply.js';
import { driveKind, driveOf, listDrives, parseDd, parseMounts, speedVerdict, storageCheck, suggestDrive, type Drive, type SysReader } from '../src/drives.js';
import { renderUnits } from '../src/units.js';
import { repo, tempDir } from './helpers.js';

/** A fake /sys: realpath and file contents from tables. */
function fakeSys(links: Record<string, string>, files: Record<string, string>): SysReader {
  return {
    read: (path) => files[path] ?? null,
    realpath: (path) => links[path] ?? (path in files || Object.keys(files).some((file) => file.startsWith(`${path}/`)) ? path : null),
    exists: (path) => path in files || Object.keys(files).some((file) => file.startsWith(`${path}/`)) || Object.values(links).includes(path) || path === '/',
  };
}

const MOUNTS = [
  '/dev/nvme0n1p2 / ext4 rw,relatime 0 0',
  'proc /proc proc rw 0 0',
  'tmpfs /run tmpfs rw 0 0',
  '/dev/nvme0n1p1 /boot/efi vfat rw 0 0',
  '/dev/sda1 /mnt/big\\040disk ext4 rw 0 0',
  '/dev/mapper/vg-fast /srv xfs rw 0 0',
  '/dev/loop3 /snap/core/1 squashfs ro 0 0',
  'nas:/export /mnt/nas nfs4 rw 0 0',
  '/dev/nvme0n1p2 /var/lib/docker ext4 rw 0 0',
].join('\n');

const SYS = fakeSys(
  {
    '/dev/nvme0n1p2': '/dev/nvme0n1p2',
    '/sys/class/block/nvme0n1p2': '/sys/devices/pci/nvme/nvme0/nvme0n1/nvme0n1p2',
    '/dev/sda1': '/dev/sda1',
    '/sys/class/block/sda1': '/sys/devices/pci/ata1/block/sda/sda1',
    '/dev/mapper/vg-fast': '/dev/dm-0',
    '/sys/class/block/dm-0': '/sys/devices/virtual/block/dm-0',
    '/dev/vda1': '/dev/vda1',
    '/sys/class/block/vda1': '/sys/devices/virtio/block/vda/vda1',
  },
  {
    '/sys/devices/pci/nvme/nvme0/nvme0n1/nvme0n1p2/partition': '2',
    '/sys/devices/pci/nvme/nvme0/nvme0n1/queue/rotational': '0\n',
    '/sys/devices/pci/ata1/block/sda/sda1/partition': '1',
    '/sys/devices/pci/ata1/block/sda/queue/rotational': '1\n',
    '/sys/devices/virtual/block/dm-0/queue/rotational': '0\n',
    '/sys/devices/virtio/block/vda/vda1/partition': '1',
    '/sys/devices/virtio/block/vda/queue/rotational': '1\n',
  },
);

const SPACE: Record<string, { total_mb: number; free_mb: number }> = {
  '/': { total_mb: 100_000, free_mb: 30_000 },
  '/mnt/big disk': { total_mb: 4_000_000, free_mb: 3_500_000 },
  '/srv': { total_mb: 1_000_000, free_mb: 800_000 },
  '/mnt/nas': { total_mb: 8_000_000, free_mb: 6_000_000 },
  '/boot/efi': { total_mb: 512, free_mb: 500 },
};

describe('drives', () => {
  it('reads the mount table, keeps data drives once each, and unescapes spaces', () => {
    expect(parseMounts(MOUNTS)[4]).toEqual({ device: '/dev/sda1', mount: '/mnt/big disk', fstype: 'ext4' });
    const drives = listDrives({ mounts: MOUNTS, sys: SYS, statfs: (path) => SPACE[path] ?? null, writable: (path) => path !== '/srv' });
    expect(drives.map((drive) => `${drive.mount} ${drive.kind}${drive.writable ? '' : ' (root only)'}`)).toEqual(['/mnt/nas network', '/mnt/big disk hdd', '/srv ssd (root only)', '/ nvme']);
  });

  it('tells NVMe, SSD behind LVM, spinning disks and virtual disks apart', () => {
    expect(driveKind('/dev/nvme0n1p2', 'ext4', SYS)).toBe('nvme');
    expect(driveKind('/dev/sda1', 'ext4', SYS)).toBe('hdd');
    expect(driveKind('/dev/mapper/vg-fast', 'xfs', SYS)).toBe('ssd');
    expect(driveKind('/dev/vda1', 'ext4', SYS)).toBe('virtual');
    expect(driveKind('nas:/export', 'nfs4', SYS)).toBe('network');
    expect(driveKind('zpool/data', 'zfs', SYS)).toBe('unknown');
  });

  const drive = (mount: string, kind: Drive['kind'], free_mb: number, writable = true): Drive => ({ mount, device: `/dev/${mount}`, fstype: 'ext4', kind, total_mb: free_mb * 2, free_mb, writable });

  it('finds the drive of a path by its longest mount point, also for a folder that does not exist yet', () => {
    const drives = [drive('/', 'nvme', 10), drive('/mnt/data', 'ssd', 10)];
    const sys = fakeSys({}, { '/mnt/data/x': '' });
    expect(driveOf('/mnt/data/moonpie-models/models', drives, sys)?.mount).toBe('/mnt/data');
    expect(driveOf('/mnt/database', drives, sys)?.mount).toBe('/');
  });

  it('suggests a roomy drive that is not slow, keeping the data directory\'s when it is good enough', () => {
    const home = drive('/', 'hdd', 400_000);
    const fast = drive('/fast', 'nvme', 200_000);
    const small = drive('/small', 'ssd', 10_000);
    expect(suggestDrive([home, fast, small], 60_000, home)).toBe(fast);
    expect(suggestDrive([fast, small], 60_000, small)).toBe(fast);
    expect(suggestDrive([fast, small], 5_000, small)).toBe(small);
    expect(suggestDrive([home], 60_000, home)).toBe(home);
  });

  it('judges speed by the measured read rate first, then by the kind of drive', () => {
    expect(speedVerdict('hdd', 1200).slow).toBe(false);
    expect(speedVerdict('nvme', 90)).toEqual({ slow: true, text: expect.stringContaining('3 min') });
    expect(speedVerdict('hdd', null).slow).toBe(true);
    expect(speedVerdict('network', null).slow).toBe(true);
    expect(speedVerdict('virtual', null).slow).toBe(false);
    expect(parseDd('268435456 bytes (268 MB, 256 MiB) copied, 0.5 s, 537 MB/s\n')).toBe(537);
    expect(parseDd('268435456 Bytes (268 MB, 256 MiB) kopiert, 2,0 s, 134 MB/s')).toBeNull();
    expect(parseDd('garbage')).toBeNull();
  });

  it('says when the downloads do not fit, or go to a slow drive', () => {
    const layout = { models: '/srv/moonpie-data/models', storage: null };
    const tight = storageCheck(layout, [{ size_bytes: 40e9 }, { size_bytes: null }], [drive('/', 'nvme', 30_000)]);
    expect(tight.enough).toBe(false);
    expect(tight.warnings[0]).toMatch(/need at least 40 GB but only 32 GB/);
    const slow = storageCheck({ models: '/srv/moonpie-data/models', storage: '/mnt/hdd/moonpie' }, [{ size_bytes: 17e9 }], [drive('/', 'nvme', 30_000), drive('/mnt/hdd', 'hdd', 3_000_000)], fakeSys({}, { '/mnt/hdd/x': '' }));
    expect(slow.path).toBe('/mnt/hdd/moonpie/models');
    expect(slow.enough).toBe(true);
    expect(slow.warnings).toEqual([expect.stringContaining('spinning disk')]);
  });
});

describe('model files on another drive', () => {
  it('puts models under the chosen folder through a link, and the runtime beside them', () => {
    const answers = AnswersSchema.parse({ home: '/srv/moonpie-data', storage: { models_dir: '/mnt/fast/moonpie' } });
    const layout = layoutOf(answers, repo);
    expect(layout.models).toBe('/srv/moonpie-data/models');
    expect(layout.storage).toBe('/mnt/fast/moonpie');
    expect(layout.runtime).toBe('/mnt/fast/moonpie/runtime');
    expect(layout.hf_home).toBe('/srv/moonpie-data/models/hf');
    expect(layoutOf(AnswersSchema.parse({ home: '/srv/moonpie-data', storage: { models_dir: '/mnt/fast/moonpie' }, runtime: { root: '/opt/rt' } }), repo).runtime).toBe('/opt/rt');
    expect(layoutOf(AnswersSchema.parse({ home: '/srv/moonpie-data', storage: { models_dir: '/srv/moonpie-data' } }), repo).storage).toBeNull();
    expect(layoutOf(AnswersSchema.parse({ home: '/srv/moonpie-data' }), repo).runtime).toBe('/srv/moonpie-data/runtime');
  });

  it('lets the service write to the real folder on the other drive', () => {
    const answers = AnswersSchema.parse({ home: '/srv/moonpie-data', storage: { models_dir: '/mnt/fast/moonpie' }, service: { mode: 'system', user: 'moonpie' } });
    const [unit] = renderUnits(answers, layoutOf(answers, repo), { node: '/usr/bin/node', userHome: '/home/moonpie' });
    expect(unit!.content).toContain('/mnt/fast/moonpie/models');
    expect(unit!.content).toContain('/mnt/fast/moonpie/runtime');
  });

  it('makes the link, replaces an empty models folder, and never touches one with files', () => {
    const root = tempDir('storage-link');
    const layoutFor = (name: string) => layoutOf(AnswersSchema.parse({ home: join(root, name), storage: { models_dir: join(root, `${name}-fast`) } }), repo);
    expect(modelsLinkState(layoutFor('fresh')).state).toBe('make');
    const empty = layoutFor('empty');
    mkdirSync(join(empty.models, 'llm'), { recursive: true });
    expect(modelsLinkState(empty).state).toBe('replace-empty');
    const full = layoutFor('full');
    mkdirSync(join(full.models, 'llm'), { recursive: true });
    writeFileSync(join(full.models, 'llm', 'model.gguf'), 'x');
    expect(modelsLinkState(full)).toMatchObject({ state: 'clash', detail: expect.stringContaining('already holds files') });
    expect(modelsLinkState(layoutOf(AnswersSchema.parse({ home: join(root, 'plain') }), repo)).state).toBe('none');
    expect(existsSync(join(root, 'fresh'))).toBe(false);
    expect(lstatSync(join(full.models, 'llm', 'model.gguf')).isFile()).toBe(true);
  });
});
