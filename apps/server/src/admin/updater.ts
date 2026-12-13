/**
 * Built-in updates from GitHub (or a fork): `settings.updates`, Settings → About, docs/OPERATIONS.md "Upgrades".
 *
 * Off by default: then the server never calls out. On, it fetches the followed branch into a private ref
 * (`refs/moonpie-update/latest`) on a timer or when asked, and reports how far behind the checkout it runs from is.
 * An update is the owner's call (signed-in session, password): a stored backup first, then a fast-forward merge
 * (never a reset onto other history), `npm install`, `npm run build`, and a restart through the same path as
 * "Restart server" when the server can restart itself. A failed install or build puts the code back where it was
 * (`git reset --keep`) and builds it again, so the next start runs the old version.
 */
import { spawn } from 'node:child_process';
import { createWriteStream, mkdirSync, readFileSync, type WriteStream } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { DEFAULT_UPDATE_REPO, RESTART_EXIT_CODE, type UpdateCheck, type UpdateCommit, type UpdateRun } from '@moonpie/shared';
import type { AppContext } from '../context.js';
import { ApiError } from '../http/errors.js';
import { minimalEnv } from '../supervisor/child.js';
import { errorMessage, writeFileAtomic } from '../util/misc.js';

export interface RunResult {
  ok: boolean;
  code: number | null;
  stdout: string;
  stderr: string;
}

/** Runs one program without a shell. `onLine` gets each output line as it comes (for the update log). */
export type CommandRunner = (command: string, args: string[], options: { cwd: string; timeoutMs: number; onLine?: (line: string) => void }) => Promise<RunResult>;

/** The private ref a check fetches into: it keeps the fetched commits reachable until the next check. */
export const UPDATE_REF = 'refs/moonpie-update/latest';
const LOG_LINES = 200;
const TICK_MS = 15 * 60_000;

/** `PATH` with this Node's own folder first, so `npm` and the build use the Node the server runs on. */
function commandEnv(): Record<string, string> {
  const extra: Record<string, string> = { GIT_TERMINAL_PROMPT: '0', LC_ALL: 'C', npm_config_update_notifier: 'false', npm_config_fund: 'false', npm_config_audit: 'false' };
  // ssh:// and git@ addresses use the server user's own key; an agent socket goes along when there is one.
  if (process.env.SSH_AUTH_SOCK) extra.SSH_AUTH_SOCK = process.env.SSH_AUTH_SOCK;
  const env = minimalEnv(extra);
  env.PATH = [dirname(process.execPath), env.PATH ?? '/usr/local/bin:/usr/bin:/bin'].join(':');
  return env;
}

export const realRunner: CommandRunner = (command, args, { cwd, timeoutMs, onLine }) =>
  new Promise((resolve) => {
    const child = spawn(command, args, { cwd, env: commandEnv(), stdio: ['ignore', 'pipe', 'pipe'] });
    let stdout = '';
    let stderr = '';
    const feed = (chunk: Buffer, into: 'out' | 'err'): void => {
      const text = chunk.toString('utf8');
      if (into === 'out') stdout = (stdout + text).slice(-1_000_000);
      else stderr = (stderr + text).slice(-1_000_000);
      if (onLine) for (const line of text.split(/\r?\n/)) if (line.trim()) onLine(line);
    };
    child.stdout.on('data', (chunk: Buffer) => feed(chunk, 'out'));
    child.stderr.on('data', (chunk: Buffer) => feed(chunk, 'err'));
    const timer = setTimeout(() => {
      stderr += `\n(stopped after ${Math.round(timeoutMs / 1000)} s)`;
      child.kill('SIGTERM');
    }, timeoutMs);
    child.on('error', (error) => {
      clearTimeout(timer);
      resolve({ ok: false, code: null, stdout, stderr: `${stderr}\n${error.message}` });
    });
    child.on('close', (code) => {
      clearTimeout(timer);
      resolve({ ok: code === 0, code, stdout, stderr });
    });
  });

