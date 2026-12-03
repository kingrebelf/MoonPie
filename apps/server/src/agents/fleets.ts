import { AgentPool, type AgentConfig, type PoolAgentSnapshot, type PoolEvent, type PoolTaskResult } from '@moonpie/harness';
import type { AgentUsage, AgentsConfig, Fleet, FleetResult, FleetTask, FleetTaskState } from '@moonpie/shared';
import { principalAllows, type Principal } from '../auth/principal.js';
import type { AppContext } from '../context.js';
import { ApiError, badRequest, notFound } from '../http/errors.js';
import { randomId } from '../util/crypto.js';
import { errorMessage, nowS } from '../util/misc.js';
import { seesAll } from './config.js';
import type { ProjectService } from './projects.js';
import { identityOf, type LiveSession, type RunSlots, type SessionCreateInput, type SessionIdentity, type SessionManager } from './sessions.js';
import { EMPTY_USAGE, type AgentStore, type FleetRow, type FleetTaskRow } from './store.js';

const OPEN_STATES: FleetTaskState[] = ['queued', 'running', 'awaiting_permission'];

interface TaskRuntime {
  abort: AbortController;
  release: (() => void) | null;
  live: LiveSession | null;
  snapshot: PoolAgentSnapshot | null;
  /** True once the task holds an agent slot and its session exists. */
  started: boolean;
}

interface FleetRuntime {
  row: FleetRow;
  pool: AgentPool;
  tasks: Map<string, FleetTaskRow>;
  runtime: Map<string, TaskRuntime>;
  subscribers: Set<(fleet: Fleet) => void>;
  closers: Set<() => void>;
  notifyTimer: NodeJS.Timeout | null;
  cancelling: boolean;
}


/** Making projects takes the `projects` scope, whether by `POST /api/projects` or through a fleet's per-task projects. */
function requireProjectsScope(principal: Principal): void {
  if (!principalAllows(principal, 'projects')) {
    throw new ApiError(403, 'scope_denied', 'a fleet without project_id makes a project per task, which needs the projects scope as well as agents; pass the project_id of an existing project instead');
  }
}
export interface FleetManagerDeps {
  ctx: AppContext;
  store: AgentStore;
  projects: ProjectService;
  sessions: SessionManager;
  slots: RunSlots;
  config: () => AgentsConfig;
}

export interface FleetCreateInput extends SessionCreateInput {
  name?: string;
  concurrency: number;
  project_id?: string;
  project_per_task?: { template?: string; git?: { url: string; shallow: boolean; branch?: string }; name_prefix?: string; network?: 'none' | 'egress' | 'host' };
  tasks?: { prompt: string; label?: string }[];
  prompts?: string[];
  template?: string;
  inputs?: (string | Record<string, string | number | boolean>)[];
}

function fillTemplate(template: string, input: string | Record<string, string | number | boolean>): string {
  const values: Record<string, string> = typeof input === 'string' ? { input } : Object.fromEntries(Object.entries(input).map(([name, value]) => [name, String(value)]));
  return template.replace(/\{\{\s*([A-Za-z0-9_]+)\s*\}\}/g, (whole, name: string) => values[name] ?? whole);
}

function labelOf(prompt: string): string {
  const line = prompt.replace(/\s+/g, ' ').trim();
  return line.length > 80 ? `${line.slice(0, 77)}...` : line;
}

/**
 * Fleets: many agent sessions started together, built on the harness `AgentPool` (one pool per fleet, which gives
 * the fleet its own concurrency limit, queue order and live snapshots). Every task is an ordinary session, so its
 * transcript, events, approvals and accounting work exactly as for a session started by hand.
 *
 * Restart policy: task state is in the database. When the server starts, tasks that were still `queued` are queued
 * again; tasks that were running are marked `interrupted` and are NOT re-run by themselves, because a half-finished
 * agent may already have changed files (their sessions keep the transcript; `POST /api/fleets/{id}/retry` runs
 * interrupted and failed tasks again, each in a new session).
 */
export class FleetManager {
  private readonly fleets = new Map<string, FleetRuntime>();
  private readonly finishing = new Set<Promise<void>>();
  private stopping = false;

  constructor(private readonly deps: FleetManagerDeps) {}

  // ---- access ----

  require(principal: Principal, id: string): FleetRow {
    const row = this.deps.store.getFleet(id);
    if (!row) throw notFound('no such fleet');
    const own = row.owner === identityOf(principal).owner;
    if (!own && !seesAll(principal)) throw notFound('no such fleet');
    return row;
  }

