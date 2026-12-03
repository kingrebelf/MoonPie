import { constants as C, existsSync, promises as fs, type Stats } from 'node:fs';
import type { FileHandle } from 'node:fs/promises';
import nodePath from 'node:path';
import { randomBytes } from 'node:crypto';
import { EnvironmentError, isInside, realpathDeep, type DirEntry, type FileStat } from '@moonpie/harness';

/**
 * File operations confined to one directory, safe against a process that swaps a path component for a symbolic
 * link while an operation is in flight.
 *
 * A check-then-open on a path is a race: sandboxed agent code (which can create any symlink inside the project,
 * including ones whose target only exists on the host) could flip a directory between the check and the open and
 * make the server, which is not sandboxed, read or write outside the project. So every operation here
 *   1. resolves the path to its canonical form and checks that it is inside the root,
 *   2. opens the parent directory, and asks the kernel where that descriptor really points (`/proc/self/fd/N`),
 *   3. refuses if that is not the directory that was checked, and
 *   4. acts on `/proc/self/fd/N/<name>` with `O_NOFOLLOW`, so neither the parent nor the last component can be
 *      redirected any more.
 * Recursive removal renames the entry into a quarantine directory the sandbox cannot see before deleting it.
 *
 * `/proc` is Linux only; elsewhere this falls back to check-then-act (the server targets Linux).
 */
export class SafeFs {
  readonly root: string;
  private realRoot: string | null = null;
  /** Relative paths below which nothing may be written or removed through this object. */
  private readonly readOnly: string[];
  private readonly quarantine: string | null;
  static readonly pinned = process.platform === 'linux' && existsSync('/proc/self/fd');

  constructor(root: string, options: { readOnly?: string[]; quarantineDir?: string } = {}) {
    this.root = nodePath.resolve(root);
    this.readOnly = options.readOnly ?? [];
    this.quarantine = options.quarantineDir ?? null;
  }

  async getRealRoot(): Promise<string> {
    this.realRoot ??= await fs.realpath(this.root);
    return this.realRoot;
  }

  /** Path relative to the root, `/` separated; `""` for the root. */
  async relative(canonical: string): Promise<string> {
    return nodePath.relative(await this.getRealRoot(), canonical).split(nodePath.sep).join('/');
  }

  /**
   * Canonical absolute path of `p` (absolute, or relative to the root), verified to be inside the root.
   * With `noFollowLast` the final component is not resolved (to act on a link itself).
   */
  async locate(p: string, options: { noFollowLast?: boolean } = {}): Promise<string> {
    if (typeof p !== 'string' || p.includes('\0')) throw new EnvironmentError('Invalid path', 'EINVAL');
    const realRoot = await this.getRealRoot();
    const abs = nodePath.resolve(this.root, p);
    if (!isInside(this.root, abs) && !isInside(realRoot, abs)) throw new EnvironmentError(`Path is outside the project: ${p}`, 'EOUTSIDE');
    const rebased = isInside(realRoot, abs) ? abs : nodePath.join(realRoot, nodePath.relative(this.root, abs));
    let target: string;
    if (options.noFollowLast && rebased !== realRoot) {
      target = nodePath.join(await realpathDeep(nodePath.dirname(rebased)), nodePath.basename(rebased));
    } else {
      target = await realpathDeep(rebased);
    }
    if (!isInside(realRoot, target)) throw new EnvironmentError(`Path leaves the project through a symbolic link: ${p}`, 'EOUTSIDE');
    return target;
  }

  private assertWritable(realRoot: string, target: string, what: string): void {
    for (const rel of this.readOnly) {
      const guarded = nodePath.join(realRoot, rel);
      if (isInside(guarded, target)) throw new EnvironmentError(`${rel} is managed by the server and cannot be ${what}`, 'EACCES');
    }
  }

  private assertRemovable(realRoot: string, target: string): void {
    this.assertWritable(realRoot, target, 'removed');
    for (const rel of this.readOnly) {
      if (isInside(target, nodePath.join(realRoot, rel))) throw new EnvironmentError(`${nodePath.relative(realRoot, target)} holds server data and cannot be removed`, 'EACCES');
    }
  }

