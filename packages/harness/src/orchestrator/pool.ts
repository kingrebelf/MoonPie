import { Agent, type AgentConfig, type RunResult, type UserInput } from '../agent/agent.js';
import type { HarnessEvent, PermissionRequest, PermissionResponse, AskUserResponse } from '../events.js';
import { addUsage, emptyUsage, type AgentStatus, type PermissionMode, type TodoItem, type Usage } from '../types.js';
import { deferred, errorMessage, type Deferred } from '../util/async.js';
import { newId } from '../util/ids.js';
import { clip } from '../util/truncate.js';

export type PoolAgentState = 'queued' | 'running' | 'waiting-permission' | 'done' | 'failed' | 'cancelled';

export interface PoolTask {
  /** Stable id for the task. Generated when omitted. */
  id?: string;
  prompt: string | UserInput;
  /** Short name for the fleet board. Default: start of the prompt. */
  label?: string;
  /** Fairness bucket (e.g. a user or project id). Groups are served round-robin. */
  group?: string;
  /** Higher runs first within its group. Default 0. */
  priority?: number;
  /** Per-task overrides merged over the pool's agent config (e.g. a different `env`). */
  config?: Partial<AgentConfig>;
  /** Opaque data echoed in snapshots. Must be JSON-serialisable. */
  meta?: Record<string, unknown>;
  /**
   * Run this existing agent instead of building one from the config (a follow-up run of a long-lived worker: its
   * transcript continues). The pool does not dispose it.
   */
  agent?: Agent;
}

export interface PoolTaskResult {
  id: string;
  state: 'done' | 'failed' | 'cancelled';
  /** Final assistant text (may be empty). */
  text: string;
  /** Present when the agent actually ran. */
  result?: RunResult;
  error?: string;
  usage: Usage;
  durationMs: number;
}

/** Everything a "fleet" board needs to render one agent card. JSON-serialisable. */
export interface PoolAgentSnapshot {
  id: string;
  label: string;
  group: string;
  priority: number;
  state: PoolAgentState;
  /** 1-based position among queued tasks; null once started. */
  queuePosition: number | null;
  /** Id of the underlying Agent once it exists. */
  agentId: string | null;
  /** Fine-grained agent status while running. */
  agentStatus: AgentStatus | null;
  /** What the agent is doing right now, e.g. `Run: npm test`. */
  activity: string;
  turns: number;
  toolCalls: number;
  toolErrors: number;
  /** Sub-agents currently running under this agent. */
  activeSubagents: number;
  /** Tail of the assistant's visible text. */
  lastText: string;
  todos: TodoItem[];
  usage: Usage;
  contextTokens: number;
  contextWindow: number;
  /** Position in the model server's queue, when reported. */
  llmQueuePosition: number | null;
  /** Approval requests waiting for the host. */
  pendingPermissions: PermissionRequest[];
  /** Question waiting for the user, if any. */
  pendingQuestion: { requestId: string; question: string; options: string[] } | null;
  enqueuedAt: number;
  startedAt: number | null;
  finishedAt: number | null;
  error: string | null;
  /** Start of the final answer once finished. */
  resultPreview: string | null;
  meta: Record<string, unknown>;
}

export interface PoolStats {
  total: number;
  queued: number;
  running: number;
  waitingPermission: number;
  done: number;
  failed: number;
  cancelled: number;
  concurrency: number;
  /** Usage summed over every task the pool has seen. */
  usage: Usage;
}

export interface PoolEventBase {
  id: string;
  seq: number;
  ts: number;
  poolId: string;
}

export type PoolEventPayload =
  | { type: 'pool_agent_added'; agent: PoolAgentSnapshot }
  | { type: 'pool_agent_updated'; agent: PoolAgentSnapshot; previousState: PoolAgentState }
  | { type: 'pool_agent_finished'; agent: PoolAgentSnapshot; result: PoolTaskResult }
  | { type: 'pool_agent_removed'; taskId: string }
  /** Raw event from an agent (or one of its sub-agents), tagged with the task id. */
  | { type: 'pool_agent_event'; taskId: string; event: HarnessEvent }
  | { type: 'pool_stats'; stats: PoolStats }
  | { type: 'pool_idle'; stats: PoolStats };

