import { execFile, spawn, type ChildProcess } from 'node:child_process';
import { createInterface } from 'node:readline';

export const CHILD_ENV = { PATH: process.env.PATH ?? '/usr/local/bin:/usr/bin:/bin', LANG: 'C', LC_ALL: 'C' };

export interface CommandResult {
  ok: boolean;
  stdout: string;
  /** Why it failed: `not found`, `timed out`, `exit 3`, ... */
  error: string | null;
}

/** Runs one short command. Never throws and never runs longer than `timeoutMs`. */
export type CommandRunner = (cmd: string, args: string[], timeoutMs: number) => Promise<CommandResult>;

export const runCommand: CommandRunner = (cmd, args, timeoutMs) =>
  new Promise((resolve) => {
    execFile(cmd, args, { timeout: timeoutMs, killSignal: 'SIGKILL', maxBuffer: 4 * 1024 * 1024, env: CHILD_ENV, windowsHide: true }, (error, stdout) => {
      if (!error) return resolve({ ok: true, stdout, error: null });
      const e = error as NodeJS.ErrnoException & { killed?: boolean; code?: string | number };
      const reason = e.code === 'ENOENT' ? 'not found' : e.killed ? 'timed out' : typeof e.code === 'number' ? `exit ${e.code}` : e.message;
      resolve({ ok: false, stdout: typeof stdout === 'string' ? stdout : '', error: reason });
    });
  });

/** One command at a time per instance: a call made while another runs gets the running call's result. */
export function singleFlight(run: CommandRunner): CommandRunner {
  const inFlight = new Map<string, Promise<CommandResult>>();
  return (cmd, args, timeoutMs) => {
    const key = `${cmd}\0${args.join('\0')}`;
    const existing = inFlight.get(key);
    if (existing) return existing;
    const promise = run(cmd, args, timeoutMs).finally(() => inFlight.delete(key));
    inFlight.set(key, promise);
    return promise;
  };
}

export interface LineProcess {
  stop(): void;
}

export interface LineProcessHandlers {
  onLine(line: string): void;
  /** The process ended (or could not start). It is not restarted here. */
  onExit(reason: string): void;
}

/** Starts a long-running command and delivers its stdout line by line. */
export type LineSpawner = (cmd: string, args: string[], handlers: LineProcessHandlers) => LineProcess;

export const spawnLines: LineSpawner = (cmd, args, handlers) => {
  let child: ChildProcess | null = null;
  let done = false;
  const finish = (reason: string): void => {
    if (done) return;
    done = true;
    handlers.onExit(reason);
  };
  try {
    child = spawn(cmd, args, { stdio: ['ignore', 'pipe', 'ignore'], env: CHILD_ENV });
  } catch (error) {
    queueMicrotask(() => finish(error instanceof Error ? error.message : String(error)));
    return { stop: () => undefined };
  }
  child.on('error', (error: NodeJS.ErrnoException) => finish(error.code === 'ENOENT' ? 'not found' : error.message));
  child.on('exit', (code, signal) => finish(signal ? `killed by ${signal}` : `exit ${code}`));
  if (child.stdout) createInterface({ input: child.stdout }).on('line', (line) => handlers.onLine(line));
  return {
    stop: () => {
      done = true;
      child?.kill('SIGTERM');
    },
  };
};
