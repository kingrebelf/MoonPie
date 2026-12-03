import { Agent, type AgentConfig, type RunResult } from '../agent/agent.js';
import type { HarnessEvent, HarnessEventListener, HarnessEventPayload, PermissionResponse, AskUserResponse } from '../events.js';
import { LlmClient } from '../llm/client.js';
import { addUsage, emptyUsage, type Usage } from '../types.js';
import { errorMessage } from '../util/async.js';
import { newId } from '../util/ids.js';
import { clip } from '../util/truncate.js';
import { fetchCapacity, serverParallel, type ServerCapacity } from './capacity.js';
import { WorkerHub } from './hub.js';
import { layers, planTask, type PlanResult } from './plan.js';
import { DEFAULT_SWARM_BUDGET, type PlanSubtask, type SwarmBudget, type SwarmIsolation, type SwarmMode, type SwarmPlan, type WorkerSnapshot } from './types.js';
import { Worktrees } from './worktree.js';

export interface SwarmOptions {
  /** Config of every worker (and of the integrator): llm, env, permissions, context window... */
  agentConfig: AgentConfig;
  mode: SwarmMode;
  /** Most workers running at once the owner allows. Default 8. */
  maxParallel?: number;
  isolation?: SwarmIsolation;
  budget?: Partial<SwarmBudget>;
  /** Model used for planning (and integration). Default: the worker model. */
  plannerLlm?: LlmClient;
  /** Name of the worker model (for capacity lookup and display). */
  model?: string;
  /** Server capacity: a function, false to skip, or default (read `GET /api/llm/capacity` of the LLM's server). */
  capacity?: (() => Promise<ServerCapacity | null>) | false;
  /** Run the task as one agent when the planner does not split it. Default: a fresh agent with `agentConfig`. */
  runSingle?: (task: string, signal: AbortSignal) => Promise<RunResult>;
  /** Ids on the events (a desktop session passes its own agent's id so the events land in its transcript). */
  agentId?: string;
  sessionId?: string;
  id?: string;
  onEvent?: HarnessEventListener;
  /** Run the integrator (review, conflicts, tests, final answer). Default true. */
  integrate?: boolean;
}

export interface SwarmResult {
  status: 'completed' | 'single' | 'failed' | 'cancelled' | 'budget';
  finalText: string;
  plan: SwarmPlan | null;
  workers: WorkerSnapshot[];
  usage: Usage;
  durationMs: number;
  /** Why it ran as one agent, failed or stopped. */
  detail?: string;
}

const WORKER_SYSTEM = `You are one worker in a team of AI agents working in parallel on one task. Do only your part. Other workers change other files at the same time: do not change files outside your part, do not revert changes you did not make, and do not run commands that rewrite the whole tree (formatters over everything, git checkout/reset/stash). Use project_notes to read decisions of the team and to add facts others need. Finish with a short report.`;

/**
 * Swarm mode: plan, run the subtasks in parallel (a DAG, through an `AgentPool`, with write locks or git worktrees),
 * integrate, answer. Small or sequential tasks run as one agent. docs/SWARM.md.
 */
export class Swarm {
  readonly id: string;
  private readonly listeners = new Set<HarnessEventListener>();
  private seq = 0;
  private readonly abort = new AbortController();
  private hub: WorkerHub | null = null;
  private plannerUsage: Usage = emptyUsage();
  private integratorUsage: Usage = emptyUsage();
  private integrator: Agent | null = null;
  private readonly budget: SwarmBudget;
  private budgetHit: string | null = null;

  constructor(private readonly options: SwarmOptions) {
    this.id = options.id ?? newId('swarm').replace(/[^A-Za-z0-9_-]/g, '');
    this.budget = { ...DEFAULT_SWARM_BUDGET, ...options.budget };
    if (options.onEvent) this.listeners.add(options.onEvent);
  }