export type PoolEvent = PoolEventBase & PoolEventPayload;
export type PoolEventListener = (event: PoolEvent) => void;

export interface AgentPoolOptions {
  /** Max agents running at once across the pool. */
  concurrency: number;
  /** Base config for every agent, or a factory called when a task starts. */
  agentConfig: AgentConfig | ((task: PoolTask) => AgentConfig | Promise<AgentConfig>);
  onEvent?: PoolEventListener;
  /** Forward raw agent events as `pool_agent_event`. Default true. */
  forwardAgentEvents?: boolean;
  /** Forward text/thinking deltas and tool progress too. Default true. */
  forwardDeltas?: boolean;
  /** Min interval between `pool_agent_updated` events for one agent's non-state changes. Default 150 ms. */
  snapshotIntervalMs?: number;
  id?: string;
}

interface Entry {
  task: PoolTask;
  id: string;
  snapshot: PoolAgentSnapshot;
  done: Deferred<PoolTaskResult>;
  agent: Agent | null;
  batch: Batch | null;
  cancelRequested: boolean;
  dirtyTimer?: NodeJS.Timeout;
  lastEmit: number;
  seq: number;
  unsubscribe?: () => void;
}

interface Batch {
  limit: number;
  running: number;
}

export interface PoolTaskHandle {
  id: string;
  /** Resolves when the task finishes, fails or is cancelled. Never rejects. */
  done: Promise<PoolTaskResult>;
  cancel(): void;
}

/**
 * Runs many independent agents against one endpoint with a global concurrency
 * limit, fair scheduling across groups, and a live snapshot per agent.
 */
export class AgentPool {
  readonly id: string;
  private concurrency: number;
  private readonly entries = new Map<string, Entry>();
  /** Queued entries per group, in arrival order. */
  private readonly queues = new Map<string, Entry[]>();
  /** Round-robin order of groups. */
  private groupOrder: string[] = [];
  private nextGroup = 0;
  private runningCount = 0;
  private readonly listeners = new Set<PoolEventListener>();
  private seq = 0;
  private arrival = 0;
  private finishedUsage: Usage = emptyUsage();
  private idleWaiters: (() => void)[] = [];
  private statsTimer?: NodeJS.Timeout;

  constructor(private readonly options: AgentPoolOptions) {
    this.id = options.id ?? newId('pool');
    this.concurrency = Math.max(1, Math.floor(options.concurrency));
    if (options.onEvent) this.listeners.add(options.onEvent);
  }

  on(listener: PoolEventListener): () => void {
    this.listeners.add(listener);
    return () => this.listeners.delete(listener);
  }

  /** Add a task. It starts as soon as a slot is free. */
  submit(task: PoolTask): PoolTaskHandle {
    return this.enqueue(task, null);
  }

  /** Run tasks and resolve with their results in the same order. `concurrency` caps this batch only. */
  async runBatch(tasks: PoolTask[], options: { concurrency?: number; signal?: AbortSignal } = {}): Promise<PoolTaskResult[]> {
    const batch: Batch | null = options.concurrency && options.concurrency > 0 ? { limit: Math.floor(options.concurrency), running: 0 } : null;
    const handles = tasks.map((t) => this.enqueue(t, batch));
    const onAbort = () => handles.forEach((h) => h.cancel());
    if (options.signal?.aborted) onAbort();
    options.signal?.addEventListener('abort', onAbort, { once: true });
    try {
      return await Promise.all(handles.map((h) => h.done));
    } finally {
      options.signal?.removeEventListener('abort', onAbort);
    }
  }

