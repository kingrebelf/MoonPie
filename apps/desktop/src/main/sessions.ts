/**
 * Sessions: one agent conversation each. Owns the agents, forwards their events to the renderer, keeps a replay
 * log per session (so a transcript survives a restart or a crash with tool cards, diffs and approvals intact),
 * and persists the app's own metadata (environment, model, permission mode, pinned, archived).
 *
 * An incognito session (docs/INCOGNITO.md) is the exception: it lives in memory only. No entry in the session
 * index, no replay log and no transcript file; its agent saves no memories; its server calls carry the incognito
 * header; and closing it (or the window, or the app) discards it, ends its incognito session on the server and
 * deletes its temporary folder.
 */
import { randomUUID } from 'node:crypto';
import { newIncognitoSessionId } from '@moonpie/shared';
import { promises as fs } from 'node:fs';
import nodePath from 'node:path';
import {
  Agent,
  CheckpointError,
  OrchestratorSession,
  Swarm,
  emptyUsage,
  messageText,
  SessionStore,
  addUsage,
  type ComputerController,
  type HarnessEvent,
  type ImageData,
  type RunResult,
  type TodoItem,
  type TranscriptMessage,
  type Usage,
  type UserInput,
} from '@moonpie/harness';
import type { PermissionAnswer } from '../shared/api.js';
import { isEphemeral } from '../shared/transcript.js';
import { workspaceKey, type AgentStatus, type Attachment, type DesktopSessionContext, type EnvSpec, type PermissionMode, type PermissionRequest, type SessionInfo, type SessionOpenResult } from '../shared/types.js';
import type { ApprovalsHub } from './approvals.js';
import { AppError, type AppContext } from './context.js';
import type { EnvLease, EnvManager } from './env-manager.js';
import { Debounced, JsonlWriter, readJson, readJsonl, writeJson } from './files.js';
import type { McpService } from './mcp.js';
import type { RulesService } from './rules.js';
import type { Runtime } from './runtime.js';
import { REMOTE_BUSY_STATES, clientFor, serverSessions, type RemoteSessionHandle, type ServerAuth } from './server-api.js';
import { fitImages } from './server-projects.js';
import { endIncognito, incognitoAuth, IncognitoArea } from './incognito.js';
import type { Servers } from './servers.js';
import { createPcAgent, parsePcModel } from './frontier-local.js';
import { effectiveSwarmMode, ownerParallel, serverCapacity, workerConfigOf, type TeamHandle } from './teams.js';
import { scheduledAgentConfig, type ScheduledAgentOptions } from './schedules-exec.js';
import { SessionVersionStore, type EditableSession } from './branches.js';
import type { SessionVersions } from '../shared/branches.js';
import { MAX_INSTRUCTIONS, cleanSamplingOverride, overrideCount, type SamplingOverride } from '../shared/agent-prefs.js';
import { remoteCheckpoints, reportToWire, turnToWire } from './checkpoints.js';
import { stripRevertNote, type AgentCheckpointList, type AgentRevertReport, type AgentSessionContext } from '@moonpie/shared';

interface StoredSession {
  id: string;
  title: string;
  titleSet: boolean;
  env: EnvSpec;
  serverId: string | null;
  model: string;
  permissionMode: PermissionMode;
  pinned: boolean;
  archived: boolean;
  computerUse: boolean;
  createdAt: number;
  updatedAt: number;
  messageCount: number;
  usage: Usage;
  parentId: string | null;
  origin: 'local' | 'server';
  remote: { serverId: string; projectId: string; sessionId: string; lastSeq?: number } | null;
  /** `orchestrator`: a coordinator that runs worker sessions (docs/SWARM.md). */
  kind?: 'agent' | 'orchestrator';
  swarm?: 'inherit' | 'off' | 'auto' | 'always';
  orchestratorModel?: string | null;
  workerModel?: string | null;
  /** Started by a local schedule: its agent limits (main/schedules-exec.ts). */
  scheduled?: ScheduledAgentOptions;
  /** Incognito: its incognito session id (`inc_...`). Such a session is never written to the index. */
  incognito?: string;
  /** Incognito: the name of the session's temporary folder in the incognito area, when it works in one. */
  scratch?: string;
  /** Custom instructions of this session only (shared/agent-prefs.ts). */
  instructions?: string;
  /** Sampling of this session: wins over the model's and the global values. */
  sampling?: SamplingOverride;
}

/** A session's instructions and sampling as read from the index: a hand-edited bad value is dropped, not trusted. */
export function storedPrefs(meta: { instructions?: unknown; sampling?: unknown }): { instructions?: string; sampling?: SamplingOverride } {
  const instructions = typeof meta.instructions === 'string' && meta.instructions.trim() ? meta.instructions.slice(0, MAX_INSTRUCTIONS) : undefined;
  const sampling = cleanSamplingOverride(meta.sampling);
  return { instructions, sampling: overrideCount(sampling) ? sampling : undefined };
}

/** The replay log of an incognito session: the same events, kept in memory only. */
class MemoryLog {
  readonly file = '';
  readonly events: unknown[] = [];
  append(record: unknown): void {
    this.events.push(record);
  }
  flush(): Promise<void> {
    return Promise.resolve();
  }
}

interface Entry {
  meta: StoredSession;
  agent: Agent | null;
  building: Promise<Agent> | null;
  lease: EnvLease | null;
  controller: (ComputerController & { dispose?: () => void }) | null;
  running: boolean;
  status: AgentStatus;
  log: JsonlWriter | MemoryLog;
  pending: Map<string, PermissionRequest>;
  question: string | null;
  usageBase: Usage;
  streamStart: number | null;
  remote: RemoteSessionHandle | null;
  hasHarnessFile: boolean;
  /** Orchestrator sessions: the coordinator with its workers (its agent is `agent`). */
  orchestrator: OrchestratorSession | null;
  /** A swarm or orchestrator at work: worker messages, approvals, stop. */
  team: TeamHandle | null;
  /** Approval requests of workers: request id -> worker id. */
  workerRequests: Map<string, string>;
  /** Incognito: the conversation of an agent that was rebuilt (there is no transcript file to resume from). */
  carry?: { messages: TranscriptMessage[]; todos: TodoItem[] } | null;
}

export interface ComputerProvider {
  create(sessionId: string): ComputerController & { dispose?: () => void };
  setActive(sessionId: string, active: boolean): void;
}

const IMAGE_EXT: Record<string, string> = { '.png': 'image/png', '.jpg': 'image/jpeg', '.jpeg': 'image/jpeg', '.webp': 'image/webp', '.gif': 'image/gif' };

export class SessionManager {
  private readonly entries = new Map<string, Entry>();
  private readonly store: SessionStore;
  private readonly indexFile: string;
  private readonly saver: Debounced;
  onActivity: (() => void) | null = null;
  onFinished: ((session: SessionInfo, result: RunResult) => void) | null = null;
  /** Temporary folders of incognito sessions (main/incognito.ts). */
  readonly incognitoArea: IncognitoArea;
  /** The area was made here (not shared with the Studio by main/index.ts): `dispose` removes it. */
  private readonly ownsArea: boolean;
  /** Edit, regenerate, versions and delete of local sessions (main/branches.ts). */
  private readonly versionStore: SessionVersionStore;
  /** Sessions whose files are being rewritten by one of those: no message may start meanwhile. */
  private readonly rewriting = new Set<string>();

  constructor(
    private readonly ctx: AppContext,
    private readonly servers: Servers,
    private readonly envs: EnvManager,
    private readonly runtime: Runtime,
    private readonly approvals: ApprovalsHub,
    private readonly rules: RulesService,
    private readonly mcp: McpService,
    private readonly computer: ComputerProvider,
    incognitoArea?: IncognitoArea,
  ) {
    this.store = new SessionStore(ctx.paths.sessions);
    this.versionStore = new SessionVersionStore(this.store, ctx.paths.events);
    this.incognitoArea = incognitoArea ?? new IncognitoArea();
    this.ownsArea = !incognitoArea;
    this.indexFile = nodePath.join(ctx.paths.data, 'session-index.json');
    // Incognito sessions are never written: the index lists the ordinary ones only.
    this.saver = new Debounced(() => writeJson(this.indexFile, { v: 1, sessions: [...this.entries.values()].filter((e) => !e.meta.incognito).map((e) => e.meta) }), 200);
  }

  /* ------------------------------------------------------------- loading */

  async load(): Promise<void> {
    const index = await readJson<{ sessions?: StoredSession[] }>(this.indexFile);
    for (const meta of index?.sessions ?? []) {
      if (!meta || typeof meta.id !== 'string' || !meta.env || meta.incognito) continue;
      const prefs = storedPrefs(meta);
      this.entries.set(meta.id, this.makeEntry({ ...meta, usage: meta.usage ?? emptyUsage(), origin: meta.origin ?? 'local', remote: meta.remote ?? null, instructions: prefs.instructions, sampling: prefs.sampling }, true));
    }
  }

