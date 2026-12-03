import type { IncomingMessage, ServerResponse } from 'node:http';
import {
  EnvironmentError, WORKSPACE_OPS, WORKSPACE_PROTOCOL_VERSION,
  type WorkspaceFrame, type WorkspaceRequest, type WorkspaceSocketClientMessage, type WorkspaceSocketHostMessage,
} from '@moonpie/harness';
import { errorMessage } from '../util/misc.js';
import { clampOutputChars, MAX_CLIENT_OUTPUT_CHARS, type SandboxedEnvironment } from './environment.js';

/**
 * The host side of the harness remote-workspace protocol (version 1) for one project.
 *
 * The harness ships `createWorkspaceHost`, but that builds its own unconfined `LocalEnvironment` and checks paths
 * before acting on them. A project needs more: commands through the sandbox, file operations that a concurrently
 * running command cannot redirect, and the project's quotas. So this speaks the same protocol (same requests,
 * frames, error codes and both transports) on top of the project's `SandboxedEnvironment`.
 */
/**
 * What the connected credential may do beyond files. Commands are refused (`EEXECDENIED`) when `exec` is false: the
 * server cannot see the approvals the desktop app asks for, so it lets only credentials its own policy would let run
 * commands (routes.ts, `workspaceCaller`).
 */
export interface WorkspaceCaller {
  exec: boolean;
  /** Why not, for the error. */
  execDenied?: string;
}

type HandleContext = { signal?: AbortSignal; onFrame?: (frame: Extract<WorkspaceFrame, { t: 'output' }>) => void; caller?: WorkspaceCaller };

export interface ProjectWorkspace {
  handle(request: WorkspaceRequest, context?: HandleContext): Promise<unknown>;
  /** One WebSocket connection: many requests in flight, `cancel` by id. */
  socketSession(send: (message: string) => void, caller?: WorkspaceCaller): { onMessage(raw: string): void; close(): void };
  /** NDJSON over HTTP: one request per call; closing the response cancels a running exec. */
  http(body: unknown, req: IncomingMessage, res: ServerResponse, caller?: WorkspaceCaller): Promise<void>;
  dispose(): Promise<void>;
}

export interface ProjectWorkspaceOptions {
  env: SandboxedEnvironment;
  execEnabled: () => boolean;
  maxFileBytes: () => number;
}

function errorFrame(error: unknown): Extract<WorkspaceFrame, { t: 'error' }> {
  const code = (error as { code?: unknown } | null)?.code;
  return { t: 'error', code: typeof code === 'string' ? code : 'EIO', message: errorMessage(error) };
}

