import { Agent, type RunResult } from '@moonpie/harness';
import { SessionCreateSchema, type AgentStreamEvent, type AgentUsage, type ExecutionContext, type ExecutionOutcome, type PriorityClass, type ScheduleTask } from '@moonpie/shared';
import type { AgentsServices } from '../agents/index.js';
import type { SessionCreateInput, SessionIdentity } from '../agents/sessions.js';
import type { ProjectRow, SessionRow } from '../agents/store.js';
import { errorMessage } from '../util/misc.js';
import { principalFor } from '../recipes/identity.js';
import type { RecipeService } from '../recipes/service.js';
import { describeRun, waitForRun } from '../recipes/tools.js';
import type { AppContext } from '../context.js';
import type { ScheduleRow, ScheduleStore } from './store.js';

const ZERO_USAGE = { promptTokens: 0, completionTokens: 0, cachedTokens: 0, totalTokens: 0, requests: 0 };
const ACTIVE = new Set(['queued', 'running', 'awaiting_permission', 'awaiting_input']);

/** Agent modes the agents API offers, detected from its request schema (`swarm` and `type: orchestrator`). */
export function availableModes(): ('single' | 'swarm' | 'orchestrator')[] {
  const shape = (SessionCreateSchema as unknown as { shape?: Record<string, unknown> }).shape ?? {};
  const modes: ('single' | 'swarm' | 'orchestrator')[] = ['single'];
  if ('swarm' in shape) modes.push('swarm');
  if ('type' in shape) modes.push('orchestrator');
  return modes;
}

/** The session options of a scheduled task, as the agents API takes them. */
export function sessionInput(task: ScheduleTask): SessionCreateInput {
  const input: SessionCreateInput = {
    permission_mode: task.permission_mode,
    ...(task.model ? { model: task.model } : {}),
    ...(task.system_prompt ? { system_prompt: task.system_prompt } : {}),
    ...(task.tools ? { tools: task.tools } : {}),
    ...(task.max_turns ? { max_turns: task.max_turns } : {}),
    ...(task.max_tokens ? { max_tokens: task.max_tokens } : {}),
    ...(task.token_budget ? { token_budget: task.token_budget } : {}),
  };
  const options = task.agent_options ?? {};
  const maxSessions = typeof options.max_sessions === 'number' ? options.max_sessions : undefined;
  if (task.agent_mode === 'swarm') {
    const mode = options.swarm_mode === 'auto' ? 'auto' : 'always';
    input.swarm = { mode, ...(maxSessions ? { max_sessions: maxSessions } : {}) };
  } else if (task.agent_mode === 'orchestrator') {
    input.type = 'orchestrator';
    if (maxSessions) input.swarm = { mode: 'auto', max_sessions: maxSessions };
  }
  if (task.agent_mode !== 'single') {
    if (typeof options.worker_model === 'string') input.worker_model = options.worker_model;
    if (typeof options.orchestrator_model === 'string') input.orchestrator_model = options.orchestrator_model;
  }
  return input;
}

function usageOf(result: RunResult | null): AgentUsage | null {
  if (!result) return null;
  const usage = result.usage;
  return { prompt_tokens: usage.promptTokens, completion_tokens: usage.completionTokens, cached_tokens: usage.cachedTokens, total_tokens: usage.totalTokens, requests: usage.requests };
}

function outcomeOf(result: RunResult | null, failure: string | undefined, maxTurns: number): ExecutionOutcome {
  if (!result) return { status: failure === 'cancelled' ? 'cancelled' : 'failed', error: failure ?? 'the run could not start' };
  const base = { final_text: result.finalText ?? '', turns: result.turns, usage: usageOf(result) };
  if (result.status === 'completed') return { ...base, status: 'succeeded', error: null };
  if (result.status === 'aborted') return { ...base, status: 'cancelled', error: 'interrupted' };
  if (result.status === 'max_turns') return { ...base, status: 'failed', error: `the agent stopped at its limit of ${maxTurns} turns before finishing` };
  return { ...base, status: 'failed', error: result.error?.message ?? 'the run failed' };
}