  private makeEntry(meta: StoredSession, hasHarnessFile: boolean): Entry {
    return {
      meta,
      agent: null,
      building: null,
      lease: null,
      controller: null,
      running: false,
      status: 'idle',
      log: meta.incognito ? new MemoryLog() : new JsonlWriter(nodePath.join(this.ctx.paths.events, `${meta.id}.jsonl`)),
      pending: new Map(),
      question: null,
      usageBase: meta.usage,
      streamStart: null,
      remote: null,
      hasHarnessFile,
      orchestrator: null,
      team: null,
      workerRequests: new Map(),
    };
  }

  private entry(id: string): Entry {
    const e = this.entries.get(id);
    if (!e) throw new AppError('not_found', 'That session no longer exists.');
    return e;
  }

  /** The server of a session as its calls should reach it: with the incognito header for an incognito session. */
  private authOf(e: Entry, serverId: string | null): ServerAuth {
    const auth = this.servers.auth(serverId);
    return e.meta.incognito ? incognitoAuth(auth, e.meta.incognito) : auth;
  }

  /** The server a session talks to, with the incognito header when it is incognito (dictation and read-aloud: main/voice-io.ts). */
  serverAuthFor(id: string): ServerAuth {
    const e = this.entry(id);
    return this.authOf(e, e.meta.remote?.serverId ?? e.meta.serverId);
  }

  private refuseIncognito(e: Entry, what: string): void {
    if (e.meta.incognito) throw new AppError('incognito_unavailable', `${what} is turned off in an incognito session: nothing from it may be kept.`);
  }

  info(e: Entry): SessionInfo {
    const m = e.meta;
    return {
      id: m.id,
      title: m.title,
      env: m.env,
      envLabel: this.envs.label(m.env),
      serverId: m.serverId,
      model: m.model,
      permissionMode: m.permissionMode,
      pinned: m.pinned,
      archived: m.archived,
      computerUse: m.computerUse,
      createdAt: m.createdAt,
      updatedAt: m.updatedAt,
      status: e.status,
      running: e.running,
      messageCount: m.messageCount,
      usage: m.usage,
      parentId: m.parentId,
      origin: m.origin,
      remote: m.remote,
      pending: e.pending.size + (e.question ? 1 : 0),
      kind: m.kind ?? 'agent',
      swarm: m.swarm ?? 'inherit',
      orchestratorModel: m.orchestratorModel ?? null,
      workerModel: m.workerModel ?? null,
      ...(m.instructions ? { instructions: m.instructions } : {}),
      ...(m.sampling && overrideCount(m.sampling) ? { sampling: m.sampling } : {}),
      ...(m.incognito ? { incognito: true, scratchDir: m.scratch && m.env.kind === 'local' && this.incognitoArea.contains(m.env.cwd) ? m.env.cwd : null } : {}),
    };
  }

  /** Incognito sessions open now; with `withContent`, only those that hold a message or are working. */
  incognitoCount(withContent = false): number {
    let n = 0;
    for (const e of this.entries.values()) if (e.meta.incognito && (!withContent || e.meta.messageCount > 0 || e.running)) n++;
    return n;
  }

  list(): SessionInfo[] {
    return [...this.entries.values()].map((e) => this.info(e)).sort((a, b) => b.updatedAt - a.updatedAt);
  }

  runningCount(): number {
    let n = 0;
    for (const e of this.entries.values()) if (e.running) n++;
    return n;
  }

  private touch(e: Entry, bump = false): void {
    if (bump) e.meta.updatedAt = Date.now();
    this.saver.schedule();
    this.ctx.emit({ type: 'session.updated', session: this.info(e) });
  }

  /* ------------------------------------------------------------ creating */

  private requireBypassConfirm(mode: PermissionMode, confirmed: boolean | undefined): void {
    if (mode === 'bypass' && !confirmed) throw new AppError('confirm_required', "Don't ask mode needs an explicit confirmation.");
  }

  /**
   * A new session. `incognito`: kept in memory only (see the top of this file); with `scratch` it works in a fresh
   * temporary folder, deleted when it closes, instead of `env`.
   */
  async create(input: { env?: EnvSpec | undefined; serverId?: string; model?: string; permissionMode?: PermissionMode; title?: string; confirmBypass?: boolean; kind?: 'agent' | 'orchestrator'; orchestratorModel?: string | null; workerModel?: string | null; scheduled?: ScheduledAgentOptions; incognito?: boolean; scratch?: boolean }): Promise<SessionInfo> {
    const s = this.ctx.settings.value;
    const mode = input.permissionMode ?? s.defaults.permissionMode;
    // A default of bypass was confirmed when it was chosen; an explicit request needs its own confirmation.
    if (input.permissionMode) this.requireBypassConfirm(mode, input.confirmBypass);
    if (input.incognito) {
      // An orchestrator keeps its board on disk and a schedule keeps its runs: neither fits a session that leaves nothing.
      if (input.kind === 'orchestrator') throw new AppError('incognito_unavailable', 'An orchestrator session cannot be incognito.');
      if (input.scheduled) throw new AppError('incognito_unavailable', 'A scheduled run cannot be incognito.');
    }
    const id = randomUUID();
    let env = input.env;
    let scratch: string | undefined;
    if (input.incognito && input.scratch) {
      scratch = `s-${id}`;
      env = { kind: 'local', cwd: await this.incognitoArea.folder(scratch) };
    }
    if (!env) throw new AppError('invalid_request', 'Choose where the session works.');
    const now = Date.now();
    const meta: StoredSession = {
      id,
      title: input.title?.trim() || (input.incognito ? 'Incognito session' : 'New session'),
      titleSet: !!input.title?.trim(),
      env,
      serverId: input.serverId ?? s.activeServerId,
      model: input.model ?? s.defaults.model,
      permissionMode: mode,
      pinned: false,
      archived: false,
      computerUse: false,
      createdAt: now,
      updatedAt: now,
      messageCount: 0,
      usage: emptyUsage(),
      parentId: null,
      origin: 'local',
      remote: null,
      kind: input.kind ?? 'agent',
      ...(input.kind === 'orchestrator'
        ? { title: input.title?.trim() || 'New orchestrator session', orchestratorModel: input.orchestratorModel ?? s.swarm.orchestratorModel, workerModel: input.workerModel ?? s.swarm.workerModel }
        : {}),
      ...(input.scheduled ? { scheduled: input.scheduled, swarm: 'off' as const } : {}),
      // Swarm workers keep state of their own: an incognito session always runs as one agent.
      ...(input.incognito ? { incognito: newIncognitoSessionId(), swarm: 'off' as const, ...(scratch ? { scratch } : {}) } : {}),
    };
    const e = this.makeEntry(meta, false);
    this.entries.set(meta.id, e);
    // An incognito session leaves no trace in the recent folders either.
    if (env.kind === 'local' && !meta.incognito && !this.incognitoArea.contains(env.cwd)) this.envs.addRecentFolder(env.cwd);
    this.touch(e);
    return this.info(e);
  }

  /** Register a session that the server hosts; this app only follows its events and sends messages to it. */
  async createRemote(input: { serverId: string; projectId: string; projectName: string; sessionId: string; title: string; model: string; permissionMode: PermissionMode; incognito?: string }): Promise<SessionInfo> {
    const now = Date.now();
    const meta: StoredSession = {
      id: randomUUID(),
      title: input.title || 'Server session',
      titleSet: false,
      env: { kind: 'project', serverId: input.serverId, projectId: input.projectId, projectName: input.projectName },
      serverId: input.serverId,
      model: input.model,
      permissionMode: input.permissionMode,
      pinned: false,
      archived: false,
      computerUse: false,
      createdAt: now,
      updatedAt: now,
      messageCount: 0,
      usage: emptyUsage(),
      parentId: null,
      origin: 'server',
      remote: { serverId: input.serverId, projectId: input.projectId, sessionId: input.sessionId },
      ...(input.incognito ? { incognito: input.incognito, title: 'Incognito server session' } : {}),
    };
    const e = this.makeEntry(meta, false);
    this.entries.set(meta.id, e);
    this.attachRemote(e);
    this.touch(e);
    return this.info(e);
  }

  private attachRemote(e: Entry): void {
    if (e.remote || !e.meta.remote) return;
    const remote = e.meta.remote;
    const auth = this.authOf(e, remote.serverId);
    const setRunning = (busy: boolean) => {
      if (busy === e.running) return;
      e.running = busy;
      if (!busy) {
        e.pending.clear();
        e.question = null;
        this.approvals.dropPrefix(`s:${e.meta.id}:`);
      }
      this.touch(e, true);
      this.onActivity?.();
    };
    e.remote = serverSessions.attach(auth, remote.sessionId, remote.lastSeq ?? 0, {
      onEvent: (event) => this.onEvent(e, event),
      onSession: (row) => {
        if (row.title && row.title !== 'New session' && !e.meta.titleSet && row.title !== e.meta.title) e.meta.title = row.title;
        if (!REMOTE_BUSY_STATES.has(row.state)) e.status = row.state === 'failed' ? 'error' : row.state === 'interrupted' ? 'aborted' : row.state === 'finished' ? 'done' : 'idle';
        setRunning(REMOTE_BUSY_STATES.has(row.state));
        this.touch(e);
      },
      onRunDone: () => setRunning(false),
      onSeq: (seq) => {
        remote.lastSeq = seq;
        this.saver.schedule();
      },
      onState: (state, detail) => {
        if (state === 'closed') {
          e.remote = null;
          setRunning(false);
        } else if (state === 'retrying') this.ctx.log('warn', `server session ${e.meta.id}: ${detail ?? 'reconnecting'}`);
      },
    });
  }

