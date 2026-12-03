import { z } from 'zod';
import { Agent, type AgentConfig } from '../agent/agent.js';
import type { Environment } from '../env/types.js';
import type { AskUserResponse, HarnessEvent, HarnessEventPayload, PermissionResponse } from '../events.js';
import { LlmClient } from '../llm/client.js';
import { AgentPool, type PoolAgentSnapshot, type PoolEvent, type PoolTaskResult } from '../orchestrator/pool.js';
import type { SessionHandle, SessionStore } from '../session/store.js';
import { createDefaultRegistry } from '../tools/index.js';
import { defineTool, type Tool } from '../tools/types.js';
import { addUsage, emptyUsage, type TranscriptMessage, type Usage } from '../types.js';
import { deferred, type Deferred } from '../util/async.js';
import { newId } from '../util/ids.js';
import { clip, estimateTokens } from '../util/truncate.js';
import { guardWriteTools, WriteLocks } from './locks.js';
import type { NotesChange, OrchestratorMessage, OrchestratorMessageKind, SwarmIsolation, WorkerSnapshot, WorkerState } from './types.js';
import { CwdEnvironment, type MergeResult, type Worktrees } from './worktree.js';

/** The part of a worker that is persisted (orchestrator sessions resume from it). */
export interface StoredWorker {
  snapshot: WorkerSnapshot;
  brief: string;
  reads: string[];
}

export interface HubState {
  v: 1;
  workers: StoredWorker[];
  notes: string;
  notesHistory: NotesChange[];
  messages: (OrchestratorMessage & { ts: number })[];
  nextWorker: number;
}

export interface WorkerSpec {
  /** Stable id (a plan's subtask id); generated when omitted. */
  id?: string;
  name?: string;
  title: string;
  /** Everything the worker must know about its part (comes after the shared prefix). */
  brief: string;
  writes?: string[];
  reads?: string[];
  dependsOn?: string[];
  /** Model name from `workerModels`; default the hub's worker model. */
  model?: string;
  /** Who briefed it (`orchestrator`, `planner`). */
  from?: string;
}

export interface HubOptions {
  swarmId: string;
  /** Base agent config of every worker: llm, env, permissions, data dir, context window... */
  workerConfig: AgentConfig;
  /** Display name of the worker model. */
  workerModel: string;
  /** Other models a worker may be started on (orchestrator `start_worker.model`), by name. */
  workerModels?: Record<string, LlmClient>;
  /** Workers running at once. */
  concurrency: number;
  isolation: SwarmIsolation;
  worktrees: Worktrees | null;
  /** Workspace root (scope globs are relative to it). */
  root: string;
  /** Text every worker's first message starts with (identical for all: the cacheable shared prefix). */
  sharedPrefix: () => string;
  /** Appended to every worker's system prompt (identical for all workers). */
  workerSystem: string;
  emit: (payload: HarnessEventPayload) => void;
  /** Where a worker's `ask_user` goes: the coordinator (`orchestrator`) or the human (`user`). */
  questionTarget: 'orchestrator' | 'user';
  /** Persist each worker's transcript here (session id `<parentSessionId>-<worker id>`). */
  store?: SessionStore;
  parentSessionId?: string;
  /** Write scope enforcement. Default `warn`. */
  scope?: 'strict' | 'warn';
  /** Swarm headers for the server (`X-MoonPie-Swarm-Size`): sessions this swarm intends to run. */
  swarmSize?: number;
  /** Called on every snapshot change (persist, budget checks). */
  onChange?: () => void;
  /** Turn limit of each worker run. */
  maxTurns?: number;
}

interface Worker {
  snap: WorkerSnapshot;
  brief: string;
  reads: string[];
  agent: Agent | null;
  env: Environment | null;
  session: SessionHandle | null;
  taskId: string | null;
  question: { requestId: string; question: string; answer: Deferred<AskUserResponse> } | null;
  contextSent: boolean;
  /** Messages for the worker that arrived while it could not take them. */
  inbox: string[];
  /** Model name from `workerModels`, when not the default. */
  model?: string;
}

