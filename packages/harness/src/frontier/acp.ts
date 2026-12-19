import { asRecord, asString, JsonRpcPeer, oneLine, RpcError } from './process.js';
import {
  emptyFrontierUsage,
  type FrontierDecision,
  type FrontierDriver,
  type FrontierDriverOptions,
  type FrontierEvent,
  type FrontierPermissionAsk,
  type FrontierPromptInput,
  type FrontierProvider,
  type FrontierToolKind,
  type FrontierTurnResult,
  type FrontierUsage,
} from './types.js';

export const ACP_PROTOCOL_VERSION = 1;

function kindOf(kind: string): FrontierToolKind {
  switch (kind) {
    case 'read':
    case 'search':
    case 'think':
      return 'read';
    case 'edit':
    case 'delete':
    case 'move':
      return 'edit';
    case 'execute':
      return 'exec';
    case 'fetch':
      return 'network';
    default:
      return 'other';
  }
}

/** Text of ACP tool-call content (plain text, diffs, nested content blocks). */
function contentText(content: unknown): string {
  if (!Array.isArray(content)) return '';
  return content
    .map((entry) => {
      const item = asRecord(entry);
      if (item.type === 'content') {
        const block = asRecord(item.content);
        return block.type === 'text' ? asString(block.text) : block.type === 'image' ? '[picture]' : '';
      }
      if (item.type === 'diff') return `--- ${asString(item.path)}\n${asString(item.newText)}`;
      return '';
    })
    .filter(Boolean)
    .join('\n');
}

interface OpenAsk {
  options: { optionId: string; kind: string }[];
  resolve: (outcome: Record<string, unknown>) => void;
}

/**
 * An Agent Client Protocol agent (Antigravity's `agy acp`, or any other ACP agent such as Gemini CLI with an API key).
 * One process per Moon-Pie session; `session/new` (or `session/resume`) on start, `session/prompt` per turn,
 * `session/update` notifications stream the work, `session/request_permission` asks Moon-Pie.
 */
export class AcpDriver implements FrontierDriver {
  private peer: JsonRpcPeer | null = null;
  private sessionId: string | null;
  private modelName: string | null = null;
  private started: Promise<void> | null = null;
  private onEvent: ((event: FrontierEvent) => void) | null = null;
  private turn: { text: string; usage: FrontierUsage } | null = null;
  private asks = new Map<string, OpenAsk>();
  private nextAsk = 1;
  /** While `session/load` replays the old conversation: its updates are history, not new work. */
  private replaying = false;
  private toolTitles = new Map<string, string>();
  capabilities: Record<string, unknown> = {};

  constructor(
    private readonly options: FrontierDriverOptions,
    readonly provider: FrontierProvider = 'gemini',
  ) {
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
    return this.peer?.process.alive ?? false;
  }

  launchArgs(): string[] {
    return [...(this.options.args ?? ['acp']), ...(this.options.extraArgs ?? [])];
  }

  private mcpServers(): unknown[] {
    const http = asRecord(this.capabilities.mcpCapabilities).http === true;
    if (!http) return [];
    return (this.options.mcpServers ?? []).map((server) => ({ type: 'http', name: server.name, url: server.url, headers: Object.entries(server.headers ?? {}).map(([name, value]) => ({ name, value })) }));
  }

  private systemPrompt(): Record<string, unknown> {
    const supported = asRecord(this.capabilities.sessionCapabilities).systemPrompt;
    if (!this.options.systemAppend || !supported) return {};
    return { systemPrompt: { mode: 'append', content: [{ type: 'text', text: this.options.systemAppend }] } };
  }

  start(): Promise<void> {
    if (this.started) return this.started;
    this.peer = new JsonRpcPeer(this.options.binary, this.launchArgs(), {
      ...this.options,
      onExit: (code, signal) => {
        for (const open of this.asks.values()) open.resolve({ outcome: 'cancelled' });
        this.asks.clear();
        this.options.onExit?.(code, signal);
      },
    }, true, (method, params) => this.onRequest(method, params), (method, params) => this.onNotification(method, params));
    this.peer.start();
    this.started = (async () => {
      const init = asRecord(
        await this.peer!.request('initialize', {
          protocolVersion: ACP_PROTOCOL_VERSION,
          clientCapabilities: { fs: { readTextFile: false, writeTextFile: false }, terminal: false },
          clientInfo: { name: this.options.clientName ?? 'moonpie', title: 'Moon-Pie', version: this.options.clientVersion ?? '0' },
        }),
      );
      this.capabilities = asRecord(init.agentCapabilities);
      const common = { cwd: this.options.cwd, mcpServers: this.mcpServers(), ...this.systemPrompt() };
      let result: Record<string, unknown> | null = null;
      if (this.sessionId) {
        const sessionCaps = asRecord(this.capabilities.sessionCapabilities);
        try {
          if (sessionCaps.resume) result = asRecord(await this.peer!.request('session/resume', { sessionId: this.sessionId, ...common }));
          else if (this.capabilities.loadSession === true) {
            this.replaying = true;
            result = asRecord(await this.peer!.request('session/load', { sessionId: this.sessionId, ...common }));
          }
        } catch {
          result = null; // a session the CLI no longer has: start a new one
        } finally {
          this.replaying = false;
        }
        if (!result) this.sessionId = null;
      }
      if (!this.sessionId) {
        result = asRecord(await this.peer!.request('session/new', common));
        this.sessionId = asString(result.sessionId);
      }
      await this.applyModel(result ?? {});
    })();
    return this.started;
  }

