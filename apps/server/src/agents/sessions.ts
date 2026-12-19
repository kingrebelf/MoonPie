import { promises as fs, mkdirSync } from 'node:fs';
import { basename, dirname, join, posix } from 'node:path';
import { z } from 'zod';
import {
  Agent, BUILTIN_TOOL_NAMES, CheckpointStore, LlmClient, McpManager, OrchestratorSession, SessionStore, Swarm, checkpointDirFor, compactionPoint, defineTool,
  createHttpEmbedder, type AgentConfig, type Embedder, type EmbeddingSearch, type HarnessEvent, type McpServerConfig, type PermissionResponse, type RunResult, type SessionHandle, type SessionRecall,
  type TodoItem, type TranscriptMessage, type Usage, type UserInput, type WebSearchProvider,
} from '@moonpie/harness';
import type {
  AgentHarnessEvent, AgentPermissionMode, AgentPermissionRequest, AgentQuestion, AgentRunSummary, AgentSession, AgentSessionState,
  AgentSessionContext, AgentStreamEvent, AgentTranscript, AgentUsage, AgentsConfig, ContextConnector, PriorityClass, ProjectMcpServer,
} from '@moonpie/shared';
import { effectiveMaxTurns } from '@moonpie/shared';
import type { Principal } from '../auth/principal.js';
import type { AppContext } from '../context.js';
import { ApiError, badRequest, notFound } from '../http/errors.js';
import type { WebTools } from '../llm/web-tools.js';
import { randomId } from '../util/crypto.js';
import { errorMessage, nowS } from '../util/misc.js';
import { pinnedFetch, resolvePublicTarget } from '../util/ssrf.js';
import { maxModeFor, modeAllowed } from './config.js';
import { SandboxedEnvironment } from './environment.js';
import { createGatewayFetch } from './llm-transport.js';
import { serverMediaTools } from './media.js';
import { agentToolHooks } from './extra-tools.js';
import { sessionNotifier, sessionScheduler } from './notify-schedule.js';
import type { GeneratorsExtension } from '../generators/index.js';
import type { ProjectService } from './projects.js';
import type { ProjectHooksStore } from './project-hooks.js';
import type { Sandbox } from './sandbox.js';
import { EMPTY_USAGE, type AgentStore, type ProjectRow, type SessionOptions, type SessionRow } from './store.js';

const DELTA_TYPES = new Set(['text_delta', 'thinking_delta', 'tool_call_progress']);
const ACTIVE_STATES: AgentSessionState[] = ['queued', 'running', 'awaiting_permission', 'awaiting_input'];

/** Who a session runs as. Kept on the row so a run can be started without the original request (fleets, restart). */
export interface SessionIdentity {
  owner: string;
  key_id: string | null;
  user_id: string | null;
}

/**
 * The project MCP servers a session starts: the enabled ones for a session of someone who manages the project (its
 * owner or an admin); for anyone else (a key the project is shared with) only those the owner marked `shared`, since
 * they run with the owner's sealed env and headers.
 */
export function mcpServersForSession(servers: readonly ProjectMcpServer[], managesProject: boolean): ProjectMcpServer[] {
  return servers.filter((server) => server.enabled !== false && (managesProject || server.shared === true));
}

export function identityOf(principal: Principal): SessionIdentity {
  return principal.kind === 'key'
    ? { owner: `key:${principal.key.id}`, key_id: principal.key.id, user_id: null }
    : { owner: `user:${principal.user.id}`, key_id: null, user_id: principal.user.id };
}

function toUsage(usage: Usage): AgentUsage {
  return { prompt_tokens: usage.promptTokens, completion_tokens: usage.completionTokens, cached_tokens: usage.cachedTokens, total_tokens: usage.totalTokens, requests: usage.requests };
}

function addUsage(a: AgentUsage, b: AgentUsage): AgentUsage {
  return {
    prompt_tokens: a.prompt_tokens + b.prompt_tokens,
    completion_tokens: a.completion_tokens + b.completion_tokens,
    cached_tokens: a.cached_tokens + b.cached_tokens,
    total_tokens: a.total_tokens + b.total_tokens,
    requests: a.requests + b.requests,
  };
}

/**
 * Caps on agents running at once: one for the server, one per owner. Sessions and fleet tasks take a slot for the
 * length of a run. Waiters are served in arrival order, skipping owners that are at their own cap.
 */
export class RunSlots {
  private total = 0;
  private readonly perOwner = new Map<string, number>();
  private readonly waiters: { owner: string; grant: () => void }[] = [];

  constructor(private readonly limits: () => { max: number; perOwner: number }) {}

  running(owner?: string): number {
    return owner === undefined ? this.total : (this.perOwner.get(owner) ?? 0);
  }

  waiting(): number {
    return this.waiters.length;
  }

  private free(owner: string): boolean {
    const limits = this.limits();
    return this.total < limits.max && this.running(owner) < limits.perOwner;
  }

  private take(owner: string): () => void {
    this.total += 1;
    this.perOwner.set(owner, this.running(owner) + 1);
    let released = false;
    return () => {
      if (released) return;
      released = true;
      this.total -= 1;
      const left = this.running(owner) - 1;
      if (left <= 0) this.perOwner.delete(owner);
      else this.perOwner.set(owner, left);
      this.drain();
    };
  }

  private drain(): void {
    for (let i = 0; i < this.waiters.length; ) {
      const waiter = this.waiters[i] as { owner: string; grant: () => void };
      if (this.free(waiter.owner)) {
        this.waiters.splice(i, 1);
        waiter.grant();
      } else {
        i += 1;
      }
    }
  }

  /** Resolves with the function that gives the slot back. Rejects when `signal` aborts first. */
  acquire(owner: string, signal?: AbortSignal): Promise<() => void> {
    if (signal?.aborted) return Promise.reject(new Error('cancelled'));
    if (this.free(owner) && !this.waiters.some((waiter) => waiter.owner === owner)) return Promise.resolve(this.take(owner));
    return new Promise((resolve, reject) => {
      const waiter = {
        owner,
        grant: (): void => {
          signal?.removeEventListener('abort', onAbort);
          resolve(this.take(owner));
        },
      };
      const onAbort = (): void => {
        const at = this.waiters.indexOf(waiter);
        if (at !== -1) this.waiters.splice(at, 1);
        reject(new Error('cancelled'));
      };
      signal?.addEventListener('abort', onAbort, { once: true });
      this.waiters.push(waiter);
    });
  }
}

type Subscriber = (event: AgentStreamEvent) => void;

export interface EventLogLimits {
  /** The active log file is sealed into a segment when it reaches this size. */
  segment_bytes: number;
  /** Sealed segments kept per session; the oldest are deleted. 0 = keep all. */
  max_segments: number;
}

interface Segment {
  first: number;
  last: number;
  file: string;
}

function parseEvents(text: string, keep: (event: AgentStreamEvent) => boolean, out: AgentStreamEvent[]): void {
  for (const line of text.split('\n')) {
    if (!line) continue;
    try {
      const event = JSON.parse(line) as AgentStreamEvent;
      if (typeof event.seq === 'number' && keep(event)) out.push(event);
    } catch {
      // a line cut short by a crash
    }
  }
}

/** `seq` of the first complete line of a log file, without reading the whole file. */
async function firstSeqOf(file: string): Promise<number | null> {
  let handle: fs.FileHandle | null = null;
  try {
    handle = await fs.open(file, 'r');
    const chunks: Buffer[] = [];
    let total = 0;
    for (;;) {
      const buffer = Buffer.alloc(64 * 1024);
      const { bytesRead } = await handle.read(buffer, 0, buffer.length, total);
      if (bytesRead === 0) break;
      const chunk = buffer.subarray(0, bytesRead);
      const newline = chunk.indexOf(0x0a);
      chunks.push(newline === -1 ? chunk : chunk.subarray(0, newline));
      total += bytesRead;
      if (newline !== -1 || total > 16 * 1024 * 1024) break;
    }
    const seq = (JSON.parse(Buffer.concat(chunks).toString('utf8')) as { seq?: unknown }).seq;
    return typeof seq === 'number' ? seq : null;
  } catch {
    return null;
  } finally {
    await handle?.close().catch(() => undefined);
  }
}

/**
 * The persisted event log of one session (everything but deltas), kept in bounded pieces so a replay never reads
 * more than what follows the cursor:
 *
 *   <session>.events.jsonl                  the active file, appended to
 *   <session>.events.<first>-<last>.jsonl   sealed segments; the name is the index (first and last `seq` inside)
 *   <session>.events.meta.json              `{ "pruned_through": N }` once old segments were deleted
 *
 * The active file is sealed when it reaches `segment_bytes`; at most `max_segments` sealed segments are kept. A log
 * written before segments existed is simply an active file and is read (and later sealed) like any other.
 * Every method runs on one promise chain, so a replay never sees a half-finished rotation.
 */
export class EventLog {
  private chain: Promise<unknown> = Promise.resolve();
  private segments: Segment[] | null = null;
  private prunedThrough = 0;
  private activeBytes: number | null = null;
  private activeFirst: number | null = null;
  private activeLast = 0;

  constructor(private readonly file: () => string, private readonly limits: () => EventLogLimits) {}

  private serial<T>(task: () => Promise<T>): Promise<T> {
    const run = this.chain.then(task, task);
    this.chain = run.catch(() => undefined);
    return run;
  }

  private get prefix(): string {
    return this.file().replace(/\.jsonl$/, '');
  }

  private async load(): Promise<Segment[]> {
    if (this.segments) return this.segments;
    const active = this.file();
    const dir = dirname(active);
    const base = basename(this.prefix);
    const found: Segment[] = [];
    for (const name of await fs.readdir(dir).catch(() => [] as string[])) {
      if (!name.startsWith(`${base}.`)) continue;
      const match = /^\.(\d+)-(\d+)\.jsonl$/.exec(name.slice(base.length));
      if (match) found.push({ first: Number(match[1]), last: Number(match[2]), file: join(dir, name) });
    }
    found.sort((a, b) => a.first - b.first);
    try {
      const meta = JSON.parse(await fs.readFile(`${this.prefix}.meta.json`, 'utf8')) as { pruned_through?: unknown };
      if (typeof meta.pruned_through === 'number') this.prunedThrough = meta.pruned_through;
    } catch {
      // nothing was pruned yet
    }
    const size = await fs.stat(active).then((stat) => stat.size, () => 0);
    this.activeBytes = size;
    this.activeFirst = size > 0 ? ((await firstSeqOf(active)) ?? (found.at(-1)?.last ?? 0) + 1) : null;
    this.segments = found;
    return found;
  }

