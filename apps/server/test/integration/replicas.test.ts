import { createHmac } from 'node:crypto';
import { existsSync, readFileSync, rmSync, statSync } from 'node:fs';
import { createServer } from 'node:http';
import type { AddressInfo } from 'node:net';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { afterEach, describe, expect, it } from 'vitest';
import { ensureLayout, pathsFor } from '../../src/config/paths.js';
import { DefaultSchedulerPolicy } from '../../src/llm/policy.js';
import { scrapeTargets } from '../../src/monitor/collectors/internals.js';
import { LlamaScraper } from '../../src/monitor/collectors/llama.js';
import { proveWorker } from '../../src/pool/scheduler.js';
import { minimalEnv } from '../../src/supervisor/child.js';
import { Supervisor } from '../../src/supervisor/supervisor.js';
import { CHAT, freePort, startTestServer, tempHome, waitFor, type TestServer } from '../helpers.js';

const FAKE_BIN = fileURLToPath(new URL('../fake-llama.mjs', import.meta.url));

function alive(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return true;
  } catch {
    return false;
  }
}

describe('child supervisor', () => {
  const homes: string[] = [];
  const supervisors: Supervisor[] = [];
  function make(): { supervisor: Supervisor; logs: string; state: string } {
    const home = tempHome();
    homes.push(home);
    const paths = pathsFor(home);
    ensureLayout(paths);
    const supervisor = new Supervisor(paths);
    supervisors.push(supervisor);
    return { supervisor, logs: paths.logs, state: paths.state };
  }
  afterEach(async () => {
    for (const supervisor of supervisors.splice(0)) await supervisor.stopAll();
    for (const home of homes.splice(0)) rmSync(home, { recursive: true, force: true });
  });

  it('runs a child in its own process group with a minimal environment and logs it to a file', async () => {
    process.env.MOONPIE_TEST_SECRET = 'do-not-leak';
    const { supervisor, logs, state } = make();
    // The child starts a grandchild, prints both pids and its environment, then idles.
    const script = `
      const { spawn } = require('node:child_process');
      const grandchild = spawn(process.execPath, ['-e', 'setInterval(() => {}, 1000)'], { stdio: 'ignore' });
      console.log(JSON.stringify({ pid: process.pid, grandchild: grandchild.pid, env: Object.keys(process.env), extra: process.env.EXTRA }));
      console.error('token=super-secret-token');
      setInterval(() => {}, 1000);`;
    const child = supervisor.add({ id: 'demo', kind: 'test', cmd: process.execPath, args: ['-e', script], env: { EXTRA: 'yes' }, redact: ['super-secret-token'] });
    await child.start();
    expect(child.state).toBe('running');
    const logFile = join(logs, 'demo.log');
    await waitFor(() => existsSync(logFile) && readFileSync(logFile, 'utf8').includes('"grandchild"') && readFileSync(logFile, 'utf8').includes('token='));
    const log = readFileSync(logFile, 'utf8');
    const info = JSON.parse(log.split('\n').find((line) => line.startsWith('{'))!) as { pid: number; grandchild: number; env: string[]; extra: string };
    expect(info.pid).toBe(child.pid);
    expect(info.extra).toBe('yes');
    expect(info.env).not.toContain('MOONPIE_TEST_SECRET');
    expect(info.env).not.toContain('MOONPIE_HOME');
    expect(info.env).toEqual(expect.arrayContaining(['PATH', 'EXTRA']));
    expect(Object.keys(minimalEnv())).not.toContain('MOONPIE_TEST_SECRET');
    expect(log).toContain('token=[redacted]');
    expect(log).not.toContain('super-secret-token');
    expect(JSON.parse(readFileSync(join(state, 'demo.pid'), 'utf8'))).toMatchObject({ pid: info.pid });
    expect(supervisor.list()).toEqual([expect.objectContaining({ id: 'demo', kind: 'test', state: 'running', healthy: true, pid: info.pid, restarts: 0, log_file: logFile })]);

    // Stopping kills the whole group: the grandchild does not survive its parent.
    expect(alive(info.grandchild)).toBe(true);
    await child.stop();
    expect(child.state).toBe('stopped');
    expect(alive(info.pid)).toBe(false);
    await waitFor(() => !alive(info.grandchild), 2000, 'the grandchild to die');
    expect(existsSync(join(state, 'demo.pid'))).toBe(false);
    delete process.env.MOONPIE_TEST_SECRET;
  });

  it('kills a child that ignores SIGTERM after the stop timeout', async () => {
    const { supervisor, logs } = make();
    const child = supervisor.add({ id: 'stubborn', kind: 'test', cmd: process.execPath, args: ['-e', "process.on('SIGTERM', () => {}); setInterval(() => {}, 1000); console.log('up')"], stopTimeoutMs: 200 });
    await child.start();
    await waitFor(() => readFileSync(join(logs, 'stubborn.log'), 'utf8').includes('up\n'), 3000, 'the child to install its handler');
    const pid = child.pid!;
    const started = Date.now();
    await child.stop();
    expect(alive(pid)).toBe(false);
    expect(Date.now() - started).toBeGreaterThanOrEqual(180);
    expect(child.status().last_exit).toMatchObject({ signal: 'SIGKILL' });
  });

  it('restarts a crashing child with growing backoff, then gives up', async () => {
    const { supervisor, logs } = make();
    const child = supervisor.add({ id: 'crasher', kind: 'test', cmd: process.execPath, args: ['-e', 'process.exit(3)'], restart: { enabled: true, minDelayMs: 20, maxDelayMs: 200, maxRestarts: 3 } });
    const states: string[] = [];
    child.on('state', (state) => states.push(state));
    // Without a health check "started" means spawned, so start() resolves; the crash loop follows.
    await child.start().catch(() => undefined);
    await waitFor(() => child.state === 'failed', 5000, 'the supervisor to give up');
    expect(child.status()).toMatchObject({ state: 'failed', restarts: 3, healthy: false, last_exit: { code: 3, signal: null } });
    expect(states.filter((state) => state === 'backoff')).toHaveLength(3);
    const log = readFileSync(join(logs, 'crasher.log'), 'utf8');
    expect(log).toContain('restarting in 20 ms');
    expect(log).toContain('restarting in 40 ms');
    expect(log).toContain('restarting in 80 ms');
    expect(log).toContain('giving up after 3 restarts');
  });

  it('waits for the health check, and restarts a child that dies after being healthy', async () => {
    const { supervisor } = make();
    const port = await freePort();
    const child = supervisor.add({
      id: 'fake-llama', kind: 'llm', cmd: FAKE_BIN, args: ['--port', String(port), '-np', '1'], env: { FAKE_STARTUP_DELAY_MS: '300' },
      health: { url: `http://127.0.0.1:${port}/health`, intervalMs: 100 }, restart: { enabled: true, minDelayMs: 50, onlyAfterHealthy: true },
    });
    let loadSeconds = -1;
    child.on('healthy', (seconds) => (loadSeconds = seconds));
    const started = Date.now();
    await child.start();
    expect(Date.now() - started).toBeGreaterThanOrEqual(280); // not "running" until /health says so
    expect(loadSeconds).toBeGreaterThan(0.25);
    const firstPid = child.pid!;
    process.kill(firstPid, 'SIGKILL');
    await waitFor(() => child.state === 'running' && child.pid !== null && child.pid !== firstPid, 5000, 'the restart');
    expect(child.status().restarts).toBe(1);
    expect((await fetch(`http://127.0.0.1:${port}/health`)).status).toBe(200);
    await supervisor.remove('fake-llama');
    expect(supervisor.get('fake-llama')).toBeUndefined();
    await expect(fetch(`http://127.0.0.1:${port}/health`)).rejects.toThrow();
  });

  it('does not flip to unhealthy on one failed probe, only after several in a row, and recovers', async () => {
    const { supervisor } = make();
    // The health endpoint lives in the test process, so each answer is scripted; the child just idles.
    const plan: number[] = [];
    let probes = 0;
    const server = createServer((req, res) => {
      probes += 1;
      res.writeHead(plan.shift() ?? 200).end();
    });
    await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
    try {
      const { port } = server.address() as AddressInfo;
      const child = supervisor.add({
        id: 'flaky', kind: 'test', cmd: process.execPath, args: ['-e', 'setInterval(() => {}, 1000)'],
        health: { url: `http://127.0.0.1:${port}/health`, intervalMs: 40, failuresBeforeRestart: 100 }, restart: { enabled: false },
      });
      const states: string[] = [];
      child.on('state', (state) => states.push(state));
      await child.start();
      expect(child.state).toBe('running');

      // One failure, then two in a row: still below the default of three.
      plan.push(503, 200, 503, 503, 200);
      const before = probes;
      await waitFor(() => probes >= before + 6, 5000, 'the scripted probes');
      expect(states.filter((state) => state === 'unhealthy')).toEqual([]);
      expect(child.status()).toMatchObject({ state: 'running', healthy: true });

      // Three in a row: unhealthy, once; the next good probe brings it back.
      plan.push(503, 503, 503, 503);
      await waitFor(() => child.state === 'unhealthy', 5000, 'unhealthy');
      expect(child.status().healthy).toBe(false);
      await waitFor(() => child.state === 'running', 5000, 'the recovery');
      expect(states.filter((state) => state === 'unhealthy')).toEqual(['unhealthy']);
    } finally {
      await supervisor.remove('flaky');
      await new Promise((resolve) => server.close(resolve));
    }
  });

  it('honours unhealthyAfter: 1, and probes on a fresh connection each time (no keep-alive socket reuse)', async () => {
    const { supervisor } = make();
    let fail = false;
    let connections = 0;
    const headers: (string | undefined)[] = [];
    const server = createServer((req, res) => {
      headers.push(req.headers.connection);
      res.writeHead(fail ? 503 : 200).end();
    });
    // Like uvicorn: idle keep-alive sockets are closed by the server. A reused one would race that close.
    server.keepAliveTimeout = 60_000;
    server.on('connection', () => (connections += 1));
    await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
    try {
      const { port } = server.address() as AddressInfo;
      const child = supervisor.add({
        id: 'strict', kind: 'test', cmd: process.execPath, args: ['-e', 'setInterval(() => {}, 1000)'],
        health: { url: `http://127.0.0.1:${port}/health`, intervalMs: 30, unhealthyAfter: 1 }, restart: { enabled: false },
      });
      await child.start();
      await waitFor(() => headers.length >= 5, 5000, 'five probes');
      expect(connections).toBe(headers.length);
      expect(new Set(headers)).toEqual(new Set(['close']));
      fail = true;
      await waitFor(() => child.state === 'unhealthy', 5000, 'unhealthy after one failure');
    } finally {
      await supervisor.remove('strict');
      server.closeAllConnections();
      await new Promise((resolve) => server.close(resolve));
    }
  });

  it('reports a failed start and does not retry a child that was never healthy', async () => {
    const { supervisor } = make();
    const child = supervisor.add({
      id: 'bad-model', kind: 'llm', cmd: FAKE_BIN, args: ['-m', '/nonexistent.gguf', '--port', '1'],
      health: { url: 'http://127.0.0.1:1/health' }, restart: { enabled: true, minDelayMs: 10, onlyAfterHealthy: true },
    });
    await expect(child.start()).rejects.toThrow(/bad-model did not start \(exit code 1\)/);
    expect(child.status()).toMatchObject({ state: 'failed', restarts: 0 });
    expect(() => supervisor.add({ id: 'bad-model', kind: 'x', cmd: 'true', args: [] })).toThrow(/already registered/);
    expect(() => supervisor.add({ id: '../escape', kind: 'x', cmd: 'true', args: [] })).toThrow(/invalid child id/);
    const missing = supervisor.add({ id: 'no-such-binary', kind: 'x', cmd: '/nonexistent/binary', args: [] });
    await missing.start().catch(() => undefined);
    await waitFor(() => missing.state === 'failed');
  });

  it('SEC-14: a child whose port another process answers on ends failed, and that process never gets the token', async () => {
    // Another local process took the port between the free-port check and the child's bind; it answers 200 to all.
    const seen: { path: string; token: string | null }[] = [];
    const squatter = createServer((req, res) => {
      seen.push({ path: req.url ?? '', token: (req.headers['x-moonpie-worker-token'] as string | undefined) ?? null });
      res.writeHead(200, { 'content-type': 'application/json' }).end('{"ok": true, "proof": "0000"}');
    });
    await new Promise<void>((resolve) => squatter.listen(0, '127.0.0.1', resolve));
    const port = (squatter.address() as AddressInfo).port;
    const token = 'worker-token-under-test-0123456789';
    try {
      const { supervisor } = make();
      for (const [id, script] of [
        // The real child cannot bind (EADDRINUSE) and exits; or it is alive but listens nowhere.
        ['cannot-bind', `require('node:http').createServer(() => {}).listen(${port}, '127.0.0.1').on('error', () => process.exit(3))`],
        ['alive-elsewhere', 'setInterval(() => {}, 1000)'],
      ] as const) {
        const child = supervisor.add({
          id, kind: 'worker:test', cmd: process.execPath, args: ['-e', script], env: { MOONPIE_WORKER_TOKEN: token }, redact: [token],
          health: { url: `http://127.0.0.1:${port}/health`, verify: () => proveWorker(port, token) },
          restart: { enabled: false },
        });
        await expect(child.start()).rejects.toThrow(/did not start/);
        expect(child.state).toBe('failed');
        expect(child.pid).toBeNull();
      }
      expect(seen.length).toBeGreaterThan(0);
      expect(seen.some((request) => request.token !== null)).toBe(false);
      expect(seen.every((request) => request.path.startsWith('/health'))).toBe(true);
      // The same check passes for a server that holds the token.
      const real = createServer((req, res) => {
        const nonce = new URL(req.url ?? '/', 'http://x').searchParams.get('nonce') ?? '';
        res.writeHead(200, { 'content-type': 'application/json' }).end(JSON.stringify({ ok: true, proof: createHmac('sha256', token).update(nonce).digest('hex') }));
      });
      await new Promise<void>((resolve) => real.listen(0, '127.0.0.1', resolve));
      expect(await proveWorker((real.address() as AddressInfo).port, token)).toBe(true);
      expect(await proveWorker((real.address() as AddressInfo).port, `${token}x`)).toBe(false);
      await new Promise((resolve) => real.close(resolve));
    } finally {
      await new Promise((resolve) => squatter.close(resolve));
    }
  });
});