  /** Pick the configured model through the session's `model` config option, when the agent has one. */
  private async applyModel(result: Record<string, unknown>): Promise<void> {
    const options = Array.isArray(result.configOptions) ? result.configOptions.map(asRecord) : [];
    const model = options.find((option) => option.category === 'model');
    if (!model) return;
    this.modelName = asString(model.currentValue) || null;
    const wanted = this.options.model;
    if (!wanted || wanted === this.modelName) return;
    try {
      await this.peer!.request('session/set_config_option', { sessionId: this.sessionId, configId: model.id, value: wanted });
      this.modelName = wanted;
    } catch (error) {
      this.emit({ type: 'notice', text: `could not switch to ${wanted}: ${error instanceof Error ? error.message : String(error)}`, level: 'warning' });
    }
  }

  private emit(event: FrontierEvent): void {
    this.onEvent?.(event);
  }

  async prompt(input: FrontierPromptInput, onEvent: (event: FrontierEvent) => void): Promise<FrontierTurnResult> {
    if (this.turn) throw new Error('a turn is already running');
    this.onEvent = onEvent;
    await this.start();
    if (this.sessionId) this.emit({ type: 'session', vendorSessionId: this.sessionId, ...(this.modelName ? { model: this.modelName } : {}) });
    const images = asRecord(this.capabilities.promptCapabilities).image === true ? input.images ?? [] : [];
    const prompt: unknown[] = [{ type: 'text', text: input.text }, ...images.map((image) => ({ type: 'image', mimeType: image.mimeType, data: image.data }))];
    this.turn = { text: '', usage: emptyFrontierUsage() };
    try {
      const result = asRecord(await this.peer!.request('session/prompt', { sessionId: this.sessionId, prompt }));
      const stop = asString(result.stopReason);
      const usage = this.readUsage(result) ?? this.turn.usage;
      const text = this.turn.text;
      return { status: stop === 'cancelled' ? 'interrupted' : stop === 'refusal' ? 'failed' : 'completed', text, ...(stop === 'refusal' ? { error: 'the model refused' } : {}), usage };
    } catch (error) {
      return { status: 'failed', text: this.turn?.text ?? '', error: error instanceof Error ? error.message : String(error), usage: this.turn?.usage ?? emptyFrontierUsage() };
    } finally {
      this.turn = null;
      for (const [id, open] of this.asks) {
        open.resolve({ outcome: 'cancelled' });
        this.emit({ type: 'permission_closed', id });
      }
      this.asks.clear();
    }
  }

  private readUsage(result: Record<string, unknown>): FrontierUsage | null {
    const usage = asRecord(result.usage);
    if (!Object.keys(usage).length) return null;
    const num = (value: unknown): number => (typeof value === 'number' ? value : 0);
    return { inputTokens: num(usage.inputTokens), outputTokens: num(usage.outputTokens), cachedTokens: num(usage.cachedReadTokens) };
  }

  respond(id: string, decision: FrontierDecision): boolean {
    const open = this.asks.get(id);
    if (!open) return false;
    this.asks.delete(id);
    const wanted = decision === 'allow_once' ? ['allow_once', 'allow_always'] : decision === 'allow_always' ? ['allow_always', 'allow_once'] : ['reject_once', 'reject_always'];
    const option = wanted.map((kind) => open.options.find((o) => o.kind === kind)).find(Boolean);
    open.resolve(option ? { outcome: 'selected', optionId: option.optionId } : { outcome: 'cancelled' });
    return true;
  }

  async interrupt(): Promise<void> {
    if (!this.turn || !this.sessionId) return;
    this.peer?.notify('session/cancel', { sessionId: this.sessionId });
    for (const [id, open] of this.asks) {
      open.resolve({ outcome: 'cancelled' });
      this.emit({ type: 'permission_closed', id });
    }
    this.asks.clear();
  }

  async close(): Promise<void> {
    await this.peer?.process.close();
  }

