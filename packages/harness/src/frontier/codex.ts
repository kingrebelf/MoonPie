import { asRecord, asString, JsonRpcPeer, oneLine, RpcError } from './process.js';
import {
  emptyFrontierUsage,
  type FrontierDecision,
  type FrontierDriver,
  type FrontierDriverOptions,
  type FrontierEvent,
  type FrontierPermissionAsk,
  type FrontierPromptInput,
  type FrontierTurnResult,
  type FrontierUsage,
} from './types.js';

/** Codex's approval policy and sandbox for each Moon-Pie approval mode. */
export const CODEX_POLICY: Record<FrontierDriverOptions['approvals'], { approvalPolicy: string; sandbox: string }> = {
  // `untrusted`: anything but known-safe reads asks first.
  ask: { approvalPolicy: 'untrusted', sandbox: 'workspace-write' },
  // `on-request`: edits and commands inside the working folder run; leaving the sandbox asks.
  edits: { approvalPolicy: 'on-request', sandbox: 'workspace-write' },
  plan: { approvalPolicy: 'on-request', sandbox: 'read-only' },
  bypass: { approvalPolicy: 'never', sandbox: 'danger-full-access' },
};

interface OpenAsk {
  resolve: (decision: FrontierDecision, feedback?: string) => void;
}

type ItemKind = 'commandExecution' | 'fileChange' | 'mcpToolCall' | 'webSearch' | 'imageGeneration' | 'dynamicToolCall' | 'collabAgentToolCall';
const TOOL_ITEMS = new Set<string>(['commandExecution', 'fileChange', 'mcpToolCall', 'webSearch', 'imageGeneration', 'dynamicToolCall', 'collabAgentToolCall']);

function itemTitle(item: Record<string, unknown>): string {
  switch (item.type as ItemKind) {
    case 'commandExecution':
      return `Run: ${oneLine(asString(item.command))}`;
    case 'fileChange': {
      const changes = Array.isArray(item.changes) ? item.changes.map((c) => asString(asRecord(c).path)).filter(Boolean) : [];
      return changes.length ? `Edit ${changes.slice(0, 3).join(', ')}${changes.length > 3 ? ` +${changes.length - 3}` : ''}` : 'Edit files';
    }
    case 'mcpToolCall':
      return `${asString(item.server)}: ${asString(item.tool)}`;
    case 'webSearch':
      return `Search: ${oneLine(asString(item.query) || asString(asRecord(item.action).query))}`;
    case 'imageGeneration':
      return 'Make a picture';
    case 'collabAgentToolCall':
      return `Sub-agent: ${asString(item.tool)}`;
    default:
      return asString(item.tool) || asString(item.type);
  }
}

function itemKind(type: string): FrontierPermissionAsk['kind'] {
  if (type === 'commandExecution') return 'exec';
  if (type === 'fileChange') return 'edit';
  if (type === 'mcpToolCall' || type === 'dynamicToolCall') return 'mcp';
  if (type === 'webSearch') return 'network';
  return 'other';
}

function usageFrom(raw: unknown): FrontierUsage {
  const usage = asRecord(raw);
  const last = asRecord(usage.total);
  const num = (value: unknown): number => (typeof value === 'number' ? value : 0);
  return {
    inputTokens: num(last.inputTokens),
    outputTokens: num(last.outputTokens) + num(last.reasoningOutputTokens),
    cachedTokens: num(last.cachedInputTokens),
    ...(typeof usage.modelContextWindow === 'number' ? { contextWindow: usage.modelContextWindow } : {}),
  };
}

/**
 * Codex over `codex app-server`: one process per session, a thread per session (resumable by id), a turn per message.
 * Approval requests come as server-to-client JSON-RPC requests and wait for Moon-Pie's answer.
 */
export class CodexDriver implements FrontierDriver {
  readonly provider = 'codex' as const;
  private peer: JsonRpcPeer | null = null;
  private threadId: string | null;
  private modelName: string | null = null;
  private started: Promise<void> | null = null;
  private onEvent: ((event: FrontierEvent) => void) | null = null;
  private turn: { id: string | null; resolve: (result: FrontierTurnResult) => void; text: string; streamed: Set<string>; usage: FrontierUsage; error?: string } | null = null;
  private asks = new Map<string, OpenAsk>();
  private nextAsk = 1;

  constructor(private readonly options: FrontierDriverOptions) {
    this.threadId = options.resume ?? null;
  }