  /** Append serialized events (`lines` ends with a newline) whose sequence numbers run from `first` to `last`. */
  append(lines: string, first: number, last: number): Promise<void> {
    return this.serial(async () => {
      const segments = await this.load();
      const active = this.file();
      await fs.appendFile(active, lines, 'utf8');
      this.activeBytes = (this.activeBytes ?? 0) + Buffer.byteLength(lines);
      this.activeFirst ??= first;
      this.activeLast = last;
      const limits = this.limits();
      if (this.activeBytes < limits.segment_bytes) return;
      const sealed: Segment = { first: this.activeFirst, last, file: `${this.prefix}.${this.activeFirst}-${last}.jsonl` };
      await fs.rename(active, sealed.file);
      segments.push(sealed);
      this.activeBytes = 0;
      this.activeFirst = null;
      if (limits.max_segments > 0 && segments.length > limits.max_segments) {
        const dropped = segments.splice(0, segments.length - limits.max_segments);
        this.prunedThrough = Math.max(this.prunedThrough, dropped.at(-1)?.last ?? 0);
        // The marker first: a crash between the two leaves a segment too many, never an unexplained gap.
        await fs.writeFile(`${this.prefix}.meta.json`, `${JSON.stringify({ pruned_through: this.prunedThrough })}\n`, 'utf8');
        for (const segment of dropped) await fs.rm(segment.file, { force: true });
      }
    });
  }

  /**
   * Events with `after < seq < before`, reading only the segments that can hold them. `prunedThrough` is the last
   * sequence number that retention deleted (0 = the log is complete).
   */
  read(after: number, before: number): Promise<{ events: AgentStreamEvent[]; prunedThrough: number }> {
    return this.serial(async () => {
      const segments = await this.load();
      const events: AgentStreamEvent[] = [];
      const keep = (event: AgentStreamEvent): boolean => event.seq > after && event.seq < before;
      for (const segment of segments) {
        if (segment.last <= after || segment.first >= before) continue;
        parseEvents(await fs.readFile(segment.file, 'utf8').catch(() => ''), keep, events);
      }
      if (this.activeBytes && (this.activeFirst ?? 0) < before && (this.activeLast === 0 || this.activeLast > after)) {
        parseEvents(await fs.readFile(this.file(), 'utf8').catch(() => ''), keep, events);
      }
      return { events, prunedThrough: this.prunedThrough };
    });
  }

  /** Delete every file of the log. */
  remove(): Promise<void> {
    return this.serial(async () => {
      const segments = await this.load();
      for (const segment of segments) await fs.rm(segment.file, { force: true });
      await fs.rm(this.file(), { force: true });
      await fs.rm(`${this.prefix}.meta.json`, { force: true });
      this.segments = [];
      this.activeBytes = 0;
      this.activeFirst = null;
    });
  }
}

/**
 * The event stream of one session: subscribers, a ring of recent events (deltas included) and the persisted log
 * (everything but deltas), which is what `Last-Event-ID` replay reads after a restart or for an old cursor.
 */
class Channel {
  readonly subscribers = new Set<Subscriber>();
  readonly closers = new Set<() => void>();
  readonly log: EventLog;
  private ring: AgentStreamEvent[] = [];
  private pending: AgentStreamEvent[] = [];
  private writing: Promise<void> = Promise.resolve();
  private flushTimer: NodeJS.Timeout | null = null;

  constructor(file: () => string, private readonly ringSize: () => number, limits: () => EventLogLimits, private readonly ephemeral = false) {
    this.log = new EventLog(file, limits);
  }

  publish(event: AgentStreamEvent, persist: boolean): void {
    this.ring.push(event);
    const size = this.ringSize();
    if (this.ring.length > size * 1.25) this.ring = this.ring.slice(-size);
    // An incognito session's events live in the ring only: there is no event log on disk.
    if (persist && !this.ephemeral) {
      this.pending.push(event);
      this.flushTimer ??= setTimeout(() => void this.flush(), 50);
    }
    for (const subscriber of this.subscribers) {
      try {
        subscriber(event);
      } catch {
        // one broken subscriber must not stop the others
      }
    }
  }

  flush(): Promise<void> {
    if (this.flushTimer) clearTimeout(this.flushTimer);
    this.flushTimer = null;
    if (this.pending.length === 0) return this.writing;
    const batch = this.pending;
    this.pending = [];
    const lines = `${batch.map((event) => JSON.stringify(event)).join('\n')}\n`;
    this.writing = this.log.append(lines, (batch[0] as AgentStreamEvent).seq, (batch.at(-1) as AgentStreamEvent).seq).catch(() => undefined);
    return this.writing;
  }

  /**
   * Events after `after`: from the log up to where the ring starts, then the ring. `prunedThrough` is greater than
   * `after` when retention has deleted events the cursor still expected.
   */
  async replay(after: number): Promise<{ events: AgentStreamEvent[]; prunedThrough: number }> {
    await this.flush();
    const ringFirst = this.ring[0]?.seq ?? Number.MAX_SAFE_INTEGER;
    let out: AgentStreamEvent[] = [];
    let prunedThrough = 0;
    if (after + 1 < ringFirst) {
      const logged = await this.log.read(after, ringFirst).catch(() => ({ events: [] as AgentStreamEvent[], prunedThrough: 0 }));
      out = logged.events;
      prunedThrough = logged.prunedThrough;
    }
    for (const event of this.ring) if (event.seq > after) out.push(event);
    return { events: out, prunedThrough };
  }

  close(): void {
    for (const close of [...this.closers]) close();
    this.closers.clear();
    this.subscribers.clear();
  }
}

/** How a running session is steered and stopped. Sessions run their own agent; fleet tasks go through the pool. */
export interface RunControl {
  steer(input: UserInput): boolean;
  abort(reason: string): void;
  resolvePermission(requestId: string, response: PermissionResponse): boolean;
  resolveQuestion(requestId: string, answer: string | string[], cancelled: boolean): boolean;
  /** Change the mode of the running agent. False when there is no agent yet (a fleet task about to start). */
  setPermissionMode(mode: AgentPermissionMode): boolean;
}

interface Live {
  row: SessionRow;
  project: ProjectRow;
  env: SandboxedEnvironment;
  mcp: McpManager | null;
  handle: SessionHandle;
  agent: Agent | null;
  control: RunControl | null;
  /** Usage of the row before this agent object existed (an agent counts from zero when a session is loaded). */
  usageBase: AgentUsage;
  permissions: Map<string, AgentPermissionRequest>;
  questions: Map<string, AgentQuestion>;
  running: Promise<void> | null;
  /** Settles `running` for a run the pool owns. */
  runDone: (() => void) | null;
  /** Messages that arrived while the run waited for a slot. */
  pendingInputs: UserInput[];
  /** A mode change that arrived before the pool had created the agent of a fleet task. */
  pendingMode: AgentPermissionMode | null;
  abort: AbortController | null;
  interruptReason: string | null;
  lastActive: number;
  initial: { messages: TranscriptMessage[]; todos: TodoItem[] };
  saveTimer: NodeJS.Timeout | null;
  /** Orchestrator sessions: the coordinator and its workers (kept while loaded). */
  orchestrator?: OrchestratorSession | null;
  /** While a swarm or orchestrator runs: answers for its workers. */
  team?: { resolvePermission(workerId: string, requestId: string, response: PermissionResponse): boolean; message(workerId: string, text: string): void } | null;
  /** Worker permission requests by request id -> worker id. */
  workerRequests?: Map<string, string>;
}

export interface SessionManagerDeps {
  ctx: AppContext;
  store: AgentStore;
  projects: ProjectService;
  config: () => AgentsConfig;
  sandbox: () => Sandbox;
  webTools: WebTools;
  slots: RunSlots;
  /** The generators, for the media tools (`./media.ts`). Absent: sessions get no media tools. */
  media?: GeneratorsExtension;
  /** Project hooks (`./project-hooks.ts`, docs/HOOKS.md). Absent: no hooks run. */
  hooks?: ProjectHooksStore;
}

/** How a run's agent is built (see `startRun`). */
export interface RunOptions {
  priority?: PriorityClass;
  unattended?: boolean;
}

export interface SessionCreateInput {
  title?: string;
  model?: string;
  permission_mode?: AgentPermissionMode;
  system_prompt?: string;
  tools?: string[];
  max_turns?: number;
  max_tokens?: number;
  token_budget?: number;
  type?: 'agent' | 'orchestrator';
  swarm?: { mode: 'off' | 'auto' | 'always'; max_sessions?: number };
  orchestrator_model?: string;
  worker_model?: string;
}

export class SessionManager {
  private readonly live = new Map<string, Live>();
  /** Sessions whose stdio MCP servers the project's quota check follows (`startMcp`). */
  private readonly mcpWatchers = new Map<string, { project: string; watcher: { isBusy(): Promise<boolean>; killAll(): Promise<void> } }>();
  private readonly loading = new Map<string, Promise<Live>>();
  private readonly channels = new Map<string, Channel>();
  private idleTimer: NodeJS.Timeout | null = null;
  private stopping = false;
  /** Incognito sessions being deleted (their `unload` is part of the delete). */
  private readonly ending = new Set<string>();
  /** Sessions whose agent file edits are being reverted: no run starts meanwhile (./checkpoints.ts). */
  private readonly reverting = new Set<string>();

  constructor(private readonly deps: SessionManagerDeps) {
    mkdirSync(this.skillsDir, { recursive: true });
    deps.ctx.incognito?.register({
      end: (owner, session) => this.endIncognito(owner, session),
      count: (owner) => this.deps.store.incognitoSessions(owner).length,
    });
  }

  /** Delete the incognito sessions of `owner` (of one incognito session, or all with null). Returns how many. */
  async endIncognito(owner: string, session: string | null): Promise<number> {
    const rows = this.deps.store.incognitoSessions(owner).filter((row) => session === null || row.options.incognito_session === session);
    for (const row of rows) await this.delete(row);
    return rows.length;
  }

  get skillsDir(): string {
    return join(this.deps.ctx.paths.home, 'skills');
  }

  // ---- lifecycle ----

  /** Sessions the last process left mid-run cannot continue by themselves: mark them, keep their transcripts. */
  recover(): number {
    // Incognito sessions do not outlive the process that ran them: nothing of their conversation was kept.
    for (const row of this.deps.store.incognitoSessions()) {
      this.deps.store.deleteSession(row.id);
      void this.channel(row).log.remove().catch(() => undefined);
      this.channels.delete(row.id);
    }
    const stale = this.deps.store.sessionsInStates(ACTIVE_STATES);
    for (const row of stale) {
      row.state = 'interrupted';
      row.error = 'the server restarted during the run; send a message to continue';
      // Events of the last moments before a crash (deltas above all) were numbered but never saved. Skip ahead so
      // a sequence number a client may already hold is never issued twice.
      row.last_seq = (Math.floor(row.last_seq / 1_000_000) + 1) * 1_000_000;
      row.updated_at = nowS();
      this.deps.store.saveSession(row);
    }
    return stale.length;
  }

