/** MCP servers: configuration (settings + keychain), the live manager, tool switches and a small log. */
import { McpManager, mcpToolName, type McpServerConfig, type McpServerStatus } from '@moonpie/harness';
import type { McpServerInput } from '../shared/api.js';
import type { McpLogLine, McpServerEntry, McpServerView } from '../shared/types.js';
import { AppError, type AppContext } from './context.js';

const envSecret = (server: string, key: string) => `mcp:${server}:env:${key}`;
const headerSecret = (server: string, key: string) => `mcp:${server}:header:${key}`;

export class McpService {
  readonly manager: McpManager;
  private readonly lines: McpLogLine[] = [];
  private readonly last = new Map<string, string>();

  constructor(private readonly ctx: AppContext) {
    this.manager = new McpManager([], { onStatus: (s) => this.onStatus(s), clientName: 'moonpie-desktop', clientVersion: '0.1.0' });
  }

  private entries(): McpServerEntry[] {
    return this.ctx.settings.value.mcp.servers;
  }

  private toConfig(e: McpServerEntry): McpServerConfig {
    const env: Record<string, string> = {};
    for (const k of e.envKeys) {
      const v = this.ctx.secrets.get(envSecret(e.name, k));
      if (v !== null) env[k] = v;
    }
    const headers: Record<string, string> = {};
    for (const k of e.headerKeys) {
      const v = this.ctx.secrets.get(headerSecret(e.name, k));
      if (v !== null) headers[k] = v;
    }
    return e.transport === 'stdio'
      ? { name: e.name, transport: 'stdio', command: e.command ?? '', args: e.args, env, ...(e.cwd ? { cwd: e.cwd } : {}), enabled: e.enabled }
      : { name: e.name, transport: 'http', url: e.url ?? '', headers, enabled: e.enabled };
  }

  private logLine(server: string, level: McpLogLine['level'], text: string): void {
    const line: McpLogLine = { ts: Date.now(), server, level, text };
    this.lines.push(line);
    if (this.lines.length > 600) this.lines.splice(0, this.lines.length - 600);
    this.ctx.emit({ type: 'mcp.log', line });
  }

  private onStatus(s: McpServerStatus): void {
    const sig = `${s.state}|${s.toolCount}|${s.error ?? ''}`;
    if (this.last.get(s.name) !== sig) {
      this.last.set(s.name, sig);
      const level = s.state === 'failed' ? 'error' : s.state === 'reconnecting' ? 'warn' : 'info';
      this.logLine(s.name, level, `${s.state}${s.state === 'connected' ? ` · ${s.toolCount} tool${s.toolCount === 1 ? '' : 's'}` : ''}${s.error ? ` · ${s.error}` : ''}`);
    }
    this.ctx.emit({ type: 'mcp.changed' });
  }

  /** Connect every enabled server. Never throws. */
  async start(): Promise<void> {
    for (const e of this.entries()) {
      try {
        await this.manager.addServer(this.toConfig(e));
      } catch (err) {
        this.logLine(e.name, 'error', (err as Error).message);
      }
    }
  }

  /** Record a tool call in the server's log (called from the session event stream). */
  noteCall(fullName: string, ok: boolean, durationMs: number): void {
    const m = /^mcp__(.+?)__(.+)$/.exec(fullName);
    if (!m) return;
    const server = this.entries().find((e) => fullName.startsWith(`mcp__${e.name}__`))?.name ?? m[1]!;
    this.logLine(server, ok ? 'info' : 'warn', `call ${fullName.slice(`mcp__${server}__`.length)} · ${ok ? 'ok' : 'failed'} · ${durationMs} ms`);
  }

  list(): McpServerView[] {
    const statuses = new Map(this.manager.status().map((s) => [s.name, s]));
    const tools = this.manager.tools();
    const disabled = new Set(this.ctx.settings.value.mcp.disabledTools);
    return this.entries().map((e) => {
      const st = statuses.get(e.name);
      const prefix = mcpToolName(e.name, '');
      return {
        ...e,
        state: st?.state ?? (e.enabled ? 'connecting' : 'disabled'),
        toolCount: st?.toolCount ?? 0,
        error: st?.error ?? null,
        tools: tools
          .filter((t) => t.name.startsWith(prefix))
          .map((t) => ({ fullName: t.name, name: t.name.slice(prefix.length), description: t.description, readOnly: t.risk === 'read', enabled: !disabled.has(t.name) })),
      };
    });
  }

  view(name: string): McpServerView {
    const v = this.list().find((s) => s.name === name);
    if (!v) throw new AppError('not_found', 'That MCP server no longer exists.');
    return v;
  }