/** The folder of the git checkout this module runs from, or null (an install without git). */
export function moduleCheckoutDir(): string {
  // dist/admin/updater.js and src/admin/updater.ts are both four levels below the repository root.
  return join(dirname(fileURLToPath(import.meta.url)), '..', '..', '..', '..');
}

/** Last lines of a failed command, for a one-line error. */
const tail = (result: RunResult): string => (result.stderr || result.stdout).trim().split('\n').slice(-3).join(' | ') || `exit code ${result.code}`;

/** An address without anything that looks like credentials (the setting refuses them; old configs might not). */
export const safeUrl = (url: string): string => url.replace(/\/\/[^/@]*@/, '//');

interface CheckState {
  checked_at: number | null;
  latest: string | null;
  latest_commit: string | null;
  behind: number | null;
  ahead: number | null;
  commits: UpdateCommit[];
  error: string | null;
  /** The source the numbers above belong to; a changed setting makes them stale. */
  source: string | null;
}

export interface UpdaterOptions {
  run?: CommandRunner;
  /** The checkout to update; the one this module was loaded from by default. */
  dir?: string;
  now?: () => number;
  /** Writes the stored backup made before an update; returns its file name. */
  backup?: () => Promise<string>;
  /** Whether the server can restart itself now (`restartPreview(...).allowed`). */
  canRestart?: () => Promise<boolean>;
}

export class Updater {
  private readonly run: CommandRunner;
  private readonly dir: string;
  private readonly now: () => number;
  private check_: CheckState = { checked_at: null, latest: null, latest_commit: null, behind: null, ahead: null, commits: [], error: null, source: null };
  private checking: Promise<void> | null = null;
  private current: UpdateRun | null = null;
  private timer: NodeJS.Timeout | null = null;
  private log: WriteStream | null = null;

  constructor(
    private readonly ctx: Pick<AppContext, 'config' | 'paths' | 'version' | 'log' | 'requestRestart'>,
    private readonly options: UpdaterOptions = {},
  ) {
    this.run = options.run ?? realRunner;
    this.dir = options.dir ?? moduleCheckoutDir();
    this.now = options.now ?? (() => Date.now() / 1000);
    this.current = this.readLast();
  }

  private get settings() {
    return this.ctx.config.settings.updates;
  }

  private sourceKey(): string {
    return `${this.settings.repo_url} ${this.settings.branch}`;
  }

  private statePath(): string {
    return join(this.ctx.paths.state, 'update-last.json');
  }

  /** The last run, kept across the restart that finishes it. A run still marked running was cut short. */
  private readLast(): UpdateRun | null {
    try {
      const run = JSON.parse(readFileSync(this.statePath(), 'utf8')) as UpdateRun;
      if (run.state === 'running') return { ...run, state: 'failed', error: 'the server stopped while the update was running', finished_at: run.finished_at ?? null };
      return run;
    } catch {
      return null;
    }
  }

  private saveRun(): void {
    if (!this.current) return;
    try {
      mkdirSync(this.ctx.paths.state, { recursive: true, mode: 0o700 });
      writeFileAtomic(this.statePath(), JSON.stringify(this.current, null, 2), 0o600);
    } catch (error) {
      this.ctx.log.warn({ error: errorMessage(error) }, 'could not save the update state');
    }
  }

  private git(args: string[], timeoutMs = 60_000): Promise<RunResult> {
    return this.run('git', ['-C', this.dir, ...args], { cwd: this.dir, timeoutMs });
  }

  /** The checkout the server runs from, or null when it is not a git checkout. */
  async checkout(): Promise<NonNullable<UpdateCheck['checkout']> | null> {
    const head = await this.git(['rev-parse', 'HEAD'], 10_000);
    if (!head.ok) return null;
    const branch = await this.git(['rev-parse', '--abbrev-ref', 'HEAD'], 10_000);
    const dirty = await this.git(['status', '--porcelain', '--untracked-files=no'], 30_000);
    const name = branch.stdout.trim();
    // Porcelain lines are "XY path" (or "XY old -> new" for a rename): keep the path so the card can say which file.
    const files = dirty.stdout.split('\n').filter((line) => line.trim()).map((line) => line.slice(3).split(' -> ').pop()!.trim());
    return { dir: this.dir, commit: head.stdout.trim(), branch: name && name !== 'HEAD' ? name : null, dirty: files.length, dirty_files: files.slice(0, 10) };
  }

