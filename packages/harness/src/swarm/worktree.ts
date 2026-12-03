import type {
  BackgroundHandle, BackgroundOptions, DirEntry, Environment, ExecOptions, ExecResult, FileStat, GlobOptions, GlobResult, GrepOptions, GrepResult, PlatformInfo,
} from '../env/types.js';

/** POSIX single-quote a shell argument. */
export function sq(value: string): string {
  return `'${value.replace(/'/g, `'\\''`)}'`;
}

/**
 * The same environment (same machine, same connection) with another working directory: what a worker in a git
 * worktree runs in, for local, SSH and server-project environments alike. Disposing it leaves the parent alone.
 */
export class CwdEnvironment implements Environment {
  readonly id: string;
  readonly kind: Environment['kind'];
  readonly path: Environment['path'];

  constructor(
    readonly parent: Environment,
    readonly cwd: string,
  ) {
    this.id = `${parent.id}#${cwd}`;
    this.kind = parent.kind;
    this.path = parent.path;
  }

  platform(): Promise<PlatformInfo> {
    return this.parent.platform();
  }
  resolve(path: string): string {
    if (path.startsWith('~')) return this.parent.resolve(path);
    return this.path.isAbsolute(path) ? this.path.normalize(path) : this.path.resolve(this.cwd, path);
  }
  exec(command: string, options: ExecOptions = {}): Promise<ExecResult> {
    return this.parent.exec(command, { ...options, cwd: options.cwd ? this.resolve(options.cwd) : this.cwd });
  }
  spawnBackground(command: string, options: BackgroundOptions = {}): Promise<BackgroundHandle> {
    return this.parent.spawnBackground(command, { ...options, cwd: options.cwd ? this.resolve(options.cwd) : this.cwd });
  }
  readBackground(id: string, options?: { fromOffset?: number }) {
    return this.parent.readBackground(id, options);
  }
  killBackground(id: string): Promise<boolean> {
    return this.parent.killBackground(id);
  }
  listBackground() {
    return this.parent.listBackground();
  }
  readFile(path: string): Promise<Uint8Array> {
    return this.parent.readFile(this.resolve(path));
  }
  writeFile(path: string, data: string | Uint8Array): Promise<void> {
    return this.parent.writeFile(this.resolve(path), data);
  }
  stat(path: string): Promise<FileStat | null> {
    return this.parent.stat(this.resolve(path));
  }
  readdir(path: string): Promise<DirEntry[]> {
    return this.parent.readdir(this.resolve(path));
  }
  mkdir(path: string, options?: { recursive?: boolean }): Promise<void> {
    return this.parent.mkdir(this.resolve(path), options);
  }
  remove(path: string, options?: { recursive?: boolean }): Promise<void> {
    return this.parent.remove(this.resolve(path), options);
  }
  realpath(path: string): Promise<string> {
    return this.parent.realpath(this.resolve(path));
  }
  glob(pattern: string, options: GlobOptions = {}): Promise<GlobResult> {
    return this.parent.glob(pattern, { ...options, cwd: options.cwd ? this.resolve(options.cwd) : this.cwd });
  }
  grep(options: GrepOptions): Promise<GrepResult> {
    return this.parent.grep({ ...options, path: options.path ? this.resolve(options.path) : this.cwd });
  }
  async dispose(): Promise<void> {
    // The parent owns the connection.
  }
}

export interface Worktree {
  workerId: string;
  path: string;
  branch: string;
  base: string;
}

export interface MergeResult {
  ok: boolean;
  files: string[];
  conflict?: string;
  /** The worker's change as a patch (kept when it could not be applied). */
  patchFile?: string;
  empty?: boolean;
}

/**
 * One git worktree per worker. Each starts from the state of the main working tree when the worker starts (`git stash
 * create` captures uncommitted tracked changes as a commit without touching the tree; untracked files are not
 * included), so a worker that depends on another starts from its merged result. It
 * works on its own branch, and its change comes back as a patch applied to the main tree. A patch that does not apply
 * cleanly is kept, and the conflict is left to the integrator.
 */
export class Worktrees {
  private readonly trees = new Map<string, Worktree>();

  private constructor(
    readonly env: Environment,
    /** Top of the main working tree. */
    readonly root: string,
    /** Directory for swarm state inside `.git` (never part of the tree). */
    readonly stateDir: string,
    readonly swarmId: string,
  ) {}

