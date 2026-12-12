import nodePath from 'node:path';
import type { Environment, PlatformInfo } from '../env/types.js';
import type {
  AskUserResponse,
  HarnessEvent,
  HarnessEventListener,
  HarnessEventPayload,
  PermissionRequest,
  PermissionResponse,
} from '../events.js';
import { LlmClient, LlmError, type LlmConfig, type LlmResponse } from '../llm/client.js';
import type { McpManager } from '../mcp/manager.js';
import { loadProjectInstructions } from '../memory/instructions.js';
import { MemoryStore } from '../memory/store.js';
import type { SessionRecall } from '../memory/recall.js';
import type { EmbeddingSearch } from '../memory/embeddings.js';
import { PermissionEngine, alwaysAllowRule, type PermissionEngineOptions, type PermissionQuery } from '../permissions/engine.js';
import { FilePermissionStore } from '../permissions/store.js';
import { reviewAction, type PermissionReviewerOptions } from '../permissions/reviewer.js';
import { SessionStore, type SessionHandle } from '../session/store.js';
import { CheckpointStore, type CheckpointRecorder, type RevertReport } from '../checkpoints/store.js';
import { INCOGNITO_AGENT_NOTE, mergeAgentProfiles, profileAllowsTool, profilePermissionMode, type AgentProfile } from '@moonpie/shared';
import { createAgentTool, createBatchTool, isDelegationTool } from '../tools/misc-tools.js';
import { SkillRegistry, builtinSkillSource, type SkillSource } from '../skills/registry.js';
import { prepareArgs, toolParameters } from '../tools/args.js';
import type { ComputerController, ComputerOptions } from '../tools/computer.js';
import { createDefaultRegistry } from '../tools/index.js';
import type { ToolRegistry } from '../tools/registry.js';
import { isConcurrencySafe, toolRisk, type SubagentRequest, type SubagentResult, type Tool, type ToolContext, type ToolResult, type ToolServices } from '../tools/types.js';
import { createServerWebSearch, type WebSearchProvider } from '../tools/web-search.js';
import type { Notifier, Scheduler } from '../tools/notify-schedule.js';
import type { WebFetchOptions } from '../net/fetch.js';
import {
  addUsage,
  emptyUsage,
  messageText,
  type AgentStatus,
  type AssistantMessage,
  type ChatMessage,
  type ContentPart,
  type ImageData,
  type PermissionMode,
  type TodoItem,
  type ToolCall,
  type ToolMessage,
  type TranscriptMessage,
  type Usage,
  type UserMessage,
} from '../types.js';
import { AbortError, Semaphore, errorMessage, isAbortError, reasonText } from '../util/async.js';
import { envFs, localFs } from '../util/fsx.js';
import { newId } from '../util/ids.js';
import { clip, estimateTokens, truncateMiddle } from '../util/truncate.js';
import { EXIT_PLAN_TOOL, exitPlanTool } from '../plan/exit-plan.js';
import { clampMode } from '../plan/protocol.js';
import { InteractionBroker, type AskUserHandler, type PermissionHandler } from './broker.js';
import {
  MEMORY_SAVE_INSTRUCTIONS,
  MEMORY_SAVE_SYSTEM_PROMPT,
  SUMMARY_INSTRUCTIONS,
  SUMMARY_SYSTEM_PROMPT,
  buildSummaryMessage,
  chooseCompactionCut,
  estimateMessageTokens,
  estimateTranscriptTokens,
  mechanicalSummary,
  renderForSummary,
  truncateOldToolResults,
  compactionPoint,
  estimateContextParts,
  estimateToolSpecTokens,
  scaleContextParts,
  type AgentContextReport,
} from './context.js';
import { buildSystemPrompt, skillList } from './prompt.js';
import { HookRunner } from '../hooks/runner.js';
import type { HookSpec } from '../hooks/types.js';

/** The real path of `abs`, or of its nearest existing ancestor with the rest appended; undefined when nothing resolves. */
async function nearestRealPath(env: Environment, abs: string): Promise<string | undefined> {
  let dir = abs;
  const rest: string[] = [];
  for (let i = 0; i < 64; i++) {
    try {
      const real = await env.realpath(dir);
      return rest.length ? env.path.join(real, ...rest.reverse()) : real;
    } catch {
      const parent = env.path.dirname(dir);
      if (parent === dir) return undefined;
      rest.push(env.path.basename(dir));
      dir = parent;
    }
  }
  return undefined;
}

const HOOK_MODE_RANK: Record<PermissionMode, number> = { plan: -1, ask: 0, auto: 1, bypass: 2 };

export interface UserInput {
  text: string;
  /** Images to attach: inline data or a path readable in the environment. */
  images?: (ImageData | { path: string })[];
}

export interface CompactionConfig {
  /** Set false to never compact automatically. */
  enabled?: boolean;
  /** Compact when the context estimate exceeds this fraction of the window. Default 0.75. */
  threshold?: number;
  /** Fraction of the window that recent messages may occupy after compaction. Default 0.3. */
  keepRecentFraction?: number;
  /** Tool results older than this many messages are shortened first. Default 8. */
  keepRecentMessages?: number;
  /** Size old tool results are shortened to. Default 1500 characters. */
  maxOldToolResultChars?: number;
}

export interface SubagentConfig {
  /** Max nesting. 0 disables sub-agents. Default 2. */
  maxDepth?: number;
  /** Default: half of the parent's maxTurns, at least 10; no limit when the parent has none. */
  maxTurns?: number;
  /** Max sub-agents running at once for one `batch` call. Default 4. */
  concurrency?: number;
}

export interface LoopDetectionConfig {
  /** Add a corrective note once an identical call has been made this many turns in a row. Default 2. */
  nudgeAfter?: number;
  /** Stop the run once an identical failing call has been made this many turns in a row. Default 6. */
  abortAfter?: number;
}

export interface AgentConfig {
  llm: LlmClient | LlmConfig;
  env: Environment;
  /** Directory the agent may freely work in. Default: `env.cwd`. */
  workspaceRoot?: string;
  /** Harness data directory on this machine (global memory, skills, saved permissions). */
  dataDir?: string;
  permissionMode?: PermissionMode;
  /** A ready engine (shared across agents), or options to build one for `env`. */
  permissions?: PermissionEngine | Omit<PermissionEngineOptions, 'workspaceRoots' | 'os' | 'home' | 'pathApi' | 'shell'>;
  /** Tool registry. Default: all built-in tools. */
  tools?: ToolRegistry;
  /** Additional tools registered on top of the defaults. */
  extraTools?: Tool[];
  disabledTools?: string[];
  /** Replaces the identity paragraph of the system prompt. */
  systemPrompt?: string;
  appendSystemPrompt?: string;
  /** Max assistant turns per `run`. 0 or unset: no limit. */
  maxTurns?: number;
  /** Context window of the model in tokens. Default 32768. */
  contextWindow?: number;
  compaction?: CompactionConfig;
  /** Hard cap on any tool result. Default scales with the context window (at most 24,000 characters). */
  maxToolOutputChars?: number;
  /** Memory store, or false to disable. Default: built from `dataDir` and the workspace. */
  memory?: MemoryStore | false;
  /**
   * Before compaction summarises old messages, give the model one turn with only the memory tool to save durable facts
   * from them (docs/MEMORY-RECALL.md). Default on. Skipped without memory, in incognito and plan mode, for sub-agents,
   * and when the permission mode would ask before a memory write (it never prompts).
   */
  memorySaveBeforeCompaction?: boolean | { timeoutMs?: number; maxWrites?: number };
  /** Search of past sessions for the memory tool's `recall` action (docs/MEMORY-RECALL.md). Without it there is no recall. */
  sessionRecall?: SessionRecall;
  /** Optional embedding search for the memory store this agent builds (MEM-03 step 2). Ignored when `memory` is given. */
  memoryEmbeddings?: EmbeddingSearch;
  /** Skill registry, or false to disable. Default: built-in + dataDir + project + `skillDirs`. */
  skills?: SkillRegistry | false;
  /** Extra skill directories on the harness host. */
  skillDirs?: string[];
  mcp?: McpManager;
  /**
   * Which MCP tools (`mcp__<server>__<tool>`) this agent may use: names or globs (`mcp__github__*`). Every other MCP
   * tool is disabled, including ones a server adds after it reconnects. Default: all of them.
   */
  mcpAllowedTools?: string[];
  computer?: ComputerController;
  computerOptions?: ComputerOptions;
  webSearch?: WebSearchProvider;
  /** Moon-Pie server base URL; enables the default web search provider. */
  serverBaseUrl?: string;
  serverApiKey?: string;
  webFetch?: WebFetchOptions;
  /**
   * Messages the owner on their linked chats (`notify_me`, e.g. `createServerNotifier`). Without it the tool is hidden.
   * Incognito sessions never get it.
   */
  notifier?: Notifier;
  /**
   * Stores scheduled tasks for the owner (`schedule_task`). Without it the tool is hidden. Incognito sessions never get
   * it; hosts leave it out for unattended runs (a scheduled run must not schedule more runs).
   */
  scheduler?: Scheduler;
  /** Persist the transcript to this session. */
  session?: SessionHandle;
  /**
   * Incognito (docs/INCOGNITO.md): nothing of the session is kept. The transcript is not written (a `session` with a
   * file is ignored; pass `SessionStore.ephemeral` or none), memory is read-only (writes are refused with a clear
   * message), no title is made from the first prompt, "always allow" answers last for this session only, and the
   * model is told so. Sub-agents inherit it.
   */
  incognito?: boolean;
  /**
   * Undo for file edits (docs/AGENT-UNDO.md): the store the file tools save originals in, or false for none.
   * Default: `<session file>.checkpoints/` next to a session that is written to disk; none for incognito sessions,
   * sessions without a file and sub-agents (they record into their parent's turn).
   */
  checkpoints?: CheckpointStore | false;
  /** Ask the model for a session title after the first run. Default true when a session is set. */
  autoTitle?: boolean;
  onEvent?: HarnessEventListener;
  onPermissionRequest?: PermissionHandler;
  onAskUser?: AskUserHandler;
  /**
   * How long an approval or question answered by id (`resolvePermission` / `resolveAskUser`) may wait, in ms. When it
   * runs out the approval is denied and the question cancelled, and the run carries on. Unset or 0: wait until
   * answered or aborted. `DEFAULT_INTERACTION_TIMEOUT_MS` (1 hour) matches the server. Callbacks are not timed.
   */
  interactionTimeoutMs?: number;
  subagents?: SubagentConfig;
  /**
   * Named sub-agent profiles the `agent` and `batch` tools can target (docs/AGENT-PROFILES.md). They are added to the
   * built-ins (reviewer, researcher, coder); one with a built-in's name replaces it. A profile only narrows what the
   * parent has: tools outside the parent's set stay off and the permission mode is never above the parent's.
   */
  agentProfiles?: AgentProfile[];
  /** Offer the built-in profiles. Default true. */
  builtinAgentProfiles?: boolean;
  /** Context window of another model (for a profile that names its own model). Default: this agent's window. */
  contextWindowFor?: (model: string) => number | undefined;
  loopDetection?: LoopDetectionConfig;
  /** Extra request fields for summary/title calls (e.g. to switch off thinking). */
  auxiliaryRequestBody?: Record<string, unknown>;
  /**
   * Auto mode's reviewer: a model decides calls that would otherwise ask in Auto mode (only those the permission
   * engine marks `reviewable`). It lets a call run or hands it to the person; it never denies. `llm` picks another
   * model (default: this agent's). Sub-agents use the top agent's reviewer.
   */
  permissionReviewer?: PermissionReviewerOptions & { llm?: LlmClient | LlmConfig };
  id?: string;
  /** Start with an existing transcript (resume). */
  initialMessages?: TranscriptMessage[];
  initialTodos?: TodoItem[];
  /** Max read-only tool calls executed at once. Default 8. */
  toolConcurrency?: number;
  /**
   * User-configured hooks (docs/HOOKS.md): commands run before/after tool calls, when a session starts and when a
   * run ends. They run through `env` in the workspace root, only while the `bash` tool is enabled, and never when a
   * deny rule or the protected-paths list blocks the command. Hosts load them from their own settings only.
   */
  hooks?: HookSpec[];
  /**
   * The lowest permission mode in which `hooks` run (`'auto'`: skipped in `plan` and `ask`). A host sets this when
   * the hooks were written by someone other than the person driving the session, so a hook command never runs
   * without approval for a session that has to ask before running commands. Default: hooks run in every mode.
   */
  hooksMinMode?: 'auto' | 'bypass';
  /** How often failing `run_end` hooks may send the model back to work in one run. Default 3. */
  maxHookContinuations?: number;
  /**
   * Plan mode (`permissionMode: 'plan'`, docs/PLAN-MODE.md). `maxMode`: the highest mode an approved plan may switch
   * to (the host's policy cap; default no cap). `approval: false` for unattended runs: nobody can approve, so
   * `exit_plan` tells the model to give the plan as its final answer. Default true.
   */
  plan?: { maxMode?: PermissionMode; approval?: boolean };
}

