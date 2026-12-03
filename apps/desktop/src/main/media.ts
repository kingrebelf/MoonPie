/**
 * The media tools in desktop sessions: which generators the server has (`GET /v1/capabilities`, cached for a
 * minute per server and key), the harness media tools an agent gets on top of the built-in ones, and the IPC the
 * transcript cards use to load, open and reveal the files those tools saved into the session's workspace.
 *
 * Every request is made here, in main: the API key never reaches the renderer.
 */
import { shell } from 'electron';
import { promises as fs } from 'node:fs';
import nodePath from 'node:path';
import { HttpMediaProvider, loadMediaTools, type Tool } from '@moonpie/harness';
import { HEADER_INCOGNITO, MODEL_LOADING_MAX_WAIT_MS, abortableSleep, modelLoadingOf, type CapabilitiesResponse } from '@moonpie/shared';
import type { ModelLoadingWait } from '../shared/types.js';
import type { MediaBytes, MediaCapsView, MediaChannel } from '../shared/media.js';
import type { EnvSpec, SessionInfo } from '../shared/types.js';
import { AppError, type AppContext } from './context.js';
import type { EnvManager } from './env-manager.js';
import type { Handlers } from './ipc.js';
import type { ServerAuth } from './server-api.js';
import type { Servers } from './servers.js';

const CAPS_TTL_MS = 60_000;
const MAX_FILE_BYTES = 400 * 1024 * 1024;

const MIME: Record<string, string> = {
  '.png': 'image/png',
  '.jpg': 'image/jpeg',
  '.jpeg': 'image/jpeg',
  '.webp': 'image/webp',
  '.gif': 'image/gif',
  '.svg': 'image/svg+xml',
  '.glb': 'model/gltf-binary',
  '.gltf': 'model/gltf+json',
  '.obj': 'model/obj',
  '.stl': 'model/stl',
  '.ply': 'application/octet-stream',
  '.fbx': 'application/octet-stream',
  '.usdz': 'model/vnd.usdz+zip',
  '.wav': 'audio/wav',
  '.mp3': 'audio/mpeg',
  '.ogg': 'audio/ogg',
  '.opus': 'audio/ogg',
  '.flac': 'audio/flac',
  '.aac': 'audio/aac',
  '.m4a': 'audio/mp4',
  '.mp4': 'video/mp4',
  '.webm': 'video/webm',
  '.mov': 'video/quicktime',
};
export const mimeOf = (path: string): string => MIME[nodePath.extname(path).toLowerCase()] ?? 'application/octet-stream';
/** Only media files are handed to the system to open (never a script or a program). */
const OPENABLE = new Set(Object.keys(MIME));

/* ------------------------------------------------------------- HTTP */

export class GenHttpError extends AppError {
  constructor(
    readonly status: number,
    code: string,
    message: string,
    /** Set when the answer was `503 model_loading`: what loads and when to try again. */
    readonly loading: ReturnType<typeof modelLoadingOf> = null,
  ) {
    super(code, message);
  }
}

/* Requests waiting for a cold model (`503 model_loading` + `Retry-After`): genFetch sends them again by itself, and
 * the renderer is told (a "Loading <model>, ~N s" pill with a way to stop waiting). */
const loadingWaits = new Map<number, ModelLoadingWait & { stop: AbortController }>();
let loadingSeq = 0;
let loadingReporter: ((waits: ModelLoadingWait[]) => void) | null = null;
const reportLoading = (): void => loadingReporter?.([...loadingWaits.values()].map(({ stop: _stop, ...w }) => w));

/** Where the list of waits goes (main/index.ts: an app event to the window). */
export function setModelLoadingReporter(fn: ((waits: ModelLoadingWait[]) => void) | null): void {
  loadingReporter = fn;
}

/** "Stop waiting": every waiting request fails with the server's own "model loading" answer. */
export function stopModelLoadingWaits(): number {
  const n = loadingWaits.size;
  for (const w of loadingWaits.values()) w.stop.abort();
  return n;
}