  /** Open a directory that was already canonicalised and prove the descriptor is that directory. */
  private async pin<T>(dir: string, fn: (via: string, handle: FileHandle) => Promise<T>): Promise<T> {
    if (!SafeFs.pinned) return fn(dir, null as unknown as FileHandle);
    let handle: FileHandle;
    try {
      handle = await fs.open(dir, C.O_RDONLY | C.O_DIRECTORY | C.O_NOFOLLOW);
    } catch (error) {
      const code = (error as NodeJS.ErrnoException).code;
      if (code === 'ELOOP' || code === 'ENOTDIR') throw new EnvironmentError('The path changed while it was being checked', 'EOUTSIDE');
      throw error;
    }
    try {
      const via = `/proc/self/fd/${handle.fd}`;
      const actual = await fs.readlink(via);
      if (actual !== dir) throw new EnvironmentError('The path changed while it was being checked', 'EOUTSIDE');
      return await fn(via, handle);
    } finally {
      await handle.close().catch(() => undefined);
    }
  }

  /** Run `fn` with a path to `target` that goes through its pinned parent directory. */
  private async through<T>(target: string, fn: (via: string) => Promise<T>): Promise<T> {
    const realRoot = await this.getRealRoot();
    // `/proc/self/fd/N` is itself a (magic) link; the trailing `/.` names the directory it leads to.
    if (target === realRoot) return this.pin(realRoot, (via) => fn(SafeFs.pinned ? `${via}/.` : via));
    return this.pin(nodePath.dirname(target), (via) => fn(`${via}/${nodePath.basename(target)}`));
  }

  private static mapOpenError(error: unknown, p: string): never {
    const code = (error as NodeJS.ErrnoException).code;
    if (code === 'ELOOP') throw new EnvironmentError(`The path changed while it was being checked: ${p}`, 'EOUTSIDE');
    throw error;
  }

  /** Open a regular file for reading. The caller closes the handle. */
  async openRead(p: string): Promise<{ handle: FileHandle; stat: Stats; path: string }> {
    const target = await this.locate(p);
    return this.through(target, async (via) => {
      let handle: FileHandle;
      try {
        handle = await fs.open(via, C.O_RDONLY | C.O_NOFOLLOW | C.O_NONBLOCK);
      } catch (error) {
        return SafeFs.mapOpenError(error, p);
      }
      const stat = await handle.stat();
      if (!stat.isFile()) {
        await handle.close();
        throw new EnvironmentError(stat.isDirectory() ? `Is a directory: ${p}` : `Not a regular file: ${p}`, stat.isDirectory() ? 'EISDIR' : 'EINVAL');
      }
      return { handle, stat, path: target };
    });
  }

  async readFile(p: string, maxBytes?: number): Promise<Buffer> {
    const { handle, stat } = await this.openRead(p);
    try {
      if (maxBytes !== undefined && stat.size > maxBytes) throw new EnvironmentError(`File is too large (${stat.size} bytes; the limit is ${maxBytes})`, 'EFBIG');
      return await handle.readFile();
    } finally {
      await handle.close().catch(() => undefined);
    }
  }

  /** Read at most `length` bytes from the start. */
  async readHead(p: string, length: number): Promise<{ data: Buffer; stat: Stats }> {
    const { handle, stat } = await this.openRead(p);
    try {
      const size = Math.min(length, stat.size);
      const data = Buffer.alloc(size);
      let read = 0;
      while (read < size) {
        const { bytesRead } = await handle.read(data, read, size - read, read);
        if (bytesRead === 0) break;
        read += bytesRead;
      }
      return { data: data.subarray(0, read), stat };
    } finally {
      await handle.close().catch(() => undefined);
    }
  }