export type RunStatus = 'completed' | 'max_turns' | 'aborted' | 'error';

export interface RunResult {
  status: RunStatus;
  /** Text of the last assistant message. */
  finalText: string;
  /** Assistant turns taken in this run. */
  turns: number;
  /** Usage of this run, including sub-agents. */
  usage: Usage;
  error?: { message: string; code: string };
}

interface ParentLink {
  agent: Agent;
  depth: number;
  broker: InteractionBroker;
  /** Profile this sub-agent was started with. */
  profile?: AgentProfile;
}

interface PreparedCall {
  call: ToolCall;
  index: number;
  tool?: Tool;
  args?: Record<string, unknown>;
  /** Result decided before execution (validation failure, unknown tool). */
  early?: { result: ToolResult; outcome: 'invalid_args' | 'unknown_tool' };
  signature: string;
}

interface CallOutcome {
  result: ToolResult;
  outcome: 'ok' | 'error' | 'denied' | 'invalid_args' | 'unknown_tool' | 'aborted';
  durationMs: number;
}

const DEFAULT_CONTEXT_WINDOW = 32_768;

/**
 * One agent: a transcript, a tool registry and a loop that streams the model,
 * runs the tools it asks for and feeds the results back until it stops.
 */
export class Agent {
  readonly id: string;
  readonly env: Environment;
  readonly llm: LlmClient;
  readonly tools: ToolRegistry;
  readonly depth: number;

  private readonly config: AgentConfig;
  private readonly parent?: ParentLink;
  /** Sub-agent profiles the `agent` / `batch` tools offer (built-ins merged with `config.agentProfiles`). */
  private readonly profiles: AgentProfile[];
  private readonly broker: InteractionBroker;
  private readonly listeners = new Set<HarnessEventListener>();
  private readonly messages: TranscriptMessage[];
  private todos: TodoItem[];
  private status: AgentStatus = 'idle';
  private seq = 0;

  private permissionEngine: PermissionEngine | null = null;
  /** This agent registered `exit_plan` and switches it with the mode. */
  private planToolOwned = false;
  private memory: MemoryStore | null = null;
  private skills: SkillRegistry | null = null;
  private platformInfo: PlatformInfo | null = null;
  private initPromise: Promise<void> | null = null;
  private systemPrompt = '';
  /** What went into the system prompt last time: measured by `contextReport()`. */
  private promptParts: { memoryIndex: string; instructions: { path: string; content: string; truncated: boolean }[]; skillsText: string } = { memoryIndex: '', instructions: [], skillsText: '' };
  /**
   * The first user message of this agent: ranks a memory index too large to give whole. Kept for later runs so the
   * system prompt (and the model's prompt cache) stays the same through the session.
   */
  private memoryHint = '';
  private detachMcp?: () => void;
  private hookRunner: HookRunner | null = null;
  /** Output of `session_start` hooks, added to the system prompt; null until they ran. */
  private hookContext: string[] | null = null;

  private running = false;
  private controller: AbortController | null = null;
  private readonly steerQueue: UserInput[] = [];
  private readonly toolState = new Map<string, unknown>();
  /** Shared with sub-agents through `rootAgent()` (ToolContext.sessionState). */
  private readonly sessionToolState = new Map<string, unknown>();
  private readonly background = new Set<Promise<unknown>>();

  private ownUsage: Usage = emptyUsage();
  private childUsage: Usage = emptyUsage();
  /** Prompt+completion tokens of the latest response and the transcript length at that time. */
  private lastKnown: { tokens: number; messageCount: number } | null = null;
  private readonly callHistory = new Map<string, { count: number; turn: number; failed: boolean }>();
  private turnCounter = 0;
  private readonly checkpointStore: CheckpointStore | null;
  /** The recorder of the run in progress (one turn = one user message and its answer). */
  private checkpointRecorder: CheckpointRecorder | null = null;
  /** A revert is changing files: no run may start meanwhile. */
  private reverting = false;

  constructor(config: AgentConfig, parent?: ParentLink) {
    // Incognito: a session handle that would write a transcript file is swapped for one that writes nothing.
    if (config.incognito && config.session && !config.session.ephemeral) {
      const meta = config.session.meta;
      config = { ...config, session: SessionStore.ephemeral({ id: meta.id, cwd: meta.cwd, envId: meta.envId, model: meta.model }) };
    }
    this.config = config;
    this.parent = parent;
    this.depth = parent?.depth ?? 0;
    this.id = config.id ?? newId(parent ? 'sub' : 'agt');
    this.env = config.env;
    this.llm = config.llm instanceof LlmClient ? config.llm : new LlmClient(config.llm);
    // Own copy: enabling/disabling tools on one agent must not affect others sharing the registry.
    this.tools = config.tools ? config.tools.clone() : createDefaultRegistry();
    for (const t of config.extraTools ?? []) this.tools.register(t);
    // exit_plan belongs to plan mode: registered for the top-level agent, offered only while the mode is plan.
    if (!parent && !(config.disabledTools ?? []).includes(EXIT_PLAN_TOOL)) {
      this.tools.register(exitPlanTool);
      this.planToolOwned = true;
    }
    if (parent) this.tools.disable(EXIT_PLAN_TOOL);
    for (const name of config.disabledTools ?? []) this.tools.disable(name);
    this.syncPlanTool(config.permissionMode ?? 'ask');
    this.profiles = mergeAgentProfiles(config.agentProfiles ?? [], { builtins: config.builtinAgentProfiles });
    this.describeProfilesInTools();
    this.broker = parent?.broker ?? new InteractionBroker(config.onPermissionRequest, config.onAskUser, { timeoutMs: config.interactionTimeoutMs });
    this.messages = [...(config.initialMessages ?? [])];
    this.todos = [...(config.initialTodos ?? [])];
    if (config.onEvent) this.listeners.add(config.onEvent);
    if (config.permissions instanceof PermissionEngine) this.permissionEngine = config.permissions;
    const session = config.session;
    this.checkpointStore =
      config.incognito || config.checkpoints === false || parent
        ? null
        : config.checkpoints instanceof CheckpointStore
          ? config.checkpoints
          : session && !session.ephemeral
            ? CheckpointStore.forSessionFile(session.filePath)
            : null;
  }

  // ------------------------------------------------------------------ public API

  /** Subscribe to events from this agent and its sub-agents. Returns an unsubscribe function. */
  on(listener: HarnessEventListener): () => void {
    this.listeners.add(listener);
    return () => this.listeners.delete(listener);
  }

  getStatus(): AgentStatus {
    return this.status;
  }

  isRunning(): boolean {
    return this.running;
  }

  /** Copy of the transcript (without the system prompt). */
  getMessages(): TranscriptMessage[] {
    return this.messages.map((m) => ({ ...m }));
  }

  getTodos(): TodoItem[] {
    return this.todos.map((t) => ({ ...t }));
  }

  /** Usage of this agent alone. */
  getUsage(): Usage {
    return { ...this.ownUsage };
  }

  /** Usage including every sub-agent it spawned. */
  getTotalUsage(): Usage {
    return addUsage(this.ownUsage, this.childUsage);
  }

  get contextWindow(): number {
    return this.config.contextWindow ?? DEFAULT_CONTEXT_WINDOW;
  }

  get sessionId(): string | undefined {
    return this.config.session?.id ?? this.parent?.agent.sessionId;
  }

  /** The system prompt as last assembled (empty before the first run). */
  getSystemPrompt(): string {
    return this.systemPrompt;
  }

  /** Sub-agent profiles this agent offers to the `agent` and `batch` tools. */
  getAgentProfiles(): AgentProfile[] {
    return this.profiles.map((p) => ({ ...p, ...(p.tools ? { tools: [...p.tools] } : {}) }));
  }

  /** Profile this agent runs with, when it is a sub-agent started with one. */
  get profile(): AgentProfile | undefined {
    return this.parent?.profile;
  }

  /**
   * The permission mode tool calls of this agent are checked in: the shared engine's mode for the main agent, capped
   * by every profile on the way down for a sub-agent (a profile never raises it).
   */
  effectivePermissionMode(): PermissionMode {
    if (!this.parent) return this.permissionEngine?.getMode() ?? this.config.permissionMode ?? 'ask';
    const base = this.parent.agent.effectivePermissionMode();
    return this.parent.profile ? profilePermissionMode(this.parent.profile, base) : base;
  }

  /** The read-only profile this agent or an ancestor runs with, if any. */
  private readOnlyProfile(): string | null {
    if (!this.parent) return null;
    if (this.parent.profile?.permission_mode === 'read-only') return this.parent.profile.name;
    return this.parent.agent.readOnlyProfile();
  }

  /** Swap the built-in `agent` / `batch` tools for ones whose description lists this agent's profiles. */
  private describeProfilesInTools(): void {
    const info = this.profiles.map((p) => ({ name: p.name, description: p.description }));
    for (const [name, make] of [['agent', createAgentTool], ['batch', createBatchTool]] as const) {
      if (!this.tools.has(name)) continue;
      const enabled = this.tools.isEnabled(name);
      if (!enabled) this.tools.enable(name);
      const current = this.tools.get(name);
      if (isDelegationTool(current)) this.tools.register(make(info));
      if (!enabled) this.tools.disable(name);
    }
  }

  /** Permission engine in use (available after `ready()`). */
  get permissions(): PermissionEngine {
    if (!this.permissionEngine) throw new Error('Agent is not initialised yet; await agent.ready() first');
    return this.permissionEngine;
  }

  /** Finish asynchronous setup (platform probe, permissions, memory, skills). Called by `run` automatically. */
  ready(): Promise<void> {
    this.initPromise ??= this.init();
    return this.initPromise;
  }

