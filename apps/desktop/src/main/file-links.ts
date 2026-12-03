/**
 * File links in the transcript (shared/file-links.ts): resolving the words of a message to files, opening them,
 * revealing them, the native right-click menu, and "Download and open" for SSH and server-project sessions.
 *
 * Every path comes back from the renderer as a plain string and is resolved again here, against the session's
 * working folder and the files its tools touched (main/file-links-core.ts). Programs and scripts are never opened:
 * "Open" reveals them in their folder. Remote files are fetched through the session's environment lease (the same
 * SSH connection or server-project workspace the agent uses), so no key or password reaches the renderer.
 */
import { app, clipboard, Menu, shell, type BrowserWindow, type MenuItemConstructorOptions } from 'electron';
import { promises as fs } from 'node:fs';
import nodePath from 'node:path';
import { pathToFileURL } from 'node:url';
import type { FileOpenMode, FileOpenOutcome, FileLinkChannel, ResolvedFile } from '../shared/file-links.js';
import { baseName, isExecutableName, opensInBrowser, parseFleetLinkScope, revealLabel, touchedFromEvents } from '../shared/file-links.js';
import type { EnvSpec, HarnessEvent, SessionInfo } from '../shared/types.js';
import { AppError, type AppContext } from './context.js';
import type { EnvLease, EnvManager } from './env-manager.js';
import { allowedPath, downloadTarget, isInside, localView, openActionFor, resolveCandidate, type FsView, type Scope } from './file-links-core.js';
import type { Handlers } from './ipc.js';

const MAX_DOWNLOAD_BYTES = 400 * 1024 * 1024;
const SCOPE_TTL_MS = 1500;
const CASELESS = process.platform === 'win32' || process.platform === 'darwin';

export interface FileLinkDeps {
  ctx: AppContext;
  envs: EnvManager;
  /** `incognitoFilesFolder`: where copies of an incognito session's files go (deleted when it closes). */
  sessions: { list(): SessionInfo[]; eventLog(id: string): Promise<HarnessEvent[]>; incognitoFilesFolder?(id: string): Promise<string | null> };
  window(): BrowserWindow | null;
  /** Fleet tasks (main/fleets.ts), named by `fleetLinkScope` keys: their environment and their tools' events. */
  fleets?: { linkTarget(fleetId: string, taskId: string): { env: EnvSpec } | null; taskEvents(fleetId: string, taskId: string): Promise<HarnessEvent[]> };
}

/** What links are resolved for: a session, or a fleet task (whose key is its `fleetLinkScope`). */
type LinkOwner = Pick<SessionInfo, 'id' | 'env'> & { incognito?: boolean };

/** Under test, opening is recorded instead of handed to the system, and menus pick a fixed item. */
const E2E_OPEN_LOG = process.env.MOONPIE_E2E_OPEN_LOG ?? null;
const E2E_MENU_PICK = process.env.MOONPIE_E2E_MENU_PICK ?? null;

export class FileLinkService {
  private readonly touchedCache = new Map<string, { at: number; touched: string[] }>();
  /** Local copies of remote files: `${sessionId}\0${remotePath}` → local path. */
  private readonly downloads = new Map<string, string>();

  constructor(private readonly deps: FileLinkDeps) {}

  private session(sessionId: string): LinkOwner {
    const fleet = parseFleetLinkScope(sessionId);
    if (fleet) {
      const target = this.deps.fleets?.linkTarget(fleet.fleetId, fleet.taskId);
      if (!target) throw new AppError('not_found', 'That fleet task no longer exists.');
      return { id: sessionId, env: target.env, incognito: false };
    }
    const s = this.deps.sessions.list().find((x) => x.id === sessionId);
    if (!s) throw new AppError('not_found', 'That session no longer exists.');
    return s;
  }

  private eventLog(id: string): Promise<HarnessEvent[]> {
    const fleet = parseFleetLinkScope(id);
    if (fleet) return this.deps.fleets?.taskEvents(fleet.fleetId, fleet.taskId) ?? Promise.resolve([]);
    return this.deps.sessions.eventLog(id);
  }

