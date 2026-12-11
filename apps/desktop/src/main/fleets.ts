/**
 * Fleets: many agents launched together on one `AgentPool`, each with its own environment. Keeps a replay log per
 * agent (so any card can be opened and watched), a throughput series for the board, and the results for export.
 */
import { randomUUID } from 'node:crypto';
import { promises as fs } from 'node:fs';
import nodePath from 'node:path';
import { AgentPool, emptyUsage, type HarnessEvent, type PoolAgentSnapshot, type PoolEvent, type PoolStats, type PoolTask } from '@moonpie/harness';
import type { PermissionAnswer } from '../shared/api.js';
import { isEphemeral } from '../shared/transcript.js';
import { workspaceKey, type EnvSpec, type FleetDetail, type FleetInfo, type FleetResult, type FleetSample, type FleetTaskSpec, type PermissionMode, type PermissionRequest } from '../shared/types.js';
import type { ApprovalsHub } from './approvals.js';
import { AppError, type AppContext } from './context.js';
import type { EnvLease, EnvManager } from './env-manager.js';
import { Debounced, JsonlWriter, readJson, readJsonl, safeFileName, writeJson } from './files.js';
import type { RulesService } from './rules.js';
import type { Runtime } from './runtime.js';
import { serverFleets, serverSessions } from './server-api.js';
import { fleetStats, parseFleet, taskResult, taskToSnapshot, type RemoteFleet } from './server-fleet.js';
import type { Servers } from './servers.js';
import { synthesizeEvents } from './sessions.js';
import type { TranscriptMessage } from '@moonpie/harness';

interface FleetFile {
  v: 1;
  info: FleetInfo;
  results: Record<string, FleetResult>;
  agents: PoolAgentSnapshot[];
  samples: FleetSample[];
}

interface Entry {
  info: FleetInfo;
  pool: AgentPool | null;
  results: Map<string, FleetResult>;
  /** Last known snapshot per task; kept after the pool is gone so the board still renders. */
  agents: Map<string, PoolAgentSnapshot>;
  samples: FleetSample[];
  leases: Map<string, EnvLease>;
  logs: Map<string, JsonlWriter>;
  attempts: Map<string, number>;
  pending: Map<string, PermissionRequest>;
  watched: Set<string>;
  timer: NodeJS.Timeout | null;
  lastTokens: number;
  lastSampleAt: number;
  saver: Debounced;
  /** Server fleet: the event-stream subscription and the newest server state. */
  watch: { close(): void } | null;
  remoteFleet: RemoteFleet | null;
}

const zeroStats = (concurrency: number): PoolStats => ({ total: 0, queued: 0, running: 0, waitingPermission: 0, done: 0, failed: 0, cancelled: 0, concurrency, usage: emptyUsage() });

export class FleetManager {
  private readonly entries = new Map<string, Entry>();
  onActivity: (() => void) | null = null;
  onFinished: ((fleet: FleetInfo) => void) | null = null;

  constructor(
    private readonly ctx: AppContext,
    private readonly envs: EnvManager,
    private readonly runtime: Runtime,
    private readonly approvals: ApprovalsHub,
    private readonly rules: RulesService,
    private readonly servers: Servers,
  ) {}

  private file(id: string): string {
    return nodePath.join(this.ctx.paths.fleets, `${safeFileName(id)}.json`);
  }

  private taskLog(fleetId: string, taskId: string): string {
    return nodePath.join(this.ctx.paths.fleets, safeFileName(fleetId), `${safeFileName(taskId)}.jsonl`);
  }

  async load(): Promise<void> {
    const names = await fs.readdir(this.ctx.paths.fleets).catch(() => [] as string[]);
    for (const name of names) {
      if (!name.endsWith('.json')) continue;
      const data = await readJson<FleetFile>(nodePath.join(this.ctx.paths.fleets, name));
      if (!data?.info?.id) continue;
      const info = data.info;
      const agents = new Map((data.agents ?? []).map((a) => [a.id, a]));
      info.remote ??= null;
      // A local fleet that was running when the app closed did not survive it; a server fleet kept running.
      if (info.state === 'running' && !info.remote) {
        info.state = 'cancelled';
        info.finishedAt ??= Date.now();
        for (const a of agents.values()) {
          if (a.state === 'queued' || a.state === 'running' || a.state === 'waiting-permission') {
            a.state = 'cancelled';
            a.activity = 'Stopped when the app closed';
            a.pendingPermissions = [];
            a.pendingQuestion = null;
          }
        }
        info.stats = recount(info.stats, [...agents.values()]);
      }
      this.entries.set(info.id, this.makeEntry(info, new Map(Object.entries(data.results ?? {})), agents, data.samples ?? []));
      if (info.remote && info.state === 'running') this.watchRemote(this.entries.get(info.id)!);
    }
  }

