import { timingSafeEqual } from 'node:crypto';
import type { IncomingMessage, ServerResponse } from 'node:http';
import nodePath from 'node:path';
import { errorMessage } from '../util/async.js';
import { PathConfiner } from './confine.js';
import { LocalEnvironment, type LocalEnvironmentOptions } from './local.js';
import {
  WORKSPACE_OPS,
  WORKSPACE_PROTOCOL_VERSION,
  type WorkspaceFrame,
  type WorkspaceRequest,
  type WorkspaceSocketClientMessage,
  type WorkspaceSocketHostMessage,
} from './remote-protocol.js';
import { EnvironmentError } from './types.js';

export interface WorkspaceHostOptions {
  /** Shared secret, or a verifier for bearer tokens. When unset the HTTP handler does no auth (mount it behind your own). */
  token?: string | ((token: string | null) => boolean | Promise<boolean>);
  /** Allow exec and background commands. Default true. */
  allowExec?: boolean;
  /**
   * Rewrite a command before it runs, e.g. to wrap it in a container or
   * sandbox. Path confinement applies to file operations only: a shell command
   * can touch anything the server process user can.
   */
  wrapCommand?: (command: string, cwd: string) => string;
  /** Upper bound for exec timeouts. Default 30 minutes. */
  maxExecTimeoutMs?: number;
  /** Max bytes for read_file / write_file. Default 50 MB. */
  maxFileBytes?: number;
  /** Options forwarded to the underlying LocalEnvironment. */
  local?: Omit<LocalEnvironmentOptions, 'cwd'>;
}

export interface WorkspaceHandleContext {
  signal?: AbortSignal;
  onFrame?: (frame: Extract<WorkspaceFrame, { t: 'output' }>) => void;
}

export interface WorkspaceSocketSession {
  /** Feed a raw text message received from the client. */
  onMessage(raw: string): void;
  /** Call when the socket closes; cancels in-flight requests. */
  close(): void;
}

export interface WorkspaceHost {
  readonly root: string;
  /** Transport-agnostic entry point: run one request and return its result value. */
  handle(request: WorkspaceRequest, ctx?: WorkspaceHandleContext): Promise<unknown>;
  /** Node http handler for the NDJSON transport. Mount at any path; it serves POST only. */
  httpHandler(req: IncomingMessage, res: ServerResponse): Promise<void>;
  /** Adapter for a WebSocket connection (any library): give it a `send` function. */
  socketSession(send: (message: string) => void): WorkspaceSocketSession;
  dispose(): Promise<void>;
}

/**
 * Server-side implementation of the workspace protocol against a local
 * directory. File operations are confined to `rootDir`.
 */
