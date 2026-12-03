import { z } from 'zod';
import type { IncomingMessage } from 'node:http';
import type { Duplex, Readable } from 'node:stream';
import { WebSocketServer, type WebSocket } from 'ws';
import {
  FileWriteSchema, FleetCreateSchema, PermissionAnswerSchema, ProjectCreateSchema, ProjectHooksUpdateSchema, ProjectUpdateSchema, QuestionAnswerSchema, ROUTES,
  SessionCreateSchema, SessionMessageSchema, SessionPatchSchema, SessionSocketCommandSchema, WS_KEY_PROTOCOL_PREFIX, WS_PROTOCOL, mergeAgentProfiles,
  type AgentStreamEvent, type AgentsConfig, type AgentsInfo, type Fleet, type Profile, type ProjectEgress, type ProjectHooks, type Scope, type SessionMessageResult,
  type SessionSocketAck,
} from '@moonpie/shared';
import { authorize } from '../auth/guard.js';
import { principalActor, principalAllows, type Principal } from '../auth/principal.js';
import { credentialWatch, REVALIDATE_MS } from '../auth/revalidate.js';
import type { AppContext } from '../context.js';
import { clientAddress } from '../http/client-ip.js';
import { ApiError, badRequest, errorBody, notFound, toApiError } from '../http/errors.js';
import type { ProfileSelector, RouteContext, RouteDef } from '../http/registry.js';
import { checkpointRoutes } from './checkpoints.js';
import { maxModeFor, modeAllowed, seesAll } from './config.js';
import { SandboxedEnvironment } from './environment.js';
import type { FleetManager } from './fleets.js';
import { fileError, type ProjectService } from './projects.js';
import type { ProjectHooksStore } from './project-hooks.js';
import type { EgressStats } from './egress-proxy.js';
import type { Sandbox } from './sandbox.js';
import { identityOf, type RunSlots, type SessionManager } from './sessions.js';
import type { AgentStore, ProjectRow, SessionRow } from './store.js';
import { templateInfo } from './templates.js';
import { createProjectWorkspace, type ProjectWorkspace, type WorkspaceCaller } from './workspace.js';
import { ArchiveSlots } from './zip.js';

export interface AgentRoutesDeps {
  ctx: AppContext;
  store: AgentStore;
  config: () => AgentsConfig;
  sandbox: () => Sandbox;
  projects: ProjectService;
  sessions: SessionManager;
  fleets: FleetManager;
  slots: RunSlots;
  /** Project hooks (docs/HOOKS.md). Absent: the hooks routes answer 404. */
  hooks?: ProjectHooksStore;
  /** Test hook: how often open streams re-check their credential. Default {@link REVALIDATE_MS}. */
  revalidateMs?: number;
  /** Egress proxy counters of a project (SEC-F08). Absent: the route answers zeros. */
  egressStats?: (projectId: string) => EgressStats;
}

const MB = 1024 * 1024;
/** How often an open event stream or WebSocket re-checks its credential (it is also checked on every frame received). */
export { REVALIDATE_MS } from '../auth/revalidate.js';
/** What `GET /api/projects/{id}/hooks` shows instead of a hook's command to someone who may not manage the project. */
export const HIDDEN_HOOK_COMMAND = '(hidden: only the project owner or an admin can see hook commands)';

function params(rc: RouteContext): Record<string, string> {
  return (rc.req.params ?? {}) as Record<string, string>;
}

function query(rc: RouteContext): Record<string, string | undefined> {
  return (rc.req.query ?? {}) as Record<string, string | undefined>;
}

function flag(value: string | undefined): boolean {
  return value === '1' || value === 'true';
}

function principalOf(rc: RouteContext): Principal {
  if (!rc.principal) throw new ApiError(401, 'unauthorized', 'missing or wrong API key');
  return rc.principal;
}

/** The body of an upload: Fastify hands JSON as an object, text as a string and everything else as a Buffer. */
function rawBody(rc: RouteContext): Buffer {
  const body: unknown = rc.req.body;
  if (Buffer.isBuffer(body)) return body;
  if (typeof body === 'string') return Buffer.from(body, 'utf8');
  if (body === undefined || body === null) return Buffer.alloc(0);
  return Buffer.from(JSON.stringify(body), 'utf8');
}