  private makeEntry(info: FleetInfo, results = new Map<string, FleetResult>(), agents = new Map<string, PoolAgentSnapshot>(), samples: FleetSample[] = []): Entry {
    const e: Entry = {
      info,
      pool: null,
      results,
      agents,
      samples,
      leases: new Map(),
      logs: new Map(),
      attempts: new Map([...results.values()].map((r) => [r.taskId, r.attempt])),
      pending: new Map(),
      watched: new Set(),
      timer: null,
      lastTokens: 0,
      lastSampleAt: Date.now(),
      saver: new Debounced(() => this.persist(e), 400),
      watch: null,
      remoteFleet: null,
    };
    return e;
  }

  private persist(e: Entry): Promise<void> {
    const data: FleetFile = { v: 1, info: e.info, results: Object.fromEntries(e.results), agents: [...e.agents.values()], samples: e.samples.slice(-300) };
    return writeJson(this.file(e.info.id), data);
  }

  private entry(id: string): Entry {
    const e = this.entries.get(id);
    if (!e) throw new AppError('not_found', 'That fleet no longer exists.');
    return e;
  }

  list(): FleetInfo[] {
    return [...this.entries.values()].map((e) => e.info).sort((a, b) => b.createdAt - a.createdAt);
  }

  runningCount(): number {
    let n = 0;
    for (const e of this.entries.values()) if (e.info.remote && e.info.state === 'running') n += e.info.stats.running + e.info.stats.waitingPermission;
    for (const e of this.entries.values()) if (e.pool) n += e.pool.stats().running + e.pool.stats().waitingPermission;
    return n;
  }

  /* ---------------------------------------------------------------- pool */

  private ensurePool(e: Entry): AgentPool {
    if (e.pool) return e.pool;
    const { info } = e;
    const pool = new AgentPool({
      id: info.id,
      concurrency: info.concurrency,
      snapshotIntervalMs: 250,
      agentConfig: async (task: PoolTask) => {
        const spec = (task.meta?.env ?? null) as EnvSpec | null;
        if (!spec) throw new Error('The task has no environment.');
        const lease = await this.envs.acquire(spec);
        const previous = e.leases.get(task.id!);
        e.leases.set(task.id!, lease);
        await previous?.release();
        // Read the fleet's current info: the mode may have been changed on the board since the fleet started.
        return this.runtime.config({ serverId: e.info.serverId, model: e.info.model, env: lease.env, spec, mode: this.modeOf(e, task.id!), unattended: true });
      },
      onEvent: (event) => this.onPoolEvent(e, event),
    });
    e.pool = pool;
    e.lastTokens = pool.stats().usage.completionTokens;
    e.lastSampleAt = Date.now();
    e.timer = setInterval(() => this.sample(e), 1000);
    return pool;
  }

  private sample(e: Entry): void {
    if (!e.pool) return;
    const stats = e.pool.stats();
    // Usage of running agents is only folded into the pool total when they finish, so add what the cards show.
    let live = 0;
    for (const a of e.pool.snapshot()) if (a.state === 'running' || a.state === 'waiting-permission') live += a.usage.completionTokens;
    const tokens = stats.usage.completionTokens + live;
    const now = Date.now();
    const dt = Math.max(0.2, (now - e.lastSampleAt) / 1000);
    const sample: FleetSample = { t: now, tps: Math.max(0, (tokens - e.lastTokens) / dt), running: stats.running + stats.waitingPermission, queued: stats.queued, tokens };
    e.lastTokens = Math.max(tokens, e.lastTokens);
    e.lastSampleAt = now;
    e.samples.push(sample);
    if (e.samples.length > 600) e.samples.splice(0, e.samples.length - 600);
    this.ctx.emit({ type: 'fleet.sample', fleetId: e.info.id, sample });
  }

  private submit(e: Entry, task: FleetTaskSpec): void {
    const pool = this.ensurePool(e);
    pool.remove(task.id);
    e.results.delete(task.id);
    e.attempts.set(task.id, (e.attempts.get(task.id) ?? 0) + 1);
    void pool.submit({ id: task.id, prompt: task.prompt, label: task.label, group: e.info.id, priority: task.priority ?? 0, meta: { env: task.env, envLabel: this.envs.label(task.env) } }).done;
  }

  /** A task's own permission mode when it has one, otherwise the fleet's. */
  private modeOf(e: Entry, taskId: string): PermissionMode {
    return e.info.tasks.find((t) => t.id === taskId)?.permissionMode ?? e.info.permissionMode;
  }

