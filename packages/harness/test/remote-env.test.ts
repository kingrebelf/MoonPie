import { promises as fs } from 'node:fs';
import http from 'node:http';
import type { AddressInfo } from 'node:net';
import nodePath from 'node:path';
import { describe, expect, it } from 'vitest';
import { PathConfiner, isInside } from '../src/env/confine.js';
import { RemoteEnvironment, WebSocketWorkspaceTransport, type WebSocketLike } from '../src/env/remote.js';
import { WORKSPACE_PROTOCOL_VERSION } from '../src/env/remote-protocol.js';
import { createWorkspaceHost, type WorkspaceHost, type WorkspaceHostOptions } from '../src/env/workspace-host.js';
import { exists, tmpDir, waitFor, write } from './helpers/tmp.js';

describe('PathConfiner', () => {
  it('isInside is lexical and exact about boundaries', () => {
    expect(isInside('/a/b', '/a/b')).toBe(true);
    expect(isInside('/a/b', '/a/b/c')).toBe(true);
    expect(isInside('/a/b', '/a/bc')).toBe(false);
    expect(isInside('/a/b', '/a')).toBe(false);
    expect(isInside('/a/b', '/a/b/../c')).toBe(false);
  });

  it('accepts paths inside the root, relative or absolute', async () => {
    const root = await tmpDir();
    const c = new PathConfiner(root);
    expect(await c.confine('a/b.txt')).toBe(nodePath.join(root, 'a/b.txt'));
    expect(await c.confine(nodePath.join(root, 'x'))).toBe(nodePath.join(root, 'x'));
    expect(await c.confine('.')).toBe(root);
    expect(await c.confine('a/../b')).toBe(nodePath.join(root, 'b'));
  });

  it.each(['..', '../x', 'a/../../x', '/etc/passwd', '/', 'a/b/../../../etc', '....//....//etc/passwd/../../..'])('rejects traversal: %j', async (p) => {
    const root = await tmpDir();
    await expect(new PathConfiner(root).confine(p)).rejects.toMatchObject({ code: 'EOUTSIDE' });
  });

  it('rejects a sibling directory that shares the root as a prefix', async () => {
    const parent = await tmpDir();
    await fs.mkdir(nodePath.join(parent, 'ws'));
    await fs.mkdir(nodePath.join(parent, 'ws-evil'));
    await expect(new PathConfiner(nodePath.join(parent, 'ws')).confine(nodePath.join(parent, 'ws-evil', 'x'))).rejects.toMatchObject({ code: 'EOUTSIDE' });
  });

  it('rejects NUL bytes', async () => {
    await expect(new PathConfiner(await tmpDir()).confine('a\0b')).rejects.toMatchObject({ code: 'EINVAL' });
  });

  it('rejects symlink escapes at any depth, including for files that do not exist yet', async () => {
    const root = await tmpDir();
    const outside = await tmpDir();
    await write(outside, 'secret.txt', 'top secret');
    await fs.symlink(outside, nodePath.join(root, 'out'));
    await fs.symlink(nodePath.join(outside, 'secret.txt'), nodePath.join(root, 'secret-link'));
    await fs.mkdir(nodePath.join(root, 'd'));
    await fs.symlink('../out', nodePath.join(root, 'd', 'hop'));
    await fs.symlink(nodePath.join(outside, 'not-there-yet'), nodePath.join(root, 'dangling'));
    const c = new PathConfiner(root);
    for (const p of ['out', 'out/secret.txt', 'out/new-file.txt', 'secret-link', 'd/hop/secret.txt', 'dangling', 'dangling/child']) {
      await expect(c.confine(p), p).rejects.toThrow(/symbolic link/);
    }
  });

  it('allows symlinks that stay inside, and unlinking a link that points outside', async () => {
    const root = await tmpDir();
    const outside = await tmpDir();
    await write(root, 'real/file.txt', 'x');
    await fs.symlink(nodePath.join(root, 'real'), nodePath.join(root, 'alias'));
    await fs.symlink(outside, nodePath.join(root, 'out'));
    const c = new PathConfiner(root);
    expect(await c.confine('alias/file.txt')).toBe(nodePath.join(root, 'alias/file.txt'));
    expect(await c.confine('out', { noFollowLast: true })).toBe(nodePath.join(root, 'out'));
    await expect(c.confine('out/x', { noFollowLast: true })).rejects.toThrow(/symbolic link/);
  });

  it('works when the root itself is reached through a symlink', async () => {
    const real = await tmpDir();
    const holder = await tmpDir();
    const link = nodePath.join(holder, 'ws');
    await fs.symlink(real, link);
    await write(real, 'a.txt', 'x');
    const c = new PathConfiner(link);
    expect(await c.confine('a.txt')).toBe(nodePath.join(link, 'a.txt'));
    expect(await c.confine(nodePath.join(real, 'a.txt'))).toBe(nodePath.join(real, 'a.txt'));
    await expect(c.confine(nodePath.join(holder, 'other'))).rejects.toMatchObject({ code: 'EOUTSIDE' });
  });
});

