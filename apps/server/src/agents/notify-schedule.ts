/**
 * What a server-side agent session's `notify_me` and `schedule_task` tools (packages/harness, docs/AGENTS.md) do:
 *
 * - `notify_me` messages the linked chats of the session's owner through `channelHooks(ctx).notify`, the same path
 *   as `POST /api/channels/notify` (for a key with no chat of its own: the chats of the user who made the key, as
 *   scheduled tasks do). Audited as `channel.notify` with `via: "agent"`.
 * - `schedule_task` creates a server schedule as the session's owner through the schedules module, with that module's
 *   own checks (quota, model, permission caps, project access, minimum interval). The task runs in the session's
 *   project with its model and tool allow-list, and in at most the session's current permission mode (never bypass).
 *
 * The schedules module registers itself here (`agentScheduleHooks(ctx).attach`), so this module does not depend on
 * it; without it (or with `schedules.enabled` off) the tool answers that scheduling is off.
 */
import type { Notifier, ScheduleDraft, ScheduledTaskInfo, Scheduler } from '@moonpie/harness';
import { ChannelsConfigSchema, PERMISSION_MODE_RANK, type AgentPermissionMode, type Schedule } from '@moonpie/shared';
import { channelHooks } from '../channels/hooks.js';
import type { AppContext } from '../context.js';
import type { Principal } from '../auth/principal.js';

/** The part of the schedules module the tool needs. */
export interface AgentScheduleImpl {
  /** Off: `schedules.enabled` is false or the runner is not there. */
  enabled(): boolean;
  /** Create as `principal` (throws ApiError with a message in words when refused). */
  create(principal: Principal, body: unknown): Schedule;
}

export interface AgentScheduleHooks {
  get(): AgentScheduleImpl | null;
  attach(impl: AgentScheduleImpl | null): void;
}

const registry = new WeakMap<AppContext, AgentScheduleHooks>();

export function agentScheduleHooks(ctx: AppContext): AgentScheduleHooks {
  let hooks = registry.get(ctx);
  if (!hooks) {
    let impl: AgentScheduleImpl | null = null;
    hooks = {
      get: () => impl,
      attach(next) {
        impl = next;
      },
    };
    registry.set(ctx, hooks);
  }
  return hooks;
}

/** The stricter of what the agent asked for and what the session may do now; never bypass. */
export function cappedMode(requested: 'ask' | 'auto', session: AgentPermissionMode): 'ask' | 'auto' {
  return PERMISSION_MODE_RANK[session] < PERMISSION_MODE_RANK[requested] ? 'ask' : requested;
}

/** `channels.notify_key_creator` (default on); an invalid channels section keeps the default. */
function notifyKeyCreator(ctx: AppContext): boolean {
  const parsed = ChannelsConfigSchema.safeParse((ctx.config.value as { channels?: unknown }).channels ?? {});
  return parsed.success ? parsed.data.notify_key_creator : true;
}

export interface SessionNotifierDeps {
  ctx: AppContext;
  /** `user:<id>` or `key:<id>` of the session. */
  owner: string;
  sessionId: string;
  /** The session's credential, checked now (throws when it is gone). */
  principal: () => Principal;
}

export function sessionNotifier(deps: SessionNotifierDeps): Notifier {
  const { ctx, owner, sessionId } = deps;
  return {
    async notify(message) {
      const principal = deps.principal();
      const hooks = channelHooks(ctx);
      let delivered = await hooks.notify(owner, message);
      // A key with no linked chat: its creator's chats, unless channels.notify_key_creator is off (SEC-26).
      if (delivered === 0 && owner.startsWith('key:') && notifyKeyCreator(ctx)) {
        const createdBy = ctx.keys.get(owner.slice(4))?.created_by ?? '';
        if (createdBy.startsWith('user:')) delivered = await hooks.notify(createdBy, message);
      }
      ctx.audit.record({ action: 'channel.notify', actor: principal, target: owner, detail: { delivered, via: 'agent', session: sessionId } });
      return delivered;
    },
  };
}

export interface SessionSchedulerDeps {
  ctx: AppContext;
  /** The session's credential, checked now (throws when it is gone). */
  principal: () => Principal;
  /** The session as it is now (its mode can change between calls). */
  session: () => { id: string; title: string; project_id: string; model: string; permission_mode: AgentPermissionMode; tools: string[] | null };
}

export function sessionScheduler(deps: SessionSchedulerDeps): Scheduler {
  const impl = () => agentScheduleHooks(deps.ctx).get();
  return {
    places: () => (impl()?.enabled() ? ['server'] : []),
    async create(draft: ScheduleDraft): Promise<ScheduledTaskInfo> {
      const schedules = impl();
      if (!schedules || !schedules.enabled()) throw new Error('scheduled tasks are turned off on this server');
      if (draft.where !== 'server') throw new Error('a server session can only make server schedules');
      const s = deps.session();
      const principal = deps.principal();
      const body = {
        name: draft.name,
        description: `Drafted by an agent in the session "${s.title.slice(0, 200)}" (${s.id}).`,
        trigger: draft.trigger,
        ...(draft.timezone ? { timezone: draft.timezone } : {}),
        ...(draft.max_runs ? { max_runs: draft.max_runs } : {}),
        task: {
          prompt: draft.prompt,
          project: { mode: 'existing', project_id: s.project_id },
          model: s.model,
          permission_mode: cappedMode(draft.permission_mode, s.permission_mode),
          ...(s.tools ? { tools: s.tools.filter((t) => t !== 'schedule_task') } : {}),
        },
        notify: { on: draft.notify, in_app: true },
      };
      const made = schedules.create(principal, body);
      deps.ctx.audit.record({ action: 'schedule.create', actor: principal, target: made.id, detail: { via: 'agent', session: s.id, name: made.name } });
      return { id: made.id, name: made.name, where: 'server', description: made.summary, next_run_at: made.next_run_at, link: `/agents/schedules/${made.id}` };
    },
  };
}