  private onPoolEvent(e: Entry, event: PoolEvent): void {
    const fleetId = e.info.id;
    switch (event.type) {
      case 'pool_agent_added':
      case 'pool_agent_updated':
        e.agents.set(event.agent.id, event.agent);
        break;
      case 'pool_agent_finished': {
        e.agents.set(event.agent.id, event.agent);
        const r = event.result;
        e.results.set(r.id, {
          taskId: r.id,
          state: r.state,
          text: r.text,
          error: r.error ?? r.result?.error?.message ?? null,
          usage: r.usage,
          durationMs: r.durationMs,
          turns: r.result?.turns ?? event.agent.turns,
          attempt: e.attempts.get(r.id) ?? 1,
        });
        const lease = e.leases.get(r.id);
        e.leases.delete(r.id);
        void lease?.release();
        for (const key of [...e.pending.keys()]) if (key.startsWith(`${r.id}:`)) e.pending.delete(key);
        this.approvals.dropPrefix(`f:${fleetId}:${r.id}:`);
        e.saver.schedule();
        break;
      }
      case 'pool_agent_removed':
        break;
      case 'pool_agent_event':
        this.onAgentEvent(e, event.taskId, event.event);
        // Token-by-token output is only sent for agents someone is watching.
        if (isEphemeral(event.event) && !e.watched.has(event.taskId)) return;
        break;
      case 'pool_stats':
        e.info = { ...e.info, stats: event.stats };
        this.ctx.emit({ type: 'fleet.updated', fleet: e.info });
        this.onActivity?.();
        break;
      case 'pool_idle':
        this.finish(e, event.stats);
        break;
      default:
        break;
    }
    this.ctx.emit({ type: 'fleet.event', fleetId, event });
  }

  private onAgentEvent(e: Entry, taskId: string, event: HarnessEvent): void {
    const fleetId = e.info.id;
    if (!isEphemeral(event)) {
      let log = e.logs.get(taskId);
      if (!log) {
        log = new JsonlWriter(this.taskLog(fleetId, taskId));
        e.logs.set(taskId, log);
      }
      log.append(event);
    }
    if (event.type === 'permission_requested') {
      const request: PermissionRequest = { requestId: event.requestId, toolCallId: event.toolCallId, tool: event.tool, risk: event.risk, summary: event.summary, reason: event.reason, dangerous: event.dangerous, suggestedRule: event.suggestedRule, args: event.args };
      e.pending.set(`${taskId}:${event.requestId}`, request);
      const task = e.info.tasks.find((t) => t.id === taskId);
      this.approvals.add(
        { key: `f:${fleetId}:${taskId}:${event.requestId}`, source: 'fleet', sessionId: null, fleetId, taskId, label: `${e.info.name} · ${task?.label ?? taskId}`, envLabel: task ? this.envs.label(task.env) : '', request, createdAt: event.ts },
        { workspace: task ? workspaceKey(task.env) : '', mode: this.modeOf(e, taskId) },
        (answer) => this.resolvePermission(fleetId, taskId, event.requestId, answer),
      );
    } else if (event.type === 'permission_reviewed') {
      const task = e.info.tasks.find((t) => t.id === taskId);
      if (event.decision === 'allow') this.approvals.logReviewed({ source: 'fleet', label: `${e.info.name} · ${task?.label ?? taskId}`, workspace: task ? workspaceKey(task.env) : '', tool: event.tool, summary: event.summary, reason: event.reason, mode: this.modeOf(e, taskId) });
    } else if (event.type === 'permission_resolved') {
      e.pending.delete(`${taskId}:${event.requestId}`);
      this.approvals.settled(`f:${fleetId}:${taskId}:${event.requestId}`, event);
    }
  }

  private finish(e: Entry, stats: PoolStats): void {
    if (e.info.state !== 'running') return;
    const allCancelled = stats.total > 0 && stats.cancelled === stats.total;
    e.info = { ...e.info, state: allCancelled ? 'cancelled' : 'done', finishedAt: Date.now(), stats };
    this.sample(e);
    if (e.timer) clearInterval(e.timer);
    e.timer = null;
    e.saver.schedule();
    this.ctx.emit({ type: 'fleet.updated', fleet: e.info });
    this.onActivity?.();
    this.onFinished?.(e.info);
  }


  /* -------------------------------------------------------- server fleets */