  /** What the last check found (never calls out). */
  async status(): Promise<UpdateCheck> {
    const settings = this.settings;
    if (!settings.enabled) return { current: this.ctx.version, latest: null, checked: false, enabled: false, run: this.current };
    const checkout = await this.checkout();
    const fresh = this.check_.source === this.sourceKey();
    const c = fresh ? this.check_ : { checked_at: null, latest: null, latest_commit: null, behind: null, ahead: null, commits: [], error: null, source: null };
    const canRestart = (await this.options.canRestart?.()) ?? false;
    const blocked = this.blockedReason(checkout, c);
    return {
      current: this.ctx.version,
      latest: c.latest,
      checked: c.checked_at !== null && c.error === null,
      enabled: true,
      source: { repo_url: safeUrl(settings.repo_url), branch: settings.branch, official: settings.repo_url === DEFAULT_UPDATE_REPO },
      checkout,
      latest_commit: c.latest_commit,
      behind: c.behind,
      ahead: c.ahead,
      commits: c.commits,
      checked_at: c.checked_at,
      error: c.error,
      can_update: blocked === null,
      blocked,
      can_restart: canRestart,
      run: this.current,
    };
  }

  private blockedReason(checkout: UpdateCheck['checkout'] | null, c: CheckState | Omit<CheckState, 'source'>): string | null {
    if (!this.settings.enabled) return 'Updates from GitHub are off (settings.updates.enabled).';
    if (this.current?.state === 'running') return 'An update is running.';
    if (!checkout) return `The server does not run from a git checkout (${this.dir}); update it the way it was installed.`;
    if (c.checked_at === null) return 'Not checked yet: press "Check now".';
    if (c.error) return `The last check failed: ${c.error}`;
    if ((c.ahead ?? 0) > 0) return `This checkout has ${c.ahead} commit(s) that ${this.settings.branch} does not have, so it cannot move forward to it. Update it by hand, or follow the branch it came from.`;
    if ((c.behind ?? 0) === 0) return 'Already up to date.';
    if (checkout.dirty > 0) {
      const names = checkout.dirty_files?.length ? `: ${checkout.dirty_files.join(', ')}${checkout.dirty > checkout.dirty_files.length ? ', …' : ''}` : '';
      return `The checkout has local changes in ${checkout.dirty} file(s)${names}. Commit them, or run "git stash" (or "git checkout -- <file>") in ${checkout.dir} on the machine, then press "Check now".`;
    }
    return null;
  }

  /** Ask the followed repository for its newest commits. One at a time; a second call waits for the first. */
  check(): Promise<void> {
    if (!this.settings.enabled) throw new ApiError(409, 'conflict', 'updates from GitHub are off: turn on settings.updates.enabled first');
    this.checking ??= this.checkNow().finally(() => {
      this.checking = null;
    });
    return this.checking;
  }