  /** Cancel one task: dequeue it, or abort it if it is running. */
  cancel(taskId: string, reason = 'Cancelled'): boolean {
    const entry = this.entries.get(taskId);
    if (!entry) return false;
    const state = entry.snapshot.state;
    if (state === 'done' || state === 'failed' || state === 'cancelled') return false;
    entry.cancelRequested = true;
    if (state === 'queued') {
      const queue = this.queues.get(entry.snapshot.group);
      const i = queue?.indexOf(entry) ?? -1;
      if (i !== -1) queue!.splice(i, 1);
      this.finish(entry, { id: entry.id, state: 'cancelled', text: '', usage: emptyUsage(), durationMs: 0 });
      this.refreshQueuePositions();
      return true;
    }
    entry.agent?.abort(reason);
    return true;
  }

  /** Cancel everything queued and running. Returns how many tasks were affected. */
  cancelAll(reason = 'Cancelled'): number {
    let n = 0;
    for (const id of [...this.entries.keys()]) if (this.cancel(id, reason)) n++;
    return n;
  }

  setConcurrency(concurrency: number): void {
    this.concurrency = Math.max(1, Math.floor(concurrency));
    this.emitStats();
    this.schedule();
  }

  getConcurrency(): number {
    return this.concurrency;
  }

  /** Snapshots of every task the pool knows about, in submission order. */
  snapshot(): PoolAgentSnapshot[] {
    return [...this.entries.values()].map((e) => cloneSnapshot(e.snapshot));
  }

  get(taskId: string): PoolAgentSnapshot | null {
    const e = this.entries.get(taskId);
    return e ? cloneSnapshot(e.snapshot) : null;
  }

  /** The live Agent behind a running task (for steering, transcript access, ...). */
  agent(taskId: string): Agent | null {
    return this.entries.get(taskId)?.agent ?? null;
  }

  stats(): PoolStats {
    const s: PoolStats = { total: 0, queued: 0, running: 0, waitingPermission: 0, done: 0, failed: 0, cancelled: 0, concurrency: this.concurrency, usage: { ...this.finishedUsage } };
    for (const e of this.entries.values()) {
      s.total++;
      switch (e.snapshot.state) {
        case 'queued': s.queued++; break;
        case 'running': s.running++; break;
        case 'waiting-permission': s.waitingPermission++; break;
        case 'done': s.done++; break;
        case 'failed': s.failed++; break;
        case 'cancelled': s.cancelled++; break;
      }
      if (e.snapshot.finishedAt === null) s.usage = addUsage(s.usage, e.snapshot.usage);
    }
    return s;
  }

  /** Forget a finished task (its usage stays in the aggregate). */
  remove(taskId: string): boolean {
    const e = this.entries.get(taskId);
    if (!e || e.snapshot.finishedAt === null) return false;
    this.entries.delete(taskId);
    this.emit({ type: 'pool_agent_removed', taskId });
    return true;
  }

  /** Forget all finished tasks. */
  clearFinished(): number {
    let n = 0;
    for (const id of [...this.entries.keys()]) if (this.remove(id)) n++;
    return n;
  }

  /** Answer an approval request raised by a task's agent (when no callback is configured). */
  resolvePermission(taskId: string, requestId: string, response: PermissionResponse): boolean {
    return this.entries.get(taskId)?.agent?.resolvePermission(requestId, response) ?? false;
  }

  resolveAskUser(taskId: string, requestId: string, response: AskUserResponse): boolean {
    return this.entries.get(taskId)?.agent?.resolveAskUser(requestId, response) ?? false;
  }

  /** Queue a user message for a running task. */
  steer(taskId: string, text: string): boolean {
    const agent = this.entries.get(taskId)?.agent;
    if (!agent) return false;
    agent.steer(text);
    return true;
  }