  list(principal: Principal): Fleet[] {
    const rows = seesAll(principal) ? this.deps.store.listFleets() : this.deps.store.listFleets(identityOf(principal).owner);
    return rows.map((row) => this.toApi(row));
  }

  // ---- API shape ----

  private tasksOf(row: FleetRow): FleetTaskRow[] {
    const runtime = this.fleets.get(row.id);
    return runtime ? [...runtime.tasks.values()].sort((a, b) => a.idx - b.idx) : this.deps.store.fleetTasks(row.id);
  }

  toApi(row: FleetRow): Fleet {
    const runtime = this.fleets.get(row.id);
    const current = runtime?.row ?? row;
    const tasks: FleetTask[] = this.tasksOf(current).map((task) => {
      const live = runtime?.runtime.get(task.id);
      const snapshot = live?.snapshot ?? null;
      const session = task.session_id && OPEN_STATES.includes(task.state) ? this.deps.sessions.row(task.session_id) : null;
      const open = OPEN_STATES.includes(task.state);
      return {
        id: task.id,
        index: task.idx,
        label: task.label,
        prompt: task.prompt,
        state: task.state,
        session_id: task.session_id,
        project_id: task.project_id,
        activity: open ? (live?.started ? (snapshot?.activity ?? 'Starting') : snapshot?.state === 'running' ? 'Waiting for an agent slot' : (snapshot?.activity ?? 'Queued')) : task.state === 'done' ? 'Done' : task.state,
        turns: session?.turns ?? task.turns,
        tool_calls: session?.tool_calls ?? task.tool_calls,
        usage: session?.usage ?? task.usage,
        queue_position: task.state === 'queued' ? (snapshot?.queuePosition ?? null) : null,
        attempts: task.attempts,
        error: task.error,
        result_preview: task.result_text.slice(0, 500),
        started_at: task.started_at,
        finished_at: task.finished_at,
      };
    });
    const counts = { queued: 0, running: 0, finished: 0, failed: 0, awaiting_permission: 0, cancelled: 0, interrupted: 0 };
    const totals = { ...EMPTY_USAGE, turns: 0, tool_calls: 0 };
    for (const task of tasks) {
      if (task.state === 'done') counts.finished += 1;
      else counts[task.state] += 1;
      totals.prompt_tokens += task.usage.prompt_tokens;
      totals.completion_tokens += task.usage.completion_tokens;
      totals.cached_tokens += task.usage.cached_tokens;
      totals.total_tokens += task.usage.total_tokens;
      totals.requests += task.usage.requests;
      totals.turns += task.turns;
      totals.tool_calls += task.tool_calls;
    }
    return {
      id: current.id,
      project_id: current.project_id,
      concurrency: current.concurrency,
      sessions: tasks.map((task) => task.session_id).filter((id): id is string => id !== null),
      created_at: current.created_at,
      counts,
      name: current.name,
      owner: current.owner,
      model: current.model,
      permission_mode: current.permission_mode,
      state: current.state,
      finished_at: current.finished_at,
      totals,
      tasks,
    };
  }

  // ---- creating ----

  create(principal: Principal, input: FleetCreateInput): Fleet {
    const config = this.deps.config();
    if (this.stopping) throw new ApiError(503, 'model_unavailable', 'the server is stopping');
    const prompts: { prompt: string; label?: string }[] =
      input.tasks ?? input.prompts?.map((prompt) => ({ prompt })) ?? (input.inputs ?? []).map((value) => ({ prompt: fillTemplate(input.template as string, value) }));
    if (prompts.length === 0) throw badRequest('a fleet needs at least one task', 'tasks');
    if (prompts.length > config.fleets.max_tasks) throw badRequest(`a fleet may have at most ${config.fleets.max_tasks} tasks`, 'tasks');
    const resolved = this.deps.sessions.resolveOptions(principal, input);
    let projectId: string | null = null;
    if (input.project_id) {
      const project = this.deps.projects.require(principal, input.project_id);
      projectId = project.id;
    } else {
      // A project per task is a project made by this credential: like POST /api/projects, that takes `projects`.
      requireProjectsScope(principal);
    }
    const identity = identityOf(principal);
    const id = `flt_${randomId(16)}`;
    const row: FleetRow = {
      id,
      ...identity,
      name: input.name?.trim() || `Fleet of ${prompts.length}`,
      project_id: projectId,
      per_task: projectId ? null : (input.project_per_task ?? {}),
      model: resolved.model,
      permission_mode: resolved.mode,
      concurrency: Math.min(input.concurrency, config.fleets.max_concurrency),
      options: resolved.options,
      state: 'running',
      created_at: nowS(),
      finished_at: null,
    };
    const tasks: FleetTaskRow[] = prompts.map((task, idx) => ({
      id: `tsk_${randomId(14)}`,
      fleet_id: id,
      idx,
      label: task.label?.trim() || labelOf(task.prompt),
      prompt: task.prompt,
      state: 'queued',
      session_id: null,
      project_id: projectId,
      attempts: 0,
      error: null,
      result_text: '',
      usage: { ...EMPTY_USAGE },
      turns: 0,
      tool_calls: 0,
      started_at: null,
      finished_at: null,
    }));
    this.deps.store.insertFleet(row, tasks);
    const runtime = this.open(row, tasks);
    for (const task of tasks) this.submit(runtime, task);
    return this.toApi(row);
  }

