import { randomUUID } from 'node:crypto';
import { asRecord, asString, JsonLineProcess, oneLine } from './process.js';
import {
  emptyFrontierUsage,
  type FrontierDecision,
  type FrontierDriver,
  type FrontierDriverOptions,
  type FrontierEvent,
  type FrontierPermissionAsk,
  type FrontierPromptInput,
  type FrontierToolKind,
  type FrontierTurnResult,
  type FrontierUsage,
} from './types.js';

const MODE_FLAG: Record<FrontierDriverOptions['approvals'], string> = {
  ask: 'default',
  edits: 'acceptEdits',
  plan: 'plan',
  bypass: 'bypassPermissions',
};

/** What kind of action a Claude Code tool is, for icons and the risk shown on approvals. */
export function claudeToolKind(name: string): FrontierToolKind {
  if (name.startsWith('mcp__')) return 'mcp';
  if (/^(Bash|BashOutput|KillShell|KillBash|PowerShell)$/.test(name)) return 'exec';
  if (/^(Edit|MultiEdit|Write|NotebookEdit)$/.test(name)) return 'edit';
  if (/^(Read|Glob|Grep|LS|NotebookRead|TodoWrite|TodoRead)$/.test(name)) return 'read';
  if (/^(WebFetch|WebSearch)$/.test(name)) return 'network';
  return 'other';
}

/** One line for a Claude Code tool call (`Run: npm test`, `Edit src/x.ts`). */
export function claudeToolTitle(name: string, input: Record<string, unknown>): string {
  const pick = (...keys: string[]): string => {
    for (const key of keys) if (typeof input[key] === 'string' && input[key]) return input[key] as string;
    return '';
  };
  switch (name) {
    case 'Bash':
      return `Run: ${oneLine(pick('command'))}`;
    case 'Edit':
    case 'MultiEdit':
    case 'Write':
    case 'Read':
    case 'NotebookEdit':
      return `${name} ${pick('file_path', 'notebook_path')}`.trim();
    case 'Glob':
    case 'Grep':
      return `${name} ${oneLine(pick('pattern'))}`.trim();
    case 'WebFetch':
      return `Fetch ${pick('url')}`.trim();
    case 'WebSearch':
      return `Search: ${oneLine(pick('query'))}`;
    case 'Task':
    case 'Agent':
      return `Sub-agent: ${oneLine(pick('description', 'prompt'))}`;
    default: {
      const first = Object.values(input).find((value) => typeof value === 'string') as string | undefined;
      return first ? `${name}: ${oneLine(first, 100)}` : name;
    }
  }
}

function toolResultText(content: unknown): string {
  if (typeof content === 'string') return content;
  if (Array.isArray(content)) {
    return content
      .map((part) => {
        const record = asRecord(part);
        if (record.type === 'text') return asString(record.text);
        if (record.type === 'image') return '[image]';
        return '';
      })
      .join('');
  }
  return '';
}

function usageFrom(raw: unknown, base: FrontierUsage = emptyFrontierUsage()): FrontierUsage {
  const u = asRecord(raw);
  const num = (value: unknown): number => (typeof value === 'number' && Number.isFinite(value) ? value : 0);
  const cached = num(u.cache_read_input_tokens);
  return {
    ...base,
    inputTokens: num(u.input_tokens) + cached + num(u.cache_creation_input_tokens),
    outputTokens: num(u.output_tokens),
    cachedTokens: cached,
  };
}

interface OpenAsk {
  requestId: string;
  ask: FrontierPermissionAsk;
  suggestions: unknown[];
}

/**
 * Claude Code over its stream-json protocol: one long-lived `claude` process per session, user turns written to
 * stdin, everything it does read from stdout, approval prompts as `can_use_tool` control requests.
 */
export class ClaudeCodeDriver implements FrontierDriver {
  readonly provider = 'claude' as const;
  private proc: JsonLineProcess | null = null;
  private sessionId: string | null;
  private modelName: string | null = null;
  private onEvent: ((event: FrontierEvent) => void) | null = null;
  private turn: { resolve: (result: FrontierTurnResult) => void; text: string; sawDelta: boolean } | null = null;
  private controlWaiters = new Map<string, { resolve: (value: Record<string, unknown>) => void; reject: (error: Error) => void }>();
  private asks = new Map<string, OpenAsk>();
  private initialized: Promise<void> | null = null;
  private interrupting = false;
  /** Tool calls of sub-agents (Task) map to their parent call, so their work shows as that call's progress. */
  private toolNames = new Map<string, string>();