  async save(input: McpServerInput): Promise<McpServerView> {
    const original = input.originalName ?? input.name;
    const existing = this.entries().find((e) => e.name === original);
    if (input.name !== original && this.entries().some((e) => e.name === input.name)) throw new AppError('conflict', `An MCP server named "${input.name}" already exists.`);
    if (!existing && this.entries().some((e) => e.name === input.name)) throw new AppError('conflict', `An MCP server named "${input.name}" already exists.`);
    if (input.transport === 'stdio' && !input.command?.trim()) throw new AppError('invalid_request', 'A stdio server needs a command.');
    if (input.transport === 'http' && !input.url) throw new AppError('invalid_request', 'An HTTP server needs a URL.');

    // Secrets: carry over values of keys that are kept, store new values, drop the rest.
    const move = async (keys: string[], values: Record<string, string> | undefined, name: (server: string, key: string) => string) => {
      const kept: [string, string][] = [];
      for (const k of keys) {
        const fresh = values?.[k];
        const old = existing ? this.ctx.secrets.get(name(original, k)) : null;
        const value = fresh !== undefined ? fresh : old;
        if (value !== null && value !== undefined) kept.push([k, value]);
      }
      return kept;
    };
    const envKeys = [...new Set([...input.envKeys, ...Object.keys(input.env ?? {})])];
    const headerKeys = [...new Set([...input.headerKeys, ...Object.keys(input.headers ?? {})])];
    const env = await move(envKeys, input.env, envSecret);
    const headers = await move(headerKeys, input.headers, headerSecret);
    await this.ctx.secrets.deletePrefix(`mcp:${original}:`);
    for (const [k, v] of env) await this.ctx.secrets.set(envSecret(input.name, k), v);
    for (const [k, v] of headers) await this.ctx.secrets.set(headerSecret(input.name, k), v);

    const entry: McpServerEntry = {
      name: input.name,
      transport: input.transport,
      command: input.transport === 'stdio' ? (input.command ?? '').trim() : null,
      args: input.transport === 'stdio' ? input.args : [],
      cwd: input.transport === 'stdio' ? input.cwd : null,
      url: input.transport === 'http' ? input.url : null,
      enabled: input.enabled,
      envKeys: input.transport === 'stdio' ? env.map(([k]) => k) : [],
      headerKeys: input.transport === 'http' ? headers.map(([k]) => k) : [],
    };
    this.ctx.settings.update((s) => {
      const i = s.mcp.servers.findIndex((e) => e.name === original);
      if (i >= 0) s.mcp.servers[i] = entry;
      else s.mcp.servers.push(entry);
      // A renamed server keeps its switched-off tools.
      if (original !== input.name) s.mcp.disabledTools = s.mcp.disabledTools.map((t) => (t.startsWith(mcpToolName(original, '')) ? mcpToolName(input.name, t.slice(mcpToolName(original, '').length)) : t));
    });
    if (existing) await this.manager.removeServer(original).catch(() => {});
    this.last.delete(original);
    this.logLine(input.name, 'info', existing ? 'configuration changed' : 'added');
    await this.manager.addServer(this.toConfig(entry));
    this.ctx.emit({ type: 'mcp.changed' });
    return this.view(input.name);
  }

  async remove(name: string): Promise<void> {
    await this.manager.removeServer(name).catch(() => {});
    await this.ctx.secrets.deletePrefix(`mcp:${name}:`);
    this.ctx.settings.update((s) => {
      s.mcp.servers = s.mcp.servers.filter((e) => e.name !== name);
      s.mcp.disabledTools = s.mcp.disabledTools.filter((t) => !t.startsWith(mcpToolName(name, '')));
    });
    this.ctx.emit({ type: 'mcp.changed' });
  }

  async setEnabled(name: string, enabled: boolean): Promise<void> {
    this.ctx.settings.update((s) => {
      const e = s.mcp.servers.find((x) => x.name === name);
      if (e) e.enabled = enabled;
    });
    await this.manager.setEnabled(name, enabled);
    this.ctx.emit({ type: 'mcp.changed' });
  }

  async reconnect(name: string): Promise<void> {
    this.logLine(name, 'info', 'reconnect requested');
    await this.manager.reconnect(name);
  }

  setToolEnabled(fullName: string, enabled: boolean): void {
    this.ctx.settings.update((s) => {
      const set = new Set(s.mcp.disabledTools);
      if (enabled) set.delete(fullName);
      else set.add(fullName);
      s.mcp.disabledTools = [...set].sort();
    });
    this.ctx.emit({ type: 'mcp.changed' });
  }

  logs(name?: string): McpLogLine[] {
    return name ? this.lines.filter((l) => l.server === name) : [...this.lines];
  }

  async close(): Promise<void> {
    await this.manager.close().catch(() => {});
  }
}