describe('managed llama-server replicas', () => {
  let server: TestServer | null = null;
  afterEach(async () => {
    await server?.close();
    server = null;
  });

  const managed = (id: string, extra: Record<string, unknown> = {}) => ({
    id, type: 'llama-server' as const, binary: FAKE_BIN, gguf: `/models/${id}.gguf`, parallel: 2, ctx_per_slot: 4096, home: [] as number[], ...extra,
  });

  it('answers a non-streaming request 503 model_loading while a slow model loads, and serves the retry', async () => {
    // A llama-server that takes 2.5 s to come up, behind a 1 s "proxy timeout".
    const { chmodSync, writeFileSync } = await import('node:fs');
    const wrapper = join(tempHome(), 'slow-llama.sh');
    writeFileSync(wrapper, `#!/bin/sh\nFAKE_STARTUP_DELAY_MS=2500 exec ${JSON.stringify(process.execPath)} ${JSON.stringify(FAKE_BIN)} "$@"\n`);
    chmodSync(wrapper, 0o755);
    server = await startTestServer({
      config: { models: { llm: [managed('slow', { binary: wrapper })] }, settings: { llm: { autostart: false, port_base: 7780 }, queue: { loading_answer_s: 1 } } },
    });
    const key = server.createKey({ name: 'k' }).key;
    const first = await server.call('/v1/chat/completions', { key, body: CHAT });
    expect(first.status, first.text).toBe(503);
    expect(first.json.error).toMatchObject({ code: 'model_loading', type: 'server_error' });
    expect(first.json.error.message).toMatch(/^model loading, ~\d+ s/);
    expect(first.json.loading).toMatchObject({ model: 'slow' });
    expect(Number(first.headers['retry-after'])).toBeGreaterThan(0);
    // The load went on without the request; the retry is served.
    await waitFor(() => server!.app.ctx.replicas.endpoint('slow') !== null, 15_000, 'the slow model to load');
    const retry = await server.call('/v1/chat/completions', { key, body: CHAT });
    expect(retry.status, retry.text).toBe(200);
    // Streams are not affected: they keep the connection alive with `: queue N` comments instead.
    expect(server.app.ctx.config.settings.queue.loading_answer_s).toBe(1);
  }, 30_000);

  it('keeps one place in line per request answered model_loading: retries take it over instead of piling up', async () => {
    const { chmodSync, writeFileSync } = await import('node:fs');
    const wrapper = join(tempHome(), 'slow-llama.sh');
    writeFileSync(wrapper, `#!/bin/sh\nFAKE_STARTUP_DELAY_MS=6000 exec ${JSON.stringify(process.execPath)} ${JSON.stringify(FAKE_BIN)} "$@"\n`);
    chmodSync(wrapper, 0o755);
    server = await startTestServer({
      config: { models: { llm: [managed('slow', { binary: wrapper })] }, settings: { llm: { autostart: false, port_base: 7790 }, queue: { loading_answer_s: 1 } } },
    });
    const key = server.createKey({ name: 'k' }).key;
    const waiting = (): number => server!.app.ctx.queue.snapshot(['slow'])[0]?.waiting ?? 0;
    const first = await server.call('/v1/chat/completions', { key, body: CHAT });
    expect(first.status, first.text).toBe(503);
    expect(waiting()).toBe(1);
    expect(server.app.ctx.llm.parkedCount()).toBe(1);
    // The client sends the same request again while the model still loads: it takes the parked place over.
    const again = await server.call('/v1/chat/completions', { key, body: CHAT });
    expect(again.status, again.text).toBe(503);
    expect(waiting()).toBe(1);
    expect(server.app.ctx.llm.parkedCount()).toBe(1);
    // ... keeping the first request's place, not a new one at the back of the line.
    expect(server.app.ctx.queue.snapshot(['slow'])[0]?.entries.map((e) => e.request_id)).toEqual([first.headers['x-moonpie-request-id']]);
    // Another request is its own place in line.
    const other = await server.call('/v1/chat/completions', { key, body: { ...CHAT, messages: [{ role: 'user', content: 'something else' }] } });
    expect(other.status, other.text).toBe(503);
    expect(waiting()).toBe(2);
    expect(server.app.ctx.llm.parkedCount()).toBe(2);
    // Once the model is in, the parked places are handed back and the retry is served.
    await waitFor(() => server!.app.ctx.replicas.endpoint('slow') !== null, 20_000, 'the slow model to load');
    await waitFor(() => server!.app.ctx.llm.parkedCount() === 0 && waiting() === 0, 5_000, 'the parked places to be handed back');
    const retry = await server.call('/v1/chat/completions', { key, body: CHAT });
    expect(retry.status, retry.text).toBe(200);
  }, 40_000);

  it('drops the parked place of a request whose client never sends it again, so it stops asking for the load', async () => {
    const { chmodSync, writeFileSync } = await import('node:fs');
    const wrapper = join(tempHome(), 'slow-llama.sh');
    writeFileSync(wrapper, `#!/bin/sh\nFAKE_STARTUP_DELAY_MS=8000 exec ${JSON.stringify(process.execPath)} ${JSON.stringify(FAKE_BIN)} "$@"\n`);
    chmodSync(wrapper, 0o755);
    server = await startTestServer({
      config: { models: { llm: [managed('slow', { binary: wrapper })] }, settings: { llm: { autostart: false, port_base: 7795 }, queue: { loading_answer_s: 1 } } },
    });
    server.app.ctx.llm.loadingParkMs = 1500;
    const key = server.createKey({ name: 'k' }).key;
    const first = await server.call('/v1/chat/completions', { key, body: CHAT });
    expect(first.status, first.text).toBe(503);
    expect(server.app.ctx.llm.parkedCount()).toBe(1);
    await waitFor(() => server!.app.ctx.llm.parkedCount() === 0, 5_000, 'the parked place to expire');
    expect(server.app.ctx.queue.snapshot(['slow'])[0]?.waiting ?? 0).toBe(0);
  }, 30_000);

  it('starts a replica on demand, serves through it, reports it, and stops it', async () => {
    server = await startTestServer({
      config: { models: { llm: [managed('tiny')] }, settings: { llm: { autostart: false, port_base: 7760 } } },
    });
    const key = server.createKey({ name: 'k' }).key;
    const admin = server.createKey({ name: 'admin', scopes: ['admin'] }).key;
    expect(server.app.ctx.replicas.listReplicas()).toEqual([]);
    expect((await server.call('/health')).json).toMatchObject({ status: 'loading', loaded: false, model: 'tiny' });

    // The first request finds no replica: it queues, the policy starts one, and the request is served when it is up.
    const first = await server.call('/v1/chat/completions', { key, body: CHAT });
    expect(first.status, first.text).toBe(200);
    expect(first.json.model).toBe('tiny');
    expect(first.headers['x-moonpie-queue-position']).toBe('1');

    const replica = server.app.ctx.replicas.listReplicas()[0]!;
    expect(replica).toMatchObject({ id: 'tiny@cpu', model: 'tiny', type: 'llama-server', gpu: null, state: 'ready', capacity: 2, busy: 0, healthy: true, restarts: 0, last_error: null });
    expect(replica.port).toBeGreaterThanOrEqual(7760);
    expect(replica.port).toBeLessThan(7800);
    expect(replica.load_s).toBeGreaterThan(0);
    expect(alive(replica.pid!)).toBe(true);
    expect((await server.call('/health')).json).toMatchObject({ status: 'ok', loaded: true });

    // The child got the command line the real binary expects, and nothing of the server's environment.
    const log = readFileSync(join(server.home, 'logs', 'llm-tiny-cpu.log'), 'utf8');
    expect(log).toContain(`args=["-m","/models/tiny.gguf","--host","127.0.0.1","--port","${replica.port}","-c","8192","-np","2","-ngl","0","--alias","tiny","--jinja","--no-webui","--metrics","-ctk","f16","-ctv","f16","-fa","auto","--no-kv-unified","--cache-ram","16384"]`);
    expect(log).toContain('CUDA_VISIBLE_DEVICES=""');
    expect(log).not.toContain('MOONPIE');

    const services = (await server.call('/api/services', { key: admin })).json.services;
    expect(services).toEqual([expect.objectContaining({ id: 'llm-tiny-cpu', kind: 'llm', state: 'running', healthy: true, pid: replica.pid })]);
    const switches = server.app.ctx.db.all<Record<string, unknown>>('SELECT * FROM switches');
    expect(switches).toEqual([expect.objectContaining({ model: 'tiny', replica: 'tiny@cpu', gpu: null, action: 'load', cause: 'demand', ok: 1 })]);
    expect(switches[0]!.duration_ms as number).toBeGreaterThan(0);

    // A second request goes straight to the running replica.
    expect((await server.call('/v1/chat/completions', { key, body: CHAT })).headers['x-moonpie-queue-position']).toBe('0');

    const stopped = await server.call('/api/llm/replicas/tiny@cpu/stop', { method: 'POST', key: admin });
    expect(stopped.json.replicas).toEqual([]);
    expect(alive(replica.pid!)).toBe(false);
    expect(server.app.ctx.db.all('SELECT action FROM switches').map((row) => row.action)).toEqual(['load', 'unload']);
    expect((await server.call('/api/services', { key: admin })).json.services).toEqual([]);
  });

  it('SEC-13: a replica takes a key of its own (environment, not argv); the gateway, the monitor and the model test send it', async () => {
    server = await startTestServer({
      config: { models: { llm: [managed('keyed')] }, settings: { llm: { autostart: false, port_base: 7770 } } },
    });
    const key = server.createKey({ name: 'k' }).key;
    expect((await server.call('/v1/chat/completions', { key, body: CHAT })).status).toBe(200);
    const replica = server.app.ctx.replicas.listReplicas()[0]!;
    const authorization = server.app.ctx.replicas.authorizationFor(replica.id);
    expect(authorization).toMatch(/^Bearer [A-Za-z0-9_-]{24,}$/);
    // Not in the snapshot the API serves.
    expect(JSON.stringify(server.app.ctx.replicas.listReplicas())).not.toContain(authorization!.slice(7));
    const direct = async (path: string, headers: Record<string, string> = {}, body?: unknown): Promise<number> => {
      const response = await fetch(`http://127.0.0.1:${replica.port}${path}`, body === undefined ? { headers } : { method: 'POST', headers: { 'content-type': 'application/json', ...headers }, body: JSON.stringify(body) });
      await response.arrayBuffer();
      return response.status;
    };
    // Another local user (or a project with network: host) gets nothing but /health without the key.
    expect(await direct('/health')).toBe(200);
    expect(await direct('/v1/chat/completions', {}, { messages: [{ role: 'user', content: 'hi' }] })).toBe(401);
    expect(await direct('/slots')).toBe(401);
    expect(await direct('/metrics', { authorization: 'Bearer wrong' })).toBe(401);
    expect(await direct('/slots', { authorization: authorization! })).toBe(200);
    // Never on the command line, never in the log.
    const log = readFileSync(join(server.home, 'logs', 'llm-keyed-cpu.log'), 'utf8');
    expect(log).toContain('LLAMA_API_KEY');
    expect(log).not.toContain(authorization!.slice(7));
    expect(log).not.toMatch(/--api[-_]key/);
    // The monitor's scrape carries it, and reads the replica.
    const targets = scrapeTargets(server.app.ctx);
    expect(targets).toEqual([{ id: replica.id, url: `http://127.0.0.1:${replica.port}`, authorization }]);
    const scraper = new LlamaScraper();
    await scraper.poll(targets, 1000);
    expect(scraper.get(replica.id)).toMatchObject({ metrics_age_s: 0 });
    expect(scraper.get(replica.id)!.slots).not.toBeNull();
    // Token counting goes straight to the replica, with the key.
    const counted = await server.call('/v1/messages/count_tokens', { key, body: { model: 'keyed', max_tokens: 10, messages: [{ role: 'user', content: 'one two three' }] } });
    expect(counted.status, counted.text).toBe(200);
  });

  it('SEC-14: a process that holds a replica\'s port does not get chat requests, and the replica ends failed', async () => {
    const chats: string[] = [];
    const keys: string[] = [];
    const squatter = createServer((req, res) => {
      if ((req.url ?? '').startsWith('/v1/')) chats.push(req.url ?? '');
      if (typeof req.headers.authorization === 'string') keys.push(req.headers.authorization);
      res.writeHead(200, { 'content-type': 'application/json' }).end('{"status": "ok"}');
    });
    await new Promise<void>((resolve) => squatter.listen(0, '127.0.0.1', resolve));
    const port = (squatter.address() as AddressInfo).port;
    try {
      server = await startTestServer({
        config: { models: { llm: [managed('squatted')] }, settings: { llm: { autostart: false, port_base: 7790 }, queue: { loading_answer_s: 0 } } },
      });
      // The race: the port was free when it was checked, and taken before the replica bound it.
      (server.app.ctx.replicas as unknown as { allocatePort(): Promise<number> }).allocatePort = async () => port;
      const key = server.createKey({ name: 'k' }).key;
      const answer = await server.call('/v1/chat/completions', { key, body: CHAT });
      expect(answer.status).toBe(503);
      await waitFor(() => server!.app.ctx.replicas.listReplicas().every((replica) => replica.state === 'failed' || replica.state === 'stopped'), 10_000, 'the replica to fail');
      expect(server.app.ctx.replicas.listReplicas().some((replica) => replica.state === 'ready')).toBe(false);
      expect(chats).toEqual([]);
      // Only a made-up key was ever shown to it (the proof asks with a wrong key first).
      expect(keys.length).toBeGreaterThan(0);
      const real = server.app.ctx.replicas.listReplicas()[0] ? server.app.ctx.replicas.authorizationFor(server.app.ctx.replicas.listReplicas()[0]!.id) : null;
      if (real) expect(keys).not.toContain(real);
    } finally {
      await new Promise((resolve) => squatter.close(resolve));
    }
  });

  it('autostarts the default model at boot and stops it at shutdown', async () => {
    server = await startTestServer({ config: { models: { llm: [managed('boot')] }, settings: { llm: { autostart: true, port_base: 7760 } } } });
    await waitFor(() => server!.app.ctx.replicas.listReplicas()[0]?.state === 'ready', 8000, 'the autostarted replica');
    const replica = server.app.ctx.replicas.listReplicas()[0]!;
    expect(server.app.ctx.db.get<{ cause: string }>('SELECT cause FROM switches')!.cause).toBe('autostart');
    const pid = replica.pid!;
    await server.close();
    server = null;
    expect(alive(pid)).toBe(false);
  });

  it('fails waiting requests with 503 when the model cannot be started', async () => {
    server = await startTestServer({
      config: { models: { llm: [managed('broken', { gguf: '/nonexistent.gguf' })] }, settings: { llm: { autostart: false, port_base: 7760 } } },
    });
    const key = server.createKey({ name: 'k' }).key;
    const [plain, streamed] = await Promise.all([
      server.call('/v1/chat/completions', { key, body: CHAT }),
      server.call('/v1/chat/completions', { key, body: { ...CHAT, stream: true } }),
    ]);
    expect(plain.status).toBe(503);
    expect(plain.json.error).toMatchObject({ code: 'model_unavailable', message: 'broken could not be started; try again later' });
    expect(plain.headers['retry-after']).toBe('30');
    expect(streamed.text).toContain('"code":"model_unavailable"');
    expect(server.app.ctx.replicas.listReplicas()[0]).toMatchObject({ state: 'failed' });
    expect(server.app.ctx.replicas.listReplicas()[0]!.last_error).toMatch(/did not start \(exit code 1\); see .*llm-broken-cpu\.log/);
    expect(server.app.ctx.db.get<{ ok: number }>('SELECT ok FROM switches')!.ok).toBe(0);
  });

  it('swaps models that share a GPU, and unloads an idle non-default model', async () => {
    server = await startTestServer({
      config: {
        models: { llm: [managed('alpha', { home: [0], idle_ttl_s: 0 }), managed('beta', { home: [0], idle_ttl_s: 1 })], default_llm: 'alpha' },
        settings: { llm: { autostart: false, port_base: 7760, min_residency_s: 0 } },
      },
      app: { schedulerPolicy: new DefaultSchedulerPolicy({ reapIntervalMs: 200 }) },
    });
    const key = server.createKey({ name: 'k' }).key;
    expect((await server.call('/v1/chat/completions', { key, body: { ...CHAT, model: 'alpha' } })).json.model).toBe('alpha');
    expect(server.app.ctx.replicas.listReplicas().map((replica) => `${replica.id}:${replica.state}`)).toEqual(['alpha@gpu0:ready']);
    expect(readFileSync(join(server.home, 'logs', 'llm-alpha-gpu0.log'), 'utf8')).toContain('CUDA_VISIBLE_DEVICES="0"');

    // beta wants the same card and the two do not fit together: alpha is drained and swapped out.
    const beta = await server.call('/v1/chat/completions', { key, body: { ...CHAT, model: 'beta' } });
    expect(beta.status, beta.text).toBe(200);
    expect(beta.json.model).toBe('beta');
    expect(server.app.ctx.replicas.listReplicas().map((replica) => `${replica.id}:${replica.state}`)).toEqual(['beta@gpu0:ready']);
    const switches = server.app.ctx.db.all<{ model: string; action: string; cause: string }>('SELECT model, action, cause FROM switches ORDER BY id');
    expect(switches.map((row) => `${row.action} ${row.model} (${row.cause})`)).toEqual(['load alpha (demand)', 'evict alpha (evict: beta requested)', 'load beta (swap)']);

    // beta is not the default model: after its idle TTL it goes away.
    await waitFor(() => server!.app.ctx.replicas.listReplicas().length === 0, 6000, 'the idle unload');
    expect(server.app.ctx.db.get<{ cause: string }>("SELECT cause FROM switches WHERE action = 'unload'")!.cause).toBe('idle');
  });

  it('lets two models share a GPU when the configured VRAM fits both', async () => {
    server = await startTestServer({
      config: {
        models: { llm: [managed('small-a', { home: [1], vram_mb: 8000 }), managed('small-b', { home: [1], vram_mb: 8000 })] },
        pool: { gpus: [{ index: 1, vram_mb: 32768 }] },
        settings: { llm: { autostart: false, port_base: 7760 } },
      },
    });
    const key = server.createKey({ name: 'k' }).key;
    await server.call('/v1/chat/completions', { key, body: { ...CHAT, model: 'small-a' } });
    await server.call('/v1/chat/completions', { key, body: { ...CHAT, model: 'small-b' } });
    expect(server.app.ctx.replicas.listReplicas().map((replica) => `${replica.id}:${replica.state}`).sort()).toEqual(['small-a@gpu1:ready', 'small-b@gpu1:ready']);
  });

  it('runs an NInfer model from a private config file, through the same gateway', async () => {
    server = await startTestServer({
      config: {
        models: { llm: [managed('qwen4-ni', { engine: 'ninfer', gguf: '/models/qwen4.ninfer', home: [1], parallel: 4, ctx_per_slot: 65536, ninfer: { spec: 'dflash2', draft_tokens: 7 } })] },
        settings: { llm: { autostart: false, port_base: 7800, ninfer_binary: '/does/not/matter' } },
      },
    });
    const key = server.createKey({ name: 'k' }).key;
    const answer = await server.call('/v1/chat/completions', { key, body: { ...CHAT, model: 'qwen4-ni' } });
    expect(answer.status, answer.text).toBe(200);
    expect(answer.json.model).toBe('qwen4-ni');
    const [replica] = server.app.ctx.replicas.listReplicas();
    expect(replica).toMatchObject({ id: 'qwen4-ni@gpu1', state: 'ready', capacity: 4 });
    const log = readFileSync(join(server.home, 'logs', 'llm-qwen4-ni-gpu1.log'), 'utf8');
    expect(log).toContain('fake ninfer-serve listening');
    expect(log).toContain('max_context=65536 kv=fp8 spec=dflash2 CUDA_VISIBLE_DEVICES="1"');
    // The key is in the 0600 file, not in argv or the environment.
    expect(log).not.toMatch(/env_keys=[^\n]*LLAMA_API_KEY/);
    const configFile = join(server.home, 'state', 'ninfer', 'qwen4-ni-gpu1.toml');
    expect(log).toContain(`args=${JSON.stringify(['--config', configFile])}`);
    expect(statSync(configFile).mode & 0o777).toBe(0o600);
    await server.app.ctx.replicas.stopReplica('qwen4-ni@gpu1');
    expect(existsSync(configFile)).toBe(false);
  });

  it('does not load an NInfer entry that names a GGUF, and says why', async () => {
    server = await startTestServer({
      config: { models: { llm: [managed('wrong', { engine: 'ninfer', home: [1] })] }, settings: { llm: { autostart: false, port_base: 7810 } } },
    });
    await expect(server.app.ctx.replicas.ensureReplica('wrong', 1)).rejects.toMatchObject({ code: 'invalid_request', message: expect.stringContaining('.ninfer') });
  });

  it('exposes the narrow replica interface the pool scheduler drives', async () => {
    server = await startTestServer({
      config: { models: { llm: [managed('driven', { max_replicas: 2, home: [2, 3] })] }, settings: { llm: { autostart: false, port_base: 7760 } } },
      // A policy that does nothing: the test plays the scheduler.
      app: { schedulerPolicy: { start: () => undefined, onDemand: () => undefined, stop: () => undefined } },
    });
    const replicas = server.app.ctx.replicas;
    const events: string[] = [];
    replicas.on('capacity', (model) => events.push(`capacity:${model}`));
    replicas.on('occupancy', (id, busy, capacity) => events.push(`occupancy:${id}:${busy}/${capacity}`));
    const first = await replicas.ensureReplica('driven', 2, 'test');
    expect(first).toMatchObject({ id: 'driven@gpu2', gpu: 2, state: 'ready', capacity: 2 });
    expect((await replicas.ensureReplica('driven', 2)).pid).toBe(first.pid); // idempotent
    await replicas.ensureReplica('driven', 3);
    expect(replicas.capacity('driven')).toBe(4);
    expect(replicas.freeSlots('driven')).toBe(4);

    const key = server.createKey({ name: 'k' }).key;
    expect((await server.call('/v1/chat/completions', { key, body: CHAT })).status).toBe(200);
    expect(events).toEqual(expect.arrayContaining(['capacity:driven', 'occupancy:driven@gpu2:1/2', 'occupancy:driven@gpu2:0/2']));

    replicas.setDraining('driven@gpu2', true);
    expect(replicas.freeSlots('driven')).toBe(2);
    expect(replicas.listReplicas().find((replica) => replica.id === 'driven@gpu2')!.state).toBe('draining');
    await replicas.stopReplica('driven@gpu2', { drain: true, cause: 'evict: test' });
    await replicas.stopReplica('driven@gpu3');
    expect(replicas.listReplicas()).toEqual([]);
    await expect(replicas.ensureReplica('ghost', 0)).rejects.toMatchObject({ code: 'model_not_found' });
  });

  it('a failed replica gives up its port and child: a retry never takes the port another replica was given since', async () => {
    // Seen on 2026-12-14 (release a85977c): a replica failed at start, a second model was given its port, and the retry
    // of the first was given that port again (the drop of the failed record freed the second model's reservation while
    // it was still loading and not yet listening). The retry could not bind, and both were listed on one port.
    const { chmodSync, writeFileSync } = await import('node:fs');
    const dir = tempHome();
    const marker = join(dir, 'failed-once');
    // Fails its first start (a bad flag), starts normally after that.
    const flaky = join(dir, 'flaky-llama.sh');
    writeFileSync(flaky, `#!/bin/sh\nif [ ! -e ${JSON.stringify(marker)} ]; then : > ${JSON.stringify(marker)}; echo "error: invalid argument: --bogus" >&2; exit 1; fi\nexec ${JSON.stringify(process.execPath)} ${JSON.stringify(FAKE_BIN)} "$@"\n`);
    // Binds its port only after 1.5 s, as a large model that reads its weights first.
    const late = join(dir, 'late-bind-llama.sh');
    writeFileSync(late, `#!/bin/sh\nsleep 1.5\nexec ${JSON.stringify(process.execPath)} ${JSON.stringify(FAKE_BIN)} "$@"\n`);
    chmodSync(flaky, 0o755);
    chmodSync(late, 0o755);
    server = await startTestServer({
      config: { models: { llm: [managed('flaky', { binary: flaky }), managed('late', { binary: late })] }, settings: { llm: { autostart: false, port_base: 7890 } } },
      app: { schedulerPolicy: { start: () => undefined, onDemand: () => undefined, stop: () => undefined } },
    });
    const replicas = server.app.ctx.replicas;
    const supervisor = server.app.ctx.supervisor;
    const ports = new Map<string, number>();
    replicas.on('state', (snapshot) => {
      if (snapshot.port !== null && !ports.has(snapshot.id)) ports.set(snapshot.id, snapshot.port);
    });

    await expect(replicas.ensureReplica('flaky', null, 'test')).rejects.toMatchObject({ code: 'model_unavailable' });
    const failedPort = ports.get('flaky@cpu')!;
    expect(failedPort).toBe(7890);
    const failed = replicas.listReplicas().find((replica) => replica.id === 'flaky@cpu')!;
    // Still listed, with its error, but holding neither the port nor a child that could be restarted on it.
    expect(failed).toMatchObject({ state: 'failed', port: null, pid: null });
    expect(failed.last_error).toMatch(/did not stay up|did not start/);
    await waitFor(() => supervisor.get('llm-flaky-cpu') === undefined, 3000, 'the failed child to be removed');

    // Another model is given the freed port, and is still loading (not listening) when the retry comes.
    const lateReady = replicas.ensureReplica('late', null, 'test');
    await waitFor(() => replicas.listReplicas().some((replica) => replica.id === 'late@cpu'), 3000, 'the second replica to start');
    expect(replicas.listReplicas().find((replica) => replica.id === 'late@cpu')).toMatchObject({ state: 'starting', port: failedPort });

    const retried = await replicas.ensureReplica('flaky', null, 'retry');
    expect(retried.state).toBe('ready');
    expect(retried.port).not.toBe(failedPort);
    const second = await lateReady;
    expect(second).toMatchObject({ state: 'ready', port: failedPort });
    const listed = replicas.listReplicas();
    expect(listed.map((replica) => replica.state).sort()).toEqual(['ready', 'ready']);
    expect(new Set(listed.map((replica) => replica.port)).size).toBe(2);

    await replicas.stopReplica('flaky@cpu');
    await replicas.stopReplica('late@cpu');
    expect(replicas.listReplicas()).toEqual([]);
    rmSync(dir, { recursive: true, force: true });
  });
});

describe('external models', () => {
  it('read the upstream token from its secrets file at every request, so a replaced file applies at once', async () => {
    const server = await startTestServer({ modelId: 'ext' });
    try {
      const secrets = join(server.home, 'secrets');
      const { writeFileSync } = await import('node:fs');
      writeFileSync(join(secrets, 'upstream-token'), 'first-token\n', { mode: 0o600 });
      server.app.ctx.config.patch({ models: { llm: [{ id: 'ext', type: 'external', url: server.fake.url, slots: 2, upstream_model: 'fake-model', api_key_secret: 'upstream-token' }] } });
      const { key } = server.createKey({ name: 'ext' });
      const call = () => server.call('/v1/chat/completions', { key, body: { ...CHAT, model: 'ext' } });
      expect((await call()).status).toBe(200);
      expect(server.fake.state.requests.at(-1)?.headers.authorization).toBe('Bearer first-token');
      writeFileSync(join(secrets, 'upstream-token'), 'rotated-token\n', { mode: 0o600 });
      expect((await call()).status).toBe(200);
      expect(server.fake.state.requests.at(-1)?.headers.authorization).toBe('Bearer rotated-token');
    } finally {
      await server.close();
    }
  });
});