/**
 * One request to a Moon-Pie server with the key in the header. Throws `GenHttpError` for an error answer. A cold
 * model's `503 model_loading` is retried as the server's `Retry-After` says, for up to 10 minutes (each try gets
 * the full `timeoutMs`), unless `signal` aborts or the user stops waiting.
 */
export async function genFetch(auth: ServerAuth, path: string, init: { method?: string; json?: unknown; body?: BodyInit; headers?: Record<string, string>; timeoutMs?: number; signal?: AbortSignal; maxLoadingWaitMs?: number } = {}): Promise<Response> {
  const started = Date.now();
  let waitId: number | null = null;
  try {
    for (let attempt = 1; ; attempt++) {
      try {
        return await genFetchOnce(auth, path, init);
      } catch (err) {
        if (!(err instanceof GenHttpError) || !err.loading) throw err;
        const info = err.loading;
        if (Date.now() - started + info.retryAfterS * 1000 > (init.maxLoadingWaitMs ?? MODEL_LOADING_MAX_WAIT_MS)) throw err;
        const now = Date.now();
        const stop = (waitId !== null ? loadingWaits.get(waitId)?.stop : undefined) ?? new AbortController();
        waitId ??= ++loadingSeq;
        loadingWaits.set(waitId, { id: waitId, path, model: info.model, etaS: info.etaS, message: info.message, startedAt: started, estimatedAt: now, nextTryAt: now + info.retryAfterS * 1000, attempt, stop });
        reportLoading();
        try {
          await abortableSleep(info.retryAfterS * 1000, init.signal ? AbortSignal.any([init.signal, stop.signal]) : stop.signal);
        } catch {
          if (init.signal?.aborted) throw new GenHttpError(0, 'aborted', 'Cancelled.');
          throw err;
        }
      }
    }
  } finally {
    if (waitId !== null && loadingWaits.delete(waitId)) reportLoading();
  }
}

async function genFetchOnce(auth: ServerAuth, path: string, init: { method?: string; json?: unknown; body?: BodyInit; headers?: Record<string, string>; timeoutMs?: number; signal?: AbortSignal }): Promise<Response> {
  const url = `${auth.url.replace(/\/+$/, '')}${path}`;
  const headers: Record<string, string> = { 'user-agent': 'moonpie-desktop', ...(auth.headers ?? {}), ...(init.headers ?? {}) };
  if (auth.apiKey) headers.authorization = `Bearer ${auth.apiKey}`;
  let body = init.body;
  if (init.json !== undefined) {
    headers['content-type'] = 'application/json';
    body = JSON.stringify(init.json);
  }
  const timeout = AbortSignal.timeout(init.timeoutMs ?? 20_000);
  let res: Response;
  try {
    res = await fetch(url, { method: init.method ?? (body !== undefined ? 'POST' : 'GET'), headers, body, redirect: 'error', signal: init.signal ? AbortSignal.any([init.signal, timeout]) : timeout });
  } catch (err) {
    const e = err as { name?: string; cause?: { code?: string } };
    if (e?.name === 'TimeoutError') throw new GenHttpError(0, 'timeout', 'The server did not answer in time.');
    if (e?.name === 'AbortError') throw new GenHttpError(0, 'aborted', 'Cancelled.');
    throw new GenHttpError(0, 'unreachable', e?.cause?.code === 'ECONNREFUSED' ? 'The server refused the connection.' : 'The server could not be reached.');
  }
  if (!res.ok) {
    let code = `http_${res.status}`;
    let message = `The server answered ${res.status}.`;
    let loading: ReturnType<typeof modelLoadingOf> = null;
    try {
      const j = (await res.json()) as { error?: { code?: string; message?: string } | string; detail?: string; message?: string };
      const retry = Number(res.headers.get('retry-after'));
      loading = modelLoadingOf(res.status, j, Number.isFinite(retry) && retry >= 0 ? retry : null);
      if (j && typeof j.error === 'object' && j.error) {
        if (j.error.code) code = String(j.error.code);
        if (j.error.message) message = String(j.error.message);
      } else if (typeof j?.error === 'string') message = j.error;
      else if (typeof j?.detail === 'string') message = j.detail;
      else if (typeof j?.message === 'string') message = j.message;
    } catch {
      /* not JSON */
    }
    throw new GenHttpError(res.status, code, message, loading);
  }
  return res;
}