  private async touched(sessionId: string): Promise<string[]> {
    const hit = this.touchedCache.get(sessionId);
    if (hit && Date.now() - hit.at < SCOPE_TTL_MS) return hit.touched;
    const events = await this.eventLog(sessionId).catch(() => [] as HarnessEvent[]);
    const touched = [...new Set(touchedFromEvents(events).map((f) => f.path))];
    this.touchedCache.set(sessionId, { at: Date.now(), touched });
    return touched;
  }

  /** A view of the session's files: local, or a remote environment through `lease`. */
  private async scope(session: LinkOwner, lease: EnvLease | null): Promise<Scope> {
    const touched = await this.touched(session.id);
    const env = session.env;
    // A container workspace's files are in a folder on this computer (bind-mounted into the container).
    if (env.kind === 'local' || env.kind === 'container') return { view: localView(env.cwd, this.deps.ctx.paths.home), touched, caseless: CASELESS };
    if (!lease) throw new AppError('not_connected', 'Not connected.');
    const e = lease.env;
    const view: FsView = {
      path: e.path as typeof nodePath.posix,
      cwd: e.cwd,
      home: null,
      remote: true,
      stat: async (p) => {
        const st = await e.stat(p);
        return st ? { type: st.type, mode: st.mode } : null;
      },
      realpath: (p) => e.realpath(p),
    };
    return { view, touched, caseless: e.path.sep === '\\' };
  }

  /** Resolve words of a message. Remote sessions without an open connection only match files their tools touched. */
  async resolve(sessionId: string, candidates: string[]): Promise<Record<string, ResolvedFile>> {
    const session = this.session(sessionId);
    const out: Record<string, ResolvedFile> = {};
    const unique = [...new Set(candidates)].slice(0, 200);
    if (session.env.kind !== 'local' && session.env.kind !== 'container') {
      const lease = await this.deps.envs.acquireIfOpen(session.env);
      if (!lease) {
        const touched = await this.touched(sessionId);
        for (const c of unique) {
          const f = this.matchTouchedOffline(session.env, touched, c);
          if (f) out[c] = this.withCopy(sessionId, f);
        }
        return out;
      }
      try {
        const scope = await this.scope(session, lease);
        for (const c of unique) {
          const f = await resolveCandidate(scope, c).catch(() => null);
          if (f) out[c] = this.withCopy(sessionId, f);
        }
      } finally {
        await lease.release();
      }
      return out;
    }
    const scope = await this.scope(session, null);
    for (const c of unique) {
      const f = await resolveCandidate(scope, c).catch(() => null);
      if (f) out[c] = f;
    }
    return out;
  }

  /**
   * A remote session's file without a connection: only an exact touched path (as the tool reported it), the same
   * path relative to the session folder, or one touched file of that name. Its existence was reported by the tool.
   */
  private matchTouchedOffline(env: EnvSpec, touched: string[], candidate: string): ResolvedFile | null {
    const p = nodePath.posix;
    const cwd = env.kind === 'ssh' ? env.cwd : null;
    const abs = p.isAbsolute(candidate) ? p.normalize(candidate) : cwd ? p.resolve(cwd, candidate) : null;
    let hit = touched.find((t) => p.normalize(t) === abs) ?? null;
    if (!hit && !candidate.includes('/')) {
      const named = touched.filter((t) => baseName(t) === candidate);
      if (named.length === 1) hit = named[0]!;
    }
    if (!hit || !p.isAbsolute(hit)) return null;
    const name = baseName(hit);
    return {
      path: p.normalize(hit),
      rel: cwd && isInside(cwd, hit, p) ? p.relative(cwd, hit) || '.' : hit,
      name,
      kind: 'file',
      remote: true,
      executable: isExecutableName(name),
      browser: opensInBrowser(name),
      localCopy: null,
    };
  }

  private withCopy(sessionId: string, f: ResolvedFile): ResolvedFile {
    const copy = this.downloads.get(`${sessionId}\0${f.path}`);
    return copy ? { ...f, localCopy: copy } : f;
  }

