/**
 * Mock backups kept on the server (`/api/system/backups*`, `/api/system/backup/estimate`): a folder with a week of
 * scheduled backups and one made by hand, the size estimate of a server with a voice library and some starred
 * results, and the schedule from the `backups` config section (`backupsStore`, kept in step by `PATCH /api/settings`
 * in routes-admin). Admin only (index.ts).
 */
import { BACKUP_DEFAULTS, STORED_BACKUP_NAME } from '@moonpie/shared';
import type { BackupEstimate, BackupsConfig, RestoreResponse, StoredBackup, StoredBackupList, StoredBackupRequest } from '@moonpie/shared';
import { binary, err, json } from './router';
import type { Router } from './router';
import { worldSeconds } from './routes-auth';
import { recordAudit } from './state';

const DIR = '/home/moonpie/moonpie-data/backups';
const DAY = 86_400;

/** The `backups` config section, shared with `PATCH /api/settings` in routes-admin. */
export const backupsStore: { config: BackupsConfig; backups: StoredBackup[]; last: StoredBackupList['schedule']['last'] } = { config: { ...BACKUP_DEFAULTS }, backups: [], last: null };

const stampOf = (s: number): string => new Date(s * 1000).toISOString().slice(0, 19).replace(/[:T]/g, '-');

function seed(now: number): void {
  backupsStore.config = { ...BACKUP_DEFAULTS, schedule: 'daily', hour: 3, keep: 7, include_voices: true, include_favourites: true };
  const list: StoredBackup[] = [];
  for (let d = 0; d < 7; d++) {
    const at = Math.floor((now - d * DAY) / DAY) * DAY + 3 * 3600;
    list.push({
      name: `moonpie-backup-${stampOf(at)}-scheduled.tar.gz`, bytes: 412_000_000 + d * 1_900_000, created_at: at, scheduled: true,
      manifest: { version: '0.1.0', schema_version: 5, created_at: at, includes_secrets: false, includes_metrics: false, includes_projects: false, includes_voices: true, includes_favourites: true, favourites: 38 - d },
    });
  }
  const manual = now - 9 * DAY;
  list.push({
    name: `moonpie-backup-${stampOf(manual)}.tar.gz`, bytes: 6_220_000_000, created_at: manual, scheduled: false,
    manifest: { version: '0.1.0', schema_version: 5, created_at: manual, includes_secrets: false, includes_metrics: true, includes_projects: true, includes_voices: true, includes_favourites: true, favourites: 31 },
  });
  backupsStore.backups = list.sort((a, b) => b.name.localeCompare(a.name));
  const first = list[0] as StoredBackup;
  backupsStore.last = { at: first.created_at, ok: true, name: first.name, error: null, scheduled: true };
}

export const MOCK_ESTIMATE: BackupEstimate = {
  database: { bytes: 96_468_992, files: 1 },
  config: { bytes: 18_204, files: 1 },
  metrics: { bytes: 702_545_920, files: 1 },
  projects: { bytes: 5_410_000_000, files: 48_211 },
  voices: { bytes: 21_700_000, files: 24, voices: 12 },
  favourites: { bytes: 296_000_000, files: 214, results: 38 },
  partial: false,
};

function nextAt(config: BackupsConfig, now: number): number | null {
  if (config.schedule === 'off') return null;
  const at = new Date(now * 1000);
  at.setHours(config.hour, 0, 0, 0);
  if (at.getTime() <= now * 1000) at.setDate(at.getDate() + 1);
  if (config.schedule === 'weekly') for (let i = 0; i < 7 && at.getDay() !== config.weekday; i++) at.setDate(at.getDate() + 1);
  return Math.floor(at.getTime() / 1000);
}