async function serve(root: string, options: WorkspaceHostOptions = {}): Promise<{ host: WorkspaceHost; url: string; close(): Promise<void> }> {
  const host = createWorkspaceHost(root, options);
  const server = http.createServer((req, res) => {
    if (req.url === '/ws/rpc') void host.httpHandler(req, res);
    else {
      res.writeHead(404);
      res.end();
    }
  });
  await new Promise<void>((r) => server.listen(0, '127.0.0.1', r));
  return {
    host,
    url: `http://127.0.0.1:${(server.address() as AddressInfo).port}/ws`,
    async close() {
      await host.dispose();
      server.closeAllConnections();
      await new Promise<void>((r) => server.close(() => r()));
    },
  };
}

describe('workspace host + RemoteEnvironment over HTTP', () => {
  it('reports info and runs the whole Environment interface end to end', async () => {
    const root = await tmpDir();
    const s = await serve(root, { token: 'tok' });
    try {
      const env = await RemoteEnvironment.connect({ baseUrl: s.url, token: 'tok' });
      expect(env.kind).toBe('remote');
      expect(env.cwd).toBe(root);
      expect(env.root).toBe(root);
      expect((await env.platform()).os).toBe('linux');

      await env.writeFile('src/a.ts', 'const needle = 1;\n');
      await env.writeFile('bin.dat', Buffer.from([0, 1, 2, 250, 255]));
      expect(Buffer.from(await env.readFile('src/a.ts')).toString()).toBe('const needle = 1;\n');
      expect([...(await env.readFile('bin.dat'))]).toEqual([0, 1, 2, 250, 255]);
      expect(await env.stat('src/a.ts')).toMatchObject({ type: 'file', size: 18 });
      expect(await env.stat('nope')).toBeNull();
      expect((await env.readdir('.')).map((e) => e.name).sort()).toEqual(['bin.dat', 'src']);
      await env.mkdir('x/y');
      expect(await env.realpath('x/y/new.txt')).toBe(nodePath.join(root, 'x/y/new.txt'));
      await env.remove('x', { recursive: true });
      expect(await exists(nodePath.join(root, 'x'))).toBe(false);
      expect((await env.glob('**/*.ts')).paths).toEqual([nodePath.join(root, 'src/a.ts')]);
      expect((await env.grep({ pattern: 'needle' })).matches.map((m) => m.file)).toEqual([nodePath.join(root, 'src/a.ts')]);

      const chunks: string[] = [];
      const r = await env.exec('echo one; sleep 0.2; echo two >&2; exit 3', { env: { X: '1' }, onOutput: (c) => chunks.push(`${c.stream}:${c.data.trim()}`) });
      expect(r).toMatchObject({ exitCode: 3, stdout: 'one\n', stderr: 'two\n', timedOut: false });
      expect(chunks).toEqual(['stdout:one', 'stderr:two']);
      expect((await env.exec('pwd', { cwd: 'src' })).stdout.trim()).toBe(nodePath.join(root, 'src'));
      expect((await env.exec('sleep 5', { timeoutMs: 200 })).timedOut).toBe(true);

      const bg = await env.spawnBackground('echo bg; sleep 30');
      await waitFor(async () => (await env.readBackground(bg.id)).output.includes('bg'));
      expect((await env.listBackground()).map((b) => b.id)).toEqual([bg.id]);
      expect(await env.killBackground(bg.id)).toBe(true);
      await env.dispose();
    } finally {
      await s.close();
    }
  });

  it('cancelling an exec closes the connection and kills the remote process', async () => {
    const root = await tmpDir();
    const s = await serve(root);
    try {
      const env = await RemoteEnvironment.connect({ baseUrl: s.url });
      const controller = new AbortController();
      const p = env.exec('echo $$ > pid; sleep 60', { signal: controller.signal });
      await waitFor(() => exists(nodePath.join(root, 'pid')));
      const pid = Number((await fs.readFile(nodePath.join(root, 'pid'), 'utf8')).trim());
      controller.abort();
      const r = await p;
      expect(r.aborted).toBe(true);
      await waitFor(() => {
        try {
          process.kill(pid, 0);
          return false;
        } catch {
          return true;
        }
      }, 5000);
    } finally {
      await s.close();
    }
  });

  it('rejects missing or wrong tokens and supports a verifier function', async () => {
    const root = await tmpDir();
    const s = await serve(root, { token: 'right' });
    const v = await serve(root, { token: (t) => t === 'custom' });
    try {
      await expect(RemoteEnvironment.connect({ baseUrl: s.url })).rejects.toMatchObject({ code: 'EAUTH' });
      await expect(RemoteEnvironment.connect({ baseUrl: s.url, token: 'wrong' })).rejects.toMatchObject({ code: 'EAUTH' });
      await expect(RemoteEnvironment.connect({ baseUrl: v.url, token: 'nope' })).rejects.toMatchObject({ code: 'EAUTH' });
      const env = await RemoteEnvironment.connect({ baseUrl: v.url, token: 'custom' });
      expect(env.root).toBe(root);
      const res = await fetch(`${s.url}/rpc`, { method: 'GET' });
      expect(res.status).toBe(405);
      const bad = await fetch(`${s.url}/rpc`, { method: 'POST', headers: { authorization: 'Bearer right' }, body: 'not json' });
      expect(bad.status).toBe(400);
    } finally {
      await s.close();
      await v.close();
    }
  });

  it('confines every file operation to the root, including through symlinks', async () => {
    const root = await tmpDir();
    const outside = await tmpDir();
    await write(outside, 'secret.txt', 'top secret');
    await fs.symlink(outside, nodePath.join(root, 'out'));
    await fs.symlink(nodePath.join(outside, 'secret.txt'), nodePath.join(root, 'leak'));
    const s = await serve(root);
    try {
      const env = await RemoteEnvironment.connect({ baseUrl: s.url });
      const outsideErr = { code: 'EOUTSIDE' };
      await expect(env.readFile('../x')).rejects.toMatchObject(outsideErr);
      await expect(env.readFile('/etc/passwd')).rejects.toMatchObject(outsideErr);
      await expect(env.readFile('leak')).rejects.toMatchObject(outsideErr);
      await expect(env.readFile('out/secret.txt')).rejects.toMatchObject(outsideErr);
      await expect(env.writeFile('out/planted.txt', 'x')).rejects.toMatchObject(outsideErr);
      await expect(env.writeFile('leak', 'overwritten')).rejects.toMatchObject(outsideErr);
      await expect(env.stat('out/secret.txt')).rejects.toMatchObject(outsideErr);
      await expect(env.readdir('out')).rejects.toMatchObject(outsideErr);
      await expect(env.mkdir('out/newdir')).rejects.toMatchObject(outsideErr);
      await expect(env.remove('out/secret.txt')).rejects.toMatchObject(outsideErr);
      await expect(env.realpath('leak')).rejects.toMatchObject(outsideErr);
      await expect(env.glob('*', { cwd: '..' })).rejects.toMatchObject(outsideErr);
      await expect(env.glob('../**/*')).rejects.toMatchObject(outsideErr);
      await expect(env.glob('/etc/*')).rejects.toMatchObject(outsideErr);
      await expect(env.grep({ pattern: 'secret', path: 'out' })).rejects.toMatchObject(outsideErr);
      await expect(env.exec('pwd', { cwd: '..' })).rejects.toMatchObject(outsideErr);
      await expect(env.exec('pwd', { cwd: 'out' })).rejects.toMatchObject(outsideErr);
      await expect(env.remove('.', { recursive: true })).rejects.toThrow(/workspace root/);
      // Nothing outside was touched, and the escape links can be removed without following them.
      expect(await fs.readFile(nodePath.join(outside, 'secret.txt'), 'utf8')).toBe('top secret');
      expect(await fs.readdir(outside)).toEqual(['secret.txt']);
      await env.remove('leak');
      await env.remove('out');
      expect(await fs.readFile(nodePath.join(outside, 'secret.txt'), 'utf8')).toBe('top secret');
      // Searches from inside do not follow links out.
      await fs.symlink(outside, nodePath.join(root, 'out2'));
      expect((await env.grep({ pattern: 'secret' })).matches).toEqual([]);
      expect((await env.glob('**/*.txt')).paths).toEqual([]);
    } finally {
      await s.close();
    }
  });

  it('can disable exec, wrap commands and cap file sizes', async () => {
    const root = await tmpDir();
    const noExec = await serve(root, { allowExec: false });
    const wrapped = await serve(root, { wrapCommand: (cmd, cwd) => `echo "[sandbox ${cwd}]"; ${cmd}`, maxFileBytes: 10 });
    try {
      const a = await RemoteEnvironment.connect({ baseUrl: noExec.url });
      await expect(a.exec('echo hi')).rejects.toMatchObject({ code: 'EEXECDISABLED' });
      await expect(a.spawnBackground('echo hi')).rejects.toMatchObject({ code: 'EEXECDISABLED' });
      await a.writeFile('ok.txt', 'still works');
      const b = await RemoteEnvironment.connect({ baseUrl: wrapped.url });
      expect((await b.exec('echo inner')).stdout).toBe(`[sandbox ${root}]\ninner\n`);
      await expect(b.writeFile('big.txt', 'x'.repeat(11))).rejects.toMatchObject({ code: 'EFBIG' });
      await expect(b.readFile('ok.txt')).rejects.toMatchObject({ code: 'EFBIG' });
    } finally {
      await noExec.close();
      await wrapped.close();
    }
  });

  it('rejects unknown ops and malformed requests through handle()', async () => {
    const host = createWorkspaceHost(await tmpDir());
    await expect(host.handle({ op: 'format_disk' } as never)).rejects.toMatchObject({ code: 'EINVAL' });
    await expect(host.handle({ op: 'read_file', path: 42 } as never)).rejects.toMatchObject({ code: 'EINVAL' });
    await expect(host.handle(null as never)).rejects.toMatchObject({ code: 'EINVAL' });
    expect(await host.handle({ op: 'info' })).toMatchObject({ protocol: WORKSPACE_PROTOCOL_VERSION, execEnabled: true });
    await host.dispose();
  });

  it('reports an unreachable host clearly', async () => {
    await expect(RemoteEnvironment.connect({ baseUrl: 'http://127.0.0.1:1/ws' })).rejects.toMatchObject({ code: 'ECONNECT' });
  });
});

