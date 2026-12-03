import { promises as fs } from 'node:fs';
import nodePath from 'node:path';
import { z } from 'zod';
import { Agent, type AgentConfig, type RunResult, type UserInput } from '../agent/agent.js';
import type { AskUserResponse, HarnessEvent, HarnessEventListener, HarnessEventPayload, PermissionResponse } from '../events.js';
import { LlmClient } from '../llm/client.js';
import type { SessionStore } from '../session/store.js';
import { createDefaultRegistry } from '../tools/index.js';
import { ToolRegistry } from '../tools/registry.js';
import { defineTool, type Tool } from '../tools/types.js';
import { addUsage, type TranscriptMessage, type Usage } from '../types.js';
import { errorMessage } from '../util/async.js';
import { newId } from '../util/ids.js';
import { clip } from '../util/truncate.js';
import { fetchCapacity, serverParallel, type ServerCapacity } from './capacity.js';
import { WorkerHub, type HubState } from './hub.js';
import { layers, planTask } from './plan.js';
import type { OrchestratorMessage, SwarmIsolation, WorkerSnapshot } from './types.js';
import { Worktrees } from './worktree.js';

export interface OrchestratorOptions {
  /** The coordinator: its llm (the orchestrator model), env (read-only use), session, permissions... */
  orchestratorConfig: AgentConfig;
  /** Every worker: its llm (the worker model), env, permissions, context window... */
  workerConfig: AgentConfig;
  orchestratorModel?: string;
  workerModel?: string;
  /** Other models `start_worker` may pick, by name (a per-worker override). */
  workerModels?: Record<string, LlmClient>;
  /** Workers running at once (owner limit). Default 4. The server's capacity caps it further. */
  maxParallel?: number;
  /** Workers started in all. Default 12. */
  maxWorkers?: number;
  isolation?: SwarmIsolation;
  capacity?: (() => Promise<ServerCapacity | null>) | false;
  /** Persist workers' transcripts and the coordination state here (with `sessionId`). */
  store?: SessionStore;
  sessionId?: string;
  /** Coordinator turns per user message (its step limit). Default 40. */
  maxTurns?: number;
  /** Worker turns per run. Default: the worker config's. */
  workerMaxTurns?: number;
  onEvent?: HarnessEventListener;
  id?: string;
}

const COORDINATOR = `You are the coordinator of a small team of AI workers. You talk with the user and run the team. You do NOT edit files or run commands yourself: workers do that. You may read files to understand the task.

Work in this loop:
1. PLAN: decide the parts. Write them down with todo_write. A small or step-by-step task gets ONE worker. Independent parts (different files or topics) get one worker each.
2. BRIEF: call start_worker once per part. Workers cannot see this conversation: the task text must say the goal, the files it may change, the facts and decisions it needs, and what to report.
3. CHECK: call wait_workers. Read the reports. If one worker's result matters to another (a name, an interface, a decision), pass it on with message_worker in one or two sentences, and keep shared decisions in notes. If a worker failed, use control_worker to retry it with a clearer note, or give the part to a new worker.
4. ANSWER: when the work is done, tell the user in plain words what was done, by which worker, and what is left.

Rules: one tool call at a time is fine. Keep messages short. Never invent a worker's result: wait for it.`;

/**
 * An orchestrator session: a long-lived conversational coordinator that runs worker sessions (each a full agent with
 * its own context), relays between them, keeps shared notes, and reports to the user. The coordinator sees compact
 * summaries only, so a small model can coordinate. Everything that passes between the parties is an
 * `orchestrator_message` event. docs/SWARM.md, "Orchestrator sessions".
 */
export class OrchestratorSession {
  readonly id: string;
  readonly agent: Agent;
  readonly hub: WorkerHub;
  private readonly listeners = new Set<HarnessEventListener>();
  private seq = 0;
  /** Things the coordinator must hear on its next turn (the user wrote to a worker directly, a worker finished). */
  private pendingNotes: string[] = [];
  private saveTimer: NodeJS.Timeout | null = null;
  private fallbacks = 0;

