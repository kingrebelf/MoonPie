import { spawn, type ChildProcess } from 'node:child_process';
import { EventEmitter } from 'node:events';
import { existsSync, readFileSync, unlinkSync } from 'node:fs';
import { request } from 'node:http';
import { basename } from 'node:path';
import type { ServiceStatus } from '@moonpie/shared';
import { RotatingLog } from '../util/logfile.js';
import { processStartTime } from '../util/proc.js';
import { errorMessage, nowS, sleep, writeFileAtomic } from '../util/misc.js';

export interface HealthCheck {
  /** Loopback URL polled with GET; 2xx is healthy. */
  url: string;
  /** Poll interval once running. */
  intervalMs?: number;
  /** Per-probe timeout (default 2000 ms). */
  timeoutMs?: number;
  /**
   * Consecutive failed probes while running before the state turns `unhealthy` (default 3). One failed probe is
   * noise (a dropped loopback connection, a worker busy for a moment) and must not flip the state.
   */
  unhealthyAfter?: number;
  /** Longest wait for the first healthy answer after spawn. */
  startTimeoutMs?: number;
  /** Consecutive failures while running before the child is restarted. */
  failuresBeforeRestart?: number;
  /**
   * Proof that what answered the first healthy probe is this child, not another process that took the port between
   * the free-port check and the child's bind (another local user): a challenge only the child can answer, sent
   * without any credential the child was given. False (or a throw) and the child is killed and ends `failed`.
   */
  verify?: () => Promise<boolean>;
}

export interface RestartPolicy {
  enabled: boolean;
  minDelayMs?: number;
  maxDelayMs?: number;
  /** Give up (state `failed`) after this many restarts in a row without a healthy run. */
  maxRestarts?: number;
  /** Do not retry a child that has never been healthy: a start that fails once (a bad model file) will fail again. */
  onlyAfterHealthy?: boolean;
}

export interface ChildSpec {
  /** Unique id; also the log file name (`logs/<id>.log`) and pid file name. */
  id: string;
  /** Free-form group shown in `/api/services` (`llm`, `tunnel`, `worker:image`, …). */
  kind: string;
  cmd: string;
  args: string[];
  /** Added to the minimal base environment. The parent's environment is not inherited. */
  env?: Record<string, string>;
  cwd?: string;
  health?: HealthCheck;
  restart?: RestartPolicy;
  /** Time between SIGTERM and SIGKILL of the process group. */
  stopTimeoutMs?: number;
  /** Strings replaced with `[redacted]` in the log file (tokens passed to the child). */
  redact?: string[];
}

export type ChildState = ServiceStatus['state'];

interface ChildEvents {
  state: [ChildState];
  /** First healthy check after a (re)start; argument is seconds since spawn. */
  healthy: [number];
  unhealthy: [string];
  exit: [{ code: number | null; signal: NodeJS.Signals | null }];
}

/** Variables passed through from the server's environment. Everything else must be named in the spec. */
const BASE_ENV = ['PATH', 'HOME', 'LANG', 'LC_ALL', 'TMPDIR', 'LD_LIBRARY_PATH', 'USER'] as const;

export function minimalEnv(extra: Record<string, string> = {}): Record<string, string> {
  const env: Record<string, string> = {};
  for (const name of BASE_ENV) {
    const value = process.env[name];
    if (value !== undefined) env[name] = value;
  }
  return { ...env, ...extra };
}

/**
 * One GET on a fresh connection. `agent: false` matters: Node's global agent keeps sockets alive (Node 19+), and a
 * probe every 5 s races the server's own idle close (uvicorn's keep-alive timeout is 5 s), so a reused socket is
 * often reset just as the next probe is written (ECONNRESET), a failure the child had nothing to do with.
 */
function probe(url: string, timeoutMs: number): Promise<boolean> {
  return new Promise((resolve) => {
    const req = request(url, { method: 'GET', timeout: timeoutMs, agent: false, headers: { connection: 'close' } }, (res) => {
      res.resume();
      resolve((res.statusCode ?? 500) >= 200 && (res.statusCode ?? 500) < 300);
    });
    req.on('timeout', () => req.destroy());
    req.on('error', () => resolve(false));
    req.end();
  });
}