  /* -------------------------------------------------------------- agents */

  private async ensureAgent(e: Entry): Promise<Agent> {
    if (e.agent) return e.agent;
    if (e.building) return e.building;
    e.building = (async () => {
      const m = e.meta;
      const lease = await this.envs.acquire(m.env);
      try {
        let handle;
        let initialMessages: TranscriptMessage[] | undefined;
        let initialTodos: TodoItem[] | undefined;
        if (m.incognito) {
          // Incognito: a session handle that writes nothing; the transcript lives in the agent's memory only.
          handle = SessionStore.ephemeral({ id: m.id, cwd: lease.env.cwd, envId: lease.env.id, model: m.model, title: m.title });
          initialMessages = e.carry?.messages;
          initialTodos = e.carry?.todos;
        } else if (await this.store.exists(m.id)) {
          const resumed = await this.store.resume(m.id);
          handle = resumed.handle;
          initialMessages = resumed.session.messages;
          initialTodos = resumed.session.todos;
        } else {
          handle = await this.store.create({ id: m.id, cwd: lease.env.cwd, envId: lease.env.id, model: m.model, title: m.title });
        }
        e.hasHarnessFile = !m.incognito;
        // A frontier CLI on this PC as the model (main/frontier-local.ts): the CLI is the agent loop.
        if (parsePcModel(m.model)) {
          if (m.kind === 'orchestrator') throw new AppError('invalid_request', 'A CLI on this PC cannot coordinate an orchestrator session; pick it for an ordinary session.');
          if (lease.env.kind !== 'local') throw new AppError('invalid_request', 'A CLI on this PC works in a folder on this PC: pick a local folder for the session.');
          let pc;
          try {
            pc = await createPcAgent({
              model: m.model,
              cwd: lease.env.cwd,
              permissionMode: m.permissionMode,
              session: handle,
              ...(initialMessages ? { initialMessages } : {}),
              ...(initialTodos ? { initialTodos } : {}),
              onEvent: (event) => this.onEvent(e, event),
              server: m.serverId || this.ctx.settings.value.activeServerId ? this.servers.auth(m.serverId) : null,
              unattended: !!m.scheduled,
            });
          } catch (err) {
            throw new AppError('invalid_request', err instanceof Error ? err.message : String(err));
          }
          e.controller = null;
          e.lease = lease;
          // It has the parts of Agent's interface sessions use (run, steer, abort, permissions, transcript, usage).
          e.agent = pc as unknown as Agent;
          e.carry = null;
          e.usageBase = m.usage;
          return e.agent;
        }
        e.controller = m.computerUse ? this.computer.create(m.id) : null;
        const config = scheduledAgentConfig(await this.runtime.config({ serverId: m.serverId, model: m.model, env: lease.env, spec: m.env, mode: m.permissionMode, modeNow: () => e.meta.permissionMode, computer: e.controller, incognito: m.incognito ?? null, sessionId: m.id, instructions: m.instructions ?? null, sampling: m.sampling ?? null }), m.scheduled);
        if (m.kind === 'orchestrator') {
          const orchestrator = await this.buildOrchestrator(e, config, handle, initialMessages, initialTodos);
          e.lease = lease;
          e.orchestrator = orchestrator;
          e.agent = orchestrator.agent;
          e.usageBase = m.usage;
          return orchestrator.agent;
        }
        const agent = new Agent({
          ...config,
          id: `agent-${m.id}`,
          session: handle,
          initialMessages,
          initialTodos,
          // The title model call is made by the harness after the first completed run.
          autoTitle: !m.titleSet && !m.incognito,
          onEvent: (event) => this.onEvent(e, event),
        });
        e.lease = lease;
        e.agent = agent;
        e.carry = null;
        e.usageBase = m.usage;
        return agent;
      } catch (err) {
        await lease.release();
        throw err;
      }
    })();
    try {
      return await e.building;
    } finally {
      e.building = null;
    }
  }

  /** The coordinator (orchestrator model) and its workers (worker model) of an orchestrator session. */
  private async buildOrchestrator(e: Entry, config: Awaited<ReturnType<Runtime['config']>>, handle: Awaited<ReturnType<SessionStore['create']>>, initialMessages: TranscriptMessage[] | undefined, initialTodos: TodoItem[] | undefined): Promise<OrchestratorSession> {
    const m = e.meta;
    const s = this.ctx.settings.value;
    const coordinatorModel = m.orchestratorModel ?? m.model;
    const workerModel = m.workerModel ?? m.model;
    const capacity = await serverCapacity(this.servers.auth(m.serverId)).catch(() => null);
    const workerConfig = workerConfigOf(config, this.runtime.llm(m.serverId, workerModel, null, m.sampling), this.runtime.contextWindow(workerModel));
    return OrchestratorSession.create({
      orchestratorConfig: { ...config, llm: this.runtime.llm(m.serverId, coordinatorModel, null, m.sampling), contextWindow: this.runtime.contextWindow(coordinatorModel), session: handle, initialMessages, initialTodos, autoTitle: !m.titleSet },
      workerConfig,
      orchestratorModel: coordinatorModel,
      workerModel,
      maxParallel: ownerParallel(s, capacity, workerModel),
      maxWorkers: s.swarm.budget.maxAgents,
      isolation: s.swarm.isolation,
      capacity: async () => capacity,
      store: this.store,
      sessionId: m.id,
      onEvent: (event) => this.onEvent(e, event),
    });
  }

  /** Swarm mode for one message: plan, run workers in parallel, integrate; the answer joins the session's transcript. */
  private async runSwarm(e: Entry, agent: Agent, input: UserInput, mode: 'auto' | 'always'): Promise<RunResult> {
    const m = e.meta;
    const s = this.ctx.settings.value;
    const workerModel = m.workerModel ?? m.model;
    const lease = e.lease;
    if (!lease) throw new AppError('internal', 'The session has no environment.');
    const config = await this.runtime.config({ serverId: m.serverId, model: workerModel, env: lease.env, spec: m.env, mode: m.permissionMode, computer: null, unattended: true, instructions: m.instructions ?? null, sampling: m.sampling ?? null });
    const capacity = await serverCapacity(this.servers.auth(m.serverId)).catch(() => null);
    const swarm = new Swarm({
      agentConfig: workerConfigOf(config, config.llm, this.runtime.contextWindow(workerModel)),
      plannerLlm: agent.llm,
      model: workerModel,
      mode,
      maxParallel: ownerParallel(s, capacity, workerModel),
      isolation: s.swarm.isolation,
      budget: { maxAgents: s.swarm.budget.maxAgents, maxTokens: s.swarm.budget.maxTokens, maxWallMs: s.swarm.budget.maxMinutes * 60_000 },
      capacity: async () => capacity,
      agentId: agent.id,
      sessionId: m.id,
      runSingle: (_task, signal) => agent.run(input, { signal }),
      onEvent: (event) => this.onEvent(e, event),
    });
    e.team = {
      kind: 'swarm',
      messageWorker: (workerId, text) => (swarm.messageWorker(workerId, text), { delivered: 'sent' }),
      resolvePermission: (workerId, requestId, response) => swarm.resolvePermission(workerId, requestId, response),
      resolveQuestion: (workerId, requestId, response) => swarm.resolveQuestion(workerId, requestId, response),
      stop: (reason) => swarm.cancel(reason),
    };
    try {
      const result = await swarm.run(input.text);
      if (result.status === 'single') return { status: 'completed', finalText: result.finalText, turns: 1, usage: agent.getTotalUsage() };
      if (result.finalText && !agent.isRunning()) agent.recordExchange(input.text, result.finalText);
      const status = result.status === 'completed' ? 'completed' : result.status === 'cancelled' ? 'aborted' : 'error';
      return { status, finalText: result.finalText, turns: 1, usage: result.usage, ...(status === 'error' ? { error: { code: 'swarm', message: result.detail ?? result.status } } : {}) };
    } finally {
      e.team = null;
    }
  }

  /** The user writes to one worker of an orchestrator or swarm session. */
  messageWorker(id: string, workerId: string, text: string): { delivered: string } {
    const e = this.entry(id);
    if (e.orchestrator) return e.orchestrator.messageWorker(workerId, text);
    if (e.team) return e.team.messageWorker(workerId, text);
    throw new AppError('not_running', 'This session has no workers right now.');
  }

  /** Stop the coordinator and every worker (or a running swarm). */
  stopTeam(id: string): boolean {
    const e = this.entry(id);
    if (e.orchestrator) {
      e.orchestrator.stopAll('Stopped by the user');
      return true;
    }
    if (e.team) {
      e.team.stop('Stopped by the user');
      return true;
    }
    return false;
  }

