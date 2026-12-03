import nodePath from 'node:path';
import type { PlatformPath } from 'node:path';
import { AbortError, deferred, errorMessage, reasonText, type Deferred } from '../util/async.js';
import { newId } from '../util/ids.js';
import type {
  WorkspaceFrame,
  WorkspaceInfo,
  WorkspaceRequest,
  WorkspaceResults,
  WorkspaceSocketHostMessage,
} from './remote-protocol.js';
import { WORKSPACE_PROTOCOL_VERSION } from './remote-protocol.js';
import {
  EnvironmentError,
  type BackgroundHandle,
  type BackgroundInfo,
  type BackgroundOptions,
  type BackgroundOutput,
  type DirEntry,
  type Environment,
  type ExecOptions,
  type ExecResult,
  type FileStat,
  type GlobOptions,
  type GlobResult,
  type GrepOptions,
  type GrepResult,
  type PlatformInfo,
} from './types.js';

export interface WorkspaceTransportOptions {
  signal?: AbortSignal;
  onFrame?: (frame: Extract<WorkspaceFrame, { t: 'output' }>) => void;
}

/** Carries workspace requests to a host. Implement this to use a custom channel. */
export interface WorkspaceTransport {
  request(request: WorkspaceRequest, options?: WorkspaceTransportOptions): Promise<unknown>;
  close(): Promise<void>;
}

export interface HttpTransportOptions {
  /** URL the host handler is mounted at, e.g. `https://moonpie.local/api/workspaces/abc`. `/rpc` is appended. */
  baseUrl: string;
  token?: string;
  headers?: Record<string, string>;
  fetch?: typeof fetch;
}

/** NDJSON-over-HTTP transport. */
export class HttpWorkspaceTransport implements WorkspaceTransport {
  private readonly url: string;
  private readonly fetchImpl: typeof fetch;
  constructor(private readonly options: HttpTransportOptions) {
    this.url = `${options.baseUrl.replace(/\/+$/, '')}/rpc`;
    this.fetchImpl = options.fetch ?? globalThis.fetch.bind(globalThis);
  }

  async request(request: WorkspaceRequest, options: WorkspaceTransportOptions = {}): Promise<unknown> {
    let res: Response;
    try {
      res = await this.fetchImpl(this.url, {
        method: 'POST',
        headers: {
          'content-type': 'application/json',
          ...(this.options.token ? { authorization: `Bearer ${this.options.token}` } : {}),
          ...(this.options.headers ?? {}),
        },
        body: JSON.stringify(request),
        signal: options.signal,
      });
    } catch (err) {
      if (options.signal?.aborted) throw new AbortError(reasonText(options.signal));
      throw new EnvironmentError(`Workspace host unreachable: ${errorMessage(err)}`, 'ECONNECT');
    }
    if (!res.ok || !res.body) {
      const text = await res.text().catch(() => '');
      throw new EnvironmentError(`Workspace host returned ${res.status}: ${text.slice(0, 300)}`, res.status === 401 ? 'EAUTH' : 'EHTTP');
    }
    const reader = res.body.getReader();
    const decoder = new TextDecoder();
    let buf = '';
    let terminal: WorkspaceFrame | null = null;
    const consume = (line: string) => {
      if (!line.trim()) return;
      const frame = JSON.parse(line) as WorkspaceFrame;
      if (frame.t === 'output') options.onFrame?.(frame);
      else terminal = frame;
    };
    try {
      for (;;) {
        const { done, value } = await reader.read();
        if (done) break;
        buf += decoder.decode(value, { stream: true });
        let nl: number;
        while ((nl = buf.indexOf('\n')) !== -1) {
          consume(buf.slice(0, nl));
          buf = buf.slice(nl + 1);
        }
      }
      consume(buf);
    } catch (err) {
      if (options.signal?.aborted) throw new AbortError(reasonText(options.signal));
      throw new EnvironmentError(`Workspace connection lost: ${errorMessage(err)}`, 'ECONNECT');
    }
    return unwrap(terminal);
  }

  async close(): Promise<void> {}
}

/** The subset of the WebSocket API the transport needs (matches the global WebSocket and `ws`). */
export interface WebSocketLike {
  readonly readyState: number;
  send(data: string): void;
  close(): void;
  addEventListener(type: 'open' | 'message' | 'close' | 'error', listener: (event: any) => void): void;
}

/** WebSocket transport: multiplexes requests over one socket. */
export class WebSocketWorkspaceTransport implements WorkspaceTransport {
  private readonly pending = new Map<string, { d: Deferred<unknown>; onFrame?: WorkspaceTransportOptions['onFrame'] }>();
  private readonly ready: Promise<void>;
  private closedReason: string | null = null;