  start(): void {
    const sessions = this.deps.config().sessions;
    const every = Math.max(500, Math.min(15_000, (Math.min(sessions.idle_unload_s, sessions.awaiting_timeout_s) * 1000) / 2));
    this.idleTimer = setInterval(() => void this.unloadIdle(), every);
    this.idleTimer.unref();
  }

  async stop(): Promise<void> {
    this.stopping = true;
    if (this.idleTimer) clearInterval(this.idleTimer);
    for (const live of this.live.values()) {
      if (live.running || ACTIVE_STATES.includes(live.row.state)) this.interruptLive(live, 'the server is stopping');
    }
    await Promise.race([Promise.allSettled([...this.live.values()].map((live) => live.running)), new Promise((resolve) => setTimeout(resolve, 5000))]);
    for (const id of [...this.live.keys()]) await this.unload(id);
    for (const channel of this.channels.values()) {
      await channel.flush();
      channel.close();
    }
    this.channels.clear();
  }

  /** Close everything of one project (before its directory is moved to the trash). */
  async closeProject(projectId: string): Promise<void> {
    for (const live of [...this.live.values()]) {
      if (live.row.project_id !== projectId) continue;
      if (live.running) this.interruptLive(live, 'the project was deleted');
      await Promise.race([live.running ?? Promise.resolve(), new Promise((resolve) => setTimeout(resolve, 5000))]);
      await this.unload(live.row.id);
    }
    for (const row of this.deps.store.listSessions({ project_id: projectId })) {
      const channel = this.channels.get(row.id);
      if (channel) {
        await channel.flush();
        channel.close();
        this.channels.delete(row.id);
      }
    }
  }

  private async unloadIdle(): Promise<void> {
    const idleMs = this.deps.config().sessions.idle_unload_s * 1000;
    const awaitingMs = this.deps.config().sessions.awaiting_timeout_s * 1000;
    for (const live of [...this.live.values()]) {
      // A run nobody answers must not hold an agent slot for ever.
      if ((live.row.state === 'awaiting_permission' || live.row.state === 'awaiting_input') && Date.now() - live.lastActive > awaitingMs) {
        this.interruptLive(live, `no answer within ${Math.round(awaitingMs / 1000)} s`);
        continue;
      }
      if (live.running || live.control || ACTIVE_STATES.includes(live.row.state)) continue;
      if (Date.now() - live.lastActive < idleMs) continue;
      await this.unload(live.row.id);
    }
    for (const [id, channel] of this.channels) {
      if (channel.subscribers.size === 0 && !this.live.has(id)) {
        await channel.flush();
        this.channels.delete(id);
      }
    }
  }

  /**
   * Drop a session from memory. Its transcript and event log stay on disk; the next use loads it again. An
   * incognito session has neither, so unloading it is its end: it is deleted.
   */
  async unload(id: string): Promise<boolean> {
    const live = this.live.get(id);
    if (!live) return false;
    if (live.row.options.incognito && !this.ending.has(id)) {
      await this.delete(live.row);
      return true;
    }
    this.live.delete(id);
    if (live.saveTimer) clearTimeout(live.saveTimer);
    const mcpWatch = this.mcpWatchers.get(id);
    if (mcpWatch) {
      this.mcpWatchers.delete(id);
      this.deps.projects.watch(mcpWatch.project, mcpWatch.watcher, false);
    }
    try {
      // `dispose` waits for background work such as the title request; do not let a slow model hold up an unload.
      if (live.agent) await Promise.race([live.agent.dispose(), new Promise((resolve) => setTimeout(resolve, 3000))]);
      if (live.orchestrator) await Promise.race([live.orchestrator.dispose(), new Promise((resolve) => setTimeout(resolve, 3000))]);
      await live.handle.flush().catch(() => undefined);
      await live.mcp?.close();
      await live.env.dispose();
    } catch (error) {
      this.deps.ctx.log.warn({ session: id, err: errorMessage(error) }, 'error while unloading a session');
    }
    const channel = this.channels.get(id);
    if (channel) {
      this.publishSession(live.row, channel);
      await channel.flush();
      // Nobody is listening: an unloaded session keeps nothing in memory. Later replays read the log.
      if (channel.subscribers.size === 0) this.channels.delete(id);
    }
    this.deps.store.saveSession(live.row);
    return true;
  }

  isLoaded(id: string): boolean {
    return this.live.has(id);
  }

  loadedCount(): number {
    return this.live.size;
  }

  // ---- rows and API shapes ----

  private channel(row: SessionRow): Channel {
    let channel = this.channels.get(row.id);
    if (!channel) {
      const projectId = row.project_id;
      channel = new Channel(() => join(this.deps.projects.sessionsDir(projectId), `${row.id}.events.jsonl`), () => this.deps.config().sessions.event_buffer, () => this.deps.config().sessions.event_log, row.options.incognito === true);
      this.channels.set(row.id, channel);
    }
    return channel;
  }

  /** The current row: the live one while loaded (it is ahead of the database between saves). */
  row(id: string): SessionRow | null {
    return this.live.get(id)?.row ?? this.deps.store.getSession(id);
  }

  toApi(row: SessionRow): AgentSession {
    const live = this.live.get(row.id);
    const current = live?.row ?? row;
    const sandbox = this.deps.sandbox();
    const project = live?.project ?? this.deps.projects.get(current.project_id);
    return {
      id: current.id,
      project_id: current.project_id,
      state: current.state,
      model: current.model,
      title: current.title,
      fleet_id: current.fleet_id,
      created_at: current.created_at,
      updated_at: current.updated_at,
      owner: current.owner,
      permission_mode: current.permission_mode,
      archived: current.archived,
      message_count: current.message_count,
      usage: current.usage,
      turns: current.turns,
      tool_calls: current.tool_calls,
      error: current.error,
      last_seq: current.last_seq,
      loaded: Boolean(live),
      ...(current.options.incognito ? { incognito: true } : {}),
      pending_permissions: live ? [...live.permissions.values()] : [],
      pending_questions: live ? [...live.questions.values()] : [],
      sandbox: { backend: sandbox.info.backend, secure: sandbox.info.secure, network: sandbox.network(project?.network ?? 'none') },
      options: current.options,
    };
  }

  private publish(row: SessionRow, make: (base: { seq: number; time: number; session_id: string }) => AgentStreamEvent, persist: boolean): void {
    row.last_seq += 1;
    this.channel(row).publish(make({ seq: row.last_seq, time: Date.now(), session_id: row.id }), persist);
  }

  private publishSession(row: SessionRow, channel = this.channel(row)): void {
    row.last_seq += 1;
    channel.publish({ seq: row.last_seq, time: Date.now(), session_id: row.id, kind: 'session', session: this.toApi(row) }, true);
  }

  private save(live: Live, now = false): void {
    live.row.updated_at = nowS();
    if (now) {
      if (live.saveTimer) clearTimeout(live.saveTimer);
      live.saveTimer = null;
      this.deps.store.saveSession(live.row);
      return;
    }
    live.saveTimer ??= setTimeout(() => {
      live.saveTimer = null;
      if (this.live.get(live.row.id) === live) this.deps.store.saveSession(live.row);
    }, 500);
  }

  private setState(live: Live, state: AgentSessionState, error?: string | null): void {
    if (error !== undefined) live.row.error = error;
    if (live.row.state === state && error === undefined) return;
    live.row.state = state;
    this.save(live, true);
    this.publishSession(live.row);
  }

  // ---- creating ----

  /**
   * The model a session may use: one of the gateway's, or a frontier CLI (`claude-code`, `codex`, `antigravity`,
   * src/frontier/) this credential may use. The CLI then does the work in its own harness, its approvals in Moon-Pie.
   */
  private admitModel(principal: Principal, requested: string | undefined): string {
    const virtual = this.deps.ctx.llm.virtual;
    if (requested && virtual?.owns(requested)) {
      if (!virtual.models(principal).some((model) => model.id === requested.split(':')[0])) throw new ApiError(403, 'model_denied', `the model ${requested} is not installed or not allowed for this credential (settings: frontier)`, { param: 'model' });
      return requested;
    }
    return this.deps.ctx.llm.admit(principal, requested).model.id;
  }

  /** Validate options against server policy. Used for sessions and for every task of a fleet. */
  resolveOptions(principal: Principal, input: SessionCreateInput): { model: string; mode: AgentPermissionMode; options: SessionOptions } {
    const config = this.deps.config();
    const modelId = this.admitModel(principal, input.model);
    const cap = maxModeFor(config, principal);
    const mode = input.permission_mode ?? (modeAllowed(config.sessions.default_mode, cap) ? config.sessions.default_mode : cap);
    if (!modeAllowed(mode, cap)) {
      throw new ApiError(403, 'forbidden', `permission mode "${mode}" is not allowed for this credential; the highest it may use is "${cap}" (agents.sessions.max_mode / key_max_mode)`);
    }
    if (input.tools) {
      const known = new Set(this.toolNames());
      const unknown = input.tools.filter((name) => !known.has(name) && !name.startsWith('mcp__'));
      if (unknown.length > 0) throw badRequest(`unknown tool${unknown.length > 1 ? 's' : ''}: ${unknown.join(', ')}; see GET /api/agents/info`, 'tools');
    }
    return {
      model: modelId,
      mode,
      options: {
        system_prompt: input.system_prompt?.trim() || null,
        tools: input.tools ?? null,
        // What the client asked for (0: none). The limit itself is worked out per run (effectiveMaxTurns).
        max_turns: input.max_turns ?? 0,
        turns_v2: true,
        max_tokens: input.max_tokens ?? null,
        token_budget: input.token_budget ?? null,
        ...this.resolveTeam(principal, input),
      },
    };
  }

  /** Orchestrator and swarm options: the models must be allowed for the key; sessions are capped by `pool.swarm`. */
  private resolveTeam(principal: Principal, input: SessionCreateInput): Partial<SessionOptions> {
    const out: Partial<SessionOptions> = {};
    const cap = this.deps.ctx.llm.swarms.capFor(principal.kind === 'key' ? principal.key.id : null);
    if (input.type === 'orchestrator') out.type = 'orchestrator';
    if (input.orchestrator_model) out.orchestrator_model = this.admitModel(principal, input.orchestrator_model);
    if (input.worker_model) out.worker_model = this.admitModel(principal, input.worker_model);
    if (input.swarm && input.swarm.mode !== 'off') out.swarm = { mode: input.swarm.mode, max_sessions: Math.max(1, Math.min(input.swarm.max_sessions ?? cap, cap)) };
    if (out.type === 'orchestrator' && !out.swarm) out.swarm = { mode: 'auto', max_sessions: Math.min(4, cap) };
    return out;
  }