  setPermissionMode(mode: PermissionMode): void {
    if (this.permissionEngine) {
      this.permissionEngine.setMode(mode);
      this.emit({ type: 'permission_mode_changed', mode });
    } else {
      this.config.permissionMode = mode;
    }
    this.syncPlanTool(mode);
  }

  /** Current permission mode (before `ready()`: the configured one). */
  getPermissionMode(): PermissionMode {
    return this.permissionEngine?.getMode() ?? this.config.permissionMode ?? 'ask';
  }

  /** Offer `exit_plan` exactly while the mode is plan (when this agent registered it). */
  private syncPlanTool(mode: PermissionMode): void {
    if (this.planToolOwned) this.tools.setEnabled(EXIT_PLAN_TOOL, mode === 'plan');
  }

  /** Answer a pending `permission_requested` event (when no callback was configured). */
  resolvePermission(requestId: string, response: PermissionResponse): boolean {
    return this.broker.resolvePermission(requestId, response);
  }

  /** Answer a pending `ask_user` event (when no callback was configured). */
  resolveAskUser(requestId: string, response: AskUserResponse): boolean {
    return this.broker.resolveAskUser(requestId, response);
  }

  /**
   * Queue a user message. While a run is in progress it is delivered before
   * the next model request; otherwise it is prepended to the next run.
   */
  steer(input: string | UserInput): void {
    this.steerQueue.push(typeof input === 'string' ? { text: input } : input);
  }

  /**
   * Add a turn that was answered outside this agent's loop (a swarm or an orchestrator fallback did the work) so the
   * conversation continues from it: an optional user message, then the assistant's answer. Emits the same
   * `user_message` / `message_done` events a run would. Not while a run is in progress.
   */
  recordExchange(userText: string | null, assistantText: string): void {
    if (this.running) throw new Error('recordExchange: the agent is running');
    if (userText !== null) {
      const user: UserMessage = { role: 'user', content: userText };
      this.push(user);
      this.emit({ type: 'user_message', messageId: String(user.meta!.id), text: userText, imageCount: 0, steered: false });
    }
    const message: AssistantMessage = { role: 'assistant', content: assistantText, meta: { synthetic: 'summary' } };
    this.push(message);
    this.emit({ type: 'message_done', messageId: String(message.meta!.id), message: { ...message }, finishReason: 'stop', interrupted: false });
  }

  /** Stop the current run. Safe to call at any time; the transcript stays consistent. */
  abort(reason = 'Interrupted by user'): void {
    this.controller?.abort(reason);
  }

  /** Wait for background work (session writes, title generation). */
  async idle(): Promise<void> {
    while (this.background.size > 0) await Promise.allSettled([...this.background]);
    await this.config.session?.flush().catch(() => {});
  }

  /** Release what this agent owns. Does not dispose the environment or the LLM client. */
  async dispose(): Promise<void> {
    this.abort('Agent disposed');
    this.detachMcp?.();
    await this.idle();
  }

  // ---------------------------------------------------------------------- events

  private emit(payload: HarnessEventPayload): void {
    const root = this.parent ? this.rootAgent() : this;
    const event = {
      id: newId('evt'),
      seq: ++this.seq,
      ts: Date.now(),
      agentId: this.id,
      ...(this.parent ? { parentAgentId: this.parent.agent.id } : {}),
      rootAgentId: root.id,
      ...(this.sessionId ? { sessionId: this.sessionId } : {}),
      ...payload,
    } as HarnessEvent;
    this.dispatch(event);
  }

  private rootAgent(): Agent {
    let a: Agent = this;
    while (a.parent) a = a.parent.agent;
    return a;
  }

  /** Deliver an event to this agent's listeners and bubble it to the parent. */
  private dispatch(event: HarnessEvent): void {
    for (const l of this.listeners) {
      try {
        l(event);
      } catch {
        // A broken listener must never break the agent loop.
      }
    }
    this.parent?.agent.dispatch(event);
  }

  private setStatus(status: AgentStatus, detail?: string): void {
    if (status === this.status) return;
    const previous = this.status;
    this.status = status;
    this.emit({ type: 'status_changed', status, previous, ...(detail ? { detail } : {}) });
  }

  // ------------------------------------------------------------------------ init

  private async init(): Promise<void> {
    const env = this.env;
    this.platformInfo = await env.platform();
    const workspaceRoot = this.config.workspaceRoot ?? env.cwd;
    const dataDir = this.config.dataDir;

    if (!this.permissionEngine) {
      const opts = (this.config.permissions ?? {}) as Omit<PermissionEngineOptions, 'workspaceRoots' | 'os' | 'home' | 'pathApi' | 'shell'>;
      this.permissionEngine = await PermissionEngine.forEnvironment(env, {
        ...opts,
        mode: opts.mode ?? this.config.permissionMode ?? 'ask',
        workspaceRoots: [workspaceRoot],
        store: opts.store ?? (dataDir ? new FilePermissionStore(nodePath.join(dataDir, 'permissions.json')) : undefined),
      });
    } else {
      await this.permissionEngine.loadPersisted();
    }
    this.syncPlanTool(this.permissionEngine.getMode());

    if (this.config.memory === false) this.memory = null;
    else if (this.config.memory) this.memory = this.config.memory;
    else {
      this.memory = new MemoryStore({
        ...(dataDir ? { global: { fs: localFs, dir: nodePath.join(dataDir, 'memory') } } : {}),
        project: { fs: envFs(env), dir: env.path.join(workspaceRoot, '.moonpie', 'memory') },
        ...(this.config.memoryEmbeddings ? { embeddings: this.config.memoryEmbeddings } : {}),
      });
    }

    if (this.config.skills === false) this.skills = null;
    else if (this.config.skills) this.skills = this.config.skills;
    else {
      const sources: SkillSource[] = [builtinSkillSource()];
      for (const dir of this.config.skillDirs ?? []) sources.push({ fs: localFs, dir, origin: 'host' });
      if (dataDir) sources.push({ fs: localFs, dir: nodePath.join(dataDir, 'skills'), origin: 'global' });
      sources.push({ fs: envFs(env), dir: env.path.join(workspaceRoot, '.moonpie', 'skills'), origin: 'project' });
      this.skills = new SkillRegistry(sources);
    }
    if (this.skills) {
      await this.skills.discover().catch(() => []);
      // A project skill named like a built-in one was refused (SEC-26): say so in the session, once, at the root.
      const shadowed = !this.parent && this.skills instanceof SkillRegistry ? this.skills.shadowed() : [];
      for (const s of shadowed) {
        this.emit({ type: 'error', code: 'skill_shadowed', fatal: false, message: `The project skill "${s.name}" (${s.dir}) was not loaded: a ${s.keptFrom === 'builtin' ? 'built-in' : 'host'} skill has that name, and a project's skills never replace those.` });
      }
    }

    if (this.config.mcp && !this.parent) {
      const mcp = this.config.mcp;
      const detachTools = mcp.attach(this.tools);
      this.filterMcpTools();
      const detachStatus = mcp.onStatus((s) => {
        this.filterMcpTools();
        this.emit({ type: 'mcp_status', server: s.name, state: s.state, toolCount: s.toolCount, ...(s.error ? { error: s.error } : {}) });
      });
      this.detachMcp = () => {
        detachTools();
        detachStatus();
      };
      for (const s of mcp.status()) this.emit({ type: 'mcp_status', server: s.name, state: s.state, toolCount: s.toolCount, ...(s.error ? { error: s.error } : {}) });
    }

    if (this.config.hooks?.some((h) => h.enabled !== false)) {
      this.hookRunner = new HookRunner({
        hooks: this.config.hooks,
        env,
        workspaceRoot,
        sessionId: this.sessionId,
        agentId: this.id,
        canRun: (command) => this.hookAllowed(command, workspaceRoot),
        onRun: (run, ctx) =>
          this.emit({
            type: 'hook_finished',
            hookEvent: ctx.event,
            name: run.label,
            command: clip(run.hook.command, 500),
            ...(ctx.tool ? { tool: ctx.tool } : {}),
            ...(ctx.toolCallId ? { toolCallId: ctx.toolCallId } : {}),
            exitCode: run.exitCode,
            timedOut: run.timedOut,
            blocked: run.blocked,
            ...(run.skipped ? { skipped: run.skipped } : {}),
            durationMs: run.durationMs,
            output: clip(run.output, 4000),
          }),
      });
    }

    // Do not advertise tools that cannot work in this configuration.
    if (!this.config.computer) this.tools.disable('computer');
    if (!this.config.webSearch && !this.config.serverBaseUrl) this.tools.disable('web_search');
    if (!this.memory) this.tools.disable('memory');
    if (!this.config.notifier || this.config.incognito) this.tools.disable('notify_me');
    if (!this.config.scheduler || this.config.incognito) this.tools.disable('schedule_task');
    if (!this.skills || this.skills.list().length === 0) this.tools.disable('skill');
    if (this.depth >= (this.config.subagents?.maxDepth ?? 2)) {
      this.tools.disable('agent');
      this.tools.disable('batch');
    }
  }

  /** Disable the MCP tools that `mcpAllowedTools` does not list (run again whenever a server's tools change). */
  private filterMcpTools(): void {
    if (!this.config.mcpAllowedTools) return;
    for (const t of this.tools.describe()) if (!this.mcpToolAllowed(t.name)) this.tools.disable(t.name);
  }

  /** False for an MCP tool that `mcpAllowedTools` does not list; true for every other tool. */
  private mcpToolAllowed(name: string): boolean {
    const allowed = this.config.mcpAllowedTools;
    if (!allowed || !name.startsWith('mcp__')) return true;
    this.mcpAllowPatterns ??= allowed
      .filter((entry) => entry.startsWith('mcp__'))
      .map((entry) => new RegExp(`^${entry.replace(/[.+^${}()|[\]\\]/g, '\\$&').replace(/\*/g, '.*').replace(/\?/g, '.')}$`));
    return this.mcpAllowPatterns.some((re) => re.test(name));
  }

  private mcpAllowPatterns: RegExp[] | undefined;

  /**
   * Hooks run only where the agent could run commands itself: the `bash` tool must be enabled, and the command must
   * not hit a deny rule or the protected-paths block list. A hook is the user's own configuration, so it counts as
   * approved and does not ask.
   */
  private hookAllowed(command: string, workspaceRoot: string): { ok: true } | { ok: false; reason: string } {
    if (!this.tools.isEnabled('bash')) return { ok: false, reason: 'Command tools are turned off for this agent, so hooks do not run.' };
    const min = this.config.hooksMinMode;
    if (min) {
      const mode = this.effectivePermissionMode();
      if (HOOK_MODE_RANK[mode] < HOOK_MODE_RANK[min]) return { ok: false, reason: `Hooks run only in ${min} mode or higher for this session; it is in ${mode} mode.` };
    }
    const verdict = this.permissionEngine!.check({ tool: 'bash', risk: 'exec', command, cwd: workspaceRoot });
    if (verdict.behavior === 'deny') return { ok: false, reason: verdict.reason };
    return { ok: true };
  }

