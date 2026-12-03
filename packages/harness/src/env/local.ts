import { spawn, type ChildProcess } from 'node:child_process';
import { existsSync, promises as fs } from 'node:fs';
import os from 'node:os';
import nodePath from 'node:path';
import type { PlatformPath } from 'node:path';
import fg from 'fast-glob';
import { HeadTailBuffer } from '../util/truncate.js';
import { isNotFound } from '../util/fsx.js';
import { newId } from '../util/ids.js';
import { RipgrepJsonParser, DEFAULT_IGNORED_DIRS, compileGrepRegex, jsGrep, ripgrepArgs } from './search.js';
import {
  EnvironmentError,
  type BackgroundHandle,
  type BackgroundInfo,
  type BackgroundOptions,
  type BackgroundOutput,
  type BackgroundStatus,
  type DirEntry,
  type Environment,
  type ExecOptions,
  type ExecResult,
  type FileStat,
  type GlobOptions,
  type GlobResult,
  type GrepOptions,
  type GrepResult,
  type OsName,
  type PlatformInfo,
} from './types.js';

export interface LocalEnvironmentOptions {
  cwd?: string;
  id?: string;
  /** Override the shell executable (e.g. `/bin/zsh`, `pwsh.exe`). */
  shell?: string;
  /** Base environment variables for commands. Default: `process.env`. */
  env?: Record<string, string | undefined>;
  /** Path to a ripgrep binary, or false to force the JS fallback. */
  ripgrepPath?: string | false;
  /** Max characters of background output kept per process. Default 2,000,000. */
  backgroundBufferChars?: number;
}

interface BackgroundProc {
  id: string;
  command: string;
  child: ChildProcess;
  status: BackgroundStatus;
  exitCode: number | null;
  startedAt: number;
  /** Retained output; `base` is the absolute offset of `buffer[0]`. */
  buffer: string;
  base: number;
}

const IS_WIN = process.platform === 'win32';

/** Kill a process and all of its descendants. */
export function killProcessTree(child: ChildProcess, signal: NodeJS.Signals = 'SIGTERM'): void {
  const pid = child.pid;
  if (pid === undefined) return;
  if (IS_WIN) {
    try {
      const killer = spawn('taskkill', ['/PID', String(pid), '/T', '/F'], { stdio: 'ignore', windowsHide: true });
      killer.on('error', () => {
        try {
          child.kill();
        } catch {
          // already gone
        }
      });
    } catch {
      // ignore
    }
    return;
  }
  try {
    process.kill(-pid, signal); // the child is a process-group leader (detached)
  } catch {
    try {
      child.kill(signal);
    } catch {
      // already gone
    }
  }
}

function detectShell(override?: string): { exe: string; name: string; args: (command: string) => string[] } {
  if (IS_WIN) {
    const exe = override ?? 'powershell.exe';
    const base = nodePath.win32.basename(exe).toLowerCase();
    if (base.startsWith('cmd')) return { exe, name: 'cmd', args: (c) => ['/d', '/s', '/c', c] };
    if (base.startsWith('bash') || base === 'sh.exe') return { exe, name: 'bash', args: (c) => ['-c', c] };
    return {
      exe,
      name: 'powershell',
      args: (c) => [
        '-NoLogo',
        '-NoProfile',
        '-NonInteractive',
        '-ExecutionPolicy',
        'Bypass',
        '-Command',
        // UTF-8 output, and propagate the exit code of the last native command.
        `[Console]::OutputEncoding=[System.Text.Encoding]::UTF8; $ProgressPreference='SilentlyContinue'; & { ${c}\n}; if ($null -ne $LASTEXITCODE -and $LASTEXITCODE -ne 0) { exit $LASTEXITCODE } elseif (-not $?) { exit 1 }`,
      ],
    };
  }
  const exe = override ?? (existsSync('/bin/bash') ? '/bin/bash' : existsSync('/usr/bin/bash') ? '/usr/bin/bash' : '/bin/sh');
  return { exe, name: nodePath.basename(exe), args: (c) => ['-c', c] };
}