  constructor(private readonly options: FrontierDriverOptions) {
    this.sessionId = options.resume ?? null;
  }

  get vendorSessionId(): string | null {
    return this.sessionId;
  }

  get model(): string | null {
    return this.modelName;
  }

  get running(): boolean {
    return this.turn !== null;
  }

  get alive(): boolean {
    return this.proc?.alive ?? false;
  }

  /** The launch arguments (exported for tests and for the docs' "what runs" line). */
  launchArgs(): string[] {
    const o = this.options;
    const args = [...(o.args ?? []), '--output-format', 'stream-json', '--input-format', 'stream-json', '--verbose', '--include-partial-messages', '--permission-prompt-tool', 'stdio', '--permission-mode', MODE_FLAG[o.approvals]];
    if (o.approvals === 'bypass') args.push('--allow-dangerously-skip-permissions');
    if (o.model) args.push('--model', o.model);
    if (o.resume) args.push('--resume', o.resume);
    if (o.mcpServers?.length) {
      const mcpServers = Object.fromEntries(o.mcpServers.map((server) => [server.name, { type: 'http', url: server.url, ...(server.headers ? { headers: server.headers } : {}) }]));
      args.push('--mcp-config', JSON.stringify({ mcpServers }));
    }
    args.push(...(o.extraArgs ?? []));
    return args;
  }

  start(): Promise<void> {
    if (this.initialized) return this.initialized;
    this.proc = new JsonLineProcess(this.options.binary, this.launchArgs(), {
      ...this.options,
      onExit: (code, signal) => {
        const reason = this.proc?.describeExit() ?? 'the CLI stopped';
        for (const waiter of this.controlWaiters.values()) waiter.reject(new Error(reason));
        this.controlWaiters.clear();
        this.finishTurn({ status: 'failed', text: this.turn?.text ?? '', error: reason, usage: emptyFrontierUsage() });
        this.options.onExit?.(code, signal);
      },
    }, (message) => this.onMessage(message), (line) => this.emit({ type: 'notice', text: line, level: 'info' }));
    this.proc.start();
    this.initialized = this.control({
      subtype: 'initialize',
      hooks: null,
      ...(this.options.systemAppend ? { appendSystemPrompt: this.options.systemAppend } : {}),
    }).then(() => undefined);
    return this.initialized;
  }

  private emit(event: FrontierEvent): void {
    this.onEvent?.(event);
  }

  private control(request: Record<string, unknown>): Promise<Record<string, unknown>> {
    const requestId = randomUUID();
    return new Promise((resolve, reject) => {
      this.controlWaiters.set(requestId, { resolve, reject });
      if (!this.proc?.send({ type: 'control_request', request_id: requestId, request })) {
        this.controlWaiters.delete(requestId);
        reject(new Error(this.proc?.describeExit() ?? 'the CLI is not running'));
      }
    });
  }

  async prompt(input: FrontierPromptInput, onEvent: (event: FrontierEvent) => void): Promise<FrontierTurnResult> {
    if (this.turn) throw new Error('a turn is already running');
    await this.start();
    this.onEvent = onEvent;
    const content: unknown[] = [];
    for (const image of input.images ?? []) content.push({ type: 'image', source: { type: 'base64', media_type: image.mimeType, data: image.data } });
    content.push({ type: 'text', text: input.text });
    return new Promise<FrontierTurnResult>((resolve) => {
      this.turn = { resolve, text: '', sawDelta: false };
      const sent = this.proc?.send({ type: 'user', message: { role: 'user', content: content.length === 1 ? input.text : content }, parent_tool_use_id: null, session_id: this.sessionId ?? '' });
      if (!sent) this.finishTurn({ status: 'failed', text: '', error: this.proc?.describeExit() ?? 'the CLI is not running', usage: emptyFrontierUsage() });
    });
  }

  async steer(text: string): Promise<boolean> {
    // Claude Code queues a user message sent mid-turn and reads it at its next step.
    if (!this.proc?.alive) return false;
    return this.proc.send({ type: 'user', message: { role: 'user', content: text }, parent_tool_use_id: null, session_id: this.sessionId ?? '' });
  }

