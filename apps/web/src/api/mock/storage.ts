/** Mock of `/api/monitor/storage`: a server with a nearly full system drive, two hard drives, a RAID 0 and a spare. */
import { STORAGE_KINDS, type MonitorStorage, type StorageDrive, type StorageFilesystem, type StorageKind, type StorageNode, type StorageUsage } from '../types';
import { json } from './router';
import type { MockFlags, Router } from './router';
import { MOCK_DISK_TREND, type World } from './world';

const GB = 1024 ** 3;
type Spec = [name: string, gb: number, kind: StorageKind, children?: Spec[] | 'file'];

const node = ([name, gb, kind, more]: Spec): StorageNode => ({
  name, bytes: Math.round(gb * GB), files: more === 'file' ? 1 : Math.round(gb * (kind === 'code' ? 2600 : kind === 'models' ? 3 : 90)), kind,
  ...(more === 'file' ? { file: true } : more ? { children: more.map(node) } : {}),
});

const TREES: Record<string, Spec> = {
  '/': ['/', 742, 'models', [
    ['home', 512, 'models', [
      ['moonpie', 512, 'models', [
        ['moonpie-data', 241, 'models', [['models', 168, 'models', [['hf', 96, 'models'], ['Qwen4-35B-A3B.ninfer', 38, 'models', 'file'], ['qwen3.8-27b-uncensored.gguf', 21.5, 'models', 'file']]], ['backups', 41, 'archives'], ['outputs', 18, 'images'], ['db', 6.2, 'data'], ['logs', 2.1, 'data']]],
        ['ai3d', 122, 'models', [['models', 104, 'models'], ['venv', 16, 'code']]], ['projects', 78, 'code', [['game', 51, 'images'], ['site', 12, 'code']]], ['.cache', 46, 'archives'], ['renders', 19, 'video'],
      ]],
    ]],
    ['var', 128, 'data', [['lib', 104, 'data', [['docker', 88, 'code']]], ['log', 19, 'data']]], ['usr', 61, 'code', [['lib', 38, 'code'], ['share', 12, 'code']]], ['opt', 22, 'code'], ['swap.img', 8, 'archives', 'file'],
  ]],
  '/mnt/models': ['/mnt/models', 2290, 'models', [
    ['moonpie-models', 1710, 'models', [['video', 690, 'models'], ['image', 410, 'models'], ['llm', 380, 'models'], ['3d', 142, 'models'], ['music', 74, 'models']]], ['backup', 420, 'models', [['qwen3.8-27b', 310, 'models']]], ['datasets', 132, 'data'],
  ]],
  '/mnt/outputs': ['/mnt/outputs', 1480, 'video', [['video', 820, 'video', [['2026', 790, 'video']]], ['images', 348, 'images'], ['music', 171, 'audio'], ['assets3d', 118, 'images']]],
  '/mnt/raid0': ['/mnt/raid0', 598, 'images', [['game-assets', 332, 'images', [['textures', 190, 'images'], ['audio', 74, 'audio'], ['meshes', 60, 'images']]], ['build-cache', 168, 'code'], ['captures', 87, 'video']]],
};
const KIND_SHARES: Record<string, Partial<Record<StorageKind, number>>> = {
  '/': { models: 0.42, images: 0.08, video: 0.03, audio: 0.01, archives: 0.13, data: 0.14, code: 0.17, other: 0.02 },
  '/mnt/models': { models: 0.91, data: 0.06, archives: 0.02, other: 0.01 },
  '/mnt/outputs': { video: 0.56, images: 0.31, audio: 0.12, other: 0.01 },
  '/mnt/raid0': { images: 0.43, code: 0.26, video: 0.16, audio: 0.12, other: 0.03 },
};

function usageOf(mount: string, at: number): StorageUsage {
  const tree = node(TREES[mount] as Spec);
  const shares = KIND_SHARES[mount] as Partial<Record<StorageKind, number>>;
  const files: NonNullable<StorageUsage['largest']> = [];
  const walk = (n: StorageNode, path: string): void => {
    for (const c of n.children ?? []) {
      const p = `${path === '/' ? '' : path}/${c.name}`;
      if (c.file) files.push({ path: p, bytes: c.bytes, modified_at: at - 9 * 86_400, kind: c.kind });
      else if (c.kind === 'models' && !c.children) files.push({ path: `${p}/model-00001-of-00004.safetensors`, bytes: Math.round(c.bytes * 0.22), modified_at: at - 40 * 86_400, kind: 'models' });
      else if (c.kind === 'video' && !c.children) files.push({ path: `${p}/render-final.mp4`, bytes: Math.round(c.bytes * 0.02), modified_at: at - 3 * 86_400, kind: 'video' });
      walk(c, p);
    }
  };
  walk(tree, mount);
  const area = (label: string, gb: number, n: number): StorageUsage['areas'][number] => ({ label, bytes: gb * GB, files: n });
  return {
    scanned_at: at, duration_s: 412, complete: true, bytes: tree.bytes, files: tree.files, folders: Math.round(tree.files / 9), denied: mount === '/' ? 37 : 0,
    kinds: STORAGE_KINDS.flatMap((kind) => (shares[kind] ? [{ kind, bytes: Math.round(tree.bytes * (shares[kind] as number)), files: Math.round(tree.files * (shares[kind] as number)) }] : [])),
    areas: mount === '/' ? [area('Models', 168, 214), area('Backups', 41, 12), area('Generated files', 18, 9120), area('Database', 6, 4), area('Logs', 2, 61)] : mount === '/mnt/models' ? [area('Models', 380, 61)] : [],
    tree, largest: files.sort((a, b) => b.bytes - a.bytes),
  };
}