  async setSwarm(id: string, patch: { swarm?: 'inherit' | 'off' | 'auto' | 'always'; orchestratorModel?: string | null; workerModel?: string | null }): Promise<SessionInfo> {
    const e = this.entry(id);
    if (e.meta.origin === 'server') throw new AppError('unsupported', 'Swarm mode of a session hosted by the server is set when it starts.');
    if (patch.swarm !== undefined && patch.swarm !== 'off') this.refuseIncognito(e, 'Swarm mode');
    if (patch.swarm !== undefined) e.meta.swarm = patch.swarm;
    const models = patch.orchestratorModel !== undefined || patch.workerModel !== undefined;
    if (models) {
      if (e.running) throw new AppError('busy', 'Wait for the session to finish before changing its models.');
      if (patch.orchestratorModel !== undefined) e.meta.orchestratorModel = patch.orchestratorModel;
      if (patch.workerModel !== undefined) e.meta.workerModel = patch.workerModel;
      if (e.meta.kind === 'orchestrator') await this.resetAgent(e);
    }
    this.touch(e);
    return this.info(e);
  }

  /**
   * Custom instructions and sampling of one session. `null` clears the session's own value (the global, workspace and
   * model values apply again); a missing field is left as it is. Applies from the next message.
   */
  async setAgentPrefs(id: string, patch: { instructions?: string | null; sampling?: SamplingOverride | null }): Promise<SessionInfo> {
    const e = this.entry(id);
    if (e.meta.origin === 'server') throw new AppError('unsupported', 'Instructions and sampling of a session hosted by the server are set on the server.');
    if (e.running) throw new AppError('busy', 'Wait for the session to finish, or interrupt it, before changing its instructions or sampling.');
    if (patch.instructions !== undefined) {
      const text = patch.instructions?.trim() ? patch.instructions.slice(0, MAX_INSTRUCTIONS) : null;
      if (text) e.meta.instructions = text;
      else delete e.meta.instructions;
    }
    if (patch.sampling !== undefined) {
      const layer = cleanSamplingOverride(patch.sampling);
      if (overrideCount(layer)) e.meta.sampling = layer;
      else delete e.meta.sampling;
    }
    await this.resetAgent(e);
    this.touch(e);
    return this.info(e);
  }

  /** Drop the live agent of an idle session so the next message rebuilds it with current settings. */
  private async resetAgent(e: Entry): Promise<void> {
    if (e.running) throw new AppError('busy', 'Wait for the agent to finish, or interrupt it first.');
    const agent = e.agent;
    e.agent = null;
    // An incognito session keeps its conversation in the agent only: hand it to the next one.
    if (e.meta.incognito && agent) e.carry = { messages: agent.getMessages(), todos: agent.getTodos() };
    const orchestrator = e.orchestrator;
    e.orchestrator = null;
    if (orchestrator) await orchestrator.dispose().catch(() => {});
    else if (agent) await agent.dispose().catch(() => {});
    e.controller?.dispose?.();
    e.controller = null;
    const lease = e.lease;
    e.lease = null;
    await lease?.release();
  }

  /** Settings that shape an agent changed: idle sessions pick them up on their next message. */
  async invalidateIdle(): Promise<void> {
    for (const e of this.entries.values()) if (!e.running && e.agent) await this.resetAgent(e).catch(() => {});
  }

  /* -------------------------------------------------------------- events */

  private onEvent(e: Entry, event: HarnessEvent): void {
    const id = e.meta.id;
    const isRoot = event.agentId === event.rootAgentId;
    if (!isEphemeral(event)) e.log.append(event);
    if (event.type === 'worker_event') this.onWorkerEvent(e, event.workerId, event.event);

    switch (event.type) {
      case 'status_changed':
        if (isRoot) {
          e.status = event.status;
          if (event.status === 'thinking') e.streamStart = null;
          this.touch(e);
        }
        break;
      case 'text_delta':
      case 'thinking_delta':
        if (isRoot && e.streamStart === null) e.streamStart = event.ts;
        break;
      case 'usage':
        if (isRoot) {
          e.meta.usage = addUsage(e.usageBase, event.totalWithSubagents);
          if (e.streamStart !== null && event.last.completionTokens > 0) {
            const seconds = Math.max(0.05, (event.ts - e.streamStart) / 1000);
            this.ctx.emit({ type: 'session.speed', sessionId: id, tokensPerSec: event.last.completionTokens / seconds });
          }
          e.streamStart = null;
          this.touch(e);
        }
        break;
      case 'message_done':
      case 'user_message':
        if (isRoot) {
          e.meta.messageCount++;
          if (event.type === 'user_message' && !e.meta.titleSet && e.meta.title === 'New session') e.meta.title = shortTitle(event.text);
          this.touch(e, true);
        }
        break;
      case 'session_title':
        if (!e.meta.titleSet) {
          e.meta.title = event.title;
          this.touch(e);
        }
        break;
      case 'permission_mode_changed':
        // The agent leaves plan mode by itself once a plan is approved (exit_plan): keep the session's mode in step.
        if (isRoot && event.mode !== e.meta.permissionMode) {
          e.meta.permissionMode = event.mode;
          this.touch(e);
        }
        break;
      case 'permission_requested': {
        const request: PermissionRequest = { requestId: event.requestId, toolCallId: event.toolCallId, tool: event.tool, risk: event.risk, summary: event.summary, reason: event.reason, dangerous: event.dangerous, suggestedRule: event.suggestedRule, args: event.args };
        e.pending.set(event.requestId, request);
        this.approvals.add(
          { key: `s:${id}:${event.requestId}`, source: 'session', sessionId: id, fleetId: null, taskId: null, label: e.meta.title, envLabel: this.envs.label(e.meta.env), request, createdAt: event.ts, ...(e.meta.incognito ? { incognito: true } : {}) },
          { workspace: workspaceKey(e.meta.env), mode: e.meta.permissionMode },
          (answer) => this.resolvePermission(id, event.requestId, answer),
        );
        this.touch(e);
        break;
      }
      case 'permission_resolved':
        e.pending.delete(event.requestId);
        this.approvals.settled(`s:${id}:${event.requestId}`, event);
        this.touch(e);
        break;
      case 'permission_reviewed':
        if (event.decision === 'allow') this.approvals.logReviewed({ source: 'session', label: e.meta.title, workspace: workspaceKey(e.meta.env), tool: event.tool, summary: event.summary, reason: event.reason, mode: e.meta.permissionMode, incognito: !!e.meta.incognito });
        break;
      case 'ask_user':
        e.question = event.requestId;
        this.touch(e);
        break;
      case 'ask_user_resolved':
        e.question = null;
        this.touch(e);
        break;
      case 'tool_call_finished':
        if (event.name.startsWith('mcp__') && !e.meta.incognito) this.mcp.noteCall(event.name, event.ok, event.durationMs);
        break;
      default:
        break;
    }
    this.ctx.emit({ type: 'session.event', sessionId: id, event });
  }

  /** A worker's approval request joins the inbox like the session's own; its answer goes back to that worker. */
  private onWorkerEvent(e: Entry, workerId: string, event: HarnessEvent): void {
    const id = e.meta.id;
    if (event.type === 'permission_requested') {
      const request: PermissionRequest = { requestId: event.requestId, toolCallId: event.toolCallId, tool: event.tool, risk: event.risk, summary: event.summary, reason: event.reason, dangerous: event.dangerous, suggestedRule: event.suggestedRule, args: event.args };
      e.pending.set(event.requestId, request);
      e.workerRequests.set(event.requestId, workerId);
      this.approvals.add(
        { key: `s:${id}:${event.requestId}`, source: 'session', sessionId: id, fleetId: null, taskId: workerId, label: `${e.meta.title} · ${workerId}`, envLabel: this.envs.label(e.meta.env), request, createdAt: event.ts, ...(e.meta.incognito ? { incognito: true } : {}) },
        { workspace: workspaceKey(e.meta.env), mode: e.meta.permissionMode },
        (answer) => this.resolvePermission(id, event.requestId, answer),
      );
      this.touch(e);
    } else if (event.type === 'permission_reviewed') {
      if (event.decision === 'allow') this.approvals.logReviewed({ source: 'session', label: `${e.meta.title} · ${workerId}`, workspace: workspaceKey(e.meta.env), tool: event.tool, summary: event.summary, reason: event.reason, mode: e.meta.permissionMode, incognito: !!e.meta.incognito });
    } else if (event.type === 'permission_resolved') {
      e.pending.delete(event.requestId);
      e.workerRequests.delete(event.requestId);
      this.approvals.settled(`s:${id}:${event.requestId}`, event);
      this.touch(e);
    }
  }

  /* ------------------------------------------------------------- running */