  on(listener: HarnessEventListener): () => void {
    this.listeners.add(listener);
    return () => this.listeners.delete(listener);
  }

  private emit(payload: HarnessEventPayload): void {
    const agentId = this.options.agentId ?? `swarm-${this.id}`;
    const event = { id: newId('evt'), seq: ++this.seq, ts: Date.now(), agentId, rootAgentId: agentId, ...(this.options.sessionId ? { sessionId: this.options.sessionId } : {}), ...payload } as HarnessEvent;
    for (const listener of this.listeners) {
      try {
        listener(event);
      } catch {
        // A broken listener must not break the swarm.
      }
    }
  }

  /** Stop everything: planner, workers, integrator. */
  cancel(reason = 'Cancelled by the user'): void {
    if (!this.abort.signal.aborted) this.abort.abort(new Error(reason));
    this.hub?.cancelAll(reason);
    this.integrator?.abort(reason);
  }

  workers(): WorkerSnapshot[] {
    return this.hub?.snapshot() ?? [];
  }

  resolvePermission(workerId: string, requestId: string, response: PermissionResponse): boolean {
    if (workerId === 'integrator') return this.integrator?.resolvePermission(requestId, response) ?? false;
    return this.hub?.resolvePermission(workerId, requestId, response) ?? false;
  }

  resolveQuestion(workerId: string, requestId: string, response: AskUserResponse): boolean {
    if (workerId === 'integrator') return this.integrator?.resolveAskUser(requestId, response) ?? false;
    return this.hub?.resolveQuestion(workerId, requestId, response) ?? false;
  }

  /** A message from the user to one worker (its tab's composer). */
  messageWorker(workerId: string, text: string): void {
    if (workerId === 'integrator') {
      this.integrator?.steer(text);
      return;
    }
    this.hub?.message(workerId, text, 'user', 'user_direct');
  }

  usage(): Usage {
    return addUsage(addUsage(this.plannerUsage, this.integratorUsage), this.hub?.usage() ?? emptyUsage());
  }

  private checkBudget(): void {
    if (this.budgetHit) return;
    const used = this.usage().totalTokens;
    if (used > this.budget.maxTokens) this.budgetHit = `token budget reached (${used} > ${this.budget.maxTokens})`;
    if (this.budgetHit) this.cancel(this.budgetHit);
  }

  private async workspaceFacts(): Promise<string> {
    const env = this.options.agentConfig.env;
    const lines: string[] = [`Working directory: ${env.cwd}`];
    try {
      const files = await env.exec('git ls-files 2>/dev/null | head -300 || ls -R | head -300', { timeoutMs: 15_000, signal: this.abort.signal });
      if (files.stdout.trim()) lines.push(`Files:\n${files.stdout.trim()}`);
      else {
        const listing = await env.readdir(env.cwd);
        lines.push(`Top level: ${listing.map((entry) => entry.name + (entry.type === 'dir' ? '/' : '')).join(', ')}`);
      }
    } catch {
      // Nothing to show.
    }
    for (const name of ['MOONPIE.md', 'AGENTS.md', 'CLAUDE.md', 'README.md']) {
      try {
        const text = new TextDecoder().decode(await env.readFile(env.path.join(env.cwd, name)));
        lines.push(`${name} (start):\n${clip(text, 1500)}`);
        break;
      } catch {
        // Not there.
      }
    }
    return lines.join('\n\n');
  }