  private async refreshSystemPrompt(): Promise<void> {
    const workspaceRoot = this.config.workspaceRoot ?? this.env.cwd;
    const [memoryIndex, instructions] = await Promise.all([
      this.memory ? this.memory.indexForPrompt(this.memoryHint).catch(() => '') : Promise.resolve(''),
      loadProjectInstructions(this.env, this.env.cwd, workspaceRoot, Math.max(2000, Math.floor(this.contextWindow * 0.25))).catch(() => []),
    ]);
    const skills = this.skills?.list() ?? [];
    this.promptParts = { memoryIndex, instructions, skillsText: skills.length > 0 && this.tools.list().some((t) => t.name === 'skill') ? skillList(skills) : '' };
    this.systemPrompt = buildSystemPrompt({
      identity: this.config.systemPrompt,
      platform: this.platformInfo!,
      envKind: this.env.kind,
      cwd: this.env.cwd,
      workspaceRoot,
      toolNames: this.tools.list().map((t) => t.name),
      permissionMode: this.effectivePermissionMode(),
      memoryIndex,
      memoryRecall: !!this.config.sessionRecall && !!this.memory,
      instructions,
      skills,
      model: this.llm.model,
      isSubagent: !!this.parent,
      append:
        [
          this.config.appendSystemPrompt,
          this.config.incognito ? INCOGNITO_AGENT_NOTE : null,
          this.hookContext?.length ? `Output of the user's session-start hooks:\n\n${this.hookContext.join('\n\n')}` : null,
        ]
          .filter(Boolean)
          .join('\n\n') || undefined,
    });
  }

  private get maxToolOutputChars(): number {
    if (this.config.maxToolOutputChars) return this.config.maxToolOutputChars;
    // A single result should not eat more than about a fifth of the window.
    return Math.max(2000, Math.min(24_000, Math.floor(this.contextWindow * 3.5 * 0.2)));
  }

  // ------------------------------------------------------------------ transcript

  private push(message: TranscriptMessage): void {
    message.meta = { id: newId('m'), ts: Date.now(), ...(message.meta ?? {}) };
    this.messages.push(message);
    const session = this.config.session;
    if (session) this.track(session.appendMessage(message));
  }

  private track(p: Promise<unknown>): void {
    const wrapped = p.catch((err) => {
      this.emit({ type: 'error', message: `Background task failed: ${errorMessage(err)}`, code: 'background', fatal: false });
    });
    this.background.add(wrapped);
    void wrapped.finally(() => this.background.delete(wrapped));
  }

  private async buildUserMessage(input: UserInput): Promise<UserMessage> {
    if (!input.images || input.images.length === 0) return { role: 'user', content: input.text };
    const parts: ContentPart[] = [{ type: 'text', text: input.text }];
    for (const img of input.images) {
      if ('data' in img) {
        parts.push({ type: 'image_url', image_url: { url: `data:${img.mimeType};base64,${img.data}` } });
        continue;
      }
      const abs = this.env.resolve(img.path);
      const bytes = await this.env.readFile(abs);
      const ext = abs.slice(abs.lastIndexOf('.') + 1).toLowerCase();
      const mime = ext === 'jpg' || ext === 'jpeg' ? 'image/jpeg' : ext === 'gif' ? 'image/gif' : ext === 'webp' ? 'image/webp' : 'image/png';
      parts.push({ type: 'image_url', image_url: { url: `data:${mime};base64,${Buffer.from(bytes).toString('base64')}` } });
    }
    return { role: 'user', content: parts };
  }

  private async addUserInput(input: UserInput, steered: boolean, note: string | null = null): Promise<void> {
    // A harness note (an undo the user made since the last run) goes before the text the model sees; the event
    // keeps the user's own words.
    const message = await this.buildUserMessage(note ? { ...input, text: `${note}\n\n${input.text}` } : input);
    if (steered) message.meta = { synthetic: 'steer' };
    this.push(message);
    this.emit({ type: 'user_message', messageId: String(message.meta!.id), text: input.text, imageCount: input.images?.length ?? 0, steered });
  }

  private async drainSteering(): Promise<boolean> {
    let any = false;
    while (this.steerQueue.length > 0) {
      await this.addUserInput(this.steerQueue.shift()!, true);
      any = true;
    }
    return any;
  }

  // ------------------------------------------------------------------------- run

  /**
   * Run the agent on a user message until it finishes, hits `maxTurns`, fails
   * or is aborted. Never throws for model or tool failures; they are reported
   * in the result and as events.
   */
  async run(input: string | UserInput, options: { signal?: AbortSignal } = {}): Promise<RunResult> {
    if (this.running) throw new Error('Agent is already running. Use steer() to add a message, or abort() first.');
    if (this.reverting) throw new Error('The agent\'s file changes are being reverted; send the message again in a moment.');
    this.running = true;
    const controller = new AbortController();
    this.controller = controller;
    const onOuterAbort = () => controller.abort(options.signal ? reasonText(options.signal) : 'Aborted');
    if (options.signal?.aborted) onOuterAbort();
    options.signal?.addEventListener('abort', onOuterAbort, { once: true });
    const usageBefore = this.getTotalUsage();
    let turns = 0;
    let result: RunResult | null = null;
    const firstRun = this.messages.length === 0;
    const userInput = typeof input === 'string' ? { text: input } : input;

    try {
      await this.ready();
      if (!this.memoryHint) this.memoryHint = userInput.text.slice(0, 2000);
      if (this.hookContext === null) {
        // Once per agent (a new or resumed session), top-level agents only.
        this.hookContext = [];
        if (this.hookRunner && !this.parent) this.hookContext = await this.hookRunner.sessionStart(controller.signal);
      }
      await this.refreshSystemPrompt();
      if (firstRun && this.config.session && !this.config.session.meta.titleFinal) {
        this.track(this.config.session.updateMeta({ title: clip(userInput.text.replace(/\s+/g, ' ').trim(), 60) || 'New session' }));
      }
      await this.drainSteering();
      const revertNote = this.checkpointStore ? await this.checkpointStore.takeRevertNote().catch(() => null) : null;
      this.checkpointRecorder = this.checkpointStore?.recorder(this.env, { prompt: userInput.text }) ?? null;
      await this.addUserInput(userInput, false, revertNote);

      const maxTurns = this.config.maxTurns ?? 0;
      let emptyResponses = 0;
      let overflowRetries = 0;
      let hookContinuations = 0;
      let finalText = '';

      for (;;) {
        if (controller.signal.aborted) {
          result = { status: 'aborted', finalText, turns, usage: emptyUsage() };
          break;
        }
        await this.drainSteering();
        if (maxTurns > 0 && turns >= maxTurns) {
          this.emit({ type: 'error', message: `Stopped after ${maxTurns} turns without finishing.`, code: 'max_turns', fatal: false });
          result = { status: 'max_turns', finalText, turns, usage: emptyUsage() };
          break;
        }
        await this.maybeCompact(controller.signal, 'threshold');

        turns++;
        this.turnCounter++;
        this.emit({ type: 'turn_started', turn: turns });
        const messageId = newId('msg');
        let response: LlmResponse;
        try {
          response = await this.callModel(messageId, controller.signal);
        } catch (err) {
          const llmErr = err instanceof LlmError ? err : null;
          if (controller.signal.aborted || llmErr?.code === 'aborted' || isAbortError(err)) {
            const partial = llmErr?.partial?.content?.trim() ? llmErr.partial.content : '';
            if (partial) {
              const msg: AssistantMessage = { role: 'assistant', content: partial, meta: { id: messageId, interrupted: true } };
              if (llmErr?.partial?.reasoning) msg.reasoning_content = llmErr.partial.reasoning;
              this.push(msg);
              finalText = partial;
              this.emit({ type: 'message_done', messageId, message: stripMeta(msg), finishReason: null, interrupted: true });
            }
            result = { status: 'aborted', finalText, turns, usage: emptyUsage() };
            break;
          }
          if (llmErr?.code === 'context_overflow' && overflowRetries < 2) {
            overflowRetries++;
            turns--;
            const compacted = await this.maybeCompact(controller.signal, 'overflow');
            if (compacted) continue;
          }
          const message = errorMessage(err);
          const code = llmErr?.code ?? 'internal';
          this.emit({ type: 'error', message, code, fatal: true });
          result = { status: 'error', finalText, turns, usage: emptyUsage(), error: { message, code } };
          break;
        }
        overflowRetries = 0;

        // Validate and normalise tool calls before the message is stored, so the
        // transcript only ever contains well-formed JSON arguments.
        const prepared = response.toolCalls.map((call, index) => this.prepareCall(call, index, response, response.toolCalls.length));
        const assistant: AssistantMessage = { role: 'assistant', content: response.content || null, meta: { id: messageId } };
        if (response.reasoning) assistant.reasoning_content = response.reasoning;
        if (prepared.length > 0) assistant.tool_calls = prepared.map((p) => p.call);
        if (response.content) finalText = response.content;

        if (prepared.length === 0) {
          if (!response.content.trim()) {
            // Nothing visible and no action: usually a model hiccup. Nudge a couple of times, then give up.
            emptyResponses++;
            this.emit({ type: 'message_done', messageId, message: stripMeta(assistant), finishReason: response.finishReason, interrupted: false });
            if (emptyResponses > 2) {
              const message = 'The model returned empty responses repeatedly.';
              this.emit({ type: 'error', message, code: 'empty_response', fatal: true });
              result = { status: 'error', finalText, turns, usage: emptyUsage(), error: { message, code: 'empty_response' } };
              break;
            }
            this.push({
              role: 'user',
              content: response.finishReason === 'length'
                ? '[Your last response hit the output limit before producing an answer or a tool call. Continue: either call a tool or give a short final answer.]'
                : '[Your last response was empty. Continue the task: call a tool, or give your final answer in plain text.]',
              meta: { synthetic: 'nudge' },
            });
            continue;
          }
          this.push(assistant);
          this.emit({ type: 'message_done', messageId, message: stripMeta(assistant), finishReason: response.finishReason, interrupted: false });
          if (this.steerQueue.length > 0) continue;
          // run_end hooks (tests, linters): a failure sends the model back to work, a few times at most.
          if (this.hookRunner && !this.parent && hookContinuations < (this.config.maxHookContinuations ?? 3)) {
            const failures = await this.hookRunner.runEnd('completed', finalText, controller.signal);
            if (failures.length > 0 && !controller.signal.aborted) {
              hookContinuations++;
              this.push({
                role: 'user',
                content: `${failures.join('\n\n')}\n\n[The user's end-of-run hooks failed. Fix the problem and finish again, or explain why it cannot be fixed.]`,
                meta: { synthetic: 'nudge', hook: true },
              });
              continue;
            }
          }
          result = { status: 'completed', finalText, turns, usage: emptyUsage() };
          break;
        }
        emptyResponses = 0;
        this.push(assistant);
        this.emit({ type: 'message_done', messageId, message: stripMeta(assistant), finishReason: response.finishReason, interrupted: false });

        this.setStatus('running_tools');
        const outcomes = await this.executeCalls(prepared, controller.signal);
        let loopAbort: string | null = null;
        for (let i = 0; i < prepared.length; i++) {
          const p = prepared[i]!;
          const o = outcomes[i]!;
          const note = this.loopNote(p, o);
          if (note.abort) loopAbort = note.abort;
          const toolMessage: ToolMessage = {
            role: 'tool',
            tool_call_id: p.call.id,
            name: p.call.function.name,
            content: note.text ? `${o.result.content}\n\n${note.text}` : o.result.content,
            ...(o.result.images?.length ? { images: o.result.images } : {}),
            meta: { ...(o.result.isError ? { isError: true } : {}), outcome: o.outcome },
          };
          this.push(toolMessage);
        }
        if (controller.signal.aborted) {
          result = { status: 'aborted', finalText, turns, usage: emptyUsage() };
          break;
        }
        if (loopAbort) {
          this.emit({ type: 'error', message: loopAbort, code: 'tool_loop', fatal: true });
          result = { status: 'error', finalText, turns, usage: emptyUsage(), error: { message: loopAbort, code: 'tool_loop' } };
          break;
        }
      }
    } catch (err) {
      const aborted = controller.signal.aborted || isAbortError(err);
      const message = errorMessage(err);
      if (!aborted) this.emit({ type: 'error', message, code: 'internal', fatal: true });
      result = aborted
        ? { status: 'aborted', finalText: '', turns, usage: emptyUsage() }
        : { status: 'error', finalText: '', turns, usage: emptyUsage(), error: { message, code: 'internal' } };
    } finally {
      options.signal?.removeEventListener('abort', onOuterAbort);
      this.controller = null;
      this.running = false;
      this.checkpointRecorder = null;
    }

    const final = result ?? { status: 'error' as const, finalText: '', turns, usage: emptyUsage(), error: { message: 'Run ended unexpectedly', code: 'internal' } };
    const total = this.getTotalUsage();
    final.usage = {
      promptTokens: total.promptTokens - usageBefore.promptTokens,
      completionTokens: total.completionTokens - usageBefore.completionTokens,
      cachedTokens: total.cachedTokens - usageBefore.cachedTokens,
      totalTokens: total.totalTokens - usageBefore.totalTokens,
      requests: total.requests - usageBefore.requests,
    };
    const session = this.config.session;
    if (session) {
      this.track(session.updateMeta({ usage: addUsage(session.meta.usage, final.usage) }));
      if (firstRun && final.status === 'completed' && this.config.autoTitle !== false && !session.meta.titleFinal) this.track(this.generateTitle(userInput.text));
    }
    this.setStatus(final.status === 'completed' || final.status === 'max_turns' ? 'done' : final.status === 'aborted' ? 'aborted' : 'error', final.error?.message);
    return final;
  }

