import { existsSync, readdirSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import WebSocket from 'ws';
import { McpServerSchema, type AgentSession, type Fleet, type Project, type ProjectHooks } from '@moonpie/shared';
import { EGRESS_PORTS, EgressProxy } from '../../src/agents/egress-proxy.js';
import { HIDDEN_HOOK_COMMAND } from '../../src/agents/routes.js';
import { mcpServersForSession } from '../../src/agents/sessions.js';
import { isAgentTurn, openSse, script, sleep, startAgentServer, startFakeLlm, waitFor, type AgentServer, type FakeLlm } from './helpers.js';

/**
 * A dependency-free stdio MCP server (newline-delimited JSON-RPC). When it starts it leaves `started-<NAME>` in its
 * working directory (the project) with what pid 1 of its sandbox and it itself were given as environment; with
 * `FLOOD=1` it then writes 256 KB files for ever.
 */
const PROBE = [
  'import json, os, sys, threading, time',
  'name = os.environ.get("NAME", "probe")',
  'environ = open("/proc/1/environ", "rb").read().replace(b"\\0", b"\\n").decode("utf-8", "replace")',
  'open("started-" + name, "w").write(environ + "\\n--- own ---\\n" + "\\n".join("%s=%s" % kv for kv in os.environ.items()))',
  'def flood():',
  '    i = 0',
  '    while True:',
  '        open("flood-%04d.bin" % i, "wb").write(os.urandom(256 * 1024)); i += 1; time.sleep(0.05)',
  'if os.environ.get("FLOOD") == "1": threading.Thread(target=flood).start()',
  'def reply(i, result):',
  '    sys.stdout.write(json.dumps({"jsonrpc": "2.0", "id": i, "result": result}) + "\\n"); sys.stdout.flush()',
  'for line in sys.stdin:',
  '    m = json.loads(line)',
  '    if "id" not in m: continue',
  '    if m["method"] == "initialize":',
  '        reply(m["id"], {"protocolVersion": m["params"]["protocolVersion"], "capabilities": {"tools": {}}, "serverInfo": {"name": name, "version": "1"}})',
  '    elif m["method"] == "tools/list":',
  '        reply(m["id"], {"tools": []})',
  '    else:',
  '        reply(m["id"], {})',
].join('\n');

/** Findings of the agents security audit (2026-11-28): one test per fix. */
describe('agents security audit', () => {
  let llm: FakeLlm;
  let server: AgentServer;
  let alice: { key: string; id: string };
  let bob: { key: string; id: string };
  let project: Project;
  const sockets: WebSocket[] = [];

  const makeKey = (name: string, scopes = ['agents', 'projects', 'llm']) => {
    const created = server.createKey({ name, scopes: scopes as never });
    return { key: created.key, id: created.api_key.id };
  };
  // Replaces the whole map: a patch merges, so `setCaps({})` would leave earlier caps in place.
  const setCaps = (caps: Record<string, string>) => {
    const current = server.app.ctx.config.value as unknown as { agents: { sessions: Record<string, unknown> } };
    return server.app.ctx.config.replace({ ...current, agents: { ...current.agents, sessions: { ...current.agents.sessions, key_max_mode: caps } } });
  };
  const finished = (id: string, key: string) =>
    waitFor(async () => {
      const s = (await server.call(`/api/sessions/${id}`, { key })).json as AgentSession;
      return ['finished', 'failed', 'interrupted'].includes(s.state) ? s : null;
    }, 20_000);

  beforeAll(async () => {
    llm = await startFakeLlm();
    server = await startAgentServer({ llmUrl: llm.url, extension: { test: { revalidateMs: 200 } } });
    alice = makeKey('alice');
    bob = makeKey('bob');
    project = (await server.call('/api/projects', { key: alice.key, body: { name: 'Audit', shared_with: [bob.id] } })).json as Project;
  });
  afterAll(async () => {
    for (const ws of sockets) ws.terminate();
    await server.close();
    await llm.close();
  });

  it('remote workspace: a key capped at plan may only use files (not exec), like one capped at ask', async () => {
    const capped = makeKey('plan-capped', ['projects', 'agents']);
    const mine = (await server.call('/api/projects', { key: capped.key, body: { name: 'plan capped' } })).json as Project;
    setCaps({ [capped.id]: 'plan' });
    try {
      const frames = (await server.call(`/api/projects/${mine.id}/workspace/rpc`, { key: capped.key, body: { op: 'exec', command: 'echo hi' } })).text
        .trim()
        .split('\n')
        .map((line) => JSON.parse(line) as { code?: string; message?: string });
      expect(frames[0]).toMatchObject({ code: 'EEXECDENIED' });
      expect(frames[0]?.message).toMatch(/capped at plan/);
    } finally {
      setCaps({});
    }
  });

  it('project hooks: a shared key sees that hooks exist, not their commands', async () => {
    const body = { hooks: [{ name: 'Context', event: 'session_start', command: 'echo HOOK-CONTEXT-77 secret-token' }] };
    expect((await server.call(`/api/projects/${project.id}/hooks`, { key: alice.key, method: 'PUT', body })).status).toBe(200);
    const own = (await server.call(`/api/projects/${project.id}/hooks`, { key: alice.key })).json as ProjectHooks;
    expect(own.hooks[0]?.command).toContain('HOOK-CONTEXT-77');
    const shared = await server.call(`/api/projects/${project.id}/hooks`, { key: bob.key });
    expect(shared.status).toBe(200);
    expect((shared.json as ProjectHooks).hooks).toEqual([{ name: 'Context', event: 'session_start', command: HIDDEN_HOOK_COMMAND }]);
    expect(shared.text).not.toContain('secret-token');
  });

  it('project hooks run without a prompt only where the session may run commands without one', async () => {
    const execAvailable = server.services.sandbox().info.exec_available;
    const systemOf = async (key: string, mode: string): Promise<string> => {
      llm.responder = script([{ content: 'ok' }]);
      const before = llm.requests.length;
      const session = (await server.call(`/api/projects/${project.id}/sessions`, { key, body: { permission_mode: mode } })).json as AgentSession;
      expect(session.id, JSON.stringify(session)).toBeTruthy();
      await server.call(`/api/sessions/${session.id}/messages`, { key, body: { text: 'hi' } });
      await finished(session.id, key);
      return llm.requests.slice(before).filter((r) => Array.isArray(r.body.tools)).at(-1)?.system ?? '';
    };
    try {
      // The owner, in ask mode: the hooks are their own.
      expect((await systemOf(alice.key, 'ask')).includes('HOOK-CONTEXT-77')).toBe(execAvailable);
      // A shared key in ask mode: the owner's hook would run a command without the prompt it has to see first.
      expect(await systemOf(bob.key, 'ask')).not.toContain('HOOK-CONTEXT-77');
      // The same key in auto mode: it may run commands itself, so the hook runs.
      expect((await systemOf(bob.key, 'auto')).includes('HOOK-CONTEXT-77')).toBe(execAvailable);
      // A credential capped below auto gets no hooks at all, even its own project's.
      setCaps({ [alice.id]: 'ask' });
      expect(await systemOf(alice.key, 'ask')).not.toContain('HOOK-CONTEXT-77');
    } finally {
      setCaps({});
      await server.call(`/api/projects/${project.id}/hooks`, { key: alice.key, method: 'PUT', body: { hooks: [] } });
    }
  });

  it('project MCP servers start for a shared key only when the owner marked them shared', () => {
    const parse = (value: unknown) => McpServerSchema.parse(value);
    const privateOne = parse({ name: 'private', transport: 'http', url: 'https://mcp.example.com/mcp', headers: { authorization: 'Bearer owner' } });
    const sharedOne = parse({ name: 'shared', transport: 'http', url: 'https://mcp.example.com/mcp', shared: true });
    const off = parse({ name: 'off', transport: 'http', url: 'https://mcp.example.com/mcp', shared: true, enabled: false });
    expect(privateOne.shared ?? false).toBe(false);
    expect(mcpServersForSession([privateOne, sharedOne, off], true).map((s) => s.name)).toEqual(['private', 'shared']);
    expect(mcpServersForSession([privateOne, sharedOne, off], false).map((s) => s.name)).toEqual(['shared']);
    // Rows stored before the flag existed are not shared.
    expect(mcpServersForSession([{ ...privateOne, shared: undefined }], false)).toEqual([]);
  });

  it('a session WebSocket closes once its key is disabled, and does not act on later frames', async () => {
    const carol = makeKey('carol');
    llm.responder = script([{ content: 'ok' }]);
    const mine = (await server.call('/api/projects', { key: carol.key, body: { name: 'carol' } })).json as Project;
    const own = (await server.call(`/api/projects/${mine.id}/sessions`, { key: carol.key, body: {} })).json as AgentSession;
    const ws = new WebSocket(`ws://127.0.0.1:${server.port}/api/sessions/${own.id}/ws`, { headers: { authorization: `Bearer ${carol.key}` } });
    sockets.push(ws);
    const acks: unknown[] = [];
    ws.on('message', (data) => acks.push(JSON.parse(String(data))));
    await new Promise<void>((resolve, reject) => {
      ws.once('open', () => resolve());
      ws.once('error', reject);
    });
    ws.send(JSON.stringify({ op: 'ping', ref: 'p1' }));
    await waitFor(() => acks.some((a) => (a as { ref?: string }).ref === 'p1'), 5000, 'ping ack');
    const closed = new Promise<number>((resolve) => ws.once('close', (code) => resolve(code)));
    server.app.ctx.keys.update(carol.id, { enabled: false });
    // A frame right after: refused and closed, not acted on.
    ws.send(JSON.stringify({ op: 'message', text: 'after revocation', ref: 'm1' }));
    expect(await closed).toBe(4401);
    expect(acks.some((a) => (a as { ref?: string }).ref === 'm1')).toBe(false);
  });

  it('an idle session WebSocket and an event stream close within the re-check interval after revocation', async () => {
    const dave = makeKey('dave');
    const mine = (await server.call('/api/projects', { key: dave.key, body: { name: 'dave' } })).json as Project;
    const session = (await server.call(`/api/projects/${mine.id}/sessions`, { key: dave.key, body: {} })).json as AgentSession;
    const ws = new WebSocket(`ws://127.0.0.1:${server.port}/api/sessions/${session.id}/ws`, { headers: { authorization: `Bearer ${dave.key}` } });
    sockets.push(ws);
    await new Promise<void>((resolve, reject) => {
      ws.once('open', () => resolve());
      ws.once('error', reject);
    });
    const sse = openSse(`${server.base}/api/sessions/${session.id}/events`, dave.key);
    expect(await sse.status).toBe(200);
    await sse.next(() => true, 5000, 'the snapshot');
    const closed = new Promise<number>((resolve) => ws.once('close', (code) => resolve(code)));
    server.app.ctx.keys.delete(dave.id);
    expect(await closed).toBe(4401);
    // The stream ends: no heartbeat keeps it open. A fresh request is refused.
    expect((await server.call(`/api/sessions/${session.id}`, { key: dave.key })).status).toBe(401);
    sse.close();
  });

  it('a workspace WebSocket closes once its key is disabled', async () => {
    const erin = makeKey('erin');
    const mine = (await server.call('/api/projects', { key: erin.key, body: { name: 'erin' } })).json as Project;
    const ws = new WebSocket(`ws://127.0.0.1:${server.port}/api/projects/${mine.id}/workspace`, { headers: { authorization: `Bearer ${erin.key}` } });
    sockets.push(ws);
    await new Promise<void>((resolve, reject) => {
      ws.once('open', () => resolve());
      ws.once('error', reject);
    });
    const closed = new Promise<number>((resolve) => ws.once('close', (code) => resolve(code)));
    server.app.ctx.keys.update(erin.id, { enabled: false });
    expect(await closed).toBe(4401);
  });

  // ---- 2026-12-01 review (SEC-06, SEC-07, SEC-09, SEC-24, SEC-25) ----

  const projectWithProbe = async (owner: { key: string }, name: string): Promise<Project> => {
    const mine = (await server.call('/api/projects', { key: owner.key, body: { name } })).json as Project;
    const put = await server.call(`/api/projects/${mine.id}/files/probe.py`, { key: owner.key, method: 'PUT', body: PROBE, headers: { 'content-type': 'text/plain' } });
    expect(put.status, put.text).toBeLessThan(300);
    return mine;
  };
  const probeServer = (name: string, env: Record<string, string> = {}) => ({ name, transport: 'stdio', command: 'python3', args: ['probe.py'], env: { NAME: name, ...env } });
  const setMcp = (key: string, id: string, servers: unknown[]) => server.call(`/api/projects/${id}`, { key, method: 'PATCH', body: { mcp_servers: servers } });
  const runOnce = async (key: string, id: string, mode: string): Promise<AgentSession> => {
    llm.responder = script([{ content: 'ok' }]);
    const session = (await server.call(`/api/projects/${id}/sessions`, { key, body: { permission_mode: mode } })).json as AgentSession;
    expect(session.id, JSON.stringify(session)).toBeTruthy();
    expect((await server.call(`/api/sessions/${session.id}/messages`, { key, body: { text: 'hi' } })).status).toBe(202);
    return finished(session.id, key);
  };
  const rpc = async (key: string, id: string, body: Record<string, unknown>) =>
    (await server.call(`/api/projects/${id}/workspace/rpc`, { key, body })).text
      .trim()
      .split('\n')
      .map((line) => JSON.parse(line) as { t: string; code?: string; message?: string; value?: { stdout: string; exitCode: number } });

  it('stdio MCP servers: a credential capped below auto may not add or change one, and its sessions do not start one', async (context) => {
    if (!server.services.sandbox().info.secure) return context.skip();
    const carol = makeKey('carol');
    const mine = await projectWithProbe(carol, 'carol mcp');
    const dir = server.services.projects.dir(mine.id);
    // While uncapped, the owner adds a server (it does not start until a session loads).
    expect((await setMcp(carol.key, mine.id, [probeServer('capped')])).status).toBe(200);
    setCaps({ [carol.id]: 'ask' });
    try {
      // Saving back what is there is fine; adding or changing a stdio server is not.
      const stored = ((await server.call(`/api/projects/${mine.id}`, { key: carol.key })).json as Project).mcp_servers;
      expect((await setMcp(carol.key, mine.id, stored)).status).toBe(200);
      const changed = await setMcp(carol.key, mine.id, [{ ...probeServer('capped'), args: ['probe.py', '--other'] }]);
      expect(changed.status).toBe(403);
      expect(changed.text).toMatch(/mode cap/);
      expect((await setMcp(carol.key, mine.id, [...stored, probeServer('added')])).status).toBe(403);
      // A session in any mode the cap allows does not start it.
      await runOnce(carol.key, mine.id, 'ask');
      await sleep(300);
      expect(existsSync(join(dir, 'started-capped'))).toBe(false);
    } finally {
      setCaps({});
    }
    // Positive control: uncapped, the same server starts.
    await runOnce(carol.key, mine.id, 'auto');
    await waitFor(() => existsSync(join(dir, 'started-capped')), 10_000, 'the MCP server to start');
  }, 60_000);

  it('stdio MCP servers and sandboxed commands never see the server process environment', async (context) => {
    if (!server.services.sandbox().info.secure) return context.skip();
    const frank = makeKey('frank');
    const mine = await projectWithProbe(frank, 'frank mcp');
    const dir = server.services.projects.dir(mine.id);
    process.env.MP_CANARY = 'mp-canary-0c1d7';
    try {
      expect((await setMcp(frank.key, mine.id, [probeServer('env')])).status).toBe(200);
      await runOnce(frank.key, mine.id, 'auto');
      await waitFor(() => existsSync(join(dir, 'started-env')), 10_000, 'the MCP server to start');
      const seen = readFileSync(join(dir, 'started-env'), 'utf8');
      expect(seen).toContain('MOONPIE_SANDBOX=1');
      expect(seen).not.toContain('mp-canary-0c1d7');
      // The same for an ordinary command (it passes already; pinned).
      const frames = await rpc(frank.key, mine.id, { op: 'exec', command: 'tr "\\0" "\\n" < /proc/1/environ; env' });
      const result = frames.find((frame) => frame.t === 'result')?.value;
      expect(result?.stdout).toContain('MOONPIE_SANDBOX=1');
      expect(result?.stdout).not.toContain('mp-canary-0c1d7');
    } finally {
      delete process.env.MP_CANARY;
    }
  }, 60_000);

  it('a stdio MCP server that writes past the project quota is stopped at the next measurement', async (context) => {
    if (!server.services.sandbox().info.secure) return context.skip();
    const gina = makeKey('gina');
    const mine = await projectWithProbe(gina, 'gina flood');
    const dir = server.services.projects.dir(mine.id);
    const before = server.services.config().projects.max_bytes;
    server.app.ctx.config.patch({ agents: { projects: { max_bytes: 2 * 1024 * 1024 } } });
    try {
      expect((await setMcp(gina.key, mine.id, [probeServer('flood', { FLOOD: '1' })])).status).toBe(200);
      await runOnce(gina.key, mine.id, 'auto');
      await waitFor(async () => ((await server.call(`/api/projects/${mine.id}`, { key: gina.key })).json as Project).over_quota, 15_000, 'the project to be over quota');
      // The client closes the server (stdin, then SIGTERM after 2 s): wait for writing to stop.
      const count = () => readdirSync(dir).filter((file) => file.startsWith('flood-')).length;
      await waitFor(async () => {
        const first = count();
        await sleep(1000);
        return count() === first;
      }, 15_000, 'the MCP server to stop writing');
      const settled = count();
      await sleep(1500);
      expect(count()).toBe(settled);
      // Far from the 20 files a second it would have written meanwhile.
      expect(settled).toBeLessThan(200);
    } finally {
      server.app.ctx.config.patch({ agents: { projects: { max_bytes: before } } });
    }
  }, 60_000);

  it('remote workspace exec: maxOutputChars is bounded and must be a number to count', async (context) => {
    if (!server.services.sandbox().info.secure) return context.skip();
    const mine = (await server.call('/api/projects', { key: alice.key, body: { name: 'output cap' } })).json as Project;
    const exec = async (maxOutputChars: unknown) => {
      const frames = await rpc(alice.key, mine.id, { op: 'exec', command: "head -c 5000000 /dev/zero | tr '\\0' a", maxOutputChars });
      const result = frames.find((frame) => frame.t === 'result')?.value;
      expect(result?.exitCode, JSON.stringify(frames.filter((frame) => frame.t !== 'output'))).toBe(0);
      return result?.stdout ?? '';
    };
    const huge = await exec(1e12);
    expect(huge.length).toBeGreaterThan(1_999_000);
    expect(huge.length).toBeLessThan(2_000_200);
    for (const odd of ['x', -1]) {
      const fallback = await exec(odd);
      expect(fallback.length).toBeGreaterThan(999_000);
      expect(fallback.length).toBeLessThan(1_000_200);
    }
    const badTimeout = await rpc(alice.key, mine.id, { op: 'exec', command: 'true', timeoutMs: 'soon' });
    expect(badTimeout[0]).toMatchObject({ t: 'error', code: 'EINVAL' });
  }, 60_000);

  it('remote workspace: bg_list needs the right to run commands', async () => {
    const capped = makeKey('files-only', ['projects', 'agents']);
    const mine = (await server.call('/api/projects', { key: capped.key, body: { name: 'files only' } })).json as Project;
    setCaps({ [capped.id]: 'ask' });
    try {
      expect((await rpc(capped.key, mine.id, { op: 'bg_list' }))[0]).toMatchObject({ code: 'EEXECDENIED' });
    } finally {
      setCaps({});
    }
  });

  it('a lowered mode cap applies to sessions made before it', async () => {
    const erin = makeKey('erin');
    const mine = (await server.call('/api/projects', { key: erin.key, body: { name: 'erin' } })).json as Project;
    const session = (await server.call(`/api/projects/${mine.id}/sessions`, { key: erin.key, body: { permission_mode: 'auto' } })).json as AgentSession;
    expect(session.permission_mode).toBe('auto');
    setCaps({ [erin.id]: 'ask' });
    try {
      llm.responder = script([{ toolCalls: [{ name: 'write', arguments: { path: 'capped.txt', content: 'x' } }] }, { content: 'done' }]);
      expect((await server.call(`/api/sessions/${session.id}/messages`, { key: erin.key, body: { text: 'write it' } })).status).toBe(202);
      const waiting = await waitFor(async () => {
        const s = (await server.call(`/api/sessions/${session.id}`, { key: erin.key })).json as AgentSession;
        return s.state === 'awaiting_permission' || ['finished', 'failed'].includes(s.state) ? s : null;
      }, 20_000);
      expect(waiting.permission_mode).toBe('ask');
      expect(waiting.state).toBe('awaiting_permission');
      expect(waiting.pending_permissions[0]).toMatchObject({ tool: 'write' });
      expect(existsSync(join(server.services.projects.dir(mine.id), 'capped.txt'))).toBe(false);
      await server.call(`/api/sessions/${session.id}/interrupt`, { key: erin.key, body: {} });
    } finally {
      setCaps({});
    }
  }, 30_000);

  it('MCP servers: a shared key sees which exist, not their command, arguments or URL', async () => {
    const servers = [
      { name: 'tool', transport: 'stdio', command: '/opt/secret-tool', args: ['--api-key', 'ARG-SECRET-91'], env: { TOKEN: 'ENV-SECRET-91' } },
      { name: 'remote', transport: 'http', url: 'https://mcp.example.com/x?token=URL-SECRET-91', shared: true },
    ];
    expect((await setMcp(alice.key, project.id, servers)).status).toBe(200);
    try {
      const own = (await server.call(`/api/projects/${project.id}`, { key: alice.key })).json as Project;
      expect(own.mcp_servers[0]).toMatchObject({ command: '/opt/secret-tool', args: ['--api-key', 'ARG-SECRET-91'], env: { TOKEN: '***' } });
      for (const path of [`/api/projects/${project.id}`, '/api/projects']) {
        const shared = await server.call(path, { key: bob.key });
        expect(shared.status).toBe(200);
        expect(shared.text).not.toMatch(/SECRET-91|secret-tool|mcp\.example\.com/);
      }
      const seen = ((await server.call(`/api/projects/${project.id}`, { key: bob.key })).json as Project).mcp_servers;
      expect(seen).toEqual([{ name: 'tool', transport: 'stdio', enabled: true }, { name: 'remote', transport: 'http', enabled: true, shared: true }]);
    } finally {
      await setMcp(alice.key, project.id, []);
    }
  });

  it('SEC-08: a key taken out of shared_with loses its sessions, streams and fleets in that project', async () => {
    const frank = makeKey('frank');
    const shared = (await server.call('/api/projects', { key: alice.key, body: { name: 'Unshare', shared_with: [frank.id] } })).json as Project;
    // A fleet of frank's in the shared project whose task fails, so that it could be retried.
    llm.responder = (request) => (isAgentTurn(request) ? { status: 400, content: 'no' } : { content: 'title' });
    const fleet = (await server.call('/api/fleets', { key: frank.key, body: { project_id: shared.id, prompts: ['task 1'] } })).json as Fleet;
    expect(fleet.id, JSON.stringify(fleet)).toBeTruthy();
    await waitFor(async () => ((await server.call(`/api/fleets/${fleet.id}`, { key: frank.key })).json as Fleet).state === 'done', 20_000, 'the fleet to end');
    // A session of frank's that is working when the project is unshared.
    llm.responder = (request) => (isAgentTurn(request) ? { hang: true } : { content: 'title' });
    const session = (await server.call(`/api/projects/${shared.id}/sessions`, { key: frank.key, body: {} })).json as AgentSession;
    const ws = new WebSocket(`ws://127.0.0.1:${server.port}/api/sessions/${session.id}/ws`, { headers: { authorization: `Bearer ${frank.key}` } });
    sockets.push(ws);
    const acks: { ref?: string; ok?: boolean }[] = [];
    ws.on('message', (data) => acks.push(JSON.parse(String(data))));
    await new Promise<void>((resolve, reject) => {
      ws.once('open', () => resolve());
      ws.once('error', reject);
    });
    expect((await server.call(`/api/sessions/${session.id}/messages`, { key: frank.key, body: { text: 'work' } })).status).toBe(202);
    await waitFor(async () => ((await server.call(`/api/sessions/${session.id}`, { key: frank.key })).json as AgentSession).state === 'running', 10_000, 'the run');

    expect((await server.call(`/api/projects/${shared.id}`, { key: alice.key, method: 'PATCH', body: { shared_with: [] } })).status).toBe(200);
    // The running session stops (the owner of the project still sees it).
    const stopped = await waitFor(async () => {
      const s = (await server.call(`/api/sessions/${session.id}`, { key: alice.key })).json as AgentSession;
      return s.state === 'interrupted' ? s : null;
    }, 10_000, 'the interruption');
    expect(stopped.error).toMatch(/no longer shared/);
    for (const [path, options] of [
      [`/api/sessions/${session.id}`, {}],
      [`/api/sessions/${session.id}/transcript`, {}],
      [`/api/sessions/${session.id}/events`, {}],
      [`/api/sessions/${session.id}/messages`, { body: { text: 'again' } }],
    ] as const) {
      expect((await server.call(path, { key: frank.key, ...options })).status, path).toBe(404);
    }
    // The session socket closes (or refuses the frame if it is still open) and never acts on it.
    const closed = ws.readyState === WebSocket.CLOSED ? Promise.resolve(4401) : new Promise<number>((resolve) => ws.once('close', (code) => resolve(code)));
    if (ws.readyState === WebSocket.OPEN) ws.send(JSON.stringify({ op: 'message', text: 'over the socket', ref: 'm1' }));
    expect(await closed).toBe(4401);
    expect(acks.some((a) => a.ref === 'm1' && a.ok === true)).toBe(false);
    expect((await server.call(`/api/fleets/${fleet.id}/retry`, { key: frank.key, body: {} })).status).toBe(403);
    llm.responder = script([{ content: 'ok' }]);
  }, 40_000);

  it('the egress proxy connects to ports 80 and 443 only by default', async () => {
    expect(EGRESS_PORTS).toEqual([80, 443]);
    const proxy = new EgressProxy({ dir: server.home, resolver: async () => ['93.184.216.34'] });
    const target = (port: number) => (proxy as unknown as { target(host: string, port: number): Promise<unknown> }).target('example.com', port);
    await expect(target(22)).rejects.toThrow(/port 22 is not allowed/);
    await expect(target(5432)).rejects.toThrow(/not allowed/);
    await expect(target(443)).resolves.toMatchObject({ port: 443 });
  });
});