  // ---- running ----

  private open(row: FleetRow, tasks: FleetTaskRow[]): FleetRuntime {
    const existing = this.fleets.get(row.id);
    if (existing) return existing;
    const runtime: FleetRuntime = {
      row,
      pool: undefined as unknown as AgentPool,
      tasks: new Map(tasks.map((task) => [task.id, task])),
      runtime: new Map(),
      subscribers: new Set(),
      closers: new Set(),
      notifyTimer: null,
      cancelling: false,
    };
    runtime.pool = new AgentPool({
      id: row.id,
      concurrency: row.concurrency,
      agentConfig: (task) => this.prepare(runtime, task.id as string),
      // Sessions publish their own events; the pool only needs to report snapshots.
      forwardAgentEvents: false,
      snapshotIntervalMs: 250,
      onEvent: (event) => this.onPoolEvent(runtime, event),
    });
    this.fleets.set(row.id, runtime);
    return runtime;
  }

  private submit(runtime: FleetRuntime, task: FleetTaskRow): void {
    runtime.runtime.set(task.id, { abort: new AbortController(), release: null, live: null, snapshot: null, started: false });
    const handle = runtime.pool.submit({ id: task.id, prompt: task.prompt, label: task.label, group: runtime.row.owner });
    const finished = handle.done.then((result) => this.onTaskDone(runtime, task, result)).catch((error: unknown) => {
      this.deps.ctx.log.error({ fleet: runtime.row.id, task: task.id, err: errorMessage(error) }, 'could not record the end of a fleet task');
    });
    this.finishing.add(finished);
    void finished.finally(() => this.finishing.delete(finished));
  }

  /** Called by the pool when a task's turn comes: take an agent slot, make the project and the session. */
  private async prepare(runtime: FleetRuntime, taskId: string): Promise<AgentConfig> {
    const { sessions, projects, slots, store } = this.deps;
    const fleet = runtime.row;
    const task = runtime.tasks.get(taskId) as FleetTaskRow;
    const state = runtime.runtime.get(taskId) as TaskRuntime;
    const identity: SessionIdentity = { owner: fleet.owner, key_id: fleet.key_id, user_id: fleet.user_id };
    state.release = await slots.acquire(fleet.owner, state.abort.signal);
    const principal = sessions.principalOf(identity);

    let projectId = task.project_id;
    if (!projectId) {
      requireProjectsScope(principal);
      const per = fleet.per_task ?? {};
      const created = await projects.create(principal, {
        name: `${per.name_prefix?.trim() || fleet.name} #${task.idx + 1}`.slice(0, 120),
        description: `Task ${task.idx + 1} of fleet ${fleet.name}`,
        ...(per.template ? { template: per.template } : {}),
        ...(per.git ? { git: per.git } : {}),
        ...(per.network ? { network: per.network } : {}),
        shared_with: [],
      });
      projectId = created.id;
    }
    // Checked again for every task: the project may have been unshared from this fleet's key since it started.
    const project = projects.require(principal, projectId);
    if (state.abort.signal.aborted) throw new Error('cancelled');

    const session = sessions.create(identity, project, { model: fleet.model, mode: fleet.permission_mode, options: fleet.options }, { title: task.label, fleet_id: fleet.id });
    task.project_id = projectId;
    task.session_id = session.id;
    task.state = 'running';
    task.attempts += 1;
    task.error = null;
    task.started_at = nowS();
    task.finished_at = null;
    store.saveTask(task);

    const pool = runtime.pool;
    const { live, config } = await sessions.openForPool(
      session,
      {
        steer: (input) => pool.steer(taskId, input.text),
        abort: () => void pool.cancel(taskId),
        resolvePermission: (requestId, response) => pool.resolvePermission(taskId, requestId, response),
        resolveQuestion: (requestId, answer, cancelled) => pool.resolveAskUser(taskId, requestId, { answer, cancelled }),
        setPermissionMode: (mode) => pool.setPermissionMode(taskId, mode),
      },
      'batch',
    );
    state.live = live;
    state.started = true;
    this.notify(runtime);
    return config;
  }