  private async buildInput(e: Entry, text: string, attachments: Attachment[]): Promise<UserInput> {
    const images: ImageData[] = [];
    const extra: string[] = [];
    const local = e.meta.env.kind === 'local';
    for (const a of attachments) {
      if (a.kind === 'image') images.push({ mimeType: a.mimeType, data: a.dataBase64 });
      else if (a.kind === 'text') extra.push(`Attached text "${a.name}":\n\`\`\`\n${a.text}\n\`\`\``);
      else {
        const mime = IMAGE_EXT[nodePath.extname(a.path).toLowerCase()];
        const st = await fs.stat(a.path).catch(() => null);
        if (!st?.isFile()) {
          extra.push(`(The attached file ${a.name} could not be read.)`);
          continue;
        }
        if (mime && st.size <= 12 * 1024 * 1024) images.push({ mimeType: mime, data: (await fs.readFile(a.path)).toString('base64') });
        else if (local) extra.push(`Attached file: ${a.path}`);
        else if (st.size <= 256 * 1024) {
          const buf = await fs.readFile(a.path);
          if (buf.includes(0)) extra.push(`(The attached file ${a.name} is binary and this session runs on another machine, so it was not sent.)`);
          else extra.push(`Attached file "${a.name}" (from the user's computer):\n\`\`\`\n${buf.toString('utf8')}\n\`\`\``);
        } else extra.push(`(The attached file ${a.name} is too large to send to a remote session: ${Math.round(st.size / 1024)} KB.)`);
      }
    }
    const full = [text.trim(), ...extra].filter(Boolean).join('\n\n');
    if (images.length && !this.runtime.supportsImages(e.meta.model)) {
      throw new AppError('no_vision', `The model ${e.meta.model} does not accept images. Remove the image, or pick a model with vision.`);
    }
    return { text: full || (images.length ? 'See the attached image.' : ''), ...(images.length ? { images } : {}) };
  }

  async send(id: string, text: string, attachments: Attachment[] = []): Promise<{ steered: boolean }> {
    const e = this.entry(id);
    if (e.meta.archived) e.meta.archived = false;
    if (e.meta.origin === 'server') {
      if (!e.meta.remote) throw new AppError('not_found', 'This server session has no address.');
      this.attachRemote(e);
      // Images go along (the server takes up to 8); text files are inlined like for any remote environment.
      const input = attachments.length ? await this.buildInput(e, text, attachments) : { text };
      // Only what the server accepts: at most 8, each under its cap, together under its body limit.
      const fit = fitImages((input.images ?? []).flatMap((i) => ('data' in i ? [{ mime_type: i.mimeType, data: i.data }] : [])));
      if (fit.dropped && !fit.images.length) throw new AppError('invalid_request', 'Those images are too large for the server (at most 8, about 10 MB each and 45 MB together).');
      if (!input.text && !fit.images.length) throw new AppError('invalid_request', 'Write a message first.');
      // The server needs some text with the images.
      const body = input.text || 'See the attached images.';
      const note = fit.dropped ? `\n\n(${fit.dropped} attached image${fit.dropped === 1 ? ' was' : 's were'} left out: too large for the server.)` : '';
      return serverSessions.send(this.authOf(e, e.meta.remote.serverId), e.meta.remote.sessionId, body + note, fit.images);
    }
    if (this.rewriting.has(id)) throw new AppError('busy', 'The conversation is being changed. Try again in a moment.');
    const input = await this.buildInput(e, text, attachments);
    if (!input.text && !input.images?.length) throw new AppError('invalid_request', 'Write a message first.');
    // An edit may have begun while the attachments were read: do not start a run on files being rewritten.
    if (this.rewriting.has(id)) throw new AppError('busy', 'The conversation is being changed. Try again in a moment.');
    return this.startRun(e, input);
  }

  /** Start a run on `input` (or steer the running one with it). */
  private async startRun(e: Entry, input: UserInput): Promise<{ steered: boolean }> {
    const id = e.meta.id;
    if (e.running && e.agent) {
      e.agent.steer(input);
      return { steered: true };
    }
    e.running = true;
    e.status = 'thinking';
    this.touch(e, true);
    this.onActivity?.();
    let agent: Agent;
    try {
      agent = await this.ensureAgent(e);
    } catch (err) {
      e.running = false;
      e.status = 'error';
      this.touch(e);
      this.onActivity?.();
      throw err;
    }
    if (e.controller) this.computer.setActive(id, true);
    const swarmMode = e.meta.kind === 'orchestrator' || parsePcModel(e.meta.model) ? 'off' : effectiveSwarmMode(e.meta, this.ctx.settings.value);
    const orchestrator = e.orchestrator;
    if (orchestrator) {
      e.team = {
        kind: 'orchestrator',
        messageWorker: (workerId, text) => orchestrator.messageWorker(workerId, text),
        resolvePermission: (workerId, requestId, response) => orchestrator.resolvePermission(workerId, requestId, response),
        resolveQuestion: (workerId, requestId, response) => orchestrator.resolveQuestion(workerId, requestId, response),
        stop: (reason) => orchestrator.stopAll(reason),
      };
    }
    const run: Promise<RunResult> = orchestrator ? orchestrator.run(input) : swarmMode !== 'off' ? this.runSwarm(e, agent, input, swarmMode) : agent.run(input);
    void run
      .then((result) => this.onRunDone(e, result))
      .catch((err) => {
        this.ctx.log('error', `session ${id}: run threw`, err);
        this.onRunDone(e, { status: 'error', finalText: '', turns: 0, usage: emptyUsage(), error: { message: (err as Error).message, code: 'internal' } });
      });
    return { steered: false };
  }

  private onRunDone(e: Entry, result: RunResult): void {
    e.running = false;
    e.status = result.status === 'completed' || result.status === 'max_turns' ? 'done' : result.status === 'aborted' ? 'aborted' : 'error';
    e.pending.clear();
    e.question = null;
    this.approvals.dropPrefix(`s:${e.meta.id}:`);
    this.computer.setActive(e.meta.id, false);
    this.touch(e, true);
    this.onActivity?.();
    this.onFinished?.(this.info(e), result);
    this.runWaiters.get(e.meta.id)?.(result);
    void e.agent?.idle().then(() => this.saver.schedule());
  }

  /** Callers of `runScheduled` waiting for a session's run to end. */
  private readonly runWaiters = new Map<string, (result: RunResult) => void>();

  /** Is this a local session (not one the server hosts) that still exists? */
  hasLocal(id: string): boolean {
    return this.entries.get(id)?.meta.origin === 'local';
  }

  /**
   * A scheduled run: send the prompt like a person would (the transcript, approvals and notifications all work as
   * usual) and wait for the run to end. The signal interrupts it; `tokenBudget` stops it once the session has used
   * that many more tokens.
   */
  async runScheduled(id: string, text: string, options: { signal: AbortSignal; tokenBudget?: number }): Promise<{ result: RunResult; usage: Usage; overBudget: boolean }> {
    const e = this.entry(id);
    this.refuseIncognito(e, 'Scheduling');
    if (options.signal.aborted) throw new AppError('aborted', 'The run was stopped before it started.');
    if (e.running) throw new AppError('busy', 'The session is still busy with an earlier message.');
    const start = { ...e.meta.usage };
    const startTokens = start.totalTokens;
    let overBudget = false;
    const done = new Promise<RunResult>((resolve) => this.runWaiters.set(id, resolve));
    const stop = (reason: string) => {
      if (!e.running) return;
      e.agent?.abort(reason);
      if (e.orchestrator) e.orchestrator.stopAll(reason);
    };
    const onAbort = () => stop('Stopped by the schedule (timeout, cancel or the app closing)');
    options.signal.addEventListener('abort', onAbort, { once: true });
    const budget = options.tokenBudget;
    const watch = budget
      ? setInterval(() => {
          if (e.meta.usage.totalTokens - startTokens > budget) {
            overBudget = true;
            stop(`Token budget of ${budget} reached`);
          }
        }, 1000)
      : null;
    try {
      await this.send(id, text);
      if (options.signal.aborted) onAbort();
      const result = await done;
      const u = e.meta.usage;
      const usage: Usage = { promptTokens: u.promptTokens - start.promptTokens, completionTokens: u.completionTokens - start.completionTokens, cachedTokens: u.cachedTokens - start.cachedTokens, totalTokens: u.totalTokens - start.totalTokens, requests: u.requests - start.requests };
      return { result, usage, overBudget };
    } finally {
      this.runWaiters.delete(id);
      options.signal.removeEventListener('abort', onAbort);
      if (watch) clearInterval(watch);
    }
  }

  async interrupt(id: string): Promise<boolean> {
    const e = this.entry(id);
    if (e.meta.origin === 'server' && e.meta.remote) {
      await serverSessions.interrupt(this.authOf(e, e.meta.remote.serverId), e.meta.remote.sessionId);
      return true;
    }
    if (!e.running || !e.agent) return false;
    e.agent.abort('Interrupted by the user');
    return true;
  }

  /** Stop every running session. Returns how many were stopped. */
  stopAll(reason: string): number {
    let n = 0;
    for (const e of this.entries.values()) {
      if (e.running && e.agent) {
        e.agent.abort(reason);
        n++;
      }
    }
    return n;
  }