export function createProjectWorkspace(options: ProjectWorkspaceOptions): ProjectWorkspace {
  const { env } = options;
  const str = (value: unknown, name: string): string => {
    if (typeof value !== 'string') throw new EnvironmentError(`Field "${name}" must be a string`, 'EINVAL');
    return value;
  };
  const optStr = (value: unknown, name: string): string | undefined => (value === undefined || value === null ? undefined : str(value, name));
  const optNum = (value: unknown, name: string): number | undefined => {
    if (value === undefined || value === null) return undefined;
    if (typeof value !== 'number' || !Number.isFinite(value)) throw new EnvironmentError(`Field "${name}" must be a number`, 'EINVAL');
    return value;
  };
  const cleanEnv = (value: unknown): Record<string, string> | undefined => {
    if (value === undefined || value === null) return undefined;
    if (typeof value !== 'object' || Array.isArray(value)) throw new EnvironmentError('Field "env" must be an object', 'EINVAL');
    return Object.fromEntries(Object.entries(value as Record<string, unknown>).filter((entry): entry is [string, string] => typeof entry[1] === 'string'));
  };
  async function handle(request: WorkspaceRequest, context: HandleContext = {}): Promise<unknown> {
    const requireExec = (): void => {
      if (context.caller && !context.caller.exec) throw new EnvironmentError(context.caller.execDenied ?? 'This credential may not run commands in the remote workspace', 'EEXECDENIED');
      if (!options.execEnabled()) throw new EnvironmentError('Command execution is not available for this project on this server (no sandbox)', 'EEXECDISABLED');
    };
    if (!request || typeof request !== 'object' || !WORKSPACE_OPS.includes(request.op)) {
      throw new EnvironmentError(`Unknown op: ${String((request as { op?: unknown } | null)?.op)}`, 'EINVAL');
    }
    switch (request.op) {
      case 'info':
        return { protocol: WORKSPACE_PROTOCOL_VERSION, root: env.cwd, platform: await env.platform(), execEnabled: options.execEnabled() && context.caller?.exec !== false };
      case 'exec':
        requireExec();
        return env.exec(str(request.command, 'command'), {
          cwd: optStr(request.cwd, 'cwd'),
          env: cleanEnv(request.env),
          timeoutMs: optNum(request.timeoutMs, 'timeoutMs'),
          // A client's number is a wish: bounded here, so one request cannot make this process hold gigabytes.
          maxOutputChars: clampOutputChars(request.maxOutputChars, MAX_CLIENT_OUTPUT_CHARS),
          signal: context.signal,
          onOutput: (chunk) => context.onFrame?.({ t: 'output', stream: chunk.stream, data: chunk.data }),
        });
      case 'bg_spawn':
        requireExec();
        return env.spawnBackground(str(request.command, 'command'), { cwd: optStr(request.cwd, 'cwd'), env: cleanEnv(request.env) });
      case 'bg_read':
        requireExec();
        return env.readBackground(str(request.id, 'id'), { fromOffset: request.fromOffset });
      case 'bg_kill':
        requireExec();
        return env.killBackground(str(request.id, 'id'));
      case 'bg_list':
        // The command lines of other callers' processes: only for a credential that may run commands itself.
        requireExec();
        return env.listBackground();
      case 'read_file': {
        const path = str(request.path, 'path');
        try {
          return { dataBase64: Buffer.from(await env.readFile(path)).toString('base64') };
        } catch (error) {
          if ((error as { code?: string }).code === 'ENOENT') throw new EnvironmentError(`No such file: ${path}`, 'ENOENT');
          throw error;
        }
      }
      case 'write_file': {
        const data = Buffer.from(str(request.dataBase64, 'dataBase64'), 'base64');
        await env.writeFile(str(request.path, 'path'), data);
        return null;
      }
      case 'stat':
        return env.stat(str(request.path, 'path'));
      case 'readdir':
        return env.readdir(str(request.path, 'path'));
      case 'mkdir':
        await env.mkdir(str(request.path, 'path'));
        return null;
      case 'remove':
        await env.remove(str(request.path, 'path'), { recursive: request.recursive });
        return null;
      case 'realpath':
        return env.realpath(str(request.path, 'path'));
      case 'glob':
        return env.glob(str(request.pattern, 'pattern'), { cwd: request.cwd, limit: request.limit, signal: context.signal });
      case 'grep':
        // Bounded here too (SEC-02): the environment clamps them again, other environments may not.
        return env.grep({ pattern: str(request.pattern, 'pattern'), path: request.path, glob: request.glob, ignoreCase: request.ignoreCase, context: clampInt(request.context, 0, 20), limit: clampInt(request.limit, 1, 2000), signal: context.signal });
    }
  }

  return {
    handle,
    socketSession(send, caller) {
      const inflight = new Map<string, AbortController>();
      let closed = false;
      const reply = (message: WorkspaceSocketHostMessage): void => {
        if (closed) return;
        try {
          send(JSON.stringify(message));
        } catch {
          // the socket went away
        }
      };
      return {
        onMessage(raw) {
          let message: WorkspaceSocketClientMessage;
          try {
            message = JSON.parse(raw) as WorkspaceSocketClientMessage;
          } catch {
            return;
          }
          if (!message || typeof message.id !== 'string') return;
          const id = message.id;
          if (message.op === 'cancel') {
            inflight.get(id)?.abort();
            return;
          }
          if (inflight.has(id)) return reply({ id, t: 'error', code: 'EINVAL', message: 'Duplicate request id' });
          if (inflight.size >= 64) return reply({ id, t: 'error', code: 'ELIMIT', message: 'Too many requests in flight on this socket' });
          const controller = new AbortController();
          inflight.set(id, controller);
          // `id` is the envelope's; a request with an id of its own (bg_read, bg_kill) sends it as `target`.
          const { target, ...rest } = message as WorkspaceSocketClientMessage & { target?: unknown };
          const request = (typeof target === 'string' ? { ...rest, id: target } : message) as WorkspaceRequest;
          handle(request, { signal: controller.signal, onFrame: (frame) => reply({ id, ...frame }), ...(caller ? { caller } : {}) })
            .then(
              (value) => reply({ id, t: 'result', value }),
              (error: unknown) => reply({ id, ...errorFrame(error) }),
            )
            .finally(() => inflight.delete(id));
        },
        close() {
          closed = true;
          for (const controller of inflight.values()) controller.abort();
          inflight.clear();
        },
      };
    },
    async http(body, _req, res, caller) {
      const controller = new AbortController();
      let finished = false;
      res.on('close', () => {
        if (!finished) controller.abort();
      });
      res.writeHead(200, { 'content-type': 'application/x-ndjson', 'cache-control': 'no-store', 'x-accel-buffering': 'no' });
      res.flushHeaders();
      const write = (frame: WorkspaceFrame): void => {
        if (!res.writableEnded && !res.destroyed) res.write(`${JSON.stringify(frame)}\n`);
      };
      try {
        write({ t: 'result', value: await handle(body as WorkspaceRequest, { signal: controller.signal, onFrame: write, ...(caller ? { caller } : {}) }) });
      } catch (error) {
        write(errorFrame(error));
      }
      finished = true;
      res.end();
    },
    dispose: () => env.dispose(),
  };
}

/** A whole number within [min, max], or undefined when none was given. */
function clampInt(value: unknown, min: number, max: number): number | undefined {
  if (typeof value !== 'number' || !Number.isFinite(value)) return undefined;
  return Math.min(max, Math.max(min, Math.trunc(value)));
}