  /** One path from the renderer, resolved and checked again. Throws when it is not a file the session may show. */
  private async one(sessionId: string, path: string, connect: boolean): Promise<{ session: LinkOwner; file: ResolvedFile }> {
    const session = this.session(sessionId);
    if (session.env.kind === 'local' || session.env.kind === 'container') {
      const file = await resolveCandidate(await this.scope(session, null), path);
      if (!file) throw new AppError('not_found', `${path} is not in this session's folder (or no longer exists).`);
      return { session, file };
    }
    const lease = connect ? await this.deps.envs.acquire(session.env) : await this.deps.envs.acquireIfOpen(session.env);
    if (!lease) {
      const f = this.matchTouchedOffline(session.env, await this.touched(sessionId), path);
      if (!f) throw new AppError('not_found', `${path} is not a file of this session.`);
      return { session, file: this.withCopy(sessionId, f) };
    }
    try {
      const file = await resolveCandidate(await this.scope(session, lease), path);
      if (!file) throw new AppError('not_found', `${path} is not in this session's folder (or no longer exists).`);
      return { session, file: this.withCopy(sessionId, file) };
    } finally {
      await lease.release();
    }
  }

  /* ---- system actions (recorded instead under test) */

  private async record(action: string, target: string): Promise<void> {
    if (E2E_OPEN_LOG) await fs.appendFile(E2E_OPEN_LOG, `${JSON.stringify({ action, target })}\n`);
  }

  private async reveal(p: string): Promise<void> {
    if (E2E_OPEN_LOG) return this.record('reveal', p);
    shell.showItemInFolder(p);
  }

  /** Open a local file that passed the checks: programs are revealed, HTML goes to the default browser. */
  private async openLocal(file: Pick<ResolvedFile, 'path' | 'kind' | 'executable' | 'browser'>, mode: 'open' | 'browser'): Promise<'opened' | 'revealed'> {
    const action = openActionFor(file, mode);
    if (action === 'reveal') {
      await this.reveal(file.path);
      return 'revealed';
    }
    if (E2E_OPEN_LOG) {
      await this.record(action, file.path);
      return 'opened';
    }
    if (action === 'browser') await shell.openExternal(pathToFileURL(file.path).href);
    else {
      const err = await shell.openPath(file.path);
      if (err) throw new AppError('open_failed', err);
    }
    return 'opened';
  }

  /** Copy a remote file into the downloads folder of the app (temp) and return the local path. */
  private async download(session: LinkOwner, file: ResolvedFile): Promise<string> {
    if (file.kind !== 'file') throw new AppError('not_file', 'Only files can be downloaded.');
    const lease = await this.deps.envs.acquire(session.env);
    try {
      // Checked again with a live connection: the offline answer came from the tool log.
      const scope = await this.scope(session, lease);
      const abs = await allowedPath(scope, file.path);
      if (!abs) throw new AppError('forbidden', `${file.rel} is outside the session's folder.`);
      const st = await lease.env.stat(abs);
      if (!st || st.type !== 'file') throw new AppError('not_found', `${file.rel} no longer exists.`);
      if (st.size > MAX_DOWNLOAD_BYTES) throw new AppError('too_large', `${file.rel} is larger than 400 MB.`);
      const data = await lease.env.readFile(abs);
      // An incognito session's copies go to its own temporary folder, which goes when the session closes.
      const root = (session.incognito ? await this.deps.sessions.incognitoFilesFolder?.(session.id) : null) ?? nodePath.join(app.getPath('temp'), 'Moon-Pie files');
      const target = downloadTarget(root, session.id, file.rel);
      await fs.mkdir(nodePath.dirname(target), { recursive: true, mode: 0o700 });
      await fs.writeFile(target, data, { mode: 0o600 });
      this.downloads.set(`${session.id}\0${file.path}`, target);
      return target;
    } finally {
      await lease.release();
    }
  }