export function createWorkspaceHost(rootDir: string, options: WorkspaceHostOptions = {}): WorkspaceHost {
  const root = nodePath.resolve(rootDir);
  const confiner = new PathConfiner(root);
  const env = new LocalEnvironment({ ...(options.local ?? {}), cwd: root });
  const allowExec = options.allowExec !== false;
  const maxFileBytes = options.maxFileBytes ?? 50 * 1024 * 1024;
  const maxExecTimeout = options.maxExecTimeoutMs ?? 30 * 60_000;

  const requireExec = () => {
    if (!allowExec) throw new EnvironmentError('Command execution is disabled for this workspace', 'EEXECDISABLED');
  };
  const str = (v: unknown, name: string): string => {
    if (typeof v !== 'string') throw new EnvironmentError(`Field "${name}" must be a string`, 'EINVAL');
    return v;
  };
  const cleanEnv = (v: unknown): Record<string, string> | undefined => {
    if (v === undefined || v === null) return undefined;
    if (typeof v !== 'object' || Array.isArray(v)) throw new EnvironmentError('Field "env" must be an object', 'EINVAL');
    const out: Record<string, string> = {};
    for (const [k, val] of Object.entries(v as Record<string, unknown>)) if (typeof val === 'string') out[k] = val;
    return out;
  };

  async function handle(request: WorkspaceRequest, ctx: WorkspaceHandleContext = {}): Promise<unknown> {
    if (!request || typeof request !== 'object' || !WORKSPACE_OPS.includes((request as WorkspaceRequest).op)) {
      throw new EnvironmentError(`Unknown op: ${String((request as { op?: unknown } | null)?.op)}`, 'EINVAL');
    }
    switch (request.op) {
      case 'info':
        return { protocol: WORKSPACE_PROTOCOL_VERSION, root, platform: await env.platform(), execEnabled: allowExec };
      case 'exec': {
        requireExec();
        const cwd = await confiner.confine(request.cwd ?? '.');
        const command = str(request.command, 'command');
        const timeoutMs = Math.min(maxExecTimeout, request.timeoutMs && request.timeoutMs > 0 ? request.timeoutMs : maxExecTimeout);
        return env.exec(options.wrapCommand ? options.wrapCommand(command, cwd) : command, {
          cwd,
          env: cleanEnv(request.env),
          timeoutMs,
          maxOutputChars: request.maxOutputChars,
          signal: ctx.signal,
          onOutput: (chunk) => ctx.onFrame?.({ t: 'output', stream: chunk.stream, data: chunk.data }),
        });
      }
      case 'bg_spawn': {
        requireExec();
        const cwd = await confiner.confine(request.cwd ?? '.');
        const command = str(request.command, 'command');
        return env.spawnBackground(options.wrapCommand ? options.wrapCommand(command, cwd) : command, { cwd, env: cleanEnv(request.env) });
      }
      case 'bg_read':
        requireExec();
        return env.readBackground(str(request.id, 'id'), { fromOffset: request.fromOffset });
      case 'bg_kill':
        requireExec();
        return env.killBackground(str(request.id, 'id'));
      case 'bg_list':
        return env.listBackground();
      case 'read_file': {
        const p = await confiner.confine(str(request.path, 'path'));
        const st = await env.stat(p);
        if (!st) throw new EnvironmentError(`No such file: ${request.path}`, 'ENOENT');
        if (st.type !== 'file') throw new EnvironmentError(`Not a file: ${request.path}`, 'EISDIR');
        if (st.size > maxFileBytes) throw new EnvironmentError(`File is too large (${st.size} bytes)`, 'EFBIG');
        return { dataBase64: Buffer.from(await env.readFile(p)).toString('base64') };
      }
      case 'write_file': {
        const p = await confiner.confine(str(request.path, 'path'));
        const data = Buffer.from(str(request.dataBase64, 'dataBase64'), 'base64');
        if (data.length > maxFileBytes) throw new EnvironmentError(`File is too large (${data.length} bytes)`, 'EFBIG');
        await env.writeFile(p, data);
        // The parent may have been swapped for a symlink between the check and the write.
        await confiner.confine(p);
        return null;
      }
      case 'stat':
        return env.stat(await confiner.confine(str(request.path, 'path')));
      case 'readdir':
        return env.readdir(await confiner.confine(str(request.path, 'path')));
      case 'mkdir':
        await env.mkdir(await confiner.confine(str(request.path, 'path')), { recursive: request.recursive });
        return null;
      case 'remove': {
        const p = await confiner.confine(str(request.path, 'path'), { noFollowLast: true });
        if (p === root) throw new EnvironmentError('Refusing to remove the workspace root', 'EINVAL');
        await env.remove(p, { recursive: request.recursive });
        return null;
      }
      case 'realpath':
        return env.realpath(await confiner.confine(str(request.path, 'path')));
      case 'glob': {
        const pattern = str(request.pattern, 'pattern');
        const cwd = await confiner.confine(request.cwd ?? '.');
        if (nodePath.isAbsolute(pattern)) {
          const staticPart = pattern.split(/[*?[\]{}!]/)[0]!;
          await confiner.confine(staticPart.endsWith(nodePath.sep) || staticPart.endsWith('/') ? staticPart : nodePath.dirname(staticPart));
        } else if (pattern.split(/[\\/]/).includes('..')) {
          throw new EnvironmentError('Glob patterns may not contain ".."', 'EOUTSIDE');
        }
        return env.glob(pattern, { cwd, limit: request.limit, signal: ctx.signal });
      }
      case 'grep': {
        const p = await confiner.confine(request.path ?? '.');
        return env.grep({ pattern: str(request.pattern, 'pattern'), path: p, glob: request.glob, ignoreCase: request.ignoreCase, context: request.context, limit: request.limit, signal: ctx.signal });
      }
    }
  }

  async function authorized(req: IncomingMessage): Promise<boolean> {
    if (options.token === undefined) return true;
    const header = req.headers.authorization ?? '';
    const token = /^Bearer\s+(.+)$/i.exec(header)?.[1] ?? null;
    if (typeof options.token === 'function') return !!(await options.token(token));
    if (token === null) return false;
    const a = Buffer.from(token);
    const b = Buffer.from(options.token);
    return a.length === b.length && timingSafeEqual(a, b);
  }

  async function httpHandler(req: IncomingMessage, res: ServerResponse): Promise<void> {
    const fail = (status: number, message: string) => {
      res.writeHead(status, { 'content-type': 'application/json' });
      res.end(JSON.stringify({ error: message }));
    };
    try {
      if (req.method !== 'POST') return fail(405, 'Use POST');
      if (!(await authorized(req))) return fail(401, 'Unauthorized');
      const limit = Math.ceil(maxFileBytes * 1.4) + 1_000_000;
      const chunks: Buffer[] = [];
      let size = 0;
      for await (const chunk of req) {
        size += (chunk as Buffer).length;
        if (size > limit) return fail(413, 'Request too large');
        chunks.push(chunk as Buffer);
      }
      let request: WorkspaceRequest;
      try {
        request = JSON.parse(Buffer.concat(chunks).toString('utf8'));
      } catch {
        return fail(400, 'Body must be JSON');
      }
      const controller = new AbortController();
      let finished = false;
      res.on('close', () => {
        if (!finished) controller.abort();
      });
      res.writeHead(200, { 'content-type': 'application/x-ndjson', 'cache-control': 'no-store', 'x-accel-buffering': 'no' });
      res.flushHeaders();
      const write = (frame: WorkspaceFrame) => {
        if (!res.writableEnded && !res.destroyed) res.write(JSON.stringify(frame) + '\n');
      };
      try {
        const value = await handle(request, { signal: controller.signal, onFrame: write });
        write({ t: 'result', value });
      } catch (err) {
        write(errorFrame(err));
      }
      finished = true;
      res.end();
    } catch (err) {
      if (!res.headersSent) fail(500, errorMessage(err));
      else res.end();
    }
  }

  function socketSession(send: (message: string) => void): WorkspaceSocketSession {
    const inflight = new Map<string, AbortController>();
    let closed = false;
    const reply = (msg: WorkspaceSocketHostMessage) => {
      if (closed) return;
      try {
        send(JSON.stringify(msg));
      } catch {
        // socket went away
      }
    };
    return {
      onMessage(raw: string) {
        let msg: WorkspaceSocketClientMessage;
        try {
          msg = JSON.parse(raw);
        } catch {
          return;
        }
        if (!msg || typeof msg.id !== 'string') return;
        const id = msg.id;
        if (msg.op === 'cancel') {
          inflight.get(id)?.abort();
          return;
        }
        if (inflight.has(id)) return reply({ id, t: 'error', code: 'EINVAL', message: 'Duplicate request id' });
        const controller = new AbortController();
        inflight.set(id, controller);
        // `id` is the envelope's; a request with an id of its own (bg_read, bg_kill) sends it as `target`.
        const { target, ...rest } = msg as WorkspaceSocketClientMessage & { target?: unknown };
        const request = (typeof target === 'string' ? { ...rest, id: target } : msg) as WorkspaceRequest;
        handle(request, { signal: controller.signal, onFrame: (f) => reply({ id, ...f }) })
          .then(
            (value) => reply({ id, t: 'result', value }),
            (err) => reply({ id, ...errorFrame(err) }),
          )
          .finally(() => inflight.delete(id));
      },
      close() {
        closed = true;
        for (const c of inflight.values()) c.abort();
        inflight.clear();
      },
    };
  }

  return { root, handle, httpHandler, socketSession, dispose: () => env.dispose() };
}

function errorFrame(err: unknown): Extract<WorkspaceFrame, { t: 'error' }> {
  const code = (err as { code?: unknown } | null)?.code;
  return { t: 'error', code: typeof code === 'string' ? code : 'EIO', message: errorMessage(err) };
}
