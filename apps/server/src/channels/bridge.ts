import { PERMISSION_MODE_RANK, ProjectCreateSchema, type AgentPermissionMode, type AgentSession, type AgentStreamEvent, type ChannelMode, type Project } from '@moonpie/shared';
import type { AgentsServices } from '../agents/index.js';
import { agentsConfig, maxModeFor, seesAll } from '../agents/config.js';
import { identityOf } from '../agents/sessions.js';
import type { SessionRow } from '../agents/store.js';
import { principalActor, type Principal } from '../auth/principal.js';
import type { AppContext } from '../context.js';
import { ApiError, notFound } from '../http/errors.js';

/** A linked chat identity, resolved to the credential it acts as. */
export interface Actor {
  identityId: string;
  principal: Principal;
  /** `key:<id>` or `user:<id>`: the owner of the sessions it starts. */
  owner: string;
  /** The identity's own ceiling (already lowered to `auto` unless `channels.allow_bypass`). */
  maxMode: ChannelMode;
  /** For the audit log. */
  via: { connector: string; platform: string; platform_user_id: string };
}

const lower = (a: AgentPermissionMode, b: AgentPermissionMode): AgentPermissionMode => (PERMISSION_MODE_RANK[a] <= PERMISSION_MODE_RANK[b] ? a : b);

/**
 * What the chat side needs from the agents module, in process. The same rules as the HTTP routes apply: a project
 * that is not visible is a 404, only a session's owner (or an admin) may drive it, the permission mode is capped by
 * `agents.sessions.max_mode` / `key_max_mode` and, on top, by the identity's own ceiling.
 */
export class AgentsBridge {
  constructor(private readonly ctx: AppContext, private readonly services: () => AgentsServices | null) {}

  get available(): boolean {
    return this.services() !== null;
  }

  private get s(): AgentsServices {
    const services = this.services();
    if (!services) throw new ApiError(503, 'not_implemented', 'server-side agents are turned off on this server');
    return services;
  }

  /** The highest mode this actor may use now: the identity's ceiling and the server's cap for the credential. */
  maxMode(actor: Actor): AgentPermissionMode {
    return lower(actor.maxMode, maxModeFor(agentsConfig(this.ctx), actor.principal));
  }

  projects(actor: Actor): Project[] {
    return this.s.projects.list(actor.principal).sort((a, b) => b.updated_at - a.updated_at);
  }

  /** A project by id, exact name, or the start / part of its name (case-insensitive). */
  findProject(actor: Actor, query: string): Project | null {
    const wanted = query.trim().toLowerCase();
    if (!wanted) return null;
    const list = this.projects(actor);
    return (
      list.find((project) => project.id === query.trim())
      ?? list.find((project) => project.name.toLowerCase() === wanted)
      ?? list.find((project) => project.name.toLowerCase().startsWith(wanted))
      ?? list.find((project) => project.name.toLowerCase().includes(wanted))
      ?? null
    );
  }

  /** A blank project for chat work, when the identity has none yet. */
  async createProject(actor: Actor, name: string): Promise<Project> {
    const project = await this.s.projects.create(actor.principal, ProjectCreateSchema.parse({ name, template: 'blank', description: 'Created from a chat' }));
    this.ctx.audit.record({ action: 'project.create', actor: actor.principal, target: project.id, detail: { name: project.name, origin: 'template', via: 'channel', ...actor.via } });
    return this.s.projects.toApi(project, 0, true);
  }

  projectName(id: string): string {
    return this.s.projects.get(id)?.name ?? id;
  }

  /** Recent sessions the actor owns (fleet tasks left out), newest activity first. */
  recentSessions(actor: Actor, limit = 15): SessionRow[] {
    const rows = this.s.store.listSessions({ owner: actor.owner, archived: false });
    return rows
      .filter((row) => row.fleet_id === null)
      .filter((row) => {
        const project = this.s.projects.get(row.project_id);
        return project !== null && project.deleted_at === null;
      })
      .sort((a, b) => b.updated_at - a.updated_at)
      .slice(0, limit);
  }

  /** A session the actor may see; with `control`, one it may drive. Same answers as `sessionFor` in the routes. */
  session(actor: Actor, id: string, control = false): SessionRow {
    const row = /^ses_[A-Za-z0-9]{6,40}$/.test(id) ? this.s.sessions.row(id) : null;
    if (!row) throw notFound('no such session');
    const own = row.owner === principalActor(actor.principal);
    const project = this.s.projects.get(row.project_id);
    if (!project || project.deleted_at !== null) throw notFound('no such session');
    if (!own && !seesAll(actor.principal) && !this.s.projects.canSee(actor.principal, project)) throw notFound('no such session');
    if (control && !own && !seesAll(actor.principal)) throw new ApiError(403, 'forbidden', 'only the owner of this session may control it');
    return row;
  }

