import { spawn as nodeSpawn, type ChildProcessWithoutNullStreams } from 'node:child_process';
import type { FrontierDriverOptions } from './types.js';

/**
 * A CLI child process that speaks one JSON object per line on stdin/stdout. Used by all three drivers; the JSON-RPC
 * peer below adds request ids on top for Codex and ACP.
 */
export class JsonLineProcess {
  private child: ChildProcessWithoutNullStreams | null = null;
  private buffer = '';
  private errBuffer = '';
  private exited = false;
  private exitWaiters: (() => void)[] = [];
  /** Last lines of stderr, for error messages when the CLI dies. */
  readonly stderrTail: string[] = [];

  constructor(
    private readonly command: string,
    private readonly args: string[],
    private readonly options: Pick<FrontierDriverOptions, 'cwd' | 'env' | 'onStderr' | 'onExit' | 'spawn'>,
    private readonly onMessage: (message: Record<string, unknown>) => void,
    private readonly onBadLine?: (line: string) => void,
  ) {}

  get alive(): boolean {
    return this.child !== null && !this.exited;
  }

  start(): void {
    if (this.child) return;
    const env = { ...process.env, ...this.options.env } as NodeJS.ProcessEnv;
    for (const [key, value] of Object.entries(this.options.env ?? {})) if (value === undefined) delete env[key];
    const spawnFn = this.options.spawn ?? ((command, args, opts) => nodeSpawn(command, args, { ...opts, stdio: ['pipe', 'pipe', 'pipe'] }));
    const child = spawnFn(this.command, this.args, { cwd: this.options.cwd, env });
    this.child = child;
    child.stdout.setEncoding('utf8');
    child.stderr.setEncoding('utf8');
    child.stdout.on('data', (chunk: string) => this.onStdout(chunk));
    child.stderr.on('data', (chunk: string) => this.onStderrChunk(chunk));
    child.stdin.on('error', () => undefined);
    child.on('error', (error) => {
      this.stderrTail.push(String(error.message));
      this.markExited(null, null);
    });
    child.on('exit', (code, signal) => this.markExited(code, signal));
  }

  private markExited(code: number | null, signal: NodeJS.Signals | null): void {
    if (this.exited) return;
    this.exited = true;
    if (this.buffer.trim()) this.handleLine(this.buffer);
    this.buffer = '';
    this.options.onExit?.(code, signal);
    for (const waiter of this.exitWaiters.splice(0)) waiter();
  }

  private onStdout(chunk: string): void {
    this.buffer += chunk;
    let index: number;
    while ((index = this.buffer.indexOf('\n')) >= 0) {
      const line = this.buffer.slice(0, index);
      this.buffer = this.buffer.slice(index + 1);
      this.handleLine(line);
    }
  }

  private handleLine(raw: string): void {
    const line = raw.trim();
    if (!line) return;
    let parsed: unknown;
    try {
      parsed = JSON.parse(line);
    } catch {
      this.onBadLine?.(line);
      return;
    }
    if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) this.onMessage(parsed as Record<string, unknown>);
  }

  private onStderrChunk(chunk: string): void {
    this.errBuffer += chunk;
    let index: number;
    while ((index = this.errBuffer.indexOf('\n')) >= 0) {
      const line = this.errBuffer.slice(0, index).replace(/\r$/, '');
      this.errBuffer = this.errBuffer.slice(index + 1);
      if (!line.trim()) continue;
      this.stderrTail.push(line);
      if (this.stderrTail.length > 40) this.stderrTail.shift();
      this.options.onStderr?.(line);
    }
  }

  send(message: Record<string, unknown>): boolean {
    if (!this.child || this.exited || this.child.stdin.destroyed) return false;
    this.child.stdin.write(`${JSON.stringify(message)}\n`);
    return true;
  }

  /** Ends stdin, then SIGTERM after `graceMs`, SIGKILL after twice that. */
  async close(graceMs = 1500): Promise<void> {
    const child = this.child;
    if (!child || this.exited) return;
    const done = new Promise<void>((resolve) => this.exitWaiters.push(resolve));
    try {
      child.stdin.end();
    } catch {
      /* already closed */
    }
    const term = setTimeout(() => child.kill('SIGTERM'), graceMs);
    const kill = setTimeout(() => child.kill('SIGKILL'), graceMs * 2);
    await done;
    clearTimeout(term);
    clearTimeout(kill);
  }

  /** Why the CLI is not answering, in words (its last stderr lines). */
  describeExit(): string {
    const tail = this.stderrTail.slice(-6).join('\n').trim();
    return tail ? `the CLI stopped: ${tail}` : 'the CLI stopped';
  }
}

