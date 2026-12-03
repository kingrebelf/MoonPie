import type { PlatformPath } from 'node:path';

export type EnvironmentKind = 'local' | 'ssh' | 'remote';
export type OsName = 'linux' | 'darwin' | 'windows' | 'unknown';

export interface PlatformInfo {
  os: OsName;
  /** Shell used by `exec`, e.g. `bash`, `sh`, `powershell`. */
  shell: string;
  home: string;
  arch?: string;
  hostname?: string;
  user?: string;
}

export interface OutputChunk {
  stream: 'stdout' | 'stderr';
  data: string;
}

export interface ExecOptions {
  /** Working directory; relative paths resolve against the environment cwd. */
  cwd?: string;
  env?: Record<string, string>;
  /** Kill the command after this long. No timeout when omitted or 0. */
  timeoutMs?: number;
  signal?: AbortSignal;
  onOutput?: (chunk: OutputChunk) => void;
  /** Max characters kept per stream (head and tail are kept). Default 1,000,000. */
  maxOutputChars?: number;
}

export interface ExecResult {
  /** Null when the process was killed by a signal. */
  exitCode: number | null;
  stdout: string;
  stderr: string;
  timedOut: boolean;
  /** True when the command was stopped because the AbortSignal fired. */
  aborted: boolean;
}

export interface BackgroundOptions {
  cwd?: string;
  env?: Record<string, string>;
}

export interface BackgroundHandle {
  id: string;
  pid?: number;
}

export type BackgroundStatus = 'running' | 'exited' | 'killed';

export interface BackgroundOutput {
  id: string;
  command: string;
  status: BackgroundStatus;
  exitCode: number | null;
  /** Output (stdout and stderr interleaved) from `fromOffset` on. */
  output: string;
  /** Offset to pass as `fromOffset` next time to get only new output. */
  nextOffset: number;
  /** True if output before `fromOffset` had already been discarded. */
  droppedBefore: boolean;
}

export interface BackgroundInfo {
  id: string;
  command: string;
  status: BackgroundStatus;
  exitCode: number | null;
  startedAt: number;
}

export type FileType = 'file' | 'dir' | 'other';

export interface FileStat {
  /** Type of the target (symlinks are followed). */
  type: FileType;
  size: number;
  mtimeMs: number;
  /** True when the path itself is a symbolic link. */
  isSymlink: boolean;
  mode?: number;
}

export interface DirEntry {
  name: string;
  type: FileType;
  isSymlink: boolean;
  size?: number;
  mtimeMs?: number;
}

export interface GlobOptions {
  /** Directory to search in. Default: environment cwd. */
  cwd?: string;
  /** Max results. Default 1000. */
  limit?: number;
  signal?: AbortSignal;
}

export interface GlobResult {
  /** Absolute paths, most recently modified first when mtimes are available. */
  paths: string[];
  truncated: boolean;
}

export interface GrepOptions {
  /** Regular expression (Rust/JS common subset). */
  pattern: string;
  /** File or directory to search. Default: environment cwd. */
  path?: string;
  /** Only search files matching this glob, e.g. `*.ts` or `src/**\/*.js`. */
  glob?: string;
  ignoreCase?: boolean;
  /** Lines of context before and after each match. */
  context?: number;
  /** Max matching lines. Default 500. */
  limit?: number;
  signal?: AbortSignal;
}

export interface GrepMatch {
  /** Absolute path. */
  file: string;
  line: number;
  text: string;
  /** True for context lines around a match. */
  isContext?: boolean;
}

export interface GrepResult {
  matches: GrepMatch[];
  truncated: boolean;
  /** Which engine produced the result. */
  engine: 'ripgrep' | 'grep' | 'js';
}

/**
 * Where tools run. Implementations: LocalEnvironment (this machine),
 * SshEnvironment (remote over SSH), RemoteEnvironment (Moon-Pie workspace API).
 */
export interface Environment {
  readonly id: string;
  readonly kind: EnvironmentKind;
  /** Absolute working directory used to resolve relative paths. */
  readonly cwd: string;
  /** Path helpers matching the environment's OS (posix or win32). */
  readonly path: PlatformPath;

  platform(): Promise<PlatformInfo>;
  /** Resolve a possibly-relative path against cwd (expands a leading `~`). */
  resolve(path: string): string;

  exec(command: string, options?: ExecOptions): Promise<ExecResult>;
  spawnBackground(command: string, options?: BackgroundOptions): Promise<BackgroundHandle>;
  readBackground(id: string, options?: { fromOffset?: number }): Promise<BackgroundOutput>;
  killBackground(id: string): Promise<boolean>;
  listBackground(): Promise<BackgroundInfo[]>;

  readFile(path: string): Promise<Uint8Array>;
  writeFile(path: string, data: string | Uint8Array): Promise<void>;
  /** Null when the path does not exist. */
  stat(path: string): Promise<FileStat | null>;
  readdir(path: string): Promise<DirEntry[]>;
  mkdir(path: string, options?: { recursive?: boolean }): Promise<void>;
  remove(path: string, options?: { recursive?: boolean }): Promise<void>;
  /**
   * Canonical path with symlinks resolved. For a path that does not exist yet,
   * resolves the deepest existing ancestor and appends the rest.
   */
  realpath(path: string): Promise<string>;
  glob(pattern: string, options?: GlobOptions): Promise<GlobResult>;
  grep(options: GrepOptions): Promise<GrepResult>;

  /** Release connections and kill background processes. */
  dispose(): Promise<void>;
}

export class EnvironmentError extends Error {
  readonly code: string;
  constructor(message: string, code = 'ENV_ERROR') {
    super(message);
    this.name = 'EnvironmentError';
    this.code = code;
  }
}
