import nodePath from 'node:path';
import type { PlatformPath } from 'node:path';
import {
  EnvironmentError, LocalEnvironment, jsGlob, jsGrep, type GrepLineMatcher,
  type BackgroundHandle, type BackgroundInfo, type BackgroundOptions, type BackgroundOutput, type DirEntry, type Environment,
  type ExecOptions, type ExecResult, type FileStat, type GlobOptions, type GlobResult, type GrepOptions, type GrepResult, type PlatformInfo,
} from '@moonpie/harness';
import type { AgentsConfig, SandboxNetwork } from '@moonpie/shared';
import type { SafeFs } from './safe-fs.js';
import { RegexTimeoutError, regexPool } from '../util/regex-worker.js';
import { SANDBOX_HOME, type Sandbox } from './sandbox.js';

/** Output kept per stream when a caller does not say. */
export const DEFAULT_OUTPUT_CHARS = 1_000_000;
/**
 * The most any caller may ask to keep per stream. Internal callers need more than a client ever gets (a swarm's
 * `git diff` of a worktree asks for 50 M); remote-workspace clients are held to {@link MAX_CLIENT_OUTPUT_CHARS}.
 */
export const MAX_OUTPUT_CHARS = 50_000_000;
export const MAX_CLIENT_OUTPUT_CHARS = 2_000_000;

/** A usable `maxOutputChars`: anything that is not a positive number becomes the default; at least 1000, at most `max`. */
export function clampOutputChars(value: unknown, max: number): number {
  const wanted = typeof value === 'number' && Number.isFinite(value) && value > 0 ? Math.floor(value) : DEFAULT_OUTPUT_CHARS;
  return Math.min(Math.max(1000, wanted), max);
}

/** Longest a project grep may spend matching, over all its files (SEC-02). */
export const GREP_DEADLINE_MS = 10_000;
/** Most matches one grep returns. */
export const MAX_GREP_LIMIT = 2000;

export interface ProjectQuotaState {
  /** Bytes the project may still grow by. */
  remainingBytes: number;
  remainingFiles: number;
  overQuota: boolean;
}

export interface SandboxedEnvironmentOptions {
  id: string;
  projectDir: string;
  sandbox: Sandbox;
  fs: SafeFs;
  network: () => SandboxNetwork;
  limits: () => AgentsConfig['sandbox']['limits'];
  maxFileBytes: () => number;
  quota: () => ProjectQuotaState;
  /** Called after anything that may have changed the project's size. */
  touched?: () => void;
  /** Called once when the environment is created and once when it is disposed (to watch its commands). */
  watch?: (environment: SandboxedEnvironment, attached: boolean) => void;
}

/**
 * The only way a server-side agent (or a remote-workspace client) touches the machine.
 *
 * - Commands and background processes are launched through the `Sandbox`; there is no other path to a shell.
 * - File operations run in the server process but go through `SafeFs`, which confines them to the project and
 *   cannot be redirected by a symbolic link; they never spawn anything.
 * - glob and grep use the harness' JavaScript implementations on top of the same confined readdir/readFile, so no
 *   host program (ripgrep) is ever pointed at agent-controlled paths.
 */
export class SandboxedEnvironment implements Environment {
  readonly id: string;
  readonly kind = 'local' as const;
  readonly cwd: string;
  readonly path: PlatformPath = nodePath.posix;
  private readonly local: LocalEnvironment;
  private readonly backgroundTimers = new Map<string, NodeJS.Timeout>();
  private disposed = false;
  private running = 0;

  constructor(private readonly options: SandboxedEnvironmentOptions) {
    this.id = options.id;
    this.cwd = nodePath.resolve(options.projectDir);
    // The host shell only execs the sandbox launcher; it gets none of the server's environment.
    this.local = new LocalEnvironment({ cwd: this.cwd, id: `${options.id}:host`, shell: '/bin/bash', env: options.sandbox.hostEnv, ripgrepPath: false });
    options.watch?.(this, true);
  }

  /** A command is running right now, in the foreground or in the background. */
  async isBusy(): Promise<boolean> {
    if (this.running > 0) return true;
    return (await this.local.listBackground()).some((proc) => proc.status === 'running');
  }

  /** Kill every command of this environment (the project went over its quota, or is being closed). */
  async killAll(): Promise<void> {
    for (const timer of this.backgroundTimers.values()) clearTimeout(timer);
    this.backgroundTimers.clear();
    await this.local.dispose();
  }