export interface ExecutorDeps {
  agents: () => AgentsServices | null;
  store: Pick<ScheduleStore, 'getSchedule' | 'markFreshProject' | 'setSessionId'>;
  /** Wall clock label of the run time for session titles. */
  label: (schedule: ScheduleRow, at: number) => string;
  /** A fresh project was made for a run: trash the oldest beyond `keep`. */
  pruneProjects: (schedule: ScheduleRow) => Promise<void>;
  /** For recipe tasks (`task.recipe`): the recipes module, when it is installed, and the context to check the owner in. */
  recipes?: () => RecipeService | null;
  ctx?: AppContext;
}

/** A scheduled recipe run: started as the schedule's owner in the schedule's queue class, waited for to its end. */
async function runRecipeTask(deps: ExecutorDeps, schedule: ScheduleRow, signal: AbortSignal): Promise<ExecutionOutcome> {
  const recipes = deps.recipes?.() ?? null;
  const recipe = schedule.task.recipe;
  if (!recipes || !deps.ctx || !recipe) return { status: 'failed', error: 'recipes are not available on this server' };
  try {
    const principal = principalFor(deps.ctx, { owner: schedule.owner, key_id: schedule.key_id, user_id: schedule.user_id });
    const started = recipes.startById(principal, recipe.id, recipe.inputs, { trigger: 'schedule', priority: schedule.policies.priority });
    const done = (await waitForRun(recipes, started.id, signal, 6 * 3600_000)) ?? started;
    if (signal.aborted) {
      await recipes.cancelById(started.id);
      return { status: 'cancelled', error: 'cancelled', final_text: describeRun(recipes.peekRun(started.id) ?? done) };
    }
    const text = describeRun(done);
    if (done.state === 'succeeded') return { status: 'succeeded', error: null, final_text: text };
    return { status: done.state === 'cancelled' ? 'cancelled' : 'failed', error: done.error ?? (done.state === 'running' ? 'the recipe did not finish in time' : `the recipe run ended ${done.state}`), final_text: text };
  } catch (error) {
    return { status: signal.aborted ? 'cancelled' : 'failed', error: errorMessage(error) };
  }
}

/** What one unattended agent run needs to know, whoever starts it (a schedule, an incoming webhook). */
export interface AgentTaskSpec {
  /** The credential the run acts as: checked again now, so a deleted or disabled key starts nothing. */
  identity: SessionIdentity;
  task: ScheduleTask;
  /** Name of what started the run, for project descriptions. */
  name: string;
  /** Session title. */
  title: string;
  /** When the run is for, in words: a fresh project is named `<prefix or name> · <label>`. */
  label: string;
  /** What the fresh project's description says it was made for. */
  madeFor: string;
  priority: PriorityClass;
  /** The session to continue (`task.session === 'continue'`), if one is remembered. */
  sessionId: string | null;
}

export interface AgentTaskHooks {
  signal: AbortSignal;
  update: ExecutionContext['update'];
  /** A fresh project was made for this run. */
  onFreshProject?: (projectId: string) => Promise<void> | void;
  /** A new session was made for a task that continues its session. */
  setSessionId?: (sessionId: string) => void;
}

/**
 * Runs one scheduled task through the agents module, as the schedule's owner: the same admission, permission caps,
 * sandbox, agent slots, queue and accounting as a session started by hand. A single agent runs like a fleet task
 * (`openForPool`), so its model calls use the schedule's queue class (`batch` by default). Swarm and orchestrator
 * runs go through the session's own run path (`send`), which is where the agents module implements them; their
 * coordinator and worker calls use the schedule's queue class too, and they run unattended (no `ask_user`).
 */