  /**
   * Run the fleet on the Moon-Pie server (`POST /api/fleets`): the server's pool runs the agents inside the
   * project's sandbox and keeps going when this app is closed. The board follows the server's fleet stream.
   */
  private async createRemote(input: { name: string; tasks: { label: string; prompt: string; env: EnvSpec }[]; concurrency: number; model: string; permissionMode: PermissionMode }): Promise<FleetInfo> {
    const first = input.tasks[0]?.env;
    if (!first || first.kind !== 'project' || input.tasks.some((t) => t.env.kind !== 'project' || t.env.projectId !== first.projectId || t.env.serverId !== first.serverId)) {
      throw new AppError('invalid_request', 'A server fleet needs every task to use the same server project.');
    }
    const auth = this.servers.auth(first.serverId);
    const created = parseFleet(await serverFleets.create(auth, { name: input.name, model: input.model, permission_mode: input.permissionMode, concurrency: input.concurrency, project_id: first.projectId, tasks: input.tasks.map((t) => ({ label: t.label.slice(0, 200), prompt: t.prompt })) }));
    if (!created) throw new AppError('bad_response', 'The server started the fleet but answered in an unexpected shape.');
    const info: FleetInfo = {
      id: `srv-${created.id}`.slice(0, 60),
      name: input.name,
      createdAt: Date.now(),
      finishedAt: null,
      state: 'running',
      concurrency: created.concurrency,
      model: input.model,
      serverId: first.serverId,
      permissionMode: input.permissionMode,
      tasks: created.tasks.map((t) => ({ id: t.id, label: t.label, prompt: t.prompt, env: first })),
      stats: zeroStats(created.concurrency),
      remote: { serverId: first.serverId, fleetId: created.id, projectId: first.projectId },
    };
    const e = this.makeEntry(info);
    this.entries.set(info.id, e);
    this.applyRemote(e, created);
    await this.persist(e);
    this.watchRemote(e);
    this.onActivity?.();
    return e.info;
  }

  private watchRemote(e: Entry): void {
    if (e.watch || !e.info.remote) return;
    let auth;
    try {
      auth = this.servers.auth(e.info.remote.serverId);
    } catch {
      return;
    }
    const fleetId = e.info.remote.fleetId;
    e.timer ??= setInterval(() => this.sampleRemote(e), 1000);
    e.watch = serverFleets.watch(
      auth,
      fleetId,
      (raw) => {
        const fleet = parseFleet(raw);
        if (fleet) this.applyRemote(e, fleet);
      },
      () => {
        e.watch = null;
        // The stream ended: take the final state once more, with the full result texts.
        void serverFleets
          .get(auth, fleetId)
          .then((raw) => {
            const fleet = parseFleet(raw);
            if (fleet) this.applyRemote(e, fleet);
          })
          .catch(() => {});
      },
    );
  }

  private sampleRemote(e: Entry): void {
    const stats = e.info.stats;
    const tokens = stats.usage.completionTokens;
    const now = Date.now();
    const dt = Math.max(0.2, (now - e.lastSampleAt) / 1000);
    const sample: FleetSample = { t: now, tps: Math.max(0, (tokens - e.lastTokens) / dt), running: stats.running + stats.waitingPermission, queued: stats.queued, tokens };
    e.lastTokens = Math.max(tokens, e.lastTokens);
    e.lastSampleAt = now;
    e.samples.push(sample);
    if (e.samples.length > 600) e.samples.splice(0, e.samples.length - 600);
    this.ctx.emit({ type: 'fleet.sample', fleetId: e.info.id, sample });
  }

  /** Fold a server fleet state into the board: cards, counts, results, approvals. */
  private applyRemote(e: Entry, fleet: RemoteFleet): void {
    const remote = e.info.remote!;
    const wasRunning = e.info.state === 'running';
    e.remoteFleet = fleet;
    const envLabel = e.info.tasks[0] ? this.envs.label(e.info.tasks[0].env) : '';
    for (const task of fleet.tasks) {
      const prev = e.agents.get(task.id);
      const snap = taskToSnapshot(task, fleet, envLabel);
      e.agents.set(task.id, snap);
      const result = taskResult(task, e.results.get(task.id)?.text || undefined);
      if (result) e.results.set(task.id, result);
      else e.results.delete(task.id);
      if (!prev || prev.state !== snap.state || prev.activity !== snap.activity || prev.turns !== snap.turns || prev.usage.totalTokens !== snap.usage.totalTokens) {
        this.ctx.emit({ type: 'fleet.event', fleetId: e.info.id, event: { id: `r-${task.id}-${Date.now()}`, seq: 0, ts: Date.now(), poolId: e.info.id, type: prev ? 'pool_agent_updated' : 'pool_agent_added', agent: snap, previousState: prev?.state ?? 'queued' } as PoolEvent });
      }
      // Approvals of server agents go through the same inbox.
      if (task.state === 'awaiting_permission' && task.session_id) void this.syncRemoteApprovals(e, task.id, task.session_id);
      else if (prev?.state === 'waiting-permission') this.approvals.dropPrefix(`f:${e.info.id}:${task.id}:`);
    }
    const stats = fleetStats(fleet);
    e.info = { ...e.info, stats, concurrency: fleet.concurrency, state: fleet.state, finishedAt: fleet.state === 'running' ? null : (e.info.finishedAt ?? Date.now()) };
    this.ctx.emit({ type: 'fleet.updated', fleet: e.info });
    e.saver.schedule();
    this.onActivity?.();
    if (wasRunning && fleet.state !== 'running') {
      if (e.timer) clearInterval(e.timer);
      e.timer = null;
      e.watch?.close();
      e.watch = null;
      this.approvals.dropPrefix(`f:${e.info.id}:`);
      void serverFleets
        .results(this.servers.auth(remote.serverId), remote.fleetId)
        .then((rows) => {
          for (const r of rows) {
            const cur = e.results.get(r.task_id);
            if (cur && r.text) e.results.set(r.task_id, { ...cur, text: r.text });
          }
          e.saver.schedule();
        })
        .catch(() => {});
      this.onFinished?.(e.info);
    }
  }