  /** Pass an open or connecting socket (e.g. `new WebSocket(url)`). */
  constructor(private readonly socket: WebSocketLike) {
    const ready = deferred<void>();
    this.ready = ready.promise;
    this.ready.catch(() => {});
    if (socket.readyState === 1) ready.resolve();
    socket.addEventListener('open', () => ready.resolve());
    socket.addEventListener('message', (event) => this.onMessage(typeof event.data === 'string' ? event.data : String(event.data)));
    const onClose = (why: string) => {
      this.closedReason ??= why;
      ready.reject(new EnvironmentError(`Workspace socket ${why}`, 'ECONNECT'));
      for (const p of this.pending.values()) p.d.reject(new EnvironmentError(`Workspace socket ${why}`, 'ECONNECT'));
      this.pending.clear();
    };
    socket.addEventListener('close', () => onClose('closed'));
    socket.addEventListener('error', () => onClose('failed'));
  }

  private onMessage(raw: string): void {
    let msg: WorkspaceSocketHostMessage;
    try {
      msg = JSON.parse(raw);
    } catch {
      return;
    }
    const entry = this.pending.get(msg.id);
    if (!entry) return;
    if (msg.t === 'output') {
      entry.onFrame?.(msg);
      return;
    }
    this.pending.delete(msg.id);
    try {
      entry.d.resolve(unwrap(msg));
    } catch (err) {
      entry.d.reject(err);
    }
  }

  async request(request: WorkspaceRequest, options: WorkspaceTransportOptions = {}): Promise<unknown> {
    if (this.closedReason) throw new EnvironmentError(`Workspace socket ${this.closedReason}`, 'ECONNECT');
    if (options.signal?.aborted) throw new AbortError(reasonText(options.signal));
    await this.ready;
    const id = newId('rq');
    const d = deferred<unknown>();
    this.pending.set(id, { d, onFrame: options.onFrame });
    const onAbort = () => {
      // Ask the host to stop; the host still sends a terminal frame (exec reports aborted).
      try {
        this.socket.send(JSON.stringify({ id, op: 'cancel' }));
      } catch {
        // ignore
      }
    };
    options.signal?.addEventListener('abort', onAbort, { once: true });
    try {
      // `bg_read` and `bg_kill` carry an `id` of their own (the background process), which would overwrite the
      // envelope's `id` and leave this request unanswered. On a socket it travels as `target`.
      const { id: target, ...rest } = request as WorkspaceRequest & { id?: string };
      this.socket.send(JSON.stringify(target === undefined ? { id, ...request } : { ...rest, id, target }));
      return await d.promise;
    } finally {
      options.signal?.removeEventListener('abort', onAbort);
      this.pending.delete(id);
    }
  }

  async close(): Promise<void> {
    this.closedReason ??= 'closed';
    this.socket.close();
  }
}

function unwrap(frame: WorkspaceFrame | null): unknown {
  if (!frame) throw new EnvironmentError('Workspace host closed the stream without a result', 'EPROTO');
  if (frame.t === 'error') throw new EnvironmentError(frame.message, frame.code);
  if (frame.t === 'result') return frame.value;
  throw new EnvironmentError('Unexpected frame from workspace host', 'EPROTO');
}

export interface RemoteEnvironmentOptions {
  /** Either a transport, or HTTP options to build one. */
  transport?: WorkspaceTransport;
  baseUrl?: string;
  token?: string;
  headers?: Record<string, string>;
  fetch?: typeof fetch;
  /** Working directory inside the workspace. Default: the workspace root. */
  cwd?: string;
  id?: string;
}

/** Client for a Moon-Pie workspace host (see remote-protocol.ts). */
export class RemoteEnvironment implements Environment {
  readonly kind = 'remote' as const;
  readonly id: string;
  readonly cwd: string;
  readonly path: PlatformPath;
  /** Workspace root on the host. */
  readonly root: string;

  private constructor(
    private readonly transport: WorkspaceTransport,
    private readonly info: WorkspaceInfo,
    options: RemoteEnvironmentOptions,
  ) {
    this.path = info.platform.os === 'windows' ? nodePath.win32 : nodePath.posix;
    this.root = info.root;
    this.cwd = options.cwd ? this.path.resolve(info.root, options.cwd) : info.root;
    this.id = options.id ?? `remote:${options.baseUrl ?? 'custom'}:${info.root}`;
  }