  respond(id: string, decision: FrontierDecision, feedback?: string): boolean {
    const open = this.asks.get(id);
    if (!open) return false;
    this.asks.delete(id);
    const response =
      decision === 'deny'
        ? { behavior: 'deny', message: feedback?.trim() || 'The person declined this in Moon-Pie.' }
        : { behavior: 'allow', updatedInput: open.ask.input, ...(decision === 'allow_always' && open.suggestions.length ? { updatedPermissions: open.suggestions } : {}) };
    this.proc?.send({ type: 'control_response', response: { subtype: 'success', request_id: open.requestId, response } });
    return true;
  }

  async interrupt(): Promise<void> {
    if (!this.turn) return;
    this.interrupting = true;
    await this.control({ subtype: 'interrupt' }).catch(() => undefined);
  }

  async close(): Promise<void> {
    await this.proc?.close();
  }

  private finishTurn(result: FrontierTurnResult): void {
    const turn = this.turn;
    if (!turn) return;
    this.turn = null;
    this.interrupting = false;
    for (const id of this.asks.keys()) this.emit({ type: 'permission_closed', id });
    this.asks.clear();
    turn.resolve(result);
  }

  private onMessage(message: Record<string, unknown>): void {
    switch (message.type) {
      case 'control_response': {
        const response = asRecord(message.response);
        const waiter = this.controlWaiters.get(asString(response.request_id));
        if (!waiter) return;
        this.controlWaiters.delete(asString(response.request_id));
        if (response.subtype === 'error') waiter.reject(new Error(asString(response.error) || 'control request failed'));
        else waiter.resolve(asRecord(response.response));
        return;
      }
      case 'control_request':
        this.onControlRequest(asString(message.request_id), asRecord(message.request));
        return;
      case 'control_cancel_request': {
        const requestId = asString(message.request_id);
        for (const [id, open] of this.asks) {
          if (open.requestId !== requestId) continue;
          this.asks.delete(id);
          this.emit({ type: 'permission_closed', id });
        }
        return;
      }
      case 'system': {
        if (message.subtype === 'init') {
          this.sessionId = asString(message.session_id) || this.sessionId;
          this.modelName = asString(message.model) || this.modelName;
          if (this.sessionId) this.emit({ type: 'session', vendorSessionId: this.sessionId, ...(this.modelName ? { model: this.modelName } : {}) });
        } else if (message.subtype === 'api_retry' || message.subtype === 'notice' || message.subtype === 'status') {
          const text = asString(message.message) || asString(message.status) || asString(message.subtype);
          if (text) this.emit({ type: 'notice', text, level: message.subtype === 'api_retry' ? 'warning' : 'info' });
        }
        return;
      }
      case 'stream_event':
        this.onStreamEvent(message);
        return;
      case 'assistant':
        this.onAssistant(message);
        return;
      case 'user':
        this.onUserEcho(message);
        return;
      case 'result':
        this.onResult(message);
        return;
      default:
        return;
    }
  }