export function createExecutor(deps: ExecutorDeps): (context: ExecutionContext) => Promise<ExecutionOutcome> {
  return async ({ run, schedule: runnerSchedule, signal, update }) => {
    const schedule = deps.store.getSchedule(runnerSchedule.id);
    if (!schedule) return { status: 'cancelled', error: 'the schedule was deleted' };
    // A recipe task needs no agent session (docs/RECIPES.md).
    if (schedule.task.recipe) return runRecipeTask(deps, schedule, signal);
    const services = deps.agents();
    if (!services) return { status: 'failed', error: 'the agents module is turned off on this server' };
    const label = deps.label(schedule, run.scheduled_for ?? Date.now() / 1000);
    return runAgentTask(
      services,
      {
        identity: { owner: schedule.owner, key_id: schedule.key_id, user_id: schedule.user_id },
        task: schedule.task,
        name: schedule.name,
        title: `${schedule.name} · ${label}`,
        label,
        madeFor: `Made for a run of the schedule "${schedule.name}"`,
        priority: schedule.policies.priority,
        sessionId: schedule.session_id,
      },
      {
        signal,
        update,
        onFreshProject: async () => {
          deps.store.markFreshProject(run.id);
          (run as { fresh_project?: boolean }).fresh_project = true;
          await deps.pruneProjects(schedule).catch(() => undefined);
        },
        setSessionId: (sessionId) => deps.store.setSessionId(schedule.id, sessionId),
      },
    );
  };
}

/** One unattended agent run of `spec.task` (see `createExecutor`). Used by schedules and incoming webhooks. */
export async function runAgentTask(services: AgentsServices, spec: AgentTaskSpec, hooks: AgentTaskHooks): Promise<ExecutionOutcome> {
  const { signal, update } = hooks;
  const { sessions, projects, slots } = services;
  const task = spec.task;
  const identity = spec.identity;
  let release: (() => void) | null = null;
  try {
    // The credential is checked now: a deleted or disabled key stops its schedules from running.
    const principal = sessions.principalOf(identity);
    const input = sessionInput(task);
    const resolved = sessions.resolveOptions(principal, input);
    if (signal.aborted) return { status: 'cancelled', error: 'cancelled' };

    // ---- the project ----
    let project: ProjectRow;
    if (task.project.mode === 'existing') {
      project = projects.require(principal, task.project.project_id);
    } else {
      const fresh = task.project;
      project = await projects.create(principal, {
        name: `${fresh.name_prefix?.trim() || spec.name} · ${spec.label}`.slice(0, 120),
        description: spec.madeFor,
        ...(fresh.template ? { template: fresh.template } : {}),
        ...(fresh.git ? { git: fresh.git } : {}),
        ...(fresh.network ? { network: fresh.network } : {}),
        shared_with: [],
      });
      await hooks.onFreshProject?.(project.id);
    }
    update({ project_id: project.id });

    // ---- the session ----
    let row: SessionRow | null = null;
    if (task.session === 'continue' && spec.sessionId) {
      const existing = sessions.row(spec.sessionId);
      if (existing && existing.project_id === project.id && !existing.archived) {
        if (ACTIVE.has(existing.state)) return { status: 'failed', error: 'the session this schedule continues is busy with another run', session_id: existing.id, project_id: project.id };
        row = existing;
      }
    }
    if (!row) {
      row = sessions.create(identity, project, resolved, { title: spec.title });
      if (task.session === 'continue') hooks.setSessionId?.(row.id);
    }
    update({ session_id: row.id, session_ids: [row.id] });

    if (task.agent_mode !== 'single') {
      // The run builds its agents only when the session is not loaded: unload it so they get the schedule's queue
      // class, and again afterwards so a later message typed by hand runs at the credential's own class.
      if (sessions.isLoaded(row.id)) await sessions.unload(row.id);
      try {
        return await runThroughSession(services, row, task.prompt, signal, spec.priority);
      } finally {
        const after = sessions.row(row.id);
        if (!after || !ACTIVE.has(after.state)) await sessions.unload(row.id).catch(() => undefined);
      }
    }

    // ---- a single agent, like a fleet task ----
    release = await slots.acquire(identity.owner, signal);
    if (sessions.isLoaded(row.id)) await sessions.unload(row.id);
    let agent: Agent | null = null;
    let result: RunResult | null = null;
    let failure: string | undefined;
    const { live, config } = await sessions.openForPool(
      row,
      {
        steer: (input) => (agent?.isRunning() ? (agent.steer(input), true) : false),
        abort: (reason) => agent?.abort(reason),
        resolvePermission: (id, response) => agent?.resolvePermission(id, response) ?? false,
        resolveQuestion: (id, answer, cancelled) => agent?.resolveAskUser(id, { answer, cancelled }) ?? false,
        setPermissionMode: (mode) => (agent ? (agent.setPermissionMode(mode), true) : false),
      },
      spec.priority,
    );
    try {
      agent = new Agent(config);
      const onAbort = (): void => agent?.abort('the scheduled run was stopped');
      signal.addEventListener('abort', onAbort, { once: true });
      try {
        result = await agent.run(task.prompt, { signal });
      } finally {
        signal.removeEventListener('abort', onAbort);
      }
    } catch (error) {
      failure = signal.aborted ? 'cancelled' : errorMessage(error);
    } finally {
      await sessions.closeFromPool(live, result, agent?.getTotalUsage() ?? ZERO_USAGE, failure === 'cancelled' ? undefined : failure, signal.aborted).catch(() => undefined);
    }
    const outcome = outcomeOf(result, failure, live.row.options.max_turns);
    return { ...outcome, session_id: row.id, project_id: project.id, session_ids: [row.id] };
  } catch (error) {
    if (signal.aborted) return { status: 'cancelled', error: 'cancelled' };
    return { status: 'failed', error: errorMessage(error) };
  } finally {
    release?.();
  }
}

