import type { AgentContextReport } from '../agent/context.js';
import type { RunResult, UserInput } from '../agent/agent.js';
import type { AskUserResponse, HarnessEvent, HarnessEventListener, HarnessEventPayload, PermissionResponse } from '../events.js';
import type { SessionHandle } from '../session/store.js';
import { emptyUsage, type AgentStatus, type AssistantMessage, type PermissionMode, type Risk, type TodoItem, type ToolMessage, type TranscriptMessage, type Usage, type UserMessage } from '../types.js';
import { newId } from '../util/ids.js';
import { AcpDriver } from './acp.js';
import { ClaudeCodeDriver } from './claude.js';
import { CodexDriver } from './codex.js';
import {
  FRONTIER_LABELS,
  type FrontierApprovalMode,
  type FrontierDecision,
  type FrontierDriver,
  type FrontierDriverOptions,
  type FrontierEvent,
  type FrontierPermissionAsk,
  type FrontierProvider,
  type FrontierToolKind,
  type FrontierTurnResult,
} from './types.js';

/** Moon-Pie's permission mode as the CLI's approval mode. */
export function approvalModeFor(mode: PermissionMode): FrontierApprovalMode {
  switch (mode) {
    case 'plan':
      return 'plan';
    case 'ask':
      return 'ask';
    case 'auto':
      return 'edits';
    case 'bypass':
      return 'bypass';
  }
}

export function createFrontierDriver(provider: FrontierProvider, options: FrontierDriverOptions): FrontierDriver {
  switch (provider) {
    case 'claude':
      return new ClaudeCodeDriver(options);
    case 'codex':
      return new CodexDriver(options);
    case 'gemini':
      return new AcpDriver(options, 'gemini');
  }
}

const RISK: Record<FrontierToolKind, Risk> = { read: 'read', edit: 'write', exec: 'exec', network: 'network', mcp: 'exec', other: 'exec' };

/** Where a CLI session's own id is kept in the transcript, so a reloaded session resumes the same CLI conversation. */
export const FRONTIER_META_KEY = 'frontier';

export interface FrontierMessageMeta {
  provider: FrontierProvider;
  /** The CLI's session/thread id. */
  session: string;
  model?: string;
}

/** The CLI session id recorded in a transcript (the last one wins). */
export function frontierSessionOf(messages: readonly TranscriptMessage[], provider: FrontierProvider): string | null {
  for (let i = messages.length - 1; i >= 0; i--) {
    const meta = messages[i]!.meta?.[FRONTIER_META_KEY] as FrontierMessageMeta | undefined;
    if (meta && meta.provider === provider && meta.session) return meta.session;
  }
  return null;
}

export interface FrontierAgentConfig {
  provider: FrontierProvider;
  /** How to launch the CLI; `approvals` and `resume` are set by the agent. */
  driver: Omit<FrontierDriverOptions, 'approvals' | 'resume'>;
  permissionMode: PermissionMode;
  /** Persist the transcript here (the same store as harness sessions). */
  session?: SessionHandle;
  initialMessages?: TranscriptMessage[];
  initialTodos?: TodoItem[];
  /** Resume this CLI session; default: the one recorded in `initialMessages`. */
  resume?: string;
  onEvent?: HarnessEventListener;
  /**
   * Decide an approval without a person (an unattended run, or a host policy). Return null to put it to the person.
   * Called before every `permission_requested`.
   */
  autoDecide?: (ask: FrontierPermissionAsk, mode: PermissionMode) => FrontierDecision | null;
  /** Deny an ask nobody answered after this long (0 = wait for ever). Default 30 minutes. */
  interactionTimeoutMs?: number;
  /** Pictures the CLI made. */
  onImage?: (image: Extract<FrontierEvent, { type: 'image' }>) => void;
  /** Warnings and notices from the CLI (rate limits, retries). */
  onNotice?: (notice: Extract<FrontierEvent, { type: 'notice' }>) => void;
  /** The CLI's own session id became known or changed. */
  onVendorSession?: (vendorSessionId: string, model: string | undefined) => void;
  contextWindow?: number;
  /** Tests: make the driver. */
  createDriver?: (provider: FrontierProvider, options: FrontierDriverOptions) => FrontierDriver;
}

interface OpenPermission {
  ask: FrontierPermissionAsk;
  toolCallId: string;
  timer: NodeJS.Timeout | null;
}