  private async checkNow(): Promise<void> {
    const { repo_url: url, branch } = this.settings;
    const source = this.sourceKey();
    const state: CheckState = { checked_at: this.now(), latest: null, latest_commit: null, behind: null, ahead: null, commits: [], error: null, source };
    try {
      const fetched = await this.git(['fetch', '--no-tags', '--quiet', '--', url, `+refs/heads/${branch}:${UPDATE_REF}`], 300_000);
      if (!fetched.ok) throw new Error(`git fetch failed: ${tail(fetched)}`);
      const latest = await this.git(['rev-parse', UPDATE_REF], 10_000);
      if (!latest.ok) throw new Error(`the fetched branch could not be read: ${tail(latest)}`);
      state.latest_commit = latest.stdout.trim();
      const counts = await this.git(['rev-list', '--left-right', '--count', `HEAD...${UPDATE_REF}`], 30_000);
      if (!counts.ok) throw new Error(`could not compare with the checkout: ${tail(counts)}`);
      const [ahead, behind] = counts.stdout.trim().split(/\s+/).map(Number);
      state.ahead = ahead ?? 0;
      state.behind = behind ?? 0;
      const log = await this.git(['log', '-n', '30', '--format=%H%x1f%s%x1f%an%x1f%ct', `HEAD..${UPDATE_REF}`], 30_000);
      state.commits = log.ok
        ? log.stdout.split('\n').filter(Boolean).map((line) => {
          const [hash = '', subject = '', author = '', date = '0'] = line.split('\x1f');
          return { hash, subject, author, date: Number(date) };
        })
        : [];
      const pkg = await this.git(['show', `${UPDATE_REF}:apps/server/package.json`], 10_000);
      try {
        state.latest = pkg.ok ? ((JSON.parse(pkg.stdout) as { version?: string }).version ?? null) : null;
      } catch {
        state.latest = null;
      }
    } catch (error) {
      state.error = safeUrl(errorMessage(error)).slice(0, 500);
    }
    this.check_ = state;
    this.ctx.log.info({ behind: state.behind, ahead: state.ahead, error: state.error }, 'checked for updates');
  }

  /** The background check: every `check_every_hours` while updates are on. */
  start(): void {
    if (this.timer) return;
    this.timer = setInterval(() => void this.tick(), TICK_MS);
    this.timer.unref?.();
    // A first look shortly after start, not during it.
    setTimeout(() => void this.tick(), 60_000).unref?.();
  }

  stop(): void {
    if (this.timer) clearInterval(this.timer);
    this.timer = null;
  }

  async tick(): Promise<void> {
    const { enabled, check_every_hours: hours } = this.settings;
    if (!enabled || hours <= 0 || this.current?.state === 'running') return;
    const last = this.check_.source === this.sourceKey() ? this.check_.checked_at : null;
    if (last !== null && this.now() - last < hours * 3600) return;
    try {
      await this.check();
    } catch (error) {
      this.ctx.log.warn({ error: errorMessage(error) }, 'update check failed');
    }
  }

  private line(text: string): void {
    if (!this.current) return;
    this.current.log.push(text);
    if (this.current.log.length > LOG_LINES) this.current.log.splice(0, this.current.log.length - LOG_LINES);
    this.log?.write(`${new Date().toISOString()} ${text}\n`);
  }

  private step(name: string, text: string): void {
    if (!this.current) return;
    this.current.step = name;
    this.line(`== ${text}`);
    this.saveRun();
  }

  /**
   * Start an update; answers at once with the run, which goes on in the background. Checks again first, so it
   * never applies something older than what the owner saw.
   */
  async begin(options: { restart: boolean }): Promise<UpdateRun> {
    if (this.current?.state === 'running') throw new ApiError(409, 'conflict', 'an update is running already');
    await this.check();
    const status = await this.status();
    if (!status.can_update || !status.checkout || !status.latest_commit) throw new ApiError(409, 'conflict', status.blocked ?? 'nothing to update');
    const stamp = new Date(this.now() * 1000).toISOString().slice(0, 19).replace(/[:T]/g, '-');
    this.current = { state: 'running', step: 'preflight', started_at: this.now(), finished_at: null, from: status.checkout.commit, to: null, backup: null, restart: 'none', error: null, log: [] };
    try {
      mkdirSync(this.ctx.paths.logs, { recursive: true, mode: 0o700 });
      this.log = createWriteStream(join(this.ctx.paths.logs, `update-${stamp}.log`), { flags: 'a', mode: 0o600 });
      this.log.on('error', () => undefined);
    } catch {
      this.log = null;
    }
    this.line(`Updating ${status.checkout.dir} from ${status.checkout.commit.slice(0, 12)} to ${status.latest_commit.slice(0, 12)} (${status.behind} commit(s)) from ${status.source?.repo_url} ${status.source?.branch}`);
    this.saveRun();
    const run = this.current;
    void this.execute(status.latest_commit, options).catch((error: unknown) => this.fail(errorMessage(error)));
    return run;
  }

