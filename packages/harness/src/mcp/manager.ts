import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { StdioClientTransport } from '@modelcontextprotocol/sdk/client/stdio.js';
import { StreamableHTTPClientTransport } from '@modelcontextprotocol/sdk/client/streamableHttp.js';
import type { Transport } from '@modelcontextprotocol/sdk/shared/transport.js';
import type { McpConnectionState } from '../events.js';
import type { ImageData } from '../types.js';
import { errorMessage, isAbortError } from '../util/async.js';
import { clip, truncateMiddle } from '../util/truncate.js';
import type { ToolRegistry } from '../tools/registry.js';
import type { Tool, ToolResult } from '../tools/types.js';

export interface McpServerConfig {
  name: string;
  transport: 'stdio' | 'http';
  /** stdio: executable and arguments. */
  command?: string;
  args?: string[];
  env?: Record<string, string>;
  /**
   * stdio: start the server with this process's environment plus `env` (default true: a desktop app's servers need
   * `PATH` and friends). False passes only `env` (and the few variables the MCP SDK always adds, such as `PATH` and
   * `HOME`): a host that launches servers through a sandbox must not hand them its own secrets.
   */
  inheritEnv?: boolean;
  cwd?: string;
  /** http: streamable HTTP endpoint and extra headers. */
  url?: string;
  headers?: Record<string, string>;
  /**
   * http: the fetch the transport uses (default: the global one). A host that must not let DNS decide where a request
   * goes (a server checking that an MCP URL is public) passes one pinned to the address it checked.
   */
  fetch?: (url: string | URL, init?: RequestInit) => Promise<Response>;
  /** Default true. */
  enabled?: boolean;
  /** Per-server override of the tool call timeout. */
  callTimeoutMs?: number;
}

export interface McpServerStatus {
  name: string;
  state: McpConnectionState;
  toolCount: number;
  error?: string;
}

export interface McpManagerOptions {
  onStatus?: (status: McpServerStatus) => void;
  /** Default 60 s. */
  callTimeoutMs?: number;
  /** Default 20 s. */
  connectTimeoutMs?: number;
  /** Reconnect attempts after a server dies. Default 3; 0 disables. */
  reconnectAttempts?: number;
  /** First reconnect delay, doubled each attempt. Default 500 ms. */
  reconnectDelayMs?: number;
  clientName?: string;
  clientVersion?: string;
}

interface ServerState {
  config: McpServerConfig;
  state: McpConnectionState;
  client: Client | null;
  tools: Tool[];
  error?: string;
  connecting: Promise<void> | null;
  reconnectTimer?: NodeJS.Timeout;
  generation: number;
}

export function mcpToolName(server: string, tool: string): string {
  const clean = (s: string) => s.replace(/[^A-Za-z0-9_-]/g, '_');
  return `mcp__${clean(server)}__${clean(tool)}`.slice(0, 64);
}

/** Connects to MCP servers and exposes their tools as harness tools. */
export class McpManager {
  private readonly servers = new Map<string, ServerState>();
  private readonly registries = new Set<ToolRegistry>();
  private readonly statusListeners = new Set<(status: McpServerStatus) => void>();
  private closed = false;

  constructor(configs: McpServerConfig[] = [], private readonly options: McpManagerOptions = {}) {
    for (const c of configs) this.servers.set(c.name, { config: c, state: c.enabled === false ? 'disabled' : 'closed', client: null, tools: [], connecting: null, generation: 0 });
    if (options.onStatus) this.statusListeners.add(options.onStatus);
  }

  onStatus(listener: (status: McpServerStatus) => void): () => void {
    this.statusListeners.add(listener);
    return () => this.statusListeners.delete(listener);
  }

  /** Keep a tool registry in sync with the connected servers' tools. */
  attach(registry: ToolRegistry): () => void {
    this.registries.add(registry);
    for (const s of this.servers.values()) for (const t of s.tools) registry.register(t);
    return () => this.registries.delete(registry);
  }

  /** Connect every enabled server. Never throws; failures show up in `status()`. */
  async start(): Promise<McpServerStatus[]> {
    await Promise.all([...this.servers.values()].filter((s) => s.config.enabled !== false).map((s) => this.connect(s).catch(() => {})));
    return this.status();
  }

  status(): McpServerStatus[] {
    return [...this.servers.values()].map((s) => this.statusOf(s));
  }

  tools(): Tool[] {
    return [...this.servers.values()].flatMap((s) => s.tools);
  }

  async addServer(config: McpServerConfig): Promise<McpServerStatus> {
    if (this.servers.has(config.name)) await this.removeServer(config.name);
    const s: ServerState = { config, state: config.enabled === false ? 'disabled' : 'closed', client: null, tools: [], connecting: null, generation: 0 };
    this.servers.set(config.name, s);
    if (config.enabled !== false) await this.connect(s).catch(() => {});
    else this.emit(s);
    return this.statusOf(s);
  }