const FINISHED: WorkerState[] = ['done', 'failed', 'cancelled', 'idle'];

/**
 * The machinery shared by swarms and orchestrator sessions: long-lived worker agents run through an `AgentPool`
 * (concurrency, fair start order, live snapshots), with write locks or a git worktree each, a shared notes document,
 * and a log of every message that passes between coordinator, workers, notes and the user.
 */
export class WorkerHub {
  readonly pool: AgentPool;
  readonly locks: WriteLocks;
  private readonly workers = new Map<string, Worker>();
  private readonly llms = new Map<string, LlmClient>();
  private waiters = new Set<() => void>();
  private notes = '';
  private notesHistory: NotesChange[] = [];
  private messages: (OrchestratorMessage & { ts: number })[] = [];
  private nextWorker = 1;
  private disposed = false;

  constructor(private readonly options: HubOptions) {
    this.locks = new WriteLocks((event) => options.emit({ type: 'swarm_lock', swarmId: options.swarmId, ...event, holder: event.holder }));
    this.pool = new AgentPool({ concurrency: options.concurrency, agentConfig: options.workerConfig, id: `pool-${options.swarmId}`, snapshotIntervalMs: 250 });
    this.pool.on((event) => this.onPoolEvent(event));
  }

  // ------------------------------------------------------------------ state

  snapshot(): WorkerSnapshot[] {
    return [...this.workers.values()].map((worker) => ({ ...worker.snap, usage: { ...worker.snap.usage } }));
  }

  get(id: string): WorkerSnapshot | null {
    const worker = this.resolve(id);
    return worker ? { ...worker.snap } : null;
  }

  /** A worker by id or name (case-insensitive), as small models write it. */
  private resolve(idOrName: string): Worker | undefined {
    const key = idOrName.trim().toLowerCase().replace(/^worker\s*/, '');
    return this.workers.get(idOrName) ?? [...this.workers.values()].find((w) => w.snap.id.toLowerCase() === key || w.snap.name.toLowerCase() === key || w.snap.name.toLowerCase() === idOrName.trim().toLowerCase());
  }

  usage(): Usage {
    let total = emptyUsage();
    for (const worker of this.workers.values()) total = addUsage(total, worker.snap.usage);
    return total;
  }

  setConcurrency(n: number): void {
    this.pool.setConcurrency(Math.max(1, n));
  }

  messageLog(): (OrchestratorMessage & { ts: number })[] {
    return this.messages.map((m) => ({ ...m }));
  }

  state(): HubState {
    return {
      v: 1,
      workers: [...this.workers.values()].map((w) => ({ snapshot: { ...w.snap }, brief: w.brief, reads: w.reads })),
      notes: this.notes,
      notesHistory: this.notesHistory,
      messages: this.messages,
      nextWorker: this.nextWorker,
    };
  }

  /** Resume: workers come back idle (a run that was going when the app stopped is marked interrupted). */
  restore(state: HubState): void {
    this.notes = state.notes ?? '';
    this.notesHistory = state.notesHistory ?? [];
    this.messages = state.messages ?? [];
    this.nextWorker = state.nextWorker ?? state.workers.length + 1;
    for (const stored of state.workers ?? []) {
      const snap: WorkerSnapshot = { ...stored.snapshot };
      if (!FINISHED.includes(snap.state)) {
        snap.state = 'idle';
        snap.activity = 'Interrupted (the app stopped); message it to continue';
      }
      snap.pendingPermissions = 0;
      snap.pendingQuestion = null;
      this.workers.set(snap.id, { snap, brief: stored.brief, reads: stored.reads ?? [], agent: null, env: null, session: null, taskId: null, question: null, contextSent: true, inbox: [] });
    }
  }

  // ------------------------------------------------------------------ messages