  async resolvePermission(id: string, requestId: string, answer: PermissionAnswer): Promise<boolean> {
    const e = this.entry(id);
    const request = e.pending.get(requestId);
    // Incognito: "always" lasts as long as the session; nothing goes into the workspace rules or the permission file.
    let scope: 'session' | 'persistent' | undefined = answer.scope === 'workspace' || (e.meta.incognito && answer.scope) ? 'session' : answer.scope;
    const rule = answer.rule ?? request?.suggestedRule ?? undefined;
    if (answer.decision === 'allow_always' && answer.scope === 'workspace' && rule && !e.meta.incognito) await this.rules.addWorkspaceAllow(workspaceKey(e.meta.env), rule);
    if (answer.decision === 'allow_always' && !rule) scope = undefined;
    const response = {
      decision: answer.decision === 'allow_always' && !rule ? ('allow_once' as const) : answer.decision,
      ...(scope ? { scope } : {}),
      ...(answer.rule ? { rule: answer.rule } : {}),
      ...(answer.feedback ? { feedback: answer.feedback } : {}),
    };
    if (e.meta.origin === 'server' && e.meta.remote) {
      await serverSessions.resolvePermission(this.authOf(e, e.meta.remote.serverId), e.meta.remote.sessionId, requestId, response);
      return true;
    }
    const worker = e.workerRequests.get(requestId);
    if (worker) return e.orchestrator?.resolvePermission(worker, requestId, response) ?? e.team?.resolvePermission(worker, requestId, response) ?? false;
    return e.agent?.resolvePermission(requestId, response) ?? false;
  }

  answer(id: string, requestId: string, answer: string | string[], cancelled = false): boolean | Promise<boolean> {
    const e = this.entry(id);
    if (e.meta.origin === 'server' && e.meta.remote) {
      return serverSessions.answerQuestion(this.authOf(e, e.meta.remote.serverId), e.meta.remote.sessionId, requestId, answer, cancelled).then(() => true);
    }
    return e.agent?.resolveAskUser(requestId, { answer, cancelled }) ?? false;
  }

  /**
   * The context meter and info panel of a session. No model call, and no agent is built for it: a session without a
   * live agent reports only what is known (the renderer takes the total from the usage events).
   */
  async context(id: string): Promise<DesktopSessionContext> {
    const e = this.entry(id);
    const m = e.meta;
    const env = m.env;
    const cwd = env.kind === 'local' || env.kind === 'ssh' || env.kind === 'container' ? env.cwd : (e.agent?.env.cwd ?? null);
    const base = { session_id: m.id, model: m.model, label: this.envs.label(env) };
    if (m.remote) {
      const server = await clientFor(this.authOf(e, m.remote.serverId))
        .json<AgentSessionContext>(`/api/sessions/${encodeURIComponent(m.remote.sessionId)}/context`)
        .catch(() => null);
      return {
        session_id: m.id, origin: 'server', loaded: server?.loaded ?? false, model: m.model, used: server?.used ?? null, limit: server?.limit ?? 0,
        compact_at: server?.compact_at ?? null, measured: server?.measured ?? false, breakdown: server?.breakdown ?? [], tools: server?.tools ?? [],
        instruction_files: server?.instruction_files ?? [], memory: server?.memory ?? { tokens: 0, entries: 0 }, skills: server?.skills ?? [],
        environment: { kind: env.kind, label: base.label, cwd: server?.environment.cwd ?? null, git: server?.environment.git ?? null, server: server?.environment ?? null },
        connectors: (server?.connectors ?? []).map((c) => ({ name: c.name, transport: c.transport, state: c.state, tools: c.tools, error: c.error })),
      };
    }
    const report = e.agent ? await e.agent.contextReport().catch(() => null) : null;
    const relative = (p: string): string => (cwd && p.startsWith(cwd) ? p.slice(cwd.length).replace(/^[\\/]+/, '') || p : p);
    // Branch of a folder on this computer (read from .git, no git process); an SSH folder is not looked at.
    let git: DesktopSessionContext['environment']['git'] = null;
    if (cwd && (env.kind === 'local' || env.kind === 'container')) {
      const head = await fs.readFile(nodePath.join(cwd, '.git', 'HEAD'), 'utf8').then((t) => t.trim(), () => null);
      if (head) {
        const ref = /^ref: (refs\/heads\/(.+))$/.exec(head);
        const commit = ref ? await fs.readFile(nodePath.join(cwd, '.git', ref[1]!), 'utf8').then((t) => t.trim(), () => null) : head;
        git = { branch: ref ? ref[2]! : null, commit: commit && /^[0-9a-f]{7,64}$/.test(commit) ? commit : null, remote: null };
      }
    }
    return {
      session_id: base.session_id, origin: 'local', loaded: report !== null, model: base.model, used: report?.used ?? null,
      limit: report?.window ?? e.agent?.contextWindow ?? 0, compact_at: report?.compactAt ?? null, measured: report?.measured ?? false,
      breakdown: (report?.parts ?? []).map((p) => ({ key: p.key, tokens: p.tokens, estimated: true })),
      tools: (report?.tools ?? []).map((t) => ({ name: t.name, source: t.mcp ? 'mcp' : 'builtin', server: t.mcp ? (/^mcp__(.+?)__/.exec(t.name)?.[1] ?? null) : null, tokens: t.tokens })),
      instruction_files: (report?.instructionFiles ?? []).map((f) => ({ path: relative(f.path), tokens: f.tokens, truncated: f.truncated })),
      memory: { tokens: report?.memory.tokens ?? 0, entries: report?.memory.lines ?? 0 },
      skills: report?.skills ?? [],
      environment: { kind: env.kind, label: base.label, cwd, git, server: null },
      // This app's MCP servers: name, transport and state only (their commands, URLs and secrets stay in Settings).
      connectors: this.mcp.list().map((s) => ({ name: s.name, transport: s.transport, state: s.state, tools: s.toolCount, error: s.error })),
    };
  }

  async compact(id: string): Promise<boolean> {
    const e = this.entry(id);
    if (e.meta.origin === 'server') throw new AppError('unsupported', 'A session hosted by the server compacts itself.');
    if (e.running) throw new AppError('busy', 'Wait for the agent to finish, or interrupt it first.');
    const agent = await this.ensureAgent(e);
    return agent.compact();
  }

  /* --------------------------------------------- undo for agent file edits */

  /** The turns of a session whose file changes can be reverted (docs/AGENT-UNDO.md). */
  async checkpoints(id: string): Promise<AgentCheckpointList> {
    const e = this.entry(id);
    if (e.meta.remote) return remoteCheckpoints.list(this.authOf(e, e.meta.remote.serverId), e.meta.remote.sessionId);
    if (e.meta.incognito) return { enabled: false, turns: [] };
    if (!e.agent && !(await this.store.exists(id))) return { enabled: true, turns: [] };
    const agent = await this.ensureAgent(e);
    const store = agent.checkpoints;
    if (!store) return { enabled: false, turns: [] };
    return { enabled: true, turns: (await store.list()).map((t) => turnToWire(agent.env.path, agent.env.cwd, t)) };
  }

  /**
   * Revert the agent's file changes of one turn (`turnId`) or of the whole session (`all`). Files that changed
   * since make the revert refuse unless `skipConflicts`; the report says what happened to every file.
   */
  async revertCheckpoint(id: string, target: { turnId: string } | { all: true }, skipConflicts = false): Promise<AgentRevertReport> {
    const e = this.entry(id);
    if (e.meta.remote) {
      const body = 'turnId' in target ? { turn_id: target.turnId, skip_conflicts: skipConflicts } : { all: true as const, skip_conflicts: skipConflicts };
      return remoteCheckpoints.revert(this.authOf(e, e.meta.remote.serverId), e.meta.remote.sessionId, body);
    }
    if (e.meta.incognito) throw new AppError('incognito_unavailable', 'An incognito session keeps no copies of files, so its changes cannot be reverted.');
    if (e.running) throw new AppError('busy', 'Wait for the agent to finish, or stop it, before reverting its changes.');
    if (parsePcModel(e.meta.model)) throw new AppError('revert_failed', 'A CLI on this PC keeps its own undo: open the CLI in its folder to undo its changes.');
    const agent = await this.ensureAgent(e);
    let report;
    try {
      report = await agent.revertCheckpoint(target, { skipConflicts });
    } catch (err) {
      if (err instanceof CheckpointError) throw new AppError(err.code, err.message);
      throw new AppError('revert_failed', err instanceof Error ? err.message : String(err));
    }
    this.ctx.log('info', `session ${id}: reverted ${'turnId' in target ? `turn ${target.turnId}` : 'all turns'} (${report.restored.length} restored, ${report.deleted.length} deleted, ${report.conflicts.length} conflicts)`);
    return reportToWire(agent.env.path, agent.env.cwd, report);
  }

  /* ------------------------------------------------------------ metadata */

  async rename(id: string, title: string): Promise<SessionInfo> {
    const e = this.entry(id);
    e.meta.title = title;
    e.meta.titleSet = true;
    if (e.hasHarnessFile) await this.store.rename(id, title).catch(() => {});
    this.touch(e);
    return this.info(e);
  }

  pin(id: string, pinned: boolean): SessionInfo {
    const e = this.entry(id);
    if (pinned) this.refuseIncognito(e, 'Pinning');
    e.meta.pinned = pinned;
    this.touch(e);
    return this.info(e);
  }

  archive(id: string, archived: boolean): SessionInfo {
    const e = this.entry(id);
    if (archived) this.refuseIncognito(e, 'Archiving');
    e.meta.archived = archived;
    if (archived) e.meta.pinned = false;
    this.touch(e);
    return this.info(e);
  }