/**
 * One supervised child process: started in its own process group with a minimal environment, logged to a rotated
 * file, health-checked, restarted with exponential backoff, and stopped gracefully (SIGTERM, then SIGKILL of the
 * whole group).
 */
export class SupervisedChild extends EventEmitter<ChildEvents> {
  private process: ChildProcess | null = null;
  private currentState: ChildState = 'stopped';
  private healthy = false;
  private startedAt: number | null = null;
  private restarts = 0;
  private consecutiveRestarts = 0;
  private lastExit: ServiceStatus['last_exit'] = null;
  private wantRunning = false;
  private healthTimer: NodeJS.Timeout | null = null;
  private restartTimer: NodeJS.Timeout | null = null;
  private generation = 0;
  private everHealthy = false;
  /** Set when the port's answer did not prove to be this child: the exit that follows ends in `failed`. */
  private impostor = false;
  private readonly log: RotatingLog;

  constructor(
    readonly spec: ChildSpec,
    private readonly logFile: string,
    private readonly pidFile: string,
  ) {
    super();
    this.log = new RotatingLog(logFile);
  }

  get id(): string {
    return this.spec.id;
  }

  get state(): ChildState {
    return this.currentState;
  }

  get pid(): number | null {
    return this.process?.pid ?? null;
  }

  status(): ServiceStatus {
    return {
      id: this.spec.id,
      kind: this.spec.kind,
      state: this.currentState,
      healthy: this.healthy,
      pid: this.pid,
      started_at: this.startedAt,
      restarts: this.restarts,
      last_exit: this.lastExit,
      log_file: this.logFile,
    };
  }

  private setState(state: ChildState): void {
    if (this.currentState === state) return;
    this.currentState = state;
    this.emit('state', state);
  }

  private note(line: string): void {
    this.log.write(`[moonpie ${new Date().toISOString()}] ${line}\n`);
  }

  private redact(chunk: Buffer): Buffer {
    const secrets = this.spec.redact?.filter((value) => value.length > 0) ?? [];
    if (secrets.length === 0) return chunk;
    let text = chunk.toString('utf8');
    for (const secret of secrets) text = text.split(secret).join('[redacted]');
    return Buffer.from(text);
  }

  /**
   * Start the child. Resolves at the first healthy check (or right after spawn when there is no health check) and
   * rejects when this start attempt fails. With restarts enabled the supervisor keeps trying in the background
   * either way; watch `state` for the outcome.
   */
  start(): Promise<void> {
    if (this.wantRunning && (this.currentState === 'running' || this.currentState === 'unhealthy')) return Promise.resolve();
    this.wantRunning = true;
    this.everHealthy = false;
    this.consecutiveRestarts = 0;
    if (this.restartTimer) clearTimeout(this.restartTimer);
    this.restartTimer = null;
    if (!this.process) this.spawnOnce();
    return this.waitForOutcome();
  }

  private waitForOutcome(): Promise<void> {
    if (this.currentState === 'running') return Promise.resolve();
    return new Promise((resolve, reject) => {
      const onState = (state: ChildState): void => {
        if (state === 'running') {
          this.off('state', onState);
          resolve();
        } else if (state === 'backoff' || state === 'failed' || state === 'stopped') {
          this.off('state', onState);
          reject(new Error(`${this.spec.id} did not start (${this.describeExit()}); see ${this.logFile}`));
        }
      };
      this.on('state', onState);
    });
  }

  private describeExit(): string {
    if (!this.lastExit) return 'no exit recorded';
    return this.lastExit.signal ? `killed by ${this.lastExit.signal}` : `exit code ${this.lastExit.code}`;
  }