  private async syncRemoteApprovals(e: Entry, taskId: string, sessionId: string): Promise<void> {
    const remote = e.info.remote!;
    try {
      const auth = this.servers.auth(remote.serverId);
      const pending = await serverFleets.sessionPending(auth, sessionId);
      const task = e.info.tasks.find((t) => t.id === taskId);
      for (const p of pending) {
        const key = `f:${e.info.id}:${taskId}:${p.id}`;
        if (this.approvals.list().some((a) => a.key === key)) continue;
        const request: PermissionRequest = { requestId: p.id, toolCallId: p.id, tool: p.tool, risk: 'exec', summary: p.summary, reason: 'Asked by an agent running on the server.', dangerous: false, suggestedRule: null, args: {} };
        this.approvals.add(
          { key, source: 'fleet', sessionId: null, fleetId: e.info.id, taskId, label: `${e.info.name} · ${task?.label ?? taskId}`, envLabel: task ? this.envs.label(task.env) : '', request, createdAt: Date.now() },
          { workspace: task ? workspaceKey(task.env) : '', mode: e.info.permissionMode },
          async (answer) => {
            await serverSessions.resolvePermission(auth, sessionId, p.id, { decision: answer.decision === 'allow_always' ? 'allow_once' : answer.decision, ...(answer.feedback ? { feedback: answer.feedback } : {}) });
            this.approvals.settled(key, { decision: answer.decision === 'allow_always' ? 'allow_once' : answer.decision, feedback: answer.feedback });
            return true;
          },
        );
      }
    } catch (err) {
      this.ctx.log('warn', `fleet ${e.info.id}: could not read pending approvals: ${(err as Error).message}`);
    }
  }

  private remoteTask(e: Entry, taskId: string) {
    return e.remoteFleet?.tasks.find((t) => t.id === taskId) ?? null;
  }

  /* ------------------------------------------------------------- actions */


  async create(input: { name: string; tasks: { label: string; prompt: string; env: EnvSpec; priority?: number }[]; concurrency: number; model: string; serverId?: string; permissionMode: PermissionMode; confirmBypass?: boolean; runOn?: 'local' | 'server' }): Promise<FleetInfo> {
    if (input.permissionMode === 'bypass' && !input.confirmBypass) throw new AppError('confirm_required', "Don't ask mode needs an explicit confirmation.");
    if (input.runOn === 'server') return this.createRemote(input);
    const id = randomUUID().slice(0, 12);
    const tasks: FleetTaskSpec[] = input.tasks.map((t, i) => ({ id: `t${String(i + 1).padStart(3, '0')}`, label: t.label || `Task ${i + 1}`, prompt: t.prompt, env: t.env, ...(t.priority ? { priority: t.priority } : {}) }));
    const info: FleetInfo = {
      id,
      name: input.name,
      createdAt: Date.now(),
      finishedAt: null,
      state: 'running',
      concurrency: input.concurrency,
      model: input.model,
      serverId: input.serverId ?? this.ctx.settings.value.activeServerId,
      permissionMode: input.permissionMode,
      tasks,
      stats: zeroStats(input.concurrency),
      remote: null,
    };
    const e = this.makeEntry(info);
    this.entries.set(id, e);
    await this.persist(e);
    for (const task of tasks) this.submit(e, task);
    this.ctx.emit({ type: 'fleet.updated', fleet: e.info });
    this.onActivity?.();
    return e.info;
  }

  get(id: string): FleetDetail {
    const e = this.entry(id);
    const live = e.pool?.snapshot() ?? [];
    for (const a of live) e.agents.set(a.id, a);
    const order = new Map(e.info.tasks.map((t, i) => [t.id, i]));
    const agents = [...e.agents.values()].sort((a, b) => (order.get(a.id) ?? 0) - (order.get(b.id) ?? 0));
    return { fleet: e.info, agents, samples: e.samples.slice(-300), results: Object.fromEntries(e.results) };
  }