let rgProbe: Promise<string | null> | undefined;
function findRipgrep(): Promise<string | null> {
  rgProbe ??= new Promise((resolve) => {
    try {
      const p = spawn('rg', ['--version'], { stdio: 'ignore', windowsHide: true });
      p.on('error', () => resolve(null));
      p.on('exit', (code) => resolve(code === 0 ? 'rg' : null));
    } catch {
      resolve(null);
    }
  });
  return rgProbe;
}

/** Finished background processes kept for reading; older ones are dropped. */
export const MAX_FINISHED_BACKGROUND = 32;

export class LocalEnvironment implements Environment {
  readonly id: string;
  readonly kind = 'local' as const;
  readonly cwd: string;
  readonly path: PlatformPath = nodePath;
  private readonly shell: ReturnType<typeof detectShell>;
  private readonly baseEnv: Record<string, string | undefined>;
  private readonly background = new Map<string, BackgroundProc>();
  private readonly active = new Set<ChildProcess>();
  private readonly bgBufferChars: number;
  private readonly rgSetting: string | false | undefined;

  constructor(options: LocalEnvironmentOptions = {}) {
    this.cwd = nodePath.resolve(options.cwd ?? process.cwd());
    this.id = options.id ?? `local:${this.cwd}`;
    this.shell = detectShell(options.shell);
    this.baseEnv = options.env ?? process.env;
    this.bgBufferChars = options.backgroundBufferChars ?? 2_000_000;
    this.rgSetting = options.ripgrepPath;
  }

  async platform(): Promise<PlatformInfo> {
    const p = process.platform;
    const osName: OsName = p === 'win32' ? 'windows' : p === 'darwin' ? 'darwin' : p === 'linux' ? 'linux' : 'unknown';
    let user: string | undefined;
    try {
      user = os.userInfo().username;
    } catch {
      user = undefined;
    }
    return { os: osName, shell: this.shell.name, home: os.homedir(), arch: process.arch, hostname: os.hostname(), user };
  }

  resolve(p: string): string {
    if (p === '~') return os.homedir();
    if (p.startsWith('~/') || p.startsWith('~\\')) return nodePath.join(os.homedir(), p.slice(2));
    return nodePath.resolve(this.cwd, p);
  }

  private spawnShell(command: string, cwd: string | undefined, env: Record<string, string> | undefined): ChildProcess {
    return spawn(this.shell.exe, this.shell.args(command), {
      cwd: cwd ? this.resolve(cwd) : this.cwd,
      env: { ...this.baseEnv, ...(env ?? {}) } as NodeJS.ProcessEnv,
      stdio: ['ignore', 'pipe', 'pipe'],
      detached: !IS_WIN,
      windowsHide: true,
    });
  }