  private async concurrency(plan: SwarmPlan): Promise<number> {
    const ownerMax = Math.max(1, this.options.maxParallel ?? 8);
    const width = Math.max(1, ...layers(plan.subtasks).map((layer) => layer.length));
    let capacity: ServerCapacity | null = null;
    if (this.options.capacity !== false) {
      try {
        if (typeof this.options.capacity === 'function') capacity = await this.options.capacity();
        else {
          const llm = this.options.agentConfig.llm;
          const config = llm instanceof LlmClient ? llm.config : llm;
          capacity = await fetchCapacity(config.baseUrl, config.apiKey);
        }
      } catch {
        capacity = null;
      }
    }
    const model = this.options.model ?? (this.options.agentConfig.llm instanceof LlmClient ? this.options.agentConfig.llm.config.model : this.options.agentConfig.llm.model);
    const server = serverParallel(capacity, model);
    const concurrency = Math.max(1, Math.min(ownerMax, width, server ?? ownerMax, this.budget.maxAgents));
    const parts = [`owner limit ${ownerMax}`, `plan width ${width}`, server === null ? 'server capacity unknown' : `server can run ${server} at once`];
    this.emit({ type: 'swarm_capacity', swarmId: this.id, concurrency, ownerMax, serverParallel: server, planWidth: width, detail: parts.join(', ') });
    return concurrency;
  }

