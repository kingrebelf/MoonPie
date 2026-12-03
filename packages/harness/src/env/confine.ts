import nodePath from 'node:path';
import { promises as fs } from 'node:fs';
import { realpathDeep } from './local.js';
import { EnvironmentError } from './types.js';

/** True if `child` is `parent` or inside it (lexically; both must be absolute and normalized). */
export function isInside(parent: string, child: string, pathApi: Pick<typeof nodePath, 'relative' | 'isAbsolute' | 'sep'> = nodePath): boolean {
  if (parent === child) return true;
  const rel = pathApi.relative(parent, child);
  return rel !== '' && !rel.startsWith('..') && !pathApi.isAbsolute(rel);
}

/**
 * Confines paths to a root directory on the local file system. Rejects `..`
 * traversal and symlinks (anywhere along the path) that lead outside the root.
 */
export class PathConfiner {
  readonly root: string;
  private realRoot: string | null = null;

  constructor(root: string) {
    this.root = nodePath.resolve(root);
  }

  async getRealRoot(): Promise<string> {
    this.realRoot ??= await fs.realpath(this.root);
    return this.realRoot;
  }

  /**
   * Resolve `p` (absolute or relative to `base`, default the root) and verify
   * it stays inside the root. With `noFollowLast` the final component may be
   * a symlink pointing anywhere (for unlinking the link itself).
   */
  async confine(p: string, opts: { base?: string; noFollowLast?: boolean } = {}): Promise<string> {
    if (typeof p !== 'string' || p.includes('\0')) throw new EnvironmentError('Invalid path', 'EINVAL');
    const realRoot = await this.getRealRoot();
    const abs = nodePath.resolve(opts.base ?? this.root, p);
    // Accept paths expressed against either the configured root or its canonical form.
    if (!isInside(this.root, abs) && !isInside(realRoot, abs)) {
      throw new EnvironmentError(`Path is outside the workspace: ${p}`, 'EOUTSIDE');
    }
    const real = opts.noFollowLast && abs !== this.root
      ? nodePath.join(await realpathDeep(nodePath.dirname(abs)), nodePath.basename(abs))
      : await realpathDeep(abs);
    if (!isInside(realRoot, real)) {
      throw new EnvironmentError(`Path resolves outside the workspace through a symbolic link: ${p}`, 'EOUTSIDE');
    }
    return abs;
  }
}