export function registerBackups(router: Router, world: unknown): void {
  const now = (): number => worldSeconds(world);
  seed(now());
  const find = (name: string): StoredBackup | undefined => (STORED_BACKUP_NAME.test(name) ? backupsStore.backups.find((b) => b.name === name) : undefined);

  router.get('/api/system/backups', () => {
    const total = backupsStore.backups.reduce((sum, b) => sum + b.bytes, 0);
    return json({
      dir: backupsStore.config.dir ?? DIR,
      backups: backupsStore.backups,
      total_bytes: total,
      free_bytes: 1_310_000_000_000,
      schedule: { frequency: backupsStore.config.schedule, next_at: nextAt(backupsStore.config, now()), keep: backupsStore.config.keep, running: false, last: backupsStore.last },
    } satisfies StoredBackupList);
  });
  router.get('/api/system/backup/estimate', () => json(MOCK_ESTIMATE));
  router.post('/api/system/backups', (ctx) => {
    const body = (ctx.body ?? {}) as StoredBackupRequest;
    const c = backupsStore.config;
    const pick = (v: boolean | undefined, d: boolean): boolean => (typeof v === 'boolean' ? v : d);
    const at = now();
    const parts = {
      includes_secrets: pick(body.include_secrets, c.include_secrets), includes_metrics: pick(body.include_metrics, c.include_metrics), includes_projects: pick(body.include_projects, c.include_projects),
      includes_voices: pick(body.include_voices, c.include_voices), includes_favourites: pick(body.include_favourites, c.include_favourites),
    };
    const bytes = MOCK_ESTIMATE.database.bytes * 0.4 + (parts.includes_metrics ? MOCK_ESTIMATE.metrics.bytes * 0.3 : 0) + (parts.includes_projects ? MOCK_ESTIMATE.projects.bytes * 0.8 : 0)
      + (parts.includes_voices ? MOCK_ESTIMATE.voices.bytes : 0) + (parts.includes_favourites ? MOCK_ESTIMATE.favourites.bytes : 0);
    let name = `moonpie-backup-${stampOf(at)}.tar.gz`;
    for (let n = 2; backupsStore.backups.some((b) => b.name === name); n++) name = `moonpie-backup-${stampOf(at)}-${n}.tar.gz`;
    const backup: StoredBackup = {
      name, bytes: Math.round(bytes), created_at: at, scheduled: false,
      manifest: { version: '0.1.0', schema_version: 5, created_at: at, ...parts, favourites: parts.includes_favourites ? MOCK_ESTIMATE.favourites.results : 0 },
    };
    backupsStore.backups = [backup, ...backupsStore.backups].sort((a, b) => b.name.localeCompare(a.name));
    backupsStore.last = { at, ok: true, name, error: null, scheduled: false };
    recordAudit('system.backup_stored', name, { bytes: backup.bytes });
    return json(backup, 201);
  });
  router.get('/api/system/backups/:name', (ctx) => {
    const backup = find(ctx.params['name'] ?? '');
    if (!backup) return err(404, 'not_found', 'no such backup');
    const bytes = new Uint8Array(2048);
    bytes.set([0x1f, 0x8b, 0x08, 0, 0, 0, 0, 0, 0, 0x03]);
    recordAudit('system.backup_download', backup.name);
    return binary(bytes, 'application/gzip', { 'Content-Disposition': `attachment; filename="${backup.name}"` });
  });
  router.delete('/api/system/backups/:name', (ctx) => {
    const backup = find(ctx.params['name'] ?? '');
    if (!backup) return err(404, 'not_found', 'no such backup');
    backupsStore.backups = backupsStore.backups.filter((b) => b.name !== backup.name);
    recordAudit('system.backup_delete', backup.name);
    return json({ deleted: true });
  });
  router.post('/api/system/backups/:name/restore', (ctx) => {
    const backup = find(ctx.params['name'] ?? '');
    if (!backup) return err(404, 'not_found', 'no such backup');
    const q = (k: string): boolean => ctx.query.get(k) === '1';
    const config = ctx.query.get('config') ?? 'keep';
    if (config !== 'keep' && config !== 'replace') return err(400, 'invalid_request', 'config: use keep or replace');
    const m = backup.manifest;
    const restored = ['db/moonpie.sqlite', ...(config === 'replace' ? ['config.json'] : [])];
    const skipped = config === 'replace' ? [] : ['config.json (config=replace)'];
    if (m?.includes_projects) (q('projects') ? restored : skipped).push(q('projects') ? 'projects/' : 'projects/ (projects=1)');
    if (m?.includes_metrics) (q('metrics') ? restored : skipped).push(q('metrics') ? 'db/metrics.sqlite' : 'db/metrics.sqlite (metrics=1)');
    if (m?.includes_voices) (q('voices') ? restored : skipped).push(q('voices') ? 'outputs/avatar/voices/ (missing files only)' : 'outputs/avatar/voices/ (voices=1)');
    if (m?.includes_favourites) (q('favourites') ? restored : skipped).push(q('favourites') ? 'outputs/ starred results (missing files only)' : 'outputs/ starred results (favourites=1)');
    recordAudit('system.restore', backup.name, { restored, skipped, from: 'stored backup' });
    return json({ restored, skipped, restart_required: true } satisfies RestoreResponse);
  });
}