  /** Tools a server-side session can be given. `computer` never is. */
  toolNames(): string[] {
    const web = this.deps.ctx.config.settings.web_tools.enabled;
    const exec = this.deps.sandbox().info.exec_available;
    const builtin = BUILTIN_TOOL_NAMES.filter((name) => {
      if (name === 'computer') return false;
      if (!web && (name === 'web_fetch' || name === 'web_search')) return false;
      if (!exec && (name === 'bash' || name === 'bash_output' || name === 'kill_bash')) return false;
      return true;
    });
    // Tools lent by other server modules (./extra-tools.ts: `run_recipe`).
    return [...new Set<string>([...builtin, ...agentToolHooks(this.deps.ctx).names()])];
  }

  create(identity: SessionIdentity, project: ProjectRow, resolved: { model: string; mode: AgentPermissionMode; options: SessionOptions }, extra: { title?: string; fleet_id?: string } = {}): SessionRow {
    const config = this.deps.config();
    if (this.deps.store.countSessions(project.id) >= config.sessions.max_per_project) {
      throw new ApiError(429, 'quota_exceeded', `this project already has ${config.sessions.max_per_project} sessions; delete some first`);
    }
    const now = nowS();
    const row: SessionRow = {
      id: `ses_${randomId(18)}`,
      project_id: project.id,
      ...identity,
      state: 'idle',
      model: resolved.model,
      title: extra.title?.trim() || 'New session',
      permission_mode: resolved.mode,
      options: resolved.options,
      fleet_id: extra.fleet_id ?? null,
      archived: false,
      message_count: 0,
      usage: { ...EMPTY_USAGE },
      turns: 0,
      tool_calls: 0,
      error: null,
      last_seq: 0,
      created_at: now,
      updated_at: now,
    };
    this.deps.store.insertSession(row);
    this.deps.store.touchProject(project.id);
    return row;
  }

  // ---- loading ----

  /** The credential a session runs as, checked now. Throws when it is gone, disabled or expired. */
  principalOf(identity: SessionIdentity): Principal {
    const { ctx } = this.deps;
    if (identity.key_id) {
      const key = ctx.keys.get(identity.key_id);
      if (!key) throw new ApiError(401, 'unauthorized', 'the API key this agent runs as was deleted');
      if (!key.enabled) throw new ApiError(401, 'unauthorized', 'the API key this agent runs as is disabled');
      if (key.expires_at !== null && key.expires_at <= nowS()) throw new ApiError(401, 'unauthorized', 'the API key this agent runs as has expired');
      if (!ctx.keys.parentActive(key.created_by)) throw new ApiError(401, 'unauthorized', 'the API key this agent runs as was made by a key that has since been disabled or deleted');
      return { kind: 'key', key: ctx.keys.cap(key) };
    }
    const user = identity.user_id ? ctx.users.get(identity.user_id) : null;
    if (!user || user.disabled) throw new ApiError(401, 'unauthorized', 'the user this agent runs as no longer exists or is disabled');
    return { kind: 'session', user, sessionHash: '', csrf: '', expiresAt: 0 };
  }

  private contextWindow(modelId: string): number {
    const config = this.deps.config().sessions;
    const override = config.context_windows[modelId];
    if (override) return override;
    const model = this.deps.ctx.models.get(modelId) as { ctx_per_slot?: number } | undefined;
    return model?.ctx_per_slot && model.ctx_per_slot > 0 ? model.ctx_per_slot : config.default_context_window;
  }

  /**
   * The project's MCP servers for one session. A server that cannot start is left out; why goes to the log and into
   * `refused` (published as an `mcp_status` event once the session is loaded).
   */
  private async startMcp(project: ProjectRow, row: SessionRow, refused: { server: string; error: string }[]): Promise<McpManager | null> {
    const config = this.deps.config();
    const sandbox = this.deps.sandbox();
    const identity: SessionIdentity = { owner: row.owner, key_id: row.key_id, user_id: row.user_id };
    const wanted = row.options.tools === null || row.options.tools.some((name) => name.startsWith('mcp__'));
    // The servers run with the owner's sealed env and headers: a session of a key the project is shared with gets only
    // the servers the owner opted in with `shared: true`.
    const servers = mcpServersForSession(project.mcp_servers, this.managesProject(identity, project));
    if (!wanted || servers.length === 0) return null;
    const dir = this.deps.projects.dir(project.id);
    const configs: McpServerConfig[] = [];
    for (const server of servers) {
      try {
        if (server.transport === 'stdio') {
          if (!config.mcp.allow_stdio) throw new Error('stdio MCP servers are turned off on this server');
          // A stdio server runs its command without a prompt, like a hook: a credential capped below `auto` (it must
          // ask before every command) gets none, in any mode of the session.
          if (!modeAllowed('auto', this.planCap(identity))) throw new Error('this credential\'s mode cap does not allow stdio MCP servers');
          // A stdio MCP server is arbitrary code: it only ever runs inside the project's sandbox.
          if (!sandbox.info.secure) throw new Error('stdio MCP servers need the bubblewrap sandbox');
          const quota = this.deps.projects.quotaState(project.id);
          if (quota.overQuota) throw new Error('the project is over its disk quota');
          const wrapped = sandbox.wrapArgv([server.command as string, ...(server.args ?? [])], {
            projectDir: dir, cwd: dir, network: project.network, env: server.env, maxFileBytes: Math.max(1024 * 1024, quota.remainingBytes),
          });
          // Only the launcher's minimal environment: nothing of this process's own environment reaches the sandbox.
          configs.push({ name: server.name, transport: 'stdio', command: wrapped.command, args: wrapped.args, env: wrapped.env, inheritEnv: false, cwd: dir });
        } else {
          if (!config.mcp.allow_http) throw new Error('http MCP servers are turned off on this server');
          // Checked once and pinned: every request of this connection goes to the address checked here, so a DNS
          // answer that changes later (rebinding) cannot point the session at a loopback or LAN service.
          const target = await resolvePublicTarget(server.url as string);
          configs.push({ name: server.name, transport: 'http', url: server.url, headers: server.headers, fetch: pinnedFetch(target.url, target.address) });
        }
      } catch (error) {
        refused.push({ server: server.name, error: errorMessage(error) });
        this.deps.ctx.log.warn({ project: project.id, server: server.name, err: errorMessage(error) }, 'MCP server not started');
      }
    }
    if (configs.length === 0) return null;
    const manager = new McpManager(configs, { clientName: 'moonpie-server', reconnectAttempts: 2 });
    await manager.start();
    if (configs.some((server) => server.transport === 'stdio')) {
      // Followed like the session's commands: the project is measured while the servers run, and a project over its
      // quota stops them (`ProjectService.measure`). Unregistered when the session unloads.
      let stopped = false;
      const watcher = {
        isBusy: async () => !stopped,
        killAll: async () => {
          stopped = true;
          await manager.close();
        },
      };
      this.mcpWatchers.set(row.id, { project: project.id, watcher });
      this.deps.projects.watch(project.id, watcher, true);
    }
    return manager;
  }

  private async load(row: SessionRow): Promise<Live> {
    const existing = this.live.get(row.id);
    if (existing) return existing;
    const inflight = this.loading.get(row.id);
    if (inflight) return inflight;
    const promise = (async (): Promise<Live> => {
      const { projects } = this.deps;
      const project = projects.get(row.project_id);
      if (!project || project.deleted_at !== null) throw notFound('the project of this session was deleted');
      const dir = projects.dir(project.id);
      const store = new SessionStore(projects.sessionsDir(project.id));
      let handle: SessionHandle;
      let initial: Live['initial'] = { messages: [], todos: [] };
      if (row.options.incognito) {
        // No transcript file: the conversation lives in this process only.
        handle = SessionStore.ephemeral({ id: row.id, cwd: dir, envId: `project:${project.id}`, model: row.model, title: row.title });
      } else if (await store.exists(row.id)) {
        const resumed = await store.resume(row.id);
        handle = resumed.handle;
        initial = { messages: resumed.session.messages, todos: resumed.session.todos };
      } else {
        handle = await store.create({ id: row.id, cwd: dir, envId: `project:${project.id}`, model: row.model, title: row.title });
      }
      const env = new SandboxedEnvironment({
        id: `project:${project.id}:${row.id}`,
        projectDir: dir,
        sandbox: this.deps.sandbox(),
        fs: projects.fs(project.id),
        network: () => (projects.get(project.id) ?? project).network,
        limits: () => this.deps.config().sandbox.limits,
        maxFileBytes: () => this.deps.config().projects.max_file_bytes,
        quota: () => projects.quotaState(project.id),
        touched: () => projects.touched(project.id),
        watch: (environment, attached) => projects.watch(project.id, environment, attached),
      });
      const refusedMcp: { server: string; error: string }[] = [];
      const live: Live = {
        row: this.deps.store.getSession(row.id) ?? row,
        project,
        env,
        mcp: await this.startMcp(project, row, refusedMcp),
        handle,
        agent: null,
        control: null,
        usageBase: { ...row.usage },
        permissions: new Map(),
        questions: new Map(),
        running: null,
        runDone: null,
        pendingInputs: [],
        pendingMode: null,
        abort: null,
        interruptReason: null,
        lastActive: Date.now(),
        initial,
        saveTimer: null,
      };
      this.live.set(row.id, live);
      for (const { server, error } of refusedMcp) {
        const event = { type: 'mcp_status', server, state: 'failed', toolCount: 0, error, id: randomId(12), seq: 0, ts: Date.now(), agentId: row.id };
        this.publish(live.row, (base) => ({ ...base, kind: 'agent', event: event as unknown as AgentHarnessEvent }), true);
      }
      return live;
    })();
    this.loading.set(row.id, promise);
    try {
      return await promise;
    } finally {
      this.loading.delete(row.id);
    }
  }