  private onPoolEvent(runtime: FleetRuntime, event: PoolEvent): void {
    if (event.type !== 'pool_agent_updated' && event.type !== 'pool_agent_added') return;
    const state = runtime.runtime.get(event.agent.id);
    const task = runtime.tasks.get(event.agent.id);
    if (!state || !task) return;
    state.snapshot = event.agent;
    if (state.started && OPEN_STATES.includes(task.state)) {
      const next: FleetTaskState = event.agent.state === 'waiting-permission' ? 'awaiting_permission' : 'running';
      if (task.state !== next && (event.agent.state === 'running' || event.agent.state === 'waiting-permission')) {
        task.state = next;
        this.deps.store.saveTask(task);
      }
    }
    this.notify(runtime);
  }

  private async onTaskDone(runtime: FleetRuntime, task: FleetTaskRow, result: PoolTaskResult): Promise<void> {
    const state = runtime.runtime.get(task.id);
    const cancelled = result.state === 'cancelled';
    try {
      if (state?.live) {
        const session = state.live.row;
        await this.deps.sessions.closeFromPool(state.live, result.result ?? null, result.usage, result.error, cancelled);
        task.usage = { ...session.usage };
        task.turns = session.turns;
        task.tool_calls = session.tool_calls;
      }
    } catch (error) {
      this.deps.ctx.log.warn({ fleet: runtime.row.id, task: task.id, err: errorMessage(error) }, 'error while closing a fleet session');
    } finally {
      state?.release?.();
      runtime.runtime.delete(task.id);
    }
    if (this.stopping && cancelled) {
      // The server is stopping: what never started stays queued for the next start; the rest was cut short.
      task.state = state?.started ? 'interrupted' : 'queued';
      if (task.state === 'interrupted') {
        task.error = 'the server stopped during the run';
        task.finished_at = nowS();
      }
    } else {
      task.state = result.state === 'done' ? 'done' : cancelled ? 'cancelled' : 'failed';
      task.error = result.state === 'done' ? null : (result.error ?? (cancelled ? 'cancelled' : 'the agent failed'));
      task.finished_at = nowS();
    }
    task.result_text = result.text ?? '';
    this.deps.store.saveTask(task);
    this.settle(runtime);
    this.notify(runtime, true);
  }

  /** When no task is open any more, close the fleet. */
  private settle(runtime: FleetRuntime): void {
    if (this.stopping) return;
    const open = [...runtime.tasks.values()].some((task) => OPEN_STATES.includes(task.state));
    if (open) return;
    runtime.row.state = runtime.cancelling ? 'cancelled' : 'done';
    runtime.row.finished_at = nowS();
    runtime.cancelling = false;
    this.deps.store.setFleetState(runtime.row.id, runtime.row.state, runtime.row.finished_at);
  }

  // ---- control ----

  cancel(row: FleetRow): Fleet {
    const runtime = this.fleets.get(row.id);
    if (!runtime || runtime.row.state !== 'running') return this.toApi(row);
    runtime.cancelling = true;
    for (const state of runtime.runtime.values()) state.abort.abort();
    runtime.pool.cancelAll('the fleet was cancelled');
    this.notify(runtime, true);
    return this.toApi(runtime.row);
  }

  /** Run failed, cancelled and interrupted tasks again (each in a new session). */
  retry(row: FleetRow): Fleet {
    if (this.stopping) throw new ApiError(503, 'model_unavailable', 'the server is stopping');
    if (row.project_id) {
      const principal = this.deps.sessions.principalOf({ owner: row.owner, key_id: row.key_id, user_id: row.user_id });
      const project = this.deps.projects.get(row.project_id);
      if (!project || !this.deps.projects.canSee(principal, project)) throw new ApiError(403, 'forbidden', 'this project is no longer shared with this credential');
    }
    const runtime = this.open(this.fleets.get(row.id)?.row ?? row, this.deps.store.fleetTasks(row.id));
    const again = [...runtime.tasks.values()].filter((task) => task.state === 'failed' || task.state === 'cancelled' || task.state === 'interrupted');
    if (again.length === 0) throw new ApiError(409, 'conflict', 'no failed, cancelled or interrupted task to retry');
    runtime.row.state = 'running';
    runtime.row.finished_at = null;
    runtime.cancelling = false;
    this.deps.store.setFleetState(row.id, 'running', null);
    for (const task of again.sort((a, b) => a.idx - b.idx)) {
      task.state = 'queued';
      task.error = null;
      task.result_text = '';
      task.finished_at = null;
      // A shared project is reused; a per-task project is made fresh for the new attempt.
      if (!runtime.row.project_id) task.project_id = null;
      this.deps.store.saveTask(task);
      this.submit(runtime, task);
    }
    this.notify(runtime, true);
    return this.toApi(runtime.row);
  }