function attachment(name: string): string {
  const ascii = name.replace(/[^\x20-\x7e]|["\\]/g, '_');
  return `attachment; filename="${ascii}"; filename*=UTF-8''${encodeURIComponent(name)}`;
}

/** A server-sent event stream on a hijacked response. */
function openSse(rc: RouteContext): { send(event: string, data: unknown, id?: number): void; close(): void; onClose(fn: () => void): void } {
  const raw = rc.reply.raw;
  rc.reply.hijack();
  raw.writeHead(200, { 'Content-Type': 'text/event-stream; charset=utf-8', 'Cache-Control': 'no-cache, no-store', Connection: 'keep-alive', 'X-Accel-Buffering': 'no' });
  raw.flushHeaders();
  raw.write(': connected\n\n');
  const heartbeat = setInterval(() => {
    if (!raw.writableEnded) raw.write(': hb\n\n');
  }, 15_000);
  heartbeat.unref();
  const closers: (() => void)[] = [];
  let closed = false;
  const close = (): void => {
    if (closed) return;
    closed = true;
    clearInterval(heartbeat);
    for (const fn of closers) fn();
    if (!raw.writableEnded) raw.end();
  };
  raw.once('close', close);
  return {
    send(event, data, id) {
      if (closed || raw.writableEnded) return;
      raw.write(`${id !== undefined ? `id: ${id}\n` : ''}event: ${event}\ndata: ${JSON.stringify(data)}\n\n`);
    },
    close,
    onClose: (fn) => void closers.push(fn),
  };
}

/** Keeps one workspace (environment + protocol host) per project while clients use it. */
class WorkspaceRegistry {
  private readonly open = new Map<string, { workspace: ProjectWorkspace; sockets: number; lastUsed: number }>();
  private readonly timer: NodeJS.Timeout;

  constructor(private readonly deps: AgentRoutesDeps) {
    this.timer = setInterval(() => void this.sweep(), 60_000);
    this.timer.unref();
  }

  get(project: ProjectRow): { workspace: ProjectWorkspace; sockets: number; lastUsed: number } {
    let entry = this.open.get(project.id);
    if (!entry) {
      const { projects, config, sandbox } = this.deps;
      const env = new SandboxedEnvironment({
        id: `workspace:${project.id}`,
        projectDir: projects.dir(project.id),
        sandbox: sandbox(),
        fs: projects.fs(project.id),
        network: () => (projects.get(project.id) ?? project).network,
        limits: () => config().sandbox.limits,
        maxFileBytes: () => config().projects.max_file_bytes,
        quota: () => projects.quotaState(project.id),
        touched: () => projects.touched(project.id),
        watch: (environment, attached) => projects.watch(project.id, environment, attached),
      });
      entry = { workspace: createProjectWorkspace({ env, execEnabled: () => sandbox().info.exec_available, maxFileBytes: () => config().projects.max_file_bytes }), sockets: 0, lastUsed: Date.now() };
      this.open.set(project.id, entry);
    }
    entry.lastUsed = Date.now();
    return entry;
  }

  private async sweep(): Promise<void> {
    for (const [id, entry] of this.open) {
      if (entry.sockets === 0 && Date.now() - entry.lastUsed > 600_000) {
        this.open.delete(id);
        await entry.workspace.dispose();
      }
    }
  }

  async close(projectId?: string): Promise<void> {
    for (const [id, entry] of this.open) {
      if (projectId && id !== projectId) continue;
      this.open.delete(id);
      await entry.workspace.dispose().catch(() => undefined);
    }
    if (!projectId) clearInterval(this.timer);
  }
}

export interface AgentHttp {
  routes: RouteDef[];
  upgrade: (req: IncomingMessage, socket: Duplex, head: Buffer, profile: Profile) => void;
  closeProject(projectId: string): Promise<void>;
  stop(): Promise<void>;
}

export function agentRoutes(deps: AgentRoutesDeps, profiles: readonly ProfileSelector[]): AgentHttp {
  const { ctx, projects, sessions, fleets, store } = deps;
  const workspaces = new WorkspaceRegistry(deps);
  const archiveSlots = new ArchiveSlots();
  const streams = new Set<() => void>();
  const sockets = new Set<WebSocket>();
  const workspaceSockets = new Map<WebSocket, string>();
  const wss = new WebSocketServer({
    noServer: true,
    maxPayload: 96 * MB,
    handleProtocols: (protocols) => (protocols.has(WS_PROTOCOL) ? WS_PROTOCOL : false),
  });

  const audit = (rc: RouteContext, action: string, target: string, detail: Record<string, unknown> = {}): void =>
    ctx.audit.record({ action, actor: rc.principal, target, ip: rc.client.ip, detail });

  const sessionCount = (projectId: string): number => store.countSessions(projectId);

  /** A session the principal may see; with `control`, one it may drive (its owner, or an admin). */
  const sessionFor = (principal: Principal, id: string, control = false): SessionRow => {
    const row = /^ses_[A-Za-z0-9]{6,40}$/.test(id) ? sessions.row(id) : null;
    if (!row) throw notFound('no such session');
    const own = row.owner === principalActor(principal);
    const project = projects.get(row.project_id);
    // Sessions of a project in the trash come back with the project, not before.
    if (!project || project.deleted_at !== null) throw notFound('no such session');
    // Owning the session is not enough: a key removed from the project's `shared_with` loses its sessions too.
    const visible = seesAll(principal) || projects.canSee(principal, project);
    if (!visible) throw notFound('no such session');
    if (control && !own && !seesAll(principal)) throw new ApiError(403, 'forbidden', 'only the owner of this session (or an admin) may control it');
    return row;
  };

  // The credential behind a long-lived stream, as it stands now (../auth/revalidate.ts). Open event streams and
  // WebSockets check it on every frame and every REVALIDATE_MS, and close.
  const { revalidate, watchCredential } = credentialWatch(ctx, deps.revalidateMs ?? REVALIDATE_MS);

  const info = (principal: Principal): AgentsInfo => {
    const config = deps.config();
    const owner = principalActor(principal);
    return {
      sandbox: deps.sandbox().info,
      policy: {
        max_mode: maxModeFor(config, principal),
        default_mode: config.sessions.default_mode,
        max_turns: config.sessions.max_turns,
        max_concurrent: config.sessions.max_concurrent_per_key,
        max_projects: config.projects.max_per_key,
        project_max_bytes: config.projects.max_bytes,
        project_max_files: config.projects.max_files,
        max_file_bytes: config.projects.max_file_bytes,
        fleet_max_tasks: config.fleets.max_tasks,
        fleet_max_concurrency: config.fleets.max_concurrency,
        git_clone: config.projects.git.enabled && deps.sandbox().network('egress') !== 'none',
        web_tools: ctx.config.settings.web_tools.enabled,
      },
      tools: sessions.toolNames(),
      agent_profiles: mergeAgentProfiles(config.sessions.profiles, { builtins: config.sessions.builtin_profiles }).map((p) => ({
        name: p.name,
        description: p.description,
        model: p.model || null,
        permission_mode: p.permission_mode,
        tools: p.tools?.length ? p.tools : null,
        max_turns: p.max_turns ?? null,
      })),
      templates: templateInfo(),
      running: { mine: deps.slots.running(owner), server: deps.slots.running() },
    };
  };

  const projectsScope = { scope: 'projects' as Scope };
  const agentsScope = { scope: 'agents' as Scope };
  const maxFile = (): number => deps.config().projects.max_file_bytes;
  const wild = (rc: RouteContext): string => {
    const path = params(rc)['*'] ?? '';
    if (path.includes('\0')) throw badRequest('invalid path', 'path');
    return path;
  };
  const files = async <T>(work: () => Promise<T>): Promise<T> => {
    try {
      return await work();
    } catch (error) {
      throw fileError(error);
    }
  };

  const routes: RouteDef[] = [
    { method: 'GET', path: ROUTES.agentsInfo, profiles, auth: agentsScope, handler: (rc) => info(principalOf(rc)) },

    // ---- projects ----
    {
      method: 'GET', path: ROUTES.projects, profiles, auth: projectsScope,
      handler: (rc) => ({ projects: projects.list(principalOf(rc), { trash: flag(query(rc).trash) }) }),
    },
    { method: 'GET', path: ROUTES.projectTemplates, profiles, auth: projectsScope, handler: () => ({ templates: templateInfo() }) },
    {
      method: 'POST', path: ROUTES.projects, profiles, auth: projectsScope,
      handler: async (rc) => {
        const input = ProjectCreateSchema.parse(rc.req.body ?? {});
        const project = await projects.create(principalOf(rc), input);
        audit(rc, 'project.create', project.id, { name: project.name, origin: project.origin.type });
        void rc.reply.code(201);
        return projects.toApi(project, 0, true);
      },
    },
    {
      method: 'GET', path: ROUTES.project, profiles, auth: projectsScope,
      handler: (rc) => {
        const principal = principalOf(rc);
        const project = projects.require(principal, params(rc).id ?? '', { trash: flag(query(rc).trash) });
        return projects.toApi(project, sessionCount(project.id), projects.canManage(principal, project));
      },
    },
    {
      method: 'PATCH', path: ROUTES.project, profiles, auth: projectsScope,
      handler: (rc) => {
        const principal = principalOf(rc);
        const project = projects.require(principal, params(rc).id ?? '', { manage: true });
        const patch = ProjectUpdateSchema.parse(rc.req.body ?? {});
        const next = projects.update(principal, project, patch);
        // Keys taken out of `shared_with` lose the project now: their running sessions and fleet tasks stop.
        const removed = project.shared_with.filter((id) => !next.shared_with.includes(id));
        if (removed.length > 0) sessions.revokeKeys(project.id, removed);
        audit(rc, 'project.update', project.id, { fields: Object.keys(patch) });
        return projects.toApi(next, sessionCount(project.id), true);
      },
    },
    // ---- hooks (docs/HOOKS.md): anyone who sees the project reads them; only its managers change them ----
    {
      method: 'GET', path: ROUTES.projectHooks, profiles, auth: projectsScope,
      handler: (rc): ProjectHooks => {
        const principal = principalOf(rc);
        const project = projects.require(principal, params(rc).id ?? '');
        if (!deps.hooks) throw notFound('hooks are not available on this server');
        const stored = deps.hooks.get(project.id);
        // The commands may hold paths, hosts or tokens of the owner: a key the project is shared with sees that hooks
        // exist and when they run, not what they run.
        const hooks = projects.canManage(principal, project) ? stored.hooks : stored.hooks.map((hook) => ({ ...hook, command: HIDDEN_HOOK_COMMAND }));
        return { project_id: project.id, ...stored, hooks, exec_available: deps.sandbox().info.exec_available };
      },
    },
    {
      method: 'PUT', path: ROUTES.projectHooks, profiles, auth: projectsScope,
      handler: (rc): ProjectHooks => {
        const project = projects.require(principalOf(rc), params(rc).id ?? '', { manage: true });
        if (!deps.hooks) throw notFound('hooks are not available on this server');
        const { hooks } = ProjectHooksUpdateSchema.parse(rc.req.body ?? {});
        deps.hooks.set(project.id, hooks);
        audit(rc, 'project.hooks', project.id, { count: hooks.length, events: [...new Set(hooks.map((h) => h.event))] });
        return { project_id: project.id, ...deps.hooks.get(project.id), exec_available: deps.sandbox().info.exec_available };
      },
    },
    {
      method: 'DELETE', path: ROUTES.project, profiles, auth: projectsScope,
      handler: async (rc) => {
        const project = projects.require(principalOf(rc), params(rc).id ?? '', { manage: true });
        await closeProject(project.id);
        await projects.trash(project);
        audit(rc, 'project.delete', project.id, { name: project.name });
        return { deleted: true, purge_after_days: deps.config().projects.trash_retention_days };
      },
    },
    {
      method: 'POST', path: ROUTES.projectRestore, profiles, auth: projectsScope,
      handler: (rc) => {
        const principal = principalOf(rc);
        const project = projects.require(principal, params(rc).id ?? '', { manage: true, trash: true });
        const restored = projects.restore(principal, project);
        audit(rc, 'project.restore', project.id);
        return projects.toApi(restored, sessionCount(project.id), true);
      },
    },

    // ---- files ----
    {
      method: 'GET', path: ROUTES.projectTree, profiles, auth: projectsScope,
      handler: (rc) => {
        const project = projects.require(principalOf(rc), params(rc).id ?? '');
        const q = query(rc);
        return files(() => projects.tree(project.id, q.path ?? '', q.depth === undefined ? 2 : Number(q.depth) || 0));
      },
    },
    {
      method: 'GET', path: ROUTES.projectFiles, profiles, auth: projectsScope,
      handler: async (rc) => {
        const project = projects.require(principalOf(rc), params(rc).id ?? '');
        const path = wild(rc);
        if (!flag(query(rc).raw)) return files(() => projects.read(project.id, path));
        const file = await files(() => projects.openRaw(project.id, path));
        const raw = rc.reply.raw;
        rc.reply.hijack();
        // Never a type a browser would render: project files are untrusted content.
        raw.writeHead(200, { 'Content-Type': 'application/octet-stream', 'Content-Length': file.size, 'Content-Disposition': attachment(file.name), 'Last-Modified': new Date(file.mtimeMs).toUTCString() });
        const stream = file.handle.createReadStream({ start: 0, end: Math.max(0, file.size - 1), autoClose: true });
        if (file.size === 0) {
          await file.handle.close();
          raw.end();
          return undefined;
        }
        stream.on('error', () => raw.destroy());
        raw.on('close', () => stream.destroy());
        stream.pipe(raw);
        return undefined;
      },
    },
    {
      method: 'PUT', path: ROUTES.projectFiles, profiles, auth: projectsScope, bodyLimit: 96 * MB,
      handler: async (rc) => {
        const project = projects.require(principalOf(rc), params(rc).id ?? '');
        const type = String(rc.req.headers['content-type'] ?? '').toLowerCase();
        let data: Buffer;
        let ifModifiedAt: number | undefined;
        if (type.startsWith('application/json')) {
          const body = FileWriteSchema.parse(rc.req.body ?? {});
          data = Buffer.from(body.content, body.encoding === 'base64' ? 'base64' : 'utf8');
          ifModifiedAt = body.if_modified_at;
        } else {
          data = rawBody(rc);
        }
        if (data.length > maxFile()) throw new ApiError(413, 'payload_too_large', `a single file may be at most ${maxFile()} bytes`);
        const result = await files(() => projects.write(project.id, wild(rc), data, ifModifiedAt));
        if (result.created) void rc.reply.code(201);
        return result;
      },
    },
    {
      method: 'DELETE', path: ROUTES.projectFiles, profiles, auth: projectsScope,
      handler: async (rc) => {
        const project = projects.require(principalOf(rc), params(rc).id ?? '');
        const removed = await files(() => projects.remove(project.id, wild(rc), flag(query(rc).recursive)));
        if (!removed) throw notFound('no such file or directory');
        return { deleted: true };
      },
    },
    {
      method: 'POST', path: ROUTES.projectUpload, profiles, auth: projectsScope, bodyLimit: 512 * MB,
      handler: async (rc) => {
        const project = projects.require(principalOf(rc), params(rc).id ?? '');
        const body = rawBody(rc);
        if (body.length === 0) throw badRequest('send a zip archive as the request body (Content-Type: application/zip)');
        const result = await files(() => projects.upload(project.id, body, query(rc).path ?? ''));
        audit(rc, 'project.upload', project.id, { files: result.files, bytes: result.bytes, skipped: result.skipped.length });
        return result;
      },
    },
    {
      method: 'GET', path: ROUTES.projectArchive, profiles, auth: projectsScope,
      handler: async (rc) => {
        const principal = principalOf(rc);
        const project = projects.require(principal, params(rc).id ?? '');
        const release = archiveSlots.take(principalActor(principal));
        if (!release) throw new ApiError(429, 'rate_limited', 'an archive for this credential is still being made; wait for it to finish', { retryAfterS: 10 });
        let zip: Readable;
        try {
          zip = await files(() => projects.archive(project.id, { includeSessions: flag(query(rc).sessions) }));
        } catch (error) {
          release();
          throw error;
        }
        zip.once('close', release);
        void rc.reply.header('Content-Type', 'application/zip').header('Content-Disposition', attachment(`${project.name.replace(/[^\w.-]+/g, '-') || project.id}.zip`));
        return rc.reply.send(zip);
      },
    },

    {
      method: 'GET', path: ROUTES.projectEgress, profiles, auth: projectsScope,
      handler: (rc): ProjectEgress => {
        const principal = principalOf(rc);
        const project = projects.require(principal, params(rc).id ?? '');
        const stats = deps.egressStats?.(project.id) ?? { connections: 0, refused: 0, bytes_up: 0, bytes_down: 0, last_at: null, refused_hosts: [] };
        return { project_id: project.id, allow_list: deps.config().sandbox.egress_hosts, ...stats };
      },
    },

    // ---- remote workspace over HTTP (the WebSocket mapping is in `upgrade`) ----
    {
      method: 'POST', path: ROUTES.projectWorkspaceRpc, profiles, auth: projectsScope, bodyLimit: 96 * MB,
      handler: async (rc) => {
        if (!deps.config().workspace.enabled) throw notFound('the remote workspace is turned off on this server');
        const project = projects.require(principalOf(rc), params(rc).id ?? '');
        const entry = workspaces.get(project);
        rc.reply.hijack();
        await entry.workspace.http(rc.req.body, rc.req.raw, rc.reply.raw, workspaceCaller(principalOf(rc)));
        entry.lastUsed = Date.now();
        return undefined;
      },
    },

    // ---- sessions ----
    {
      method: 'POST', path: ROUTES.projectSessions, profiles, auth: agentsScope,
      handler: async (rc) => {
        const principal = principalOf(rc);
        const project = projects.require(principal, params(rc).id ?? '');
        const input = SessionCreateSchema.parse(rc.req.body ?? {});
        const resolved = sessions.resolveOptions(principal, input);
        const incognito = input.incognito === true || !!rc.incognito;
        if (incognito) {
          if (!ctx.incognito.enabled) throw new ApiError(403, 'incognito_disabled', 'incognito is turned off on this server (settings.incognito.enabled)');
          if (resolved.options.type === 'orchestrator' || (resolved.options.swarm && resolved.options.swarm.mode !== 'off')) {
            throw new ApiError(400, 'invalid_request', 'an incognito session cannot be an orchestrator or run a swarm (their workers keep transcripts)');
          }
          resolved.options = { ...resolved.options, incognito: true, incognito_session: rc.incognito?.session ?? null };
        }
        // An incognito session's title is not taken from the caller (it could hold the prompt).
        const row = sessions.create(identityOf(principal), project, resolved, { title: incognito ? 'Incognito session' : input.title });
        audit(rc, 'session.create', row.id, { project: project.id, model: row.model, mode: row.permission_mode });
        if (input.prompt) await sessions.send(row, { text: input.prompt });
        void rc.reply.code(201);
        return sessions.toApi(sessions.row(row.id) ?? row);
      },
    },
    {
      method: 'GET', path: ROUTES.projectSessions, profiles, auth: agentsScope,
      handler: (rc) => {
        const project = projects.require(principalOf(rc), params(rc).id ?? '');
        const archived = query(rc).archived;
        const rows = store.listSessions({ project_id: project.id, ...(archived === undefined ? {} : { archived: flag(archived) }) });
        return { sessions: rows.map((row) => sessions.toApi(row)) };
      },
    },
    {
      method: 'GET', path: ROUTES.agentSessions, profiles, auth: agentsScope,
      handler: (rc) => {
        const principal = principalOf(rc);
        const q = query(rc);
        const filter = {
          ...(q.project_id ? { project_id: q.project_id } : {}),
          ...(q.fleet_id ? { fleet_id: q.fleet_id } : {}),
          ...(q.archived === undefined ? {} : { archived: flag(q.archived) }),
          ...(seesAll(principal) ? {} : q.project_id ? {} : { owner: principalActor(principal) }),
        };
        if (q.project_id) projects.require(principal, q.project_id);
        return { sessions: store.listSessions(filter).map((row) => sessions.toApi(row)) };
      },
    },
    { method: 'GET', path: ROUTES.agentSession, profiles, auth: agentsScope, handler: (rc) => sessions.toApi(sessionFor(principalOf(rc), params(rc).id ?? '')) },
    {
      method: 'PATCH', path: ROUTES.agentSession, profiles, auth: agentsScope,
      handler: async (rc) => {
        const principal = principalOf(rc);
        const row = sessionFor(principal, params(rc).id ?? '', true);
        return sessions.toApi(await sessions.patch(principal, row, SessionPatchSchema.parse(rc.req.body ?? {})));
      },
    },
    {
      method: 'DELETE', path: ROUTES.agentSession, profiles, auth: agentsScope,
      handler: async (rc) => {
        const row = sessionFor(principalOf(rc), params(rc).id ?? '', true);
        await sessions.delete(row);
        audit(rc, 'session.delete', row.id, { project: row.project_id });
        return { deleted: true };
      },
    },
    {
      method: 'POST', path: ROUTES.agentSessionMessages, profiles, auth: agentsScope, bodyLimit: 64 * MB,
      handler: async (rc): Promise<SessionMessageResult> => {
        const row = sessionFor(principalOf(rc), params(rc).id ?? '', true);
        const delivery = await sessions.send(row, SessionMessageSchema.parse(rc.req.body ?? {}));
        void rc.reply.code(202);
        return { delivery, session: sessions.toApi(sessions.row(row.id) ?? row) };
      },
    },
    {
      method: 'POST', path: ROUTES.agentSessionInterrupt, profiles, auth: agentsScope,
      handler: (rc) => {
        const row = sessionFor(principalOf(rc), params(rc).id ?? '', true);
        return { interrupted: sessions.interrupt(row), session: sessions.toApi(sessions.row(row.id) ?? row) };
      },
    },
    {
      method: 'POST', path: ROUTES.agentSessionWorkerMessage, profiles, auth: agentsScope,
      handler: (rc) => {
        const row = sessionFor(principalOf(rc), params(rc).id ?? '', true);
        const body = z.object({ text: z.string().min(1).max(200_000) }).parse(rc.req.body ?? {});
        sessions.messageWorker(row, params(rc).worker ?? '', body.text);
        void rc.reply.code(202);
        return { delivered: true };
      },
    },
    {
      method: 'POST', path: ROUTES.agentSessionPermission, profiles, auth: agentsScope,
      handler: (rc) => {
        const row = sessionFor(principalOf(rc), params(rc).id ?? '', true);
        const answer = PermissionAnswerSchema.parse(rc.req.body ?? {});
        sessions.resolvePermission(row, params(rc).reqId ?? '', answer);
        audit(rc, 'session.permission', row.id, { request: params(rc).reqId, decision: answer.decision });
        return { resolved: true };
      },
    },
    {
      method: 'POST', path: ROUTES.agentSessionQuestion, profiles, auth: agentsScope,
      handler: (rc) => {
        const row = sessionFor(principalOf(rc), params(rc).id ?? '', true);
        sessions.resolveQuestion(row, params(rc).reqId ?? '', QuestionAnswerSchema.parse(rc.req.body ?? {}));
        return { resolved: true };
      },
    },
    { method: 'GET', path: ROUTES.agentSessionTranscript, profiles, auth: agentsScope, handler: (rc) => sessions.transcript(sessionFor(principalOf(rc), params(rc).id ?? '')) },
    {
      method: 'GET', path: ROUTES.agentSessionContext, profiles, auth: agentsScope,
      handler: (rc) => {
        const principal = principalOf(rc);
        return sessions.context(principal, sessionFor(principal, params(rc).id ?? ''));
      },
    },
    {
      method: 'GET', path: ROUTES.agentSessionEvents, profiles, auth: agentsScope, stream: true,
      handler: async (rc) => {
        const row = sessionFor(principalOf(rc), params(rc).id ?? '');
        const header = rc.req.headers['last-event-id'];
        const cursor = query(rc).after ?? (Array.isArray(header) ? header[0] : header);
        const after = cursor !== undefined && /^\d+$/.test(cursor) ? Number(cursor) : undefined;
        const sse = openSse(rc);
        streams.add(sse.close);
        sse.onClose(() => streams.delete(sse.close));
        const sessionId = row.id;
        sse.onClose(watchCredential(principalOf(rc), rc.req.raw, 'agents', sse.close, (fresh) => {
          try {
            sessionFor(fresh, sessionId);
          } catch {
            sse.close();
          }
        }));
        // The snapshot carries no SSE id, so it never moves the client's Last-Event-ID past events it has not seen.
        const unsubscribe = await sessions.subscribe(row, after, (event: AgentStreamEvent) => sse.send(event.kind, event, 'snapshot' in event && event.snapshot ? undefined : event.seq), sse.close);
        sse.onClose(unsubscribe);
        return undefined;
      },
    },

    // ---- fleets ----
    {
      method: 'POST', path: ROUTES.fleets, profiles, auth: agentsScope, bodyLimit: 32 * MB,
      handler: (rc) => {
        const fleet = fleets.create(principalOf(rc), FleetCreateSchema.parse(rc.req.body ?? {}));
        audit(rc, 'fleet.create', fleet.id, { tasks: fleet.tasks.length, concurrency: fleet.concurrency, model: fleet.model, mode: fleet.permission_mode });
        void rc.reply.code(201);
        return fleet;
      },
    },
    { method: 'GET', path: ROUTES.fleets, profiles, auth: agentsScope, handler: (rc) => ({ fleets: fleets.list(principalOf(rc)) }) },
    { method: 'GET', path: ROUTES.fleet, profiles, auth: agentsScope, handler: (rc) => fleets.toApi(fleets.require(principalOf(rc), params(rc).id ?? '')) },
    {
      method: 'POST', path: ROUTES.fleetCancel, profiles, auth: agentsScope,
      handler: (rc) => {
        const fleet = fleets.cancel(fleets.require(principalOf(rc), params(rc).id ?? ''));
        audit(rc, 'fleet.cancel', fleet.id);
        return fleet;
      },
    },
    {
      method: 'POST', path: ROUTES.fleetRetry, profiles, auth: agentsScope,
      handler: (rc) => {
        const fleet = fleets.retry(fleets.require(principalOf(rc), params(rc).id ?? ''));
        audit(rc, 'fleet.retry', fleet.id);
        return fleet;
      },
    },
    {
      method: 'GET', path: ROUTES.fleetResults, profiles, auth: agentsScope,
      handler: (rc) => {
        const row = fleets.require(principalOf(rc), params(rc).id ?? '');
        const results = fleets.results(row);
        const q = query(rc);
        if (flag(q.download)) void rc.reply.header('Content-Disposition', attachment(`${row.id}-results.${q.format === 'jsonl' ? 'jsonl' : 'json'}`));
        if (q.format === 'jsonl') {
          void rc.reply.header('Content-Type', 'application/x-ndjson; charset=utf-8');
          return Buffer.from(results.map((result) => JSON.stringify(result)).join('\n') + (results.length ? '\n' : ''));
        }
        return { fleet_id: row.id, state: fleets.toApi(row).state, results };
      },
    },
    {
      method: 'DELETE', path: ROUTES.fleet, profiles, auth: agentsScope,
      handler: (rc) => {
        const row = fleets.require(principalOf(rc), params(rc).id ?? '');
        fleets.delete(row);
        audit(rc, 'fleet.delete', row.id);
        return { deleted: true };
      },
    },
    {
      method: 'GET', path: ROUTES.fleetEvents, profiles, auth: agentsScope, stream: true,
      handler: (rc) => {
        const row = fleets.require(principalOf(rc), params(rc).id ?? '');
        const sse = openSse(rc);
        streams.add(sse.close);
        sse.onClose(() => streams.delete(sse.close));
        sse.onClose(watchCredential(principalOf(rc), rc.req.raw, 'agents', sse.close, (fresh) => {
          try {
            fleets.require(fresh, row.id);
          } catch {
            sse.close();
          }
        }));
        const send = (fleet: Fleet): void => {
          sse.send('fleet', { kind: 'fleet', fleet });
          if (fleet.state !== 'running') setImmediate(sse.close);
        };
        const unsubscribe = fleets.subscribe(row, send, sse.close);
        send(fleets.toApi(row));
        if (unsubscribe) sse.onClose(unsubscribe);
        else sse.close();
        return undefined;
      },
    },

    // ---- undo for agent file edits (./checkpoints.ts) ----
    ...checkpointRoutes({ sessions, sessionFor, audit }, profiles),
  ];

  // ---- WebSockets ----

  const refuse = (socket: Duplex, error: ApiError): void => {
    const body = JSON.stringify(errorBody('moonpie', error));
    const status = error.status === 499 ? 400 : error.status;
    const retry = error.retryAfterS !== null ? `Retry-After: ${Math.ceil(error.retryAfterS)}\r\n` : '';
    socket.end(`HTTP/1.1 ${status} ${status === 401 ? 'Unauthorized' : status === 403 ? 'Forbidden' : status === 404 ? 'Not Found' : status === 429 ? 'Too Many Requests' : 'Error'}\r\nContent-Type: application/json\r\n${retry}Content-Length: ${Buffer.byteLength(body)}\r\nConnection: close\r\n\r\n${body}`);
  };

  /** Authenticate an upgrade like a `GET` on the same path. Browsers cannot set headers on a WebSocket, so a key may come as a subprotocol. */
  const authorizeUpgrade = (req: IncomingMessage, profile: Profile, scope: Scope, path: string): Principal => {
    const client = clientAddress(req, ctx.proxyTrust);
    ctx.limits.checkIp(client.ip);
    const offered = String(req.headers['sec-websocket-protocol'] ?? '').split(',').map((value) => value.trim());
    const keyProtocol = offered.find((value) => value.startsWith(WS_KEY_PROTOCOL_PREFIX));
    if (keyProtocol && !req.headers.authorization && !req.headers['x-api-key']) req.headers['x-api-key'] = keyProtocol.slice(WS_KEY_PROTOCOL_PREFIX.length);
    const withKey = Boolean(req.headers.authorization || req.headers['x-api-key']);
    if (!withKey) {
      // A cookie rides along on any cross-site WebSocket: only accept it from the UI's own origin.
      const origin = req.headers.origin;
      let sameOrigin = false;
      try {
        sameOrigin = origin !== undefined && new URL(origin).host === req.headers.host;
      } catch {
        sameOrigin = false;
      }
      if (!sameOrigin) throw new ApiError(403, 'forbidden', 'a WebSocket authenticated by the session cookie must come from the web UI itself; use an API key otherwise');
    }
    const def: RouteDef = { method: 'GET', path, profiles, auth: { scope }, handler: () => undefined };
    const principal = authorize(ctx, def, req, client, profile);
    if (!principal) throw new ApiError(401, 'unauthorized', 'missing or wrong API key');
    if (principal.kind === 'key') ctx.limits.checkKey(principal.key);
    return principal;
  };

  /**
   * A WebSocket is a long-lived stream like an event stream: it takes a slot from the same limiter (429 instead of
   * the handshake when the credential or the address holds too many). The slot goes back when the TCP socket
   * closes, which covers a handshake that fails as well as a socket that was open for hours.
   */
  const holdStream = (principal: Principal, req: IncomingMessage, socket: Duplex): void => {
    const release = ctx.streams.acquire(principalActor(principal), clientAddress(req, ctx.proxyTrust).ip);
    socket.once('close', release);
    if (socket.destroyed) release();
  };

  const track = (ws: WebSocket): void => {
    sockets.add(ws);
    ws.on('close', () => sockets.delete(ws));
    ws.on('error', () => undefined);
    // Idle proxies and tunnels drop silent sockets.
    const ping = setInterval(() => {
      if (ws.readyState === ws.OPEN) ws.ping();
    }, 25_000);
    ping.unref();
    ws.on('close', () => clearInterval(ping));
  };

  const sessionSocket = (ws: WebSocket, principal: Principal, req: IncomingMessage, row: SessionRow, after: number | undefined): void => {
    track(ws);
    const revoked = (): void => ws.close(4401, 'the credential of this connection is no longer valid');
    // Still allowed to see this session: the credential is valid and the session (or its project) still visible to it.
    const currentPrincipal = (): Principal | null => {
      const fresh = revalidate(principal, req, 'agents');
      if (!fresh) return null;
      try {
        sessionFor(fresh, row.id);
        return fresh;
      } catch {
        return null;
      }
    };
    const stopWatch = watchCredential(principal, req, 'agents', revoked, () => {
      if (!currentPrincipal()) revoked();
    });
    ws.on('close', stopWatch);
    const send = (value: unknown): void => {
      if (ws.readyState === ws.OPEN) ws.send(JSON.stringify(value));
    };
    let unsubscribe: (() => void) | null = null;
    void sessions.subscribe(row, after, send, () => ws.close(1001, 'closing')).then((stop) => {
      unsubscribe = stop;
      if (ws.readyState !== ws.OPEN) stop();
    });
    ws.on('close', () => unsubscribe?.());
    ws.on('message', (data, isBinary) => {
      void (async () => {
        let ref: string | null = null;
        try {
          if (isBinary) throw badRequest('send JSON text frames');
          const fresh = currentPrincipal();
          if (!fresh) {
            revoked();
            return;
          }
          const command = SessionSocketCommandSchema.parse(JSON.parse(String(data)));
          ref = command.ref ?? null;
          if (command.op !== 'ping') sessionFor(fresh, row.id, true);
          const current = sessions.row(row.id) ?? row;
          if (command.op === 'message') await sessions.send(current, { text: command.text });
          else if (command.op === 'interrupt') sessions.interrupt(current);
          else if (command.op === 'permission') sessions.resolvePermission(current, command.id, command.answer);
          else if (command.op === 'question') sessions.resolveQuestion(current, command.id, command.answer);
          send({ kind: 'ack', ref, ok: true } satisfies SessionSocketAck);
        } catch (error) {
          const api = error instanceof SyntaxError ? badRequest('frames must be JSON') : toApiError(error);
          send({ kind: 'ack', ref, ok: false, error: { code: api.code, message: api.message } } satisfies SessionSocketAck);
        }
      })();
    });
  };

  const workspaceSocket = (ws: WebSocket, principal: Principal, req: IncomingMessage, project: ProjectRow, caller: WorkspaceCaller): void => {
    track(ws);
    const revoked = (): void => ws.close(4401, 'the credential of this connection is no longer valid');
    // `caller` is read on every request: refreshing it applies a changed scope or mode cap at once.
    const refresh = (): boolean => {
      const fresh = revalidate(principal, req, 'projects');
      const current = fresh ? projects.get(project.id) : null;
      if (!fresh || !current || current.deleted_at !== null || !projects.canSee(fresh, current)) {
        caller.exec = false;
        revoked();
        return false;
      }
      const next = workspaceCaller(fresh);
      caller.exec = next.exec;
      caller.execDenied = next.execDenied;
      return true;
    };
    const stopWatch = watchCredential(principal, req, 'projects', revoked, () => void refresh());
    ws.on('close', stopWatch);
    const entry = workspaces.get(project);
    entry.sockets += 1;
    workspaceSockets.set(ws, project.id);
    const session = entry.workspace.socketSession((message) => {
      if (ws.readyState === ws.OPEN) ws.send(message);
    }, caller);
    ws.on('message', (data, isBinary) => {
      if (isBinary) return;
      if (!refresh()) return;
      entry.lastUsed = Date.now();
      session.onMessage(String(data));
    });
    ws.on('close', () => {
      session.close();
      entry.sockets -= 1;
      entry.lastUsed = Date.now();
      workspaceSockets.delete(ws);
    });
  };

  /**
   * Running commands through the remote workspace is the same power as an agent session in Don't-ask mode, without
   * any approval the server can see (the desktop app asks its user; a script with the key asks nobody). So it takes
   * the `agents` scope as well as `projects`, and a credential whose agent mode is capped at `ask`
   * (`agents.sessions.max_mode` / `key_max_mode`) may only use files. Checked when the socket opens and per HTTP call.
   */
  const workspaceCaller = (principal: Principal): WorkspaceCaller => {
    if (!principalAllows(principal, 'agents')) {
      return { exec: false, execDenied: 'running commands in the remote workspace needs the agents scope as well as projects; this credential may only use files' };
    }
    const cap = maxModeFor(deps.config(), principal);
    if (!modeAllowed('auto', cap)) {
      return { exec: false, execDenied: `this credential's agent permission mode is capped at ${cap} (agents.sessions.max_mode), and the server cannot see approvals given in the app: it may only use files` };
    }
    return { exec: true };
  };

  const upgrade = (req: IncomingMessage, socket: Duplex, head: Buffer, profile: Profile): void => {
    socket.on('error', () => undefined);
    try {
      const url = new URL(req.url ?? '/', 'http://localhost');
      const sessionMatch = /^\/api\/sessions\/([^/]+)\/ws\/?$/.exec(url.pathname);
      const workspaceMatch = /^\/api\/projects\/([^/]+)\/workspace\/?$/.exec(url.pathname);
      if (sessionMatch) {
        const principal = authorizeUpgrade(req, profile, 'agents', ROUTES.agentSessionSocket);
        const row = sessionFor(principal, sessionMatch[1] ?? '');
        const cursor = url.searchParams.get('after');
        const after = cursor !== null && /^\d+$/.test(cursor) ? Number(cursor) : undefined;
        holdStream(principal, req, socket);
        wss.handleUpgrade(req, socket, head, (ws) => sessionSocket(ws, principal, req, row, after));
        return;
      }
      if (workspaceMatch) {
        if (!deps.config().workspace.enabled) throw notFound('the remote workspace is turned off on this server');
        const principal = authorizeUpgrade(req, profile, 'projects', ROUTES.projectWorkspace);
        const project = projects.require(principal, workspaceMatch[1] ?? '');
        const open = [...workspaceSockets.values()].filter((id) => id === project.id).length;
        if (open >= deps.config().workspace.max_connections_per_project) throw new ApiError(429, 'rate_limited', 'too many workspace connections to this project');
        holdStream(principal, req, socket);
        const caller: WorkspaceCaller = { ...workspaceCaller(principal) };
        ctx.audit.record({ action: 'workspace.connect', actor: principal, target: project.id, ip: clientAddress(req, ctx.proxyTrust).ip, detail: { exec: caller.exec } });
        wss.handleUpgrade(req, socket, head, (ws) => workspaceSocket(ws, principal, req, project, caller));
        return;
      }
      throw notFound('not found');
    } catch (error) {
      refuse(socket, toApiError(error));
    }
  };

  async function closeProject(projectId: string): Promise<void> {
    for (const [ws, id] of workspaceSockets) if (id === projectId) ws.close(1001, 'the project was deleted');
    await workspaces.close(projectId);
  }

  return {
    routes,
    upgrade,
    closeProject,
    async stop() {
      for (const close of [...streams]) close();
      for (const ws of sockets) ws.close(1001, 'the server is stopping');
      await workspaces.close();
      await new Promise<void>((resolve) => wss.close(() => resolve()));
      for (const ws of sockets) ws.terminate();
    },
  };
}