  /** The harness configuration of a session's agent. Fleets hand it to the pool; sessions build the agent from it. */
  agentConfig(live: Live, options: { priority?: PriorityClass; autoTitle?: boolean; unattended?: boolean } = {}): AgentConfig {
    const { ctx, webTools } = this.deps;
    const config = this.deps.config();
    const row = live.row;
    const sandbox = this.deps.sandbox();
    const identity: SessionIdentity = { owner: row.owner, key_id: row.key_id, user_id: row.user_id };
    const llm = new LlmClient({
      baseUrl: 'http://moonpie.in-process/v1',
      model: row.model,
      // A frontier CLI as the session's model (src/frontier/): one CLI session per agent session; a person drives it
      // unless the run is unattended (a fleet task, a scheduled or webhook run).
      fetch: createGatewayFetch({ ctx, principal: () => this.principalOf(identity), priority: options.priority, incognito: row.options.incognito === true, attended: options.unattended !== true, conversation: `agent:${row.id}` }),
      ...(row.options.max_tokens ? { maxTokens: row.options.max_tokens } : {}),
      extraBody: config.sessions.extra_body,
    });
    const allowed = new Set(this.toolNames());
    const disabled = BUILTIN_TOOL_NAMES.filter((name) => !allowed.has(name) || (row.options.tools !== null && !row.options.tools.includes(name)));
    // Nobody is watching a fleet task: a question would wait for ever. Without the tool the model decides itself.
    if (options.unattended && !disabled.includes('ask_user')) disabled.push('ask_user');
    const webEnabled = ctx.config.settings.web_tools.enabled;
    const network = sandbox.network(live.project.network);
    const notes = [
      sandbox.info.secure
        ? `Commands run in a sandbox on the server. Only the project directory (${live.env.cwd}) is writable and persists; /tmp and your home directory are private to each command and start empty. ${
            network === 'none'
              ? 'There is no network access from commands.'
              : network === 'egress'
                ? 'Commands reach the internet only through an HTTP(S) proxy (HTTP_PROXY / HTTPS_PROXY are set); tools that ignore the proxy variables cannot connect, and local or private addresses are unreachable.'
                : 'Commands use the host network.'
          } The .moonpie directory is read-only from commands.`
        : sandbox.info.exec_available
          ? 'Commands run on the server without a sandbox. Stay inside the project directory.'
          : 'Command execution is not available on this server: the bash tools are disabled. Work with the file tools.',
      row.options.system_prompt,
    ].filter(Boolean);
    // The project's hooks run through the session's sandboxed environment, only while `bash` is enabled. A hook runs
    // its command without a prompt, so a credential capped below `auto` (it must ask before every command) gets no
    // hooks, and a session of someone who does not manage the project (a shared key) runs the owner's hooks only
    // while the session itself is in `auto` or `bypass`.
    const hooksPermitted = modeAllowed('auto', this.planCap(identity));
    const hooks = hooksPermitted ? (this.deps.hooks?.forRun(live.project.id) ?? []) : [];
    const hooksMinMode = this.managesProject(identity, live.project) ? undefined : ('auto' as const);
    const memoryEmbeddings = this.memoryEmbeddings(identity, row.options.incognito === true);
    const search: WebSearchProvider | undefined = webEnabled
      ? {
          search: async (query, { maxResults }) => (await webTools.search({ query, max_results: Math.min(maxResults, 25) })).results,
        }
      : undefined;
    return {
      llm,
      env: live.env,
      workspaceRoot: live.env.cwd,
      dataDir: this.ownerDataDir(row.owner),
      permissionMode: row.permission_mode,
      // Plan mode: an approved plan may switch the session no higher than this credential may use; unattended runs
      // (fleet tasks, schedules) have nobody to approve, so the plan becomes the final answer.
      plan: { maxMode: this.planCap(identity), approval: !options.unattended },
      // Deny rules apply in every mode, bypass included (agents.sessions.deny_rules).
      permissions: { rules: { allow: [], ask: [], deny: [...this.deps.config().sessions.deny_rules] } },
      disabledTools: disabled,
      extraTools: [
        ...(webEnabled ? [serverWebFetchTool(webTools)] : []),
        // Media tools: only what is installed and what the owner's scopes allow; `tools` (an allow-list) applies too.
        ...serverMediaTools(this.deps.media, () => this.principalOf(identity), options.priority, row.options.incognito ? { session: row.options.incognito_session ?? null } : null).filter((tool) => row.options.tools === null || row.options.tools.includes(tool.name)),
        // Tools lent by other server modules (./extra-tools.ts), under the same allow-list.
        ...agentToolHooks(ctx).build({ principal: () => this.principalOf(identity), priority: options.priority, unattended: options.unattended === true }).filter((tool) => row.options.tools === null || row.options.tools.includes(tool.name)),
      ],
      appendSystemPrompt: notes.join('\n\n'),
      maxTurns: effectiveMaxTurns(row.options.max_turns, config.sessions),
      contextWindow: this.contextWindow(row.model),
      // Sub-agent profiles (docs/AGENT-PROFILES.md): a profile's model goes through the same gateway and credential.
      agentProfiles: config.sessions.profiles,
      builtinAgentProfiles: config.sessions.builtin_profiles,
      contextWindowFor: (model) => this.contextWindow(model),
      skillDirs: [this.skillsDir],
      // `tools` (an allow-list) also picks individual MCP tools: names or globs such as `mcp__tracker__*`.
      ...(live.mcp ? { mcp: live.mcp, ...(row.options.tools !== null ? { mcpAllowedTools: row.options.tools.filter((name) => name.startsWith('mcp__')) } : {}) } : {}),
      ...(search ? { webSearch: search } : {}),
      // notify_me / schedule_task (./notify-schedule.ts). Incognito sessions get neither (the harness hides them too);
      // an unattended run (a fleet task or a scheduled run) may not schedule more runs.
      ...(row.options.incognito ? {} : { notifier: sessionNotifier({ ctx, owner: row.owner, sessionId: row.id, principal: () => this.principalOf(identity) }) }),
      ...(row.options.incognito || options.unattended
        ? {}
        : {
            scheduler: sessionScheduler({
              ctx,
              principal: () => this.principalOf(identity),
              session: () => ({ id: live.row.id, title: live.row.title, project_id: live.row.project_id, model: live.row.model, permission_mode: live.row.permission_mode, tools: live.row.options.tools }),
            }),
          }),
      session: live.handle,
      // Agent memory (docs/MEMORY-RECALL.md): the turn that saves memories before compaction, and recall of the
      // owner's own past sessions of this project.
      memorySaveBeforeCompaction: config.memory.save_before_compaction,
      ...(config.memory.session_recall && this.deps.store.recall.available ? { sessionRecall: this.recallFor(live, identity) } : {}),
      ...(memoryEmbeddings ? { memoryEmbeddings } : {}),
      ...(hooks.length ? { hooks, ...(hooksMinMode ? { hooksMinMode } : {}) } : {}),
      ...(row.options.incognito ? { incognito: true } : {}),
      ...(options.autoTitle === false ? { autoTitle: false } : {}),
      initialMessages: live.initial.messages,
      initialTodos: live.initial.todos,
      onEvent: (event) => this.onAgentEvent(live, event),
    };
  }

  /**
   * Recall for a session's agent (MEM-02): the session owner's own sessions of the same project, never incognito
   * ones, and only while the credential can still see the project. Checked again on every search.
   */
  recallFor(live: Live, identity: SessionIdentity): SessionRecall {
    return {
      search: async (query, { limit }) => {
        const config = this.deps.config();
        if (!config.memory.session_recall) throw new Error('recall of past sessions is turned off on this server');
        const project = this.deps.projects.get(live.project.id);
        if (!project || project.deleted_at !== null) return [];
        // Throws when the key or user is gone, disabled or expired.
        if (!this.deps.projects.canSee(this.principalOf(identity), project)) return [];
        const dir = this.deps.projects.sessionsDir(project.id);
        const rows = this.deps.store
          .listSessions({ project_id: project.id, owner: live.row.owner })
          .filter((row) => row.owner === live.row.owner && row.project_id === project.id && !row.options.incognito);
        const embeddings = this.memoryEmbeddings(identity, live.row.options.incognito === true);
        return this.deps.store.recall.search(
          query,
          rows.map((row) => ({ id: row.id, file: join(dir, `${row.id}.jsonl`), title: row.title, incognito: row.options.incognito === true })),
          { limit, linkOf: (id) => `/agents/sessions/${id}`, ...(embeddings ? { embeddings } : {}) },
        );
      },
    };
  }

  private readonly embedders = new Map<string, Embedder>();

  /**
   * Embedding search for memory and recall (MEM-03 step 2): `agents.memory.embeddings` names a local model served by
   * this server's own gateway, called as the session's credential. Undefined when off. One embedder (and so one
   * vector cache) per credential and model.
   */
  private memoryEmbeddings(identity: SessionIdentity, incognito: boolean): EmbeddingSearch | undefined {
    const { embeddings: model, embeddings_weight: weight } = this.deps.config().memory;
    if (model === 'off') return undefined;
    const key = `${identity.owner}\u0000${identity.key_id ?? ''}\u0000${identity.user_id ?? ''}\u0000${model}\u0000${incognito ? 1 : 0}`;
    let embedder = this.embedders.get(key);
    if (!embedder) {
      if (this.embedders.size > 200) this.embedders.clear();
      embedder = createHttpEmbedder({
        baseUrl: 'http://moonpie.in-process/v1',
        model,
        fetch: createGatewayFetch({ ctx: this.deps.ctx, principal: () => this.principalOf(identity), kind: 'embeddings', incognito }),
      });
      this.embedders.set(key, embedder);
    }
    return { embedder, weight };
  }

  /** Whether the session's credential may manage (owns, or is an admin over) the project; false when it cannot be resolved. */
  private managesProject(identity: SessionIdentity, project: ProjectRow): boolean {
    try {
      return this.deps.projects.canManage(this.principalOf(identity), project);
    } catch {
      return false;
    }
  }

  /**
   * Bring the session's mode down to its credential's cap. The cap (`max_mode`, `key_max_mode`) may have been lowered
   * after the session or fleet was made in a higher mode; every run starts within the cap as it stands now.
   */
  private capMode(live: Live): void {
    const row = live.row;
    const cap = this.planCap({ owner: row.owner, key_id: row.key_id, user_id: row.user_id });
    if (modeAllowed(row.permission_mode, cap)) return;
    this.deps.ctx.log.info({ session: row.id, from: row.permission_mode, to: cap }, 'session mode lowered to its credential\'s cap');
    row.permission_mode = cap;
    live.agent?.setPermissionMode(cap);
    this.save(live, true);
    this.publishSession(row);
  }

  /** The highest mode an approved plan may switch to: the credential's cap, or `ask` when it cannot be resolved. */
  private planCap(identity: SessionIdentity): AgentPermissionMode {
    try {
      return maxModeFor(this.deps.config(), this.principalOf(identity));
    } catch {
      return 'ask';
    }
  }

  private ownerDataDir(owner: string): string {
    const dir = join(this.deps.ctx.paths.home, 'agents', 'owners', owner.replace(/[^A-Za-z0-9_-]/g, '_'));
    mkdirSync(dir, { recursive: true, mode: 0o700 });
    return dir;
  }

  // ---- events from the agent ----