export async function genJson<T>(auth: ServerAuth, path: string, init: Parameters<typeof genFetch>[2] = {}): Promise<T> {
  const res = await genFetch(auth, path, init);
  return (await res.json()) as T;
}

/* ---------------------------------------------------------- service */

export interface MediaDeps {
  ctx: AppContext;
  servers: Servers;
  envs: EnvManager;
  sessions: () => SessionInfo[];
}

interface CapsEntry {
  key: string;
  view: MediaCapsView;
  pending: Promise<MediaCapsView> | null;
}

export class MediaService {
  private readonly caps = new Map<string, CapsEntry>();
  private readonly tools = new Map<string, { at: number; tools: Promise<Tool[]> }>();
  private timer: NodeJS.Timeout | null = null;

  constructor(private readonly deps: MediaDeps) {}

  /** Keep the active server's capabilities warm (and notice a server change) while the app runs. */
  start(): void {
    this.timer = setInterval(() => void this.capabilities(null, true).catch(() => {}), CAPS_TTL_MS);
    this.timer.unref?.();
  }

  dispose(): void {
    if (this.timer) clearInterval(this.timer);
    this.timer = null;
  }

  private serverId(serverId: string | null | undefined): string | null {
    return serverId ?? this.deps.ctx.settings.value.activeServerId ?? null;
  }

  private authOf(serverId: string | null): ServerAuth | null {
    try {
      return serverId ? this.deps.servers.auth(serverId) : this.deps.servers.auth(null);
    } catch {
      return null;
    }
  }

  private keyOf(auth: ServerAuth): string {
    return `${auth.url}|${auth.apiKey?.slice(-10) ?? ''}`;
  }

  /** Capabilities of a server, from the cache when younger than a minute. Never throws. */
  async capabilities(serverId?: string | null, refresh = false): Promise<MediaCapsView> {
    const id = this.serverId(serverId);
    const auth = this.authOf(id);
    if (!auth) return { connected: false, serverId: id, caps: null, error: 'No Moon-Pie server is set up.', reason: 'no_server', fetchedAt: Date.now() };
    const key = this.keyOf(auth);
    const entry = this.caps.get(id ?? '');
    if (entry && entry.key === key) {
      if (entry.pending) return entry.pending;
      if (!refresh && Date.now() - entry.view.fetchedAt < CAPS_TTL_MS) return entry.view;
    }
    const pending = this.fetchCaps(auth, id);
    const next: CapsEntry = { key, view: entry?.key === key ? entry.view : { connected: true, serverId: id, caps: null, error: null, reason: null, fetchedAt: 0 }, pending };
    this.caps.set(id ?? '', next);
    try {
      next.view = await pending;
      return next.view;
    } finally {
      next.pending = null;
    }
  }

  private async fetchCaps(auth: ServerAuth, serverId: string | null): Promise<MediaCapsView> {
    const base = { connected: true, serverId, fetchedAt: Date.now() };
    try {
      const caps = await genJson<CapabilitiesResponse>(auth, '/v1/capabilities', { timeoutMs: 8000 });
      if (!caps || !Array.isArray(caps.generators)) return { ...base, caps: null, error: 'The server sent an unexpected answer.', reason: 'no_route' };
      return { ...base, caps, error: null, reason: null };
    } catch (err) {
      const e = err as GenHttpError;
      const reason: MediaCapsView['reason'] = e.status === 403 ? 'no_scope' : e.status === 401 ? 'bad_key' : e.status === 404 || e.status === 405 || e.status === 501 ? 'no_route' : 'unreachable';
      const error =
        reason === 'no_scope'
          ? 'This key has no generator scope (images, 3d, sound, video, voice or avatar).'
          : reason === 'no_route'
            ? 'This server has no generators (no /v1/capabilities).'
            : reason === 'bad_key'
              ? 'The server did not accept the key.'
              : (e.message ?? 'The server could not be reached.');
      return { ...base, caps: null, error, reason };
    }
  }