  private constructor(
    private readonly options: OrchestratorOptions,
    private readonly worktrees: Worktrees | null,
    concurrency: number,
  ) {
    this.id = options.id ?? options.sessionId ?? newId('orch');
    if (options.onEvent) this.listeners.add(options.onEvent);
    const orchestratorModel = options.orchestratorModel ?? modelOf(options.orchestratorConfig.llm);
    const workerModel = options.workerModel ?? modelOf(options.workerConfig.llm);
    this.agent = new Agent({
      ...options.orchestratorConfig,
      systemPrompt: COORDINATOR,
      tools: this.coordinatorTools(),
      extraTools: [],
      maxTurns: options.maxTurns ?? 40,
      onEvent: (event) => this.dispatch(event),
      subagents: { maxDepth: 0 },
    });
    this.hub = new WorkerHub({
      swarmId: this.id.replace(/[^A-Za-z0-9_-]/g, '').slice(0, 40) || 'orch',
      workerConfig: { ...options.workerConfig, ...(options.workerMaxTurns ? { maxTurns: options.workerMaxTurns } : {}) },
      workerModel,
      ...(options.workerModels ? { workerModels: options.workerModels } : {}),
      concurrency,
      isolation: this.worktrees ? (options.isolation ?? 'locks') : 'locks',
      worktrees: this.worktrees,
      root: options.workerConfig.env.cwd,
      sharedPrefix: () => `# Team\nYou are a worker in a team run by a coordinator (model ${orchestratorModel}). The user talks to the coordinator; the coordinator briefs you.`,
      workerSystem: 'You are a worker in a team of AI agents run by a coordinator. Do your part only; other workers change other files at the same time. Use project_notes for shared decisions. Ask (ask_user) only when you cannot continue: the coordinator answers. Finish with a short report: what you changed (file names), how you checked it, what others must know.',
      emit: (payload) => this.emit(payload),
      questionTarget: 'orchestrator',
      ...(options.store ? { store: options.store } : {}),
      ...(options.sessionId ? { parentSessionId: options.sessionId } : {}),
      swarmSize: concurrency,
      onChange: () => this.scheduleSave(),
    });
  }

  /** Build a session, reading the server's capacity and, when `store` + `sessionId` are given, its saved state. */
  static async create(options: OrchestratorOptions): Promise<OrchestratorSession> {
    const ownerMax = Math.max(1, options.maxParallel ?? 4);
    let server: number | null = null;
    if (options.capacity !== false) {
      try {
        const capacity = typeof options.capacity === 'function' ? await options.capacity() : await (async () => {
          const llm = options.workerConfig.llm;
          const config = llm instanceof LlmClient ? llm.config : llm;
          return fetchCapacity(config.baseUrl, config.apiKey);
        })();
        server = serverParallel(capacity, options.workerModel ?? modelOf(options.workerConfig.llm));
      } catch {
        server = null;
      }
    }
    const concurrency = Math.max(1, Math.min(ownerMax, server ?? ownerMax));
    const worktrees = options.isolation === 'worktrees' ? await Worktrees.open(options.workerConfig.env, options.workerConfig.env.cwd, (options.sessionId ?? 'orch').slice(0, 24)).catch(() => null) : null;
    const session = new OrchestratorSession(options, worktrees, concurrency);
    session.emit({ type: 'swarm_capacity', swarmId: session.id, concurrency, ownerMax, serverParallel: server, planWidth: options.maxWorkers ?? 12, detail: `owner limit ${ownerMax}, ${server === null ? 'server capacity unknown' : `server can run ${server} at once`}` });
    await session.load();
    return session;
  }

  // ------------------------------------------------------------------ events

  on(listener: HarnessEventListener): () => void {
    this.listeners.add(listener);
    return () => this.listeners.delete(listener);
  }