  static async connect(options: RemoteEnvironmentOptions): Promise<RemoteEnvironment> {
    const transport =
      options.transport ??
      (() => {
        if (!options.baseUrl) throw new EnvironmentError('RemoteEnvironment needs a baseUrl or a transport', 'EINVAL');
        return new HttpWorkspaceTransport({ baseUrl: options.baseUrl, token: options.token, headers: options.headers, fetch: options.fetch });
      })();
    const info = (await transport.request({ op: 'info' })) as WorkspaceInfo;
    if (!info || info.protocol !== WORKSPACE_PROTOCOL_VERSION) {
      throw new EnvironmentError(`Unsupported workspace protocol version ${String(info?.protocol)} (expected ${WORKSPACE_PROTOCOL_VERSION})`, 'EPROTO');
    }
    return new RemoteEnvironment(transport, info, options);
  }

  private call<K extends WorkspaceRequest['op']>(request: Extract<WorkspaceRequest, { op: K }>, options?: WorkspaceTransportOptions): Promise<WorkspaceResults[K]> {
    return this.transport.request(request, options) as Promise<WorkspaceResults[K]>;
  }

  async platform(): Promise<PlatformInfo> {
    return this.info.platform;
  }

  resolve(p: string): string {
    if (p === '~') return this.info.platform.home;
    if (p.startsWith('~/')) return this.path.join(this.info.platform.home, p.slice(2));
    return this.path.resolve(this.cwd, p);
  }

  async exec(command: string, options: ExecOptions = {}): Promise<ExecResult> {
    if (options.signal?.aborted) return { exitCode: null, stdout: '', stderr: '', timedOut: false, aborted: true };
    let stdout = '';
    let stderr = '';
    try {
      return await this.call(
        { op: 'exec', command, cwd: options.cwd ? this.resolve(options.cwd) : this.cwd, env: options.env, timeoutMs: options.timeoutMs, maxOutputChars: options.maxOutputChars },
        {
          signal: options.signal,
          onFrame: (f) => {
            if (f.stream === 'stdout') stdout += f.data;
            else stderr += f.data;
            options.onOutput?.({ stream: f.stream, data: f.data });
          },
        },
      );
    } catch (err) {
      if (options.signal?.aborted) return { exitCode: null, stdout, stderr, timedOut: false, aborted: true };
      throw err;
    }
  }

  spawnBackground(command: string, options: BackgroundOptions = {}): Promise<BackgroundHandle> {
    return this.call({ op: 'bg_spawn', command, cwd: options.cwd ? this.resolve(options.cwd) : this.cwd, env: options.env });
  }
  readBackground(id: string, options: { fromOffset?: number } = {}): Promise<BackgroundOutput> {
    return this.call({ op: 'bg_read', id, fromOffset: options.fromOffset });
  }
  killBackground(id: string): Promise<boolean> {
    return this.call({ op: 'bg_kill', id });
  }
  listBackground(): Promise<BackgroundInfo[]> {
    return this.call({ op: 'bg_list' });
  }

  async readFile(path: string): Promise<Uint8Array> {
    const res = await this.call({ op: 'read_file', path: this.resolve(path) });
    return Buffer.from(res.dataBase64, 'base64');
  }
  async writeFile(path: string, data: string | Uint8Array): Promise<void> {
    const buf = typeof data === 'string' ? Buffer.from(data, 'utf8') : Buffer.from(data);
    await this.call({ op: 'write_file', path: this.resolve(path), dataBase64: buf.toString('base64') });
  }
  stat(path: string): Promise<FileStat | null> {
    return this.call({ op: 'stat', path: this.resolve(path) });
  }
  readdir(path: string): Promise<DirEntry[]> {
    return this.call({ op: 'readdir', path: this.resolve(path) });
  }
  async mkdir(path: string, options: { recursive?: boolean } = {}): Promise<void> {
    await this.call({ op: 'mkdir', path: this.resolve(path), recursive: options.recursive ?? true });
  }
  async remove(path: string, options: { recursive?: boolean } = {}): Promise<void> {
    await this.call({ op: 'remove', path: this.resolve(path), recursive: options.recursive });
  }
  realpath(path: string): Promise<string> {
    return this.call({ op: 'realpath', path: this.resolve(path) });
  }
  glob(pattern: string, options: GlobOptions = {}): Promise<GlobResult> {
    return this.call({ op: 'glob', pattern, cwd: options.cwd ? this.resolve(options.cwd) : this.cwd, limit: options.limit }, { signal: options.signal });
  }
  grep(options: GrepOptions): Promise<GrepResult> {
    return this.call(
      { op: 'grep', pattern: options.pattern, path: options.path ? this.resolve(options.path) : this.cwd, glob: options.glob, ignoreCase: options.ignoreCase, context: options.context, limit: options.limit },
      { signal: options.signal },
    );
  }

  async dispose(): Promise<void> {
    await this.transport.close();
  }
}