  // ----------------------------------------------------------------------- model

  private requestMessages(): ChatMessage[] {
    return [{ role: 'system', content: this.systemPrompt }, ...this.messages];
  }

  private async callModel(messageId: string, signal: AbortSignal): Promise<LlmResponse> {
    this.setStatus('thinking');
    const toolSpecs = this.tools.toOpenAITools();
    const response = await this.llm.stream({
      messages: this.requestMessages(),
      tools: toolSpecs,
      signal,
      onEvent: (ev) => {
        switch (ev.type) {
          case 'text_delta':
            this.setStatus('streaming');
            this.emit({ type: 'text_delta', messageId, text: ev.text });
            break;
          case 'thinking_delta':
            this.emit({ type: 'thinking_delta', messageId, text: ev.text });
            break;
          case 'queue_position':
            this.emit({ type: 'queue_position', position: ev.position, source: ev.source });
            break;
          case 'retry':
            this.emit({ type: 'llm_retry', attempt: ev.attempt, delayMs: ev.delayMs, reason: ev.reason });
            break;
          case 'tool_call_delta':
            this.setStatus('streaming');
            break;
        }
      },
    });
    this.ownUsage = addUsage(this.ownUsage, response.usage);
    // The completion becomes part of the next prompt, so both count towards context.
    this.lastKnown = { tokens: response.usage.promptTokens + response.usage.completionTokens, messageCount: this.messages.length + 1 };
    this.emit({
      type: 'usage',
      last: response.usage,
      total: this.getUsage(),
      totalWithSubagents: this.getTotalUsage(),
      contextTokens: this.lastKnown.tokens,
      contextWindow: this.contextWindow,
    });
    return response;
  }

  /** Estimated tokens the next request will use. */
  estimateContextTokens(): number {
    if (this.lastKnown && this.lastKnown.messageCount <= this.messages.length) {
      return this.lastKnown.tokens + estimateTranscriptTokens(this.messages.slice(this.lastKnown.messageCount));
    }
    const toolsChars = JSON.stringify(this.tools.toOpenAITools()).length;
    return estimateTokens(this.systemPrompt) + Math.ceil(toolsChars / 3.5) + estimateTranscriptTokens(this.messages);
  }

  /**
   * The numbers of the context meter: what is in context now and an estimated split of it (system prompt, tool
   * definitions, skills, instruction files, memory index, messages) scaled to the server's count of the last request.
   * No model call; before the first run the system prompt is assembled so the split is there from the start.
   */
  async contextReport(): Promise<AgentContextReport> {
    await this.ready();
    if (!this.systemPrompt) await this.refreshSystemPrompt();
    const specs = this.tools.toOpenAITools();
    const tools = specs.map((spec) => ({ name: spec.function.name, mcp: spec.function.name.startsWith('mcp__'), tokens: estimateToolSpecTokens(spec) }));
    const known = this.lastKnown && this.lastKnown.messageCount <= this.messages.length ? this.lastKnown : null;
    const counted = known ? this.messages.slice(0, known.messageCount) : this.messages;
    const estimated = estimateContextParts({
      systemPrompt: this.systemPrompt,
      memoryIndex: this.promptParts.memoryIndex,
      instructions: this.promptParts.instructions,
      skillsText: this.promptParts.skillsText,
      tools,
      messageTokens: estimateTranscriptTokens(counted),
    });
    const parts = known ? scaleContextParts(estimated, known.tokens) : estimated;
    const since = known ? estimateTranscriptTokens(this.messages.slice(known.messageCount)) : 0;
    if (since > 0) parts.push({ key: 'since_update', tokens: since });
    const memory = this.promptParts.memoryIndex.trim();
    return {
      used: parts.reduce((n, p) => n + p.tokens, 0),
      window: this.contextWindow,
      compactAt: compactionPoint(this.contextWindow, this.config.compaction),
      measured: known !== null,
      parts,
      tools,
      instructionFiles: this.promptParts.instructions.map((file) => ({ path: file.path, tokens: estimateTokens(file.content), truncated: file.truncated })),
      memory: { tokens: memory ? estimateTokens(memory) : 0, lines: memory ? memory.split('\n').filter((line) => line.trim()).length : 0 },
      skills: (this.skills?.list() ?? []).map((skill) => skill.name),
    };
  }

  // ------------------------------------------------------------------ compaction

  /** Compact now, regardless of the threshold. Returns true if the transcript changed. */
  compact(): Promise<boolean> {
    if (this.running) throw new Error('Cannot compact while the agent is running');
    return this.ready()
      .then(() => (this.systemPrompt ? undefined : this.refreshSystemPrompt()))
      .then(() => this.maybeCompact(new AbortController().signal, 'manual'));
  }

  private async maybeCompact(signal: AbortSignal, reason: 'threshold' | 'overflow' | 'manual'): Promise<boolean> {
    const cfg = this.config.compaction ?? {};
    if (cfg.enabled === false && reason === 'threshold') return false;
    const window = this.contextWindow;
    const limit = Math.floor(window * (cfg.threshold ?? 0.75));
    const before = this.estimateContextTokens();
    if (reason === 'threshold' && before <= limit) return false;

    const previousStatus = this.status;
    this.setStatus('compacting');
    try {
      // Step 1: shorten old tool results. Often enough on its own.
      const keepRecent = cfg.keepRecentMessages ?? 8;
      let shortened = truncateOldToolResults(this.messages, Math.max(0, this.messages.length - keepRecent), cfg.maxOldToolResultChars ?? 1500);
      // A single recent result must not occupy more than about a quarter of the window either.
      shortened += truncateOldToolResults(this.messages, this.messages.length, Math.max(2000, Math.floor(window * 3.5 * 0.25)));
      if (shortened > 0) this.lastKnown = null;
      const emitTrimOnly = () => this.emit({ type: 'context_compacted', reason, beforeTokens: before, afterTokens: this.estimateContextTokens(), removedMessages: 0, summary: '' });
      if (reason === 'threshold' && shortened > 0 && this.estimateContextTokens() <= limit * 0.85) {
        emitTrimOnly();
        return true;
      }

      // Step 2: summarise everything except the most recent messages.
      const keepFraction = reason === 'overflow' ? 0.15 : (cfg.keepRecentFraction ?? 0.3);
      const transcriptTokens = estimateTranscriptTokens(this.messages);
      let keepBudget = Math.floor(window * keepFraction);
      if (reason !== 'threshold') {
        // Forced compaction must shrink the transcript even when it is small relative to the
        // configured window (e.g. the server's real window is smaller than configured).
        keepBudget = Math.min(keepBudget, Math.floor(transcriptTokens * (reason === 'overflow' ? 0.3 : 0.4)));
      }
      let cut = chooseCompactionCut(this.messages, keepBudget);
      // Summarising is only worth a model call when it removes a real share of the transcript.
      if (reason === 'threshold' && cut > 0 && estimateTranscriptTokens(this.messages.slice(0, cut)) < Math.max(200, transcriptTokens * 0.15)) cut = 0;
      if (cut === 0) {
        // Nothing older worth summarising; squeeze the tool results that are left instead.
        const squeezed = truncateOldToolResults(this.messages, this.messages.length, Math.max(400, Math.floor((window * 3.5 * 0.4) / Math.max(1, this.messages.length))));
        if (squeezed > 0) this.lastKnown = null;
        if (squeezed > 0 || shortened > 0) emitTrimOnly();
        return squeezed > 0 || shortened > 0;
      }
      const old = this.messages.slice(0, cut);
      const kept = this.messages.slice(cut);
      // MEM-01: let the model save what it learned in the part about to be summarised. Never blocks compaction.
      const memoriesSaved = await this.saveMemoriesBeforeCompaction(old, signal);
      let summary = '';
      try {
        const rendered = renderForSummary(old, Math.floor(window * 3.5 * 0.5));
        const res = await this.llm.stream({
          messages: [
            { role: 'system', content: SUMMARY_SYSTEM_PROMPT },
            { role: 'user', content: `<conversation>\n${rendered}\n</conversation>\n\n${SUMMARY_INSTRUCTIONS}` },
          ],
          signal,
          maxTokens: Math.max(256, Math.min(1500, Math.floor(window / 8))),
          temperature: 0.2,
          extraBody: this.config.auxiliaryRequestBody,
        });
        this.ownUsage = addUsage(this.ownUsage, res.usage);
        summary = res.content.trim();
      } catch (err) {
        if (signal.aborted) throw err;
        summary = '';
      }
      if (!summary) summary = mechanicalSummary(old, Math.floor(window * 3.5 * 0.15));
      summary = truncateMiddle(summary, Math.floor(window * 3.5 * 0.2)).text;

      const summaryMessage: UserMessage = { role: 'user', content: buildSummaryMessage(summary, this.todos), meta: { id: newId('m'), ts: Date.now(), synthetic: 'summary' } };
      this.messages.splice(0, this.messages.length, summaryMessage, ...kept);
      this.lastKnown = null;
      const session = this.config.session;
      if (session) this.track(session.appendCompaction(this.messages));
      this.emit({ type: 'context_compacted', reason, beforeTokens: before, afterTokens: this.estimateContextTokens(), removedMessages: old.length, summary, ...(memoriesSaved.length ? { memoriesSaved } : {}) });
      return true;
    } finally {
      if (this.status === 'compacting') this.setStatus(previousStatus === 'compacting' ? 'idle' : previousStatus);
    }
  }