  /** Delete a session. For an incognito one this is "close": everything of it is discarded (see `discard`). */
  async delete(id: string): Promise<void> {
    const e = this.entry(id);
    if (e.running) e.agent?.abort(e.meta.incognito ? 'Incognito session closed' : 'Session deleted');
    e.remote?.close();
    this.entries.delete(id);
    this.approvals.dropPrefix(`s:${id}:`);
    this.computer.setActive(id, false);
    this.runtime.closeBrowser?.(id);
    await e.agent?.dispose().catch(() => {});
    e.controller?.dispose?.();
    await e.lease?.release().catch(() => {});
    if (e.meta.incognito) await this.discard(e);
    else {
      await e.log.flush();
      await this.store.delete(id).catch(() => {});
      await fs.rm(e.log.file, { force: true });
      await this.versionStore.remove(id).catch(() => {});
      this.saver.schedule();
    }
    this.ctx.emit({ type: 'session.removed', sessionId: id });
    this.onActivity?.();
  }

  /**
   * The rest of closing an incognito session: the server session (when the server hosts it) is removed, the server
   * deletes the session's incognito media, and its temporary folder goes.
   */
  private async discard(e: Entry): Promise<void> {
    const m = e.meta;
    if (!m.incognito) return;
    if (e.log instanceof MemoryLog) e.log.events.splice(0);
    const tasks: Promise<unknown>[] = [];
    try {
      const auth = this.authOf(e, m.remote?.serverId ?? m.serverId);
      if (m.remote) tasks.push(serverSessions.remove(auth, m.remote.sessionId).catch(() => {}));
      tasks.push(endIncognito(auth, m.incognito));
    } catch {
      /* no server set up any more: nothing to end there */
    }
    if (m.scratch) tasks.push(this.incognitoArea.remove(m.scratch));
    tasks.push(this.incognitoArea.remove(`f-${m.id}`));
    await Promise.all(tasks);
  }

  /**
   * A temporary folder for local copies of an incognito session's files (file links of a remote workspace), deleted
   * when the session closes. Null for an ordinary session.
   */
  async incognitoFilesFolder(id: string): Promise<string | null> {
    const e = this.entries.get(id);
    return e?.meta.incognito ? this.incognitoArea.folder(`f-${id}`) : null;
  }

  /** Close every incognito session (the window closes or the app quits). Returns how many there were. */
  async discardIncognito(): Promise<number> {
    const ids = [...this.entries.values()].filter((e) => e.meta.incognito).map((e) => e.meta.id);
    await Promise.all(ids.map((id) => this.delete(id).catch((err) => this.ctx.log('warn', 'incognito: could not close a session', err))));
    return ids.length;
  }

  /**
   * Copy a session into a new one: all of it, its first `upToMessage` stored messages, or (`atMessage`) everything up
   * to and including that message of the transcript ("Fork from here").
   */
  async fork(id: string, upToMessage?: number, atMessage?: string): Promise<SessionInfo> {
    const e = this.entry(id);
    if (e.meta.origin === 'server') throw new AppError('unsupported', 'A session hosted by the server cannot be forked here.');
    this.refuseIncognito(e, 'Forking');
    if (!(await this.store.exists(id))) throw new AppError('empty', 'There is nothing to fork yet.');
    await e.agent?.idle();
    if (atMessage !== undefined) upToMessage = await this.versionStore.countThrough(id, atMessage);
    const title = `${e.meta.title} (fork)`;
    const handle = await this.store.fork(id, { title, ...(upToMessage !== undefined ? { upToMessage } : {}) });
    const now = Date.now();
    const meta: StoredSession = { ...e.meta, id: handle.id, title, titleSet: true, pinned: false, archived: false, createdAt: now, updatedAt: now, parentId: id, usage: emptyUsage() };
    const fork = this.makeEntry(meta, true);
    // A full fork keeps the rich replay log; a partial one is rebuilt from the transcript when opened.
    if (upToMessage === undefined) {
      await e.log.flush();
      await fs.mkdir(this.ctx.paths.events, { recursive: true });
      await fs.copyFile(e.log.file, fork.log.file).catch(() => {});
    } else meta.messageCount = upToMessage;
    this.entries.set(meta.id, fork);
    this.touch(fork);
    return this.info(fork);
  }

  /* ------------------------------------------- edit, regenerate, versions */

  /** Why edit, regenerate, versions and delete are not available in this session; null when they are. */
  private editBlock(e: Entry): string | null {
    if (e.meta.origin === 'server') return 'A session that runs on the server cannot be edited here.';
    if (e.meta.incognito) return 'An incognito session keeps no versions: messages cannot be edited or regenerated.';
    if (e.meta.kind === 'orchestrator') return 'An orchestrator session cannot be edited: its workers have already acted on it.';
    return null;
  }

  /** Make sure the session is idle and drop its agent, then run `fn` on its files with sends held off. */
  private async rewrite<T>(id: string, fn: (s: EditableSession, e: Entry) => Promise<T>): Promise<T> {
    const e = this.entry(id);
    const blocked = this.editBlock(e);
    if (blocked) throw new AppError('unsupported', blocked);
    if (e.running || e.building) throw new AppError('busy', 'Wait for the agent to finish, or interrupt it first.');
    if (this.rewriting.has(id)) throw new AppError('busy', 'The conversation is already being changed.');
    this.rewriting.add(id);
    try {
      await e.agent?.idle();
      await this.resetAgent(e);
      const s: EditableSession = { id, logFile: e.log.file, flushLog: () => e.log.flush(), synthesize: (messages) => synthesizeEvents(messages, `agent-${id}`, id) };
      return await fn(s, e);
    } finally {
      this.rewriting.delete(id);
    }
  }

  private afterRewrite(e: Entry, messageCount: number): void {
    e.meta.messageCount = messageCount;
    e.status = 'idle';
    this.touch(e, true);
  }

  /** The version switchers and editable messages of a session. */
  async versions(id: string): Promise<SessionVersions> {
    const e = this.entry(id);
    const reason = this.editBlock(e);
    if (reason) return { enabled: false, reason, branches: {}, messageIds: [] };
    return this.versionStore.describe(id);
  }

  /** Replace a sent message with `text` and answer it again; what came after it is kept as another version. */
  async editMessage(id: string, messageId: string, text: string): Promise<SessionVersions> {
    const clean = text.trim();
    if (!clean) throw new AppError('invalid_request', 'Write a message first.');
    await this.rewrite(id, async (s, e) => {
      const r = await this.versionStore.rewindTo(s, messageId, 'edit');
      this.afterRewrite(e, r.messageCount);
      const images = r.input.images;
      await this.startOrUndo(s, e, r.key, { text: clean, ...(images.length ? { images } : {}) });
    });
    return this.versionStore.describe(id);
  }

  /**
   * Start the run that fills a new version; when it cannot start, the earlier version comes back. Runs inside
   * `rewrite`, so no other message can start between the cut and the new run.
   */
  private async startOrUndo(s: EditableSession, e: Entry, key: string, input: UserInput): Promise<void> {
    try {
      if (input.images?.length && !this.runtime.supportsImages(e.meta.model)) {
        throw new AppError('no_vision', `The model ${e.meta.model} does not accept images, and this message has one. Pick a model with vision first.`);
      }
      await this.startRun(e, input);
    } catch (err) {
      try {
        if (!e.running) await this.resetAgent(e);
        const n = await this.versionStore.undoRewind(s, key);
        if (n !== null) this.afterRewrite(e, n);
      } catch (undoErr) {
        this.ctx.log('warn', `session ${e.meta.id}: could not restore the earlier version`, undoErr);
      }
      throw err;
    }
  }

  /** Answer the question behind this message again; the earlier answer is kept as another version. */
  async regenerate(id: string, messageId: string): Promise<SessionVersions> {
    await this.rewrite(id, async (s, e) => {
      const r = await this.versionStore.rewindTo(s, messageId, 'regenerate');
      this.afterRewrite(e, r.messageCount);
      const input = r.input;
      await this.startOrUndo(s, e, r.key, { text: input.text || (input.images.length ? 'See the attached image.' : ''), ...(input.images.length ? { images: input.images } : {}) });
    });
    return this.versionStore.describe(id);
  }

  /** Show another version of the conversation after the message `key`. */
  async switchVersion(id: string, key: string, index: number): Promise<SessionVersions> {
    await this.rewrite(id, async (s, e) => this.afterRewrite(e, await this.versionStore.switchTo(s, key, index)));
    return this.versionStore.describe(id);
  }

  /** Delete one exchange: the question and everything the agent did to answer it. */
  async deleteExchange(id: string, messageId: string): Promise<SessionVersions> {
    await this.rewrite(id, async (s, e) => this.afterRewrite(e, await this.versionStore.deleteExchange(s, messageId)));
    return this.versionStore.describe(id);
  }