  async platform(): Promise<PlatformInfo> {
    const secure = this.options.sandbox.info.secure;
    return { os: 'linux', shell: 'bash', home: secure ? SANDBOX_HOME : this.cwd, arch: process.arch, hostname: 'moonpie-sandbox', user: 'agent' };
  }

  resolve(p: string): string {
    const home = this.options.sandbox.info.secure ? SANDBOX_HOME : this.cwd;
    if (p === '~') return home;
    if (p.startsWith('~/')) return nodePath.join(home, p.slice(2));
    return nodePath.resolve(this.cwd, p);
  }

  private async wrap(command: string, cwd: string | undefined, env: Record<string, string> | undefined): Promise<string> {
    if (this.disposed) throw new EnvironmentError('This environment was closed', 'ECLOSED');
    const quota = this.options.quota();
    if (quota.overQuota) {
      throw new EnvironmentError('The project is over its disk quota. Commands are refused until files are removed (use the file tools or the project file API).', 'EDQUOT');
    }
    let workdir = this.cwd;
    if (cwd) {
      try {
        workdir = await this.options.fs.locate(this.resolve(cwd));
      } catch {
        throw new EnvironmentError(`The working directory must be inside the project: ${cwd}`, 'EOUTSIDE');
      }
    }
    return this.options.sandbox.wrapShell(command, {
      projectDir: this.cwd,
      cwd: workdir,
      network: this.options.network(),
      env,
      maxFileBytes: Math.max(1024 * 1024, quota.remainingBytes),
    });
  }

  async exec(command: string, options: ExecOptions = {}): Promise<ExecResult> {
    let wrapped: string;
    try {
      wrapped = await this.wrap(command, options.cwd, options.env);
    } catch (error) {
      return { exitCode: 126, stdout: '', stderr: error instanceof Error ? error.message : String(error), timedOut: false, aborted: false };
    }
    const cap = this.options.limits().exec_timeout_s * 1000;
    const timeoutMs = options.timeoutMs && options.timeoutMs > 0 ? Math.min(options.timeoutMs, cap) : cap;
    this.running += 1;
    this.options.touched?.();
    try {
      return await this.local.exec(wrapped, { timeoutMs, signal: options.signal, onOutput: options.onOutput, maxOutputChars: clampOutputChars(options.maxOutputChars, MAX_OUTPUT_CHARS) });
    } finally {
      this.running -= 1;
      this.options.touched?.();
    }
  }

  async spawnBackground(command: string, options: BackgroundOptions = {}): Promise<BackgroundHandle> {
    const limits = this.options.limits();
    const running = (await this.local.listBackground()).filter((proc) => proc.status === 'running').length;
    if (running >= limits.background_max) {
      throw new EnvironmentError(`At most ${limits.background_max} background processes may run at once in a project sandbox; stop one first`, 'ELIMIT');
    }
    const wrapped = await this.wrap(command, options.cwd, options.env);
    const handle = await this.local.spawnBackground(wrapped);
    this.options.touched?.();
    const timer = setTimeout(() => void this.local.killBackground(handle.id), limits.background_timeout_s * 1000);
    timer.unref();
    this.backgroundTimers.set(handle.id, timer);
    return handle;
  }

  async readBackground(id: string, options: { fromOffset?: number } = {}): Promise<BackgroundOutput> {
    const output = await this.local.readBackground(id, options);
    // Report what the agent asked for, not the launcher line.
    return { ...output, command: unwrapForDisplay(output.command) };
  }

  killBackground(id: string): Promise<boolean> {
    const timer = this.backgroundTimers.get(id);
    if (timer) clearTimeout(timer);
    this.backgroundTimers.delete(id);
    return this.local.killBackground(id);
  }

  async listBackground(): Promise<BackgroundInfo[]> {
    return (await this.local.listBackground()).map((proc) => ({ ...proc, command: unwrapForDisplay(proc.command) }));
  }

  private checkWrite(bytes: number): void {
    const quota = this.options.quota();
    const max = this.options.maxFileBytes();
    if (bytes > max) throw new EnvironmentError(`File is too large (${bytes} bytes; the limit is ${max})`, 'EFBIG');
    if (quota.overQuota || bytes > quota.remainingBytes) throw new EnvironmentError('The project is at its disk quota; remove files first', 'EDQUOT');
    if (quota.remainingFiles <= 0) throw new EnvironmentError('The project is at its file-count quota; remove files first', 'EDQUOT');
  }

  async readFile(path: string): Promise<Uint8Array> {
    return this.options.fs.readFile(this.resolve(path), this.options.maxFileBytes());
  }

