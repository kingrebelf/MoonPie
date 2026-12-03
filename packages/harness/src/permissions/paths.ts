import nodePath from 'node:path';
import type { PlatformPath } from 'node:path';
import type { OsName } from '../env/types.js';

export interface PathContext {
  /** Directory relative paths resolve against. */
  cwd: string;
  workspaceRoots: string[];
  home: string;
  os: OsName;
  pathApi: PlatformPath;
  /** Scratch directories that are fine to write to (e.g. /tmp). */
  tmpDirs: string[];
}

export function makePathContext(partial: Partial<PathContext> & { cwd: string; workspaceRoots: string[] }): PathContext {
  const os: OsName = partial.os ?? 'linux';
  const pathApi = partial.pathApi ?? (os === 'windows' ? nodePath.win32 : nodePath.posix);
  return {
    cwd: partial.cwd,
    workspaceRoots: partial.workspaceRoots,
    home: partial.home ?? (os === 'windows' ? 'C:\\Users\\user' : '/home/user'),
    os,
    pathApi,
    tmpDirs: partial.tmpDirs ?? (os === 'windows' ? [] : ['/tmp', '/var/tmp', '/private/tmp']),
  };
}

export function isInsideDir(ctx: PathContext, parent: string, child: string): boolean {
  let a = ctx.pathApi.normalize(parent);
  let b = ctx.pathApi.normalize(child);
  if (ctx.os === 'windows') {
    a = a.toLowerCase();
    b = b.toLowerCase();
  }
  if (a === b) return true;
  const rel = ctx.pathApi.relative(a, b);
  return rel !== '' && !rel.startsWith('..') && !ctx.pathApi.isAbsolute(rel);
}

export function resolvePath(ctx: PathContext, p: string, cwd = ctx.cwd): string {
  let s = p;
  if (s === '~' || s === '$HOME' || s === '${HOME}') return ctx.home;
  if (s.startsWith('~/') || s.startsWith('~\\')) s = ctx.pathApi.join(ctx.home, s.slice(2));
  else if (s.startsWith('$HOME/')) s = ctx.pathApi.join(ctx.home, s.slice(6));
  else if (s.startsWith('${HOME}/')) s = ctx.pathApi.join(ctx.home, s.slice(8));
  return ctx.pathApi.resolve(cwd, s);
}

export function inWorkspace(ctx: PathContext, abs: string): boolean {
  return ctx.workspaceRoots.some((r) => isInsideDir(ctx, r, abs));
}

export function inTmp(ctx: PathContext, abs: string): boolean {
  return ctx.tmpDirs.some((r) => isInsideDir(ctx, r, abs));
}

const SENSITIVE_HOME = ['.ssh', '.aws', '.gnupg', '.kube', '.docker', '.azure', '.config/gcloud', '.config/gh', '.netrc', '.npmrc', '.pypirc', '.git-credentials', '.password-store'];
const SENSITIVE_BASENAME = /^(\.env(\..+)?|\.netrc|\.npmrc|\.pypirc|\.git-credentials|credentials(\.[a-z]+)?|secrets?(\.[a-z]+)?|id_(rsa|dsa|ecdsa|ed25519)(\.pub)?|.*\.(pem|key|p12|pfx|keystore|jks)|authorized_keys|known_hosts|shadow|sudoers|htpasswd)$/i;
const ENV_TEMPLATE = /^\.env\.(example|sample|template|dist|defaults)$/i;
const SYSTEM_DIRS_POSIX = ['/etc', '/usr', '/bin', '/sbin', '/lib', '/lib32', '/lib64', '/boot', '/sys', '/proc', '/dev', '/var', '/opt', '/root', '/System', '/Library', '/Applications'];

export interface PathFacts {
  abs: string;
  inWorkspace: boolean;
  inTmp: boolean;
  /** Secrets or credentials: reading needs approval too. */
  secret: boolean;
  /** Writing here can change how the system or the user's shell/tools behave. */
  protectedWrite: boolean;
  /** Raw device or similar; writing is catastrophic. */
  device: boolean;
  /** Harmless special files such as /dev/null. */
  harmlessDevice: boolean;
  why?: string;
}

export function pathFacts(ctx: PathContext, abs: string): PathFacts {
  const P = ctx.pathApi;
  const norm = P.normalize(abs);
  const posixish = norm.replace(/\\/g, '/');
  const base = P.basename(norm);
  const facts: PathFacts = {
    abs: norm,
    inWorkspace: inWorkspace(ctx, norm),
    inTmp: inTmp(ctx, norm),
    secret: false,
    protectedWrite: false,
    device: false,
    harmlessDevice: false,
  };
  if (/^\/dev\/(null|zero|stdout|stderr|stdin|tty|urandom|random|fd\/\d+)$/.test(posixish) || /^nul$/i.test(base)) {
    facts.harmlessDevice = true;
    return facts;
  }
  if (/^\/dev\/(sd|hd|vd|xvd|nvme|mmcblk|disk|rdisk|loop|dm-|mapper\/|md)/.test(posixish) || /^\\\\\.\\physicaldrive/i.test(norm)) {
    facts.device = true;
    facts.protectedWrite = true;
    facts.why = 'raw disk device';
    return facts;
  }
  if (SENSITIVE_BASENAME.test(base) && !ENV_TEMPLATE.test(base)) {
    facts.secret = true;
    facts.protectedWrite = true;
    facts.why = 'credentials or secrets file';
  }
  if (isInsideDir(ctx, ctx.home, norm)) {
    const rel = P.relative(ctx.home, norm).replace(/\\/g, '/');
    for (const s of SENSITIVE_HOME) {
      if (rel === s || rel.startsWith(s + '/')) {
        facts.secret = true;
        facts.protectedWrite = true;
        facts.why = `~/${s} holds credentials`;
      }
    }
    // Dotfiles directly in home, or anything under a home dot-directory, outside the workspace.
    if (!facts.inWorkspace && rel !== '' && rel.startsWith('.')) {
      facts.protectedWrite = true;
      facts.why ??= 'user dotfile or configuration';
    }
  }
  if (!facts.inWorkspace && !facts.inTmp) {
    if (ctx.os === 'windows') {
      if (/^[a-z]:\/(windows|program files|program files \(x86\)|programdata)(\/|$)/i.test(posixish)) {
        facts.protectedWrite = true;
        facts.why ??= 'system directory';
      }
    } else if (posixish === '/' || SYSTEM_DIRS_POSIX.some((d) => posixish === d || posixish.startsWith(d + '/'))) {
      facts.protectedWrite = true;
      facts.why ??= 'system directory';
    }
  }
  if (facts.inWorkspace) {
    // Inside the workspace: git internals and harness permission config can run code or widen access.
    const root = ctx.workspaceRoots.find((r) => isInsideDir(ctx, r, norm))!;
    const rel = P.relative(root, norm).replace(/\\/g, '/');
    if (/(^|\/)\.git\/(hooks\/|config$)/.test(rel) || /(^|\/)\.moonpie\/permissions/.test(rel)) {
      facts.protectedWrite = true;
      facts.why ??= 'git hooks/config or harness permission settings';
    }
  }
  return facts;
}