  private onControlRequest(requestId: string, request: Record<string, unknown>): void {
    if (request.subtype !== 'can_use_tool') {
      // Hooks and other host features Moon-Pie does not offer: answer so the CLI does not wait.
      this.proc?.send({ type: 'control_response', response: { subtype: 'error', request_id: requestId, error: `Moon-Pie does not handle ${asString(request.subtype)}` } });
      return;
    }
    const tool = asString(request.tool_name);
    const input = asRecord(request.input);
    const suggestions = Array.isArray(request.permission_suggestions) ? request.permission_suggestions : [];
    const id = `claude-${requestId}`;
    const ask: FrontierPermissionAsk = {
      id,
      tool,
      kind: claudeToolKind(tool),
      title: asString(request.title) || claudeToolTitle(tool, input),
      reason: asString(request.decision_reason).replace(/\u001b\[[0-9;]*m/g, '') || asString(request.description),
      input,
      canAlways: request.suppress_always_allow_rule !== true,
      ...(asString(request.tool_use_id) ? { toolCallId: asString(request.tool_use_id) } : {}),
    };
    this.asks.set(id, { requestId, ask, suggestions });
    this.emit({ type: 'permission', ask });
  }

  private onStreamEvent(message: Record<string, unknown>): void {
    if (message.parent_tool_use_id) return; // a sub-agent's stream: its tool calls show under the parent
    const event = asRecord(message.event);
    if (event.type !== 'content_block_delta') return;
    const delta = asRecord(event.delta);
    if (delta.type === 'text_delta' && typeof delta.text === 'string') {
      if (this.turn) {
        this.turn.text += delta.text;
        this.turn.sawDelta = true;
      }
      this.emit({ type: 'text', text: delta.text });
    } else if (delta.type === 'thinking_delta' && typeof delta.thinking === 'string') {
      if (this.turn) this.turn.sawDelta = true;
      this.emit({ type: 'thinking', text: delta.thinking });
    }
  }

  private onAssistant(message: Record<string, unknown>): void {
    const inner = asRecord(message.message);
    const content = Array.isArray(inner.content) ? inner.content : [];
    const parent = asString(message.parent_tool_use_id);
    for (const part of content) {
      const block = asRecord(part);
      if (block.type === 'tool_use') {
        const id = asString(block.id);
        const name = asString(block.name);
        const input = asRecord(block.input);
        this.toolNames.set(id, name);
        if (parent) {
          this.emit({ type: 'tool_output', id: parent, chunk: `• ${claudeToolTitle(name, input)}\n` });
          continue;
        }
        this.emit({ type: 'tool_start', id, name, kind: claudeToolKind(name), title: claudeToolTitle(name, input), input });
        if (name === 'TodoWrite' && Array.isArray(input.todos)) {
          this.emit({
            type: 'plan',
            items: input.todos.map((todo) => {
              const t = asRecord(todo);
              const status = t.status === 'completed' || t.status === 'in_progress' ? t.status : 'pending';
              return { text: asString(t.content) || asString(t.activeForm), status };
            }),
          });
        }
      } else if (!parent && !this.turn?.sawDelta) {
        // No partial stream for this message (older CLI or a replay): take the text from the whole message.
        if (block.type === 'text' && typeof block.text === 'string') {
          if (this.turn) this.turn.text += block.text;
          this.emit({ type: 'text', text: block.text });
        } else if (block.type === 'thinking' && typeof block.thinking === 'string') {
          this.emit({ type: 'thinking', text: block.thinking });
        }
      }
    }
    if (this.turn) this.turn.sawDelta = false;
    if (!parent && inner.usage) this.emit({ type: 'usage', usage: usageFrom(inner.usage) });
  }

  private onUserEcho(message: Record<string, unknown>): void {
    const inner = asRecord(message.message);
    const content = Array.isArray(inner.content) ? inner.content : [];
    const parent = asString(message.parent_tool_use_id);
    for (const part of content) {
      const block = asRecord(part);
      if (block.type !== 'tool_result') continue;
      const id = asString(block.tool_use_id);
      if (parent) continue;
      this.emit({ type: 'tool_end', id, name: this.toolNames.get(id) ?? '', ok: block.is_error !== true, output: toolResultText(block.content) });
    }
  }

  private onResult(message: Record<string, unknown>): void {
    const usage = usageFrom(message.usage);
    if (typeof message.total_cost_usd === 'number') usage.costUsd = message.total_cost_usd;
    const modelUsage = asRecord(message.modelUsage);
    for (const value of Object.values(modelUsage)) {
      const window = asRecord(value).contextWindow;
      if (typeof window === 'number') usage.contextWindow = window;
    }
    if (asString(message.session_id)) this.sessionId = asString(message.session_id);
    this.emit({ type: 'usage', usage });
    const isError = message.is_error === true || (typeof message.subtype === 'string' && message.subtype !== 'success');
    const interrupted = this.interrupting || asString(message.subtype) === 'error_during_execution' && /interrupt/i.test(JSON.stringify(message.errors ?? ''));
    const text = this.turn?.text || asString(message.result);
    const errors = Array.isArray(message.errors) ? message.errors.map(String).join('; ') : '';
    this.finishTurn({
      status: interrupted ? 'interrupted' : isError ? 'failed' : 'completed',
      text,
      ...(isError && !interrupted ? { error: errors || asString(message.result) || asString(message.subtype) } : {}),
      usage,
    });
  }
}