/**
 * A session whose agent loop is a frontier CLI. It has the parts of `Agent`'s interface that hosts use (run, steer,
 * abort, permissions, transcript, usage), and emits the same events, so the session screens, approvals cards and
 * transcripts work unchanged. The CLI does the tool calls itself; Moon-Pie shows them and answers its approvals.
 */
export class FrontierAgent {
  readonly id = newId('agt');
  readonly provider: FrontierProvider;
  private driver: FrontierDriver | null = null;
  private driverMode: FrontierApprovalMode | null = null;
  private readonly listeners = new Set<HarnessEventListener>();
  private seq = 0;
  private status: AgentStatus = 'idle';
  private messages: TranscriptMessage[];
  private todos: TodoItem[];
  private usage: Usage = emptyUsage();
  private lastUsage: Usage = emptyUsage();
  private contextTokens = 0;
  private window: number;
  private mode: PermissionMode;
  private vendorSession: string | null;
  private vendorModel: string | null = null;
  private runningTurn: Promise<RunResult> | null = null;
  private steerQueue: string[] = [];
  private permissions = new Map<string, OpenPermission>();
  private tools = new Map<string, { name: string; started: number; args: Record<string, unknown> }>();
  private aborted = false;

  constructor(private readonly config: FrontierAgentConfig) {
    this.provider = config.provider;
    this.messages = [...(config.initialMessages ?? [])];
    this.todos = [...(config.initialTodos ?? [])];
    this.mode = config.permissionMode;
    this.window = config.contextWindow ?? 200_000;
    this.vendorSession = config.resume ?? frontierSessionOf(this.messages, config.provider);
    if (config.onEvent) this.listeners.add(config.onEvent);
  }

  /** The CLI's session id (for the terminal's "open in the CLI"). */
  get vendorSessionId(): string | null {
    return this.driver?.vendorSessionId ?? this.vendorSession;
  }

  get sessionId(): string | undefined {
    return this.config.session?.id;
  }

  get contextWindow(): number {
    return this.window;
  }

  get label(): string {
    return FRONTIER_LABELS[this.provider];
  }

  on(listener: HarnessEventListener): () => void {
    this.listeners.add(listener);
    return () => this.listeners.delete(listener);
  }

  getStatus(): AgentStatus {
    return this.status;
  }

  isRunning(): boolean {
    return this.runningTurn !== null;
  }

  getMessages(): TranscriptMessage[] {
    return [...this.messages];
  }

  getTodos(): TodoItem[] {
    return [...this.todos];
  }

  getUsage(): Usage {
    return { ...this.lastUsage };
  }

  getTotalUsage(): Usage {
    return { ...this.usage };
  }

  getPermissionMode(): PermissionMode {
    return this.mode;
  }

  effectivePermissionMode(): PermissionMode {
    return this.mode;
  }

  /** Takes effect on the CLI's next turn (the CLI is relaunched on the same session with the new approval mode). */
  setPermissionMode(mode: PermissionMode): void {
    if (mode === this.mode) return;
    this.mode = mode;
    this.emit({ type: 'permission_mode_changed', mode });
  }

  async ready(): Promise<void> {
    /* nothing to load: the CLI starts on the first run */
  }

  private emit(payload: HarnessEventPayload): void {
    const event = { id: newId('evt'), seq: ++this.seq, ts: Date.now(), agentId: this.id, rootAgentId: this.id, ...(this.sessionId ? { sessionId: this.sessionId } : {}), ...payload } as HarnessEvent;
    for (const listener of this.listeners) {
      try {
        listener(event);
      } catch {
        /* a listener must not break the run */
      }
    }
  }

  private setStatus(status: AgentStatus, detail?: string): void {
    if (status === this.status) return;
    const previous = this.status;
    this.status = status;
    this.emit({ type: 'status_changed', status, previous, ...(detail ? { detail } : {}) });
  }

  private push(message: TranscriptMessage): void {
    this.messages.push(message);
    void this.config.session?.appendMessage(message).catch(() => undefined);
  }

  /** A driver in the current approval mode; a mode change or a dead process relaunches on the same CLI session. */
  private async ensureDriver(): Promise<FrontierDriver> {
    const wanted = approvalModeFor(this.mode);
    if (this.driver && (!this.driver.alive || this.driverMode !== wanted)) {
      this.vendorSession = this.driver.vendorSessionId ?? this.vendorSession;
      await this.driver.close().catch(() => undefined);
      this.driver = null;
    }
    if (!this.driver) {
      const options: FrontierDriverOptions = { ...this.config.driver, approvals: wanted, ...(this.vendorSession ? { resume: this.vendorSession } : {}) };
      this.driver = (this.config.createDriver ?? createFrontierDriver)(this.provider, options);
      this.driverMode = wanted;
    }
    return this.driver;
  }