  private fail(error: string): void {
    if (!this.current) return;
    this.current.state = 'failed';
    this.current.error = error;
    this.current.finished_at = this.now();
    this.line(`!! ${error}`);
    this.saveRun();
    this.log?.end();
    this.log = null;
    this.ctx.log.error({ error }, 'update failed');
  }

  private async exec(command: string, args: string[], timeoutMs: number): Promise<RunResult> {
    this.line(`$ ${command} ${args.join(' ')}`);
    return this.run(command, args, { cwd: this.dir, timeoutMs, onLine: (line) => this.line(line) });
  }

  private async execute(target: string, options: { restart: boolean }): Promise<void> {
    const run = this.current!;
    // 1. A stored backup (database and config). Nothing has changed yet if it fails.
    this.step('backup', 'Backup');
    if (this.options.backup) {
      try {
        run.backup = await this.options.backup();
        this.line(`backup written: ${run.backup}`);
      } catch (error) {
        return this.fail(`the backup failed, so nothing was changed: ${errorMessage(error)}`);
      }
    } else this.line('no backup service: skipped');

    // 2. Fast-forward only: never moves the checkout onto history it does not already contain.
    this.step('pull', 'Pull the new code');
    const merged = await this.exec('git', ['-C', this.dir, 'merge', '--ff-only', target], 300_000);
    if (!merged.ok) return this.fail(`git could not move forward, so nothing was changed: ${tail(merged)}`);
    run.to = target;

    // 3. Dependencies and the build. A failure puts the old code back and builds it again.
    this.step('install', 'Install dependencies (npm install)');
    const installed = await this.exec('npm', ['install', '--no-audit', '--no-fund'], 1_800_000);
    if (!installed.ok) return this.rollback(`npm install failed: ${tail(installed)}`);
    this.step('build', 'Build (npm run build)');
    const built = await this.exec('npm', ['run', 'build'], 1_800_000);
    if (!built.ok) return this.rollback(`the build failed: ${tail(built)}`);
    this.check_ = { ...this.check_, behind: 0, ahead: 0, commits: [] };

    // 4. Restart on the new code (the database migrates at start), when the server can restart itself.
    this.step('restart', 'Restart');
    const canRestart = options.restart && !!this.ctx.requestRestart && ((await this.options.canRestart?.()) ?? false);
    run.restart = canRestart ? 'scheduled' : 'manual';
    run.state = 'done';
    run.step = 'finished';
    run.finished_at = this.now();
    this.line(canRestart ? 'Built. Restarting on the new code now.' : 'Built. The new code runs after the next restart of the server (Settings → Services → Restart, or on the machine).');
    this.saveRun();
    this.log?.end();
    this.log = null;
    this.ctx.log.info({ from: run.from, to: run.to, restart: run.restart }, 'update installed');
    if (canRestart) {
      const restart = this.ctx.requestRestart!;
      setTimeout(() => restart(RESTART_EXIT_CODE), 1500).unref?.();
    }
  }

  private async rollback(error: string): Promise<void> {
    const run = this.current!;
    this.step('rollback', `Put the old code back (${run.from.slice(0, 12)})`);
    const reset = await this.exec('git', ['-C', this.dir, 'reset', '--keep', run.from], 120_000);
    if (!reset.ok) return this.fail(`${error}. Going back to ${run.from.slice(0, 12)} failed too (${tail(reset)}): fix it on the machine before the next restart.`);
    run.to = null;
    const installed = await this.exec('npm', ['install', '--no-audit', '--no-fund'], 1_800_000);
    const built = installed.ok ? await this.exec('npm', ['run', 'build'], 1_800_000) : installed;
    this.fail(built.ok ? `${error}. The old code is back and built; the server keeps running it.` : `${error}. The old code is back but did not build again (${tail(built)}): run npm install and npm run build on the machine before the next restart.`);
  }
}
