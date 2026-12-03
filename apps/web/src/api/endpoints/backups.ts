/** Backups kept on the server (`/api/system/backups*`): the list and schedule state, write one now, download, delete, restore from one. */
import { BACKUP_ROUTES, backupItemPath, backupRestorePath } from '@moonpie/shared';
import type { BackupEstimate, RestoreRequestOptions, RestoreResponse, StoredBackup, StoredBackupList, StoredBackupRequest } from '@moonpie/shared';
import { requestRaw } from '../http';
import { del, get, post, sig } from './core';
import type { CallOptions } from './core';

export { BACKUP_ROUTES };

export const backups = {
  /** The folder, its backups (newest first), free space and the schedule's next and last run (admin). */
  list: (o?: CallOptions) => get<StoredBackupList>(BACKUP_ROUTES.list, o),
  /** What each optional part would add, before a backup is made (admin). Walks folders: can take a moment. */
  estimate: (o?: CallOptions) => get<BackupEstimate>(BACKUP_ROUTES.estimate, o),
  /** Write a backup to the folder now. Missing options take the schedule's choice. */
  run: (body: StoredBackupRequest = {}) => post<StoredBackup>(BACKUP_ROUTES.list, body),
  /** Delete one stored backup. */
  remove: (name: string) => del<{ deleted: boolean }>(backupItemPath(name)),
  /** Stage a restore from a stored backup (no upload); same options and answer as `api.system.restore`. */
  restore: (name: string, options: RestoreRequestOptions = {}) =>
    post<RestoreResponse>(backupRestorePath(name), undefined, undefined, {
      query: { config: options.config, projects: options.projects ? 1 : undefined, metrics: options.metrics ? 1 : undefined, voices: options.voices ? 1 : undefined, favourites: options.favourites ? 1 : undefined },
    }),
  /** The archive as a blob, to hand to the browser as a download. */
  async download(name: string, o?: CallOptions): Promise<Blob> {
    const res = await requestRaw('GET', backupItemPath(name), { ...sig(o), headers: { Accept: 'application/gzip' } });
    return res.blob();
  },
};