  /** Record text that crossed between parties: it becomes an `orchestrator_message` event. */
  record(from: string, to: string, kind: OrchestratorMessageKind, text: string, recipientMessageIndex?: number): OrchestratorMessage {
    const message: OrchestratorMessage = { messageId: newId('omsg'), from, to, kind, text, tokens: estimateTokens(text), ...(recipientMessageIndex !== undefined ? { recipientMessageIndex } : {}) };
    this.messages.push({ ...message, ts: Date.now() });
    if (this.messages.length > 2000) this.messages.splice(0, this.messages.length - 2000);
    this.options.emit({ type: 'orchestrator_message', ...message });
    return message;
  }

  readNotes(): string {
    return this.notes;
  }

  writeNotes(by: string, action: 'append' | 'replace', text: string): NotesChange {
    this.notes = action === 'replace' ? text.trim() : [this.notes, text.trim()].filter(Boolean).join('\n');
    const change: NotesChange = { version: this.notesHistory.length + 1, by, action, text, ts: Date.now() };
    this.notesHistory.push(change);
    this.options.emit({ type: 'notes_updated', notes: this.notes, change });
    this.options.onChange?.();
    return change;
  }

  // ------------------------------------------------------------------ workers

  private llmFor(model: string | undefined): { client: LlmClient; name: string } {
    const name = model && this.options.workerModels?.[model] ? model : this.options.workerModel;
    const cached = this.llms.get(name);
    if (cached) return { client: cached, name };
    const base = name !== this.options.workerModel && this.options.workerModels?.[name] ? this.options.workerModels[name] : this.options.workerConfig.llm;
    const config = base instanceof LlmClient ? base.config : base;
    // The swarm headers let the server scale the model out ahead of the queue (docs/SWARM.md).
    const client = new LlmClient({
      ...config,
      headers: {
        ...(config.headers ?? {}),
        'x-moonpie-swarm': this.options.swarmId,
        ...(this.options.swarmSize ? { 'x-moonpie-swarm-size': String(this.options.swarmSize) } : {}),
      },
    });
    this.llms.set(name, client);
    return { client, name };
  }

  /** Start a worker. It runs as soon as the pool has room. */
  spawn(spec: WorkerSpec): WorkerSnapshot {
    if (this.disposed) throw new Error('This swarm is over.');
    const wanted = (spec.id ?? spec.name ?? '').trim().replace(/[^A-Za-z0-9_-]/g, '-').slice(0, 40);
    if (spec.id && this.workers.has(wanted)) throw new Error(`A worker named ${wanted} exists already.`);
    // A named worker gets its name as id (readable logs); a clash or no name gets `w<n>`.
    const id = wanted && !this.workers.has(wanted) ? wanted : `w${this.nextWorker}`;
    this.nextWorker += 1;
    const { name: modelName } = this.llmFor(spec.model);
    const snap: WorkerSnapshot = {
      id,
      name: spec.name?.trim() || id,
      title: clip(spec.title.trim() || spec.brief, 120),
      state: 'queued',
      model: modelName,
      activity: 'Queued',
      turns: 0,
      toolCalls: 0,
      toolErrors: 0,
      usage: emptyUsage(),
      contextTokens: 0,
      contextWindow: this.options.workerConfig.contextWindow ?? 32768,
      lastText: '',
      report: null,
      summary: null,
      dependsOn: spec.dependsOn ?? [],
      writes: spec.writes ?? [],
      worktree: null,
      sessionId: null,
      agentId: null,
      pendingPermissions: 0,
      pendingQuestion: null,
      runs: 0,
      startedAt: null,
      finishedAt: null,
      error: null,
    };
    const worker: Worker = { snap, brief: spec.brief, reads: spec.reads ?? [], agent: null, env: null, session: null, taskId: null, question: null, contextSent: false, inbox: [] };
    this.workers.set(id, worker);
    worker.model = spec.model;
    this.record(spec.from ?? 'orchestrator', id, 'brief', this.firstMessage(worker), 0);
    this.update(worker);
    this.startRun(worker, this.firstMessage(worker));
    return { ...snap };
  }