  /** Change the permission mode of a running task's agent. False when the task has no agent (queued or finished). */
  setPermissionMode(taskId: string, mode: PermissionMode): boolean {
    const agent = this.entries.get(taskId)?.agent;
    if (!agent) return false;
    agent.setPermissionMode(mode);
    return true;
  }

  /**
   * Change a task's priority. A queued task moves to its new place in its group's queue (higher first, then
   * arrival); a running task only records it. False when the task is unknown or finished.
   */
  setPriority(taskId: string, priority: number): boolean {
    const entry = this.entries.get(taskId);
    if (!entry || entry.snapshot.finishedAt !== null) return false;
    const p = Number.isFinite(priority) ? priority : 0;
    if (entry.snapshot.priority === p) return true;
    entry.snapshot.priority = p;
    entry.task = { ...entry.task, priority: p };
    const queue = entry.snapshot.state === 'queued' ? this.queues.get(entry.snapshot.group) : undefined;
    const i = queue?.indexOf(entry) ?? -1;
    if (queue && i !== -1) {
      queue.splice(i, 1);
      let at = queue.findIndex((q) => q.snapshot.priority < p || (q.snapshot.priority === p && q.seq > entry.seq));
      if (at === -1) at = queue.length;
      queue.splice(at, 0, entry);
      this.refreshQueuePositions();
    }
    this.touch(entry);
    return true;
  }

  /** Resolves when nothing is queued or running. */
  onIdle(): Promise<void> {
    if (this.isIdle()) return Promise.resolve();
    return new Promise((resolve) => this.idleWaiters.push(resolve));
  }

  isIdle(): boolean {
    if (this.runningCount > 0) return false;
    for (const q of this.queues.values()) if (q.length > 0) return false;
    return true;
  }

  // ------------------------------------------------------------------- internals

  private emit(payload: PoolEventPayload): void {
    const event = { id: newId('pev'), seq: ++this.seq, ts: Date.now(), poolId: this.id, ...payload } as PoolEvent;
    for (const l of this.listeners) {
      try {
        l(event);
      } catch {
        // listener errors must not disturb scheduling
      }
    }
  }

  private emitStats(): void {
    // Coalesce bursts (e.g. submitting 100 tasks) into one stats event.
    if (this.statsTimer) return;
    this.statsTimer = setTimeout(() => {
      this.statsTimer = undefined;
      this.emit({ type: 'pool_stats', stats: this.stats() });
    }, 0);
  }

  private enqueue(task: PoolTask, batch: Batch | null): PoolTaskHandle {
    let id = task.id ?? newId('task');
    if (this.entries.has(id)) id = `${id}-${newId('dup').slice(-6)}`;
    const text = typeof task.prompt === 'string' ? task.prompt : task.prompt.text;
    const group = task.group ?? 'default';
    const snapshot: PoolAgentSnapshot = {
      id,
      label: task.label ?? clip(text.replace(/\s+/g, ' ').trim(), 60),
      group,
      priority: task.priority ?? 0,
      state: 'queued',
      queuePosition: null,
      agentId: null,
      agentStatus: null,
      activity: 'Queued',
      turns: 0,
      toolCalls: 0,
      toolErrors: 0,
      activeSubagents: 0,
      lastText: '',
      todos: [],
      usage: emptyUsage(),
      contextTokens: 0,
      contextWindow: 0,
      llmQueuePosition: null,
      pendingPermissions: [],
      pendingQuestion: null,
      enqueuedAt: Date.now(),
      startedAt: null,
      finishedAt: null,
      error: null,
      resultPreview: null,
      meta: task.meta ?? {},
    };
    const entry: Entry = { task, id, snapshot, done: deferred<PoolTaskResult>(), agent: null, batch, cancelRequested: false, lastEmit: 0, seq: this.arrival++ };
    this.entries.set(id, entry);
    let queue = this.queues.get(group);
    if (!queue) {
      queue = [];
      this.queues.set(group, queue);
      this.groupOrder.push(group);
    }
    // Keep each group's queue ordered by priority (high first), then arrival.
    let at = queue.length;
    while (at > 0 && queue[at - 1]!.snapshot.priority < snapshot.priority) at--;
    queue.splice(at, 0, entry);
    this.refreshQueuePositions(false);
    this.emit({ type: 'pool_agent_added', agent: cloneSnapshot(snapshot) });
    this.emitStats();
    // Start asynchronously so callers can attach listeners to the handle first.
    queueMicrotask(() => this.schedule());
    return { id, done: entry.done.promise, cancel: () => void this.cancel(id) };
  }

