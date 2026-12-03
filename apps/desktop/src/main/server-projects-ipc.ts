/** IPC handlers of the server-projects channels (shared/server-projects-api.ts). */
import { promises as fs } from 'node:fs';
import type { ServerProjectChannel } from '../shared/server-projects-api.js';
import type { PermissionMode, SessionInfo } from '../shared/types.js';
import { AppError } from './context.js';
import type { Handlers } from './ipc.js';
import type { ServerAuth } from './server-api.js';
import { MAX_UPLOAD_BYTES, serverProjects, type ServerProjects } from './server-projects.js';

export interface ServerProjectHandlerDeps {
  auth: (serverId: string) => ServerAuth;
  /** The open dialog for a `.zip`; null when cancelled. */
  pickZip: () => Promise<string | null>;
  /** The save dialog (or the test folder); null when cancelled. */
  saveBytes: (name: string, data: Uint8Array) => Promise<string | null>;
  /** The app's id of a server session it already follows, else null. */
  followed: (serverId: string, sessionId: string) => string | null;
  /** Start following a server session in the Sessions screen. */
  follow: (input: { serverId: string; projectId: string; projectName: string; sessionId: string; title: string; model: string; permissionMode: PermissionMode }) => Promise<SessionInfo>;
  /** Forget the app's copy of a server session that was deleted on the server. */
  forget?: (appSessionId: string) => Promise<void>;
  /** Override for tests. */
  server?: (auth: ServerAuth) => ServerProjects;
}

/** A file name a save dialog can offer: no folders, nothing odd. */
export function safeFileName(name: string, fallback: string): string {
  const base = name.split(/[\\/]/).pop() ?? '';
  const clean = base.replace(/[^\w.\- ]+/g, '-').replace(/^[.\s-]+/, '').slice(0, 120);
  return clean || fallback;
}

export function serverProjectHandlers(deps: ServerProjectHandlerDeps): Pick<Handlers, ServerProjectChannel> {
  const srv = (serverId: string) => (deps.server ?? serverProjects)(deps.auth(serverId));
  return {
    'projects.get': ({ serverId, projectId, trash }) => srv(serverId).get(projectId, trash ?? false),
    'projects.update': ({ serverId, projectId, patch }) => srv(serverId).update(projectId, patch),
    'projects.trash': async ({ serverId }) => ({ projects: await srv(serverId).trash() }),
    'projects.restore': ({ serverId, projectId }) => srv(serverId).restore(projectId),
    'projects.tree': ({ serverId, projectId, path, depth }) => srv(serverId).tree(projectId, path, depth ?? 2),
    'projects.file': ({ serverId, projectId, path }) => srv(serverId).file(projectId, path),
    'projects.removeFiles': ({ serverId, projectId, paths }) => srv(serverId).removeFiles(projectId, paths),
    'projects.downloadFile': async ({ serverId, projectId, path }) => {
      const data = await srv(serverId).fileBytes(projectId, path);
      const saved = await deps.saveBytes(safeFileName(path, 'file'), data);
      return saved ? { path: saved } : null;
    },
    'projects.uploadZip': async ({ serverId, projectId, path }) => {
      const file = await deps.pickZip();
      if (!file) return null;
      const st = await fs.stat(file).catch(() => null);
      if (!st?.isFile()) throw new AppError('not_file', 'That is not a file.');
      if (st.size > MAX_UPLOAD_BYTES) throw new AppError('too_large', 'That zip is larger than 512 MB, the most the server accepts in one upload.');
      return srv(serverId).upload(projectId, new Uint8Array(await fs.readFile(file)), path);
    },
    'projects.downloadArchive': async ({ serverId, projectId, name, sessions }) => {
      const data = await srv(serverId).archive(projectId, sessions ?? false);
      const saved = await deps.saveBytes(`${safeFileName(name, 'project').replace(/\.zip$/i, '')}.zip`, data);
      return saved ? { path: saved, bytes: data.byteLength } : null;
    },
    'projects.sessions': async ({ serverId, projectId, archived }) => ({
      sessions: await srv(serverId).sessions({ ...(projectId ? { projectId } : {}), ...(archived === undefined ? {} : { archived }) }, (sid) => deps.followed(serverId, sid)),
    }),
    'projects.attachSession': async ({ serverId, sessionId, projectName }) => {
      const known = deps.followed(serverId, sessionId);
      const row = await srv(serverId).session(sessionId);
      if (known) {
        // Already followed: hand back the same one (the caller opens it).
        return deps.follow({ serverId, projectId: row.project_id, projectName: projectName || row.project_id, sessionId, title: row.title, model: row.model, permissionMode: row.permission_mode });
      }
      if (row.incognito) throw new AppError('forbidden', 'This is an incognito session of another app. Only the app that started it can follow it.');
      return deps.follow({ serverId, projectId: row.project_id, projectName: projectName || row.project_id, sessionId, title: row.title || 'Server session', model: row.model, permissionMode: row.permission_mode });
    },
    'projects.sessionsBulk': async ({ serverId, sessionIds, action }) => {
      const res = await srv(serverId).sessionsBulk(sessionIds, action);
      if (action === 'delete' && deps.forget) {
        for (const sid of res.done) {
          const local = deps.followed(serverId, sid);
          if (local) await deps.forget(local).catch(() => undefined);
        }
      }
      return res;
    },
  };
}