  exec(command: string, options: ExecOptions = {}): Promise<ExecResult> {
    const maxChars = options.maxOutputChars ?? 1_000_000;
    return new Promise<ExecResult>((resolve) => {
      const stdout = new HeadTailBuffer(maxChars);
      const stderr = new HeadTailBuffer(maxChars);
      if (options.signal?.aborted) {
        resolve({ exitCode: null, stdout: '', stderr: '', timedOut: false, aborted: true });
        return;
      }
      let child: ChildProcess;
      try {
        child = this.spawnShell(command, options.cwd, options.env);
      } catch (err) {
        resolve({ exitCode: 127, stdout: '', stderr: `Failed to start shell: ${(err as Error).message}`, timedOut: false, aborted: false });
        return;
      }
      this.active.add(child);
      let timedOut = false;
      let aborted = false;
      let settled = false;
      let killTimer: NodeJS.Timeout | undefined;
      let drainTimer: NodeJS.Timeout | undefined;
      let exitCode: number | null = null;

      const stop = () => {
        killProcessTree(child, 'SIGTERM');
        killTimer ??= setTimeout(() => killProcessTree(child, 'SIGKILL'), 2000);
        killTimer.unref?.();
      };
      const timeout = options.timeoutMs && options.timeoutMs > 0
        ? setTimeout(() => {
            timedOut = true;
            stop();
          }, options.timeoutMs)
        : undefined;
      const onAbort = () => {
        aborted = true;
        stop();
      };
      options.signal?.addEventListener('abort', onAbort, { once: true });

      const finish = () => {
        if (settled) return;
        settled = true;
        clearTimeout(timeout);
        clearTimeout(killTimer);
        clearTimeout(drainTimer);
        options.signal?.removeEventListener('abort', onAbort);
        this.active.delete(child);
        child.stdout?.destroy();
        child.stderr?.destroy();
        resolve({ exitCode, stdout: stdout.toString(), stderr: stderr.toString(), timedOut, aborted });
      };

      child.stdout?.setEncoding('utf8');
      child.stderr?.setEncoding('utf8');
      child.stdout?.on('data', (d: string) => {
        stdout.push(d);
        if (!settled) options.onOutput?.({ stream: 'stdout', data: d });
      });
      child.stderr?.on('data', (d: string) => {
        stderr.push(d);
        if (!settled) options.onOutput?.({ stream: 'stderr', data: d });
      });
      child.on('error', (err) => {
        stderr.push(`Failed to run command: ${err.message}`);
        exitCode = 127;
        finish();
      });
      child.on('exit', (code) => {
        exitCode = code;
        // A grandchild started with `&` may keep the pipes open forever; do not wait for it.
        drainTimer = setTimeout(finish, 250);
      });
      child.on('close', (code) => {
        if (exitCode === null && code !== null) exitCode = code;
        finish();
      });
    });
  }

  async spawnBackground(command: string, options: BackgroundOptions = {}): Promise<BackgroundHandle> {
    const child = this.spawnShell(command, options.cwd, options.env);
    const proc: BackgroundProc = {
      id: newId('bg'),
      command,
      child,
      status: 'running',
      exitCode: null,
      startedAt: Date.now(),
      buffer: '',
      base: 0,
    };
    const push = (d: string) => {
      proc.buffer += d;
      if (proc.buffer.length > this.bgBufferChars * 1.5) {
        const drop = proc.buffer.length - this.bgBufferChars;
        proc.buffer = proc.buffer.slice(drop);
        proc.base += drop;
      }
    };
    child.stdout?.setEncoding('utf8');
    child.stderr?.setEncoding('utf8');
    child.stdout?.on('data', push);
    child.stderr?.on('data', push);
    child.on('error', (err) => {
      push(`Failed to run command: ${err.message}\n`);
      if (proc.status === 'running') proc.status = 'exited';
      proc.exitCode ??= 127;
      this.pruneBackground();
    });
    child.on('exit', (code) => {
      if (proc.status === 'running') proc.status = 'exited';
      proc.exitCode = code;
      this.pruneBackground();
    });
    this.background.set(proc.id, proc);
    return { id: proc.id, pid: child.pid };
  }

  /**
   * Finished background processes are kept (their output stays readable) but only the last
   * MAX_FINISHED_BACKGROUND: each holds up to `backgroundBufferChars` of output (SEC-35).
   */
  private pruneBackground(): void {
    const finished = [...this.background.values()].filter((proc) => proc.status !== 'running');
    for (const proc of finished.slice(0, Math.max(0, finished.length - MAX_FINISHED_BACKGROUND))) this.background.delete(proc.id);
  }

  async readBackground(id: string, options: { fromOffset?: number } = {}): Promise<BackgroundOutput> {
    const proc = this.background.get(id);
    if (!proc) throw new EnvironmentError(`No background process with id ${id}`, 'ENOENT');
    const from = Math.max(0, options.fromOffset ?? 0);
    const start = Math.max(0, from - proc.base);
    return {
      id,
      command: proc.command,
      status: proc.status,
      exitCode: proc.exitCode,
      output: proc.buffer.slice(start),
      nextOffset: proc.base + proc.buffer.length,
      droppedBefore: from < proc.base,
    };
  }