  run(input: string | UserInput, options: { signal?: AbortSignal } = {}): Promise<RunResult> {
    if (this.runningTurn) throw new Error(`${this.label} is already working on a message`);
    const promise = this.runTurn(typeof input === 'string' ? { text: input } : input, options.signal).finally(() => {
      this.runningTurn = null;
    });
    this.runningTurn = promise;
    return promise;
  }

  private async runTurn(input: UserInput, signal: AbortSignal | undefined): Promise<RunResult> {
    this.aborted = false;
    const queued = this.steerQueue.splice(0);
    const promptText = [...queued, input.text].join('\n\n');
    const images = (input.images ?? []).flatMap((image) => ('data' in image ? [{ mimeType: image.mimeType, data: image.data }] : []));
    const userMessage: UserMessage = { role: 'user', content: promptText, meta: { id: newId('msg'), ts: Date.now() } };
    this.push(userMessage);
    this.emit({ type: 'user_message', messageId: userMessage.meta!.id as string, text: promptText, imageCount: images.length, steered: false });
    this.emit({ type: 'turn_started', turn: 1 });
    this.setStatus('thinking');

    const onAbort = (): void => this.abort('Interrupted');
    signal?.addEventListener('abort', onAbort, { once: true });
    let messageId = newId('msg');
    let segment = '';
    let reasoning = '';
    let allText = '';
    let result: FrontierTurnResult;
    try {
      const driver = await this.ensureDriver();
      if (signal?.aborted) throw new Error('aborted');
      result = await driver.prompt({ text: promptText, images }, (event) => {
        switch (event.type) {
          case 'session':
            if (event.vendorSessionId !== this.vendorSession || (event.model && event.model !== this.vendorModel)) {
              this.vendorSession = event.vendorSessionId;
              this.vendorModel = event.model ?? this.vendorModel;
              this.config.onVendorSession?.(event.vendorSessionId, event.model);
            }
            return;
          case 'text':
            segment += event.text;
            allText += event.text;
            this.setStatus('streaming');
            this.emit({ type: 'text_delta', messageId, text: event.text });
            return;
          case 'thinking':
            reasoning += event.text;
            this.emit({ type: 'thinking_delta', messageId, text: event.text });
            return;
          case 'tool_start': {
            // The text so far and the call become one assistant message, as in Moon-Pie's own loop.
            const call = { id: event.id, type: 'function' as const, function: { name: event.name, arguments: JSON.stringify(event.input) } };
            const message: AssistantMessage = { role: 'assistant', content: segment || null, ...(reasoning ? { reasoning_content: reasoning } : {}), tool_calls: [call], meta: { id: messageId, ts: Date.now(), ...this.frontierMeta() } };
            this.push(message);
            this.emit({ type: 'message_done', messageId, message, finishReason: 'tool_calls', interrupted: false });
            messageId = newId('msg');
            segment = '';
            reasoning = '';
            this.tools.set(event.id, { name: event.name, started: Date.now(), args: event.input });
            this.setStatus('running_tools');
            this.emit({ type: 'tool_call_started', toolCallId: event.id, name: event.name, args: event.input, summary: event.title, risk: RISK[event.kind] });
            return;
          }
          case 'tool_output':
            this.emit({ type: 'tool_call_progress', toolCallId: event.id, stream: 'stdout', chunk: event.chunk });
            return;
          case 'tool_end': {
            const tool = this.tools.get(event.id);
            this.tools.delete(event.id);
            const name = tool?.name ?? event.name;
            const output = event.output.length > 200_000 ? `${event.output.slice(0, 200_000)}\n… (cut)` : event.output;
            const message: ToolMessage = { role: 'tool', tool_call_id: event.id, name, content: output, meta: { id: newId('msg'), ts: Date.now(), ...(event.ok ? {} : { isError: true }) } };
            this.push(message);
            this.emit({ type: 'tool_call_finished', toolCallId: event.id, name, ok: event.ok, output, imageCount: 0, durationMs: tool ? Date.now() - tool.started : 0, outcome: event.ok ? 'ok' : 'error' });
            if (!this.tools.size) this.setStatus('thinking');
            return;
          }
          case 'permission':
            this.onPermission(event.ask);
            return;
          case 'permission_closed': {
            const open = this.permissions.get(event.id);
            if (!open) return;
            this.closePermission(event.id, { decision: 'deny' }, true);
            return;
          }
          case 'plan':
            this.todos = event.items.map((item, index) => ({ id: String(index + 1), content: item.text, status: item.status }));
            void this.config.session?.setTodos(this.todos).catch(() => undefined);
            this.emit({ type: 'todo_updated', todos: this.todos });
            return;
          case 'usage': {
            const u = event.usage;
            if (u.contextWindow) this.window = u.contextWindow;
            this.contextTokens = u.inputTokens + u.outputTokens;
            const last: Usage = { promptTokens: u.inputTokens, completionTokens: u.outputTokens, cachedTokens: u.cachedTokens, totalTokens: u.inputTokens + u.outputTokens, requests: 1 };
            this.lastUsage = last;
            this.emit({ type: 'usage', last, total: this.usage, totalWithSubagents: this.usage, contextTokens: this.contextTokens, contextWindow: this.window });
            return;
          }
          case 'image':
            this.config.onImage?.(event);
            return;
          case 'notice':
            this.config.onNotice?.(event);
            if (event.level !== 'info') this.emit({ type: 'llm_retry', attempt: 0, delayMs: 0, reason: event.text });
            return;
        }
      });
    } catch (error) {
      result = { status: this.aborted ? 'interrupted' : 'failed', text: allText, error: error instanceof Error ? error.message : String(error), usage: { inputTokens: 0, outputTokens: 0, cachedTokens: 0 } };
    } finally {
      signal?.removeEventListener('abort', onAbort);
      for (const id of [...this.permissions.keys()]) this.closePermission(id, { decision: 'deny' }, true);
    }

    // Tool calls the CLI never closed (interrupted): close them so the screen does not spin.
    for (const [id, tool] of this.tools) this.emit({ type: 'tool_call_finished', toolCallId: id, name: tool.name, ok: false, output: '', imageCount: 0, durationMs: Date.now() - tool.started, outcome: 'aborted' });
    this.tools.clear();

    const interrupted = result.status === 'interrupted' || this.aborted;
    const finalText = segment || (allText ? '' : result.text);
    const final: AssistantMessage = { role: 'assistant', content: finalText, ...(reasoning ? { reasoning_content: reasoning } : {}), meta: { id: messageId, ts: Date.now(), ...(interrupted ? { interrupted: true } : {}), ...this.frontierMeta() } };
    if (finalText || reasoning || !this.messages.length || this.messages[this.messages.length - 1]!.role !== 'assistant') this.push(final);
    this.emit({ type: 'message_done', messageId, message: final, finishReason: interrupted ? null : 'stop', interrupted });

    const turnUsage: Usage = { promptTokens: result.usage.inputTokens, completionTokens: result.usage.outputTokens, cachedTokens: result.usage.cachedTokens, totalTokens: result.usage.inputTokens + result.usage.outputTokens, requests: 1 };
    this.usage = { promptTokens: this.usage.promptTokens + turnUsage.promptTokens, completionTokens: this.usage.completionTokens + turnUsage.completionTokens, cachedTokens: this.usage.cachedTokens + turnUsage.cachedTokens, totalTokens: this.usage.totalTokens + turnUsage.totalTokens, requests: this.usage.requests + 1 };
    this.emit({ type: 'usage', last: turnUsage, total: this.usage, totalWithSubagents: this.usage, contextTokens: this.contextTokens || turnUsage.promptTokens, contextWindow: this.window });
    if (this.vendorSession) void this.config.session?.updateMeta({ model: this.vendorModel ?? FRONTIER_LABELS[this.provider] }).catch(() => undefined);

    const status = interrupted ? 'aborted' : result.status === 'failed' ? 'error' : 'completed';
    this.setStatus(status === 'aborted' ? 'aborted' : status === 'error' ? 'error' : 'done', result.error);
    const text = allText || result.text;
    return { status, finalText: text, turns: 1, usage: turnUsage, ...(status === 'error' ? { error: { code: 'frontier_cli', message: result.error ?? `${this.label} failed` } } : {}) };
  }

