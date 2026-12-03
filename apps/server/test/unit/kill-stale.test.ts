// SEC-33: a leftover from a previous run is killed only when its pid AND start time match the pid file.
import { spawn, type ChildProcess } from 'node:child_process';
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { SupervisedChild } from '../../src/supervisor/child.js';
import { processStartTime } from '../../src/util/proc.js';

const dirs: string[] = [];
const procs: ChildProcess[] = [];

afterEach(() => {
  for (const proc of procs.splice(0)) {
    try {
      process.kill(-proc.pid!, 'SIGKILL');
    } catch {
      // gone
    }
  }
  for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true });
});

function alive(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return true;
  } catch {
    return false;
  }
}

async function exited(proc: ChildProcess, ms = 3000): Promise<boolean> {
  if (proc.exitCode !== null || proc.signalCode !== null) return true;
  return new Promise((resolve) => {
    const timer = setTimeout(() => resolve(false), ms);
    proc.once('exit', () => {
      clearTimeout(timer);
      resolve(true);
    });
  });
}

/** A live process in its own group, as a supervised child would be. */
function bystander(): ChildProcess {
  const proc = spawn('sleep', ['30'], { detached: true, stdio: 'ignore', env: { PATH: process.env.PATH ?? '/usr/bin:/bin' } });
  procs.push(proc);
  return proc;
}

async function runOnce(pidFile: string, dir: string): Promise<void> {
  const child = new SupervisedChild({ id: 'stale-test', kind: 'test', cmd: 'sleep', args: ['0.1'], restart: { enabled: false } }, join(dir, 'stale-test.log'), pidFile);
  await child.start().catch(() => undefined);
  await child.stop();
}

describe('killStale (SEC-33)', () => {
  it('leaves a live process alone when the start time in the pid file is not its own (pid reuse)', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'moonpie-stale-'));
    dirs.push(dir);
    const other = bystander();
    const pidFile = join(dir, 'stale-test.pid');
    writeFileSync(pidFile, JSON.stringify({ pid: other.pid, cmd: '/usr/bin/sleep', start: '12345' }));
    await runOnce(pidFile, dir);
    expect(alive(other.pid!)).toBe(true);
  });

  it('kills the leftover whose pid and start time both match, and records the start time of what it starts', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'moonpie-stale-'));
    dirs.push(dir);
    const leftover = bystander();
    await new Promise((resolve) => setTimeout(resolve, 50));
    const pidFile = join(dir, 'stale-test.pid');
    writeFileSync(pidFile, JSON.stringify({ pid: leftover.pid, cmd: '/usr/bin/sleep', start: processStartTime(leftover.pid!) }));
    const child = new SupervisedChild({ id: 'stale-test', kind: 'test', cmd: 'sleep', args: ['5'], restart: { enabled: false } }, join(dir, 'stale-test.log'), pidFile);
    await child.start().catch(() => undefined);
    expect(await exited(leftover)).toBe(true);
    const written = JSON.parse(readFileSync(pidFile, 'utf8')) as { pid: number; start: string | null };
    expect(written.start).toBe(processStartTime(written.pid));
    await child.stop();
  });
});