  private dispatch(event: HarnessEvent): void {
    for (const listener of this.listeners) {
      try {
        listener(event);
      } catch {
        // ignore
      }
    }
  }

  private emit(payload: HarnessEventPayload): void {
    this.dispatch({ id: newId('evt'), seq: ++this.seq, ts: Date.now(), agentId: this.agent.id, rootAgentId: this.agent.id, ...(this.options.sessionId ? { sessionId: this.options.sessionId } : {}), ...payload } as HarnessEvent);
  }

  // ------------------------------------------------------------------ persistence

  private stateFile(): string | null {
    if (!this.options.store || !this.options.sessionId) return null;
    return nodePath.join(this.options.store.dir, `${this.options.sessionId}.orchestrator.json`);
  }

  private async load(): Promise<void> {
    const file = this.stateFile();
    if (!file) return;
    try {
      const state = JSON.parse(await fs.readFile(file, 'utf8')) as HubState & { pendingNotes?: string[] };
      this.hub.restore(state);
      this.pendingNotes = state.pendingNotes ?? [];
      // Tell listeners what is there, so a reopened session shows its workers at once.
      for (const worker of this.hub.snapshot()) this.emit({ type: 'worker_updated', worker });
    } catch {
      // New session.
    }
  }

  private scheduleSave(): void {
    if (this.saveTimer) return;
    this.saveTimer = setTimeout(() => {
      this.saveTimer = null;
      void this.save();
    }, 300);
  }

  async save(): Promise<void> {
    const file = this.stateFile();
    if (!file) return;
    const state = { ...this.hub.state(), pendingNotes: this.pendingNotes };
    try {
      await fs.mkdir(nodePath.dirname(file), { recursive: true });
      const tmp = `${file}.tmp`;
      await fs.writeFile(tmp, JSON.stringify(state));
      await fs.rename(tmp, file);
    } catch {
      // Best effort; the next change writes again.
    }
  }

  // ------------------------------------------------------------------ conversation

  isRunning(): boolean {
    return this.agent.isRunning();
  }

  /** One user message to the coordinator. Falls back to a plan-and-run autopilot when the model cannot drive its tools. */
  async run(input: string | UserInput, options: { signal?: AbortSignal } = {}): Promise<RunResult> {
    const text = typeof input === 'string' ? input : input.text;
    const notes = this.pendingNotes.splice(0);
    const full = notes.length ? `${text}\n\n[Since your last turn]\n${notes.join('\n')}` : text;
    const before = this.hub.snapshot().length;
    let invalid = 0;
    const off = this.agent.on((event) => {
      if (event.type === 'tool_call_finished' && event.agentId === this.agent.id && (event.outcome === 'invalid_args' || event.outcome === 'unknown_tool')) invalid += 1;
    });
    let result: RunResult;
    try {
      result = await this.agent.run(typeof input === 'string' ? full : { ...input, text: full }, options);
    } finally {
      off();
      void this.save();
    }
    const startedNone = this.hub.snapshot().length === before;
    const broken = result.status === 'error' && /tool_loop|empty_response|invalid/.test(result.error?.code ?? '');
    if ((broken || (invalid >= 3 && startedNone && result.status !== 'completed')) && !options.signal?.aborted) {
      return this.autopilot(text, `the coordinator model could not drive its tools (${result.error?.message ?? `${invalid} malformed calls`})`, options.signal);
    }
    return result;
  }