export function registerStorage(router: Router, world: World, flags: MockFlags): void {
  const nowS = (): number => world.now / 1000;
  let finished = nowS() - 5 * 3600;
  let started: number | null = finished - 412;
  const report = (details: boolean): MonitorStorage => {
    const now = nowS();
    const running = started !== null && started > finished;
    if (running && now - (started as number) > 12) finished = now;
    const io = world.snapshot().host.io;
    const drive = (name: string, model: string, type: StorageDrive['type'], gb: number, temp: number | null, share: number, mounts: string[]): StorageDrive => ({
      name, model, type, size_bytes: gb * GB, removable: false, temp_c: temp, busy_pct: Math.min(100, Math.round(share * 46)), read_bps: Math.round((io.read_bps ?? 0) * share), write_bps: Math.round((io.write_bps ?? 0) * share), mounts,
    });
    const fs = (mount: string, label: string | null, device: string, drives: string[], type: StorageFilesystem['type'], totalGb: number, holds: string[], raid: StorageFilesystem['raid'] = null): StorageFilesystem => {
      const [pct, perDay] = MOCK_DISK_TREND[mount] as [number, number];
      const total = totalGb * GB;
      const reserved = mount === '/' ? total * 0.05 : 0;
      const used = Math.round(((total - reserved) * pct) / 100);
      const free = total - reserved - used;
      const usage = flags.empty ? null : usageOf(mount, finished);
      const day = Math.round(((total - reserved) * perDay) / 100);
      return {
        mount, device, fs: 'ext4', label, read_only: false, network: false, drives, type, raid, total_bytes: total, used_bytes: used, free_bytes: free, reserved_bytes: reserved, used_pct: pct,
        inodes: { total: Math.round(totalGb * 65_536), used: Math.round(totalGb * 65_536 * (mount === '/' ? 0.11 : 0.004)), used_pct: mount === '/' ? 11 : 0.4 }, holds,
        trend: { days: 14, bytes_per_day: day, full_in_days: Math.round(free / day) }, usage: usage && !details ? { ...usage, tree: null, largest: null } : usage,
      };
    };
    return {
      time: now,
      filesystems: [
        fs('/', null, '/dev/sde2', ['sde'], 'ssd', 916, ['home', 'db', 'logs']),
        fs('/mnt/models', 'Models 4TB', '/dev/sdf1', ['sdf'], 'hdd', 3667, ['models']),
        fs('/mnt/outputs', 'Media 4TB', '/dev/sdg1', ['sdg'], 'hdd', 3667, ['outputs']),
        fs('/mnt/raid0', null, '/dev/md0', ['sda', 'sdb'], 'ssd', 733, [], { level: 'raid0', degraded: false }),
      ],
      drives: [
        drive('sda', 'HP MO0400JFFCF', 'ssd', 373, 34, 0.1, ['/mnt/raid0']), drive('sdb', 'HP MO0400JFFCF', 'ssd', 373, 35, 0.1, ['/mnt/raid0']), drive('sdc', 'HP MO0400JFFCF', 'ssd', 373, 31, 0, []),
        drive('sde', 'Samsung SSD 870 EVO 1TB', 'ssd', 932, 38, 0.6, ['/']), drive('sdf', 'HGST HUS726T4TAL', 'hdd', 3726, 41, 0.9, ['/mnt/models']), drive('sdg', 'HGST HUS726T4TAL', 'hdd', 3726, 40, 0.05, ['/mnt/outputs']),
      ],
      scan: { running: finished < (started ?? 0), mount: finished < (started ?? 0) ? '/' : null, files: finished < (started ?? 0) ? Math.round((now - (started ?? now)) * 21_000) : 0, started_at: started, finished_at: flags.empty ? null : finished, error: null, every_hours: 24 },
    };
  };
  router.get('/api/monitor/storage', () => json(report(flags.role !== 'viewer' && flags.role !== 'operator')));
  router.post('/api/monitor/storage/scan', () => {
    started = nowS();
    return json(report(true));
  });
}