  /** Create or replace a regular file. Returns whether it was created. Parent directories are made as needed. */
  async writeFile(p: string, data: string | Uint8Array): Promise<{ path: string; created: boolean }> {
    const target = await this.locate(p);
    const realRoot = await this.getRealRoot();
    if (target === realRoot) throw new EnvironmentError('The project root is a directory', 'EISDIR');
    this.assertWritable(realRoot, target, 'written');
    await this.mkdirCanonical(nodePath.dirname(target));
    return this.through(target, async (via) => {
      let created = false;
      let handle: FileHandle;
      try {
        handle = await fs.open(via, C.O_WRONLY | C.O_CREAT | C.O_EXCL | C.O_NOFOLLOW, 0o644);
        created = true;
      } catch (error) {
        if ((error as NodeJS.ErrnoException).code !== 'EEXIST') return SafeFs.mapOpenError(error, p);
        try {
          handle = await fs.open(via, C.O_WRONLY | C.O_NOFOLLOW | C.O_NONBLOCK);
        } catch (again) {
          return SafeFs.mapOpenError(again, p);
        }
      }
      try {
        const stat = await handle.stat();
        if (!stat.isFile()) throw new EnvironmentError(`Not a regular file: ${p}`, stat.isDirectory() ? 'EISDIR' : 'EINVAL');
        await handle.truncate(0);
        await handle.writeFile(data);
      } finally {
        await handle.close().catch(() => undefined);
      }
      return { path: target, created };
    });
  }

  /** lstat through the pinned parent: never follows the last component. Null when missing. */
  private async lstatCanonical(target: string): Promise<Stats | null> {
    try {
      return await this.through(target, (via) => fs.lstat(via));
    } catch (error) {
      const code = (error as NodeJS.ErrnoException).code;
      if (code === 'ENOENT' || code === 'ENOTDIR') return null;
      throw error;
    }
  }

  async stat(p: string): Promise<FileStat | null> {
    const linkPath = await this.locate(p, { noFollowLast: true });
    const link = await this.lstatCanonical(linkPath);
    if (!link) return null;
    if (!link.isSymbolicLink()) return toFileStat(link, false);
    try {
      const target = await this.locate(p);
      const followed = await this.lstatCanonical(target);
      if (followed && !followed.isSymbolicLink()) return toFileStat(followed, true);
    } catch {
      // points outside the project, or nowhere
    }
    return { type: 'other', size: link.size, mtimeMs: link.mtimeMs, isSymlink: true, mode: link.mode };
  }

  /** Entries of a directory. Symbolic links are reported as such and typed `other` unless they stay in the project. */
  async readdir(p: string): Promise<DirEntry[]> {
    const target = await this.locate(p);
    return this.pin(target, async (via) => {
      const names = await fs.readdir(via);
      const entries: DirEntry[] = [];
      for (const name of names) {
        let stat: Stats;
        try {
          stat = await fs.lstat(`${via}/${name}`);
        } catch {
          continue;
        }
        if (stat.isSymbolicLink()) {
          const resolved = await this.stat(nodePath.join(target, name)).catch(() => null);
          entries.push({ name, type: resolved?.type ?? 'other', isSymlink: true, size: resolved?.size ?? stat.size, mtimeMs: resolved?.mtimeMs ?? stat.mtimeMs });
        } else {
          entries.push({ name, type: stat.isFile() ? 'file' : stat.isDirectory() ? 'dir' : 'other', isSymlink: false, size: stat.size, mtimeMs: stat.mtimeMs });
        }
      }
      return entries;
    });
  }

  private async mkdirCanonical(target: string): Promise<void> {
    const realRoot = await this.getRealRoot();
    if (target === realRoot) return;
    const parts = nodePath.relative(realRoot, target).split(nodePath.sep);
    let current = realRoot;
    for (const part of parts) {
      const parent = current;
      current = nodePath.join(current, part);
      await this.pin(parent, async (via) => {
        try {
          await fs.mkdir(`${via}/${part}`, 0o755);
        } catch (error) {
          if ((error as NodeJS.ErrnoException).code !== 'EEXIST') throw error;
          const stat = await fs.lstat(`${via}/${part}`);
          if (stat.isSymbolicLink()) throw new EnvironmentError('The path changed while it was being checked', 'EOUTSIDE');
          if (!stat.isDirectory()) throw new EnvironmentError(`Not a directory: ${nodePath.relative(realRoot, current)}`, 'ENOTDIR');
        }
      });
    }
  }