  results(row: FleetRow): FleetResult[] {
    return this.tasksOf(row).map((task) => ({
      task_id: task.id,
      index: task.idx,
      label: task.label,
      prompt: task.prompt,
      state: task.state,
      session_id: task.session_id,
      project_id: task.project_id,
      text: task.result_text,
      error: task.error,
      usage: task.usage as AgentUsage,
      turns: task.turns,
      duration_ms: task.started_at !== null && task.finished_at !== null ? Math.round((task.finished_at - task.started_at) * 1000) : null,
    }));
  }

  delete(row: FleetRow): void {
    const runtime = this.fleets.get(row.id);
    if (runtime?.row.state === 'running') throw new ApiError(409, 'conflict', 'cancel the fleet before deleting it');
    if (runtime) {
      for (const close of [...runtime.closers]) close();
      this.fleets.delete(row.id);
    }
    this.deps.store.deleteFleet(row.id);
  }

  // ---- live updates ----

  private notify(runtime: FleetRuntime, now = false): void {
    if (runtime.subscribers.size === 0) return;
    const fire = (): void => {
      runtime.notifyTimer = null;
      const fleet = this.toApi(runtime.row);
      for (const subscriber of runtime.subscribers) {
        try {
          subscriber(fleet);
        } catch {
          // a broken subscriber must not stop the others
        }
      }
    };
    if (now) {
      if (runtime.notifyTimer) clearTimeout(runtime.notifyTimer);
      fire();
    } else {
      runtime.notifyTimer ??= setTimeout(fire, 250);
    }
  }

  /** Whole-fleet updates, throttled. For a fleet that is not running there is nothing to follow: null. */
  subscribe(row: FleetRow, deliver: (fleet: Fleet) => void, onClose: () => void): (() => void) | null {
    const runtime = this.fleets.get(row.id);
    if (!runtime) return null;
    runtime.subscribers.add(deliver);
    runtime.closers.add(onClose);
    return () => {
      runtime.subscribers.delete(deliver);
      runtime.closers.delete(onClose);
    };
  }

  // ---- restart ----

  /** Pick up the fleets of the previous process. See the class comment for the policy. */
  resume(): { requeued: number; interrupted: number } {
    let requeued = 0;
    let interrupted = 0;
    for (const row of this.deps.store.fleetsInState('running')) {
      const tasks = this.deps.store.fleetTasks(row.id);
      for (const task of tasks) {
        if (task.state === 'running' || task.state === 'awaiting_permission') {
          task.state = 'interrupted';
          task.error = 'the server restarted during the run';
          task.finished_at = nowS();
          this.deps.store.saveTask(task);
          interrupted += 1;
        }
      }
      const queued = tasks.filter((task) => task.state === 'queued');
      const runtime = this.open(row, tasks);
      if (queued.length === 0) {
        this.settle(runtime);
        continue;
      }
      for (const task of queued) this.submit(runtime, task);
      requeued += queued.length;
    }
    return { requeued, interrupted };
  }

  prune(): void {
    const days = this.deps.config().fleets.retention_days;
    if (days > 0) this.deps.store.pruneFleets(nowS() - days * 86_400);
  }

  running(): number {
    let count = 0;
    for (const runtime of this.fleets.values()) if (runtime.row.state === 'running') count += 1;
    return count;
  }

  async stop(): Promise<void> {
    this.stopping = true;
    const pending: Promise<void>[] = [];
    for (const runtime of this.fleets.values()) {
      if (runtime.notifyTimer) clearTimeout(runtime.notifyTimer);
      for (const state of runtime.runtime.values()) state.abort.abort();
      runtime.pool.cancelAll('the server is stopping');
      pending.push(runtime.pool.onIdle());
      for (const close of [...runtime.closers]) close();
    }
    await Promise.race([Promise.allSettled(pending), new Promise((resolve) => setTimeout(resolve, 8000))]);
    // Let the task-done handlers write their final state.
    await Promise.race([Promise.allSettled([...this.finishing]), new Promise((resolve) => setTimeout(resolve, 5000))]);
  }
}