  private async onRequest(method: string, params: Record<string, unknown>): Promise<unknown> {
    if (method !== 'session/request_permission') throw new RpcError(`Moon-Pie does not offer ${method}`, -32601);
    const toolCall = asRecord(params.toolCall);
    const options = (Array.isArray(params.options) ? params.options : []).map((o) => {
      const r = asRecord(o);
      return { optionId: asString(r.optionId), kind: asString(r.kind) };
    });
    const id = `acp-${this.nextAsk++}`;
    const toolCallId = asString(toolCall.toolCallId);
    const rawInput = asRecord(toolCall.rawInput);
    const ask: FrontierPermissionAsk = {
      id,
      tool: asString(toolCall.name) || asString(toolCall.kind) || 'tool',
      kind: kindOf(asString(toolCall.kind)),
      title: asString(toolCall.title) || this.toolTitles.get(toolCallId) || 'Use a tool',
      reason: contentText(toolCall.content),
      input: rawInput,
      canAlways: options.some((o) => o.kind === 'allow_always'),
      ...(toolCallId ? { toolCallId } : {}),
    };
    const outcome = await new Promise<Record<string, unknown>>((resolve) => {
      this.asks.set(id, { options, resolve });
      this.emit({ type: 'permission', ask });
    });
    return { outcome };
  }

  private onNotification(method: string, params: Record<string, unknown>): void {
    if (method !== 'session/update' || this.replaying) return;
    const update = asRecord(params.update);
    switch (update.sessionUpdate) {
      case 'agent_message_chunk': {
        const block = asRecord(update.content);
        if (block.type === 'text') {
          const text = asString(block.text);
          if (this.turn) this.turn.text += text;
          this.emit({ type: 'text', text });
        } else if (block.type === 'image') {
          this.emit({ type: 'image', mimeType: asString(block.mimeType) || 'image/png', data: asString(block.data) });
        }
        return;
      }
      case 'agent_thought_chunk': {
        const block = asRecord(update.content);
        if (block.type === 'text') this.emit({ type: 'thinking', text: asString(block.text) });
        return;
      }
      case 'tool_call': {
        const id = asString(update.toolCallId);
        const title = asString(update.title) || 'Tool';
        this.toolTitles.set(id, title);
        this.emit({ type: 'tool_start', id, name: asString(update.name) || asString(update.kind) || 'tool', kind: kindOf(asString(update.kind)), title: oneLine(title), input: asRecord(update.rawInput) });
        this.emitToolImages(update.content);
        this.maybeEnd(id, update);
        return;
      }
      case 'tool_call_update': {
        const id = asString(update.toolCallId);
        if (typeof update.title === 'string') this.toolTitles.set(id, update.title);
        const text = contentText(update.content);
        if (text && update.status !== 'completed' && update.status !== 'failed') this.emit({ type: 'tool_output', id, chunk: text });
        this.emitToolImages(update.content);
        this.maybeEnd(id, update);
        return;
      }
      case 'plan': {
        const entries = Array.isArray(update.entries) ? update.entries : [];
        this.emit({
          type: 'plan',
          items: entries.map((entry) => {
            const e = asRecord(entry);
            const status = e.status === 'completed' || e.status === 'in_progress' ? e.status : 'pending';
            return { text: asString(e.content), status };
          }),
        });
        return;
      }
      case 'usage_update': {
        const used = typeof update.used === 'number' ? update.used : 0;
        const size = typeof update.size === 'number' ? update.size : 0;
        const usage: FrontierUsage = { inputTokens: used, outputTokens: 0, cachedTokens: 0, ...(size ? { contextWindow: size } : {}) };
        if (this.turn) this.turn.usage = usage;
        this.emit({ type: 'usage', usage });
        return;
      }
      case 'notice': {
        this.emit({ type: 'notice', text: asString(update.message) || asString(update.text), level: update.severity === 'error' ? 'error' : update.severity === 'warning' ? 'warning' : 'info' });
        return;
      }
      default:
        return;
    }
  }

  private emitToolImages(content: unknown): void {
    if (!Array.isArray(content)) return;
    for (const entry of content) {
      const item = asRecord(entry);
      const block = asRecord(item.content);
      if (item.type === 'content' && block.type === 'image' && asString(block.data)) this.emit({ type: 'image', mimeType: asString(block.mimeType) || 'image/png', data: asString(block.data) });
    }
  }

  private maybeEnd(id: string, update: Record<string, unknown>): void {
    if (update.status !== 'completed' && update.status !== 'failed') return;
    const raw = update.rawOutput;
    const output = contentText(update.content) || (raw === undefined || raw === null ? '' : typeof raw === 'string' ? raw : JSON.stringify(raw));
    this.emit({ type: 'tool_end', id, name: this.toolTitles.get(id) ?? '', ok: update.status === 'completed', output });
  }
}