  /**
   * One extra model turn before compaction (MEM-01): only the memory tool is offered, with the part about to be
   * compacted and the memory index, and up to `maxWrites` write/update calls are carried out. Returns the names saved.
   * Any failure or timeout returns [] (compaction goes on); an abort of the run is passed on.
   */
  private async saveMemoriesBeforeCompaction(old: readonly TranscriptMessage[], signal: AbortSignal): Promise<string[]> {
    const setting = this.config.memorySaveBeforeCompaction ?? true;
    if (setting === false || !this.memory || this.parent || this.config.incognito) return [];
    const tool = this.tools.get('memory');
    if (!tool || !this.tools.isEnabled('memory')) return [];
    if (this.effectivePermissionMode() === 'plan') return [];
    const scopes = this.memory.scopes();
    const scope = scopes.includes('project') ? 'project' : scopes[0];
    if (!scope) return [];
    // Only when a memory write would run without asking: the save turn never prompts (nobody asked for it).
    const engine = this.permissionEngine;
    if (!engine || engine.check({ tool: 'memory', risk: 'write', internal: true, key: scope, cwd: this.env.cwd }).behavior !== 'allow') return [];
    // Nothing a person said or the agent did: nothing to save.
    if (!old.some((m) => (m.role === 'user' && !m.meta?.synthetic) || m.role === 'assistant')) return [];
    const opts = typeof setting === 'object' ? setting : {};
    const maxWrites = opts.maxWrites ?? 3;
    const timeout = new AbortController();
    const timer = setTimeout(() => timeout.abort(new Error('timed out')), opts.timeoutMs ?? 90_000);
    const onAbort = () => timeout.abort(signal.reason);
    signal.addEventListener('abort', onAbort, { once: true });
    const saved: string[] = [];
    try {
      const index = await this.memory.indexForPrompt(this.memoryHint).catch(() => '');
      const rendered = renderForSummary(old, Math.floor(this.contextWindow * 3.5 * 0.5));
      const res = await this.llm.stream({
        messages: [
          { role: 'system', content: `${MEMORY_SAVE_SYSTEM_PROMPT}\n\n# Saved memories\n${index.trim() || '(none yet)'}` },
          { role: 'user', content: `<conversation>\n${rendered}\n</conversation>\n\n${MEMORY_SAVE_INSTRUCTIONS.replace('{max}', String(maxWrites)).replace('{scope}', scope)}` },
        ],
        tools: [{ type: 'function', function: { name: tool.name, description: tool.description, parameters: toolParameters(tool) } }],
        signal: timeout.signal,
        maxTokens: Math.max(256, Math.min(2000, Math.floor(this.contextWindow / 8))),
        temperature: 0.2,
        extraBody: this.config.auxiliaryRequestBody,
      });
      this.ownUsage = addUsage(this.ownUsage, res.usage);
      for (const call of res.toolCalls.slice(0, 8)) {
        if (saved.length >= maxWrites) break;
        if (this.tools.resolve(call.function.name)?.name !== 'memory') continue;
        const prep = prepareArgs(tool, call.function.arguments);
        if (!prep.ok) continue;
        const args = prep.args as { action?: string; scope?: string; name?: string };
        if (args.action !== 'write' && args.action !== 'update') continue;
        // Only the default scope: global memory always asks first (SEC-26).
        if (args.scope !== undefined && args.scope !== scope) continue;
        const result = await tool.execute({ ...prep.args, scope }, {
          env: this.env,
          cwd: this.env.cwd,
          signal: timeout.signal,
          toolCallId: newId('call'),
          agentId: this.id,
          maxOutputChars: this.maxToolOutputChars,
          services: this.services(),
          state: this.toolState,
          sessionState: this.rootAgent().sessionToolState,
          progress: () => {},
        } as ToolContext);
        if (!result.isError && args.name) saved.push(args.name);
      }
    } catch (err) {
      if (signal.aborted) throw err;
    } finally {
      clearTimeout(timer);
      signal.removeEventListener('abort', onAbort);
    }
    if (saved.length > 0) {
      // The index in the system prompt now lists them.
      await this.refreshSystemPrompt().catch(() => undefined);
    }
    return saved;
  }

  // ------------------------------------------------------------------ tool calls

  private prepareCall(call: ToolCall, index: number, response: LlmResponse, total: number): PreparedCall {
    const requestedName = call.function.name;
    const found = this.tools.resolve(requestedName);
    const tool = found && this.mcpToolAllowed(found.name) ? found : undefined;
    if (!tool) {
      const suggestions = this.tools.suggest(requestedName);
      const available = this.tools.list().map((t) => t.name);
      const normalized: ToolCall = { id: call.id, type: 'function', function: { name: sanitizeToolName(requestedName), arguments: safeJson(call.function.arguments) } };
      return {
        call: normalized,
        index,
        signature: `${requestedName}\u0000${normalized.function.arguments}`,
        early: {
          outcome: 'unknown_tool',
          result: {
            isError: true,
            content: `Unknown tool "${requestedName}".${suggestions.length ? ` Did you mean: ${suggestions.join(', ')}?` : ''}\nAvailable tools: ${available.join(', ')}`,
          },
        },
      };
    }
    const prep = prepareArgs(tool, call.function.arguments);
    const normalized: ToolCall = { id: call.id, type: 'function', function: { name: tool.name, arguments: prep.normalizedJson } };
    const signature = `${tool.name}\u0000${prep.normalizedJson}`;
    if (!prep.ok) return { call: normalized, index, tool, signature, early: { outcome: 'invalid_args', result: { isError: true, content: prep.error } } };
    if (prep.truncated && response.finishReason === 'length' && index === total - 1) {
      return {
        call: normalized,
        index,
        tool,
        signature,
        early: {
          outcome: 'invalid_args',
          result: {
            isError: true,
            content: `The arguments for "${tool.name}" were cut off because the response hit the output limit, so the call was not executed. Send a smaller call: for large files, write a first part and append the rest with further edits or commands.`,
          },
        },
      };
    }
    return { call: normalized, index, tool, args: prep.args, signature };
  }

  /** Track identical calls across consecutive turns and produce corrective notes. */
  private loopNote(p: PreparedCall, o: CallOutcome): { text: string; abort?: string } {
    const cfg = this.config.loopDetection ?? {};
    const nudgeAfter = cfg.nudgeAfter ?? 2;
    const abortAfter = cfg.abortAfter ?? 6;
    const failed = o.outcome !== 'ok';
    const prev = this.callHistory.get(p.signature);
    const consecutive = prev && (prev.turn === this.turnCounter - 1 || prev.turn === this.turnCounter);
    const count = consecutive ? prev!.count + (prev!.turn === this.turnCounter ? 0 : 1) : 1;
    this.callHistory.set(p.signature, { count, turn: this.turnCounter, failed });
    // Forget stale entries so the map stays small.
    if (this.callHistory.size > 200) {
      for (const [k, v] of this.callHistory) if (v.turn < this.turnCounter - 3) this.callHistory.delete(k);
    }
    if (o.outcome === 'aborted') return { text: '' };
    if (o.outcome === 'denied') {
      if (count >= abortAfter) return { text: '', abort: `The model repeated the same denied ${p.call.function.name} call ${count} times in a row; stopping.` };
      return { text: count >= nudgeAfter ? `[Harness note: this exact action has now been denied ${count} times. It will not be approved. Do something else, or stop and explain what you need.]` : '' };
    }
    if (failed && count >= abortAfter) {
      return { text: '', abort: `The model repeated the same failing ${p.call.function.name} call ${count} times in a row; stopping to avoid a loop.` };
    }
    if (failed && count >= nudgeAfter) {
      return { text: `[Harness note: this exact call has now failed ${count} times in a row with the same arguments. Repeating it will fail again. Change the arguments or take a different approach.]` };
    }
    if (!failed && count >= Math.max(3, nudgeAfter + 1)) {
      return { text: `[Harness note: you have made this identical call ${count} times in a row and the result does not change. Use the result you already have and move on.]` };
    }
    return { text: '' };
  }

  private async executeCalls(prepared: PreparedCall[], signal: AbortSignal): Promise<CallOutcome[]> {
    const outcomes = new Array<CallOutcome>(prepared.length);
    const limiter = new Semaphore(this.config.toolConcurrency ?? 8);
    let i = 0;
    while (i < prepared.length) {
      const p = prepared[i]!;
      const parallelisable = (q: PreparedCall) => !!q.tool && !q.early && isConcurrencySafe(q.tool, q.args);
      if (!parallelisable(p)) {
        outcomes[i] = await this.executeOne(p, signal);
        i++;
        continue;
      }
      // Run a maximal stretch of independent read-only calls together.
      let j = i;
      while (j < prepared.length && parallelisable(prepared[j]!)) j++;
      const group = prepared.slice(i, j);
      await Promise.all(
        group.map(async (q) => {
          const release = await limiter.acquire().catch(() => null);
          try {
            outcomes[q.index] = await this.executeOne(q, signal);
          } finally {
            release?.();
          }
        }),
      );
      i = j;
    }
    return outcomes;
  }