/** Swarm / orchestrator: start the run like a message from the owner, and wait for its `run` event. */
async function runThroughSession(services: AgentsServices, row: SessionRow, prompt: string, signal: AbortSignal, priority: PriorityClass): Promise<ExecutionOutcome> {
  const { sessions } = services;
  let unsubscribe: (() => void) | null = null;
  const before = { ...row.usage };
  try {
    const finished = new Promise<AgentStreamEvent & { kind: 'run' }>((resolve, reject) => {
      void sessions
        .subscribe(row, undefined, (event) => {
          if (event.kind === 'run') resolve(event);
          if (event.kind === 'session' && !event.snapshot && (event.session.state === 'failed' || event.session.state === 'interrupted') && !ACTIVE.has(event.session.state)) {
            // A run that failed before its agent started reports no `run` event.
            setTimeout(() => reject(new Error(event.session.error ?? 'the run failed')), 200);
          }
        }, () => reject(new Error('the session closed')))
        .then((stop) => (unsubscribe = stop), reject);
    });
    const onAbort = (): void => void sessions.interrupt(sessions.row(row.id) ?? row, 'the scheduled run was stopped');
    signal.addEventListener('abort', onAbort, { once: true });
    try {
      await sessions.send(row, { text: prompt }, { priority, unattended: true });
      const event = await finished;
      const after = sessions.row(row.id) ?? row;
      const summary = event.run;
      const usage: AgentUsage = {
        prompt_tokens: after.usage.prompt_tokens - before.prompt_tokens,
        completion_tokens: after.usage.completion_tokens - before.completion_tokens,
        cached_tokens: after.usage.cached_tokens - before.cached_tokens,
        total_tokens: after.usage.total_tokens - before.total_tokens,
        requests: after.usage.requests - before.requests,
      };
      const status = summary.status === 'completed' ? 'succeeded' : summary.status === 'aborted' ? 'cancelled' : 'failed';
      return {
        status,
        final_text: summary.final_text ?? '',
        turns: summary.turns,
        usage,
        error: status === 'succeeded' ? null : (summary.error?.message ?? (summary.status === 'max_turns' ? 'the agent stopped at its turn limit before finishing' : summary.status)),
        session_id: row.id,
        session_ids: [row.id],
      };
    } finally {
      signal.removeEventListener('abort', onAbort);
    }
  } catch (error) {
    if (signal.aborted) return { status: 'cancelled', error: 'cancelled', session_id: row.id };
    return { status: 'failed', error: errorMessage(error), session_id: row.id };
  } finally {
    (unsubscribe as (() => void) | null)?.();
  }
}
