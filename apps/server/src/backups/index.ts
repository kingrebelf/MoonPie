/**
 * The `backups` extension: backups kept on the server (docs/OPERATIONS.md, "Scheduled backups"). A daily or weekly
 * schedule writes archives to `backups.dir` and keeps the newest `backups.keep`; admins list, download, delete and
 * restore from them, and see what each optional part would weigh before they make one.
 */
import { createReadStream } from 'node:fs';
import { z } from 'zod';
import { BACKUP_ROUTES, BackupsConfigSchema } from '@moonpie/shared';
import { stageRestore } from '../admin/backup.js';
import { audit, param, parseBody, query, requireOwnerSession } from '../admin/helpers.js';
import type { AppContext, ServerExtension } from '../context.js';
import { ApiError } from '../http/errors.js';
import { ADMIN_PROFILES, type RouteDef } from '../http/registry.js';
import { errorMessage, nowS } from '../util/misc.js';
import { isAgeRecipient } from '../util/age.js';
import { BackupService, backupDirProblem, backupsConfig, isEncryptedBackup } from './service.js';

export { BackupService, backupDirProblem, backupEncryptor, backupsConfig, isEncryptedBackup, lastSlot, nextSlot, refuseEncryptedArchive } from './service.js';

const RunBody = z
  .object({
    include_secrets: z.boolean().optional(),
    include_metrics: z.boolean().optional(),
    include_projects: z.boolean().optional(),
    include_voices: z.boolean().optional(),
    include_favourites: z.boolean().optional(),
  })
  .strict();

export function backupRoutes(ctx: AppContext, service: () => BackupService): RouteDef[] {
  const admin = { scope: 'admin' } as const;
  return [
    { method: 'GET', path: BACKUP_ROUTES.list, profiles: ADMIN_PROFILES, auth: admin, handler: () => service().list() },
    { method: 'GET', path: BACKUP_ROUTES.estimate, profiles: ADMIN_PROFILES, auth: admin, handler: () => service().estimate() },
    {
      method: 'POST',
      path: BACKUP_ROUTES.list,
      profiles: ADMIN_PROFILES,
      auth: admin,
      handler: async (rc) => {
        const body = parseBody(RunBody, rc.req.body);
        const svc = service();
        try {
          const backup = await svc.write(svc.optionsFor(body), false);
          svc.noteManual({ at: nowS(), ok: true, name: backup.name, error: null, scheduled: false });
          audit(ctx, rc, 'system.backup_stored', backup.name, {
            bytes: backup.bytes, with_master_key: backup.manifest?.includes_secrets ?? false, with_metrics: backup.manifest?.includes_metrics ?? false,
            with_projects: backup.manifest?.includes_projects ?? false, with_voices: backup.manifest?.includes_voices ?? false, favourites: backup.manifest?.favourites ?? 0,
          });
          rc.reply.status(201);
          return backup;
        } catch (error) {
          if (error instanceof ApiError && error.status === 409) throw error;
          svc.noteManual({ at: nowS(), ok: false, name: null, error: errorMessage(error), scheduled: false });
          throw error;
        }
      },
    },
    {
      method: 'GET',
      path: BACKUP_ROUTES.item,
      profiles: ADMIN_PROFILES,
      auth: admin,
      handler: (rc) => {
        const name = param(rc, 'name');
        const file = service().file(name);
        audit(ctx, rc, 'system.backup_download', name);
        void rc.reply.header('Content-Type', isEncryptedBackup(name) ? 'application/octet-stream' : 'application/gzip').header('Content-Disposition', `attachment; filename="${name}"`);
        return createReadStream(file);
      },
    },
    {
      method: 'DELETE',
      path: BACKUP_ROUTES.item,
      profiles: ADMIN_PROFILES,
      auth: admin,
      handler: (rc) => {
        const name = param(rc, 'name');
        service().remove(name);
        audit(ctx, rc, 'system.backup_delete', name);
        return { deleted: true };
      },
    },
    {
      method: 'POST',
      path: BACKUP_ROUTES.restore,
      profiles: ADMIN_PROFILES,
      auth: admin,
      handler: async (rc) => {
        // Like POST /api/system/restore: replacing the users, keys and master key is a signed-in owner's call.
        requireOwnerSession(rc, 'only a signed-in owner can restore a backup; an API key cannot');
        const name = param(rc, 'name');
        const file = service().file(name);
        if (isEncryptedBackup(name)) {
          throw new ApiError(400, 'invalid_request', 'this backup is encrypted (age): the server has only the public key and cannot open it. Download it, decrypt it on your own computer (age -d -i key.txt, or moonpie-server backup-decrypt), then restore the .tar.gz with Restore from a file');
        }
        const config = query(rc, 'config') ?? 'keep';
        if (config !== 'keep' && config !== 'replace') throw new ApiError(400, 'invalid_request', 'config: use keep or replace');
        const flag = (key: string): boolean => query(rc, key) === '1';
        const result = await stageRestore(ctx.paths, createReadStream(file), {
          schemaVersion: ctx.db.schemaVersion(), config, projects: flag('projects'), metrics: flag('metrics'), voices: flag('voices'), favourites: flag('favourites'),
        });
        audit(ctx, rc, 'system.restore', name, { ...result, from: 'stored backup' });
        return { ...result, restart_required: true };
      },
    },
  ];
}

export interface BackupsExtension extends ServerExtension {
  service(): BackupService | null;
}

/** The backups extension. `clock` is a test hook (milliseconds). */
export function createBackupsExtension(options: { clock?: () => number; schedule?: boolean } = {}): BackupsExtension {
  let service: BackupService | null = null;
  // Known once registered; a settings save that puts the backup folder inside a backed-up folder is refused then.
  let home: string | null = null;
  const schema = BackupsConfigSchema.superRefine((value, issue) => {
    const problem = home && value.dir ? backupDirProblem(home, value.dir) : null;
    if (problem) issue.addIssue({ code: 'custom', path: ['dir'], message: problem });
    // The schema checks the shape; the bech32 checksum catches a mistyped key before the first backup fails on it.
    value.encrypt_to.forEach((recipient, index) => {
      if (!isAgeRecipient(recipient)) issue.addIssue({ code: 'custom', path: ['encrypt_to', index], message: 'not a valid age public key (the checksum does not match): copy it again from age-keygen' });
    });
  });
  const need = (): BackupService => {
    if (!service) throw new ApiError(503, 'internal_error', 'backups are not running');
    return service;
  };
  return {
    name: 'backups',
    configSchema: { section: 'backups', schema },
    service: () => service,
    register(ctx: AppContext) {
      home = ctx.paths.home;
      service = new BackupService(ctx, () => backupsConfig(ctx), options.clock);
      ctx.routes.addAll(backupRoutes(ctx, need));
    },
    start() {
      // Tests drive `tick()` themselves.
      if (options.schedule !== false) service?.start();
    },
    async stop() {
      await service?.stop();
    },
  };
}