  private firstMessage(worker: Worker): string {
    const scope = worker.snap.writes.length ? `\nFiles you may change: ${worker.snap.writes.join(', ')}. Other files belong to other workers: do not change them.` : '';
    const reads = worker.reads.length ? `\nStart by reading: ${worker.reads.join(', ')}.` : '';
    // Shared prefix first (identical for every worker, so the server's prompt cache reuses it), the worker's own part last.
    // A title that is only the start of the brief is not repeated.
    const title = worker.brief.startsWith(worker.snap.title.replace(/…$/, '')) ? '' : `: ${worker.snap.title}`;
    return `${this.options.sharedPrefix()}\n\n---\n## Your part (worker ${worker.snap.name})${title}\n${worker.brief}${scope}${reads}\n\nWhen you are done, reply with a short report: what you changed (file names), how you checked it, and anything another worker or the coordinator must know.`;
  }

  private async ensureAgent(worker: Worker): Promise<Agent> {
    if (worker.agent) return worker.agent;
    const base = this.options.workerConfig;
    const env0 = base.env;
    let env: Environment = env0;
    if (this.options.isolation === 'worktrees' && this.options.worktrees) {
      try {
        const tree = await this.options.worktrees.create(worker.snap.id);
        env = new CwdEnvironment(env0, tree.path);
        worker.snap.worktree = tree.path;
      } catch (error) {
        worker.snap.activity = `No worktree (${clip(String(error), 120)}); using file locks`;
      }
    }
    worker.env = env;
    const registry = base.tools ?? createDefaultRegistry();
    const tools = env === env0
      ? guardWriteTools(registry, {
          locks: this.locks,
          owner: worker.snap.id,
          ownerName: worker.snap.name,
          nameOf: (owner) => this.workers.get(owner)?.snap.name ?? owner,
          root: this.options.root,
          writes: worker.snap.writes,
          scope: this.options.scope ?? 'warn',
        })
      : registry.clone();
    tools.disable('batch');
    let session: SessionHandle | undefined;
    let initialMessages: TranscriptMessage[] | undefined;
    if (this.options.store && this.options.parentSessionId) {
      const sessionId = `${this.options.parentSessionId}-${worker.snap.id}`.replace(/[^A-Za-z0-9_-]/g, '-').slice(0, 80);
      try {
        if (await this.options.store.exists(sessionId)) {
          const resumed = await this.options.store.resume(sessionId);
          session = resumed.handle;
          initialMessages = resumed.session.messages;
        } else {
          session = await this.options.store.create({ id: sessionId, cwd: env.cwd, envId: env.id, model: worker.snap.model, title: `${worker.snap.name}: ${worker.snap.title}`, parentId: this.options.parentSessionId });
        }
        worker.snap.sessionId = sessionId;
        worker.session = session;
      } catch {
        // Not persisted; the worker still runs.
      }
    }
    const { client } = this.llmFor(worker.model);
    const agent = new Agent({
      ...base,
      id: `wkr-${this.options.swarmId}-${worker.snap.id}`.slice(0, 80),
      llm: client,
      env,
      workspaceRoot: env === env0 ? (base.workspaceRoot ?? env0.cwd) : env.cwd,
      tools,
      extraTools: [...(base.extraTools ?? []), this.notesTool(worker)],
      disabledTools: [...(base.disabledTools ?? []), 'batch'],
      // A worker's questions go to the coordinator (or are relayed), never straight to the person: in plan mode another
      // agent must not be able to approve a worker's plan and lift it out of read-only, so its plan is its report.
      plan: { ...(base.plan ?? {}), approval: false },
      appendSystemPrompt: [base.appendSystemPrompt, this.options.workerSystem].filter(Boolean).join('\n\n'),
      session,
      autoTitle: false,
      initialMessages,
      onEvent: undefined,
      maxTurns: this.options.maxTurns ?? base.maxTurns,
      onAskUser: (request) => this.routeQuestion(worker, request.requestId, request.question),
    });
    worker.agent = agent;
    worker.snap.agentId = agent.id;
    return agent;
  }