  /** Deterministic fallback: plan, run the parts as workers, wait, report. Same machinery, no tool calling needed. */
  private async autopilot(task: string, why: string, signal?: AbortSignal): Promise<RunResult> {
    this.fallbacks += 1;
    const llm = this.agent.llm;
    const planned = await planTask({ task, mode: 'auto', maxSubtasks: Math.min(6, this.options.maxWorkers ?? 12), workspace: `Working directory: ${this.options.workerConfig.env.cwd}`, llm, signal }).catch(() => null);
    const plan = planned?.plan;
    this.emit({ type: 'swarm_decision', swarmId: this.id, split: Boolean(plan?.split), reason: `fallback (${why}): ${plan?.reason ?? 'one worker'}`, plan: plan?.split ? plan : null, attempts: planned?.attempts ?? 0 });
    const parts = plan?.split ? layers(plan.subtasks).flat().map((id) => plan.subtasks.find((s) => s.id === id)!) : [{ id: `w${Date.now() % 1000}`, title: clip(task, 80), goal: task, context: '', writes: [], reads: [], dependsOn: [], size: 'medium' as const }];
    for (const part of parts) {
      if (signal?.aborted) break;
      if (part.dependsOn.length) await this.hub.wait({ ids: part.dependsOn, all: true, timeoutMs: 60 * 60_000, ...(signal ? { signal } : {}) });
      this.hub.spawn({ ...(plan?.split ? { name: part.id } : {}), title: part.title, brief: [part.goal, part.context, plan?.sharedContext].filter(Boolean).join('\n\n'), writes: part.writes, reads: part.reads, from: 'orchestrator' });
    }
    await this.hub.wait({ all: true, timeoutMs: 60 * 60_000, ...(signal ? { signal } : {}) });
    const summaries = this.hub.snapshot().slice(-parts.length).map((worker) => this.hub.summaryOf(worker.id)).join('\n\n');
    const answer = `I ran this with ${parts.length} worker${parts.length === 1 ? '' : 's'} (automatic mode, because ${why}).\n\n${summaries}`;
    if (!this.agent.isRunning()) this.agent.recordExchange(null, answer);
    return { status: 'completed', finalText: answer, turns: 1, usage: this.hub.usage() };
  }

  steer(input: string | UserInput): void {
    this.agent.steer(input);
  }

  abort(reason = 'Interrupted by user'): void {
    this.agent.abort(reason);
  }

  /** Stop every worker too. */
  stopAll(reason = 'Stopped by the user'): void {
    this.agent.abort(reason);
    this.hub.cancelAll(reason);
  }

  /** The user writes to a worker directly (its tab). The coordinator hears about it on its next turn. */
  messageWorker(workerId: string, text: string): ReturnType<WorkerHub['message']> {
    const result = this.hub.message(workerId, text, 'user', 'user_direct');
    const note = `The user wrote to worker ${this.hub.get(workerId)?.name ?? workerId} directly: "${clip(text, 400)}"`;
    if (this.agent.isRunning()) this.agent.steer(`[Note] ${note}`);
    else this.pendingNotes.push(note);
    this.scheduleSave();
    return result;
  }

  resolvePermission(workerId: string | null, requestId: string, response: PermissionResponse): boolean {
    return workerId ? this.hub.resolvePermission(workerId, requestId, response) : this.agent.resolvePermission(requestId, response);
  }

  resolveQuestion(workerId: string | null, requestId: string, response: AskUserResponse): boolean {
    return workerId ? this.hub.resolveQuestion(workerId, requestId, response) : this.agent.resolveAskUser(requestId, response);
  }

  workers(): WorkerSnapshot[] {
    return this.hub.snapshot();
  }

  messages(): (OrchestratorMessage & { ts: number })[] {
    return this.hub.messageLog();
  }

  notes(): string {
    return this.hub.readNotes();
  }

  getMessages(): TranscriptMessage[] {
    return this.agent.getMessages();
  }

  /** Coordinator plus every worker. */
  getTotalUsage(): Usage {
    return addUsage(this.agent.getTotalUsage(), this.hub.usage());
  }

  fallbackCount(): number {
    return this.fallbacks;
  }

  async idle(): Promise<void> {
    await this.agent.idle();
    await this.save();
  }

  async dispose(): Promise<void> {
    if (this.saveTimer) clearTimeout(this.saveTimer);
    await this.save();
    await this.hub.dispose();
    await this.agent.dispose();
    await this.worktrees?.cleanup().catch(() => undefined);
  }

  // ------------------------------------------------------------------ the coordinator's tools