  /** Order in which queued tasks will start, honouring round-robin across groups. */
  private startOrder(): Entry[] {
    const order: Entry[] = [];
    const cursors = new Map<string, number>();
    const groups = this.groupOrder.filter((g) => (this.queues.get(g)?.length ?? 0) > 0);
    if (groups.length === 0) return order;
    let gi = this.groupOrder.length > 0 ? this.nextGroup % this.groupOrder.length : 0;
    let remaining = groups.reduce((n, g) => n + this.queues.get(g)!.length, 0);
    while (remaining > 0) {
      const g = this.groupOrder[gi % this.groupOrder.length]!;
      gi++;
      const q = this.queues.get(g);
      const c = cursors.get(g) ?? 0;
      if (!q || c >= q.length) continue;
      order.push(q[c]!);
      cursors.set(g, c + 1);
      remaining--;
    }
    return order;
  }

  private refreshQueuePositions(emit = true): void {
    this.startOrder().forEach((e, i) => {
      if (e.snapshot.queuePosition !== i + 1) {
        e.snapshot.queuePosition = i + 1;
        e.snapshot.activity = `Queued (#${i + 1})`;
        if (emit) this.touch(e);
      }
    });
  }

  private schedule(): void {
    while (this.runningCount < this.concurrency) {
      const next = this.pickNext();
      if (!next) break;
      void this.start(next);
    }
    this.refreshQueuePositions();
    if (this.isIdle()) {
      const waiters = this.idleWaiters;
      this.idleWaiters = [];
      if (waiters.length > 0 || this.entries.size > 0) this.emit({ type: 'pool_idle', stats: this.stats() });
      for (const w of waiters) w();
    }
  }

  /** Round-robin over groups; within a group, the first task whose batch has a free slot. */
  private pickNext(): Entry | null {
    const n = this.groupOrder.length;
    for (let step = 0; step < n; step++) {
      const gi = (this.nextGroup + step) % n;
      const queue = this.queues.get(this.groupOrder[gi]!);
      if (!queue || queue.length === 0) continue;
      const idx = queue.findIndex((e) => !e.batch || e.batch.running < e.batch.limit);
      if (idx === -1) continue;
      const [entry] = queue.splice(idx, 1);
      this.nextGroup = (gi + 1) % n;
      return entry!;
    }
    return null;
  }

  private setState(entry: Entry, state: PoolAgentState): void {
    const previous = entry.snapshot.state;
    if (previous === state) return;
    entry.snapshot.state = state;
    clearTimeout(entry.dirtyTimer);
    entry.dirtyTimer = undefined;
    entry.lastEmit = Date.now();
    this.emit({ type: 'pool_agent_updated', agent: cloneSnapshot(entry.snapshot), previousState: previous });
    this.emitStats();
  }

  /** Emit a throttled snapshot update for non-state changes. */
  private touch(entry: Entry): void {
    if (entry.snapshot.finishedAt !== null) return;
    const interval = this.options.snapshotIntervalMs ?? 150;
    const wait = entry.lastEmit + interval - Date.now();
    const fire = () => {
      entry.dirtyTimer = undefined;
      entry.lastEmit = Date.now();
      this.emit({ type: 'pool_agent_updated', agent: cloneSnapshot(entry.snapshot), previousState: entry.snapshot.state });
    };
    if (wait <= 0 && !entry.dirtyTimer) fire();
    else entry.dirtyTimer ??= setTimeout(fire, Math.max(0, wait));
  }

