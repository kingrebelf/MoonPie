/**
 * Path resolution for transcript file links, without Electron so it can be tested. Given a session's working folder
 * and the files its tools touched, `resolveCandidate` answers whether a word from a message names a file the app may
 * show, and where it is. The rules:
 *
 *   - relative names resolve against the working folder; `~/` against the home folder (local only);
 *   - a bare name that does not exist in the working folder may match one touched file of that name;
 *   - the result must lie inside the working folder after resolving `..` and symbolic links, or be (after the same
 *     resolution) exactly a file the session's tools touched; anything else is refused;
 *   - it must exist (checked through `stat`), and the answer says whether opening it could run code.
 */
import nodePath from 'node:path';
import { promises as fs } from 'node:fs';
import { baseName, isExecutableName, opensInBrowser, type ResolvedFile } from '../shared/file-links.js';

export interface FsView {
  /** Path rules of the environment's system. */
  path: typeof nodePath.posix;
  cwd: string;
  home: string | null;
  remote: boolean;
  stat(p: string): Promise<{ type: 'file' | 'dir' | 'other' | string; mode?: number | undefined } | null>;
  /** Canonical path with links resolved; may throw for a missing path. */
  realpath(p: string): Promise<string>;
}

/** Case-insensitive file systems compare lower-cased (Windows; macOS by default). */
function canon(p: string, path: typeof nodePath.posix, caseless: boolean): string {
  const n = path.normalize(p);
  const trimmed = n.length > 1 && (n.endsWith('/') || n.endsWith('\\')) && !/^[A-Za-z]:[\\/]$/.test(n) ? n.slice(0, -1) : n;
  return caseless ? trimmed.toLowerCase() : trimmed;
}

/** Whether `child` is `root` or lies inside it, by path segments (so `/a/bc` is not inside `/a/b`). */
export function isInside(root: string, child: string, path: typeof nodePath.posix = nodePath, caseless = false): boolean {
  const r = canon(root, path, caseless);
  const c = canon(child, path, caseless);
  if (r === c) return true;
  const rel = path.relative(r, c);
  return rel !== '' && !rel.startsWith('..') && !path.isAbsolute(rel);
}

export interface Scope {
  view: FsView;
  /** Absolute paths (as reported by the tools) of files the session's tools touched. */
  touched: readonly string[];
  caseless?: boolean;
}

async function real(view: FsView, p: string): Promise<string | null> {
  try {
    return await view.realpath(p);
  } catch {
    return null;
  }
}

/** Absolute form of a candidate in the environment, before any checks. Null for something that is not a path. */
export function absoluteOf(view: FsView, candidate: string): string | null {
  const c = candidate.trim();
  if (!c || c.includes('\0') || c.length > 1024) return null;
  const path = view.path;
  if (c === '~' || c.startsWith('~/') || c.startsWith('~\\')) {
    if (!view.home) return null;
    return path.resolve(view.home, c.slice(2) || '.');
  }
  return path.isAbsolute(c) ? path.normalize(c) : path.resolve(view.cwd, c);
}

/**
 * Whether `abs` may be shown: inside the working folder once links are resolved, or exactly a touched file.
 * Returns the canonical path to use, or null when refused or missing.
 */
export async function allowedPath(scope: Scope, abs: string): Promise<string | null> {
  const { view } = scope;
  const path = view.path;
  const caseless = scope.caseless ?? false;
  const realRoot = (await real(view, view.cwd)) ?? view.cwd;
  const realAbs = await real(view, abs);
  if (realAbs === null) return null;
  if (isInside(realRoot, realAbs, path, caseless) && isInside(view.cwd, abs, path, caseless)) return realAbs;
  // A path written inside the folder whose link leads out of it is refused, unless that target was itself touched.
  for (const t of scope.touched) {
    const tAbs = path.isAbsolute(t) ? path.normalize(t) : path.resolve(view.cwd, t);
    if (canon(tAbs, path, caseless) === canon(abs, path, caseless) || canon(tAbs, path, caseless) === canon(realAbs, path, caseless)) {
      const tReal = (await real(view, tAbs)) ?? tAbs;
      if (canon(tReal, path, caseless) === canon(realAbs, path, caseless)) return realAbs;
    }
  }
  // The real folder (cwd itself a link) also counts: `abs` written against the real root.
  if (isInside(realRoot, abs, path, caseless) && isInside(realRoot, realAbs, path, caseless)) return realAbs;
  return null;
}