  async open(sessionId: string, path: string, mode: FileOpenMode): Promise<FileOpenOutcome> {
    const { session, file } = await this.one(sessionId, path, false);
    if (!file.remote) {
      if (mode === 'reveal') {
        await this.reveal(file.path);
        return { action: 'revealed', localPath: file.path };
      }
      if (mode === 'download') throw new AppError('invalid_request', 'The file is on this computer already.');
      return { action: await this.openLocal(file, mode), localPath: file.path };
    }
    // Remote: only a downloaded copy can be opened or shown here.
    if (mode === 'reveal') {
      if (!file.localCopy) throw new AppError('not_local', 'The file is on another machine. Download it first.');
      await this.reveal(file.localCopy);
      return { action: 'revealed', localPath: file.localCopy };
    }
    const local = await this.download(session, file);
    const opened = await this.openLocal({ path: local, kind: 'file', executable: file.executable || isExecutableName(local), browser: file.browser }, mode === 'browser' ? 'browser' : 'open');
    return { action: opened === 'revealed' ? 'revealed' : 'downloaded', localPath: local };
  }

  /* ---- the native menu */

  async menu(sessionId: string, path: string): Promise<string | null> {
    const { file } = await this.one(sessionId, path, false);
    const reveal = revealLabel(process.platform);
    const items: { id: string; label: string }[] = [];
    if (!file.remote) {
      items.push({ id: 'open', label: file.kind === 'dir' ? 'Open folder' : file.executable ? 'Open (shows it in its folder: programs are not run)' : 'Open' });
      if (file.browser) items.push({ id: 'browser', label: 'Open in default browser' });
      items.push({ id: '-', label: '' }, { id: 'reveal', label: reveal });
      items.push({ id: '-', label: '' }, { id: 'copy-path', label: 'Copy path' });
    } else {
      if (file.kind === 'file') items.push({ id: 'download', label: file.executable ? 'Download and show in folder' : 'Download and open' });
      if (file.localCopy) items.push({ id: 'reveal', label: `${reveal} (downloaded copy)` });
      items.push({ id: '-', label: '' }, { id: 'copy-path', label: 'Copy remote path' });
    }
    if (file.rel !== file.path) items.push({ id: 'copy-rel', label: 'Copy relative path' });

    const run = async (id: string) => {
      try {
        if (id === 'copy-path') clipboard.writeText(file.path);
        else if (id === 'copy-rel') clipboard.writeText(file.rel);
        else if (id === 'open' || id === 'browser' || id === 'reveal' || id === 'download') {
          const res = await this.open(sessionId, file.path, id === 'open' ? 'open' : id);
          if (res.action === 'revealed' && id === 'open' && file.executable) this.toast('info', `${file.name} is a program or script`, 'It was shown in its folder, not run.');
        }
      } catch (err) {
        this.toast('warn', `Could not ${id.startsWith('copy') ? 'copy the path' : 'open the file'}`, (err as Error)?.message);
      }
    };

    if (E2E_MENU_PICK !== null) {
      await this.record('menu', items.filter((i) => i.id !== '-').map((i) => i.id).join(','));
      const pick = items.find((i) => i.id === E2E_MENU_PICK);
      if (pick) await run(pick.id);
      return pick?.id ?? null;
    }

    return new Promise((resolve) => {
      let chosen: string | null = null;
      const template: MenuItemConstructorOptions[] = items.map((i) =>
        i.id === '-'
          ? { type: 'separator' }
          : {
              label: i.label,
              click: () => {
                chosen = i.id;
                void run(i.id);
              },
            },
      );
      const win = this.deps.window();
      Menu.buildFromTemplate(template).popup({ ...(win ? { window: win } : {}), callback: () => setTimeout(() => resolve(chosen), 0) });
    });
  }

  private toast(tone: 'info' | 'warn', title: string, body?: string): void {
    this.deps.ctx.emit({ type: 'toast', tone, title, ...(body ? { body } : {}) });
  }

  handlers(): Pick<Handlers, FileLinkChannel> {
    return {
      'files.resolve': ({ sessionId, candidates }) => this.resolve(sessionId, candidates),
      'files.open': ({ sessionId, path, mode }) => this.open(sessionId, path, mode),
      'files.menu': ({ sessionId, path }) => this.menu(sessionId, path),
    };
  }
}