  private onAgentEvent(live: Live, event: HarnessEvent): void {
    const row = live.row;
    live.lastActive = Date.now();
    if (live.pendingMode !== null) {
      const mode = live.pendingMode;
      live.pendingMode = null;
      if (!live.control?.setPermissionMode(mode)) live.pendingMode = mode;
    }
    const root = !event.parentAgentId;
    let sessionChanged = false;
    // A worker's approval request (swarm or orchestrator): it joins the session's pending list, answered for the worker.
    if (event.type === 'worker_event' && (event.event.type === 'permission_requested' || event.event.type === 'permission_resolved')) {
      const inner = event.event;
      live.workerRequests ??= new Map();
      if (inner.type === 'permission_requested') {
        live.workerRequests.set(inner.requestId, event.workerId);
        live.permissions.set(inner.requestId, {
          id: inner.requestId, session_id: row.id, tool: inner.tool, summary: `[${event.workerId}] ${inner.summary}`, created_at: inner.ts / 1000,
          tool_call_id: inner.toolCallId, risk: inner.risk, reason: inner.reason, dangerous: inner.dangerous, suggested_rule: inner.suggestedRule, args: inner.args,
        });
      } else {
        live.workerRequests.delete(inner.requestId);
        live.permissions.delete(inner.requestId);
      }
      this.publishSession(row);
    }
    switch (event.type) {
      case 'status_changed':
        if (root && live.running !== null) {
          const next: AgentSessionState | null =
            event.status === 'waiting_permission' ? 'awaiting_permission'
            : event.status === 'waiting_user' ? 'awaiting_input'
            : event.status === 'thinking' || event.status === 'streaming' || event.status === 'running_tools' || event.status === 'compacting' ? 'running'
            : null;
          if (next && next !== row.state && !(next === 'running' && (live.permissions.size > 0 || live.questions.size > 0))) {
            row.state = next;
            sessionChanged = true;
          }
        }
        break;
      case 'turn_started':
        if (root) row.turns = event.turn;
        break;
      case 'tool_call_started':
        row.tool_calls += 1;
        break;
      case 'permission_requested':
        live.permissions.set(event.requestId, {
          id: event.requestId, session_id: row.id, tool: event.tool, summary: event.summary, created_at: event.ts / 1000,
          tool_call_id: event.toolCallId, risk: event.risk, reason: event.reason, dangerous: event.dangerous, suggested_rule: event.suggestedRule, args: event.args,
        });
        row.state = 'awaiting_permission';
        sessionChanged = true;
        break;
      case 'permission_resolved':
        live.permissions.delete(event.requestId);
        if (live.permissions.size === 0 && row.state === 'awaiting_permission') row.state = live.questions.size > 0 ? 'awaiting_input' : 'running';
        sessionChanged = true;
        break;
      case 'ask_user':
        live.questions.set(event.requestId, {
          id: event.requestId, session_id: row.id, tool_call_id: event.toolCallId, question: event.question, options: event.options,
          allow_multiple: event.allowMultiple, created_at: event.ts / 1000, ...(event.kind === 'plan' ? { kind: 'plan' as const } : {}),
        });
        if (row.state !== 'awaiting_permission') row.state = 'awaiting_input';
        sessionChanged = true;
        break;
      case 'ask_user_resolved':
        live.questions.delete(event.requestId);
        if (live.questions.size === 0 && row.state === 'awaiting_input') row.state = 'running';
        sessionChanged = true;
        break;
      case 'usage':
        if (root) {
          row.usage = addUsage(live.usageBase, toUsage(event.totalWithSubagents));
          const budget = row.options.token_budget;
          if (budget !== null && row.usage.total_tokens >= budget && live.control && !live.interruptReason) {
            live.interruptReason = `the session used its token budget of ${budget} tokens`;
            live.control.abort(live.interruptReason);
          }
        }
        break;
      case 'session_title':
        row.title = event.title;
        sessionChanged = true;
        break;
      case 'permission_mode_changed':
        row.permission_mode = event.mode;
        sessionChanged = true;
        break;
      default:
        break;
    }
    if (!DELTA_TYPES.has(event.type)) row.message_count = live.handle.meta.messageCount;
    this.publish(row, (base) => ({ ...base, time: event.ts, kind: 'agent', event: event as unknown as AgentHarnessEvent }), !DELTA_TYPES.has(event.type));
    if (sessionChanged) {
      this.save(live, true);
      this.publishSession(row);
    } else if (!DELTA_TYPES.has(event.type)) {
      this.save(live);
    }
  }

  // ---- running ----

  private summary(result: RunResult): AgentRunSummary {
    return { status: result.status, final_text: result.finalText, turns: result.turns, usage: toUsage(result.usage), error: result.error ?? null };
  }

  /** Record the end of a run, however it was started. */
  finishRun(live: Live, result: RunResult | null, failure?: string): void {
    const row = live.row;
    live.permissions.clear();
    live.questions.clear();
    live.running = null;
    live.runDone?.();
    live.runDone = null;
    live.pendingInputs = [];
    live.abort = null;
    live.control = null;
    live.pendingMode = null;
    live.lastActive = Date.now();
    if (live.agent) row.usage = addUsage(live.usageBase, toUsage(live.agent.getTotalUsage()));
    if (result) this.publish(row, (base) => ({ ...base, kind: 'run', run: this.summary(result) }), true);
    let state: AgentSessionState;
    let error: string | null = null;
    if (!result) {
      state = live.interruptReason ? 'interrupted' : 'failed';
      error = live.interruptReason ?? failure ?? 'the run could not start';
    } else if (result.status === 'completed') {
      state = 'finished';
    } else if (result.status === 'aborted') {
      state = 'interrupted';
      error = live.interruptReason ?? 'interrupted';
    } else if (result.status === 'max_turns') {
      state = 'interrupted';
      error = `stopped at the limit of ${result.turns} turns; send a message to continue`;
    } else {
      state = 'failed';
      error = result.error?.message ?? 'the run failed';
    }
    live.interruptReason = null;
    row.message_count = live.handle.meta.messageCount;
    this.setState(live, state, error);
    this.deps.projects.touched(row.project_id);
    void this.channel(row).flush();
    // Index what the run added for recall (MEM-02), once the transcript is written. Searches catch up anyway.
    if (!row.options.incognito && this.deps.config().memory.session_recall && this.deps.store.recall.available) {
      const file = join(this.deps.projects.sessionsDir(row.project_id), `${row.id}.jsonl`);
      void live.handle
        .flush()
        .catch(() => undefined)
        .then(() => this.deps.store.recall.sync({ id: row.id, file, title: row.title, incognito: false }))
        .catch(() => undefined);
    }
  }

  /**
   * The session's credential may still use its project: owning the session is not enough once the project's owner
   * took the key out of `shared_with`. Throws 403 (401 when the credential itself is gone).
   */
  private requireProjectAccess(identity: SessionIdentity & { project_id: string }, options: { credential?: boolean } = {}): void {
    let principal: Principal;
    try {
      principal = this.principalOf(identity);
    } catch (error) {
      // Callers that queue a run leave a gone credential to the run, which fails with the reason in the session.
      if (options.credential === false) return;
      throw error;
    }
    const project = this.deps.projects.get(identity.project_id);
    if (!project || project.deleted_at !== null) throw notFound('the project of this session was deleted');
    if (!this.deps.projects.canSee(principal, project)) throw new ApiError(403, 'forbidden', 'this project is no longer shared with this credential');
  }

  /** Stop the running sessions (and fleet tasks) of keys a project is no longer shared with. */
  revokeKeys(projectId: string, keyIds: readonly string[]): number {
    let stopped = 0;
    for (const live of this.live.values()) {
      if (live.row.project_id !== projectId || !live.row.key_id || !keyIds.includes(live.row.key_id)) continue;
      if (!live.running && !live.control) continue;
      this.interruptLive(live, 'the project is no longer shared with this credential');
      stopped += 1;
    }
    return stopped;
  }

  private interruptLive(live: Live, reason: string): void {
    live.interruptReason ??= reason;
    live.abort?.abort(reason);
    live.control?.abort(reason);
  }

  /**
   * Start a run of an interactive session. Returns once it is queued; the work continues in the background.
   * `run` applies when the run builds its agent (a session that is not loaded yet): the queue class of its model calls
   * (scheduled runs use the schedule's class, `batch` by default) and whether nobody is there to answer questions.
   */
  private startRun(live: Live, input: UserInput, run: RunOptions = {}): void {
    const row = live.row;
    const abort = new AbortController();
    live.abort = abort;
    live.interruptReason = null;
    row.turns = 0;
    this.setState(live, 'queued', null);
    live.running = (async () => {
      let release: (() => void) | null = null;
      let result: RunResult | null = null;
      let failure: string | undefined;
      try {
        release = await this.deps.slots.acquire(row.owner, abort.signal);
        // Fail before the first model call when the credential is gone or lost the project.
        this.requireProjectAccess(row);
        this.capMode(live);
        if (!live.agent) {
          live.agent = new Agent(this.agentConfig(live, run));
          live.usageBase = { ...row.usage };
        }
        const agent = live.agent;
        agent.setPermissionMode(row.permission_mode);
        live.control = {
          steer: (text) => (agent.isRunning() ? (agent.steer(text), true) : false),
          abort: (reason) => agent.abort(reason),
          resolvePermission: (id, response) => agent.resolvePermission(id, response),
          resolveQuestion: (id, answer, cancelled) => agent.resolveAskUser(id, { answer, cancelled }),
          setPermissionMode: (mode) => (agent.setPermissionMode(mode), true),
        };
        for (const queued of live.pendingInputs.splice(0)) agent.steer(queued);
        this.setState(live, 'running');
        result = row.options.type === 'orchestrator'
          ? await this.runOrchestrator(live, input, abort.signal, run)
          : row.options.swarm && row.options.swarm.mode !== 'off'
            ? await this.runSwarm(live, agent, input, abort.signal, run)
            : await agent.run(input, { signal: abort.signal });
        // Transcript writes must be on disk before the run is reported; the title request may finish later.
        await live.handle.flush().catch(() => undefined);
      } catch (error) {
        failure = abort.signal.aborted ? undefined : errorMessage(error);
        if (abort.signal.aborted) live.interruptReason ??= 'interrupted';
      } finally {
        release?.();
        this.finishRun(live, result, failure);
      }
    })();
  }

  /** The config of a swarm or orchestrator worker: the session's own, without its transcript, on the worker model. */
  private workerConfig(live: Live, run: RunOptions = {}): AgentConfig {
    const base = this.agentConfig(live, { ...run, autoTitle: false });
    const model = live.row.options.worker_model ?? live.row.model;
    const llm = base.llm instanceof LlmClient ? new LlmClient({ ...base.llm.config, model }) : { ...base.llm, model };
    const { session: _session, initialMessages: _messages, initialTodos: _todos, onEvent: _onEvent, ...rest } = base;
    return { ...rest, llm, contextWindow: this.contextWindow(model), permissionMode: live.row.permission_mode };
  }