  private frontierMeta(): Record<string, unknown> {
    const session = this.driver?.vendorSessionId ?? this.vendorSession;
    if (!session) return {};
    const meta: FrontierMessageMeta = { provider: this.provider, session, ...(this.vendorModel ? { model: this.vendorModel } : {}) };
    return { [FRONTIER_META_KEY]: meta };
  }

  private onPermission(ask: FrontierPermissionAsk): void {
    const auto = this.config.autoDecide?.(ask, this.mode) ?? null;
    const toolCallId = ask.toolCallId ?? ask.id;
    if (auto) {
      this.driver?.respond(ask.id, auto);
      this.emit({ type: 'permission_resolved', requestId: ask.id, toolCallId, decision: auto, ...(auto === 'allow_always' ? { scope: 'session' as const } : {}) });
      return;
    }
    const timeoutMs = this.config.interactionTimeoutMs ?? 30 * 60_000;
    const timer = timeoutMs > 0 ? setTimeout(() => this.closePermission(ask.id, { decision: 'deny', timedOut: true }, false), timeoutMs) : null;
    timer?.unref?.();
    this.permissions.set(ask.id, { ask, toolCallId, timer });
    this.setStatus('waiting_permission');
    this.emit({
      type: 'permission_requested',
      requestId: ask.id,
      toolCallId,
      tool: ask.tool,
      risk: RISK[ask.kind],
      summary: ask.title,
      reason: ask.reason || `${this.label} asks before it does this.`,
      dangerous: ask.kind === 'exec' && /\brm\s+-[a-z]*r|sudo|mkfs|dd\s+if=|>\s*\/dev\//i.test(String(ask.input.command ?? '')),
      suggestedRule: ask.canAlways ? `${this.label}: ${ask.tool}` : null,
      args: ask.input,
    });
  }