  get vendorSessionId(): string | null {
    return this.threadId;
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
    return [...(this.options.args ?? ['app-server']), ...(this.options.extraArgs ?? [])];
  }

  /** `thread/start` / `thread/resume` settings. */
  threadParams(): Record<string, unknown> {
    const o = this.options;
    const policy = CODEX_POLICY[o.approvals];
    const config: Record<string, unknown> = {};
    for (const server of o.mcpServers ?? []) config[`mcp_servers.${server.name}`] = { url: server.url, ...(server.headers ? { http_headers: server.headers } : {}) };
    return {
      cwd: o.cwd,
      approvalPolicy: policy.approvalPolicy,
      sandbox: policy.sandbox,
      ...(o.model ? { model: o.model } : {}),
      ...(o.systemAppend ? { developerInstructions: o.systemAppend } : {}),
      ...(Object.keys(config).length ? { config } : {}),
    };
  }

  start(): Promise<void> {
    if (this.started) return this.started;
    this.peer = new JsonRpcPeer(this.options.binary, this.launchArgs(), {
      ...this.options,
      onExit: (code, signal) => {
        this.finishTurn({ status: 'failed', text: this.turn?.text ?? '', error: this.peer?.process.describeExit() ?? 'Codex stopped', usage: emptyFrontierUsage() });
        this.options.onExit?.(code, signal);
      },
    }, false, (method, params) => this.onRequest(method, params), (method, params) => this.onNotification(method, params));
    this.peer.start();
    this.started = (async () => {
      await this.peer!.request('initialize', { clientInfo: { name: this.options.clientName ?? 'moonpie', title: 'Moon-Pie', version: this.options.clientVersion ?? '0' } });
      this.peer!.notify('initialized', {});
      const params = this.threadParams();
      const result = asRecord(this.threadId ? await this.peer!.request('thread/resume', { threadId: this.threadId, excludeTurns: true, ...params }) : await this.peer!.request('thread/start', params));
      this.threadId = asString(asRecord(result.thread).id) || this.threadId;
      this.modelName = asString(result.model) || this.modelName;
    })();
    return this.started;
  }

  private emit(event: FrontierEvent): void {
    this.onEvent?.(event);
  }

  async prompt(input: FrontierPromptInput, onEvent: (event: FrontierEvent) => void): Promise<FrontierTurnResult> {
    if (this.turn) throw new Error('a turn is already running');
    this.onEvent = onEvent;
    await this.start();
    if (this.threadId) this.emit({ type: 'session', vendorSessionId: this.threadId, ...(this.modelName ? { model: this.modelName } : {}) });
    const items: unknown[] = [];
    for (const image of input.images ?? []) items.push({ type: 'image', url: `data:${image.mimeType};base64,${image.data}` });
    items.push({ type: 'text', text: input.text, text_elements: [] });
    return new Promise<FrontierTurnResult>((resolve) => {
      this.turn = { id: null, resolve, text: '', streamed: new Set(), usage: emptyFrontierUsage() };
      this.peer!.request('turn/start', { threadId: this.threadId, input: items }).then(
        (result) => {
          if (this.turn && !this.turn.id) this.turn.id = asString(asRecord(asRecord(result).turn).id) || null;
        },
        (error: unknown) => this.finishTurn({ status: 'failed', text: '', error: error instanceof Error ? error.message : String(error), usage: emptyFrontierUsage() }),
      );
    });
  }

  async steer(text: string): Promise<boolean> {
    if (!this.turn?.id || !this.peer) return false;
    try {
      await this.peer.request('turn/steer', { threadId: this.threadId, expectedTurnId: this.turn.id, input: [{ type: 'text', text, text_elements: [] }] });
      return true;
    } catch {
      return false;
    }
  }

  respond(id: string, decision: FrontierDecision, feedback?: string): boolean {
    const open = this.asks.get(id);
    if (!open) return false;
    this.asks.delete(id);
    open.resolve(decision, feedback);
    return true;
  }

  async interrupt(): Promise<void> {
    if (!this.turn?.id || !this.peer) return;
    await this.peer.request('turn/interrupt', { threadId: this.threadId, turnId: this.turn.id }).catch(() => undefined);
  }

  async close(): Promise<void> {
    await this.peer?.process.close();
  }

  private finishTurn(result: FrontierTurnResult): void {
    const turn = this.turn;
    if (!turn) return;
    this.turn = null;
    for (const [id, open] of this.asks) {
      open.resolve('deny', 'The turn stopped.');
      this.emit({ type: 'permission_closed', id });
    }
    this.asks.clear();
    turn.resolve(result);
  }

