import { execFile } from 'node:child_process';
import { randomBytes } from 'node:crypto';
import { accessSync, constants, existsSync, mkdirSync, readdirSync, renameSync, rmSync, statSync, statfsSync, writeFileSync } from 'node:fs';
import { homedir } from 'node:os';
import { delimiter, dirname, isAbsolute, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

/** Result of a command that never throws: a missing binary or a non-zero exit is data, not an exception. */
export interface RunResult {
  ok: boolean;
  code: number | null;
  stdout: string;
  stderr: string;
}

export type Runner = (cmd: string, args: string[], options?: { timeoutMs?: number; input?: string; env?: NodeJS.ProcessEnv; cwd?: string }) => Promise<RunResult>;

export const run: Runner = (cmd, args, options = {}) =>
  new Promise((resolvePromise) => {
    const child = execFile(cmd, args, { timeout: options.timeoutMs ?? 15_000, maxBuffer: 16 * 1024 * 1024, env: options.env ?? process.env, cwd: options.cwd }, (error, stdout, stderr) => {
      const code = error ? (typeof (error as NodeJS.ErrnoException & { code?: unknown }).code === 'number' ? ((error as unknown as { code: number }).code) : null) : 0;
      resolvePromise({ ok: !error, code, stdout: String(stdout), stderr: String(stderr) });
    });
    if (options.input !== undefined) child.stdin?.end(options.input);
  });

export function which(name: string, pathEnv = process.env.PATH ?? ''): string | null {
  const candidates = isAbsolute(name) || name.includes('/') ? [name] : pathEnv.split(delimiter).filter(Boolean).map((dir) => join(dir, name));
  for (const candidate of candidates) {
    try {
      accessSync(candidate, constants.X_OK);
      if (statSync(candidate).isFile()) return candidate;
    } catch {
      // keep looking
    }
  }
  return null;
}

export function expandHome(path: string): string {
  if (path === '~') return homedir();
  return path.startsWith('~/') ? join(homedir(), path.slice(2)) : path;
}

/** Fill `{name}` placeholders; unknown names are left as they are. */
export function fill(template: string, vars: Record<string, string>): string {
  return template.replace(/\{([A-Za-z_][A-Za-z0-9_]*)\}/g, (whole, name: string) => vars[name] ?? whole);
}

/** Expand a path with at most one `*` per segment. Returns existing matches, sorted. */
export function globSimple(pattern: string): string[] {
  const absolute = resolve(expandHome(pattern));
  const segments = absolute.split('/').filter(Boolean);
  let current = ['/'];
  for (const segment of segments) {
    const next: string[] = [];
    for (const base of current) {
      if (!segment.includes('*')) {
        const candidate = join(base, segment);
        if (existsSync(candidate)) next.push(candidate);
        continue;
      }
      const expression = new RegExp(`^${segment.split('*').map((part) => part.replace(/[.+?^${}()|[\]\\]/g, '\\$&')).join('.*')}$`);
      let names: string[] = [];
      try {
        names = readdirSync(base);
      } catch {
        names = [];
      }
      for (const name of names.sort()) if (expression.test(name)) next.push(join(base, name));
    }
    current = next;
    if (current.length === 0) break;
  }
  return current;
}

export interface DiskSpace {
  path: string;
  /** The nearest existing ancestor that was measured. */
  measured: string;
  total_mb: number;
  free_mb: number;
}

/** Free space where `path` is or will be (walks up to the first existing directory). */
export function diskSpace(path: string): DiskSpace | null {
  let probe = resolve(expandHome(path));
  while (!existsSync(probe)) {
    const parent = dirname(probe);
    if (parent === probe) return null;
    probe = parent;
  }
  try {
    const stats = statfsSync(probe);
    return { path, measured: probe, total_mb: Math.floor((stats.blocks * stats.bsize) / 1048576), free_mb: Math.floor((stats.bavail * stats.bsize) / 1048576) };
  } catch {
    return null;
  }
}

/**
 * Write a file in one step (a temporary file renamed over it), created with `mode`. The temporary name is random and
 * created exclusively (`wx`: never an existing file, never through a symbolic link someone placed there), so a stale
 * temporary file from a crash, or one planted in a shared folder, can neither lend the file its looser permissions
 * nor receive a secret meant for this path.
 */
export function writeFileAtomic(path: string, content: string | Buffer, mode = 0o644): void {
  mkdirSync(dirname(path), { recursive: true });
  const temp = `${path}.${process.pid}.${randomBytes(6).toString('hex')}.tmp`;
  try {
    writeFileSync(temp, content, { mode, flag: 'wx' });
    renameSync(temp, path);
  } catch (error) {
    // EEXIST: the name was taken, so the file there is not ours to remove.
    if ((error as NodeJS.ErrnoException).code !== 'EEXIST') rmSync(temp, { force: true });
    throw error;
  }
}

export function formatBytes(bytes: number): string {
  if (bytes >= 1e9) return `${(bytes / 1e9).toFixed(bytes >= 1e10 ? 0 : 1)} GB`;
  if (bytes >= 1e6) return `${(bytes / 1e6).toFixed(0)} MB`;
  return `${Math.max(1, Math.round(bytes / 1e3))} kB`;
}

export function formatMb(mb: number): string {
  return mb >= 1024 ? `${(mb / 1024).toFixed(mb >= 10240 ? 0 : 1)} GB` : `${mb} MB`;
}

/** Plain-text table with aligned columns. */
export function table(headers: string[], rows: string[][]): string {
  const widths = headers.map((header, column) => Math.max(visibleLength(header), ...rows.map((row) => visibleLength(row[column] ?? ''))));
  const line = (cells: string[]): string => cells.map((cell, column) => cell + ' '.repeat((widths[column] ?? 0) - visibleLength(cell))).join('  ').trimEnd();
  return [line(headers), line(widths.map((width) => '-'.repeat(width))), ...rows.map(line)].join('\n');
}

function visibleLength(text: string): number {
  // eslint-disable-next-line no-control-regex
  return text.replace(/\u001b\[[0-9;]*m/g, '').length;
}

/** The repository this installer was started from (installer/dist/util.js -> two levels up). */
export function repoRoot(): string {
  return resolve(dirname(fileURLToPath(import.meta.url)), '..', '..');
}

export function errorMessage(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

export const sleep = (ms: number): Promise<void> => new Promise((done) => setTimeout(done, ms));
