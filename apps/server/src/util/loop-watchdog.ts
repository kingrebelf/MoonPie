import { spawn } from 'node:child_process';
import { monitorEventLoopDelay, type IntervalHistogram } from 'node:perf_hooks';

/**
 * Event-loop watchdog (SEC-F07). Everything the server does shares one JavaScript thread: a synchronous job that
 * runs for seconds (a regular expression that backtracks, a huge JSON parse) stops every listener, sign-in and the
 * LLM gateway. This measures how late the loop is:
 *   - `monitorEventLoopDelay` gives the delay distribution between two reads (the Monitor stores its maximum as
 *     `server.event_loop_delay_ms`),
 *   - a 500 ms timer notices a stall when the loop comes back (a stall cannot be reported while it lasts) and keeps
 *     the longest recent one for the `event_loop_stalled` alert, and logs it.
 * Optionally it keeps a systemd watchdog fed (`WatchdogSec=` in the unit): while the loop is frozen nothing is sent,
 * so systemd restarts a server that stays frozen. Nothing happens unless the unit asks for it.
 */

export interface LoopStall {
  /** How long the loop was late, ms. */
  ms: number;
  /** When it came back, epoch ms. */
  at: number;
}

const TICK_MS = 500;
/** Stalls kept for the alert, newest last. */
const KEEP = 20;

export class LoopWatchdog {
  private histogram: IntervalHistogram | null = null;
  private timer: NodeJS.Timeout | null = null;
  private expected = 0;
  private readonly stalls: LoopStall[] = [];

  constructor(
    private readonly options: { stallMs?: number; now?: () => number; onStall?: ((stall: LoopStall) => void) | undefined } = {},
  ) {}

  /** Start measuring (idempotent). `onStall` replaces the constructor's callback when given. */
  start(onStall?: (stall: LoopStall) => void): void {
    if (onStall) this.options.onStall = onStall;
    if (this.timer) return;
    this.histogram = monitorEventLoopDelay({ resolution: 20 });
    this.histogram.enable();
    const now = this.options.now ?? Date.now;
    this.expected = now() + TICK_MS;
    this.timer = setInterval(() => {
      const at = now();
      const late = at - this.expected;
      this.expected = at + TICK_MS;
      if (late >= (this.options.stallMs ?? 2000)) {
        const stall = { ms: late, at };
        this.stalls.push(stall);
        if (this.stalls.length > KEEP) this.stalls.shift();
        this.options.onStall?.(stall);
      }
    }, TICK_MS);
    this.timer.unref();
  }

  stop(): void {
    if (this.timer) clearInterval(this.timer);
    this.timer = null;
    this.histogram?.disable();
    this.histogram = null;
  }

  /** Longest delay since the previous call (ms), then starts a new interval. Null before `start`. */
  takeMaxDelayMs(): number | null {
    if (!this.histogram) return null;
    const max = this.histogram.max / 1e6;
    this.histogram.reset();
    return Math.round(max);
  }

  /** The longest stall of at least `minMs` that ended within the last `windowMs`, or null. */
  recentStall(minMs: number, windowMs: number, now = Date.now()): LoopStall | null {
    let worst: LoopStall | null = null;
    for (const stall of this.stalls) if (stall.ms >= minMs && now - stall.at <= windowMs && (!worst || stall.ms > worst.ms)) worst = stall;
    return worst;
  }

  /** Test hook: forget every recorded stall. */
  clear(): void {
    this.stalls.length = 0;
  }

  /** Test hook: record a stall as the timer would. */
  record(stall: LoopStall): void {
    this.stalls.push(stall);
    if (this.stalls.length > KEEP) this.stalls.shift();
  }
}

/** The server's watchdog (one per process; started by the server, read by the Monitor). */
export const loopWatchdog = new LoopWatchdog();

/**
 * Feed systemd's watchdog when the unit has `WatchdogSec=` (systemd then sets `WATCHDOG_USEC` and `NOTIFY_SOCKET`).
 * Node cannot write to a datagram unix socket, so `systemd-notify WATCHDOG=1` is run at half the interval; the unit
 * needs `NotifyAccess=all` for systemd to accept it from that helper. Returns a stop function, or null when the unit
 * did not ask for a watchdog.
 */
export function startSystemdWatchdog(env: NodeJS.ProcessEnv = process.env, log?: (message: string) => void, run: (command: string, args: string[]) => void = spawnQuiet): (() => void) | null {
  const usec = Number(env.WATCHDOG_USEC);
  if (!env.NOTIFY_SOCKET || !Number.isFinite(usec) || usec <= 0) return null;
  if (env.WATCHDOG_PID && Number(env.WATCHDOG_PID) !== process.pid) return null;
  const everyMs = Math.max(1000, Math.floor(usec / 1000 / 2));
  const ping = (): void => run('systemd-notify', ['WATCHDOG=1']);
  ping();
  const timer = setInterval(ping, everyMs);
  timer.unref();
  log?.(`systemd watchdog: notifying every ${everyMs} ms`);
  return () => clearInterval(timer);
}

function spawnQuiet(command: string, args: string[]): void {
  try {
    // systemd-notify needs only the socket systemd named; nothing else of the server's environment.
    const child = spawn(command, args, { stdio: 'ignore', env: { PATH: process.env.PATH ?? '/usr/bin:/bin', ...(process.env.NOTIFY_SOCKET ? { NOTIFY_SOCKET: process.env.NOTIFY_SOCKET } : {}) } });
    child.on('error', () => undefined);
    child.unref();
  } catch {
    // no systemd-notify on this machine: systemd will report the missed watchdog
  }
}
