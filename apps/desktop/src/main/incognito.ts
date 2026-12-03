/**
 * Incognito mode on the desktop (docs/INCOGNITO.md): an agent session or the Studio that leaves nothing behind once
 * it closes. This file holds what both share:
 *
 * - the temporary area: one folder per app run, `<tmp>/moonpie-incognito-<pid>-<random>/`, with a sub-folder per
 *   incognito session (its scratch workspace) and one for the Studio's files. It is removed when the app quits, and
 *   folders of earlier runs whose process is gone (a crash, a forced quit) are swept at the next start;
 * - the server side: requests of an incognito session carry `x-moonpie-incognito: <session id>`, and closing the
 *   session asks the server to delete that session's media now (`POST /v1/incognito/end`).
 */
import { promises as fs } from 'node:fs';
import os from 'node:os';
import nodePath from 'node:path';
import { HEADER_INCOGNITO, INCOGNITO_END_PATH } from '@moonpie/shared';
import type { ServerAuth } from './server-api.js';

export const INCOGNITO_DIR_PREFIX = 'moonpie-incognito-';

/** The auth of a server with the incognito header of one session added. */
export function incognitoAuth(auth: ServerAuth, incognitoId: string): ServerAuth {
  return { ...auth, headers: { ...(auth.headers ?? {}), [HEADER_INCOGNITO]: incognitoId } };
}

/**
 * Tell the server an incognito session ended, so it deletes that session's media now instead of after its TTL.
 * Never throws: the server deletes it anyway after the TTL or at its next restart. Returns whether it answered ok.
 */
export async function endIncognito(auth: ServerAuth, incognitoId: string, fetchImpl: typeof fetch = fetch): Promise<boolean> {
  try {
    const res = await fetchImpl(`${auth.url.replace(/\/+$/, '')}${INCOGNITO_END_PATH}`, {
      method: 'POST',
      headers: { 'content-type': 'application/json', 'user-agent': 'moonpie-desktop', [HEADER_INCOGNITO]: incognitoId, ...(auth.apiKey ? { authorization: `Bearer ${auth.apiKey}` } : {}) },
      body: JSON.stringify({ session: incognitoId }),
      redirect: 'error',
      signal: AbortSignal.timeout(5000),
    });
    return res.ok;
  } catch {
    return false;
  }
}

/** A `fetch` that adds the incognito header (for harness parts that take a fetch but no headers). */
export function incognitoFetch(incognitoId: string, base: typeof fetch = fetch): typeof fetch {
  return (input, init) => {
    const headers = new Headers(init?.headers);
    headers.set(HEADER_INCOGNITO, incognitoId);
    return base(input, { ...init, headers });
  };
}

function alive(pid: number): boolean {
  if (!Number.isInteger(pid) || pid <= 0) return false;
  if (pid === process.pid) return false;
  try {
    process.kill(pid, 0);
    return true;
  } catch (err) {
    // EPERM: the process exists but belongs to someone else.
    return (err as NodeJS.ErrnoException).code === 'EPERM';
  }
}

/** The temporary folders of incognito sessions and the Studio for one run of the app. */
export class IncognitoArea {
  private rootDir: string | null = null;
  private creating: Promise<string> | null = null;

  constructor(readonly base: string = os.tmpdir()) {}

  /**
   * Remove the folders earlier runs left behind (the app crashed or was killed before it could clean up). Folders
   * of a run that is still going (another data folder, a test) are left alone. Returns the folders removed.
   */
  async sweep(): Promise<string[]> {
    const names = await fs.readdir(this.base).catch(() => [] as string[]);
    const removed: string[] = [];
    for (const name of names) {
      if (!name.startsWith(INCOGNITO_DIR_PREFIX)) continue;
      const pid = Number(/^moonpie-incognito-(\d+)-/.exec(name)?.[1]);
      const dir = nodePath.join(this.base, name);
      if (dir === this.rootDir || alive(pid)) continue;
      const st = await fs.lstat(dir).catch(() => null);
      // Only real folders of this user: never follow a link someone else put into a shared temp folder.
      if (!st?.isDirectory() || (typeof process.getuid === 'function' && st.uid !== process.getuid())) continue;
      await fs.rm(dir, { recursive: true, force: true }).then(
        () => removed.push(dir),
        () => {},
      );
    }
    return removed;
  }

  /** The folder of this run (created on first use, readable by this user only). */
  async root(): Promise<string> {
    if (this.rootDir) return this.rootDir;
    this.creating ??= fs.mkdtemp(nodePath.join(this.base, `${INCOGNITO_DIR_PREFIX}${process.pid}-`)).then(async (dir) => {
      await fs.chmod(dir, 0o700).catch(() => {});
      this.rootDir = dir;
      return dir;
    });
    try {
      return await this.creating;
    } finally {
      this.creating = null;
    }
  }

  /** The folder `name` inside this run's folder, created when missing. */
  async folder(name: string): Promise<string> {
    if (!/^[A-Za-z0-9_-]{1,80}$/.test(name)) throw new Error('bad incognito folder name');
    const dir = nodePath.join(await this.root(), name);
    await fs.mkdir(dir, { recursive: true, mode: 0o700 });
    return dir;
  }

  /** Is `path` inside this run's folder? */
  contains(path: string): boolean {
    if (!this.rootDir) return false;
    const abs = nodePath.resolve(path);
    return abs === this.rootDir || abs.startsWith(this.rootDir + nodePath.sep);
  }

  /** Delete one folder of this run (nothing happens when it does not exist). */
  async remove(name: string): Promise<void> {
    if (!this.rootDir || !/^[A-Za-z0-9_-]{1,80}$/.test(name)) return;
    await fs.rm(nodePath.join(this.rootDir, name), { recursive: true, force: true }).catch(() => {});
  }

  /** Delete this run's folder with everything in it. */
  async dispose(): Promise<void> {
    const dir = this.rootDir ?? (this.creating ? await this.creating.catch(() => null) : null);
    this.rootDir = null;
    if (dir) await fs.rm(dir, { recursive: true, force: true }).catch(() => {});
  }
}
