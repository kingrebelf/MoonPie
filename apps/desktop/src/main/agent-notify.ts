/**
 * The desktop side of "agents can schedule tasks and notify you" (docs/AGENTS.md, docs/SCHEDULES.md):
 *
 * - `notify_me` in desktop sessions posts to the server's `POST /api/channels/notify` with the profile's key, so the
 *   message reaches the chats (Telegram, Discord, Slack, Matrix) linked to that key or its user.
 * - Local schedules forward their run results to the same route (`forwardToChats`), like server schedules do.
 * - `schedule_task` in desktop sessions makes a **local** schedule (folder on this computer or SSH host: runs in this
 *   app while it is open) or a **server** schedule (a session on a server project: runs on the server).
 *
 * Both need Settings → Notifications → "Chat apps" on (`notifications.chats`) for the chat part and a server key with
 * the agents scope. No Electron here: everything is injected, so tests drive it with fakes.
 */
import { createServerNotifier, type Notifier, type ScheduleDraft, type ScheduledTaskInfo, type Scheduler, type SchedulePlace } from '@moonpie/harness';
import { PERMISSION_MODE_RANK, ScheduleCreateSchema, type Schedule, type ScheduleCreate } from '@moonpie/shared';
import type { EnvSpec, PermissionMode } from '../shared/types.js';
import { AppError } from './context.js';
import type { DesktopSchedule } from '../shared/schedules-api.js';
import type { ServerAuth } from './server-api.js';

export interface ChatDeps {
  /** URL and key of a server profile (null = the active one). Throws when it is gone. */
  auth(serverId: string | null): ServerAuth;
  /** Scopes of the profile's key (null when the profile is gone). */
  scopes(serverId: string | null): string[] | null;
  /** Settings → Notifications → "Chat apps". */
  chatsEnabled(): boolean;
  fetch?: typeof fetch;
}

/** The profile's key may use `/api/channels/notify` and `/api/schedules` (scope `agents`, or `admin`). */
export function hasAgentsScope(scopes: string[] | null): boolean {
  return !!scopes && (scopes.includes('agents') || scopes.includes('admin'));
}

/** A `notify_me` backend for sessions using this server, or undefined when chats are off or the key cannot. */
export function desktopNotifier(deps: ChatDeps, serverId: string | null): Notifier | undefined {
  if (!deps.chatsEnabled() || !hasAgentsScope(deps.scopes(serverId))) return undefined;
  return {
    notify: (message, options) => {
      // The key is read at send time: a profile edited or removed since the session started is honoured.
      const auth = deps.auth(serverId);
      return createServerNotifier({ serverBaseUrl: auth.url, apiKey: auth.apiKey ?? undefined, ...(deps.fetch ? { fetch: deps.fetch } : {}) }).notify(message, options);
    },
  };
}

/**
 * Forward a local schedule's result to the linked chats. Never throws; the answer is what the run record keeps under
 * `notifications.chat`: `sent`, `skipped: <why>` or `failed: <why>`.
 */
export async function forwardToChats(deps: ChatDeps, serverId: string | null, message: { title: string; text: string; level: 'success' | 'failure' }): Promise<string> {
  if (!deps.chatsEnabled()) return 'skipped: turned off in Settings';
  if (!hasAgentsScope(deps.scopes(serverId))) return 'skipped: no server key with the agents scope';
  try {
    const notifier = desktopNotifier(deps, serverId);
    if (!notifier) return 'skipped: turned off in Settings';
    const delivered = await notifier.notify(message, {});
    return delivered > 0 ? 'sent' : 'skipped: no linked chat';
  } catch (err) {
    return `failed: ${err instanceof Error ? err.message : String(err)}`.slice(0, 300);
  }
}

export interface SchedulerDeps {
  /** Create a local schedule (main/schedules.ts `LocalSchedules.create`). */
  createLocal(input: { schedule: ReturnType<typeof ScheduleCreateSchema.parse>; env: Extract<EnvSpec, { kind: 'local' | 'ssh' }>; serverId: string | null }): DesktopSchedule;
  /** Create a server schedule with a profile's key (main/server-schedules.ts). */
  createServer(serverId: string, body: ScheduleCreate): Promise<Schedule>;
  scopes(serverId: string | null): string[] | null;
}

export interface SchedulerRequest {
  serverId: string | null;
  spec: EnvSpec;
  /** The session's model: scheduled runs use it, as server sessions' schedules do. */
  model?: string;
  /** The session's permission mode now. */
  mode: () => PermissionMode;
}

/** The stricter of what the agent asked for and what the session may do; never bypass. */
export function cappedMode(requested: 'ask' | 'auto', session: PermissionMode): 'ask' | 'auto' {
  return PERMISSION_MODE_RANK[session] < PERMISSION_MODE_RANK[requested] ? 'ask' : requested;
}

function placesFor(deps: SchedulerDeps, req: SchedulerRequest): SchedulePlace[] {
  if (req.spec.kind === 'project') return hasAgentsScope(deps.scopes(req.spec.serverId)) ? ['server'] : [];
  // Desktop schedules run on This computer or an SSH host; container workspaces are not a schedule target yet.
  if (req.spec.kind === 'container') return [];
  return ['local'];
}

function parseCreate(body: unknown): ReturnType<typeof ScheduleCreateSchema.parse> {
  const parsed = ScheduleCreateSchema.safeParse(body);
  if (parsed.success) return parsed.data;
  const issue = parsed.error.issues[0];
  throw new AppError('invalid_request', `${issue?.path.join('.') || 'schedule'}: ${issue?.message ?? 'invalid'}`);
}

/** A `schedule_task` backend for a desktop session. */
export function desktopScheduler(deps: SchedulerDeps, req: SchedulerRequest): Scheduler {
  return {
    places: () => placesFor(deps, req),
    async create(draft: ScheduleDraft): Promise<ScheduledTaskInfo> {
      if (!placesFor(deps, req).includes(draft.where)) throw new AppError('invalid_request', `this session cannot make a ${draft.where} schedule`);
      const mode = cappedMode(draft.permission_mode, req.mode());
      const model = req.model ? { model: req.model } : {};
      const base = {
        name: draft.name,
        description: 'Drafted by an agent in a desktop session.',
        trigger: draft.trigger,
        ...(draft.timezone ? { timezone: draft.timezone } : {}),
        ...(draft.max_runs ? { max_runs: draft.max_runs } : {}),
        notify: { on: draft.notify, in_app: true },
      };
      const spec = req.spec;
      if (spec.kind === 'project') {
        const made = await deps.createServer(spec.serverId, {
          ...base,
          task: { prompt: draft.prompt, project: { mode: 'existing', project_id: spec.projectId }, ...model, permission_mode: mode },
        } as ScheduleCreate);
        return { id: made.id, name: made.name, where: 'server', description: made.summary, next_run_at: made.next_run_at, link: 'the Schedules screen (with the server selected) or the web UI under Agents → Schedules' };
      }
      if (spec.kind === 'container') throw new AppError('invalid_request', 'schedules cannot run in a container workspace yet');
      const made = deps.createLocal({ schedule: parseCreate({ ...base, task: { prompt: draft.prompt, project: { mode: 'existing', project_id: 'local' }, ...model, permission_mode: mode } }), env: spec, serverId: req.serverId });
      return { id: made.id, name: made.name, where: 'local', description: made.summary, next_run_at: made.next_run_at, link: 'the Schedules screen of the desktop app (This computer)' };
    },
  };
}