  private async executeOne(p: PreparedCall, signal: AbortSignal): Promise<CallOutcome> {
    const started = Date.now();
    const toolCallId = p.call.id;
    const name = p.call.function.name;
    const tool = p.tool;
    const args = p.args ?? {};
    const risk = tool ? safely(() => toolRisk(tool, args), 'exec' as const) : 'read';
    const summary = tool && p.args ? safely(() => tool.summarize(args, { cwd: this.env.cwd }), name) : `${name} (invalid call)`;

    this.emit({ type: 'tool_call_started', toolCallId, name, args: p.args ?? rawArgsForEvent(p.call.function.arguments), summary, risk });
    const finish = (result: ToolResult, outcome: CallOutcome['outcome']): CallOutcome => {
      const capped = this.capResult(result);
      const durationMs = Date.now() - started;
      this.emit({
        type: 'tool_call_finished',
        toolCallId,
        name,
        ok: outcome === 'ok',
        output: capped.content,
        imageCount: capped.images?.length ?? 0,
        durationMs,
        outcome,
        ...(capped.meta ? { meta: capped.meta } : {}),
      });
      return { result: capped, outcome, durationMs };
    };

    if (p.early) return finish(p.early.result, p.early.outcome);
    if (!tool) return finish({ isError: true, content: `Unknown tool "${name}".` }, 'unknown_tool');
    if (signal.aborted) return finish({ isError: true, content: '[Not executed: the run was interrupted.]' }, 'aborted');
    const hookNotes: string[] = [];

    // pre_tool hooks: a hook can stop the call before anyone is asked.
    if (this.hookRunner) {
      try {
        const pre = await this.hookRunner.preTool(name, args, toolCallId, signal);
        if (pre.blocked) {
          return finish({ isError: true, content: `Blocked by the user's hook "${pre.blocked.label}": ${pre.blocked.reason ?? 'no reason given'}\nDo not retry this unchanged; follow the message or choose a different approach.` }, 'denied');
        }
        if (pre.notes.length) hookNotes.push(...pre.notes);
      } catch (err) {
        if (signal.aborted || isAbortError(err)) return finish({ isError: true, content: '[Not executed: the run was interrupted.]' }, 'aborted');
        throw err;
      }
    }

    // Permission gate.
    try {
      const gate = await this.gate(tool, args, toolCallId, summary, risk, signal);
      if (gate) return finish(gate.result, gate.outcome);
    } catch (err) {
      if (signal.aborted || isAbortError(err)) return finish({ isError: true, content: '[Not executed: the run was interrupted while waiting for approval.]' }, 'aborted');
      return finish({ isError: true, content: `Permission check failed: ${errorMessage(err)}` }, 'error');
    }
    if (this.status !== 'running_tools') this.setStatus('running_tools');

    // Coalesce progress chunks so a chatty command does not flood the event stream.
    let pending: { stream: 'stdout' | 'stderr' | 'info'; chunk: string } | null = null;
    let timer: NodeJS.Timeout | undefined;
    const flush = () => {
      clearTimeout(timer);
      timer = undefined;
      if (pending) this.emit({ type: 'tool_call_progress', toolCallId, stream: pending.stream, chunk: pending.chunk });
      pending = null;
    };
    const ctx: ToolContext = {
      env: this.env,
      cwd: this.env.cwd,
      signal,
      toolCallId,
      agentId: this.id,
      maxOutputChars: this.maxToolOutputChars,
      services: this.services(),
      state: this.toolState,
      sessionState: this.rootAgent().sessionToolState,
      progress: (stream, chunk) => {
        if (!chunk) return;
        if (pending && pending.stream !== stream) flush();
        pending = { stream, chunk: (pending?.chunk ?? '') + chunk };
        if (pending.chunk.length > 8192) flush();
        else timer ??= setTimeout(flush, 60);
      },
      progressData: (data, text) => {
        flush();
        this.emit({ type: 'tool_call_progress', toolCallId, stream: 'info', chunk: text, data });
      },
    };

    try {
      const result = await tool.execute(args, ctx);
      flush();
      if (signal.aborted) {
        return finish({ ...result, isError: true, content: `${result.content}\n[The run was interrupted; this result may be incomplete.]`.trim() }, 'aborted');
      }
      // post_tool hooks (formatters, linters): their notes go after the tool's own result.
      if (this.hookRunner) {
        const notes = await this.hookRunner.postTool(name, args, toolCallId, !result.isError, String(result.content ?? ''), signal).catch((err) => {
          if (signal.aborted || isAbortError(err)) return [] as string[];
          return [`[Hooks after this tool failed: ${errorMessage(err)}]`];
        });
        hookNotes.push(...notes);
      }
      if (hookNotes.length) return finish({ ...result, content: `${result.content}\n\n${hookNotes.join('\n\n')}` }, result.isError ? 'error' : 'ok');
      return finish(result, result.isError ? 'error' : 'ok');
    } catch (err) {
      flush();
      if (signal.aborted || isAbortError(err)) return finish({ isError: true, content: '[Interrupted before the tool finished.]' }, 'aborted');
      return finish({ isError: true, content: `Tool "${name}" failed: ${errorMessage(err)}` }, 'error');
    }
  }

  private capResult(result: ToolResult): ToolResult {
    const content = typeof result.content === 'string' ? result.content : String(result.content ?? '');
    const cap = Math.max(this.maxToolOutputChars + 2000, Math.floor(this.maxToolOutputChars * 1.2));
    if (content.length <= cap) return content === result.content ? result : { ...result, content };
    return { ...result, content: truncateMiddle(content, this.maxToolOutputChars, { hint: 'Tool output exceeded the size limit.' }).text };
  }

  /** Returns a result when the call must not run (denied), or null to proceed. */
  private async gate(
    tool: Tool,
    args: Record<string, unknown>,
    toolCallId: string,
    summary: string,
    risk: PermissionQuery['risk'],
    signal: AbortSignal,
  ): Promise<{ result: ToolResult; outcome: 'denied' } | null> {
    const engine = this.permissionEngine!;
    const extra: Partial<PermissionQuery> = tool.permission ? await tool.permission(args, { env: this.env, cwd: this.env.cwd }) : {};
    // A file that does not exist yet has no real path of its own, but its directory may be a symlink (into
    // `.moonpie/`, say): resolve the nearest existing ancestor so deny rules see where the write really lands.
    if (typeof extra.path === 'string' && extra.realPath === undefined) {
      const real = await nearestRealPath(this.env, extra.path);
      if (real !== undefined) extra.realPath = real;
    }
    const query: PermissionQuery = { tool: tool.name, risk, internal: tool.internal, external: tool.external, cwd: this.env.cwd, ...extra };
    const readOnly = this.readOnlyProfile();
    if (readOnly) {
      const why = readOnlyRefusal(engine, query);
      if (why) {
        return {
          outcome: 'denied',
          result: { isError: true, content: `Permission denied: this sub-agent runs with the read-only profile "${readOnly}", so it ${why}. Do not retry; report what should be changed instead.` },
        };
      }
    }
    const verdict = this.parent ? engine.check(query, { mode: this.effectivePermissionMode() }) : engine.check(query);
    if (verdict.behavior === 'allow') return null;
    if (verdict.behavior === 'deny') {
      return { outcome: 'denied', result: { isError: true, content: `Permission denied: ${verdict.reason} Do not retry this action; choose a different approach or tell the user what you need.` } };
    }
    let reviewerNote = '';
    const reviewer = this.rootAgent().config.permissionReviewer;
    if (reviewer && verdict.reviewable && (!verdict.dangerous || reviewer.includeDangerous)) {
      const review = await this.reviewPermission(reviewer, { tool: tool.name, summary, reason: verdict.reason, dangerous: verdict.dangerous, args }, signal);
      this.emit({ type: 'permission_reviewed', toolCallId, tool: tool.name, summary, decision: review.decision, reason: review.reason, model: review.model, ...(verdict.autoCategory ? { category: verdict.autoCategory } : {}) });
      if (review.decision === 'allow') return null;
      reviewerNote = ` Reviewer: ${review.reason}`;
    }
    const request: PermissionRequest = {
      requestId: newId('perm'),
      toolCallId,
      tool: tool.name,
      risk,
      summary,
      reason: verdict.reason + reviewerNote,
      dangerous: verdict.dangerous,
      suggestedRule: verdict.suggestedRule,
      args,
    };
    const before = this.status;
    this.setStatus('waiting_permission', summary);
    this.emit({ type: 'permission_requested', ...request });
    let response: PermissionResponse;
    try {
      response = await this.broker.requestPermission({ ...request, agentId: this.id }, signal);
    } catch (err) {
      // The run stopped while the request was open: say so, or hosts keep showing a request nobody can answer.
      if (signal.aborted) this.emit({ type: 'permission_resolved', requestId: request.requestId, toolCallId, decision: 'deny', cancelled: true, feedback: 'The run stopped before an answer.' });
      throw err;
    } finally {
      if (this.status === 'waiting_permission') this.setStatus(before === 'waiting_permission' ? 'running_tools' : before);
    }
    let decision: PermissionResponse['decision'] = response?.decision === 'allow_once' || response?.decision === 'allow_always' ? response.decision : 'deny';
    let rule: string | undefined;
    let scope: 'session' | 'persistent' | undefined;
    if (decision === 'allow_always') {
      // Only the suggested rule or a narrowing of it is saved: never `*`, a bare `bash`, `mcp__*` or a rule for a tool
      // that always asks. Otherwise the call is allowed once and nothing is saved.
      const checked = alwaysAllowRule(tool.name, verdict.suggestedRule, response.rule);
      if (!checked.ok) {
        this.emit({ type: 'error', message: `"Always allow" was not saved: ${checked.reason}. The call was allowed once.`, code: 'permission_rule', fatal: false });
        decision = 'allow_once';
      }
      rule = checked.ok ? checked.rule : undefined;
      // Incognito: an "always allow" answer lasts for this session only; nothing is written to the saved rules.
      scope = checked.ok ? (this.config.incognito ? 'session' : (response.scope ?? 'session')) : undefined;
      if (rule) {
        try {
          await engine.addAllowRule(rule, scope);
        } catch (err) {
          this.emit({ type: 'error', message: `Could not save permission rule "${rule}": ${errorMessage(err)}`, code: 'permission_rule', fatal: false });
          rule = undefined;
        }
      }
    }
    this.emit({
      type: 'permission_resolved',
      requestId: request.requestId,
      toolCallId,
      decision,
      ...(scope ? { scope } : {}),
      ...(rule ? { rule } : {}),
      ...(response?.feedback ? { feedback: response.feedback } : {}),
      ...(response?.timedOut ? { timedOut: true } : {}),
    });
    if (decision !== 'deny') return null;
    if (response?.timedOut) {
      return {
        outcome: 'denied',
        result: {
          isError: true,
          content: `Nobody answered this approval request (${response.feedback ?? 'no answer in time'}), so it was denied. Do not retry it. Finish what you can without it, then say which action needs approval.`,
        },
      };
    }
    const feedback = response?.feedback?.trim();
    return {
      outcome: 'denied',
      result: {
        isError: true,
        content: feedback
          ? `The user denied this action and said: ${feedback}\nFollow the user's feedback. Do not retry the same action unchanged.`
          : 'The user denied this action. Do not retry it. Choose a different approach, or explain what you need and stop.',
      },
    };
  }

  private reviewerClient: LlmClient | null = null;

  /** Ask Auto mode's reviewer about one call (see `AgentConfig.permissionReviewer`). */
  private async reviewPermission(
    reviewer: NonNullable<AgentConfig['permissionReviewer']>,
    call: { tool: string; summary: string; reason: string; dangerous: boolean; args: Record<string, unknown> },
    signal: AbortSignal,
  ): Promise<{ decision: 'allow' | 'ask'; reason: string; model: string }> {
    const root = this.rootAgent();
    if (reviewer.llm && !root.reviewerClient) root.reviewerClient = reviewer.llm instanceof LlmClient ? reviewer.llm : new LlmClient(reviewer.llm);
    const llm = root.reviewerClient ?? this.llm;
    let userRequest = '';
    for (let i = this.messages.length - 1; i >= 0; i--) {
      const m = this.messages[i]!;
      if (m.role === 'user' && !m.meta?.synthetic) {
        userRequest = messageText(m.content);
        break;
      }
    }
    const res = await reviewAction((req) => llm.stream(req), { ...call, workspace: this.config.workspaceRoot ?? this.env.cwd, userRequest }, {
      strictness: reviewer.strictness,
      includeDangerous: reviewer.includeDangerous,
      instructions: reviewer.instructions,
      timeoutMs: reviewer.timeoutMs,
      signal,
      extraBody: this.config.auxiliaryRequestBody,
    });
    if (res.usage) this.ownUsage = addUsage(this.ownUsage, res.usage);
    return { decision: res.decision, reason: res.reason, model: llm.model };
  }

  // -------------------------------------------------------------------- services