  /** Put an approval to Moon-Pie and wait for the answer. */
  private ask(ask: Omit<FrontierPermissionAsk, 'id'>): Promise<{ decision: FrontierDecision; feedback?: string }> {
    const id = `codex-${this.nextAsk++}`;
    return new Promise((resolve) => {
      this.asks.set(id, { resolve: (decision, feedback) => resolve({ decision, ...(feedback ? { feedback } : {}) }) });
      this.emit({ type: 'permission', ask: { ...ask, id } });
    });
  }

  private async onRequest(method: string, params: Record<string, unknown>): Promise<unknown> {
    switch (method) {
      case 'item/commandExecution/requestApproval': {
        const command = asString(params.command);
        const { decision } = await this.ask({
          tool: 'commandExecution',
          kind: 'exec',
          title: `Run: ${oneLine(command || 'a command')}`,
          reason: asString(params.reason),
          input: { command, cwd: asString(params.cwd) },
          canAlways: true,
          toolCallId: asString(params.itemId),
        });
        return { decision: decision === 'allow_once' ? 'accept' : decision === 'allow_always' ? 'acceptForSession' : 'decline' };
      }
      case 'item/fileChange/requestApproval': {
        const { decision } = await this.ask({
          tool: 'fileChange',
          kind: 'edit',
          title: 'Edit files',
          reason: asString(params.reason),
          input: { itemId: asString(params.itemId), ...(params.grantRoot ? { grantRoot: params.grantRoot } : {}) },
          canAlways: true,
          toolCallId: asString(params.itemId),
        });
        return { decision: decision === 'allow_once' ? 'accept' : decision === 'allow_always' ? 'acceptForSession' : 'decline' };
      }
      case 'item/permissions/requestApproval': {
        const permissions = asRecord(params.permissions);
        const { decision } = await this.ask({
          tool: 'permissions',
          kind: permissions.network ? 'network' : 'other',
          title: 'Give Codex more access',
          reason: asString(params.reason),
          input: permissions,
          canAlways: true,
          toolCallId: asString(params.itemId),
        });
        if (decision === 'deny') return { permissions: {}, scope: 'turn' };
        return { permissions: { ...(permissions.network ? { network: permissions.network } : {}), ...(permissions.fileSystem ? { fileSystem: permissions.fileSystem } : {}) }, scope: decision === 'allow_always' ? 'session' : 'turn' };
      }
      case 'execCommandApproval': {
        const command = Array.isArray(params.command) ? params.command.map(String).join(' ') : '';
        const { decision, feedback } = await this.ask({ tool: 'exec', kind: 'exec', title: `Run: ${oneLine(command)}`, reason: asString(params.reason), input: { command, cwd: asString(params.cwd) }, canAlways: true, toolCallId: asString(params.callId) });
        return { decision: decision === 'allow_once' ? 'approved' : decision === 'allow_always' ? 'approved_for_session' : { denied: { rejection: feedback ?? 'Declined in Moon-Pie.' } } };
      }
      case 'applyPatchApproval': {
        const files = Object.keys(asRecord(params.fileChanges));
        const { decision, feedback } = await this.ask({ tool: 'applyPatch', kind: 'edit', title: `Edit ${files.slice(0, 3).join(', ')}`, reason: asString(params.reason), input: { files }, canAlways: true, toolCallId: asString(params.callId) });
        return { decision: decision === 'allow_once' ? 'approved' : decision === 'allow_always' ? 'approved_for_session' : { denied: { rejection: feedback ?? 'Declined in Moon-Pie.' } } };
      }
      case 'item/tool/requestUserInput':
        // Codex's own question tool: Moon-Pie answers in the chat instead.
        return { answers: {} };
      case 'mcpServer/elicitation/request':
        return { action: 'decline', content: null, _meta: null };
      default:
        throw new RpcError(`Moon-Pie does not handle ${method}`, -32601);
    }
  }