  async removeServer(name: string): Promise<void> {
    const s = this.servers.get(name);
    if (!s) return;
    await this.disconnect(s, 'closed');
    this.servers.delete(name);
  }

  async setEnabled(name: string, enabled: boolean): Promise<McpServerStatus | null> {
    const s = this.servers.get(name);
    if (!s) return null;
    s.config = { ...s.config, enabled };
    if (enabled) await this.connect(s).catch(() => {});
    else await this.disconnect(s, 'disabled');
    return this.statusOf(s);
  }

  async reconnect(name: string): Promise<McpServerStatus | null> {
    const s = this.servers.get(name);
    if (!s) return null;
    await this.disconnect(s, 'closed');
    await this.connect(s).catch(() => {});
    return this.statusOf(s);
  }

  async close(): Promise<void> {
    this.closed = true;
    await Promise.all([...this.servers.values()].map((s) => this.disconnect(s, 'closed')));
  }

  private statusOf(s: ServerState): McpServerStatus {
    return { name: s.config.name, state: s.state, toolCount: s.tools.length, ...(s.error ? { error: s.error } : {}) };
  }

  private emit(s: ServerState): void {
    const status = this.statusOf(s);
    for (const l of this.statusListeners) {
      try {
        l(status);
      } catch {
        // listener errors are not our problem
      }
    }
  }

  private setState(s: ServerState, state: McpConnectionState, error?: string): void {
    s.state = state;
    s.error = error;
    this.emit(s);
  }

  private setTools(s: ServerState, tools: Tool[]): void {
    const prefix = `mcp__${s.config.name.replace(/[^A-Za-z0-9_-]/g, '_')}__`;
    for (const r of this.registries) {
      r.unregisterPrefix(prefix);
      for (const t of tools) r.register(t);
    }
    s.tools = tools;
  }

  private makeTransport(config: McpServerConfig): Transport {
    if (config.transport === 'stdio') {
      if (!config.command) throw new Error(`MCP server "${config.name}": stdio transport needs "command"`);
      const env: Record<string, string> = {};
      if (config.inheritEnv !== false) for (const [k, v] of Object.entries(process.env)) if (typeof v === 'string') env[k] = v;
      return new StdioClientTransport({ command: config.command, args: config.args ?? [], env: { ...env, ...(config.env ?? {}) }, cwd: config.cwd, stderr: 'ignore' });
    }
    if (config.transport === 'http') {
      if (!config.url) throw new Error(`MCP server "${config.name}": http transport needs "url"`);
      return new StreamableHTTPClientTransport(new URL(config.url), { requestInit: { headers: config.headers ?? {} }, ...(config.fetch ? { fetch: config.fetch } : {}) });
    }
    throw new Error(`MCP server "${config.name}": unknown transport "${String(config.transport)}"`);
  }

  private connect(s: ServerState): Promise<void> {
    if (s.state === 'connected' && s.client) return Promise.resolve();
    s.connecting ??= this.doConnect(s).finally(() => {
      s.connecting = null;
    });
    return s.connecting;
  }

  private async doConnect(s: ServerState): Promise<void> {
    clearTimeout(s.reconnectTimer);
    const generation = ++s.generation;
    if (s.state !== 'reconnecting') this.setState(s, 'connecting');
    const client = new Client({ name: this.options.clientName ?? 'moonpie-harness', version: this.options.clientVersion ?? '0.1.0' }, { capabilities: {} });
    let transport: Transport | null = null;
    const timeoutMs = this.options.connectTimeoutMs ?? 20_000;
    let timer: NodeJS.Timeout | undefined;
    try {
      transport = this.makeTransport(s.config);
      await Promise.race([
        (async () => {
          await client.connect(transport!);
          const listed = await client.listTools(undefined, { timeout: timeoutMs });
          if (generation !== s.generation) throw new Error('superseded');
          s.client = client;
          this.setTools(s, listed.tools.map((t) => this.wrapTool(s, t)));
        })(),
        new Promise<never>((_, reject) => {
          timer = setTimeout(() => reject(new Error(`timed out after ${timeoutMs} ms`)), timeoutMs);
        }),
      ]);
    } catch (err) {
      clearTimeout(timer);
      await client.close().catch(() => {});
      if (generation !== s.generation) return;
      s.client = null;
      this.setTools(s, []);
      this.setState(s, 'failed', clip(errorMessage(err), 300));
      throw err;
    }
    clearTimeout(timer);
    client.onclose = () => {
      if (s.client !== client) return;
      s.client = null;
      if (this.closed || s.config.enabled === false) return;
      this.scheduleReconnect(s, 1);
    };
    client.onerror = () => {
      // Transport errors are followed by onclose when fatal.
    };
    this.setState(s, 'connected');
  }