  private closePermission(id: string, response: PermissionResponse, cancelled: boolean): boolean {
    const open = this.permissions.get(id);
    if (!open) return false;
    this.permissions.delete(id);
    if (open.timer) clearTimeout(open.timer);
    if (!cancelled) {
      const decision: FrontierDecision = response.decision;
      this.driver?.respond(id, decision, response.feedback);
    }
    this.emit({
      type: 'permission_resolved',
      requestId: id,
      toolCallId: open.toolCallId,
      decision: response.decision,
      ...(response.decision === 'allow_always' ? { scope: 'session' as const } : {}),
      ...(response.feedback ? { feedback: response.feedback } : {}),
      ...(response.timedOut ? { timedOut: true } : {}),
      ...(cancelled ? { cancelled: true } : {}),
    });
    if (!this.permissions.size && this.runningTurn) this.setStatus(this.tools.size ? 'running_tools' : 'thinking');
    return true;
  }

  resolvePermission(requestId: string, response: PermissionResponse): boolean {
    return this.closePermission(requestId, response, false);
  }

  /** CLIs ask their questions in their answer text; there are no separate questions to resolve. */
  resolveAskUser(_requestId: string, _response: AskUserResponse): boolean {
    return false;
  }

  /** Pending approvals (for hosts that list them). */
  openPermissions(): FrontierPermissionAsk[] {
    return [...this.permissions.values()].map((open) => open.ask);
  }

  steer(input: string | UserInput): void {
    const text = typeof input === 'string' ? input : input.text;
    if (!text.trim()) return;
    const driver = this.driver;
    if (this.runningTurn && driver?.steer) {
      void driver.steer(text).then((ok) => {
        if (!ok) this.steerQueue.push(text);
      });
      this.emit({ type: 'user_message', messageId: newId('msg'), text, imageCount: 0, steered: true });
      return;
    }
    this.steerQueue.push(text);
  }

  abort(_reason = 'Interrupted by user'): void {
    if (!this.runningTurn) return;
    this.aborted = true;
    void this.driver?.interrupt();
  }

  /** Remember an exchange made elsewhere (a swarm's answer) in the transcript. */
  recordExchange(userText: string | null, assistantText: string): void {
    if (userText) this.push({ role: 'user', content: userText, meta: { id: newId('msg'), ts: Date.now() } });
    this.push({ role: 'assistant', content: assistantText, meta: { id: newId('msg'), ts: Date.now() } });
  }

  async idle(): Promise<void> {
    await this.runningTurn?.catch(() => undefined);
  }

  async compact(): Promise<boolean> {
    // The CLI manages its own context (Claude Code and Codex compact on their own).
    return false;
  }

  estimateContextTokens(): number {
    return this.contextTokens;
  }

  async contextReport(): Promise<AgentContextReport> {
    return { used: this.contextTokens, window: this.window, compactAt: null, measured: this.contextTokens > 0, parts: [{ key: 'messages', tokens: this.contextTokens }], tools: [], instructionFiles: [], memory: { tokens: 0, lines: 0 }, skills: [] };
  }

  async dispose(): Promise<void> {
    this.abort('disposed');
    await this.driver?.close().catch(() => undefined);
    this.driver = null;
    await this.config.session?.flush().catch(() => undefined);
  }
}