  async killBackground(id: string): Promise<boolean> {
    const proc = this.background.get(id);
    if (!proc) return false;
    if (proc.status !== 'running') return false;
    proc.status = 'killed';
    killProcessTree(proc.child, 'SIGTERM');
    const t = setTimeout(() => killProcessTree(proc.child, 'SIGKILL'), 2000);
    t.unref?.();
    proc.child.once('exit', () => clearTimeout(t));
    return true;
  }

  async listBackground(): Promise<BackgroundInfo[]> {
    return [...this.background.values()].map((p) => ({ id: p.id, command: p.command, status: p.status, exitCode: p.exitCode, startedAt: p.startedAt }));
  }

  async readFile(path: string): Promise<Uint8Array> {
    return fs.readFile(this.resolve(path));
  }

  async writeFile(path: string, data: string | Uint8Array): Promise<void> {
    const abs = this.resolve(path);
    await fs.mkdir(nodePath.dirname(abs), { recursive: true });
    await fs.writeFile(abs, data);
  }

  async stat(path: string): Promise<FileStat | null> {
    const abs = this.resolve(path);
    try {
      const l = await fs.lstat(abs);
      let s = l;
      if (l.isSymbolicLink()) {
        try {
          s = await fs.stat(abs);
        } catch {
          return { type: 'other', size: l.size, mtimeMs: l.mtimeMs, isSymlink: true, mode: l.mode };
        }
      }
      return { type: s.isFile() ? 'file' : s.isDirectory() ? 'dir' : 'other', size: s.size, mtimeMs: s.mtimeMs, isSymlink: l.isSymbolicLink(), mode: s.mode };
    } catch (err) {
      if (isNotFound(err)) return null;
      throw err;
    }
  }

  async readdir(path: string): Promise<DirEntry[]> {
    const abs = this.resolve(path);
    const entries = await fs.readdir(abs, { withFileTypes: true });
    return Promise.all(
      entries.map(async (e): Promise<DirEntry> => {
        const full = nodePath.join(abs, e.name);
        const isSymlink = e.isSymbolicLink();
        try {
          const s = await fs.stat(full);
          return { name: e.name, type: s.isFile() ? 'file' : s.isDirectory() ? 'dir' : 'other', isSymlink, size: s.size, mtimeMs: s.mtimeMs };
        } catch {
          return { name: e.name, type: 'other', isSymlink };
        }
      }),
    );
  }

  async mkdir(path: string, options: { recursive?: boolean } = {}): Promise<void> {
    await fs.mkdir(this.resolve(path), { recursive: options.recursive ?? true });
  }

  async remove(path: string, options: { recursive?: boolean } = {}): Promise<void> {
    const abs = this.resolve(path);
    const l = await fs.lstat(abs).catch(() => null);
    if (!l) return;
    if (l.isDirectory() && !options.recursive) await fs.rmdir(abs);
    else await fs.rm(abs, { recursive: !!options.recursive, force: true });
  }

  async realpath(path: string): Promise<string> {
    return realpathDeep(this.resolve(path));
  }

  async glob(pattern: string, options: GlobOptions = {}): Promise<GlobResult> {
    const base = options.cwd ? this.resolve(options.cwd) : this.cwd;
    const limit = options.limit ?? 1000;
    let pat = pattern.replace(/\\/g, '/');
    let cwd = base;
    if (nodePath.isAbsolute(pattern)) {
      // Split an absolute pattern into a static base and a relative glob.
      const parts = pat.split('/');
      const firstMagic = parts.findIndex((p) => /[*?[\]{}!]/.test(p));
      const staticParts = firstMagic === -1 ? parts.slice(0, -1) : parts.slice(0, firstMagic);
      cwd = staticParts.join('/') || '/';
      pat = (firstMagic === -1 ? parts.slice(-1) : parts.slice(firstMagic)).join('/');
    }
    const entries = await fg(pat, {
      cwd,
      dot: true,
      onlyFiles: true,
      absolute: true,
      stats: true,
      followSymbolicLinks: false,
      suppressErrors: true,
      baseNameMatch: !pat.includes('/'),
      ignore: DEFAULT_IGNORED_DIRS.map((d) => `**/${d}/**`),
    });
    if (options.signal?.aborted) return { paths: [], truncated: false };
    entries.sort((a, b) => (b.stats?.mtimeMs ?? 0) - (a.stats?.mtimeMs ?? 0) || (a.path < b.path ? -1 : 1));
    return { paths: entries.slice(0, limit).map((e) => nodePath.normalize(e.path)), truncated: entries.length > limit };
  }