  async setMode(id: string, mode: PermissionMode, confirmBypass?: boolean): Promise<SessionInfo> {
    const e = this.entry(id);
    if (mode !== e.meta.permissionMode) this.requireBypassConfirm(mode, confirmBypass);
    // The server refuses (403) a mode above what the key may use; nothing changes here in that case.
    if (e.meta.origin === 'server' && e.meta.remote && mode !== e.meta.permissionMode) await serverSessions.setMode(this.authOf(e, e.meta.remote.serverId), e.meta.remote.sessionId, mode);
    const changed = mode !== e.meta.permissionMode;
    e.meta.permissionMode = mode;
    // With computer control the rule set depends on the mode (see computer/policy.ts): rebuild an idle agent.
    if (changed && e.meta.computerUse && e.agent && !e.running) await this.resetAgent(e);
    e.agent?.setPermissionMode(mode);
    this.touch(e);
    return this.info(e);
  }

  async setModel(id: string, model: string): Promise<SessionInfo> {
    const e = this.entry(id);
    if (e.meta.origin === 'server') throw new AppError('unsupported', 'The model of a session hosted by the server is fixed when it starts.');
    if (e.meta.model !== model) {
      await this.resetAgent(e);
      e.meta.model = model;
      this.touch(e);
    }
    return this.info(e);
  }

  async setEnv(id: string, env: EnvSpec): Promise<SessionInfo> {
    const e = this.entry(id);
    if (e.meta.origin === 'server') throw new AppError('unsupported', 'A session hosted by the server stays in its project.');
    if (workspaceKey(e.meta.env) !== workspaceKey(env)) {
      await this.resetAgent(e);
      e.meta.env = env;
      if (env.kind === 'local' && !e.meta.incognito && !this.incognitoArea.contains(env.cwd)) this.envs.addRecentFolder(env.cwd);
      this.touch(e);
    }
    return this.info(e);
  }

  async setComputerUse(id: string, enabled: boolean): Promise<SessionInfo> {
    const e = this.entry(id);
    if (e.meta.computerUse !== enabled) {
      await this.resetAgent(e);
      e.meta.computerUse = enabled;
      this.touch(e);
    }
    return this.info(e);
  }

  /* ---------------------------------------------------------------- open */

  async open(id: string): Promise<SessionOpenResult> {
    const e = this.entry(id);
    if (e.meta.origin === 'server') this.attachRemote(e);
    let events = await this.readLog(e);
    let todos: TodoItem[] = e.agent?.getTodos() ?? [];
    if (events.length === 0 && e.hasHarnessFile && (await this.store.exists(id))) {
      const loaded = await this.store.load(id).catch(() => null);
      if (loaded) {
        events = synthesizeEvents(loaded.messages, `agent-${id}`, id);
        todos = loaded.todos;
      }
    } else if (!e.agent && e.hasHarnessFile) {
      todos = (await this.store.load(id).catch(() => null))?.todos ?? [];
    }
    return { session: this.info(e), events, todos };
  }

  /** The session's event log as written so far (no side effects: a server session is not attached). */
  async eventLog(id: string): Promise<HarnessEvent[]> {
    return this.readLog(this.entry(id));
  }

  private async readLog(e: Entry): Promise<HarnessEvent[]> {
    if (e.log instanceof MemoryLog) return [...e.log.events] as HarnessEvent[];
    await e.log.flush();
    return readJsonl<HarnessEvent>(e.log.file);
  }

  async toolImages(id: string, toolCallId: string): Promise<ImageData[]> {
    const e = this.entry(id);
    const messages = e.agent?.getMessages() ?? (e.hasHarnessFile ? (await this.store.load(id).catch(() => null))?.messages : undefined) ?? [];
    for (let i = messages.length - 1; i >= 0; i--) {
      const m = messages[i]!;
      if (m.role === 'tool' && m.tool_call_id === toolCallId) return (m.images ?? []).slice(0, 8);
    }
    return [];
  }

  async exportText(id: string, format: 'md' | 'json'): Promise<{ name: string; content: string }> {
    const e = this.entry(id);
    this.refuseIncognito(e, 'Export');
    await e.agent?.idle();
    const messages = e.agent?.getMessages() ?? (await this.store.load(id).catch(() => null))?.messages ?? [];
    const name = `${e.meta.title.replace(/[^\w.-]+/g, '-').slice(0, 60) || 'session'}.${format}`;
    if (format === 'json') return { name, content: JSON.stringify({ session: this.info(e), messages: messages.map(stripImages) }, null, 2) };
    const lines = [`# ${e.meta.title}`, '', `- Environment: ${this.envs.label(e.meta.env)}`, `- Model: ${e.meta.model}`, `- Created: ${new Date(e.meta.createdAt).toISOString()}`, ''];
    for (const m of messages) {
      if (m.role === 'user') {
        if (m.meta?.synthetic && m.meta.synthetic !== 'steer') continue;
        lines.push('## You', '', stripRevertNote(messageText(m.content)), '');
      } else if (m.role === 'assistant') {
        if (m.content) lines.push('## Moon-Pie', '', m.content, '');
        for (const c of m.tool_calls ?? []) lines.push(`> Tool \`${c.function.name}\`: \`${c.function.arguments.slice(0, 300)}\``, '');
      } else lines.push('<details><summary>Tool result' + (m.name ? ` (${m.name})` : '') + '</summary>', '', '```', m.content.slice(0, 6000), '```', '', '</details>', '');
    }
    return { name, content: lines.join('\n') };
  }

  async flush(): Promise<void> {
    await this.saver.flush();
    await Promise.all([...this.entries.values()].map((e) => e.log.flush()));
  }

  async dispose(): Promise<void> {
    // Incognito sessions end with the app: closed on the server, their folders deleted.
    await this.discardIncognito().catch(() => {});
    if (this.ownsArea) await this.incognitoArea.dispose();
    for (const e of this.entries.values()) {
      e.remote?.close();
      if (e.running) e.agent?.abort('The app is closing');
    }
    await Promise.all(
      [...this.entries.values()].map(async (e) => {
        await e.agent?.dispose().catch(() => {});
        e.controller?.dispose?.();
        await e.lease?.release().catch(() => {});
      }),
    );
    await this.flush();
  }
}

function shortTitle(text: string): string {
  const one = text.replace(/\s+/g, ' ').trim();
  return one.length > 64 ? `${one.slice(0, 63).trimEnd()}…` : one || 'New session';
}

function stripImages(m: TranscriptMessage): unknown {
  if (m.role === 'tool' && m.images?.length) return { ...m, images: m.images.map((i) => ({ mimeType: i.mimeType, bytes: Math.round((i.data.length * 3) / 4) })) };
  return m;
}

function safeArgs(raw: string): Record<string, unknown> {
  try {
    const v = JSON.parse(raw) as unknown;
    return v && typeof v === 'object' && !Array.isArray(v) ? (v as Record<string, unknown>) : { value: v };
  } catch {
    return { raw };
  }
}

/** Rebuild a plain event log from a stored transcript (used when a session has no replay log, e.g. a partial fork). */
export function synthesizeEvents(messages: TranscriptMessage[], agentId: string, sessionId: string): HarnessEvent[] {
  const out: HarnessEvent[] = [];
  let seq = 0;
  const base = (ts: number | undefined) => ({ id: `syn-${++seq}`, seq, ts: ts ?? 0, agentId, rootAgentId: agentId, sessionId });
  const names = new Map<string, string>();
  for (const m of messages) {
    const ts = typeof m.meta?.ts === 'number' ? m.meta.ts : undefined;
    if (m.role === 'user') {
      if (m.meta?.synthetic === 'summary') {
        out.push({ ...base(ts), type: 'context_compacted', reason: 'threshold', beforeTokens: 0, afterTokens: 0, removedMessages: 1, summary: messageText(m.content) });
        continue;
      }
      if (m.meta?.synthetic && m.meta.synthetic !== 'steer') continue;
      const images = Array.isArray(m.content) ? m.content.filter((p) => p.type === 'image_url').length : 0;
      out.push({ ...base(ts), type: 'user_message', messageId: String(m.meta?.id ?? `m${seq}`), text: stripRevertNote(messageText(m.content)), imageCount: images, steered: m.meta?.synthetic === 'steer' });
    } else if (m.role === 'assistant') {
      out.push({ ...base(ts), type: 'message_done', messageId: String(m.meta?.id ?? `m${seq}`), message: m, finishReason: null, interrupted: m.meta?.interrupted === true });
      for (const c of m.tool_calls ?? []) {
        names.set(c.id, c.function.name);
        const args = safeArgs(c.function.arguments);
        const first = Object.values(args).find((v) => typeof v === 'string') as string | undefined;
        out.push({ ...base(ts), type: 'tool_call_started', toolCallId: c.id, name: c.function.name, args, summary: first ? `${c.function.name}: ${first.slice(0, 120)}` : c.function.name, risk: 'read' });
      }
    } else {
      const outcome = typeof m.meta?.outcome === 'string' ? (m.meta.outcome as 'ok') : m.meta?.isError ? 'error' : 'ok';
      out.push({ ...base(ts), type: 'tool_call_finished', toolCallId: m.tool_call_id, name: m.name ?? names.get(m.tool_call_id) ?? 'tool', ok: outcome === 'ok', output: m.content, imageCount: m.images?.length ?? 0, durationMs: 0, outcome });
    }
  }
  return out;
}