  async mkdir(p: string): Promise<string> {
    const target = await this.locate(p);
    this.assertWritable(await this.getRealRoot(), target, 'written');
    await this.mkdirCanonical(target);
    return target;
  }

  /** Remove a file, a link (not what it points to) or a directory. Missing paths are fine. */
  async remove(p: string, options: { recursive?: boolean } = {}): Promise<boolean> {
    const target = await this.locate(p, { noFollowLast: true });
    const realRoot = await this.getRealRoot();
    if (target === realRoot) throw new EnvironmentError('Refusing to remove the project root', 'EINVAL');
    this.assertRemovable(realRoot, target);
    const stat = await this.lstatCanonical(target);
    if (!stat) return false;
    await this.through(target, async (via) => {
      if (!stat.isDirectory()) {
        await fs.unlink(via);
        return;
      }
      if (!options.recursive) {
        await fs.rmdir(via);
        return;
      }
      if (this.quarantine) {
        await fs.mkdir(this.quarantine, { recursive: true, mode: 0o700 });
        const parked = nodePath.join(this.quarantine, `rm-${randomBytes(8).toString('hex')}`);
        try {
          await fs.rename(via, parked);
          await fs.rm(parked, { recursive: true, force: true });
          return;
        } catch (error) {
          if ((error as NodeJS.ErrnoException).code !== 'EXDEV') throw error;
        }
      }
      await fs.rm(via, { recursive: true, force: true });
    });
    return true;
  }

  async realpath(p: string): Promise<string> {
    return this.locate(p);
  }

  /**
   * Walk the tree below `p` without following links. `visit` gets the canonical path, the path relative to the
   * root and the lstat of each entry; returning false for a directory skips it. Stops when `visit` throws.
   */
  async walk(p: string, visit: (entry: { path: string; rel: string; stat: Stats }) => boolean | void | Promise<boolean | void>): Promise<void> {
    const realRoot = await this.getRealRoot();
    const start = await this.locate(p);
    const stack = [start];
    while (stack.length > 0) {
      const dir = stack.pop() as string;
      let children: { name: string; stat: Stats }[];
      try {
        children = await this.pin(dir, async (via) => {
          const out: { name: string; stat: Stats }[] = [];
          for (const name of await fs.readdir(via)) {
            try {
              out.push({ name, stat: await fs.lstat(`${via}/${name}`) });
            } catch {
              // removed while we were listing
            }
          }
          return out;
        });
      } catch (error) {
        if (error instanceof EnvironmentError && error.code === 'EOUTSIDE') continue;
        const code = (error as NodeJS.ErrnoException).code;
        if (code === 'ENOENT' || code === 'ENOTDIR' || code === 'EACCES') continue;
        throw error;
      }
      children.sort((a, b) => (a.name < b.name ? -1 : 1));
      for (const child of children) {
        const path = nodePath.join(dir, child.name);
        const rel = nodePath.relative(realRoot, path).split(nodePath.sep).join('/');
        const descend = await visit({ path, rel, stat: child.stat });
        if (child.stat.isDirectory() && descend !== false) stack.push(path);
      }
    }
  }

  /** Bytes and entries below the root, counting links as links. */
  async usage(): Promise<{ bytes: number; files: number }> {
    let bytes = 0;
    let files = 0;
    await this.walk('.', ({ stat }) => {
      files += 1;
      if (!stat.isDirectory()) bytes += stat.size;
    });
    return { bytes, files };
  }
}

function toFileStat(stat: Stats, isSymlink: boolean): FileStat {
  return { type: stat.isFile() ? 'file' : stat.isDirectory() ? 'dir' : 'other', size: stat.size, mtimeMs: stat.mtimeMs, isSymlink, mode: stat.mode };
}