  /** Swarm mode: plan, run workers in parallel in the same project, integrate; the answer joins the transcript. */
  private async runSwarm(live: Live, agent: Agent, input: UserInput, signal: AbortSignal, run: RunOptions = {}): Promise<RunResult> {
    const row = live.row;
    const swarm = new Swarm({
      agentConfig: this.workerConfig(live, run),
      mode: row.options.swarm?.mode ?? 'auto',
      maxParallel: row.options.swarm?.max_sessions ?? 4,
      capacity: async () => null,
      model: row.options.worker_model ?? row.model,
      agentId: agent.id,
      sessionId: row.id,
      runSingle: (task, runSignal) => agent.run(task, { signal: runSignal }),
      onEvent: (event) => this.onAgentEvent(live, event),
    });
    live.team = { resolvePermission: (workerId, id, response) => swarm.resolvePermission(workerId, id, response), message: (workerId, text) => swarm.messageWorker(workerId, text) };
    const onAbort = (): void => swarm.cancel('interrupted');
    signal.addEventListener('abort', onAbort, { once: true });
    try {
      const result = await swarm.run(input.text);
      if (result.status === 'single') return { status: 'completed', finalText: result.finalText, turns: 1, usage: agent.getTotalUsage() };
      if (result.finalText && !agent.isRunning()) agent.recordExchange(input.text, result.finalText);
      const status = result.status === 'completed' ? 'completed' : result.status === 'cancelled' ? 'aborted' : 'error';
      return { status, finalText: result.finalText, turns: 1, usage: result.usage, ...(status === 'error' ? { error: { code: 'swarm', message: result.detail ?? result.status } } : {}) };
    } finally {
      signal.removeEventListener('abort', onAbort);
      live.team = null;
    }
  }

  /** An orchestrator session: the coordinator (session transcript) plus its workers, kept while the session is loaded. */
  private async runOrchestrator(live: Live, input: UserInput, signal: AbortSignal, run: RunOptions = {}): Promise<RunResult> {
    const row = live.row;
    if (!live.orchestrator) {
      const base = this.agentConfig(live, run);
      const coordinatorModel = row.options.orchestrator_model ?? row.model;
      const llm = base.llm instanceof LlmClient ? new LlmClient({ ...base.llm.config, model: coordinatorModel }) : { ...base.llm, model: coordinatorModel };
      const { onEvent: _onEvent, ...coordinator } = base;
      live.orchestrator = await OrchestratorSession.create({
        orchestratorConfig: { ...coordinator, llm, contextWindow: this.contextWindow(coordinatorModel) },
        workerConfig: this.workerConfig(live, run),
        orchestratorModel: coordinatorModel,
        workerModel: row.options.worker_model ?? row.model,
        maxParallel: row.options.swarm?.max_sessions ?? 4,
        capacity: async () => null,
        store: new SessionStore(this.deps.projects.sessionsDir(live.project.id)),
        sessionId: row.id,
        onEvent: (event) => this.onAgentEvent(live, event),
      });
    }
    const orchestrator = live.orchestrator;
    // The coordinator is the session's agent: its transcript is the session's.
    live.agent = orchestrator.agent;
    live.team = { resolvePermission: (workerId, id, response) => orchestrator.resolvePermission(workerId, id, response), message: (workerId, text) => void orchestrator.messageWorker(workerId, text) };
    live.control = {
      steer: (text) => (orchestrator.isRunning() ? (orchestrator.steer(text), true) : false),
      abort: (reason) => orchestrator.stopAll(reason),
      resolvePermission: (id, response) => orchestrator.resolvePermission(null, id, response),
      resolveQuestion: (id, answer, cancelled) => orchestrator.resolveQuestion(null, id, { answer, cancelled }),
      setPermissionMode: (mode) => (orchestrator.agent.setPermissionMode(mode), true),
    };
    return orchestrator.run(input, { signal });
  }

  /** A message the user writes to one worker of an orchestrator or swarm session. */
  messageWorker(row: SessionRow, workerId: string, text: string): void {
    const live = this.live.get(row.id);
    if (!live?.team) throw new ApiError(409, 'conflict', 'this session has no running team; send the message to the session instead');
    live.team.message(workerId, text);
  }

  /** Deliver a user message: steer the run in progress, or start a new one. */
  async send(row: SessionRow, message: { text: string; images?: { mime_type: string; data: string }[] }, run: RunOptions = {}): Promise<'started' | 'steered'> {
    if (this.stopping) throw new ApiError(503, 'model_unavailable', 'the server is stopping');
    if (row.archived) throw new ApiError(409, 'conflict', 'this session is archived; unarchive it first');
    const revertBusy = () => new ApiError(409, 'conflict', 'the agent\'s file changes are being reverted; try again in a moment');
    if (this.reverting.has(row.id)) throw revertBusy();
    this.requireProjectAccess(row, { credential: false });
    const live = await this.load(row);
    const input: UserInput = { text: message.text, ...(message.images?.length ? { images: message.images.map((image) => ({ mimeType: image.mime_type, data: image.data })) } : {}) };
    live.lastActive = Date.now();
    const budget = live.row.options.token_budget;
    if (budget !== null && live.row.usage.total_tokens >= budget) {
      throw new ApiError(429, 'quota_exceeded', `this session has used its token budget of ${budget} tokens`);
    }
    if (live.running || live.control) {
      if (live.control?.steer(input)) return 'steered';
      if (live.row.state === 'queued' && live.abort && !live.abort.signal.aborted) {
        live.pendingInputs.push(input);
        return 'steered';
      }
      // The run is finishing: let it, then start the next one.
      await live.running;
    }
    // A revert may have started while the session loaded or the last run finished.
    if (this.reverting.has(row.id)) throw revertBusy();
    this.startRun(live, input, run);
    return 'started';
  }

  interrupt(row: SessionRow, reason = 'interrupted by the user'): boolean {
    const live = this.live.get(row.id);
    if (!live || (!live.running && !live.control)) return false;
    this.interruptLive(live, reason);
    return true;
  }

  resolvePermission(row: SessionRow, requestId: string, answer: { decision: 'allow_once' | 'allow' | 'allow_always' | 'deny'; scope?: 'session' | 'persistent'; rule?: string; feedback?: string }): void {
    const live = this.live.get(row.id);
    if (!live?.permissions.has(requestId)) throw notFound('no such pending permission request (it may already be answered)');
    const response: PermissionResponse = {
      decision: answer.decision === 'allow' ? 'allow_once' : answer.decision,
      ...(answer.scope ? { scope: answer.scope } : {}),
      ...(answer.rule ? { rule: answer.rule } : {}),
      ...(answer.feedback ? { feedback: answer.feedback } : {}),
    };
    const worker = live.workerRequests?.get(requestId);
    const resolved = worker ? live.team?.resolvePermission(worker, requestId, response) : live.control?.resolvePermission(requestId, response);
    if (!resolved) throw new ApiError(409, 'conflict', 'the request is no longer waiting');
  }

  resolveQuestion(row: SessionRow, requestId: string, answer: { answer: string | string[]; cancelled: boolean }): void {
    const live = this.live.get(row.id);
    if (!live?.questions.has(requestId)) throw notFound('no such pending question (it may already be answered)');
    if (!live.control?.resolveQuestion(requestId, answer.answer, answer.cancelled)) throw new ApiError(409, 'conflict', 'the question is no longer waiting');
  }

  // ---- fleets: a session whose agent the pool creates and runs ----

  /** Prepare a session for a pool-run agent. The caller passes the returned config to `AgentPool`. */
  async openForPool(row: SessionRow, control: RunControl, priority: PriorityClass): Promise<{ live: Live; config: AgentConfig }> {
    const live = await this.load(row);
    this.capMode(live);
    live.control = control;
    live.interruptReason = null;
    live.usageBase = { ...live.row.usage };
    // `running` only marks the session busy; the pool owns the actual run.
    live.running = new Promise<void>((resolve) => (live.runDone = resolve));
    this.setState(live, 'running', null);
    // A fleet task is titled by its label: no extra model call per task.
    return { live, config: this.agentConfig(live, { priority, autoTitle: false, unattended: true }) };
  }

  async closeFromPool(live: Live, result: RunResult | null, usage: Usage, failure?: string, cancelled = false): Promise<void> {
    live.row.usage = addUsage(live.usageBase, toUsage(usage));
    if (cancelled) live.interruptReason ??= 'cancelled';
    this.finishRun(live, result, failure);
    await this.unload(live.row.id);
  }

  // ---- reading ----

  /**
   * Subscribe to a session's events. `after` replays what the subscriber missed; `undefined` starts from now.
   * The first event is always a snapshot of the session.
   */
  async subscribe(row: SessionRow, after: number | undefined, deliver: Subscriber, onClose: () => void): Promise<() => void> {
    const channel = this.channel(row);
    const queue: AgentStreamEvent[] = [];
    let ready = false;
    const subscriber: Subscriber = (event) => (ready ? deliver(event) : void queue.push(event));
    channel.subscribers.add(subscriber);
    channel.closers.add(onClose);
    const replayed = after === undefined ? null : await channel.replay(after);
    const current = this.row(row.id) ?? row;
    // A cursor older than what the log still holds: say so on the snapshot, then replay from the oldest event kept.
    const truncated = replayed && after !== undefined && replayed.prunedThrough > after ? { replay_truncated_through: replayed.prunedThrough } : {};
    deliver({ seq: current.last_seq, time: Date.now(), session_id: row.id, kind: 'session', session: this.toApi(current), snapshot: true, ...truncated });
    let last = after ?? current.last_seq;
    for (const event of replayed?.events ?? []) {
      deliver(event);
      last = Math.max(last, event.seq);
    }
    for (const event of queue) if (event.seq > last) deliver(event);
    ready = true;
    return () => {
      channel.subscribers.delete(subscriber);
      channel.closers.delete(onClose);
    };
  }

  async transcript(row: SessionRow): Promise<AgentTranscript> {
    const live = this.live.get(row.id);
    if (live?.agent) {
      return { session: this.toApi(live.row), messages: live.agent.getMessages() as unknown as Record<string, unknown>[], todos: live.agent.getTodos() };
    }
    const store = new SessionStore(this.deps.projects.sessionsDir(row.project_id));
    await live?.handle.flush().catch(() => undefined);
    if (!(await store.exists(row.id))) return { session: this.toApi(row), messages: [], todos: [] };
    const loaded = await store.load(row.id);
    return { session: this.toApi(row), messages: loaded.messages as unknown as Record<string, unknown>[], todos: loaded.todos };
  }