  async grep(options: GrepOptions): Promise<GrepResult> {
    compileGrepRegexSafe(options.pattern, options.ignoreCase);
    const target = options.path ? this.resolve(options.path) : this.cwd;
    const st = await this.stat(target);
    if (!st) throw new EnvironmentError(`Path does not exist: ${target}`, 'ENOENT');
    const rg = this.rgSetting === false ? null : (this.rgSetting ?? (await findRipgrep()));
    if (rg) {
      const viaRg = await this.ripgrep(rg, target, options).catch(() => null);
      if (viaRg) return viaRg;
    }
    return jsGrep(this, target, st.type === 'file', options);
  }

  private ripgrep(rg: string, target: string, options: GrepOptions): Promise<GrepResult> {
    return new Promise((resolve, reject) => {
      const limit = options.limit ?? 500;
      const parser = new RipgrepJsonParser(limit, (p) => nodePath.resolve(this.cwd, p));
      const child = spawn(rg, [...ripgrepArgs(options), target], { cwd: this.cwd, stdio: ['ignore', 'pipe', 'pipe'], windowsHide: true });
      let stderr = '';
      const onAbort = () => child.kill();
      options.signal?.addEventListener('abort', onAbort, { once: true });
      child.stdout.setEncoding('utf8');
      child.stdout.on('data', (d: string) => {
        if (!parser.feed(d)) child.kill();
      });
      child.stderr.on('data', (d) => (stderr += String(d)));
      child.on('error', reject);
      child.on('close', (code) => {
        options.signal?.removeEventListener('abort', onAbort);
        // rg exits 1 for "no matches", 2 for errors.
        if (code === 2 && parser.matches.length === 0) return reject(new Error(stderr.trim() || 'ripgrep failed'));
        resolve({ matches: parser.matches, truncated: parser.truncated, engine: 'ripgrep' });
      });
    });
  }

  async dispose(): Promise<void> {
    for (const proc of this.background.values()) {
      if (proc.status === 'running') {
        proc.status = 'killed';
        killProcessTree(proc.child, 'SIGKILL');
      }
    }
    for (const child of this.active) killProcessTree(child, 'SIGKILL');
    this.active.clear();
  }
}

function compileGrepRegexSafe(pattern: string, ignoreCase?: boolean): void {
  try {
    compileGrepRegex(pattern, ignoreCase);
  } catch {
    // ripgrep's regex dialect accepts some patterns JS does not; let rg decide.
  }
}

/** realpath that tolerates a non-existent tail: resolves the deepest existing ancestor. */
export async function realpathDeep(abs: string): Promise<string> {
  const tail: string[] = [];
  let current = abs;
  for (;;) {
    try {
      const real = await fs.realpath(current);
      return tail.length ? nodePath.join(real, ...tail.reverse()) : real;
    } catch (err) {
      const code = (err as NodeJS.ErrnoException).code;
      if (code !== 'ENOENT' && code !== 'ENOTDIR') throw err;
      // A dangling symlink: resolve its target manually so escapes are visible.
      try {
        const link = await fs.readlink(current);
        current = nodePath.resolve(nodePath.dirname(current), link);
        continue;
      } catch {
        // not a symlink
      }
      const parent = nodePath.dirname(current);
      if (parent === current) return abs;
      tail.push(nodePath.basename(current));
      current = parent;
    }
  }
}
