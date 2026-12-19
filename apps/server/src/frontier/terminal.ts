import { spawn, type ChildProcess } from 'node:child_process';
import { mkdirSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { randomId } from '../util/crypto.js';

/**
 * A pseudo-terminal without a native Node module: a small Python program (`pty.fork`) runs the CLI on a PTY and
 * copies bytes between it and its own stdin/stdout. Window size changes come as JSON lines on file descriptor 3.
 * Python 3 is already on every Moon-Pie server (the model workers need it).
 */
const PTY_PY = String.raw`#!/usr/bin/env python3
# Moon-Pie terminal bridge (apps/server/src/frontier/terminal.ts): run a program on a PTY.
import fcntl, json, os, pty, select, signal, struct, sys, termios

def set_size(fd, cols, rows):
    try:
        fcntl.ioctl(fd, termios.TIOCSWINSZ, struct.pack('HHHH', rows, cols, 0, 0))
    except OSError:
        pass

def main():
    cols, rows = int(sys.argv[1]), int(sys.argv[2])
    argv = sys.argv[4:]
    pid, master = pty.fork()
    if pid == 0:
        os.environ['TERM'] = os.environ.get('TERM', 'xterm-256color')
        try:
            os.execvp(argv[0], argv)
        except OSError as error:
            sys.stderr.write('could not start %s: %s\n' % (argv[0], error))
            os._exit(127)
    set_size(master, cols, rows)
    os.kill(pid, signal.SIGWINCH)
    control = 3
    control_buf = b''
    fds = [0, master, control]
    status = 0
    while True:
        try:
            ready, _, _ = select.select(fds, [], [], 1.0)
        except InterruptedError:
            continue
        if master in ready:
            try:
                data = os.read(master, 65536)
            except OSError:
                data = b''
            if not data:
                break
            os.write(1, data)
        if 0 in ready:
            data = os.read(0, 65536)
            if not data:
                fds.remove(0)
            else:
                os.write(master, data)
        if control in ready:
            data = os.read(control, 4096)
            if not data:
                fds.remove(control)
            else:
                control_buf += data
                while b'\n' in control_buf:
                    line, control_buf = control_buf.split(b'\n', 1)
                    try:
                        message = json.loads(line)
                        if 'resize' in message:
                            set_size(master, int(message['resize'][0]), int(message['resize'][1]))
                            os.kill(pid, signal.SIGWINCH)
                        if message.get('signal') == 'int':
                            os.kill(pid, signal.SIGINT)
                    except Exception:
                        pass
        done, code = os.waitpid(pid, os.WNOHANG)
        if done:
            status = code
            break
    try:
        _, status = os.waitpid(pid, 0)
    except ChildProcessError:
        pass
    sys.exit(os.waitstatus_to_exitcode(status) if hasattr(os, 'waitstatus_to_exitcode') else 0)

main()
`;

export interface TerminalOptions {
  command: string[];
  cwd: string;
  env: NodeJS.ProcessEnv;
  cols: number;
  rows: number;
  title: string;
  onExit?: (code: number | null) => void;
}

/** Bytes kept for a browser that connects (or reconnects) later. */
const SCROLLBACK_BYTES = 512 * 1024;

export class Terminal {
  readonly id = `term_${randomId(12)}`;
  readonly createdAt = Date.now();
  private child: ChildProcess;
  private scrollback: Buffer[] = [];
  private scrollbackBytes = 0;
  private listeners = new Set<(chunk: Buffer) => void>();
  private exitListeners = new Set<(code: number | null) => void>();
  exitCode: number | null = null;
  exited = false;

  constructor(
    bridge: string,
    python: string,
    readonly options: TerminalOptions,
  ) {
    this.child = spawn(python, [bridge, String(options.cols), String(options.rows), '--', ...options.command], {
      cwd: options.cwd,
      env: { ...options.env, TERM: 'xterm-256color', COLORTERM: 'truecolor' },
      stdio: ['pipe', 'pipe', 'pipe', 'pipe'],
    });
    const onData = (chunk: Buffer): void => {
      this.scrollback.push(chunk);
      this.scrollbackBytes += chunk.length;
      while (this.scrollbackBytes > SCROLLBACK_BYTES && this.scrollback.length > 1) this.scrollbackBytes -= this.scrollback.shift()!.length;
      for (const listener of this.listeners) listener(chunk);
    };
    this.child.stdout?.on('data', onData);
    this.child.stderr?.on('data', onData);
    this.child.stdin?.on('error', () => undefined);
    (this.child.stdio[3] as NodeJS.WritableStream | null)?.on('error', () => undefined);
    const finish = (code: number | null): void => {
      if (this.exited) return;
      this.exited = true;
      this.exitCode = code;
      onData(Buffer.from(`\r\n\x1b[2m[${options.title} ended${code ? ` with code ${code}` : ''}]\x1b[0m\r\n`));
      options.onExit?.(code);
      for (const listener of this.exitListeners) listener(code);
    };
    this.child.on('exit', (code) => finish(code));
    this.child.on('error', (error) => {
      onData(Buffer.from(`\r\ncould not start the terminal: ${error.message}\r\n`));
      finish(127);
    });
  }

  get title(): string {
    return this.options.title;
  }

  /** Everything still in the scrollback, then live output. Returns the unsubscribe. */
  attach(onChunk: (chunk: Buffer) => void, onExit: (code: number | null) => void): () => void {
    for (const chunk of this.scrollback) onChunk(chunk);
    if (this.exited) {
      onExit(this.exitCode);
      return () => undefined;
    }
    this.listeners.add(onChunk);
    this.exitListeners.add(onExit);
    return () => {
      this.listeners.delete(onChunk);
      this.exitListeners.delete(onExit);
    };
  }

  write(data: string | Buffer): void {
    if (!this.exited) this.child.stdin?.write(data);
  }

  resize(cols: number, rows: number): void {
    if (this.exited) return;
    const c = Math.max(20, Math.min(500, Math.round(cols)));
    const r = Math.max(5, Math.min(200, Math.round(rows)));
    (this.child.stdio[3] as NodeJS.WritableStream | null)?.write(`${JSON.stringify({ resize: [c, r] })}\n`);
  }

  kill(): void {
    if (this.exited) return;
    this.child.kill('SIGTERM');
    setTimeout(() => {
      if (!this.exited) this.child.kill('SIGKILL');
    }, 3000).unref();
  }
}

/** Writes the bridge program once into Moon-Pie's state folder. */
export function installPtyBridge(stateDir: string): string {
  const dir = join(stateDir, 'frontier');
  mkdirSync(dir, { recursive: true, mode: 0o700 });
  const path = join(dir, 'pty-bridge.py');
  writeFileSync(path, PTY_PY, { mode: 0o755 });
  return path;
}