  private notesTool(worker: Worker): Tool {
    return defineTool({
      name: 'project_notes',
      description: 'Shared notes of the team: decisions, interfaces, conventions. read them when you start; append facts other workers need (one short line each).',
      schema: z.object({ action: z.enum(['read', 'append']).default('read'), text: z.string().optional() }),
      aliases: { note: 'text', content: 'text', mode: 'action' },
      risk: 'read',
      internal: true,
      summarize: (a) => (a.action === 'append' ? `Note: ${clip(a.text ?? '', 80)}` : 'Read the project notes'),
      execute: async (args) => {
        if (args.action === 'append') {
          if (!args.text?.trim()) return { isError: true, content: 'Give the text to append.' };
          this.writeNotes(worker.snap.id, 'append', `[${worker.snap.name}] ${args.text.trim()}`);
          return { content: 'Added to the project notes.' };
        }
        const text = this.notes || '(the notes are empty)';
        this.record('notes', worker.snap.id, 'note', text, worker.agent?.getMessages().length);
        return { content: text };
      },
    });
  }

  private startRun(worker: Worker, input: string): void {
    worker.snap.runs += 1;
    worker.snap.state = 'queued';
    worker.snap.error = null;
    worker.snap.activity = 'Queued';
    const taskId = `${worker.snap.id}#${worker.snap.runs}`;
    worker.taskId = taskId;
    this.update(worker);
    void this.ensureAgent(worker)
      .then((agent) => {
        if (this.disposed || worker.snap.state === 'cancelled') return;
        this.pool.submit({ id: taskId, prompt: input, label: `${worker.snap.name}: ${worker.snap.title}`, group: this.options.swarmId, agent, meta: { workerId: worker.snap.id } });
      })
      .catch((error: unknown) => {
        worker.snap.state = 'failed';
        worker.snap.error = String(error);
        worker.snap.activity = `Failed to start: ${clip(String(error), 120)}`;
        this.update(worker);
        this.wake();
      });
  }

  private onPoolEvent(event: PoolEvent): void {
    if (event.type === 'pool_agent_event') {
      const worker = this.byTask(event.taskId);
      if (!worker) return;
      this.options.emit({ type: 'worker_event', workerId: worker.snap.id, event: event.event });
      if (!worker.contextSent && event.event.type === 'turn_started' && event.event.agentId === worker.agent?.id) {
        worker.contextSent = true;
        this.options.emit({ type: 'worker_context', workerId: worker.snap.id, systemPrompt: worker.agent.getSystemPrompt(), sharedPrefix: this.options.sharedPrefix(), brief: worker.brief });
      }
      return;
    }
    if (event.type === 'pool_agent_updated' || event.type === 'pool_agent_added') {
      const worker = this.byTask(event.agent.id);
      if (worker && worker.taskId === event.agent.id) this.absorb(worker, event.agent);
      return;
    }
    if (event.type === 'pool_agent_finished') {
      const worker = this.byTask(event.agent.id);
      if (worker && worker.taskId === event.agent.id) this.finished(worker, event.agent, event.result);
    }
  }

  private byTask(taskId: string): Worker | undefined {
    const id = taskId.split('#')[0] ?? taskId;
    return this.workers.get(id);
  }

  private absorb(worker: Worker, pool: PoolAgentSnapshot): void {
    const snap = worker.snap;
    if (snap.state === 'cancelled') return;
    if (pool.state === 'queued') snap.state = 'queued';
    else if (pool.state === 'running') snap.state = 'running';
    else if (pool.state === 'waiting-permission') snap.state = 'waiting-permission';
    if (snap.startedAt === null && pool.startedAt) snap.startedAt = pool.startedAt;
    snap.activity = worker.question ? `Question: ${clip(worker.question.question, 100)}` : pool.activity;
    snap.turns = pool.turns;
    snap.toolCalls = pool.toolCalls;
    snap.toolErrors = pool.toolErrors;
    snap.usage = worker.agent?.getTotalUsage() ?? pool.usage;
    snap.contextTokens = pool.contextTokens;
    if (pool.contextWindow) snap.contextWindow = pool.contextWindow;
    snap.lastText = pool.lastText;
    snap.pendingPermissions = pool.pendingPermissions.length;
    this.update(worker);
  }