  /** Null when `cwd` is not inside a git working tree (or git is missing). */
  static async open(env: Environment, cwd: string, swarmId: string): Promise<Worktrees | null> {
    const top = await env.exec('git rev-parse --show-toplevel --absolute-git-dir', { cwd, timeoutMs: 20_000 }).catch(() => null);
    if (!top || top.exitCode !== 0) return null;
    const [root, gitDir] = top.stdout.trim().split('\n').map((line) => line.trim());
    if (!root || !gitDir) return null;
    return new Worktrees(env, root, env.path.join(gitDir, 'moonpie-swarm', swarmId), swarmId);
  }

  private async git(args: string, cwd = this.root, timeoutMs = 120_000): Promise<ExecResult> {
    return this.env.exec(`git ${args}`, { cwd, timeoutMs });
  }

  /** The main tree as it is now (merged results of earlier workers included), as a commit. */
  private async baseCommit(): Promise<string> {
    const stash = await this.git('stash create');
    const head = await this.git('rev-parse HEAD');
    const sha = stash.stdout.trim() || head.stdout.trim();
    if (!sha) throw new Error(`git: no commit to start worktrees from (${head.stderr.trim() || 'empty repository?'})`);
    return sha;
  }

  async create(workerId: string): Promise<Worktree> {
    const existing = this.trees.get(workerId);
    if (existing) return existing;
    const base = await this.baseCommit();
    const safe = workerId.replace(/[^A-Za-z0-9_-]/g, '-');
    const path = this.env.path.join(this.stateDir, 'trees', safe);
    const branch = `moonpie/swarm-${this.swarmId}-${safe}`;
    await this.env.mkdir(this.env.path.dirname(path), { recursive: true });
    const res = await this.git(`worktree add -f -b ${sq(branch)} ${sq(path)} ${sq(base)}`);
    if (res.exitCode !== 0) throw new Error(`git worktree add failed: ${res.stderr.trim() || res.stdout.trim()}`);
    const tree = { workerId, path, branch, base };
    this.trees.set(workerId, tree);
    return tree;
  }

  get(workerId: string): Worktree | undefined {
    return this.trees.get(workerId);
  }

  /** Apply a worker's change to the main working tree. */
  async merge(workerId: string): Promise<MergeResult> {
    const tree = this.trees.get(workerId);
    if (!tree) return { ok: true, files: [], empty: true };
    await this.git('add -A', tree.path);
    const names = await this.git(`diff --cached --name-only ${sq(tree.base)}`, tree.path);
    const files = names.stdout.split('\n').map((line) => line.trim()).filter(Boolean);
    if (files.length === 0) return { ok: true, files: [], empty: true };
    const diff = await this.env.exec(`git diff --cached --binary ${sq(tree.base)}`, { cwd: tree.path, timeoutMs: 120_000, maxOutputChars: 50_000_000 });
    const patchFile = this.env.path.join(this.stateDir, `${tree.workerId.replace(/[^A-Za-z0-9_-]/g, '-')}.patch`);
    await this.env.writeFile(patchFile, diff.stdout.endsWith('\n') ? diff.stdout : `${diff.stdout}\n`);
    const check = await this.git(`apply --check --whitespace=nowarn ${sq(patchFile)}`);
    if (check.exitCode !== 0) return { ok: false, files, conflict: (check.stderr || check.stdout).trim().slice(0, 2000), patchFile };
    const apply = await this.git(`apply --whitespace=nowarn ${sq(patchFile)}`);
    if (apply.exitCode !== 0) return { ok: false, files, conflict: (apply.stderr || apply.stdout).trim().slice(0, 2000), patchFile };
    // The worktree's base moves past what was merged, so a later run of the same worker brings back only new changes.
    const commit = await this.git(`-c user.name=moonpie-swarm -c user.email=swarm@moonpie.invalid commit -q --no-verify -m ${sq(`swarm ${this.swarmId}: ${tree.workerId}`)}`, tree.path);
    if (commit.exitCode === 0) {
      const head = await this.git('rev-parse HEAD', tree.path);
      if (head.stdout.trim()) tree.base = head.stdout.trim();
    }
    return { ok: true, files, patchFile };
  }

  /** Remove every worktree and branch of this swarm (patches stay in `.git/moonpie-swarm/<id>/`). */
  async cleanup(): Promise<void> {
    for (const tree of this.trees.values()) {
      await this.git(`worktree remove --force ${sq(tree.path)}`).catch(() => undefined);
      await this.git(`branch -D ${sq(tree.branch)}`).catch(() => undefined);
    }
    await this.git('worktree prune').catch(() => undefined);
    this.trees.clear();
  }
}