  private async start(entry: Entry): Promise<void> {
    this.runningCount++;
    if (entry.batch) entry.batch.running++;
    const snap = entry.snapshot;
    snap.queuePosition = null;
    snap.startedAt = Date.now();
    snap.activity = 'Starting';
    this.setState(entry, 'running');

    let result: PoolTaskResult;
    try {
      let agent: Agent;
      if (entry.task.agent) agent = entry.task.agent;
      else {
        const base = typeof this.options.agentConfig === 'function' ? await this.options.agentConfig(entry.task) : this.options.agentConfig;
        const config: AgentConfig = { ...base, ...(entry.task.config ?? {}) };
        agent = new Agent(config);
      }
      entry.agent = agent;
      snap.agentId = agent.id;
      snap.contextWindow = agent.contextWindow;
      const unsubscribe = agent.on((event) => this.onAgentEvent(entry, event));
      entry.unsubscribe = unsubscribe;
      if (entry.cancelRequested) {
        result = { id: entry.id, state: 'cancelled', text: '', usage: emptyUsage(), durationMs: 0 };
      } else {
        const run = await agent.run(entry.task.prompt);
        await agent.idle().catch(() => {});
        const usage = agent.getTotalUsage();
        const durationMs = Date.now() - (snap.startedAt ?? Date.now());
        if (run.status === 'aborted' || entry.cancelRequested) result = { id: entry.id, state: 'cancelled', text: run.finalText, result: run, usage, durationMs };
        else if (run.status === 'error') result = { id: entry.id, state: 'failed', text: run.finalText, result: run, error: run.error?.message ?? 'Agent failed', usage, durationMs };
        else if (run.status === 'max_turns') result = { id: entry.id, state: 'failed', text: run.finalText, result: run, error: 'Reached the turn limit before finishing', usage, durationMs };
        else result = { id: entry.id, state: 'done', text: run.finalText, result: run, usage, durationMs };
      }
    } catch (err) {
      result = { id: entry.id, state: 'failed', text: '', error: errorMessage(err), usage: entry.agent?.getTotalUsage() ?? emptyUsage(), durationMs: Date.now() - (snap.startedAt ?? Date.now()) };
    }
    this.runningCount--;
    if (entry.batch) entry.batch.running--;
    this.finish(entry, result);
    this.schedule();
  }

  private finish(entry: Entry, result: PoolTaskResult): void {
    const snap = entry.snapshot;
    clearTimeout(entry.dirtyTimer);
    entry.dirtyTimer = undefined;
    snap.finishedAt = Date.now();
    snap.queuePosition = null;
    snap.usage = result.usage;
    snap.error = result.error ?? null;
    snap.resultPreview = result.text ? clip(result.text, 500) : null;
    snap.pendingPermissions = [];
    snap.pendingQuestion = null;
    snap.activeSubagents = 0;
    snap.llmQueuePosition = null;
    snap.agentStatus = entry.agent?.getStatus() ?? null;
    snap.activity = result.state === 'done' ? 'Done' : result.state === 'cancelled' ? 'Cancelled' : `Failed: ${clip(result.error ?? 'error', 120)}`;
    this.finishedUsage = addUsage(this.finishedUsage, result.usage);
    const previous = snap.state;
    snap.state = result.state;
    this.emit({ type: 'pool_agent_updated', agent: cloneSnapshot(snap), previousState: previous });
    this.emit({ type: 'pool_agent_finished', agent: cloneSnapshot(snap), result });
    this.emitStats();
    entry.agent = null;
    // A reused agent outlives this task: stop listening to it.
    entry.unsubscribe?.();
    entry.done.resolve(result);
  }