  private finished(worker: Worker, pool: PoolAgentSnapshot, result: PoolTaskResult): void {
    const snap = worker.snap;
    if (snap.state !== 'cancelled') snap.state = result.state === 'done' ? 'done' : result.state === 'cancelled' ? 'cancelled' : 'failed';
    snap.finishedAt = Date.now();
    snap.usage = worker.agent?.getTotalUsage() ?? result.usage;
    snap.report = clip(result.text || '', 6000) || null;
    snap.error = result.error ?? null;
    snap.activity = snap.state === 'done' ? 'Done' : snap.state === 'cancelled' ? 'Cancelled' : `Failed: ${clip(result.error ?? 'error', 120)}`;
    snap.pendingPermissions = 0;
    snap.lastText = pool.lastText;
    snap.summary = this.summarize(worker);
    worker.question = null;
    snap.pendingQuestion = null;
    if (worker.env === this.options.workerConfig.env) this.locks.releaseAll(snap.id);
    this.record(snap.id, 'orchestrator', 'summary', snap.summary);
    this.update(worker);
    this.wake();
    // Messages that arrived while it was finishing start its next run.
    const pending = worker.inbox.splice(0);
    if (pending.length && !this.disposed) this.startRun(worker, pending.join('\n\n'));
  }

  /** What the coordinator sees of a worker: compact, never the transcript. */
  summarize(worker: Worker): string {
    const snap = worker.snap;
    const files = snap.worktree ? '' : this.locks.held(snap.id).join(', ');
    const lines = [`${snap.name} [${snap.state}] ${snap.title}`];
    if (snap.report) lines.push(`Report: ${clip(snap.report, 1500)}`);
    else if (snap.lastText) lines.push(`Last words: ${clip(snap.lastText, 400)}`);
    if (snap.error) lines.push(`Error: ${clip(snap.error, 300)}`);
    if (files) lines.push(`Files: ${files}`);
    return lines.join('\n');
  }

  summaryOf(idOrName: string): string | null {
    const worker = this.resolve(idOrName);
    return worker ? (worker.snap.summary ?? this.summarize(worker)) : null;
  }

  /** Change a running worker's state (a dependency the swarm waits for, for example). */
  setActivity(id: string, state: WorkerState, activity: string): void {
    const worker = this.workers.get(id);
    if (!worker) return;
    worker.snap.state = state;
    worker.snap.activity = activity;
    this.update(worker);
  }

  private update(worker: Worker): void {
    this.options.emit({ type: 'worker_updated', worker: { ...worker.snap, usage: { ...worker.snap.usage } } });
    this.options.onChange?.();
  }

  /**
   * Send text to a worker: answers its open question, steers it while it runs, or starts its next run. `from` is
   * `orchestrator`, `user` or another worker id (a relay).
   */
  message(idOrName: string, text: string, from: string, kind?: OrchestratorMessageKind): { delivered: 'answered' | 'steered' | 'started' | 'queued'; worker: string } {
    const worker = this.resolve(idOrName);
    if (!worker) throw new Error(`There is no worker "${idOrName}". Workers: ${[...this.workers.values()].map((w) => w.snap.name).join(', ') || 'none yet'}.`);
    const snap = worker.snap;
    const index = worker.agent?.getMessages().length;
    if (worker.question) {
      const question = worker.question;
      worker.question = null;
      snap.pendingQuestion = null;
      this.record(from, snap.id, kind ?? (from === 'user' ? 'user_direct' : 'answer'), text, index);
      question.answer.resolve({ answer: text });
      this.update(worker);
      return { delivered: 'answered', worker: snap.id };
    }
    const header = from === 'user' ? 'Message from the user' : from === 'orchestrator' ? 'Message from the coordinator' : `Message from worker ${this.workers.get(from)?.snap.name ?? from} (via the coordinator)`;
    const body = `[${header}]\n${text}`;
    this.record(from, snap.id, kind ?? (from === 'user' ? 'user_direct' : 'relay'), text, index);
    if (worker.agent?.isRunning()) {
      worker.agent.steer(body);
      return { delivered: 'steered', worker: snap.id };
    }
    if (snap.state === 'queued' || (worker.taskId && this.pool.get(worker.taskId)?.state === 'queued')) {
      worker.inbox.push(body);
      return { delivered: 'queued', worker: snap.id };
    }
    this.startRun(worker, body);
    return { delivered: 'started', worker: snap.id };
  }