/** Resolve one word of a message to a file the session may show, or null. */
export async function resolveCandidate(scope: Scope, candidate: string): Promise<ResolvedFile | null> {
  const { view } = scope;
  const path = view.path;
  const abs = absoluteOf(view, candidate);
  if (!abs) return null;
  let target = await allowedPath(scope, abs);
  // `radon.html` said in passing, written by a tool somewhere below the folder (or outside it).
  if (!target && !/[\\/]/.test(candidate)) {
    const want = scope.caseless ? candidate.toLowerCase() : candidate;
    const matches = [...new Set(scope.touched.filter((t) => (scope.caseless ? baseName(t).toLowerCase() : baseName(t)) === want))];
    if (matches.length === 1) {
      const m = matches[0]!;
      target = await allowedPath(scope, path.isAbsolute(m) ? path.normalize(m) : path.resolve(view.cwd, m));
    }
  }
  if (!target) return null;
  const st = await view.stat(target).catch(() => null);
  if (!st || (st.type !== 'file' && st.type !== 'dir')) return null;
  const kind = st.type === 'dir' ? 'dir' : 'file';
  const realRoot = (await real(view, view.cwd)) ?? view.cwd;
  const rel = isInside(realRoot, target, path, scope.caseless) ? path.relative(realRoot, target) || '.' : target;
  const name = baseName(target);
  return {
    path: target,
    rel,
    name,
    kind,
    remote: view.remote,
    // A macOS `.app` is a folder that runs when opened.
    executable: isExecutableName(name, kind === 'file' ? st.mode : undefined),
    browser: kind === 'file' && opensInBrowser(name),
    localCopy: null,
  };
}

/** What a click on "Open" does with a local file: open it, open it in the browser, or only reveal it. */
export function openActionFor(file: Pick<ResolvedFile, 'executable' | 'browser' | 'kind'>, mode: 'open' | 'browser'): 'open' | 'browser' | 'reveal' {
  if (file.executable) return 'reveal';
  if (file.kind === 'dir') return 'open';
  // HTML (and SVG) open in the default browser on a plain click too.
  if (file.browser) return 'browser';
  return 'open';
}

/** A local view of the file system for a local session. */
export function localView(cwd: string, home: string): FsView {
  return {
    path: nodePath as typeof nodePath.posix,
    cwd: nodePath.resolve(cwd),
    home,
    remote: false,
    stat: async (p) => {
      const st = await fs.stat(p).catch(() => null);
      if (!st) return null;
      return { type: st.isFile() ? 'file' : st.isDirectory() ? 'dir' : 'other', mode: process.platform === 'win32' ? undefined : st.mode };
    },
    realpath: (p) => fs.realpath(p),
  };
}

/** Where "Download and open" keeps a remote file: one folder per session, the relative path flattened. */
export function downloadTarget(root: string, sessionId: string, rel: string): string {
  const session = sessionId.replace(/[^A-Za-z0-9_-]+/g, '_').slice(0, 40) || 'session';
  const flat = rel
    .split(/[\\/]+/)
    .filter((s) => s && s !== '.' && s !== '..')
    .map((s) => s.replace(/[^A-Za-z0-9._ -]+/g, '_').replace(/^\.+/, '_'))
    .join('__')
    .slice(-180);
  return nodePath.join(root, session, flat || 'file');
}