  private coordinatorTools(): ToolRegistry {
    const base = createDefaultRegistry();
    const registry = new ToolRegistry();
    // Read-only tools of the default set, plus the plan and questions to the user.
    for (const name of ['read', 'glob', 'grep', 'ls', 'todo_write', 'ask_user']) {
      const tool = base.get(name);
      if (tool) registry.register(tool);
    }
    for (const tool of this.teamTools()) registry.register(tool);
    return registry;
  }

  private teamTools(): Tool[] {
    const hub = (): WorkerHub => this.hub;
    const maxWorkers = this.options.maxWorkers ?? 12;
    const list = (snaps: WorkerSnapshot[]): string => snaps.map((s) => `${s.name} [${s.state}] ${s.title}${s.pendingQuestion ? ` — asks: ${clip(s.pendingQuestion.question, 300)}` : ''}`).join('\n') || '(none)';
    const findName = z.preprocess((v) => (typeof v === 'number' ? `w${v}` : v), z.string().min(1));
    return [
      defineTool({
        name: 'start_worker',
        description: 'Start a worker (a full agent with its own context and all tools) on one part. It cannot see this conversation: say the goal, the files it may change, the facts it needs, and what to report.',
        schema: z.object({
          task: z.string().min(1).describe('Complete, self-contained instructions'),
          name: z.string().max(40).optional().describe('Short name, e.g. "api"'),
          files: z.array(z.string()).optional().describe('Files or globs it may change'),
          model: z.string().optional().describe('Model for this worker (optional)'),
        }),
        aliases: { brief: 'task', prompt: 'task', instructions: 'task', goal: 'task', writes: 'files', paths: 'files', title: 'name', worker: 'name' },
        risk: 'read',
        internal: true,
        concurrencySafe: false,
        summarize: (a) => `Start worker${a.name ? ` ${a.name}` : ''}: ${clip(a.task, 100)}`,
        execute: async (args) => {
          if (hub().snapshot().length >= maxWorkers) return { isError: true, content: `The team already has ${maxWorkers} workers (the limit). Send more work to an existing worker with message_worker.` };
          const name = args.name?.trim().replace(/\s+/g, '-');
          if (name && hub().get(name)) return { isError: true, content: `A worker named ${name} exists. Use message_worker to give it more work, or pick another name.` };
          try {
            const snap = hub().spawn({ name, title: clip(args.task.split('\n')[0] ?? args.task, 100), brief: args.task, writes: args.files ?? [], ...(args.model ? { model: args.model } : {}), from: 'orchestrator' });
            const running = hub().snapshot().filter((s) => !hub().isSettled(s.id)).length;
            return { content: `Started worker ${snap.name} (${snap.model}). ${running} worker(s) active. Call wait_workers to get results.`, meta: { workerId: snap.id } };
          } catch (error) {
            return { isError: true, content: errorMessage(error) };
          }
        },
      }),
      defineTool({
        name: 'message_worker',
        description: 'Send a short message to a worker: an answer to its question, a decision, or another worker\'s result it needs. It reaches the worker at once, or starts its next run.',
        schema: z.object({ worker: findName.describe('Worker name'), text: z.string().min(1) }),
        aliases: { name: 'worker', to: 'worker', id: 'worker', message: 'text', content: 'text' },
        risk: 'read',
        internal: true,
        concurrencySafe: false,
        summarize: (a) => `To ${a.worker}: ${clip(a.text, 100)}`,
        execute: async (args) => {
          try {
            const result = hub().message(args.worker, args.text, 'orchestrator');
            return { content: `Delivered to ${args.worker} (${result.delivered}).` };
          } catch (error) {
            return { isError: true, content: errorMessage(error) };
          }
        },
      }),
      defineTool({
        name: 'wait_workers',
        description: 'Wait until a worker finishes or asks a question (or the time runs out). Returns their short reports. Leave workers empty to wait for any.',
        schema: z.object({ workers: z.array(findName).optional(), seconds: z.number().min(1).max(900).optional() }),
        aliases: { names: 'workers', worker: 'workers', timeout: 'seconds', timeout_s: 'seconds' },
        risk: 'read',
        internal: true,
        concurrencySafe: false,
        summarize: (a) => `Wait for ${a.workers?.length ? a.workers.join(', ') : 'workers'}`,
        execute: async (args, ctx) => {
          const before = hub().snapshot();
          if (before.length === 0) return { content: 'No workers yet. Start one with start_worker.' };
          const result = await hub().wait({ ...(args.workers?.length ? { ids: args.workers } : {}), timeoutMs: (args.seconds ?? 180) * 1000, signal: ctx.signal });
          const finished = result.settled.map((s) => hub().summaryOf(s.id)).filter(Boolean).join('\n\n');
          const lines = [
            finished ? `Finished:\n${finished}` : '',
            result.questions.length ? `Questions (answer with message_worker):\n${list(result.questions)}` : '',
            result.running.length ? `Still working:\n${list(result.running)}` : '',
            result.timedOut ? 'The wait timed out; workers keep going. Wait again, or answer the user with what you have.' : '',
          ].filter(Boolean);
          return { content: lines.join('\n\n') || list(hub().snapshot()) };
        },
      }),
      defineTool({
        name: 'worker_report',
        description: 'The latest short report of a worker (or of all workers when no name is given).',
        schema: z.object({ worker: findName.optional() }),
        aliases: { name: 'worker', id: 'worker' },
        risk: 'read',
        internal: true,
        summarize: (a) => `Report of ${a.worker ?? 'all workers'}`,
        execute: async (args) => {
          if (!args.worker) return { content: hub().snapshot().map((s) => hub().summaryOf(s.id)).join('\n\n') || 'No workers yet.' };
          const summary = hub().summaryOf(args.worker);
          return summary ? { content: summary } : { isError: true, content: `There is no worker "${args.worker}". Workers: ${hub().snapshot().map((s) => s.name).join(', ') || 'none'}.` };
        },
      }),
      defineTool({
        name: 'control_worker',
        description: 'Stop a worker, or retry one that failed (with an optional note on what to do differently).',
        schema: z.object({ worker: findName, action: z.enum(['stop', 'retry']), note: z.string().optional() }),
        aliases: { name: 'worker', id: 'worker', command: 'action', message: 'note' },
        risk: 'read',
        internal: true,
        concurrencySafe: false,
        summarize: (a) => `${a.action === 'stop' ? 'Stop' : 'Retry'} ${a.worker}`,
        execute: async (args) => {
          try {
            if (args.action === 'stop') return hub().cancel(args.worker) ? { content: `Stopped ${args.worker}.` } : { isError: true, content: `There is no worker "${args.worker}".` };
            const snap = hub().retry(args.worker, args.note);
            return { content: `Retrying ${snap.name}.` };
          } catch (error) {
            return { isError: true, content: errorMessage(error) };
          }
        },
      }),
      defineTool({
        name: 'notes',
        description: 'Shared project notes every worker can read: decisions, interfaces, conventions. read, append a line, or replace all.',
        schema: z.object({ action: z.enum(['read', 'append', 'replace']).default('read'), text: z.string().optional() }),
        aliases: { mode: 'action', note: 'text', content: 'text' },
        risk: 'read',
        internal: true,
        concurrencySafe: false,
        summarize: (a) => (a.action === 'read' ? 'Read the notes' : `Notes: ${clip(a.text ?? '', 80)}`),
        execute: async (args) => {
          if (args.action === 'read') return { content: hub().readNotes() || '(empty)' };
          if (!args.text?.trim()) return { isError: true, content: 'Give the text.' };
          const change = hub().writeNotes('orchestrator', args.action, args.text);
          return { content: `Notes updated (version ${change.version}).` };
        },
      }),
    ];
  }
}

function modelOf(llm: AgentConfig['llm']): string {
  return llm instanceof LlmClient ? llm.config.model : llm.model;
}