  /** Replay log of one agent. Marks it as watched, so its live text is forwarded from now on. */
  async agentEvents(fleetId: string, taskId: string): Promise<HarnessEvent[]> {
    const e = this.entry(fleetId);
    if (e.info.remote) {
      // A server agent's transcript is read from its session on the server (a snapshot, not a live stream).
      const sessionId = this.remoteTask(e, taskId)?.session_id ?? (e.agents.get(taskId)?.meta.sessionId as string | undefined);
      if (!sessionId) return [];
      const { messages } = await serverFleets.transcript(this.servers.auth(e.info.remote.serverId), sessionId);
      return synthesizeEvents(messages as TranscriptMessage[], `agent-${sessionId}`, sessionId);
    }
    e.watched.add(taskId);
    await e.logs.get(taskId)?.flush();
    return readJsonl<HarnessEvent>(this.taskLog(fleetId, taskId));
  }

  /** Where a task's agent works, for file links in its transcript (main/file-links.ts). Null when unknown. */
  linkTarget(fleetId: string, taskId: string): { env: EnvSpec } | null {
    const task = this.entries.get(fleetId)?.info.tasks.find((t) => t.id === taskId);
    return task ? { env: task.env } : null;
  }

  /**
   * A local task's events as logged, for the files its tools touched. Unlike `agentEvents` it does not mark the task
   * as watched. A server fleet's tasks have no local log: its links resolve through the project's open workspace only.
   */
  async taskEvents(fleetId: string, taskId: string): Promise<HarnessEvent[]> {
    const e = this.entries.get(fleetId);
    if (!e || e.info.remote || !e.info.tasks.some((t) => t.id === taskId)) return [];
    await e.logs.get(taskId)?.flush();
    return readJsonl<HarnessEvent>(this.taskLog(fleetId, taskId));
  }

  steer(fleetId: string, taskId: string, text: string): boolean {
    const e = this.entry(fleetId);
    if (e.info.remote) {
      const sessionId = this.remoteTask(e, taskId)?.session_id;
      if (!sessionId) return false;
      void serverSessions.send(this.servers.auth(e.info.remote.serverId), sessionId, text).catch((err) => this.ctx.emit({ type: 'toast', tone: 'danger', title: 'Could not send the message', body: (err as Error).message }));
      return true;
    }
    return e.pool?.steer(taskId, text) ?? false;
  }

  cancel(fleetId: string, taskId?: string): number {
    const e = this.entry(fleetId);
    if (e.info.remote) {
      const remote = e.info.remote;
      const auth = this.servers.auth(remote.serverId);
      const sessionId = taskId ? this.remoteTask(e, taskId)?.session_id : null;
      // One agent: interrupt its session. The whole fleet: the server's cancel route.
      void (taskId ? (sessionId ? serverSessions.interrupt(auth, sessionId) : Promise.resolve()) : serverFleets.cancel(auth, remote.fleetId)).catch((err) => this.ctx.emit({ type: 'toast', tone: 'danger', title: 'Could not cancel', body: (err as Error).message }));
      return taskId ? 1 : e.info.stats.running + e.info.stats.queued + e.info.stats.waitingPermission;
    }
    if (!e.pool) return 0;
    if (taskId) return e.pool.cancel(taskId, 'Cancelled by the user') ? 1 : 0;
    return e.pool.cancelAll('Cancelled by the user');
  }

  stopAll(reason: string): number {
    let n = 0;
    for (const e of this.entries.values()) if (e.info.remote && e.info.state === 'running') n += e.info.stats.running + e.info.stats.waitingPermission;
    for (const e of this.entries.values()) if (e.pool) n += e.pool.cancelAll(reason);
    for (const e of this.entries.values()) if (e.info.remote && e.info.state === 'running') n += this.cancel(e.info.id);
    return n;
  }

  /** Run failed and cancelled tasks again (or the given ones). */
  retry(fleetId: string, taskIds?: string[]): number {
    const e = this.entry(fleetId);
    if (e.info.remote) {
      // The server retries every failed, cancelled and interrupted task; it has no per-task retry.
      const remote = e.info.remote;
      const n = e.info.stats.failed + e.info.stats.cancelled;
      if (n === 0) return 0;
      e.info = { ...e.info, state: 'running', finishedAt: null };
      this.ctx.emit({ type: 'fleet.updated', fleet: e.info });
      void serverFleets
        .retry(this.servers.auth(remote.serverId), remote.fleetId)
        .then(() => this.watchRemote(e))
        .catch((err) => this.ctx.emit({ type: 'toast', tone: 'danger', title: 'Could not retry', body: (err as Error).message }));
      return n;
    }
    const wanted = taskIds ? new Set(taskIds) : null;
    const tasks = e.info.tasks.filter((t) => {
      const state = e.results.get(t.id)?.state ?? e.agents.get(t.id)?.state;
      const finishedBadly = state === 'failed' || state === 'cancelled';
      return wanted ? wanted.has(t.id) && state !== 'running' && state !== 'queued' && state !== 'waiting-permission' : finishedBadly;
    });
    if (tasks.length === 0) return 0;
    e.info = { ...e.info, state: 'running', finishedAt: null };
    for (const t of tasks) {
      e.logs.delete(t.id);
      void fs.rm(this.taskLog(fleetId, t.id), { force: true }).then(() => this.submit(e, t));
    }
    this.ctx.emit({ type: 'fleet.updated', fleet: e.info });
    this.onActivity?.();
    return tasks.length;
  }