  /**
   * The media tools for an agent that talks to `serverId`: only what the server has and the key may use, nothing
   * when there is no server, no generator scope or no route. Cached for a minute; never blocks an agent for long.
   */
  async toolsFor(serverId: string | null, incognito?: string | null): Promise<Tool[]> {
    const id = this.serverId(serverId);
    const auth = this.authOf(id);
    if (!auth) return [];
    // An incognito session gets tools of its own whose every call carries its incognito header (never cached).
    if (incognito) return this.loadTools(auth, id, { [HEADER_INCOGNITO]: incognito }).catch(() => []);
    const key = this.keyOf(auth);
    const hit = this.tools.get(key);
    if (hit && Date.now() - hit.at < CAPS_TTL_MS) return hit.tools;
    const tools = (async () => {
      try {
        const loaded = await this.loadTools(auth, id);
        if (!loaded.length) this.tools.delete(key);
        return loaded;
      } catch (err) {
        this.deps.ctx.log('warn', 'media: could not load the media tools', err);
        this.tools.delete(key);
        return [];
      }
    })();
    this.tools.set(key, { at: Date.now(), tools });
    return tools;
  }

  /** Load the media tools from a server; [] when it does not answer within 8 s. */
  private async loadTools(auth: ServerAuth, id: string | null, headers?: Record<string, string>): Promise<Tool[]> {
    const provider = new HttpMediaProvider({ baseUrl: auth.url, ...(auth.apiKey ? { apiKey: auth.apiKey } : {}), userAgent: 'moonpie-desktop', ...(headers ? { headers } : {}) });
    const loaded = await Promise.race([loadMediaTools(provider), new Promise<null>((r) => setTimeout(() => r(null), 8000).unref?.())]);
    if (!loaded) return [];
    if (loaded.capabilities) this.caps.set(id ?? '', { key: this.keyOf(auth), view: { connected: true, serverId: id, caps: loaded.capabilities, error: null, reason: null, fetchedAt: Date.now() }, pending: null });
    if (loaded.tools.length && !headers) this.deps.ctx.log('info', `media: ${loaded.tools.length} media tool(s) for ${auth.url}`);
    return loaded.tools;
  }

  /* ---- workspace files */

  private sessionSpec(sessionId: string): EnvSpec {
    const s = this.deps.sessions().find((x) => x.id === sessionId);
    if (!s) throw new AppError('not_found', 'That session no longer exists.');
    return s.env;
  }

  /** Where a workspace file is: `sessionId` (any environment) or a local `cwd` (fleet tasks; `media/` only). */
  private where(req: { sessionId?: string | undefined; cwd?: string | undefined; path: string }): EnvSpec {
    if (req.sessionId) return this.sessionSpec(req.sessionId);
    if (req.cwd && nodePath.isAbsolute(req.cwd) && req.path.startsWith('media/')) return { kind: 'local', cwd: req.cwd };
    throw new AppError('invalid_request', 'No workspace for that file.');
  }

  /** Absolute path of a local workspace file, refusing anything that resolves outside the workspace. */
  private async localPath(cwd: string, rel: string): Promise<string> {
    const root = await fs.realpath(cwd).catch(() => nodePath.resolve(cwd));
    const abs = nodePath.resolve(root, rel);
    const real = await fs.realpath(abs).catch(() => abs);
    if (real !== root && !real.startsWith(root + nodePath.sep)) throw new AppError('forbidden', 'That file is outside the workspace.');
    return real;
  }