  async writeFile(path: string, data: string | Uint8Array): Promise<void> {
    this.checkWrite(typeof data === 'string' ? Buffer.byteLength(data) : data.length);
    await this.options.fs.writeFile(this.resolve(path), data);
    this.options.touched?.();
  }

  stat(path: string): Promise<FileStat | null> {
    return this.options.fs.stat(this.resolve(path));
  }

  readdir(path: string): Promise<DirEntry[]> {
    return this.options.fs.readdir(this.resolve(path));
  }

  async mkdir(path: string): Promise<void> {
    if (this.options.quota().remainingFiles <= 0) throw new EnvironmentError('The project is at its file-count quota; remove files first', 'EDQUOT');
    await this.options.fs.mkdir(this.resolve(path));
  }

  async remove(path: string, options: { recursive?: boolean } = {}): Promise<void> {
    await this.options.fs.remove(this.resolve(path), options);
    this.options.touched?.();
  }

  realpath(path: string): Promise<string> {
    return this.options.fs.realpath(this.resolve(path));
  }

  private get walkFs(): { path: PlatformPath; readdir: (p: string) => Promise<DirEntry[]>; readFile: (p: string) => Promise<Uint8Array> } {
    return { path: this.path, readdir: (p) => this.readdir(p), readFile: (p) => this.options.fs.readFile(p, 5_000_000) };
  }

  async glob(pattern: string, options: GlobOptions = {}): Promise<GlobResult> {
    let base = options.cwd ? this.resolve(options.cwd) : this.cwd;
    let relative = pattern;
    if (nodePath.isAbsolute(pattern)) {
      const parts = pattern.split('/');
      const magic = parts.findIndex((part) => /[*?[\]{}!]/.test(part));
      base = (magic === -1 ? parts.slice(0, -1) : parts.slice(0, magic)).join('/') || '/';
      relative = (magic === -1 ? parts.slice(-1) : parts.slice(magic)).join('/');
    } else if (pattern.split('/').includes('..')) {
      throw new EnvironmentError('Glob patterns may not contain ".."', 'EOUTSIDE');
    }
    return jsGlob(this.walkFs, await this.options.fs.locate(base), relative, options);
  }

  /**
   * Grep in the project. Files are found and read here (through the confined SafeFs); the pattern runs in the regex
   * worker pool with one time budget for all its matching, so a pattern that backtracks for hours (`^(a+)+$`) costs the
   * caller an error instead of freezing the server (SEC-02).
   */
  async grep(options: GrepOptions): Promise<GrepResult> {
    const target = await this.options.fs.locate(options.path ? this.resolve(options.path) : this.cwd);
    const stat = await this.options.fs.stat(target);
    if (!stat) throw new EnvironmentError(`Path does not exist: ${options.path ?? '.'}`, 'ENOENT');
    let spentMs = 0;
    const flags = options.ignoreCase ? 'i' : '';
    const matcher: GrepLineMatcher = async (text, _lines, max) => {
      const started = Date.now();
      try {
        return await regexPool.run({ op: 'grep', pattern: options.pattern, flags, text, max }, { timeoutMs: Math.max(1, GREP_DEADLINE_MS - spentMs) });
      } catch (error) {
        if (error instanceof RegexTimeoutError) throw new EnvironmentError(`The search took longer than ${GREP_DEADLINE_MS / 1000} s; simplify the pattern or narrow the path`, 'ETIMEDOUT');
        throw error;
      } finally {
        spentMs += Date.now() - started;
      }
    };
    const limited: GrepOptions = { ...options, limit: Math.min(Math.max(1, options.limit ?? 500), MAX_GREP_LIMIT), context: Math.min(Math.max(0, options.context ?? 0), 20) };
    return jsGrep(this.walkFs, target, stat.type === 'file', limited, matcher);
  }

  async dispose(): Promise<void> {
    if (!this.disposed) this.options.watch?.(this, false);
    this.disposed = true;
    for (const timer of this.backgroundTimers.values()) clearTimeout(timer);
    this.backgroundTimers.clear();
    await this.local.dispose();
  }
}

/** The user's command out of a launcher line made by `Sandbox.wrapShell` (the last quoted argument). */
function unwrapForDisplay(wrapped: string): string {
  const marker = ' moonpie-sandbox ';
  const at = wrapped.lastIndexOf(marker);
  if (at === -1) return wrapped;
  const quoted = wrapped.slice(at + marker.length);
  if (quoted.startsWith("'") && quoted.endsWith("'")) return quoted.slice(1, -1).replace(/'\\''/g, "'");
  return quoted;
}