  setConcurrency(fleetId: string, concurrency: number): FleetInfo {
    const e = this.entry(fleetId);
    if (e.info.remote) throw new AppError('unsupported', 'The concurrency of a server fleet is fixed when it starts.');
    e.info = { ...e.info, concurrency };
    e.pool?.setConcurrency(concurrency);
    e.saver.schedule();
    this.ctx.emit({ type: 'fleet.updated', fleet: e.info });
    return e.info;
  }

  /**
   * Change the permission mode of one agent, or of the whole fleet when `taskId` is left out. A running agent
   * switches before its next tool call; queued agents and retries start in the new mode. Per-task modes are cleared
   * when the whole fleet changes, so "all agents" really means all of them.
   */
  setPermissionMode(fleetId: string, mode: PermissionMode, opts: { taskId?: string; confirmBypass?: boolean } = {}): FleetInfo {
    const e = this.entry(fleetId);
    if (e.info.remote) throw new AppError('unsupported', 'The permission mode of a server fleet is fixed when it starts.');
    if (mode === 'bypass' && !opts.confirmBypass) throw new AppError('confirm_required', "Don't ask mode needs an explicit confirmation.");
    const { taskId } = opts;
    if (taskId) {
      if (!e.info.tasks.some((t) => t.id === taskId)) throw new AppError('not_found', 'That agent is not part of this fleet.');
      const tasks = e.info.tasks.map((t) => (t.id === taskId ? { ...t, permissionMode: mode === e.info.permissionMode ? null : mode } : t));
      e.info = { ...e.info, tasks };
      e.pool?.setPermissionMode(taskId, mode);
    } else {
      e.info = { ...e.info, permissionMode: mode, tasks: e.info.tasks.map((t) => ({ ...t, permissionMode: null })) };
      for (const t of e.info.tasks) e.pool?.setPermissionMode(t.id, mode);
    }
    this.ctx.log('info', `fleet ${fleetId}: permission mode of ${taskId ?? 'every agent'} set to ${mode}`);
    e.saver.schedule();
    this.ctx.emit({ type: 'fleet.updated', fleet: e.info });
    return e.info;
  }

  /** Change a task's priority. A queued agent moves in the queue at once; the value is kept for retries. */
  setPriority(fleetId: string, taskId: string, priority: number): FleetInfo {
    const e = this.entry(fleetId);
    if (e.info.remote) throw new AppError('unsupported', 'Server fleets do not have task priorities.');
    if (!e.info.tasks.some((t) => t.id === taskId)) throw new AppError('not_found', 'That agent is not part of this fleet.');
    e.info = { ...e.info, tasks: e.info.tasks.map((t) => (t.id === taskId ? { ...t, priority } : t)) };
    e.pool?.setPriority(taskId, priority);
    const snap = e.agents.get(taskId);
    if (snap) e.agents.set(taskId, { ...snap, priority });
    e.saver.schedule();
    this.ctx.emit({ type: 'fleet.updated', fleet: e.info });
    return e.info;
  }

  async resolvePermission(fleetId: string, taskId: string, requestId: string, answer: PermissionAnswer): Promise<boolean> {
    const e = this.entry(fleetId);
    const request = e.pending.get(`${taskId}:${requestId}`);
    const task = e.info.tasks.find((t) => t.id === taskId);
    const rule = answer.rule ?? request?.suggestedRule ?? undefined;
    if (answer.decision === 'allow_always' && answer.scope === 'workspace' && rule && task) await this.rules.addWorkspaceAllow(workspaceKey(task.env), rule);
    const always = answer.decision === 'allow_always' && !!rule;
    return (
      e.pool?.resolvePermission(taskId, requestId, {
        decision: answer.decision === 'allow_always' && !always ? 'allow_once' : answer.decision,
        ...(always ? { scope: answer.scope === 'persistent' ? ('persistent' as const) : ('session' as const) } : {}),
        ...(answer.rule ? { rule: answer.rule } : {}),
        ...(answer.feedback ? { feedback: answer.feedback } : {}),
      }) ?? false
    );
  }