  private async routeQuestion(worker: Worker, requestId: string, question: string): Promise<AskUserResponse> {
    const answer = deferred<AskUserResponse>();
    worker.question = { requestId, question, answer };
    worker.snap.pendingQuestion = { requestId, question };
    worker.snap.activity = `Question: ${clip(question, 100)}`;
    this.record(worker.snap.id, this.options.questionTarget, 'question', question);
    this.update(worker);
    this.wake();
    return answer.promise;
  }

  cancel(idOrName: string, reason = 'Stopped by the coordinator'): boolean {
    const worker = this.resolve(idOrName);
    if (!worker) return false;
    worker.snap.state = 'cancelled';
    worker.snap.activity = 'Cancelled';
    worker.question?.answer.resolve({ answer: '', cancelled: true });
    worker.question = null;
    if (worker.taskId) this.pool.cancel(worker.taskId, reason);
    worker.agent?.abort(reason);
    if (worker.env === this.options.workerConfig.env) this.locks.releaseAll(worker.snap.id);
    this.update(worker);
    this.wake();
    return true;
  }

  retry(idOrName: string, note?: string): WorkerSnapshot {
    const worker = this.resolve(idOrName);
    if (!worker) throw new Error(`There is no worker "${idOrName}".`);
    if (worker.agent?.isRunning()) throw new Error(`${worker.snap.name} is still running; stop it first or send it a message.`);
    const text = `Your previous run ended (${worker.snap.state}${worker.snap.error ? `: ${worker.snap.error}` : ''}). Try your part again.${note ? `\n${note}` : ''}`;
    this.record('orchestrator', worker.snap.id, 'relay', text, worker.agent?.getMessages().length);
    worker.snap.finishedAt = null;
    this.startRun(worker, text);
    return { ...worker.snap };
  }

  resolvePermission(workerId: string, requestId: string, response: PermissionResponse): boolean {
    return this.workers.get(workerId)?.agent?.resolvePermission(requestId, response) ?? false;
  }

  /** Answer a worker's question from the UI (same as a direct message). */
  resolveQuestion(workerId: string, requestId: string, response: AskUserResponse): boolean {
    const worker = this.workers.get(workerId);
    if (!worker?.question || worker.question.requestId !== requestId) return worker?.agent?.resolveAskUser(requestId, response) ?? false;
    const text = Array.isArray(response.answer) ? response.answer.join(', ') : response.answer;
    if (response.cancelled) {
      worker.question.answer.resolve(response);
      worker.question = null;
      worker.snap.pendingQuestion = null;
      this.update(worker);
      return true;
    }
    this.message(workerId, text, 'user', 'answer');
    return true;
  }

  /** The agent of a worker (for its transcript), or null before it started. */
  agentOf(workerId: string): Agent | null {
    return this.workers.get(workerId)?.agent ?? null;
  }

  private wake(): void {
    for (const waiter of [...this.waiters]) waiter();
  }

  /** Done, failed, cancelled, or idle: not doing anything right now. */
  isSettled(id: string): boolean {
    const worker = this.workers.get(id);
    if (!worker) return true;
    return FINISHED.includes(worker.snap.state) && !worker.agent?.isRunning() && worker.inbox.length === 0;
  }