  private killStale(): void {
    if (!existsSync(this.pidFile)) return;
    try {
      const { pid, cmd, start } = JSON.parse(readFileSync(this.pidFile, 'utf8')) as { pid: number; cmd: string; start?: string };
      // Only kill a leftover that is still the process we started; the pid may have been reused. The start time
      // (clock ticks since boot) tells; a basename match does not (for a worker it is any `python`). A pid file
      // written before start times were recorded falls back to the command name once.
      const same = typeof start === 'string'
        ? processStartTime(pid) === start
        : Boolean(readFileSync(`/proc/${pid}/cmdline`, 'utf8').split('\0')[0]?.endsWith(basename(cmd)));
      if (Number.isInteger(pid) && pid > 1 && same) {
        this.note(`killing leftover process group ${pid} from a previous run`);
        process.kill(-pid, 'SIGKILL');
      }
    } catch {
      // No such process, or an unreadable pid file: nothing to clean up.
    }
    try {
      unlinkSync(this.pidFile);
    } catch {
      // Already gone.
    }
  }

  private spawnOnce(): void {
    this.killStale();
    this.generation += 1;
    const generation = this.generation;
    this.healthy = false;
    this.setState('starting');
    this.note(`starting: ${this.spec.cmd} ${this.redact(Buffer.from(this.spec.args.join(' '))).toString()}`);
    const spawnedAt = Date.now();
    let child: ChildProcess;
    try {
      child = spawn(this.spec.cmd, this.spec.args, {
        cwd: this.spec.cwd,
        env: minimalEnv(this.spec.env),
        detached: true,
        stdio: ['ignore', 'pipe', 'pipe'],
      });
    } catch (error) {
      this.note(`spawn failed: ${errorMessage(error)}`);
      this.onExit(generation, null, null);
      return;
    }
    this.process = child;
    this.startedAt = nowS();
    child.stdout?.on('data', (chunk: Buffer) => this.log.write(this.redact(chunk)));
    child.stderr?.on('data', (chunk: Buffer) => this.log.write(this.redact(chunk)));
    child.on('error', (error) => {
      this.note(`process error: ${error.message}`);
      if (this.process === child && child.pid === undefined) this.onExit(generation, null, null);
    });
    child.on('exit', (code, signal) => this.onExit(generation, code, signal));
    if (child.pid !== undefined) writeFileAtomic(this.pidFile, JSON.stringify({ pid: child.pid, cmd: this.spec.cmd, start: processStartTime(child.pid) }), 0o600);

    const health = this.spec.health;
    if (!health) {
      this.markRunning(0);
      return;
    }
    void this.pollUntilHealthy(generation, health, spawnedAt);
  }

  private async pollUntilHealthy(generation: number, health: HealthCheck, spawnedAt: number): Promise<void> {
    const deadline = spawnedAt + (health.startTimeoutMs ?? 120_000);
    while (generation === this.generation && this.process) {
      if (await probe(health.url, health.timeoutMs ?? 2000)) {
        if (generation !== this.generation || !this.process) return;
        if (health.verify) {
          const proven = await health.verify().catch(() => false);
          if (generation !== this.generation) return;
          // The process must still be alive too: one that could not bind has exited while something else answered.
          const alive = this.process !== null && this.process.exitCode === null && this.process.signalCode === null;
          if (!proven || !alive) {
            this.note('the process answering on this port did not prove to be this child (is another process holding the port?); killing it');
            this.emit('unhealthy', 'the health answer did not come from this child');
            // Its exit (now, or already on its way) ends in `failed`; an exit already handled stays as it ended.
            if (this.process) {
              this.impostor = true;
              if (alive) this.killGroup('SIGKILL');
            }
            return;
          }
        }
        this.markRunning((Date.now() - spawnedAt) / 1000);
        this.scheduleHealth(generation, health, 0);
        return;
      }
      if (Date.now() > deadline) {
        this.note(`not healthy after ${Math.round((Date.now() - spawnedAt) / 1000)} s; killing`);
        this.emit('unhealthy', 'start timeout');
        this.killGroup('SIGKILL');
        return;
      }
      await sleep(250);
    }
  }

  private markRunning(loadSeconds: number): void {
    this.healthy = true;
    this.everHealthy = true;
    this.setState('running');
    this.emit('healthy', loadSeconds);
  }