/** Two linked in-memory sockets with the WebSocket surface the transport uses. */
function socketPair(): { client: WebSocketLike; server: { send(m: string): void; onMessage(fn: (m: string) => void): void; close(): void } } {
  const listeners: Record<string, ((e: any) => void)[]> = { open: [], message: [], close: [], error: [] };
  let serverHandler: (m: string) => void = () => {};
  let open = true;
  const client: WebSocketLike = {
    readyState: 1,
    send: (data) => {
      if (!open) throw new Error('closed');
      queueMicrotask(() => serverHandler(data));
    },
    close: () => {
      open = false;
      listeners.close!.forEach((l) => l({}));
    },
    addEventListener: (type, l) => void listeners[type]!.push(l),
  };
  return {
    client,
    server: {
      send: (m) => queueMicrotask(() => open && listeners.message!.forEach((l) => l({ data: m }))),
      onMessage: (fn) => (serverHandler = fn),
      close: () => {
        open = false;
        listeners.close!.forEach((l) => l({}));
      },
    },
  };
}

describe('workspace host over the WebSocket message mapping', () => {
  it('multiplexes requests, streams exec output and cancels by id', async () => {
    const root = await tmpDir();
    const host = createWorkspaceHost(root);
    const pair = socketPair();
    const session = host.socketSession((m) => pair.server.send(m));
    pair.server.onMessage((m) => session.onMessage(m));
    const env = await RemoteEnvironment.connect({ transport: new WebSocketWorkspaceTransport(pair.client) });
    try {
      await env.writeFile('a.txt', 'hello');
      const [content, listing, run] = await Promise.all([env.readFile('a.txt'), env.readdir('.'), env.exec('echo out; echo err >&2')]);
      expect(Buffer.from(content).toString()).toBe('hello');
      expect(listing.map((e) => e.name)).toEqual(['a.txt']);
      expect(run).toMatchObject({ exitCode: 0, stdout: 'out\n', stderr: 'err\n' });
      const seen: string[] = [];
      await env.exec('echo streamed', { onOutput: (c) => seen.push(c.data) });
      expect(seen.join('')).toBe('streamed\n');

      const controller = new AbortController();
      const p = env.exec('sleep 60', { signal: controller.signal });
      await new Promise((r) => setTimeout(r, 150));
      controller.abort();
      expect(await p).toMatchObject({ aborted: true });
      await expect(env.readFile('../escape')).rejects.toMatchObject({ code: 'EOUTSIDE' });
    } finally {
      session.close();
      await host.dispose();
    }
  });

  it('reads and kills background processes over the socket (their id does not clash with the envelope id)', async () => {
    const host = createWorkspaceHost(await tmpDir());
    const pair = socketPair();
    const session = host.socketSession((m) => pair.server.send(m));
    pair.server.onMessage((m) => session.onMessage(m));
    const env = await RemoteEnvironment.connect({ transport: new WebSocketWorkspaceTransport(pair.client) });
    try {
      const bg = await env.spawnBackground('echo from-bg; sleep 30');
      await waitFor(async () => (await env.readBackground(bg.id)).output.includes('from-bg'));
      const read = await env.readBackground(bg.id);
      expect(read).toMatchObject({ id: bg.id, status: 'running' });
      expect(await env.killBackground(bg.id)).toBe(true);
      await waitFor(async () => (await env.readBackground(bg.id)).status !== 'running');
    } finally {
      session.close();
      await host.dispose();
    }
  });

  it('fails pending requests when the socket closes', async () => {
    const host = createWorkspaceHost(await tmpDir());
    const pair = socketPair();
    const session = host.socketSession((m) => pair.server.send(m));
    pair.server.onMessage((m) => session.onMessage(m));
    const env = await RemoteEnvironment.connect({ transport: new WebSocketWorkspaceTransport(pair.client) });
    const pending = env.exec('sleep 30');
    await new Promise((r) => setTimeout(r, 100));
    pair.server.close();
    session.close();
    await expect(pending).rejects.toMatchObject({ code: 'ECONNECT' });
    await expect(env.stat('x')).rejects.toMatchObject({ code: 'ECONNECT' });
    await host.dispose();
  });
});