  sessionOrNull(actor: Actor, id: string | null, control = false): SessionRow | null {
    if (!id) return null;
    try {
      return this.session(actor, id, control);
    } catch {
      return null;
    }
  }

  toApi(row: SessionRow): AgentSession {
    return this.s.sessions.toApi(this.s.sessions.row(row.id) ?? row);
  }

  create(actor: Actor, projectId: string, input: { title?: string; model?: string | null; mode?: AgentPermissionMode | null }): SessionRow {
    const project = this.s.projects.require(actor.principal, projectId);
    const cap = this.maxMode(actor);
    const defaultMode = agentsConfig(this.ctx).sessions.default_mode;
    const mode = lower(input.mode ?? defaultMode, cap);
    const resolved = this.s.sessions.resolveOptions(actor.principal, { permission_mode: mode, ...(input.model ? { model: input.model } : {}) });
    const row = this.s.sessions.create(identityOf(actor.principal), project, resolved, { title: input.title });
    this.ctx.audit.record({ action: 'session.create', actor: actor.principal, target: row.id, detail: { project: project.id, model: row.model, mode: row.permission_mode, via: 'channel', ...actor.via } });
    return row;
  }

  /**
   * Send a message. A session whose mode is above what this actor may use (made in the web UI in `bypass`, say) is
   * lowered first, so a chat never drives an agent past its ceiling. Returns the mode it was lowered to, if any.
   */
  async send(actor: Actor, row: SessionRow, text: string, images?: { mime_type: string; data: string }[]): Promise<{ delivery: 'started' | 'steered'; lowered: AgentPermissionMode | null }> {
    const cap = this.maxMode(actor);
    let lowered: AgentPermissionMode | null = null;
    const current = this.s.sessions.row(row.id) ?? row;
    if (PERMISSION_MODE_RANK[current.permission_mode] > PERMISSION_MODE_RANK[cap]) {
      await this.s.sessions.patch(actor.principal, current, { permission_mode: cap });
      lowered = cap;
    }
    const delivery = await this.s.sessions.send(this.s.sessions.row(row.id) ?? row, { text, ...(images?.length ? { images } : {}) });
    return { delivery, lowered };
  }

  interrupt(row: SessionRow): boolean {
    return this.s.sessions.interrupt(row, 'interrupted from chat');
  }

  resolvePermission(actor: Actor, row: SessionRow, requestId: string, decision: 'allow_once' | 'allow_always' | 'deny', feedback?: string): void {
    this.s.sessions.resolvePermission(row, requestId, { decision, ...(decision === 'allow_always' ? { scope: 'session' as const } : {}), ...(feedback ? { feedback } : {}) });
    this.ctx.audit.record({ action: 'session.permission', actor: actor.principal, target: row.id, detail: { request: requestId, decision, via: 'channel', ...actor.via } });
  }

  resolveQuestion(row: SessionRow, requestId: string, answer: string | string[], cancelled = false): void {
    this.s.sessions.resolveQuestion(row, requestId, { answer, cancelled });
  }

  async setMode(actor: Actor, row: SessionRow, mode: AgentPermissionMode): Promise<SessionRow> {
    if (PERMISSION_MODE_RANK[mode] > PERMISSION_MODE_RANK[this.maxMode(actor)]) {
      throw new ApiError(403, 'forbidden', `"${mode}" is above what this chat may use (${this.maxMode(actor)})`);
    }
    return this.s.sessions.patch(actor.principal, row, { permission_mode: mode });
  }

  subscribe(row: SessionRow, after: number | undefined, deliver: (event: AgentStreamEvent) => void, onClose: () => void): Promise<() => void> {
    return this.s.sessions.subscribe(row, after, deliver, onClose);
  }

  /** Running and waiting agents: this actor's and the server's. */
  stats(actor: Actor): { mine: number; server: number; waiting: number; awaiting: number } {
    const live = this.s.sessions.stats();
    return { mine: this.s.slots.running(actor.owner), server: this.s.slots.running(), waiting: live.waiting + this.s.slots.waiting(), awaiting: live.awaitingPermission };
  }

  fleets(actor: Actor): { id: string; name: string; state: string; done: number; total: number }[] {
    return this.s.store.listFleets(seesAll(actor.principal) ? undefined : actor.owner, 10).map((fleet) => {
      const tasks = this.s.store.fleetTasks(fleet.id);
      return { id: fleet.id, name: fleet.name, state: fleet.state, done: tasks.filter((task) => task.state === 'done').length, total: tasks.length };
    });
  }
}