  async readFile(req: { sessionId?: string | undefined; cwd?: string | undefined; path: string }): Promise<MediaBytes> {
    const spec = this.where(req);
    const name = req.path.split('/').pop() ?? req.path;
    // A container workspace's files are in a folder on this computer (bind-mounted into the container).
    if (spec.kind === 'local' || spec.kind === 'container') {
      const abs = await this.localPath(spec.cwd, req.path);
      const st = await fs.stat(abs).catch(() => null);
      if (!st?.isFile()) throw new AppError('not_found', `${req.path} is not in the workspace any more.`);
      if (st.size > MAX_FILE_BYTES) throw new AppError('too_large', `${req.path} is too large to show here.`);
      return { mime: mimeOf(abs), data: new Uint8Array(await fs.readFile(abs)), name };
    }
    const lease = await this.deps.envs.acquire(spec);
    try {
      const abs = lease.env.resolve(req.path);
      const st = await lease.env.stat(abs);
      if (!st) throw new AppError('not_found', `${req.path} is not in the workspace any more.`);
      if (typeof st.size === 'number' && st.size > MAX_FILE_BYTES) throw new AppError('too_large', `${req.path} is too large to show here.`);
      return { mime: mimeOf(abs), data: await lease.env.readFile(abs), name };
    } finally {
      await lease.release();
    }
  }

  async open(req: { sessionId?: string | undefined; cwd?: string | undefined; path: string; reveal?: boolean | undefined }): Promise<boolean> {
    const spec = this.where(req);
    if (spec.kind !== 'local' && spec.kind !== 'container') throw new AppError('not_local', 'The file is on another machine: it can be opened only where the agent works.');
    const abs = await this.localPath(spec.cwd, req.path);
    const st = await fs.stat(abs).catch(() => null);
    if (!st?.isFile()) throw new AppError('not_found', `${req.path} is not in the workspace any more.`);
    if (req.reveal) {
      shell.showItemInFolder(abs);
      return true;
    }
    if (!OPENABLE.has(nodePath.extname(abs).toLowerCase())) throw new AppError('forbidden', 'Only pictures, sounds, videos and 3D models are opened from here.');
    return (await shell.openPath(abs)) === '';
  }

  /** Write a file into a session's workspace, under a name that is not taken yet. Returns the relative path. */
  async writeToSession(sessionId: string, dir: string, stem: string, ext: string, data: Uint8Array): Promise<{ path: string; absPath: string }> {
    const spec = this.sessionSpec(sessionId);
    const lease = await this.deps.envs.acquire(spec);
    try {
      const env = lease.env;
      const folder = env.resolve(dir);
      await env.mkdir(folder, { recursive: true });
      for (let n = 1; n < 1000; n++) {
        const file = `${stem}${n > 1 ? `-${n}` : ''}.${ext}`;
        const abs = env.path.join(folder, file);
        if (await env.stat(abs)) continue;
        await env.writeFile(abs, data);
        return { path: `${dir}/${file}`, absPath: abs };
      }
      throw new AppError('exists', 'Too many files with that name.');
    } finally {
      await lease.release();
    }
  }

  async cancelJob(serverId: string | null | undefined, jobId: string): Promise<boolean> {
    const auth = this.authOf(this.serverId(serverId));
    if (!auth) throw new AppError('no_server', 'No Moon-Pie server is set up.');
    await genFetch(auth, `/v1/jobs/${encodeURIComponent(jobId)}/cancel`, { method: 'POST', json: {} });
    return true;
  }

  handlers(): Pick<Handlers, Extract<MediaChannel, `media.${string}`>> {
    return {
      'media.capabilities': (req) => this.capabilities(req?.serverId ?? null, req?.refresh ?? false),
      'media.readFile': (req) => this.readFile(req),
      'media.open': (req) => this.open(req),
      'media.cancelJob': ({ serverId, jobId }) => this.cancelJob(serverId, jobId),
    };
  }
}
