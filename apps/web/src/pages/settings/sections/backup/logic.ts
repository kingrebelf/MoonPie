/**
 * Plain helpers of the Backup page: the schedule in words, its next runs, what an archive holds, the size a choice
 * of parts adds up to, and the selections of the stored-backups list (mass delete). No React, so tests run them as is.
 */
import { BACKUP_DEFAULTS, RESTART_COMMANDS } from '@moonpie/shared';
import type { BackupEstimate, BackupManifestInfo, BackupsConfig, StoredBackup } from '@moonpie/shared';

export const WEEKDAYS = ['Sunday', 'Monday', 'Tuesday', 'Wednesday', 'Thursday', 'Friday', 'Saturday'] as const;

/** The `backups` section with every default filled in (the server keeps only what was set). */
export function withDefaults(raw: unknown): BackupsConfig {
  const value = raw && typeof raw === 'object' && !Array.isArray(raw) ? (raw as Partial<BackupsConfig>) : {};
  return { ...BACKUP_DEFAULTS, ...Object.fromEntries(Object.entries(value).filter(([, v]) => v !== undefined)) } as BackupsConfig;
}

/** "3 am", "noon", "11 pm". */
export function hourLabel(hour: number): string {
  if (hour === 0) return 'midnight';
  if (hour === 12) return 'noon';
  return hour < 12 ? `${hour} am` : `${hour - 12} pm`;
}

/** "Every day at 3 am, keeping the newest 7." */
export function scheduleSentence(c: Pick<BackupsConfig, 'schedule' | 'hour' | 'weekday' | 'keep'>): string {
  if (c.schedule === 'off') return 'Off: the server writes no backups by itself.';
  const when = c.schedule === 'daily' ? `Every day at ${hourLabel(c.hour)}` : `Every ${WEEKDAYS[c.weekday] ?? 'Sunday'} at ${hourLabel(c.hour)}`;
  return `${when}, keeping the newest ${c.keep}.`;
}

/** The next `count` scheduled moments after `nowMs` (local time), in milliseconds. */
export function upcomingRuns(c: Pick<BackupsConfig, 'schedule' | 'hour' | 'weekday'>, nowMs: number, count = 3): number[] {
  if (c.schedule === 'off') return [];
  const at = new Date(nowMs);
  at.setHours(c.hour, 0, 0, 0);
  if (at.getTime() <= nowMs) at.setDate(at.getDate() + 1);
  if (c.schedule === 'weekly') for (let i = 0; i < 7 && at.getDay() !== c.weekday; i++) at.setDate(at.getDate() + 1);
  const out: number[] = [];
  for (let i = 0; i < count; i++) {
    out.push(at.getTime());
    at.setDate(at.getDate() + (c.schedule === 'weekly' ? 7 : 1));
  }
  return out;
}

export type PartId = 'database' | 'secrets' | 'metrics' | 'projects' | 'voices' | 'favourites';

/** What an archive holds, as short labels for chips. */
export function manifestParts(m: BackupManifestInfo | null): { id: PartId; label: string }[] {
  if (!m) return [];
  const out: { id: PartId; label: string }[] = [{ id: 'database', label: 'Database and settings' }];
  if (m.includes_secrets) out.push({ id: 'secrets', label: 'Master key' });
  if (m.includes_metrics) out.push({ id: 'metrics', label: 'Monitor history' });
  if (m.includes_projects) out.push({ id: 'projects', label: 'Agent projects' });
  if (m.includes_voices) out.push({ id: 'voices', label: 'Voice library' });
  if (m.includes_favourites) out.push({ id: 'favourites', label: `${m.favourites ?? 0} starred` });
  return out;
}

export interface PartChoice {
  metrics: boolean;
  projects: boolean;
  voices: boolean;
  favourites: boolean;
}

/** Bytes on disk the chosen parts add up to (the database and the config are always in). */
export function estimateTotal(e: BackupEstimate, choice: PartChoice): number {
  return e.database.bytes + e.config.bytes + (choice.metrics ? e.metrics.bytes : 0) + (choice.projects ? e.projects.bytes : 0) + (choice.voices ? e.voices.bytes : 0) + (choice.favourites ? e.favourites.bytes : 0);
}

/** Share of each part in a total, for the stacked size bar (parts of 0 bytes are left out). */
export function estimateSlices(e: BackupEstimate, choice: PartChoice): { id: PartId; label: string; bytes: number; share: number }[] {
  const parts: { id: PartId; label: string; bytes: number }[] = [
    { id: 'database' as const, label: 'Database and settings', bytes: e.database.bytes + e.config.bytes },
    ...(choice.metrics ? [{ id: 'metrics' as const, label: 'Monitor history', bytes: e.metrics.bytes }] : []),
    ...(choice.projects ? [{ id: 'projects' as const, label: 'Agent projects', bytes: e.projects.bytes }] : []),
    ...(choice.voices ? [{ id: 'voices' as const, label: 'Voice library', bytes: e.voices.bytes }] : []),
    ...(choice.favourites ? [{ id: 'favourites' as const, label: 'Starred results', bytes: e.favourites.bytes }] : []),
  ].filter((p) => p.bytes > 0);
  const total = parts.reduce((sum, p) => sum + p.bytes, 0) || 1;
  return parts.map((p) => ({ ...p, share: p.bytes / total }));
}

/** Roughly what `keep` scheduled backups of this size take on disk. */
export function keepFootprint(bytesEach: number, keep: number): number {
  return bytesEach * Math.max(1, keep);
}

/** Selections for the mass-delete bar of the stored-backups list. */
export const select = {
  all: (list: readonly StoredBackup[]): Set<string> => new Set(list.map((b) => b.name)),
  none: (): Set<string> => new Set(),
  scheduled: (list: readonly StoredBackup[]): Set<string> => new Set(list.filter((b) => b.scheduled).map((b) => b.name)),
  manual: (list: readonly StoredBackup[]): Set<string> => new Set(list.filter((b) => !b.scheduled).map((b) => b.name)),
  /** Everything but the newest `keep` (the list is newest first): what you would clear to free space. */
  allButNewest: (list: readonly StoredBackup[], keep: number): Set<string> => new Set(list.slice(Math.max(0, keep)).map((b) => b.name)),
  olderThan: (list: readonly StoredBackup[], days: number, nowS: number): Set<string> => new Set(list.filter((b) => b.created_at < nowS - days * 86_400).map((b) => b.name)),
  toggle: (current: ReadonlySet<string>, name: string): Set<string> => {
    const next = new Set(current);
    if (next.has(name)) next.delete(name);
    else next.add(name);
    return next;
  },
};

/** Bytes of the selected backups. */
export function selectedBytes(list: readonly StoredBackup[], selected: ReadonlySet<string>): number {
  return list.filter((b) => selected.has(b.name)).reduce((sum, b) => sum + b.bytes, 0);
}

/**
 * The shell lines that restore a stored backup on the machine itself. Like the restore dialog's defaults, only the
 * parts that add missing files are asked for: `--projects` and `--metrics` replace whole trees, so they are left for
 * the admin to add by hand.
 */
export function restoreCommands(dir: string, name: string, m: BackupManifestInfo | null): string {
  const flags = [m?.includes_voices ? '--voices' : '', m?.includes_favourites ? '--favourites' : ''].filter(Boolean).join(' ');
  const file = `${dir.replace(/\/+$/, '')}/${name}`;
  return [`moonpie-server restore --file '${file.replace(/'/g, "'\\''")}'${flags ? ` ${flags}` : ''}`, RESTART_COMMANDS.user].join('\n');
}