  answer(fleetId: string, taskId: string, requestId: string, answer: string | string[], cancelled = false): boolean {
    return this.entry(fleetId).pool?.resolveAskUser(taskId, requestId, { answer, cancelled }) ?? false;
  }

  async remove(fleetId: string): Promise<void> {
    const e = this.entry(fleetId);
    e.pool?.cancelAll('Fleet removed');
    e.watch?.close();
    if (e.info.remote && e.info.state === 'running') void serverFleets.cancel(this.servers.auth(e.info.remote.serverId), e.info.remote.fleetId).catch(() => {});
    if (e.timer) clearInterval(e.timer);
    this.entries.delete(fleetId);
    this.approvals.dropPrefix(`f:${fleetId}:`);
    await e.saver.flush();
    for (const lease of e.leases.values()) await lease.release().catch(() => {});
    await fs.rm(this.file(fleetId), { force: true });
    await fs.rm(nodePath.join(this.ctx.paths.fleets, safeFileName(fleetId)), { recursive: true, force: true });
    this.ctx.emit({ type: 'fleet.removed', fleetId });
    this.onActivity?.();
  }

  exportText(fleetId: string, format: 'md' | 'json'): { name: string; content: string } {
    const { fleet, agents, results } = this.get(fleetId);
    const name = `${fleet.name.replace(/[^\w.-]+/g, '-').slice(0, 60) || 'fleet'}.${format}`;
    const rows = fleet.tasks.map((t) => {
      const r = results[t.id];
      const a = agents.find((x) => x.id === t.id);
      return {
        id: t.id,
        label: t.label,
        environment: this.envs.label(t.env),
        prompt: t.prompt,
        state: r?.state ?? a?.state ?? 'queued',
        result: r?.text ?? '',
        error: r?.error ?? a?.error ?? null,
        turns: r?.turns ?? a?.turns ?? 0,
        tokens: r?.usage.totalTokens ?? a?.usage.totalTokens ?? 0,
        durationMs: r?.durationMs ?? 0,
        attempt: r?.attempt ?? 1,
      };
    });
    if (format === 'json') {
      return { name, content: JSON.stringify({ fleet: { id: fleet.id, name: fleet.name, model: fleet.model, permissionMode: fleet.permissionMode, concurrency: fleet.concurrency, createdAt: fleet.createdAt, finishedAt: fleet.finishedAt, state: fleet.state, stats: fleet.stats }, tasks: rows }, null, 2) };
    }
    const s = fleet.stats;
    const lines = [
      `# ${fleet.name}`,
      '',
      `- Model: ${fleet.model}`,
      `- Permission mode: ${fleet.permissionMode}`,
      `- Agents: ${fleet.tasks.length} (${s.done} done, ${s.failed} failed, ${s.cancelled} cancelled), ${fleet.concurrency} at a time`,
      `- Tokens: ${s.usage.totalTokens.toLocaleString('en-US')}`,
      `- Started: ${new Date(fleet.createdAt).toISOString()}${fleet.finishedAt ? `, finished: ${new Date(fleet.finishedAt).toISOString()}` : ''}`,
      '',
    ];
    for (const r of rows) {
      lines.push(`## ${r.label}`, '', `- State: ${r.state}${r.attempt > 1 ? ` (attempt ${r.attempt})` : ''}`, `- Environment: ${r.environment}`, `- Turns: ${r.turns}, tokens: ${r.tokens.toLocaleString('en-US')}, time: ${(r.durationMs / 1000).toFixed(1)} s`, '', '**Task**', '', r.prompt, '');
      if (r.error) lines.push('**Error**', '', r.error, '');
      if (r.result) lines.push('**Result**', '', r.result, '');
    }
    return { name, content: lines.join('\n') };
  }

  async dispose(): Promise<void> {
    for (const e of this.entries.values()) {
      if (e.timer) clearInterval(e.timer);
      e.watch?.close();
      e.pool?.cancelAll('The app is closing');
    }
    await Promise.all(
      [...this.entries.values()].map(async (e) => {
        for (const a of e.pool?.snapshot() ?? []) e.agents.set(a.id, a);
        await e.saver.flush();
        await this.persist(e).catch(() => {});
        await Promise.all([...e.logs.values()].map((l) => l.flush()));
      }),
    );
  }
}

function recount(stats: PoolStats, agents: PoolAgentSnapshot[]): PoolStats {
  const count = (s: string) => agents.filter((a) => a.state === s).length;
  return { ...stats, total: agents.length, queued: 0, running: 0, waitingPermission: 0, done: count('done'), failed: count('failed'), cancelled: count('cancelled') };
}
