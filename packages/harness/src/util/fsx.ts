import { promises as fs } from 'node:fs';
import nodePath from 'node:path';
import type { Environment } from '../env/types.js';

/**
 * Tiny file-system facade so memory, skills and project instructions can live
 * either on the harness host (global scope) or inside an Environment (project
 * scope, possibly remote).
 */
export interface SimpleFs {
  join(...parts: string[]): string;
  dirname(p: string): string;
  readText(path: string): Promise<string | null>;
  writeText(path: string, content: string): Promise<void>;
  /** Names of entries; empty array if the directory does not exist. */
  list(path: string): Promise<{ name: string; isDir: boolean }[]>;
  mkdirp(path: string): Promise<void>;
  remove(path: string): Promise<void>;
  exists(path: string): Promise<boolean>;
}

export const localFs: SimpleFs = {
  join: (...parts) => nodePath.join(...parts),
  dirname: (p) => nodePath.dirname(p),
  async readText(path) {
    try {
      return await fs.readFile(path, 'utf8');
    } catch (err) {
      if (isNotFound(err)) return null;
      throw err;
    }
  },
  async writeText(path, content) {
    await fs.mkdir(nodePath.dirname(path), { recursive: true });
    const tmp = `${path}.${process.pid}.${Date.now()}.tmp`;
    await fs.writeFile(tmp, content, 'utf8');
    await fs.rename(tmp, path);
  },
  async list(path) {
    try {
      const entries = await fs.readdir(path, { withFileTypes: true });
      const out: { name: string; isDir: boolean }[] = [];
      for (const e of entries) {
        let isDir = e.isDirectory();
        if (e.isSymbolicLink()) {
          try {
            isDir = (await fs.stat(nodePath.join(path, e.name))).isDirectory();
          } catch {
            continue;
          }
        }
        out.push({ name: e.name, isDir });
      }
      return out;
    } catch (err) {
      if (isNotFound(err)) return [];
      throw err;
    }
  },
  async mkdirp(path) {
    await fs.mkdir(path, { recursive: true });
  },
  async remove(path) {
    await fs.rm(path, { recursive: true, force: true });
  },
  async exists(path) {
    try {
      await fs.access(path);
      return true;
    } catch {
      return false;
    }
  },
};

export function envFs(env: Environment): SimpleFs {
  return {
    join: (...parts) => env.path.join(...parts),
    dirname: (p) => env.path.dirname(p),
    async readText(path) {
      const st = await env.stat(path);
      if (!st || st.type === 'dir') return null;
      return Buffer.from(await env.readFile(path)).toString('utf8');
    },
    async writeText(path, content) {
      await env.mkdir(env.path.dirname(path), { recursive: true });
      await env.writeFile(path, content);
    },
    async list(path) {
      const st = await env.stat(path);
      if (!st || st.type !== 'dir') return [];
      const entries = await env.readdir(path);
      return entries.map((e) => ({ name: e.name, isDir: e.type === 'dir' }));
    },
    async mkdirp(path) {
      await env.mkdir(path, { recursive: true });
    },
    async remove(path) {
      await env.remove(path, { recursive: true });
    },
    async exists(path) {
      return (await env.stat(path)) !== null;
    },
  };
}

export function isNotFound(err: unknown): boolean {
  const code = (err as { code?: string } | null)?.code;
  return code === 'ENOENT' || code === 'ENOTDIR';
}