  async run(task: string): Promise<SwarmResult> {
    const started = Date.now();
    const isolation = this.options.isolation ?? 'locks';
    const signal = this.abort.signal;
    const wall = setTimeout(() => {
      this.budgetHit = `time budget reached (${Math.round(this.budget.maxWallMs / 1000)} s)`;
      this.cancel(this.budgetHit);
    }, this.budget.maxWallMs);
    wall.unref?.();
    this.emit({ type: 'swarm_started', swarmId: this.id, task, mode: this.options.mode, isolation, budget: this.budget });
    const finish = (result: Omit<SwarmResult, 'usage' | 'durationMs' | 'workers'>): SwarmResult => {
      clearTimeout(wall);
      const full: SwarmResult = { ...result, usage: this.usage(), durationMs: Date.now() - started, workers: this.workers() };
      this.emit({ type: 'swarm_finished', swarmId: this.id, status: full.status, finalText: full.finalText, usage: full.usage, durationMs: full.durationMs, workers: full.workers.length, ...(full.detail ? { detail: full.detail } : {}) });
      return full;
    };
    const workerLlm = this.options.agentConfig.llm instanceof LlmClient ? this.options.agentConfig.llm : new LlmClient(this.options.agentConfig.llm);
    const planner = this.options.plannerLlm ?? workerLlm;

    // ---- (a)+(b) plan
    let planned: PlanResult;
    if (this.options.mode === 'off') {
      planned = { plan: { split: false, reason: 'swarm mode is off', sharedContext: '', subtasks: [], integration: '' }, attempts: 0, usage: emptyUsage() };
    } else {
      try {
        planned = await planTask({
          task,
          mode: this.options.mode,
          maxSubtasks: Math.min(12, this.budget.maxAgents - 1),
          workspace: await this.workspaceFacts(),
          llm: planner,
          signal,
          extraBody: this.options.agentConfig.auxiliaryRequestBody,
        });
      } catch (error) {
        if (signal.aborted) return finish({ status: this.budgetHit ? 'budget' : 'cancelled', finalText: '', plan: null, detail: this.budgetHit ?? 'cancelled while planning' });
        planned = { plan: { split: false, reason: `planning failed: ${errorMessage(error)}`, sharedContext: '', subtasks: [], integration: '' }, attempts: 1, usage: emptyUsage() };
      }
    }
    this.plannerUsage = planned.usage;
    const plan = planned.plan;
    this.emit({ type: 'swarm_decision', swarmId: this.id, split: plan.split, reason: plan.reason || (plan.split ? 'the task has independent parts' : 'one agent is enough'), plan: plan.split ? plan : null, attempts: planned.attempts });

    if (!plan.split) {
      try {
        const run = this.options.runSingle
          ? await this.options.runSingle(task, signal)
          : await new Agent({ ...this.options.agentConfig }).run(task, { signal });
        return finish({ status: run.status === 'aborted' ? 'cancelled' : run.status === 'error' ? 'failed' : 'single', finalText: run.finalText, plan: null, detail: plan.reason });
      } catch (error) {
        return finish({ status: 'failed', finalText: '', plan: null, detail: errorMessage(error) });
      }
    }

    // ---- (c) execute the DAG
    const env = this.options.agentConfig.env;
    const worktrees = isolation === 'worktrees' ? await Worktrees.open(env, env.cwd, this.id).catch(() => null) : null;
    const effectiveIsolation: SwarmIsolation = worktrees ? isolation : 'locks';
    const concurrency = await this.concurrency(plan);
    const shared = sharedPrefix(task, plan);
    const model = this.options.model ?? workerLlm.config.model;
    const hub = new WorkerHub({
      swarmId: this.id,
      workerConfig: { ...this.options.agentConfig, llm: workerLlm },
      workerModel: model,
      concurrency,
      isolation: effectiveIsolation,
      worktrees,
      root: env.cwd,
      sharedPrefix: () => shared,
      workerSystem: WORKER_SYSTEM,
      emit: (payload) => this.emit(payload),
      questionTarget: 'user',
      swarmSize: concurrency,
      onChange: () => this.checkBudget(),
    });
    this.hub = hub;
    const started_ = new Set<string>();
    const failed = new Set<string>();
    const merged = new Set<string>();
    const conflicts: { id: string; conflict: string; patch: string }[] = [];
    const launch = (subtask: PlanSubtask): void => {
      started_.add(subtask.id);
      if (started_.size > this.budget.maxAgents - 1) {
        failed.add(subtask.id);
        return;
      }
      const depReports = subtask.dependsOn.map((dep) => hub.summaryOf(dep)).filter(Boolean).join('\n\n');
      hub.spawn({
        id: subtask.id,
        title: subtask.title,
        brief: [subtask.goal, subtask.context && `Context: ${subtask.context}`, depReports && `Results of the parts you depend on:\n${depReports}`].filter(Boolean).join('\n\n'),
        writes: subtask.writes,
        reads: subtask.reads,
        dependsOn: subtask.dependsOn,
        from: 'planner',
      });
    };
    try {
      while (!signal.aborted) {
        const ready = plan.subtasks.filter((subtask) => !started_.has(subtask.id) && subtask.dependsOn.every((dep) => hub.isSettled(dep) && started_.has(dep)));
        // A subtask whose dependency failed still runs (it is told); the integrator sorts it out.
        for (const subtask of ready) launch(subtask);
        const open = [...started_].filter((id) => !hub.isSettled(id));
        if (open.length === 0 && started_.size === plan.subtasks.length) break;
        if (open.length === 0 && ready.length === 0) break;
        // Worktree isolation: merge each finished worker as soon as it is done, so dependants start from its result.
        await hub.wait({ ids: open, timeoutMs: 30_000, signal });
        if (worktrees) {
          for (const id of [...started_]) {
            const snap = hub.get(id);
            if (snap && hub.isSettled(id) && snap.state === 'done' && !merged.has(id)) {
              merged.add(id);
              const result = await hub.merge(id);
              if (result && !result.ok) conflicts.push({ id, conflict: result.conflict ?? 'conflict', patch: result.patchFile ?? '' });
            }
          }
        }
        for (const id of started_) if (hub.get(id)?.state === 'failed' || hub.get(id)?.state === 'cancelled') failed.add(id);
      }
    } catch (error) {
      if (!signal.aborted) failed.add(`internal: ${errorMessage(error)}`);
    }
    if (signal.aborted) {
      await worktrees?.cleanup().catch(() => undefined);
      return finish({ status: this.budgetHit ? 'budget' : 'cancelled', finalText: '', plan, detail: this.budgetHit ?? 'cancelled' });
    }

    // ---- (d) integrate
    const workers = hub.snapshot();
    let finalText = workers.map((worker) => `## ${worker.name}: ${worker.title} (${worker.state})\n${worker.report ?? ''}`).join('\n\n');
    if (this.options.integrate !== false) {
      const integrationPrompt = [
        `You integrate the work of ${workers.length} parallel workers on this task:\n${task}`,
        `Plan check: ${plan.integration || 'review the changes and run the project\'s tests if it has any'}`,
        `Worker reports:\n${workers.map((worker) => hub.summaryOf(worker.id)).join('\n\n')}`,
        conflicts.length ? `These changes could not be applied automatically (resolve them from the patch files):\n${conflicts.map((c) => `- ${c.id}: ${c.patch}\n  ${clip(c.conflict, 400)}`).join('\n')}` : '',
        failed.size ? `Did not finish: ${[...failed].join(', ')}. Do what is missing if it is small, otherwise say so.` : '',
        'Steps: 1) look at the changed files and check they fit together; 2) fix what does not; 3) run the tests or build if the project has them; 4) answer the user with a short summary of what was done and anything left.',
      ].filter(Boolean).join('\n\n');
      this.integrator = new Agent({ ...this.options.agentConfig, llm: workerLlm, id: `wkr-${this.id}-integrator` });
      const snap: WorkerSnapshot = { ...emptyWorker('integrator', 'Integrate, check and answer', model), state: 'running', startedAt: Date.now() };
      this.emit({ type: 'worker_updated', worker: snap });
      hub.record('planner', 'integrator', 'brief', integrationPrompt, 0);
      const off = this.integrator.on((event) => this.emit({ type: 'worker_event', workerId: 'integrator', event }));
      const result = await this.integrator.run(integrationPrompt, { signal }).catch((error: unknown): RunResult => ({ status: 'error', finalText: '', turns: 0, usage: emptyUsage(), error: { message: errorMessage(error), code: 'internal' } }));
      off();
      this.integratorUsage = this.integrator.getTotalUsage();
      this.emit({ type: 'worker_updated', worker: { ...snap, state: result.status === 'completed' ? 'done' : 'failed', finishedAt: Date.now(), usage: this.integratorUsage, report: clip(result.finalText, 6000), activity: result.status === 'completed' ? 'Done' : `Ended: ${result.status}` } });
      if (result.finalText.trim()) finalText = result.finalText;
      if (signal.aborted) {
        await worktrees?.cleanup().catch(() => undefined);
        return finish({ status: this.budgetHit ? 'budget' : 'cancelled', finalText, plan, detail: this.budgetHit ?? 'cancelled' });
      }
    }
    await worktrees?.cleanup().catch(() => undefined);
    const status = failed.size === workers.length ? 'failed' : 'completed';
    return finish({ status, finalText, plan, ...(failed.size ? { detail: `not finished: ${[...failed].join(', ')}` } : {}) });
  }
}

/** The text every worker's first message starts with, identical for all of them (shared, cacheable prefix). */
export function sharedPrefix(task: string, plan: SwarmPlan): string {
  const parts = [
    `# Team task\n${task}`,
    plan.sharedContext ? `# Shared context\n${plan.sharedContext}` : '',
    `# The parts (each done by one worker)\n${plan.subtasks.map((subtask) => `- ${subtask.id}: ${subtask.title}${subtask.writes.length ? ` (changes ${subtask.writes.join(', ')})` : ''}${subtask.dependsOn.length ? ` after ${subtask.dependsOn.join(', ')}` : ''}`).join('\n')}`,
  ];
  return parts.filter(Boolean).join('\n\n');
}

export function emptyWorker(id: string, title: string, model: string): WorkerSnapshot {
  return {
    id, name: id, title, state: 'queued', model, activity: 'Queued', turns: 0, toolCalls: 0, toolErrors: 0, usage: emptyUsage(), contextTokens: 0, contextWindow: 0,
    lastText: '', report: null, summary: null, dependsOn: [], writes: [], worktree: null, sessionId: null, agentId: null, pendingPermissions: 0, pendingQuestion: null,
    runs: 0, startedAt: null, finishedAt: null, error: null,
  };
}