  private onNotification(method: string, params: Record<string, unknown>): void {
    const turn = this.turn;
    switch (method) {
      case 'turn/started':
        if (turn && !turn.id) turn.id = asString(asRecord(params.turn).id) || null;
        return;
      case 'item/agentMessage/delta': {
        const delta = asString(params.delta);
        if (turn) {
          turn.text += delta;
          turn.streamed.add(asString(params.itemId));
        }
        this.emit({ type: 'text', text: delta });
        return;
      }
      case 'item/reasoning/summaryTextDelta':
      case 'item/reasoning/textDelta':
        this.emit({ type: 'thinking', text: asString(params.delta) });
        return;
      case 'item/reasoning/summaryPartAdded':
        this.emit({ type: 'thinking', text: '\n\n' });
        return;
      case 'item/commandExecution/outputDelta':
      case 'item/fileChange/outputDelta':
        this.emit({ type: 'tool_output', id: asString(params.itemId), chunk: asString(params.delta) });
        return;
      case 'item/started': {
        const item = asRecord(params.item);
        const type = asString(item.type);
        if (!TOOL_ITEMS.has(type)) return;
        const input: Record<string, unknown> = type === 'commandExecution' ? { command: item.command, cwd: item.cwd } : type === 'mcpToolCall' ? asRecord(item.arguments) : type === 'fileChange' ? { changes: item.changes } : {};
        this.emit({ type: 'tool_start', id: asString(item.id), name: type === 'mcpToolCall' ? `${asString(item.server)}.${asString(item.tool)}` : type, kind: itemKind(type), title: itemTitle(item), input });
        return;
      }
      case 'item/completed':
        this.onItemCompleted(asRecord(params.item));
        return;
      case 'turn/plan/updated': {
        const plan = Array.isArray(params.plan) ? params.plan : [];
        this.emit({
          type: 'plan',
          items: plan.map((step) => {
            const s = asRecord(step);
            const status = s.status === 'completed' ? 'completed' : s.status === 'inProgress' || s.status === 'in_progress' ? 'in_progress' : 'pending';
            return { text: asString(s.step), status };
          }),
        });
        return;
      }
      case 'thread/tokenUsage/updated': {
        const usage = usageFrom(params.tokenUsage);
        if (turn) turn.usage = usage;
        this.emit({ type: 'usage', usage });
        return;
      }
      case 'error': {
        const error = asRecord(params.error);
        const message = asString(error.message) || 'Codex reported an error';
        if (turn && params.willRetry !== true) turn.error = message;
        this.emit({ type: 'notice', text: message, level: params.willRetry === true ? 'warning' : 'error' });
        return;
      }
      case 'warning':
      case 'configWarning':
      case 'deprecationNotice':
        this.emit({ type: 'notice', text: asString(params.message) || asString(params.summary) || method, level: 'warning' });
        return;
      case 'serverRequest/resolved':
        return;
      case 'turn/completed': {
        const t = asRecord(params.turn);
        const status = asString(t.status);
        const error = asString(asRecord(t.error).message) || turn?.error;
        this.finishTurn({
          status: status === 'interrupted' ? 'interrupted' : status === 'failed' ? 'failed' : 'completed',
          text: turn?.text ?? '',
          ...(status === 'failed' && error ? { error } : {}),
          usage: turn?.usage ?? emptyFrontierUsage(),
        });
        return;
      }
      default:
        return;
    }
  }

  private onItemCompleted(item: Record<string, unknown>): void {
    const type = asString(item.type);
    const id = asString(item.id);
    if (type === 'agentMessage') {
      if (this.turn && !this.turn.streamed.has(id) && asString(item.text)) {
        this.turn.text += asString(item.text);
        this.emit({ type: 'text', text: asString(item.text) });
      }
      return;
    }
    if (type === 'imageGeneration') {
      const savedPath = asString(item.savedPath);
      const result = asString(item.result);
      if (savedPath || result) this.emit({ type: 'image', mimeType: 'image/png', ...(savedPath ? { path: savedPath } : { data: result }), ...(asString(item.revisedPrompt) ? { prompt: asString(item.revisedPrompt) } : {}) });
    }
    if (!TOOL_ITEMS.has(type)) return;
    const status = asString(item.status);
    const ok = !/fail|declin|error/i.test(status) && (typeof item.exitCode !== 'number' || item.exitCode === 0);
    let output = '';
    if (type === 'commandExecution') output = asString(item.aggregatedOutput);
    else if (type === 'fileChange') output = (Array.isArray(item.changes) ? item.changes : []).map((c) => asString(asRecord(c).diff)).join('\n');
    else if (type === 'mcpToolCall') output = JSON.stringify(item.result ?? item.error ?? null);
    else if (type === 'imageGeneration') output = asString(item.savedPath) || (asString(item.result) ? '[picture]' : asString(asRecord(item.failure).message));
    this.emit({ type: 'tool_end', id, name: type, ok, output });
  }
}