  /**
   * The context meter of a session (`GET /api/sessions/{id}/context`): no model call and no loading. A loaded agent
   * reports its estimated split scaled to the last request's measured tokens; an unloaded session reports only its
   * window and compaction point (clients take `used` from the replayed `usage` events).
   */
  async context(principal: Principal, row: SessionRow): Promise<AgentSessionContext> {
    const live = this.live.get(row.id);
    const current = live?.row ?? row;
    const project = live?.project ?? this.deps.projects.get(current.project_id);
    let manages = false;
    try {
      manages = !!project && this.deps.projects.canManage(principal, project);
    } catch {
      manages = false;
    }
    const identity: SessionIdentity = { owner: current.owner, key_id: current.key_id, user_id: current.user_id };
    const limit = live?.agent?.contextWindow ?? this.contextWindow(current.model);
    const report = live?.agent ? await live.agent.contextReport().catch(() => null) : null;
    const cwd = live?.env.cwd ?? null;
    const relative = (path: string): string => (cwd && path.startsWith(`${cwd}/`) ? posix.relative(cwd, path) : path);
    // The servers this session's credential may get (all of them, switched-off ones too, for the project's owner;
    // only enabled shared ones for a key the project is shared with), and only their name, transport and switches:
    // never env, headers, command or URL.
    const forSession = project ? this.managesProject(identity, project) : false;
    const servers = project ? project.mcp_servers.filter((server) => forSession || (server.shared === true && server.enabled !== false)) : [];
    const status = new Map((live?.mcp?.status() ?? []).map((entry) => [entry.name, entry]));
    const connectors: ContextConnector[] = servers.map((server) => {
      const known = status.get(server.name);
      return {
        name: server.name,
        transport: server.transport,
        enabled: server.enabled !== false,
        shared: server.shared === true,
        state: server.enabled === false ? 'disabled' : known ? known.state : 'not_started',
        tools: known?.toolCount ?? 0,
        error: manages ? (known?.error ?? null) : null,
      };
    });
    const parts = report?.parts.map((part) => ({ key: part.key, tokens: part.tokens, estimated: true })) ?? [];
    return {
      session_id: current.id,
      loaded: report !== null,
      model: current.model,
      used: report ? report.used : null,
      limit,
      compact_at: report ? report.compactAt : compactionPoint(limit),
      measured: report?.measured ?? false,
      breakdown: parts,
      tools: (report?.tools ?? []).map((tool) => {
        const server = tool.mcp ? (/^mcp__(.+?)__/.exec(tool.name)?.[1] ?? null) : null;
        return { name: tool.name, source: tool.mcp ? ('mcp' as const) : ('builtin' as const), server, tokens: tool.tokens };
      }),
      instruction_files: (report?.instructionFiles ?? []).map((file) => ({ path: relative(file.path), tokens: file.tokens, truncated: file.truncated })),
      memory: { tokens: report?.memory.tokens ?? 0, entries: report?.memory.lines ?? 0 },
      skills: report?.skills ?? [],
      environment: {
        project: { id: current.project_id, name: project?.name ?? '' },
        cwd,
        git: project ? await this.gitInfo(project) : null,
        sandbox: this.toApi(current).sandbox,
        permission_mode: current.permission_mode,
        max_mode: this.planCap(identity),
      },
      connectors,
    };
  }

  /** Branch and commit of a project that is a git checkout (read from `.git`, no git process); null otherwise. */
  private async gitInfo(project: ProjectRow): Promise<AgentSessionContext['environment']['git']> {
    const dir = this.deps.projects.dir(project.id);
    let head: string;
    try {
      head = (await fs.readFile(join(dir, '.git', 'HEAD'), 'utf8')).trim();
    } catch {
      return null;
    }
    const ref = /^ref: (refs\/heads\/(.+))$/.exec(head);
    let commit: string | null = ref ? null : /^[0-9a-f]{40,64}$/.test(head) ? head : null;
    if (ref) {
      commit = await fs.readFile(join(dir, '.git', ref[1]!), 'utf8').then((text) => text.trim().slice(0, 64), () => null);
      if (!commit) {
        // A fresh clone keeps its refs in packed-refs.
        const packed = await fs.readFile(join(dir, '.git', 'packed-refs'), 'utf8').catch(() => '');
        commit = packed.split('\n').find((line) => line.endsWith(` ${ref[1]}`))?.split(' ')[0] ?? null;
      }
    }
    let remote: string | null = null;
    if (project.origin.type === 'git') {
      try {
        const url = new URL(project.origin.url);
        url.username = '';
        url.password = '';
        remote = url.toString();
      } catch {
        remote = null;
      }
    }
    return { branch: ref ? ref[2]! : null, commit: commit && /^[0-9a-f]+$/.test(commit) ? commit : null, remote };
  }

  // ---- changing ----

  async patch(principal: Principal, row: SessionRow, patch: { title?: string; archived?: boolean; permission_mode?: AgentPermissionMode }): Promise<SessionRow> {
    const live = this.live.get(row.id);
    const target = live?.row ?? row;
    if (patch.permission_mode !== undefined) {
      const cap = maxModeFor(this.deps.config(), principal);
      if (!modeAllowed(patch.permission_mode, cap)) throw new ApiError(403, 'forbidden', `permission mode "${patch.permission_mode}" is not allowed for this credential; the highest it may use is "${cap}"`);
      target.permission_mode = patch.permission_mode;
      // A session's own agent, or the agent a fleet's pool runs for it (reached through the run control). A fleet
      // task whose agent does not exist yet gets the mode with its first event (`onAgentEvent`).
      if (live?.agent) live.agent.setPermissionMode(patch.permission_mode);
      else if (live?.control) live.pendingMode = live.control.setPermissionMode(patch.permission_mode) ? null : patch.permission_mode;
    }
    if (patch.title !== undefined) {
      target.title = patch.title;
      if (live) await live.handle.updateMeta({ title: patch.title, titleFinal: true }).catch(() => undefined);
      else await new SessionStore(this.deps.projects.sessionsDir(row.project_id)).rename(row.id, patch.title).catch(() => undefined);
    }
    if (patch.archived !== undefined) {
      if (patch.archived && ACTIVE_STATES.includes(target.state)) throw new ApiError(409, 'conflict', 'interrupt the session before archiving it');
      target.archived = patch.archived;
    }
    target.updated_at = nowS();
    this.deps.store.saveSession(target);
    this.publishSession(target);
    if (patch.archived) await this.unload(row.id);
    return target;
  }

  async delete(row: SessionRow): Promise<void> {
    const live = this.live.get(row.id);
    if (live) {
      if (live.running || live.control) this.interruptLive(live, 'the session was deleted');
      await Promise.race([live.running ?? Promise.resolve(), new Promise((resolve) => setTimeout(resolve, 3000))]);
      this.ending.add(row.id);
      try {
        await this.unload(row.id);
      } finally {
        this.ending.delete(row.id);
      }
    }
    const channel = this.channel(row);
    await channel.flush();
    channel.close();
    this.channels.delete(row.id);
    const dir = this.deps.projects.sessionsDir(row.project_id);
    await fs.rm(join(dir, `${row.id}.jsonl`), { force: true });
    await fs.rm(checkpointDirFor(join(dir, `${row.id}.jsonl`)), { recursive: true, force: true }).catch(() => undefined);
    await channel.log.remove().catch(() => undefined);
    this.deps.store.deleteSession(row.id);
  }

  /**
   * Undo for agent file edits (docs/AGENT-UNDO.md): the session's checkpoint store, or null for an incognito
   * session (nothing of it is kept). Reading the list needs no loaded session.
   */
  checkpointStore(row: SessionRow): CheckpointStore | null {
    if (row.options.incognito) return null;
    return CheckpointStore.forSessionFile(join(this.deps.projects.sessionsDir(row.project_id), `${row.id}.jsonl`));
  }

  /** The project folder of a session (checkpoint paths are shown relative to it). */
  projectDir(row: SessionRow): string {
    return this.deps.projects.dir(row.project_id);
  }

  /**
   * Run `work` with the session's sandboxed environment while no run can start. Refused while the agent works:
   * the user must wait for it or stop it first.
   */
  async withIdleEnvironment<T>(row: SessionRow, work: (env: SandboxedEnvironment) => Promise<T>): Promise<T> {
    const busy = (live: Live | undefined) => !!live && (!!live.running || !!live.control || ACTIVE_STATES.includes(live.row.state));
    if (busy(this.live.get(row.id)) || ACTIVE_STATES.includes(row.state)) throw new ApiError(409, 'conflict', 'the agent is working; wait for it to finish or stop it first');
    if (this.reverting.has(row.id)) throw new ApiError(409, 'conflict', 'a revert is already in progress');
    this.requireProjectAccess(row);
    this.reverting.add(row.id);
    try {
      const live = await this.load(row);
      if (busy(live)) throw new ApiError(409, 'conflict', 'the agent is working; wait for it to finish or stop it first');
      live.lastActive = Date.now();
      return await work(live.env);
    } finally {
      this.reverting.delete(row.id);
    }
  }

  /** Counts for the monitor. */
  stats(): { running: number; waiting: number; awaitingPermission: number } {
    let running = 0;
    let waiting = 0;
    let awaitingPermission = 0;
    for (const live of this.live.values()) {
      if (live.row.state === 'running') running += 1;
      else if (live.row.state === 'queued') waiting += 1;
      else if (live.row.state === 'awaiting_permission' || live.row.state === 'awaiting_input') awaitingPermission += 1;
    }
    return { running, waiting, awaitingPermission };
  }
}

export type LiveSession = Live;

/** `web_fetch` backed by the server's guarded fetch (the same code as `POST /v1/tools/web-fetch`). */
function serverWebFetchTool(webTools: WebTools) {
  return defineTool({
    name: 'web_fetch',
    description: 'Fetch a public web page (http/https GET) and return its text. Cannot reach localhost or private network addresses.',
    schema: z.object({
      url: z.string().min(1).describe('Full URL including https://'),
      format: z.enum(['markdown', 'text', 'raw']).optional().describe('text (default) or raw (unconverted body)'),
      max_chars: z.number().int().min(500).optional().describe('Max characters to return'),
    }),
    aliases: { uri: 'url', link: 'url', href: 'url' },
    risk: 'network',
    concurrencySafe: true,
    summarize: (args) => `Fetch ${args.url.slice(0, 200)}`,
    permission: (args) => ({ url: /^[a-z][a-z0-9+.-]*:\/\//i.test(args.url) ? args.url : `https://${args.url}` }),
    async execute(args, ctx) {
      const url = /^[a-z][a-z0-9+.-]*:\/\//i.test(args.url) ? args.url : `https://${args.url}`;
      try {
        const page = await webTools.fetchPage({ url, format: args.format === 'raw' ? 'raw' : 'text' });
        const max = Math.min(args.max_chars ?? ctx.maxOutputChars, ctx.maxOutputChars);
        const text = page.text.length > max ? `${page.text.slice(0, max)}\n[... cut at ${max} characters]` : page.text;
        return { content: `URL: ${page.url}\nStatus: ${page.status}${page.truncated ? '\nNote: the body was larger than the server limit and was cut.' : ''}\n\n${text.trim() || '(empty response body)'}`, isError: page.status >= 400, meta: { status: page.status, url: page.url } };
      } catch (error) {
        if ((error as { name?: string } | null)?.name === 'AbortError') throw error;
        return { isError: true, content: `Fetch failed: ${errorMessage(error)}` };
      }
    },
  });
}
