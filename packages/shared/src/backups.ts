/**
 * Backups kept on the server: the `backups` section of `config.json` (a daily or weekly schedule, how many to keep,
 * what goes in), the routes of the stored-backups list, and their shapes. The archive format itself is the one of
 * `POST /api/system/backup` (docs/OPERATIONS.md, "Backup and restore").
 */
import { z } from 'zod';

/** An age X25519 recipient: `age1` + 52 data characters + 6 checksum characters of the bech32 alphabet. */
export const AGE_RECIPIENT = /^age1[02-9ac-hj-np-z]{58}$/;

export const BACKUP_FREQUENCIES = ['off', 'daily', 'weekly'] as const;
export type BackupFrequency = (typeof BACKUP_FREQUENCIES)[number];

export const BackupsConfigSchema = z.object({
  schedule: z.enum(BACKUP_FREQUENCIES).default('off').describe('Write a backup to the backup folder by itself: `off`, `daily` or `weekly`.'),
  hour: z.number().int().min(0).max(23).default(3).describe('Hour of the day (server local time, 0-23) at which a scheduled backup is written.'),
  weekday: z.number().int().min(0).max(6).default(0).describe('Day of the week for a weekly backup: 0 = Sunday, 1 = Monday ... 6 = Saturday.'),
  keep: z.number().int().min(1).max(365).default(7).describe('Scheduled backups to keep; older scheduled ones are deleted after each new one. Backups made by hand are never deleted by this.'),
  dir: z
    .string()
    .refine((value) => value.startsWith('/') || /^[A-Za-z]:[\\/]/.test(value), 'an absolute path')
    .nullable()
    .default(null)
    .describe('Folder the backups kept on the server are written to (absolute path). Null = `backups/` in the data directory.'),
  include_secrets: z.boolean().default(false).describe('Put `secrets/master.key` in scheduled backups. Anyone with such a file can open every sealed value.'),
  include_metrics: z.boolean().default(false).describe('Put the monitor history (`db/metrics.sqlite`) in scheduled backups.'),
  include_projects: z.boolean().default(false).describe('Put `projects/`, `agents/` and `skills/` in scheduled backups. Can be many gigabytes.'),
  include_voices: z.boolean().default(false).describe('Put the voice library (cloned voices and blends, `outputs/avatar/voices/`) in scheduled backups.'),
  include_favourites: z.boolean().default(false).describe('Put the files of starred (favourite) studio results in scheduled backups. Other generated files never go in.'),
  encrypt_to: z
    .array(z.string().trim().regex(AGE_RECIPIENT, 'an age X25519 public key (age1…)'))
    .max(16)
    .default([])
    .describe('age public keys (`age1…`, from `age-keygen`) every backup archive is encrypted to: scheduled ones, ones made by hand and downloads. The private key stays with the owner, never on the server, so the server cannot read the archives back; decrypt with `age -d -i key.txt` or `moonpie-server backup-decrypt`. Empty: archives are written unencrypted (as before).'),
});
export type BackupsConfig = z.infer<typeof BackupsConfigSchema>;

/** The defaults of `BackupsConfigSchema` as plain data (for the web UI, which does not run zod). */
export const BACKUP_DEFAULTS: Readonly<BackupsConfig> = {
  schedule: 'off', hour: 3, weekday: 0, keep: 7, dir: null,
  include_secrets: false, include_metrics: false, include_projects: false, include_voices: false, include_favourites: false, encrypt_to: [],
};

export const BACKUP_ROUTES = {
  /** `GET` (admin): `StoredBackupList`. `POST` (admin): write a backup to the backup folder now -> `StoredBackup`. */
  list: '/api/system/backups',
  /** `GET` (admin): the archive as a download. `DELETE` (admin): remove it -> `{ deleted: true }`. */
  item: '/api/system/backups/:name',
  /** `POST` (admin): stage a restore from a stored backup; same query and answer as `POST /api/system/restore`. */
  restore: '/api/system/backups/:name/restore',
  /** `GET` (admin): `BackupEstimate`, what each optional part would add, before a backup is made. */
  estimate: '/api/system/backup/estimate',
} as const;

/**
 * File names of backups kept on the server. `-scheduled` ones are pruned to `backups.keep`; others never. `.age` ones
 * are encrypted to `backups.encrypt_to`; their manifest is kept beside them in `<name>.manifest.json`.
 */
export const STORED_BACKUP_NAME = /^moonpie-backup-\d{4}-\d{2}-\d{2}-\d{2}-\d{2}-\d{2}(-scheduled)?(-\d+)?\.tar\.gz(\.age)?$/;
/** The first line of an age-encrypted file (https://age-encryption.org/v1). */
export const AGE_FILE_MAGIC = 'age-encryption.org/v1\n';

export function backupItemPath(name: string): string {
  return BACKUP_ROUTES.item.replace(':name', encodeURIComponent(name));
}
export function backupRestorePath(name: string): string {
  return BACKUP_ROUTES.restore.replace(':name', encodeURIComponent(name));
}

/** What a backup archive says it holds (its `manifest.json`). */
export interface BackupManifestInfo {
  version: string;
  schema_version: number;
  created_at: number;
  includes_secrets: boolean;
  includes_metrics: boolean;
  includes_projects: boolean;
  includes_voices?: boolean;
  includes_favourites?: boolean;
  /** Starred results in the archive. */
  favourites?: number;
}

export interface StoredBackup {
  name: string;
  bytes: number;
  /** File time, unix seconds. */
  created_at: number;
  /** Written by the schedule (pruned to `backups.keep`) rather than by hand. */
  scheduled: boolean;
  /** Null when the manifest could not be read (a damaged or foreign file). */
  manifest: BackupManifestInfo | null;
  /** Encrypted to `backups.encrypt_to` (an `.age` file): the server cannot restore it until it is decrypted. */
  encrypted?: boolean;
}

export interface BackupRunInfo {
  at: number;
  ok: boolean;
  name: string | null;
  error: string | null;
  scheduled: boolean;
}

export interface StoredBackupList {
  /** Absolute folder the backups are kept in. */
  dir: string;
  backups: StoredBackup[];
  total_bytes: number;
  /** Free space on the disk of the folder, bytes (null when unknown). */
  free_bytes: number | null;
  schedule: {
    frequency: BackupFrequency;
    /** Next scheduled run, unix seconds; null when the schedule is off. */
    next_at: number | null;
    keep: number;
    /** A backup is being written now. */
    running: boolean;
    last: BackupRunInfo | null;
  };
}

/** Options of a backup written to the folder by hand (`POST /api/system/backups`). Missing = the schedule's choice. */
export interface StoredBackupRequest {
  include_secrets?: boolean;
  include_metrics?: boolean;
  include_projects?: boolean;
  include_voices?: boolean;
  include_favourites?: boolean;
}

export interface BackupPartSize {
  bytes: number;
  files: number;
}

/** Sizes on disk before compression. Generated media is already compressed, so archives come out about as large. */
export interface BackupEstimate {
  database: BackupPartSize;
  config: BackupPartSize;
  metrics: BackupPartSize;
  projects: BackupPartSize;
  voices: BackupPartSize & { voices: number };
  favourites: BackupPartSize & { results: number };
  /** True when a folder had too many entries to count them all: the figures are lower bounds. */
  partial: boolean;
}