  /** Run number of each worker whose result `wait` already returned. */
  private readonly reported = new Map<string, number>();

  private unreported(id: string): boolean {
    const worker = this.workers.get(id);
    return Boolean(worker && worker.snap.runs > 0 && this.isSettled(id) && this.reported.get(id) !== worker.snap.runs);
  }

  /**
   * Wait until one of `ids` (default: every worker that is working or has a result not returned yet) settles or asks a
   * question, or `timeoutMs` passes. `all`: wait for all of them. A result is returned once: `settled` holds the
   * workers whose finished run was not reported by an earlier `wait`.
   */
  async wait(options: { ids?: string[]; all?: boolean; timeoutMs: number; signal?: AbortSignal }): Promise<{ settled: WorkerSnapshot[]; questions: WorkerSnapshot[]; running: WorkerSnapshot[]; timedOut: boolean }> {
    const ids = options.ids?.length
      ? options.ids.map((id) => this.resolve(id)?.snap.id).filter((id): id is string => Boolean(id))
      : [...this.workers.keys()].filter((id) => !this.isSettled(id) || this.unreported(id));
    const deadline = Date.now() + options.timeoutMs;
    const check = (): boolean => {
      if (ids.length === 0) return true;
      if (ids.some((id) => this.workers.get(id)?.question)) return true;
      if (options.all) return ids.every((id) => this.isSettled(id));
      return ids.some((id) => this.unreported(id)) || ids.every((id) => this.isSettled(id));
    };
    let timedOut = false;
    while (!check()) {
      if (options.signal?.aborted) break;
      const left = deadline - Date.now();
      if (left <= 0) {
        timedOut = true;
        break;
      }
      await new Promise<void>((resolve) => {
        const done = (): void => {
          this.waiters.delete(done);
          clearTimeout(timer);
          options.signal?.removeEventListener('abort', done);
          resolve();
        };
        const timer = setTimeout(done, Math.min(left, 2000));
        this.waiters.add(done);
        options.signal?.addEventListener('abort', done, { once: true });
      });
    }
    const snaps = ids.map((id) => this.workers.get(id)?.snap).filter((s): s is WorkerSnapshot => Boolean(s));
    const settled = snaps.filter((s) => this.unreported(s.id)).map((s) => ({ ...s }));
    for (const snap of settled) this.reported.set(snap.id, snap.runs);
    return {
      settled,
      questions: snaps.filter((s) => s.pendingQuestion).map((s) => ({ ...s })),
      running: snaps.filter((s) => !this.isSettled(s.id) && !s.pendingQuestion).map((s) => ({ ...s })),
      timedOut,
    };
  }

  /** Apply a worker's worktree change to the main tree (worktree isolation). */
  async merge(workerId: string): Promise<MergeResult | null> {
    const worker = this.workers.get(workerId);
    if (!worker?.snap.worktree || !this.options.worktrees) return null;
    const result = await this.options.worktrees.merge(workerId);
    this.options.emit({ type: 'swarm_merge', swarmId: this.options.swarmId, workerId, ok: result.ok, files: result.files, ...(result.conflict ? { conflict: result.conflict } : {}), ...(result.patchFile ? { patchFile: result.patchFile } : {}) });
    return result;
  }

  /** Forward a worker's raw harness event as if it came from the worker (tests, hosts). */
  forward(workerId: string, event: HarnessEvent): void {
    this.options.emit({ type: 'worker_event', workerId, event });
  }

  cancelAll(reason = 'Cancelled'): void {
    for (const worker of this.workers.values()) if (!this.isSettled(worker.snap.id) || worker.snap.state === 'queued') this.cancel(worker.snap.id, reason);
    this.pool.cancelAll(reason);
  }

  async dispose(): Promise<void> {
    this.disposed = true;
    this.cancelAll('Disposed');
    for (const worker of this.workers.values()) {
      worker.question?.answer.resolve({ answer: '', cancelled: true });
      await worker.agent?.dispose().catch(() => undefined);
    }
    this.wake();
  }
}