  private services(): ToolServices {
    const maxDepth = this.config.subagents?.maxDepth ?? 2;
    return {
      todos: {
        get: () => this.getTodos(),
        set: (todos) => {
          this.todos = todos.map((t) => ({ ...t }));
          this.emit({ type: 'todo_updated', todos: this.getTodos() });
          if (this.config.session) this.track(this.config.session.setTodos(this.todos));
        },
      },
      memory: this.memory ?? undefined,
      ...(this.config.sessionRecall ? { sessionRecall: this.config.sessionRecall } : {}),
      skills: this.skills ?? undefined,
      spawnSubagent: this.depth < maxDepth ? (req) => this.spawnSubagent(req) : undefined,
      subagentConcurrency: this.config.subagents?.concurrency ?? 4,
      askUser: this.parent
        ? undefined
        : async (req) => {
            const request = {
              requestId: newId('ask'), toolCallId: req.toolCallId, question: req.question, options: req.options, allowMultiple: req.allowMultiple,
              ...(req.kind === 'plan' ? { kind: 'plan' as const } : {}),
            };
            const before = this.status;
            this.setStatus('waiting_user', req.kind === 'plan' ? 'Plan ready for approval' : req.question);
            this.emit({ type: 'ask_user', ...request });
            try {
              if (!this.broker.onAskUser && this.listeners.size === 0) return { answer: '', cancelled: true };
              const res = await this.broker.askUser({ ...request, agentId: this.id }, req.signal);
              this.emit({ type: 'ask_user_resolved', requestId: request.requestId, toolCallId: req.toolCallId, answer: res.answer, cancelled: !!res.cancelled, ...(res.timedOut ? { timedOut: true } : {}) });
              return res;
            } finally {
              if (this.status === 'waiting_user') this.setStatus(before === 'waiting_user' ? 'running_tools' : before);
            }
          },
      planMode: this.parent
        ? undefined
        : {
            active: () => this.getPermissionMode() === 'plan',
            approvalAvailable: this.config.plan?.approval !== false,
            switchTo: (mode) => {
              const applied = clampMode(mode, this.config.plan?.maxMode);
              if (applied !== this.getPermissionMode()) this.setPermissionMode(applied);
              return applied;
            },
          },
      computer: this.config.computer,
      computerOptions: this.config.computerOptions,
      webSearch: this.config.webSearch ?? (this.config.serverBaseUrl ? createServerWebSearch({ serverBaseUrl: this.config.serverBaseUrl, apiKey: this.config.serverApiKey }) : undefined),
      webFetch: this.config.webFetch,
      ...(this.config.notifier && !this.config.incognito ? { notifier: this.config.notifier } : {}),
      ...(this.config.scheduler && !this.config.incognito ? { scheduler: this.config.scheduler } : {}),
      incognito: this.config.incognito === true,
      checkpoints: this.activeCheckpointRecorder() ?? undefined,
    };
  }

  private activeCheckpointRecorder(): CheckpointRecorder | null {
    return this.checkpointRecorder ?? this.parent?.agent.activeCheckpointRecorder() ?? null;
  }

  // ----------------------------------------------------------------- checkpoints

  /** The store of this agent's file-edit checkpoints, or null when undo is off (docs/AGENT-UNDO.md). */
  get checkpoints(): CheckpointStore | null {
    return this.checkpointStore;
  }

  /**
   * Revert the file changes of one turn, or of every turn (`{ all: true }`). Refused while the agent runs. The
   * agent is told at its next run which files went back.
   */
  async revertCheckpoint(target: { turnId: string } | { all: true }, options: { skipConflicts?: boolean } = {}): Promise<RevertReport> {
    if (!this.checkpointStore) throw new Error('Undo for file edits is off for this session.');
    if (this.running) throw new Error('Wait for the agent to finish (or stop it) before reverting its changes.');
    if (this.reverting) throw new Error('A revert is already in progress.');
    this.reverting = true;
    try {
      return await this.checkpointStore.revert(this.env, target, options);
    } finally {
      this.reverting = false;
    }
  }

  private async spawnSubagent(req: SubagentRequest): Promise<SubagentResult> {
    const maxDepth = this.config.subagents?.maxDepth ?? 2;
    let profile: AgentProfile | undefined;
    if (req.profile !== undefined && req.profile.trim() !== '') {
      const wanted = req.profile.trim().toLowerCase();
      profile = this.profiles.find((p) => p.name === wanted);
      if (!profile) {
        const names = this.profiles.map((p) => p.name);
        return {
          ok: false,
          status: 'error',
          report: `Unknown sub-agent profile "${req.profile}". ${names.length ? `Available profiles: ${names.join(', ')}. ` : 'No profiles are configured. '}Omit "profile" for a general sub-agent.`,
          usage: emptyUsage(),
          subagentId: '',
        };
      }
    }
    const tools = this.tools.clone();
    tools.disable('ask_user');
    // Only the main agent drafts schedules: a sub-agent's task is a part of this run, not something to repeat later.
    tools.disable('schedule_task');
    if (this.depth + 1 >= maxDepth) {
      tools.disable('agent');
      tools.disable('batch');
    }
    if (profile) {
      // Only narrows: a tool the parent does not have stays unavailable whatever the allow-list says.
      for (const t of tools.list()) if (!profileAllowsTool(profile.tools, t.name)) tools.disable(t.name);
      if (profile.permission_mode === 'read-only') {
        for (const t of tools.list()) if (t.risk === 'write' || t.risk === 'computer') tools.disable(t.name);
      }
    }
    const parentMaxTurns = this.config.maxTurns ?? 0;
    // A parent with no limit gives its sub-agents none either; otherwise half of it, at least 10.
    const defaultMaxTurns = this.config.subagents?.maxTurns ?? (parentMaxTurns > 0 ? Math.max(10, Math.floor(parentMaxTurns / 2)) : 0);
    const model = profile?.model?.trim() || undefined;
    const llm = model && model !== this.llm.model ? new LlmClient({ ...this.llm.config, model }) : this.llm;
    const contextWindow = model ? (this.config.contextWindowFor?.(model) ?? this.config.contextWindow) : this.config.contextWindow;
    const profilePrompt = profile?.system_prompt?.trim()
      ? `# Sub-agent profile: ${profile.name}\n${profile.system_prompt.trim()}`
      : profile
        ? `# Sub-agent profile: ${profile.name}\n${profile.description}`
        : '';
    const child = new Agent(
      {
        ...this.config,
        id: undefined,
        tools,
        contextWindow,
        appendSystemPrompt: [this.config.appendSystemPrompt, profilePrompt].filter(Boolean).join('\n\n') || undefined,
        extraTools: undefined,
        disabledTools: undefined,
        permissions: this.permissionEngine!,
        memory: this.memory ?? false,
        skills: this.skills ?? false,
        mcp: undefined,
        session: undefined,
        checkpoints: false,
        initialMessages: undefined,
        initialTodos: undefined,
        onEvent: undefined,
        onPermissionRequest: undefined,
        onAskUser: undefined,
        maxTurns: profile?.max_turns ?? defaultMaxTurns,
        llm,
      },
      { agent: this, depth: this.depth + 1, broker: this.broker, ...(profile ? { profile } : {}) },
    );
    const started = Date.now();
    this.emit({
      type: 'subagent_started',
      subagentId: child.id,
      toolCallId: req.toolCallId,
      description: req.description,
      prompt: req.prompt,
      depth: child.depth,
      ...(profile ? { profile: profile.name } : {}),
      ...(profile && model ? { model } : {}),
    });
    let result: RunResult;
    try {
      result = await child.run(req.prompt, { signal: req.signal });
    } catch (err) {
      result = { status: 'error', finalText: '', turns: 0, usage: emptyUsage(), error: { message: errorMessage(err), code: 'internal' } };
    }
    const usage = child.getTotalUsage();
    this.childUsage = addUsage(this.childUsage, usage);
    let report = result.finalText.trim();
    if (result.status === 'error') report = `${report ? report + '\n\n' : ''}[Sub-agent failed: ${result.error?.message ?? 'unknown error'}]`;
    else if (result.status === 'max_turns') report = `${report ? report + '\n\n' : ''}[Sub-agent stopped at its turn limit before finishing.]`;
    else if (result.status === 'aborted') report = `${report ? report + '\n\n' : ''}[Sub-agent was interrupted.]`;
    const ok = result.status === 'completed';
    this.emit({ type: 'subagent_finished', subagentId: child.id, toolCallId: req.toolCallId, ok, status: result.status, report, usage, durationMs: Date.now() - started });
    return { ok, status: result.status, report, usage, subagentId: child.id, ...(profile ? { profile: profile.name } : {}) };
  }

  // ----------------------------------------------------------------------- title

  private async generateTitle(firstPrompt: string): Promise<void> {
    const session = this.config.session;
    if (!session) return;
    try {
      const lastAssistant = [...this.messages].reverse().find((m) => m.role === 'assistant' && m.content);
      const res = await this.llm.stream({
        messages: [
          { role: 'system', content: 'You write short titles. Reply with a title of 3 to 7 words for the conversation, in the language of the user. No quotes, no punctuation at the end, nothing else.' },
          { role: 'user', content: `User request:\n${clip(firstPrompt, 1500)}\n\nAssistant result:\n${clip(messageText(lastAssistant?.content ?? ''), 600)}\n\nTitle:` },
        ],
        maxTokens: 400,
        temperature: 0.3,
        extraBody: this.config.auxiliaryRequestBody,
        signal: AbortSignal.timeout(60_000),
      });
      this.ownUsage = addUsage(this.ownUsage, res.usage);
      const title = cleanTitle(res.content);
      if (!title) return;
      await session.updateMeta({ title, titleFinal: true });
      this.emit({ type: 'session_title', title });
    } catch {
      // The prompt-derived title stays.
    }
  }
}

export function cleanTitle(raw: string): string {
  const line = raw
    .replace(/<think>[\s\S]*?<\/think>/g, '')
    .split('\n')
    .map((l) => l.trim())
    .filter(Boolean)[0];
  if (!line) return '';
  return clip(
    line
      .replace(/^(title|titel)\s*[:\-]\s*/i, '')
      .replace(/^["'“”‘’`*#\s]+|["'“”‘’`*.\s]+$/g, '')
      .trim(),
    80,
  );
}

function stripMeta(message: AssistantMessage): AssistantMessage {
  const { meta: _meta, ...rest } = message;
  return rest;
}

function safely<T>(fn: () => T, fallback: T): T {
  try {
    return fn();
  } catch {
    return fallback;
  }
}

/**
 * Why a read-only profile may not make this call, or null when it may. Reads, network lookups and shell commands the
 * classifier calls read-only pass (they still go through the normal permission check); writes, the computer tool and
 * any other command are refused.
 */
export function readOnlyRefusal(engine: PermissionEngine, q: PermissionQuery): string | null {
  switch (q.risk) {
    case 'read':
    case 'network':
      return null;
    case 'write':
      return 'may not change files or saved data';
    case 'computer':
      return 'may not control the mouse and keyboard';
    case 'exec': {
      if (q.command === undefined) return 'may only run read-only shell commands';
      const cls = engine.classify(q.command, q.cwd);
      return cls.level === 'safe' ? null : `may only run read-only shell commands (this one ${cls.reason || 'may change something'})`;
    }
    default:
      return 'may not do this';
  }
}

function sanitizeToolName(name: string): string {
  const clean = name.replace(/[^A-Za-z0-9_.-]/g, '_').slice(0, 64);
  return clean || 'unknown';
}

/** Arguments are stored as valid JSON even when the model sent garbage. */
function safeJson(raw: string): string {
  try {
    const v = JSON.parse(raw);
    return v && typeof v === 'object' && !Array.isArray(v) ? JSON.stringify(v) : '{}';
  } catch {
    return '{}';
  }
}

function rawArgsForEvent(json: string): Record<string, unknown> {
  try {
    const v = JSON.parse(json);
    return v && typeof v === 'object' && !Array.isArray(v) ? (v as Record<string, unknown>) : {};
  } catch {
    return {};
  }
}

export { AbortError };