  private scheduleHealth(generation: number, health: HealthCheck, failures: number): void {
    this.healthTimer = setTimeout(() => {
      void probe(health.url, health.timeoutMs ?? 2000).then((ok) => {
        if (generation !== this.generation || !this.process || this.currentState === 'stopping') return;
        if (ok) {
          if (!this.healthy) {
            this.healthy = true;
            this.setState('running');
          }
          // A healthy stretch clears the backoff.
          if (this.startedAt && nowS() - this.startedAt > 60) this.consecutiveRestarts = 0;
          this.scheduleHealth(generation, health, 0);
          return;
        }
        const count = failures + 1;
        if (count >= Math.max(1, health.unhealthyAfter ?? 3)) {
          this.healthy = false;
          this.setState('unhealthy');
          this.emit('unhealthy', `health check failed ${count} time(s)`);
        }
        if (count >= (health.failuresBeforeRestart ?? 6) && this.spec.restart?.enabled) {
          this.note(`health check failed ${count} times; restarting`);
          this.killGroup('SIGKILL');
          return;
        }
        this.scheduleHealth(generation, health, count);
      });
    }, health.intervalMs ?? 5000);
    this.healthTimer.unref();
  }

  private onExit(generation: number, code: number | null, signal: NodeJS.Signals | null): void {
    if (generation !== this.generation) return;
    if (this.healthTimer) clearTimeout(this.healthTimer);
    this.healthTimer = null;
    this.process = null;
    this.healthy = false;
    this.lastExit = { code, signal, at: nowS() };
    this.note(`exited: ${this.describeExit()}`);
    try {
      unlinkSync(this.pidFile);
    } catch {
      // Already gone.
    }
    this.emit('exit', { code, signal });
    const restart = this.spec.restart;
    if (this.impostor) {
      // Never restarted on the same port into the same trap, never `running`.
      this.impostor = false;
      this.wantRunning = false;
      this.setState('failed');
      return;
    }
    if (!this.wantRunning) {
      this.setState('stopped');
      return;
    }
    if (!restart?.enabled || (restart.onlyAfterHealthy && !this.everHealthy)) {
      this.wantRunning = false;
      this.setState('failed');
      return;
    }
    if (restart.maxRestarts !== undefined && this.consecutiveRestarts >= restart.maxRestarts) {
      this.note(`giving up after ${this.consecutiveRestarts} restarts`);
      this.wantRunning = false;
      this.setState('failed');
      return;
    }
    const delay = Math.min(restart.maxDelayMs ?? 60_000, (restart.minDelayMs ?? 1000) * 2 ** this.consecutiveRestarts);
    this.consecutiveRestarts += 1;
    this.restarts += 1;
    this.setState('backoff');
    this.note(`restarting in ${delay} ms`);
    this.restartTimer = setTimeout(() => {
      this.restartTimer = null;
      if (this.wantRunning) this.spawnOnce();
    }, delay);
  }

  private killGroup(signal: NodeJS.Signals): void {
    const pid = this.process?.pid;
    if (pid === undefined) return;
    try {
      process.kill(-pid, signal);
    } catch {
      // The group is already gone.
    }
  }

  /** Stop: SIGTERM to the group, then SIGKILL after `stopTimeoutMs`. Resolves when the process has exited. */
  async stop(): Promise<void> {
    this.wantRunning = false;
    if (this.restartTimer) clearTimeout(this.restartTimer);
    this.restartTimer = null;
    const child = this.process;
    if (!child) {
      this.setState('stopped');
      return;
    }
    this.setState('stopping');
    const exited = new Promise<void>((resolve) => child.once('exit', () => resolve()));
    this.killGroup('SIGTERM');
    const timeout = this.spec.stopTimeoutMs ?? 10_000;
    const killer = setTimeout(() => {
      this.note(`still running ${timeout} ms after SIGTERM; killing the group`);
      this.killGroup('SIGKILL');
    }, timeout);
    await exited;
    clearTimeout(killer);
    // A grandchild may outlive the leader; make sure the whole group is gone.
    if (child.pid !== undefined) {
      try {
        process.kill(-child.pid, 'SIGKILL');
      } catch {
        // Nothing left in the group.
      }
    }
  }

  async restart(): Promise<void> {
    await this.stop();
    await this.start();
  }

  dispose(): void {
    this.log.close();
    this.removeAllListeners();
  }
}