  private onAgentEvent(entry: Entry, event: HarnessEvent): void {
    const snap = entry.snapshot;
    const own = event.agentId === snap.agentId;
    const isDelta = event.type === 'text_delta' || event.type === 'thinking_delta' || event.type === 'tool_call_progress';
    if (this.options.forwardAgentEvents !== false && (!isDelta || this.options.forwardDeltas !== false)) {
      this.emit({ type: 'pool_agent_event', taskId: entry.id, event });
    }
    switch (event.type) {
      case 'status_changed':
        if (own) {
          snap.agentStatus = event.status;
          if (event.status === 'thinking') snap.activity = 'Thinking';
          else if (event.status === 'compacting') snap.activity = 'Compacting context';
        }
        break;
      case 'turn_started':
        if (own) snap.turns = event.turn;
        break;
      case 'text_delta':
        if (own) {
          snap.lastText = (snap.lastText + event.text).slice(-400);
          snap.activity = 'Writing';
          snap.llmQueuePosition = null;
        }
        break;
      case 'thinking_delta':
        if (own) {
          snap.activity = 'Thinking';
          snap.llmQueuePosition = null;
        }
        break;
      case 'message_done':
        if (own && event.message.content) snap.lastText = event.message.content.slice(-400);
        break;
      case 'tool_call_started':
        snap.toolCalls++;
        snap.activity = clip(own ? event.summary : `Sub-agent: ${event.summary}`, 160);
        break;
      case 'tool_call_finished':
        if (!event.ok) snap.toolErrors++;
        break;
      case 'permission_requested': {
        const { type: _t, id: _i, seq: _s, ts: _ts, agentId: _a, parentAgentId: _p, rootAgentId: _r, sessionId: _se, ...request } = event;
        snap.pendingPermissions.push(request as PermissionRequest);
        snap.activity = `Needs approval: ${clip(event.summary, 120)}`;
        this.setState(entry, 'waiting-permission');
        return;
      }
      case 'permission_resolved':
        snap.pendingPermissions = snap.pendingPermissions.filter((p) => p.requestId !== event.requestId);
        if (snap.pendingPermissions.length === 0 && snap.state === 'waiting-permission') {
          snap.activity = 'Running';
          this.setState(entry, 'running');
          return;
        }
        break;
      case 'ask_user':
        snap.pendingQuestion = { requestId: event.requestId, question: event.question, options: event.options };
        snap.activity = `Question: ${clip(event.question, 120)}`;
        break;
      case 'ask_user_resolved':
        snap.pendingQuestion = null;
        break;
      case 'todo_updated':
        if (own) snap.todos = event.todos;
        break;
      case 'usage':
        if (own) {
          snap.usage = event.totalWithSubagents;
          snap.contextTokens = event.contextTokens;
          snap.contextWindow = event.contextWindow;
        } else if (entry.agent) {
          snap.usage = addUsage(entry.agent.getTotalUsage(), emptyUsage());
        }
        this.emitStats();
        break;
      case 'queue_position':
        if (own) {
          snap.llmQueuePosition = event.position;
          snap.activity = `Waiting for the model (queue position ${event.position})`;
        }
        break;
      case 'llm_retry':
        if (own) snap.activity = `Retrying the model request (attempt ${event.attempt})`;
        break;
      case 'subagent_started':
        snap.activeSubagents++;
        break;
      case 'subagent_finished':
        snap.activeSubagents = Math.max(0, snap.activeSubagents - 1);
        break;
      case 'error':
        if (own && event.fatal) snap.error = event.message;
        break;
      default:
        return;
    }
    this.touch(entry);
  }
}

function cloneSnapshot(s: PoolAgentSnapshot): PoolAgentSnapshot {
  return { ...s, todos: s.todos.map((t) => ({ ...t })), usage: { ...s.usage }, pendingPermissions: s.pendingPermissions.map((p) => ({ ...p })), pendingQuestion: s.pendingQuestion ? { ...s.pendingQuestion } : null, meta: { ...s.meta } };
}
