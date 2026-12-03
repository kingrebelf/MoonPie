import { closeSync, mkdirSync, openSync, readFileSync, rmSync, writeSync } from 'node:fs';
import { hostname } from 'node:os';
import { dirname } from 'node:path';

/**
 * "Only one runner per data directory": a lock file created with O_EXCL holding `pid@host`. A lock whose process is
 * gone (same host, pid not alive) is stale and taken over. A process that cannot take it stays on standby and tries
 * again later; the database also guards each due time, so even two runners would not double-fire a schedule.
 */
export class RunnerLock {
  private held = false;

  constructor(private readonly file: string) {}

  get isHeld(): boolean {
    return this.held;
  }

  private owner(): { pid: number; host: string } | null {
    try {
      const [pid, host] = readFileSync(this.file, 'utf8').trim().split('@');
      return { pid: Number(pid), host: host ?? '' };
    } catch {
      return null;
    }
  }

  private alive(pid: number): boolean {
    if (!Number.isInteger(pid) || pid <= 0) return false;
    try {
      process.kill(pid, 0);
      return true;
    } catch (error) {
      return (error as NodeJS.ErrnoException).code === 'EPERM';
    }
  }

  /** True when this process holds the lock now (taken, or already held). */
  acquire(): boolean {
    if (this.held) return true;
    mkdirSync(dirname(this.file), { recursive: true, mode: 0o700 });
    for (let attempt = 0; attempt < 2; attempt += 1) {
      try {
        const fd = openSync(this.file, 'wx', 0o600);
        writeSync(fd, `${process.pid}@${hostname()}\n`);
        closeSync(fd);
        this.held = true;
        return true;
      } catch (error) {
        if ((error as NodeJS.ErrnoException).code !== 'EEXIST') throw error;
        const owner = this.owner();
        if (owner && owner.pid === process.pid && owner.host === hostname()) {
          // Left by an earlier runner of this same process (a restart in tests): ours.
          this.held = true;
          return true;
        }
        if (owner && (owner.host !== hostname() || this.alive(owner.pid))) return false;
        rmSync(this.file, { force: true });
      }
    }
    return false;
  }

  release(): void {
    if (!this.held) return;
    this.held = false;
    const owner = this.owner();
    if (owner && owner.pid === process.pid && owner.host === hostname()) rmSync(this.file, { force: true });
  }
}