  private scheduleReconnect(s: ServerState, attempt: number): void {
    const max = this.options.reconnectAttempts ?? 3;
    if (attempt > max) {
      this.setTools(s, []);
      this.setState(s, 'failed', 'server exited and could not be restarted');
      return;
    }
    // Tools stay registered while reconnecting; calls made meanwhile wait for the reconnect.
    this.setState(s, 'reconnecting', `connection lost (attempt ${attempt} of ${max})`);
    const delay = (this.options.reconnectDelayMs ?? 500) * 2 ** (attempt - 1);
    s.reconnectTimer = setTimeout(() => {
      if (this.closed || s.config.enabled === false) return;
      this.connect(s).catch(() => {
        if (!this.closed && s.config.enabled !== false) this.scheduleReconnect(s, attempt + 1);
      });
    }, delay);
    s.reconnectTimer.unref?.();
  }

  private async disconnect(s: ServerState, finalState: McpConnectionState): Promise<void> {
    clearTimeout(s.reconnectTimer);
    s.generation++;
    const client = s.client;
    s.client = null;
    this.setTools(s, []);
    if (client) await client.close().catch(() => {});
    this.setState(s, finalState);
  }

  private wrapTool(s: ServerState, def: { name: string; description?: string; inputSchema?: unknown; annotations?: { readOnlyHint?: boolean; destructiveHint?: boolean; title?: string } }): Tool {
    const server = s.config.name;
    const readOnly = def.annotations?.readOnlyHint === true;
    const schema = (def.inputSchema && typeof def.inputSchema === 'object' ? def.inputSchema : { type: 'object', properties: {} }) as Record<string, unknown>;
    return {
      name: mcpToolName(server, def.name),
      description: clip((def.description ?? def.annotations?.title ?? def.name).replace(/\s+/g, ' ').trim(), 600) + ` (MCP server: ${server})`,
      parameters: { type: 'object', properties: {}, ...schema },
      risk: readOnly ? 'read' : 'exec',
      external: true,
      concurrencySafe: readOnly,
      summarize: (args) => `${server}: ${def.name}(${clip(JSON.stringify(args ?? {}), 200)})`,
      execute: async (args, ctx): Promise<ToolResult> => {
        if (!s.client) {
          // The server may be restarting: give it one chance.
          clearTimeout(s.reconnectTimer);
          try {
            await this.connect(s);
          } catch (err) {
            return { isError: true, content: `MCP server "${server}" is not connected (${errorMessage(err)}). Its tools are unavailable right now.` };
          }
        }
        const client = s.client;
        if (!client) return { isError: true, content: `MCP server "${server}" is not connected.` };
        const timeout = s.config.callTimeoutMs ?? this.options.callTimeoutMs ?? 60_000;
        try {
          const res = (await client.callTool({ name: def.name, arguments: args as Record<string, unknown> }, undefined, { timeout, signal: ctx.signal })) as {
            content?: unknown;
            isError?: boolean;
            structuredContent?: unknown;
          };
          return convertResult(res, ctx.maxOutputChars);
        } catch (err) {
          if (ctx.signal.aborted || isAbortError(err)) throw err;
          const msg = errorMessage(err);
          const timedOut = /timed out|timeout/i.test(msg);
          return { isError: true, content: timedOut ? `MCP tool ${def.name} timed out after ${timeout} ms.` : `MCP tool ${def.name} failed: ${msg}` };
        }
      },
    };
  }
}

function convertResult(res: { content?: unknown; isError?: boolean; structuredContent?: unknown }, maxChars: number): ToolResult {
  const texts: string[] = [];
  const images: ImageData[] = [];
  for (const part of Array.isArray(res.content) ? res.content : []) {
    const p = part as Record<string, any>;
    if (p?.type === 'text' && typeof p.text === 'string') texts.push(p.text);
    else if (p?.type === 'image' && typeof p.data === 'string') images.push({ mimeType: p.mimeType ?? 'image/png', data: p.data });
    else if (p?.type === 'resource' && p.resource) texts.push(typeof p.resource.text === 'string' ? p.resource.text : `[resource ${p.resource.uri ?? ''}]`);
    else if (p?.type === 'resource_link') texts.push(`[resource link: ${p.uri ?? ''}]`);
    else if (p?.type) texts.push(`[${p.type} content omitted]`);
  }
  let text = texts.join('\n');
  if (!text && res.structuredContent !== undefined) text = JSON.stringify(res.structuredContent, null, 2);
  if (!text && images.length === 0) text = '(no output)';
  return { content: truncateMiddle(text, maxChars).text, images: images.length ? images : undefined, isError: res.isError === true };
}