export class RpcError extends Error {
  constructor(
    message: string,
    readonly code: number,
    readonly data?: unknown,
  ) {
    super(message);
  }
}

type Handler = (params: Record<string, unknown>, id: string | number) => Promise<unknown> | unknown;

/**
 * JSON-RPC 2.0 over a `JsonLineProcess`. `jsonrpcField`: Codex's app-server leaves the `"jsonrpc"` member out, ACP
 * sends it. Requests from the CLI go to `onRequest` (its answer, or a thrown `RpcError`, goes back); notifications go to
 * `onNotification`.
 */
export class JsonRpcPeer {
  private nextId = 1;
  private pending = new Map<string | number, { resolve: (value: unknown) => void; reject: (error: Error) => void; method: string }>();
  readonly process: JsonLineProcess;

  constructor(
    command: string,
    args: string[],
    options: Pick<FrontierDriverOptions, 'cwd' | 'env' | 'onStderr' | 'onExit' | 'spawn'>,
    private readonly jsonrpcField: boolean,
    private readonly onRequest: (method: string, params: Record<string, unknown>, id: string | number) => Promise<unknown>,
    private readonly onNotification: (method: string, params: Record<string, unknown>) => void,
  ) {
    this.process = new JsonLineProcess(command, args, {
      ...options,
      onExit: (code, signal) => {
        const reason = new Error(this.process.describeExit());
        for (const entry of this.pending.values()) entry.reject(reason);
        this.pending.clear();
        options.onExit?.(code, signal);
      },
    }, (message) => this.onMessage(message));
  }

  start(): void {
    this.process.start();
  }

  private envelope(body: Record<string, unknown>): Record<string, unknown> {
    return this.jsonrpcField ? { jsonrpc: '2.0', ...body } : body;
  }

  request<T = unknown>(method: string, params: unknown): Promise<T> {
    const id = this.nextId++;
    return new Promise<T>((resolve, reject) => {
      this.pending.set(id, { resolve: resolve as (value: unknown) => void, reject, method });
      if (!this.process.send(this.envelope({ id, method, params }))) {
        this.pending.delete(id);
        reject(new Error(this.process.describeExit()));
      }
    });
  }

  notify(method: string, params: unknown): void {
    this.process.send(this.envelope({ method, params }));
  }

  private onMessage(message: Record<string, unknown>): void {
    const id = message.id as string | number | undefined;
    const method = typeof message.method === 'string' ? message.method : null;
    if (method && id !== undefined && id !== null) {
      void this.onRequest(method, (message.params as Record<string, unknown>) ?? {}, id).then(
        (result) => this.process.send(this.envelope({ id, result: result ?? null })),
        (error: unknown) => {
          const rpc = error instanceof RpcError ? error : new RpcError(error instanceof Error ? error.message : String(error), -32603);
          this.process.send(this.envelope({ id, error: { code: rpc.code, message: rpc.message, ...(rpc.data !== undefined ? { data: rpc.data } : {}) } }));
        },
      );
      return;
    }
    if (method) {
      this.onNotification(method, (message.params as Record<string, unknown>) ?? {});
      return;
    }
    if (id === undefined || id === null) return;
    const entry = this.pending.get(id);
    if (!entry) return;
    this.pending.delete(id);
    if (message.error && typeof message.error === 'object') {
      const error = message.error as { message?: string; code?: number; data?: unknown };
      entry.reject(new RpcError(`${entry.method}: ${error.message ?? 'error'}`, error.code ?? -32603, error.data));
    } else entry.resolve(message.result);
  }
}

export function asRecord(value: unknown): Record<string, unknown> {
  return value && typeof value === 'object' && !Array.isArray(value) ? (value as Record<string, unknown>) : {};
}

export function asString(value: unknown): string {
  return typeof value === 'string' ? value : '';
}

/** Short one-line text for titles. */
export function oneLine(text: string, max = 160): string {
  const flat = text.replace(/\s+/g, ' ').trim();
  return flat.length > max ? `${flat.slice(0, max - 1)}…` : flat;
}
