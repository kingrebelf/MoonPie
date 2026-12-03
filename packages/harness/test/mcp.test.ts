import { promises as fs } from 'node:fs';
import http from 'node:http';
import type { AddressInfo } from 'node:net';
import nodePath from 'node:path';
import { fileURLToPath } from 'node:url';
import { randomUUID } from 'node:crypto';
import { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js';
import { StreamableHTTPServerTransport } from '@modelcontextprotocol/sdk/server/streamableHttp.js';
import { afterEach, describe, expect, it } from 'vitest';
import { z } from 'zod';
import { Agent } from '../src/agent/agent.js';
import { LocalEnvironment } from '../src/env/local.js';
import type { HarnessEvent } from '../src/events.js';
import { McpManager, mcpToolName, type McpServerStatus } from '../src/mcp/manager.js';
import { prepareArgs } from '../src/tools/args.js';
import { ToolRegistry } from '../src/tools/registry.js';
import { FakeLlmServer, toolResults } from './helpers/fake-llm.js';
import { makeCtx } from './helpers/ctx.js';
import { tmpDir, waitFor } from './helpers/tmp.js';

const FIXTURE = fileURLToPath(new URL('./fixtures/mcp-server.mjs', import.meta.url));
const managers: McpManager[] = [];
afterEach(async () => {
  for (const m of managers.splice(0)) await m.close();
});

function stdio(name = 'fixture', env: Record<string, string> = {}) {
  return { name, transport: 'stdio' as const, command: process.execPath, args: [FIXTURE], env: { FIXTURE_NAME: name, ...env } };
}
function manager(...args: ConstructorParameters<typeof McpManager>): McpManager {
  const m = new McpManager(...args);
  managers.push(m);
  return m;
}

describe('McpManager over stdio', () => {
  it('connects, lists tools under namespaced names and reports status', async () => {
    const statuses: McpServerStatus[] = [];
    const m = manager([stdio()], { onStatus: (s) => statuses.push(s) });
    const result = await m.start();
    expect(result).toEqual([{ name: 'fixture', state: 'connected', toolCount: 6 }]);
    expect(statuses.map((s) => s.state)).toEqual(['connecting', 'connected']);
    const tools = m.tools();
    expect(tools.map((t) => t.name).sort()).toEqual(['mcp__fixture__add', 'mcp__fixture__crash', 'mcp__fixture__echo', 'mcp__fixture__fail', 'mcp__fixture__image', 'mcp__fixture__slow']);
    const echo = tools.find((t) => t.name === 'mcp__fixture__echo')!;
    expect(echo.description).toBe('Echo the text back. (MCP server: fixture)');
    expect(echo.external).toBe(true);
    expect(echo.risk).toBe('read'); // readOnlyHint
    expect(tools.find((t) => t.name === 'mcp__fixture__add')!.risk).toBe('exec');
    expect((echo.parameters as any).properties.text).toMatchObject({ type: 'string' });
    expect(echo.summarize({ text: 'hi' }, { cwd: '/' })).toBe('fixture: echo({"text":"hi"})');
    expect(mcpToolName('my server!', 'do.thing')).toBe('mcp__my_server___do_thing');
  });

  it('passes its own environment to a server unless inheritEnv is false', async () => {
    const dir = await tmpDir();
    process.env.MP_MCP_CANARY = 'canary-4471';
    try {
      const launch = (name: string, inheritEnv?: boolean) => ({
        name, transport: 'stdio' as const, command: '/bin/sh',
        args: ['-c', 'env > "$OUT"; exec "$NODE" "$FIXTURE"'],
        env: { OUT: nodePath.join(dir, `${name}.env`), NODE: process.execPath, FIXTURE, FIXTURE_NAME: name },
        ...(inheritEnv === undefined ? {} : { inheritEnv }),
      });
      const m = manager([launch('inherits'), launch('sealed', false)]);
      expect((await m.start()).map((s) => s.state)).toEqual(['connected', 'connected']);
      expect(await fs.readFile(nodePath.join(dir, 'inherits.env'), 'utf8')).toContain('MP_MCP_CANARY=canary-4471');
      const sealed = await fs.readFile(nodePath.join(dir, 'sealed.env'), 'utf8');
      expect(sealed).not.toContain('canary-4471');
      expect(sealed).toContain('FIXTURE_NAME=sealed');
    } finally {
      delete process.env.MP_MCP_CANARY;
    }
  });

  it('calls tools and maps text, structured content, images and errors', async () => {
    const m = manager([stdio()]);
    await m.start();
    const env = new LocalEnvironment({ cwd: await tmpDir() });
    const ctx = makeCtx(env);
    const tool = (name: string) => m.tools().find((t) => t.name === `mcp__fixture__${name}`)!;
    expect(await tool('echo').execute({ text: 'hey', repeat: 3 }, ctx)).toMatchObject({ content: 'hey hey hey', isError: false });
    expect((await tool('add').execute({ a: 2, b: 40 }, ctx)).content).toBe('42');
    expect(await tool('fail').execute({}, ctx)).toMatchObject({ content: 'deliberate failure', isError: true });
    const img = await tool('image').execute({}, ctx);
    expect(img.content).toBe('here is a pixel');
    expect(img.images).toEqual([{ mimeType: 'image/png', data: 'iVBORw0KGgo=' }]);
    // Arguments go through the same repair/coercion path as built-in tools.
    const prep = prepareArgs(tool('add'), '{"a": "2", "b": "3",}');
    expect(prep).toMatchObject({ ok: true, args: { a: 2, b: 3 } });
    expect(prepareArgs(tool('add'), '{"a": 1}')).toMatchObject({ ok: false });
    // A schema violation the server rejects comes back as an error result, not an exception.
    const bad = await tool('add').execute({ a: 'x', b: 1 }, ctx);
    expect(bad.isError).toBe(true);
  });

  it('times out slow calls and honours abort', async () => {
    const m = manager([{ ...stdio(), callTimeoutMs: 150 }]);
    await m.start();
    const env = new LocalEnvironment({ cwd: await tmpDir() });
    const slow = m.tools().find((t) => t.name === 'mcp__fixture__slow')!;
    const timedOut = await slow.execute({ ms: 2000 }, makeCtx(env));
    expect(timedOut).toMatchObject({ isError: true, content: 'MCP tool slow timed out after 150 ms.' });
    expect((await slow.execute({ ms: 10 }, makeCtx(env))).content).toBe('woke up');
    const c = new AbortController();
    setTimeout(() => c.abort(), 30);
    await expect(slow.execute({ ms: 140 }, makeCtx(env, { signal: c.signal }))).rejects.toBeTruthy();
  });

  it('survives a server crash: reports it, restarts the server and keeps working', async () => {
    const dir = await tmpDir();
    const starts = nodePath.join(dir, 'starts');
    const statuses: string[] = [];
    const m = manager([stdio('crashy', { FIXTURE_STARTS_FILE: starts })], { onStatus: (s) => statuses.push(s.state), reconnectDelayMs: 50 });
    await m.start();
    const registry = new ToolRegistry();
    m.attach(registry);
    const env = new LocalEnvironment({ cwd: dir });
    const crash = registry.get('mcp__crashy__crash')!;
    expect((await crash.execute({}, makeCtx(env))).content).toBe('going down');
    await waitFor(() => statuses.includes('reconnecting'));
    await waitFor(() => m.status()[0]!.state === 'connected' && statuses.filter((s) => s === 'connected').length === 2, 8000);
    expect((await fs.readFile(starts, 'utf8')).trim().split('\n')).toHaveLength(2);
    expect(statuses).toEqual(['connecting', 'connected', 'reconnecting', 'connected']);
    expect((await registry.get('mcp__crashy__echo')!.execute({ text: 'back' }, makeCtx(env))).content).toBe('back');
  });

  it('a call made while the server is down triggers the reconnect itself', async () => {
    const m = manager([stdio('lazy')], { reconnectDelayMs: 5000 });
    await m.start();
    const env = new LocalEnvironment({ cwd: await tmpDir() });
    const tools = m.tools();
    await tools.find((t) => t.name === 'mcp__lazy__crash')!.execute({}, makeCtx(env));
    await waitFor(() => m.status()[0]!.state === 'reconnecting');
    const res = await tools.find((t) => t.name === 'mcp__lazy__echo')!.execute({ text: 'now' }, makeCtx(env));
    expect(res.content).toBe('now');
    expect(m.status()[0]!.state).toBe('connected');
  });

  it('gives up after the reconnect attempts and removes the tools', async () => {
    const dir = await tmpDir();
    const script = nodePath.join(dir, 'once.mjs');
    // Works on first start, exits immediately on every later start.
    await fs.writeFile(script, `import { existsSync, writeFileSync } from 'node:fs';\nconst flag = ${JSON.stringify(nodePath.join(dir, 'flag'))};\nif (existsSync(flag)) process.exit(3);\nwriteFileSync(flag, '1');\nawait import(${JSON.stringify(FIXTURE)});\n`);
    const statuses: McpServerStatus[] = [];
    const m = manager([{ name: 'once', transport: 'stdio', command: process.execPath, args: [script] }], { onStatus: (s) => statuses.push(s), reconnectAttempts: 2, reconnectDelayMs: 20, connectTimeoutMs: 3000 });
    await m.start();
    const registry = new ToolRegistry();
    m.attach(registry);
    expect(registry.list()).toHaveLength(6);
    const env = new LocalEnvironment({ cwd: dir });
    await registry.get('mcp__once__crash')!.execute({}, makeCtx(env));
    await waitFor(() => m.status()[0]!.state === 'failed' && registry.list().length === 0, 10_000);
    expect(m.status()[0]).toMatchObject({ state: 'failed', toolCount: 0, error: 'server exited and could not be restarted' });
  });

  it('reports servers that cannot start without throwing, and skips disabled ones', async () => {
    const statuses: McpServerStatus[] = [];
    const m = manager(
      [
        { name: 'missing', transport: 'stdio', command: '/nonexistent/mcp-binary' },
        { name: 'broken', transport: 'stdio', command: process.execPath, args: ['-e', 'process.exit(1)'] },
        { name: 'nocmd', transport: 'stdio' },
        { ...stdio('off'), enabled: false },
        stdio('good'),
      ],
      { onStatus: (s) => statuses.push(s), connectTimeoutMs: 4000 },
    );
    const result = await m.start();
    const byName = Object.fromEntries(result.map((s) => [s.name, s]));
    expect(byName.missing!.state).toBe('failed');
    expect(byName.broken!.state).toBe('failed');
    expect(byName.nocmd).toMatchObject({ state: 'failed', error: expect.stringContaining('needs "command"') });
    expect(byName.off!.state).toBe('disabled');
    expect(byName.good).toMatchObject({ state: 'connected', toolCount: 6 });
    expect(m.tools().every((t) => t.name.startsWith('mcp__good__'))).toBe(true);
  });

  it('enables, disables, adds and removes servers at run time, keeping registries in sync', async () => {
    const m = manager([{ ...stdio('a'), enabled: false }]);
    const registry = new ToolRegistry();
    m.attach(registry);
    await m.start();
    expect(registry.list()).toHaveLength(0);
    expect((await m.setEnabled('a', true))?.state).toBe('connected');
    expect(registry.list()).toHaveLength(6);
    await m.addServer(stdio('b'));
    expect(registry.list()).toHaveLength(12);
    expect((await m.setEnabled('a', false))?.state).toBe('disabled');
    expect(registry.list().map((t) => t.name).every((n) => n.startsWith('mcp__b__'))).toBe(true);
    expect((await m.reconnect('b'))?.state).toBe('connected');
    await m.removeServer('b');
    expect(registry.list()).toHaveLength(0);
    expect(m.status().map((s) => s.name)).toEqual(['a']);
    expect(await m.setEnabled('nope', true)).toBeNull();
  });
});

describe('McpManager over streamable HTTP', () => {
  it('connects to an HTTP MCP server, sends headers and calls a tool', async () => {
    const transports = new Map<string, StreamableHTTPServerTransport>();
    const seenAuth: (string | undefined)[] = [];
    const httpServer = http.createServer(async (req, res) => {
      seenAuth.push(req.headers.authorization);
      const chunks: Buffer[] = [];
      for await (const c of req) chunks.push(c as Buffer);
      const body = chunks.length ? JSON.parse(Buffer.concat(chunks).toString()) : undefined;
      const sid = req.headers['mcp-session-id'] as string | undefined;
      let transport = sid ? transports.get(sid) : undefined;
      if (!transport) {
        transport = new StreamableHTTPServerTransport({ sessionIdGenerator: () => randomUUID(), onsessioninitialized: (id) => void transports.set(id, transport!) });
        const server = new McpServer({ name: 'http-fixture', version: '1.0.0' });
        server.registerTool('shout', { description: 'Upper-case the text.', inputSchema: { text: z.string() } }, async ({ text }) => ({ content: [{ type: 'text', text: text.toUpperCase() }] }));
        await server.connect(transport);
      }
      await transport.handleRequest(req, res, body);
    });
    await new Promise<void>((r) => httpServer.listen(0, '127.0.0.1', r));
    const url = `http://127.0.0.1:${(httpServer.address() as AddressInfo).port}/mcp`;
    try {
      const m = manager([{ name: 'web', transport: 'http', url, headers: { authorization: 'Bearer mcp-token' } }]);
      expect(await m.start()).toEqual([{ name: 'web', state: 'connected', toolCount: 1 }]);
      const env = new LocalEnvironment({ cwd: await tmpDir() });
      const res = await m.tools()[0]!.execute({ text: 'quiet' }, makeCtx(env));
      expect(res.content).toBe('QUIET');
      expect(seenAuth.every((a) => a === 'Bearer mcp-token')).toBe(true);
      const dead = manager([{ name: 'dead', transport: 'http', url: 'http://127.0.0.1:1/mcp' }, { name: 'nourl', transport: 'http' }], { connectTimeoutMs: 3000 });
      expect((await dead.start()).map((s) => s.state)).toEqual(['failed', 'failed']);
    } finally {
      for (const m of managers.splice(0)) await m.close();
      httpServer.closeAllConnections();
      await new Promise<void>((r) => httpServer.close(() => r()));
    }
  });
});

describe('MCP tools inside the agent loop', () => {
  it('exposes MCP tools to the model, gates them by permission and returns their results', async () => {
    const llm = await new FakeLlmServer().start();
    const m = manager([stdio('fx')]);
    const statusEvents: McpServerStatus[] = [];
    m.onStatus((s) => statusEvents.push(s));
    await m.start();
    const env = new LocalEnvironment({ cwd: await tmpDir() });
    const asked: string[] = [];
    const events: HarnessEvent[] = [];
    const agent = new Agent({
      llm: { baseUrl: llm.url, model: 'fake' },
      env,
      permissionMode: 'auto',
      memory: false,
      skills: false,
      mcp: m,
      onEvent: (e) => events.push(e),
      onPermissionRequest: (req) => (asked.push(`${req.tool}:${req.suggestedRule}`), { decision: 'allow_always' }),
    });
    try {
      llm.enqueue(
        { toolCalls: [{ name: 'mcp__fx__echo', arguments: { text: 'ping' } }, { name: 'mcp__fx__add', arguments: { a: '1', b: 2 } }] },
        { toolCalls: [{ name: 'mcp__fx__add', arguments: { a: 5, b: 5 } }, { name: 'mcp__fx__fail', arguments: {} }] },
        { content: 'done' },
      );
      const result = await agent.run('use the tools');
      expect(result.status).toBe('completed');
      const names = llm.requests[0]!.body.tools.map((t: any) => t.function.name);
      expect(names).toContain('mcp__fx__echo');
      expect(names).toContain('bash');
      // echo is read-only (free in auto mode); add asks once, then the session rule covers it; fail asks too.
      expect(asked).toEqual(['mcp__fx__add:mcp__fx__add', 'mcp__fx__fail:mcp__fx__fail']);
      expect(toolResults(llm.requests[1]!).map((t) => t.content)).toEqual(['ping', '3']);
      expect(toolResults(llm.requests[2]!).slice(2).map((t) => t.content)).toEqual(['10', 'deliberate failure']);
      expect(events.filter((e) => e.type === 'tool_call_finished').map((e) => (e.type === 'tool_call_finished' ? e.outcome : ''))).toEqual(['ok', 'ok', 'ok', 'error']);
      // After the manager closes, the tools disappear from the agent's registry.
      await m.close();
      expect(agent.tools.list().some((t) => t.name.startsWith('mcp__'))).toBe(false);
      const mcpEvents = events.filter((e) => e.type === 'mcp_status').map((e) => (e.type === 'mcp_status' ? `${e.server}:${e.state}:${e.toolCount}` : ''));
      expect(mcpEvents).toEqual(['fx:connected:6', 'fx:closed:0']);
    } finally {
      await agent.dispose();
      await llm.close();
    }
  });
});
